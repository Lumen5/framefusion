#include "common.h"
#include "decoder.h"
#include "demuxer.h"
#include "filterer.h"
#include "media.h"

#ifdef __linux__
#include "frameRing.h"
#endif

namespace framefusion {

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    auto* data = new AddonData();
    data->packet = Napi::Persistent(Packet::Init(env));
    data->frame = Napi::Persistent(Frame::Init(env));
    data->demuxer = Napi::Persistent(Demuxer::Init(env));
    data->decoder = Napi::Persistent(Decoder::Init(env));
    data->filterer = Napi::Persistent(Filterer::Init(env));
#ifdef __linux__
    data->frameRing = Napi::Persistent(FrameRing::Init(env));
#endif
    env.SetInstanceData(data);

    exports.Set("demuxer", Napi::Function::New(env, Demuxer::Open, "demuxer"));
    exports.Set("decoder", Napi::Function::New(env, Decoder::Create, "decoder"));
    exports.Set("prepareCudaDevice", Napi::Function::New(env, PrepareCudaDevice, "prepareCudaDevice"));
    exports.Set("filterer", Napi::Function::New(env, Filterer::Create, "filterer"));
#ifdef __linux__
    exports.Set("frameRing", Napi::Function::New(env, FrameRing::Connect, "frameRing"));
#endif

    avdevice_register_all();
    avformat_network_init();

    void* opaque = nullptr;
    const AVCodec* codec;
    do {
        codec = av_codec_iterate(&opaque);
    } while (codec != nullptr);

    return exports;
}

}  // namespace framefusion

using framefusion::Init;

NODE_API_MODULE(framefusion, Init)
