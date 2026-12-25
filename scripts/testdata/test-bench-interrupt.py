"""Stops bench-test.sh with Ctrl-C in the middle of a case and checks that it cleans up.

ssh, sudo and ip are stubs that write down how they were called; no router is needed.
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

SSH = r'''#!/bin/sh
shift_opts() { while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; *) break ;; esac; done; shift; echo "$*"; }
cmd="$(shift_opts "$@")"
echo "ssh: $cmd" >> "$BENCH_LOG"
case "$cmd" in
*"tar -czf"*) cat "$BENCH_TMP/router.tgz" ;;
*"tar -xzf"*) cat > "$BENCH_TMP/restored.tgz" ;;
*"poa.guard status"*) echo '{"mode":"travel","eth1_carrier":0,"last_error":"","switch_pos":"unknown"}' ;;
*poa-version*) echo 0.0.0 ;;
esac
'''
SUDO = '#!/bin/sh\necho "sudo: $*" >> "$BENCH_LOG"\n'
IP = '#!/bin/sh\necho "ip: $*" >> "$BENCH_LOG"\ncase "$*" in *"route get"*) echo "192.168.8.1 dev wlan-test src 192.168.8.2" ;; esac\n'


def main():
    with tempfile.TemporaryDirectory() as tmp:
        log = os.path.join(tmp, "calls.log")
        open(log, "w").close()
        with tarfile.open(os.path.join(tmp, "router.tgz"), "w:gz") as tar:
            for name in FILES:
                data = b"config test '%s'\n" % name.encode()
                info = tarfile.TarInfo("etc/config/" + name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        stubs = os.path.join(tmp, "bin")
        os.mkdir(stubs)
        for name, text in (("ssh", SSH), ("sudo", SUDO), ("ip", IP)):
            path = os.path.join(stubs, name)
            with open(path, "w") as f:
                f.write(text)
            os.chmod(path, 0o755)
        copies = os.path.join(tmp, "copies")
        os.mkdir(copies)
        env = dict(os.environ, PATH=stubs + ":" + os.environ["PATH"], BENCH_LOG=log, BENCH_TMP=tmp,
                   TMPDIR=copies, BENCH_OUT=os.path.join(tmp, "out"))
        proc = subprocess.Popen(
            ["bash", os.path.join(ROOT, "scripts/bench-test.sh"), "--port", "lo", "--only", "conflict"],
            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
        proc.stdin.write(b"bench\n")
        proc.stdin.flush()

        def calls():
            with open(log) as f:
                return f.read()

        end = time.time() + 20
        while "krones_machine" not in calls() and time.time() < end and proc.poll() is None:
            time.sleep(0.1)
        started = "krones_machine" in calls()
        mark = len(calls())
        saved = glob.glob(copies + "/**/*.tgz", recursive=True)
        proc.send_signal(signal.SIGINT)
        try:
            out = proc.communicate(timeout=30)[0].decode()
        except subprocess.TimeoutExpired:
            proc.kill()
            out = proc.communicate()[0].decode() + "\n(did not stop)"
        after = calls()[mark:]

        restored = []
        path = os.path.join(tmp, "restored.tgz")
        if os.path.exists(path) and os.path.getsize(path):
            with tarfile.open(path) as tar:
                restored = sorted(os.path.basename(n) for n in tar.getnames())
        checks = [
            ("the case was started", started),
            ("a copy of the settings existed while it ran", bool(saved)),
            ("back to Travel", "switch_travel" in after),
            ("the four files were put back", restored == sorted(FILES)),
            ("Travel came before the files", 0 <= after.find("switch_travel") < after.find("tar -xzf")),
            ("the laptop port came back", "netns del poa-line" in after),
            ("no copy of the settings is left", not glob.glob(copies + "/**/*", recursive=True)),
            ("exit code of an interrupt", proc.returncode == 130),
        ]
        bad = [name for name, ok in checks if not ok]
        for name in bad:
            print("[FAIL] bench interrupt: " + name, file=sys.stderr)
        if bad:
            print(out + "\n--- calls\n" + calls(), file=sys.stderr)
        return 1 if bad else 0


sys.exit(main())
