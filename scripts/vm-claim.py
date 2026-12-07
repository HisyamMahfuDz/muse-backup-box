#!/usr/bin/env python3
"""vm-claim.py — klaim harian Polyester dari VM tanpa Box (blueberry).

Masalah yang dipecahkan: API Polyester menolak timestamp di luar jendela
(~5 dtk ke belakang, ~1 dtk ke depan), sementara RTT VM ke API bervariasi
5–11 dtk. Offset tetap (mis. 10000 ms) lolos saat RTT 9–11 dtk tapi gagal
saat RTT ~5–8 dtk, dan sebaliknya.

Cara kerja:
  1. Ukur RTT live (median 3x status call — waktunya terukur walau call
     401 TIMESTAMP_SKEW, karena yang diukur round-trip HTTP-nya).
  2. offset = RTT - 2 dtk (target umur timestamp saat tiba ~2 dtk).
  3. Jalankan scripts/claim.py dengan offset itu. Bila gagal, ukur ulang
     sekali dan coba lagi dengan offset baru.
  4. Verifikasi state akhir server-side (CLAIMED).

Pemakaian:
  NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
    .venv/bin/python scripts/vm-claim.py

Hanya klaim. Trade/strategi tetap butuh Box karena memakai SDK Polyester
yang tidak bisa di-offset (lihat VM-NOTES.md).
"""
import os
import statistics
import subprocess
import sys
import time

os.environ["NO_PROXY"] = "localhost,127.0.0.1"
os.environ["no_proxy"] = "localhost,127.0.0.1"

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import polyrest  # noqa: E402

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PY = os.path.join(KIT, ".venv", "bin", "python")
if not os.path.exists(PY):
    PY = sys.executable  # Codespace tanpa .venv: pakai python yang menjalankan wrapper
CLAIM_PY = os.path.join(KIT, "scripts", "claim.py")


def measure_rtt(n=3):
    rtts = []
    for _ in range(n):
        t0 = time.time()
        try:
            polyrest.daily_claim_status()
        except Exception:
            pass  # 401/skew/putus tetap memberi waktu round-trip
        rtts.append(time.time() - t0)
    return statistics.median(rtts)


def offset_for(rtt):
    return max(0, int((rtt - 2.0) * 1000))


def run_claim(offset_ms):
    env = dict(os.environ, POLYESTER_TS_OFFSET_MS=str(offset_ms))
    r = subprocess.run([PY, CLAIM_PY], env=env,
                       capture_output=True, text=True)
    sys.stdout.write(r.stdout)
    sys.stderr.write(r.stderr)
    return r.returncode


def verify_state():
    """Baca status server-side; kembalikan state (CLAIMED/AVAILABLE/...)."""
    for _ in range(3):
        rtt = measure_rtt(n=1)
        env = dict(os.environ, POLYESTER_TS_OFFSET_MS=str(offset_for(rtt)))
        r = subprocess.run([PY, CLAIM_PY, "--status"], env=env,
                           capture_output=True, text=True)
        for line in r.stdout.splitlines():
            if '"state"' in line:
                return line.split('"')[3]
        time.sleep(5)
    return None


def main():
    rtt = measure_rtt()
    off = offset_for(rtt)
    print(f"[vm-claim] RTT median {rtt:.2f}s -> offset {off}ms", flush=True)
    rc = run_claim(off)
    if rc != 0:
        rtt2 = measure_rtt()
        off2 = offset_for(rtt2)
        print(f"[vm-claim] percobaan 1 gagal, ukur ulang: RTT {rtt2:.2f}s "
              f"-> offset {off2}ms", flush=True)
        rc = run_claim(off2)
    state = verify_state()
    print(f"[vm-claim] state akhir server-side: {state}", flush=True)
    if state == "CLAIMED":
        print("[vm-claim] OK — klaim hari ini sudah masuk.", flush=True)
        return 0
    print("[vm-claim] BELUM terverifikasi CLAIMED — cek manual/log di atas.",
          flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())
