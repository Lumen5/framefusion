#include "filterer.h"

#include <memory>

#include "media.h"

namespace framefusion {

namespace {

struct SourceParams {
    std::string name;
    std::string args;
};

struct SinkParams {
    std::string name;
    bool hasPixelFormat = false;
    AVPixelFormat pixelFormat = AV_PIX_FMT_NONE;
};

AVFilterInOut* LinkInOut(const std::string& name, AVFilterContext* context, AVFilterInOut* next) {
    AVFilterInOut* inOut = avfilter_inout_alloc();
    if (inOut == nullptr) {
        return nullptr;
    }
    inOut->name = av_strdup(name.c_str());
    inOut->filter_ctx = context;
    inOut->pad_idx = 0;
    inOut->next = next;
    return inOut;
}

class CreateWorker : public PromiseWorker {
public:
    CreateWorker(Napi::Env env, std::vector<SourceParams> sources, std::vector<SinkParams> sinks, std::string spec)
        : PromiseWorker(env), sources_(std::move(sources)), sinks_(std::move(sinks)), spec_(std::move(spec)) {}

protected:
    void Execute() override {
        graph_ = std::make_unique<FilterGraph>();
        graph_->graph = avfilter_graph_alloc();
        if (graph_->graph == nullptr) {
            SetError("Failed to allocate filter resources.");
            return;
        }

        AVFilterInOut* outputs = nullptr;
        AVFilterInOut* inputs = nullptr;
        if (!CreateSources(&outputs) || !CreateSinks(&inputs)) {
            avfilter_inout_free(&outputs);
            avfilter_inout_free(&inputs);
            return;
        }

        int ret = avfilter_graph_parse_ptr(graph_->graph, spec_.c_str(), &inputs, &outputs, nullptr);
        avfilter_inout_free(&outputs);
        avfilter_inout_free(&inputs);
        if (ret < 0) {
            SetError("Failed to parse filter graph.");
            return;
        }

        ret = avfilter_graph_config(graph_->graph, nullptr);
        if (ret < 0) {
            SetError("Failed to configure filter graph.");
        }
    }

    Napi::Value Result() override {
        Napi::Env env = Env();
        FilterGraph* graph = graph_.release();
        return GetAddonData(env)->filterer.New({Napi::External<FilterGraph>::New(env, graph)});
    }

private:
    bool CreateSources(AVFilterInOut** outputs) {
        const AVFilter* buffer = avfilter_get_by_name("buffer");
        for (auto it = sources_.rbegin(); it != sources_.rend(); ++it) {
            if (graph_->Source(it->name) != nullptr) {
                SetError("Filter sources must have unique names.");
                return false;
            }
            AVFilterContext* context = nullptr;
            int ret = avfilter_graph_create_filter(&context, buffer, it->name.c_str(), it->args.c_str(),
                                                   nullptr, graph_->graph);
            if (ret < 0) {
                SetError("Failed to allocate source filter graph.");
                return false;
            }
            graph_->sources.insert(graph_->sources.begin(), {it->name, context});
            AVFilterInOut* linked = LinkInOut(it->name, context, *outputs);
            if (linked == nullptr) {
                SetError("Failed to allocate filter resources.");
                return false;
            }
            *outputs = linked;
        }
        return true;
    }

    bool CreateSinks(AVFilterInOut** inputs) {
        const AVFilter* buffersink = avfilter_get_by_name("buffersink");
        for (auto it = sinks_.rbegin(); it != sinks_.rend(); ++it) {
            for (const auto& sink : graph_->sinks) {
                if (sink.first == it->name) {
                    SetError("Filter sinks must have unique names.");
                    return false;
                }
            }
            AVFilterContext* context = avfilter_graph_alloc_filter(graph_->graph, buffersink, it->name.c_str());
            if (context == nullptr) {
                SetError("Failed to allocate sink filter graph.");
                return false;
            }
            if (it->hasPixelFormat) {
                int ret = av_opt_set_array(context, "pixel_formats", AV_OPT_SEARCH_CHILDREN, 0, 1,
                                           AV_OPT_TYPE_PIXEL_FMT, &it->pixelFormat);
                if (ret < 0) {
                    av_log(nullptr, AV_LOG_ERROR, "Cannot set output pixel format\n");
                }
            }
            if (avfilter_init_dict(context, nullptr) < 0) {
                SetError("Failed to allocate sink filter graph.");
                return false;
            }
            graph_->sinks.insert(graph_->sinks.begin(), {it->name, context});
            AVFilterInOut* linked = LinkInOut(it->name, context, *inputs);
            if (linked == nullptr) {
                SetError("Failed to allocate filter resources.");
                return false;
            }
            *inputs = linked;
        }
        return true;
    }

    std::vector<SourceParams> sources_;
    std::vector<SinkParams> sinks_;
    std::string spec_;
    std::unique_ptr<FilterGraph> graph_;
};

class FilterWorker : public PromiseWorker {
public:
    FilterWorker(Napi::Env env, Filterer* filterer)
        : PromiseWorker(env), graph_(filterer->graph()), filtererRef_(Napi::Persistent(filterer->Value())) {}

    ~FilterWorker() override {
        for (auto& output : outputs_) {
            for (AVFrame* frame : output.second) {
                av_frame_free(&frame);
            }
        }
    }

    void AddFrame(AVFilterContext* source, Napi::Object frameObject, AVFrame* frame) {
        frameRefs_.push_back(Napi::Persistent(frameObject));
        inputs_.emplace_back(source, frame);
    }

protected:
    void Execute() override {
        for (const auto& input : inputs_) {
            int ret = av_buffersrc_add_frame_flags(input.first, input.second, AV_BUFFERSRC_FLAG_KEEP_REF);
            if (ret < 0) {
                SetError("Error while feeding the filtergraph.");
                return;
            }
        }

        for (const auto& sink : graph_->sinks) {
            outputs_.emplace_back(sink.first, std::vector<AVFrame*>());
            std::vector<AVFrame*>& frames = outputs_.back().second;
            while (true) {
                AVFrame* frame = av_frame_alloc();
                int ret = av_buffersink_get_frame(sink.second, frame);
                if (ret < 0) {
                    av_frame_free(&frame);
                    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) {
                        break;
                    }
                    SetError("Error while filtering.");
                    return;
                }
                frames.push_back(frame);
            }
        }
    }

    Napi::Value Result() override {
        Napi::Env env = Env();
        Napi::Array result = Napi::Array::New(env, outputs_.size());
        for (uint32_t i = 0; i < outputs_.size(); i++) {
            std::vector<AVFrame*>& outputFrames = outputs_[i].second;
            Napi::Array frames = Napi::Array::New(env, outputFrames.size());
            for (uint32_t j = 0; j < outputFrames.size(); j++) {
                AVFrame* frame = outputFrames[j];
                outputFrames[j] = nullptr;
                frames.Set(j, Frame::Create(env, frame));
            }
            Napi::Object output = Napi::Object::New(env);
            output.Set("name", outputs_[i].first);
            output.Set("frames", frames);
            result.Set(i, output);
        }
        return result;
    }

private:
    const FilterGraph* graph_;
    Napi::ObjectReference filtererRef_;
    std::vector<Napi::ObjectReference> frameRefs_;
    std::vector<std::pair<AVFilterContext*, AVFrame*>> inputs_;
    std::vector<std::pair<std::string, std::vector<AVFrame*>>> outputs_;
};

std::string RequiredString(Napi::Object object, const char* key, const char* context) {
    Napi::Value value = object.Get(key);
    if (!value.IsString()) {
        throw Napi::TypeError::New(object.Env(), std::string(context) + " requires a string '" + key + "'.");
    }
    return value.As<Napi::String>().Utf8Value();
}

int32_t RequiredInt(Napi::Object object, const char* key, const char* context) {
    Napi::Value value = object.Get(key);
    if (!value.IsNumber()) {
        throw Napi::TypeError::New(object.Env(), std::string(context) + " requires a number '" + key + "'.");
    }
    return value.As<Napi::Number>().Int32Value();
}

Napi::Array RequiredArray(Napi::Object object, const char* key) {
    Napi::Value value = object.Get(key);
    if (!value.IsArray()) {
        throw Napi::TypeError::New(object.Env(), std::string("Filterer requires an array '") + key + "'.");
    }
    return value.As<Napi::Array>();
}

SourceParams ParseSource(Napi::Object params) {
    const char* context = "Filterer inputParams";
    std::string name = RequiredString(params, "name", context);
    int32_t width = RequiredInt(params, "width", context);
    int32_t height = RequiredInt(params, "height", context);
    std::string pixelFormat = RequiredString(params, "pixelFormat", context);
    AVRational timeBase = RationalFromValue(params.Get("timeBase"), "Filterer inputParams timeBase");
    AVRational pixelAspect = RationalFromValue(params.Get("pixelAspect"), "Filterer inputParams pixelAspect");

    char args[512];
    int length = snprintf(args, sizeof(args), "video_size=%dx%d:pix_fmt=%d:time_base=%d/%d:pixel_aspect=%d/%d",
                          width, height, av_get_pix_fmt(pixelFormat.c_str()),
                          timeBase.num, timeBase.den, pixelAspect.num, pixelAspect.den);
    Napi::Value colorSpace = params.Get("colorSpace");
    if (colorSpace.IsString()) {
        int space = av_color_space_from_name(colorSpace.As<Napi::String>().Utf8Value().c_str());
        if (space < 0) {
            throw Napi::Error::New(params.Env(), "Filterer inputParams colorSpace is not known.");
        }
        length += snprintf(args + length, sizeof(args) - length, ":colorspace=%d", space);
    }
    Napi::Value colorRange = params.Get("colorRange");
    if (colorRange.IsString()) {
        int range = av_color_range_from_name(colorRange.As<Napi::String>().Utf8Value().c_str());
        if (range < 0) {
            throw Napi::Error::New(params.Env(), "Filterer inputParams colorRange is not known.");
        }
        snprintf(args + length, sizeof(args) - length, ":range=%d", range);
    }
    return SourceParams{name, args};
}

SinkParams ParseSink(Napi::Object params) {
    SinkParams sink;
    sink.name = RequiredString(params, "name", "Filterer outputParams");
    Napi::Value pixelFormat = params.Get("pixelFormat");
    if (pixelFormat.IsString()) {
        sink.hasPixelFormat = true;
        sink.pixelFormat = av_get_pix_fmt(pixelFormat.As<Napi::String>().Utf8Value().c_str());
    }
    return sink;
}

}  // namespace

Napi::Function Filterer::Init(Napi::Env env) {
    return DefineClass(env, "Filterer", {
        InstanceMethod<&Filterer::Filter>("filter"),
    });
}

Napi::Value Filterer::Create(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() != 1 || !info[0].IsObject()) {
        throw Napi::TypeError::New(env, "Filterer requires a single options object.");
    }
    Napi::Object options = info[0].As<Napi::Object>();

    if (RequiredString(options, "filterType", "Filterer") != "video") {
        throw Napi::TypeError::New(env, "Only video filterers are supported.");
    }

    std::vector<SourceParams> sources;
    Napi::Array inputParams = RequiredArray(options, "inputParams");
    for (uint32_t i = 0; i < inputParams.Length(); i++) {
        sources.push_back(ParseSource(inputParams.Get(i).As<Napi::Object>()));
    }

    std::vector<SinkParams> sinks;
    Napi::Array outputParams = RequiredArray(options, "outputParams");
    for (uint32_t i = 0; i < outputParams.Length(); i++) {
        sinks.push_back(ParseSink(outputParams.Get(i).As<Napi::Object>()));
    }

    std::string spec = RequiredString(options, "filterSpec", "Filterer");

    auto* worker = new CreateWorker(env, std::move(sources), std::move(sinks), std::move(spec));
    return worker->Start();
}

Filterer::Filterer(const Napi::CallbackInfo& info) : Napi::ObjectWrap<Filterer>(info) {
    if (info.Length() != 1 || !info[0].IsExternal()) {
        throw Napi::TypeError::New(info.Env(), "Filterer cannot be constructed directly.");
    }
    graph_ = info[0].As<Napi::External<FilterGraph>>().Data();
}

Filterer::~Filterer() {
    delete graph_;
}

Napi::Value Filterer::Filter(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() != 1 || !info[0].IsArray()) {
        throw Napi::TypeError::New(env, "Filter requires an array of { name, frames } objects.");
    }
    auto worker = std::make_unique<FilterWorker>(env, this);
    Napi::Array inputs = info[0].As<Napi::Array>();
    for (uint32_t i = 0; i < inputs.Length(); i++) {
        Napi::Object input = inputs.Get(i).As<Napi::Object>();
        std::string name = RequiredString(input, "name", "Filter input");
        AVFilterContext* source = graph_->Source(name);
        if (source == nullptr) {
            throw Napi::Error::New(env, "Frame name not found in source contexts.");
        }
        Napi::Array frames = RequiredArray(input, "frames");
        for (uint32_t j = 0; j < frames.Length(); j++) {
            Napi::Value value = frames.Get(j);
            Frame* frame = Frame::FromValue(value);
            if (frame == nullptr) {
                throw Napi::TypeError::New(env, "Filter accepts only frames.");
            }
            if (frame->frame() == nullptr) {
                throw Napi::Error::New(env, "Filter cannot take a released frame.");
            }
            worker->AddFrame(source, value.As<Napi::Object>(), frame->frame());
        }
    }
    return worker.release()->Start();
}

}  // namespace framefusion
