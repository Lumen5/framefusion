#include "decoder.h"

#include <cstdio>
#include <vector>

#include "demuxer.h"
#include "media.h"

#ifdef __linux__
extern "C" void ff_cuvid_release_kept_decoders(void) __attribute__((weak));
#endif

namespace framefusion {

namespace {

bool UsesCudaDevice(const AVCodec* codec) {
    if (!(codec->capabilities & AV_CODEC_CAP_HARDWARE)) {
        return false;
    }
    for (int i = 0;; i++) {
        const AVCodecHWConfig* config = avcodec_get_hw_config(codec, i);
        if (config == nullptr) {
            return false;
        }
        if (config->device_type == AV_HWDEVICE_TYPE_CUDA && (config->methods & AV_CODEC_HW_CONFIG_METHOD_HW_DEVICE_CTX)) {
            return true;
        }
    }
}

class PrepareCudaDeviceWorker : public PromiseWorker {
public:
    using PromiseWorker::PromiseWorker;

    ~PrepareCudaDeviceWorker() override {
        av_buffer_unref(&device_);
    }

protected:
    void Execute() override {
        av_hwdevice_ctx_create(&device_, AV_HWDEVICE_TYPE_CUDA, nullptr, nullptr, 0);
    }

    Napi::Value Result() override {
        AddonData* data = GetAddonData(Env());
        if (data->cudaDevice == nullptr) {
            data->cudaDevice = device_;
            device_ = nullptr;
        }
        return Napi::Boolean::New(Env(), data->cudaDevice != nullptr);
    }

private:
    AVBufferRef* device_ = nullptr;
};

AVBufferRef* SharedCudaDevice(Napi::Env env) {
    AddonData* data = GetAddonData(env);
    if (data->cudaDevice == nullptr) {
        av_hwdevice_ctx_create(&data->cudaDevice, AV_HWDEVICE_TYPE_CUDA, nullptr, nullptr, 0);
    }
    return data->cudaDevice;
}

enum AVPixelFormat FirstSoftwarePixelFormat(AVCodecContext*, const enum AVPixelFormat* formats) {
    for (; *formats != AV_PIX_FMT_NONE; formats++) {
        if (!(av_pix_fmt_desc_get(*formats)->flags & AV_PIX_FMT_FLAG_HWACCEL)) {
            return *formats;
        }
    }
    return AV_PIX_FMT_NONE;
}

class DecodeWorker : public PromiseWorker {
public:
    DecodeWorker(Napi::Env env, Decoder* decoder)
        : PromiseWorker(env), decoder_(decoder), context_(decoder->context()), decoderRef_(Napi::Persistent(decoder->Value())) {
        decoder_->WorkStarted();
    }

    ~DecodeWorker() override {
        for (AVFrame* frame : frames_) {
            av_frame_free(&frame);
        }
        decoder_->WorkFinished();
    }

    void AddPacket(Napi::Object packetObject, AVPacket* packet) {
        packetRefs_.push_back(Napi::Persistent(packetObject));
        packets_.push_back(packet);
    }

    void AddFlushPacket() {
        packets_.push_back(nullptr);
    }

    size_t PacketCount() const { return packets_.size(); }

protected:
    void Execute() override {
        int ret = 0;
        for (AVPacket* packet : packets_) {
        bump:
            ret = avcodec_send_packet(context_, packet);
            switch (ret) {
            case AVERROR(EAGAIN): {
                AVFrame* frame = av_frame_alloc();
                avcodec_receive_frame(context_, frame);
                frames_.push_back(frame);
                goto bump;
            }
            case AVERROR_EOF:
                SetError("The decoder has been flushed, and no new packets can be sent to it.");
                return;
            case AVERROR(EINVAL):
                if ((ret = avcodec_open2(context_, context_->codec, nullptr))) {
                    SetError(AvErrorMessage("Problem opening decoder: ", ret));
                    return;
                }
                goto bump;
            case AVERROR(ENOMEM):
                SetError("Failed to add packet to internal queue.");
                return;
            case 0:
                break;
            default:
                SetError(AvErrorMessage("Error sending packet: ", ret));
                return;
            }
        }

        AVFrame* frame = av_frame_alloc();
        do {
            ret = avcodec_receive_frame(context_, frame);
            if (ret == 0) {
                frames_.push_back(frame);
                frame = av_frame_alloc();
            }
        } while (ret == 0);
        av_frame_free(&frame);
    }

    Napi::Value Result() override {
        Napi::Env env = Env();
        Napi::Array frames = Napi::Array::New(env, frames_.size());
        for (uint32_t i = 0; i < frames_.size(); i++) {
            AVFrame* frame = frames_[i];
            frames_[i] = nullptr;
            frames.Set(i, Frame::Create(env, frame));
        }
        Napi::Object result = Napi::Object::New(env);
        result.Set("frames", frames);
        return result;
    }

private:
    Decoder* decoder_;
    AVCodecContext* context_;
    Napi::ObjectReference decoderRef_;
    std::vector<Napi::ObjectReference> packetRefs_;
    std::vector<AVPacket*> packets_;
    std::vector<AVFrame*> frames_;
};

void ApplyOptions(Napi::Env env, AVCodecContext* context, Napi::Object options) {
    if (options.Has("width")) {
        Napi::Value width = options.Get("width");
        if (!width.IsNumber()) {
            throw Napi::Error::New(env, "A number is required to set the width property.");
        }
        context->width = width.As<Napi::Number>().Int32Value();
    }
    if (options.Has("height")) {
        Napi::Value height = options.Get("height");
        if (!height.IsNumber()) {
            throw Napi::Error::New(env, "A number is required to set the height property.");
        }
        context->height = height.As<Napi::Number>().Int32Value();
    }
    if (options.Has("pix_fmt")) {
        Napi::Value pixFmt = options.Get("pix_fmt");
        if (pixFmt.IsNull() || pixFmt.IsUndefined()) {
            context->pix_fmt = AV_PIX_FMT_NONE;
        } else {
            if (!pixFmt.IsString()) {
                throw Napi::Error::New(env, "A string is required to set the pix_fmt property.");
            }
            AVPixelFormat format = av_get_pix_fmt(pixFmt.As<Napi::String>().Utf8Value().c_str());
            if (format == AV_PIX_FMT_NONE) {
                throw Napi::Error::New(env, "Pixel format name is not known.");
            }
            context->pix_fmt = format;
        }
    }
    if (options.Has("thread_count")) {
        Napi::Value threadCount = options.Get("thread_count");
        if (!threadCount.IsNumber()) {
            throw Napi::Error::New(env, "A number is required to set the thread_count property.");
        }
        context->thread_count = threadCount.As<Napi::Number>().Int32Value();
    }
}

}  // namespace

Napi::Function Decoder::Init(Napi::Env env) {
    return DefineClass(env, "Decoder", {
        InstanceMethod<&Decoder::Decode>("decode"),
        InstanceMethod<&Decoder::Flush>("flush"),
        InstanceMethod<&Decoder::Reset>("reset"),
        InstanceMethod<&Decoder::Close>("close"),
    });
}

Napi::Value PrepareCudaDevice(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (GetAddonData(env)->cudaDevice != nullptr) {
        Napi::Promise::Deferred ready = Napi::Promise::Deferred::New(env);
        ready.Resolve(Napi::Boolean::New(env, true));
        return ready.Promise();
    }
    return (new PrepareCudaDeviceWorker(env))->Start();
}

void ReleaseKeptDecoders() {
#ifdef __linux__
    if (ff_cuvid_release_kept_decoders != nullptr) {
        ff_cuvid_release_kept_decoders();
    }
#endif
}

Napi::Value Decoder::Create(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() != 1) {
        throw Napi::Error::New(env, "Decoder requires a single options object.");
    }
    if (!info[0].IsObject() || info[0].IsArray()) {
        throw Napi::Error::New(env, "Decoder must be configured with a single parameter, an options object.");
    }
    Napi::Object options = info[0].As<Napi::Object>();

    const AVCodec* codec = nullptr;
    AVCodecParameters* params = nullptr;
    if (options.Has("demuxer") && options.Has("stream_index")) {
        Demuxer* demuxer = Demuxer::FromValue(options.Get("demuxer"));
        if (demuxer == nullptr || demuxer->context() == nullptr) {
            throw Napi::Error::New(env, "The 'demuxer' option must be an open demuxer.");
        }
        AVFormatContext* format = demuxer->context();
        int streamIdx = options.Get("stream_index").As<Napi::Number>().Int32Value();
        if (streamIdx < 0 || streamIdx >= static_cast<int>(format->nb_streams)) {
            throw Napi::Error::New(env, "Stream index is out of bounds for the given format.");
        }
        params = format->streams[streamIdx]->codecpar;
        if (options.Has("name")) {
            codec = avcodec_find_decoder_by_name(options.Get("name").As<Napi::String>().Utf8Value().c_str());
        } else {
            codec = avcodec_find_decoder(params->codec_id);
        }
    } else if (options.Has("name")) {
        std::string codecName = options.Get("name").As<Napi::String>().Utf8Value();
        codec = avcodec_find_decoder_by_name(codecName.c_str());
        if (codec == nullptr) {
            const AVCodecDescriptor* codecDesc = avcodec_descriptor_get_by_name(codecName.c_str());
            if (codecDesc != nullptr) {
                codec = avcodec_find_decoder(codecDesc->id);
            }
        }
    } else {
        throw Napi::Error::New(env, "Decoder must be identified with a 'codec_id' or a 'name'.");
    }
    if (codec == nullptr) {
        throw Napi::Error::New(env, "Failed to find a decoder from it's name.");
    }

    AVCodecContext* decoder = avcodec_alloc_context3(codec);
    if (decoder == nullptr) {
        throw Napi::Error::New(env, "Problem allocating decoder context.");
    }
    if (params != nullptr) {
        if (avcodec_parameters_to_context(decoder, params)) {
            printf("DEBUG: Failed to set context parameters from those provided.");
        }
    }

    if (UsesCudaDevice(codec)) {
        AVBufferRef* device = SharedCudaDevice(env);
        if (device != nullptr) {
            decoder->hw_device_ctx = av_buffer_ref(device);
            if (!options.Get("hardware_frames").ToBoolean()) {
                decoder->get_format = FirstSoftwarePixelFormat;
            }
            Napi::Value keep = options.Get("keep_decoders");
            if (keep.IsNumber() && codec->priv_class != nullptr) {
                av_opt_set_int(decoder->priv_data, "keep_decoders", keep.As<Napi::Number>().Int64Value(), 0);
            }
        }
    }

    try {
        ApplyOptions(env, decoder, options);
    } catch (...) {
        avcodec_free_context(&decoder);
        throw;
    }
    return GetAddonData(env)->decoder.New({Napi::External<AVCodecContext>::New(env, decoder)});
}

Decoder::Decoder(const Napi::CallbackInfo& info) : Napi::ObjectWrap<Decoder>(info) {
    if (info.Length() != 1 || !info[0].IsExternal()) {
        throw Napi::TypeError::New(info.Env(), "Decoder cannot be constructed directly.");
    }
    context_ = info[0].As<Napi::External<AVCodecContext>>().Data();
}

Decoder::~Decoder() {
    avcodec_free_context(&context_);
}

class CloseWorker : public PromiseWorker {
public:
    CloseWorker(Napi::Env env, AVCodecContext* context, Napi::Object decoder)
        : PromiseWorker(env), context_(context), decoderRef_(Napi::Persistent(decoder)) {}

protected:
    void Execute() override {
        avcodec_free_context(&context_);
    }

    Napi::Value Result() override {
        return Env().Undefined();
    }

private:
    AVCodecContext* context_;
    Napi::ObjectReference decoderRef_;
};

class ResetWorker : public PromiseWorker {
public:
    ResetWorker(Napi::Env env, Decoder* decoder)
        : PromiseWorker(env), decoder_(decoder), context_(decoder->context()), decoderRef_(Napi::Persistent(decoder->Value())) {
        decoder_->WorkStarted();
    }

    ~ResetWorker() override {
        decoder_->WorkFinished();
    }

protected:
    void Execute() override {
        avcodec_flush_buffers(context_);
    }

    Napi::Value Result() override {
        return Env().Undefined();
    }

private:
    Decoder* decoder_;
    AVCodecContext* context_;
    Napi::ObjectReference decoderRef_;
};

void Decoder::RequireOpen(Napi::Env env) const {
    if (context_ == nullptr) {
        throw Napi::Error::New(env, "Decoder is closed.");
    }
}

Napi::Value Decoder::Close(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (pendingWork_ > 0) {
        throw Napi::Error::New(env, "Decoder cannot be closed while it is decoding.");
    }
    if (context_ == nullptr) {
        Napi::Promise::Deferred closed = Napi::Promise::Deferred::New(env);
        closed.Resolve(env.Undefined());
        return closed.Promise();
    }
    AVCodecContext* context = context_;
    context_ = nullptr;
    return (new CloseWorker(env, context, Value()))->Start();
}

Napi::Value Decoder::Decode(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    RequireOpen(env);
    if (info.Length() == 0) {
        throw Napi::Error::New(env, "Decode call requires one or more packets.");
    }
    auto worker = std::make_unique<DecodeWorker>(env, this);
    auto addPacket = [&](Napi::Value value, const char* message) {
        Packet* packet = Packet::FromValue(value);
        if (packet == nullptr) {
            throw Napi::Error::New(env, message);
        }
        worker->AddPacket(value.As<Napi::Object>(), packet->packet());
    };
    if (info[0].IsArray()) {
        Napi::Array packets = info[0].As<Napi::Array>();
        for (uint32_t i = 0; i < packets.Length(); i++) {
            addPacket(packets.Get(i), "All passed values in an array must be of type packet.");
        }
    } else {
        for (size_t i = 0; i < info.Length(); i++) {
            addPacket(info[i], "All passed packets as arguments must be of type packet.");
        }
    }
    return worker.release()->Start();
}

Napi::Value Decoder::Reset(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    RequireOpen(env);
    return (new ResetWorker(env, this))->Start();
}

Napi::Value Decoder::Flush(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    RequireOpen(env);
    if (info.Length() != 0) {
        throw Napi::Error::New(env, "Decode flush takes no arguments.");
    }
    auto worker = std::make_unique<DecodeWorker>(env, this);
    worker->AddFlushPacket();
    return worker.release()->Start();
}

}  // namespace framefusion
