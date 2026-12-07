# Codespaces backup — panduan pemakaian

Cadangan ke-3 untuk klaim harian Polyester kalau Simular Box (`main`) dan
Prized box (`blueberry`) sama-sama mati. Repo:
https://github.com/HisyamMahfuDz/muse-backup-box (publik, tanpa kredensial).

## Status 7 Des 2026

- Repo dibuat + push (2 commit). Codespace 2-core (`standardLinux32gb`,
  devcontainer Python 3.12 + Node 20 + sshd) dibuat dan Available.
- **Tes live dari VM BELUM berhasil.** `gh codespace ssh` / `cp` /
  `rebuild` gagal dari VM ini — relay tunnel GitHub (devtunnels) mati di
  egress proxy: `error reading server preface ... use of closed network
  connection` (loopback gRPC relay). Sudah dicoba: ssh 5x, rebuild 1x,
  `GODEBUG=http2client=0`, `--server-port`, debug flag, codespace baru
  dengan sshd — semua gagal di titik yang sama. API REST GitHub normal
  (create/list/stop/delete jalan), jadi Codespace bisa dikelola dari VM,
  tapi **masuk ke terminalnya harus lewat web** (github.com/codespaces →
  Open in browser) — di sana terminal jalan normal.
- Codespace yang masih ada: `special-space-orbit-7v554r7v44r92rx7x`
  (dibuat 7 Des 2026, di-stop setelah penyiapan).
  Web: https://github.com/codespaces/special-space-orbit-7v554r7v44r92rx7x
- RTT Codespace → API Polyester **belum terukur** (tes live belum jalan);
  `vm-claim.py` mengukur RTT live tiap jalan, jadi offset menyesuaikan
  sendiri.

## Cara pakai saat box mati

1. Buat Codespace: repo → **Code** → tab **Codespaces** →
   **Create codespace on main**, pilih mesin **2-core** (paling hemat).
   Atau dari VM: `gh codespace create -R HisyamMahfuDz/muse-backup-box --machine standardLinux32gb`
2. Buka terminal web Codespace.
3. Masukkan API key Polyester ke Codespace yang **sedang jalan** saja
   (JANGAN commit ke repo):
   ```bash
   mkdir -p ~/.polyester && cat > ~/.polyester/api-key.json
   ```
   Tempel isi `{"key_id": "ak_...", "private_key": "<64 hex>"}`, lalu
   `Ctrl+D`, kemudian `chmod 600 ~/.polyester/api-key.json`.
   (`gh codespace cp` dari VM TIDAK jalan — relay yang sama.)
4. Cek status (read-only, aman):
   ```bash
   NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
     .venv/bin/python scripts/claim.py --status
   ```
   Harusnya `CLAIMED` kalau klaim hari itu sudah masuk.
5. Kalau state `AVAILABLE` (belum diklaim hari itu), klaim lewat wrapper:
   ```bash
   NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
     .venv/bin/python scripts/vm-claim.py
   ```
   Wrapper mengukur RTT, menghitung offset (`offset = RTT − 2 dtk`),
   lalu klaim dan memverifikasi state akhir server-side. Jangan jalankan
   `claim.py` langsung tanpa offset — API menolak timestamp di luar
   jendela (~5 dtk ke belakang, ~1 dtk ke depan).
6. Selesai: **Stop codespace** (`gh codespace stop -c <nama>` atau dari
   web github.com/codespaces) supaya kuota tidak jalan terus. Kalau
   Codespace hanya di-stop (tidak dihapus), hapus key manual:
   `rm ~/.polyester/api-key.json`.

## Kuota

Akun GitHub Free personal: **120 core-hours/bulan**. Mesin 2-core
menghabiskan 2 core-hours per jam → **~60 jam/bulan**. Cukup untuk klaim
harian (beberapa menit per hari). Tanpa kartu di akun GitHub, kuota habis
= diblokir sampai siklus berikut, tidak ada tagihan.
Pemakaian 7 Des 2026: ~0,7 core-hours (dua codespace, total ±21 menit).

## Batasan (jujur)

- **Trade & strategi Polyester TIDAK bisa dari sini** — sama seperti VM:
  script trade/strategi memakai SDK resmi yang membatasi skew timestamp
  500 ms dan tidak bisa di-offset. Hanya klaim harian (jalur REST
  `polyrest`) yang bisa jalan.
- **Freebuff make.fun tetap butuh Box** — butuh browser GUI/desktop,
  Codespace tidak menyediakan itu.
- Klaim 1x/hari; jangan dobel-klaim — cek status dulu sebelum klaim.
- Kalau klaim gagal dua kali berturut-turut, catat RTT yang tampil di
  log dan laporkan — jangan diulang membabi buta.

## Keamanan

- Jangan pernah commit `api-key.json`, `.env`, atau file `state/`
  (sudah ada di `.gitignore`).
- Jangan pernah menampilkan isi API key di log/chat/screenshot.
- Key yang dimasukkan ke Codespace hanya untuk sesi itu; hapus setelah
  selesai bila Codespace dipertahankan.
