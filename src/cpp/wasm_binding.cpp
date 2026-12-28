/*
 * wasm_binding.cpp — browser binding for the vcr-sim engine.
 *
 * Replaces the Android jni_bridge.cpp: exposes the same engine (preset,
 * parameters, events, frame stepping, YUV push, audio) as plain C exports
 * consumed by a small JS glue layer. The engine core (vcr_core.cpp /
 * vcr_audio.cpp / pocketfft) is shared unchanged with the Android app.
 */
#include "vcr_core.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

using namespace vcr;

namespace {

/* ------------------------------------------------------------------ */
/* Frame source backed by JS-pushed frames (YUV decoded by the browser) */
/* ------------------------------------------------------------------ */
class WasmSource : public FrameSource {
public:
    WasmSource() { blank_ = std::make_shared<std::vector<uint8_t>>((size_t)W * H * 3, 0); }

    std::shared_ptr<const std::vector<uint8_t>> frame_for_field(int64_t j) override {
        double t = j / (2.0 * FPS);
        std::lock_guard<std::mutex> lk(mu_);
        auto it = frames_.upper_bound(t + 1e-4);
        if (it == frames_.begin()) return blank_;
        --it;
        return it->second;
    }

    // Push a BGR frame that was rendered at time `pts` (seconds).
    bool push(double pts, std::shared_ptr<std::vector<uint8_t>> f) {
        std::lock_guard<std::mutex> lk(mu_);
        frames_[pts] = std::move(f);
        while (frames_.size() > 8) frames_.erase(frames_.begin());
        return true;
    }

    void end() {
        std::lock_guard<std::mutex> lk(mu_);
        eof_ = true;
    }

    void clear() {
        std::lock_guard<std::mutex> lk(mu_);
        frames_.clear();
    }

    int pending() {
        std::lock_guard<std::mutex> lk(mu_);
        return (int)frames_.size();
    }

private:
    std::mutex mu_;
    std::map<double, std::shared_ptr<std::vector<uint8_t>>> frames_;
    std::shared_ptr<std::vector<uint8_t>> blank_;
    bool eof_ = false;
};

/* ------------------------------------------------------------------ */
/* YUV420 (as produced by WebCodecs / canvas) -> BGR 720x480           */
/* Faithful port of the scaling + colorspace math in the Android pushYUV */
/* ------------------------------------------------------------------ */
inline int clampi(int v, int lo, int hi) { return v < lo ? lo : (v > hi ? hi : v); }

bool push_yuv_to_bgr(WasmSource& src, const uint8_t* Y, const uint8_t* U, const uint8_t* V,
                     int cw, int ch, int rot, int mode, double pts) {
    if (!Y || !U || !V || cw <= 0 || ch <= 0) return false;
    rot = ((rot % 360) + 360) % 360;
    bool sw = rot == 90 || rot == 270;
    double dw = sw ? ch : cw, dh = sw ? cw : ch;
    double rx = 0, ry = 0, rw = W, rh = H;
    if (mode != 0) {
        double A = dw / dh, F = 4.0 / 3.0;
        if ((A > F) == (mode == 1)) {
            rh = H * F / A;
            ry = (H - rh) / 2;
        } else {
            rw = W * A / F;
            rx = (W - rw) / 2;
        }
    }
    int kr = 6537, kgu = 1606, kgv = 3330, kb = 8262;
    auto f = std::make_shared<std::vector<uint8_t>>((size_t)W * H * 3, 0);
    int nsx = std::max(1, std::min(4, (int)std::ceil(dw / rw)));
    int nsy = std::max(1, std::min(4, (int)std::ceil(dh / rh)));
    int x0 = std::max(0, (int)std::ceil(rx - 0.5)), x1 = std::min(W - 1, (int)std::floor(rx + rw - 0.5));
    int y0 = std::max(0, (int)std::ceil(ry - 0.5)), y1 = std::min(H - 1, (int)std::floor(ry + rh - 0.5));
    if (x0 > 0 || y0 > 0 || x1 < W - 1 || y1 < H - 1) std::fill(f->begin(), f->end(), 0);
    int nx = x1 - x0 + 1, ny = y1 - y0 + 1;
    if (nx <= 0 || ny <= 0) return src.push(pts, f);
    auto srcx = [&](double t) { return clampi((int)(t * cw), 0, cw - 1); };
    auto srcy = [&](double t) { return clampi((int)(t * ch), 0, ch - 1); };
    const int cw2 = cw / 2; /* chroma row stride (packed 420) */
    std::vector<int> A1((size_t)nx * nsx), A2((size_t)ny * nsy), C1u(nx), C2u(ny);
    /* A1: per-column Y offset within the source row (row-independent part).
       A2: per-row Y row offset.  C1u: per-column chroma column offset.
       C2u: per-row chroma row offset.  Y plane stride = cw, chroma = cw2. */
    for (int i = 0; i < nx; i++) {
        for (int b = 0; b < nsx; b++) {
            double u = (x0 + i - rx + (b + 0.5) / nsx) / rw;
            int v;
            if (rot == 0) v = srcx(u);
            else if (rot == 180) v = srcx(1 - u);
            else if (rot == 90) v = srcy(1 - u) * cw;
            else v = srcy(u) * cw;
            A1[(size_t)i * nsx + b] = v;
        }
        double u = (x0 + i - rx + 0.5) / rw;
        if (rot == 0) C1u[i] = srcx(u) / 2;
        else if (rot == 180) C1u[i] = srcx(1 - u) / 2;
        else if (rot == 90) C1u[i] = (srcy(1 - u) / 2) * cw2;
        else C1u[i] = (srcy(u) / 2) * cw2;
    }
    for (int i = 0; i < ny; i++) {
        for (int a = 0; a < nsy; a++) {
            double v = (y0 + i - ry + (a + 0.5) / nsy) / rh;
            int w;
            if (rot == 0) w = srcy(v) * cw;
            else if (rot == 180) w = srcy(1 - v) * cw;
            else if (rot == 90) w = srcx(v);
            else w = srcx(1 - v);
            A2[(size_t)i * nsy + a] = w;
        }
        double v = (y0 + i - ry + 0.5) / rh;
        if (rot == 0) C2u[i] = (srcy(v) / 2) * cw2;
        else if (rot == 180) C2u[i] = (srcy(1 - v) / 2) * cw2;
        else if (rot == 90) C2u[i] = srcx(v) / 2;
        else C2u[i] = srcx(1 - v) / 2;
    }
    const int ns = nsx * nsy;
    const int rnd = ns / 2;
    for (int i = 0; i < ny; i++) {
        uint8_t* row = f->data() + ((size_t)(y0 + i) * W + x0) * 3;
        const int* a2 = &A2[(size_t)i * nsy];
        const int c2 = C2u[i];
        for (int k = 0; k < nx; k++) {
            const int* a1 = &A1[(size_t)k * nsx];
            int ys = 0;
            for (int a = 0; a < nsy; a++) {
                const uint8_t* yr = Y + a2[a];
                for (int b = 0; b < nsx; b++) ys += yr[a1[b]];
            }
            int yy = ((ys + rnd) / ns - 16) * 4769;
            int ci = C1u[k] + c2;
            int uu = U[ci] - 128, vv = V[ci] - 128; /* packed 420 chroma index */
            int R = (yy + kr * vv + 2048) >> 12;
            int G = (yy - kgu * uu - kgv * vv + 2048) >> 12;
            int B = (yy + kb * uu + 2048) >> 12;
            row[k * 3] = (uint8_t)(R < 0 ? 0 : (R > 255 ? 255 : R));
            row[k * 3 + 1] = (uint8_t)(G < 0 ? 0 : (G > 255 ? 255 : G));
            row[k * 3 + 2] = (uint8_t)(B < 0 ? 0 : (B > 255 ? 255 : B));
        }
    }
    return src.push(pts, f);
}

/* ------------------------------------------------------------------ */
/* Engine holder                                                        */
/* ------------------------------------------------------------------ */
struct Holder {
    std::shared_ptr<WasmSource> src = std::make_shared<WasmSource>();
    std::unique_ptr<Engine> eng;
    std::mutex fmu;
    std::vector<uint8_t> bgr;
};

Holder* H_(uint64_t h) { return reinterpret_cast<Holder*>(h); }

} // namespace

extern "C" {

/* The wasm module is a WASI executable: on instantiation _start runs and
 * eventually calls proc_exit. main is a no-op and the JS WASI shim makes
 * proc_exit a no-op, so the instance stays alive for the engine API. */
__attribute__((export_name("main"))) int main() { return 0; }

__attribute__((export_name("vcr_version"))) int vcr_version() { return 2; }

__attribute__((export_name("vcr_malloc"))) void* vcr_malloc(size_t n) { return std::malloc(n); }
__attribute__((export_name("vcr_free"))) void vcr_free(void* p) { std::free(p); }

__attribute__((export_name("vcr_create"))) uint64_t vcr_create() {
    return reinterpret_cast<uint64_t>(new Holder());
}

__attribute__((export_name("vcr_destroy"))) void vcr_destroy(uint64_t h) {
    Holder* o = H_(h);
    if (!o) return;
    if (o->eng) { std::lock_guard<std::mutex> lk(o->fmu); o->eng.reset(); }
    o->src->clear();
    delete o;
}

__attribute__((export_name("vcr_start"))) int vcr_start(uint64_t h, const char* preset, int gen, uint64_t seed) {
    try {
        Holder* o = H_(h);
        if (!o) return -1;
        std::unique_ptr<Engine> e(new Engine(o->src, preset ? preset : "clean", gen, seed, 0));
        e->prime();
        std::lock_guard<std::mutex> lk(o->fmu);
        o->eng = std::move(e);
        return 0;
    } catch (...) {
        return -1;
    }
}

__attribute__((export_name("vcr_set_param"))) int vcr_set_param(uint64_t h, const char* key, double v) {
    try {
        Holder* o = H_(h);
        if (!o || !o->eng || !key) return 0;
        return o->eng->params().set(key, v) ? 1 : 0;
    } catch (...) {
        return 0;
    }
}

__attribute__((export_name("vcr_get_param"))) double vcr_get_param(uint64_t h, const char* key) {
    Holder* o = H_(h);
    if (!o || !o->eng || !key) return 0;
    double v = 0;
    if (o->eng->params().get(key, v)) return v;
    Params def;
    def.get(key, v);
    return v;
}

__attribute__((export_name("vcr_param_count"))) int vcr_param_count() {
    return (int)Params::keys().size();
}

__attribute__((export_name("vcr_param_key"))) int vcr_param_key(int i, char* buf, int buflen) {
    auto keys = Params::keys();
    if (i < 0 || i >= (int)keys.size() || !buf || buflen <= 0) return -1;
    int n = (int)std::snprintf(buf, buflen, "%s", keys[i].c_str());
    return n < 0 ? -1 : n;
}

__attribute__((export_name("vcr_presets_count"))) int vcr_presets_count() {
    return (int)preset_names().size();
}

__attribute__((export_name("vcr_preset_name"))) int vcr_preset_name(int i, char* buf, int buflen) {
    auto names = preset_names();
    if (i < 0 || i >= (int)names.size() || !buf || buflen <= 0) return -1;
    int n = (int)std::snprintf(buf, buflen, "%s", names[i].c_str());
    return n < 0 ? -1 : n;
}

__attribute__((export_name("vcr_find_preset"))) int vcr_find_preset(const char* name, char* buf, int buflen) {
    if (!name || !buf || buflen <= 0) return -1;
    std::string canon = find_preset(name);
    int n = (int)std::snprintf(buf, buflen, "%s", canon.c_str());
    return n < 0 ? -1 : n;
}

__attribute__((export_name("vcr_next_frame"))) int vcr_next_frame(uint64_t h, uint8_t* out) {
    try {
        Holder* o = H_(h);
        if (!o || !o->eng || !out) return -1;
        const auto& img = o->eng->next_frame();
        std::lock_guard<std::mutex> lk(o->fmu);
        o->bgr = img;
        if (img.size() >= (size_t)W * H * 3)
            std::memcpy(out, img.data(), (size_t)W * H * 3);
        return (int)img.size();
    } catch (...) {
        return -1;
    }
}

__attribute__((export_name("vcr_field_index"))) int64_t vcr_field_index(uint64_t h) {
    Holder* o = H_(h);
    return o && o->eng ? o->eng->field_index() : 0;
}

__attribute__((export_name("vcr_event"))) void vcr_event(uint64_t h, const char* kind) {
    try {
        Holder* o = H_(h);
        if (o && o->eng && kind) o->eng->event(kind);
    } catch (...) {
    }
}

__attribute__((export_name("vcr_set_gen"))) void vcr_set_gen(uint64_t h, int g) {
    Holder* o = H_(h);
    if (o && o->eng) o->eng->set_gen(g);
}

__attribute__((export_name("vcr_gen"))) int vcr_gen(uint64_t h) {
    Holder* o = H_(h);
    return o && o->eng ? o->eng->gen() : 1;
}

__attribute__((export_name("vcr_set_macrovision"))) void vcr_set_macrovision(int on) {
    set_macrovision(on != 0);
}

__attribute__((export_name("vcr_diag"))) int vcr_diag(uint64_t h, char* buf, int buflen) {
    if (!buf || buflen <= 0) return -1;
    Holder* o = H_(h);
    std::string s;
    if (o) s += "pending " + std::to_string(o->src ? o->src->pending() : 0) + " | ";
    if (o && o->eng) s += o->eng->diag();
    int n = (int)std::snprintf(buf, buflen, "%s", s.c_str());
    return n < 0 ? -1 : n;
}

__attribute__((export_name("vcr_push_yuv"))) int vcr_push_yuv(uint64_t h, const uint8_t* Y, const uint8_t* U, const uint8_t* V,
                                                             int cw, int ch, int rot, int mode, double pts) {
    try {
        Holder* o = H_(h);
        if (!o) return 0;
        return push_yuv_to_bgr(*o->src, Y, U, V, cw, ch, rot, mode, pts) ? 1 : 0;
    } catch (...) {
        return 0;
    }
}

__attribute__((export_name("vcr_source_end"))) void vcr_source_end(uint64_t h) {
    Holder* o = H_(h);
    if (o) o->src->end();
}

__attribute__((export_name("vcr_source_clear"))) void vcr_source_clear(uint64_t h) {
    Holder* o = H_(h);
    if (o) o->src->clear();
}

/* Audio: process n float samples in place-safe manner; events are applied
 * relative to k0 (absolute sample position), mirroring the JNI audio path. */
__attribute__((export_name("vcr_audio"))) int vcr_audio(uint64_t h, const float* in, float* out, int n, int64_t k0) {
    try {
        Holder* o = H_(h);
        if (!o || !o->eng || !in || !out || n <= 0) return 0;
        std::vector<float> x(in, in + n);
        auto evs = o->eng->audio_events();
        for (auto& e : evs) e.k0 -= k0;
        Params P = o->eng->params();
        std::vector<float> y = vcr_audio(x, P, evs, o->eng->gen(), o->eng->seed());
        int m = (int)std::min<size_t>(y.size(), (size_t)n);
        std::memcpy(out, y.data(), (size_t)m * sizeof(float));
        return m;
    } catch (...) {
        return 0;
    }
}

} // extern "C"
