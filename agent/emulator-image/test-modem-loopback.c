// Build this as a separate unit test so the same predicate is exercised
// even on builders with a routable IPv6 address.
#include "modem-loopback.c"
#include <assert.h>
#include <stdio.h>
#include <arpa/inet.h>

static unsigned attempts;
static int response;
static bool permitted;
static bool eligible(void) { return permitted; }

static int simulate(const char *node, const char *service, const struct addrinfo *hints,
                    struct addrinfo **result) {
    (void)result;
    if (!attempts++) return response;
    assert(attempts == 2 && !strcmp(node, "::1") && !strcmp(service, "23456"));
    assert(hints->ai_family == AF_INET6 && hints->ai_socktype == SOCK_STREAM);
    assert(hints->ai_flags == (AI_CANONNAME | AI_NUMERICHOST | AI_NUMERICSERV));
    return EAI_AGAIN;
}

int main(void) {
    assert(!emulator_process());
    assert(!is_emulator("/emulator/netsimd") && !is_emulator("/qemu-system-x86_64-host"));
    assert(is_emulator("/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless"));
    assert(is_emulator("/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64"));
    struct addrinfo hints = {.ai_flags = AI_CANONNAME | AI_ADDRCONFIG, .ai_socktype = SOCK_STREAM};
    assert(!modem_lookup(NULL, "5555", &hints));
    assert(!modem_lookup("::1", NULL, &hints));
    assert(!modem_lookup("::1", "5555", NULL));
    const char *names[] = {"localhost", "::", "::2", "127.0.0.1", "::ffff:127.0.0.1", "192.0.2.1", "not-a-host"};
    for (size_t i = 0; i < sizeof(names) / sizeof(*names); ++i)
        assert(!modem_lookup(names[i], "23000", &hints));
    const char *bad[] = {"", "-1", " 80", "1a", "+12", "000001", "0", "99999", "http"};
    for (size_t i = 0; i < sizeof(bad) / sizeof(*bad); ++i)
        assert(!modem_lookup("::1", bad[i], &hints));
    for (unsigned port = 0; port <= 65536; ++port) {
        char service[8];
        snprintf(service, sizeof(service), "%u", port);
        hints.ai_family = port & 1 ? AF_UNSPEC : AF_INET6;
        hints.ai_flags = AI_CANONNAME | AI_ADDRCONFIG | (port & 2 ? AI_V4MAPPED : 0);
        assert(modem_lookup("::1", service, &hints) == (port > 0 && port < 65536));
        hints.ai_flags |= AI_PASSIVE;
        assert(!modem_lookup("::1", service, &hints));
    }
    hints.ai_flags = AI_CANONNAME | AI_ADDRCONFIG;
    hints.ai_family = AF_INET;
    assert(!modem_lookup("::1", "23456", &hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_DGRAM;
    assert(!modem_lookup("::1", "23456", &hints));
    hints.ai_socktype = SOCK_STREAM;
    struct addrinfo *res = NULL;
    const int codes[] = {0, EAI_NONAME, EAI_ADDRFAMILY, EAI_MEMORY, EAI_SYSTEM, EAI_FAIL, EAI_AGAIN};
    for (unsigned i = 0; i < 2; ++i) {
        permitted = i;
        for (size_t j = 0; j < sizeof(codes) / sizeof(*codes); ++j) {
            attempts = 0;
            response = codes[j];
            bool retry = permitted && (response == EAI_NONAME || response == EAI_ADDRFAMILY);
            int rc = with_loopback(simulate, eligible, "::1", "23456", &hints, &res);
            assert(rc == (retry ? EAI_AGAIN : response));
            assert(attempts == (retry ? 2u : 1u));
            assert(hints.ai_flags == (AI_CANONNAME | AI_ADDRCONFIG) && hints.ai_family == AF_UNSPEC);
        }
    }
    hints.ai_flags = AI_CANONNAME | AI_NUMERICHOST | AI_NUMERICSERV;
    assert(!getaddrinfo("::1", "23456", &hints, &res));
    assert(res && res->ai_family == AF_INET6 && res->ai_socktype == SOCK_STREAM);
    struct sockaddr_in6 *target = (struct sockaddr_in6 *)res->ai_addr;
    assert(IN6_IS_ADDR_LOOPBACK(&target->sin6_addr) && ntohs(target->sin6_port) == 23456);
    freeaddrinfo(res);
    puts("Numeric IPv6 loopback contract passed");
    return 0;
}
