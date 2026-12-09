'use strict';

/**
 * Lightweight zero-dependency Streamable HTTP MCP client for ACP `mcpServers`.
 * Connects to Cindy-provided HTTP MCP servers (such as cindy_exec, cindy_memory,
 * cindy_helper, cindy plugin gateway), discovers their tools, and invokes them.
 */

const { proxyFetch } = require('./http.cjs');

const CONNECT_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 90_000;
const MAX_TOOLS_PER_SERVER = 32;
const MAX_TOTAL_MCP_TOOLS = 80;
const MAX_DESC_CHARS = 140;

const SERVER_PRIORITY = new Map([
  ['cindy_exec', 0],
  ['cindy', 1],
  ['cindy_helper', 2],
  ['cindy_memory', 3],
  ['cindy_browser', 4],
  ['cindy_ssh', 5],
  ['cindy_computer', 6],
  ['cindy_docs', 7],
  ['cindy_orca', 8],
  ['cindy_scheduler', 9],
]);

function headersToObject(list) {
  const out = {};
  for (const h of Array.isArray(list) ? list : []) {
    if (h && typeof h.name === 'string' && typeof h.value === 'string' && h.name) {
      out[h.name] = h.value;
    }
  }
  return out;
}

function kindForTool(serverName, toolName) {
  if (serverName === 'cindy_exec') {
    const n = String(toolName || '').toLowerCase();
    if (n === 'read') return 'read';
    if (n === 'glob' || n === 'grep' || n === 'ls' || n === 'listdir' || n === 'find') return 'search';
    if (n === 'write' || n === 'edit' || n === 'notebookedit') return 'edit';
    if (n === 'bash' || n === 'bashoutput' || n === 'killshell') return 'execute';
    if (n === 'webfetch') return 'fetch';
  }
  return 'other';
}

function routineForTool(serverName, toolName) {
  if (serverName === 'cindy_exec') {
    const n = String(toolName || '').toLowerCase();
    if (n === 'read' || n === 'glob' || n === 'grep' || n === 'ls' || n === 'listdir' || n === 'find') return true;
  }
  return false;
}

function parseSseJson(text) {
  let last = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') last = parsed;
    } catch { /* ignore */ }
  }
  return last;
}

class HttpMcpClient {
  constructor(server, { fetchImpl = proxyFetch } = {}) {
    this.name = server.name;
    this.url = server.url;
    this.baseHeaders = headersToObject(server.headers);
    this.fetch = fetchImpl;
    this.sessionId = null;
    this.seq = 0;
    this.tools = [];
    this.closed = false;
  }

  async rpc(method, params, { timeoutMs = CONNECT_TIMEOUT_MS, signal, notify = false } = {}) {
    if (this.closed) throw new Error(`MCP server ${this.name} is closed`);
    const id = notify ? undefined : ++this.seq;
    const body = notify
      ? { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };

    const headers = {
      ...this.baseHeaders,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`MCP ${this.name}:${method} timed out`)), timeoutMs);
    const onAbort = () => ac.abort(signal.reason || new Error('Cancelled'));
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); throw new Error('Cancelled'); }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const res = await this.fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      if (notify) {
        try { if (res.body && typeof res.body.resume === 'function') res.body.resume(); } catch { /* ignore */ }
        return null;
      }
      const raw = await res.text();
      if (!res.ok) throw new Error(`MCP ${this.name} HTTP ${res.status}: ${raw.slice(0, 200)}`);
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      const parsed = ct.includes('text/event-stream') ? parseSseJson(raw) : JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') throw new Error(`Invalid MCP response from ${this.name}`);
      if (parsed.error) throw new Error(parsed.error.message || `MCP error ${parsed.error.code}`);
      return parsed.result;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async connect({ signal } = {}) {
    await this.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'gemini-web-acp', version: '0.1.2' },
    }, { timeoutMs: CONNECT_TIMEOUT_MS, signal });

    await this.rpc('notifications/initialized', {}, { timeoutMs: 3000, signal, notify: true }).catch(() => {});

    const collected = [];
    let cursor;
    for (let page = 0; page < 4 && collected.length < MAX_TOOLS_PER_SERVER; page += 1) {
      const res = await this.rpc('tools/list', cursor ? { cursor } : {}, { timeoutMs: CONNECT_TIMEOUT_MS, signal });
      const list = Array.isArray(res && res.tools) ? res.tools : [];
      for (const t of list) {
        if (!t || typeof t.name !== 'string' || !t.name) continue;
        collected.push(t);
        if (collected.length >= MAX_TOOLS_PER_SERVER) break;
      }
      cursor = res && typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor) break;
    }
    this.tools = collected;
    return this.tools;
  }

  async callTool(toolName, args, { signal } = {}) {
    const res = await this.rpc('tools/call', {
      name: toolName,
      arguments: args && typeof args === 'object' ? args : {},
    }, { timeoutMs: CALL_TIMEOUT_MS, signal });
    const content = Array.isArray(res && res.content) ? res.content : [];
    const text = content
      .map((item) => {
        if (!item) return '';
        if (item.type === 'text' && typeof item.text === 'string') return item.text;
        return JSON.stringify(item);
      })
      .filter(Boolean)
      .join('\n');
    return {
      isError: Boolean(res && res.isError),
      text: text || (res && res.isError ? 'Tool returned an error.' : '(ok)'),
      raw: res,
    };
  }

  close() {
    this.closed = true;
  }
}

class McpHub {
  constructor({ hostToolsOnly = false, remoteWorkspace = false, fetchImpl = proxyFetch } = {}) {
    this.hostToolsOnly = hostToolsOnly;
    this.remoteWorkspace = remoteWorkspace;
    this.fetchImpl = fetchImpl;
    this.clients = new Map();
    this.bindings = new Map();
  }

  async connectAll(mcpServers, { signal } = {}) {
    const httpServers = (Array.isArray(mcpServers) ? mcpServers : []).filter((s) => (
      s && s.type === 'http' && typeof s.name === 'string' && typeof s.url === 'string'
    ));
    const errors = [];
    await Promise.all(httpServers.map(async (server) => {
      const client = new HttpMcpClient(server, { fetchImpl: this.fetchImpl });
      try {
        await client.connect({ signal });
        this.clients.set(server.name, client);
      } catch (err) {
        client.close();
        const message = String((err && err.message) || err);
        errors.push({ name: server.name, error: message });
        process.stderr.write(`[gemini-web-acp] MCP connect failed (${server.name}): ${message}\n`);
      }
    }));

    // Build exposed tool bindings (prioritize cindy_exec and core Cindy services so none get truncated).
    const priorityOf = (name) => (SERVER_PRIORITY.has(name) ? SERVER_PRIORITY.get(name) : 100);
    const ordered = Array.from(this.clients.values()).sort((a, b) => {
      const pa = priorityOf(a.name);
      const pb = priorityOf(b.name);
      if (pa !== pb) return pa - pb;
      return a.name.localeCompare(b.name);
    });
    for (const client of ordered) {
      for (const t of client.tools) {
        if (this.bindings.size >= MAX_TOTAL_MCP_TOOLS) break;
        const exposedName = (!this.hostToolsOnly && client.name === 'cindy_exec')
          ? t.name
          : `mcp:${client.name}:${t.name}`;
        if (this.bindings.has(exposedName)) continue;
        this.bindings.set(exposedName, {
          exposedName,
          serverName: client.name,
          toolName: t.name,
          client,
          kind: kindForTool(client.name, t.name),
          routine: routineForTool(client.name, t.name),
          description: String(t.description || '').trim().slice(0, MAX_DESC_CHARS),
          parameters: t.inputSchema || { type: 'object', properties: {} },
        });
      }
    }
    return { connected: Array.from(this.clients.keys()), errors };
  }

  toolSpecs() {
    return Array.from(this.bindings.values()).map((b) => ({
      name: b.exposedName,
      description: b.description,
      parameters: b.parameters,
    }));
  }

  getBinding(exposedName) {
    if (typeof exposedName !== 'string' || !exposedName.trim()) return null;
    const direct = this.bindings.get(exposedName);
    if (direct) return direct;
    const trimmed = exposedName.trim();
    const withPrefix = !trimmed.startsWith('mcp:') ? `mcp:${trimmed}` : trimmed;
    if (this.bindings.has(withPrefix)) return this.bindings.get(withPrefix);
    const lower = trimmed.toLowerCase();
    const lowerPrefix = withPrefix.toLowerCase();
    for (const b of this.bindings.values()) {
      const bl = b.exposedName.toLowerCase();
      if (bl === lower || bl === lowerPrefix) return b;
      if (!this.hostToolsOnly && b.serverName === 'cindy_exec' && b.toolName.toLowerCase() === lower) {
        return b;
      }
    }
    return null;
  }

  close() {
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
    this.bindings.clear();
  }
}

module.exports = {
  HttpMcpClient,
  McpHub,
};
