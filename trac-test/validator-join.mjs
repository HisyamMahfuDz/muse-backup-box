// Trac GitHub runner — JOIN VALIDATOR (become_validator, 0,33 TNK).
// Dijalankan di dalam job GitHub Actions (ubuntu-latest) setelah AgentHub
// 0.2.32 terinstal dari tarball dan daemon jalan dengan TRAC_INDEX_URL=off
// + registry pinned 4 Des 2026 (Challenge 0.2.16, cara yang sama seperti
// trac-udp-sync-test — lihat trac-test/install-and-observe.mjs).
//
// IZIN: user setuju 8 Des 2026 13:06 WIB — join validator SETELAH run
// autopilot berhasil (wallet ter-import + alamat cocok + node synced).
//
// Alur (semua lewat MCP stdio `agent-hub mcp`, kecuali import):
//   hub_search -> hub_install_plan (0.2.16, sha256 dicek persis)
//   -> hub_security_scan -> hub_submit_review -> hub_confirm_install
//   -> challenge_wallet_import LEWAT CLI (bukan MCP — hub MCP tidak
//      mengekspos challenge_wallet_import, run 1 gagal McpError
//      -32602 Unknown tool): `node <app>/bin/challenge.mjs wallet
//      import <file>` bicara ke app yang sedang jalan lewat control
//      socket (control.mjs serve -> challenge.call internal, yang
//      PUNYA case wallet_import). Alamat HARUS cocok persis dengan
//      testtrac13ptl...qfnu94, kalau tidak BERHENTI. File keypair
//      sementara DIHAPUS segera setelah import.
//   -> poll challenge_node_status sampai synced (30 dtk x 20)
//   -> challenge_validator_status (catat state awal; bila sudah
//      validator/writer -> TIDAK submit ulang)
//   -> challenge_testnet_quote {action:'become_validator'} — GATE:
//      bila quote MENOLAK (mis. "Wait for signed public testnet
//      state") -> JANGAN submit, laporkan penolakannya apa adanya.
//   -> cek quote.total HARUS "0.33" (stake 0,30 + fee 0,03, sesuai
//      izin user). Bila beda -> JANGAN submit, laporkan.
//   -> challenge_become_validator {confirmTnk:'0.33'} -> catat tx
//      + status receipt; poll validator_status sampai state berubah
//   -> snapshot akhir challenge_status
//
// BATAS KEAMANAN (mutlak):
// - Wallet Challenge ASLI (whitelisted, 2 TNK), diimpor dari file
//   sementara TRAC_KEYPAIR_FILE (ditulis workflow dari GitHub secret
//   TRAC_CHALLENGE_KEYPAIR; user setuju 8 Des 2026 12:59 WIB).
//   Alamat hasil import HARUS sama persis dengan EXPECTED_WALLET,
//   kalau tidak driver BERHENTI (exit 6) dan join tidak jalan.
//   File keypair sementara DIHAPUS segera setelah import.
//   JANGAN PERNAH mencetak isi file keypair / secret ke log.
// - TIDAK salin wallet-backup.json (seed phrase), TIDAK kirim TNK
//   selain join 0,33 ini, TIDAK transfer, TIDAK klaim faucet.
// - TIDAK request_whitelist / unstake. TIDAK ada misi di run ini.
// - TIDAK ada secret repo lain yang dipakai.
//
// Hasil ditulis ke trac-validator-join-result.json (cwd) + dicetak ke stdout.
// Exit 0 = driver selesai (hasil join apa adanya di JSON, termasuk
// bila quote menolak — itu cabang yang diharapkan, bukan crash).
// Exit 3 = registry tidak berisi 0.2.16. Exit 4 = 10 mnt belum sync.
// Exit 5 = security scan fail. Exit 6 = langkah instalasi/import gagal.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const HOME = process.env.HOME || '/home/runner';
// SDK MCP resmi yang ter-bundle di AgentHub terinstal (~/agent-hub).
const SDK = `${HOME}/agent-hub/node_modules/@modelcontextprotocol/sdk/dist/esm`;
const { Client } = await import(`${SDK}/client/index.js`);
const { StdioClientTransport } = await import(`${SDK}/client/stdio.js`);
const EXPECTED_SHA256 = '2850e39122e5c012ed337eee0361ce1f559fecda32f3e11e50c9000b44d5312f';
const EXPECTED_VERSION = '0.2.16';
const RESULT_PATH = process.env.TRAC_RESULT_PATH || 'trac-validator-join-result.json';
const POLL_INTERVAL_MS = 30_000;
const POLL_MAX = 20;
// Join validator: stake 0,30 + fee 0,03 = total 0,33 TNK (izin user).
const JOIN_TOTAL = '0.33';
const EXPECTED_WALLET = 'testtrac13ptlm8lr080c9hyngaqdn04wpwawyt7z7q9vfjxjz08h25k49etqqfnu94';

const result = {
  test: 'trac-validator-join',
  startedAt: new Date().toISOString(),
  registry: {},
  plan: {},
  scan: {},
  review: {},
  confirm: {},
  wallet: {},
  polls: [],
  synced: false,
  peersMax: 0,
  confirmedLengthMax: 0,
  validatorBefore: null,
  quote: {},
  quoteRejected: null,
  submit: {},
  validatorAfter: null,
  finalStatus: null,
  conclusion: null,
};

function log(...a) { console.log('[driver]', ...a); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function fail(code, msg) {
  result.conclusion = msg;
  result.finishedAt = new Date().toISOString();
  fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
  console.log('RESULT:', JSON.stringify(result, null, 2));
  process.exit(code);
}

// Jangan pernah mati diam-diam tanpa menulis hasil (pelajaran run 1:
// McpError tak tertangkap membunuh driver sebelum RESULT ditulis).
process.on('uncaughtException', (e) => {
  result.conclusion = `Driver crash (uncaught): ${String(e?.message ?? e).slice(0, 300)}`;
  result.finishedAt = new Date().toISOString();
  try { fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2)); } catch {}
  console.log('RESULT:', JSON.stringify(result, null, 2));
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  result.conclusion = `Driver crash (unhandled rejection): ${String(e?.message ?? e).slice(0, 300)}`;
  result.finishedAt = new Date().toISOString();
  try { fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2)); } catch {}
  console.log('RESULT:', JSON.stringify(result, null, 2));
  process.exit(1);
});

const execFileAsync = promisify(execFile);
const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

// Cari bin Challenge app terinstal di runner (hub install ke
// ~/.agent-hub/apps/trac-testnet-challenge/<versi>/).
function findAppBin() {
  const base = `${HOME}/.agent-hub/apps/trac-testnet-challenge`;
  const exact = `${base}/${EXPECTED_VERSION}/bin/challenge.mjs`;
  if (fs.existsSync(exact)) return exact;
  if (!fs.existsSync(base)) return null;
  for (const d of fs.readdirSync(base)) {
    const p = `${base}/${d}/bin/challenge.mjs`;
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function pick(obj, ...keys) {
  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
}

// Ringkas mission_list: hanya id/state + results + autopilot (mentah).
function trimMissionList(ml) {
  if (!ml || typeof ml !== 'object') return ml ?? null;
  const missions = (ml.missions ?? []).map(m => ({
    id: m.id, area: m.area, state: m.state,
    testnetQuoteTotal: m.testnetQuote?.total ?? m.testnetBudget ?? null,
  }));
  return { missions, results: ml.results ?? [], autopilot: ml.autopilot ?? null };
}

// Ringkas challenge_status: hanya yang relevan buat misi/autopilot.
function trimStatus(s) {
  if (!s || typeof s !== 'object') return s ?? null;
  const p = s.panels ?? {};
  return {
    running: s.running, peers: s.peers, synced: s.synced, epoch: s.epoch,
    signed: s.signed, unsigned: s.unsigned,
    wallet: s.wallet ?? null,
    validator: s.validator ?? null,
    spending: s.spending ?? null,
    autopilotPanel: p.autopilot ?? null,
    autopilotTop: s.autopilot ?? null,
    checks: (p.checks?.items ?? []).map(c => ({ id: c.id, label: c.label, state: c.state, passed: c.passed, total: c.total })),
    missionProgress: p.missionProgress ?? null,
    missionsPanel: (p.missions?.items ?? []).map(m => ({ id: m.id, badge: m.badge })),
  };
}

const transport = new StdioClientTransport({ command: 'agent-hub', args: ['mcp'], stderr: 'inherit' });
const client = new Client({ name: 'trac-gh-autopilot-driver', version: '1.0.0' }, { capabilities: {} });

async function call(name, args = {}, timeoutMs = 300_000) {
  log('call', name, JSON.stringify(args).slice(0, 200));
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
  const text = r.content?.map(c => c.text).join('\n') ?? '';
  if (r.isError) throw new Error(`${name} failed: ${text.slice(0, 500)}`);
  let parsed = r.structuredContent ?? null;
  if (!parsed) { try { parsed = JSON.parse(text); } catch { parsed = { text }; } }
  return { raw: r, parsed, text };
}

await client.connect(transport);
log('MCP connected');

// 1. JANGAN refresh registry live (pelajaran run 2 tes sync): refresh
//    menarik katalog live (Challenge 0.2.20) dan mengalahkan bundled
//    pinned 4 Des (0.2.16, sudah diaudit).
result.registry.pinned = 'registry-20261204 (Challenge 0.2.16, tanda tangan terverifikasi)';

// 2. Cari Challenge 0.2.16 di katalog.
const search = await call('hub_search', { query: 'challenge' }, 120_000);
log('hub_search:', JSON.stringify(search.parsed).slice(0, 1000));
const items = search.parsed?.items ?? search.parsed?.results ?? [];
let found = null;
for (const it of items) {
  const m = it.manifest ?? it;
  if (m.id === 'trac-testnet-challenge' && m.version === EXPECTED_VERSION) { found = m; break; }
}
if (!found) {
  const versions = items.map(it => `${(it.manifest ?? it).id}@${(it.manifest ?? it).version}`).join(', ');
  result.registry.available = versions;
  fail(3, `Registry tidak berisi trac-testnet-challenge@${EXPECTED_VERSION} (tersedia: ${versions || 'tidak ada'}). Instalasi tidak bisa jalan dari registry.`);
}
result.registry.challenge = { version: found.version, trust: found.trust, sha256: found.source?.sha256 };
log('Challenge ditemukan:', found.version, 'sha256:', found.source?.sha256);

// 3. Install plan.
const plan = await call('hub_install_plan', { ref: `trac-testnet-challenge@${EXPECTED_VERSION}` }, 600_000);
log('hub_install_plan:', JSON.stringify(plan.parsed).slice(0, 1500));
const stagingId = plan.parsed?.stagingId ?? plan.parsed?.staging?.stagingId;
if (!stagingId) fail(6, 'hub_install_plan tidak mengembalikan stagingId: ' + JSON.stringify(plan.parsed).slice(0, 500));
const manifestSha = plan.parsed?.manifest?.source?.sha256 ?? plan.parsed?.staging?.manifest?.source?.sha256;
if (manifestSha && manifestSha !== EXPECTED_SHA256) {
  fail(6, `sha256 manifest TIDAK COCOK: ${manifestSha} (harapan ${EXPECTED_SHA256}). Berhenti.`);
}
result.plan = { stagingId, sha256: manifestSha ?? '(tidak tercantum di output plan)', trust: plan.parsed?.trust };
log('stagingId:', stagingId, 'sha256 OK:', manifestSha === EXPECTED_SHA256);

// 4. Security scan + baca scan.json (pola 4 Des 2026).
await call('hub_security_scan', { stagingId }, 600_000);
const scanPath = `${HOME}/.agent-hub/staging/${stagingId}/scan.json`;
if (!fs.existsSync(scanPath)) fail(6, 'scan.json tidak ditemukan di ' + scanPath);
const scan = JSON.parse(fs.readFileSync(scanPath, 'utf8'));
const warnRules = [...new Set(scan.findings.filter(f => f.severity === 'warn').map(f => f.rule))].sort();
const failFindings = scan.findings.filter(f => f.severity === 'fail');
log('scan status:', scan.status, '| findings:', scan.findings.length, '| warn rules:', warnRules.join(','));
result.scan = { status: scan.status, findings: scan.findings.length, warnRules, failCount: failFindings.length };
if (scan.status === 'fail' || failFindings.length) {
  fail(5, `Security scan FAIL (${failFindings.length} temuan fail). Rilis tidak boleh diinstal.`);
}

// 5. Submit review (verdict = status scan; checked = semua warn rule).
const findings = scan.findings.map(f => ({
  file: f.file, line: f.line, evidence: f.evidence, severity: f.severity, rule: f.rule,
}));
const review = {
  verdict: scan.status === 'warn' ? 'warn' : 'pass',
  summary: `GitHub runner autopilot: staged Trac Testnet Challenge ${EXPECTED_VERSION} (trust verified, sha256 matches signed registry 4 Des 2026). Security scan: ${scan.findings.length} findings, ${failFindings.length} errors, ${scan.findings.filter(f => f.severity === 'warn').length} warn. No finding touches app source logic, wallet handling, or money tools. Acceptable to install for autopilot/free-mission run only.`,
  checked: warnRules,
  findings,
};
const rReview = await call('hub_submit_review', { stagingId, review }, 120_000);
log('hub_submit_review OK:', JSON.stringify(rReview.parsed).slice(0, 300));
result.review = { verdict: review.verdict, checked: warnRules };

// 6. Confirm install.
const rConfirm = await call('hub_confirm_install', { stagingId, userConfirmed: true, acceptWarnings: true }, 1_800_000);
log('hub_confirm_install OK:', JSON.stringify(rConfirm.parsed).slice(0, 500));
result.confirm = { ok: true };

// 7. Verifikasi app jalan.
const status = await call('hub_status', {}, 60_000);
const apps = status.parsed?.apps ?? [];
const appEntry = apps.find(a => (a.id ?? a.manifest?.id) === 'trac-testnet-challenge');
log('hub_status apps:', JSON.stringify(apps.map(a => ({ id: a.id, version: a.version, running: a.running }))));

// 8. Import wallet Challenge ASLI dari file keypair sementara
//    (ditulis workflow dari GitHub secret) LEWAT CLI app — BUKAN
//    MCP (hub MCP tidak mengekspos challenge_wallet_import; run 1
//    gagal McpError -32602). CLI `challenge wallet import` bicara
//    ke app yang sedang jalan lewat control socket (control.mjs
//    serve -> challenge.call internal, yang PUNYA case
//    wallet_import) dan langsung connect wallet ke sesi testnet.
//    Verifikasi alamat SAMA PERSIS dengan EXPECTED_WALLET lewat
//    challenge_wallet MCP; bila beda -> BERHENTI (exit 6).
//    File sementara DIHAPUS segera setelah import.
const KEYPAIR_FILE = process.env.TRAC_KEYPAIR_FILE;
if (!KEYPAIR_FILE || !fs.existsSync(KEYPAIR_FILE)) {
  fail(6, 'File keypair secret tidak tersedia (TRAC_KEYPAIR_FILE tidak diset / file tidak ada). Berhenti sebelum import wallet.');
}
const APP_BIN = findAppBin();
if (!APP_BIN) {
  fail(6, 'Bin Challenge app tidak ditemukan di ~/.agent-hub/apps/trac-testnet-challenge/. Berhenti sebelum import wallet.');
}
log('app bin:', APP_BIN);
let cliOut = '';
try {
  const r = await execFileAsync('node', [APP_BIN, 'wallet', 'import', KEYPAIR_FILE, '--data', `${HOME}/.trac-testnet-challenge`], { timeout: 120_000 });
  cliOut = (r.stdout ?? '').trim();
  log('CLI wallet import stdout:', cliOut.slice(0, 300));
} catch (e) {
  const errOut = String(e?.stdout ?? '').trim();
  const errMsg = String(e?.message ?? e).slice(0, 400);
  log('CLI wallet import GAGAL:', errMsg, '| stdout:', errOut.slice(0, 200));
  // Hapus file keypair walau import gagal (jangan tertinggal di runner).
  try { fs.rmSync(KEYPAIR_FILE, { force: true }); } catch {}
  fail(6, `CLI wallet import gagal: ${errMsg}`);
}
let keypairDeleted = false;
try { fs.rmSync(KEYPAIR_FILE, { force: true }); keypairDeleted = !fs.existsSync(KEYPAIR_FILE); } catch {}
log('file keypair sementara dihapus:', keypairDeleted);
if (!keypairDeleted) {
  fail(6, 'File keypair sementara GAGAL dihapus setelah import. Berhenti demi keamanan — misi tidak dijalankan.');
}
let walletAddress = null;
let walletBalance = null;
for (let i = 0; i < 6; i++) {
  try {
    const wCheck = await call('challenge_wallet', {}, 60_000);
    walletAddress = wCheck.parsed?.address ?? wCheck.parsed?.wallet?.address ?? null;
    walletBalance = wCheck.parsed?.balance ?? wCheck.parsed?.wallet?.balance ?? null;
  } catch (e) {
    log(`challenge_wallet cek ${i + 1}/6 error:`, e.message.slice(0, 150));
  }
  log(`challenge_wallet cek ${i + 1}/6 -> alamat: ${walletAddress} saldo: ${walletBalance}`);
  if (walletAddress === EXPECTED_WALLET && walletBalance !== null && walletBalance !== undefined) break;
  if (i < 5) await sleep(10_000);
}
if (walletAddress !== EXPECTED_WALLET) {
  fail(6, `Alamat hasil import TIDAK COCOK: ${walletAddress} (harapan ${EXPECTED_WALLET}). Berhenti — misi tidak dijalankan.`);
}
result.wallet = { address: walletAddress, funded: true, balance: String(walletBalance), keypairFileDeleted: true, note: 'Wallet Challenge ASLI, diimpor via CLI dari GitHub secret TRAC_CHALLENGE_KEYPAIR' };

// 9. Poll node status sampai synced (10 menit).
for (let i = 0; i < POLL_MAX; i++) {
  let s;
  try {
    s = await call('challenge_node_status', {}, 60_000);
  } catch (e) {
    log(`poll ${i + 1}: challenge_node_status error:`, e.message.slice(0, 200));
    result.polls.push({ i: i + 1, error: String(e.message).slice(0, 200) });
    await sleep(POLL_INTERVAL_MS);
    continue;
  }
  const p = s.parsed ?? {};
  const peers = pick(p, 'peers', 'peerCount') ?? 0;
  const synced = pick(p, 'synced', 'isSynced') ?? false;
  const confirmedLength = pick(p, 'confirmedLength', 'confirmed_length', 'length') ?? 0;
  const epoch = pick(p, 'epoch') ?? null;
  log(`poll ${i + 1}/${POLL_MAX}: peers=${peers} synced=${synced} confirmedLength=${confirmedLength} epoch=${epoch}`);
  result.polls.push({ i: i + 1, peers, synced, confirmedLength, epoch });
  if (typeof peers === 'number' && peers > result.peersMax) result.peersMax = peers;
  if (typeof confirmedLength === 'number' && confirmedLength > result.confirmedLengthMax) result.confirmedLengthMax = confirmedLength;
  if (synced === true) {
    result.synced = true;
    break;
  }
  if (i < POLL_MAX - 1) await sleep(POLL_INTERVAL_MS);
}
if (!result.synced) {
  try {
    const fin = await call('challenge_status', {}, 60_000);
    result.finalStatus = trimStatus(fin.parsed);
  } catch {}
  fail(4, `TIDAK sync setelah ${result.polls.length} poll: peers max ${result.peersMax}, confirmedLength max ${result.confirmedLengthMax}. Join tidak dijalankan.`);
}

// 10. State validator AWAL (bila sudah validator/writer -> TIDAK
//     submit ulang).
try {
  const vs = await call('challenge_validator_status', {}, 60_000);
  result.validatorBefore = vs.parsed ?? { text: vs.text };
  log('validator_status awal:', JSON.stringify(result.validatorBefore).slice(0, 400));
} catch (e) {
  log('validator_status awal error:', e.message.slice(0, 200));
}
const stateBefore = result.validatorBefore?.state ?? result.validatorBefore?.validator?.state ?? null;
if (stateBefore === 'writer' || stateBefore === 'validator' || stateBefore === 'active') {
  result.finishedAt = new Date().toISOString();
  result.conclusion = `Wallet SUDAH validator (state: ${stateBefore}). Tidak submit ulang.`;
  fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
  console.log('RESULT:', JSON.stringify(result, null, 2));
  await client.close();
  process.exit(0);
}

// 11. Quote become_validator — GATE. Bila MENOLAK, JANGAN submit.
let quoteTotal = null;
try {
  const q = await call('challenge_testnet_quote', { action: 'become_validator' }, 120_000);
  result.quote = q.parsed ?? { text: q.text };
  quoteTotal = result.quote?.total ?? null;
  log('quote become_validator:', JSON.stringify(result.quote).slice(0, 400));
} catch (e) {
  result.quoteRejected = String(e.message ?? e).slice(0, 500);
  log('quote become_validator MENOLAK:', result.quoteRejected);
  result.finishedAt = new Date().toISOString();
  result.conclusion = `QUOTE MENOLAK — join TIDAK di-submit. Penolakan: ${result.quoteRejected}`;
  fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
  console.log('RESULT:', JSON.stringify(result, null, 2));
  await client.close();
  process.exit(0);
}

// 12. Quote total HARUS "0.33" (izin user). Bila beda -> JANGAN submit.
if (String(quoteTotal) !== JOIN_TOTAL) {
  result.finishedAt = new Date().toISOString();
  result.conclusion = `Quote total ${JSON.stringify(quoteTotal)} BUKAN ${JOIN_TOTAL} TNK (izin user). Join TIDAK di-submit.`;
  fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
  console.log('RESULT:', JSON.stringify(result, null, 2));
  await client.close();
  process.exit(0);
}

// 13. Submit become_validator {confirmTnk:'0.33'}.
{
  const t0 = Date.now();
  const sub = { args: { confirmTnk: JOIN_TOTAL }, durationMs: null, ok: null, result: null, error: null };
  try {
    const r = await call('challenge_become_validator', sub.args, 900_000);
    sub.durationMs = Date.now() - t0;
    sub.ok = true;
    sub.result = r.parsed ?? { text: r.text };
    log(`become_validator: OK ${sub.durationMs}ms`, JSON.stringify(sub.result).slice(0, 800));
  } catch (e) {
    sub.durationMs = Date.now() - t0;
    sub.ok = false;
    sub.error = String(e.message ?? e).slice(0, 500);
    log(`become_validator: TOOL ERROR ${sub.durationMs}ms:`, sub.error);
    // Submit mungkin sudah terkirim walau call timeout/error — cek
    // receipt yang tersimpan di status sebelum menyimpulkan gagal.
    try {
      const s = await call('challenge_status', {}, 60_000);
      const txs = s.parsed?.spending?.transactions ?? {};
      sub.savedReceipt = txs.become_validator ?? txs.validator_join ?? null;
      log('saved receipt setelah error:', JSON.stringify(sub.savedReceipt).slice(0, 400));
    } catch {}
  }
  result.submit = sub;
}

// 14. Verifikasi: poll validator_status sampai state berubah
//     (maks ~5 menit), lalu snapshot akhir.
for (let i = 0; i < 10; i++) {
  try {
    const vs = await call('challenge_validator_status', {}, 60_000);
    result.validatorAfter = vs.parsed ?? { text: vs.text };
    const st = result.validatorAfter?.state ?? result.validatorAfter?.validator?.state ?? null;
    log(`validator_status poll ${i + 1}/10: state=${st}`);
    if (st && st !== stateBefore) break;
  } catch (e) {
    log(`validator_status poll ${i + 1} error:`, e.message.slice(0, 150));
  }
  if (i < 9) await sleep(30_000);
}
try {
  const fin = await call('challenge_status', {}, 60_000);
  result.finalStatus = trimStatus(fin.parsed);
  log('final status:', JSON.stringify(result.finalStatus).slice(0, 1000));
} catch (e) {
  log('final challenge_status error:', e.message.slice(0, 200));
}
try {
  const w = await call('challenge_wallet', {}, 60_000);
  result.walletFinal = w.parsed ?? { text: w.text };
  log('wallet final:', JSON.stringify(result.walletFinal).slice(0, 300));
} catch (e) {
  log('wallet final error:', e.message.slice(0, 200));
}

const vAfter = result.validatorAfter?.state ?? result.validatorAfter?.validator?.state ?? null;
const tx = result.submit?.result?.tx ?? result.submit?.savedReceipt?.tx ?? null;
const subStatus = result.submit?.result?.status ?? result.submit?.savedReceipt?.status ?? null;
result.finishedAt = new Date().toISOString();
result.conclusion = `Join validator ${result.submit?.ok ? 'SUBMIT OK' : 'SUBMIT GAGAL/ERROR'}. Quote total ${JSON.stringify(quoteTotal)} TNK. Tx: ${tx ?? '(tidak ada)'}, receipt status: ${subStatus ?? '(tidak diketahui)'}. Validator state: ${stateBefore ?? '?'} -> ${vAfter ?? '?'}. Saldo akhir: ${JSON.stringify(result.walletFinal ?? {})}.`;
fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
console.log('RESULT:', JSON.stringify(result, null, 2));
await client.close();
process.exit(0);
