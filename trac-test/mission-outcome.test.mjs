// Unit test modul murni trac-test/mission-outcome.mjs.
// TIDAK menyentuh jaringan / MCP / wallet / TNK — hanya logika
// klasifikasi atas fixture yang disalin dari hasil run nyata.
// Jalankan: node --test trac-test/mission-outcome.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_MISSIONS,
  isBlockedResponse,
  classifyMissionCall,
  cleanupGateFromStatus,
  autopilotConfirmFromQuote,
  summarizeMissions,
  fmtTnk,
  isRetryableWriteAccessFail,
  soakDecision,
  EPOCH_MISSIONS,
  epochTailForRun,
} from './mission-outcome.mjs';

// Fixture: respons blocked persis seperti di autopilot-run2-result.json
// (misi htlc-claim, durationMs 4 — kembali instan tanpa throw).
const BLOCKED_RESPONSE = {
  blocked: true,
  state: 'blocked',
  network: 'testnet',
  mission: 'htlc-claim',
  message: 'Wait for the previous public testnet work to finish.',
};
// Fixture: finalStatus run 2 — spending.mission.cleanupPending true.
const STATUS_CLEANUP_PENDING = {
  spending: {
    cap: '1',
    mission: { id: '54854340-6678-44de-bb10-501d8022056e', cleanupPending: true },
    busy: false,
  },
};
const STATUS_CLEAN = {
  spending: { cap: '1', mission: { id: 'x', cleanupPending: false }, busy: false },
};
// Fixture: quote run 2 — total 1,08 = fees 0,78 + temporary 0,3.
const QUOTE_RUN2 = {
  action: 'missions', network: 'testnet', total: '1.08', fees: '0.78', temporary: '0.3', unit: 'TNK',
};

test('isBlockedResponse: respons blocked run 2 terdeteksi', () => {
  assert.equal(isBlockedResponse(BLOCKED_RESPONSE), true);
  assert.equal(isBlockedResponse({ state: 'blocked' }), true);
  assert.equal(isBlockedResponse({ blocked: true }), true);
  assert.equal(isBlockedResponse({ state: 'pass' }), false);
  assert.equal(isBlockedResponse(null), false);
  assert.equal(isBlockedResponse('teks'), false);
});

test('classifyMissionCall: blocked BUKAN ok (bug run 2)', () => {
  const c = classifyMissionCall({ callResult: BLOCKED_RESPONSE, terminalState: 'idle', idle: true });
  assert.equal(c.status, 'blocked');
  assert.equal(c.ok, false);
  assert.match(c.error, /Wait for the previous public testnet work/);
});

test('classifyMissionCall: terminal pass/fail', () => {
  assert.deepEqual(
    classifyMissionCall({ callResult: { ok: true }, terminalState: 'pass', idle: true }).status,
    'pass',
  );
  const f = classifyMissionCall({
    callResult: {}, terminalState: 'fail',
    terminalMessage: 'Timed out waiting for the signed refund epoch.', idle: true,
  });
  assert.equal(f.status, 'fail');
  assert.equal(f.ok, false);
  assert.match(f.error, /Timed out waiting for the signed refund epoch/);
});

test('classifyMissionCall: tool error tanpa terminal = fail', () => {
  const c = classifyMissionCall({ callError: 'boom', terminalState: null, idle: true });
  assert.equal(c.status, 'fail');
  assert.equal(c.ok, false);
});

test('classifyMissionCall: masih running setelah stop = fail', () => {
  const c = classifyMissionCall({ callResult: {}, terminalState: 'running', idle: false, waitedMs: 720000 });
  assert.equal(c.status, 'fail');
  assert.match(c.error, /masih running/);
});

test('classifyMissionCall: call ok tanpa hasil terminal = pass (perilaku lama)', () => {
  const c = classifyMissionCall({ callResult: { something: 1 }, terminalState: null, idle: true });
  assert.equal(c.status, 'pass');
  assert.equal(c.ok, true);
});

test('cleanupGateFromStatus: cleanupPending true -> gate aktif', () => {
  const g = cleanupGateFromStatus(STATUS_CLEANUP_PENDING);
  assert.equal(g.pending, true);
  assert.equal(g.missionId, '54854340-6678-44de-bb10-501d8022056e');
  assert.match(g.reason, /cleanup pending/);
});

test('cleanupGateFromStatus: cleanupPending false / tanpa spending -> gate mati', () => {
  assert.equal(cleanupGateFromStatus(STATUS_CLEAN).pending, false);
  assert.equal(cleanupGateFromStatus({}).pending, false);
  assert.equal(cleanupGateFromStatus(null).pending, false);
});

test('autopilotConfirmFromQuote: confirm = total quote, bukan sisa budget', () => {
  const a = autopilotConfirmFromQuote(QUOTE_RUN2);
  assert.equal(a.confirmTnk, '1.08');
  assert.equal(a.fees, 0.78);
  assert.equal(a.temporary, 0.3);
  // Sisa budget run 2 adalah 1,4 — itu yang SALAH dikirim driver lama.
  assert.notEqual(a.confirmTnk, '1.4');
});

test('autopilotConfirmFromQuote: cadangan fees+temporary bila total hilang', () => {
  const a = autopilotConfirmFromQuote({ fees: '0.78', temporary: '0.3' });
  assert.equal(a.confirmTnk, '1.08');
});

test('autopilotConfirmFromQuote: quote kosong -> null (jangan menebak)', () => {
  assert.equal(autopilotConfirmFromQuote({}).confirmTnk, null);
  assert.equal(autopilotConfirmFromQuote(null).confirmTnk, null);
  assert.equal(autopilotConfirmFromQuote({ error: 'x' }).confirmTnk, null);
});

test('fmtTnk: tanpa artefak float', () => {
  assert.equal(fmtTnk(0.78 + 0.3), '1.08');
  assert.equal(fmtTnk('1.08'), '1.08');
  assert.equal(fmtTnk(null), null);
});

test('summarizeMissions: hitungan jujur run 2 (3 pass / 2 fail / 7 blocked)', () => {
  // Status per misi run 2 setelah perbaikan (bukan "10 OK" versi driver lama).
  const missions = [
    { id: 'v1-result-codes', status: 'pass' },
    { id: 'epochs', status: 'fail' },
    { id: 'endpoints', status: 'pass' },
    { id: 'transfer-insufficient', status: 'pass' },
    { id: 'htlc-refund', status: 'fail' },
    { id: 'htlc-claim', status: 'blocked' },
    { id: 'htlc-multisig', status: 'blocked' },
    { id: 'transfers', status: 'blocked' },
    { id: 'htlc-metadata', status: 'blocked' },
    { id: 'htlc-broadcast', status: 'blocked' },
    { id: 'htlc-app-fees', status: 'blocked' },
    { id: 'validator-publication', status: 'blocked' },
  ];
  assert.deepEqual(summarizeMissions(missions), { pass: 3, fail: 2, blocked: 7, skipped: 0, unknown: 0 });
});

// Urutan misi (perbaikan 8 Des 2026, izin user 17:37 WIB lalu
// 21:08 WIB): 7 misi yang selalu BLOCKED di run 2–4 harus dicoba
// SEBELUM epochs dan htlc-refund supaya timeout refund epoch +
// cleanupPending tidak memblokir misi lain; transfer-insufficient
// paling akhir karena gagal 2 run berturut-turut (run 5 & 6,
// lag sinkronisasi node publik) dan memblokir 9 misi lain.
// Perbaikan 12 Des 2026 (izin user 09:02 WIB sesudah run 48):
// htlc-claim dipindah dari misi tulis pertama ke sesudah
// validator-publication (tetap sebelum epochs) — gagal 5 run
// beruntun (44–48) karena lag sync node/validator dan
// cleanupPending-nya memblokir misi sesudahnya.
const PREVIOUSLY_BLOCKED = [
  'htlc-claim', 'htlc-multisig', 'transfers', 'htlc-metadata',
  'htlc-broadcast', 'htlc-app-fees', 'validator-publication',
];

test('LIVE_MISSIONS: urutan persis — non-epoch dulu, ekor epoch terakhir, htlc-app-fees paling akhir (14 Des malam)', () => {
  assert.deepEqual(LIVE_MISSIONS.map(m => m.id), [
    'v1-result-codes',
    'endpoints',
    'htlc-multisig',
    'transfers',
    'htlc-metadata',
    'validator-publication',
    'htlc-claim',
    'transfer-insufficient',
    'epochs',
    'htlc-refund',
    'htlc-broadcast',
    'htlc-app-fees',
  ]);
});

test('LIVE_MISSIONS: htlc-claim bukan misi tulis pertama — semua misi tulis lain (selain ekor) jalan duluan', () => {
  const ids = LIVE_MISSIONS.map(m => m.id);
  const claimIdx = ids.indexOf('htlc-claim');
  for (const id of ['htlc-multisig', 'transfers', 'htlc-metadata', 'validator-publication']) {
    assert.ok(ids.indexOf(id) < claimIdx, `${id} harus sebelum htlc-claim`);
  }
  // Claim tetap sebelum ekor yang kegagalannya meninggalkan
  // cleanupPending, supaya tidak ikut terblokir ekor itu.
  for (const id of ['epochs', 'htlc-refund', 'transfer-insufficient']) {
    assert.ok(claimIdx < ids.indexOf(id), `htlc-claim harus sebelum ${id}`);
  }
});

test('LIVE_MISSIONS: empat terakhir = ekor epoch persis EPOCH_MISSIONS, semua non-epoch sebelum ekor', () => {
  const ids = LIVE_MISSIONS.map(m => m.id);
  assert.deepEqual(ids.slice(-4), EPOCH_MISSIONS);
  assert.deepEqual(EPOCH_MISSIONS, ['epochs', 'htlc-refund', 'htlc-broadcast', 'htlc-app-fees']);
  for (const id of ids.slice(0, -4)) {
    assert.ok(!EPOCH_MISSIONS.includes(id), `${id} bukan misi ekor epoch`);
  }
  // validator-publication + htlc-claim kini dicoba sebelum ekor
  // (dulu terblokir htlc-app-fees di posisi 6, run 63-82).
  assert.ok(ids.indexOf('validator-publication') < ids.indexOf('epochs'));
  assert.ok(ids.indexOf('htlc-claim') < ids.indexOf('epochs'));
});

test('epochTailForRun: bergilir dari nomor epoch, fallback epochs', () => {
  assert.equal(epochTailForRun(1684), 'epochs');
  assert.equal(epochTailForRun(1685), 'htlc-refund');
  assert.equal(epochTailForRun(1686), 'htlc-broadcast');
  assert.equal(epochTailForRun(1687), 'htlc-app-fees');
  assert.equal(epochTailForRun(null), 'epochs');
  assert.equal(epochTailForRun(undefined), 'epochs');
});

test('classifyMissionCall: terminal blocked BUKAN pass (htlc-app-fees run 63-82)', () => {
  const c = classifyMissionCall({
    callResult: {}, terminalState: 'blocked', idle: true,
    terminalMessage: 'The mission stopped or reached its time budget. Testnet TNK return is pending.',
  });
  assert.equal(c.status, 'blocked');
  assert.equal(c.ok, false);
});

test('LIVE_MISSIONS: 12 misi unik, confirmTnk/maxFee tidak berubah dari urutan lama', () => {
  assert.equal(LIVE_MISSIONS.length, 12);
  assert.equal(new Set(LIVE_MISSIONS.map(m => m.id)).size, 12);
  const byId = Object.fromEntries(LIVE_MISSIONS.map(m => [m.id, m]));
  // Nilai panel 0.2.16 yang sama seperti sebelum perubahan urutan.
  assert.deepEqual(byId['epochs'], { id: 'epochs', confirmTnk: '0', maxFee: '0' });
  assert.deepEqual(byId['htlc-refund'], { id: 'htlc-refund', confirmTnk: '0.13', maxFee: '0.03' });
  assert.deepEqual(byId['validator-publication'], { id: 'validator-publication', confirmTnk: '0.42', maxFee: '0.12' });
  assert.deepEqual(byId['transfer-insufficient'], { id: 'transfer-insufficient', confirmTnk: '0.13', maxFee: '0.09' });
  const totalMaxFee = LIVE_MISSIONS.reduce((s, m) => s + Number(m.maxFee), 0);
  assert.equal(fmtTnk(totalMaxFee), '0.78'); // = fees di quote run 2–4
});

// Fixture run 47: htlc-claim ditolak validator tanpa akses tulis,
// cost 0, 1,5 dtk — aman di-retry (rotasi validator).
const CLAIM_FAIL_RUN47 = {
  terminalState: 'fail',
  terminalMessage: 'The public testnet validator refused da5f741d38e29dd6563b24e934d0ce4dd6fd1997c182a63f9c51fa80900d3001 (RESULT_CODE_NODE_HAS_NO_WRITE_ACCESS).',
  terminalCost: '0',
};
// Fixture run 44–46: konfirmasi pending, cost 0,03 escrow —
// TIDAK boleh di-retry (cleanupPending akan memblokir).
const CLAIM_FAIL_RUN44 = {
  terminalState: 'fail',
  terminalMessage: 'Signed public testnet confirmation is pending for 4a2b91757b985783a9b4e843f5b7a4c78ddb0f2fe35b0073e4ace7ca92d327eb. Testnet TNK return is pending. Still waiting to return testnet TNK.',
  terminalCost: '0.03',
};

test('isRetryableWriteAccessFail: penolakan write-access cost 0 (run 47) retryable', () => {
  assert.equal(isRetryableWriteAccessFail(CLAIM_FAIL_RUN47), true);
});

test('isRetryableWriteAccessFail: konfirmasi pending + escrow (run 44) TIDAK retryable', () => {
  assert.equal(isRetryableWriteAccessFail(CLAIM_FAIL_RUN44), false);
});

test('isRetryableWriteAccessFail: write-access tapi cost > 0 TIDAK retryable (anti dobel-spend)', () => {
  assert.equal(isRetryableWriteAccessFail({ ...CLAIM_FAIL_RUN47, terminalCost: '0.03' }), false);
  assert.equal(isRetryableWriteAccessFail({ ...CLAIM_FAIL_RUN47, terminalCost: null }), false);
});

test('isRetryableWriteAccessFail: pass / tanpa pesan TIDAK retryable', () => {
  assert.equal(isRetryableWriteAccessFail({ terminalState: 'pass', terminalMessage: null, terminalCost: '0' }), false);
  assert.equal(isRetryableWriteAccessFail({}), false);
  assert.equal(isRetryableWriteAccessFail(), false);
});

test('soakDecision: pertumbuhan trickle di head -> selesai', () => {
  const samples = [
    { t: 0, signed: 1_700_000 },
    { t: 30_000, signed: 1_700_070 },
    { t: 60_000, signed: 1_700_140 },
  ];
  const d = soakDecision(samples);
  assert.equal(d.done, true);
  assert.match(d.reason, /trickle/);
});

test('soakDecision: signed masih mengejar cepat -> lanjut soak', () => {
  const samples = [
    { t: 0, signed: 1_700_000 },
    { t: 30_000, signed: 1_701_500 },
    { t: 60_000, signed: 1_703_000 },
  ];
  assert.equal(soakDecision(samples).done, false);
});

test('soakDecision: batas keras soak -> selesai walau masih mengejar', () => {
  const samples = [
    { t: 0, signed: 1_700_000 },
    { t: 360_000, signed: 1_720_000 },
  ];
  const d = soakDecision(samples);
  assert.equal(d.done, true);
  assert.match(d.reason, /batas soak/);
});

test('soakDecision: sampel belum cukup / jendela belum penuh -> lanjut', () => {
  assert.equal(soakDecision([]).done, false);
  assert.equal(soakDecision([{ t: 0, signed: 1 }]).done, false);
  assert.equal(soakDecision([{ t: 0, signed: 1 }, { t: 30_000, signed: 2 }]).done, false);
});
