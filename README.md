# muse-backup-box

Mesin cadangan (GitHub Codespace 2-core) untuk kerja skrip kalau
**Simular Box** (`main`) dan **Prized box** (`blueberry`) sama-sama mati.

Isi repo ini: kit klaim harian **Polyester Testnet** jalur VM
(`scripts/`), siap jalan di Codespace. **TANPA kredensial apa pun** —
API key tidak pernah masuk repo ini.

## Cara pakai saat box mati

1. Buka https://github.com/HisyamMahfuDz/muse-backup-box
2. Tombol **Code** → tab **Codespaces** → **Create codespace on main**.
   Pilih mesin **2-core** (paling hemat kuota).
3. Tunggu Codespace siap (post-create install dependensi otomatis).
4. Masukkan API key Polyester ke Codespace yang **sedang jalan** saja
   (JANGAN commit ke repo). Dua cara:
   - Dari VM/laptop yang pegang key: `gh codespace cp ~/.polyester/api-key.json <nama-codespace>:~/.polyester/api-key.json`
   - Atau di terminal Codespace: `mkdir -p ~/.polyester && cat > ~/.polyester/api-key.json`,
     lalu tempel isi `{"key_id": "ak_...", "private_key": "<64 hex>"}` dan `Ctrl+D`.
     File itu `chmod 600` dan hanya hidup di Codespace itu.
5. Cek status (read-only, aman):
   ```bash
   NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
     .venv/bin/python scripts/claim.py --status
   ```
   State yang tampil harusnya `CLAIMED` kalau klaim hari itu sudah masuk.
6. Kalau state `AVAILABLE` (belum diklaim hari itu), klaim lewat wrapper
   yang mengukur latensi dulu:
   ```bash
   NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
     .venv/bin/python scripts/vm-claim.py
   ```
   Wrapper mengukur RTT ke API, menghitung offset timestamp
   (`offset = RTT − 2 dtk`), lalu klaim dan memverifikasi state akhir
   server-side. Jangan jalankan `claim.py` langsung tanpa offset —
   API menolak timestamp di luar jendela (~5 dtk ke belakang, ~1 dtk
   ke depan).
7. Selesai: **Stop codespace** (github.com → Codespaces → Stop, atau
   `gh codespace stop`) supaya kuota tidak jalan terus. Key yang tadi
   dimasukkan ikut hilang bersama Codespace yang dihapus; kalau
   Codespace hanya di-stop, hapus key manual bila sudah tidak perlu:
   `rm ~/.polyester/api-key.json`.

## Kuota

Akun GitHub Free personal: **120 core-hours/bulan**. Mesin 2-core
menghabiskan 2 core-hours per jam → **~60 jam/bulan**. Cukup untuk
klaim harian (beberapa menit per hari). Kalau kuota habis, Codespace
hanya diblokir sampai siklus berikutnya — tidak ada tagihan selama
tidak ada kartu yang tersimpan di akun GitHub.

## Batasan (jujur)

- **Trade & strategi Polyester TIDAK bisa dari sini** — sama seperti
  VM: script trade/strategi memakai SDK resmi Polyester yang membatasi
  skew timestamp 500 ms dan tidak bisa di-offset. Hanya klaim harian
  (jalur REST `polyrest`) yang bisa jalan.
- **Freebuff make.fun tetap butuh Box** — butuh browser GUI/desktop,
  Codespace tidak menyediakan itu.
- Latensi Codespace → API Polyester belum tentu sama dengan VM;
  `vm-claim.py` mengukur RTT live tiap jalan, jadi offset menyesuaikan
  sendiri. Kalau klaim gagal dua kali berturut-turut, catat RTT yang
  tampil di log dan laporkan — jangan diulang membabi buta.

## Keamanan

- Jangan pernah commit `api-key.json`, `.env`, atau file `state/`
  (sudah ada di `.gitignore`).
- Jangan pernah menampilkan isi API key di log/chat/screenshot.
- Key yang dimasukkan ke Codespace hanya untuk sesi itu; hapus setelah
  selesai bila Codespace dipertahankan.
