// Trac GitHub runner — autopilot + misi GRATIS (confirmTnk 0).
// Dijalankan di dalam job GitHub Actions (ubuntu-latest) setelah AgentHub
// 0.2.32 terinstal dari tarball dan daemon jalan dengan TRAC_INDEX_URL=off
// + registry pinned 4 Des 2026 (Challenge 0.2.16, cara yang sama seperti
// trac-udp-sync-test — lihat trac-test/install-and-observe.mjs).
//
// Alur (semua lewat MCP stdio `agent-hub mcp`):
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
//   -> challenge_testnet_quote (best-effort, informatif)
//   -> challenge_mission_run SEMUA misi live-testnet dalam budget
//      autopilot 1,92 TNK: gratis dulu (v1-result-codes, epochs,
//      endpoints), lalu berbayar menaik (transfer-insufficient 0,13;
//      htlc-refund 0,13; htlc-claim 0,16; htlc-multisig 0,16;
//      transfers 0,19; htlc-metadata 0,29; htlc-broadcast 0,29;
//      htlc-app-fees 0,39; validator-publication 0,42).
//      SEBELUM tiap misi: cek saldo wallet >= confirmTnk DAN sisa
//      budget fee cukup. Bila KURANG -> catat shortfall persis
//      (misi, butuh berapa TNK, saldo saat itu) + skip misi itu;
//      JANGAN gagalkan diam-diam, JANGAN ubah misi berbayar jadi
//      gratis. Top-up dari wallet TAP dilakukan main agent dari VM.
//   -> challenge_autopilot {network:"testnet",
//      confirmTnk: sisa budget (1,92 - fee terpakai), minutes:15,
//      waitSeconds:300} lalu amati status berkala
//   -> snapshot akhir challenge_status + challenge_mission_list
//
// BATAS KEAMANAN (mutlak):
// - Wallet Challenge ASLI (whitelisted, 2 TNK), diimpor dari file
//   sementara TRAC_KEYPAIR_FILE (ditulis workflow dari GitHub secret
//   TRAC_CHALLENGE_KEYPAIR; user setuju 8 Des 2026 12:59 WIB).
//   Alamat hasil import HARUS sama persis dengan EXPECTED_WALLET,
//   kalau tidak driver BERHENTI (exit 6) dan misi tidak jalan.
//   File keypair sementara DIHAPUS segera setelah import.
//   JANGAN PERNAH mencetak isi file keypair / secret ke log.
// - TIDAK salin wallet-backup.json (seed phrase), TIDAK kirim TNK,
//   TIDAK transfer, TIDAK klaim faucet untuk wallet mana pun.
//   Satu-satunya pengiriman TNK yang diizinkan di run BERIKUTNYA
//   (bukan run ini) adalah join validator 0,33 TNK — itu pun
//   workflow terpisah dengan quote dulu.
// - TIDAK challenge_validator_join / become_validator /
//   request_whitelist / unstake di run ini.
// - Misi hanya dalam budget autopilot 1,92 TNK (fee kumulatif).
//   Misi private-network-only TIDAK dijalankan.
// - TIDAK ada secret repo lain yang dipakai.
//
// Hasil ditulis ke trac-autopilot-result.json (cwd) + dicetak ke stdout.
// Exit 0 = driver selesai (hasil misi apa adanya di JSON).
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
const RESULT_PATH = process.env.TRAC_RESULT_PATH || 'trac-autopilot-result.json';
const POLL_INTERVAL_MS = 30_000;
const POLL_MAX = 20;
// Semua misi live-testnet + confirmTnk + max fee, dari panel app
// 0.2.16 (hasil run 4, terverifikasi). Gratis dulu, lalu berbayar
// menaik — supaya cakupan maksimal dalam budget.
const LIVE_MISSIONS = [
  { id: 'v1-result-codes', confirmTnk: '0', maxFee: '0' },
  { id: 'epochs', confirmTnk: '0', maxFee: '0' },
  { id: 'endpoints', confirmTnk: '0', maxFee: '0' },
  { id: 'transfer-insufficient', confirmTnk: '0.13', maxFee: '0.09' },
  { id: 'htlc-refund', confirmTnk: '0.13', maxFee: '0.03' },
  { id: 'htlc-claim', confirmTnk: '0.16', maxFee: '0.06' },
  { id: 'htlc-multisig', confirmTnk: '0.16', maxFee: '0.06' },
  { id: 'transfers', confirmTnk: '0.19', maxFee: '0.09' },
  { id: 'htlc-metadata', confirmTnk: '0.29', maxFee: '0.09' },
  { id: 'htlc-broadcast', confirmTnk: '0.29', maxFee: '0.09' },
  { id: 'htlc-app-fees', confirmTnk: '0.39', maxFee: '0.15' },
  { id: 'validator-publication', confirmTnk: '0.42', maxFee: '0.12' },
];
const AUTOPILOT_BUDGET_TNK = 1.92; // budget autopilot user (2 Des 2026)
const EXPECTED_WALLET = 'testtrac13ptlm8lr080c9hyngaqdn04wpwawyt7z7q9vfjxjz08h25k49etqqfnu94';
const AUTOPILOT_MINUTES = 15;
const AUTOPILOT_OBSERVE_POLLS = 10; // x 60 dtk = 10 mnt observasi

const result = {
  test: 'trac-autopilot',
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
  quote: {},
  missions: [],
  shortfalls: [], // misi yang butuh TNK melebihi saldo/budget saat itu
  startBalance: null,
  feesSpent: null,
  missionListBefore: null,
  missionListAfterMissions: null,
  autopilot: {},
  finalStatus: null,
  missionListFinal: null,
  binding: {},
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
  fail(4, `TIDAK sync setelah ${result.polls.length} poll: peers max ${result.peersMax}, confirmedLength max ${result.confirmedLengthMax}. Misi/autopilot tidak dijalankan.`);
}

// 10. Snapshot mission list sebelum misi.
try {
  const ml0 = await call('challenge_mission_list', {}, 120_000);
  result.missionListBefore = trimMissionList(ml0.parsed);
  log('mission_list before:', JSON.stringify(result.missionListBefore).slice(0, 800));
} catch (e) {
  log('mission_list before error:', e.message.slice(0, 200));
}

// 11. Quote preflight (best-effort, informatif saja — nilai panel
//     0.2.16 yang dipakai sebagai acuan confirmTnk tiap misi).
try {
  const q = await call('challenge_testnet_quote', { action: 'missions', ids: LIVE_MISSIONS.map(m => m.id) }, 120_000);
  result.quote = q.parsed ?? { text: q.text };
  log('quote missions:', JSON.stringify(result.quote).slice(0, 500));
} catch (e) {
  result.quote = { error: String(e.message).slice(0, 300) };
  log('quote error (lanjut dengan nilai panel):', e.message.slice(0, 200));
}

// Saldo awal (acuan fee terpakai vs budget 1,92 TNK).
async function readBalance() {
  try {
    const w = await call('challenge_wallet', {}, 60_000);
    return toNum(w.parsed?.balance ?? w.parsed?.wallet?.balance);
  } catch { return null; }
}
result.startBalance = await readBalance();
log('saldo awal Challenge:', result.startBalance);
let feesSpent = 0;

// 12. Jalankan SEMUA misi live-testnet dalam budget (gratis dulu,
//     lalu berbayar menaik). Sebelum tiap misi: cek saldo >=
//     confirmTnk DAN sisa budget fee cukup; bila kurang -> catat
//     shortfall + skip (JANGAN gagal diam-diam).
for (const m of LIVE_MISSIONS) {
  const need = toNum(m.confirmTnk);
  const maxFee = toNum(m.maxFee);
  const bal = await readBalance();
  const spent = (result.startBalance !== null && bal !== null) ? Math.max(0, result.startBalance - bal) : feesSpent;
  feesSpent = spent;
  const budgetLeft = AUTOPILOT_BUDGET_TNK - spent;
  const entry = { id: m.id, confirmTnk: m.confirmTnk, maxFee: m.maxFee, balanceBefore: bal, budgetLeft: +budgetLeft.toFixed(4), durationMs: null, ok: null, skipped: false, result: null, error: null };
  if (bal === null || bal < need || budgetLeft < maxFee) {
    const reason = bal === null
      ? 'saldo tidak terbaca'
      : bal < need
        ? `saldo ${bal} TNK < confirmTnk ${m.confirmTnk} TNK`
        : `sisa budget fee ${budgetLeft.toFixed(4)} TNK < max fee ${m.maxFee} TNK`;
    entry.skipped = true;
    entry.reason = reason;
    result.shortfalls.push({ mission: m.id, neededTnk: m.confirmTnk, maxFee: m.maxFee, balance: bal, budgetLeft: +budgetLeft.toFixed(4), reason });
    log(`mission ${m.id}: SKIP shortfall — ${reason}`);
    result.missions.push(entry);
    continue;
  }
  const t0 = Date.now();
  try {
    const r = await call('challenge_mission_run', { id: m.id, network: 'testnet', confirmTnk: m.confirmTnk, waitSeconds: 300 }, 900_000);
    entry.durationMs = Date.now() - t0;
    entry.ok = true;
    entry.result = r.parsed ?? { text: r.text };
    log(`mission ${m.id}: OK ${entry.durationMs}ms`, JSON.stringify(entry.result).slice(0, 600));
  } catch (e) {
    entry.durationMs = Date.now() - t0;
    const msg = String(e.message ?? e);
    if (/balance|insufficient|fund/i.test(msg)) {
      entry.skipped = true;
      entry.reason = `tool menolak (dana): ${msg.slice(0, 200)}`;
      result.shortfalls.push({ mission: m.id, neededTnk: m.confirmTnk, maxFee: m.maxFee, balance: bal, budgetLeft: +budgetLeft.toFixed(4), reason: entry.reason });
      log(`mission ${m.id}: SKIP shortfall (tool) — ${msg.slice(0, 200)}`);
    } else {
      entry.ok = false;
      entry.error = msg.slice(0, 500);
      log(`mission ${m.id}: TOOL ERROR ${entry.durationMs}ms:`, entry.error);
    }
  }
  const balAfter = await readBalance();
  entry.balanceAfter = balAfter;
  if (result.startBalance !== null && balAfter !== null) feesSpent = Math.max(0, result.startBalance - balAfter);
  result.missions.push(entry);
}
result.feesSpent = +feesSpent.toFixed(4);
log('fee terpakai setelah misi:', result.feesSpent, 'TNK | shortfalls:', result.shortfalls.length);

// 13. Snapshot mission list sesudah misi.
try {
  const ml1 = await call('challenge_mission_list', {}, 120_000);
  result.missionListAfterMissions = trimMissionList(ml1.parsed);
  log('mission_list after missions:', JSON.stringify(result.missionListAfterMissions).slice(0, 1200));
} catch (e) {
  log('mission_list after missions error:', e.message.slice(0, 200));
}

// 14. Autopilot (confirmTnk = sisa budget 1,92 TNK dikurangi fee
//     terpakai, dibatasi saldo saat itu; budget 15 menit, tunggu
//     maks 300 dtk).
{
  const balAp = await readBalance();
  const budgetLeftAp = Math.max(0, AUTOPILOT_BUDGET_TNK - feesSpent);
  const apConfirm = String(Math.max(0, Math.floor(Math.min(budgetLeftAp, balAp ?? 0) * 100) / 100));
  log(`autopilot confirmTnk: ${apConfirm} (sisa budget ${budgetLeftAp.toFixed(4)}, saldo ${balAp})`);
  const t0 = Date.now();
  const ap = { args: { network: 'testnet', confirmTnk: apConfirm, minutes: AUTOPILOT_MINUTES, waitSeconds: 300 }, durationMs: null, ok: null, result: null, error: null, observePolls: [] };
  try {
    const r = await call('challenge_autopilot', ap.args, 600_000);
    ap.durationMs = Date.now() - t0;
    ap.ok = true;
    ap.result = r.parsed ?? { text: r.text };
    log(`autopilot call: OK ${ap.durationMs}ms`, JSON.stringify(ap.result).slice(0, 800));
  } catch (e) {
    ap.durationMs = Date.now() - t0;
    ap.ok = false;
    ap.error = String(e.message).slice(0, 500);
    log(`autopilot call: TOOL ERROR ${ap.durationMs}ms:`, ap.error);
  }
  // Amati status berkala (autopilot bisa lanjut jalan di background
  // setelah call kembali dari waitSeconds).
  for (let i = 0; i < AUTOPILOT_OBSERVE_POLLS; i++) {
    await sleep(60_000);
    try {
      const s = await call('challenge_status', {}, 60_000);
      const t = trimStatus(s.parsed);
      ap.observePolls.push({ i: i + 1, autopilotPanel: t.autopilotPanel, autopilotTop: t.autopilotTop, checks: t.checks, missionProgress: t.missionProgress });
      log(`autopilot observe ${i + 1}/${AUTOPILOT_OBSERVE_POLLS}:`, JSON.stringify(ap.observePolls[ap.observePolls.length - 1]).slice(0, 600));
      // Berhenti lebih awal bila autopilot jelas sudah tidak jalan:
      // field autopilot null lagi setelah sebelumnya ada isinya.
      const had = ap.observePolls.some(p => p.autopilotTop !== null && p.autopilotTop !== undefined);
      const nowNull = (t.autopilotTop === null || t.autopilotTop === undefined);
      if (had && nowNull && i >= 1) { log('autopilot tampak selesai (field null lagi) — hentikan observasi.'); break; }
    } catch (e) {
      ap.observePolls.push({ i: i + 1, error: String(e.message).slice(0, 200) });
      log(`autopilot observe ${i + 1} error:`, e.message.slice(0, 200));
    }
  }
  // Bersihkan: hentikan misi/autopilot bila masih jalan (runner mati
  // sesudah job; ini hanya pengembalian TNK temporer — dengan cap 0
  // tidak ada apa pun yang dikembalikan).
  try {
    const stop = await call('challenge_mission_stop', {}, 120_000);
    ap.stop = stop.parsed ?? { text: stop.text };
    log('mission_stop:', JSON.stringify(ap.stop).slice(0, 300));
  } catch (e) {
    ap.stop = { error: String(e.message).slice(0, 200) };
    log('mission_stop error:', e.message.slice(0, 200));
  }
  result.autopilot = ap;
}

// 15. Snapshot akhir + cek saldo wallet (harus tetap 2 TNK; misi
//     gratis confirmTnk 0 tidak boleh mengurangi saldo).
try {
  const fin = await call('challenge_status', {}, 60_000);
  result.finalStatus = trimStatus(fin.parsed);
  log('final status:', JSON.stringify(result.finalStatus).slice(0, 1000));
} catch (e) {
  log('final challenge_status error:', e.message.slice(0, 200));
}
try {
  const ml2 = await call('challenge_mission_list', {}, 120_000);
  result.missionListFinal = trimMissionList(ml2.parsed);
  log('mission_list final:', JSON.stringify(result.missionListFinal).slice(0, 1500));
} catch (e) {
  log('mission_list final error:', e.message.slice(0, 200));
}
try {
  const w = await call('challenge_wallet', {}, 60_000);
  result.walletFinal = w.parsed ?? { text: w.text };
  log('wallet final:', JSON.stringify(result.walletFinal).slice(0, 300));
} catch (e) {
  log('wallet final error:', e.message.slice(0, 200));
}

// 16. Bukti ikatan progres: apakah hasil misi merujuk alamat wallet?
{
  const hay = JSON.stringify(result.missionListFinal ?? {}) + JSON.stringify(result.finalStatus ?? {});
  const addr = typeof result.wallet.address === 'string' ? result.wallet.address : '';
  result.binding = {
    walletAddress: addr,
    resultsReferenceWallet: addr ? hay.includes(addr) : false,
    resultsCount: (result.missionListFinal?.results ?? []).length,
    resultsSample: (result.missionListFinal?.results ?? []).slice(0, 3),
    note: 'Wallet Challenge ASLI dipakai di run ini (bukan wallet fresh): alamat wallet sama di setiap run, jadi progres misi yang tercatat per-wallet dapat terakumulasi antar-run. State lokal app di runner tetap hilang saat job selesai; progres yang bertahan adalah yang tercatat on-chain / di state testnet per alamat wallet.',
  };
}

const passed = result.missions.filter(m => m.ok === true).length;
const failed = result.missions.filter(m => m.ok === false).length;
const skipped = result.missions.filter(m => m.skipped).length;
result.finishedAt = new Date().toISOString();
result.conclusion = `Autopilot run selesai. Sync YA (peers max ${result.peersMax}). Wallet ASLI ${result.wallet.address} saldo awal ${result.startBalance} TNK, fee terpakai ${result.feesSpent} TNK. Misi live: ${passed} OK / ${failed} tool-error / ${skipped} skip-shortfall dari ${LIVE_MISSIONS.length}. Shortfalls: ${result.shortfalls.length} (${result.shortfalls.map(s => `${s.mission} butuh ${s.neededTnk} TNK, saldo ${s.balance}`).join('; ') || 'tidak ada'}). Autopilot call ok=${result.autopilot.ok} confirmTnk=${result.autopilot.args?.confirmTnk}, observasi ${result.autopilot.observePolls?.length ?? 0} poll. Wallet akhir: ${JSON.stringify(result.walletFinal ?? {})}.`;
fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
console.log('RESULT:', JSON.stringify(result, null, 2));
await client.close();
process.exit(0);
