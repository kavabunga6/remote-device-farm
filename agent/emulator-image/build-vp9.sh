#!/bin/sh
# Build and exercise the real dynamic link path, even on a builder without a GPU.
# The NVIDIA runtime provides libnvcuvid.so.1. Never ship this test driver.
set -eu
# Resolve the compiler from the signed Ubuntu packages in tmpfs. No package
# scripts, distribution upgrade or compiler tree in the image layers.
root=
if [ "${1-}" = --unpack ]; then
  root=/tmp/compiler
  for archive in /var/cache/apt/archives/*.deb; do
    dpkg-deb --extract "$archive" "$root"
  done
  export PATH="$root/usr/bin:$PATH"
  export LD_LIBRARY_PATH="$root/usr/lib/$(gcc -dumpmachine)"
fi
cc_hardened() {
  gcc ${root:+--sysroot="$root"} -static-libgcc -std=c11 -O2 -Wall -Wextra -Werror -fstack-protector-strong \
    -Wl,-z,relro,-z,now,-z,defs "$@"
}
cc_hardened -fPIC -shared -DTEST_DRIVER test-vp9-parser.c \
  -Wl,-soname,libnvcuvid.so.1 -o libnvcuvid.so.1
cc_hardened -fPIC -shared vp9-parser.c -o libnvcuvid.so \
  -Wl,--no-as-needed ./libnvcuvid.so.1 -Wl,--as-needed -ldl
cc_hardened test-vp9-parser.c -o test-vp9-parser -pthread -ldl
LD_LIBRARY_PATH="$PWD" ./test-vp9-parser

cc_hardened -fPIC -shared modem-loopback.c -o modem-loopback.so -ldl
cc_hardened test-modem-loopback.c -o test-modem-loopback -ldl
./test-modem-loopback

cc_hardened -fPIC -shared x11-threads.c -o x11-threads.so -ldl
cc_hardened -DTEST_XLIB -rdynamic x11-threads.c -o test-x11-threads -ldl
./test-x11-threads
