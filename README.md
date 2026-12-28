# VCR-sim-web

📼 The full [vcr-sim](https://github.com/cheezitburger/vcr-sim-newer) VHS engine — every line of the C++ core — compiled to **WebAssembly** and running entirely in the browser. No install, no server-side anything. Just open the page and break a tape.

**Live site:** GitHub Pages (deployed by `.github/workflows/pages.yml` on every push to `main`).

## Rendering backends

The engine emits 720×480 frames at 29.97 fps. The page presents them through the best backend available, with automatic fallback:

| Backend   | Path                                                                 |
|-----------|----------------------------------------------------------------------|
| WebGPU    | texture upload + fullscreen-triangle pipeline                       |
| WebGL2    | RGB8 texture straight from wasm memory, R/B swizzle in GLSL         |
| WebGL     | same trick on WebGL1                                                |
| CPU       | Canvas2D with a BGR→RGBA swap                                       |

The wasm module is built with Zig (clang + wasi-libc + libc++) targeting `wasm32-wasi` with SIMD128 and `-O3 -ffast-math`, so it stays fast even on older laptops. Single-threaded compat shims (`src/cpp/vcr_threads.h`) replace `std::thread`/`mutex`/`future` — see that file for details. Exceptions abort instead of unwinding (`src/cpp/abi_stubs.cpp`): the engine never throws deliberately, so this costs nothing in practice.

## Features

- **6 tape presets** (clean → chewed), 1–8 copy generations, macrovision toggle
- **102 live parameters** in panels mirroring the Android app (tape / vcr / deck options / sound / 5 crease slots / advanced)
- **Damage buttons**: mistrack, smear, crease, dropouts
- **Sources**: built-in test signal, any video file (decoded in-page to YUV420 and fed to the engine), your webcam — or simply drag & drop / paste a video anywhere on the page
- **VHS audio**: 48 kHz degradation chain (hiss, wow & flutter, muffle, rips) via AudioWorklet
- **Export**: one click renders the output as fast as possible to an MP4 file (720×480 H.264, plus VHS audio when enabled; file/camera sources use realtime capture)
- Aspect modes: fit (4:3) / stretch / fill-crop

## Build & run locally

```sh
npm ci            # installs the pinned Zig toolchain
npm run build     # C++ -> dist/vcr_engine.wasm
npm run smoke     # headless sanity check of the engine in Node
npm run dev       # stage site/ and serve on http://localhost:8000
```

## Layout

```
src/cpp/     engine core (vcr_core, vcr_audio), wasm binding, ABI shims
web/         index.html, styles.css, app.js (UI/loop/sources/audio)
             vcr.js (loader + WASI shim), renderers.js (GPU/CPU presenters)
tools/       build.sh (zig build), stage.sh (assemble site), smoke.mjs
dist/        build output (gitignored)
site/        staged static site (gitignored)
```

## Credits

Original engine: [cheezitburger/vcr-sim-newer](https://github.com/cheezitburger/vcr-sim-newer) (Android). This repo is a web port — same engine, browser-native delivery.
