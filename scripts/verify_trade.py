#!/usr/bin/env python3
"""verify_trade.py — cek hasil trade terakhir: saldo + open orders + history LTC.
Read-only. Dipakai saat wait_fill timeout agar tidak order ganda.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import poly  # noqa: E402


def main():
    c = poly.client()
    try:
        bal = poly.balances_named(c)
        print("Saldo:", ", ".join(f"{k}={v:g}" for k, v in sorted(bal.items())
              if k in ("USDT", "USDC", "DOGE", "LTC", "AVAX", "TRX")))
        try:
            oo = poly.call_retry(lambda: c.orders.list_open(account="main"))
            print(f"Open orders: {len(oo.orders)}")
            for o in oo.orders:
                print(f"  {o.client_order_id[:8]} {o.symbol} {o.side} "
                      f"qty={o.qty} status={o.status}")
        except Exception as e:  # noqa: BLE001
            print(f"Open orders: gagal dibaca ({e})")
        try:
            hist = poly.call_retry(
                lambda: c.orders.list_history(account="main", symbol="LTC-USDT", limit=5))
            print("History LTC-USDT (5 terakhir):")
            for o in hist.orders:
                cum = int(o.cum_qty.scaled) / 10**8 if o.cum_qty else 0.0
                avg = int(o.avg_px.ticks) / 10**9 if o.avg_px else 0.0
                print(f"  {o.client_order_id[:8]} {o.side} status={o.status} "
                      f"cum={cum:g} avg={avg:g}")
        except Exception as e:  # noqa: BLE001
            print(f"History: gagal dibaca ({e})")
    finally:
        try:
            c.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
