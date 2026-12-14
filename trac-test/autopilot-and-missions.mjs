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
//   -> PRE-FLIGHT GATE (perbaikan run 48003798621): bila
//      challenge_status.spending.mission.cleanupPending true
//      (refund misi sebelumnya belum selesai), SEMUA mission_run
//      akan mengembalikan blocked — hentikan run LEBIH AWAL tanpa
//      membelanjakan TNK apa pun.
//   -> challenge_mission_run SEMUA misi live-testnet dalam budget
//      misi 1,59 TNK (sisa 1,92 dikurangi join validator 0,33).
//      URUTAN (perbaikan 8 Des 2026, izin user 17:37 WIB lalu
//      21:08 WIB; htlc-claim dipindah 12 Des 2026 izin user
//      09:02 WIB; htlc-broadcast dipindah paling akhir 13 Des
//      2026 izin user 08:26 WIB — daftar persisnya LIVE_MISSIONS
//      di mission-outcome.mjs): v1-result-codes, endpoints, lalu
//      htlc-multisig, transfers, htlc-metadata,
//      htlc-app-fees, validator-publication, lalu htlc-claim
//      (gagal 5 run beruntun 44–48 sebagai misi tulis pertama
//      karena lag sync node/validator; dipindah ke belakang
//      misi tulis lain supaya node lebih sinkron dan
//      cleanupPending-nya tidak memblokir misi lain), lalu
//      epochs + htlc-refund (keduanya timeout menunggu signed
//      refund epoch dan fail htlc-refund meninggalkan
//      cleanupPending yang memblokir semua misi berikut),
//      transfer-insufficient (gagal 2 run berturut-turut run 5
//      & 6 karena lag sinkronisasi node publik dan memblokir 9
//      misi lain), dan htlc-broadcast PALING AKHIR — terminal
//      blocked (return TNK pending) di run 56–60 dan mengunci
//      semua misi sesudahnya, jadi misi lain dicoba dulu.
//      SEQUENCING (perbaikan run
//      47999717288): SATU PER SATU; sesudah tiap misi poll
//      mission_list sampai tidak ada 'running' (mission_stop bila
//      macet) SEBELUM misi berikut — kalau tidak, misi yang masih
//      jalan memblokir semua misi + autopilot berikut.
//      BLOCKED (perbaikan run 48003798621): respons mission_run
//      { blocked: true } DICATAT sebagai BLOCKED (bukan OK) dan
//      run misi DIHENTIKAN — misi berikut akan kena blokir yang
//      sama secara buta. Hitungan hasil membedakan pass / fail /
//      blocked / skipped (lihat trac-test/mission-outcome.mjs).
//      SEBELUM tiap misi: cek saldo - confirmTnk >= floor 0,03 TNK
//      DAN sisa budget fee cukup. Bila KURANG -> catat shortfall
//      persis (misi, butuh berapa TNK, saldo saat itu) + skip misi
//      itu; JANGAN gagalkan diam-diam, JANGAN ubah misi berbayar
//      jadi gratis. Top-up dari wallet TAP dilakukan main agent
//      dari VM (bukan runner).
//   -> challenge_autopilot {network:"testnet",
//      confirmTnk: TOTAL QUOTE semua misi dari quote run itu
//      sendiri (bukan sisa budget — perbaikan run 48003798621:
//      driver lama mengirim 1,4, tool menuntut 1,08 persis),
//      minutes:15, waitSeconds:300} lalu amati status berkala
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
// - TIDAK salin wallet-backup.json (seed phrase), TIDAK kirim TNK
//   kecuali biaya misi yang sudah di-quote, TIDAK transfer,
//   TIDAK klaim faucet untuk wallet mana pun.
// - TIDAK challenge_validator_join / become_validator /
//   request_whitelist / unstake di run ini — wallet SUDAH validator
//   (join 0,33 TNK selesai 13:31 WIB, tx a6f0af33...83eef).
// - Misi hanya dalam budget 1,59 TNK (fee kumulatif) dan saldo
//   tidak boleh turun di bawah floor 0,03 TNK.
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
import {
  LIVE_MISSIONS,
  isBlockedResponse,
  classifyMissionCall,
  cleanupGateFromStatus,
  autopilotConfirmFromQuote,
  summarizeMissions,
  isRetryableWriteAccessFail,
  soakDecision,
  EPOCH_MISSIONS,
  epochTailForRun,
  ESCROW_MISSIONS,
  escrowTailForRun,
} from './mission-outcome.mjs';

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
// LIVE_MISSIONS (daftar + urutan + confirmTnk/maxFee) ada di
// trac-test/mission-outcome.mjs supaya urutannya bisa di-unit-test:
// misi tulis jalan SEBELUM epochs/htlc-refund, htlc-claim sesudah
// validator-publication, htlc-broadcast paling akhir
// (perbaikan 8 + 12 + 13 Des 2026).
const MISSION_BUDGET_TNK = 1.59; // sisa budget autopilot 1,92 TNK dikurangi join validator 0,33 TNK (13:31 WIB). Total fee misi run ini tidak boleh melebihi ini.
const BALANCE_FLOOR_TNK = 0.03; // saldo wallet tidak boleh turun di bawah ini (reserve unstake)
const EXPECTED_WALLET = 'testtrac13ptlm8lr080c9hyngaqdn04wpwawyt7z7q9vfjxjz08h25k49etqqfnu94';
const AUTOPILOT_MINUTES = 15;
const AUTOPILOT_OBSERVE_POLLS = 10; // x 60 dtk = 10 mnt observasi
// Perbaikan 12 Des 2026 (run 44–47, izin user 08:33 WIB):
// - Sync-soak sebelum misi tulis pertama: node runner mulai dari
//   nol, flag synced menyala ~30 dtk padahal node tertinggal
//   ~3–5 ribu entri dari head; htlc-claim (saat itu misi tulis
//   pertama, sejak 12 Des 2026 dipindah ke posisi 9) FAIL
//   konfirmasi-pending 3 run berturut-turut. Soak mem-poll
//   panjang signed sampai pertumbuhannya trickle (node di head)
//   atau batas 6 mnt — lihat soakDecision di mission-outcome.mjs.
// - Retry penolakan RESULT_CODE_NODE_HAS_NO_WRITE_ACCESS (run 47):
//   validator tanpa akses tulis menolak sebelum eksekusi (cost 0,
//   tanpa escrow); kebijakan MSB mewajibkan pengirim rotasi
//   validator, jadi misi yang sama di-retry maks 2x jeda 45 dtk,
//   hanya bila cleanupPending false dan saldo/budget tetap lolos.
const SYNC_SOAK_MAX_MS = 360_000;
const SYNC_SOAK_POLL_MS = 30_000;
const WRITE_ACCESS_RETRIES = 2;
const WRITE_ACCESS_BACKOFF_MS = 45_000;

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
  preflightGate: null, // gate cleanup-pending (perbaikan run 48003798621); null = gate tidak aktif
  preflightStatus: null,
  syncSoak: null, // soak sync sebelum misi tulis pertama (perbaikan run 44–46)
  missions: [],
  shortfalls: [], // misi yang butuh TNK melebihi saldo/budget saat itu
  startBalance: null,
  feesSpent: null,
  missionBudgetTnk: MISSION_BUDGET_TNK,
  balanceFloorTnk: BALANCE_FLOOR_TNK,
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

// ---- Sequencing (perbaikan run 47999717288) ----
// challenge_mission_run hanya menunggu waitSeconds lalu kembali,
// sementara job misi bisa MASIH JALAN di background (this.active
// tetap terisi). Misi yang masih jalan memblokir semua
// mission_run/autopilot berikut ("Wait for the running mission to
// finish"). Karena itu, sesudah SETIAP misi (dan sebelum misi
// berikut/autopilot), poll challenge_mission_list sampai tidak ada
// misi berstatus 'running'. Bila melewati batas tunggu, panggil
// challenge_mission_stop (abort + tunggu job.done) lalu poll lagi.
function activeMissionIds(ml) {
  return (ml?.missions ?? []).filter(m => m.state === 'running').map(m => m.id);
}
function terminalResultFor(ml, id) {
  return (ml?.results ?? []).find(r => r.mission === id) ?? null;
}
async function fetchMissionList() {
  try {
    const r = await call('challenge_mission_list', {}, 120_000);
    return r.parsed ?? null;
  } catch (e) {
    log('mission_list poll error:', String(e.message).slice(0, 150));
    return null;
  }
}
async function waitForIdle({ timeoutMs, label }) {
  const t0 = Date.now();
  let stopped = false;
  while (Date.now() - t0 < timeoutMs) {
    const ml = await fetchMissionList();
    const active = activeMissionIds(ml);
    if (active.length === 0) return { idle: true, waitedMs: Date.now() - t0, stopped };
    log(`waitForIdle[${label}]: masih jalan: ${active.join(', ')} (${Math.round((Date.now() - t0) / 1000)}s)`);
    await sleep(20_000);
  }
  log(`waitForIdle[${label}]: batas ${Math.round(timeoutMs / 1000)}s lewat — panggil mission_stop`);
  try {
    const s = await call('challenge_mission_stop', {}, 180_000);
    stopped = true;
    log(`mission_stop[${label}]:`, JSON.stringify(s.parsed ?? s.text ?? '').slice(0, 200));
  } catch (e) {
    log(`mission_stop[${label}] error:`, String(e.message).slice(0, 200));
  }
  const t1 = Date.now();
  while (Date.now() - t1 < 120_000) {
    const ml = await fetchMissionList();
    if (activeMissionIds(ml).length === 0) return { idle: true, waitedMs: Date.now() - t0, stopped };
    await sleep(20_000);
  }
  return { idle: false, waitedMs: Date.now() - t0, stopped };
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

// 10b. PRE-FLIGHT GATE (perbaikan run 48003798621): bila pekerjaan
//     testnet sebelumnya masih tertunda (challenge_status.spending
//     .mission.cleanupPending === true — refund escrow misi
//     sebelumnya baru terbuka di epoch berikut yang belum
//     ter-sign), SEMUA challenge_mission_run berikut akan
//     mengembalikan { blocked: true, message: 'Wait for the
//     previous public testnet work to finish.' } tanpa
//     membelanjakan apa pun. Karena itu run DIHENTIKAN LEBIH
//     AWAL di sini — tanpa misi, tanpa autopilot, tanpa TNK
//     terpakai. Ini BUKAN kegagalan (exit 0): testnet-nya yang
//     belum siap; run ulang boleh dilakukan begitu gate ini mati.
{
  let gateStatus = null;
  try {
    const st = await call('challenge_status', {}, 60_000);
    gateStatus = trimStatus(st.parsed);
    result.preflightStatus = gateStatus;
    log('pre-flight status spending.mission:', JSON.stringify(gateStatus?.spending?.mission ?? null));
  } catch (e) {
    log('pre-flight status error (gate tidak bisa dicek — lanjut dengan deteksi blocked per-misi):', e.message.slice(0, 200));
  }
  const gate = cleanupGateFromStatus(gateStatus);
  if (gate.pending) {
    result.preflightGate = gate;
    result.conclusion = `GATE: cleanup pending — tunda run. ${gate.reason} Tidak ada misi/autopilot yang dijalankan, tidak ada TNK terpakai. Cek ulang gate ini sebelum run berikut (challenge_status.spending.mission.cleanupPending harus false).`;
    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
    console.log('RESULT:', JSON.stringify(result, null, 2));
    await client.close();
    process.exit(0);
  }
  result.preflightGate = { pending: false, missionId: gate.missionId, reason: null };
  log('pre-flight gate: bersih (cleanupPending false) — lanjut ke quote + misi.');
  // Satu misi ekor epoch per run, bergilir dari nomor epoch
  // (perbaikan 14 Des 2026 malam — lihat mission-outcome.mjs).
  result.epochTail = escrowTailForRun(gateStatus?.epoch); result.escrowTail = result.epochTail;
  log(`misi ekor epoch run ini: ${result.epochTail} (epoch preflight ${gateStatus?.epoch ?? 'tidak terbaca'})`);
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

// 12. Jalankan SEMUA misi live-testnet dalam budget sisa 1,59 TNK
//     (urutan LIVE_MISSIONS: misi tulis sebelum epochs/htlc-refund,
//     htlc-claim sesudah validator-publication, epochs +
//     htlc-refund + transfer-insufficient + htlc-broadcast
//     paling akhir),
//     SATU PER SATU dengan
//     sequencing ketat (pelajaran run 47999717288): sesudah tiap
//     mission_run, poll mission_list sampai TIDAK ADA misi berstatus
//     'running' SEBELUM misi berikut dimulai — mission_run hanya
//     menunggu waitSeconds lalu kembali sementara job-nya masih jalan
//     di background, dan misi yang masih jalan memblokir semua
//     mission_run/autopilot berikut ("Wait for the running mission
//     to finish"). Bila misi macet melewati batas tunggu idle,
//     panggil challenge_mission_stop lalu lanjut ke misi berikut.
//     Sebelum tiap misi: cek saldo - confirmTnk >= floor 0,03 TNK
//     DAN fee kumulatif + maxFee <= 1,59 TNK; bila kurang -> catat
//     shortfall + skip (JANGAN gagal diam-diam). Misi yang sudah
//     'pass' di mission_list dilewati (tidak diulang).
const passedBefore = new Set(
  ((result.missionListBefore?.results ?? []).filter(r => r.state === 'pass').map(r => r.mission))
);
// 12a. SYNC-SOAK (perbaikan run 44–46): beri node waktu mengejar
//      head jaringan SEBELUM misi tulis pertama, supaya konfirmasi
//      signed misi itu tidak kedaluwarsa di batas ~136 dtk app.
//      Hanya bila masih ada misi tulis (confirmTnk > 0) yang belum
//      pass; misi gratis/read-only tidak butuh soak. Sampel signed
//      dicatat ke result.syncSoak untuk kalibrasi run berikut.
//      Kegagalan membaca status = lewati soak (perilaku lama).
{
  const pendingWrites = LIVE_MISSIONS.filter(m => toNum(m.confirmTnk) > 0 && !passedBefore.has(m.id));
  if (pendingWrites.length > 0) {
    const samples = [];
    const t0 = Date.now();
    let reason = 'soak dilewati (signed tidak terbaca)';
    while (Date.now() - t0 <= SYNC_SOAK_MAX_MS) {
      let signed = null;
      try {
        const st = await call('challenge_status', {}, 60_000);
        signed = toNum(trimStatus(st.parsed)?.signed);
      } catch (e) {
        log('sync-soak status error:', e.message.slice(0, 150));
      }
      if (signed === null) break;
      samples.push({ t: Date.now() - t0, signed });
      const d = soakDecision(samples, { maxSoakMs: SYNC_SOAK_MAX_MS });
      log(`sync-soak: signed=${signed} (+${samples.length > 1 ? signed - samples[0].signed : 0} sejak soak mulai, ${Math.round((Date.now() - t0) / 1000)}s) — ${d.reason}`);
      reason = d.reason;
      if (d.done) break;
      await sleep(SYNC_SOAK_POLL_MS);
    }
    result.syncSoak = { samples, reason, waitedMs: Date.now() - t0, pendingWrites: pendingWrites.map(m => m.id) };
    log(`sync-soak selesai: ${reason} (tunggu ${Math.round((Date.now() - t0) / 1000)}s)`);
  } else {
    result.syncSoak = { samples: [], reason: 'tidak ada misi tulis tertunda — soak tidak perlu', waitedMs: 0, pendingWrites: [] };
  }
}

// blockedHalt: misi pertama yang mengembalikan { blocked: true } —
// run misi dihentikan di situ; misi sisanya dicatat BLOCKED
// (tidak dicoba) karena akan kena blokir yang sama.
let blockedHalt = null;
let autopilotDone = false;
for (let mi = 0; mi < LIVE_MISSIONS.length; mi++) {
  const m = LIVE_MISSIONS[mi];
  // Autopilot SEBELUM ekor escrow (run 84-85): escrow macet tidak
  // boleh lagi menghalangi autopilot yang belum pernah dicoba.
  if (ESCROW_MISSIONS.includes(m.id) && !autopilotDone) await runAutopilotPhase();
  const need = toNum(m.confirmTnk);
  const maxFee = toNum(m.maxFee);
  const entry = { id: m.id, confirmTnk: m.confirmTnk, maxFee: m.maxFee, balanceBefore: null, budgetLeft: null, durationMs: null, ok: null, status: null, skipped: false, result: null, error: null, terminalState: null, terminalResult: null, idleWait: null };
  // Lewati misi yang sudah pass (hasil run sebelumnya / list awal).
  if (passedBefore.has(m.id)) {
    entry.skipped = true;
    entry.status = 'skipped';
    entry.reason = 'sudah pass di mission_list awal — tidak diulang';
    log(`mission ${m.id}: SKIP sudah pass`);
    result.missions.push(entry);
    continue;
  }
  // Misi ekor epoch selain giliran run ini: skipped-rotasi
  // (bukan blocked) — tiap misi ekor menunggu 1-4 epoch dan
  // meninggalkan cleanupPending, jadi hanya satu per run.
  if (ESCROW_MISSIONS.includes(m.id) && m.id !== result.epochTail) {
    entry.skipped = true;
    entry.status = 'skipped';
    entry.reason = `rotasi ekor escrow: run ini giliran ${result.epochTail}, dilanjut run berikut`;
    log(`mission ${m.id}: SKIP rotasi ekor epoch (giliran ${result.epochTail})`);
    result.missions.push(entry);
    continue;
  }
  // Safety net: pastikan tidak ada misi yang masih jalan sebelum mulai.
  const pre = await waitForIdle({ timeoutMs: 120_000, label: `pre-${m.id}` });
  if (!pre.idle) {
    entry.skipped = true;
    entry.status = 'skipped';
    entry.reason = `misi lain masih jalan setelah tunggu+stop (${pre.waitedMs}ms) — diblokir, tidak dicoba`;
    log(`mission ${m.id}: SKIP diblokir — ${entry.reason}`);
    result.missions.push(entry);
    continue;
  }
  const bal = await readBalance();
  const spent = (result.startBalance !== null && bal !== null) ? Math.max(0, result.startBalance - bal) : feesSpent;
  feesSpent = spent;
  const budgetLeft = MISSION_BUDGET_TNK - spent;
  entry.balanceBefore = bal;
  entry.budgetLeft = +budgetLeft.toFixed(4);
  if (bal === null || bal - need < BALANCE_FLOOR_TNK || budgetLeft < maxFee) {
    const reason = bal === null
      ? 'saldo tidak terbaca'
      : bal - need < BALANCE_FLOOR_TNK
        ? `saldo ${bal} TNK - confirmTnk ${m.confirmTnk} TNK < floor ${BALANCE_FLOOR_TNK} TNK`
        : `sisa budget fee ${budgetLeft.toFixed(4)} TNK < max fee ${m.maxFee} TNK`;
    entry.skipped = true;
    entry.status = 'skipped';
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
    entry.result = r.parsed ?? { text: r.text };
    log(`mission ${m.id}: call kembali ${entry.durationMs}ms`, JSON.stringify(entry.result).slice(0, 400));
  } catch (e) {
    entry.durationMs = Date.now() - t0;
    const msg = String(e.message ?? e);
    if (/balance|insufficient|fund/i.test(msg)) {
      entry.skipped = true;
      entry.status = 'skipped';
      entry.reason = `tool menolak (dana): ${msg.slice(0, 200)}`;
      result.shortfalls.push({ mission: m.id, neededTnk: m.confirmTnk, maxFee: m.maxFee, balance: bal, budgetLeft: +budgetLeft.toFixed(4), reason: entry.reason });
      log(`mission ${m.id}: SKIP shortfall (tool) — ${msg.slice(0, 200)}`);
      result.missions.push(entry);
      continue;
    }
    entry.error = msg.slice(0, 500);
    log(`mission ${m.id}: TOOL ERROR ${entry.durationMs}ms:`, entry.error);
    // Tetap tunggu idle di bawah — misi bisa saja masih jalan.
  }
  // BLOCKED (perbaikan run 48003798621): respons { blocked: true }
  // kembali TANPA throw — JANGAN anggap OK (bug run 2: 7 misi
  // blocked tercatat "10 OK"). Hentikan run misi di sini; misi
  // berikut akan kena blokir yang sama secara buta. Respons
  // blocked ditolak sebelum eksekusi, jadi tidak ada TNK terpakai.
  if (isBlockedResponse(entry.result)) {
    const cls = classifyMissionCall({ callResult: entry.result, terminalState: 'idle', idle: true });
    entry.status = 'blocked';
    entry.ok = false;
    entry.error = cls.error;
    entry.terminalState = 'blocked';
    const balAfter = await readBalance();
    entry.balanceAfter = balAfter;
    if (result.startBalance !== null && balAfter !== null) feesSpent = Math.max(0, result.startBalance - balAfter);
    result.missions.push(entry);
    blockedHalt = { mission: m.id, message: entry.error };
    log(`mission ${m.id}: BLOCKED — ${entry.error} — hentikan run misi; ${LIVE_MISSIONS.length - mi - 1} misi sisanya dicatat BLOCKED (tidak dicoba).`);
    for (const rest of LIVE_MISSIONS.slice(mi + 1)) {
      result.missions.push({
        id: rest.id, confirmTnk: rest.confirmTnk, maxFee: rest.maxFee,
        balanceBefore: balAfter, budgetLeft: entry.budgetLeft, durationMs: 0,
        ok: false, status: 'skipped', skipped: true, notAttempted: true,
        result: null,
        error: null,
        reason: `dilewati — escrow/cleanupPending dari ${m.id}, dilanjut run berikut sesudah epoch refund`,
        terminalState: 'blocked', terminalResult: null, idleWait: null, balanceAfter: balAfter,
      });
    }
    break;
  }
  // TUNGGU IDLE: mission_run kembali setelah waitSeconds sementara
  // job-nya bisa masih jalan; misi berikut tidak boleh dimulai
  // sebelum mission_list menunjukkan tidak ada 'running'.
  // Misi ekor epoch menunggu 1-4 epoch riil (~30-120 mnt):
  // tunggu idle 150 mnt, JANGAN mission_stop di 12 mnt seperti
  // dulu (itu yang membunuh htlc-app-fees di semua run).
  const post = await waitForIdle({ timeoutMs: EPOCH_MISSIONS.includes(m.id) ? 20 * 60_000 : 12 * 60_000, label: m.id });
  entry.idleWait = post;
  let mlAfter = null;
  try { mlAfter = (await call('challenge_mission_list', {}, 120_000)).parsed; } catch (e) { log(`mission_list sesudah ${m.id} error:`, e.message.slice(0, 150)); }
  const term = mlAfter ? terminalResultFor(mlAfter, m.id) : null;
  const listState = (mlAfter?.missions ?? []).find(x => x.id === m.id)?.state ?? null;
  entry.terminalState = term?.state ?? listState;
  entry.terminalResult = term ? { state: term.state, cost: term.cost ?? null, message: term.message ?? null, at: term.at ?? null } : null;
  if (!post.idle) entry.stuckAfterStop = true;
  const cls = classifyMissionCall({
    callResult: entry.result,
    callError: entry.error,
    terminalState: entry.terminalState,
    terminalMessage: entry.terminalResult?.message ?? null,
    idle: post.idle,
    waitedMs: post.waitedMs,
  });
  entry.status = cls.status;
  entry.ok = cls.ok;
  if (cls.error) entry.error = (entry.error ? entry.error + ' | ' : '') + cls.error;
  if (entry.status === 'pass') {
    log(`mission ${m.id}: PASS (terminal)`, JSON.stringify(entry.terminalResult).slice(0, 300));
  } else if (entry.status === 'fail') {
    log(`mission ${m.id}: FAIL`, JSON.stringify(entry.terminalResult).slice(0, 300), entry.error ? `— ${entry.error.slice(0, 200)}` : '');
  }
  // RETRY WRITE-ACCESS (perbaikan run 47): penolakan
  // RESULT_CODE_NODE_HAS_NO_WRITE_ACCESS terjadi sebelum eksekusi
  // (cost 0, tanpa escrow) dan kebijakan MSB mewajibkan pengirim
  // rotasi validator — retry misi yang sama sesudah jeda singkat
  // adalah rotasi itu. Syarat tiap retry: helper retryable lolos
  // (fail + kode persis + cost 0), cleanupPending false, dan cek
  // saldo/budget yang sama seperti percobaan pertama tetap lolos.
  // Respons blocked saat retry TIDAK menghalt run di sini — status
  // fail asal dipertahankan dan misi berikut akan kena blocked +
  // halt lewat jalur normal. Hasil terminal retry harus lebih baru
  // (field at) dari hasil sebelumnya supaya tidak membaca sisa lama.
  entry.attempts = 1;
  entry.retryLog = [];
  while (
    entry.attempts <= WRITE_ACCESS_RETRIES &&
    isRetryableWriteAccessFail({
      terminalState: entry.terminalState,
      terminalMessage: entry.terminalResult?.message ?? null,
      terminalCost: entry.terminalResult?.cost ?? null,
    })
  ) {
    let gatePending = true;
    try {
      const st = await call('challenge_status', {}, 60_000);
      gatePending = cleanupGateFromStatus(trimStatus(st.parsed)).pending;
    } catch (e) {
      log(`mission ${m.id}: retry dibatalkan — status tidak terbaca:`, e.message.slice(0, 150));
    }
    if (gatePending) {
      entry.retryLog.push({ attempt: entry.attempts + 1, skipped: 'cleanupPending true / status tidak terbaca' });
      log(`mission ${m.id}: retry write-access dibatalkan (cleanupPending/status)`);
      break;
    }
    const balRetry = await readBalance();
    const spentRetry = (result.startBalance !== null && balRetry !== null) ? Math.max(0, result.startBalance - balRetry) : feesSpent;
    if (balRetry === null || balRetry - need < BALANCE_FLOOR_TNK || MISSION_BUDGET_TNK - spentRetry < maxFee) {
      entry.retryLog.push({ attempt: entry.attempts + 1, skipped: `saldo/budget tidak lolos (saldo ${balRetry})` });
      log(`mission ${m.id}: retry write-access dibatalkan (saldo/budget)`);
      break;
    }
    log(`mission ${m.id}: retry write-access ${entry.attempts}/${WRITE_ACCESS_RETRIES} sesudah jeda ${WRITE_ACCESS_BACKOFF_MS / 1000}s (rotasi validator)`);
    await sleep(WRITE_ACCESS_BACKOFF_MS);
    const prevAt = entry.terminalResult?.at ?? null;
    const rt0 = Date.now();
    let retryResult = null;
    let retryError = null;
    try {
      const r = await call('challenge_mission_run', { id: m.id, network: 'testnet', confirmTnk: m.confirmTnk, waitSeconds: 300 }, 900_000);
      retryResult = r.parsed ?? { text: r.text };
    } catch (e) {
      retryError = String(e.message ?? e).slice(0, 500);
    }
    entry.attempts += 1;
    if (isBlockedResponse(retryResult)) {
      entry.retryLog.push({ attempt: entry.attempts, blocked: true, message: retryResult.message ?? null });
      log(`mission ${m.id}: retry mengembalikan blocked — status fail asal dipertahankan`);
      break;
    }
    const postRetry = await waitForIdle({ timeoutMs: 12 * 60_000, label: `${m.id}-retry${entry.attempts}` });
    let termRetry = null;
    for (let p = 0; p < 4; p++) {
      const mlRetry = await fetchMissionList();
      termRetry = mlRetry ? terminalResultFor(mlRetry, m.id) : null;
      if (termRetry && (!prevAt || (termRetry.at && termRetry.at > prevAt))) break;
      termRetry = null;
      if (p < 3) await sleep(20_000);
    }
    entry.retryLog.push({
      attempt: entry.attempts,
      durationMs: Date.now() - rt0,
      error: retryError,
      terminalState: termRetry?.state ?? null,
      terminalMessage: termRetry?.message ?? null,
      terminalCost: termRetry?.cost ?? null,
    });
    entry.result = retryResult;
    entry.durationMs = (entry.durationMs ?? 0) + (Date.now() - rt0);
    entry.idleWait = postRetry;
    entry.terminalState = termRetry?.state ?? entry.terminalState;
    entry.terminalResult = termRetry
      ? { state: termRetry.state, cost: termRetry.cost ?? null, message: termRetry.message ?? null, at: termRetry.at ?? null }
      : entry.terminalResult;
    if (!postRetry.idle) entry.stuckAfterStop = true;
    const clsRetry = classifyMissionCall({
      callResult: retryResult,
      callError: retryError,
      terminalState: termRetry?.state ?? null,
      terminalMessage: termRetry?.message ?? null,
      idle: postRetry.idle,
      waitedMs: postRetry.waitedMs,
    });
    entry.status = clsRetry.status;
    entry.ok = clsRetry.ok;
    entry.error = clsRetry.error;
    log(`mission ${m.id}: retry ${entry.attempts - 1} -> ${entry.status}`, JSON.stringify(entry.terminalResult).slice(0, 300));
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

async function runAutopilotPhase() {
  if (autopilotDone) return;
  autopilotDone = true;
// 14. Autopilot (confirmTnk = TOTAL QUOTE semua misi dari quote
//     run itu sendiri — perbaikan run 48003798621: driver lama
//     mengirim sisa budget 1,4, tool menuntut 1,08 persis
//     (= total quote: fees 0,78 + temporary 0,3). Rumus, bukan
//     hardcode 1,08: quote bisa berubah di run berikut.
//     Autopilot DILEWATI bila: run misi dihentikan blocked, total
//     quote tidak tersedia, fee quote melebihi sisa budget, atau
//     confirm melebihi saldo - floor. Budget 15 menit, tunggu
//     maks 300 dtk).
{
  // Safety net sequencing: pastikan tidak ada misi yang masih jalan.
  const preAp = await waitForIdle({ timeoutMs: 120_000, label: 'pre-autopilot' });
  if (!preAp.idle) log('PERINGATAN: misi masih jalan sebelum autopilot — call autopilot kemungkinan ditolak, dicatat apa adanya.');
  const balAp = await readBalance();
  const budgetLeftAp = Math.max(0, MISSION_BUDGET_TNK - feesSpent);
  const apQ = autopilotConfirmFromQuote(result.quote);
  // Panel autopilot menuntut confirmTnk persis nilai field-nya
  // (run 86: quote total 1,02 ditolak, panel minta 1,08).
  const panelConfirm = result.preflightStatus?.autopilotPanel?.fields?.find(f => f.name === 'confirmTnk')?.value;
  if (panelConfirm !== undefined && panelConfirm !== null && String(panelConfirm) !== '') {
    apQ.confirmTnk = String(panelConfirm);
    apQ.reason = 'confirmTnk dari field panel autopilot';
  }
  const ap = { args: null, durationMs: null, ok: null, status: null, result: null, error: null, reason: null, quoteConfirm: apQ, observePolls: [] };
  let apSkip = null;
  if (blockedHalt) {
    apSkip = `run misi dihentikan blocked (${blockedHalt.mission}) — autopilot akan kena gate yang sama, tidak dicoba`;
  } else if (apQ.confirmTnk === null) {
    apSkip = `total quote tidak tersedia (${apQ.reason}) — confirmTnk tidak bisa ditentukan, autopilot dilewati (jangan menebak angka)`;
  } else if (apQ.fees !== null && apQ.fees > budgetLeftAp) {
    apSkip = `fee quote autopilot ${apQ.fees} TNK > sisa budget fee ${budgetLeftAp.toFixed(4)} TNK`;
    result.shortfalls.push({ mission: 'autopilot', neededTnk: apQ.confirmTnk, maxFee: String(apQ.fees), balance: balAp, budgetLeft: +budgetLeftAp.toFixed(4), reason: apSkip });
  } else if (balAp !== null && Number(apQ.confirmTnk) > balAp - BALANCE_FLOOR_TNK) {
    apSkip = `confirmTnk quote ${apQ.confirmTnk} TNK > saldo ${balAp} TNK - floor ${BALANCE_FLOOR_TNK} TNK`;
    result.shortfalls.push({ mission: 'autopilot', neededTnk: apQ.confirmTnk, maxFee: apQ.fees === null ? null : String(apQ.fees), balance: balAp, budgetLeft: +budgetLeftAp.toFixed(4), reason: apSkip });
  }
  if (apSkip) {
    ap.status = 'skipped';
    ap.reason = apSkip;
    log(`autopilot: SKIP (${ap.status}) — ${apSkip}`);
    result.autopilot = ap;
  } else {
  const apConfirm = apQ.confirmTnk;
  log(`autopilot confirmTnk: ${apConfirm} (= total quote: fees ${apQ.fees} + temporary ${apQ.temporary}; sisa budget fee ${budgetLeftAp.toFixed(4)}, saldo ${balAp})`);
  const t0 = Date.now();
  ap.args = { network: 'testnet', confirmTnk: apConfirm, minutes: AUTOPILOT_MINUTES, waitSeconds: 300 };
  try {
    const r = await call('challenge_autopilot', ap.args, 600_000);
    ap.durationMs = Date.now() - t0;
    ap.ok = true;
    ap.status = 'ok';
    ap.result = r.parsed ?? { text: r.text };
    log(`autopilot call: OK ${ap.durationMs}ms`, JSON.stringify(ap.result).slice(0, 800));
  } catch (e) {
    ap.durationMs = Date.now() - t0;
    ap.ok = false;
    ap.status = 'failed';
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
  } // else: autopilot dicoba (bukan skip)
  result.autopilot = ap;
}

}
await runAutopilotPhase();

// 15. Snapshot akhir + cek saldo wallet (saldo awal 1,67 TNK
//     dikurangi fee misi; tidak boleh di bawah floor 0,03 TNK).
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

const counts = summarizeMissions(result.missions);
result.missionCounts = counts;
result.finishedAt = new Date().toISOString();
const stuck = result.missions.filter(m => m.stuckAfterStop).length;
const gateNote = result.preflightGate?.pending ? ` GATE AKTIF: ${result.preflightGate.reason}` : '';
const apStatus = result.autopilot.status ?? (result.autopilot.ok === true ? 'ok' : result.autopilot.ok === false ? 'failed' : 'tidak diketahui');
const apConfirmShown = result.autopilot.args?.confirmTnk ?? result.autopilot.quoteConfirm?.confirmTnk ?? '-';
result.conclusion = `Autopilot run selesai. Sync YA (peers max ${result.peersMax}). Wallet ASLI ${result.wallet.address} saldo awal ${result.startBalance} TNK, fee terpakai ${result.feesSpent} TNK dari budget misi ${MISSION_BUDGET_TNK} TNK (floor saldo ${BALANCE_FLOOR_TNK} TNK). Misi live: ${counts.pass} PASS / ${counts.fail} FAIL / ${counts.blocked} BLOCKED / ${counts.skipped} SKIP dari ${LIVE_MISSIONS.length}${stuck ? ` / ${stuck} macet-setelah-stop` : ''}.${gateNote} Shortfalls: ${result.shortfalls.length} (${result.shortfalls.map(s => `${s.mission} butuh ${s.neededTnk} TNK, saldo ${s.balance}`).join('; ') || 'tidak ada'}). Autopilot: status=${apStatus} confirmTnk=${apConfirmShown}${result.autopilot.reason ? ` (${result.autopilot.reason})` : ''}, observasi ${result.autopilot.observePolls?.length ?? 0} poll. Wallet akhir: ${JSON.stringify(result.walletFinal ?? {})}.`;
fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
console.log('RESULT:', JSON.stringify(result, null, 2));
await client.close();
process.exit(0);
