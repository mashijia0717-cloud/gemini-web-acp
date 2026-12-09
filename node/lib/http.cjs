'use strict';

/**
 * Proxy-aware Fetch-compatible HTTP/HTTPS client using only Node built-ins.
 *
 * Node's global `fetch` ignores HTTPS_PROXY / HTTP_PROXY unless explicitly wired.
 * This module honors HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY via native
 * HTTP CONNECT tunneling for HTTPS and absolute-URI forwarding for HTTP, while
 * streaming response chunks incrementally for StreamGenerate and SSE.
 */

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');

const MAX_REDIRECTS = 10;

// Shared keep-alive agents for direct & loopback requests (e.g., 20 local Cindy HTTP MCP servers).
const DIRECT_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15_000 });
const DIRECT_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15_000 });

function readEnv(names) {
  for (const name of names) {
    const val = process.env[name];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function matchesNoProxy(hostname, noProxyRaw) {
  if (!noProxyRaw) return false;
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  for (const entry of noProxyRaw.split(',')) {
    const token = entry.trim().toLowerCase().replace(/:\d+$/, '');
    if (!token) continue;
    if (token === '*') return true;
    const bare = token.replace(/^\./, '');
    if (host === bare || host.endsWith('.' + bare)) return true;
  }
  return false;
}

function proxyUrlFor(targetUrl) {
  const u = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  if (isLoopbackHost(u.hostname)) return null;
  const noProxy = readEnv(['NO_PROXY', 'no_proxy']);
  if (matchesNoProxy(u.hostname, noProxy)) return null;
  const raw = u.protocol === 'https:'
    ? readEnv(['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'])
    : readEnv(['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']);
  if (!raw) return null;
  try {
    const parsed = new URL(raw.includes('://') ? raw : 'http://' + raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Sanitized host:port of the outbound proxy for a URL, never containing credentials. */
function sanitizedProxyFor(targetUrl) {
  const p = proxyUrlFor(targetUrl);
  if (!p) return undefined;
  const port = p.port || (p.protocol === 'https:' ? '443' : '80');
  return `${p.hostname}:${port}`;
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const cred = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return 'Basic ' + Buffer.from(cred, 'utf8').toString('base64');
}

function normalizeBody(body) {
  if (body == null) return { buffer: null, contentType: null };
  if (body instanceof URLSearchParams) {
    return {
      buffer: Buffer.from(body.toString(), 'utf8'),
      contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
    };
  }
  if (typeof body === 'string') return { buffer: Buffer.from(body, 'utf8'), contentType: null };
  if (Buffer.isBuffer(body)) return { buffer: body, contentType: null };
  if (body instanceof Uint8Array) return { buffer: Buffer.from(body), contentType: null };
  return { buffer: Buffer.from(String(body), 'utf8'), contentType: null };
}

function normalizeHeaders(raw) {
  const out = {};
  if (!raw) return out;
  if (typeof raw.forEach === 'function') {
    raw.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
  } else if (Array.isArray(raw)) {
    for (const pair of raw) {
      if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0]).toLowerCase()] = String(pair[1]);
    }
  } else if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

function makeAbortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function openConnectTunnel(proxyUrl, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(makeAbortError(signal));
    const mod = proxyUrl.protocol === 'https:' ? https : http;
    const headers = { Host: `${targetHost}:${targetPort}` };
    const auth = proxyAuthHeader(proxyUrl);
    if (auth) headers['Proxy-Authorization'] = auth;
    const req = mod.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
    });
    const onAbort = () => {
      req.destroy();
      reject(makeAbortError(signal));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    req.on('connect', (res, socket, head) => {
      cleanup();
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      if (head && head.length) socket.unshift(head);
      resolve(socket);
    });
    req.on('error', (err) => {
      cleanup();
      reject(err);
    });
    req.end();
  });
}

function wrapHeaders(nodeHeaders) {
  const rawSetCookie = Array.isArray(nodeHeaders['set-cookie'])
    ? nodeHeaders['set-cookie'].slice()
    : nodeHeaders['set-cookie']
      ? [String(nodeHeaders['set-cookie'])]
      : [];
  return {
    get(name) {
      const val = nodeHeaders[String(name).toLowerCase()];
      if (val === undefined) return null;
      return Array.isArray(val) ? val.join(', ') : String(val);
    },
    getSetCookie() {
      return rawSetCookie.slice();
    },
  };
}

function decompressStream(res) {
  const enc = String(res.headers['content-encoding'] || '').toLowerCase().trim();
  if (enc === 'gzip' || enc === 'x-gzip') {
    return res.pipe(zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH }));
  }
  if (enc === 'deflate') {
    return res.pipe(zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH }));
  }
  if (enc === 'br' && typeof zlib.createBrotliDecompress === 'function') {
    return res.pipe(zlib.createBrotliDecompress({ flush: zlib.constants.BROTLI_OPERATION_FLUSH }));
  }
  return res;
}

async function singleRequest(targetUrl, init) {
  const u = new URL(String(targetUrl));
  const method = String((init && init.method) || 'GET').toUpperCase();
  const signal = init && init.signal;
  if (signal && signal.aborted) throw makeAbortError(signal);

  const headers = normalizeHeaders(init && init.headers);
  const { buffer, contentType } = normalizeBody(init && init.body);
  if (contentType && !headers['content-type']) headers['content-type'] = contentType;
  if (buffer !== null) headers['content-length'] = String(buffer.length);
  if (!headers['accept-encoding']) headers['accept-encoding'] = 'gzip, deflate, br';

  const proxy = proxyUrlFor(u);
  const targetPort = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);

  let req;
  if (proxy && u.protocol === 'https:') {
    const tunnelSocket = await openConnectTunnel(proxy, u.hostname, targetPort, signal);
    const proxyAgent = new http.Agent({ keepAlive: false });
    proxyAgent.createConnection = (_opts, cb) => {
      const tlsSocket = tls.connect({
        socket: tunnelSocket,
        servername: u.hostname,
        ALPNProtocols: ['http/1.1'],
      });
      const onTlsAbort = () => tlsSocket.destroy();
      if (signal) {
        if (signal.aborted) { tlsSocket.destroy(); cb(makeAbortError(signal)); return; }
        signal.addEventListener('abort', onTlsAbort, { once: true });
        tlsSocket.once('close', () => signal.removeEventListener('abort', onTlsAbort));
      }
      tlsSocket.once('secureConnect', () => cb(null, tlsSocket));
      tlsSocket.once('error', (err) => cb(err));
    };
    req = http.request({
      host: u.hostname,
      port: targetPort,
      method,
      path: u.pathname + u.search,
      headers: { host: u.host, connection: 'close', ...headers },
      maxHeaderSize: 128 * 1024,
      agent: proxyAgent,
    });
  } else if (proxy && u.protocol === 'http:') {
    const auth = proxyAuthHeader(proxy);
    if (auth) headers['proxy-authorization'] = auth;
    headers.host = u.host;
    const mod = proxy.protocol === 'https:' ? https : http;
    req = mod.request({
      host: proxy.hostname,
      port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
      method,
      path: u.href,
      headers,
      maxHeaderSize: 128 * 1024,
    });
  } else {
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    req = mod.request({
      hostname: u.hostname,
      port: targetPort,
      method,
      path: u.pathname + u.search,
      headers,
      maxHeaderSize: 128 * 1024,
      agent: isHttps ? DIRECT_HTTPS_AGENT : DIRECT_HTTP_AGENT,
    });
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      req.destroy();
      if (!settled) {
        settled = true;
        reject(makeAbortError(signal));
      }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.on('response', (res) => {
      settled = true;
      const stream = decompressStream(res);
      if (signal) {
        const abortStream = () => {
          stream.destroy(makeAbortError(signal));
          res.destroy();
        };
        signal.addEventListener('abort', abortStream, { once: true });
        stream.once('close', () => signal.removeEventListener('abort', abortStream));
        stream.once('end', () => signal.removeEventListener('abort', abortStream));
        signal.removeEventListener('abort', onAbort);
      }
      const wrappedHeaders = wrapHeaders(res.headers);
      let consumed = false;
      const readAll = async () => {
        if (consumed) return Buffer.alloc(0);
        consumed = true;
        const chunks = [];
        for await (const c of stream) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        return Buffer.concat(chunks);
      };
      resolve({
        status: res.statusCode || 0,
        ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
        url: u.href,
        headers: wrappedHeaders,
        body: stream,
        async text() {
          return (await readAll()).toString('utf8');
        },
        async json() {
          return JSON.parse((await readAll()).toString('utf8'));
        },
      });
    });

    req.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    if (buffer !== null) req.write(buffer);
    req.end();
  });
}

async function proxyFetch(url, init = {}) {
  const redirectMode = init.redirect || 'follow';
  let currentUrl = String(url);
  let currentInit = { ...init };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await singleRequest(currentUrl, currentInit);
    const isRedirect = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!isRedirect || redirectMode === 'manual') return res;
    if (redirectMode === 'error') throw new Error(`Unexpected redirect to ${res.headers.get('location')}`);
    // Drain redirect body before following.
    try { res.body.resume(); } catch { /* ignore */ }
    currentUrl = new URL(res.headers.get('location'), currentUrl).href;
    if (res.status === 301 || res.status === 302 || res.status === 303) {
      currentInit = { ...currentInit, method: 'GET', body: undefined };
    }
  }
  throw new Error('Too many redirects');
}

module.exports = {
  proxyFetch,
  proxyUrlFor,
  sanitizedProxyFor,
  isLoopbackHost,
  matchesNoProxy,
  Readable,
};
