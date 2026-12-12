#include "frameRing.h"

#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <thread>
#include <iterator>
#include <cstring>
#include <stdexcept>

extern "C" {
#include <libavutil/hwcontext_cuda.h>
}

#include "decoder.h"
#include "media.h"

namespace framefusion {

namespace {

constexpr uint32_t kSequenceSpan = 16;
constexpr uint32_t kHeaderValues = 6;
constexpr uint32_t kNv12Ring = 0;
constexpr uint32_t kRgbaRing = 1;
constexpr uint32_t kRgbaTexelSize = 4;
constexpr const char* kRgbaFilter = "scale_cuda=format=rgba";

void CheckAv(const char* what, int result) {
    if (result < 0) {
        throw std::runtime_error(AvErrorMessage(std::string(what) + " failed: ", result));
    }
}

std::string CudaError(CudaFunctions* cuda, const char* what, CUresult result) {
    const char* name = nullptr;
    cuda->cuGetErrorName(result, &name);
    return std::string(what) + " failed: " + (name ? name : std::to_string(result));
}

void Check(CudaFunctions* cuda, const char* what, CUresult result) {
    if (result != CUDA_SUCCESS) {
        throw std::runtime_error(CudaError(cuda, what, result));
    }
}

int ConnectSocket(const std::string& path) {
    sockaddr_un address{};
    address.sun_family = AF_UNIX;
    if (path.size() >= sizeof(address.sun_path)) {
        return -1;
    }
    strncpy(address.sun_path, path.c_str(), sizeof(address.sun_path) - 1);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd >= 0 && connect(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) == 0) {
        return fd;
    }
    if (fd >= 0) {
        close(fd);
    }
    return -1;
}

bool ReceiveRing(int socket, uint64_t* header, int* fds, size_t fdCount) {
    iovec iov{header, sizeof(uint64_t) * kHeaderValues};
    char control[CMSG_SPACE(sizeof(int) * 16)] = {};
    msghdr message{};
    message.msg_iov = &iov;
    message.msg_iovlen = 1;
    message.msg_control = control;
    message.msg_controllen = sizeof(control);
    ssize_t got;
    do {
        got = recvmsg(socket, &message, MSG_CMSG_CLOEXEC);
    } while (got < 0 && errno == EINTR);
    if (got != ssize_t(iov.iov_len)) {
        return false;
    }
    cmsghdr* rights = CMSG_FIRSTHDR(&message);
    if (rights == nullptr || rights->cmsg_type != SCM_RIGHTS || rights->cmsg_len != CMSG_LEN(sizeof(int) * fdCount)) {
        return false;
    }
    memcpy(fds, CMSG_DATA(rights), sizeof(int) * fdCount);
    return true;
}

class UploadWorker : public PromiseWorker {
public:
    UploadWorker(Napi::Env env, FrameRing* ring, Napi::Object frameObject, AVFrame* frame, uint64_t sequence)
        : PromiseWorker(env), ring_(ring), ringRef_(Napi::Persistent(ring->Value())), frameRef_(Napi::Persistent(frameObject)), frame_(frame), sequence_(sequence) {}

protected:
    void Execute() override {
        try {
            ring_->Upload(frame_, sequence_);
        } catch (const std::exception& error) {
            SetError(error.what());
        }
    }

    Napi::Value Result() override {
        return Napi::Number::New(Env(), ring_->Code(sequence_));
    }

private:
    FrameRing* ring_;
    Napi::ObjectReference ringRef_;
    Napi::ObjectReference frameRef_;
    AVFrame* frame_;
    uint64_t sequence_;
};

}  // namespace

Napi::Function FrameRing::Init(Napi::Env env) {
    return DefineClass(env, "FrameRing", {
        InstanceMethod<&FrameRing::UploadFrame>("upload"),
        InstanceMethod<&FrameRing::Close>("close"),
    });
}

Napi::Value FrameRing::Connect(const Napi::CallbackInfo& info) {
    if (info.Length() != 1 || !info[0].IsObject()) {
        throw Napi::Error::New(info.Env(), "frameRing requires an options object.");
    }
    return GetAddonData(info.Env())->frameRing.New({info[0]});
}

FrameRing::FrameRing(const Napi::CallbackInfo& info) : Napi::ObjectWrap<FrameRing>(info) {
    Napi::Env env = info.Env();
    Napi::Object options = info[0].As<Napi::Object>();
    std::string path = options.Get("socket").As<Napi::String>().Utf8Value();
    width_ = options.Get("width").As<Napi::Number>().Uint32Value();
    height_ = options.Get("height").As<Napi::Number>().Uint32Value();
    if (options.Has("format") && !options.Get("format").IsUndefined()) {
        std::string format = options.Get("format").As<Napi::String>().Utf8Value();
        if (format != "nv12" && format != "rgba") {
            throw Napi::Error::New(env, "frameRing format must be nv12 or rgba.");
        }
        rgba_ = format == "rgba";
    }

    AddonData* data = GetAddonData(env);
    if (data->cudaDevice == nullptr && av_hwdevice_ctx_create(&data->cudaDevice, AV_HWDEVICE_TYPE_CUDA, nullptr, nullptr, 0) < 0) {
        throw Napi::Error::New(env, "Cannot create a CUDA device.");
    }
    device_ = av_buffer_ref(data->cudaDevice);
    auto* hardware = reinterpret_cast<AVHWDeviceContext*>(device_->data);
    context_ = static_cast<AVCUDADeviceContext*>(hardware->hwctx)->cuda_ctx;

    int fds[kMaxSlots + 1];
    std::fill(std::begin(fds), std::end(fds), -1);
    uint64_t header[kHeaderValues] = {};
    try {
        if (cuda_load_functions(&cuda_, nullptr) < 0) {
            throw std::runtime_error("Cannot load the CUDA driver.");
        }
        socket_ = ConnectSocket(path);
        uint32_t extent[3] = {width_, height_, rgba_ ? kRgbaRing : kNv12Ring};
        if (socket_ < 0 || send(socket_, extent, sizeof(extent), MSG_NOSIGNAL) != ssize_t(sizeof(extent))) {
            throw std::runtime_error("Cannot connect to the frame upload layer at " + path + ".");
        }
        uint64_t peek[kHeaderValues];
        if (recv(socket_, peek, sizeof(peek), MSG_PEEK) != ssize_t(sizeof(peek)) || peek[1] == 0 || peek[1] > kMaxSlots) {
            throw std::runtime_error("The frame upload layer did not hand out a ring.");
        }
        if (!ReceiveRing(socket_, header, fds, peek[1] + 1)) {
            throw std::runtime_error("The frame upload layer did not hand out a ring.");
        }
        id_ = header[0];
        slots_ = header[1];
        pitch_ = header[4];
        chromaOffset_ = header[5];
        Check(cuda_, "cuCtxPushCurrent", cuda_->cuCtxPushCurrent(context_));
        CUcontext popped;
        try {
            Check(cuda_, "cuStreamCreate", cuda_->cuStreamCreate(&stream_, 0));
            for (uint64_t slot = 0; slot < slots_; slot++) {
                CUDA_EXTERNAL_MEMORY_HANDLE_DESC memory{};
                memory.type = CU_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD;
                memory.handle.fd = fds[slot];
                memory.size = header[2];
                memory.flags = 1;
                Check(cuda_, "cuImportExternalMemory", cuda_->cuImportExternalMemory(&memories_[slot], &memory));
                fds[slot] = -1;
                CUDA_EXTERNAL_MEMORY_BUFFER_DESC buffer{};
                buffer.size = header[3];
                Check(cuda_, "cuExternalMemoryGetMappedBuffer", cuda_->cuExternalMemoryGetMappedBuffer(&buffers_[slot], memories_[slot], &buffer));
            }
            CUDA_EXTERNAL_SEMAPHORE_HANDLE_DESC semaphore{};
            semaphore.type = CU_EXTERNAL_SEMAPHORE_HANDLE_TYPE_TIMELINE_SEMAPHORE_FD;
            semaphore.handle.fd = fds[slots_];
            Check(cuda_, "cuImportExternalSemaphore", cuda_->cuImportExternalSemaphore(&consumed_, &semaphore));
            fds[slots_] = -1;
        } catch (...) {
            cuda_->cuCtxPopCurrent(&popped);
            throw;
        }
        cuda_->cuCtxPopCurrent(&popped);
    } catch (const std::exception& error) {
        for (int fd : fds) {
            if (fd >= 0) {
                close(fd);
            }
        }
        Release();
        throw Napi::Error::New(env, error.what());
    }
}

FrameRing::~FrameRing() {
    Release();
}

void FrameRing::Release() {
    if (!stuck_ && cuda_ != nullptr && context_ != nullptr && cuda_->cuCtxPushCurrent(context_) == CUDA_SUCCESS) {
        if (stream_ != nullptr) {
            cuda_->cuStreamSynchronize(stream_);
            cuda_->cuStreamDestroy(stream_);
        }
        for (uint32_t slot = 0; slot < kMaxSlots; slot++) {
            if (buffers_[slot]) {
                cuda_->cuMemFree(buffers_[slot]);
            }
            if (memories_[slot]) {
                cuda_->cuDestroyExternalMemory(memories_[slot]);
            }
            buffers_[slot] = 0;
            memories_[slot] = nullptr;
        }
        if (consumed_ != nullptr) {
            cuda_->cuDestroyExternalSemaphore(consumed_);
        }
        CUcontext popped;
        cuda_->cuCtxPopCurrent(&popped);
    }
    stream_ = nullptr;
    consumed_ = nullptr;
    if (stuck_) {
        cuda_ = nullptr;
    }
    if (socket_ >= 0) {
        close(socket_);
        socket_ = -1;
    }
    cuda_free_functions(&cuda_);
    av_buffer_unref(&device_);
    avfilter_graph_free(&graph_);
    graphSource_ = nullptr;
    graphSink_ = nullptr;
}

void FrameRing::BuildRgbaGraph(const AVFrame* frame) {
    avfilter_graph_free(&graph_);
    graphSource_ = nullptr;
    graphSink_ = nullptr;
    graph_ = avfilter_graph_alloc();
    if (graph_ == nullptr) {
        throw std::runtime_error("Cannot allocate the RGBA filter graph.");
    }
    graph_->nb_threads = 1;
    graphSource_ = avfilter_graph_alloc_filter(graph_, avfilter_get_by_name("buffer"), "in");
    graphSink_ = avfilter_graph_alloc_filter(graph_, avfilter_get_by_name("buffersink"), "out");
    if (graphSource_ == nullptr || graphSink_ == nullptr) {
        throw std::runtime_error("Cannot allocate the RGBA filter graph.");
    }
    AVBufferSrcParameters* parameters = av_buffersrc_parameters_alloc();
    if (parameters == nullptr) {
        throw std::runtime_error("Cannot allocate the RGBA filter graph.");
    }
    parameters->format = AV_PIX_FMT_CUDA;
    parameters->width = frame->width;
    parameters->height = frame->height;
    parameters->time_base = AVRational{1, 1000000};
    parameters->sample_aspect_ratio = AVRational{1, 1};
    parameters->hw_frames_ctx = frame->hw_frames_ctx;
    parameters->color_space = frame->colorspace;
    parameters->color_range = frame->color_range;
    int result = av_buffersrc_parameters_set(graphSource_, parameters);
    av_free(parameters);
    CheckAv("av_buffersrc_parameters_set", result);
    CheckAv("Initializing the RGBA filter source", avfilter_init_str(graphSource_, nullptr));
    CheckAv("Initializing the RGBA filter sink", avfilter_init_str(graphSink_, nullptr));
    AVFilterInOut* inputs = avfilter_inout_alloc();
    AVFilterInOut* outputs = avfilter_inout_alloc();
    if (inputs == nullptr || outputs == nullptr) {
        avfilter_inout_free(&inputs);
        avfilter_inout_free(&outputs);
        throw std::runtime_error("Cannot allocate the RGBA filter graph.");
    }
    outputs->name = av_strdup("in");
    outputs->filter_ctx = graphSource_;
    inputs->name = av_strdup("out");
    inputs->filter_ctx = graphSink_;
    result = avfilter_graph_parse_ptr(graph_, kRgbaFilter, &inputs, &outputs, nullptr);
    avfilter_inout_free(&inputs);
    avfilter_inout_free(&outputs);
    CheckAv("Parsing the RGBA filter graph", result);
    CheckAv("Configuring the RGBA filter graph", avfilter_graph_config(graph_, nullptr));
    graphColorSpace_ = frame->colorspace;
    graphColorRange_ = frame->color_range;
}

AVFrame* FrameRing::ToRgba(const AVFrame* frame) {
    if (graph_ == nullptr || graphColorSpace_ != frame->colorspace || graphColorRange_ != frame->color_range) {
        BuildRgbaGraph(frame);
    }
    CheckAv("Sending a frame to the RGBA filter", av_buffersrc_add_frame_flags(graphSource_, const_cast<AVFrame*>(frame), AV_BUFFERSRC_FLAG_KEEP_REF));
    AVFrame* converted = av_frame_alloc();
    if (converted == nullptr) {
        throw std::runtime_error("Cannot allocate an RGBA frame.");
    }
    int result = av_buffersink_get_frame(graphSink_, converted);
    auto* frames = converted->hw_frames_ctx ? reinterpret_cast<AVHWFramesContext*>(converted->hw_frames_ctx->data) : nullptr;
    if (result >= 0 && (converted->format != AV_PIX_FMT_CUDA || frames == nullptr || frames->sw_format != AV_PIX_FMT_RGBA)) {
        result = AVERROR(EINVAL);
    }
    if (result < 0) {
        av_frame_free(&converted);
        CheckAv("Converting a frame to RGBA", result);
    }
    return converted;
}

void FrameRing::WaitForStream() {
    constexpr auto kTimeout = std::chrono::seconds(5);
    auto deadline = std::chrono::steady_clock::now() + kTimeout;
    for (;;) {
        CUresult result = cuda_->cuStreamQuery(stream_);
        if (result == CUDA_SUCCESS) {
            return;
        }
        if (result != CUDA_ERROR_NOT_READY) {
            Check(cuda_, "cuStreamQuery", result);
        }
        if (std::chrono::steady_clock::now() > deadline) {
            stuck_ = true;
            throw std::runtime_error("The frame ring timed out waiting for an earlier frame to reach its texture.");
        }
        std::this_thread::sleep_for(std::chrono::microseconds(100));
    }
}

uint32_t FrameRing::Code(uint64_t sequence) const {
    return uint32_t(id_ * kSequenceSpan + sequence % kSequenceSpan);
}

void FrameRing::Upload(const AVFrame* frame, uint64_t sequence) {
    std::lock_guard<std::mutex> guard(lock_);
    if (stream_ == nullptr || stuck_) {
        throw std::runtime_error("The frame ring is closed.");
    }
    Check(cuda_, "cuCtxPushCurrent", cuda_->cuCtxPushCurrent(context_));
    CUcontext popped;
    try {
        if (sequence > slots_) {
            CUDA_EXTERNAL_SEMAPHORE_WAIT_PARAMS wait{};
            wait.params.fence.value = sequence - slots_;
            Check(cuda_, "cuWaitExternalSemaphoresAsync", cuda_->cuWaitExternalSemaphoresAsync(&consumed_, &wait, 1, stream_));
        }
        CUdeviceptr slot = buffers_[sequence % slots_];
        if (rgba_) {
            AVFrame* converted = ToRgba(frame);
            CUDA_MEMCPY2D rgba{};
            rgba.srcMemoryType = CU_MEMORYTYPE_DEVICE;
            rgba.srcDevice = reinterpret_cast<CUdeviceptr>(converted->data[0]);
            rgba.srcPitch = converted->linesize[0];
            rgba.dstMemoryType = CU_MEMORYTYPE_DEVICE;
            rgba.dstDevice = slot;
            rgba.dstPitch = pitch_;
            rgba.WidthInBytes = width_ * kRgbaTexelSize;
            rgba.Height = height_;
            CUresult copied = cuda_->cuMemcpy2DAsync(&rgba, stream_);
            if (copied == CUDA_SUCCESS) {
                try {
                    WaitForStream();
                } catch (...) {
                    av_frame_free(&converted);
                    throw;
                }
            }
            av_frame_free(&converted);
            Check(cuda_, "cuMemcpy2DAsync", copied);
            cuda_->cuCtxPopCurrent(&popped);
            return;
        }
        CUDA_MEMCPY2D luma{};
        luma.srcMemoryType = CU_MEMORYTYPE_DEVICE;
        luma.srcDevice = reinterpret_cast<CUdeviceptr>(frame->data[0]);
        luma.srcPitch = frame->linesize[0];
        luma.dstMemoryType = CU_MEMORYTYPE_DEVICE;
        luma.dstDevice = slot;
        luma.dstPitch = pitch_;
        luma.WidthInBytes = width_;
        luma.Height = height_;
        Check(cuda_, "cuMemcpy2DAsync", cuda_->cuMemcpy2DAsync(&luma, stream_));
        CUDA_MEMCPY2D chroma{};
        chroma.srcMemoryType = CU_MEMORYTYPE_DEVICE;
        chroma.srcDevice = reinterpret_cast<CUdeviceptr>(frame->data[1]);
        chroma.srcPitch = frame->linesize[1];
        chroma.dstMemoryType = CU_MEMORYTYPE_DEVICE;
        chroma.dstDevice = slot + chromaOffset_;
        chroma.dstPitch = pitch_;
        chroma.WidthInBytes = (width_ + 1) / 2 * 2;
        chroma.Height = (height_ + 1) / 2;
        Check(cuda_, "cuMemcpy2DAsync", cuda_->cuMemcpy2DAsync(&chroma, stream_));
        WaitForStream();
    } catch (...) {
        cuda_->cuCtxPopCurrent(&popped);
        throw;
    }
    cuda_->cuCtxPopCurrent(&popped);
}

Napi::Value FrameRing::UploadFrame(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    Frame* frame = info.Length() == 1 ? Frame::FromValue(info[0]) : nullptr;
    if (frame == nullptr) {
        throw Napi::Error::New(env, "upload requires a frame.");
    }
    AVFrame* av = frame->frame();
    auto* frames = av->hw_frames_ctx ? reinterpret_cast<AVHWFramesContext*>(av->hw_frames_ctx->data) : nullptr;
    if (av->format != AV_PIX_FMT_CUDA || frames == nullptr || frames->sw_format != AV_PIX_FMT_NV12) {
        throw Napi::Error::New(env, "upload requires an nv12 frame in CUDA memory.");
    }
    if (uint32_t(av->width) != width_ || uint32_t(av->height) != height_) {
        throw Napi::Error::New(env, "The frame size does not match the ring.");
    }
    if (stream_ == nullptr) {
        throw Napi::Error::New(env, "The frame ring is closed.");
    }
    auto* worker = new UploadWorker(env, this, info[0].As<Napi::Object>(), av, ++sequence_);
    return worker->Start();
}

Napi::Value FrameRing::Close(const Napi::CallbackInfo& info) {
    std::lock_guard<std::mutex> guard(lock_);
    Release();
    return info.Env().Undefined();
}

}  // namespace framefusion
