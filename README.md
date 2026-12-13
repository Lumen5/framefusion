# Framefusion

Dump mp4 frames at specific times in node.

Framefusion is an experimental mp4 frame extraction library with its own native FFmpeg bindings (originally ported from [beamcoder](https://github.com/Streampunk/beamcoder)).


## Installation

On install, `prebuild-install` downloads a prebuilt native addon for Node 20, 22 or 24 from the matching GitHub release. Prebuilds are built by CI and attached to the release when it is published.

If no prebuild matches, or with `npm_config_build_from_source=@lumen5/framefusion`, the install compiles the addon with `node-gyp` against static FFmpeg 9.1 libraries in `deps/ffmpeg`. Those libraries are downloaded from the same GitHub release, or built from source with [ffmpeg/build.sh](ffmpeg/build.sh) when the release has no matching archive. A system FFmpeg is not used.

Supported platforms: Linux x64, Linux arm64, macOS arm64 (macOS 15 or later).

Build requirements for compiling from source: Python 3, a C++ toolchain, `curl`, `pkg-config`, a static `libvpx`, a static OpenSSL 3, on Linux `clang` to compile FFmpeg's CUDA filters, and on Linux x64 `nasm`.

## Mac

```
brew install libvpx openssl@3 pkg-config
yarn install
```

## Linux

```
sudo apt-get install -y build-essential python3 curl pkg-config libvpx-dev libssl-dev nasm clang
yarn install
```

## FFmpeg

[ffmpeg/build.sh](ffmpeg/build.sh) is the only place where the FFmpeg version and `configure` flags are defined. Autodetection is disabled, so the result does not depend on what is installed on the build machine.

- `yarn build:ffmpeg` builds FFmpeg from source into `deps/ffmpeg`.
- `yarn build:native` rebuilds only the native addon.
- `yarn build:prebuilds` builds prebuild archives into `prebuilds/`.

Archives of the FFmpeg libraries are named after a hash of the `ffmpeg/` directory. Any change there makes CI and installs build FFmpeg again instead of reusing old libraries.

The GitHub release tag must equal the `version` in `package.json` (no `v` prefix).

# Installing in a project

```bash
yarn add @lumen5/framefusion
```

# Example usage

```typescript
import { createExtractor } from '@lumen5/framefusion';

const inputFile = './video.mp4';

async function run() {
    const extractor = await createExtractor({
        inputFile,
    });

    // Get frame at a specific time (in seconds)
    const imageData = await extractor.getImageDataAtTime(2.0);

    // Do something with frame data
    console.log(imageData);
}

run();
```

## Output pixel formats

By default (`outputPixelFormat: 'rgba'`) frames are converted to `rgba`.

With `outputPixelFormat: 'original'` frames come out in the format the decoder produces, without a conversion on the CPU: for example `yuv420p` for H.264, `yuva420p` for VP8 and VP9 with an alpha channel, and `nv12` with NVDEC. The one exception is 10-bit NVDEC output, which is converted from `p010le` to `yuv420p10le`. Each entry of `frame.data` holds exactly `linesize × rows` bytes of one plane.

## NVIDIA hardware decoding

Pass `useNvidiaDecoderIfAvailable: true` to decode on an NVIDIA GPU with NVDEC when it is available. It is off by default.

```typescript
const extractor = await createExtractor({
    inputFile,
    useNvidiaDecoderIfAvailable: true,
});
```

Call `prepareNvidiaDecoding()` early to open the CUDA device in the background; it resolves with whether NVDEC is available.

NVDEC is used for H.264, HEVC, AV1, MPEG-1, MPEG-2, MPEG-4 Part 2 and VC-1 streams in `yuv420p`, `yuvj420p` or `yuv420p10le`. VP8 and VP9 keep using libvpx, which decodes their alpha channel. Frames are copied back to system memory. Decoders share one CUDA context per process.

With `outputPixelFormat: 'original'`, 8-bit video decoded with NVDEC comes out as `nv12` instead of `yuv420p`, with the same pixels. Streams that do not signal a colour range come out as `tv` instead of `unknown`. The `rgba` output is identical to software decoding.

Only the Linux builds include NVDEC. They load `libcuda.so.1` and `libnvcuvid.so.1` from the NVIDIA driver at runtime. When the codec or pixel format is not supported, or the decoder cannot be opened (no NVIDIA driver or GPU, or on macOS), framefusion decodes in software. A failed open also logs a warning.

## Uploading NVDEC frames to WebGL

On Linux, frames decoded with NVDEC can go straight into WebGL textures without leaving the GPU. This needs a Vulkan layer in the GPU process of the browser that renders with ANGLE on Vulkan: the layer listens on a Unix socket, hands each extractor a ring of GPU buffers, and copies a ring slot into a texture when the page uploads from a pixel unpack buffer with the matching row length.

Pass the layer's socket as `frameUploadSocket`:

```javascript
const extractor = await createExtractor({
    inputFileOrUrl: '/path/to/video.mp4',
    useNvidiaDecoderIfAvailable: true,
    frameUploadSocket: '/run/frame-upload.sock',
});
const frame = await extractor.frameAtTime(1.5);
```

`frameAtTime` resolves with the frame at that time, or `null` when there is none. Both kinds of frame carry `width`, `height`, `format`, `best_effort_timestamp` and the ffmpeg colour fields `color_primaries`, `color_trc`, `colorspace` and `color_range`:

- `{ memory: 'cpu', data, linesize, ... }` holds the planes in system memory, in the extractor's `outputPixelFormat`.
- `{ memory: 'gpu', handle, format: 'rgba', ... }` is a frame converted to RGBA on the GPU and copied into the next ring slot. Extractors give these when `uploadsFrames` is true, that is when the stream decodes with NVDEC into `nv12`.

framefusion converts these frames from NV12 with FFmpeg's `scale_cuda` filter, using the colour matrix and range of the frame. Upload a GPU frame into an `RGBA8` texture of `width` by `height` with `texSubImage2D` from a bound `PIXEL_UNPACK_BUFFER` and `UNPACK_ROW_LENGTH` set to `width` plus `handle`. The buffer must hold `(width + 1023) * height` texels. Upload every frame you get, in order: a slot is written again only after the texture copy of the frame four uploads earlier has run on the GPU.

## Decoding ahead

When frames are requested in order, the extractor can decode the next frames in the background while the caller works on the current one. This is on by default when a stream decodes with NVDEC and off for software decoding. Pass `decodeAhead: true` or `false` to choose, or limits to turn it on with them:

```javascript
const extractor = await createExtractor({
    inputFileOrUrl: '/path/to/video.mp4',
    useNvidiaDecoderIfAvailable: true,
    decodeAhead: { maxFrames: 8, maxBytes: 64 * 1024 * 1024 },
});
```

The queue starts one frame deep. Each time a request has to wait for a frame that is still decoding, the queue grows by one frame, up to `maxFrames` (8 by default). When the queue stays full for 60 requests in a row, it shrinks by one frame. Decoding pauses while the queued frames reach `maxBytes` (64 MiB by default), counted from the frame size and pixel format. A seek backwards, a jump of more than 3 seconds, the end of the stream and `dispose()` stop decoding ahead and release the queued frames.

`extractor.decodeAheadStats` is `null` when decoding ahead is off. Otherwise it counts the packets served from the queue already decoded (`hits`), the ones a request waited for while they were decoding ahead (`waits`, with the total `waitMs`) and the ones decoded on request while nothing decoded ahead, as after a seek (`misses`). It also gives the current and largest `depth` and the frames and bytes the queue holds.

For a complete working project (with package.json, vite config, typescript config), see here: https://github.com/Lumen5/framefusion/tree/main/examples/mini-framefusion-example

# Running test

Make sure you run node 24 or higher.

```bash
nvm use 24
yarn install && yarn run test-ui
```

# Philosophy

We want to limit framefusion to 2 simple roles:

 1. Extracting frames from videos
 2. Combining frames into a video

We want to design the API to be as minimal as possible to achieve these two goals.

We also want to build the library in a way that we can provide different backends to acheive these goals, but still keep a similar interface.

# Where we are with the philosophy currently

Only point 1 is implemented so far (Extracting frames from videos).

We also only provide one FFmpeg backend and we still have to figure out how we can swap backends. This could be through different npm packages.

# Contributing

Make sure you follow our [code of conduct](CODE_OF_CONDUCT.md).

Additionally, make sure that any code and video samples you add to the repo are in the public domain or compatible with our [GPLv3 license](LICENSE).

It's preferable to build new test videos to avoid committing copyrighted videos that might have been encountered in production environments.
