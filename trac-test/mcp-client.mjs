// Minimal MCP client (JSON-RPC over stdio) to prove Muse can talk to AgentHub.
// Usage: node mcp-client-minimal.mjs [method] — default: tools/list
// Spawns `agent-hub mcp`, sends initialize, then the requested method, prints the result.
import { spawn } from 'node:child_process';

const method = process.argv[2] || 'tools/list';
const child = spawn('agent-hub', ['mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });

let buffer = '';
let nextId = 1;
const pending = new Map();

function send(obj) {
  child.stdin.write(JSON.stringify(obj) + '\n');
}

function request(m, p = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method: m, params: p });
  });
}

child.stdout.on('data', chunk => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { console.error('NON-JSON STDOUT:', line.slice(0, 200)); continue; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method) {
      // Server-initiated request/notification; answer MethodNotFound for requests.
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    }
  }
});
child.stderr.on('data', d => process.stderr.write('[mcp stderr] ' + d.toString()));

const timer = setTimeout(() => { console.error('TIMEOUT'); child.kill(); process.exit(2); }, 300000);

try {
  const init = await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'muse-minimal-client', version: '0.1.0' },
  });
  console.log('INIT OK — server:', JSON.stringify(init.serverInfo), 'protocol:', init.protocolVersion);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  let result;
  if (method === 'tools/call') {
    const name = process.argv[3];
    const args = process.argv[4] ? JSON.parse(process.argv[4]) : {};
    result = await request('tools/call', { name, arguments: args });
    console.log(`\n=== tools/call ${name} ${JSON.stringify(args)} ===`);
  } else {
    result = await request(method, {});
    console.log(`\n=== ${method} ===`);
  }
  console.log(JSON.stringify(result, null, 2));
} catch (e) {
  console.error('ERROR:', e.message);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  child.kill();
  process.exit(process.exitCode ?? 0);
}
