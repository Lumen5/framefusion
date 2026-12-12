#pragma once

#include <mutex>

#include "common.h"

#include <ffnvcodec/dynlink_loader.h>

namespace framefusion {

class FrameRing : public Napi::ObjectWrap<FrameRing> {
public:
    static Napi::Function Init(Napi::Env env);
    static Napi::Value Connect(const Napi::CallbackInfo& info);

    explicit FrameRing(const Napi::CallbackInfo& info);
    ~FrameRing() override;

    void Upload(const AVFrame* frame, uint64_t sequence);
    uint32_t Code(uint64_t sequence) const;

private:
    static constexpr uint32_t kMaxSlots = 8;

    Napi::Value UploadFrame(const Napi::CallbackInfo& info);
    Napi::Value Close(const Napi::CallbackInfo& info);
    void Release();
    void WaitForStream();
    AVFrame* ToRgba(const AVFrame* frame);
    void BuildRgbaGraph(const AVFrame* frame);

    std::mutex lock_;
    CudaFunctions* cuda_ = nullptr;
    AVBufferRef* device_ = nullptr;
    CUcontext context_ = nullptr;
    CUstream stream_ = nullptr;
    int socket_ = -1;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    bool rgba_ = false;
    AVFilterGraph* graph_ = nullptr;
    AVFilterContext* graphSource_ = nullptr;
    AVFilterContext* graphSink_ = nullptr;
    AVColorSpace graphColorSpace_ = AVCOL_SPC_UNSPECIFIED;
    AVColorRange graphColorRange_ = AVCOL_RANGE_UNSPECIFIED;
    uint64_t id_ = 0;
    uint64_t slots_ = 0;
    uint64_t pitch_ = 0;
    uint64_t chromaOffset_ = 0;
    uint64_t sequence_ = 0;
    bool stuck_ = false;
    CUexternalMemory memories_[kMaxSlots] = {};
    CUdeviceptr buffers_[kMaxSlots] = {};
    CUexternalSemaphore consumed_ = nullptr;
};

}  // namespace framefusion
