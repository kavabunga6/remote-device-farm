// A CPU-only contract test, linked twice: once as the simulated NVDEC driver,
// then as an emulator client that resolves the parser via its actual SONAME.
#define _GNU_SOURCE
#include <assert.h>
#include <stdbool.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <ffnvcodec/dynlink_cuda.h>
#include <ffnvcodec/dynlink_nvcuvid.h>

enum Op { VISIBLE, HIDDEN, REJECT, FAIL, DOUBLE, UNTAGGED, FLUSH, NESTED, SUPERFRAME, FAIL_AFTER_DECODE, STALE, RESET, QUEUED, REUSE, SEEK_EOS, SEEK_DRAIN, SEEK_FAIL, SEEK_AFTER };
enum { DELAY = 1, DRIVER_TAG = 42, DRIVER_INDEX = 7 };

#ifdef TEST_DRIVER
static _Thread_local unsigned seen;
unsigned driver_delay(void) { return seen; }
typedef struct {
    CUVIDPARSERPARAMS params;
    int retry_destroy, pending;
} Fake;

CUresult CUDAAPI cuvidCreateVideoParser(CUvideoparser *out, CUVIDPARSERPARAMS *params) {
    if (!params->ulMaxNumDecodeSurfaces) return CUDA_ERROR_NOT_READY;
    seen = params->ulMaxDisplayDelay;
    Fake *p = calloc(1, sizeof(*p));
    assert(p);
    p->params = *params;
    *out = (CUvideoparser)p;
    return CUDA_SUCCESS;
}
CUresult CUDAAPI cuvidParseVideoData(CUvideoparser handle, CUVIDSOURCEDATAPACKET *packet) {
    Fake *p = (Fake *)handle;
    PFNVIDDISPLAYCALLBACK show = p->params.pfnDisplayPicture;
    if (!show) return CUDA_SUCCESS;
    void *owner = p->params.pUserData;
    if (!packet->payload_size) {
        if (p->pending) {
            CUVIDPARSERDISPINFO frame = {.picture_index = p->pending, .timestamp = DRIVER_TAG};
            p->pending = 0;
            if (!show(owner, &frame)) return CUDA_ERROR_UNKNOWN;
        }
        if (packet->flags & CUVID_PKT_NOTIFY_EOS) assert(show(owner, NULL));
        return CUDA_SUCCESS;
    }
    enum Op op = packet->payload[0];
    if (op == FAIL) return CUDA_ERROR_NOT_READY;
    PFNVIDDECODECALLBACK ready = p->params.pfnDecodePicture;
    if (op == SEEK_DRAIN) op = QUEUED;
    else if (packet->flags & CUVID_PKT_DISCONTINUITY) p->pending = 0;
    int index = p->pending == DRIVER_INDEX ? DRIVER_INDEX+1 : DRIVER_INDEX;
    CUVIDPICPARAMS picture = {.CurrPicIdx = index};
    if (op == STALE) {
        CUVIDPARSERDISPINFO stale = {.picture_index = index, .timestamp = DRIVER_TAG};
        return show(owner, &stale) ? CUDA_SUCCESS : CUDA_ERROR_UNKNOWN;
    }
    if (ready && p->params.CodecType == cudaVideoCodec_VP9) {
        if (op == HIDDEN || op == SUPERFRAME || op == QUEUED) {
            picture.CurrPicIdx = DRIVER_INDEX + 2;
            if (!ready(owner, &picture)) return CUDA_ERROR_UNKNOWN;
            if (op == HIDDEN) return CUDA_SUCCESS;
        }
        picture.CurrPicIdx = op == REUSE ? p->pending : index;
        picture.CodecSpecific.vp9.showFrame = 1;
        if (!ready(owner, &picture)) return CUDA_ERROR_UNKNOWN;
        if (op == FAIL_AFTER_DECODE) return CUDA_ERROR_NOT_READY;
    }
    CUVIDPARSERDISPINFO frame = {.picture_index = index, .timestamp = DRIVER_TAG};
    if (op == QUEUED) {
        frame.picture_index = p->pending;
        p->pending = index;
        if (!frame.picture_index) return CUDA_SUCCESS;
    }
    int ok = show(owner, &frame);
    assert(frame.timestamp == DRIVER_TAG);
    if (op == DOUBLE) ok = show(owner, &frame);
    return ok ? CUDA_SUCCESS : CUDA_ERROR_UNKNOWN;
}
CUresult CUDAAPI cuvidDestroyVideoParser(CUvideoparser handle) {
    Fake *p = (Fake *)handle;
    if (p->params.ulMaxNumDecodeSurfaces == 2 && !p->retry_destroy++) return CUDA_ERROR_NOT_READY;
    free(p);
    return CUDA_SUCCESS;
}
#else
#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>

static tcuvidCreateVideoParser *create;
static tcuvidParseVideoData *parse;
static tcuvidDestroyVideoParser *destroy;
typedef struct Peer {
    CUvideoparser handle;
    struct Peer *other;
    cudaVideoCodec codec;
    enum Op op;
    CUvideotimestamp want;
    unsigned shown, eos;
} Peer;

static void send_packet(Peer *peer, enum Op op, CUvideotimestamp tag);

static int CUDAAPI decoded(void *owner, CUVIDPICPARAMS *picture) {
    assert(owner && picture);
    return 1;
}

static int CUDAAPI show(void *owner, CUVIDPARSERDISPINFO *frame) {
    Peer *peer = owner;
    if (!frame) {
        peer->eos++;
        return 1;
    }
    assert(frame->picture_index == DRIVER_INDEX || frame->picture_index == DRIVER_INDEX + 1);
    assert(frame->timestamp == peer->want);
    peer->shown++;
    if (peer->op == NESTED) send_packet(peer->other, VISIBLE, LLONG_MIN);
    return peer->op != REJECT;
}

static void open_parser(Peer *peer) {
    CUVIDPARSERPARAMS params = {
        .CodecType = peer->codec, .ulMaxDisplayDelay = 0,
        .pfnDecodePicture = decoded, .pfnDisplayPicture = show, .pUserData = peer,
    };
    peer->handle = NULL;
    assert(create(&peer->handle, &params) == CUDA_ERROR_NOT_READY && !peer->handle);
    params.ulMaxNumDecodeSurfaces = 2;
    assert(create(&peer->handle, &params) == CUDA_SUCCESS && peer->handle);
    assert(params.ulMaxDisplayDelay == 0 && params.pfnDisplayPicture == show);
    assert(params.pfnDecodePicture == decoded);
    assert(params.pUserData == peer);
}

static void close_parser(Peer *peer) {
    assert(destroy(peer->handle) == CUDA_ERROR_NOT_READY);
    assert(destroy(peer->handle) == CUDA_SUCCESS);
    peer->handle = NULL;
}

static void verify_delays(void *lib) {
    unsigned (*delay)(void) = dlsym(lib, "driver_delay");
    assert(delay);
    const unsigned delays[] = {0, DELAY, 2, 4, UINT_MAX};
    const cudaVideoCodec codecs[] = {cudaVideoCodec_VP9, cudaVideoCodec_VP8, cudaVideoCodec_H264};
    for (unsigned c = 0; c < sizeof(codecs) / sizeof(*codecs); ++c) {
        for (unsigned mask = 0; mask < 4; ++mask) {
            for (unsigned d = 0; d < sizeof(delays) / sizeof(*delays); ++d) {
                CUVIDPARSERPARAMS params = {
                    .CodecType = codecs[c], .ulMaxDisplayDelay = delays[d],
                    .ulMaxNumDecodeSurfaces = 1,
                    .pfnDecodePicture = (mask & 1) ? decoded : NULL,
                    .pfnDisplayPicture = (mask & 2) ? show : NULL,
                };
                CUvideoparser raw;
                assert(create(&raw, &params) == CUDA_SUCCESS);
                assert(delay() == (codecs[c] == cudaVideoCodec_VP9 && mask == 3 ? DELAY : delays[d]));
                assert(params.ulMaxDisplayDelay == delays[d]);
                assert(destroy(raw) == CUDA_SUCCESS);
            }
        }
    }
}

static void send_packet(Peer *peer, enum Op op, CUvideotimestamp tag) {
    if (op == RESET) {
        close_parser(peer);
        open_parser(peer);
        return;
    }
    const unsigned char code = op;
    CUVIDSOURCEDATAPACKET packet = {
        .flags = op == UNTAGGED ? 0 : CUVID_PKT_TIMESTAMP,
        .payload = &code, .payload_size = 1, .timestamp = tag,
    };
    if (op == FLUSH) {
        packet.flags = CUVID_PKT_ENDOFSTREAM | CUVID_PKT_NOTIFY_EOS;
        packet.payload = NULL;
        packet.payload_size = 0;
    }
    peer->op = op;
    peer->want = peer->codec == cudaVideoCodec_VP9 && op != UNTAGGED ? tag : DRIVER_TAG;
    unsigned shown = peer->shown, eos = peer->eos;
    CUresult rc = parse(peer->handle, &packet);
    assert(packet.timestamp == tag);
    assert(rc == (op == FAIL || op == FAIL_AFTER_DECODE ? CUDA_ERROR_NOT_READY :
                  op == REJECT || op == DOUBLE || op == STALE ? CUDA_ERROR_UNKNOWN : CUDA_SUCCESS));
    assert(peer->shown == shown + (op != HIDDEN && op != FAIL && op != FAIL_AFTER_DECODE && op != FLUSH && op != STALE));
    assert(peer->eos == eos + (op == FLUSH));
}

static uint32_t next(uint32_t *seed) {
    *seed = *seed * 1664525u + 1013904223u;
    return *seed;
}
// The driver may decode the next superframe before displaying the previous
// surface. Keep a separate one-entry reference model, including EOS and seeks.
static void ordered(Peer *p, uint32_t *seed) {
    CUvideotimestamp last = 0;
    bool pending = false;
    // Cover both errors before decode and after accepting new work.
    // Each run begins with two deterministic regressions including EOS.
    static const unsigned char regression[] = {
        QUEUED, FAIL, QUEUED, FLUSH, QUEUED, FAIL_AFTER_DECODE, QUEUED, FLUSH,
        QUEUED, SEEK_EOS, QUEUED, FLUSH, QUEUED, SEEK_DRAIN, QUEUED, FLUSH,
        QUEUED, SEEK_FAIL, QUEUED, FLUSH, QUEUED, SEEK_AFTER, QUEUED, FLUSH,
    };
    for (unsigned i = 0; i < 8192; ++i) {
        uint32_t r = next(seed);
        bool flush = r % 11 == 0;
        bool seek = !flush && r % 7 == 0;
        bool hidden = !flush && !seek && r % 13 == 0;
        unsigned char code = hidden ? HIDDEN : QUEUED;
        if (seek && r % 3 == 0) code = SEEK_DRAIN;
        if (!flush && r % 5 == 0) code = (r >> 8) & 1 ? FAIL : FAIL_AFTER_DECODE;
        if (i < sizeof(regression)) {
            code = regression[i];
            flush = code == FLUSH || code == SEEK_EOS;
            seek = code == SEEK_DRAIN || code == SEEK_FAIL || code == SEEK_AFTER;
            if (code == SEEK_FAIL) code = FAIL;
            if (code == SEEK_AFTER) code = FAIL_AFTER_DECODE;
        }
        bool failed = code == FAIL || code == FAIL_AFTER_DECODE;
        if (seek && code != FAIL && code != SEEK_DRAIN) pending = false;
        CUVIDSOURCEDATAPACKET packet = {
            .flags = CUVID_PKT_TIMESTAMP, .timestamp = (int32_t)next(seed),
            .payload = &code, .payload_size = 1,
        };
        if (seek) packet.flags |= CUVID_PKT_DISCONTINUITY;
        if (flush) {
            packet.flags = CUVID_PKT_ENDOFSTREAM;
            if (code == SEEK_EOS || (r >> 8) & 1) packet.flags |= CUVID_PKT_DISCONTINUITY;
            packet.payload_size = 0;
            packet.payload = NULL;
        }
        p->op = QUEUED;
        p->want = last;
        unsigned shown = p->shown;
        assert(parse(p->handle, &packet) == (failed ? CUDA_ERROR_NOT_READY : CUDA_SUCCESS));
        bool advances = !failed && code != HIDDEN;
        assert(p->shown == shown + (pending && advances));
        if (advances) {
            pending = !flush;
            last = packet.timestamp;
        }
    }
}

static void *exercise(void *arg) {
    uint32_t seed = *(uint32_t *)arg;
    Peer a = {.codec = cudaVideoCodec_VP9}, b = {.codec = cudaVideoCodec_VP9};
    a.other = &b;
    b.other = &a;
    open_parser(&a);
    open_parser(&b);
    const CUvideotimestamp edges[] = {0, 1, -1, LLONG_MIN, LLONG_MAX};
    for (size_t i = 0; i < sizeof(edges) / sizeof(*edges); ++i) {
        send_packet(&a, HIDDEN, edges[i]);
        send_packet(&a, VISIBLE, edges[i]);
    }
    for (unsigned i = 0; i < 8192; ++i) {
        Peer *peer = (next(&seed) >> 31) ? &a : &b;
        enum Op op = next(&seed) % (RESET + 1);
        uint64_t tag = (uint64_t)next(&seed) << 32;
        tag |= next(&seed);
        send_packet(peer, op, (CUvideotimestamp)tag);
    }
    const unsigned char pair[] = {QUEUED, REUSE};
    CUVIDSOURCEDATAPACKET packet = {
        .payload = pair, .payload_size = 1, .flags = CUVID_PKT_TIMESTAMP, .timestamp = 17,
    };
    unsigned seen = a.shown;
    assert(parse(a.handle, &packet) == CUDA_SUCCESS);
    packet.payload = pair + 1;
    assert(parse(a.handle, &packet) == CUDA_ERROR_UNKNOWN);
    assert(a.shown == seen);
    send_packet(&a, RESET, 0);
    ordered(&a, &seed);
    close_parser(&a);
    close_parser(&b);
    return NULL;
}

int main(void) {
    void *lib = dlopen("libnvcuvid.so", RTLD_NOW | RTLD_LOCAL);
    assert(lib);
    create = dlsym(lib, "cuvidCreateVideoParser");
    parse = dlsym(lib, "cuvidParseVideoData");
    destroy = dlsym(lib, "cuvidDestroyVideoParser");
    assert(create && parse && destroy);
    verify_delays(lib);
    assert(create(NULL, NULL) != CUDA_SUCCESS && parse(NULL, NULL) != CUDA_SUCCESS);
    assert(destroy(NULL) != CUDA_SUCCESS);
    cudaVideoCodec codecs[] = {cudaVideoCodec_H264, cudaVideoCodec_VP8};
    for (size_t i = 0; i < sizeof(codecs) / sizeof(*codecs); ++i) {
        Peer other = {.codec = codecs[i]};
        open_parser(&other);
        send_packet(&other, VISIBLE, LLONG_MAX);
        close_parser(&other);
    }
    CUVIDPARSERPARAMS params = {
        .CodecType = cudaVideoCodec_VP9, .ulMaxDisplayDelay = DELAY, .ulMaxNumDecodeSurfaces = 1,
    };
    CUvideoparser raw;
    assert(create(&raw, &params) == CUDA_SUCCESS);
    CUVIDSOURCEDATAPACKET empty = {0};
    assert(parse(raw, &empty) == CUDA_SUCCESS && destroy(raw) == CUDA_SUCCESS);

    uint32_t seeds[] = {0, 1, 0x7f460153, UINT32_MAX};
    pthread_t workers[4];
    for (int i = 0; i < 4; ++i) assert(!pthread_create(&workers[i], NULL, exercise, &seeds[i]));
    for (int i = 0; i < 4; ++i) assert(!pthread_join(workers[i], NULL));
    assert(!dlclose(lib));
    puts("VP9 parser contract passed");
    return 0;
}
#endif
