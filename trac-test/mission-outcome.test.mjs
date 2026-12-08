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
const PREVIOUSLY_BLOCKED = [
  'htlc-claim', 'htlc-multisig', 'transfers', 'htlc-metadata',
  'htlc-broadcast', 'htlc-app-fees', 'validator-publication',
];

test('LIVE_MISSIONS: urutan persis — 7 misi terblokir sebelum epochs/htlc-refund, transfer-insufficient terakhir', () => {
  assert.deepEqual(LIVE_MISSIONS.map(m => m.id), [
    'v1-result-codes',
    'endpoints',
    'htlc-claim',
    'htlc-multisig',
    'transfers',
    'htlc-metadata',
    'htlc-broadcast',
    'htlc-app-fees',
    'validator-publication',
    'epochs',
    'htlc-refund',
    'transfer-insufficient',
  ]);
});

test('LIVE_MISSIONS: tiga terakhir epochs, htlc-refund, transfer-insufficient (terakhir persis)', () => {
  const ids = LIVE_MISSIONS.map(m => m.id);
  assert.equal(ids[ids.length - 3], 'epochs');
  assert.equal(ids[ids.length - 2], 'htlc-refund');
  assert.equal(ids[ids.length - 1], 'transfer-insufficient');
  for (const id of PREVIOUSLY_BLOCKED) {
    assert.ok(ids.indexOf(id) < ids.indexOf('epochs'), `${id} harus sebelum epochs`);
    assert.ok(ids.indexOf(id) < ids.indexOf('htlc-refund'), `${id} harus sebelum htlc-refund`);
    assert.ok(ids.indexOf(id) < ids.indexOf('transfer-insufficient'), `${id} harus sebelum transfer-insufficient`);
  }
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
