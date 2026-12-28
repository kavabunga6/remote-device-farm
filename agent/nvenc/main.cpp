#include "encoder.h"

#include <curl/curl.h>
extern "C" {
#include <libavutil/log.h>
}
#include <atomic>
#include <cerrno>
#include <csignal>
#include <cstdio>
#include <fcntl.h>
#include <functional>
#include <string>
#include <thread>
#include <unistd.h>

namespace {
using namespace rdf;

static_assert(std::atomic<bool>::is_always_lock_free);
std::atomic<bool> stopping{false};
void requestStop(int) { stopping.store(true, std::memory_order_relaxed); }

bool nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

struct Capture {
    CURL* http = curl_easy_init();
    CURLM* multi = curl_multi_init();
    curl_slist* headers = nullptr;
    bool attached = false, verified = false, hasFrame = false;
    uint64_t messageStart = nowUs();
    FrameFile file;
    const Request request;
    GrpcStream stream;
    Capture(std::string_view host, Limits bounds) : file(host), request(screenshotRequest(bounds)), stream(bounds) {}

    ~Capture() {
        if (attached) curl_multi_remove_handle(multi, http);
        if (http) curl_easy_cleanup(http);
        if (multi) curl_multi_cleanup(multi);
        curl_slist_free_all(headers);
    }

    bool configure(const std::string& url) {
        if (!file.ready() || !http || !multi) return false;
        for (auto line : {"Content-Type: application/grpc", "TE: trailers", "Expect:"}) {
            auto* next = curl_slist_append(headers, line);
            if (!next) return false;
            headers = next;
        }
        // Never consult HTTP_PROXY, credentials or redirects for a management RPC.
        return curl_easy_setopt(http, CURLOPT_URL, url.c_str()) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_PROTOCOLS_STR, "http") == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_PROXY, "") == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_FOLLOWLOCATION, 0L) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_HTTP_VERSION, CURL_HTTP_VERSION_2_PRIOR_KNOWLEDGE) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_CONNECTTIMEOUT_MS, 4000L) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_NOSIGNAL, 1L) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_HTTPHEADER, headers) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_POSTFIELDSIZE, long(request.size())) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_POSTFIELDS, reinterpret_cast<const char*>(request.data())) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_WRITEFUNCTION, &Capture::receive) == CURLE_OK &&
               curl_easy_setopt(http, CURLOPT_WRITEDATA, this) == CURLE_OK &&
               (attached = curl_multi_add_handle(multi, http) == CURLM_OK);
    }

    bool validResponse() {
        long status = 0, version = 0;
        char* type = nullptr;
        return curl_easy_getinfo(http, CURLINFO_RESPONSE_CODE, &status) == CURLE_OK && status == 200 &&
               curl_easy_getinfo(http, CURLINFO_HTTP_VERSION, &version) == CURLE_OK && version == CURL_HTTP_VERSION_2_0 &&
               curl_easy_getinfo(http, CURLINFO_CONTENT_TYPE, &type) == CURLE_OK && type &&
               (!std::strcmp(type, "application/grpc") || !std::strcmp(type, "application/grpc+proto"));
    }

    static size_t receive(char* data, size_t size, size_t count, void* user) noexcept {
        auto& self = *static_cast<Capture*>(user);
        if (!self.verified && !(self.verified = self.validResponse())) return 0;
        try {
            if (self.hasFrame && self.stream.complete()) self.messageStart = nowUs();
            if (size != 1 || !self.stream.receive(reinterpret_cast<uint8_t*>(data), count)) return 0;
        } catch (...) {
            return 0;
        }
        return count;
    }

    bool run(Latest& queue, FrameProgress& progress) {
        curl_waitfd input{STDIN_FILENO, CURL_WAIT_POLLIN, 0};
        int running = 0;
        while (!stopping.load(std::memory_order_relaxed) && !queue.error()) {
            if (curl_multi_perform(multi, &running) != CURLM_OK || !running) {
                int remaining;
                if (auto* msg = curl_multi_info_read(multi, &remaining); msg && msg->msg == CURLMSG_DONE) {
                    std::fprintf(stderr, "nvenc.grpc %d\n", int(msg->data.result));
                }
                break;
            }
            if (auto* image = stream.drain()) {
                auto result = file.snapshot(*image);
                auto delivery = progress.observe(*image, result);
                if (delivery == Delivery::fail) break;
                if (delivery == Delivery::renew) return true;
                if (hasFrame || result == Snapshot::ok) messageStart = image->timestamp;
                hasFrame = result == Snapshot::ok;
                if (delivery == Delivery::publish) queue.offer(*image);
            }
            // Static screens may stay silent indefinitely. Bound first/partial messages.
            if ((!hasFrame || !stream.complete()) && nowUs() - messageStart > 10000000) {
                std::fputs("nvenc.timeout\n", stderr);
                break;
            }
            input.revents = 0;
            if (curl_multi_poll(multi, &input, 1, 200, nullptr) != CURLM_OK) break;
            if (input.revents) {
                char keys[256];
                ssize_t n = read(STDIN_FILENO, keys, sizeof keys);
                if (n > 0) {
                    if (std::memchr(keys, 'K', n)) queue.requestKey();
                } else if (!n || (errno != EAGAIN && errno != EINTR)) {
                    break; // Parent closed its control pipe, even on a static screen.
                }
            }
        }
        return false;
    }
};

int start(const char* host, Limits bounds) {
    const auto url = std::string("http://") + host +
        ":8554/android.emulation.control.EmulatorController/streamScreenshot";
    FrameProgress progress;
    Latest queue;
    std::thread worker(encode, std::ref(queue));
    try {
        while (!stopping.load(std::memory_order_relaxed) && !queue.error()) {
            Capture capture(host, bounds);
            if (!capture.configure(url)) {
                std::fputs("nvenc.curl\n", stderr);
                break;
            }
            // Only a frozen framebuffer can ask for a new subscription.
            // Close the current RPC first. Keep the encoder, timestamps and
            // keyframe requests alive while the new subscription opens.
            if (!capture.run(queue, progress)) break;
        }
    } catch (...) {
        std::fputs("nvenc.capture\n", stderr);
    }
    queue.stop();
    worker.join();
    // Any end of an ongoing stream requires fallback by the supervisor.
    return stopping.load(std::memory_order_relaxed) ? 0 : 1;
}
} // namespace

int main(int argc, char** argv) {
    rdf::Limits bounds{};
    if (argc != 3 || !rdf::validHost(argv[1]) || !rdf::parseLimits(argv[2], bounds)) return 2;
    av_log_set_level(AV_LOG_QUIET);
    if (std::signal(SIGTERM, requestStop) == SIG_ERR || std::signal(SIGPIPE, SIG_IGN) == SIG_ERR ||
        !nonblocking(STDIN_FILENO) || !nonblocking(STDOUT_FILENO) ||
        curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return 1;
    int status = 1;
    try {
        status = start(argv[1], bounds);
    } catch (...) {
        std::fputs("nvenc.init\n", stderr);
    }
    curl_global_cleanup();
    return status;
}
