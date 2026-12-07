"""poly.py — helper bersama untuk semua script di kit ini.

Isi: baca kredensial, bikin client, baca saldo, baca harga, pasang order,
tunggu fill, dan verifikasi lewat history.

Aturan yang dipakai di semua script:
- Nol kredensial di dalam kode. Semua dari env atau file api-key.json milik sendiri.
- Setiap keputusan (order dianggap fill / tidak) diverifikasi ke server, tidak
  percaya balasan `create` mentah-mentah.
"""

import json
import math
import os
import time
import uuid

try:
    from envfile import load_env
    load_env()
except Exception:  # pragma: no cover - .env opsional
    pass

API_HOST = "https://api.testnet.polyester.com"
TRADE_HOST = "trade.api.testnet.polyester.com"
CHAIN_ID = 888169

USDT_ID = 1


# --------------------------------------------------------------- kredensial

def load_creds():
    """Ambil (key_id, private_key) dari env atau api-key.json.

    Urutan: POLY_API_KEY_ID/POLY_API_PRIVATE_KEY -> API_KEY_ID/API_PRIVATE_KEY
    -> file di POLY_KEY_FILE -> ./api-key.json -> ~/.polyester/api-key.json
    """
    kid = os.environ.get("POLY_API_KEY_ID") or os.environ.get("API_KEY_ID")
    priv = os.environ.get("POLY_API_PRIVATE_KEY") or os.environ.get("API_PRIVATE_KEY")

    if not (kid and priv):
        candidates = [
            os.environ.get("POLY_KEY_FILE"),
            "api-key.json",
            os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "api-key.json"),
            os.path.expanduser("~/.polyester/api-key.json"),
        ]
        for path in candidates:
            if not path or not os.path.exists(path):
                continue
            try:
                d = json.load(open(path))
            except Exception:
                continue
            kid = kid or d.get("key_id") or d.get("keyId")
            priv = priv or d.get("private_key") or d.get("privateKey")
            if kid and priv:
                break

    if not kid or not priv:
        raise SystemExit(
            "Kredensial tidak ditemukan.\n"
            "Isi .env (lihat .env.example) ATAU taruh file api-key.json:\n"
            '  {"key_id": "ak_...", "private_key": "<64 hex tanpa 0x>"}\n'
            "Cara membuat key: lihat README bagian 'Bikin API key'."
        )
    return kid.strip(), priv.strip()


def check_key_format(key_id, private_key):
    """Validasi lokal, nol jaringan. Mengembalikan list masalah (kosong = OK)."""
    problems = []
    priv = private_key.strip()
    if priv.startswith("0x") or priv.startswith("0X"):
        problems.append("private_key masih pakai prefix 0x — hapus prefix-nya")
        priv = priv[2:]
    if "<" in priv or ">" in priv:
        problems.append("private_key masih berisi '<' atau '>' — placeholder ikut tersalin")
    if len(priv) == 128:
        problems.append("private_key panjangnya 128 hex — kelihatannya ketempel dua kali")
    elif len(priv) != 64:
        problems.append(f"private_key panjangnya {len(priv)} — harus tepat 64 hex")
    if priv and not all(c in "0123456789abcdefABCDEF" for c in priv):
        problems.append("private_key berisi karakter bukan hex")
    if not key_id or not key_id.strip():
        problems.append("key_id kosong")
    return problems


def client():
    """Bikin client SDK. Tutup sendiri lewat .close() kalau sudah selesai."""
    kid, priv = load_creds()
    problems = check_key_format(kid, priv)
    if problems:
        raise SystemExit("Format key bermasalah:\n  - " + "\n  - ".join(problems))

    try:
        from polyester import Polyester
        from polyester.environment import POLYESTER_TESTNET_ENVIRONMENT as ENV
    except ImportError:
        raise SystemExit(
            "Paket SDK belum terpasang.\n"
            "  python -m venv .venv && . .venv/bin/activate\n"
            "  pip install -r requirements.txt\n"
            "(butuh Python >= 3.11)"
        )

    return Polyester(
        environment=ENV,
        api_key_id=kid,
        api_private_key=priv,
    )


# ------------------------------------------------------------------- saldo

def asset_map(c):
    """asset_id -> kode aset (mis. 1 -> 'USDT')."""
    out = {}
    try:
        for a in c.catalog.spot_config.get("assets", []):
            out[int(a["ledgerId"])] = a.get("asset")
    except Exception:
        pass
    return out


def balances(c, account="main"):
    """asset_id -> jumlah trading (float). Dipakai sebagai ground truth."""
    bal = c.balances.list(account=account)
    return {b.asset_id: int(b.trading) / 10**18 for b in bal.balances}


def balances_named(c, account="main"):
    names = asset_map(c)
    return {names.get(k, str(k)): v for k, v in balances(c, account).items() if v}


# ------------------------------------------------------------------- harga

def touch(c, pair, depth=1):
    """(best_bid, best_ask) sebagai float harga quote."""
    book = c.orderbook.get(symbol=pair, depth=depth)
    bid = int(book.bids[0].price.ticks) / 10**9
    ask = int(book.asks[0].price.ticks) / 10**9
    return bid, ask


def book_depth_usd(c, pair, depth=5):
    """(total nilai bid, total nilai ask) dalam USD di N level teratas."""
    book = c.orderbook.get(symbol=pair, depth=depth)
    bid = sum(int(l.price.ticks) / 10**9 * int(l.qty.scaled) / 10**int(l.qty.scale) for l in book.bids)
    ask = sum(int(l.price.ticks) / 10**9 * int(l.qty.scaled) / 10**int(l.qty.scale) for l in book.asks)
    return bid, ask


def pairs(c):
    return [p.get("symbol") for p in c.catalog.spot_config.get("pairs", [])]


def price_decimals(price):
    """Jumlah desimal harga yang wajar (2 untuk >1, 6 untuk <1, dst)."""
    if price >= 100:
        return 2
    if price >= 1:
        return 4
    if price >= 0.01:
        return 5
    return 8


# ------------------------------------------------------------------- order

def new_cid():
    return str(uuid.uuid4())


def find_open(c, cid, account="main"):
    oo = c.orders.list_open(account=account)
    for o in oo.orders:
        if o.client_order_id == cid:
            return o
    return None


def find_hist(c, cid, pair, account="main", tries=1):
    """Cari order di history. History bisa telat beberapa menit -> pakai tries."""
    for i in range(max(1, tries)):
        hist = c.orders.list_history(account=account, symbol=pair, limit=100)
        for o in hist.orders:
            if o.client_order_id == cid:
                cum = int(o.cum_qty.scaled) / 10**8 if o.cum_qty else 0.0
                avg = int(o.avg_px.ticks) / 10**9 if o.avg_px else 0.0
                return {"order_id": o.order_id, "status": o.status, "cum": cum, "avg": avg}
        if i + 1 < tries:
            time.sleep(5)
    return None


def cancel(c, order_id, account="main"):
    try:
        c.orders.cancel(order_id=order_id, account=account)
        return True
    except Exception:
        return False


def fmt_qty(qty, dp):
    """Bulatkan ke bawah ke dp desimal (jangan pernah membulatkan ke atas)."""
    return f"{math.floor(qty * 10**dp) / 10**dp:.{dp}f}"


def place_limit(c, pair, side, qty, price, dp=6, account="main", post_only=True):
    """Kirim limit order. Mengembalikan client_order_id.

    Balasan `create` TIDAK dipercaya: kadang error padahal order hidup, kadang
    balik normal padahal ditolak. Verifikasi selalu lewat open orders/history.
    """
    cid = new_cid()
    c.orders.create(
        symbol=pair,
        side=side,
        order_type="limit",
        tif="gtc",
        qty=fmt_qty(qty, dp),
        price=f"{price:.{price_decimals(price)}f}",
        account=account,
        fee_asset="quote",
        post_only=post_only,
        client_order_id=cid,
    )
    return cid


def place_market_sell(c, pair, qty, dp=6, account="main"):
    """Market IOC sell — dipakai HANYA untuk melepas posisi yang nyangkut."""
    cid = new_cid()
    c.orders.create(
        symbol=pair,
        side="sell",
        order_type="market",
        tif="ioc",
        qty=fmt_qty(qty, dp),
        account=account,
        fee_asset="quote",
        client_order_id=cid,
    )
    return cid


def wait_fill(c, cid, pair, timeout=90, account="main", poll=5):
    """Tunggu order fill. Mengembalikan (cum_qty, avg_price) — (0, 0) kalau tidak fill.

    Sumber kebenaran: history. Kalau history bilang order masih 'open' padahal
    sudah tidak ada di open orders, anggap belum fill dan biarkan caller cancel.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        h = find_hist(c, cid, pair, account=account)
        if h and h["status"] in ("filled", "partially_filled") and h["cum"] > 0:
            return h["cum"], h["avg"] or 0.0
        if h and h["status"] in ("cancelled", "rejected", "expired") and h["cum"] == 0:
            return 0.0, 0.0
        o = find_open(c, cid, account=account)
        if o is None and h is None:
            # belum kelihatan di mana pun — beri satu putaran lagi
            time.sleep(poll)
            h = find_hist(c, cid, pair, account=account, tries=2)
            if h and h["cum"] > 0:
                return h["cum"], h["avg"] or 0.0
            return 0.0, 0.0
        time.sleep(poll)
    return 0.0, 0.0


def settle(c, asset_id, expected, timeout=180, account="main"):
    """Tunggu saldo aset mencapai `expected`. Butuh DUA bacaan cocok berturut-turut
    karena bacaan tunggal bisa kelihatan segar padahal masih lag."""
    stable = 0
    last = None
    deadline = time.time() + timeout
    while time.time() < deadline:
        b = balances(c, account)
        last = b
        if abs(b.get(asset_id, 0.0) - expected) < 1e-6:
            stable += 1
            if stable >= 2:
                return b
        else:
            stable = 0
        time.sleep(5)
    return last or balances(c, account)


def call_retry(fn, *args, tries=5, delay=4, **kwargs):
    """Retry panggilan read-only. Error sementara venue sering hilang sendiri."""
    last = None
    for _ in range(tries):
        try:
            return fn(*args, **kwargs)
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(delay)
    raise last
