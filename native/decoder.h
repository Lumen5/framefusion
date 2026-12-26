#pragma once

#include "common.h"

namespace framefusion {

Napi::Value PrepareCudaDevice(const Napi::CallbackInfo& info);
void ReleaseKeptDecoders();

class Decoder : public Napi::ObjectWrap<Decoder> {
public:
    static Napi::Function Init(Napi::Env env);
    static Napi::Value Create(const Napi::CallbackInfo& info);

    explicit Decoder(const Napi::CallbackInfo& info);
    ~Decoder() override;

    AVCodecContext* context() const { return context_; }
    void WorkStarted() { pendingWork_++; }
    void WorkFinished() { pendingWork_--; }

private:
    Napi::Value Decode(const Napi::CallbackInfo& info);
    Napi::Value Flush(const Napi::CallbackInfo& info);
    Napi::Value Reset(const Napi::CallbackInfo& info);
    Napi::Value Close(const Napi::CallbackInfo& info);
    void RequireOpen(Napi::Env env) const;

    AVCodecContext* context_ = nullptr;
    int pendingWork_ = 0;
};

}  // namespace framefusion
