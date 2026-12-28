// Goldfish sends an opaque Codec2 work ID in each VP9 packet timestamp.
// NVDEC can return an older ID when a superframe has hidden alt-refs.
// Pair the ID with the driver's picture index at decode time, then return
// it when the same surface is displayed. Allow exactly one pending picture:
// even when the emulator requests zero delay (37.2.12), NVDEC can work on
// the next picture while the emulator maps the previous one.
//
// Only the emulator loads this adapter. Its DT_NEEDED libnvcuvid.so.1 supplies
// the actual decoder and every NVDEC entry point except these three parser APIs.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdbool.h>
#include <stdlib.h>
#include <ffnvcodec/dynlink_cuda.h>
#include <ffnvcodec/dynlink_nvcuvid.h>

// The FFmpeg header only defines a subset of the CUDA driver error codes.
#define INVALID_VALUE ((CUresult)1)
#define OUT_OF_MEMORY ((CUresult)2)
#define NOT_INITIALIZED ((CUresult)3)

typedef struct {
    CUvideotimestamp tag;
    int index;
    bool tagged, pending;
} Picture;

typedef struct {
    CUvideoparser driver;
    tcuvidParseVideoData *parse;
    tcuvidDestroyVideoParser *destroy;
    PFNVIDDECODECALLBACK decode;
    PFNVIDDISPLAYCALLBACK display;
    void *owner;
    Picture slots[2]; // one queued picture and the one being submitted
} Parser;

typedef struct {
    Parser *parser;
    CUvideotimestamp tag;
    bool tagged, decoded;
    Picture *submitted, *retiring;
} Submission;

// NVDEC invokes callbacks synchronously in parse(). Do not replace pUserData:
// the emulator also uses it for the sequence callback. Restore the outer scope
// after nested submissions, including failures.
static _Thread_local Submission *current;

static void reset(Parser *p) {
    p->slots[0].pending = p->slots[1].pending = false;
}

static int CUDAAPI decode(void *owner, CUVIDPICPARAMS *picture) {
    Submission *input = current;
    if (!input || input->parser->owner != owner || !picture || picture->CurrPicIdx < 0) return 0;
    Parser *p = input->parser;
    Picture *slot = NULL;
    for (unsigned i = 0; i < 2; ++i) {
        if (!p->slots[i].pending) slot = &p->slots[i];
        else if (p->slots[i].index == picture->CurrPicIdx && &p->slots[i] != input->retiring) return 0;
    }
    const bool visible = picture->CodecSpecific.vp9.showFrame;
    if (visible && (!slot || input->submitted)) return 0;
    int accepted = p->decode(owner, picture);
    if (accepted) {
        input->decoded = true;
        // A seek can also drop the old picture and immediately reuse its index.
        if (input->retiring && input->retiring->index == picture->CurrPicIdx) input->retiring->pending = false;
    }
    if (accepted && visible) {
        *slot = (Picture){input->tag, picture->CurrPicIdx, input->tagged, true};
        input->submitted = slot;
    }
    return accepted;
}

static int CUDAAPI present(void *owner, CUVIDPARSERDISPINFO *frame) {
    if (!current || current->parser->owner != owner) return 0;
    Parser *p = current->parser;
    if (!frame) return p->display(owner, NULL);  // CUVID_PKT_NOTIFY_EOS
    for (unsigned i = 0; i < 2; ++i) {
        Picture *slot = &p->slots[i];
        if (!slot->pending || slot->index != frame->picture_index) continue;
        slot->pending = false;
        CUVIDPARSERDISPINFO output = *frame;
        if (slot->tagged) output.timestamp = slot->tag;
        return p->display(owner, &output);
    }
    return 0; // a stale or duplicate surface must never complete another request
}

CUresult CUDAAPI cuvidCreateVideoParser(CUvideoparser *out, CUVIDPARSERPARAMS *params) {
    if (!out || !params) return INVALID_VALUE;
    tcuvidCreateVideoParser *create = dlsym(RTLD_NEXT, "cuvidCreateVideoParser");
    Parser *parser = calloc(1, sizeof(*parser));
    if (!parser) return OUT_OF_MEMORY;
    parser->parse = dlsym(RTLD_NEXT, "cuvidParseVideoData");
    parser->destroy = dlsym(RTLD_NEXT, "cuvidDestroyVideoParser");
    if (!create || !parser->parse || !parser->destroy) {
        free(parser);
        return NOT_INITIALIZED;
    }

    CUVIDPARSERPARAMS local = *params;
    if (params->CodecType == cudaVideoCodec_VP9 && params->pfnDecodePicture && params->pfnDisplayPicture) {
        parser->decode = params->pfnDecodePicture;
        parser->display = params->pfnDisplayPicture;
        parser->owner = params->pUserData;
        local.pfnDecodePicture = decode;
        local.pfnDisplayPicture = present;
        local.ulMaxDisplayDelay = 1;
    }
    CUresult result = create(&parser->driver, &local);
    if (result != CUDA_SUCCESS) {
        free(parser);
        return result;
    }
    *out = (CUvideoparser)parser;
    return CUDA_SUCCESS;
}

CUresult CUDAAPI cuvidParseVideoData(CUvideoparser handle, CUVIDSOURCEDATAPACKET *packet) {
    if (!handle || !packet) return INVALID_VALUE;
    Parser *parser = (Parser *)handle;
    if (!parser->display) return parser->parse(parser->driver, packet);

    Submission input = {
        .parser = parser,
        .tagged = packet->payload && packet->payload_size && (packet->flags & CUVID_PKT_TIMESTAMP),
    };
    if (input.tagged) input.tag = packet->timestamp;
    // NVDEC may still display the queued picture *inside* the seek call.
    // Keep its ID until then, even when the new packet has a payload.
    if (packet->flags & CUVID_PKT_DISCONTINUITY) {
        for (unsigned i = 0; i < 2; ++i) {
            if (parser->slots[i].pending) input.retiring = &parser->slots[i];
        }
    }
    Submission *outer = current;
    current = &input;
    CUresult result = parser->parse(parser->driver, packet);
    current = outer;
    if (input.retiring && input.retiring != input.submitted && (result == CUDA_SUCCESS || input.decoded)) {
        input.retiring->pending = false;
    }
    // A rejected input does not invalidate a picture already queued by NVDEC.
    // Roll back only our own submission. A previous display callback, if any,
    // already consumed its slot and must not be replayed.
    if (result != CUDA_SUCCESS) {
        if (input.submitted) input.submitted->pending = false;
    } else if (packet->flags & CUVID_PKT_ENDOFSTREAM) {
        reset(parser);
    }
    return result;
}

CUresult CUDAAPI cuvidDestroyVideoParser(CUvideoparser handle) {
    if (!handle) return INVALID_VALUE;
    Parser *parser = (Parser *)handle;
    CUresult result = parser->destroy(parser->driver);
    if (result == CUDA_SUCCESS) free(parser);
    return result;
}
