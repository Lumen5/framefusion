#pragma once

#include <memory>
#include <mutex>
#include <string>

#include "common.h"

#include <ffnvcodec/dynlink_loader.h>

namespace framefusion {

class RingResources;

class FrameRing : public Napi::ObjectWrap<FrameRing> {
public:
    static Napi::Function Init(Napi::Env env);
    static Napi::Value Connect(const Napi::CallbackInfo& info);
    static void ReleaseIdle();

    explicit FrameRing(const Napi::CallbackInfo& info);
    ~FrameRing() override;

    void Upload(const AVFrame* frame, uint64_t sequence);
    uint32_t Code(uint64_t sequence) const;

private:
    Napi::Value UploadFrame(const Napi::CallbackInfo& info);
    Napi::Value Close(const Napi::CallbackInfo& info);

    std::mutex lock_;
    std::unique_ptr<RingResources> ring_;
    uint32_t keep_ = 0;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    uint64_t id_ = 0;
};

}  // namespace framefusion
