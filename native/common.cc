#include "common.h"

namespace framefusion {

std::string AvErrorMessage(const std::string& prefix, int errnum) {
    char message[AV_ERROR_MAX_STRING_SIZE] = {0};
    av_strerror(errnum, message, sizeof(message));
    return prefix + message;
}

Napi::Value TimestampOrNull(Napi::Env env, int64_t timestamp) {
    if (timestamp == AV_NOPTS_VALUE) {
        return env.Null();
    }
    return Napi::Number::New(env, static_cast<double>(timestamp));
}

Napi::Array RationalToArray(Napi::Env env, AVRational rational) {
    Napi::Array result = Napi::Array::New(env, 2);
    result.Set(0u, Napi::Number::New(env, rational.num));
    result.Set(1u, Napi::Number::New(env, rational.den));
    return result;
}

AVRational RationalFromValue(Napi::Value value, const char* name) {
    if (!value.IsArray() || value.As<Napi::Array>().Length() != 2) {
        throw Napi::TypeError::New(value.Env(),
            std::string(name) + " must be an array with 2 values representing a rational number.");
    }
    Napi::Array array = value.As<Napi::Array>();
    return AVRational{
        array.Get(0u).As<Napi::Number>().Int32Value(),
        array.Get(1u).As<Napi::Number>().Int32Value(),
    };
}

const char* NameOrUnknown(const char* name) {
    return name != nullptr ? name : "unknown";
}

}  // namespace framefusion
