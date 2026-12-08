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
export const LIVE_MISSIONS = [
  { id: 'v1-result-codes', confirmTnk: '0', maxFee: '0' },
  { id: 'endpoints', confirmTnk: '0', maxFee: '0' },
  { id: 'htlc-claim', confirmTnk: '0.16', maxFee: '0.06' },
  { id: 'htlc-multisig', confirmTnk: '0.16', maxFee: '0.06' },
  { id: 'transfers', confirmTnk: '0.19', maxFee: '0.09' },
  { id: 'htlc-metadata', confirmTnk: '0.29', maxFee: '0.09' },
  { id: 'htlc-broadcast', confirmTnk: '0.29', maxFee: '0.09' },
  { id: 'htlc-app-fees', confirmTnk: '0.39', maxFee: '0.15' },
  { id: 'validator-publication', confirmTnk: '0.42', maxFee: '0.12' },
  { id: 'epochs', confirmTnk: '0', maxFee: '0' },
  { id: 'htlc-refund', confirmTnk: '0.13', maxFee: '0.03' },
  { id: 'transfer-insufficient', confirmTnk: '0.13', maxFee: '0.09' },
];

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
