// Trac autopilot — pure helper klasifikasi hasil misi/autopilot.
// Modul murni (tanpa MCP / tanpa I/O) supaya bisa di-unit-test tanpa
// membelanjakan TNK. Dipakai trac-test/autopilot-and-missions.mjs.
//
// Latar (run 48003798621, 8 Des 2026 13:37–14:15 WIB):
// - 7 misi mengembalikan { blocked: true, state: 'blocked',
//   message: 'Wait for the previous public testnet work to finish.' }
//   TANPA throw — driver lama menganggapnya OK dan lanjut buta.
// - Penyebab blokir: cleanup htlc-refund masih tertunda, terlihat di
//   challenge_status.spending.mission.cleanupPending === true
//   (refund escrow baru terbuka di epoch berikut yang belum ter-sign).
// - Autopilot call gagal: driver mengirim confirmTnk = sisa budget
//   (1,4); tool menuntut confirmTnk = total quote semua misi
//   (1,08 = fees 0,78 + temporary 0,3).

// Semua misi live-testnet + confirmTnk + max fee, dari panel app
// 0.2.16 (terverifikasi run 4). URUTAN (perbaikan 8 Des 2026,
// izin user 17:37 WIB, lalu 21:08 WIB): misi yang tidak memblokir
// dulu (v1-result-codes, endpoints), lalu 7 misi yang SELALU
// terblokir di run 2–4 (htlc-claim, htlc-multisig, transfers,
// htlc-metadata, htlc-broadcast, htlc-app-fees,
// validator-publication), lalu epochs + htlc-refund, dan
// transfer-insufficient PALING AKHIR.
// Alasan epochs/htlc-refund di belakang: keduanya timeout menunggu
// signed refund epoch; fail htlc-refund meninggalkan
// cleanupPending yang memblokir semua mission_run berikut — jadi
// keduanya tidak boleh jalan sebelum misi lain sempat dicoba
// (fail epochs terbukti tidak memblokir misi berikut di run 2).
// Alasan transfer-insufficient paling akhir (8 Des 21:08 WIB):
// misi ini GAGAL 2 run berturut-turut (run 5 & 6) karena lag
// sinkronisasi node publik, dan kegagalannya memblokir 9 misi
// lain yang belum pernah dicoba. Dipindah ke akhir supaya misi
// lain sempat dicoba dulu dan node punya waktu sync lebih lama.
// Catatan: bila htlc-refund fail dan meninggalkan cleanupPending,
// transfer-insufficient sesudahnya bisa ikut terblokir di run itu
// (misi ini sudah pernah PASS di run 2).
// Tidak ada ketergantungan urutan antar-misi yang terdokumentasi.
// Nilai confirmTnk/maxFee TIDAK berubah dari urutan lama.
//
// URUTAN BARU htlc-claim (perbaikan 12 Des 2026, izin user
// 09:02 WIB sesudah run 48): htlc-claim dipindah dari misi tulis
// pertama (posisi 3) ke sesudah validator-publication (posisi 9),
// sebelum epochs. Alasan: run 44–48 htlc-claim gagal 5x beruntun
// dengan sebab berganti-ganti (konfirmasi pending, write-access,
// invalid-payload kode 61) tapi akar sama — node runner dan/atau
// validator penerima masih mengejar sync saat misi tulis pertama
// jalan; sync-soak 6 mnt (commit 7529ac4) tidak menutup jaraknya,
// dan kegagalan claim yang meninggalkan cleanupPending memblokir
// semua misi sesudahnya (run 48: htlc-multisig BLOCKED, 8 misi
// tidak dicoba). Preseden yang sama dengan transfer-insufficient
// (8 Des). Aman dipindah: tiap mission_run mandiri (driver hanya
// mengirim id + confirmTnk, tanpa state antar-misi), lock dibuat
// di dalam misi htlc-claim sendiri (run 48: lock tx confirmed
// sebelum claim tx), dan run 47 membuktikan htlc-multisig,
// transfers, htlc-metadata, htlc-broadcast PASS tanpa htlc-claim
// lolos dulu. Claim TETAP sebelum epochs/htlc-refund/
// transfer-insufficient supaya kegagalan ekor itu (cleanupPending
// htlc-refund) tidak ikut memblokir claim; sebaliknya bila claim
// gagal lagi, yang terblokir hanya ekor yang sama seperti dulu.
// Sync-soak + retry write-access dari commit 7529ac4 dipertahankan.
//
// URUTAN BARU htlc-broadcast (perbaikan 13 Des 2026, izin user
// 08:26 WIB sesudah run 60): htlc-broadcast dipindah dari posisi
// 6 ke PALING AKHIR (sesudah transfer-insufficient). Alasan:
// run 56–60 htlc-broadcast terminal blocked (return TNK pending,
// cleanupPending) dan mengunci semua misi sesudahnya
// (htlc-app-fees, validator-publication, htlc-claim, epochs,
// htlc-refund, transfer-insufficient + autopilot tidak pernah
// tercapai meski saldo cukup). Preseden yang sama dengan
// transfer-insufficient (8 Des) dan htlc-claim (12 Des). Aman
// dipindah: tiap mission_run mandiri, tidak ada ketergantungan
// urutan antar-misi yang terdokumentasi, dan htlc-broadcast
// sudah pernah PASS (run 47; run 60 dihitung PASS tapi terminal
// blocked). Catatan trade-off yang sama seperti
// transfer-insufficient dulu: bila misi ekor sebelumnya
// meninggalkan cleanupPending, htlc-broadcast bisa ikut
// terblokir di run itu — diterima, karena tujuannya membuka
// jalan bagi misi lain yang belum pernah tercapai.
// URUTAN BARU (perbaikan 14 Des 2026 malam, izin user 21:01 WIB
// sesudah run 78-82): akar macet terbukti dari source Challenge
// 0.2.16 (htlc-missions.mjs) + data run: htlc-app-fees WAJIB
// menunggu refundEpoch+1 (lock dibuat di epoch+3, late-claim
// ditolak sesudahnya) = ~4 epoch; epoch testnet riil ~30 mnt
// (run 78 epoch 1668 -> run 82 epoch 1683 dalam 8 jam), jadi
// misi itu butuh ~2 jam. Driver lama menghentikannya lewat
// mission_stop sesudah idle 12 mnt (terminal blocked, cleanup-
// Pending), lalu misi sesudahnya (validator-publication dst)
// kena blocked dan driver menghalt SEMUA sisa + autopilot.
// htlc-app-fees tidak pernah terminal pass di 82 run. Perlakuan
// sama seperti htlc-broadcast (13 Des): misi yang menunggu
// epoch (epochs, htlc-refund, htlc-broadcast, htlc-app-fees)
// SEMUA di ekor, sesudah semua misi non-epoch
// (validator-publication, htlc-claim, transfer-insufficient
// kini dicoba sebelum ekor epoch). Driver menjalankan SATU
// misi ekor per run bergilir (epochTailForRun) dengan tunggu
// idle panjang, sisanya dicatat skipped-rotasi — bukan
// blocked berantai.
export const EPOCH_MISSIONS = ['epochs', 'htlc-refund', 'htlc-broadcast', 'htlc-app-fees'];
// Perbaikan 14 Des 2026 malam (run 84-85): SEMUA misi HTLC bisa
// meninggalkan escrow/cleanupPending bila tx ditolak invalid
// payload (run 84 htlc-metadata, run 85 htlc-multisig) dan
// cleanupPending adalah kunci GLOBAL — mission_run lain pasti
// blocked sesudahnya, tidak ada urutan yang bisa menembusnya.
// Solusi: misi non-escrow dulu, autopilot sebelum ekor, lalu
// SATU misi escrow per run bergilir paling akhir; sisanya
// skipped-rotasi dan dilanjut run berikut sesudah epoch refund.
export const ESCROW_MISSIONS = ['htlc-multisig', 'htlc-metadata', 'htlc-claim', 'epochs', 'htlc-refund', 'htlc-broadcast', 'htlc-app-fees'];
export function escrowTailForRun(epoch) {
  const n = Number(epoch);
  if (!Number.isFinite(n)) return ESCROW_MISSIONS[0];
  return ESCROW_MISSIONS[Math.abs(Math.trunc(n)) % ESCROW_MISSIONS.length];
}
export const LIVE_MISSIONS = [
  { id: 'v1-result-codes', confirmTnk: '0', maxFee: '0' },
  { id: 'endpoints', confirmTnk: '0', maxFee: '0' },
  { id: 'transfers', confirmTnk: '0.19', maxFee: '0.09' },
  { id: 'validator-publication', confirmTnk: '0.42', maxFee: '0.12' },
  { id: 'transfer-insufficient', confirmTnk: '0.13', maxFee: '0.09' },
  { id: 'htlc-multisig', confirmTnk: '0.16', maxFee: '0.06' },
  { id: 'htlc-metadata', confirmTnk: '0.29', maxFee: '0.09' },
  { id: 'htlc-claim', confirmTnk: '0.16', maxFee: '0.06' },
  { id: 'epochs', confirmTnk: '0', maxFee: '0' },
  { id: 'htlc-refund', confirmTnk: '0.13', maxFee: '0.03' },
  { id: 'htlc-broadcast', confirmTnk: '0.29', maxFee: '0.09' },
  { id: 'htlc-app-fees', confirmTnk: '0.39', maxFee: '0.15' },
];

// Misi ekor epoch yang dijalankan run ini: bergilir berdasarkan
// nomor epoch saat preflight (epoch naik ~4 per 2 jam, run tiap
// 2 jam -> giliran berputar). Tanpa epoch terbaca -> epochs
// (gratis, paling ringan). Hanya SATU yang dicoba per run:
// tiap misi ekor menunggu 1-4 epoch (~30-120 mnt) dan
// meninggalkan cleanupPending, jadi menjalankannya berurutan
// dalam satu run mustahil tuntas; yang lain skipped-rotasi.
export function epochTailForRun(epoch) {
  const n = Number(epoch);
  if (!Number.isFinite(n)) return EPOCH_MISSIONS[0];
  return EPOCH_MISSIONS[Math.abs(Math.trunc(n)) % EPOCH_MISSIONS.length];
}

export const MISSION_STATUSES = ['pass', 'fail', 'blocked', 'skipped'];

const toNum = (v) => {
  if (v === null || v === undefined || v === '') return null; // Number(null) === 0 — jangan anggap null sebagai 0 TNK
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// Format TNK tanpa artefak float ("1.08" tetap "1.08", bukan
// "1.0800000000000001") — tool membandingkan nilai confirm persis.
export function fmtTnk(n) {
  const num = toNum(n);
  if (num === null) return null;
  return String(Math.round(num * 1e8) / 1e8);
}

// Apakah respons challenge_mission_run berarti "diblokir" (bukan
// pass/fail)? Bentuk yang teramati di run 2: { blocked: true,
// state: 'blocked', message: 'Wait for the previous public
// testnet work to finish.' } — dikembalikan sebagai hasil sukses,
// BUKAN throw.
export function isBlockedResponse(res) {
  if (!res || typeof res !== 'object') return false;
  return res.blocked === true || res.state === 'blocked';
}

// Klasifikasi SATU hasil percobaan misi menjadi salah satu dari
// pass / fail / blocked (skipped ditangani pemanggil, sebelum call).
// Aturan:
// - respons blocked -> 'blocked' (bukan OK), apa pun terminal-nya.
// - misi masih running setelah tunggu + mission_stop -> 'fail'.
// - terminalState 'pass' -> 'pass'; 'fail' -> 'fail'.
// - tool error tanpa hasil terminal -> 'fail'. Pesan error-nya
//   SUDAH dicatat pemanggil di entry.error, jadi error di sini
//   null (hindari duplikasi saat pemanggil menggabungkan).
// - call kembali tanpa error dan tanpa hasil terminal -> 'pass'
//   (perilaku lama yang dipertahankan untuk misi tanpa result).
export function classifyMissionCall({ callResult = null, callError = null, terminalState = null, terminalMessage = null, idle = true, waitedMs = 0 } = {}) {
  if (isBlockedResponse(callResult)) {
    return {
      status: 'blocked',
      ok: false,
      error: `blocked: ${callResult.message ?? 'Wait for the previous public testnet work to finish.'}`,
    };
  }
  if (!idle) {
    return {
      status: 'fail',
      ok: false,
      error: `misi masih running setelah tunggu ${waitedMs}ms + mission_stop`,
    };
  }
  if (terminalState === 'blocked') {
    // Terminal blocked (mis. htlc-app-fees run 63-82: misi
    // dihentikan/kehabisan budget waktu, return TNK pending)
    // BUKAN pass — driver lama menghitungnya PASS sehingga
    // laporan 6 PASS menyembunyikan macetnya.
    return { status: 'blocked', ok: false, error: `terminal blocked: ${terminalMessage ?? ''}`.slice(0, 500) };
  }
  if (terminalState === 'pass') return { status: 'pass', ok: true, error: null };
  if (terminalState === 'fail') {
    return {
      status: 'fail',
      ok: false,
      error: `terminal fail: ${terminalMessage ?? ''}`.slice(0, 500),
    };
  }
  if (callError) return { status: 'fail', ok: false, error: null };
  return { status: 'pass', ok: true, error: null };
}

// Pre-flight gate dari challenge_status (trimStatus): bila pekerjaan
// testnet sebelumnya masih tertunda, SEMUA mission_run berikut akan
// mengembalikan blocked — run harus dihentikan LEBIH AWAL tanpa
// membelanjakan TNK apa pun.
// Sinyal (terverifikasi di finalStatus run 2):
//   status.spending.mission.cleanupPending === true
//   (+ mission.id = run yang refund-nya tertunda, bila ada)
export function cleanupGateFromStatus(status) {
  const mission = status?.spending?.mission ?? null;
  const pending = mission?.cleanupPending === true;
  return {
    pending,
    missionId: mission?.id ?? null,
    reason: pending
      ? `cleanup pending — refund misi ${mission?.id ?? '(tak diketahui)'} belum selesai (escrow refund baru terbuka di epoch berikut yang belum ter-sign); semua mission_run akan mengembalikan blocked. Tunda run.`
      : null,
  };
}

// confirmTnk autopilot HARUS = total quote semua misi (bukan sisa
// budget). Rumus dari hasil quote run itu sendiri — jangan hardcode
// 1,08, quote bisa berubah di run berikut.
// - utama: quote.total
// - cadangan: quote.fees + quote.temporary
// - bila keduanya tidak tersedia -> null (autopilot dilewati,
//   jangan menebak angka confirm).
export function autopilotConfirmFromQuote(quote) {
  if (!quote || typeof quote !== 'object') {
    return { confirmTnk: null, fees: null, temporary: null, reason: 'quote tidak tersedia' };
  }
  const total = toNum(quote.total);
  const fees = toNum(quote.fees);
  const temporary = toNum(quote.temporary);
  if (total !== null) {
    return { confirmTnk: fmtTnk(total), fees, temporary, reason: null };
  }
  if (fees !== null && temporary !== null) {
    return { confirmTnk: fmtTnk(fees + temporary), fees, temporary, reason: 'total tidak ada di quote — dihitung fees + temporary' };
  }
  return { confirmTnk: null, fees, temporary, reason: 'total quote tidak tersedia (tidak ada total, tidak ada fees+temporary)' };
}

// Fail sementara yang AMAN di-retry di run yang sama (perbaikan
// 12 Des 2026, run 47): validator penerima menolak tx dengan
// RESULT_CODE_NODE_HAS_NO_WRITE_ACCESS (kode 7) — validator itu
// tidak boleh menulis (bukan writer/admin). Kebijakan resmi MSB
// (docs/v1_result_code_policies.md): kode 7 -> pengirim HARUS
// rotasi validator. Penolakan terjadi SEBELUM eksekusi: cost 0,
// tidak ada escrow, tidak ada cleanupPending (run 47: misi
// sesudahnya lolos menulis). Retry misi yang sama sesudah jeda
// singkat = rotasi validator secara alami.
// Syarat ketat supaya tidak ada risiko dobel-spend: terminal fail
// + pesan memuat kode persis + cost terminal persis 0. Fail
// konfirmasi-pending (run 44–46, cost 0,03 escrow) TIDAK
// retryable — retry-nya akan kena blocked cleanupPending.
export function isRetryableWriteAccessFail({ terminalState = null, terminalMessage = null, terminalCost = null } = {}) {
  if (terminalState !== 'fail') return false;
  if (typeof terminalMessage !== 'string' || !terminalMessage.includes('RESULT_CODE_NODE_HAS_NO_WRITE_ACCESS')) return false;
  const cost = toNum(terminalCost);
  return cost === 0;
}

// Keputusan sync-soak sebelum misi tulis pertama (perbaikan
// 12 Des 2026, run 44–46): node di runner mulai dari nol tiap
// run; flag synced=true menyala hampir seketika (poll ke-2,
// confirmedLength 0) padahal node masih tertinggal ~3–5 ribu
// entri dari head jaringan. htlc-claim (saat itu misi tulis
// pertama; sejak 12 Des 2026 dipindah ke posisi 9) menunggu
// konfirmasi signed hanya ~136 dtk di dalam app lalu
// FAIL "confirmation is pending" + escrow 0,03 TNK +
// cleanupPending yang memblokir semua misi berikut.
// Soak: poll panjang signed lokal; selama node mengejar head,
// signed tumbuh jauh lebih cepat dari laju jaringan (~140
// entri/mnt dari selisih preflight antar-run 2 jam). Begitu
// pertumbuhan dalam jendela terakhir turun ke level trickle
// jaringan, node dianggap sudah di head -> mulai misi. Batas
// keras maxSoakMs supaya run tidak menggantung bila sync tidak
// pernah mengejar (hasil terburuk = perilaku lama tanpa soak).
// samples: [{ t: epochMs, signed: number }] urut waktu.
export function soakDecision(samples, { maxSoakMs = 360_000, windowMs = 60_000, tricklePerWindow = 200 } = {}) {
  const valid = (samples ?? []).filter(s => s && Number.isFinite(s.t) && Number.isFinite(s.signed));
  if (valid.length < 2) return { done: false, reason: 'sampel belum cukup' };
  const first = valid[0];
  const last = valid[valid.length - 1];
  if (last.t - first.t >= maxSoakMs) return { done: true, reason: `batas soak ${Math.round(maxSoakMs / 1000)}s tercapai` };
  // Sampel tertua yang masih dalam jendela trailing.
  const windowStart = valid.find(s => last.t - s.t <= windowMs);
  if (!windowStart || last.t - windowStart.t < windowMs * 0.9) {
    return { done: false, reason: 'jendela trickle belum penuh' };
  }
  const growth = last.signed - windowStart.signed;
  if (growth < tricklePerWindow) {
    return { done: true, reason: `signed trickle ${growth} entri/${Math.round(windowMs / 1000)}s (< ${tricklePerWindow}) — node di head` };
  }
  return { done: false, reason: `signed masih mengejar: +${growth} entri/${Math.round(windowMs / 1000)}s` };
}

// Hitungan jujur hasil run: pass / fail / blocked / skipped dari
// field entry.status (bukan dari entry.ok — ok=true dulu ikut
// menghitung respons blocked sebagai OK).
export function summarizeMissions(missions) {
  const counts = { pass: 0, fail: 0, blocked: 0, skipped: 0, unknown: 0 };
  for (const m of missions ?? []) {
    if (m?.status && counts[m.status] !== undefined) counts[m.status]++;
    else counts.unknown++;
  }
  return counts;
}
