// Wan 生影片的診斷工具：在電腦上（不用 GPU）跑，回答三個問題：
//   1. 引擎把這顆主模型認成什麼版本？
//   2. 同一組文字編碼器與 VAE 能不能真的出片？
//   3. 官方 safetensors 能不能轉成引擎自己格式的 GGUF，轉完還認不認得？
//
// 另外可以用 gen2 模式重現手機上的參數（解析度、幀數、步數、VAE 分塊、
// flash attention）並把每一幀存成 PNG，用來分辨「花的」是引擎哪一段造成的。
// 這支只給 CI 用，不會編進 App。

#include "stable-diffusion.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#define STB_IMAGE_WRITE_STATIC
#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "stb_image_write.h"

static void on_log(enum sd_log_level_t level, const char* text, void*) {
    if (level >= SD_LOG_INFO) std::fprintf(stderr, "[sd] %s\n", text ? text : "");
}

static int env_int(const char* name, int fallback) {
    const char* v = std::getenv(name);
    if (v == nullptr || *v == '\0') return fallback;
    return std::atoi(v);
}

static float env_float(const char* name, float fallback) {
    const char* v = std::getenv(name);
    if (v == nullptr || *v == '\0') return fallback;
    return static_cast<float>(std::atof(v));
}

static sd_ctx_t* open_ctx(const char* diff, const char* t5, const char* vae, bool flash = false) {
    sd_ctx_opt_t* opt = sd_ctx_opt_create();
    sd_opt_set_string(opt, "diffusion_model_path", diff);
    sd_opt_set_string(opt, "t5xxl_path", t5);
    sd_opt_set_string(opt, "vae_path", vae);
    sd_opt_set_int(opt, "n_threads", 4);
    sd_opt_set_string(opt, "backend", "cpu");
    // App 的 sd_jni.cpp 沒有指定 attn 時會把 flash_attn 設成 true；這裡可以照它重現。
    sd_opt_set_bool(opt, "flash_attn", flash);
    sd_ctx_t* ctx = nullptr;
    const sd_status_t st = sd_ctx_create(opt, &ctx);
    sd_opt_free(opt);
    std::printf("  ctx_create=%d", int(st));
    if (st != SD_STATUS_OK || ctx == nullptr) {
        std::printf(" err=%s\n", sd_get_last_error());
        return nullptr;
    }
    std::printf(" version=%s video=%d\n", sd_get_model_version_name(ctx),
                int(sd_ctx_supports_video_generation(ctx)));
    return ctx;
}

static int do_info(const char* diff, const char* t5, const char* vae) {
    std::printf("== 只看模型資訊：%s\n", diff);
    sd_ctx_t* ctx = open_ctx(diff, t5, vae);
    if (!ctx) return 1;
    std::printf("  frames(要求 1 幀時實際)=%d\n", sd_ctx_get_video_frame_count(ctx, nullptr, 1));
    sd_ctx_free(ctx);
    return 0;
}

static int do_gen(const char* diff, const char* t5, const char* vae, const char* prompt) {
    std::printf("== 實際生成：%s\n", diff);
    sd_ctx_t* ctx = open_ctx(diff, t5, vae);
    if (!ctx) return 1;

    int frames = sd_ctx_get_video_frame_count(ctx, nullptr, 5);
    if (frames <= 0) frames = 5;

    sd_vid_gen_opt_t* v = sd_vid_gen_opt_create();
    sd_opt_set_string(v, "prompt", prompt);
    sd_opt_set_int(v, "width", 416);
    sd_opt_set_int(v, "height", 240);
    sd_opt_set_int(v, "video_frames", frames);
    sd_opt_set_int(v, "fps", 8);
    sd_opt_set_int(v, "sample.steps", 1);
    sd_opt_set_float(v, "sample.guidance.txt_cfg", 6.0);
    sd_opt_set_float(v, "sample.flow_shift", 3.0);
    sd_opt_set_int(v, "seed", 42);
    sd_opt_set_bool(v, "vae_tiling.enabled", true);

    sd_result_t* result = nullptr;
    const sd_status_t st = sd_generate_video(ctx, v, &result);
    sd_opt_free(v);
    std::printf("  generate=%d", int(st));
    if (st != SD_STATUS_OK || result == nullptr) {
        std::printf(" err=%s\n", sd_get_last_error());
        sd_ctx_free(ctx);
        return 1;
    }
    std::printf(" frames=%zu fps=%d\n", sd_result_get_image_count(result), sd_result_get_fps(result));
    sd_result_free(result);
    sd_ctx_free(ctx);
    return 0;
}

// 用環境變數重現手機參數並存出所有畫格 PNG：
// PW/PH（解析度）、PFRAMES（幀數）、PSTEPS（步數）、PCFG（cfg）、PSEED（種子）、
// PTEMPORAL（1＝開時間分塊）、PFLASH（1＝開 flash attention）、POUT（輸出資料夾）。
static int do_gen2(const char* diff, const char* t5, const char* vae, const char* prompt) {
    const int width     = env_int("PW", 320);
    const int height    = env_int("PH", 192);
    const int frames    = env_int("PFRAMES", 33);
    const int steps     = env_int("PSTEPS", 10);
    const float cfg     = env_float("PCFG", 6.0f);
    const int seed      = env_int("PSEED", 42);
    const bool temporal = env_int("PTEMPORAL", 0) != 0;
    const bool flash    = env_int("PFLASH", 1) != 0;
    const char* outdir  = std::getenv("POUT");
    std::printf("== gen2 %dx%d frames=%d steps=%d cfg=%.1f temporal=%d flash=%d\n",
                width, height, frames, steps, cfg, int(temporal), int(flash));
    sd_ctx_t* ctx = open_ctx(diff, t5, vae, flash);
    if (!ctx) return 1;

    sd_vid_gen_opt_t* v = sd_vid_gen_opt_create();
    sd_opt_set_string(v, "prompt", prompt);
    sd_opt_set_int(v, "width", width);
    sd_opt_set_int(v, "height", height);
    sd_opt_set_int(v, "video_frames", frames);
    sd_opt_set_int(v, "fps", 16);
    sd_opt_set_int(v, "sample.steps", steps);
    sd_opt_set_float(v, "sample.guidance.txt_cfg", cfg);
    sd_opt_set_int(v, "seed", seed);
    sd_opt_set_bool(v, "vae_tiling.enabled", true);
    sd_opt_set_bool(v, "vae_tiling.temporal_tiling", temporal);

    sd_result_t* result = nullptr;
    const sd_status_t st = sd_generate_video(ctx, v, &result);
    sd_opt_free(v);
    std::printf("  generate=%d", int(st));
    if (st != SD_STATUS_OK || result == nullptr) {
        std::printf(" err=%s\n", sd_get_last_error());
        sd_ctx_free(ctx);
        return 1;
    }
    const size_t count = sd_result_get_image_count(result);
    std::printf(" frames=%zu fps=%d\n", count, sd_result_get_fps(result));
    std::fflush(stdout);

    const size_t want = static_cast<size_t>(width) * static_cast<size_t>(height) * 3;
    int saved = 0;
    for (size_t i = 0; i < count; ++i) {
        const sd_tensor_t* frame = sd_result_get_image(result, i);
        if (frame == nullptr) continue;
        const size_t bytes = sd_tensor_byte_size(frame);
        const void* data   = sd_tensor_data(frame);
        if (data == nullptr || bytes < want) {
            std::printf("  frame %zu 大小不符：%zu（預期 %zu）\n", i, bytes, want);
            continue;
        }
        if (outdir != nullptr && *outdir != '\0') {
            char path[1024];
            std::snprintf(path, sizeof(path), "%s/frame_%03zu.png", outdir, i);
            if (stbi_write_png(path, width, height, 3, data, width * 3)) saved++;
        }
    }
    std::printf("  saved=%d png\n", saved);
    sd_result_free(result);
    sd_ctx_free(ctx);
    return 0;
}

static int do_convert(const char* in, const char* out) {
    std::printf("== 轉檔：%s → %s\n", in, out);
    const bool ok = convert(in, nullptr, out, SD_TYPE_Q4_K, nullptr, true);
    if (!ok) {
        std::printf("  convert 失敗 err=%s\n", sd_get_last_error());
        return 1;
    }
    std::printf("  convert 完成\n");
    return 0;
}

int main(int argc, char** argv) {
    sd_set_log_callback(on_log, nullptr, false);
    if (argc < 2) {
        std::printf("用法：probe info|gen|gen2|convert ...\n");
        return 2;
    }
    const std::string mode = argv[1];
    if (mode == "info" && argc >= 5) return do_info(argv[2], argv[3], argv[4]);
    if (mode == "gen" && argc >= 6) return do_gen(argv[2], argv[3], argv[4], argv[5]);
    if (mode == "gen2" && argc >= 6) return do_gen2(argv[2], argv[3], argv[4], argv[5]);
    if (mode == "convert" && argc >= 4) return do_convert(argv[2], argv[3]);
    std::printf("參數不足\n");
    return 2;
}
