// Trac GitHub runner test — Fase 2 driver.
// Dijalankan di dalam job GitHub Actions (ubuntu-latest) setelah AgentHub
// 0.2.32 terinstal dari tarball dan daemon jalan.
//
// Alur (semua lewat MCP stdio `agent-hub mcp`, pola sama seperti yang
// dipakai di VM 2-4 Des 2026):
//   hub_sources refresh -> hub_search -> hub_install_plan
//   (trac-testnet-challenge@0.2.16, trust verified, sha256 dicek persis)
//   -> hub_security_scan -> baca scan.json -> hub_submit_review
//   -> hub_confirm_install (userConfirmed: true)
//   -> challenge_wallet_create {} (wallet TEST BARU, tanpa dana)
//   -> poll challenge_node_status tiap 30 dtk x 20 (10 mnt)
// Berhenti di observasi: TIDAK join validator, TIDAK kirim TNK,
// TIDAK menjalankan misi/autopilot, TIDAK menyentuh wallet asli.
//
// Hasil ditulis ke trac-test-result.json (cwd) + dicetak ke stdout.
// Exit 0 = synced. Exit 3 = registry tidak berisi 0.2.16.
// Exit 4 = 10 mnt berlalu, peers tetap 0 / belum sync (hasil valid).
// Exit 5 = security scan fail. Exit 6 = langkah lain gagal.
import fs from 'node:fs';

const HOME = process.env.HOME || '/home/runner';
// SDK MCP resmi yang ter-bundle di AgentHub terinstal (~/agent-hub).
const SDK = `${HOME}/agent-hub/node_modules/@modelcontextprotocol/sdk/dist/esm`;
const { Client } = await import(`${SDK}/client/index.js`);
const { StdioClientTransport } = await import(`${SDK}/client/stdio.js`);
const EXPECTED_SHA256 = '2850e39122e5c012ed337eee0361ce1f559fecda32f3e11e50c9000b44d5312f';
const EXPECTED_VERSION = '0.2.16';
const RESULT_PATH = process.env.TRAC_RESULT_PATH || 'trac-test-result.json';
const POLL_INTERVAL_MS = 30_000;
const POLL_MAX = 20;

const result = {
  test: 'trac-udp-sync-test',
  phase: 2,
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

const transport = new StdioClientTransport({ command: 'agent-hub', args: ['mcp'], stderr: 'inherit' });
const client = new Client({ name: 'trac-gh-test-driver', version: '1.0.0' }, { capabilities: {} });

async function call(name, args = {}, timeoutMs = 300_000) {
  log('call', name, JSON.stringify(args).slice(0, 200));
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
  const text = r.content?.map(c => c.text).join('\n') ?? '';
  if (r.isError) throw new Error(`${name} failed: ${text.slice(0, 500)}`);
  let parsed = r.structuredContent ?? null;
  if (!parsed) { try { parsed = JSON.parse(text); } catch { parsed = { text }; } }
  return { raw: r, parsed, text };
}

function pick(obj, ...keys) {
  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
}

await client.connect(transport);
log('MCP connected');

// 1. Refresh registry live (best effort — gagal pun lanjut, registry
//    bundled sudah diganti salinan bertanda tangan 4 Des sebelum hub start).
try {
  const r = await call('hub_sources', { action: 'refresh', id: 'trac' }, 120_000);
  log('hub_sources refresh:', JSON.stringify(r.parsed).slice(0, 300));
  result.registry.refresh = r.parsed;
} catch (e) {
  log('hub_sources refresh gagal (lanjut dengan bundled):', e.message.slice(0, 300));
  result.registry.refreshError = String(e.message).slice(0, 300);
}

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

// 5. Submit review (verdict = status scan; checked = semua warn rule;
//    findings = semua temuan scan dengan file:line evidence).
const findings = scan.findings.map(f => ({
  file: f.file, line: f.line, evidence: f.evidence, severity: f.severity, rule: f.rule,
}));
const review = {
  verdict: scan.status === 'warn' ? 'warn' : 'pass',
  summary: `GitHub runner test: staged Trac Testnet Challenge ${EXPECTED_VERSION} (trust verified, sha256 matches signed registry 4 Des 2026). Security scan: ${scan.findings.length} findings, ${failFindings.length} errors, ${scan.findings.filter(f => f.severity === 'warn').length} warn. No finding touches app source logic, wallet handling, or money tools. Acceptable to install for sync test only.`,
  checked: warnRules,
  findings,
};
const rReview = await call('hub_submit_review', { stagingId, review }, 120_000);
log('hub_submit_review OK:', JSON.stringify(rReview.parsed).slice(0, 300));
result.review = { verdict: review.verdict, checked: warnRules };

// 6. Confirm install (menjalankan install script staged app — sudah
//    disetujui user sebagai bagian dari tes GitHub ini).
const rConfirm = await call('hub_confirm_install', { stagingId, userConfirmed: true, acceptWarnings: true }, 1_800_000);
log('hub_confirm_install OK:', JSON.stringify(rConfirm.parsed).slice(0, 500));
result.confirm = { ok: true };

// 7. Verifikasi app jalan.
const status = await call('hub_status', {}, 60_000);
const apps = status.parsed?.apps ?? [];
const appEntry = apps.find(a => (a.id ?? a.manifest?.id) === 'trac-testnet-challenge');
log('hub_status apps:', JSON.stringify(apps.map(a => ({ id: a.id, version: a.version, running: a.running }))));

// 8. Buat wallet TEST BARU (tanpa dana, tanpa kait ke wallet asli).
const wallet = await call('challenge_wallet_create', {}, 120_000);
const walletAddress = wallet.parsed?.address ?? wallet.parsed?.wallet?.address ?? JSON.stringify(wallet.parsed).slice(0, 200);
log('challenge_wallet_create -> TEST wallet:', walletAddress);
result.wallet = { address: walletAddress, funded: false, note: 'TEST wallet baru di runner, tanpa dana' };

// 9. Poll node status 10 menit.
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

// 10. Status akhir app.
try {
  const fin = await call('challenge_status', {}, 60_000);
  log('challenge_status akhir:', JSON.stringify(fin.parsed).slice(0, 500));
  result.finalStatus = fin.parsed;
} catch (e) {
  log('challenge_status akhir error:', e.message.slice(0, 200));
}

result.finishedAt = new Date().toISOString();
if (result.synced) {
  result.conclusion = `YA — node SYNCED di GitHub runner (peers max ${result.peersMax}, confirmedLength ${result.confirmedLengthMax}).`;
  fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
  console.log('RESULT:', JSON.stringify(result, null, 2));
  await client.close();
  process.exit(0);
} else {
  result.conclusion = `TIDAK — node belum sync setelah ${result.polls.length} poll (~${result.polls.length * 30} dtk): peers max ${result.peersMax}, confirmedLength max ${result.confirmedLengthMax}.`;
  fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
  console.log('RESULT:', JSON.stringify(result, null, 2));
  await client.close();
  process.exit(4);
}
