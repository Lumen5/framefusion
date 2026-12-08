#include "media.h"

namespace framefusion {

namespace {

const char* NameOrUnknown(const char* name) {
    return name != nullptr ? name : "unknown";
}

void ReleaseBufferRef(Napi::Env, uint8_t*, AVBufferRef* ref) {
    av_buffer_unref(&ref);
}

Napi::Value FrameFormat(Napi::Env env, const AVFrame* frame) {
    const char* name = av_get_pix_fmt_name(static_cast<AVPixelFormat>(frame->format));
    if (name == nullptr) {
        return env.Null();
    }
    return Napi::String::New(env, name);
}

Napi::Value GetFrameData(const Napi::CallbackInfo& info) {
    Frame* frame = static_cast<Frame*>(info.Data());
    return frame->DataBuffers(info.Env());
}

Napi::Value GetFrameLinesize(const Napi::CallbackInfo& info) {
    Frame* frame = static_cast<Frame*>(info.Data());
    Napi::Env env = info.Env();
    Napi::Array linesize = Napi::Array::New(env);
    for (uint32_t i = 0; i < AV_NUM_DATA_POINTERS; i++) {
        if (frame->frame()->linesize[i] == 0) {
            break;
        }
        linesize.Set(i, Napi::Number::New(env, frame->frame()->linesize[i]));
    }
    return linesize;
}

}  // namespace

Napi::Function Packet::Init(Napi::Env env) {
    return DefineClass(env, "Packet", {});
}

Napi::Object Packet::Create(Napi::Env env, AVPacket* packet) {
    return GetAddonData(env)->packet.New({Napi::External<AVPacket>::New(env, packet)});
}

Packet* Packet::FromValue(Napi::Value value) {
    return UnwrapInstance<Packet>(value, GetAddonData(value.Env())->packet);
}

Packet::Packet(const Napi::CallbackInfo& info) : Napi::ObjectWrap<Packet>(info) {
    Napi::Env env = info.Env();
    if (info.Length() != 1 || !info[0].IsExternal()) {
        throw Napi::TypeError::New(env, "Packet cannot be constructed directly.");
    }
    packet_ = info[0].As<Napi::External<AVPacket>>().Data();

    Napi::Object self = info.This().As<Napi::Object>();
    self.Set("pts", TimestampOrNull(env, packet_->pts));
    self.Set("stream_index", Napi::Number::New(env, packet_->stream_index));

    if (packet_->buf != nullptr) {
        externalMemory_ = packet_->buf->size;
        Napi::MemoryManagement::AdjustExternalMemory(env, externalMemory_);
    }
}

Packet::~Packet() {
    Napi::MemoryManagement::AdjustExternalMemory(Env(), -externalMemory_);
    av_packet_free(&packet_);
}

Napi::Function Frame::Init(Napi::Env env) {
    return DefineClass(env, "Frame", {});
}

Napi::Object Frame::Create(Napi::Env env, AVFrame* frame) {
    return GetAddonData(env)->frame.New({Napi::External<AVFrame>::New(env, frame)});
}

Frame* Frame::FromValue(Napi::Value value) {
    return UnwrapInstance<Frame>(value, GetAddonData(value.Env())->frame);
}

Frame::Frame(const Napi::CallbackInfo& info) : Napi::ObjectWrap<Frame>(info) {
    Napi::Env env = info.Env();
    if (info.Length() != 1 || !info[0].IsExternal()) {
        throw Napi::TypeError::New(env, "Frame cannot be constructed directly.");
    }
    frame_ = info[0].As<Napi::External<AVFrame>>().Data();

    Napi::Object self = info.This().As<Napi::Object>();
    self.DefineProperties({
        Napi::PropertyDescriptor::Accessor(env, self, "linesize", GetFrameLinesize, napi_enumerable, this),
        Napi::PropertyDescriptor::Accessor(env, self, "data", GetFrameData, napi_enumerable, this),
    });
    self.Set("width", Napi::Number::New(env, frame_->width));
    self.Set("height", Napi::Number::New(env, frame_->height));
    self.Set("format", FrameFormat(env, frame_));
    self.Set("pts", TimestampOrNull(env, frame_->pts));
    self.Set("color_range", NameOrUnknown(av_color_range_name(frame_->color_range)));
    self.Set("color_primaries", NameOrUnknown(av_color_primaries_name(frame_->color_primaries)));
    self.Set("color_trc", NameOrUnknown(av_color_transfer_name(frame_->color_trc)));
    self.Set("colorspace", NameOrUnknown(av_color_space_name(frame_->colorspace)));
    self.Set("best_effort_timestamp", TimestampOrNull(env, frame_->best_effort_timestamp));

    for (int i = 0; i < AV_NUM_DATA_POINTERS; i++) {
        if (frame_->buf[i] == nullptr) {
            break;
        }
        externalMemory_ += frame_->buf[i]->size;
    }
    Napi::MemoryManagement::AdjustExternalMemory(env, externalMemory_);
}

Frame::~Frame() {
    Napi::MemoryManagement::AdjustExternalMemory(Env(), -externalMemory_);
    av_frame_free(&frame_);
}

Napi::Array Frame::DataBuffers(Napi::Env env) const {
    Napi::Array array = Napi::Array::New(env);

    uint8_t* data = frame_->data[0];
    AVBufferRef* ref = frame_->buf[0] ? av_buffer_ref(frame_->buf[0]) : nullptr;
    size_t size = ref ? ref->size : 0;
    uint32_t current = 0;
    for (int x = 1; x < AV_NUM_DATA_POINTERS; x++) {
        if (frame_->data[x] == nullptr) {
            continue;
        }
        size_t bufferSize = size;
        if (frame_->buf[x] == nullptr) {
            bufferSize = frame_->data[x] - frame_->data[x - 1];
        }
        array.Set(current, Napi::Buffer<uint8_t>::New(env, data, bufferSize, ReleaseBufferRef, ref));
        data = frame_->data[x];
        if (frame_->buf[x]) {
            ref = av_buffer_ref(frame_->buf[x]);
            size = ref->size;
        } else {
            ref = nullptr;
            size -= frame_->data[x] - frame_->data[x - 1];
        }
        current++;
    }
    if (data) {
        array.Set(current, Napi::Buffer<uint8_t>::New(env, data, size, ReleaseBufferRef, ref));
    }
    return array;
}

}  // namespace framefusion
