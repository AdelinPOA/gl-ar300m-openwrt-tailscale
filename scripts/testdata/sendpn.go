// Sends one test frame for test-otstatic.sh:
//
//	sendpn [-tags N] IFACE FRAMEID           PROFINET frame, FRAMEID in hex
//	sendpn [-tags N] IFACE ping MAC SRC DST  ICMP echo request
//	sendpn IFACE dhcp4|dhcp6|ra              what only a DHCP server or a router sends
//
// -tags adds priority tags (802.1Q with VLAN ID 0), as PROFINET controllers do.
package main

import (
	"encoding/binary"
	"flag"
	"net"
	"strconv"
	"syscall"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func checksum(b []byte) uint16 {
	sum := uint32(0)
	for i := 0; i < len(b); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(b[i:]))
	}
	for sum > 0xffff {
		sum = sum>>16 + sum&0xffff
	}
	return ^uint16(sum)
}

func ip4(proto byte, src, dst string, payload []byte) []byte {
	h := make([]byte, 20)
	h[0], h[8], h[9] = 0x45, 64, proto
	binary.BigEndian.PutUint16(h[2:], uint16(20+len(payload)))
	copy(h[12:], net.ParseIP(src).To4())
	copy(h[16:], net.ParseIP(dst).To4())
	binary.BigEndian.PutUint16(h[10:], checksum(h))
	return append(h, payload...)
}

func ip6(next byte, payload []byte) []byte {
	h := make([]byte, 40)
	h[0], h[5], h[6], h[7] = 0x60, byte(len(payload)), next, 255
	copy(h[8:], net.ParseIP("fe80::1"))
	copy(h[24:], net.ParseIP("ff02::1"))
	return append(h, payload...)
}

func udp(sport, dport uint16) []byte {
	b := binary.BigEndian.AppendUint16(nil, sport)
	b = binary.BigEndian.AppendUint16(b, dport)
	return append(b, 0, 8, 0, 0)
}

func main() {
	tags := flag.Int("tags", 0, "number of priority tags")
	flag.Parse()
	ifc, err := net.InterfaceByName(flag.Arg(0))
	check(err)

	dst := net.HardwareAddr{0xff, 0xff, 0xff, 0xff, 0xff, 0xff}
	var kind uint16
	var data []byte
	switch what := flag.Arg(1); what {
	case "ping":
		dst, err = net.ParseMAC(flag.Arg(2))
		check(err)
		echo := []byte{8, 0, 0, 0, 0, 1, 0, 1}
		binary.BigEndian.PutUint16(echo[2:], checksum(echo))
		kind, data = 0x0800, ip4(1, flag.Arg(3), flag.Arg(4), echo)
	case "dhcp4":
		kind, data = 0x0800, ip4(17, "10.9.0.1", "255.255.255.255", udp(67, 68))
	case "dhcp6":
		kind, data = 0x86dd, ip6(17, udp(547, 546))
	case "ra":
		kind, data = 0x86dd, ip6(58, []byte{134, 0, 0, 0, 64, 0, 7, 8, 0, 0, 0, 0, 0, 0, 0, 0})
	default:
		id, err := strconv.ParseUint(what, 16, 16)
		check(err)
		dst = net.HardwareAddr{0x01, 0x0e, 0xcf, 0, 0, 0}
		kind, data = 0x8892, []byte{byte(id >> 8), byte(id)}
	}

	frame := append(append([]byte{}, dst...), ifc.HardwareAddr...)
	for i := 0; i < *tags; i++ {
		frame = append(frame, 0x81, 0x00, 0xc0, 0x00) // priority 6, VLAN ID 0
	}
	frame = append(binary.BigEndian.AppendUint16(frame, kind), data...)
	for len(frame) < 60 {
		frame = append(frame, 0)
	}

	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, 0)
	check(err)
	check(syscall.Sendto(fd, frame, 0, &syscall.SockaddrLinklayer{Ifindex: ifc.Index, Halen: 6}))
}
