#include "frame-file.h"
#include "stream.h"

extern "C" {
#include <libavutil/buffer.h>
}

#include <cerrno>
#include <fcntl.h>
#include <linux/magic.h>
#include <string>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>

namespace rdf {
void FreePixels::operator()(AVBufferRef* buffer) const noexcept {
    av_buffer_unref(&buffer);
}

bool validFrameFile(int fd) {
    struct stat attr{};
    struct statfs fs{};
    return fstat(fd, &attr) == 0 && S_ISREG(attr.st_mode) && attr.st_uid == 0 &&
           attr.st_gid == 10001 && (attr.st_mode & 07777) == 0640 && attr.st_nlink == 1 &&
           attr.st_size == off_t(frameCapacity) && attr.st_blocks * 512 >= off_t(frameCapacity) &&
           fstatfs(fd, &fs) == 0 && fs.f_type == TMPFS_MAGIC;
}

FrameFile::FrameFile(std::string_view host) {
    if (!validHost(host)) return;
    auto path = "/run/rdf-frames/" + std::string(host) + ".rgba";
    int file = open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (file < 0) return;
    if (validFrameFile(file)) fd = file;
    else close(file);
}

FrameFile::~FrameFile() {
    if (fd >= 0) close(fd);
}

namespace {
bool readExact(int fd, uint8_t* dst, size_t count, off_t offset) {
    ssize_t n;
    do n = pread(fd, dst, count, offset); while (n < 0 && errno == EINTR);
    return n == ssize_t(count);
}
} // namespace

// The emulator writes into one live mapping. Keep a private, refcounted
// snapshot for the encoder and for IDR replays. A truncated file must give
// a short read, not SIGBUS. There is no mmap of guest-writable data here.
bool readPixels(int fd, Image& image) {
    size_t count = size_t(image.width) * image.height * 4;
    if (!count || count > full.pixels * 4u) return false;
    auto& buffer = image.pixels;
    constexpr size_t padding = 64;
    if (!buffer || buffer->size < count + padding || !av_buffer_is_writable(buffer.get()))
        buffer.reset(av_buffer_alloc(count + padding));
    if (!buffer || !readExact(fd, buffer->data, count, 0)) return false;
    std::memset(buffer->data + count, 0, padding);
    return true;
}

// MMAP has no fence. Drop a snapshot if any part changed while it was
// being copied. A bounded scratch buffer avoids another frame allocation.
Snapshot checkPixels(int fd, const Image& image) {
    std::array<uint8_t, 64 * 1024> scratch;
    const auto count = size_t(image.width) * image.height * 4;
    if (!image.pixels || count > image.pixels->size) return Snapshot::failed;
    for (size_t offset = 0; offset < count; offset += scratch.size()) {
        auto n = std::min(scratch.size(), count - offset);
        if (!readExact(fd, scratch.data(), n, offset)) return Snapshot::failed;
        if (std::memcmp(scratch.data(), image.pixels->data + offset, n)) return Snapshot::changed;
    }
    return Snapshot::ok;
}

Snapshot FrameFile::snapshot(Image& image) const {
    if (image.empty()) return Snapshot::ok;
    if (!readPixels(fd, image)) return Snapshot::failed;
    auto result = checkPixels(fd, image);
    image.transferUs += nowUs() - image.timestamp;
    return result;
}

Delivery FrameProgress::observe(const Image& image, Snapshot snapshot) {
    // A racing write is normal once in a while. A stream which can never
    // deliver a consistent image must fail over rather than freeze forever.
    if (snapshot == Snapshot::failed) return Delivery::fail;
    if (snapshot == Snapshot::changed)
        return ++collisions >= 60 ? Delivery::fail : Delivery::skip;
    collisions = 0;
    if (image.empty()) {
        previous.reset();
        awaitingChange = false;
        repeats = motion = 0;
        return Delivery::publish;
    }
    const size_t n = size_t(image.width) * image.height * 4;
    if (!image.pixels || !n || n > image.pixels->size) return Delivery::fail;
    const auto now = image.timestamp;
    const bool comparable = previous && width == image.width && height == image.height &&
                            rotation == image.rotation;
    // Do not mistake a static UI / infrequent clock tick for a lost renderer.
    if (!comparable || now <= last || now - last > 100000) {
        repeats = motion = 0;
        changedAt = now;
    }
    last = now;
    if (comparable && !std::memcmp(image.pixels->data, previous->data, n)) {
        // Some Emulator builds keep posting notifications after a failed
        // glReadPixels. A slow or silent display does not meet these bounds.
        // Probe early after motion, or after a sustained duplicate flood
        // even at startup. A new RPC alone does not prove pixel progress.
        ++repeats;
        const bool flooded = repeats >= 60 && now - changedAt >= 3000000;
        if (awaitingChange) return flooded ? Delivery::fail : Delivery::skip;
        const bool stalled = motion >= 8 && repeats >= 15 && now - changedAt >= 500000;
        if (!(stalled || flooded) || now < nextProbe) return Delivery::skip;
        awaitingChange = true;
        motion = repeats = 0;
        changedAt = now;
        nextProbe = now + 5000000;
        return Delivery::renew;
    }

    previous.reset(av_buffer_ref(image.pixels.get()));
    if (!previous) return Delivery::fail;
    width = image.width;
    height = image.height;
    rotation = image.rotation;
    awaitingChange = false;
    if (motion < 8) ++motion;
    repeats = 0;
    changedAt = now;
    return Delivery::publish;
}
} // namespace rdf
