// Android Emulator binds the modem to ::1 first. QEMU asks glibc to
// resolve that literal with AI_ADDRCONFIG, which excludes loopback-only
// IPv6. Its serial port never connects and the guest radio HAL spins.
// Retry only that numeric TCP loopback lookup, never a DNS name or bind.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <netdb.h>
#include "qemu-process.h"

static bool modem_lookup(const char *node, const char *service, const struct addrinfo *hints) {
    if (!node || strcmp(node, "::1") || !service || !hints) return false;
    const int required = AI_CANONNAME | AI_ADDRCONFIG;
    if ((hints->ai_flags & ~AI_V4MAPPED) != required ||
        (hints->ai_family != AF_UNSPEC && hints->ai_family != AF_INET6) ||
        hints->ai_socktype != SOCK_STREAM ||
        (hints->ai_protocol && hints->ai_protocol != IPPROTO_TCP)) return false;
    unsigned port = 0;
    for (unsigned i = 0; service[i]; i++) {
        if (i >= 5 || service[i] < '0' || service[i] > '9') return false;
        port = 10 * port + (service[i] - '0');
    }
    return port > 0 && port <= 65535;
}

typedef int (*Resolver)(const char *, const char *, const struct addrinfo *, struct addrinfo **);
static int with_loopback(Resolver resolve, bool (*eligible)(void), const char *node,
                         const char *service, const struct addrinfo *hints, struct addrinfo **result) {
    int rc = resolve(node, service, hints, result);
    if ((rc != EAI_NONAME && rc != EAI_ADDRFAMILY) ||
        !modem_lookup(node, service, hints) || !eligible()) return rc;
    struct addrinfo local = *hints;
    local.ai_family = AF_INET6;
    local.ai_flags = AI_CANONNAME | AI_NUMERICHOST | AI_NUMERICSERV;
    return resolve("::1", service, &local, result);
}

int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints,
                struct addrinfo **result) {
    Resolver resolve = dlsym(RTLD_NEXT, "getaddrinfo");
    if (!resolve) return EAI_FAIL;
    return with_loopback(resolve, emulator_process, node, service, hints, result);
}
