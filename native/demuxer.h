#pragma once

#include "common.h"

namespace framefusion {

class Demuxer : public Napi::ObjectWrap<Demuxer> {
public:
    static Napi::Function Init(Napi::Env env);
    static Napi::Value Open(const Napi::CallbackInfo& info);
    static Demuxer* FromValue(Napi::Value value);

    explicit Demuxer(const Napi::CallbackInfo& info);
    ~Demuxer() override;

    AVFormatContext* context() const { return format_; }

private:
    Napi::Value Read(const Napi::CallbackInfo& info);
    Napi::Value Seek(const Napi::CallbackInfo& info);
    Napi::Value ForceClose(const Napi::CallbackInfo& info);

    Napi::Array Streams(Napi::Env env) const;
    void Close();

    AVFormatContext* format_ = nullptr;
};

}  // namespace framefusion
