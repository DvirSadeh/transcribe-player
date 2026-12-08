# נגן תמלול — Transcribe Player (PWA)

Static, no-build Progressive Web App for transcribing music by ear. Hebrew RTL UI; time axis/waveform stay LTR.
Works offline after first load (service worker). Installable on Android via Chrome → "Add to Home screen / Install app".

## Live
https://dvirsadeh.github.io/transcribe-player/ (GitHub Pages, deployed from the `main` branch root).
All paths are relative, so the app, manifest and service worker work under the `/transcribe-player/` subpath.

## Run locally
    python3 -m http.server 8765    # from this folder, then open http://localhost:8765/
(Needs http(s) — not file:// — for the AudioWorklet, service worker and YouTube embed. Install on a phone requires HTTPS hosting.)

## Files
- `index.html`, `styles.css` — UI (dark, mobile-first, sticky waveform + bottom transport bar)
- `app.js` — UI, waveform/overview canvas, gestures, Web Audio graph (filters/EQ/limiter/analyser), IndexedDB persistence, Media Session, keyboard shortcuts, share/file launch
- `engine-worklet.js` — AudioWorklet engine: sample-accurate A-B loop, gap/count-in, slow-down ladder, SoundTouch time-stretch + pitch, channel modes
- `youtube.js` — YouTube mode via the official IFrame Player API only (no downloading)
- `db.js` — IndexedDB helper; `sw.js` — offline cache + Web Share Target receiver
- `manifest.webmanifest`, `icons/` — install metadata (share_target, file_handlers, launch_handler)
- `vendor/soundtouch.js` — soundtouchjs 0.3.0 (LGPL-2.1, see `vendor/SOUNDTOUCH-LICENSE.txt`)

## Audio chain
engine (worklet: loop → SoundTouch → channel mode) → high-pass → low-pass → focus band-pass(+make-up gain) → 5-band EQ → volume (0–400%) → limiter → analyser → output.
At exactly 100% speed and 0 pitch the worklet bypasses SoundTouch (bit-clean playback).

Tests live in `/workspace/transcribe-player-test/` (`node serve.mjs` then `node test.mjs`, `node share-test.mjs`).
