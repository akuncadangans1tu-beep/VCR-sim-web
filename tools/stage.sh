#!/usr/bin/env bash
# Assemble the deployable static site into site/ (web/* + the wasm engine).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p site
cp web/index.html web/styles.css web/vcr.js web/renderers.js web/app.js web/engine-worker.js web/mp4mux.js site/
cp dist/vcr_engine.wasm site/
echo "==> staged site/ ($(du -sh site | cut -f1))"
ls -la site
