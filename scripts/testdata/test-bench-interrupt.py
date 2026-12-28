"""Runs bench-test.sh against stand-ins for ssh, sudo and ip. No router is needed.

Checks that it cleans up when it is stopped with Ctrl-C, that it says so when the router does not go
back to Travel, and that the LAN port case needs real data to pass.
"""
import glob
import io
import os
import signal
import subprocess
import sys
import tarfile
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FILES = ["fieldmode", "network", "dhcp", "firewall"]

# The router: remembers its mode; the LAN port states are read one after the other from a file
SSH = r'''#!/bin/sh
echo "opts: $*" >> "$BENCH_LOG"
shift_opts() { while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; *) break ;; esac; done; shift; echo "$*"; }
cmd="$(shift_opts "$@")"
echo "ssh: $cmd" >> "$BENCH_LOG"
next() { sed -n 1p "$1"; sed -i 1d "$1"; }
case "$cmd" in
*"tar -czf"*) cat "$BENCH_TMP/router.tgz" ;;
*"tar -xzf"*) cat > "$BENCH_TMP/restored.tgz" ;;
*"apply krones_machine"*) echo krones_machine > "$BENCH_TMP/mode" ;;
*switch_travel*) [ -z "$BENCH_REFUSE" ] || exit 1; echo travel > "$BENCH_TMP/mode" ;;
*"poa.guard status"*) echo '{"mode":"'"$(cat "$BENCH_TMP/mode")"'","eth1_carrier":0,"last_error":"","switch_pos":"unknown"}' ;;
*poa-lan-guard.json*) echo '{"state":"'"$(next "$BENCH_TMP/lan")"'"}' ;;
*poa-version*) echo 0.0.0 ;;
esac
'''
SUDO = '''#!/bin/sh
echo "sudo: $*" >> "$BENCH_LOG"
case "$*" in *" sniff "*) sed -n 1p "$BENCH_TMP/sniff"; sed -i 1d "$BENCH_TMP/sniff" ;; esac
'''
IP = '#!/bin/sh\necho "ip: $*" >> "$BENCH_LOG"\ncase "$*" in *"route get"*) echo "192.168.8.1 dev wlan-test src 192.168.8.2" ;; esac\n'

QUIET = '{"dhcp4":0,"dhcp6":0,"ra":0}\n'
LAN_STATES = "down listening listening open down listening isolated down open isolated down open isolated"


def write(path, text, mode=0o644):
    with open(path, "w") as f:
        f.write(text)
    os.chmod(path, mode)


def bench(case, stop_at=None, refuse=False, sniff=""):
    """Runs one case; with stop_at, presses Ctrl-C as soon as that text shows up in the calls."""
    with tempfile.TemporaryDirectory() as tmp:
        log = os.path.join(tmp, "calls.log")
        write(log, "")
        write(os.path.join(tmp, "mode"), "travel\n")
        write(os.path.join(tmp, "lan"), LAN_STATES.replace(" ", "\n") + "\n")
        write(os.path.join(tmp, "sniff"), sniff)
        with tarfile.open(os.path.join(tmp, "router.tgz"), "w:gz") as tar:
            for name in FILES:
                data = b"config test '%s'\n" % name.encode()
                info = tarfile.TarInfo("etc/config/" + name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        stubs = os.path.join(tmp, "bin")
        os.mkdir(stubs)
        for name, text in (("ssh", SSH), ("sudo", SUDO), ("ip", IP)):
            write(os.path.join(stubs, name), text, 0o755)
        copies = os.path.join(tmp, "copies")
        os.mkdir(copies)
        env = dict(os.environ, PATH=stubs + ":" + os.environ["PATH"], BENCH_LOG=log, BENCH_TMP=tmp,
                   TMPDIR=copies, BENCH_OUT=os.path.join(tmp, "out"), BENCH_RESTORE_WAIT="2",
                   BENCH_REFUSE="1" if refuse else "")
        proc = subprocess.Popen(
            ["bash", os.path.join(ROOT, "scripts/bench-test.sh"), "--port", "lo", "--only", case],
            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
        proc.stdin.write(b"bench\n\n\n\n")
        proc.stdin.flush()

        def calls():
            with open(log) as f:
                return f.read()

        r = {"saved": False, "started": False}
        mark = 0
        if stop_at:
            end = time.time() + 20
            while stop_at not in calls() and time.time() < end and proc.poll() is None:
                time.sleep(0.1)
            r["started"] = stop_at in calls()
            mark = len(calls())
            r["saved"] = bool(glob.glob(copies + "/**/*.tgz", recursive=True))
            proc.send_signal(signal.SIGINT)
        try:
            out = proc.communicate(timeout=40)[0].decode()
        except subprocess.TimeoutExpired:
            proc.kill()
            out = proc.communicate()[0].decode() + "\n(did not stop)"
        r.update(out=out, code=proc.returncode, calls=calls(), after=calls()[mark:], restored=[],
                 copy_left=bool(glob.glob(copies + "/**/*.tgz", recursive=True)),
                 anything_left=bool(glob.glob(copies + "/**/*", recursive=True)))
        path = os.path.join(tmp, "restored.tgz")
        if os.path.exists(path) and os.path.getsize(path):
            with tarfile.open(path) as tar:
                r["restored"] = sorted(os.path.basename(n) for n in tar.getnames())
        return r


def report(title, r, checks):
    bad = [name for name, ok in checks if not ok]
    for name in bad:
        print("[FAIL] bench %s: %s" % (title, name), file=sys.stderr)
    if bad:
        print(r["out"] + "\n--- calls\n" + r["calls"], file=sys.stderr)
    return bool(bad)


def main():
    bad = False
    r = bench("conflict", stop_at="krones_machine")
    after = r["after"]
    ssh_calls = [line for line in r["calls"].splitlines() if line.startswith("opts:")]
    bad |= report("interrupt", r, [
        ("the case was started", r["started"]),
        ("a copy of the settings existed while it ran", r["saved"]),
        ("back to Travel", "switch_travel" in after),
        ("the four files were put back", r["restored"] == sorted(FILES)),
        ("Travel came before the files", 0 <= after.find("switch_travel") < after.find("tar -xzf")),
        ("the laptop port came back before waiting for the router",
         0 <= after.find("netns del poa-line") < after.find("switch_travel")),
        ("no copy of the settings is left", not r["anything_left"]),
        ("exit code of an interrupt", r["code"] == 130),
        ("ssh gives up on a dead connection",
         ssh_calls and all("ServerAliveInterval=" in line for line in ssh_calls)),
    ])

    r = bench("conflict", stop_at="krones_machine", refuse=True)
    bad |= report("without Travel", r, [
        ("it tried more than once", r["after"].count("ssh: /usr/sbin/field-mode.sh switch_travel") > 1),
        ("there is a warning", "WARNING" in r["out"]),
        ("the copy of the settings is kept", r["copy_left"]),
        ("the laptop port came back", "netns del poa-line" in r["after"]),
    ])

    r = bench("lan-guard", sniff=QUIET + '{"dhcp4":2,"dhcp6":0,"ra":1}\n')
    bad |= report("lan-guard", r, [("passes with an answer", "PASS lan-guard" in r["out"])])
    for name, last in (("nothing recorded", ""), ("no DHCP answer", QUIET)):
        r = bench("lan-guard", sniff=QUIET + last)
        bad |= report("lan-guard, " + name, r, [("must fail", "FAIL lan-guard no DHCP answer" in r["out"])])
    return 1 if bad else 0


sys.exit(main())
