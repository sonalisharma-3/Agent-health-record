// Unified 70-Tool Agent-Native Health Record MCP Host
// Serves /agent-native/mcp (Streamable HTTP JSON-RPC) and /agent-native/info (compact tiered catalog).
// Every tool routes reads/writes exclusively through audited platform HTTP APIs (h.api / h.fhir).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
let TOOLS = null;

export async function loadTools() {
  const out = [];
  const dir = path.join(HERE, 'tools');
  const walk = (d) =>
    fs.existsSync(d)
      ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.mjs') && !e.name.startsWith('_') ? [path.join(d, e.name)] : []
        )
      : [];
  for (const f of walk(dir).sort()) {
    const m = await import(pathToFileURL(f).href);
    for (const t of m.tools || []) {
      out.push({ ...t, domain: path.relative(dir, f).split(path.sep)[0], file: path.relative(ROOT, f) });
    }
  }
  out.sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));
  return out;
}

function helpers(url, req) {
  const branch = url.searchParams.get('branch') || url.searchParams.get('_branch') || 'main';
  const port = process.env.PORT || 5100;
  const base = `http://127.0.0.1:${port}`;
  const role = String(req.headers['x-role'] || url.searchParams.get('role') || 'physician');
  const api = async (p, { method = 'GET', body, role: r = role, headers = {} } = {}) => {
    const u = new URL(p, base);
    if (branch !== 'main' && !u.searchParams.has('_branch')) u.searchParams.set('_branch', branch);
    const res = await fetch(u, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Role': r,
        'X-User-Id': `agent-native:${r}`,
        'Idempotency-Key': `an-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        ...headers,
      },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const t = await res.text();
    let j;
    try { j = JSON.parse(t); } catch { j = t; }
    if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${String(t).slice(0, 300)}`);
    return j;
  };
  const fhir = (q, o) => api(`/fhir/R4/${q.replace(/^\//, '')}`, o);
  return { api, fhir, branch, role, base };
}

function formatInfo(tools, { domain, query } = {}) {
  let list = tools;
  if (domain) list = list.filter((t) => t.domain === domain);
  if (query) {
    const q = String(query).toLowerCase();
    list = list.filter((t) => t.name.toLowerCase().includes(q) || String(t.description || '').toLowerCase().includes(q));
  }
  const groups = {};
  for (const t of list) (groups[t.domain] ||= []).push(t);
  const sections = Object.entries(groups).map(
    ([dom, items]) => `## ${dom} (${items.length})\n` + items.map((t) => `- **${t.name}**: ${String(t.description || '').replace(/\s+/g, ' ').slice(0, 140)}`).join('\n')
  );
  return `# Agent-Native Health Record — Unified Tool Catalog (${list.length} tools)\nMCP endpoint: /agent-native/mcp?branch=<sandbox>\n\n${sections.join('\n\n')}`;
}

function readBody(req) {
  return new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });
}

export async function handleAgentNative(req, res, url, deps = {}) {
  if (!TOOLS) TOOLS = await loadTools();
  const p = url.pathname;
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  if (p === '/agent-native/info') {
    return send(200, formatInfo(TOOLS, { domain: url.searchParams.get('domain'), query: url.searchParams.get('query') }), 'text/markdown; charset=utf-8');
  }
  if (p === '/agent-native/mcp') {
    if (req.method === 'GET') return send(405, { error: 'POST JSON-RPC' });
    if (req.method === 'DELETE') return send(200, {});
    let msg;
    try { msg = JSON.parse(await readBody(req)); } catch { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    const one = async (m) => {
      if (m.method === 'initialize') return { jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'ahr-70-tools', version: '1.0' }, instructions: 'Call agent_native_info to browse tools by domain or keyword.' } };
      if (m.method?.startsWith('notifications/')) return null;
      if (m.method === 'ping') return { jsonrpc: '2.0', id: m.id, result: {} };
      if (m.method === 'tools/list') {
        return {
          jsonrpc: '2.0', id: m.id,
          result: {
            tools: [
              { name: 'agent_native_info', description: 'List available agent-native tools, optionally filtered by domain (clinical, crossapp, imaging, pathology, insurance) or keyword query.', inputSchema: { type: 'object', properties: { domain: { type: 'string' }, query: { type: 'string' } } } },
              ...TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema || { type: 'object', properties: {} } })),
            ],
          },
        };
      }
      if (m.method === 'tools/call') {
        const name = m.params?.name;
        const args = m.params?.arguments || {};
        if (name === 'agent_native_info') return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: formatInfo(TOOLS, args) }] } };
        const t = TOOLS.find((x) => x.name === name);
        if (!t) return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unknown tool: ${name}` } };
        try {
          const r = await t.run(args, { ...helpers(url, req), store: deps.store });
          const content = r?.content ? r.content : [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }];
          return { jsonrpc: '2.0', id: m.id, result: { content } };
        } catch (e) {
          return { jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: `Error: ${e.message}` }] } };
        }
      }
      return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Unknown method: ${m.method}` } };
    };
    const out = Array.isArray(msg) ? (await Promise.all(msg.map(one))).filter(Boolean) : await one(msg);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
    return send(200, out);
  }
  return send(404, { error: 'not found' });
}
