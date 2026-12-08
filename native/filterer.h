#pragma once

#include <string>
#include <utility>
#include <vector>

#include "common.h"

namespace framefusion {

using NamedFilterContexts = std::vector<std::pair<std::string, AVFilterContext*>>;

struct FilterGraph {
    AVFilterGraph* graph = nullptr;
    NamedFilterContexts sources;
    NamedFilterContexts sinks;

    ~FilterGraph() {
        avfilter_graph_free(&graph);
    }

    AVFilterContext* Source(const std::string& name) const {
        for (const auto& source : sources) {
            if (source.first == name) {
                return source.second;
            }
        }
        return nullptr;
    }
};

class Filterer : public Napi::ObjectWrap<Filterer> {
public:
    static Napi::Function Init(Napi::Env env);
    static Napi::Value Create(const Napi::CallbackInfo& info);

    explicit Filterer(const Napi::CallbackInfo& info);
    ~Filterer() override;

    const FilterGraph* graph() const { return graph_; }

private:
    Napi::Value Filter(const Napi::CallbackInfo& info);

    FilterGraph* graph_ = nullptr;
};

}  // namespace framefusion
