#include "demuxer.h"

#include <cstdio>
#include <utility>
#include <vector>

#include "media.h"

namespace framefusion {

namespace {

using FormatOptions = std::vector<std::pair<std::string, std::string>>;

class OpenWorker : public PromiseWorker {
public:
    OpenWorker(Napi::Env env, std::string url, FormatOptions options)
        : PromiseWorker(env), url_(std::move(url)), options_(std::move(options)) {}

    ~OpenWorker() override {
        avformat_close_input(&format_);
    }

protected:
    void Execute() override {
        int ret;
        if (!(format_ = avformat_alloc_context())) {
            SetError(AvErrorMessage("Problem allocating demuxer: ", AVERROR(ENOMEM)));
            return;
        }
        AVDictionary* options = nullptr;
        for (const auto& [key, value] : options_) {
            av_dict_set(&options, key.c_str(), value.c_str(), 0);
        }
        ret = avformat_open_input(&format_, url_.c_str(), nullptr, &options);
        av_dict_free(&options);
        if (ret) {
            SetError(AvErrorMessage("Problem opening input format: ", ret));
            return;
        }
        if ((ret = avformat_find_stream_info(format_, nullptr))) {
            printf("DEBUG: Could not find stream info for file %s, return value %i.", url_.c_str(), ret);
        }
    }

    Napi::Value Result() override {
        Napi::Env env = Env();
        AVFormatContext* format = format_;
        format_ = nullptr;
        return GetAddonData(env)->demuxer.New({Napi::External<AVFormatContext>::New(env, format)});
    }

private:
    std::string url_;
    FormatOptions options_;
    AVFormatContext* format_ = nullptr;
};

FormatOptions ToFormatOptions(Napi::Object object) {
    FormatOptions options;
    Napi::Array keys = object.GetPropertyNames();
    for (uint32_t i = 0; i < keys.Length(); i++) {
        Napi::Value key = keys.Get(i);
        options.emplace_back(key.ToString().Utf8Value(), object.Get(key).ToString().Utf8Value());
    }
    return options;
}

class DemuxerWorker : public PromiseWorker {
public:
    DemuxerWorker(Napi::Env env, Demuxer* demuxer)
        : PromiseWorker(env), demuxer_(demuxer), demuxerRef_(Napi::Persistent(demuxer->Value())) {}

protected:
    AVFormatContext* Context() {
        AVFormatContext* format = demuxer_->context();
        if (format == nullptr) {
            SetError("Format context has been deleted.");
        }
        return format;
    }

private:
    Demuxer* demuxer_;
    Napi::ObjectReference demuxerRef_;
};

class ReadWorker : public DemuxerWorker {
public:
    using DemuxerWorker::DemuxerWorker;

    ~ReadWorker() override {
        av_packet_free(&packet_);
    }

protected:
    void Execute() override {
        AVFormatContext* format = Context();
        if (format == nullptr) {
            return;
        }
        packet_ = av_packet_alloc();
        int ret = av_read_frame(format, packet_);
        if (ret == AVERROR_EOF) {
            av_packet_free(&packet_);
        } else if (ret < 0) {
            SetError(AvErrorMessage("Problem reading frame: ", ret));
        }
    }

    Napi::Value Result() override {
        if (packet_ == nullptr) {
            return Env().Null();
        }
        AVPacket* packet = packet_;
        packet_ = nullptr;
        return Packet::Create(Env(), packet);
    }

private:
    AVPacket* packet_ = nullptr;
};

class SeekWorker : public DemuxerWorker {
public:
    SeekWorker(Napi::Env env, Demuxer* demuxer, int streamIndex, int64_t timestamp, int flags)
        : DemuxerWorker(env, demuxer), streamIndex_(streamIndex), timestamp_(timestamp), flags_(flags) {}

protected:
    void Execute() override {
        AVFormatContext* format = Context();
        if (format == nullptr) {
            return;
        }
        int ret = av_seek_frame(format, streamIndex_, timestamp_, flags_);
        if (ret < 0) {
            SetError(AvErrorMessage("Problem seeking frame: ", ret));
        }
    }

    Napi::Value Result() override {
        return Env().Null();
    }

private:
    int streamIndex_;
    int64_t timestamp_;
    int flags_;
};

const char* MediaTypeName(AVMediaType type) {
    const char* name = av_get_media_type_string(type);
    return name != nullptr ? name : "data";
}

Napi::Value CodecParFormat(Napi::Env env, const AVCodecParameters* params) {
    const char* name = nullptr;
    switch (params->codec_type) {
    case AVMEDIA_TYPE_VIDEO:
        name = av_get_pix_fmt_name(static_cast<AVPixelFormat>(params->format));
        break;
    case AVMEDIA_TYPE_AUDIO:
        name = av_get_sample_fmt_name(static_cast<AVSampleFormat>(params->format));
        break;
    default:
        name = av_get_pix_fmt_name(static_cast<AVPixelFormat>(params->format));
        if (name == nullptr) {
            name = av_get_sample_fmt_name(static_cast<AVSampleFormat>(params->format));
        }
        break;
    }
    if (name == nullptr) {
        return env.Null();
    }
    return Napi::String::New(env, name);
}

}  // namespace

Napi::Function Demuxer::Init(Napi::Env env) {
    return DefineClass(env, "Demuxer", {
        InstanceMethod<&Demuxer::Read>("read"),
        InstanceMethod<&Demuxer::Seek>("seek"),
        InstanceMethod<&Demuxer::ForceClose>("forceClose"),
    });
}

Napi::Value Demuxer::Open(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        throw Napi::TypeError::New(env, "Demuxer requires a filename or URL.");
    }
    FormatOptions options;
    if (info.Length() > 1 && !info[1].IsUndefined()) {
        if (!info[1].IsObject()) {
            throw Napi::TypeError::New(env, "Demuxer options must be an object.");
        }
        options = ToFormatOptions(info[1].As<Napi::Object>());
    }
    auto* worker = new OpenWorker(env, info[0].As<Napi::String>().Utf8Value(), std::move(options));
    return worker->Start();
}

Demuxer* Demuxer::FromValue(Napi::Value value) {
    return UnwrapInstance<Demuxer>(value, GetAddonData(value.Env())->demuxer);
}

Demuxer::Demuxer(const Napi::CallbackInfo& info) : Napi::ObjectWrap<Demuxer>(info) {
    Napi::Env env = info.Env();
    if (info.Length() != 1 || !info[0].IsExternal()) {
        throw Napi::TypeError::New(env, "Demuxer cannot be constructed directly.");
    }
    format_ = info[0].As<Napi::External<AVFormatContext>>().Data();

    Napi::Object self = info.This().As<Napi::Object>();
    self.Set("streams", Streams(env));
    self.Set("duration", Napi::Number::New(env, static_cast<double>(format_->duration)));
}

Demuxer::~Demuxer() {
    Close();
}

Napi::Array Demuxer::Streams(Napi::Env env) const {
    Napi::Array streams = Napi::Array::New(env, format_->nb_streams);
    for (uint32_t i = 0; i < format_->nb_streams; i++) {
        const AVStream* stream = format_->streams[i];
        const AVCodecParameters* params = stream->codecpar;

        Napi::Object codecpar = Napi::Object::New(env);
        codecpar.Set("codec_type", MediaTypeName(params->codec_type));
        codecpar.Set("name", avcodec_get_name(params->codec_id));
        codecpar.Set("format", CodecParFormat(env, params));
        codecpar.Set("width", Napi::Number::New(env, params->width));
        codecpar.Set("height", Napi::Number::New(env, params->height));
        codecpar.Set("color_range", NameOrUnknown(av_color_range_name(params->color_range)));
        codecpar.Set("color_space", NameOrUnknown(av_color_space_name(params->color_space)));

        Napi::Object result = Napi::Object::New(env);
        result.Set("time_base", RationalToArray(env, stream->time_base));
        result.Set("duration", TimestampOrNull(env, stream->duration));
        result.Set("sample_aspect_ratio", RationalToArray(env, stream->sample_aspect_ratio));
        result.Set("codecpar", codecpar);
        streams.Set(i, result);
    }
    return streams;
}

void Demuxer::Close() {
    avformat_close_input(&format_);
}

Napi::Value Demuxer::Read(const Napi::CallbackInfo& info) {
    auto* worker = new ReadWorker(info.Env(), this);
    return worker->Start();
}

Napi::Value Demuxer::Seek(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() != 1 || !info[0].IsObject()) {
        throw Napi::TypeError::New(env, "Seek must have exactly one options object argument.");
    }
    Napi::Object options = info[0].As<Napi::Object>();

    int streamIndex = -1;
    Napi::Value streamIndexValue = options.Get("stream_index");
    if (streamIndexValue.IsNumber()) {
        streamIndex = streamIndexValue.As<Napi::Number>().Int32Value();
    }
    Napi::Value timestampValue = options.Get("timestamp");
    if (!timestampValue.IsNumber()) {
        throw Napi::Error::New(env, "Timestamp must by specified with a number.");
    }
    if (streamIndex < 0) {
        throw Napi::Error::New(env, "Stream index must be provided when seeking by timestamp.");
    }
    int64_t timestamp = timestampValue.As<Napi::Number>().Int64Value();

    int flags = AVSEEK_FLAG_BACKWARD;
    Napi::Value any = options.Get("any");
    if (any.IsBoolean() && any.As<Napi::Boolean>().Value()) {
        flags |= AVSEEK_FLAG_ANY;
    }

    auto* worker = new SeekWorker(env, this, streamIndex, timestamp, flags);
    return worker->Start();
}

Napi::Value Demuxer::ForceClose(const Napi::CallbackInfo& info) {
    if (format_ != nullptr) {
        if (format_->pb != nullptr) {
            int ret = avio_closep(&format_->pb);
            if (ret < 0) {
                printf("DEBUG: For url '%s', %s", (format_->url != nullptr) ? format_->url : "unknown",
                       AvErrorMessage("error closing IO: ", ret).c_str());
            }
        }
        Close();
    }
    return info.Env().Undefined();
}

}  // namespace framefusion
