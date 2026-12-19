import json
import os
import struct
import subprocess
import sys

ROOT = sys.argv[1]
DEV_HOST = sys.argv[2]
PROD_HOST = os.path.join(ROOT, "FastDownload.NativeHost.exe")
OFFICIAL = "chrome-extension://mfcdlgoeofmeagflclgafbfbfclbhaio/"
DEV_ORIGIN = "chrome-extension://mdepjigkckcbbhihcngihnhbdlcfpieo/"
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("[PASS] " if ok else "[FAIL] ") + name + ((" — " + detail) if detail else ""), flush=True)


def send(proc, obj):
    body = json.dumps(obj).encode("utf-8")
    proc.stdin.write(struct.pack("<I", len(body)) + body)
    proc.stdin.flush()
    hdr = proc.stdout.read(4)
    if len(hdr) != 4:
        raise RuntimeError("missing response header")
    size = struct.unpack("<I", hdr)[0]
    if size <= 0 or size > 1024 * 1024:
        raise RuntimeError("invalid response length")
    return json.loads(proc.stdout.read(size))


def start(host, origin, extra=()):
    return subprocess.Popen([host, origin, *extra], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


# 1) Production host rejects unauthorized caller before any protocol exchange.
p = subprocess.run([PROD_HOST, "chrome-extension://" + "a" * 32 + "/"], input=b"", capture_output=True, timeout=8)
check("production host rejects unauthorized origin", p.returncode == 2, f"exit={p.returncode}")
p = subprocess.run([PROD_HOST, OFFICIAL, "--parent-window=0", "--unexpected"], input=b"", capture_output=True, timeout=8)
check("production host rejects unexpected arguments", p.returncode == 2, f"exit={p.returncode}")
p = subprocess.run([PROD_HOST], input=b"", capture_output=True, timeout=8)
check("production host rejects missing origin argument", p.returncode == 2, f"exit={p.returncode}")

proc = start(PROD_HOST, OFFICIAL, ("--parent-window=0",))
st = send(proc, {"command": "status"})
check("status allowed for official extension", st.get("ok") is True and st.get("installed") is True and st.get("engineRunning") is True)
check("status response never contains RPC secret", "rpcSecret" not in st and "secret" not in json.dumps(st).lower())
st2 = send(proc, {"command": "start"})
check("start returns status without RPC secret", st2.get("ok") is True and "rpcSecret" not in st2)
conn = send(proc, {"command": "connect"})
check("connect returns loopback HTTP URL and authenticated local secret to official extension",
      conn.get("ok") is True and conn.get("rpcUrl", "").startswith("http://127.0.0.1:") and len(conn.get("rpcSecret", "")) == 64)
check("connect response contains no command or file-path capability", conn.get("errorCode") is None and "command" not in conn)
bad = send(proc, {"command": "exec", "argv": ["cmd.exe"]})
check("arbitrary command names are rejected", bad.get("ok") is False and bad.get("errorCode") == "UNSUPPORTED_COMMAND")
proc.stdin.close()
proc.wait(timeout=8)
check("host exits cleanly after protocol error", proc.returncode == 0, f"exit={proc.returncode}")

# 2) Invalid framed lengths are rejected without reading a huge payload.
p = start(PROD_HOST, OFFICIAL)
p.stdin.write(struct.pack("<I", 0) + b"x" * 16)
p.stdin.flush()
hdr = p.stdout.read(4)
ok = False
if len(hdr) == 4:
    n = struct.unpack("<I", hdr)[0]
    resp = json.loads(p.stdout.read(n))
    ok = resp.get("errorCode") == "BAD_REQUEST"
p.stdin.close()
p.wait(timeout=8)
check("zero/invalid message length is rejected with BAD_REQUEST", ok)

# 3) Developer host has an independent allowlist and cannot be used by the production ID.
p = subprocess.run([DEV_HOST, OFFICIAL], input=b"", capture_output=True, timeout=8)
check("dev host rejects production extension origin", p.returncode == 2, f"exit={p.returncode}")
dp = start(DEV_HOST, DEV_ORIGIN, ("--parent-window=0",))
dst = send(dp, {"command": "status"})
check("dev host accepts only its independent dev extension origin", dst.get("ok") is True and dst.get("installed") is True)
dp.stdin.close()
dp.wait(timeout=8)

failed = [r for r in results if not r[1]]
print(f"\nSummary: {len(results) - len(failed)} passed, {len(failed)} failed")
sys.exit(1 if failed else 0)
