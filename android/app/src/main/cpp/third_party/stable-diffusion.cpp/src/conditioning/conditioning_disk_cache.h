#ifndef __SD_CONDITIONING_CONDITIONING_DISK_CACHE_H__
#define __SD_CONDITIONING_CONDITIONING_DISK_CACHE_H__

#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <memory>
#include <string>
#include <vector>

#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>

#include "conditioning/conditioner.h"
#include "core/util.h"

namespace sd {
    /**
     * 文字編碼結果的磁碟快取。
     *
     * umt5 這種大文字編碼器每次生成都要重跑一次（App 每次都重建引擎，記憶體快取
     * 跨不過去），但同一組提示詞的輸出是固定的。這裡把條件張量存成檔案，
     * 下一次同一個提示詞直接讀回來，省掉整段編碼時間。
     *
     * 由環境變數開啟（App 在建立引擎前設定）：
     *   SD_COND_CACHE_DIR  快取目錄；沒設或空字串就不啟用
     *   SD_COND_CACHE_ID   模型身分（例如 t5 檔名）；換模型或量化時要跟著變
     */
    class ConditionDiskCache {
        static constexpr uint32_t kMagic   = 0x53444343u;  // "SDCC"
        static constexpr uint32_t kVersion = 1u;

        struct Header {
            uint32_t magic;
            uint32_t version;
            uint64_t key;
            int32_t  cross_dims;
            int64_t  cross_shape[4];
            int32_t  vec_dims;
            int64_t  vec_shape[4];
            uint64_t payload_hash;
        };

        std::string dir_;
        std::string identity_;
        size_t max_bytes_ = 256ull * 1024ull * 1024ull;

        static uint64_t fnv1a(const void* data, size_t len, uint64_t h = 14695981039346656037ull) {
            const auto* p = static_cast<const uint8_t*>(data);
            for (size_t i = 0; i < len; ++i) {
                h ^= static_cast<uint64_t>(p[i]);
                h *= 1099511628211ull;
            }
            return h;
        }

        static uint64_t fnv_str(const std::string& s, uint64_t h = 14695981039346656037ull) {
            h = fnv1a(s.data(), s.size(), h);
            const char sep = '\n';
            return fnv1a(&sep, 1, h);
        }

        template <typename T>
        static uint64_t fnv_pod(const T& v, uint64_t h) {
            return fnv1a(&v, sizeof(T), h);
        }

        static std::string hex64(uint64_t v) {
            static const char kHex[] = "0123456789abcdef";
            std::string out(16, '0');
            for (int i = 15; i >= 0; --i) {
                out[static_cast<size_t>(i)] = kHex[v & 0xfu];
                v >>= 4;
            }
            return out;
        }

        std::filesystem::path entry_path(uint64_t key) const {
            return std::filesystem::path(dir_) / ("cond_" + hex64(key) + ".bin");
        }

        bool lock_file(int& fd) const {
            std::error_code ec;
            std::filesystem::create_directories(dir_, ec);
            const auto lock_path = std::filesystem::path(dir_) / ".lock";
            fd = ::open(lock_path.c_str(), O_CREAT | O_RDWR | O_CLOEXEC, 0600);
            if (fd < 0) return false;
            if (::flock(fd, LOCK_EX) != 0) {
                ::close(fd);
                fd = -1;
                return false;
            }
            return true;
        }

        static void unlock_file(int fd) {
            if (fd >= 0) {
                ::flock(fd, LOCK_UN);
                ::close(fd);
            }
        }

        // 超過上限就從最舊的開始刪；只碰 cond_*.bin，不動其他檔案。
        void trim_locked(uint64_t incoming) const {
            if (max_bytes_ == 0) return;
            struct Item {
                std::filesystem::path path;
                uint64_t size;
                std::filesystem::file_time_type mtime;
            };
            std::vector<Item> items;
            uint64_t total = incoming;
            std::error_code ec;
            for (const auto& de : std::filesystem::directory_iterator(dir_, ec)) {
                if (!de.is_regular_file(ec)) continue;
                const auto name = de.path().filename().string();
                if (name.rfind("cond_", 0) != 0 || de.path().extension() != ".bin") continue;
                const uint64_t sz = de.file_size(ec);
                if (ec) { ec.clear(); continue; }
                const auto mt = de.last_write_time(ec);
                if (ec) { ec.clear(); continue; }
                total += sz;
                items.push_back({de.path(), sz, mt});
            }
            if (total <= max_bytes_) return;
            std::sort(items.begin(), items.end(), [](const Item& a, const Item& b) { return a.mtime < b.mtime; });
            for (const auto& item : items) {
                if (total <= max_bytes_) break;
                if (std::filesystem::remove(item.path, ec)) {
                    total = total > item.size ? total - item.size : 0;
                }
                ec.clear();
            }
        }

        static void pack_shape(const Tensor<float>& t, int32_t& dims, int64_t shape[4]) {
            dims = static_cast<int32_t>(std::min<int64_t>(4, static_cast<int64_t>(t.dim())));
            for (int i = 0; i < 4; ++i) {
                shape[i] = i < dims ? t.shape()[static_cast<size_t>(i)] : 1;
            }
        }

        static std::vector<int64_t> unpack_shape(int32_t dims, const int64_t shape[4]) {
            const int n = std::max(1, std::min(4, dims));
            return std::vector<int64_t>(shape, shape + n);
        }

    public:
        ConditionDiskCache(std::string dir, std::string identity, size_t max_bytes)
            : dir_(std::move(dir)), identity_(std::move(identity)), max_bytes_(max_bytes) {}

        /** 環境變數沒設就回空指標，呼叫端完全不做任何事。 */
        static std::shared_ptr<ConditionDiskCache> from_env() {
            const char* dir = std::getenv("SD_COND_CACHE_DIR");
            if (dir == nullptr || dir[0] == '\0') return nullptr;
            const char* id  = std::getenv("SD_COND_CACHE_ID");
            return std::make_shared<ConditionDiskCache>(std::string(dir), id ? std::string(id) : std::string("default"),
                                                        256ull * 1024ull * 1024ull);
        }

        const std::string& identity() const { return identity_; }

        uint64_t key_for(const ConditionerParams& p) const {
            uint64_t h = fnv_str(identity_);
            h          = fnv_str(p.text, h);
            h          = fnv_str(p.system_prompt.has_value() ? *p.system_prompt : std::string(), h);
            h          = fnv_pod<uint8_t>(p.system_prompt.has_value() ? 1u : static_cast<uint8_t>(0), h);
            h          = fnv_pod<uint8_t>(p.raw ? 1u : static_cast<uint8_t>(0), h);
            h          = fnv_pod<uint8_t>(p.zero_out_masked ? 1u : static_cast<uint8_t>(0), h);
            h          = fnv_pod<int32_t>(p.clip_skip, h);
            return h;
        }

        bool load(uint64_t key, SDCondition& out) const {
            int fd = -1;
            if (!lock_file(fd)) return false;
            bool ok = false;
            do {
                std::ifstream in(entry_path(key), std::ios::binary);
                if (!in.is_open()) break;
                Header h{};
                in.read(reinterpret_cast<char*>(&h), sizeof(h));
                if (!in.good() || h.magic != kMagic || h.version != kVersion || h.key != key) break;

                int64_t cross_count = 1;
                for (int i = 0; i < std::min(4, std::max(1, h.cross_dims)); ++i) {
                    if (h.cross_shape[i] <= 0) { cross_count = -1; break; }
                    cross_count *= h.cross_shape[i];
                }
                int64_t vec_count = 0;
                if (h.vec_dims > 0) {
                    vec_count = 1;
                    for (int i = 0; i < std::min(4, h.vec_dims); ++i) {
                        if (h.vec_shape[i] <= 0) { vec_count = -1; break; }
                        vec_count *= h.vec_shape[i];
                    }
                }
                // 一份條件最大就幾十 MB；形狀壞掉或大得離譜一律當作沒快取。
                if (cross_count <= 0 || cross_count > (int64_t)(512ll * 1024 * 1024 / sizeof(float))) break;
                if (vec_count < 0 || vec_count > (int64_t)(64ll * 1024 * 1024 / sizeof(float))) break;

                std::vector<float> cross(static_cast<size_t>(cross_count));
                in.read(reinterpret_cast<char*>(cross.data()), static_cast<std::streamsize>(cross.size() * sizeof(float)));
                if (!in.good()) break;
                std::vector<float> vec;
                if (vec_count > 0) {
                    vec.resize(static_cast<size_t>(vec_count));
                    in.read(reinterpret_cast<char*>(vec.data()), static_cast<std::streamsize>(vec.size() * sizeof(float)));
                    if (!in.good()) break;
                }
                uint64_t sum = fnv1a(cross.data(), cross.size() * sizeof(float));
                if (!vec.empty()) sum = fnv1a(vec.data(), vec.size() * sizeof(float), sum);
                if (sum != h.payload_hash) break;

                SDCondition cond;
                cond.c_crossattn = Tensor<float>(unpack_shape(h.cross_dims, h.cross_shape), std::move(cross));
                if (!vec.empty()) {
                    cond.c_vector = Tensor<float>(unpack_shape(h.vec_dims, h.vec_shape), std::move(vec));
                }
                out = std::move(cond);
                ok  = true;
            } while (false);
            unlock_file(fd);
            return ok;
        }

        void store(uint64_t key, const SDCondition& cond) const {
            if (cond.c_crossattn.empty()) return;
            const uint64_t cross_bytes = static_cast<uint64_t>(cond.c_crossattn.numel()) * sizeof(float);
            const uint64_t vec_bytes   = cond.c_vector.empty()
                                             ? 0ull
                                             : static_cast<uint64_t>(cond.c_vector.numel()) * sizeof(float);
            const uint64_t total_bytes = sizeof(Header) + cross_bytes + vec_bytes;
            if (max_bytes_ == 0 || total_bytes > max_bytes_) return;

            Header h{};
            h.magic    = kMagic;
            h.version  = kVersion;
            h.key      = key;
            pack_shape(cond.c_crossattn, h.cross_dims, h.cross_shape);
            if (!cond.c_vector.empty()) {
                pack_shape(cond.c_vector, h.vec_dims, h.vec_shape);
            } else {
                h.vec_dims = 0;
            }
            uint64_t sum = fnv1a(cond.c_crossattn.data(), static_cast<size_t>(cross_bytes));
            if (vec_bytes > 0) sum = fnv1a(cond.c_vector.data(), static_cast<size_t>(vec_bytes), sum);
            h.payload_hash = sum;

            int fd = -1;
            if (!lock_file(fd)) return;
            trim_locked(total_bytes);

            const auto final_path = entry_path(key);
            const auto tmp_path   = std::filesystem::path(dir_) /
                                  (".tmp_" + hex64(key) + "_" + std::to_string(static_cast<long>(::getpid())) + ".bin");
            bool written = false;
            {
                std::ofstream out(tmp_path, std::ios::binary | std::ios::trunc);
                if (out.is_open()) {
                    out.write(reinterpret_cast<const char*>(&h), sizeof(h));
                    out.write(reinterpret_cast<const char*>(cond.c_crossattn.data()),
                              static_cast<std::streamsize>(cross_bytes));
                    if (vec_bytes > 0) {
                        out.write(reinterpret_cast<const char*>(cond.c_vector.data()),
                                  static_cast<std::streamsize>(vec_bytes));
                    }
                    out.flush();
                    written = out.good();
                }
            }
            std::error_code ec;
            if (written) {
                std::filesystem::rename(tmp_path, final_path, ec);
            }
            if (!written || ec) {
                std::filesystem::remove(tmp_path, ec);
            }
            unlock_file(fd);
        }
    };
}  // namespace sd

#endif  // __SD_CONDITIONING_CONDITIONING_DISK_CACHE_H__
