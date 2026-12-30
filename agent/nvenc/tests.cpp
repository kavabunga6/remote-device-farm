#include "encoder.h"

extern "C" {
#include <libavutil/buffer.h>
}
#include <cassert>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <cstdio>
#include <random>
#include <string>

using namespace rdf;
namespace {
std::mt19937 rng{0x711ada};

void varint(Bytes& dst, uint64_t value) {
    while (value >= 128) {
        dst.push_back((value & 127) | 128);
        value >>= 7;
    }
    dst.push_back(value);
}

void field(Bytes& dst, uint8_t tag, const Bytes& src) {
    dst.push_back(tag);
    varint(dst, src.size());
    dst.insert(dst.end(), src.begin(), src.end());
}

Bytes message(unsigned width, unsigned height, uint8_t rotation, size_t inlineBytes = 0) {
    Bytes format{8, 1};
    field(format, 18, {8, rotation, 17, 0, 0, 0, 0, 0, 0, 0, 0});
    format.push_back(24);
    varint(format, width);
    format.push_back(32);
    varint(format, height);
    Bytes channel{8, 1};
    field(channel, 18, Bytes(frameUri.begin(), frameUri.end()));
    field(format, 50, channel);
    Bytes out;
    field(out, 10, format);
    if (inlineBytes) field(out, 34, Bytes(inlineBytes, 0xa5));
    out.push_back(48);
    varint(out, UINT64_MAX);
    return out;
}

void envelope(Bytes& out, const Bytes& src) {
    out.push_back(0);
    for (int shift = 24; shift >= 0; shift -= 8) out.push_back(uint8_t(src.size() >> shift));
    out.insert(out.end(), src.begin(), src.end());
}

void hosts() {
    std::string host = "rdf-a80172f5-991c-4882-bbc1-d2f17e443fca";
    assert(validHost(host));
    assert(!validHost(host + ".") && !validHost(host.substr(1)));
    for (size_t i = 0; i < host.size(); ++i) {
        for (char c : std::string("!?#@:/%\n ABCDF")) {
            auto bad = host;
            bad[i] = c;
            assert(!validHost(bad));
        }
    }
}

void fragments() {
    for (int trial = 0; trial < 120; ++trial) {
        unsigned w = 2 + rng() % 59, h = 2 + rng() % 58;
        Bytes wire;
        for (int rot = 0; rot < 4; ++rot) envelope(wire, message(w, h, rot));
        envelope(wire, {});
        GrpcStream stream;
        int seen = 0;
        uint64_t last = 0;
        for (size_t pos = 0; pos < wire.size();) {
            size_t n = std::min<size_t>(trial ? 1 + rng() % 1333 : 1, wire.size() - pos);
            assert(stream.push(wire.data() + pos, n, [&](Image& image) {
                assert(image.timestamp >= last);
                last = image.timestamp;
                if (seen == 4) {
                    assert(image.empty());
                } else {
                    assert(image.width == w && image.height == h && image.rotation == seen);
                    assert(image.metadata.size() < 80 && !image.pixels);
                }
                ++seen;
            }));
            pos += n;
        }
        assert(seen == 5 && stream.complete());
    }
}

void batches() {
    for (unsigned trial = 0; trial < 400; ++trial) {
        GrpcStream stream(full);
        Bytes first, last;
        envelope(first, message(1080, 2400, 0));
        envelope(last, message(2400, 1080, 1));
        size_t split = 1 + rng() % (last.size() - 1);
        assert(stream.receive(first.data(), first.size()));
        assert(stream.receive(last.data(), split));
        assert(!stream.drain()); // a newer, incomplete notification is pending
        assert(stream.receive(last.data() + split, last.size() - split));
        auto* img = stream.drain();
        assert(img && img->width == 2400 && img->height == 1080 && img->rotation == 1);
        assert(!stream.drain());
        first.insert(first.end(), last.begin(), last.end());
        assert(stream.receive(first.data(), first.size()));
        assert(stream.drain()->rotation == 1 && !stream.drain());
        assert(stream.receive(first.data(), first.size()));
        const uint8_t bad[] = {0, 0, 0, 16, 1};
        assert(!stream.receive(bad, sizeof bad) && !stream.drain());
    }
}

void failures() {
    for (Bytes bad : {Bytes{1, 0, 0, 0, 0}, Bytes{0, 255, 255, 255, 255}, Bytes{0, 0, 100, 16, 1}}) {
        GrpcStream stream;
        assert(!stream.push(bad.data(), bad.size(), [](Image&) { assert(false); }));
    }
    Bytes wire;
    envelope(wire, message(3, 5, 1));
    for (size_t n = 1; n < wire.size(); ++n) {
        GrpcStream stream;
        assert(stream.push(wire.data(), n, [](Image&) { assert(false); }));
        assert(!stream.complete());
    }
    Image image;
    for (auto bad : {Bytes{0}, Bytes{8, 1}, Bytes{10, 5, 8}, Bytes{10, 2, 8, 2},
                     Bytes{10, 4, 8, 1, 8, 1}, Bytes{10, 4, 18, 2, 8, 4},
                     Bytes{10, 3, 18, 1, 17}, Bytes{34, 128}, Bytes{11}, Bytes{49},
                     Bytes{8,128,128,128,128,128,128,128,128,128,2}}) {
        image.metadata = bad;
        assert(!image.parse());
    }
    image.metadata.clear();
    for (int i = 0; i < 65; ++i) image.metadata.insert(image.metadata.end(), {56, 1});
    assert(!image.parse());
    for (int trial = 0; trial < 500; ++trial) {
        unsigned w = 2 + rng() % 59, h = 2 + rng() % 58;
        auto size = w * h * 4;
        image.metadata = message(w, h, 0, size); // even correct inline RGBA must be rejected
        assert(!image.parse());
        image.metadata = message(w, h, 0);
        auto uri = std::search(image.metadata.begin(), image.metadata.end(), frameUri.begin(), frameUri.end());
        assert(uri != image.metadata.end());
        uri[rng() % frameUri.size()] ^= 1;
        assert(!image.parse());
        image.metadata = message(w, h, 0, trial % 2 ? size - 1 : size + 1);
        assert(!image.parse());
        image.metadata = message(w, h, 4 + rng() % 251);
        assert(!image.parse());
    }
    image.metadata = message(1280, 1280, 3);
    assert(image.parse());
    image.metadata = message(1281, 2, 3);
    assert(!image.parse());
    image.metadata = message(2, 1, 3);
    assert(!image.parse());
}

void resolutionLimits() {
    Limits limits{};
    for (auto text : {"", "0", "0128", "127", "2401", "720 ", "960px", "-1", "4294967296"})
        assert(!parseLimits(text, limits));
    for (uint32_t size = 128; size <= 2400; ++size) {
        assert(parseLimits(std::to_string(size), limits));
        assert(limits.side == size && limits.pixels == std::min(size * size, full.pixels));
        auto req = screenshotRequest(limits);
        assert((req[8] & 127u) + 128u * req[9] == size && req[8] == req[11] && req[9] == req[12]);
    }
    for (auto bound : {standard, full}) {
        auto request = screenshotRequest(bound);
        constexpr std::string_view expected = "file:///tmp/rdf-frame";
        assert(request.size() == 19 + expected.size() && request[4] == request.size() - 5);
        assert(request[13] == 50 && request[14] == 4 + expected.size());
        assert(request[15] == 8 && request[16] == 1 && request[17] == 18 && request[18] == expected.size());
        assert(std::string(request.begin() + 19, request.end()) == expected);
        assert(bound.maxMessage() == 4096);
    }
    for (auto bounds : {standard, full}) {
        auto n = bounds.maxMessage() + 1;
        uint8_t header[]{0, uint8_t(n >> 24), uint8_t(n >> 16), uint8_t(n >> 8), uint8_t(n)};
        GrpcStream stream(bounds);
        assert(!stream.push(header, sizeof header, [](Image&) { assert(false); }));
    }
    for (unsigned rot = 0; rot < 4; ++rot) {
        unsigned w = rot % 2 ? 2400 : 1080, h = rot % 2 ? 1080 : 2400;
        Bytes wire;
        envelope(wire, message(w, h, rot));
        GrpcStream stream(full);
        unsigned seen = 0;
        for (size_t pos = 0; pos < wire.size();) {
            size_t n = std::min<size_t>(1 + rng() % 65536, wire.size() - pos);
            assert(stream.push(wire.data() + pos, n, [&](Image& img) {
                ++seen;
                assert(img.width == w && img.height == h && img.rotation == rot);
                assert(!img.parse(standard));
            }));
            pos += n;
        }
        assert(seen == 1 && stream.complete());
    }
    Image image;
    image.metadata = message(2401, 2, 0);
    assert(!image.parse(full));
    image.metadata = message(1610, 1610, 0);
    assert(!image.parse(full));
}

void snapshots() {
    // tmpfs in the isolated build container. Non-root builders cannot
    // manufacture valid agent-control owned files, but can exercise reads.
    char name[] = "/dev/shm/rdf-test-XXXXXX";
    int fd = mkstemp(name);
    assert(fd >= 0);
    assert(fchmod(fd, 0640) == 0 && ftruncate(fd, frameCapacity) == 0);
    assert(!validFrameFile(fd)); // sparse tmpfs could SIGBUS on a write
    assert(posix_fallocate(fd, 0, frameCapacity) == 0);
    assert(validFrameFile(fd) == (geteuid() == 0 && getegid() == 10001));
    assert(fchmod(fd, 0666) == 0 && !validFrameFile(fd));
    assert(unlink(name) == 0 && !validFrameFile(fd));

    Image image;
    for (unsigned trial = 0; trial < 80; ++trial) {
        image.width = trial == 0 ? 1080 : 2 + rng() % 600;
        image.height = trial == 0 ? 2400 : 2 + rng() % 640;
        size_t n = 4u * image.width * image.height;
        uint8_t sample[] = {uint8_t(trial), uint8_t(rng())};
        assert(pwrite(fd, sample, 2, n - 2) == 2);
        assert(readPixels(fd, image));
        assert(!std::memcmp(image.pixels->data + n - 2, sample, 2));
        assert(checkPixels(fd, image) == Snapshot::ok);
        Pixels inUse(av_buffer_ref(image.pixels.get()));
        assert(inUse);
        ++sample[0];
        assert(pwrite(fd, sample, 2, n - 2) == 2);
        assert(checkPixels(fd, image) == Snapshot::changed);
        assert(readPixels(fd, image));
        assert(inUse->data[n - 2] == trial && image.pixels->data[n - 2] == trial + 1);
    }
    assert(ftruncate(fd, 1) == 0 && !readPixels(fd, image));
    assert(checkPixels(fd, image) == Snapshot::failed);
    assert(close(fd) == 0);
    for (auto bad : {"/", "../escape", "rdf-123", "rdf-00000000-0000-0000-0000-000000000000.rgba"})
        assert(!FrameFile(bad).ready());
}

void frameProgress() {
    FrameProgress gate;
    Image image;
    image.width = image.height = 4;
    auto next = [&](uint64_t delta, uint8_t sample, Snapshot state = Snapshot::ok) {
        image.timestamp += delta;
        image.pixels.reset(av_buffer_allocz(64));
        assert(image.pixels);
        image.pixels->data[63] = sample; // a change in the very last pixel counts
        return gate.observe(image, state);
    };
    assert(next(10000, 0) == Delivery::publish);
    for (unsigned i = 0; i < 250; ++i) assert(next(100001, 0) == Delivery::skip);
    for (uint8_t i = 1; i <= 8; ++i) assert(next(16667, i) == Delivery::publish);
    for (unsigned i = 0; i < 29; ++i) assert(next(16666, 8) == Delivery::skip);
    assert(next(16685, 8) == Delivery::skip); // 499999 us
    assert(next(1, 8) == Delivery::renew);
    for (unsigned i = 0; i < 179; ++i) assert(next(16666, 8) == Delivery::skip);
    assert(next(16785, 8) == Delivery::skip); // 2999999 us after re-opening
    assert(next(1, 8) == Delivery::fail);

    // A frozen first image can also stall without any motion. A delay
    // opening the new RPC cannot clear the pending verification.
    for (unsigned trial = 0; trial < 64; ++trial) {
        gate = FrameProgress{};
        auto cadence = 10000 + rng() % 40001;
        assert(next(cadence, 8) == Delivery::publish);
        auto count = (3000000u + cadence - 1) / cadence;
        for (unsigned i = 1; i < count; ++i) assert(next(cadence, 8) == Delivery::skip);
        assert(next(cadence, 8) == Delivery::renew);
        assert(next(100001 + rng() % 500000, 8) == Delivery::skip);
        for (unsigned i = 1; i < count; ++i) assert(next(cadence, 8) == Delivery::skip);
        if (trial % 2 == 0) assert(next(cadence, 8) == Delivery::fail);
        else {
            assert(next(cadence, 9) == Delivery::publish);
            for (unsigned j = 0; j < 500; ++j) assert(next(120000, 9) == Delivery::skip);
        }
    }
    assert(next(16667, 8) == Delivery::publish);
    image.rotation = 2;
    assert(next(16667, 8) == Delivery::publish);
    image.width = 2;
    image.height = 8;
    assert(next(16667, 8) == Delivery::publish);
    for (unsigned i = 0; i < 59; ++i) assert(next(16667, 9, Snapshot::changed) == Delivery::skip);
    assert(next(16667, 9) == Delivery::publish);
    for (unsigned i = 0; i < 59; ++i) assert(next(16667, 9, Snapshot::changed) == Delivery::skip);
    assert(next(16667, 9, Snapshot::changed) == Delivery::fail);
    assert(next(16667, 9, Snapshot::failed) == Delivery::fail);

    // Reproducible bursts, idle periods, stalls and resume. Every changed
    // image survives, a frozen burst cannot cause a retry loop.
    for (unsigned trial = 0; trial < 80; ++trial) {
        gate = FrameProgress{};
        uint64_t renewed = 0;
        uint8_t value = rng();
        for (unsigned burst = 0; burst < 8; ++burst) {
            unsigned updates = 1 + rng() % 30;
            for (unsigned i = 0; i < updates; ++i)
                assert(next(10000 + rng() % 30000, ++value) == Delivery::publish);
            bool idle = rng() % 3 == 0;
            unsigned renewals = 0;
            for (unsigned i = 0, count = 10 + rng() % 100; i < count; ++i) {
                auto action = next(idle ? 100001 + rng() % 500000 : 10000 + rng() % 30000, value);
                if (action == Delivery::fail) {
                    assert(renewals == 1 && image.timestamp - renewed >= 3000000);
                    gate = FrameProgress{}; // supervisor retired this capture
                    renewed = 0;
                    break;
                }
                assert(action == Delivery::skip || action == Delivery::renew);
                if (action == Delivery::renew) {
                    ++renewals;
                    assert(!idle && renewals == 1);
                    assert(!renewed || image.timestamp - renewed >= 5000000);
                    renewed = image.timestamp;
                }
            }
        }
    }
}

void packets() {
    for (unsigned cost : {0u, 1u, 16667u, 65535u, 999999u}) {
        auto b = packetHeader(10, 720, 1280, 100, true, 3, cost);
        assert(256u * b[16] + b[17] == std::min(cost, 65535u) && b[18] == 0 && b[19] == 7);
    }
    Header expected{0, 0, 1, 2, 2, 3, 4, 5, 1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 1};
    for (uint8_t r = 0; r <= 3; ++r)
        for (bool key : {false, true})
            assert(packetHeader(10, 1280, 576, 42, key, r).back() == ((r << 1) | key));
    assert(packetHeader(258, 515, 1029, 0x0102030405060708ULL, true) == expected);
    Bytes idr{0, 0, 0, 1, 103, 1, 0, 0, 1, 104, 7, 0, 0, 1, 101, 2};
    assert(validAnnexB(idr.data(), idr.size(), true));
    assert(!validAnnexB(idr.data(), idr.size(), false));
    assert(!validAnnexB(idr.data(), maxPacket + 1, true));
    for (size_t n = 0; n < idr.size(); ++n) assert(!validAnnexB(idr.data(), n, true));
    assert(!validAnnexB(idr.data() + 6, idr.size() - 6, true));
    Bytes delta{0, 0, 1, 65, 8};
    assert(validAnnexB(delta.data(), delta.size(), false));
    assert(!validAnnexB(delta.data(), delta.size(), true));
}

void queueOperations() {
    Latest queue;
    Image current;
    bool force = false;
    unsigned expected = 0;
    for (int step = 0; step < 1000; ++step) {
        unsigned n = rng() % 8;
        for (unsigned i = 0; i < n; ++i) {
            Image image;
            expected = rng() % 7 ? 2 + rng() % 1279 : 0;
            image.width = expected;
            queue.offer(image);
        }
        bool key = !n || rng() % 2;
        if (key) {
            queue.requestKey();
            queue.requestKey();
        }
        assert(queue.take(current, force));
        assert(force == key && current.width == expected);
    }
    queue.stop(true);
    assert(queue.error() && !queue.take(current, force));
}
} // namespace

int main() {
    hosts();
    fragments();
    batches();
    resolutionLimits();
    failures();
    snapshots();
    frameProgress();
    packets();
    queueOperations();
    std::puts("NVENC stream tests passed");
}
