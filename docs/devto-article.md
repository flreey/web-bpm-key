---
title: "Detecting Musical BPM, Key, and Camelot Codes in the Browser in 350 Lines of Zero-Dependency TypeScript"
published: false
description: "How we built a tiny MIT-licensed musical BPM and key detector for Web Audio without AGPL WASM bundles or server uploads — plus a CC0 benchmark dataset."
tags: webdev, typescript, opensource, audio
---

If you have ever tried adding **BPM (tempo)** and **musical key** detection to a web app, you usually run into an awkward choice:

1. **Upload the user's audio to a backend** running Python/librosa or FFmpeg — slow, expensive, and bad for privacy.
2. **Ship a heavyweight WASM library like `essentia.js`** — great algorithms, but it comes with a multi-megabyte bundle and an **AGPL license** that does not fit cleanly into commercial or closed-source web apps.

While building the free browser-based [BPM & Key Finder](https://removevocals.app/key-bpm-finder) at RemoveVocals, we decided to write a clean, self-contained DSP implementation in pure TypeScript with **zero dependencies**. We just open-sourced it under the **MIT license** as [`web-bpm-key`](https://github.com/flreey/web-bpm-key) (`npm install web-bpm-key`), along with a CC0 audio benchmark on Hugging Face ([`flreey/web-bpm-key-benchmark`](https://huggingface.co/datasets/flreey/web-bpm-key-benchmark)).

Here is how the math works and the three practical traps we had to solve so it behaves reliably on real songs.

---

## 1. Decimate First — You Do Not Need 44.1 kHz

Musical tempo lives in the **1–3.3 Hz** range (60–200 BPM). Pitch classes and their lower harmonics live between **65 Hz and 2.1 kHz**. Running giant FFTs at 44.1 kHz or 48 kHz wastes 75% of your CPU budget on high frequencies that only add noise.

Downmixing to mono and box-filtering down to **11,025 Hz** cuts compute by 4× while keeping the exact frequency band we care about. On macOS and mobile browsers where `AudioContext` defaults to 48 kHz, we resample to 11,025 Hz before analysis so every downstream frequency bin stays identical.

---

## 2. Tempo: Log-Spectrum Onset Flux + 4-Multiple Beat Comb

Energy-only beat detectors get fooled by sustained bass notes and loud synths. Instead, we compute a 1024-point Hann-windowed FFT every 128 samples (~86.1 frames/sec) and take the **positive log-spectrum flux**:

```ts
const l = Math.log1p(100 * magnitude[k]);
const d = l - prev[k];
if (d > 0) flux += d;
```

Then:
1. Subtract a local 1-second moving average (computed in O(N) with a prefix sum) so quiet verses and loud choruses contribute evenly.
2. Compute autocorrelation across lags covering 4 beats at 60 BPM.
3. Sweep candidate tempos from **60 to 200 BPM in 0.05 BPM steps**, scoring each with a **4-harmonic beat comb** (`1× + 0.5× + 0.33× + 0.25×` lag) and a mild Gaussian prior centered at 120 BPM.

> **Practical UI note:** Tempo octave ambiguity (e.g., 174 BPM drum & bass vs. 87 BPM half-time) is an inherent property of rhythm, not just a bug. `formatBpm(result.bpm)` always returns `main`, `half`, and `double` so your UI can show both clearly.

---

## 3. Musical Key: Fine Pitch Histogram + Tuning Compensation

A naive 12-bin chroma extractor breaks on two real-world cases:

1. **Slightly detuned recordings** (old vinyl rips, tape speed drift, or songs tuned to A=432 Hz instead of A=440 Hz).
2. **Strong overtones** — a loud C note creates a strong 3rd harmonic at G, which can fool a plain chroma vector into guessing G major instead of C major.

To fix both in ~70 lines of TypeScript:

- We use a **120-bin pitch-class histogram** (10 bins per semitone, 0.1-semitone resolution) over spectral peaks from 65 Hz to 2.1 kHz.
- For each spectral peak, we credit not just its own pitch class, but also its **2nd–4th sub-harmonics** (`120 * log2(h)`) with geometric decay (`0.6^(h-1)`), so a note's overtones reinforce its fundamental instead of voting for the fifth.
- We estimate the global tuning offset via the **circular mean** of the 120-bin histogram (`atan2(s, c) / 2π`), shift the bins back to concert pitch, and fold smoothly into 12 chroma classes.
- Finally, we correlate the 12-element chroma vector against **Temperley's (2005) Kostka-Payne major and minor profiles** across all 24 keys. In our testing, Temperley profiles consistently outperformed classic Krumhansl-Kessler profiles on modern pop/rock/hip-hop tracks.

We also return `runnerUp` and `keyMargin` (the correlation gap between #1 and #2) so callers know when a song is harmonically ambiguous, plus built-in **Camelot wheel** mapping (`8A`, `8B`) and harmonic mixing neighbors (`compatibleCamelots`).

---

## 4. Usage in a Browser App

```ts
import {
  analyzeAudioBuffer,
  camelot,
  compatibleCamelots,
  formatBpm,
  keyLong,
} from 'web-bpm-key';

const ctx = new AudioContext();
const audioBuffer = await ctx.decodeAudioData(await file.arrayBuffer());

const res = await analyzeAudioBuffer(audioBuffer, {
  onProgress: (p) => console.log(`${Math.round(p * 100)}%`),
});

console.log(formatBpm(res.bpm));           // { main: "120", half: "60", double: "240" }
console.log(keyLong(res.key));             // "A minor"
console.log(camelot(res.key));             // "8A"
console.log(compatibleCamelots(res.key));  // { same: "8A", down: "7A", up: "9A", relative: "8B" }
```

The analysis yields to the event loop every 512 onset frames and 64 key frames, so UI progress bars stay responsive even if you run it on the main thread without setting up a Web Worker.

---

## Benchmark & Try It Live

- **GitHub (MIT):** [github.com/flreey/web-bpm-key](https://github.com/flreey/web-bpm-key)
- **npm:** [npmjs.com/package/web-bpm-key](https://www.npmjs.com/package/web-bpm-key) (`npm install web-bpm-key`)
- **CC0 Benchmark Dataset (14 synthetic ground-truth tracks + 4 CC0 real songs):** [huggingface.co/datasets/flreey/web-bpm-key-benchmark](https://huggingface.co/datasets/flreey/web-bpm-key-benchmark)
- **Try it in your browser (no install, no upload):** [removevocals.app/key-bpm-finder](https://removevocals.app/key-bpm-finder)

If you test it on tricky genres (jazz, polyrhythms, microtonal recordings), feel free to open an issue with sample measurements — happy to compare notes!
