#!/bin/sh
# Browser workers use one dedicated rdfb<11 hex> bridge per session.
# This policy does not alter the Android rdfe/rdfm chains, routes or sysctls.
# Apply after Docker starts, before accepting browser sessions. Serialize apply
# operations. A failed/interrupted apply leaves DROP guards in place.
# IPv4 public destinations are allowed only through a physical default uplink;
# directly connected networks and special-use ranges remain blocked. IPv6
# application egress is denied; local Neighbor Discovery and host-initiated
# control replies may pass.
set -eu

IPT=${IPTABLES:-iptables}
IP6T=${IP6TABLES:-ip6tables}
IP=${IP_COMMAND:-ip}
SYS=${RDF_BROWSER_SYS_CLASS_NET:-/sys/class/net}
FILTER4=${RDF_BROWSER_BRIDGE_FILTER4:-/proc/sys/net/bridge/bridge-nf-call-iptables}
FILTER6=${RDF_BROWSER_BRIDGE_FILTER6:-/proc/sys/net/bridge/bridge-nf-call-ip6tables}
FWD=RDF-BROWSER
INP=RDF-BROWSER-INPUT
GUARD=RDF-BROWSER-APPLY-GUARD

need_root() { [ "$(id -u)" -eq 0 ] || { echo 'run as root' >&2; exit 1; }; }
fail() { echo "$1" >&2; exit 1; }
ipt() { "$ACTIVE_IPT" -w 10 "$@"; }

check_hooks() {
  ipt -S DOCKER-USER >/dev/null
  ipt -S INPUT >/dev/null
  # A later jump could be bypassed by an earlier ACCEPT, including an old flow.
  first=$(ipt -S FORWARD | awk '$1 == "-A" { print; exit }')
  [ "$first" = '-A FORWARD -j DOCKER-USER' ] || fail 'DOCKER-USER must be the first FORWARD rule'
  ipt -C FORWARD -j DOCKER-USER >/dev/null
}

preflight() {
  [ "$(cat "$FILTER4" 2>/dev/null)" = 1 ] || fail 'IPv4 bridge filtering must already be enabled'
  [ "$(cat "$FILTER6" 2>/dev/null)" = 1 ] || fail 'IPv6 bridge filtering must already be enabled'
  version4=$("$IPT" --version)
  version6=$("$IP6T" --version)
  case "$version4" in *'(nf_tables)'*) backend4=nft ;; *'(legacy)'*) backend4=legacy ;; *) fail 'unrecognized IPv4 firewall backend' ;; esac
  case "$version6" in *'(nf_tables)'*) backend6=nft ;; *'(legacy)'*) backend6=legacy ;; *) fail 'unrecognized IPv6 firewall backend' ;; esac
  [ "$backend4" = "$backend6" ] || fail 'IPv4 and IPv6 firewall backends differ'
  ACTIVE_IPT=$IPT; check_hooks
  ACTIVE_IPT=$IP6T; check_hooks

  defaults=$("$IP" -4 -o route show default)
  [ "$(printf '%s\n' "$defaults" | awk 'NF { n++ } END { print n+0 }')" = 1 ] || fail 'exactly one IPv4 default route is required'
  case "$defaults" in default\ * ) : ;; *) fail 'invalid IPv4 default route' ;; esac
  case " $defaults " in *' nexthop '*) fail 'multipath default routes require a separate policy' ;; esac
  WAN=$(printf '%s\n' "$defaults" | awk '{ for (i=1;i<NF;i++) if ($i=="dev") { print $(i+1); n++ } } END { if (n!=1) exit 1 }') || fail 'missing default uplink'
  printf '%s\n' "$WAN" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$' || fail 'invalid uplink interface'
  [ -d "$SYS/$WAN/device" ] && [ ! -e "$SYS/$WAN/bridge" ] && [ ! -e "$SYS/$WAN/tun_flags" ] &&
    [ "$(cat "$SYS/$WAN/type" 2>/dev/null)" = 1 ] || fail 'the default uplink must be a physical Ethernet interface'
  route=$("$IP" -4 -o route get 1.1.1.1)
  selected=$(printf '%s\n' "$route" | awk '{ for(i=1;i<NF;i++) if($i=="dev") { print $(i+1); n++ } } END { if(n!=1) exit 1 }') || fail 'ambiguous effective uplink'
  [ "$selected" = "$WAN" ] || fail 'effective public route differs from the default uplink'

  # Include connected public LAN ranges too, rather than relying only on RFC1918.
  connected=$("$IP" -4 -o route show table all scope link)
  CONNECTED=$(printf '%s\n' "$connected" | awk '
    function valid(s, a,n,i,p) {
      n=split(s,a,"/"); if(n>2 || n<1) return 0;
      if(n==2 && (a[2]!~/^[0-9]+$/ || a[2]<1 || a[2]>32)) return 0;
      p=split(a[1],b,"[.]"); if(p!=4) return 0;
      for(i=1;i<=4;i++) if(b[i]!~/^[0-9]+$/ || b[i]>255 || (length(b[i])>1 && substr(b[i],1,1)=="0")) return 0;
      return 1;
    }
    NF { if(++count>256) exit 1; s=($1=="broadcast" ? $2 : $1); if(!valid(s)) exit 1; print s }
  ') || fail 'invalid or excessive connected IPv4 routes'
  [ -n "$CONNECTED" ] || fail 'no connected IPv4 networks were found'
}

unhook() {
  while ipt -D DOCKER-USER -i 'rdfb+' -j "$FWD" 2>/dev/null; do :; done
  while ipt -D INPUT -i 'rdfb+' -j "$INP" 2>/dev/null; do :; done
}
clear_guards() {
  while ipt -D DOCKER-USER -i 'rdfb+' -m comment --comment "$GUARD" -j DROP 2>/dev/null; do :; done
  while ipt -D INPUT -i 'rdfb+' -m comment --comment "$GUARD" -j DROP 2>/dev/null; do :; done
}
flush_chain() {
  if ! ipt -S "$1" >/dev/null 2>&1; then ipt -N "$1"; fi
  ipt -F "$1"
}

apply() {
  preflight
  # Both protocol families are guarded before any managed chain is flushed.
  for ACTIVE_IPT in "$IPT" "$IP6T"; do
    ipt -I DOCKER-USER 1 -i 'rdfb+' -m comment --comment "$GUARD" -j DROP
    ipt -I INPUT 1 -i 'rdfb+' -m comment --comment "$GUARD" -j DROP
  done
  for ACTIVE_IPT in "$IPT" "$IP6T"; do
    flush_chain "$FWD"
    flush_chain "$INP"
    ipt -A "$INP" -m conntrack --ctstate INVALID -j DROP
    # Never grandfather worker-originated ORIGINAL or RELATED flows to the host.
    ipt -A "$INP" -m conntrack --ctstate ESTABLISHED --ctdir REPLY -j ACCEPT
    if [ "$ACTIVE_IPT" = "$IP6T" ]; then
      # RFC 4861: NS/NA are local-link control messages (code 0, hop limit 255).
      # They are untracked, not ESTABLISHED replies. Host-to-worker IPv6 needs
      # them for address resolution. No RA, redirect or forwarded IPv6 is allowed.
      ipt -A "$INP" -p ipv6-icmp --icmpv6-type 135/0 -m hl --hl-eq 255 -j ACCEPT
      ipt -A "$INP" -p ipv6-icmp --icmpv6-type 136/0 -m hl --hl-eq 255 -j ACCEPT
    fi
    ipt -A "$INP" -j DROP
    ipt -A "$FWD" -m conntrack --ctstate INVALID -j DROP
  done
  ACTIVE_IPT=$IPT
  for destination in \
    0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 \
    172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 \
    198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4 \
    $CONNECTED; do
    ipt -A "$FWD" -d "$destination" -j DROP
  done
  # Any bridge, tunnel or alternate route fails closed, regardless of its name.
  ipt -A "$FWD" -o "$WAN" -j RETURN
  ipt -A "$FWD" -j DROP
  ACTIVE_IPT=$IP6T
  ipt -A "$FWD" -j DROP
  for ACTIVE_IPT in "$IPT" "$IP6T"; do
    unhook
    ipt -I DOCKER-USER 1 -i 'rdfb+' -j "$FWD"
    ipt -I INPUT 1 -i 'rdfb+' -j "$INP"
  done
  # Clear old and current guards only after BOTH complete policies are hooked.
  for ACTIVE_IPT in "$IPT" "$IP6T"; do clear_guards; done
}

remove() {
  # Removing an in-use perimeter is never an implicit recovery operation.
  for interface in "$SYS"/rdfb*; do
    [ ! -e "$interface" ] || fail 'finish all browser workers and remove their bridges before removing this policy'
  done
  for ACTIVE_IPT in "$IPT" "$IP6T"; do
    unhook
    clear_guards
    for chain in "$FWD" "$INP"; do
      if ipt -S "$chain" >/dev/null 2>&1; then ipt -F "$chain"; ipt -X "$chain"; fi
    done
  done
}

status() {
  for ACTIVE_IPT in "$IPT" "$IP6T"; do
    "$ACTIVE_IPT" --version
    ipt -S DOCKER-USER
    ipt -S INPUT
    ipt -L "$FWD" -n -v --line-numbers
    ipt -L "$INP" -n -v --line-numbers
  done
}

case "${1:-}" in
  apply) need_root; apply; echo 'browser firewall installed' ;;
  remove) need_root; remove; echo 'browser firewall removed' ;;
  status) need_root; status ;;
  *) echo "usage: $0 apply|status|remove" >&2; exit 2 ;;
esac
