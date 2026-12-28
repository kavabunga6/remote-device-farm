#pragma once

#include "stream.h"
#include <condition_variable>
#include <mutex>

namespace rdf {
// The HTTP/2 reader keeps draining while the encoder opens or waits for stdout.
// A key request stays pending even if a newer image replaces a queued one.
class Latest {
    std::mutex mutex;
    std::condition_variable changed;
    Image slot;
    bool pending = false, force = false, stopped = false, failed = false;
public:
    void offer(Image& input) {
        std::lock_guard<std::mutex> guard(mutex);
        std::swap(slot, input);
        pending = true;
        changed.notify_one();
    }
    void requestKey() {
        std::lock_guard<std::mutex> guard(mutex);
        force = true;
        changed.notify_one();
    }
    bool take(Image& current, bool& key) {
        std::unique_lock<std::mutex> guard(mutex);
        changed.wait(guard, [&] { return pending || force || stopped; });
        if (stopped) return false;
        if (pending) std::swap(slot, current);
        else {
            current.timestamp = nowUs();
            current.transferUs = 0; // A key request is not a new sample.
        }
        key = force;
        force = pending = false;
        return true;
    }
    void stop(bool error = false) {
        std::lock_guard<std::mutex> guard(mutex);
        failed |= error;
        stopped = true;
        changed.notify_one();
    }
    bool error() {
        std::lock_guard<std::mutex> guard(mutex);
        return failed;
    }
};

void encode(Latest& queue);
} // namespace rdf
