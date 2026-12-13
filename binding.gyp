{
  "variables": {
    "ffmpeg_dir%": "<(module_root_dir)/deps/ffmpeg"
  },
  "targets": [{
    "target_name": "framefusion",
    "sources": [
      "native/addon.cc",
      "native/common.cc",
      "native/decoder.cc",
      "native/demuxer.cc",
      "native/filterer.cc",
      "native/media.cc"
    ],
    "dependencies": [
      "<!(node -p \"require('node-addon-api').targets\"):node_addon_api_except"
    ],
    "include_dirs": [
      "<(ffmpeg_dir)/include"
    ],
    "defines": [
      "__STDC_CONSTANT_MACROS"
    ],
    "conditions": [
      ["OS=='mac'", {
        "configurations": {
          "Release": {
            "xcode_settings": {
              "MACOSX_DEPLOYMENT_TARGET": "15.0"
            }
          },
          "Debug": {
            "xcode_settings": {
              "MACOSX_DEPLOYMENT_TARGET": "15.0"
            }
          }
        },
        "libraries": [
          "<(ffmpeg_dir)/lib/libavdevice.a",
          "<(ffmpeg_dir)/lib/libavfilter.a",
          "<(ffmpeg_dir)/lib/libavformat.a",
          "<(ffmpeg_dir)/lib/libavcodec.a",
          "<(ffmpeg_dir)/lib/libswresample.a",
          "<(ffmpeg_dir)/lib/libswscale.a",
          "<(ffmpeg_dir)/lib/libavutil.a",
          "<(ffmpeg_dir)/lib/libssl.a",
          "<(ffmpeg_dir)/lib/libcrypto.a",
          "<!(pkg-config --variable=libdir vpx)/libvpx.a",
          "-framework AVFoundation",
          "-framework AudioToolbox",
          "-framework CoreFoundation",
          "-framework CoreGraphics",
          "-framework CoreImage",
          "-framework CoreMedia",
          "-framework CoreVideo",
          "-framework AppKit",
          "-framework OpenGL",
          "-framework Security",
          "-framework VideoToolbox",
          "-lbz2",
          "-liconv",
          "-lz",
          "-lm"
        ]
      }],
      ["OS=='linux'", {
        "sources": [
          "native/frameRing.cc"
        ],
        "libraries": [
          "<(ffmpeg_dir)/lib/libavdevice.a",
          "<(ffmpeg_dir)/lib/libavfilter.a",
          "<(ffmpeg_dir)/lib/libavformat.a",
          "<(ffmpeg_dir)/lib/libavcodec.a",
          "<(ffmpeg_dir)/lib/libswresample.a",
          "<(ffmpeg_dir)/lib/libswscale.a",
          "<(ffmpeg_dir)/lib/libavutil.a",
          "<(ffmpeg_dir)/lib/libssl.a",
          "<(ffmpeg_dir)/lib/libcrypto.a",
          "-l:libvpx.a",
          "-lz",
          "-lm",
          "-lpthread",
          "-ldl"
        ],
        "ldflags": [
          "-Wl,-Bsymbolic",
          "-Wl,--version-script=<(module_root_dir)/native/exports.map"
        ]
      }]
    ]
  }]
}
