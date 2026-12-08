/**
 * Zero-dependency musical BPM, key, Camelot wheel, and tap-tempo detection
 * for the browser (Web Audio API) and Node.js.
 *
 * - Tempo: log-spectrum onset flux (~86 fps), autocorrelation, and a 4-multiple
 *   beat comb on a 0.05 BPM grid with a mild prior around 120 BPM.
 * - Key: 120-bin fine pitch-class histogram (65 Hz .. 2.1 kHz) with harmonic
 *   sub-octave weighting, automatic tuning-offset compensation, folded to 12
 *   pitch classes and correlated with Temperley's (2005) major/minor profiles.
 *
 * MIT License — built for https://removevocals.app/key-bpm-finder
 */

export const DEFAULT_SAMPLE_RATE = 44_100;
const DECIMATE = 4;
/** Internal mono analysis sample rate (11,025 Hz). */
export const ANALYZE_RATE = DEFAULT_SAMPLE_RATE / DECIMATE;
/** Longer songs are analyzed on their first 10 minutes by default. */
export const MAX_ANALYZE_SECONDS = 600;
/** Minimum audio duration required for reliable tempo/key estimation. */
export const MIN_ANALYZE_SECONDS = 10;

export const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;
export type NoteName = (typeof NOTE_NAMES)[number];
export type Mode = 'major' | 'minor';

export interface Key {
  /** Pitch class index 0..11 (0 = C, 9 = A). */
  tonic: number;
  mode: Mode;
}

export interface KeyGuess extends Key {
  /** Pearson correlation with Temperley's key profile (-1..1). */
  score: number;
}

export interface AudioInput {
  /** Mono or left channel PCM samples in [-1, 1]. */
  left: Float32Array;
  /** Optional right channel PCM samples in [-1, 1]. */
  right?: Float32Array;
  /** Input sample rate in Hz (defaults to 44100). */
  sampleRate?: number;
}

/** Structural subset of the browser's Web Audio `AudioBuffer`. */
export interface AudioBufferLike {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface AnalyzeOptions {
  /** Progress callback receiving a value in 0..1. */
  onProgress?: (fraction: number) => void;
  /** Cap analysis duration in seconds (default 600). */
  maxSeconds?: number;
  /** Harmonic weighting parameters for the pitch histogram. */
  histogram?: HistogramOptions;
}

export interface Analysis {
  /** Estimated tempo in BPM (60..200, rounded to 0.1 BPM). */
  bpm: number;
  /** Best matching musical key. */
  key: KeyGuess;
  /** Second-best matching musical key. */
  runnerUp: KeyGuess;
  /** Correlation margin between `key` and `runnerUp` (higher = more confident). */
  keyMargin: number;
  /** Estimated tuning deviation from A=440 Hz in semitones (-0.5..0.5). */
  tuningOffset: number;
  /** Analyzed duration in seconds. */
  seconds: number;
}

// Temperley (2005) key profiles from the Kostka-Payne corpus, tonic first.
const MAJOR = [0.748, 0.06, 0.488, 0.082, 0.67, 0.46, 0.096, 0.715, 0.104, 0.366, 0.057, 0.4];
const MINOR = [0.712, 0.084, 0.474, 0.618, 0.049, 0.46, 0.105, 0.747, 0.404, 0.067, 0.133, 0.33];

// ---------- Key & Camelot helpers ----------

/** Format as short notation: `{ tonic: 9, mode: 'minor' }` -> `"Am"`, C major -> `"C"`. */
export function keyShort(k: Key): string {
  return `${NOTE_NAMES[k.tonic]}${k.mode === 'minor' ? 'm' : ''}`;
}

/** Format as full notation: `"A minor"`, `"C major"`. */
export function keyLong(k: Key): string {
  return `${NOTE_NAMES[k.tonic]} ${k.mode}`;
}

/** Camelot wheel code: C major -> `"8B"`, A minor -> `"8A"`. */
export function camelot(k: Key): string {
  const major = k.mode === 'major' ? k.tonic : (k.tonic + 3) % 12;
  return `${((major * 7) % 12 + 7) % 12 + 1}${k.mode === 'major' ? 'B' : 'A'}`;
}

/** Camelot wheel neighbors that mix harmonically (same, -1, +1, relative major/minor). */
export function compatibleCamelots(k: Key): { same: string; down: string; up: string; relative: string } {
  const major = k.mode === 'major' ? k.tonic : (k.tonic + 3) % 12;
  const num = ((major * 7) % 12 + 7) % 12 + 1;
  const letter = k.mode === 'major' ? 'B' : 'A';
  const other = k.mode === 'major' ? 'A' : 'B';
  const prev = num === 1 ? 12 : num - 1;
  const next = num === 12 ? 1 : num + 1;
  return { same: `${num}${letter}`, down: `${prev}${letter}`, up: `${next}${letter}`, relative: `${num}${other}` };
}

/** Relative major or minor key (e.g. A minor <-> C major). */
export function relative(k: Key): Key {
  return k.mode === 'major' ? { tonic: (k.tonic + 9) % 12, mode: 'minor' } : { tonic: (k.tonic + 3) % 12, mode: 'major' };
}

/** Transpose a key by an integer number of semitones. */
export function transpose(k: Key, semitones: number): Key {
  return { tonic: (((k.tonic + semitones) % 12) + 12) % 12, mode: k.mode };
}

/** Parse `"Am"`, `"F#"`, `"Bbm"`, `"C#m"`, `"Db"` into a `Key`, or `null` if invalid. */
export function parseKey(s: string | null | undefined): Key | null {
  const m = /^([A-G])([#b]?)(m?)$/.exec((s ?? '').trim());
  if (!m) return null;
  const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1] as 'C'];
  const tonic = (base + (m[2] === '#' ? 1 : m[2] === 'b' ? 11 : 0)) % 12;
  return { tonic, mode: m[3] ? 'minor' : 'major' };
}

/** Compute tap tempo from a sequence of timestamps (ms). Resets after pauses > `maxGapMs`. */
export function computeTapBpm(timestampsMs: readonly number[], maxGapMs = 2500): { bpm: number; taps: number } | null {
  if (timestampsMs.length < 2) return null;
  let start = 0;
  for (let i = 1; i < timestampsMs.length; i++) {
    if (timestampsMs[i] - timestampsMs[i - 1] > maxGapMs) start = i;
  }
  const run = timestampsMs.slice(start);
  if (run.length < 2) return null;
  const recent = run.slice(-9);
  const span = recent[recent.length - 1] - recent[0];
  if (span <= 0) return null;
  const avgMs = span / (recent.length - 1);
  const raw = 60_000 / avgMs;
  if (!Number.isFinite(raw) || raw < 20 || raw > 360) return null;
  return { bpm: Math.round(raw * 10) / 10, taps: run.length };
}

/** Format BPM alongside its half-time and double-time alternatives. */
export function formatBpm(bpm: number): { main: string; half: string; double: string } {
  const nearInt = Math.abs(bpm - Math.round(bpm)) < 0.25;
  const base = nearInt ? Math.round(bpm) : Math.round(bpm * 10) / 10;
  const fmt = (v: number) => Number(v.toFixed(2)).toString();
  return { main: fmt(base), half: fmt(base / 2), double: fmt(base * 2) };
}

// ---------- Signal preparation & FFT ----------

/**
 * Downmix to mono and resample/decimate to `ANALYZE_RATE` (11,025 Hz).
 * For 44,100 Hz input uses an exact 4x box-filter decimation; for other
 * sample rates (such as 48,000 Hz) applies box-averaged linear resampling.
 */
export function toAnalysisMono(audio: AudioInput, maxSeconds = MAX_ANALYZE_SECONDS): Float32Array {
  const sr = audio.sampleRate ?? DEFAULT_SAMPLE_RATE;
  if (!Number.isFinite(sr) || sr <= 0) {
    throw new RangeError(`Invalid sampleRate: ${sr}`);
  }
  const right = audio.right;
  const rawLen = right ? Math.min(audio.left.length, right.length) : audio.left.length;
  const n = Math.min(rawLen, Math.floor(maxSeconds * sr));

  if (Math.abs(sr - DEFAULT_SAMPLE_RATE) < 1) {
    const out = new Float32Array(Math.floor(n / DECIMATE));
    for (let i = 0; i < out.length; i++) {
      let s = 0;
      const o = i * DECIMATE;
      if (right) {
        for (let j = 0; j < DECIMATE; j++) s += audio.left[o + j] + right[o + j];
        out[i] = s / (2 * DECIMATE);
      } else {
        for (let j = 0; j < DECIMATE; j++) s += audio.left[o + j];
        out[i] = s / DECIMATE;
      }
    }
    return out;
  }

  const ratio = sr / ANALYZE_RATE;
  const outLen = Math.floor(n / ratio);
  const out = new Float32Array(outLen);
  const sampleAt = (idx: number) => (right ? 0.5 * (audio.left[idx] + right[idx]) : audio.left[idx]);

  if (ratio > 1) {
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(n, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += sampleAt(j);
      out[i] = sum / (end - start);
    }
  } else {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = sampleAt(idx);
      const b = idx + 1 < n ? sampleAt(idx + 1) : a;
      out[i] = a + (b - a) * frac;
    }
  }
  return out;
}

class Radix2Fft {
  readonly n: number;
  private rev: Uint32Array;
  private cos: Float64Array;
  private sin: Float64Array;
  readonly window: Float64Array;
  readonly re: Float64Array;
  readonly im: Float64Array;

  constructor(n: number) {
    this.n = n;
    const bits = Math.log2(n);
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((-2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((-2 * Math.PI * i) / n);
    }
    this.window = new Float64Array(n);
    for (let i = 0; i < n; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
  }

  magnitudes(x: Float32Array, from: number, mag: Float64Array): void {
    const { n, re, im, rev } = this;
    for (let i = 0; i < n; i++) {
      const v = from + i < x.length ? x[from + i] * this.window[i] : 0;
      re[rev[i]] = v;
      im[rev[i]] = 0;
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const c = this.cos[k * step];
          const s = this.sin[k * step];
          const a = start + k;
          const b = a + half;
          const tr = re[b] * c - im[b] * s;
          const ti = re[b] * s + im[b] * c;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    for (let k = 0; k < n / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
  }
}

type Progress = (fraction: number) => void;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

// ---------- Tempo ----------

const ONSET_N = 1024;
const ONSET_HOP = 128;
/** Onset envelope frame rate (~86.13 fps at 11,025 Hz). */
export const ONSET_FPS = ANALYZE_RATE / ONSET_HOP;
const BPM_MIN = 60;
const BPM_MAX = 200;

/** Onset strength per frame: positive change of the log spectrum with local mean removed. */
export async function onsetEnvelope(x: Float32Array, onProgress?: Progress): Promise<Float32Array> {
  const fft = new Radix2Fft(ONSET_N);
  const bins = ONSET_N / 2;
  const frames = Math.max(0, Math.floor((x.length - ONSET_N) / ONSET_HOP) + 1);
  const env = new Float32Array(frames);
  let prev = new Float64Array(bins);
  let cur = new Float64Array(bins);
  for (let f = 0; f < frames; f++) {
    fft.magnitudes(x, f * ONSET_HOP, cur);
    let flux = 0;
    for (let k = 1; k < bins; k++) {
      const l = Math.log1p(100 * cur[k]);
      const d = l - prev[k];
      if (f > 0 && d > 0) flux += d;
      cur[k] = l;
    }
    env[f] = flux;
    [prev, cur] = [cur, prev];
    if (f % 512 === 511) {
      onProgress?.(f / frames);
      await tick();
    }
  }
  const w = Math.round(ONSET_FPS / 2);
  const out = new Float32Array(frames);
  let sum = 0;
  const cs = new Float64Array(frames + 1);
  for (let i = 0; i < frames; i++) {
    sum += env[i];
    cs[i + 1] = sum;
  }
  for (let i = 0; i < frames; i++) {
    const a = Math.max(0, i - w);
    const b = Math.min(frames, i + w + 1);
    out[i] = Math.max(0, env[i] - (cs[b] - cs[a]) / (b - a));
  }
  return out;
}

/** Estimate tempo in BPM (60..200) from an onset strength envelope. */
export function tempoFromEnvelope(env: Float32Array, fps = ONSET_FPS): number {
  const maxLag = Math.ceil((4 * 60 * fps) / BPM_MIN) + 2;
  const n = env.length;
  if (n < maxLag * 2) return 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += env[i];
  mean /= n;
  const e = new Float64Array(n);
  for (let i = 0; i < n; i++) e[i] = env[i] - mean;
  const ac = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = lag; i < n; i++) s += e[i] * e[i - lag];
    ac[lag] = s / (n - lag);
  }
  const at = (lag: number) => {
    const i = Math.floor(lag);
    const f = lag - i;
    return i + 1 <= maxLag ? ac[i] * (1 - f) + ac[i + 1] * f : 0;
  };
  let best = 0;
  let bestScore = -Infinity;
  for (let bpm = BPM_MIN; bpm <= BPM_MAX + 1e-9; bpm += 0.05) {
    const period = (60 * fps) / bpm;
    const comb = at(period) + 0.5 * at(2 * period) + 0.33 * at(3 * period) + 0.25 * at(4 * period);
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    const score = comb * (0.5 + 0.5 * prior);
    if (score > bestScore) {
      bestScore = score;
      best = bpm;
    }
  }
  return Math.round(best * 10) / 10;
}

// ---------- Musical key ----------

const KEY_N = 8192;
const KEY_HOP = 4096;
const F_LO = 65;
const F_HI = 2100;

export interface HistogramOptions {
  /** Number of harmonic sub-octaves to credit for each spectral peak (default 4). */
  harmonics: number;
  /** Geometric decay per harmonic (default 0.6). */
  decay: number;
}

export const HISTOGRAM_DEFAULTS: HistogramOptions = { harmonics: 4, decay: 0.6 };

/** 120-bin fine pitch-class histogram folded across octaves (bin i = pitch class i/10, 0 = C). */
export async function pitchHistogram(
  x: Float32Array,
  onProgress?: Progress,
  opts: HistogramOptions = HISTOGRAM_DEFAULTS,
): Promise<Float64Array> {
  const fft = new Radix2Fft(KEY_N);
  const mag = new Float64Array(KEY_N / 2);
  const fine = new Float64Array(120);
  const kLo = Math.ceil((F_LO * KEY_N) / ANALYZE_RATE);
  const kHi = Math.floor((F_HI * KEY_N) / ANALYZE_RATE);
  const where = new Float64Array(kHi + 1);
  for (let k = kLo; k <= kHi; k++) {
    const midi = 69 + 12 * Math.log2((k * ANALYZE_RATE) / KEY_N / 440);
    where[k] = (((midi % 12) + 12) % 12) * 10;
  }
  const frames = Math.max(0, Math.floor((x.length - KEY_N) / KEY_HOP) + 1);
  for (let f = 0; f < frames; f++) {
    fft.magnitudes(x, f * KEY_HOP, mag);
    let top = 0;
    for (let k = kLo; k <= kHi; k++) top = Math.max(top, mag[k]);
    if (top < 1e-3) continue;
    for (let k = kLo + 1; k < kHi; k++) {
      if (mag[k] <= mag[k - 1] || mag[k] < mag[k + 1]) continue;
      const v = mag[k] / top;
      for (let h = 1; h <= opts.harmonics; h++) {
        const pos = (where[k] - 120 * Math.log2(h) + 1200) % 120;
        const i = Math.floor(pos);
        const frac = pos - i;
        const w = v * opts.decay ** (h - 1);
        fine[i % 120] += w * (1 - frac);
        fine[(i + 1) % 120] += w * frac;
      }
    }
    if (f % 64 === 63) {
      onProgress?.(f / frames);
      await tick();
    }
  }
  return fine;
}

/** Estimate tuning offset in semitones (-0.5..0.5) and fold the 120-bin histogram to 12 chroma classes. */
export function chromaFromHistogram(fine: Float64Array): { chroma: Float64Array; tuning: number } {
  let c = 0;
  let s = 0;
  for (let i = 0; i < 120; i++) {
    const a = (2 * Math.PI * i) / 10;
    c += fine[i] * Math.cos(a);
    s += fine[i] * Math.sin(a);
  }
  const tuning = Math.atan2(s, c) / (2 * Math.PI);
  const chroma = new Float64Array(12);
  for (let i = 0; i < 120; i++) {
    const v = i / 10 - tuning;
    const p = Math.round(v);
    const dev = v - p;
    chroma[((p % 12) + 12) % 12] += fine[i] * Math.cos(Math.PI * dev) ** 2;
  }
  return { chroma, tuning };
}

function pearson(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/** Rank all 24 major and minor keys by Pearson correlation, highest first. */
export function rankKeys(chroma: ArrayLike<number>): KeyGuess[] {
  const out: KeyGuess[] = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const [mode, profile] of [['major', MAJOR], ['minor', MINOR]] as const) {
      const rotated = Array.from({ length: 12 }, (_, i) => profile[(i - tonic + 12) % 12]);
      out.push({ tonic, mode, score: pearson(chroma, rotated) });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

// ---------- Top-level API ----------

export class AnalyzeError extends Error {
  readonly reason: 'short' | 'silent';
  constructor(reason: 'short' | 'silent') {
    super(reason === 'short' ? 'Audio must be at least 10 seconds long.' : 'Audio appears to be silent.');
    this.name = 'AnalyzeError';
    this.reason = reason;
  }
}

/** Detect BPM, musical key, tuning offset, and confidence margin from PCM audio. */
export async function analyze(audio: AudioInput, options: AnalyzeOptions = {}): Promise<Analysis> {
  const { onProgress, maxSeconds = MAX_ANALYZE_SECONDS, histogram = HISTOGRAM_DEFAULTS } = options;
  const x = toAnalysisMono(audio, maxSeconds);
  const seconds = x.length / ANALYZE_RATE;
  if (seconds < MIN_ANALYZE_SECONDS) throw new AnalyzeError('short');

  let peak = 0;
  for (let i = 0; i < x.length; i += 7) peak = Math.max(peak, Math.abs(x[i]));
  if (peak < 1e-3) throw new AnalyzeError('silent');

  const env = await onsetEnvelope(x, (f) => onProgress?.(f * 0.6));
  const bpm = tempoFromEnvelope(env);
  const fine = await pitchHistogram(x, (f) => onProgress?.(0.6 + f * 0.4), histogram);
  const { chroma, tuning } = chromaFromHistogram(fine);
  const ranked = rankKeys(chroma);
  onProgress?.(1);

  return {
    bpm,
    key: ranked[0],
    runnerUp: ranked[1],
    keyMargin: ranked[0].score - ranked[1].score,
    tuningOffset: Math.round(tuning * 1000) / 1000,
    seconds,
  };
}

/** Convenience wrapper for Web Audio API `AudioBuffer` objects. */
export async function analyzeAudioBuffer(buffer: AudioBufferLike, options?: AnalyzeOptions): Promise<Analysis> {
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : undefined;
  return analyze({ left, right, sampleRate: buffer.sampleRate }, options);
}
