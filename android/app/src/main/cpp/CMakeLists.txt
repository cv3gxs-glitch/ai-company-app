cmake_minimum_required(VERSION 3.22)
project(sdvk C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# AGP 會依建置型別傳 Debug（等於 -O0），但我們出的是 debug 簽章的安裝檔，
# 去噪迴圈沒有最佳化會慢三到五倍。這裡統一補上 -O3，除錯符號照樣留著。
if(CMAKE_BUILD_TYPE STREQUAL "Debug")
    add_compile_options(-O3)
endif()

# 交叉編譯時，find_package 預設只找 sysroot 裡的東西；glslc 是主機端的工具，
# 這裡一定要放行，不然 Vulkan 的著色器編譯器會找不到。
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)

# NDK 只帶 C 版的 vulkan.h；引擎用的是 C++ 版的 vulkan.hpp，NDK 沒有。
# third_party/vulkan 放的是與 NDK 同版本（1.3.275）的 C++ 標頭，C 標頭照舊用 NDK 的。
include_directories(${CMAKE_CURRENT_SOURCE_DIR}/third_party/vulkan/include)
# 引擎的 Vulkan 後端另外用到 SPIR-V 的 C++ 定義（spirv/unified1/spirv.hpp），Android 環境沒有這包。
include_directories(${CMAKE_CURRENT_SOURCE_DIR}/third_party/spirv/include)

# 關掉手機用不到的部分：範例程式、預編譯標頭、圖片的 WebP/WebM 進出口。
# WebM 那條在桌機可以輸出影片檔，但手機走 MediaCodec 編 mp4，不需要它。
set(SD_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(SD_BUILD_PCH OFF CACHE BOOL "" FORCE)
set(SD_BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(SD_WEBP OFF CACHE BOOL "" FORCE)
set(SD_WEBM OFF CACHE BOOL "" FORCE)
set(SD_OPENSSL OFF CACHE BOOL "" FORCE)
set(GGML_OPENMP OFF CACHE BOOL "" FORCE)
set(GGML_NATIVE OFF CACHE BOOL "" FORCE)
# 把 ARM 的 int8 加速格式一起編進去（CPU_REPACK），讓引擎有機會用 i8mm 的矩陣乘法。
set(GGML_CPU_REPACK ON CACHE BOOL "" FORCE)

set(SDVK_VULKAN ON CACHE BOOL "編 Vulkan 後端")
if(SDVK_VULKAN)
    set(SD_VULKAN ON CACHE BOOL "" FORCE)
else()
    set(SD_VULKAN OFF CACHE BOOL "" FORCE)
endif()

add_subdirectory(third_party/stable-diffusion.cpp EXCLUDE_FROM_ALL)

add_library(sdvk SHARED sd_jni.cpp)
target_link_libraries(sdvk PRIVATE stable-diffusion android log dl)
