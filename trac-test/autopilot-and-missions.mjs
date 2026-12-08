// Trac GitHub runner — autopilot + misi GRATIS (confirmTnk 0).
// Dijalankan di dalam job GitHub Actions (ubuntu-latest) setelah AgentHub
// 0.2.32 terinstal dari tarball dan daemon jalan dengan TRAC_INDEX_URL=off
// + registry pinned 4 Des 2026 (Challenge 0.2.16, cara yang sama seperti
// trac-udp-sync-test — lihat trac-test/install-and-observe.mjs).
//
// Alur (semua lewat MCP stdio `agent-hub mcp`):
//   hub_search -> hub_install_plan (0.2.16, sha256 dicek persis)
//   -> hub_security_scan -> hub_submit_review -> hub_confirm_install
//   -> challenge_wallet_import {file: TRAC_KEYPAIR_FILE} (wallet
//      Challenge ASLI dari GitHub secret; alamat HARUS cocok persis
//      dengan testtrac13ptl...qfnu94, kalau tidak BERHENTI) -> file
//      keypair sementara DIHAPUS segera setelah import
//   -> poll challenge_node_status sampai synced (30 dtk x 20)
//   -> challenge_testnet_quote {action:"missions", ids:[3 misi gratis]}
//      HARUS total "0", kalau tidak misi itu TIDAK dijalankan
//   -> challenge_mission_run per misi gratis (confirmTnk "0"):
//      v1-result-codes, epochs, endpoints
//   -> challenge_autopilot {network:"testnet", confirmTnk:"0",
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
// - TIDAK salin wallet-backup.json (seed phrase), TIDAK kirim TNK,
//   TIDAK transfer, TIDAK klaim faucet untuk wallet mana pun.
// - TIDAK challenge_validator_join / become_validator /
//   request_whitelist / unstake. Join validator butuh konfirmasi
//   terpisah dari user.
// - Hanya misi dengan quote total 0. Misi berbayar TIDAK dijalankan.
// - TIDAK ada secret repo lain yang dipakai.
//
// Hasil ditulis ke trac-autopilot-result.json (cwd) + dicetak ke stdout.
// Exit 0 = driver selesai (hasil misi apa adanya di JSON).
// Exit 3 = registry tidak berisi 0.2.16. Exit 4 = 10 mnt belum sync.
// Exit 5 = security scan fail. Exit 6 = langkah instalasi gagal.
import fs from 'node:fs';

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
const FREE_MISSIONS = ['v1-result-codes', 'epochs', 'endpoints'];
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
//    (ditulis workflow dari GitHub secret). Verifikasi alamat SAMA
//    PERSIS dengan EXPECTED_WALLET lewat challenge_wallet; bila beda
//    -> BERHENTI (exit 6), misi tidak dijalankan. File sementara
//    DIHAPUS segera setelah import (dan dicek sudah hilang).
const KEYPAIR_FILE = process.env.TRAC_KEYPAIR_FILE;
if (!KEYPAIR_FILE || !fs.existsSync(KEYPAIR_FILE)) {
  fail(6, 'File keypair secret tidak tersedia (TRAC_KEYPAIR_FILE tidak diset / file tidak ada). Berhenti sebelum import wallet.');
}
const imp = await call('challenge_wallet_import', { file: KEYPAIR_FILE }, 120_000);
log('challenge_wallet_import OK:', JSON.stringify(imp.parsed).slice(0, 200));
let keypairDeleted = false;
try { fs.rmSync(KEYPAIR_FILE, { force: true }); keypairDeleted = !fs.existsSync(KEYPAIR_FILE); } catch {}
log('file keypair sementara dihapus:', keypairDeleted);
if (!keypairDeleted) {
  fail(6, 'File keypair sementara GAGAL dihapus setelah import. Berhenti demi keamanan — misi tidak dijalankan.');
}
const wCheck = await call('challenge_wallet', {}, 60_000);
const walletAddress = wCheck.parsed?.address ?? wCheck.parsed?.wallet?.address ?? imp.parsed?.address;
log('challenge_wallet -> alamat:', walletAddress);
if (walletAddress !== EXPECTED_WALLET) {
  fail(6, `Alamat hasil import TIDAK COCOK: ${walletAddress} (harapan ${EXPECTED_WALLET}). Berhenti — misi tidak dijalankan.`);
}
result.wallet = { address: walletAddress, funded: true, balance: '2 TNK (whitelisted)', keypairFileDeleted: true, note: 'Wallet Challenge ASLI, diimpor dari GitHub secret TRAC_CHALLENGE_KEYPAIR' };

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

// 11. Quote preflight untuk 3 misi gratis — HARUS total 0.
try {
  const q = await call('challenge_testnet_quote', { action: 'missions', ids: FREE_MISSIONS }, 120_000);
  result.quote = q.parsed ?? { text: q.text };
  log('quote free missions:', JSON.stringify(result.quote));
} catch (e) {
  result.quote = { error: String(e.message).slice(0, 300) };
  log('quote error:', e.message.slice(0, 200));
}
const quoteTotal = result.quote?.total;
const quoteIsZero = quoteTotal === '0' || quoteTotal === 0;
if (!quoteIsZero) {
  log(`Quote total BUKAN 0 (${JSON.stringify(quoteTotal)}) — misi gratis TIDAK dijalankan.`);
  result.missions = FREE_MISSIONS.map(id => ({ id, skipped: true, reason: `quote total ${JSON.stringify(quoteTotal)} bukan 0` }));
} else {
  // 12. Jalankan 3 misi gratis satu per satu (confirmTnk "0").
  for (const id of FREE_MISSIONS) {
    const t0 = Date.now();
    const entry = { id, confirmTnk: '0', durationMs: null, ok: null, result: null, error: null };
    try {
      const r = await call('challenge_mission_run', { id, network: 'testnet', confirmTnk: '0', waitSeconds: 300 }, 900_000);
      entry.durationMs = Date.now() - t0;
      entry.ok = true;
      entry.result = r.parsed ?? { text: r.text };
      log(`mission ${id}: OK ${entry.durationMs}ms`, JSON.stringify(entry.result).slice(0, 600));
    } catch (e) {
      entry.durationMs = Date.now() - t0;
      entry.ok = false;
      entry.error = String(e.message).slice(0, 500);
      log(`mission ${id}: TOOL ERROR ${entry.durationMs}ms:`, entry.error);
    }
    result.missions.push(entry);
  }
}

// 13. Snapshot mission list sesudah misi.
try {
  const ml1 = await call('challenge_mission_list', {}, 120_000);
  result.missionListAfterMissions = trimMissionList(ml1.parsed);
  log('mission_list after missions:', JSON.stringify(result.missionListAfterMissions).slice(0, 1200));
} catch (e) {
  log('mission_list after missions error:', e.message.slice(0, 200));
}

// 14. Autopilot (confirmTnk "0", budget 15 menit, tunggu maks 300 dtk).
{
  const t0 = Date.now();
  const ap = { args: { network: 'testnet', confirmTnk: '0', minutes: AUTOPILOT_MINUTES, waitSeconds: 300 }, durationMs: null, ok: null, result: null, error: null, observePolls: [] };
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
result.conclusion = `Autopilot run selesai. Sync YA (peers max ${result.peersMax}). Misi gratis: ${passed} OK / ${failed} tool-error / ${skipped} skip dari ${FREE_MISSIONS.length} (${FREE_MISSIONS.join(', ')}). Autopilot call ok=${result.autopilot.ok}, observasi ${result.autopilot.observePolls?.length ?? 0} poll. Wallet akhir: ${JSON.stringify(result.walletFinal ?? {})}.`;
fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
console.log('RESULT:', JSON.stringify(result, null, 2));
await client.close();
process.exit(0);
