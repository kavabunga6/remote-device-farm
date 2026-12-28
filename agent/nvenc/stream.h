#pragma once
#include "frame-file.h"

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <string_view>
#include <vector>

namespace rdf {
using Bytes = std::vector<uint8_t>;
// Rotation changes the long side, never the permitted number of pixels.
struct Limits {
    uint32_t side;
    uint32_t pixels;
    constexpr uint32_t maxMessage() const { return 4096; } // metadata only
};
constexpr Limits standard{1280, 1280 * 1280};
constexpr Limits full{2400, 1080 * 2400};
constexpr uint32_t maxPacket = 4 * 1024 * 1024;
// Every accepted long side fits in a two-byte varint.
bool parseLimits(std::string_view text, Limits& out);
using Request = std::array<uint8_t, 19 + frameUri.size()>;
constexpr Request screenshotRequest(Limits limits) {
    auto lo = uint8_t((limits.side & 127) | 128);
    auto hi = uint8_t(limits.side >> 7);
    // ImageFormat.transport = {channel: MMAP, handle: fixed file URI}.
    constexpr uint8_t n = frameUri.size();
    Request data{0, 0, 0, 0, 14 + n, 8, 1, 24, lo, hi, 32, lo, hi, 50, 4 + n, 8, 1, 18, n};
    for (size_t i = 0; i < n; ++i) data[19 + i] = frameUri[i];
    return data;
}

bool validHost(std::string_view host);
uint64_t nowUs();

struct Image {
    uint16_t width = 0, height = 0;
    uint8_t rotation = 0;
    Pixels pixels;
    uint64_t timestamp = 0;
    uint64_t transferUs = 0;
    Bytes metadata;
    bool empty() const { return width == 0; }
    bool parse(Limits limits = standard);
};

// Consume arbitrary curl chunks, including a split header or several messages.
// The sink swaps out the completed image and returns a buffer for reuse.
class GrpcStream {
    const Limits limits;
    Image image, latest;
    bool changed = false;
    uint8_t header[5]{};
    size_t have = 0;
    uint64_t started = 0;
public:
    explicit GrpcStream(Limits bounds = standard) : limits(bounds) {}
    template<class Sink>
    bool push(const uint8_t* input, size_t count, Sink&& sink) {
        while (count) {
            if (!have) started = nowUs();
            if (have < sizeof header) {
                size_t n = std::min(count, sizeof header - have);
                std::memcpy(header + have, input, n);
                input += n;
                count -= n;
                have += n;
                if (have < sizeof header) break;
                uint32_t size = 0;
                for (int i = 1; i < 5; ++i) size = (size << 8) | header[i];
                if (header[0] || size > limits.maxMessage()) return false;
                image.metadata.resize(size);
            }
            size_t pos = have - sizeof header;
            size_t n = std::min(count, image.metadata.size() - pos);
            if (n) std::memcpy(image.metadata.data() + pos, input, n);
            input += n;
            count -= n;
            have += n;
            if (pos + n == image.metadata.size()) {
                if (!image.parse(limits)) return false;
                image.timestamp = nowUs();
                image.transferUs = std::max<uint64_t>(1, image.timestamp - started);
                sink(image);
                have = 0;
            }
        }
        return true;
    }
    bool complete() const { return have == 0; }

    // The mapping holds only the latest image. libcurl may deliver several
    // callbacks in one perform(), or split a newer descriptor at any byte.
    bool receive(const uint8_t* input, size_t count) {
        if (push(input, count, [&](Image& next) {
            std::swap(latest, next);
            changed = true;
        })) return true;
        changed = false;
        return false;
    }

    Image* drain() {
        if (!changed || !complete()) return nullptr;
        changed = false;
        return &latest;
    }
};

using Header = std::array<uint8_t, 20>;
Header packetHeader(uint32_t size, uint16_t width, uint16_t height, uint64_t pts, bool idr, uint8_t rotation = 0, uint64_t costUs = 0);
bool validAnnexB(const uint8_t* data, size_t size, bool key);
} // namespace rdf
