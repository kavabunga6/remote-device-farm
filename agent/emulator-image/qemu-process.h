#pragma once
#include <limits.h>
#include <stdbool.h>
#include <string.h>
#include <unistd.h>

static bool is_emulator(const char *path) {
    const char *name = strrchr(path, '/');
    return name && (!strcmp(name, "/qemu-system-x86_64-headless") ||
                    !strcmp(name, "/qemu-system-x86_64"));
}

// Helpers such as netsimd and crashpad may inherit the child environment.
// Do not initialize Xlib or change any lookups in those processes.
static bool emulator_process(void) {
    char path[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", path, sizeof(path));
    if (n <= 0 || (size_t)n >= sizeof(path)) return false;
    path[n] = '\0';
    return is_emulator(path);
}
