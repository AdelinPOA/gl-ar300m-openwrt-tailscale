"""Plays the machine on the line for scripts/bench-test.sh: counts what the router sends, sends single frames.

  line-peer.py sniff IFACE SECONDS          prints {"dhcp4":n,"dhcp6":n,"ra":n,"other":n} for received frames
  line-peer.py send IFACE arp|discover|profinet|profinet-tagged MAC
  line-peer.py self-test
"""
import json
import socket
import struct
import sys
import time

ETH_P_ALL = 3
OUTGOING = 4


def classify(frame):
    """Only what a server or router sends counts; requests of other clients are "other"."""
    pos = 12
    while frame[pos:pos + 2] in (b"\x81\x00", b"\x88\xa8"):
        pos += 4
    kind, data = frame[pos:pos + 2], frame[pos + 2:]
    if kind == b"\x08\x00" and len(data) >= 20:
        proto, data = data[9], data[(data[0] & 15) * 4:]
    elif kind == b"\x86\xdd" and len(data) >= 40:
        proto, data = data[6], data[40:]
    else:
        return "other"
    if proto == 17 and len(data) >= 8:
        port = struct.unpack("!H", data[:2])[0]
        return {67: "dhcp4", 547: "dhcp6"}.get(port, "other")
    if proto == 58 and data[:1] == b"\x86":
        return "ra"
    return "other"


def sniff(iface, seconds):
    count = {"dhcp4": 0, "dhcp6": 0, "ra": 0, "other": 0}
    sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
    sock.bind((iface, 0))
    end = time.monotonic() + seconds
    while True:
        left = end - time.monotonic()
        if left <= 0:
            break
        sock.settimeout(left)
        try:
            frame, addr = sock.recvfrom(2048)
        except socket.timeout:
            break
        except OSError:
            # The link went down and comes back; keep listening
            time.sleep(0.2)
            continue
        if addr[2] != OUTGOING:
            count[classify(frame)] += 1
    print(json.dumps(count))


def build(what, mac):
    src = bytes.fromhex(mac.replace(":", ""))
    if len(src) != 6:
        raise SystemExit("bad MAC address")
    if what == "arp":
        frame = b"\xff" * 6 + src + b"\x08\x06" + struct.pack("!HHBBH", 1, 0x0800, 6, 4, 1)
        frame += src + bytes(4) + bytes(6) + socket.inet_aton("192.168.77.1")
    elif what in ("profinet", "profinet-tagged"):
        # Controllers send their cyclic data with priority 6 in a tag with VLAN ID 0
        tag = b"\x81\x00\xc0\x00" if what == "profinet-tagged" else b""
        frame = b"\x01\x0e\xcf\x00\x00\x00" + src + tag + b"\x88\x92\xc0\x00"
    elif what == "discover":
        bootp = struct.pack("!BBBBIHH", 1, 1, 6, 0, 0x504F4101, 0, 0x8000) + bytes(16) + src + bytes(10 + 192)
        udp_data = bootp + b"\x63\x82\x53\x63" + b"\x35\x01\x01" + b"\xff"
        udp = struct.pack("!HHHH", 68, 67, 8 + len(udp_data), 0) + udp_data
        head = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(udp), 0, 0, 64, 17, 0, bytes(4), b"\xff" * 4)
        total = sum(struct.unpack("!10H", head))
        total = (total & 0xFFFF) + (total >> 16)
        total = (total & 0xFFFF) + (total >> 16)
        head = head[:10] + struct.pack("!H", 0xFFFF - total) + head[12:]
        frame = b"\xff" * 6 + src + b"\x08\x00" + head + udp
    else:
        raise SystemExit(__doc__)
    return frame.ljust(60, b"\0")


def send(iface, what, mac):
    frame = build(what, mac)
    sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW)
    sock.bind((iface, 0))
    sock.send(frame)


def udp4(sport, dport, vlan=b""):
    udp = struct.pack("!HHHH", sport, dport, 8, 0)
    ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(udp), 0, 0, 64, 17, 0, bytes(4), b"\xff" * 4)
    return b"\xff" * 6 + b"\x02" + bytes(5) + vlan + b"\x08\x00" + ip + udp


def ip6(proto, payload):
    head = struct.pack("!IHBB16s16s", 0x60000000, len(payload), proto, 255, bytes(16), bytes(16))
    return b"\x33\x33" + bytes(4) + b"\x02" + bytes(5) + b"\x86\xdd" + head + payload


def self_test():
    arp = b"\xff" * 6 + b"\x02" + bytes(5) + b"\x08\x06" + bytes(28)
    cases = [
        ("DHCP server answer", udp4(67, 68), "dhcp4"),
        ("DHCP server answer with a VLAN tag", udp4(67, 68, b"\x81\x00\x00\x05"), "dhcp4"),
        ("DHCP request of another client", udp4(68, 67), "other"),
        ("DHCPv6 server answer", ip6(17, struct.pack("!HHHH", 547, 546, 8, 0)), "dhcp6"),
        ("router advertisement", ip6(58, bytes([134, 0, 0, 0])), "ra"),
        ("neighbour solicitation", ip6(58, bytes([135, 0, 0, 0])), "other"),
        ("ARP", arp, "other"),
        ("truncated frame", bytes(10), "other"),
        ("truncated DHCP frame", udp4(67, 68)[:36], "other"),
    ]
    bad = 0
    for name, frame, want in cases:
        got = classify(frame)
        if got != want:
            bad = 1
            print("[FAIL] %s: %s instead of %s" % (name, got, want), file=sys.stderr)
    for what, want in (("profinet", "8892c000"), ("profinet-tagged", "8100c0008892c000")):
        got = build(what, "02:00:00:00:00:01")
        if len(got) != 60 or not got[12:].startswith(bytes.fromhex(want)):
            bad = 1
            print("[FAIL] %s frame: %s" % (what, got.hex()), file=sys.stderr)
    return bad


if __name__ == "__main__":
    if sys.argv[1:] == ["self-test"]:
        sys.exit(self_test())
    if len(sys.argv) == 4 and sys.argv[1] == "sniff":
        sniff(sys.argv[2], float(sys.argv[3]))
    elif len(sys.argv) == 5 and sys.argv[1] == "send":
        send(*sys.argv[2:])
    else:
        sys.exit(__doc__)
