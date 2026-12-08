# Launch & DR Distribution Checklist (`web-bpm-key` + HF Benchmark)

> Strict boundary: ZERO vocal-separation engine code, model selection, quantization, or cloud pipeline details appear anywhere in these public assets.

## 1. GitHub Public Repo (`flreey/web-bpm-key`)
- Local path: `/Users/flreey/Projects/web-bpm-key`
- License: MIT
- Homepage URL: `https://removevocals.app/key-bpm-finder`
- Topics: `bpm`, `key-detection`, `camelot-wheel`, `web-audio`, `typescript`, `dsp`, `audio-analysis`, `zero-dependency`, `mit`
- Commands (after owner approval):
  ```bash
  cd /Users/flreey/Projects/web-bpm-key
  git init -b main
  git add .
  git commit -m "Initial release: zero-dependency MIT BPM, key & Camelot detection (v0.1.0)"
  gh repo create flreey/web-bpm-key --public --source=. --remote=origin --push \
    --description "Zero-dependency musical BPM, key, Camelot wheel & tap-tempo detection for Browser and Node.js (MIT)" \
    --homepage "https://removevocals.app/key-bpm-finder"
  ```

## 2. Hugging Face Dataset (`flreey/web-bpm-key-benchmark`, DR 92)
- Local staged folder: `/Users/flreey/Projects/web-bpm-key/hf-dataset`
- License: CC0-1.0
- Configs:
  - `synthetic` (`synthetic.csv` + 14 deterministic MP3 test clips: tempo 80–174 BPM, 48 kHz resampling, 7 musical keys incl. +40c/-30c detuning)
  - `cc0_tracks` (`cc0_tracks.csv` + 4 verified CC0 1.0 HoliznaRAPS / HoliznaCC0 30s excerpts with measured full-track & excerpt BPM/key/Camelot/LUFS)
- Viewer URL columns (`tool_url`, `related_page_url`) point directly to live landing pages on `removevocals.app` (`/key-bpm-finder`, `/pitch-changer`, `/audio-speed-changer`, `/volume-booster`, `/audio-looper`, `/tools`, `/`).
- Commands (after owner approval):
  ```bash
  hf repo create flreey/web-bpm-key-benchmark --repo-type dataset
  hf upload flreey/web-bpm-key-benchmark /Users/flreey/Projects/web-bpm-key/hf-dataset . --repo-type dataset
  ```
- Post-upload verification: check `https://huggingface.co/datasets/flreey/web-bpm-key-benchmark/viewer/synthetic` and `.../viewer/cc0_tracks` once `datasets-server` finishes indexing (~1–3 min).

## 3. npm Package (`web-bpm-key`)
- Package name `web-bpm-key` verified available (HTTP 404 on npm registry).
- Needs owner `npm login` first (currently `no npm auth` in shell), then:
  ```bash
  cd /Users/flreey/Projects/web-bpm-key
  npm pack --dry-run
  npm publish --access public
  ```

## 4. High-DR Dofollow & Open-Source Directory Follow-ups (via `bl` pool)
1. **DEV.to** (`dofollow` verified in `bl` DB): publish `docs/devto-article.md` under account `flreey` (tags: `webdev`, `typescript`, `opensource`, `audio`).
2. **Open-source directories** (unlocked by public MIT repo):
   - `ossdrop.com` (`dofollow` verified in `bl` DB)
   - `alternativeto.net` / `openalternative.co` / `libhunt.com` / `saashub.com`
   - GitHub `awesome-web-audio`, `awesome-audio-visualization`, `awesome-music-dsp`, `awesome-typescript` PRs
3. **Community amplification** (for natural blog / newsletter `dofollow` pickups):
   - Hacker News (`Show HN: Zero-dependency MIT BPM, key & Camelot detector in 350 lines of TypeScript`)
   - Reddit `r/webdev`, `r/typescript`, `r/WeAreTheMusicMakers`
