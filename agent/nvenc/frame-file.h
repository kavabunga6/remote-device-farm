#pragma once

#include <cstdint>
#include <memory>
#include <string_view>

struct AVBufferRef;
namespace rdf {
struct Image;
struct FreePixels {
    void operator()(AVBufferRef* buffer) const noexcept;
};
using Pixels = std::unique_ptr<AVBufferRef, FreePixels>;

// The emulator initially borrows a square (request bounds), even if the
// returned display is smaller. This is not a limit on accepted image area.
constexpr size_t frameCapacity = 2400u * 2400 * 4;
constexpr std::string_view frameUri = "file:///tmp/rdf-frame";

enum class Snapshot { ok, changed, failed };

// Preserve the last accepted pixels across a resubscription. Requests for
// key frames are handled independently by the encoder's Latest mailbox.
enum class Delivery { publish, skip, renew, fail };
class FrameProgress {
    Pixels previous;
    uint16_t width = 0, height = 0;
    uint8_t rotation = 0;
    uint64_t last = 0, changedAt = 0, nextProbe = 0;
    unsigned motion = 0, repeats = 0, collisions = 0;
    bool awaitingChange = false;
public:
    Delivery observe(const Image& image, Snapshot snapshot);
};

class FrameFile {
    int fd = -1;
public:
    explicit FrameFile(std::string_view host);
    FrameFile(const FrameFile&) = delete;
    FrameFile& operator=(const FrameFile&) = delete;
    ~FrameFile();
    bool ready() const { return fd >= 0; }
    Snapshot snapshot(Image& image) const;
};

bool validFrameFile(int fd);
bool readPixels(int fd, Image& image);
Snapshot checkPixels(int fd, const Image& image);
} // namespace rdf
