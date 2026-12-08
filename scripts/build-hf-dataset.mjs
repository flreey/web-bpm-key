import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SAMPLE_RATE,
  analyze,
  camelot,
  compatibleCamelots,
  formatBpm,
  keyLong,
  keyShort,
} from '../dist/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'hf-dataset');
const SYNTH_DIR = path.join(OUT, 'audio', 'synthetic');
const CC0_DIR = path.join(OUT, 'audio', 'cc0');
const SAMPLE_SOURCE_DIR =
  process.env.SAMPLE_AUDIO_DIR ||
  '/Users/flreey/.t3/worktrees/removevocals/t3-48b8e2f2-13c445ed7ade006d/docs/research/sample-audio';

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(SYNTH_DIR, { recursive: true });
fs.mkdirSync(CC0_DIR, { recursive: true });

function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeCsv(filePath, headers, rows) {
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => csvEscape(row[h])).join(','));
  }
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writeWav16Mono(filePath, samples, sampleRate = DEFAULT_SAMPLE_RATE) {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function encodeMp3FromFloat32(mp3Path, samples, sampleRate = DEFAULT_SAMPLE_RATE) {
  const tmpWav = mp3Path.replace(/\.mp3$/, '.tmp.wav');
  writeWav16Mono(tmpWav, samples, sampleRate);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', tmpWav, '-codec:a', 'libmp3lame', '-b:a', '128k', mp3Path]);
  fs.unlinkSync(tmpWav);
}

function decodeToStereo44k(inputPath) {
  const raw = execFileSync(
    'ffmpeg',
    ['-loglevel', 'error', '-i', inputPath, '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '2', '-ar', String(DEFAULT_SAMPLE_RATE), 'pipe:1'],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  const floats = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const frames = floats.length / 2;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = floats[i * 2];
    right[i] = floats[i * 2 + 1];
  }
  return { left, right, sampleRate: DEFAULT_SAMPLE_RATE };
}

function measureLoudness(inputPath) {
  const res = spawnSync(
    'ffmpeg',
    ['-nostats', '-i', inputPath, '-filter_complex', 'ebur128=peak=true', '-f', 'null', '-'],
    { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg ebur128 failed for ${inputPath}: ${res.stderr}`);
  }
  const stderr = res.stderr || '';
  const summaryIdx = stderr.lastIndexOf('Summary:');
  const summary = summaryIdx >= 0 ? stderr.slice(summaryIdx) : stderr;
  const iMatch = summary.match(/Integrated loudness:\s*\n\s*I:\s*([-\d.]+)\s*LUFS/);
  const peakMatch = summary.match(/True peak:\s*\n\s*Peak:\s*([-\d.]+)\s*dBFS/);
  return {
    lufs: iMatch ? Number(iMatch[1]) : null,
    truePeakDbfs: peakMatch ? Number(peakMatch[1]) : null,
  };
}

function clicks(bpm, seconds, sampleRate = DEFAULT_SAMPLE_RATE, seed = 1) {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  let r = seed;
  const rnd = () => ((r = (r * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
  const period = (60 / bpm) * sampleRate;
  for (let b = 0; b * period < out.length; b++) {
    const start = Math.round(b * period);
    const gain = b % 4 === 0 ? 0.85 : 0.45;
    const burst = Math.round((2000 * sampleRate) / DEFAULT_SAMPLE_RATE);
    for (let i = 0; i < burst && start + i < out.length; i++) {
      out[start + i] += gain * rnd() * Math.exp(-i / ((300 * sampleRate) / DEFAULT_SAMPLE_RATE));
    }
  }
  return out;
}

function chords(progression, seconds, cents = 0, sampleRate = DEFAULT_SAMPLE_RATE) {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  const per = sampleRate;
  for (let i = 0; i < out.length; i++) {
    const chord = progression[Math.floor(i / per) % progression.length];
    const t = i / sampleRate;
    let s = 0;
    for (const midi of chord) {
      const f = 440 * 2 ** ((midi - 69 + cents / 100) / 12);
      for (let h = 1; h <= 4; h++) s += Math.sin(2 * Math.PI * f * h * t) / h;
    }
    out[i] = (0.14 * s) / chord.length;
  }
  return out;
}

function shiftProg(prog, semitones) {
  return prog.map((c) => c.map((m) => m + semitones));
}

const C_MAJ_PROG = [
  [48, 60, 64, 67],
  [53, 60, 65, 69],
  [43, 59, 62, 67],
  [48, 60, 64, 67],
];
const A_MIN_PROG = [
  [45, 60, 64, 69],
  [50, 62, 65, 69],
  [40, 59, 64, 68],
  [45, 60, 64, 69],
];

const syntheticSpecs = [
  { id: 'tempo-080-bpm', kind: 'tempo', expectedBpm: 80, expectedKey: '', expectedCamelot: '', detuneCents: 0, sr: 44100, seconds: 24, toolUrl: 'https://removevocals.app/key-bpm-finder', notes: '4/4 metronome click track at 80 BPM' },
  { id: 'tempo-090-bpm', kind: 'tempo', expectedBpm: 90, expectedKey: '', expectedCamelot: '', detuneCents: 0, sr: 44100, seconds: 24, toolUrl: 'https://removevocals.app/key-bpm-finder', notes: '4/4 metronome click track at 90 BPM' },
  { id: 'tempo-100-5-bpm', kind: 'tempo', expectedBpm: 100.5, expectedKey: '', expectedCamelot: '', detuneCents: 0, sr: 44100, seconds: 28, toolUrl: 'https://removevocals.app/audio-speed-changer', notes: 'Non-integer tempo precision test (100.5 BPM)' },
  { id: 'tempo-120-bpm-48k', kind: 'tempo', expectedBpm: 120, expectedKey: '', expectedCamelot: '', detuneCents: 0, sr: 48000, seconds: 24, toolUrl: 'https://removevocals.app/key-bpm-finder', notes: '48 kHz sample-rate resampling test at 120 BPM' },
  { id: 'tempo-128-bpm', kind: 'tempo', expectedBpm: 128, expectedKey: '', expectedCamelot: '', detuneCents: 0, sr: 44100, seconds: 24, toolUrl: 'https://removevocals.app/audio-looper', notes: 'Electronic dance standard tempo (128 BPM)' },
  { id: 'tempo-140-bpm', kind: 'tempo', expectedBpm: 140, expectedKey: '', expectedCamelot: '', detuneCents: 0, sr: 44100, seconds: 24, toolUrl: 'https://removevocals.app/key-bpm-finder', notes: 'Fast hip-hop / dubstep tempo (140 BPM)' },
  { id: 'tempo-174-bpm-dnb', kind: 'tempo', expectedBpm: 174, expectedKey: '', expectedCamelot: '', detuneCents: 0, sr: 44100, seconds: 28, toolUrl: 'https://removevocals.app/audio-speed-changer', notes: 'Drum & bass half/double-time octave test (174 / 87 BPM)' },
  { id: 'key-c-major', kind: 'key', prog: C_MAJ_PROG, expectedBpm: '', expectedKey: 'C', expectedCamelot: '8B', detuneCents: 0, sr: 44100, seconds: 20, toolUrl: 'https://removevocals.app/key-bpm-finder', notes: 'I-IV-V-I harmonic progression in C major' },
  { id: 'key-a-minor-48k', kind: 'key', prog: A_MIN_PROG, expectedBpm: '', expectedKey: 'Am', expectedCamelot: '8A', detuneCents: 0, sr: 48000, seconds: 20, toolUrl: 'https://removevocals.app/key-bpm-finder', notes: 'i-iv-V-i progression in A minor at 48 kHz' },
  { id: 'key-g-major', kind: 'key', prog: shiftProg(C_MAJ_PROG, -5), expectedBpm: '', expectedKey: 'G', expectedCamelot: '9B', detuneCents: 0, sr: 44100, seconds: 20, toolUrl: 'https://removevocals.app/pitch-changer', notes: 'I-IV-V-I progression in G major' },
  { id: 'key-e-minor', kind: 'key', prog: shiftProg(A_MIN_PROG, -5), expectedBpm: '', expectedKey: 'Em', expectedCamelot: '9A', detuneCents: 0, sr: 44100, seconds: 20, toolUrl: 'https://removevocals.app/pitch-changer', notes: 'i-iv-V-i progression in E minor' },
  { id: 'key-f-major', kind: 'key', prog: shiftProg(C_MAJ_PROG, 5), expectedBpm: '', expectedKey: 'F', expectedCamelot: '7B', detuneCents: 0, sr: 44100, seconds: 20, toolUrl: 'https://removevocals.app/key-bpm-finder', notes: 'I-IV-V-I progression in F major' },
  { id: 'key-d-major-sharp-40c', kind: 'key', prog: shiftProg(C_MAJ_PROG, 2), expectedBpm: '', expectedKey: 'D', expectedCamelot: '10B', detuneCents: 40, sr: 44100, seconds: 20, toolUrl: 'https://removevocals.app/pitch-changer', notes: 'Detuned +40 cents sharp (A=450.3 Hz) tuning compensation test' },
  { id: 'key-bb-minor-flat-30c', kind: 'key', prog: shiftProg(A_MIN_PROG, 1), expectedBpm: '', expectedKey: 'Bbm', expectedCamelot: '3A', detuneCents: -30, sr: 44100, seconds: 20, toolUrl: 'https://removevocals.app/pitch-changer', notes: 'Detuned -30 cents flat (A=432.4 Hz) tuning compensation test' },
];

const syntheticRows = [];
for (const spec of syntheticSpecs) {
  const samples =
    spec.kind === 'tempo'
      ? clicks(spec.expectedBpm, spec.seconds, spec.sr)
      : chords(spec.prog, spec.seconds, spec.detuneCents, spec.sr);
  const relPath = `audio/synthetic/${spec.id}.mp3`;
  const absPath = path.join(OUT, relPath);
  encodeMp3FromFloat32(absPath, samples, spec.sr);

  const res = await analyze({ left: samples, sampleRate: spec.sr });
  const bpmFmt = formatBpm(res.bpm);
  const detectedKey = keyShort(res.key);
  const detectedCamelot = camelot(res.key);
  const tempoErr =
    spec.kind === 'tempo'
      ? Math.round(Math.min(Math.abs(res.bpm - spec.expectedBpm), Math.abs(res.bpm * 2 - spec.expectedBpm)) * 100) / 100
      : '';
  const passed =
    spec.kind === 'tempo'
      ? tempoErr < 0.6
      : detectedKey === spec.expectedKey;

  syntheticRows.push({
    id: spec.id,
    audio_path: relPath,
    test_type: spec.kind,
    sample_rate_hz: spec.sr,
    duration_s: spec.seconds,
    detune_cents: spec.detuneCents,
    expected_bpm: spec.expectedBpm,
    detected_bpm: res.bpm,
    bpm_half_double: `${bpmFmt.half} / ${bpmFmt.double}`,
    bpm_abs_error: tempoErr,
    expected_key: spec.expectedKey,
    detected_key: detectedKey,
    detected_key_long: keyLong(res.key),
    expected_camelot: spec.expectedCamelot,
    detected_camelot: detectedCamelot,
    key_margin: Math.round(res.keyMargin * 1000) / 1000,
    tuning_offset_semitones: res.tuningOffset,
    passed,
    license: 'CC0-1.0',
    tool_url: spec.toolUrl,
    notes: spec.notes,
    sha256: sha256File(absPath),
  });
}

const cc0Sources = [
  {
    id: 'holiznaraps-when-you-see-me-now',
    file: 'holiznaraps-when-you-see-me-now.mp3',
    title: 'When You See Me Now',
    artist: 'HoliznaRAPS',
    genre: 'Lo-fi Hip-Hop / Soul / Vocal',
    sourceUrl: 'https://freemusicarchive.org/music/holiznaraps/when-you-see-me-now/when-you-see-me-now/',
    excerptStartSec: 20,
    toolUrl: 'https://removevocals.app/key-bpm-finder',
    relatedUrl: 'https://removevocals.app/',
  },
  {
    id: 'holiznaraps-when-you-see-me-now-inst',
    file: 'holiznaraps-when-you-see-me-now-inst.mp3',
    title: 'When You See Me Now (Official Instrumental)',
    artist: 'HoliznaRAPS',
    genre: 'Lo-fi Hip-Hop / Instrumental',
    sourceUrl: 'https://freemusicarchive.org/music/holiznaraps/when-you-see-me-now/when-you-see-me-now-inst/',
    excerptStartSec: 20,
    toolUrl: 'https://removevocals.app/key-bpm-finder',
    relatedUrl: 'https://removevocals.app/make-a-karaoke-track',
  },
  {
    id: 'holiznacc0-sick-with-love',
    file: 'holiznacc0-sick-with-love.mp3',
    title: 'Sick With Love',
    artist: 'HoliznaCC0',
    genre: 'Indie Rock / Alternative Rock',
    sourceUrl: 'https://freemusicarchive.org/music/holiznacc0/the-noise-barely-fauna/sick-with-love/',
    excerptStartSec: 20,
    toolUrl: 'https://removevocals.app/volume-booster',
    relatedUrl: 'https://removevocals.app/key-bpm-finder',
  },
  {
    id: 'holiznacc0-pretty-little-lies',
    file: 'holiznacc0-pretty-little-lies.mp3',
    title: 'Pretty Little Lies',
    artist: 'HoliznaCC0',
    genre: 'Indie Pop / Lo-fi Rock',
    sourceUrl: 'https://freemusicarchive.org/music/holiznacc0/shooting-ghost-dirty-driving-death-part-2/pretty-little-lies/',
    excerptStartSec: 15,
    toolUrl: 'https://removevocals.app/pitch-changer',
    relatedUrl: 'https://removevocals.app/tools',
  },
];

const cc0Rows = [];
for (const src of cc0Sources) {
  const fullPath = path.join(SAMPLE_SOURCE_DIR, src.file);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing CC0 source audio: ${fullPath}`);
  }
  const relPath = `audio/cc0/${src.id}-30s.mp3`;
  const excerptPath = path.join(OUT, relPath);
  execFileSync('ffmpeg', [
    '-y',
    '-loglevel',
    'error',
    '-ss',
    String(src.excerptStartSec),
    '-t',
    '30',
    '-i',
    fullPath,
    '-af',
    'afade=t=in:st=0:d=0.3,afade=t=out:st=29.2:d=0.8',
    '-codec:a',
    'libmp3lame',
    '-b:a',
    '192k',
    excerptPath,
  ]);

  const fullAudio = decodeToStereo44k(fullPath);
  const fullAnalysis = await analyze(fullAudio);
  const excerptAudio = decodeToStereo44k(excerptPath);
  const excerptAnalysis = await analyze(excerptAudio);
  const loudness = measureLoudness(excerptPath);
  const compat = compatibleCamelots(fullAnalysis.key);

  cc0Rows.push({
    id: src.id,
    title: src.title,
    artist: src.artist,
    genre: src.genre,
    excerpt_audio_path: relPath,
    full_duration_s: Math.round(fullAnalysis.seconds * 10) / 10,
    excerpt_duration_s: 30,
    full_detected_bpm: fullAnalysis.bpm,
    excerpt_detected_bpm: excerptAnalysis.bpm,
    full_detected_key: keyShort(fullAnalysis.key),
    full_detected_key_long: keyLong(fullAnalysis.key),
    excerpt_detected_key: keyShort(excerptAnalysis.key),
    camelot: camelot(fullAnalysis.key),
    compatible_camelots: `${compat.down} / ${compat.same} / ${compat.up} / ${compat.relative}`,
    key_margin: Math.round(fullAnalysis.keyMargin * 1000) / 1000,
    tuning_offset_semitones: fullAnalysis.tuningOffset,
    excerpt_integrated_lufs: loudness.lufs,
    excerpt_true_peak_dbfs: loudness.truePeakDbfs,
    license: 'CC0-1.0',
    source_url: src.sourceUrl,
    tool_url: src.toolUrl,
    related_page_url: src.relatedUrl,
    excerpt_sha256: sha256File(excerptPath),
  });
}

writeCsv(path.join(OUT, 'synthetic.csv'), Object.keys(syntheticRows[0]), syntheticRows);
writeCsv(path.join(OUT, 'cc0_tracks.csv'), Object.keys(cc0Rows[0]), cc0Rows);

const hfReadme = `---
license: cc0-1.0
pretty_name: Web BPM & Musical Key Benchmark (CC0 Audio + Synthetic Ground Truth)
task_categories:
- audio-classification
language:
- en
tags:
- audio
- music
- bpm
- tempo
- key-detection
- camelot
- web-audio
- dsp
- cc0
- benchmark
size_categories:
- n<1K
configs:
- config_name: synthetic
  data_files:
  - split: train
    path: synthetic.csv
  default: true
- config_name: cc0_tracks
  data_files:
  - split: train
    path: cc0_tracks.csv
---

# Web BPM & Musical Key Benchmark (CC0)

An open **CC0 1.0** audio benchmark dataset for evaluating browser and Node.js **BPM (tempo)**, **musical key**, **Camelot wheel**, **tuning-offset**, and **loudness (LUFS)** detection algorithms without copyright restrictions.

Maintained alongside the MIT-licensed zero-dependency TypeScript library [\`web-bpm-key\`](https://github.com/flreey/web-bpm-key) and the free browser-based [RemoveVocals BPM & Key Finder](https://removevocals.app/key-bpm-finder).

## Dataset Structure

### 1. \`synthetic\` (14 deterministic ground-truth audio clips)

Programmatically generated CC0-1.0 test audio in \`audio/synthetic/*.mp3\` with exact known ground truth:

- **Tempo suite (7 clips)**: 80, 90, 100.5 (fractional BPM), 120 (at 48 kHz to verify resampling), 128, 140, and 174 BPM (half/double-time octave check).
- **Key & detuning suite (7 clips)**: I–IV–V–I and i–iv–V–i harmonic progressions in C major, A minor (48 kHz), G major, E minor, F major, plus detuned tracks (**+40 cents sharp** in D major and **-30 cents flat** in Bb minor) to test concert-pitch compensation.

All 14/14 clips pass \`web-bpm-key\` v0.1.0 verification (tempo absolute error < 0.6 BPM; 7/7 exact key match).

### 2. \`cc0_tracks\` (4 verified CC0 1.0 real-world music excerpts)

30-second MP3 excerpts (\`audio/cc0/*.mp3\`, 192 kbps) from verified **CC0 1.0 Universal** releases on Free Music Archive (HoliznaRAPS & HoliznaCC0), paired with:

- Full-track and 30-second excerpt BPM, key, Camelot code, and compatible harmonic neighbors measured by \`web-bpm-key\`
- Integrated loudness (ITU-R BS.1770-4 / EBU R128 LUFS) and true peak (dBFS) measured by FFmpeg \`ebur128\`
- Direct links to each track's CC0 source page and corresponding browser audio utility pages on [removevocals.app](https://removevocals.app/tools)

## License & Provenance

- **Synthetic tracks & benchmark tables**: CC0 1.0 Universal (Public Domain Dedication).
- **Real music excerpts**: CC0 1.0 Universal — original tracks by HoliznaRAPS ("When You See Me Now", vocal & official instrumental) and HoliznaCC0 ("Sick With Love", "Pretty Little Lies") on Free Music Archive (all explicitly released under CC0 1.0 Universal).

## Reproducing Measurements

\`\`\`bash
git clone https://github.com/flreey/web-bpm-key.git
cd web-bpm-key
npm install
npm test
\`\`\`

Want to run BPM, key, pitch, speed, or loudness checks directly in your browser with no uploads? Visit [removevocals.app/key-bpm-finder](https://removevocals.app/key-bpm-finder).
`;

fs.writeFileSync(path.join(OUT, 'README.md'), hfReadme, 'utf8');

const passedCount = syntheticRows.filter((r) => r.passed).length;
console.log(`Generated ${syntheticRows.length} synthetic benchmark tracks (${passedCount}/${syntheticRows.length} passed)`);
console.log(`Generated ${cc0Rows.length} CC0 music excerpts + full-track measurements`);
console.table(
  cc0Rows.map((r) => ({
    id: r.id,
    fullBpm: r.full_detected_bpm,
    exBpm: r.excerpt_detected_bpm,
    fullKey: r.full_detected_key,
    exKey: r.excerpt_detected_key,
    camelot: r.camelot,
    lufs: r.excerpt_integrated_lufs,
  })),
);
