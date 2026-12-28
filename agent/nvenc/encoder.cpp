#include "encoder.h"

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavutil/opt.h>
}

#include <cerrno>
#include <cstdio>
#include <poll.h>
#include <unistd.h>

namespace rdf {
namespace {
bool writeAll(const uint8_t* data, size_t count, uint64_t deadline) {
    while (count) {
        auto now = nowUs();
        if (now >= deadline) return false;
        ssize_t n = write(STDOUT_FILENO, data, count);
        if (n > 0) {
            data += n;
            count -= n;
        } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            pollfd out{STDOUT_FILENO, POLLOUT, 0};
            int ready = poll(&out, 1, int((deadline - now + 999) / 1000));
            if (!ready || (ready < 0 && errno != EINTR)) return false;
        } else if (!n || errno != EINTR) return false;
    }
    return true;
}

bool avSuccess(const char* stage, int code) {
    if (code >= 0) return true;
    std::fprintf(stderr, "nvenc.%s %d\n", stage, code);
    return false;
}

class Encoder {
    AVCodecContext* ctx = nullptr;
    AVPacket* packet = av_packet_alloc();
    AVFrame* frame = av_frame_alloc();
    uint16_t width = 0, height = 0;
    uint8_t rotation = 0;
    uint64_t lastPts = 0;

    bool open(const Image& image) {
        reset();
        auto* codec = avcodec_find_encoder_by_name("h264_nvenc");
        if (!codec || !packet || !frame || !(ctx = avcodec_alloc_context3(codec))) return false;
        width = image.width;
        height = image.height;
        rotation = image.rotation;
        // The RGBA byte order is RGB0 (NV_ENC_BUFFER_FORMAT_ABGR on x86).
        // NVENC converts to 4:2:0. Crop at most one right/bottom pixel.
        ctx->pix_fmt = AV_PIX_FMT_RGB0;
        ctx->width = width & ~1;
        ctx->height = height & ~1;
        ctx->time_base = {1, 1000000};
        ctx->framerate = {60, 1};
        ctx->gop_size = 60;
        ctx->max_b_frames = 0;
        ctx->bit_rate = ctx->rc_max_rate = uint32_t(width) * height > standard.pixels ? 12000000 : 6000000;
        ctx->rc_buffer_size = ctx->bit_rate / 30; // Two frames at 60 Hz.
        ctx->flags |= AV_CODEC_FLAG_LOW_DELAY;
        ctx->flags &= ~AV_CODEC_FLAG_GLOBAL_HEADER; // in-band SPS/PPS at every IDR
        const char* options[][2] = {
            {"preset", "p1"}, {"tune", "ull"}, {"rc", "cbr"}, {"profile", "baseline"},
            {"rc-lookahead", "0"}, {"zerolatency", "1"}, {"delay", "0"}, {"forced-idr", "1"}
        };
        for (auto& option : options) {
            if (!avSuccess(option[0], av_opt_set(ctx->priv_data, option[0], option[1], 0))) return false;
        }
        if (!avSuccess("open", avcodec_open2(ctx, codec, nullptr))) return false;
        return true;
    }

public:
    void reset() {
        avcodec_free_context(&ctx);
        if (frame) av_frame_unref(frame);
    }
    ~Encoder() {
        reset();
        av_frame_free(&frame);
        av_packet_free(&packet);
    }

    bool send(const Image& image, bool force) {
        if (!ctx || width != image.width || height != image.height || rotation != image.rotation) {
            if (!open(image)) return false;
            force = true;
        }
        auto encodeStart = nowUs();
        // A reference to the immutable snapshot avoids another full CPU copy.
        // The stride still includes the final pixel when cropping an odd width.
        av_frame_unref(frame);
        if (!image.pixels || !(frame->buf[0] = av_buffer_ref(image.pixels.get()))) return false;
        frame->data[0] = frame->buf[0]->data;
        frame->linesize[0] = width * 4;
        frame->width = ctx->width;
        frame->height = ctx->height;
        frame->format = ctx->pix_fmt;
        lastPts = std::max(lastPts + 1, image.timestamp);
        frame->pts = lastPts;
        frame->pict_type = force ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
        if (!avSuccess("send", avcodec_send_frame(ctx, frame)) ||
            !avSuccess("receive", avcodec_receive_packet(ctx, packet))) return false;
        const bool key = packet->flags & AV_PKT_FLAG_KEY;
        if ((force && !key) || !validAnnexB(packet->data, packet->size, key)) {
            std::fputs("nvenc.annexb\n", stderr);
            return false;
        }
        // Capture and encode run concurrently. Exclude waiting for an image and stdout.
        auto cost = image.transferUs ? std::max(image.transferUs, nowUs() - encodeStart) : 0;
        Header header = packetHeader(packet->size, ctx->width, ctx->height, lastPts, key, rotation, cost);
        uint64_t deadline = nowUs() + 500000;
        bool written = writeAll(header.data(), header.size(), deadline)
                    && writeAll(packet->data, packet->size, deadline);
        av_packet_unref(packet);
        return written;
    }
};
} // namespace

void encode(Latest& queue) {
    Encoder encoder;
    Image current;
    bool key;
    while (queue.take(current, key)) {
        if (current.empty()) {
            encoder.reset();
        } else if (!encoder.send(current, key)) {
            std::fputs("nvenc.output\n", stderr);
            queue.stop(true);
            return;
        }
    }
}
} // namespace rdf
