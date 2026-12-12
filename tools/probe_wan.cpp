// Wan 生影片的診斷工具：在電腦上（不用 GPU）跑，回答三個問題：
//   1. 引擎把這顆主模型認成什麼版本？
//   2. 同一組文字編碼器與 VAE 能不能真的出片？
//   3. 官方 safetensors 能不能轉成引擎自己格式的 GGUF，轉完還認不認得？
//
// 這支只給 CI 用，不會編進 App。

#include "stable-diffusion.h"

#include <cstdio>
#include <cstring>
#include <string>

static void on_log(enum sd_log_level_t level, const char* text, void*) {
    if (level >= SD_LOG_INFO) std::fprintf(stderr, "[sd] %s\n", text ? text : "");
}

static sd_ctx_t* open_ctx(const char* diff, const char* t5, const char* vae) {
    sd_ctx_opt_t* opt = sd_ctx_opt_create();
    sd_opt_set_string(opt, "diffusion_model_path", diff);
    sd_opt_set_string(opt, "t5xxl_path", t5);
    sd_opt_set_string(opt, "vae_path", vae);
    sd_opt_set_int(opt, "n_threads", 4);
    sd_opt_set_string(opt, "backend", "cpu");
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

    int frames = sd_ctx_get_video_frame_count(ctx, nullptr, 1);
    if (frames <= 0) frames = 1;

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
        std::printf("用法：probe info|gen|convert ...\n");
        return 2;
    }
    const std::string mode = argv[1];
    if (mode == "info" && argc >= 5) return do_info(argv[2], argv[3], argv[4]);
    if (mode == "gen" && argc >= 6) return do_gen(argv[2], argv[3], argv[4], argv[5]);
    if (mode == "convert" && argc >= 4) return do_convert(argv[2], argv[3]);
    std::printf("參數不足\n");
    return 2;
}
