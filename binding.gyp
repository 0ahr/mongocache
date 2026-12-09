{
  "targets": [
    {
      "target_name": "mongocache",
      "sources": [
        "native/mongocache.cc",
        "native/vendor/lz4/lz4.c",
        "native/vendor/zstd/zstd.c"
      ],
      "include_dirs": [
        "native/vendor/lz4",
        "native/vendor/zstd"
      ],
      "defines": [ "NAPI_VERSION=8" ],
      "conditions": [
        [ "OS!='win'", {
          "cflags": [ "-O3", "-Wall" ],
          "cflags_cc": [ "-std=c++20", "-O3", "-fno-exceptions", "-Wall", "-Wextra" ],
          "cflags_cc!": [ "-fno-rtti" ]
        }],
        [ "OS=='mac'", {
          "xcode_settings": {
            "CLANG_CXX_LANGUAGE_STANDARD": "c++20",
            "CLANG_CXX_LIBRARY": "libc++",
            "MACOSX_DEPLOYMENT_TARGET": "11.0",
            "GCC_OPTIMIZATION_LEVEL": "3",
            "GCC_ENABLE_CPP_EXCEPTIONS": "NO"
          }
        }],
        [ "OS=='win'", {
          "msvs_settings": {
            "VCCLCompilerTool": {
              "AdditionalOptions": [ "/std:c++20", "/O2" ]
            }
          }
        }]
      ]
    }
  ]
}
