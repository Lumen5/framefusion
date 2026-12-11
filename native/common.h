#pragma once

#include <napi.h>

#include <string>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavdevice/avdevice.h>
#include <libavfilter/avfilter.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavformat/avformat.h>
#include <libavutil/hwcontext.h>
#include <libavutil/imgutils.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
}

namespace framefusion {

struct AddonData {
    Napi::FunctionReference packet;
    Napi::FunctionReference frame;
    Napi::FunctionReference demuxer;
    Napi::FunctionReference decoder;
    Napi::FunctionReference filterer;
    Napi::FunctionReference frameRing;
    AVBufferRef* cudaDevice = nullptr;

    ~AddonData() {
        av_buffer_unref(&cudaDevice);
    }
};

inline AddonData* GetAddonData(Napi::Env env) {
    return env.GetInstanceData<AddonData>();
}

std::string AvErrorMessage(const std::string& prefix, int errnum);

const char* NameOrUnknown(const char* name);

Napi::Value TimestampOrNull(Napi::Env env, int64_t timestamp);

Napi::Array RationalToArray(Napi::Env env, AVRational rational);

AVRational RationalFromValue(Napi::Value value, const char* name);

template <typename T>
T* UnwrapInstance(Napi::Value value, const Napi::FunctionReference& constructor) {
    if (!value.IsObject()) {
        return nullptr;
    }
    Napi::Object object = value.As<Napi::Object>();
    if (!object.InstanceOf(constructor.Value())) {
        return nullptr;
    }
    return T::Unwrap(object);
}

class PromiseWorker : public Napi::AsyncWorker {
public:
    explicit PromiseWorker(Napi::Env env)
        : Napi::AsyncWorker(env), deferred_(Napi::Promise::Deferred::New(env)) {}

    Napi::Promise Start() {
        Napi::Promise promise = deferred_.Promise();
        Queue();
        return promise;
    }

protected:
    virtual Napi::Value Result() = 0;

    void OnOK() override {
        try {
            deferred_.Resolve(Result());
        } catch (const Napi::Error& error) {
            deferred_.Reject(error.Value());
        }
    }

    void OnError(const Napi::Error& error) override {
        deferred_.Reject(error.Value());
    }

private:
    Napi::Promise::Deferred deferred_;
};

}  // namespace framefusion
