// stable-diffusion.cpp 的手機橋接層。
//
// 只做一件事：把「載入模型 → 文字生影片 → 一幀一幀交出去」包成幾個 Java 呼叫。
// 影片編碼、存檔、進度顯示都在 Kotlin 端；這裡不碰 Android 的媒體 API。
//
// 為什麼是一幀一幀給：一支 480p、81 幀的影片是 97 MB 的原始像素，
// 整包塞回 Java 會讓記憶體瞬間多背一份，改成每幀 1.2 MB 分批取，
// 邊取邊編碼，峰值只多一幀。

#include <jni.h>
#include <android/log.h>

#include <atomic>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <dlfcn.h>
#include <fcntl.h>
#include <time.h>
#include <mutex>
#include <string>
#include <unistd.h>
#include <signal.h>
#include <sys/mman.h>
#include <unwind.h>
#include <vector>

#include "stable-diffusion.h"

#define LOG_TAG "SdVk"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

// 引擎自己的紀錄（模型辨識、載入、每一步的警告）。失敗時把最後幾行一起回給 App，
// 否則畫面上永遠只有一句「prompt encoding failed」，看不出是哪個檔案出問題。
long long time_unix_ms() {
    struct timespec ts {};
    clock_gettime(CLOCK_REALTIME, &ts);
    return static_cast<long long>(ts.tv_sec) * 1000LL + ts.tv_nsec / 1000000LL;
}

std::mutex g_log_mutex;
std::deque<std::string> g_log_lines;

// NPU 跑不動時常常是原生層直接中斷（App 跳出、來不及顯示錯誤），
// 所以引擎紀錄同時寫進檔案，崩潰時再把最後一段附在崩潰紀錄裡。
std::mutex g_log_file_mutex;
int g_log_fd = -1;
char g_log_path[512] = {0};
char g_crash_path[512] = {0};
bool g_crash_installed = false;

void append_log_file(const char* text) {
    std::lock_guard<std::mutex> lock(g_log_file_mutex);
    if (g_log_fd < 0 || text == nullptr) return;
    const size_t n = std::strlen(text);
    if (n > 0) {
        const ssize_t w = write(g_log_fd, text, n);
        (void) w;
    }
    (void) !write(g_log_fd, "\n", 1);
    // 進度／階段這類標記立即寫到磁碟：程序被系統砍掉時最後一行才留得住
    if (n >= 2 && text[0] == '-' && text[1] == '-') {
        (void) fsync(g_log_fd);
    }
}

// 訊號處理用的替代堆疊（每個執行緒各一份）：SA_ONSTACK 沒有真的配置時，
// 堆疊溢位類崩潰會救不起來。生成在獨立的 wan-video 執行緒跑，所以 nativeGenerate 開頭也要裝。
static thread_local char g_alt_stack[65536];
static thread_local bool g_alt_stack_ready = false;
static void ensure_alt_stack() {
    if (g_alt_stack_ready) return;
    stack_t ss {};
    ss.ss_sp = g_alt_stack;
    ss.ss_size = sizeof(g_alt_stack);
    ss.ss_flags = 0;
    if (sigaltstack(&ss, nullptr) == 0) g_alt_stack_ready = true;
}

// NPU 診斷用的環境變數（GGML_HEXAGON_*）。格式固定是「KEY=VALUE;KEY=VALUE」，
// 在建立引擎之前套用；引擎的 Hexagon 後端就是在建立 registry 時讀這些值。
void apply_env_spec(const std::string& spec) {
    size_t pos = 0;
    while (pos < spec.size()) {
        const size_t end = spec.find(';', pos);
        const std::string item = spec.substr(pos, end == std::string::npos ? std::string::npos : end - pos);
        const size_t eq = item.find('=');
        if (eq != std::string::npos && eq > 0) {
            const std::string key = item.substr(0, eq);
            const std::string val = item.substr(eq + 1);
            if (setenv(key.c_str(), val.c_str(), 1) != 0) {
                LOGE("setenv %s failed", key.c_str());
            }
        }
        if (end == std::string::npos) break;
        pos = end + 1;
    }
}

// 讀一個檔案的尾段（崩潰摘要用）：只拿最後 max_bytes，不會把整份 log 塞進來。
std::string read_file_tail(const std::string& path, size_t max_bytes) {
    FILE* f = fopen(path.c_str(), "rb");
    if (f == nullptr) return std::string();
    std::string out;
    if (fseek(f, 0, SEEK_END) == 0) {
        const long size = ftell(f);
        const long start = size > static_cast<long>(max_bytes) ? size - static_cast<long>(max_bytes) : 0;
        if (start > 0) fseek(f, start, SEEK_SET);
        char buf[4096];
        size_t n;
        while ((n = fread(buf, 1, sizeof(buf), f)) > 0) out.append(buf, n);
    }
    fclose(f);
    return out;
}

// NDK 的標頭沒有 backtrace()，用編譯器內建的 unwind 介面收位址。
struct UnwindState {
    void** pcs;
    size_t count;
    size_t max;
};

_Unwind_Reason_Code unwind_cb(struct _Unwind_Context* ctx, void* arg) {
    auto* st = static_cast<UnwindState*>(arg);
    const uintptr_t pc = _Unwind_GetIP(ctx);
    if (pc != 0 && st->count < st->max) {
        st->pcs[st->count++] = reinterpret_cast<void*>(pc);
    }
    return _URC_NO_REASON;
}

void write_unwind(int fd) {
    void* pcs[64];
    UnwindState st {pcs, 0, 64};
    _Unwind_Backtrace(unwind_cb, &st);
    char line[512];
    for (size_t i = 0; i < st.count; ++i) {
        // 附上「哪個函式庫＋偏移」：把偏移餵給 addr2line 就能對回程式哪一行。
        Dl_info di {};
        const char* mod = "?";
        unsigned long off = 0;
        if (dladdr(pcs[i], &di) != 0 && di.dli_fname != nullptr) {
            mod = di.dli_fname;
            if (di.dli_fbase != nullptr) {
                off = static_cast<unsigned long>(
                    reinterpret_cast<uintptr_t>(pcs[i]) - reinterpret_cast<uintptr_t>(di.dli_fbase));
            }
        }
        const int n = snprintf(line, sizeof(line), "#%02zu %p %s+0x%lx\n", i, pcs[i], mod, off);
        if (n > 0) {
            const ssize_t w = write(fd, line, static_cast<size_t>(n));
            (void) w;
        }
    }
}

void crash_handler(int sig, siginfo_t* info, void* /*uc*/) {
    // 訊號處理內只用 async-signal-safe 的 open/write/close，不要呼叫 snprintf、
    // dladdr 或 unwind：記憶體配置失敗（abort）時那些函式可能卡死，紀錄就寫不出來。
    int fd = g_crash_path[0] ? open(g_crash_path, O_WRONLY | O_CREAT | O_APPEND, 0600) : -1;
    if (fd >= 0) {
        char buf[160];
        size_t pos = 0;
        const char* name = sig == SIGSEGV ? "SIGSEGV" : sig == SIGABRT ? "SIGABRT"
                         : sig == SIGBUS  ? "SIGBUS"  : sig == SIGILL  ? "SIGILL" : "SIGFPE";
        const char* pfx = "signal ";
        while (*pfx) buf[pos++] = *pfx++;
        // 訊號數字（0~99）
        if (sig >= 10) buf[pos++] = (char)('0' + (sig / 10) % 10);
        buf[pos++] = (char)('0' + sig % 10);
        buf[pos++] = ' ';
        buf[pos++] = '(';
        for (const char* c = name; *c && pos < sizeof(buf) - 120; ++c) buf[pos++] = *c;
        buf[pos++] = ')';
        buf[pos++] = ' ';
        buf[pos++] = 'a'; buf[pos++] = 'd'; buf[pos++] = 'd'; buf[pos++] = 'r'; buf[pos++] = '=';
        buf[pos++] = '0'; buf[pos++] = 'x';
        unsigned long long addr = static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(
                info ? info->si_addr : nullptr));
        char hex[16];
        int hn = 0;
        if (addr == 0) hex[hn++] = '0';
        while (addr > 0 && hn < 16) { int d = (int)(addr & 0xF); hex[hn++] = (char)(d < 10 ? '0' + d : 'a' + d - 10); addr >>= 4; }
        while (hn > 0 && pos < sizeof(buf) - 4) buf[pos++] = hex[--hn];
        buf[pos++] = '\n';
        (void) write(fd, buf, pos);
        if (g_log_path[0]) {
            const int lf = open(g_log_path, O_RDONLY);
            if (lf >= 0) {
                const off_t end = lseek(lf, 0, SEEK_END);
                const off_t start = end > 32768 ? end - 32768 : 0;
                lseek(lf, start, SEEK_SET);
                const char marker[] = "\n-- engine log tail --\n";
                (void) !write(fd, marker, sizeof(marker) - 1);
                char chunk[4096];
                ssize_t r;
                while ((r = read(lf, chunk, sizeof(chunk))) > 0) {
                    (void) !write(fd, chunk, static_cast<size_t>(r));
                }
                close(lf);
            }
        }
        close(fd);
    }
    signal(sig, SIG_DFL);
    raise(sig);
}

void install_crash_handler() {
    if (g_crash_installed) return;
    g_crash_installed = true;
    ensure_alt_stack();
    struct sigaction sa {};
    sa.sa_sigaction = crash_handler;
    sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGSEGV, &sa, nullptr);
    sigaction(SIGABRT, &sa, nullptr);
    sigaction(SIGBUS, &sa, nullptr);
    sigaction(SIGILL, &sa, nullptr);
    sigaction(SIGFPE, &sa, nullptr);
}

void set_log_dir(const std::string& dir) {
    if (dir.empty()) return;
    {
        std::lock_guard<std::mutex> lock(g_log_file_mutex);
        if (g_log_fd >= 0) {
            close(g_log_fd);
            g_log_fd = -1;
        }
        snprintf(g_log_path, sizeof(g_log_path), "%s/npu_engine.log", dir.c_str());
        snprintf(g_crash_path, sizeof(g_crash_path), "%s/npu_crash.log", dir.c_str());
        g_log_fd = open(g_log_path, O_WRONLY | O_CREAT | O_APPEND, 0600);
    }
    install_crash_handler();
}

void sd_log_bridge(enum sd_log_level_t level, const char* text, void* /*data*/) {
    if (text == nullptr) return;
    __android_log_print(ANDROID_LOG_INFO, LOG_TAG, "%s", text);
    append_log_file(text);
    if (level < SD_LOG_INFO) return;
    std::lock_guard<std::mutex> lock(g_log_mutex);
    g_log_lines.push_back(text);
    while (g_log_lines.size() > 80) g_log_lines.pop_front();
}

void clear_log() {
    std::lock_guard<std::mutex> lock(g_log_mutex);
    g_log_lines.clear();
}

std::string recent_log_tail(size_t lines) {
    std::lock_guard<std::mutex> lock(g_log_mutex);
    std::string out;
    const size_t start = g_log_lines.size() > lines ? g_log_lines.size() - lines : 0;
    for (size_t i = start; i < g_log_lines.size(); ++i) {
        out += g_log_lines[i];
        out += '\n';
    }
    return out;
}

struct Session {
    sd_ctx_t* ctx = nullptr;
    sd_result_t* result = nullptr;

    // 圖片動畫用：起始圖（U8 [3,W,H]）與動作強度。沒有起始圖就是純文字生影片。
    sd_tensor_t* initImage = nullptr;
    float vaceStrength = 1.0f;

    // 0 閒置、1 載入模型、2 去噪、3 收尾、4 影片編碼（App 端）、
    // 5 文字編碼、6 VAE 解碼、-1 失敗
    std::atomic<int> stage{0};
    // 上一次寫進紀錄的階段：階段一換就留一行，崩潰時看得出停在哪
    std::atomic<int> loggedStage{-1};
    // 引擎自己回報的階段名（切詞、文字編碼、去噪、解碼…）：名字一換就留一行，
    // 比上面的粗階段細，崩潰時看得出是管線的哪一段。
    std::string loggedStageName;
    std::atomic<int> step{0};
    std::atomic<int> total{0};
    std::atomic<int> loggedStep{-1};
    std::atomic<bool> cancelRequested{false};

    int fps = 16;
    int width = 0;
    int height = 0;
    int frames = 0;
    std::string lastError;
};

void progress_cb(const sd_generation_progress_t* p, void* userdata) {
    auto* s = static_cast<Session*>(userdata);
    if (s == nullptr || p == nullptr) return;

    const char* stage = p->stage ? p->stage : "";
    if (std::strcmp(stage, "sampling") == 0) {
        s->stage.store(2);
        s->step.store(static_cast<int>(p->completed));
        s->total.store(static_cast<int>(p->total));
    } else if (std::strcmp(stage, "loading") == 0) {
        s->stage.store(1);
        s->step.store(static_cast<int>(p->completed));
        s->total.store(static_cast<int>(p->total));
    } else if (std::strcmp(stage, "text_encode") == 0) {
        // 文字編碼（umt5）獨立一階：它常常是最大的一段固定成本，
        // 以前跟 VAE 解碼、收尾混在 stage 3，看不出慢在哪。
        s->stage.store(5);
    } else if (std::strcmp(stage, "vae_decode") == 0) {
        s->stage.store(6);
    } else if (stage[0] != '\0') {
        // 解碼、存檔這類沒有步數的階段：只更新階段，不動步數，
        // 畫面上的進度條就不會倒退。
        s->stage.store(3);
    }

    // 階段一換就寫一行進紀錄（含引擎自己給的階段名），崩潰時看得到停在哪一步。
    const int now = s->stage.load();
    if (now != s->loggedStage.load()) {
        s->loggedStage.store(now);
        char line[128];
        const long long ts = static_cast<long long>(time_unix_ms());
        const int n = snprintf(line, sizeof(line), "-- stage %d (%.48s) at %lld --", now, stage, ts);
        if (n > 0) append_log_file(line);
    }
    // 引擎的階段名一換也留一行（切詞、文字編碼、去噪、解碼、存檔…），
    // 光看粗階段分不出是「文字編碼」還是「VAE 解碼」出的錯。
    if (stage[0] != '\0' && s->loggedStageName != stage) {
        s->loggedStageName = stage;
        char line[160];
        const int n = snprintf(line, sizeof(line), "-- engine stage: %.64s --", stage);
        if (n > 0) append_log_file(line);
    }
    // 去噪每完成一步就寫一行（以前只在階段變化時寫，第一步卡住時完全看不出進度）。
    if (std::strcmp(stage, "sampling") == 0) {
        const int curStep = static_cast<int>(p->completed);
        if (curStep != s->loggedStep.load()) {
            s->loggedStep.store(curStep);
            char line[160];
            const int n = snprintf(line, sizeof(line), "-- sampling step %d/%d at %lld --",
                                   curStep, static_cast<int>(p->total),
                                   static_cast<long long>(time_unix_ms()));
            if (n > 0) append_log_file(line);
        }
    }
}

std::string jstr(JNIEnv* env, jstring value) {
    if (value == nullptr) return std::string();
    const char* raw = env->GetStringUTFChars(value, nullptr);
    std::string out(raw ? raw : "");
    if (raw) env->ReleaseStringUTFChars(value, raw);
    return out;
}

Session* from_handle(jlong handle) {
    return reinterpret_cast<Session*>(static_cast<intptr_t>(handle));
}

void set_error(Session* s, const char* where) {
    const char* err = sd_get_last_error();
    s->lastError = std::string(where) + "：" + (err && err[0] ? err : "沒有回報原因");
    const std::string tail = recent_log_tail(10);
    if (!tail.empty()) s->lastError += "\n" + tail;
    LOGE("%s", s->lastError.c_str());
}

}  // namespace

extern "C" {

/** 指定紀錄檔放哪（App 的 files 目錄），之後的引擎訊息與崩潰紀錄都寫在這裡。 */
JNIEXPORT void JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeSetLogDir(
        JNIEnv* env, jobject /*thiz*/, jstring dir) {
    set_log_dir(jstr(env, dir));
}

/** 從 App 端補一行進引擎紀錄（裝置資訊、管線標記），崩潰時一起帶出來。 */
JNIEXPORT void JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeLogLine(
        JNIEnv* env, jobject /*thiz*/, jstring line) {
    const std::string text = jstr(env, line);
    if (!text.empty()) append_log_file(text.c_str());
}

/**
 * 圖片動畫：指定第一幀（U8 [3,W,H]，平面排列的 RGB）與動作強度。
 * 沒有指定就照原本的文字生影片。
 */
JNIEXPORT jint JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeSetInitImage(
        JNIEnv* env, jobject /*thiz*/, jlong handle,
        jbyteArray rgb, jint width, jint height, jfloat strength) {
    Session* s = from_handle(handle);
    if (s == nullptr || rgb == nullptr || width <= 0 || height <= 0) return -1;
    const jsize n = env->GetArrayLength(rgb);
    const size_t want = static_cast<size_t>(3) * static_cast<size_t>(width) * static_cast<size_t>(height);
    if (static_cast<size_t>(n) != want) return -2;
    std::vector<uint8_t> buf(want);
    env->GetByteArrayRegion(rgb, 0, n, reinterpret_cast<jbyte*>(buf.data()));
    int64_t shape[3] = {3, width, height};
    sd_tensor_t* t = sd_tensor_create(SD_TENSOR_U8, 3, shape, buf.data(), want);
    if (t == nullptr) return -3;
    if (s->initImage != nullptr) sd_tensor_free(s->initImage);
    s->initImage = t;
    s->vaceStrength = strength > 0 ? strength : 1.0f;
    return 0;
}

/** 讀出上次崩潰的紀錄（保留到使用者按清除紀錄才刪）。 */
JNIEXPORT jstring JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeReadCrashLog(
        JNIEnv* env, jobject /*thiz*/, jstring dir) {
    const std::string d = jstr(env, dir);
    if (d.empty()) return nullptr;
    const std::string path = d + "/npu_crash.log";
    FILE* f = fopen(path.c_str(), "rb");
    if (f == nullptr) return nullptr;
    std::string out;
    char buf[4096];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) out.append(buf, n);
    fclose(f);
    // 崩潰紀錄保留到使用者按「清除紀錄」再刪：以前讀一次就刪，重開頁面就再也看不到。
    if (out.empty()) return nullptr;
    // 只有堆疊看不出「崩在哪一步」：把引擎紀錄的尾段一起帶上，
    // 裡面有裝置資訊、後端、NPU 環境變數、最後一個階段與相關警告。
    const std::string engine_tail = read_file_tail(d + "/npu_engine.log", 16384);
    if (!engine_tail.empty()) {
        out += "\n\n-- engine log tail --\n";
        out += engine_tail;
    }
    return env->NewStringUTF(out.c_str());
}

/** 清空引擎紀錄與崩潰紀錄（使用者按清除時呼叫）。 */
JNIEXPORT jint JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeClearLogs(
        JNIEnv* env, jobject /*thiz*/, jstring dir) {
    const std::string d = jstr(env, dir);
    if (d.empty()) return -1;
    {
        std::lock_guard<std::mutex> lock(g_log_file_mutex);
        if (g_log_fd >= 0) {
            (void) ftruncate(g_log_fd, 0);
            (void) lseek(g_log_fd, 0, SEEK_END);
        } else {
            const std::string logPath = d + "/npu_engine.log";
            FILE* f = fopen(logPath.c_str(), "wb");
            if (f != nullptr) fclose(f);
        }
    }
    unlink((d + "/npu_crash.log").c_str());
    return 0;
}

/** 讀出引擎紀錄的尾段（最多 maxBytes bytes）；不管有沒有崩潰都能看。 */
JNIEXPORT jstring JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeReadEngineLog(
        JNIEnv* env, jobject /*thiz*/, jstring dir, jint maxBytes) {
    const std::string d = jstr(env, dir);
    if (d.empty()) return nullptr;
    const size_t cap = maxBytes > 0 ? static_cast<size_t>(maxBytes) : 32768;
    const std::string tail = read_file_tail(d + "/npu_engine.log", cap);
    if (tail.empty()) return nullptr;
    return env->NewStringUTF(tail.c_str());
}

/**
 * 建立一個生成工作階段。模型採延遲載入：這裡只記設定，第一次生成才真正讀權重，
 * 所以載入失敗會發生在 nativeGenerate 的回傳碼，不在這裡。
 *
 * backend 例：vulkan0（GPU）、cpu。空字串交給引擎自己挑。
 */
JNIEXPORT jlong JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeCreate(
        JNIEnv* env, jobject /*thiz*/,
        jstring diffusionPath, jstring t5Path, jstring vaePath,
        jstring backend, jstring flashAttnMode, jint threads, jstring envSpec) {
    auto* s = new Session();

    static bool log_registered = false;
    if (!log_registered) {
        sd_set_log_callback(sd_log_bridge, nullptr, false);
        log_registered = true;
    }

    sd_ctx_opt_t* opt = sd_ctx_opt_create();
    if (opt == nullptr) {
        s->lastError = "建立參數失敗";
        return reinterpret_cast<jlong>(s);
    }

    const std::string diff = jstr(env, diffusionPath);
    const std::string t5 = jstr(env, t5Path);
    const std::string vae = jstr(env, vaePath);
    const std::string bk = jstr(env, backend);
    const std::string attn = jstr(env, flashAttnMode);
    const std::string npu_env = jstr(env, envSpec);

    // 一定要在建立引擎之前套用：Hexagon 後端在建立時就把這些值讀走了。
    if (!npu_env.empty()) {
        append_log_file(("-- npu env: " + npu_env + " --").c_str());
        apply_env_spec(npu_env);
    }

    sd_opt_set_string(opt, "diffusion_model_path", diff.c_str());
    sd_opt_set_string(opt, "t5xxl_path", t5.c_str());
    sd_opt_set_string(opt, "vae_path", vae.c_str());
    sd_opt_set_int(opt, "n_threads", threads > 0 ? threads : 4);
    // 權重直接用檔案映射，省掉「整份複製進記憶體」那一步；設定頁可切。
    const char* mmap_env = std::getenv("SD_ENABLE_MMAP");
    if (mmap_env != nullptr && mmap_env[0] == '1') {
        sd_opt_set_bool(opt, "enable_mmap", true);
        append_log_file("-- enable_mmap = 1 --");
    }
    if (!bk.empty()) {
        sd_opt_set_string(opt, "backend", bk.c_str());
    }
    // 手機的記憶體就那麼多：flash attention 省的是中間張量，不是畫質。
    // 有指定模組時（例如 "auto,te=off"）就照那個走，給 NPU 相容性測試用。
    if (!attn.empty()) {
        sd_opt_set_string(opt, "flash_attn_mode", attn.c_str());
        sd_opt_set_bool(opt, "flash_attn", false);
    } else {
        sd_opt_set_bool(opt, "flash_attn", true);
    }

    sd_ctx_t* ctx = nullptr;
    const sd_status_t st = sd_ctx_create(opt, &ctx);
    sd_opt_free(opt);

    if (st != SD_STATUS_OK || ctx == nullptr) {
        set_error(s, "建立引擎");
        return reinterpret_cast<jlong>(s);
    }
    s->ctx = ctx;
    append_log_file("-- pipeline: engine context ready --");
    return reinterpret_cast<jlong>(s);
}

/**
 * 生成一支影片。成功回 0，之後用 nativeFrameCount／nativeFrame 取幀。
 * 這裡是同步呼叫，會跑幾分鐘到幾十分鐘，呼叫端要放在背景執行緒。
 */
JNIEXPORT jint JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeGenerate(
        JNIEnv* env, jobject /*thiz*/, jlong handle,
        jstring prompt, jstring negative,
        jint width, jint height, jint frames, jint fps,
        jint steps, jfloat cfg, jlong seed) {
    Session* s = from_handle(handle);
    if (s == nullptr || s->ctx == nullptr) return -1;
    ensure_alt_stack();

    if (s->result != nullptr) {
        sd_result_free(s->result);
        s->result = nullptr;
    }
    s->lastError.clear();
    clear_log();
    append_log_file("-- generate start --");
    s->cancelRequested.store(false);
    s->stage.store(0);
    s->loggedStage.store(-1);
    s->loggedStageName.clear();
    s->step.store(0);
    s->total.store(0);
    s->loggedStep.store(-1);

    sd_ctx_set_progress_callback(s->ctx, progress_cb, s, nullptr);

    sd_vid_gen_opt_t* opt = sd_vid_gen_opt_create();
    if (opt == nullptr) {
        s->lastError = "建立生成參數失敗";
        return -2;
    }

    const std::string p = jstr(env, prompt);
    const std::string n = jstr(env, negative);

    sd_opt_set_string(opt, "prompt", p.c_str());
    if (!n.empty()) sd_opt_set_string(opt, "negative_prompt", n.c_str());
    sd_opt_set_int(opt, "width", width);
    sd_opt_set_int(opt, "height", height);
    sd_opt_set_int(opt, "video_frames", frames);
    sd_opt_set_int(opt, "fps", fps);
    sd_opt_set_int(opt, "sample.steps", steps);
    sd_opt_set_float(opt, "sample.guidance.txt_cfg", cfg);
    sd_opt_set_int(opt, "seed", seed);
    // 圖片動畫：把封面當第一幀交給 VACE，動作強度控制它偏離原圖的程度。
    if (s->initImage != nullptr) {
        sd_opt_set_tensor(opt, "init_image", s->initImage);
        sd_opt_set_float(opt, "vace_strength", s->vaceStrength);
    }
    // 分塊解碼：大解析度時一次只把一小塊潛空間解成像素，峰值記憶體差好幾 GB。
    // 小解析度不需要空間分塊；Wan VAE 的時間分塊在 overlap=0 時會把跨段特徵快取接錯，
    // 手機上解出來的畫面會整片花掉，所以關掉時間分塊。
    const bool bigFrame = (long long) width * (long long) height > 480LL * 320LL;
    sd_opt_set_bool(opt, "vae_tiling.enabled", bigFrame);
    sd_opt_set_bool(opt, "vae_tiling.temporal_tiling", false);

    sd_result_t* result = nullptr;
    append_log_file("-- pipeline: generate call --");
    const sd_status_t st = sd_generate_video(s->ctx, opt, &result);
    sd_opt_free(opt);
    {
        char done[64];
        const int n = snprintf(done, sizeof(done), "-- pipeline: generate return %d --", (int) st);
        if (n > 0) append_log_file(done);
    }

    if (st != SD_STATUS_OK || result == nullptr) {
        s->stage.store(-1);
        append_log_file("-- generate failed --");
        if (st == SD_STATUS_CANCELLED) {
            s->lastError = "已取消";
            return -3;
        }
        set_error(s, "生成影片");
        return -4;
    }

    s->result = result;
    s->fps = sd_result_get_fps(result) > 0 ? sd_result_get_fps(result) : fps;
    s->frames = static_cast<int>(sd_result_get_image_count(result));
    s->stage.store(3);
    append_log_file("-- generate done --");
    return 0;
}

/** 目前這一輪影片的幀數。 */
JNIEXPORT jint JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeFrameCount(
        JNIEnv* /*env*/, jobject /*thiz*/, jlong handle) {
    Session* s = from_handle(handle);
    if (s == nullptr || s->result == nullptr) return 0;
    return s->frames;
}

JNIEXPORT jint JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeFps(
        JNIEnv* /*env*/, jobject /*thiz*/, jlong handle) {
    Session* s = from_handle(handle);
    return s == nullptr ? 0 : s->fps;
}

/**
 * 取第 index 幀，回傳交錯排列的 RGB（長度 = 寬 × 高 × 3）。
 * 取單幀而不是整支影片，是為了讓編碼可以邊取邊做。
 */
JNIEXPORT jbyteArray JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeFrame(
        JNIEnv* env, jobject /*thiz*/, jlong handle, jint index) {
    Session* s = from_handle(handle);
    if (s == nullptr || s->result == nullptr) return nullptr;
    if (index < 0 || index >= s->frames) return nullptr;

    const sd_tensor_t* frame = sd_result_get_image(s->result, static_cast<size_t>(index));
    if (frame == nullptr) return nullptr;

    const size_t bytes = sd_tensor_byte_size(frame);
    const void* data = sd_tensor_data(frame);
    if (data == nullptr || bytes == 0) return nullptr;

    jbyteArray out = env->NewByteArray(static_cast<jsize>(bytes));
    if (out == nullptr) return nullptr;
    env->SetByteArrayRegion(out, 0, static_cast<jsize>(bytes),
                            reinterpret_cast<const jbyte*>(data));
    return out;
}

/**
 * 目前進度：[階段, 已完成, 總共, 是否要求取消]。
 * 階段：0 閒置、1 載入模型、2 去噪、3 收尾、-1 失敗。
 */
JNIEXPORT jintArray JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeProgress(
        JNIEnv* env, jobject /*thiz*/, jlong handle) {
    jint values[4] = {0, 0, 0, 0};
    Session* s = from_handle(handle);
    if (s != nullptr) {
        values[0] = s->stage.load();
        values[1] = s->step.load();
        values[2] = s->total.load();
        values[3] = s->cancelRequested.load() ? 1 : 0;
    }
    jintArray out = env->NewIntArray(4);
    if (out != nullptr) env->SetIntArrayRegion(out, 0, 4, values);
    return out;
}

/** 要求停止目前的生成：引擎在下一個檢查點收手。 */
JNIEXPORT void JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeCancel(
        JNIEnv* /*env*/, jobject /*thiz*/, jlong handle) {
    Session* s = from_handle(handle);
    if (s == nullptr || s->ctx == nullptr) return;
    s->cancelRequested.store(true);
    sd_cancel_generation(s->ctx, SD_CANCEL_ALL);
}

/** 上一次失敗的原因（成功時是空字串）。 */
JNIEXPORT jstring JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeLastError(
        JNIEnv* env, jobject /*thiz*/, jlong handle) {
    Session* s = from_handle(handle);
    const char* msg = (s == nullptr) ? "工作階段不存在" : s->lastError.c_str();
    return env->NewStringUTF(msg);
}

/** 釋放引擎與結果。呼叫後 handle 不能再使用。 */
JNIEXPORT void JNICALL
Java_com_cubelv_aicompany_SdVideoEngine_nativeFree(
        JNIEnv* /*env*/, jobject /*thiz*/, jlong handle) {
    Session* s = from_handle(handle);
    if (s == nullptr) return;
    if (s->result != nullptr) sd_result_free(s->result);
    if (s->initImage != nullptr) sd_tensor_free(s->initImage);
    if (s->ctx != nullptr) sd_ctx_free(s->ctx);
    delete s;
}

}  // extern "C"
