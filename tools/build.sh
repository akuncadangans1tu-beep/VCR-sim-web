#!/usr/bin/env bash
# Build the vcr-sim engine to wasm32-wasi using the Zig toolchain (bundled
# clang + wasi-libc + libc++). Emscripten is not required.
#
# Usage:
#   tools/build.sh [output-dir]        (default: dist)
#
# Zig is resolved from: $ZIG, node_modules/@oven/zig-linux-x64, or PATH.
set -euo pipefail

cd "$(dirname "$0")/.."
OUT="${1:-dist}"
mkdir -p "$OUT"

# --- locate zig ------------------------------------------------------------
ZIG=""
if [[ -n "${ZIG:-}" ]]; then
  ZIG="$ZIG"
elif [[ -x node_modules/@oven/zig-linux-x64/zig ]]; then
  ZIG="node_modules/@oven/zig-linux-x64/zig"
elif command -v zig >/dev/null 2>&1; then
  ZIG="$(command -v zig)"
else
  echo "error: zig not found. Install it with:" >&2
  echo "  npm install @oven/zig-linux-x64  (or set ZIG=/path/to/zig)" >&2
  exit 1
fi

# --- compile the engine -----------------------------------------------------
# Single-threaded std replacements come from src/cpp/vcr_threads.h, which
# is force-included; exception runtime stubs live in src/cpp/abi_stubs.cpp
# (see that file for why abort-stub EH is sufficient here).
# -ffunction-sections/-fdata-sections + --gc-sections + --strip-all shrink
# the module from ~5.6 MB to ~0.64 MB (most of libc++ is dead code for this
# engine) — much faster to download and compile in the browser, same speed.
CXXFLAGS=(
  -target wasm32-wasi
  -O3
  -ffast-math
  -std=c++17
  -msimd128
  -ffunction-sections
  -fdata-sections
  -include vcr_threads.h
  -DPOCKETFFT_NO_MULTITHREADING
  -Isrc/cpp
  -Wl,--gc-sections
  -Wl,--strip-all
)

echo "==> compiling engine to wasm32-wasi ($("$ZIG" version))"
"$ZIG" c++ "${CXXFLAGS[@]}" \
  src/cpp/vcr_core.cpp \
  src/cpp/vcr_audio.cpp \
  src/cpp/wasm_binding.cpp \
  src/cpp/abi_stubs.cpp \
  -o "$OUT/vcr_engine.wasm"

echo "==> build ok: $OUT/vcr_engine.wasm ($(du -h "$OUT/vcr_engine.wasm" | cut -f1))"
