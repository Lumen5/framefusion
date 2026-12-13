#!/usr/bin/env bash

set -euo pipefail

FFMPEG_VERSION="n9.1"
NV_CODEC_HEADERS_VERSION="n12.1.14.0"

if [ $# -ne 1 ]; then
    echo "Usage: $0 <output-dir>" >&2
    exit 1
fi

mkdir -p "$1"
OUTPUT_DIR="$(cd "$1" && pwd)"
WORK_DIR="$(mktemp -d)"
PATCHES_DIR="$(cd "$(dirname "$0")" && pwd)/patches"
trap 'rm -rf "${WORK_DIR}"' EXIT

if command -v nproc > /dev/null; then
    NPROC="$(nproc)"
else
    NPROC="$(sysctl -n hw.ncpu)"
fi

echo "Downloading FFmpeg ${FFMPEG_VERSION}..."
mkdir -p "${WORK_DIR}/ffmpeg"
curl -fsSL "https://github.com/FFmpeg/FFmpeg/archive/refs/tags/${FFMPEG_VERSION}.tar.gz" | tar -xz -C "${WORK_DIR}/ffmpeg" --strip-components=1

for PATCH in "${PATCHES_DIR}"/*.patch; do
    echo "Applying $(basename "${PATCH}")..."
    patch -p1 -d "${WORK_DIR}/ffmpeg" < "${PATCH}"
done

CONFIGURE_FLAGS=(
    --prefix="${OUTPUT_DIR}"
    --disable-shared
    --enable-static
    --enable-gpl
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
    --extra-cflags="-fPIC -DPIC"
    --extra-cxxflags="-fPIC -DPIC"
    --disable-autodetect
    --enable-iconv
    --enable-version3
    --enable-openssl
)

case "$(uname -s)" in
    Darwin)
        export MACOSX_DEPLOYMENT_TARGET=15.0
        export PKG_CONFIG_PATH="$(brew --prefix openssl@3)/lib/pkgconfig${PKG_CONFIG_PATH:+:${PKG_CONFIG_PATH}}"
        CONFIGURE_FLAGS+=(
            --enable-zlib
            --enable-bzlib
            --enable-videotoolbox
            --enable-audiotoolbox
            --enable-avfoundation
            --enable-coreimage
            --enable-appkit
        )
        ;;
    Linux)
        echo "Installing nv-codec-headers ${NV_CODEC_HEADERS_VERSION}..."
        mkdir -p "${WORK_DIR}/nv-codec-headers"
        curl -fsSL "https://github.com/FFmpeg/nv-codec-headers/archive/refs/tags/${NV_CODEC_HEADERS_VERSION}.tar.gz" | tar -xz -C "${WORK_DIR}/nv-codec-headers" --strip-components=1
        make -C "${WORK_DIR}/nv-codec-headers" PREFIX="${WORK_DIR}/nv-codec-headers-install" install
        export PKG_CONFIG_PATH="${WORK_DIR}/nv-codec-headers-install/lib/pkgconfig${PKG_CONFIG_PATH:+:${PKG_CONFIG_PATH}}"
        CONFIGURE_FLAGS+=(
            --enable-v4l2-m2m
            --enable-ffnvcodec
            --enable-cuvid
            --enable-cuda-llvm
            --nvccflags="--cuda-gpu-arch=sm_60 -O2"
            --extra-ldflags="-fPIC -Wl,--Bsymbolic -Wl,--allow-multiple-definition"
        )
        ;;
esac

echo "Configuring FFmpeg..."
cd "${WORK_DIR}/ffmpeg"
./configure "${CONFIGURE_FLAGS[@]}"

echo "Building FFmpeg..."
make -j"${NPROC}"
make install

OPENSSL_LIB_DIR="$(pkg-config --variable=libdir openssl)"
cp "${OPENSSL_LIB_DIR}/libssl.a" "${OPENSSL_LIB_DIR}/libcrypto.a" "${OUTPUT_DIR}/lib/"

if [ "$(uname -s)" = Linux ]; then
    cp -R "${WORK_DIR}/nv-codec-headers-install/include/ffnvcodec" "${OUTPUT_DIR}/include/"
fi

echo "FFmpeg static libraries installed in ${OUTPUT_DIR}."
