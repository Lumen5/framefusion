#pragma once

#include "common.h"

namespace framefusion {

class Decoder : public Napi::ObjectWrap<Decoder> {
public:
    static Napi::Function Init(Napi::Env env);
    static Napi::Value Create(const Napi::CallbackInfo& info);

    explicit Decoder(const Napi::CallbackInfo& info);
    ~Decoder() override;

    AVCodecContext* context() const { return context_; }

private:
    Napi::Value Decode(const Napi::CallbackInfo& info);
    Napi::Value Flush(const Napi::CallbackInfo& info);

    AVCodecContext* context_ = nullptr;
};

}  // namespace framefusion
