#include "vocab.h"

// AI智能公司 App 的裁剪版：只保留 Wan 需要的 T5／UMT5 詞表。
// 上游這個檔案把 CLIP、Qwen、Mistral、Gemma、T5、UMT5 六套詞表全部編進二進位（約 140 MB），
// 手機版只用 Wan 的文字編碼器，其餘四套留著等於讓安裝檔多背 96 MB。
// 要跑其他模型時，把下面的 include 與對應函式還原成上游版本即可（原檔見 stable-diffusion.cpp repo）。
#include "t5.hpp"
#include "umt5.hpp"

std::string load_clip_merges() {
    return std::string();
}

std::string load_qwen2_merges() {
    return std::string();
}

std::string load_mistral_merges() {
    return std::string();
}

std::string load_mistral_vocab_json() {
    return std::string();
}

std::string load_t5_tokenizer_json() {
    std::string json_str(reinterpret_cast<const char*>(t5_tokenizer_json_str), sizeof(t5_tokenizer_json_str));
    return json_str;
}

std::string load_umt5_tokenizer_json() {
    std::string json_str(reinterpret_cast<const char*>(umt5_tokenizer_json_str), sizeof(umt5_tokenizer_json_str));
    return json_str;
}

std::string load_gemma_merges() {
    return std::string();
}

std::string load_gemma_vocab_json() {
    return std::string();
}
