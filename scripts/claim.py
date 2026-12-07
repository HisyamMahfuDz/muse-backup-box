#!/usr/bin/env python3
"""claim.py — klaim reward faucet harian Polyester Testnet.

Aturan resmi:
  * 1 klaim per ROOT ACCOUNT per hari KALENDER UTC (bukan 24 jam bergulir)
  * pakai `resetAt` untuk tahu kapan hari berikutnya dibuka
  * Subaccount TIDAK punya jatah sendiri
  * akun root wajib punya X atau Discord terverifikasi (salah satu cukup)
  * reward masuk ke Trading balance (bukan Funding)

Pakai:
    python scripts/claim.py            # status + klaim kalau tersedia
    python scripts/claim.py --status   # cek saja, tidak mengklaim
    python scripts/claim.py --force    # klaim walau state lokal bilang sudah

Exit code: 0 = sukses / tidak ada yang perlu dilakukan, 1 = butuh tindakan.
"""

import argparse
import json
import os
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import poly  # noqa: E402
import polyrest  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_DIR = os.path.join(ROOT, "state")
STATE = os.path.join(STATE_DIR, "claim-state.json")

QUIET = {"CLAIMED", "UNAVAILABLE", "PROCESSING", "PAYOUT_DELAYED"}
NEED_OPERATOR = {
    "SOCIAL_VERIFICATION_REQUIRED": "akun root belum punya X atau Discord terverifikasi. "
                                    "Link salah satu di web (langkah 3 README), lalu klaim lagi.",
    "AUTH_API_KEY_ACCESS_DENIED": "API key kurang policy READ_DAILY_CLAIMS/CLAIM_DAILY_REWARD. "
                                  "Buka halaman API Keys -> tab FUNDING -> Main Account Data.",
    "AUTH_KEY_DISABLED": "API key di-disable. Aktifkan lagi di halaman API Keys.",
    "AUTH_KEY_EXPIRED": "API key kadaluarsa. Bikin key baru (tampil sekali).",
    "AUTH_SIGNATURE_INVALID": "private_key salah, atau jam mesin tidak sinkron (pakai NTP).",
}


def load_state():
    try:
        return json.load(open(STATE))
    except Exception:
        return {}


def save_state(st):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = STATE + ".tmp"
    json.dump(st, open(tmp, "w"), indent=1)
    os.replace(tmp, STATE)


def fmt_rewards(st):
    parts = []
    for r in (st.get("rewards") or []):
        code = r.get("assetCode") or r.get("asset_code") or "?"
        amt = r.get("amount")
        if amt is not None:
            parts.append(f"{amt} {code}")
    return ", ".join(parts) if parts else "(tidak ada data reward)"


def retry(fn, tries=3):
    last = None
    for i in range(tries):
        try:
            return fn()
        except polyrest.PolyError as e:
            if e.code in NEED_OPERATOR or e.status in (401, 403):
                raise
            last = e
            time.sleep(3 * (i + 1))
    raise last


def show_balances():
    c = poly.client()
    try:
        named = poly.balances_named(c)
        return ", ".join(f"{k}={v:g}" for k, v in sorted(named.items())) if named else "kosong"
    finally:
        try:
            c.close()
        except Exception:
            pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", action="store_true", help="cek status saja")
    ap.add_argument("--force", action="store_true", help="abaikan state lokal")
    args = ap.parse_args()

    st = load_state()

    try:
        s = retry(polyrest.daily_claim_status)
    except polyrest.PolyError as e:
        if e.code in NEED_OPERATOR:
            print(f"[claim] butuh tindakan: {NEED_OPERATOR[e.code]}")
            return 1
        print(f"[claim] gagal baca status — HTTP {e.status} {e.code}: {e.detail[:150]}")
        return 1

    state = str(s.get("state") or "").upper().replace("CLAIM_", "")
    reset_at = s.get("resetAt") or s.get("reset_at")
    rewards = fmt_rewards(s)

    if args.status:
        print(json.dumps({
            "state": state,
            "resetAt": reset_at,
            "rewards": rewards,
            "campaign": (s.get("campaign") or {}).get("name"),
            "lastClaimUtc": st.get("lastClaimUtc"),
        }, indent=1, default=str))
        print(f"Trading balances: {show_balances()}")
        return 0

    if state in QUIET:
        print(f"[claim] tidak ada yang perlu diklaim — state {state}, reset {reset_at}")
        if state == "PAYOUT_DELAYED":
            print(f"        payout tertunda ({(s.get('payoutDelayReason') or '-')}), dibayar otomatis")
        if state == "CLAIMED":
            print(f"        reward hari ini: {rewards}")
        return 0

    if state != "AVAILABLE":
        print(f"[claim] state tidak dikenal: {state} (tidak mengklaim)")
        return 1

    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if st.get("lastClaimUtc") == today and not args.force:
        print(f"[claim] sudah diklaim hari ini menurut state lokal ({today}). "
              f"Pakai --force kalau yakin belum.")
        return 0

    try:
        res = retry(polyrest.daily_claim_claim)
    except polyrest.PolyError as e:
        if e.code in NEED_OPERATOR:
            print(f"[claim] butuh tindakan: {NEED_OPERATOR[e.code]}")
            return 1
        if e.code == "CLAIM_UNAVAILABLE":
            print("[claim] belum ada reward hari ini (CLAIM_UNAVAILABLE) — jangan diulang, "
                  f"cek resetAt {reset_at}")
            return 0
        if e.code in ("CLAIM_OUTCOME_UNKNOWN", "RATE_LIMIT_EXCEEDED", "CONFLICT"):
            print(f"[claim] hasil belum pasti ({e.code}) — JANGAN klaim ulang, cek status dulu: "
                  f"python scripts/claim.py --status")
            return 1
        print(f"[claim] gagal — {e.code or e.status}: {e.detail[:150]}")
        return 1

    st["lastClaimUtc"] = today
    st["lastClaimAt"] = time.time()
    st["lastResetAt"] = str(reset_at)
    save_state(st)

    final = str(res.get("state") or "").upper().replace("CLAIM_", "")
    for _ in range(6):
        if final == "CLAIMED":
            break
        time.sleep(5)
        try:
            final = str(retry(polyrest.daily_claim_status).get("state") or "").upper().replace("CLAIM_", "")
        except Exception:
            break

    print(f"[claim] BERHASIL — {rewards}" + (f" · state {final}" if final else ""))
    print(f"        trading balances: {show_balances()}")
    print("        langkah berikutnya: python scripts/consolidate.py (jadikan USDT), "
          "lalu python scripts/volume.py")
    return 0


if __name__ == "__main__":
    sys.exit(main())
