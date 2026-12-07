"""envfile.py — loader .env sederhana (nol dependency).

Dipakai supaya `cp .env.example .env` langsung bekerja tanpa `export` manual.
Format yang didukung: KEY=VALUE, komentar `#`, kutip tunggal/ganda opsional.
Env yang sudah ada di shell TIDAK ditimpa (shell selalu menang).
"""

import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT = os.path.join(ROOT, ".env")


def load_env(path=None):
    path = path or os.environ.get("POLY_ENV_FILE") or DEFAULT
    if not os.path.exists(path):
        return False
    try:
        lines = open(path).read().splitlines()
    except Exception:
        return False
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        if key.startswith("export "):
            key = key[len("export "):].strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
            val = val[1:-1]
        if key and key not in os.environ:
            os.environ[key] = val
    return True
