# web-bpm-key

Zero-dependency musical **BPM**, **key**, **Camelot wheel**, and **tap-tempo** detection for the browser (Web Audio API) and Node.js — MIT licensed.

**Live online tool:** [removevocals.app/key-bpm-finder](https://removevocals.app/key-bpm-finder) (runs this library locally in your browser; nothing is uploaded)  
**npm package:** [web-bpm-key](https://www.npmjs.com/package/web-bpm-key) · **Benchmark dataset (CC0 1.0):** [flreey/web-bpm-key-benchmark](https://huggingface.co/datasets/flreey/web-bpm-key-benchmark)

## Why this library exists

Most browser-side key/BPM packages either pull in large WASM bundles under **AGPL** (which cannot be bundled cleanly into commercial or closed-source web apps) or wrap heavy native binaries that only work on a server.

`web-bpm-key` is ~350 lines of strict, zero-dependency TypeScript under the **MIT license**:

- **Zero runtime dependencies** (~4 KB minified + gzipped)
- **Browser + Node.js / Workers**: pass a Web Audio `AudioBuffer` directly, or raw `Float32Array` PCM at any sample rate (44.1 kHz, 48 kHz, etc.)
- **Tempo detection (60–200 BPM)**: log-spectrum onset flux (~86 fps) → autocorrelation → 4-multiple beat comb on a 0.05 BPM grid, plus half-time / double-time formatting
- **Key detection (24 major/minor keys)**: 120-bin fine pitch-class histogram (65 Hz–2.1 kHz) with harmonic sub-octave weighting, automatic tuning-offset compensation (handles recordings tuned sharp or flat of A=440 Hz), and Temperley (2005) profile correlation
- **DJ / music helpers**: Camelot wheel codes (`8A`, `8B`), harmonic neighbors (`compatibleCamelots`), key parsing (`"Bbm"`, `"F#"`), transposition, relative major/minor, and tap tempo

## Install

```bash
npm install web-bpm-key
```

## Quick start (Browser Web Audio API)

```ts
import {
  analyzeAudioBuffer,
  camelot,
  compatibleCamelots,
  formatBpm,
  keyLong,
  keyShort,
} from 'web-bpm-key';

const audioCtx = new AudioContext();
const arrayBuffer = await file.arrayBuffer();
const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);

const result = await analyzeAudioBuffer(audioBuffer, {
  onProgress: (fraction) => console.log(`${Math.round(fraction * 100)}%`),
});

console.log({
  bpm: formatBpm(result.bpm),               // { main: "120", half: "60", double: "240" }
  key: keyLong(result.key),                 // "A minor"
  short: keyShort(result.key),              // "Am"
  camelot: camelot(result.key),             // "8A"
  mixWith: compatibleCamelots(result.key),  // { same: "8A", down: "7A", up: "9A", relative: "8B" }
  runnerUp: keyShort(result.runnerUp),      // "C"
  confidenceMargin: result.keyMargin,       // correlation gap to runner-up
  tuningSemitones: result.tuningOffset,     // deviation from A=440 Hz
});
```

## Raw PCM usage (Node.js / Web Workers)

```ts
import { analyze, keyShort, camelot } from 'web-bpm-key';

const result = await analyze({
  left: leftChannelFloat32,
  right: rightChannelFloat32, // optional (mono works too)
  sampleRate: 48_000,         // defaults to 44100
});

console.log(result.bpm, keyShort(result.key), camelot(result.key));
```

## Tap tempo & key utilities

```ts
import { computeTapBpm, parseKey, transpose, relative, camelot } from 'web-bpm-key';

// Tap tempo (resets automatically after pauses > 2500 ms)
const tap = computeTapBpm([0, 500, 1000, 1500, 2000]);
// -> { bpm: 120, taps: 5 }

// Key theory helpers
const k = parseKey('Am')!;
transpose(k, 2);     // B minor
relative(k);         // C major
camelot(k);          // "8A"
```

## How it works

1. **Mono downmix & decimation to 11,025 Hz** — keeps all rhythmic onsets and fundamental/harmonic pitch content up to 2.1 kHz while cutting FFT work by 4x.
2. **Tempo** — computes a 1024-point Hann-windowed FFT every 128 samples (~86.1 fps), takes positive log-spectrum flux, removes the local 1-second mean, runs autocorrelation, and scores candidate tempos on a 0.05 BPM grid with a 4-multiple beat comb (`1x, 2x, 3x, 4x`) and a mild Gaussian prior around 120 BPM.
3. **Musical key** — runs an 8192-point FFT (hop 4096) across 65 Hz–2.1 kHz, picks spectral peaks, folds them into a 120-bin pitch-class histogram (10 bins per semitone) while crediting 2nd–4th sub-harmonics with geometric decay (`0.6^(h-1)`), estimates global tuning offset via circular mean, collapses to 12 pitch classes, and ranks all 24 keys by Pearson correlation against Temperley's (2005) Kostka-Payne profiles.
4. **Main-thread friendly** — yields every 512 onset frames and 64 key frames so UI animations stay responsive even without a Web Worker.

## Limits & caveats

- Clips shorter than **10 seconds** throw `AnalyzeError('short')`; silent clips throw `AnalyzeError('silent')`.
- Tracks longer than **10 minutes** are analyzed on their first 600 seconds by default (configurable via `maxSeconds`).
- Fast genres such as drum & bass (e.g., 174 BPM) can legitimately resolve to half-time (87 BPM); use `formatBpm(result.bpm)` to present half-time and double-time alongside the main estimate.
- Modal, atonal, or heavily modulated tracks will produce a low `keyMargin` — inspect `runnerUp` when `keyMargin < 0.05`.

## Try it online & related browser audio tools

Want to test it immediately on your own MP3, WAV, M4A, or FLAC without installing anything? Try the live web tool at [RemoveVocals BPM & Key Finder](https://removevocals.app/key-bpm-finder), part of the free browser-based audio toolkit at [removevocals.app](https://removevocals.app/tools) (including [Pitch Changer](https://removevocals.app/pitch-changer), [Audio Speed Changer](https://removevocals.app/audio-speed-changer), and [Volume Booster](https://removevocals.app/volume-booster)).

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT © [RemoveVocals](https://removevocals.app)
