// native/mongocache.cc
//
// C++20 N-API (v8 ABI-stable) high-performance cache engine for mongocache.
//
// Capabilities:
//   - Zero-JS-allocation 128-bit streaming WyHash key hashing directly from V8/N-API values
//   - Pure memory-budgeted off-heap store (maxMemoryBytes, zero maxEntries cap) with O(1) LRU & TTL
//   - Optional LZ4 and Zstd compression (off by default, configurable threshold & level)
//   - Optional NVMe/Disk slab store ('memory' | 'disk' | 'hybrid') with rotating 32MB segments,
//     in-RAM key index, pread/pwrite I/O, automatic dead-segment unlink & compaction
//   - Single-pass MCBIN binary codec with full BSON prototype preservation and __proto__ safety
//   - Additive per-collection + per-db + global generation tokens

#define NAPI_VERSION 8
#include <node_api.h>

#include "lz4.h"
#include "zstd.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <list>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#ifdef _WIN32
#include <io.h>
#include <fcntl.h>
#include <sys/stat.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace mongocache {

// ── Steady monotonic clock (ms) ──────────────────────────────────────────────

static inline int64_t now_ms() noexcept {
  using namespace std::chrono;
  return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

// ── Portable pread / pwrite helpers ──────────────────────────────────────────

static bool fd_pwrite_all(int fd, const uint8_t* data, size_t len, uint64_t offset) noexcept {
  size_t done = 0;
  while (done < len) {
#ifdef _WIN32
    if (_lseeki64(fd, static_cast<__int64>(offset + done), SEEK_SET) < 0) return false;
    int n = _write(fd, data + done, static_cast<unsigned int>(len - done));
#else
    ssize_t n = ::pwrite(fd, data + done, len - done, static_cast<off_t>(offset + done));
#endif
    if (n <= 0) {
#ifndef _WIN32
      if (n < 0 && errno == EINTR) continue;
#endif
      return false;
    }
    done += static_cast<size_t>(n);
  }
  return true;
}

static bool fd_pread_all(int fd, uint8_t* dst, size_t len, uint64_t offset) noexcept {
  size_t done = 0;
  while (done < len) {
#ifdef _WIN32
    if (_lseeki64(fd, static_cast<__int64>(offset + done), SEEK_SET) < 0) return false;
    int n = _read(fd, dst + done, static_cast<unsigned int>(len - done));
#else
    ssize_t n = ::pread(fd, dst + done, len - done, static_cast<off_t>(offset + done));
#endif
    if (n <= 0) {
#ifndef _WIN32
      if (n < 0 && errno == EINTR) continue;
#endif
      return false;
    }
    done += static_cast<size_t>(n);
  }
  return true;
}

static inline int fd_open_rw(const char* path) noexcept {
#ifdef _WIN32
  return _open(path, _O_RDWR | _O_CREAT | _O_TRUNC | _O_BINARY, _S_IREAD | _S_IWRITE);
#else
  return ::open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
#endif
}

static inline void fd_close(int fd) noexcept {
  if (fd >= 0) {
#ifdef _WIN32
    _close(fd);
#else
    ::close(fd);
#endif
  }
}

// ── 128-bit fast non-cryptographic streaming hash (WyHash-style 64x64->128) ──

static inline uint64_t wymum(uint64_t a, uint64_t b) noexcept {
#if defined(__SIZEOF_INT128__)
  __uint128_t r = static_cast<__uint128_t>(a) * static_cast<__uint128_t>(b);
  return static_cast<uint64_t>(r) ^ static_cast<uint64_t>(r >> 64);
#else
  uint64_t ha = a >> 32, hb = b >> 32;
  uint64_t la = static_cast<uint32_t>(a), lb = static_cast<uint32_t>(b);
  uint64_t rh = ha * hb, rm0 = ha * lb, rm1 = hb * la, rl = la * lb;
  uint64_t t = rl + (rm0 << 32);
  uint64_t c = t < rl;
  uint64_t lo = t + (rm1 << 32);
  c += lo < t;
  uint64_t hi = rh + (rm0 >> 32) + (rm1 >> 32) + c;
  return lo ^ hi;
#endif
}

struct Key128 {
  uint64_t h1 = 0;
  uint64_t h2 = 0;
  bool operator==(const Key128& o) const noexcept { return h1 == o.h1 && h2 == o.h2; }
};

struct Key128Hash {
  size_t operator()(const Key128& k) const noexcept {
    return static_cast<size_t>(k.h1 ^ wymum(k.h2, 0x9e3779b97f4a7c15ULL));
  }
};

class Hasher128 {
 public:
  Hasher128() noexcept
      : s0_(0xa0761d6478bd642fULL), s1_(0xe7037ed1a0b428dbULL), len_(0) {}

  inline void write_u8(uint8_t v) noexcept {
    s0_ = wymum(s0_ ^ v, 0x8ebc6af09c88c6e3ULL);
    s1_ = wymum(s1_ ^ (static_cast<uint64_t>(v) + 0x9e3779b97f4a7c15ULL), 0x589965cc75374cc3ULL);
    len_ += 1;
  }

  inline void write_u32(uint32_t v) noexcept {
    s0_ = wymum(s0_ ^ v, 0x8ebc6af09c88c6e3ULL);
    s1_ = wymum(s1_ ^ (static_cast<uint64_t>(v) << 1 | 1ULL), 0x589965cc75374cc3ULL);
    len_ += 4;
  }

  inline void write_u64(uint64_t v) noexcept {
    s0_ = wymum(s0_ ^ v, 0x8ebc6af09c88c6e3ULL);
    s1_ = wymum(s1_ ^ (v + 0x2d358dccaa6c78a5ULL), 0x589965cc75374cc3ULL);
    len_ += 8;
  }

  inline void write_bytes(const void* data, size_t n) noexcept {
    const uint8_t* p = static_cast<const uint8_t*>(data);
    len_ += n;
    size_t i = 0;
    while (i + 8 <= n) {
      uint64_t v;
      std::memcpy(&v, p + i, 8);
      s0_ = wymum(s0_ ^ v, 0x8ebc6af09c88c6e3ULL);
      s1_ = wymum(s1_ ^ (v ^ 0x589965cc75374cc3ULL), 0x1d8e4e27c47d124fULL);
      i += 8;
    }
    if (i < n) {
      uint64_t tail = 0;
      std::memcpy(&tail, p + i, n - i);
      tail |= static_cast<uint64_t>(n - i) << 56;
      s0_ = wymum(s0_ ^ tail, 0x8ebc6af09c88c6e3ULL);
      s1_ = wymum(s1_ ^ tail, 0x589965cc75374cc3ULL);
    }
  }

  inline void write_tagged_bytes(uint8_t tag, const void* data, size_t n) noexcept {
    write_u8(tag);
    write_u32(static_cast<uint32_t>(n));
    if (n > 0) write_bytes(data, n);
  }

  inline Key128 finish() const noexcept {
    uint64_t a = wymum(s0_ ^ len_, 0xa0761d6478bd642fULL);
    uint64_t b = wymum(s1_ ^ (len_ * 0x9e3779b97f4a7c15ULL), 0xe7037ed1a0b428dbULL);
    a = wymum(a ^ b, 0x8ebc6af09c88c6e3ULL);
    b = wymum(b ^ a, 0x589965cc75374cc3ULL);
    return {a, b};
  }

 private:
  uint64_t s0_;
  uint64_t s1_;
  uint64_t len_;
};

static inline Key128 hash_string_key(std::string_view s) noexcept {
  Hasher128 h;
  h.write_tagged_bytes(0x01, s.data(), s.size());
  return h.finish();
}

static std::string key128_to_hex(const Key128& k) {
  static constexpr char hex[] = "0123456789abcdef";
  std::string out(32, '0');
  for (int i = 0; i < 16; ++i) {
    out[i] = hex[(k.h1 >> ((15 - i) * 4)) & 0xf];
    out[16 + i] = hex[(k.h2 >> ((15 - i) * 4)) & 0xf];
  }
  return out;
}

// ── MCBIN Type Tags ──────────────────────────────────────────────────────────

enum Tag : uint8_t {
  T_NULL = 0x00,
  T_UNDEFINED = 0x01,
  T_FALSE = 0x02,
  T_TRUE = 0x03,
  T_INT32 = 0x04,
  T_DOUBLE = 0x05,
  T_BIGINT = 0x06,
  T_STRING = 0x07,
  T_DATE = 0x08,
  T_BUFFER = 0x09,
  T_TYPEDARRAY = 0x0A,
  T_ARRAYBUFFER = 0x0B,
  T_REGEXP = 0x0C,
  T_ARRAY = 0x0D,
  T_OBJECT = 0x0E,
  T_MAP = 0x0F,
  T_SET = 0x10,
  T_BSON_OBJECTID = 0x11,
  T_BSON_LONG = 0x12,
  T_BSON_DECIMAL128 = 0x13,
  T_BSON_BINARY = 0x14,
  T_BSON_TIMESTAMP = 0x15,
  T_BSON_INT32 = 0x16,
  T_BSON_DOUBLE = 0x17,
  T_BSON_REGEXP = 0x18,
  T_BSON_MINKEY = 0x19,
  T_BSON_MAXKEY = 0x1A,
  T_BSON_UUID = 0x1B,
  T_BSON_CODE = 0x1C,
  T_BSON_DBREF = 0x1D,
  T_FUNCTION = 0x1E,
  T_SYMBOL = 0x1F,
  T_CIRCULAR = 0x20,
};

enum CompressionMode : uint8_t {
  COMP_NONE = 0,
  COMP_LZ4 = 1,
  COMP_ZSTD = 2,
};

enum StorageMode : uint8_t {
  STORAGE_MEMORY = 0,
  STORAGE_DISK = 1,
  STORAGE_HYBRID = 2,
};

// ── Byte buffer helpers ──────────────────────────────────────────────────────

class ByteWriter {
 public:
  std::vector<uint8_t> buf;

  explicit ByteWriter(size_t reserve_bytes = 256) { buf.reserve(reserve_bytes); }

  inline void u8(uint8_t v) { buf.push_back(v); }

  inline void u32(uint32_t v) {
    size_t pos = buf.size();
    buf.resize(pos + 4);
    std::memcpy(buf.data() + pos, &v, 4);
  }

  inline void i32(int32_t v) {
    size_t pos = buf.size();
    buf.resize(pos + 4);
    std::memcpy(buf.data() + pos, &v, 4);
  }

  inline void f64(double v) {
    size_t pos = buf.size();
    buf.resize(pos + 8);
    std::memcpy(buf.data() + pos, &v, 8);
  }

  inline void bytes(const void* data, size_t n) {
    if (n == 0) return;
    size_t pos = buf.size();
    buf.resize(pos + n);
    std::memcpy(buf.data() + pos, data, n);
  }

  inline void str(std::string_view s) {
    u32(static_cast<uint32_t>(s.size()));
    bytes(s.data(), s.size());
  }
};

class ByteReader {
 public:
  const uint8_t* data;
  size_t len;
  size_t pos = 0;

  ByteReader(const uint8_t* d, size_t l) : data(d), len(l) {}

  inline bool has(size_t n) const noexcept { return pos + n <= len; }

  inline bool u8(uint8_t& out) noexcept {
    if (!has(1)) return false;
    out = data[pos++];
    return true;
  }

  inline bool u32(uint32_t& out) noexcept {
    if (!has(4)) return false;
    std::memcpy(&out, data + pos, 4);
    pos += 4;
    return true;
  }

  inline bool i32(int32_t& out) noexcept {
    if (!has(4)) return false;
    std::memcpy(&out, data + pos, 4);
    pos += 4;
    return true;
  }

  inline bool f64(double& out) noexcept {
    if (!has(8)) return false;
    std::memcpy(&out, data + pos, 8);
    pos += 8;
    return true;
  }

  inline bool bytes(size_t n, const uint8_t*& out) noexcept {
    if (!has(n)) return false;
    out = data + pos;
    pos += n;
    return true;
  }

  inline bool str(std::string_view& out) noexcept {
    uint32_t n = 0;
    if (!u32(n) || !has(n)) return false;
    out = std::string_view(reinterpret_cast<const char*>(data + pos), n);
    pos += n;
    return true;
  }
};

// ── N-API Helpers ────────────────────────────────────────────────────────────

static bool read_napi_utf8(napi_env env, napi_value val, std::string& out) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) return false;
  out.resize(len);
  if (len > 0) {
    size_t copied = 0;
    if (napi_get_value_string_utf8(env, val, out.data(), len + 1, &copied) != napi_ok) {
      return false;
    }
    out.resize(copied);
  }
  return true;
}

static bool get_named_prop_if_defined(napi_env env, napi_value obj, const char* name, napi_value& out) {
  bool has = false;
  if (napi_has_named_property(env, obj, name, &has) != napi_ok || !has) return false;
  if (napi_get_named_property(env, obj, name, &out) != napi_ok) return false;
  napi_valuetype t;
  if (napi_typeof(env, out, &t) != napi_ok || t == napi_undefined) return false;
  return true;
}

// ── Cache Engine ─────────────────────────────────────────────────────────────

// Realistic C++ per-entry heap overhead: CacheEntry + list node + unordered_map node + by_collection node
static constexpr size_t kEntryOverheadBytes = 224;
static constexpr size_t kMaxCodecDepth = 64;
static constexpr uint64_t kSegmentMaxBytes = 32ULL * 1024 * 1024;

struct CacheEntry {
  Key128 key;
  std::string collection;
  std::string db;
  bool has_point_key = false;
  Key128 point_key{};
  std::vector<uint8_t> payload;
  uint32_t raw_len = 0;
  uint8_t codec = COMP_NONE;
  int64_t expires_at_ms = 0;
  size_t size_bytes = 0;
  std::list<Key128>::iterator lru_it;
  napi_ref fast_ref = nullptr;
};

struct DiskSegment {
  uint32_t id = 0;
  int fd = -1;
  std::string path;
  uint64_t write_offset = 0;
  uint64_t live_bytes = 0;
};

struct DiskEntry {
  Key128 key;
  uint32_t seg_id = 0;
  uint64_t offset = 0;
  uint32_t stored_len = 0;
  uint32_t raw_len = 0;
  uint8_t codec = COMP_NONE;
  int64_t expires_at_ms = 0;
  std::string collection;
  std::string db;
  bool has_point_key = false;
  Key128 point_key{};
  std::list<Key128>::iterator lru_it;
};

struct EvictionStats {
  uint64_t write = 0;
  uint64_t ttl = 0;
  uint64_t lru = 0;
  uint64_t memory = 0;
  uint64_t disk = 0;
  uint64_t generation = 0;
};

struct RegisteredRefs {
  napi_ref kCacheMiss = nullptr;
  napi_ref map_ctor = nullptr;
  napi_ref set_ctor = nullptr;
  napi_ref regexp_ctor = nullptr;
  napi_ref buffer_ctor = nullptr;
  napi_ref object_proto = nullptr;
  napi_ref helper_map_entries = nullptr;
  napi_ref helper_set_values = nullptr;
  napi_ref helper_obj_create_null = nullptr;

  napi_ref bson_ObjectId = nullptr;
  napi_ref bson_Long = nullptr;
  napi_ref bson_Decimal128 = nullptr;
  napi_ref bson_Binary = nullptr;
  napi_ref bson_Timestamp = nullptr;
  napi_ref bson_BSONRegExp = nullptr;
  napi_ref bson_Int32 = nullptr;
  napi_ref bson_Double = nullptr;
  napi_ref bson_MinKey = nullptr;
  napi_ref bson_MaxKey = nullptr;
  napi_ref bson_UUID = nullptr;
  napi_ref bson_Code = nullptr;
  napi_ref bson_DBRef = nullptr;
};

class CacheEngine {
 public:
  napi_env env;
  size_t max_memory_bytes;
  size_t estimated_bytes = 0;
  bool env_cleaning_up = false;

  // Compression config + reusable Zstd contexts
  CompressionMode compression = COMP_NONE;
  size_t compress_min_bytes = 512;
  int compression_level = 1;
  ZSTD_CCtx* zstd_cctx = nullptr;
  ZSTD_DCtx* zstd_dctx = nullptr;

  // Storage mode & Disk slab state
  StorageMode storage = STORAGE_MEMORY;
  std::string disk_dir;
  bool disk_dir_owned = false;
  uint64_t max_disk_bytes = 1024ULL * 1024 * 1024;
  uint64_t disk_live_bytes = 0;
  uint64_t disk_allocated_bytes = 0;
  uint32_t next_seg_id = 1;
  uint32_t active_seg_id = 0;
  bool compacting = false;

  // RAM store
  std::unordered_map<Key128, CacheEntry, Key128Hash> map;
  std::list<Key128> lru;
  std::unordered_map<std::string, std::unordered_set<Key128, Key128Hash>> by_collection;
  std::unordered_map<Key128, std::unordered_set<Key128, Key128Hash>, Key128Hash> by_point;
  std::unordered_map<std::string, std::unordered_set<Key128, Key128Hash>> points_by_collection;
  std::unordered_map<std::string, std::unordered_set<std::string>> colls_by_db;

  // Disk store
  std::unordered_map<uint32_t, DiskSegment> segments;
  std::unordered_map<Key128, DiskEntry, Key128Hash> disk_map;
  std::list<Key128> disk_lru;
  std::unordered_map<std::string, std::unordered_set<Key128, Key128Hash>> disk_by_collection;
  std::unordered_map<Key128, std::unordered_set<Key128, Key128Hash>, Key128Hash> disk_by_point;
  std::unordered_map<std::string, std::unordered_set<Key128, Key128Hash>> disk_points_by_collection;
  std::unordered_map<std::string, std::unordered_set<std::string>> disk_colls_by_db;

  // Generations (Two-tier: Tier 1 exact-_id reads use coll_bulk_gen + striped point_gen;
  // Tier 2 range/aggregate/scan reads use coll_bulk_gen + coll_query_gen)
  static constexpr size_t kPointGenStripes = 8192;
  uint64_t global_gen = 0;
  std::unordered_map<std::string, uint64_t> db_gen;
  std::unordered_map<std::string, uint64_t> coll_bulk_gen;
  std::unordered_map<std::string, uint64_t> coll_query_gen;
  std::vector<uint64_t> point_gen_stripes = std::vector<uint64_t>(kPointGenStripes, 0);

  EvictionStats evictions;
  RegisteredRefs refs;

  CacheEngine(napi_env e, size_t max_mem, CompressionMode comp, size_t comp_min, int comp_lvl,
              StorageMode stor, std::string d_dir, bool owns_dir, uint64_t max_disk)
      : env(e),
        max_memory_bytes(max_mem),
        compression(comp),
        compress_min_bytes(comp_min),
        compression_level(comp_lvl),
        storage(stor),
        disk_dir(std::move(d_dir)),
        disk_dir_owned(owns_dir),
        max_disk_bytes(max_disk) {
    if (storage != STORAGE_MEMORY && !disk_dir.empty()) {
      std::error_code ec;
      std::filesystem::create_directories(disk_dir, ec);
    }
  }

  ~CacheEngine() {
    release_all_refs();
    close_all_disk_segments(true);
    if (zstd_cctx) { ZSTD_freeCCtx(zstd_cctx); zstd_cctx = nullptr; }
    if (zstd_dctx) { ZSTD_freeDCtx(zstd_dctx); zstd_dctx = nullptr; }
  }

  void release_ref(napi_ref& r) {
    if (r != nullptr) {
      if (!env_cleaning_up) napi_delete_reference(env, r);
      r = nullptr;
    }
  }

  void release_all_refs() {
    for (auto& kv : map) {
      if (kv.second.fast_ref && !env_cleaning_up) napi_delete_reference(env, kv.second.fast_ref);
      kv.second.fast_ref = nullptr;
    }
    release_ref(refs.kCacheMiss);
    release_ref(refs.map_ctor);
    release_ref(refs.set_ctor);
    release_ref(refs.regexp_ctor);
    release_ref(refs.buffer_ctor);
    release_ref(refs.object_proto);
    release_ref(refs.helper_map_entries);
    release_ref(refs.helper_set_values);
    release_ref(refs.helper_obj_create_null);
    release_ref(refs.bson_ObjectId);
    release_ref(refs.bson_Long);
    release_ref(refs.bson_Decimal128);
    release_ref(refs.bson_Binary);
    release_ref(refs.bson_Timestamp);
    release_ref(refs.bson_BSONRegExp);
    release_ref(refs.bson_Int32);
    release_ref(refs.bson_Double);
    release_ref(refs.bson_MinKey);
    release_ref(refs.bson_MaxKey);
    release_ref(refs.bson_UUID);
    release_ref(refs.bson_Code);
    release_ref(refs.bson_DBRef);
  }

  // ── Compression / Decompression ──────────────────────────────────────────

  void compress_payload(std::vector<uint8_t>& raw, std::vector<uint8_t>& out,
                        uint8_t& out_codec, uint32_t& out_raw_len) {
    out_raw_len = static_cast<uint32_t>(raw.size());
    if (compression == COMP_NONE || raw.size() < compress_min_bytes) {
      out_codec = COMP_NONE;
      out = std::move(raw);
      return;
    }

    if (compression == COMP_LZ4 && raw.size() <= static_cast<size_t>(LZ4_MAX_INPUT_SIZE)) {
      int bound = LZ4_compressBound(static_cast<int>(raw.size()));
      std::vector<uint8_t> tmp(static_cast<size_t>(bound));
      int accel = compression_level > 0 ? compression_level : 1;
      int csz = LZ4_compress_fast(reinterpret_cast<const char*>(raw.data()),
                                  reinterpret_cast<char*>(tmp.data()),
                                  static_cast<int>(raw.size()), bound, accel);
      if (csz > 0 && static_cast<size_t>(csz) < raw.size()) {
        tmp.resize(static_cast<size_t>(csz));
        out_codec = COMP_LZ4;
        out = std::move(tmp);
        return;
      }
    } else if (compression == COMP_ZSTD) {
      if (!zstd_cctx) zstd_cctx = ZSTD_createCCtx();
      if (zstd_cctx) {
        size_t bound = ZSTD_compressBound(raw.size());
        std::vector<uint8_t> tmp(bound);
        int lvl = compression_level != 0 ? compression_level : 1;
        size_t csz = ZSTD_compressCCtx(zstd_cctx, tmp.data(), bound, raw.data(), raw.size(), lvl);
        if (!ZSTD_isError(csz) && csz < raw.size()) {
          tmp.resize(csz);
          out_codec = COMP_ZSTD;
          out = std::move(tmp);
          return;
        }
      }
    }

    out_codec = COMP_NONE;
    out = std::move(raw);
  }

  bool decompress_payload(uint8_t codec, const uint8_t* src, size_t stored_len,
                          uint32_t raw_len, std::vector<uint8_t>& out_raw) {
    if (codec == COMP_NONE) return true;
    if (codec == COMP_LZ4) {
      out_raw.resize(raw_len);
      int dsz = LZ4_decompress_safe(reinterpret_cast<const char*>(src),
                                    reinterpret_cast<char*>(out_raw.data()),
                                    static_cast<int>(stored_len),
                                    static_cast<int>(raw_len));
      return dsz == static_cast<int>(raw_len);
    }
    if (codec == COMP_ZSTD) {
      if (!zstd_dctx) zstd_dctx = ZSTD_createDCtx();
      if (!zstd_dctx) return false;
      out_raw.resize(raw_len);
      size_t dsz = ZSTD_decompressDCtx(zstd_dctx, out_raw.data(), raw_len, src, stored_len);
      return !ZSTD_isError(dsz) && dsz == raw_len;
    }
    return false;
  }

  // ── Generation methods ───────────────────────────────────────────────────

  static inline size_t point_stripe_idx(const Key128& pk) noexcept {
    return static_cast<size_t>((pk.h1 ^ (pk.h2 * 0x9e3779b97f4a7c15ULL)) & (kPointGenStripes - 1));
  }

  static inline Key128 make_point_key(std::string_view coll_key, const Key128& id_hash) noexcept {
    Hasher128 h;
    h.write_tagged_bytes(0x70, coll_key.data(), coll_key.size());
    h.write_u64(id_hash.h1);
    h.write_u64(id_hash.h2);
    return h.finish();
  }

  uint64_t get_generation(const std::string& db, const std::string& coll_key) const {
    uint64_t g = global_gen;
    if (auto it = db_gen.find(db); it != db_gen.end()) g += it->second;
    if (auto it = coll_bulk_gen.find(coll_key); it != coll_bulk_gen.end()) g += it->second;
    if (auto it = coll_query_gen.find(coll_key); it != coll_query_gen.end()) g += it->second;
    return g;
  }

  uint64_t get_point_generation(const std::string& db, const std::string& coll_key,
                                const Key128& pk) const {
    uint64_t g = global_gen;
    if (auto it = db_gen.find(db); it != db_gen.end()) g += it->second;
    if (auto it = coll_bulk_gen.find(coll_key); it != coll_bulk_gen.end()) g += it->second;
    g += point_gen_stripes[point_stripe_idx(pk)];
    return g;
  }

  uint64_t bump_collection(const std::string& coll_key) { return ++coll_bulk_gen[coll_key]; }
  uint64_t bump_point(const std::string& coll_key, const Key128& pk) {
    ++coll_query_gen[coll_key];
    return ++point_gen_stripes[point_stripe_idx(pk)];
  }
  uint64_t bump_database(const std::string& db) { return ++db_gen[db]; }
  uint64_t bump_global() { return ++global_gen; }

  // ── Eviction accounting ──────────────────────────────────────────────────

  enum class EvictCause { NONE, WRITE, TTL, LRU, MEMORY, DISK, GENERATION };

  void count_eviction(EvictCause cause) noexcept {
    switch (cause) {
      case EvictCause::WRITE: evictions.write++; break;
      case EvictCause::TTL: evictions.ttl++; break;
      case EvictCause::LRU: evictions.lru++; break;
      case EvictCause::MEMORY: evictions.memory++; break;
      case EvictCause::DISK: evictions.disk++; break;
      case EvictCause::GENERATION: evictions.generation++; break;
      case EvictCause::NONE: break;
    }
  }

  // ── RAM Store ops ────────────────────────────────────────────────────────

  void remove_ram_entry(std::unordered_map<Key128, CacheEntry, Key128Hash>::iterator it,
                        EvictCause cause) {
    CacheEntry& entry = it->second;
    estimated_bytes -= entry.size_bytes;
    lru.erase(entry.lru_it);

    if (entry.fast_ref && !env_cleaning_up) {
      napi_delete_reference(env, entry.fast_ref);
      entry.fast_ref = nullptr;
    }

    if (entry.has_point_key) {
      auto pit = by_point.find(entry.point_key);
      if (pit != by_point.end()) {
        pit->second.erase(it->first);
        if (pit->second.empty()) {
          by_point.erase(pit);
          if (!entry.collection.empty()) {
            auto pcit = points_by_collection.find(entry.collection);
            if (pcit != points_by_collection.end()) {
              pcit->second.erase(entry.point_key);
              if (pcit->second.empty()) points_by_collection.erase(pcit);
            }
          }
        }
      }
    } else if (!entry.collection.empty()) {
      auto cit = by_collection.find(entry.collection);
      if (cit != by_collection.end()) {
        cit->second.erase(it->first);
        if (cit->second.empty()) by_collection.erase(cit);
      }
    }

    if (!entry.db.empty() && !entry.collection.empty()) {
      if (by_collection.find(entry.collection) == by_collection.end() &&
          points_by_collection.find(entry.collection) == points_by_collection.end()) {
        auto dit = colls_by_db.find(entry.db);
        if (dit != colls_by_db.end()) {
          dit->second.erase(entry.collection);
          if (dit->second.empty()) colls_by_db.erase(dit);
        }
      }
    }

    map.erase(it);
    count_eviction(cause);
  }

  void enforce_ram_limits() {
    while (estimated_bytes > max_memory_bytes && !lru.empty()) {
      Key128 oldest = lru.back();
      auto it = map.find(oldest);
      if (it == map.end()) {
        lru.pop_back();
        continue;
      }
      if (storage == STORAGE_HYBRID &&
          it->second.payload.size() <= max_disk_bytes &&
          now_ms() <= it->second.expires_at_ms) {
        // Spill coldest RAM entry to NVMe disk slab instead of discarding it
        disk_put_raw(it->first, it->second.payload, it->second.codec, it->second.raw_len,
                     it->second.expires_at_ms, it->second.collection, it->second.db,
                     it->second.has_point_key, it->second.point_key);
        remove_ram_entry(it, EvictCause::NONE);
      } else {
        remove_ram_entry(it, EvictCause::MEMORY);
      }
    }
  }

  // ── Disk Slab Store ops ──────────────────────────────────────────────────

  void close_all_disk_segments(bool remove_dir) {
    for (auto& kv : segments) {
      fd_close(kv.second.fd);
      if (!kv.second.path.empty()) std::remove(kv.second.path.c_str());
    }
    segments.clear();
    disk_map.clear();
    disk_lru.clear();
    disk_by_collection.clear();
    disk_by_point.clear();
    disk_points_by_collection.clear();
    disk_colls_by_db.clear();
    disk_live_bytes = 0;
    disk_allocated_bytes = 0;
    active_seg_id = 0;
    if (remove_dir && disk_dir_owned && !disk_dir.empty()) {
      std::error_code ec;
      std::filesystem::remove_all(disk_dir, ec);
    }
  }

  DiskSegment* ensure_active_segment(uint64_t needed) {
    if (disk_dir.empty()) return nullptr;
    if (active_seg_id != 0) {
      auto it = segments.find(active_seg_id);
      if (it != segments.end() && it->second.write_offset + needed <= kSegmentMaxBytes) {
        return &it->second;
      }
    }
    std::error_code ec;
    std::filesystem::create_directories(disk_dir, ec);

    uint32_t id = next_seg_id++;
    DiskSegment seg;
    seg.id = id;
    seg.path = disk_dir + "/seg_" + std::to_string(id) + ".mc";
    seg.fd = fd_open_rw(seg.path.c_str());
    if (seg.fd < 0) return nullptr;
    seg.write_offset = 0;
    seg.live_bytes = 0;
    active_seg_id = id;
    auto [ins_it, _] = segments.emplace(id, std::move(seg));
    return &ins_it->second;
  }

  void maybe_reclaim_segment(uint32_t seg_id) {
    if (seg_id == active_seg_id) return;
    auto it = segments.find(seg_id);
    if (it == segments.end()) return;
    if (it->second.live_bytes == 0) {
      disk_allocated_bytes -= it->second.write_offset;
      fd_close(it->second.fd);
      if (!it->second.path.empty()) std::remove(it->second.path.c_str());
      segments.erase(it);
    }
  }

  void remove_disk_entry(std::unordered_map<Key128, DiskEntry, Key128Hash>::iterator it,
                         EvictCause cause) {
    DiskEntry& de = it->second;
    uint32_t seg_id = de.seg_id;
    disk_live_bytes -= de.stored_len;
    disk_lru.erase(de.lru_it);

    if (auto sit = segments.find(seg_id); sit != segments.end()) {
      if (sit->second.live_bytes >= de.stored_len) {
        sit->second.live_bytes -= de.stored_len;
      } else {
        sit->second.live_bytes = 0;
      }
    }

    if (de.has_point_key) {
      auto pit = disk_by_point.find(de.point_key);
      if (pit != disk_by_point.end()) {
        pit->second.erase(it->first);
        if (pit->second.empty()) {
          disk_by_point.erase(pit);
          if (!de.collection.empty()) {
            auto pcit = disk_points_by_collection.find(de.collection);
            if (pcit != disk_points_by_collection.end()) {
              pcit->second.erase(de.point_key);
              if (pcit->second.empty()) disk_points_by_collection.erase(pcit);
            }
          }
        }
      }
    } else if (!de.collection.empty()) {
      auto cit = disk_by_collection.find(de.collection);
      if (cit != disk_by_collection.end()) {
        cit->second.erase(it->first);
        if (cit->second.empty()) disk_by_collection.erase(cit);
      }
    }

    if (!de.db.empty() && !de.collection.empty()) {
      if (disk_by_collection.find(de.collection) == disk_by_collection.end() &&
          disk_points_by_collection.find(de.collection) == disk_points_by_collection.end()) {
        auto dit = disk_colls_by_db.find(de.db);
        if (dit != disk_colls_by_db.end()) {
          dit->second.erase(de.collection);
          if (dit->second.empty()) disk_colls_by_db.erase(dit);
        }
      }
    }

    disk_map.erase(it);
    maybe_reclaim_segment(seg_id);
    count_eviction(cause);
  }

  void maybe_compact_disk() {
    if (compacting || disk_allocated_bytes <= disk_live_bytes) return;
    uint64_t dead = disk_allocated_bytes - disk_live_bytes;
    uint64_t threshold = std::max<uint64_t>(kSegmentMaxBytes, max_disk_bytes / 2);
    if (dead < threshold) return;

    // Pick oldest non-active segment with < 50% live ratio
    uint32_t victim_id = 0;
    double best_ratio = 0.5;
    for (const auto& [sid, seg] : segments) {
      if (sid == active_seg_id || seg.write_offset == 0) continue;
      double ratio = static_cast<double>(seg.live_bytes) / static_cast<double>(seg.write_offset);
      if (ratio < best_ratio) {
        best_ratio = ratio;
        victim_id = sid;
      }
    }
    if (victim_id == 0) return;

    compacting = true;
    std::vector<Key128> to_move;
    for (const auto& [k, de] : disk_map) {
      if (de.seg_id == victim_id) to_move.push_back(k);
    }

    int64_t tnow = now_ms();
    std::vector<uint8_t> buf;
    for (const auto& k : to_move) {
      auto it = disk_map.find(k);
      if (it == disk_map.end()) continue;
      if (tnow > it->second.expires_at_ms) {
        remove_disk_entry(it, EvictCause::TTL);
        continue;
      }
      auto sit = segments.find(victim_id);
      if (sit == segments.end()) break;
      buf.resize(it->second.stored_len);
      if (!fd_pread_all(sit->second.fd, buf.data(), it->second.stored_len, it->second.offset)) {
        remove_disk_entry(it, EvictCause::NONE);
        continue;
      }
      uint8_t codec = it->second.codec;
      uint32_t raw_len = it->second.raw_len;
      int64_t exp = it->second.expires_at_ms;
      std::string coll = it->second.collection;
      std::string db = it->second.db;
      bool has_pk = it->second.has_point_key;
      Key128 pk = it->second.point_key;
      remove_disk_entry(it, EvictCause::NONE);
      disk_put_raw(k, buf, codec, raw_len, exp, coll, db, has_pk, pk);
    }

    if (auto sit = segments.find(victim_id); sit != segments.end()) {
      sit->second.live_bytes = 0;
      maybe_reclaim_segment(victim_id);
    }
    compacting = false;
  }

  void enforce_disk_limits() {
    while (disk_live_bytes > max_disk_bytes && !disk_lru.empty()) {
      Key128 oldest = disk_lru.back();
      auto it = disk_map.find(oldest);
      if (it != disk_map.end()) {
        remove_disk_entry(it, EvictCause::DISK);
      } else {
        disk_lru.pop_back();
      }
    }
    maybe_compact_disk();
  }

  bool disk_put_raw(const Key128& k, const std::vector<uint8_t>& stored_bytes, uint8_t codec,
                    uint32_t raw_len, int64_t expires_at_ms,
                    const std::string& coll_key, const std::string& db,
                    bool has_point_key = false, const Key128& point_key = {}) {
    if (stored_bytes.size() > max_disk_bytes) return false;

    if (auto existing = disk_map.find(k); existing != disk_map.end()) {
      remove_disk_entry(existing, EvictCause::NONE);
    }

    DiskSegment* seg = ensure_active_segment(stored_bytes.size());
    if (!seg) return false;

    uint64_t off = seg->write_offset;
    if (!stored_bytes.empty()) {
      if (!fd_pwrite_all(seg->fd, stored_bytes.data(), stored_bytes.size(), off)) {
        return false;
      }
    }

    seg->write_offset += stored_bytes.size();
    seg->live_bytes += stored_bytes.size();
    disk_allocated_bytes += stored_bytes.size();
    disk_live_bytes += stored_bytes.size();

    DiskEntry de;
    de.key = k;
    de.seg_id = seg->id;
    de.offset = off;
    de.stored_len = static_cast<uint32_t>(stored_bytes.size());
    de.raw_len = raw_len;
    de.codec = codec;
    de.expires_at_ms = expires_at_ms;
    de.collection = coll_key;
    de.db = db;
    de.has_point_key = has_point_key;
    de.point_key = point_key;

    disk_lru.push_front(k);
    de.lru_it = disk_lru.begin();
    disk_map.emplace(k, std::move(de));

    if (has_point_key) {
      disk_by_point[point_key].insert(k);
      if (!coll_key.empty()) {
        disk_points_by_collection[coll_key].insert(point_key);
        if (!db.empty()) disk_colls_by_db[db].insert(coll_key);
      }
    } else if (!coll_key.empty()) {
      disk_by_collection[coll_key].insert(k);
      if (!db.empty()) disk_colls_by_db[db].insert(coll_key);
    }

    enforce_disk_limits();
    return true;
  }

  // ── Unified Eviction & Clear ─────────────────────────────────────────────

  size_t evict_tier2_collection(const std::string& coll_key, EvictCause cause = EvictCause::WRITE) {
    size_t count = 0;
    if (auto cit = by_collection.find(coll_key); cit != by_collection.end() && !cit->second.empty()) {
      std::vector<Key128> keys(cit->second.begin(), cit->second.end());
      for (const auto& k : keys) {
        if (auto it = map.find(k); it != map.end()) {
          remove_ram_entry(it, cause);
          count++;
        }
      }
    }
    if (auto dcit = disk_by_collection.find(coll_key);
        dcit != disk_by_collection.end() && !dcit->second.empty()) {
      std::vector<Key128> keys(dcit->second.begin(), dcit->second.end());
      for (const auto& k : keys) {
        if (auto it = disk_map.find(k); it != disk_map.end()) {
          remove_disk_entry(it, cause);
          count++;
        }
      }
    }
    return count;
  }

  size_t evict_point_bucket(const Key128& pk, EvictCause cause = EvictCause::WRITE) {
    size_t count = 0;
    if (auto pit = by_point.find(pk); pit != by_point.end() && !pit->second.empty()) {
      std::vector<Key128> keys(pit->second.begin(), pit->second.end());
      for (const auto& k : keys) {
        if (auto it = map.find(k); it != map.end()) {
          remove_ram_entry(it, cause);
          count++;
        }
      }
    }
    if (auto dpit = disk_by_point.find(pk);
        dpit != disk_by_point.end() && !dpit->second.empty()) {
      std::vector<Key128> keys(dpit->second.begin(), dpit->second.end());
      for (const auto& k : keys) {
        if (auto it = disk_map.find(k); it != disk_map.end()) {
          remove_disk_entry(it, cause);
          count++;
        }
      }
    }
    return count;
  }

  size_t evict_point_by_key(const std::string& coll_key, const Key128& pk,
                            EvictCause cause = EvictCause::WRITE) {
    size_t count = evict_point_bucket(pk, cause);
    count += evict_tier2_collection(coll_key, cause);
    return count;
  }

  size_t evict_collection(const std::string& coll_key, EvictCause cause = EvictCause::WRITE) {
    size_t count = evict_tier2_collection(coll_key, cause);
    if (auto pcit = points_by_collection.find(coll_key);
        pcit != points_by_collection.end() && !pcit->second.empty()) {
      std::vector<Key128> pks(pcit->second.begin(), pcit->second.end());
      for (const auto& pk : pks) count += evict_point_bucket(pk, cause);
    }
    if (auto dpcit = disk_points_by_collection.find(coll_key);
        dpcit != disk_points_by_collection.end() && !dpcit->second.empty()) {
      std::vector<Key128> pks(dpcit->second.begin(), dpcit->second.end());
      for (const auto& pk : pks) count += evict_point_bucket(pk, cause);
    }
    return count;
  }

  size_t evict_database(const std::string& db, EvictCause cause = EvictCause::WRITE) {
    size_t count = 0;
    if (auto dit = colls_by_db.find(db); dit != colls_by_db.end() && !dit->second.empty()) {
      std::vector<std::string> colls(dit->second.begin(), dit->second.end());
      for (const auto& c : colls) count += evict_collection(c, cause);
    }
    if (auto ddit = disk_colls_by_db.find(db);
        ddit != disk_colls_by_db.end() && !ddit->second.empty()) {
      std::vector<std::string> colls(ddit->second.begin(), ddit->second.end());
      for (const auto& c : colls) count += evict_collection(c, cause);
    }
    return count;
  }

  bool evict_key(const Key128& k, EvictCause cause = EvictCause::WRITE) {
    bool removed = false;
    if (auto it = map.find(k); it != map.end()) {
      remove_ram_entry(it, cause);
      removed = true;
    }
    if (auto dit = disk_map.find(k); dit != disk_map.end()) {
      remove_disk_entry(dit, cause);
      removed = true;
    }
    return removed;
  }

  void clear(bool bump_generations = true) {
    if (!env_cleaning_up) {
      for (auto& kv : map) {
        if (kv.second.fast_ref) {
          napi_delete_reference(env, kv.second.fast_ref);
          kv.second.fast_ref = nullptr;
        }
      }
    }
    map.clear();
    lru.clear();
    by_collection.clear();
    by_point.clear();
    points_by_collection.clear();
    colls_by_db.clear();
    estimated_bytes = 0;

    if (!disk_map.empty() || !segments.empty()) {
      close_all_disk_segments(false);
    }

    if (bump_generations) bump_global();
  }

  // ── Hasher for JS / BSON values ──────────────────────────────────────────

  bool is_instance_of_ref(napi_value val, napi_ref ctor_ref) const {
    if (!ctor_ref) return false;
    napi_value ctor;
    if (napi_get_reference_value(env, ctor_ref, &ctor) != napi_ok || !ctor) return false;
    bool res = false;
    if (napi_instanceof(env, val, ctor, &res) != napi_ok) return false;
    return res;
  }

  bool hash_value(napi_value val, Hasher128& h, std::vector<napi_value>& stack) {
    if (stack.size() >= kMaxCodecDepth) { h.write_u8(T_CIRCULAR); return true; }

    napi_valuetype vtype;
    if (napi_typeof(env, val, &vtype) != napi_ok) return false;

    switch (vtype) {
      case napi_undefined: h.write_u8(T_UNDEFINED); return true;
      case napi_null: h.write_u8(T_NULL); return true;
      case napi_boolean: {
        bool b = false;
        napi_get_value_bool(env, val, &b);
        h.write_u8(b ? T_TRUE : T_FALSE);
        return true;
      }
      case napi_number: {
        double d = 0.0;
        napi_get_value_double(env, val, &d);
        if (d == 0.0) d = 0.0;
        uint64_t bits = 0;
        if (std::isnan(d)) bits = 0x7ff8000000000000ULL;
        else std::memcpy(&bits, &d, 8);
        h.write_u8(T_DOUBLE);
        h.write_u64(bits);
        return true;
      }
      case napi_bigint: {
        int sign_bit = 0;
        size_t word_count = 0;
        napi_get_value_bigint_words(env, val, nullptr, &word_count, nullptr);
        std::vector<uint64_t> words(word_count);
        if (word_count > 0) napi_get_value_bigint_words(env, val, &sign_bit, &word_count, words.data());
        else napi_get_value_bigint_words(env, val, &sign_bit, &word_count, nullptr);
        h.write_u8(T_BIGINT);
        h.write_u8(static_cast<uint8_t>(sign_bit ? 1 : 0));
        h.write_u32(static_cast<uint32_t>(word_count));
        if (word_count > 0) h.write_bytes(words.data(), word_count * sizeof(uint64_t));
        return true;
      }
      case napi_string: {
        std::string s;
        if (!read_napi_utf8(env, val, s)) return false;
        h.write_tagged_bytes(T_STRING, s.data(), s.size());
        return true;
      }
      case napi_function: {
        napi_value str_val;
        if (napi_coerce_to_string(env, val, &str_val) == napi_ok) {
          std::string s;
          if (read_napi_utf8(env, str_val, s)) { h.write_tagged_bytes(T_FUNCTION, s.data(), s.size()); return true; }
        }
        h.write_u8(T_FUNCTION);
        return true;
      }
      case napi_symbol: {
        napi_value str_val;
        if (napi_coerce_to_string(env, val, &str_val) == napi_ok) {
          std::string s;
          if (read_napi_utf8(env, str_val, s)) { h.write_tagged_bytes(T_SYMBOL, s.data(), s.size()); return true; }
        }
        h.write_u8(T_SYMBOL);
        return true;
      }
      case napi_object: break;
      default: h.write_u8(T_UNDEFINED); return true;
    }

    for (size_t i = 0; i < stack.size(); ++i) {
      bool eq = false;
      if (napi_strict_equals(env, val, stack[i], &eq) == napi_ok && eq) {
        h.write_u8(T_CIRCULAR);
        h.write_u32(static_cast<uint32_t>(i));
        return true;
      }
    }

    bool flag = false;
    if (napi_is_date(env, val, &flag) == napi_ok && flag) {
      double ms = 0.0;
      napi_get_date_value(env, val, &ms);
      uint64_t bits = 0;
      std::memcpy(&bits, &ms, 8);
      h.write_u8(T_DATE);
      h.write_u64(bits);
      return true;
    }

    if (is_instance_of_ref(val, refs.buffer_ctor)) {
      void* data = nullptr;
      size_t blen = 0;
      napi_get_buffer_info(env, val, &data, &blen);
      h.write_tagged_bytes(T_BUFFER, data, blen);
      return true;
    }

    if (napi_is_typedarray(env, val, &flag) == napi_ok && flag) {
      napi_typedarray_type ttype;
      size_t tlen = 0;
      void* data = nullptr;
      napi_get_typedarray_info(env, val, &ttype, &tlen, &data, nullptr, nullptr);
      size_t esz = 1;
      switch (ttype) {
        case napi_int16_array: case napi_uint16_array: esz = 2; break;
        case napi_int32_array: case napi_uint32_array: case napi_float32_array: esz = 4; break;
        case napi_float64_array: case napi_bigint64_array: case napi_biguint64_array: esz = 8; break;
        default: esz = 1; break;
      }
      h.write_u8(T_TYPEDARRAY);
      h.write_u8(static_cast<uint8_t>(ttype));
      h.write_u32(static_cast<uint32_t>(tlen * esz));
      if (tlen * esz > 0 && data) h.write_bytes(data, tlen * esz);
      return true;
    }

    if (napi_is_arraybuffer(env, val, &flag) == napi_ok && flag) {
      void* data = nullptr;
      size_t blen = 0;
      napi_get_arraybuffer_info(env, val, &data, &blen);
      h.write_tagged_bytes(T_ARRAYBUFFER, data, blen);
      return true;
    }

    if (is_instance_of_ref(val, refs.regexp_ctor)) {
      napi_value src_v, flg_v;
      std::string src, flg;
      if (napi_get_named_property(env, val, "source", &src_v) == napi_ok &&
          napi_get_named_property(env, val, "flags", &flg_v) == napi_ok &&
          read_napi_utf8(env, src_v, src) && read_napi_utf8(env, flg_v, flg)) {
        h.write_u8(T_REGEXP);
        h.write_tagged_bytes(T_STRING, src.data(), src.size());
        h.write_tagged_bytes(T_STRING, flg.data(), flg.size());
        return true;
      }
    }

    napi_value btype_val;
    if (get_named_prop_if_defined(env, val, "_bsontype", btype_val)) {
      napi_valuetype bt;
      if (napi_typeof(env, btype_val, &bt) == napi_ok && bt == napi_string) {
        std::string btype;
        if (read_napi_utf8(env, btype_val, btype) && hash_bson_value(val, btype, h, stack)) return true;
      }
    }

    if (napi_is_array(env, val, &flag) == napi_ok && flag) {
      uint32_t arr_len = 0;
      napi_get_array_length(env, val, &arr_len);
      h.write_u8(T_ARRAY);
      h.write_u32(arr_len);
      stack.push_back(val);
      for (uint32_t i = 0; i < arr_len; ++i) {
        napi_value elem;
        if (napi_get_element(env, val, i, &elem) != napi_ok || !hash_value(elem, h, stack)) {
          stack.pop_back();
          return false;
        }
      }
      stack.pop_back();
      return true;
    }

    if (is_instance_of_ref(val, refs.map_ctor) && refs.helper_map_entries) {
      napi_value helper, global, entries;
      napi_get_reference_value(env, refs.helper_map_entries, &helper);
      napi_get_global(env, &global);
      if (napi_call_function(env, global, helper, 1, &val, &entries) == napi_ok) {
        uint32_t mlen = 0;
        napi_get_array_length(env, entries, &mlen);
        h.write_u8(T_MAP);
        h.write_u32(mlen);
        stack.push_back(val);
        for (uint32_t i = 0; i < mlen; ++i) {
          napi_value pair, mk, mv;
          napi_get_element(env, entries, i, &pair);
          napi_get_element(env, pair, 0, &mk);
          napi_get_element(env, pair, 1, &mv);
          if (!hash_value(mk, h, stack) || !hash_value(mv, h, stack)) { stack.pop_back(); return false; }
        }
        stack.pop_back();
        return true;
      }
    }

    if (is_instance_of_ref(val, refs.set_ctor) && refs.helper_set_values) {
      napi_value helper, global, values;
      napi_get_reference_value(env, refs.helper_set_values, &helper);
      napi_get_global(env, &global);
      if (napi_call_function(env, global, helper, 1, &val, &values) == napi_ok) {
        uint32_t slen = 0;
        napi_get_array_length(env, values, &slen);
        h.write_u8(T_SET);
        h.write_u32(slen);
        stack.push_back(val);
        for (uint32_t i = 0; i < slen; ++i) {
          napi_value sv;
          napi_get_element(env, values, i, &sv);
          if (!hash_value(sv, h, stack)) { stack.pop_back(); return false; }
        }
        stack.pop_back();
        return true;
      }
    }

    napi_value keys_arr;
    if (napi_get_all_property_names(
            env, val, napi_key_own_only,
            static_cast<napi_key_filter>(napi_key_enumerable | napi_key_skip_symbols),
            napi_key_numbers_to_strings, &keys_arr) != napi_ok) {
      return false;
    }

    uint32_t kcount = 0;
    napi_get_array_length(env, keys_arr, &kcount);

    struct KV { std::string key; napi_value val; };
    std::vector<KV> kvs;
    kvs.reserve(kcount);
    for (uint32_t i = 0; i < kcount; ++i) {
      napi_value kv, pv;
      napi_get_element(env, keys_arr, i, &kv);
      std::string ks;
      if (!read_napi_utf8(env, kv, ks)) return false;
      if (napi_get_property(env, val, kv, &pv) != napi_ok) return false;
      kvs.push_back({std::move(ks), pv});
    }
    std::sort(kvs.begin(), kvs.end(), [](const KV& a, const KV& b) { return a.key < b.key; });

    h.write_u8(T_OBJECT);
    h.write_u32(static_cast<uint32_t>(kvs.size()));
    stack.push_back(val);
    for (const auto& kv : kvs) {
      h.write_tagged_bytes(T_STRING, kv.key.data(), kv.key.size());
      if (!hash_value(kv.val, h, stack)) { stack.pop_back(); return false; }
    }
    stack.pop_back();
    return true;
  }

  bool hash_bson_value(napi_value val, const std::string& btype, Hasher128& h,
                       std::vector<napi_value>& stack) {
    if (btype == "ObjectId") {
      napi_value id_val;
      if (napi_get_named_property(env, val, "id", &id_val) == napi_ok) {
        bool is_ta = false;
        if (napi_is_typedarray(env, id_val, &is_ta) == napi_ok && is_ta) {
          napi_typedarray_type tt; size_t len = 0; void* data = nullptr;
          napi_get_typedarray_info(env, id_val, &tt, &len, &data, nullptr, nullptr);
          h.write_tagged_bytes(T_BSON_OBJECTID, data, len);
          return true;
        }
      }
    } else if (btype == "Long") {
      napi_value low_v, high_v, uns_v;
      int32_t low = 0, high = 0; bool uns = false;
      if (napi_get_named_property(env, val, "low", &low_v) == napi_ok &&
          napi_get_named_property(env, val, "high", &high_v) == napi_ok &&
          napi_get_named_property(env, val, "unsigned", &uns_v) == napi_ok) {
        napi_get_value_int32(env, low_v, &low);
        napi_get_value_int32(env, high_v, &high);
        napi_get_value_bool(env, uns_v, &uns);
        h.write_u8(T_BSON_LONG);
        h.write_u32(static_cast<uint32_t>(low));
        h.write_u32(static_cast<uint32_t>(high));
        h.write_u8(uns ? 1 : 0);
        return true;
      }
    } else if (btype == "Decimal128") {
      napi_value bytes_v;
      if (napi_get_named_property(env, val, "bytes", &bytes_v) == napi_ok) {
        bool is_ta = false;
        if (napi_is_typedarray(env, bytes_v, &is_ta) == napi_ok && is_ta) {
          napi_typedarray_type tt; size_t len = 0; void* data = nullptr;
          napi_get_typedarray_info(env, bytes_v, &tt, &len, &data, nullptr, nullptr);
          h.write_tagged_bytes(T_BSON_DECIMAL128, data, len);
          return true;
        }
      }
    } else if (btype == "Binary") {
      napi_value buf_v, sub_v, pos_v;
      int32_t sub = 0, pos = 0;
      if (napi_get_named_property(env, val, "buffer", &buf_v) == napi_ok &&
          napi_get_named_property(env, val, "sub_type", &sub_v) == napi_ok &&
          napi_get_named_property(env, val, "position", &pos_v) == napi_ok) {
        napi_get_value_int32(env, sub_v, &sub);
        napi_get_value_int32(env, pos_v, &pos);
        bool is_ta = false;
        if (napi_is_typedarray(env, buf_v, &is_ta) == napi_ok && is_ta) {
          napi_typedarray_type tt; size_t len = 0; void* data = nullptr;
          napi_get_typedarray_info(env, buf_v, &tt, &len, &data, nullptr, nullptr);
          size_t actual = (pos >= 0 && static_cast<size_t>(pos) <= len) ? static_cast<size_t>(pos) : len;
          if (sub == 4 && actual == 16 && is_instance_of_ref(val, refs.bson_UUID)) {
            h.write_tagged_bytes(T_BSON_UUID, data, 16);
            return true;
          }
          h.write_u8(T_BSON_BINARY);
          h.write_u8(static_cast<uint8_t>(sub));
          h.write_u32(static_cast<uint32_t>(actual));
          if (actual > 0) h.write_bytes(data, actual);
          return true;
        }
      }
    } else if (btype == "Timestamp") {
      napi_value low_v, high_v; int32_t low = 0, high = 0;
      if (napi_get_named_property(env, val, "low", &low_v) == napi_ok &&
          napi_get_named_property(env, val, "high", &high_v) == napi_ok) {
        napi_get_value_int32(env, low_v, &low);
        napi_get_value_int32(env, high_v, &high);
        h.write_u8(T_BSON_TIMESTAMP);
        h.write_u32(static_cast<uint32_t>(low));
        h.write_u32(static_cast<uint32_t>(high));
        return true;
      }
    } else if (btype == "UUID") {
      napi_value id_v;
      if (napi_get_named_property(env, val, "id", &id_v) == napi_ok) {
        bool is_ta = false;
        if (napi_is_typedarray(env, id_v, &is_ta) == napi_ok && is_ta) {
          napi_typedarray_type tt; size_t len = 0; void* data = nullptr;
          napi_get_typedarray_info(env, id_v, &tt, &len, &data, nullptr, nullptr);
          h.write_tagged_bytes(T_BSON_UUID, data, len);
          return true;
        }
      }
    } else if (btype == "Int32") {
      napi_value v; int32_t iv = 0;
      if (napi_get_named_property(env, val, "value", &v) == napi_ok && napi_get_value_int32(env, v, &iv) == napi_ok) {
        h.write_u8(T_BSON_INT32); h.write_u32(static_cast<uint32_t>(iv)); return true;
      }
    } else if (btype == "Double") {
      napi_value v; double dv = 0.0;
      if (napi_get_named_property(env, val, "value", &v) == napi_ok && napi_get_value_double(env, v, &dv) == napi_ok) {
        uint64_t bits = 0; std::memcpy(&bits, &dv, 8);
        h.write_u8(T_BSON_DOUBLE); h.write_u64(bits); return true;
      }
    } else if (btype == "BSONRegExp") {
      napi_value p_v, o_v; std::string p, o;
      if (napi_get_named_property(env, val, "pattern", &p_v) == napi_ok &&
          napi_get_named_property(env, val, "options", &o_v) == napi_ok &&
          read_napi_utf8(env, p_v, p) && read_napi_utf8(env, o_v, o)) {
        h.write_u8(T_BSON_REGEXP);
        h.write_tagged_bytes(T_STRING, p.data(), p.size());
        h.write_tagged_bytes(T_STRING, o.data(), o.size());
        return true;
      }
    } else if (btype == "MinKey") { h.write_u8(T_BSON_MINKEY); return true;
    } else if (btype == "MaxKey") { h.write_u8(T_BSON_MAXKEY); return true;
    } else if (btype == "Code") {
      napi_value c_v, s_v; std::string code;
      if (napi_get_named_property(env, val, "code", &c_v) == napi_ok && read_napi_utf8(env, c_v, code)) {
        h.write_u8(T_BSON_CODE);
        h.write_tagged_bytes(T_STRING, code.data(), code.size());
        if (get_named_prop_if_defined(env, val, "scope", s_v)) {
          h.write_u8(1); stack.push_back(val); bool ok = hash_value(s_v, h, stack); stack.pop_back(); return ok;
        }
        h.write_u8(0); return true;
      }
    } else if (btype == "DBRef") {
      napi_value col_v, oid_v, db_v; std::string col;
      if (napi_get_named_property(env, val, "collection", &col_v) == napi_ok &&
          read_napi_utf8(env, col_v, col) &&
          napi_get_named_property(env, val, "oid", &oid_v) == napi_ok) {
        h.write_u8(T_BSON_DBREF);
        h.write_tagged_bytes(T_STRING, col.data(), col.size());
        stack.push_back(val);
        if (!hash_value(oid_v, h, stack)) { stack.pop_back(); return false; }
        if (get_named_prop_if_defined(env, val, "db", db_v)) {
          h.write_u8(1); if (!hash_value(db_v, h, stack)) { stack.pop_back(); return false; }
        } else { h.write_u8(0); }
        stack.pop_back();
        return true;
      }
    }
    h.write_tagged_bytes(0x7F, btype.data(), btype.size());
    return false;
  }

  bool build_query_key(std::string_view db, std::string_view coll, std::string_view op,
                       napi_value filter, napi_value options, napi_value scope,
                       Key128& out_key) {
    Hasher128 h;
    h.write_tagged_bytes(T_STRING, db.data(), db.size());
    h.write_tagged_bytes(T_STRING, coll.data(), coll.size());
    h.write_tagged_bytes(T_STRING, op.data(), op.size());

    std::vector<napi_value> stack;
    stack.reserve(16);

    if (filter) {
      if (!hash_value(filter, h, stack)) return false;
    } else {
      h.write_u8(T_OBJECT);
      h.write_u32(0);
    }

    static const std::unordered_set<std::string_view> kResultOpts = {
        "allowDiskUse", "awaitData", "bsonRegExp", "collation", "enableUtf8Validation",
        "explain", "fieldsAsRaw", "hint", "ignoreUndefined", "let", "limit", "max",
        "maxAwaitTimeMS", "maxTimeMS", "min", "noCursorTimeout", "oplogReplay",
        "projection", "promoteBuffers", "promoteLongs", "promoteValues", "raw",
        "readConcern", "readPreference", "returnKey", "serializeFunctions",
        "showRecordId", "singleBatch", "skip", "sort", "tailable", "useBigInt64",
    };

    h.write_u8(T_OBJECT);
    if (options) {
      napi_valuetype ot = napi_undefined;
      napi_typeof(env, options, &ot);
      if (ot == napi_object) {
        napi_value okeys;
        if (napi_get_all_property_names(
                env, options, napi_key_own_only,
                static_cast<napi_key_filter>(napi_key_enumerable | napi_key_skip_symbols),
                napi_key_numbers_to_strings, &okeys) == napi_ok) {
          uint32_t okcount = 0;
          napi_get_array_length(env, okeys, &okcount);
          if (okcount == 0) {
            h.write_u32(0);
          } else {
            struct OptKV { std::string name; napi_value val; };
            std::vector<OptKV> present;
            present.reserve(okcount);
            for (uint32_t i = 0; i < okcount; ++i) {
              napi_value kv, ov;
              napi_get_element(env, okeys, i, &kv);
              std::string ks;
              if (!read_napi_utf8(env, kv, ks)) return false;
              if (kResultOpts.find(ks) == kResultOpts.end()) continue;
              if (napi_get_property(env, options, kv, &ov) != napi_ok) return false;
              napi_valuetype ovt;
              if (napi_typeof(env, ov, &ovt) == napi_ok && ovt != napi_undefined) {
                present.push_back({std::move(ks), ov});
              }
            }
            std::sort(present.begin(), present.end(),
                      [](const OptKV& a, const OptKV& b) { return a.name < b.name; });
            h.write_u32(static_cast<uint32_t>(present.size()));
            for (const auto& [name, ov] : present) {
              h.write_tagged_bytes(T_STRING, name.data(), name.size());
              if (!hash_value(ov, h, stack)) return false;
            }
          }
        } else { h.write_u32(0); }
      } else { h.write_u32(0); }
    } else { h.write_u32(0); }

    if (scope) {
      napi_valuetype st = napi_undefined;
      napi_typeof(env, scope, &st);
      if (st != napi_undefined && st != napi_null) {
        h.write_u8(1);
        if (!hash_value(scope, h, stack)) return false;
      } else { h.write_u8(0); }
    } else { h.write_u8(0); }

    out_key = h.finish();
    return true;
  }

  bool hash_point_id_value(napi_value id_val, Key128& out_id_hash) {
    if (!id_val) return false;
    napi_valuetype vt = napi_undefined;
    if (napi_typeof(env, id_val, &vt) != napi_ok) return false;

    Hasher128 h;
    std::vector<napi_value> stack;
    stack.reserve(4);

    switch (vt) {
      case napi_string:
      case napi_boolean:
      case napi_bigint:
      case napi_null: {
        if (!hash_value(id_val, h, stack)) return false;
        out_id_hash = h.finish();
        return true;
      }
      case napi_number: {
        double d = 0.0;
        napi_get_value_double(env, id_val, &d);
        if (std::isnan(d)) return false;
        if (d == 0.0) d = 0.0;
        uint64_t bits = 0;
        std::memcpy(&bits, &d, 8);
        h.write_u8(T_DOUBLE);
        h.write_u64(bits);
        out_id_hash = h.finish();
        return true;
      }
      case napi_object:
        break;
      default:
        return false;
    }

    bool flag = false;
    if (napi_is_date(env, id_val, &flag) == napi_ok && flag) {
      if (!hash_value(id_val, h, stack)) return false;
      out_id_hash = h.finish();
      return true;
    }
    if (is_instance_of_ref(id_val, refs.buffer_ctor)) {
      if (!hash_value(id_val, h, stack)) return false;
      out_id_hash = h.finish();
      return true;
    }
    if ((napi_is_array(env, id_val, &flag) == napi_ok && flag) ||
        (napi_is_typedarray(env, id_val, &flag) == napi_ok && flag) ||
        (napi_is_arraybuffer(env, id_val, &flag) == napi_ok && flag) ||
        is_instance_of_ref(id_val, refs.regexp_ctor)) {
      return false;
    }

    napi_value btype_val;
    if (!get_named_prop_if_defined(env, id_val, "_bsontype", btype_val)) return false;
    napi_valuetype bvt = napi_undefined;
    if (napi_typeof(env, btype_val, &bvt) != napi_ok || bvt != napi_string) return false;
    std::string btype;
    if (!read_napi_utf8(env, btype_val, btype)) return false;

    if (btype == "Int32") {
      napi_value v; int32_t iv = 0;
      if (napi_get_named_property(env, id_val, "value", &v) != napi_ok ||
          napi_get_value_int32(env, v, &iv) != napi_ok) {
        return false;
      }
      double d = static_cast<double>(iv);
      uint64_t bits = 0;
      std::memcpy(&bits, &d, 8);
      h.write_u8(T_DOUBLE);
      h.write_u64(bits);
      out_id_hash = h.finish();
      return true;
    }
    if (btype == "Double") {
      napi_value v; double d = 0.0;
      if (napi_get_named_property(env, id_val, "value", &v) != napi_ok ||
          napi_get_value_double(env, v, &d) != napi_ok || std::isnan(d)) {
        return false;
      }
      if (d == 0.0) d = 0.0;
      uint64_t bits = 0;
      std::memcpy(&bits, &d, 8);
      h.write_u8(T_DOUBLE);
      h.write_u64(bits);
      out_id_hash = h.finish();
      return true;
    }
    if (btype == "ObjectId" || btype == "ObjectID" || btype == "UUID" ||
        btype == "Binary" || btype == "Long" || btype == "Decimal128" ||
        btype == "Timestamp" || btype == "MinKey" || btype == "MaxKey") {
      if (!hash_bson_value(id_val, btype, h, stack)) return false;
      out_id_hash = h.finish();
      return true;
    }
    return false;
  }

  bool try_extract_point_key(std::string_view coll_key, napi_value filter_or_id,
                             bool is_filter_obj, bool allow_extra_eq_fields,
                             Key128& out_point_key) {
    if (!filter_or_id) return false;
    napi_value id_val = filter_or_id;
    if (is_filter_obj) {
      napi_valuetype ft = napi_undefined;
      if (napi_typeof(env, filter_or_id, &ft) != napi_ok || ft != napi_object) return false;
      bool flag = false;
      if ((napi_is_array(env, filter_or_id, &flag) == napi_ok && flag) ||
          (napi_is_date(env, filter_or_id, &flag) == napi_ok && flag) ||
          (napi_is_typedarray(env, filter_or_id, &flag) == napi_ok && flag) ||
          (napi_is_arraybuffer(env, filter_or_id, &flag) == napi_ok && flag) ||
          is_instance_of_ref(filter_or_id, refs.buffer_ctor) ||
          is_instance_of_ref(filter_or_id, refs.regexp_ctor)) {
        return false;
      }
      napi_value btype_val;
      if (get_named_prop_if_defined(env, filter_or_id, "_bsontype", btype_val)) return false;

      napi_value keys;
      if (napi_get_all_property_names(
              env, filter_or_id, napi_key_own_only,
              static_cast<napi_key_filter>(napi_key_enumerable | napi_key_skip_symbols),
              napi_key_numbers_to_strings, &keys) != napi_ok) {
        return false;
      }
      uint32_t kcount = 0;
      napi_get_array_length(env, keys, &kcount);
      if (kcount == 0) return false;
      if (!allow_extra_eq_fields && kcount != 1) return false;

      bool found_id = false;
      for (uint32_t i = 0; i < kcount; ++i) {
        napi_value kv;
        napi_get_element(env, keys, i, &kv);
        std::string ks;
        if (!read_napi_utf8(env, kv, ks)) return false;
        if (ks == "_id") {
          found_id = true;
        } else if (!allow_extra_eq_fields || (!ks.empty() && ks[0] == '$')) {
          return false;
        }
      }
      if (!found_id) return false;
      if (napi_get_named_property(env, filter_or_id, "_id", &id_val) != napi_ok) return false;
    }

    Key128 id_hash{};
    if (!hash_point_id_value(id_val, id_hash)) return false;
    out_point_key = make_point_key(coll_key, id_hash);
    return true;
  }

  bool has_disqualifying_point_option(napi_value options) const {
    if (!options) return false;
    napi_valuetype ot = napi_undefined;
    if (napi_typeof(env, options, &ot) != napi_ok || ot != napi_object) return false;
    napi_value ev;
    if (get_named_prop_if_defined(env, options, "explain", ev)) {
      bool b = false;
      if (napi_coerce_to_bool(env, ev, &ev) == napi_ok &&
          napi_get_value_bool(env, ev, &b) == napi_ok && b) {
        return true;
      }
    }
    napi_value cv;
    if (get_named_prop_if_defined(env, options, "collation", cv)) {
      napi_valuetype cvt = napi_undefined;
      if (napi_typeof(env, cv, &cvt) == napi_ok && cvt != napi_undefined && cvt != napi_null) {
        return true;
      }
    }
    return false;
  }

  // ── MCBIN Binary Encoder ─────────────────────────────────────────────────

  bool encode_value(napi_value val, ByteWriter& w, std::vector<napi_value>& stack) {
    if (stack.size() >= kMaxCodecDepth) return false;

    napi_valuetype vtype;
    if (napi_typeof(env, val, &vtype) != napi_ok) return false;

    switch (vtype) {
      case napi_undefined: w.u8(T_UNDEFINED); return true;
      case napi_null: w.u8(T_NULL); return true;
      case napi_boolean: {
        bool b = false; napi_get_value_bool(env, val, &b);
        w.u8(b ? T_TRUE : T_FALSE); return true;
      }
      case napi_number: {
        double d = 0.0; napi_get_value_double(env, val, &d);
        int32_t i32v = static_cast<int32_t>(d);
        if (static_cast<double>(i32v) == d && !(d == 0.0 && std::signbit(d))) {
          w.u8(T_INT32); w.i32(i32v);
        } else {
          w.u8(T_DOUBLE); w.f64(d);
        }
        return true;
      }
      case napi_bigint: {
        int sign_bit = 0; size_t wc = 0;
        napi_get_value_bigint_words(env, val, nullptr, &wc, nullptr);
        std::vector<uint64_t> words(wc);
        if (wc > 0) napi_get_value_bigint_words(env, val, &sign_bit, &wc, words.data());
        else napi_get_value_bigint_words(env, val, &sign_bit, &wc, nullptr);
        w.u8(T_BIGINT);
        w.u8(static_cast<uint8_t>(sign_bit ? 1 : 0));
        w.u32(static_cast<uint32_t>(wc));
        if (wc > 0) w.bytes(words.data(), wc * sizeof(uint64_t));
        return true;
      }
      case napi_string: {
        std::string s;
        if (!read_napi_utf8(env, val, s)) return false;
        w.u8(T_STRING); w.str(s); return true;
      }
      case napi_object: break;
      default: return false;
    }

    for (const auto& active : stack) {
      bool eq = false;
      if (napi_strict_equals(env, val, active, &eq) == napi_ok && eq) return false;
    }

    bool flag = false;
    if (napi_is_date(env, val, &flag) == napi_ok && flag) {
      double ms = 0.0; napi_get_date_value(env, val, &ms);
      w.u8(T_DATE); w.f64(ms); return true;
    }

    if (is_instance_of_ref(val, refs.buffer_ctor)) {
      void* data = nullptr; size_t blen = 0;
      napi_get_buffer_info(env, val, &data, &blen);
      w.u8(T_BUFFER); w.u32(static_cast<uint32_t>(blen)); w.bytes(data, blen); return true;
    }

    if (napi_is_typedarray(env, val, &flag) == napi_ok && flag) {
      napi_typedarray_type ttype; size_t tlen = 0; void* data = nullptr;
      napi_get_typedarray_info(env, val, &ttype, &tlen, &data, nullptr, nullptr);
      size_t esz = 1;
      switch (ttype) {
        case napi_int16_array: case napi_uint16_array: esz = 2; break;
        case napi_int32_array: case napi_uint32_array: case napi_float32_array: esz = 4; break;
        case napi_float64_array: case napi_bigint64_array: case napi_biguint64_array: esz = 8; break;
        default: esz = 1; break;
      }
      w.u8(T_TYPEDARRAY); w.u8(static_cast<uint8_t>(ttype));
      w.u32(static_cast<uint32_t>(tlen)); w.u32(static_cast<uint32_t>(tlen * esz));
      w.bytes(data, tlen * esz);
      return true;
    }

    if (napi_is_arraybuffer(env, val, &flag) == napi_ok && flag) {
      void* data = nullptr; size_t blen = 0;
      napi_get_arraybuffer_info(env, val, &data, &blen);
      w.u8(T_ARRAYBUFFER); w.u32(static_cast<uint32_t>(blen)); w.bytes(data, blen); return true;
    }

    if (is_instance_of_ref(val, refs.regexp_ctor)) {
      napi_value src_v, flg_v; std::string src, flg;
      if (napi_get_named_property(env, val, "source", &src_v) == napi_ok &&
          napi_get_named_property(env, val, "flags", &flg_v) == napi_ok &&
          read_napi_utf8(env, src_v, src) && read_napi_utf8(env, flg_v, flg)) {
        w.u8(T_REGEXP); w.str(src); w.str(flg); return true;
      }
      return false;
    }

    napi_value btype_val;
    if (get_named_prop_if_defined(env, val, "_bsontype", btype_val)) {
      napi_valuetype bt;
      if (napi_typeof(env, btype_val, &bt) == napi_ok && bt == napi_string) {
        std::string btype;
        if (read_napi_utf8(env, btype_val, btype)) return encode_bson_value(val, btype, w, stack);
      }
      return false;
    }

    if (napi_is_array(env, val, &flag) == napi_ok && flag) {
      uint32_t arr_len = 0;
      napi_get_array_length(env, val, &arr_len);
      w.u8(T_ARRAY); w.u32(arr_len);
      stack.push_back(val);
      for (uint32_t i = 0; i < arr_len; ++i) {
        napi_value elem;
        if (napi_get_element(env, val, i, &elem) != napi_ok || !encode_value(elem, w, stack)) {
          stack.pop_back(); return false;
        }
      }
      stack.pop_back();
      return true;
    }

    if (is_instance_of_ref(val, refs.map_ctor) && refs.helper_map_entries) {
      napi_value helper, global, entries;
      napi_get_reference_value(env, refs.helper_map_entries, &helper);
      napi_get_global(env, &global);
      if (napi_call_function(env, global, helper, 1, &val, &entries) != napi_ok) return false;
      uint32_t mlen = 0; napi_get_array_length(env, entries, &mlen);
      w.u8(T_MAP); w.u32(mlen);
      stack.push_back(val);
      for (uint32_t i = 0; i < mlen; ++i) {
        napi_value pair, mk, mv;
        napi_get_element(env, entries, i, &pair);
        napi_get_element(env, pair, 0, &mk);
        napi_get_element(env, pair, 1, &mv);
        if (!encode_value(mk, w, stack) || !encode_value(mv, w, stack)) { stack.pop_back(); return false; }
      }
      stack.pop_back();
      return true;
    }

    if (is_instance_of_ref(val, refs.set_ctor) && refs.helper_set_values) {
      napi_value helper, global, values;
      napi_get_reference_value(env, refs.helper_set_values, &helper);
      napi_get_global(env, &global);
      if (napi_call_function(env, global, helper, 1, &val, &values) != napi_ok) return false;
      uint32_t slen = 0; napi_get_array_length(env, values, &slen);
      w.u8(T_SET); w.u32(slen);
      stack.push_back(val);
      for (uint32_t i = 0; i < slen; ++i) {
        napi_value sv;
        napi_get_element(env, values, i, &sv);
        if (!encode_value(sv, w, stack)) { stack.pop_back(); return false; }
      }
      stack.pop_back();
      return true;
    }

    napi_value proto;
    bool is_null_proto = false;
    if (napi_get_prototype(env, val, &proto) == napi_ok) {
      napi_valuetype pt;
      if (napi_typeof(env, proto, &pt) == napi_ok && pt == napi_null) {
        is_null_proto = true;
      } else if (refs.object_proto) {
        napi_value op; bool is_plain = false;
        if (napi_get_reference_value(env, refs.object_proto, &op) == napi_ok &&
            napi_strict_equals(env, proto, op, &is_plain) == napi_ok && !is_plain) {
          return false;
        }
      }
    }

    napi_value keys_arr;
    if (napi_get_all_property_names(
            env, val, napi_key_own_only,
            static_cast<napi_key_filter>(napi_key_enumerable | napi_key_skip_symbols),
            napi_key_numbers_to_strings, &keys_arr) != napi_ok) {
      return false;
    }
    uint32_t kcount = 0;
    napi_get_array_length(env, keys_arr, &kcount);

    w.u8(T_OBJECT); w.u8(is_null_proto ? 1 : 0); w.u32(kcount);
    stack.push_back(val);
    for (uint32_t i = 0; i < kcount; ++i) {
      napi_value kv, pv;
      napi_get_element(env, keys_arr, i, &kv);
      std::string ks;
      if (!read_napi_utf8(env, kv, ks) || napi_get_property(env, val, kv, &pv) != napi_ok) {
        stack.pop_back(); return false;
      }
      w.str(ks);
      if (!encode_value(pv, w, stack)) { stack.pop_back(); return false; }
    }
    stack.pop_back();
    return true;
  }

  bool encode_bson_value(napi_value val, const std::string& btype, ByteWriter& w,
                         std::vector<napi_value>& stack) {
    if (btype == "ObjectId") {
      napi_value id_val;
      if (napi_get_named_property(env, val, "id", &id_val) == napi_ok) {
        bool is_ta = false;
        if (napi_is_typedarray(env, id_val, &is_ta) == napi_ok && is_ta) {
          napi_typedarray_type tt; size_t len = 0; void* data = nullptr;
          napi_get_typedarray_info(env, id_val, &tt, &len, &data, nullptr, nullptr);
          if (len == 12 && data) { w.u8(T_BSON_OBJECTID); w.bytes(data, 12); return true; }
        }
      }
    } else if (btype == "Long") {
      napi_value low_v, high_v, uns_v; int32_t low = 0, high = 0; bool uns = false;
      if (napi_get_named_property(env, val, "low", &low_v) == napi_ok &&
          napi_get_named_property(env, val, "high", &high_v) == napi_ok &&
          napi_get_named_property(env, val, "unsigned", &uns_v) == napi_ok) {
        napi_get_value_int32(env, low_v, &low);
        napi_get_value_int32(env, high_v, &high);
        napi_get_value_bool(env, uns_v, &uns);
        w.u8(T_BSON_LONG); w.i32(low); w.i32(high); w.u8(uns ? 1 : 0); return true;
      }
    } else if (btype == "Decimal128") {
      napi_value bytes_v;
      if (napi_get_named_property(env, val, "bytes", &bytes_v) == napi_ok) {
        bool is_ta = false;
        if (napi_is_typedarray(env, bytes_v, &is_ta) == napi_ok && is_ta) {
          napi_typedarray_type tt; size_t len = 0; void* data = nullptr;
          napi_get_typedarray_info(env, bytes_v, &tt, &len, &data, nullptr, nullptr);
          if (len == 16 && data) { w.u8(T_BSON_DECIMAL128); w.bytes(data, 16); return true; }
        }
      }
    } else if (btype == "Binary") {
      napi_value buf_v, sub_v, pos_v; int32_t sub = 0, pos = 0;
      if (napi_get_named_property(env, val, "buffer", &buf_v) == napi_ok &&
          napi_get_named_property(env, val, "sub_type", &sub_v) == napi_ok &&
          napi_get_named_property(env, val, "position", &pos_v) == napi_ok) {
        napi_get_value_int32(env, sub_v, &sub);
        napi_get_value_int32(env, pos_v, &pos);
        bool is_ta = false;
        if (napi_is_typedarray(env, buf_v, &is_ta) == napi_ok && is_ta) {
          napi_typedarray_type tt; size_t len = 0; void* data = nullptr;
          napi_get_typedarray_info(env, buf_v, &tt, &len, &data, nullptr, nullptr);
          size_t actual = (pos >= 0 && static_cast<size_t>(pos) <= len) ? static_cast<size_t>(pos) : len;
          if (sub == 4 && actual == 16 && is_instance_of_ref(val, refs.bson_UUID)) {
            w.u8(T_BSON_UUID); w.bytes(data, 16); return true;
          }
          w.u8(T_BSON_BINARY); w.u8(static_cast<uint8_t>(sub));
          w.u32(static_cast<uint32_t>(actual)); w.bytes(data, actual); return true;
        }
      }
    } else if (btype == "Timestamp") {
      napi_value low_v, high_v; int32_t low = 0, high = 0;
      if (napi_get_named_property(env, val, "low", &low_v) == napi_ok &&
          napi_get_named_property(env, val, "high", &high_v) == napi_ok) {
        napi_get_value_int32(env, low_v, &low); napi_get_value_int32(env, high_v, &high);
        w.u8(T_BSON_TIMESTAMP); w.i32(low); w.i32(high); return true;
      }
    } else if (btype == "UUID") {
      napi_value id_v;
      if (napi_get_named_property(env, val, "id", &id_v) == napi_ok) {
        bool is_ta = false;
        if (napi_is_typedarray(env, id_v, &is_ta) == napi_ok && is_ta) {
          napi_typedarray_type tt; size_t len = 0; void* data = nullptr;
          napi_get_typedarray_info(env, id_v, &tt, &len, &data, nullptr, nullptr);
          if (len == 16 && data) { w.u8(T_BSON_UUID); w.bytes(data, 16); return true; }
        }
      }
    } else if (btype == "Int32") {
      napi_value v; int32_t iv = 0;
      if (napi_get_named_property(env, val, "value", &v) == napi_ok && napi_get_value_int32(env, v, &iv) == napi_ok) {
        w.u8(T_BSON_INT32); w.i32(iv); return true;
      }
    } else if (btype == "Double") {
      napi_value v; double dv = 0.0;
      if (napi_get_named_property(env, val, "value", &v) == napi_ok && napi_get_value_double(env, v, &dv) == napi_ok) {
        w.u8(T_BSON_DOUBLE); w.f64(dv); return true;
      }
    } else if (btype == "BSONRegExp") {
      napi_value p_v, o_v; std::string p, o;
      if (napi_get_named_property(env, val, "pattern", &p_v) == napi_ok &&
          napi_get_named_property(env, val, "options", &o_v) == napi_ok &&
          read_napi_utf8(env, p_v, p) && read_napi_utf8(env, o_v, o)) {
        w.u8(T_BSON_REGEXP); w.str(p); w.str(o); return true;
      }
    } else if (btype == "MinKey") { w.u8(T_BSON_MINKEY); return true;
    } else if (btype == "MaxKey") { w.u8(T_BSON_MAXKEY); return true;
    } else if (btype == "Code") {
      napi_value c_v, s_v; std::string code;
      if (napi_get_named_property(env, val, "code", &c_v) == napi_ok && read_napi_utf8(env, c_v, code)) {
        w.u8(T_BSON_CODE); w.str(code);
        if (get_named_prop_if_defined(env, val, "scope", s_v)) {
          w.u8(1); stack.push_back(val); bool ok = encode_value(s_v, w, stack); stack.pop_back(); return ok;
        }
        w.u8(0); return true;
      }
    } else if (btype == "DBRef") {
      napi_value col_v, oid_v, db_v; std::string col;
      if (napi_get_named_property(env, val, "collection", &col_v) == napi_ok &&
          read_napi_utf8(env, col_v, col) &&
          napi_get_named_property(env, val, "oid", &oid_v) == napi_ok) {
        w.u8(T_BSON_DBREF); w.str(col); stack.push_back(val);
        if (!encode_value(oid_v, w, stack)) { stack.pop_back(); return false; }
        if (get_named_prop_if_defined(env, val, "db", db_v)) {
          w.u8(1); if (!encode_value(db_v, w, stack)) { stack.pop_back(); return false; }
        } else { w.u8(0); }
        stack.pop_back(); return true;
      }
    }
    return false;
  }

  // ── MCBIN Binary Decoder ─────────────────────────────────────────────────

  struct DecodeKeyCache {
    static constexpr size_t kCap = 24;
    std::string_view keys[kCap];
    napi_value vals[kCap];
    size_t count = 0;

    inline napi_value get_or_create(napi_env env, std::string_view ks, bool& ok) {
      for (size_t i = 0; i < count; ++i) {
        if (keys[i] == ks) { ok = true; return vals[i]; }
      }
      napi_value kv = nullptr;
      if (napi_create_string_utf8(env, ks.data(), ks.size(), &kv) != napi_ok) { ok = false; return nullptr; }
      if (count < kCap) { keys[count] = ks; vals[count] = kv; count++; }
      ok = true;
      return kv;
    }
  };

  bool construct_from_ref(napi_ref ctor_ref, size_t argc, const napi_value* argv,
                          napi_value& out) const {
    if (!ctor_ref) return false;
    napi_value ctor;
    if (napi_get_reference_value(env, ctor_ref, &ctor) != napi_ok || !ctor) return false;
    return napi_new_instance(env, ctor, argc, argv, &out) == napi_ok;
  }

  bool make_uint8_array(const uint8_t* src, size_t len, napi_value& out) const {
    void* dst = nullptr; napi_value ab;
    if (napi_create_arraybuffer(env, len, &dst, &ab) != napi_ok) return false;
    if (len > 0 && dst && src) std::memcpy(dst, src, len);
    return napi_create_typedarray(env, napi_uint8_array, len, ab, 0, &out) == napi_ok;
  }

  bool decode_value(ByteReader& r, napi_value& out, DecodeKeyCache& key_cache) const {
    uint8_t tag = 0;
    if (!r.u8(tag)) return false;

    switch (tag) {
      case T_NULL: return napi_get_null(env, &out) == napi_ok;
      case T_UNDEFINED: return napi_get_undefined(env, &out) == napi_ok;
      case T_FALSE: return napi_get_boolean(env, false, &out) == napi_ok;
      case T_TRUE: return napi_get_boolean(env, true, &out) == napi_ok;
      case T_INT32: { int32_t v = 0; return r.i32(v) && napi_create_int32(env, v, &out) == napi_ok; }
      case T_DOUBLE: { double d = 0.0; return r.f64(d) && napi_create_double(env, d, &out) == napi_ok; }
      case T_BIGINT: {
        uint8_t sign = 0; uint32_t wc = 0;
        if (!r.u8(sign) || !r.u32(wc)) return false;
        const uint8_t* raw = nullptr;
        if (!r.bytes(static_cast<size_t>(wc) * sizeof(uint64_t), raw)) return false;
        std::vector<uint64_t> words(wc);
        if (wc > 0) std::memcpy(words.data(), raw, wc * sizeof(uint64_t));
        return napi_create_bigint_words(env, sign, wc, words.data(), &out) == napi_ok;
      }
      case T_STRING: {
        std::string_view sv;
        return r.str(sv) && napi_create_string_utf8(env, sv.data(), sv.size(), &out) == napi_ok;
      }
      case T_DATE: { double ms = 0.0; return r.f64(ms) && napi_create_date(env, ms, &out) == napi_ok; }
      case T_BUFFER: {
        uint32_t len = 0; const uint8_t* ptr = nullptr;
        return r.u32(len) && r.bytes(len, ptr) && napi_create_buffer_copy(env, len, ptr, nullptr, &out) == napi_ok;
      }
      case T_TYPEDARRAY: {
        uint8_t tt = 0; uint32_t tlen = 0, blen = 0; const uint8_t* ptr = nullptr;
        if (!r.u8(tt) || !r.u32(tlen) || !r.u32(blen) || !r.bytes(blen, ptr)) return false;
        void* dst = nullptr; napi_value ab;
        if (napi_create_arraybuffer(env, blen, &dst, &ab) != napi_ok) return false;
        if (blen > 0 && dst && ptr) std::memcpy(dst, ptr, blen);
        return napi_create_typedarray(env, static_cast<napi_typedarray_type>(tt), tlen, ab, 0, &out) == napi_ok;
      }
      case T_ARRAYBUFFER: {
        uint32_t blen = 0; const uint8_t* ptr = nullptr; void* dst = nullptr;
        if (!r.u32(blen) || !r.bytes(blen, ptr) || napi_create_arraybuffer(env, blen, &dst, &out) != napi_ok) return false;
        if (blen > 0 && dst && ptr) std::memcpy(dst, ptr, blen);
        return true;
      }
      case T_REGEXP: {
        std::string_view src, flg;
        if (!r.str(src) || !r.str(flg)) return false;
        napi_value args[2];
        if (napi_create_string_utf8(env, src.data(), src.size(), &args[0]) != napi_ok ||
            napi_create_string_utf8(env, flg.data(), flg.size(), &args[1]) != napi_ok) return false;
        return construct_from_ref(refs.regexp_ctor, 2, args, out);
      }
      case T_ARRAY: {
        uint32_t len = 0;
        if (!r.u32(len) || napi_create_array_with_length(env, len, &out) != napi_ok) return false;
        for (uint32_t i = 0; i < len; ++i) {
          napi_value elem;
          if (!decode_value(r, elem, key_cache) || napi_set_element(env, out, i, elem) != napi_ok) return false;
        }
        return true;
      }
      case T_OBJECT: {
        uint8_t is_null_proto = 0; uint32_t count = 0;
        if (!r.u8(is_null_proto) || !r.u32(count)) return false;
        if (is_null_proto && refs.helper_obj_create_null) {
          napi_value helper, global;
          napi_get_reference_value(env, refs.helper_obj_create_null, &helper);
          napi_get_global(env, &global);
          if (napi_call_function(env, global, helper, 0, nullptr, &out) != napi_ok) return false;
        } else if (napi_create_object(env, &out) != napi_ok) {
          return false;
        }
        for (uint32_t i = 0; i < count; ++i) {
          std::string_view ks; napi_value pv;
          if (!r.str(ks) || !decode_value(r, pv, key_cache)) return false;
          if (ks == "__proto__") {
            napi_property_descriptor desc = {
                "__proto__", nullptr, nullptr, nullptr, nullptr, pv, napi_default_jsproperty, nullptr};
            if (napi_define_properties(env, out, 1, &desc) != napi_ok) return false;
          } else {
            bool ok = false;
            napi_value kv = key_cache.get_or_create(env, ks, ok);
            if (!ok || napi_set_property(env, out, kv, pv) != napi_ok) return false;
          }
        }
        return true;
      }
      case T_MAP: {
        uint32_t count = 0; if (!r.u32(count)) return false;
        napi_value entries;
        if (napi_create_array_with_length(env, count, &entries) != napi_ok) return false;
        for (uint32_t i = 0; i < count; ++i) {
          napi_value pair, mk, mv;
          if (!decode_value(r, mk, key_cache) || !decode_value(r, mv, key_cache) ||
              napi_create_array_with_length(env, 2, &pair) != napi_ok) return false;
          napi_set_element(env, pair, 0, mk);
          napi_set_element(env, pair, 1, mv);
          napi_set_element(env, entries, i, pair);
        }
        return construct_from_ref(refs.map_ctor, 1, &entries, out);
      }
      case T_SET: {
        uint32_t count = 0; if (!r.u32(count)) return false;
        napi_value values;
        if (napi_create_array_with_length(env, count, &values) != napi_ok) return false;
        for (uint32_t i = 0; i < count; ++i) {
          napi_value sv;
          if (!decode_value(r, sv, key_cache)) return false;
          napi_set_element(env, values, i, sv);
        }
        return construct_from_ref(refs.set_ctor, 1, &values, out);
      }
      case T_BSON_OBJECTID: {
        const uint8_t* ptr = nullptr; napi_value u8;
        return r.bytes(12, ptr) && make_uint8_array(ptr, 12, u8) && construct_from_ref(refs.bson_ObjectId, 1, &u8, out);
      }
      case T_BSON_LONG: {
        int32_t low = 0, high = 0; uint8_t uns = 0;
        if (!r.i32(low) || !r.i32(high) || !r.u8(uns)) return false;
        napi_value args[3];
        napi_create_int32(env, low, &args[0]);
        napi_create_int32(env, high, &args[1]);
        napi_get_boolean(env, uns != 0, &args[2]);
        return construct_from_ref(refs.bson_Long, 3, args, out);
      }
      case T_BSON_DECIMAL128: {
        const uint8_t* ptr = nullptr; napi_value u8;
        return r.bytes(16, ptr) && make_uint8_array(ptr, 16, u8) && construct_from_ref(refs.bson_Decimal128, 1, &u8, out);
      }
      case T_BSON_BINARY: {
        uint8_t sub = 0; uint32_t len = 0; const uint8_t* ptr = nullptr;
        if (!r.u8(sub) || !r.u32(len) || !r.bytes(len, ptr)) return false;
        napi_value args[2];
        if (!make_uint8_array(ptr, len, args[0])) return false;
        napi_create_int32(env, sub, &args[1]);
        return construct_from_ref(refs.bson_Binary, 2, args, out);
      }
      case T_BSON_TIMESTAMP: {
        int32_t low = 0, high = 0;
        if (!r.i32(low) || !r.i32(high)) return false;
        napi_value obj, iv, tv;
        if (napi_create_object(env, &obj) != napi_ok) return false;
        napi_create_int32(env, low, &iv);
        napi_create_int32(env, high, &tv);
        napi_set_named_property(env, obj, "i", iv);
        napi_set_named_property(env, obj, "t", tv);
        return construct_from_ref(refs.bson_Timestamp, 1, &obj, out);
      }
      case T_BSON_UUID: {
        const uint8_t* ptr = nullptr; napi_value u8;
        return r.bytes(16, ptr) && make_uint8_array(ptr, 16, u8) && construct_from_ref(refs.bson_UUID, 1, &u8, out);
      }
      case T_BSON_INT32: {
        int32_t v = 0; napi_value arg;
        return r.i32(v) && napi_create_int32(env, v, &arg) == napi_ok && construct_from_ref(refs.bson_Int32, 1, &arg, out);
      }
      case T_BSON_DOUBLE: {
        double v = 0.0; napi_value arg;
        return r.f64(v) && napi_create_double(env, v, &arg) == napi_ok && construct_from_ref(refs.bson_Double, 1, &arg, out);
      }
      case T_BSON_REGEXP: {
        std::string_view p, o;
        if (!r.str(p) || !r.str(o)) return false;
        napi_value args[2];
        napi_create_string_utf8(env, p.data(), p.size(), &args[0]);
        napi_create_string_utf8(env, o.data(), o.size(), &args[1]);
        return construct_from_ref(refs.bson_BSONRegExp, 2, args, out);
      }
      case T_BSON_MINKEY: return construct_from_ref(refs.bson_MinKey, 0, nullptr, out);
      case T_BSON_MAXKEY: return construct_from_ref(refs.bson_MaxKey, 0, nullptr, out);
      case T_BSON_CODE: {
        std::string_view code; uint8_t has_scope = 0;
        if (!r.str(code) || !r.u8(has_scope)) return false;
        napi_value args[2];
        napi_create_string_utf8(env, code.data(), code.size(), &args[0]);
        if (has_scope) {
          if (!decode_value(r, args[1], key_cache)) return false;
          return construct_from_ref(refs.bson_Code, 2, args, out);
        }
        return construct_from_ref(refs.bson_Code, 1, args, out);
      }
      case T_BSON_DBREF: {
        std::string_view col; napi_value oid, db; uint8_t has_db = 0;
        if (!r.str(col) || !decode_value(r, oid, key_cache) || !r.u8(has_db)) return false;
        napi_value args[3];
        napi_create_string_utf8(env, col.data(), col.size(), &args[0]);
        args[1] = oid;
        if (has_db) {
          if (!decode_value(r, db, key_cache)) return false;
          args[2] = db;
          return construct_from_ref(refs.bson_DBRef, 3, args, out);
        }
        return construct_from_ref(refs.bson_DBRef, 2, args, out);
      }
      default: return false;
    }
  }

  // ── Core Get / Set across RAM, Disk, and Hybrid ──────────────────────────

  napi_value miss_sentinel() const {
    if (refs.kCacheMiss) {
      napi_value v;
      if (napi_get_reference_value(env, refs.kCacheMiss, &v) == napi_ok) return v;
    }
    napi_value u;
    napi_get_undefined(env, &u);
    return u;
  }

  napi_value decode_payload_to_js(uint8_t codec, const uint8_t* stored_ptr, size_t stored_len,
                                  uint32_t raw_len) {
    std::vector<uint8_t> decompressed;
    const uint8_t* raw_ptr = stored_ptr;
    size_t actual_raw_len = stored_len;

    if (codec != COMP_NONE) {
      if (!decompress_payload(codec, stored_ptr, stored_len, raw_len, decompressed)) {
        return nullptr;
      }
      raw_ptr = decompressed.data();
      actual_raw_len = decompressed.size();
    }

    ByteReader reader(raw_ptr, actual_raw_len);
    DecodeKeyCache key_cache;
    napi_value decoded = nullptr;
    if (!decode_value(reader, decoded, key_cache)) return nullptr;
    return decoded;
  }

  napi_value get_by_key128(const Key128& k, bool clone) {
    int64_t tnow = now_ms();

    // 1. RAM lookup
    if (auto it = map.find(k); it != map.end()) {
      if (tnow > it->second.expires_at_ms) {
        remove_ram_entry(it, EvictCause::TTL);
        return miss_sentinel();
      }
      lru.splice(lru.begin(), lru, it->second.lru_it);

      if (!clone && it->second.fast_ref) {
        napi_value cached_val;
        if (napi_get_reference_value(env, it->second.fast_ref, &cached_val) == napi_ok && cached_val) {
          return cached_val;
        }
      }

      napi_value decoded = decode_payload_to_js(
          it->second.codec, it->second.payload.data(), it->second.payload.size(), it->second.raw_len);
      if (!decoded) return miss_sentinel();

      if (!clone && !it->second.fast_ref) {
        napi_create_reference(env, decoded, 1, &it->second.fast_ref);
      }
      return decoded;
    }

    // 2. Disk lookup (disk / hybrid mode)
    if (storage != STORAGE_MEMORY) {
      auto dit = disk_map.find(k);
      if (dit == disk_map.end()) return miss_sentinel();

      if (tnow > dit->second.expires_at_ms) {
        remove_disk_entry(dit, EvictCause::TTL);
        return miss_sentinel();
      }

      auto sit = segments.find(dit->second.seg_id);
      if (sit == segments.end()) {
        remove_disk_entry(dit, EvictCause::NONE);
        return miss_sentinel();
      }

      std::vector<uint8_t> stored(dit->second.stored_len);
      if (dit->second.stored_len > 0 &&
          !fd_pread_all(sit->second.fd, stored.data(), dit->second.stored_len, dit->second.offset)) {
        remove_disk_entry(dit, EvictCause::NONE);
        return miss_sentinel();
      }

      disk_lru.splice(disk_lru.begin(), disk_lru, dit->second.lru_it);

      napi_value decoded = decode_payload_to_js(
          dit->second.codec, stored.data(), stored.size(), dit->second.raw_len);
      if (!decoded) return miss_sentinel();

      // In hybrid mode, promote warm disk hit back into RAM (may spill coldest RAM entry to disk)
      if (storage == STORAGE_HYBRID &&
          stored.size() + kEntryOverheadBytes <= max_memory_bytes) {
        uint8_t codec = dit->second.codec;
        uint32_t raw_len = dit->second.raw_len;
        int64_t exp = dit->second.expires_at_ms;
        std::string coll = dit->second.collection;
        std::string db = dit->second.db;
        bool has_pk = dit->second.has_point_key;
        Key128 pk = dit->second.point_key;
        remove_disk_entry(dit, EvictCause::NONE);
        put_encoded_to_ram(k, std::move(stored), codec, raw_len, exp, coll, db,
                           clone ? nullptr : decoded, has_pk, pk);
      }

      return decoded;
    }

    return miss_sentinel();
  }

  void put_encoded_to_ram(const Key128& k, std::vector<uint8_t>&& stored_bytes, uint8_t codec,
                          uint32_t raw_len, int64_t expires_at_ms,
                          const std::string& coll_key, const std::string& db,
                          napi_value fast_ref_val,
                          bool has_point_key = false, const Key128& point_key = {}) {
    if (auto existing = map.find(k); existing != map.end()) {
      remove_ram_entry(existing, EvictCause::NONE);
    }

    size_t entry_size = stored_bytes.size() + kEntryOverheadBytes;
    CacheEntry entry;
    entry.key = k;
    entry.collection = coll_key;
    entry.db = db;
    entry.has_point_key = has_point_key;
    entry.point_key = point_key;
    entry.payload = std::move(stored_bytes);
    entry.raw_len = raw_len;
    entry.codec = codec;
    entry.expires_at_ms = expires_at_ms;
    entry.size_bytes = entry_size;

    if (fast_ref_val) {
      napi_create_reference(env, fast_ref_val, 1, &entry.fast_ref);
    }

    lru.push_front(k);
    entry.lru_it = lru.begin();

    estimated_bytes += entry.size_bytes;
    map.emplace(k, std::move(entry));

    if (has_point_key) {
      by_point[point_key].insert(k);
      if (!coll_key.empty()) {
        points_by_collection[coll_key].insert(point_key);
        if (!db.empty()) colls_by_db[db].insert(coll_key);
      }
    } else if (!coll_key.empty()) {
      by_collection[coll_key].insert(k);
      if (!db.empty()) colls_by_db[db].insert(coll_key);
    }

    enforce_ram_limits();
  }

  bool set_by_key128(const Key128& k, napi_value val, int64_t ttl_ms,
                     const std::string& coll_key, const std::string& db, bool clone,
                     bool has_point_key = false, const Key128& point_key = {}) {
    if (ttl_ms <= 0) return false;

    ByteWriter writer;
    std::vector<napi_value> stack;
    stack.reserve(16);
    if (!encode_value(val, writer, stack)) return false;

    std::vector<uint8_t> stored;
    uint8_t codec = COMP_NONE;
    uint32_t raw_len = 0;
    compress_payload(writer.buf, stored, codec, raw_len);

    int64_t exp = now_ms() + ttl_ms;

    if (storage == STORAGE_DISK) {
      // Remove any stale copy in RAM just in case
      if (auto rit = map.find(k); rit != map.end()) remove_ram_entry(rit, EvictCause::NONE);
      return disk_put_raw(k, stored, codec, raw_len, exp, coll_key, db, has_point_key, point_key);
    }

    size_t entry_size = stored.size() + kEntryOverheadBytes;
    if (entry_size > max_memory_bytes) {
      if (storage == STORAGE_HYBRID && stored.size() <= max_disk_bytes) {
        if (auto rit = map.find(k); rit != map.end()) remove_ram_entry(rit, EvictCause::NONE);
        return disk_put_raw(k, stored, codec, raw_len, exp, coll_key, db, has_point_key, point_key);
      }
      return false;  // Oversize guard: never wipe cache
    }

    // Remove older disk copy if key is refreshed in RAM
    if (storage == STORAGE_HYBRID) {
      if (auto dit = disk_map.find(k); dit != disk_map.end()) remove_disk_entry(dit, EvictCause::NONE);
    }

    put_encoded_to_ram(k, std::move(stored), codec, raw_len, exp, coll_key, db,
                       clone ? nullptr : val, has_point_key, point_key);
    return true;
  }
};

// ── Cleanup hook & Destructor ────────────────────────────────────────────────

static void env_cleanup_cb(void* arg) {
  auto* engine = static_cast<CacheEngine*>(arg);
  if (engine) {
    engine->env_cleaning_up = true;
    engine->release_all_refs();
    engine->close_all_disk_segments(true);
  }
}

static void engine_finalize_cb(napi_env env, void* data, void* /*hint*/) {
  auto* engine = static_cast<CacheEngine*>(data);
  if (engine) {
    napi_remove_env_cleanup_hook(env, env_cleanup_cb, engine);
    delete engine;
  }
}

static CacheEngine* unwrap_engine(napi_env env, napi_callback_info info, size_t argc_expected,
                                  napi_value* argv) {
  napi_value this_val;
  size_t argc = argc_expected;
  if (napi_get_cb_info(env, info, &argc, argv, &this_val, nullptr) != napi_ok) return nullptr;
  void* ptr = nullptr;
  if (napi_unwrap(env, this_val, &ptr) != napi_ok || !ptr) return nullptr;
  return static_cast<CacheEngine*>(ptr);
}

// ── N-API Methods ────────────────────────────────────────────────────────────

static napi_value CreateEngine(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  int64_t max_memory_bytes = 128LL * 1024 * 1024;
  CompressionMode comp = COMP_NONE;
  int64_t comp_min_bytes = 512;
  int32_t comp_level = 1;
  StorageMode stor = STORAGE_MEMORY;
  std::string disk_dir;
  bool owns_dir = false;
  int64_t max_disk_bytes = 1024LL * 1024 * 1024;

  if (argc >= 1) {
    napi_valuetype t = napi_undefined;
    napi_typeof(env, argv[0], &t);
    if (t == napi_number) {
      napi_get_value_int64(env, argv[0], &max_memory_bytes);
    } else if (t == napi_object) {
      napi_value v;
      if (get_named_prop_if_defined(env, argv[0], "maxMemoryBytes", v)) {
        napi_get_value_int64(env, v, &max_memory_bytes);
      }
      if (get_named_prop_if_defined(env, argv[0], "compression", v)) {
        std::string cs;
        if (read_napi_utf8(env, v, cs)) {
          if (cs == "lz4") comp = COMP_LZ4;
          else if (cs == "zstd") comp = COMP_ZSTD;
          else comp = COMP_NONE;
        }
      }
      if (get_named_prop_if_defined(env, argv[0], "compressMinBytes", v)) {
        napi_get_value_int64(env, v, &comp_min_bytes);
        if (comp_min_bytes < 0) comp_min_bytes = 0;
      }
      if (get_named_prop_if_defined(env, argv[0], "compressionLevel", v)) {
        napi_get_value_int32(env, v, &comp_level);
      }
      if (get_named_prop_if_defined(env, argv[0], "storage", v)) {
        std::string ss;
        if (read_napi_utf8(env, v, ss)) {
          if (ss == "disk") stor = STORAGE_DISK;
          else if (ss == "hybrid") stor = STORAGE_HYBRID;
          else stor = STORAGE_MEMORY;
        }
      }
      if (get_named_prop_if_defined(env, argv[0], "diskPath", v)) {
        napi_valuetype dt = napi_undefined;
        napi_typeof(env, v, &dt);
        if (dt == napi_string) read_napi_utf8(env, v, disk_dir);
      }
      if (get_named_prop_if_defined(env, argv[0], "ownsDiskDir", v)) {
        napi_get_value_bool(env, v, &owns_dir);
      }
      if (get_named_prop_if_defined(env, argv[0], "maxDiskBytes", v)) {
        napi_get_value_int64(env, v, &max_disk_bytes);
      }
    }
  }

  if (stor != STORAGE_DISK && max_memory_bytes <= 0) max_memory_bytes = 1024;
  if (max_memory_bytes < 0) max_memory_bytes = 0;
  if (max_disk_bytes <= 0) max_disk_bytes = 1024 * 1024;

  auto* engine = new CacheEngine(
      env,
      static_cast<size_t>(max_memory_bytes),
      comp,
      static_cast<size_t>(comp_min_bytes),
      comp_level,
      stor,
      std::move(disk_dir),
      owns_dir,
      static_cast<uint64_t>(max_disk_bytes));

  napi_value obj;
  napi_create_object(env, &obj);
  napi_wrap(env, obj, engine, engine_finalize_cb, nullptr, nullptr);
  napi_add_env_cleanup_hook(env, env_cleanup_cb, engine);
  return obj;
}

static void bind_ref_from_prop(napi_env env, napi_value src, const char* name, napi_ref& dst) {
  napi_value v;
  if (get_named_prop_if_defined(env, src, name, v)) {
    napi_create_reference(env, v, 1, &dst);
  }
}

static napi_value EngineRegisterRefs(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  auto* engine = unwrap_engine(env, info, 2, argv);
  if (!engine) return nullptr;

  bind_ref_from_prop(env, argv[0], "missSentinel", engine->refs.kCacheMiss);
  bind_ref_from_prop(env, argv[0], "Map", engine->refs.map_ctor);
  bind_ref_from_prop(env, argv[0], "Set", engine->refs.set_ctor);
  bind_ref_from_prop(env, argv[0], "RegExp", engine->refs.regexp_ctor);
  bind_ref_from_prop(env, argv[0], "Buffer", engine->refs.buffer_ctor);
  bind_ref_from_prop(env, argv[0], "ObjectProto", engine->refs.object_proto);
  bind_ref_from_prop(env, argv[0], "mapEntries", engine->refs.helper_map_entries);
  bind_ref_from_prop(env, argv[0], "setValues", engine->refs.helper_set_values);
  bind_ref_from_prop(env, argv[0], "objectCreateNull", engine->refs.helper_obj_create_null);

  bind_ref_from_prop(env, argv[1], "ObjectId", engine->refs.bson_ObjectId);
  bind_ref_from_prop(env, argv[1], "Long", engine->refs.bson_Long);
  bind_ref_from_prop(env, argv[1], "Decimal128", engine->refs.bson_Decimal128);
  bind_ref_from_prop(env, argv[1], "Binary", engine->refs.bson_Binary);
  bind_ref_from_prop(env, argv[1], "Timestamp", engine->refs.bson_Timestamp);
  bind_ref_from_prop(env, argv[1], "BSONRegExp", engine->refs.bson_BSONRegExp);
  bind_ref_from_prop(env, argv[1], "Int32", engine->refs.bson_Int32);
  bind_ref_from_prop(env, argv[1], "Double", engine->refs.bson_Double);
  bind_ref_from_prop(env, argv[1], "MinKey", engine->refs.bson_MinKey);
  bind_ref_from_prop(env, argv[1], "MaxKey", engine->refs.bson_MaxKey);
  bind_ref_from_prop(env, argv[1], "UUID", engine->refs.bson_UUID);
  bind_ref_from_prop(env, argv[1], "Code", engine->refs.bson_Code);
  bind_ref_from_prop(env, argv[1], "DBRef", engine->refs.bson_DBRef);

  napi_value undef;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value EngineHashQuery(napi_env env, napi_callback_info info) {
  napi_value argv[6];
  auto* engine = unwrap_engine(env, info, 6, argv);
  if (!engine) return nullptr;
  std::string db, coll, op;
  read_napi_utf8(env, argv[0], db);
  read_napi_utf8(env, argv[1], coll);
  read_napi_utf8(env, argv[2], op);

  Key128 k;
  if (!engine->build_query_key(db, coll, op, argv[3], argv[4], argv[5], k)) {
    napi_value nullv; napi_get_null(env, &nullv); return nullv;
  }
  std::string hex = key128_to_hex(k);
  napi_value out;
  napi_create_string_utf8(env, hex.data(), hex.size(), &out);
  return out;
}

static napi_value EngineGetQuery(napi_env env, napi_callback_info info) {
  napi_value argv[7];
  auto* engine = unwrap_engine(env, info, 7, argv);
  if (!engine) return nullptr;
  std::string db, coll, op;
  read_napi_utf8(env, argv[0], db);
  read_napi_utf8(env, argv[1], coll);
  read_napi_utf8(env, argv[2], op);
  bool clone = true;
  napi_get_value_bool(env, argv[6], &clone);

  Key128 k;
  if (!engine->build_query_key(db, coll, op, argv[3], argv[4], argv[5], k)) {
    return engine->miss_sentinel();
  }
  return engine->get_by_key128(k, clone);
}

static napi_value EngineSetQuery(napi_env env, napi_callback_info info) {
  napi_value argv[9];
  auto* engine = unwrap_engine(env, info, 9, argv);
  if (!engine) return nullptr;
  std::string db, coll, op;
  read_napi_utf8(env, argv[0], db);
  read_napi_utf8(env, argv[1], coll);
  read_napi_utf8(env, argv[2], op);
  double ttl_d = 0;
  napi_get_value_double(env, argv[7], &ttl_d);
  bool clone = true;
  napi_get_value_bool(env, argv[8], &clone);

  bool ok = false;
  if (std::isfinite(ttl_d) && ttl_d > 0) {
    Key128 k;
    if (engine->build_query_key(db, coll, op, argv[3], argv[4], argv[5], k)) {
      std::string coll_key = db + "." + coll;
      bool has_pk = false;
      Key128 pk{};
      if (op == "findOne" && !engine->has_disqualifying_point_option(argv[4])) {
        has_pk = engine->try_extract_point_key(coll_key, argv[3], true, false, pk);
      }
      ok = engine->set_by_key128(k, argv[6], static_cast<int64_t>(ttl_d), coll_key, db, clone, has_pk, pk);
    }
  }
  napi_value res; napi_get_boolean(env, ok, &res); return res;
}

static napi_value EngineGet(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  auto* engine = unwrap_engine(env, info, 2, argv);
  if (!engine) return nullptr;
  std::string key;
  read_napi_utf8(env, argv[0], key);
  bool clone = true;
  napi_get_value_bool(env, argv[1], &clone);
  return engine->get_by_key128(hash_string_key(key), clone);
}

static napi_value EngineSet(napi_env env, napi_callback_info info) {
  napi_value argv[5];
  auto* engine = unwrap_engine(env, info, 5, argv);
  if (!engine) return nullptr;
  std::string key, coll_key;
  read_napi_utf8(env, argv[0], key);
  double ttl_d = 0;
  napi_get_value_double(env, argv[2], &ttl_d);
  napi_valuetype ct = napi_undefined;
  napi_typeof(env, argv[3], &ct);
  if (ct == napi_string) read_napi_utf8(env, argv[3], coll_key);
  bool clone = true;
  napi_get_value_bool(env, argv[4], &clone);

  std::string db;
  if (auto dot = coll_key.find('.'); dot != std::string::npos) db = coll_key.substr(0, dot);

  bool ok = false;
  if (std::isfinite(ttl_d) && ttl_d > 0) {
    ok = engine->set_by_key128(hash_string_key(key), argv[1], static_cast<int64_t>(ttl_d), coll_key, db, clone);
  }
  napi_value res; napi_get_boolean(env, ok, &res); return res;
}

static napi_value EngineEvictCollection(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  auto* engine = unwrap_engine(env, info, 1, argv);
  if (!engine) return nullptr;
  std::string coll_key;
  read_napi_utf8(env, argv[0], coll_key);
  size_t n = engine->evict_collection(coll_key, CacheEngine::EvictCause::WRITE);
  napi_value res; napi_create_uint32(env, static_cast<uint32_t>(n), &res); return res;
}

static napi_value EngineEvictDatabase(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  auto* engine = unwrap_engine(env, info, 1, argv);
  if (!engine) return nullptr;
  std::string db;
  read_napi_utf8(env, argv[0], db);
  size_t n = engine->evict_database(db, CacheEngine::EvictCause::WRITE);
  napi_value res; napi_create_uint32(env, static_cast<uint32_t>(n), &res); return res;
}

static napi_value EngineEvictKey(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  auto* engine = unwrap_engine(env, info, 1, argv);
  if (!engine) return nullptr;
  std::string key;
  read_napi_utf8(env, argv[0], key);
  bool removed = engine->evict_key(hash_string_key(key), CacheEngine::EvictCause::WRITE);
  napi_value res; napi_get_boolean(env, removed, &res); return res;
}

static napi_value EngineClear(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  auto* engine = unwrap_engine(env, info, 1, argv);
  if (!engine) return nullptr;
  bool bump_gen = true;
  napi_valuetype t;
  if (napi_typeof(env, argv[0], &t) == napi_ok && t == napi_boolean) {
    napi_get_value_bool(env, argv[0], &bump_gen);
  }
  engine->clear(bump_gen);
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

static napi_value EngineDestroy(napi_env env, napi_callback_info info) {
  auto* engine = unwrap_engine(env, info, 0, nullptr);
  if (!engine) return nullptr;
  engine->clear(false);
  engine->close_all_disk_segments(true);
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

static napi_value EngineGetGeneration(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  auto* engine = unwrap_engine(env, info, 2, argv);
  if (!engine) return nullptr;
  std::string db, coll_key;
  read_napi_utf8(env, argv[0], db);
  read_napi_utf8(env, argv[1], coll_key);
  napi_value res; napi_create_double(env, static_cast<double>(engine->get_generation(db, coll_key)), &res);
  return res;
}

static napi_value EngineGetQueryGeneration(napi_env env, napi_callback_info info) {
  napi_value argv[5];
  auto* engine = unwrap_engine(env, info, 5, argv);
  if (!engine) return nullptr;
  std::string db, coll_key, op;
  read_napi_utf8(env, argv[0], db);
  read_napi_utf8(env, argv[1], coll_key);
  read_napi_utf8(env, argv[2], op);
  uint64_t gen = 0;
  Key128 pk{};
  if (op == "findOne" && !engine->has_disqualifying_point_option(argv[4]) &&
      engine->try_extract_point_key(coll_key, argv[3], true, false, pk)) {
    gen = engine->get_point_generation(db, coll_key, pk);
  } else {
    gen = engine->get_generation(db, coll_key);
  }
  napi_value res;
  napi_create_double(env, static_cast<double>(gen), &res);
  return res;
}

// invalidateWrite(collKey, filterOrId, isRawId) -> evicted count
// Automatically uses Tier-1 point eviction + point gen bump when filterOrId resolves
// to a single exact scalar _id, or falls back to full collection eviction + bulk gen bump.
static napi_value EngineInvalidateWrite(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  auto* engine = unwrap_engine(env, info, 3, argv);
  if (!engine) return nullptr;
  std::string coll_key;
  read_napi_utf8(env, argv[0], coll_key);
  bool is_raw_id = false;
  napi_get_value_bool(env, argv[2], &is_raw_id);

  Key128 pk{};
  size_t count = 0;
  if (engine->try_extract_point_key(coll_key, argv[1], !is_raw_id, !is_raw_id, pk)) {
    count = engine->evict_point_by_key(coll_key, pk, CacheEngine::EvictCause::WRITE);
    engine->bump_point(coll_key, pk);
  } else {
    count = engine->evict_collection(coll_key, CacheEngine::EvictCause::WRITE);
    engine->bump_collection(coll_key);
  }
  napi_value res;
  napi_create_double(env, static_cast<double>(count), &res);
  return res;
}

static napi_value EngineBumpCollection(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  auto* engine = unwrap_engine(env, info, 1, argv);
  if (!engine) return nullptr;
  std::string coll_key;
  read_napi_utf8(env, argv[0], coll_key);
  napi_value res; napi_create_double(env, static_cast<double>(engine->bump_collection(coll_key)), &res);
  return res;
}

static napi_value EngineBumpDatabase(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  auto* engine = unwrap_engine(env, info, 1, argv);
  if (!engine) return nullptr;
  std::string db;
  read_napi_utf8(env, argv[0], db);
  napi_value res; napi_create_double(env, static_cast<double>(engine->bump_database(db)), &res);
  return res;
}

static napi_value EngineRecordGenEviction(napi_env env, napi_callback_info info) {
  auto* engine = unwrap_engine(env, info, 0, nullptr);
  if (!engine) return nullptr;
  engine->evictions.generation++;
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

static napi_value EngineStats(napi_env env, napi_callback_info info) {
  auto* engine = unwrap_engine(env, info, 0, nullptr);
  if (!engine) return nullptr;

  napi_value obj, ev;
  napi_create_object(env, &obj);
  auto set_num = [&](napi_value target, const char* k, double val) {
    napi_value nv;
    napi_create_double(env, val, &nv);
    napi_set_named_property(env, target, k, nv);
  };

  set_num(obj, "entryCount", static_cast<double>(engine->map.size() + engine->disk_map.size()));
  set_num(obj, "ramEntryCount", static_cast<double>(engine->map.size()));
  set_num(obj, "diskEntryCount", static_cast<double>(engine->disk_map.size()));
  set_num(obj, "estimatedMemoryBytes", static_cast<double>(engine->estimated_bytes));
  set_num(obj, "diskBytes", static_cast<double>(engine->disk_live_bytes));
  set_num(obj, "diskFileBytes", static_cast<double>(engine->disk_allocated_bytes));

  napi_create_object(env, &ev);
  set_num(ev, "write", static_cast<double>(engine->evictions.write));
  set_num(ev, "ttl", static_cast<double>(engine->evictions.ttl));
  set_num(ev, "lru", static_cast<double>(engine->evictions.lru));
  set_num(ev, "memory", static_cast<double>(engine->evictions.memory));
  set_num(ev, "disk", static_cast<double>(engine->evictions.disk));
  set_num(ev, "generation", static_cast<double>(engine->evictions.generation));
  napi_set_named_property(env, obj, "evictions", ev);

  return obj;
}

static napi_value EngineResetStats(napi_env env, napi_callback_info info) {
  auto* engine = unwrap_engine(env, info, 0, nullptr);
  if (!engine) return nullptr;
  engine->evictions = EvictionStats{};
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

static napi_value EngineDeepClone(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  auto* engine = unwrap_engine(env, info, 1, argv);
  if (!engine) return nullptr;
  ByteWriter writer;
  std::vector<napi_value> stack;
  stack.reserve(16);
  if (!engine->encode_value(argv[0], writer, stack)) return argv[0];
  ByteReader reader(writer.buf.data(), writer.buf.size());
  CacheEngine::DecodeKeyCache key_cache;
  napi_value out;
  if (!engine->decode_value(reader, out, key_cache)) return argv[0];
  return out;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor descs[] = {
      {"createEngine", nullptr, CreateEngine, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(descs) / sizeof(descs[0]), descs);

  auto attach = [](napi_env env, napi_callback_info info) -> napi_value {
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    napi_property_descriptor m[] = {
        {"registerRefs", nullptr, EngineRegisterRefs, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"hashQuery", nullptr, EngineHashQuery, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getQuery", nullptr, EngineGetQuery, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"setQuery", nullptr, EngineSetQuery, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"get", nullptr, EngineGet, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"set", nullptr, EngineSet, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"evictCollection", nullptr, EngineEvictCollection, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"evictDatabase", nullptr, EngineEvictDatabase, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"evictKey", nullptr, EngineEvictKey, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"clear", nullptr, EngineClear, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"destroy", nullptr, EngineDestroy, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getGeneration", nullptr, EngineGetGeneration, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getQueryGeneration", nullptr, EngineGetQueryGeneration, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"invalidateWrite", nullptr, EngineInvalidateWrite, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"bumpCollection", nullptr, EngineBumpCollection, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"bumpDatabase", nullptr, EngineBumpDatabase, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"recordGenEviction", nullptr, EngineRecordGenEviction, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stats", nullptr, EngineStats, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"resetStats", nullptr, EngineResetStats, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"deepClone", nullptr, EngineDeepClone, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, argv[0], sizeof(m) / sizeof(m[0]), m);
    return argv[0];
  };

  napi_property_descriptor bind_desc = {
      "bindEngineMethods", nullptr, attach, nullptr, nullptr, nullptr, napi_default, nullptr};
  napi_define_properties(env, exports, 1, &bind_desc);
  return exports;
}

}  // namespace mongocache

NAPI_MODULE_INIT() {
  return mongocache::Init(env, exports);
}
