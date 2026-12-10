#!/bin/sh
# Fake commands only: never reads or changes a live network/firewall.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
tmp=$(mktemp -d /tmp/rdf-browser-firewall-test.XXXXXXXX)
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT
mkdir -p "$tmp/net/eth0/device"
printf '1\n' > "$tmp/net/eth0/type"
printf '1\n' > "$tmp/filter4"
printf '1\n' > "$tmp/filter6"
cat > "$tmp/id" <<'ID'
#!/bin/sh
echo 0
ID
cat > "$tmp/iptables" <<'IPTABLES'
#!/bin/sh
family=4; case "$0" in *ip6tables) family=6 ;; esac
[ "${1:-}" != -w ] || shift 2
printf '%s %s\n' "$family" "$*" >> "$RDF_TEST_LOG"
case "$1" in
  --version)
    if [ "$family" = 6 ] && [ "${RDF_TEST_BACKEND:-}" = mismatch ]; then echo 'ip6tables v1.8.11 (legacy)'; else echo 'iptables v1.8.11 (nf_tables)'; fi ;;
  -S)
    if [ "${RDF_TEST_HOOK:-}" = missing6 ] && [ "$family" = 6 ] && [ "$2" = DOCKER-USER ]; then exit 1; fi
    if [ "$2" = FORWARD ]; then
      [ "${RDF_TEST_HOOK:-}" != late ] || echo '-A FORWARD -j ACCEPT'
      echo '-A FORWARD -j DOCKER-USER'
    fi ;;
  -D) exit 1 ;;
  -A)
    if [ "${RDF_TEST_FAIL:-}" = append6 ] && [ "$family" = 6 ]; then exit 1; fi
    if [ "${RDF_TEST_FAIL:-}" = ndp ] && [ "$family" = 6 ]; then
      case "$*" in *'--icmpv6-type 135/0'*) exit 1 ;; esac
    fi ;;
esac
IPTABLES
cp "$tmp/iptables" "$tmp/ip6tables"
cat > "$tmp/ip" <<'IP'
#!/bin/sh
case "$*" in
  '-4 -o route show default')
    echo 'default via 192.168.3.1 dev eth0 proto dhcp metric 100'
    [ "${RDF_TEST_ROUTE:-}" != multiple ] || echo 'default via 192.168.4.1 dev eth1'
    exit 0 ;;
  '-4 -o route get 1.1.1.1')
    if [ "${RDF_TEST_ROUTE:-}" = tunnel ]; then echo '1.1.1.1 dev wg0'; else echo '1.1.1.1 via 192.168.3.1 dev eth0 src 192.168.3.7'; fi ;;
  '-4 -o route show table all scope link')
    if [ "${RDF_TEST_ROUTE:-}" = invalid ]; then echo '999.1.1.0/24 dev eth0'; else
      echo '192.168.3.0/24 dev eth0 proto kernel scope link src 192.168.3.7'
      echo '11.22.33.0/24 dev eth0 proto kernel scope link'
      echo '172.20.0.0/16 dev arbitrary-custom-bridge proto kernel scope link'
      echo 'broadcast 192.168.3.255 dev eth0 table local proto kernel scope link'
    fi ;;
  *) exit 1 ;;
esac
IP
chmod 700 "$tmp/id" "$tmp/iptables" "$tmp/ip6tables" "$tmp/ip"
export PATH="$tmp:$PATH" IPTABLES="$tmp/iptables" IP6TABLES="$tmp/ip6tables" IP_COMMAND="$tmp/ip"
export RDF_TEST_LOG="$tmp/log" RDF_BROWSER_SYS_CLASS_NET="$tmp/net"
export RDF_BROWSER_BRIDGE_FILTER4="$tmp/filter4" RDF_BROWSER_BRIDGE_FILTER6="$tmp/filter6"
run() { sh "$here/rdf-browser-firewall.sh" "$@"; }
no_mutation() {
  if grep -Eq '^[46] -(I|A|N|F|D|X) ' "$tmp/log"; then echo 'mutation after failed preflight' >&2; exit 1; fi
}
reject_apply() {
  : > "$tmp/log"
  if run apply >/dev/null 2>&1; then echo 'invalid preflight accepted' >&2; exit 1; fi
  no_mutation
}

# 1: complete strict policies, both guards before flush, both hooks before unguard.
: > "$tmp/log"
run apply >/dev/null
awk '
  /-I .*RDF-BROWSER-APPLY-GUARD/ { if(!flush) guards++; lastguard=NR }
  / -F / { if(!flush) { flush=NR; if(guards!=4) exit 1 } }
  /^4 -A RDF-BROWSER -d 11.22.33.0\/24 -j DROP$/ { connected=NR }
  /^4 -A RDF-BROWSER -d 172.20.0.0\/16 -j DROP$/ { custom=NR }
  /^4 -A RDF-BROWSER -o eth0 -j RETURN$/ { public=NR }
  /^6 -A RDF-BROWSER -j DROP$/ { v6deny=NR }
  /-I INPUT 1 -i rdfb\+ -j RDF-BROWSER-INPUT$/ { hooks++ }
  /-D .*RDF-BROWSER-APPLY-GUARD/ { if(hooks!=2 || !v6deny) exit 1 }
  END { if(!flush || !connected || !custom || !public || connected>=public || custom>=public || !v6deny || hooks!=2) exit 1 }
' "$tmp/log"
for family in 4 6; do
  grep -Fqx "$family -A RDF-BROWSER-INPUT -m conntrack --ctstate ESTABLISHED --ctdir REPLY -j ACCEPT" "$tmp/log"
  grep -Fqx "$family -A RDF-BROWSER-INPUT -j DROP" "$tmp/log"
  grep -Fqx "$family -I DOCKER-USER 1 -i rdfb+ -j RDF-BROWSER" "$tmp/log"
done
# Only local-link NS/NA are admitted in IPv6 INPUT; neither TCP, UDP, RA nor
# redirects get an exception. Hop-limit/code constraints and final DROP matter.
for message in 135 136; do
  grep -Fqx "6 -A RDF-BROWSER-INPUT -p ipv6-icmp --icmpv6-type $message/0 -m hl --hl-eq 255 -j ACCEPT" "$tmp/log"
done
[ "$(grep -Ec '^6 -A RDF-BROWSER-INPUT .* -j ACCEPT$' "$tmp/log")" = 3 ]
[ "$(grep -Ec '^4 -A RDF-BROWSER-INPUT .* -j ACCEPT$' "$tmp/log")" = 1 ]
awk '
  /^6 -A RDF-BROWSER-INPUT .*--icmpv6-type 135\/0 / { ns=NR }
  /^6 -A RDF-BROWSER-INPUT .*--icmpv6-type 136\/0 / { na=NR }
  /^6 -A RDF-BROWSER-INPUT -j DROP$/ { deny=NR }
  END { if(!ns || !na || !deny || ns>=deny || na>=deny) exit 1 }
' "$tmp/log"
if grep -Eq 'rdfe|rdfm|RELATED|ORIGINAL|^6 .*RETURN|^4 -A RDF-BROWSER -m conntrack --ctstate ESTABLISHED' "$tmp/log"; then
  echo 'unintended exception or Android mutation' >&2; exit 1
fi

# 2: IPv6 hooks must exist and execute before anything mutates either family.
RDF_TEST_HOOK=missing6; export RDF_TEST_HOOK; reject_apply
RDF_TEST_HOOK=late; export RDF_TEST_HOOK; reject_apply
unset RDF_TEST_HOOK

# 3: both bridge filtering sysctls and backend equality are required.
printf '0\n' > "$tmp/filter6"; reject_apply; printf '1\n' > "$tmp/filter6"
RDF_TEST_BACKEND=mismatch; export RDF_TEST_BACKEND; reject_apply; unset RDF_TEST_BACKEND

# 4: ambiguous/default-tunnel/invalid routes fail before mutations.
for RDF_TEST_ROUTE in multiple tunnel invalid; do export RDF_TEST_ROUTE; reject_apply; done
unset RDF_TEST_ROUTE
mkdir "$tmp/net/eth0/bridge"; reject_apply; rmdir "$tmp/net/eth0/bridge"

# 5: failure in second-family construction retains all guards and skips unguard.
: > "$tmp/log"
RDF_TEST_FAIL=append6; export RDF_TEST_FAIL
if run apply >/dev/null 2>&1; then echo 'failed apply accepted' >&2; exit 1; fi
unset RDF_TEST_FAIL
[ "$(grep -c -- '-I .*RDF-BROWSER-APPLY-GUARD' "$tmp/log")" = 4 ]
if grep -q -- '-D .*RDF-BROWSER-APPLY-GUARD' "$tmp/log"; then echo 'guard cleared after failed apply' >&2; exit 1; fi
: > "$tmp/log"
RDF_TEST_FAIL=ndp; export RDF_TEST_FAIL
if run apply >/dev/null 2>&1; then echo 'failed NDP rule accepted' >&2; exit 1; fi
unset RDF_TEST_FAIL
[ "$(grep -c -- '-I .*RDF-BROWSER-APPLY-GUARD' "$tmp/log")" = 4 ]
if grep -q -- '-D .*RDF-BROWSER-APPLY-GUARD' "$tmp/log"; then echo 'guard cleared after failed NDP rule' >&2; exit 1; fi

# 6: remove refuses an active browser bridge; status never mutates rules.
mkdir "$tmp/net/rdfb0123456789a"
: > "$tmp/log"
if run remove >/dev/null 2>&1; then echo 'active perimeter removed' >&2; exit 1; fi
no_mutation
rmdir "$tmp/net/rdfb0123456789a"
: > "$tmp/log"; run status >/dev/null; no_mutation
echo 'browser firewall fake policy tests passed'
