// sendpn IFACE FRAMEID: sends one PROFINET frame (test helper for test-otstatic.sh)
package main

import (
	"net"
	"os"
	"strconv"
	"syscall"
)

func main() {
	ifc, err := net.InterfaceByName(os.Args[1])
	if err != nil {
		panic(err)
	}
	id, err := strconv.ParseUint(os.Args[2], 16, 16)
	if err != nil {
		panic(err)
	}
	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, 0)
	if err != nil {
		panic(err)
	}
	frame := make([]byte, 60)
	copy(frame, []byte{0x01, 0x0e, 0xcf, 0, 0, 0})
	copy(frame[6:], ifc.HardwareAddr)
	copy(frame[12:], []byte{0x88, 0x92, byte(id >> 8), byte(id)})
	if err := syscall.Sendto(fd, frame, 0, &syscall.SockaddrLinklayer{Ifindex: ifc.Index, Halen: 6}); err != nil {
		panic(err)
	}
}
