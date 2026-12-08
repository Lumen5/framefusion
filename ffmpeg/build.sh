#!/usr/bin/env bash

set -euo pipefail

FFMPEG_VERSION="n5.1.4"

if [ $# -ne 1 ]; then
    echo "Usage: $0 <output-dir>" >&2
    exit 1
fi

mkdir -p "$1"
OUTPUT_DIR="$(cd "$1" && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT

if command -v nproc > /dev/null; then
    NPROC="$(nproc)"
else
    NPROC="$(sysctl -n hw.ncpu)"
fi

echo "Downloading FFmpeg ${FFMPEG_VERSION}..."
curl -fsSL "https://github.com/FFmpeg/FFmpeg/archive/refs/tags/${FFMPEG_VERSION}.tar.gz" | tar -xz -C "${WORK_DIR}" --strip-components=1
cd "${WORK_DIR}"

CONFIGURE_FLAGS=(
    --prefix="${OUTPUT_DIR}"
    --disable-shared
    --enable-static
    --enable-gpl
    --enable-postproc
    --enable-libvpx
    --disable-programs
    --disable-doc
    --disable-htmlpages
    --disable-manpages
    --disable-podpages
    --disable-txtpages
    --enable-pic
    --disable-debug
    --disable-stripping
    --disable-asm
    --extra-cflags="-fPIC -DPIC"
    --extra-cxxflags="-fPIC -DPIC"
    --disable-autodetect
    --enable-iconv
)

case "$(uname -s)" in
    Darwin)
        export MACOSX_DEPLOYMENT_TARGET=15.0
        CONFIGURE_FLAGS+=(
            --enable-zlib
            --enable-bzlib
            --enable-securetransport
            --enable-videotoolbox
            --enable-audiotoolbox
            --enable-avfoundation
            --enable-coreimage
            --enable-appkit
        )
        ;;
    Linux)
        CONFIGURE_FLAGS+=(
            --enable-v4l2-m2m
            --extra-ldflags="-fPIC -Wl,--Bsymbolic -Wl,--allow-multiple-definition"
        )
        ;;
esac

echo "Configuring FFmpeg..."
./configure "${CONFIGURE_FLAGS[@]}"

echo "Building FFmpeg..."
make -j"${NPROC}"
make install

echo "FFmpeg static libraries installed in ${OUTPUT_DIR}."
