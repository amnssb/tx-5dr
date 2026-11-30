#!/usr/bin/env bash
# Build libspeex 1.2.1 + RCForb packet exports for WebAssembly.
# Usage: ./build_speex_wasm.sh [build_dir] [out_dir]
# Requires emcc/emconfigure on PATH (emsdk), curl, tar, sha256sum, sed.
#
# Note: this machine has no GNU make, so configure runs with dependency
# tracking disabled and the sources are compiled in one emcc invocation.

set -euo pipefail

SPEEX_VERSION="1.2.1"
SPEEX_URL="https://downloads.xiph.org/releases/speex/speex-${SPEEX_VERSION}.tar.gz"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="${1:-$HERE/build}"
OUT_DIR="${2:-$HERE/dist}"

mkdir -p "$BUILD_DIR" "$OUT_DIR"
cd "$BUILD_DIR"

if ! command -v emcc >/dev/null 2>&1; then
  echo "emcc not found; activate emsdk first (source \$EMSDK/emsdk_env.sh)" >&2
  exit 2
fi

if [ ! -f "speex-${SPEEX_VERSION}.tar.gz" ]; then
  curl --fail --location --retry 3 -o "speex-${SPEEX_VERSION}.tar.gz" "$SPEEX_URL"
fi

TARBALL_SHA256="$(sha256sum "speex-${SPEEX_VERSION}.tar.gz" | awk '{print $1}')"
echo "speex tarball sha256: $TARBALL_SHA256"

rm -rf "speex-${SPEEX_VERSION}"
tar xzf "speex-${SPEEX_VERSION}.tar.gz"

(
  cd "speex-${SPEEX_VERSION}"
  emconfigure bash ./configure --disable-shared --enable-static --disable-dependency-tracking
  # WASM has no SSE; configure detects the x86 host and enables it.
  sed -i 's|#define _USE_SSE /\*\*/|/* #undef _USE_SSE */|' config.h
  grep -q '_USE_SSE' config.h
)

SRC_FILES="$(ls "speex-${SPEEX_VERSION}"/libspeex/*.c | grep -v '/testenc')"

EXPORTS='["_malloc","_free","_speex_js_decoder_create","_speex_js_decoder_frame_size","_speex_js_decoder_destroy","_speex_js_decode","_speex_js_decode_packet","_speex_js_encoder_create","_speex_js_encoder_frame_size","_speex_js_encoder_destroy","_speex_js_encode"]'
RUNTIME='["HEAP16","HEAPU8"]'

# shellcheck disable=SC2086
emcc "$HERE/speex_js_packet.c" $SRC_FILES \
  -O3 -DHAVE_CONFIG_H \
  -I"speex-${SPEEX_VERSION}" \
  -I"speex-${SPEEX_VERSION}/include" \
  -I"speex-${SPEEX_VERSION}/libspeex" \
  -lm \
  -sWASM=1 \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sENVIRONMENT=web,node \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=16777216 \
  -sFILESYSTEM=0 \
  -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS="$EXPORTS" \
  -sEXPORTED_RUNTIME_METHODS="$RUNTIME" \
  -o "$OUT_DIR/speex-rcforb.js"

JS_SHA256="$(sha256sum "$OUT_DIR/speex-rcforb.js" | awk '{print $1}')"
WASM_SHA256="$(sha256sum "$OUT_DIR/speex-rcforb.wasm" | awk '{print $1}')"
EMCC_VERSION="$(emcc --version | head -1)"

cat > "$OUT_DIR/BUILD_INFO.json" <<EOF
{
  "speexVersion": "${SPEEX_VERSION}",
  "speexUrl": "${SPEEX_URL}",
  "speexTarballSha256": "${TARBALL_SHA256}",
  "emcc": "${EMCC_VERSION}",
  "builtAtUtc": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "exports": ${EXPORTS},
  "buildNotes": "emconfigure bash ./configure --disable-shared --enable-static --disable-dependency-tracking; _USE_SSE undefined in config.h; testenc*.c excluded; direct emcc link",
  "files": {
    "speex-rcforb.js": { "sha256": "${JS_SHA256}" },
    "speex-rcforb.wasm": { "sha256": "${WASM_SHA256}" }
  }
}
EOF

echo "built: $OUT_DIR/speex-rcforb.js"
echo "wasm sha256: $WASM_SHA256"
