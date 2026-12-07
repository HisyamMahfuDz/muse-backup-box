#!/usr/bin/env python3
"""daily_trade.py — trade harian kecil Polyester (padanan flow Box):
jual 300 DOGE/USDT market, lalu beli LTC/USDT ~$15,50 (limit crossed = taker).

Aturan: paper/testnet saja. Jual hanya bila DOGE >= 300; beli hanya bila
USDT cukup (qty dihitung dari target ~$15,50 — minimum notional exchange
terbukti > $5,50 pada 7 Des 2026, jadi leg $5 lama ditolak).
Setiap fill diverifikasi lewat history + saldo akhir.
Tidak menyentuh volume.py / consolidate.py.
"""

import argparse
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import poly  # noqa: E402


def sell_doge(c):
    bal = poly.balances_named(c)
    doge = bal.get("DOGE", 0.0)
    print(f"DOGE awal: {doge:g}")
    if doge < 300:
        print("Jual DOGE dilewati: DOGE < 300")
        return None
    last = None
    for dp in (6, 2, 1, 0):
        try:
            cid = poly.place_market_sell(c, "DOGE-USDT", 300, dp=dp)
            break
        except Exception as e:  # noqa: BLE001
            last = e
            if "step" not in str(e).lower() and "align" not in str(e).lower():
                raise
    else:
        print(f"Jual DOGE gagal: {last}")
        return None
    cum, avg = poly.wait_fill(c, cid, "DOGE-USDT", timeout=90)
    print(f"Jual DOGE: terjual {cum:g} @ {avg:g} (cid {cid[:8]})")
    return (cum, avg) if cum > 0 else None


def buy_ltc(c):
    bal = poly.balances_named(c)
    usdt = bal.get("USDT", 0.0)
    bid, ask = poly.touch(c, "LTC-USDT")
    print(f"USDT: {usdt:g} · LTC bid {bid:g} / ask {ask:g}")
    if usdt < 15.80:
        print("Beli LTC dilewati: USDT < 15.80")
        return None
    # qty dihitung dari target notional ~$15,50 (minimum notional exchange
    # terbukti > $5,50 pada 7 Des 2026 — leg $5,50 lama ditolak; 0,12 LTC
    # tidak lagi cukup sejak LTC turun ke ~$39,84 — 0,12 LTC cuma ~$4,78)
    qty = math.floor(15.50 / ask * 100) / 100
    if qty < 0.12:
        qty = 0.12
    price = math.floor(ask * 1.005 * 100) / 100  # bulatkan ke tick 0.01 (LTC-USDT)
    print(f"Rencana beli: {qty:g} LTC @ ~{price:g} (~${qty * price:.2f})")
    if usdt < qty * price * 1.02:
        print("Beli LTC dilewati: USDT tidak cukup")
        return None
    cid = poly.place_limit(c, "LTC-USDT", "buy", qty, price, dp=6, post_only=False)
    cum, avg = poly.wait_fill(c, cid, "LTC-USDT", timeout=90)
    if cum <= 0:
        o = poly.find_open(c, cid)
        if o is not None:
            poly.cancel(c, o.order_id)
            print("Beli LTC tidak fill — order dibatalkan")
        else:
            print("Beli LTC tidak fill (tidak ketemu di open/history) — cek manual")
        return None
    print(f"Beli LTC: terbeli {cum:g} @ {avg:g} (cid {cid[:8]})")
    return (cum, avg)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--buy-only", action="store_true",
                    help="hanya beli LTC (jual DOGE sudah selesai)")
    args = ap.parse_args()
    c = poly.client()
    try:
        if not args.buy_only:
            sell_doge(c)
            time.sleep(3)
        buy_ltc(c)
        print("Saldo akhir:", ", ".join(
            f"{k}={v:g}" for k, v in sorted(poly.balances_named(c).items())))
    finally:
        try:
            c.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
