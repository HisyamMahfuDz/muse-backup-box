#!/usr/bin/env python3
"""check.py — cek kesiapan setup, NOL side effect (tidak claim, tidak order).

Jalankan ini PERTAMA setelah clone. Kalau semua OK, baru lanjut ke claim/trade.

    python scripts/check.py
    python scripts/check.py --pair ETH-USDT

Exit code: 0 = siap, 1 = ada masalah (baca hint di tiap baris).
"""

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import poly  # noqa: E402
import polyrest  # noqa: E402

OK, BAD, INFO = "OK", "GAGAL", "INFO"


def line(step, name, status, hint=""):
    dots = "." * max(2, 28 - len(name))
    print(f"[{step}/5] {name} {dots} {status}" + (f"   ({hint})" if hint else ""))
    return status != BAD


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pair", default=os.environ.get("PAIR", "ETH-USDT"))
    ap.add_argument("--account", default=os.environ.get("ACCOUNT", "main"))
    args = ap.parse_args()

    problems = 0
    print("Polyester Testnet — readiness check")
    print("-" * 62)

    # 1) format key — murni lokal, nol jaringan
    try:
        kid, priv = poly.load_creds()
        issues = poly.check_key_format(kid, priv)
        if issues:
            problems += 1
            line(1, "format key", BAD, issues[0])
            for extra in issues[1:]:
                print(f"        - {extra}")
        else:
            line(1, "format key", OK, f"key_id {kid[:8]}…, 64 hex")
    except SystemExit as e:
        problems += 1
        line(1, "format key", BAD, "kredensial belum ada")
        print(f"        {e}")
        print("\nSTATUS: BELUM SIAP — mulai dari README bagian 'Bikin API key'.")
        return 1

    c = None
    try:
        # 2) signature & auth
        try:
            c = poly.client()
            bal = poly.balances(c, account=args.account)
            line(2, "signature & auth", OK, f"{len(bal)} aset terbaca")
        except SystemExit as e:
            problems += 1
            line(2, "signature & auth", BAD, "SDK/kredensial")
            print(f"        {e}")
        except Exception as e:  # noqa: BLE001
            problems += 1
            code = getattr(e, "code", "") or type(e).__name__
            hint = {
                "SIGNATURE_INVALID": "private_key salah / tidak cocok dengan key_id",
                "AUTH_SIGNATURE_INVALID": "private_key salah / jam mesin tidak sinkron",
                "AUTH_KEY_DISABLED": "key di-disable, aktifkan di halaman API Keys",
                "AUTH_KEY_EXPIRED": "key kadaluarsa, bikin key baru",
                "AUTH_API_KEY_ACCESS_DENIED": "policy key kurang, tambah di halaman API Keys",
            }.get(str(code), str(e)[:70])
            line(2, "signature & auth", BAD, hint)

        # 3) balances — kondisi awal "semua nol" itu NORMAL, bukan gagal
        if c is not None:
            try:
                named = poly.balances_named(c, account=args.account)
                if named:
                    top = sorted(named.items(), key=lambda kv: -kv[1])[:5]
                    line(3, "balances", OK, ", ".join(f"{k}={v:g}" for k, v in top))
                else:
                    line(3, "balances", INFO, "semua nol — claim dulu, ini normal untuk akun baru")
            except Exception as e:  # noqa: BLE001
                line(3, "balances", INFO, f"tidak terbaca: {str(e)[:50]}")

        # 4) status klaim harian (REST)
        try:
            st = polyrest.daily_claim_status()
            state = str(st.get("state") or "?").upper()
            rewards = ", ".join(
                f"{r.get('amount')} {r.get('assetCode')}" for r in (st.get("rewards") or [])
            ) or "tidak ada data reward"
            line(4, "status claim", OK, f"{state} · {rewards} · reset {st.get('resetAt')}")
            if state == "AVAILABLE":
                print("        -> hari ini belum diklaim: jalankan `python scripts/claim.py`")
        except polyrest.PolyError as e:
            hint = {
                "SOCIAL_VERIFICATION_REQUIRED": "akun belum link X/Discord — lihat README langkah 3",
                "AUTH_API_KEY_ACCESS_DENIED": "policy key kurang READ_DAILY_CLAIMS + CLAIM_DAILY_REWARD "
                                              "(ada di tab FUNDING, bukan Spot Trading)",
                "SIGNATURE_INVALID": "private_key salah",
            }.get(str(e.code), f"HTTP {e.status} {e.code}")
            problems += 1
            line(4, "status claim", BAD, hint)

        # 5) kondisi pasar pair yang dipilih
        if c is not None:
            try:
                bid, ask = poly.touch(c, args.pair)
                depth_bid, depth_ask = poly.book_depth_usd(c, args.pair, depth=5)
                spread = (ask - bid) / ask * 100 if ask else 0
                status = OK if spread < 1.0 else INFO
                line(5, "pasar", status,
                     f"{args.pair} bid {bid:g} / ask {ask:g} · spread {spread:.3f}% · "
                     f"depth5 ${depth_bid:,.0f}/${depth_ask:,.0f}")
                if depth_bid < 200 or depth_ask < 200:
                    print("        -> buku tipis: pakai TRIP_CAP_USD kecil (<= $200) supaya order tidak macet")
            except Exception as e:  # noqa: BLE001
                problems += 1
                line(5, "pasar", BAD, f"{args.pair} tidak terbaca: {str(e)[:60]}")
                print("        -> cek nama pair: python scripts/pairs.py")
    finally:
        if c is not None:
            try:
                c.close()
            except Exception:
                pass

    print("-" * 62)
    if problems:
        print(f"STATUS: ADA {problems} MASALAH — perbaiki baris GAGAL di atas.")
        print("Gagal di langkah 1-2 = setup di sisi kamu (key/policy), BUKAN script rusak.")
        return 1
    print("STATUS: SIAP — lanjut `python scripts/claim.py`, lalu `python scripts/volume.py`.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
