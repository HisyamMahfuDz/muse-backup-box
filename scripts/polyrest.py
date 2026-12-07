#!/usr/bin/env python3
"""polyrest.py — panggilan REST Polyester Testnet dengan Ed25519 API key.

Dipakai untuk endpoint yang TIDAK ada di SDK (contoh: daily claim).
Private key tidak pernah dikirim ke mana pun — server hanya menyimpan public key,
signature dibuat lokal.

Canonical string (dipisah newline, TANPA newline di akhir):

    <timestamp_ms>
    [<recv_window_ms>]     # hanya kalau header X-API-RECV-WINDOW dikirim
    <METHOD>
    <path>                 # sudah percent-DECODED, tanpa query
    <canonical_query>
    <body_sha256_hex>

Catatan penting: `X-API-TIMESTAMP` maksimal +1 detik dari jam server, dan request
diterima sampai 5 detik setelahnya. Jam mesin harus sinkron (NTP).
"""

import hashlib
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    from envfile import load_env
    load_env()
except Exception:  # pragma: no cover - .env opsional
    pass

API = "https://api.testnet.polyester.com"


class PolyError(RuntimeError):
    def __init__(self, status, code, detail, body=None):
        self.status, self.code, self.detail, self.body = status, code, detail, body
        super().__init__(f"HTTP {status} {code}: {detail}")


# ---------------------------------------------------------------- signing

def canonical_query(raw_query):
    """Normalisasi query persis seperti spesifikasi:
    parse semua pair -> percent-decode -> sort by key lalu value ->
    encode RFC 3986 -> join '&'.

    Contoh: tag=z&q=hello+world&literal=%2B&tag=a&empty=
         -> empty=&literal=%2B&q=hello%20world&tag=a&tag=z
    """
    if not raw_query:
        return ""
    pairs = []
    for part in raw_query.split("&"):
        if not part:
            continue
        if "=" in part:
            k, v = part.split("=", 1)
        else:
            k, v = part, ""
        pairs.append((urllib.parse.unquote_plus(k), urllib.parse.unquote_plus(v)))
    pairs.sort(key=lambda kv: (kv[0], kv[1]))
    return "&".join(
        urllib.parse.quote(k, safe="") + "=" + urllib.parse.quote(v, safe="")
        for k, v in pairs
    )


def build_canonical(timestamp_ms, method, path, raw_query="", body=b"", recv_window=None):
    lines = [str(timestamp_ms)]
    if recv_window is not None:
        lines.append(str(recv_window))
    lines.append(method.upper())
    lines.append(urllib.parse.unquote(path))
    lines.append(canonical_query(raw_query))
    lines.append(hashlib.sha256(body).hexdigest())
    return "\n".join(lines)


def load_keys():
    kid = (os.environ.get("POLY_API_KEY_ID") or os.environ.get("API_KEY_ID") or "").strip()
    priv = (os.environ.get("POLY_API_PRIVATE_KEY") or os.environ.get("API_PRIVATE_KEY") or "").strip()
    if not (kid and priv):
        for p in (os.environ.get("POLY_KEY_FILE"), "api-key.json",
                  os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "api-key.json"),
                  os.path.expanduser("~/.polyester/api-key.json")):
            if p and os.path.exists(p):
                try:
                    d = json.load(open(p))
                except Exception:
                    continue
                kid = kid or d.get("key_id", "")
                priv = priv or d.get("private_key", "")
                if kid and priv:
                    break
    if not kid or not priv:
        raise SystemExit(
            "Kredensial tidak ditemukan. Isi .env (lihat .env.example) atau buat "
            'api-key.json: {"key_id": "ak_...", "private_key": "<64 hex tanpa 0x>"}'
        )
    priv = priv[2:] if priv.lower().startswith("0x") else priv
    if len(priv) != 64:
        raise SystemExit(f"private_key harus 64 hex, dapat {len(priv)} karakter")
    return kid, bytes.fromhex(priv)


def sign(priv_bytes, canonical):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    key = Ed25519PrivateKey.from_private_bytes(priv_bytes)
    return key.sign(canonical.encode("utf-8")).hex()


# ------------------------------------------------------------------- HTTP

def request(method, path, query=None, body=None, timeout=30, auth=True):
    """Satu panggilan REST bertanda tangan. Mengembalikan (status, json)."""
    raw_query = urllib.parse.urlencode(query, doseq=True) if query else ""
    data = json.dumps(body, separators=(",", ":")).encode() if body is not None else None

    url = API + path + ("?" + raw_query if raw_query else "")
    headers = {"accept": "application/json", "user-agent": "polyester-kit/1.0"}
    if data is not None:
        headers["content-type"] = "application/json"

    if auth:
        kid, priv = load_keys()
        # VM: latensi satu arah ke api.testnet.polyester.com ~10 dtk via egress
        # proxy, sementara jendela timestamp API ketat (tolak >1 dtk ke depan,
        # ~5 dtk ke belakang). Offset membuat ts tiba di dalam jendela.
        # Uji 1 Des 22:5x WIB: offset +9/+12 dtk lolos, +6 ke bawah gagal.
        # Setel via env: POLYESTER_TS_OFFSET_MS=10000. Default 0 (tanpa offset).
        ts_off = int(os.environ.get("POLYESTER_TS_OFFSET_MS", "0"))
        ts = str(int(time.time() * 1000) + ts_off)
        headers.update({
            "X-API-KEY-ID": kid,
            "X-API-TIMESTAMP": ts,
            "X-API-SIGNATURE": sign(priv, build_canonical(ts, method, path, raw_query, data or b"")),
        })

    req = urllib.request.Request(url, data=data, method=method.upper(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            d = json.loads(raw)
        except Exception:
            d = {"raw": raw[:300]}
        raise PolyError(e.code, d.get("code") or "", d.get("detail") or d.get("title") or raw[:200], d)
    except urllib.error.URLError as e:
        raise PolyError(0, "NETWORK", str(e.reason))


def daily_claim_status():
    return request("GET", "/v1/trading/daily-claim")[1]


def daily_claim_claim():
    return request("POST", "/v1/trading/daily-claim/claim", body={})[1]
