#!/usr/bin/env python3
"""strategy.py — strategi momentum trend (paper/testnet Polyester).

Aturan (disetujui user 4 Des 2026):
- Satu posisi dalam satu waktu, maks 20% saldo USDT (cap $500), min $10.
- MASUK bila: return ~7 hari > +5% DAN harga > rata-rata 7 hari.
  Pilih pair dgn return 7 hari tertinggi. Stablecoin & pair silang dikecualikan.
- KELUAR bila: stop-loss -5% dari entry, ATAU take-profit +10%,
  ATAU harga jatuh di bawah rata-rata 7 hari (tren patah).
- Setelah keluar, pair yang sama tidak dimasuki lagi 24 jam (cooldown).
- Beli = limit di ask (post_only=False, harga dari buku — selalu tick-valid);
  bila tidak fill 90 dtk, batalkan dan coba sekali lagi di ask baru.
- Jual = market IOC. Semua fill diverifikasi lewat history/saldo.
- Bila tidak ada sinyal: pegang cash, jangan paksa masuk.
- State di state/strategy-state.json (di box). Paper saja, tanpa volume.py.
"""
import json
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import poly  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_DIR = os.path.join(ROOT, "state")
STATE = os.path.join(STATE_DIR, "strategy-state.json")

UNIVERSE = [
    "BTC-USDT", "ETH-USDT", "SOL-USDT", "LTC-USDT", "DOGE-USDT",
    "HYPE-USDT", "XRP-USDT", "AVAX-USDT", "ZEC-USDT", "BNB-USDT",
    "ARB-USDT", "POL-USDT", "TRX-USDT", "BCH-USDT", "ETC-USDT",
    "WLD-USDT",
]
WINDOW_H = 168          # ~7 hari candle 1 jam
MIN_CANDLES = 72        # butuh min 3 hari data
ENTRY_MIN_RET = 0.05    # return 7 hari > +5%
SLEEVE_PCT = 0.20       # maks 20% USDT
SLEEVE_CAP = 500.0
SLEEVE_MIN = 10.0
CASH_FLOOR = 50.0
STOP_PCT = 0.95         # stop-loss -5%
TARGET_PCT = 1.10       # take-profit +10%
COOLDOWN_S = 24 * 3600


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


def scan(c):
    """-> {pair: (ret7d, avg7d, last)} untuk pair yang datanya cukup."""
    out = {}
    for sym in UNIVERSE:
        try:
            res = poly.call_retry(
                lambda: c.market_data.get_candles(symbol=sym, timeframe="1h", limit=200))
        except Exception:
            continue
        cs = sorted(res.candles, key=lambda x: x.ts_sec)
        closes = [float(x.close) for x in cs if x.close]
        if len(closes) < MIN_CANDLES:
            continue
        w = min(WINDOW_H, len(closes) - 1)
        last = closes[-1]
        ret = last / closes[-1 - w] - 1
        avg = sum(closes[-w:]) / w
        out[sym] = (ret, avg, last)
    return out


def buy(c, pair, usd):
    """Beli senilai usd via limit di ask. Return (qty, avg) atau None."""
    for attempt in range(2):
        bid, ask = poly.touch(c, pair)
        qty = math.floor(usd / ask * 100) / 100
        if qty * ask < 5:
            print(f"  {pair}: qty terlalu kecil (${qty * ask:.2f})")
            return None
        try:
            cid = poly.place_limit(c, pair, "buy", qty, ask, dp=6, post_only=False)
        except Exception as e:  # noqa: BLE001
            print(f"  {pair}: order beli ditolak: {str(e)[:120]}")
            return None
        cum, avg = poly.wait_fill(c, cid, pair, timeout=90)
        if cum > 0:
            return cum, avg or ask
        o = poly.find_open(c, cid)
        if o is not None:
            poly.cancel(c, o.order_id)
        print(f"  {pair}: beli tidak fill (percobaan {attempt + 1}/2), coba lagi")
        time.sleep(5)
    return None


def sell_all(c, pair):
    """Jual seluruh saldo pair via market IOC. Return (qty, avg) atau None."""
    bal = poly.balances_named(c)
    base = pair.split("-")[0]
    held = bal.get(base, 0.0)
    if held <= 0:
        return None
    cid = poly.place_market_sell(c, pair, held, dp=6)
    cum, avg = poly.wait_fill(c, cid, pair, timeout=90)
    if cum <= 0:
        h = poly.find_hist(c, cid, pair, tries=3)
        cum = h["cum"] if h else 0.0
        avg = h["avg"] if h else 0.0
    return (cum, avg) if cum > 0 else None


def main():
    st = load_state()
    c = poly.client()
    try:
        bal = poly.balances_named(c)
        usdt = bal.get("USDT", 0.0)
        pos = st.get("position")
        data = scan(c)

        # ---- posisi terbuka: cek keluar dulu
        if pos:
            pair = pos["pair"]
            bid, ask = poly.touch(c, pair)
            px = (bid + ask) / 2
            entry = pos["entry"]
            reason = None
            if px <= entry * STOP_PCT:
                reason = f"stop-loss ({px:g} <= {entry * STOP_PCT:g})"
            elif px >= entry * TARGET_PCT:
                reason = f"take-profit ({px:g} >= {entry * TARGET_PCT:g})"
            else:
                _, avg7, _ = data.get(pair, (0, 0, 0))
                if avg7 and px < avg7:
                    reason = f"tren patah ({px:g} < rata-rata 7 hari {avg7:g})"
            if reason:
                print(f"KELUAR {pair}: {reason}")
                r = sell_all(c, pair)
                if r:
                    print(f"  terjual {r[0]:g} @ {r[1]:g} "
                          f"(entry {entry:g}, pnl {(r[1] / entry - 1) * 100:+.2f}%)")
                else:
                    print("  GAGAL jual — cek manual, posisi masih tercatat")
                    return 1
                st["last_exit"] = {"pair": pair, "ts": time.time()}
                st.pop("position", None)
                save_state(st)
                return 0
            print(f"TAHAN {pair}: entry {entry:g}, harga kini {px:g} "
                  f"({(px / entry - 1) * 100:+.2f}%), "
                  f"stop {entry * STOP_PCT:g}, target {entry * TARGET_PCT:g}")
            return 0

        # ---- tidak ada posisi: cari sinyal masuk
        if usdt < CASH_FLOOR + SLEEVE_MIN:
            print(f"Tidak ada sinyal: USDT {usdt:g} di bawah floor "
                  f"(${CASH_FLOOR + SLEEVE_MIN:g}) — pegang cash")
            return 0
        cands = []
        for sym, (ret, avg, last) in data.items():
            if ret > ENTRY_MIN_RET and last > avg:
                cands.append((ret, sym, avg, last))
        if not cands:
            best = sorted(data.items(), key=lambda kv: kv[1][0], reverse=True)[:3]
            print("Tidak ada sinyal masuk hari ini — pegang cash. Terkuat:")
            for sym, (ret, avg, last) in best:
                print(f"  {sym}: return 7 hari {ret * 100:+.2f}%, "
                      f"harga {last:g} vs rata-rata {avg:g}")
            return 0
        cands.sort(reverse=True)
        ret, sym, avg, last = cands[0]
        last_exit = st.get("last_exit") or {}
        if (last_exit.get("pair") == sym
                and time.time() - last_exit.get("ts", 0) < COOLDOWN_S):
            print(f"Sinyal {sym} (return 7 hari {ret * 100:+.2f}%) tapi masih "
                  f"cooldown 24 jam pasca-exit — pegang cash")
            return 0
        size = min(usdt * SLEEVE_PCT, SLEEVE_CAP)
        print(f"MASUK {sym}: return 7 hari {ret * 100:+.2f}%, harga {last:g} "
              f"> rata-rata {avg:g}, ukuran ${size:.2f} (20% USDT)")
        r = buy(c, sym, size)
        if not r:
            print("  Gagal beli — tidak ada posisi dibuka")
            return 1
        qty, avg_px = r
        st["position"] = {
            "pair": sym, "qty": qty, "entry": avg_px,
            "stop": avg_px * STOP_PCT, "target": avg_px * TARGET_PCT,
            "entered_at": time.time(),
        }
        save_state(st)
        print(f"  TERBELI {qty:g} {sym.split('-')[0]} @ {avg_px:g} "
              f"(~${qty * avg_px:.2f}), stop {avg_px * STOP_PCT:g}, "
              f"target {avg_px * TARGET_PCT:g}")
        return 0
    finally:
        try:
            c.close()
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main())
