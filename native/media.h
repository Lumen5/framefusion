#pragma once

#include "common.h"

namespace framefusion {

class Packet : public Napi::ObjectWrap<Packet> {
public:
    static Napi::Function Init(Napi::Env env);
    static Napi::Object Create(Napi::Env env, AVPacket* packet);
    static Packet* FromValue(Napi::Value value);

    explicit Packet(const Napi::CallbackInfo& info);
    ~Packet() override;

    AVPacket* packet() const { return packet_; }

private:
    AVPacket* packet_ = nullptr;
    int64_t externalMemory_ = 0;
};

class Frame : public Napi::ObjectWrap<Frame> {
public:
    static Napi::Function Init(Napi::Env env);
    static Napi::Object Create(Napi::Env env, AVFrame* frame);
    static Frame* FromValue(Napi::Value value);

    explicit Frame(const Napi::CallbackInfo& info);
    ~Frame() override;

    AVFrame* frame() const { return frame_; }
    Napi::Array DataBuffers(Napi::Env env) const;
    Napi::Value Release(const Napi::CallbackInfo& info);

private:
    AVFrame* frame_ = nullptr;
    int64_t externalMemory_ = 0;
};

}  // namespace framefusion
