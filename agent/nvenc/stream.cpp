#include "stream.h"
#include <chrono>
#include <charconv>

namespace rdf {
bool parseLimits(std::string_view text, Limits& out) {
    uint32_t side = 0;
    if (text.empty() || text.front() == '0') return false;
    auto parsed = std::from_chars(text.data(), text.data() + text.size(), side);
    if (parsed.ec != std::errc{} || parsed.ptr != text.data() + text.size() ||
        side < 128 || side > full.side) return false;
    out = {side, std::min(side * side, full.pixels)};
    return true;
}

bool validHost(std::string_view host) {
    if (host.size() != 40 || host.substr(0, 4) != "rdf-") return false;
    for (size_t i = 4; i < host.size(); ++i) {
        char c = host[i];
        if (i == 12 || i == 17 || i == 22 || i == 27) {
            if (c != '-') return false;
        } else if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) {
            return false;
        }
    }
    return true;
}

uint64_t nowUs() {
    using namespace std::chrono;
    return duration_cast<microseconds>(steady_clock::now().time_since_epoch()).count();
}

namespace {
struct Slice {
    const uint8_t* data = nullptr;
    size_t size = 0;
    bool varint(uint64_t& out) {
        out = 0;
        for (int shift = 0; shift <= 63 && size; shift += 7) {
            uint8_t b = *data++;
            --size;
            if (shift == 63 && b > 1) return false;
            out |= uint64_t(b & 127) << shift;
            if (!(b & 128)) return true;
        }
        return false;
    }
};

struct Field {
    uint32_t id, wire;
    uint64_t number = 0;
    Slice bytes;
};

// Only descend through Image -> ImageFormat -> Rotation / ImageTransport. Unknown length-delimited
// fields are skipped without allocating or recursively interpreting their payload.
template<class Consumer>
bool fields(Slice src, Consumer consume) {
    uint32_t seen = 0;
    for (unsigned count = 0; src.size; ++count) {
        uint64_t tag;
        if (count >= 64 || !src.varint(tag) || tag < 8 || tag > UINT32_MAX) return false;
        Field f{};
        f.id = tag >> 3;
        f.wire = tag & 7;
        if (f.id <= 6) {
            if (seen & (1u << f.id)) return false;
            seen |= 1u << f.id;
        }
        if (!f.wire) {
            if (!src.varint(f.number)) return false;
        } else {
            uint64_t len = 0;
            if (f.wire == 2) {
                if (!src.varint(len)) return false;
            } else if (f.wire == 1 || f.wire == 5) {
                len = f.wire == 1 ? 8 : 4;
            } else return false;
            if (len > src.size) return false;
            f.bytes = {src.data, size_t(len)};
            src.data += len;
            src.size -= len;
        }
        if (!consume(f)) return false;
    }
    return true;
}
} // namespace

bool Image::parse(Limits limits) {
    width = height = rotation = 0;
    Slice format{};
    if (metadata.size() > limits.maxMessage() || !fields({metadata.data(), metadata.size()}, [&](Field f) {
        if (f.id == 4) return f.wire == 2 && !f.bytes.size; // never accept inline pixels
        if (f.id == 1) {
            if (f.wire != 2) return false;
            format = f.bytes;
        }
        return true;
    })) return false;

    bool rgba = false, channel = false, handle = false;
    if (format.size > 4096 || !fields(format, [&](Field f) {
        if (f.id == 1) {
            rgba = !f.wire && f.number == 1;
            return rgba;
        }
        if (f.id == 2) {
            return f.wire == 2 && f.bytes.size <= 128 && fields(f.bytes, [&](Field r) {
                if (r.id != 1) return true;
                if (r.wire || r.number > 3) return false;
                rotation = r.number;
                return true;
            });
        }
        if (f.id == 6) {
            return f.wire == 2 && fields(f.bytes, [&](Field t) {
                if (t.id == 1) channel = !t.wire && t.number == 1;
                if (t.id == 2) handle = t.wire == 2 && t.bytes.size == frameUri.size() &&
                    !std::memcmp(t.bytes.data, frameUri.data(), frameUri.size());
                return true;
            });
        }
        if (f.id == 3 || f.id == 4) {
            if (f.wire || f.number > limits.side) return false;
            (f.id == 3 ? width : height) = f.number;
        }
        return true;
    })) return false;
    if (!width && !height) return true; // display off
    return rgba && channel && handle && width >= 2 && height >= 2 &&
           uint32_t(width) * height <= limits.pixels;
}

Header packetHeader(uint32_t size, uint16_t width, uint16_t height, uint64_t pts, bool idr, uint8_t rotation, uint64_t costUs) {
    Header header{};
    size_t pos = 0;
    auto put = [&](uint64_t value, int n) {
        while (n--) header[pos++] = uint8_t(value >> (8 * n));
    };
    put(size, 4);
    put(width, 2);
    put(height, 2);
    put(pts, 8);
    // Private pipe only. Zero denotes a replay with no capture measurement.
    put(std::min<uint64_t>(costUs, UINT16_MAX), 2);
    put((rotation << 1) | idr, 2);
    return header;
}

bool validAnnexB(const uint8_t* data, size_t size, bool key) {
    if (size < 5 || size > maxPacket) return false;
    bool sps = false, pps = false;
    size_t pos = 0;
    while (pos + 3 < size) {
        if (data[pos] || data[pos + 1] || data[pos + 2] != 1) {
            if (pos == 0 && (data[0] || data[1] || data[2] || data[3] != 1)) return false;
            ++pos;
            continue;
        }
        uint8_t type = data[pos + 3] & 31;
        if (type == 7) sps = true;
        if (type == 8) pps = true;
        if (type == 1 || type == 5) {
            return pos + 4 < size && (key ? type == 5 && sps && pps : type == 1);
        }
        pos += 4;
    }
    return false;
}
} // namespace rdf
