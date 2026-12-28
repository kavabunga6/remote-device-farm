// The headless emulator uses the same X display from multiple threads.
// Xlib 1.7 (Ubuntu 22.04) requires XInitThreads before the first Xlib call.
// Use only the Xlib already linked by QEMU. No new library search path.
#define _GNU_SOURCE
#include "qemu-process.h"
#include <dlfcn.h>
#include <stdio.h>

typedef int (*Initialize)(void);
static bool initialize(bool emulator) {
    if (!emulator) return false;
    Initialize init = dlsym(RTLD_DEFAULT, "XInitThreads");
    return init && init() != 0;
}

__attribute__((constructor))
static void start(void) {
    bool emulator = emulator_process();
    if (initialize(emulator)) fputs("rdf-emulator: Xlib threads ready\n", stderr);
    else if (emulator) fputs("rdf-emulator: Xlib thread initialization unavailable\n", stderr);
}

#ifdef TEST_XLIB
#include <assert.h>

static int attempts;
int XInitThreads(void) {
    return ++attempts == 1;
}

int main(void) {
    assert(!attempts && !initialize(false) && !attempts);
    assert(initialize(true) && attempts == 1);
    assert(!initialize(true) && attempts == 2);
    return 0;
}
#endif
