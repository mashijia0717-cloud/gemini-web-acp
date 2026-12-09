'use strict';

/**
 * Browser sign-in, headless cookie renewal, and cookie input parser for Gemini Web.
 * Adapted from @magpie-community/opencode-gemini-web-auth (MIT) with AbortSignal
 * cancellation and zero-dependency loopback WebSocket fallback for older Node.
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SIGN_IN = 'https://accounts.google.com/ServiceLogin?continue=' + encodeURIComponent('https://gemini.google.com/app');
const GEMINI = 'https://gemini.google.com/app';
const NEED = ['__Secure-1PSID', '__Secure-1PSIDTS'];

function findBrowser(platform = process.platform, env = process.env) {
  if (env.GEMINI_WEB_BROWSER && fs.existsSync(env.GEMINI_WEB_BROWSER)) return env.GEMINI_WEB_BROWSER;
  const home = env.HOME || os.homedir() || '';
  const candidates = platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      ]
    : platform === 'win32'
      ? [
          path.join(env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
          path.join(env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
          path.join(env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
          path.join(env.PROGRAMFILES || '', 'Microsoft/Edge/Application/msedge.exe'),
          path.join(env['PROGRAMFILES(X86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
          '/usr/bin/microsoft-edge',
        ];
  return candidates.find((p) => p && fs.existsSync(p)) ?? '';
}

function browserArgs(profile, port, url, { headless = false } = {}) {
  return [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-background-mode',
    ...(headless ? ['--headless=new'] : ['--new-window']),
    url,
  ];
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function loopbackJson(port, pathname, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('DevTools HTTP timed out')); });
    req.on('error', reject);
  });
}

/** Minimal RFC 6455 loopback client used only if globalThis.WebSocket is absent. */
function sendLoopbackWs(wsUrl, payloadText, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(() => {
      req.destroy();
      done(reject, new Error('DevTools timed out'));
    }, timeoutMs);

    const req = http.request({
      host: u.hostname,
      port: Number(u.port),
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });

    req.on('upgrade', (_res, socket, head) => {
      const payload = Buffer.from(payloadText, 'utf8');
      const mask = crypto.randomBytes(4);
      const header = payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length])
        : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      socket.write(Buffer.concat([header, mask, masked]));

      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const body = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode === 0x01) {
            try {
              const m = JSON.parse(body.toString('utf8'));
              if (m.id === 1) {
                socket.destroy();
                if (m.error) done(reject, new Error(m.error.message || 'CDP failed'));
                else done(resolve, m.result);
                return;
              }
            } catch { /* ignore non-matching frame */ }
          } else if (opcode === 0x08) {
            socket.destroy();
            done(reject, new Error('DevTools closed'));
            return;
          }
        }
      });
      socket.on('error', (err) => done(reject, err));
    });

    req.on('error', (err) => done(reject, err));
    req.end();
  });
}

async function cdp(port, method, params = {}, timeout = 3000) {
  const v = await loopbackJson(port, '/json/version', 1500);
  const url = v && v.webSocketDebuggerUrl;
  if (!url) throw new Error('no DevTools endpoint');
  const message = JSON.stringify({ id: 1, method, params });

  if (typeof globalThis.WebSocket !== 'function') {
    return await sendLoopbackWs(url, message, timeout);
  }

  return await new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(url);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('DevTools timed out'));
    }, timeout);
    ws.onopen = () => ws.send(message);
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.id !== 1) return;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (m.error) reject(new Error(m.error.message || method + ' failed'));
      else resolve(m.result);
    };
  });
}

function googleCookies(list) {
  const out = {};
  for (const c of list ?? []) {
    const d = String(c?.domain ?? '').replace(/^\./, '').toLowerCase();
    if (d !== 'google.com' && d !== 'gemini.google.com') continue;
    if ((c.path ?? '/') !== '/') continue;
    if (typeof c.name === 'string' && typeof c.value === 'string' && c.name) out[c.name] = c.value;
  }
  return out;
}

const hasSession = (cookies) => Boolean(cookies && NEED.every((n) => typeof cookies[n] === 'string' && cookies[n]));

/**
 * Parses user-supplied Gemini cookies from:
 * - JSON object: {"__Secure-1PSID": "...", "__Secure-1PSIDTS": "..."}
 * - JSON array (browser/Cookie-Editor export): [{"name":"...","value":"...","domain":".google.com"}]
 * - Raw Cookie header string: "__Secure-1PSID=...; __Secure-1PSIDTS=..."
 * - Line-separated key=value entries
 */
function parseCookieInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        const filtered = googleCookies(parsed);
        if (Object.keys(filtered).length) return filtered;
        const any = {};
        for (const c of parsed) {
          if (c && typeof c.name === 'string' && typeof c.value === 'string' && c.name) any[c.name] = c.value;
        }
        return Object.keys(any).length ? any : null;
      }
      if (parsed && typeof parsed === 'object') {
        const src = parsed.cookies && typeof parsed.cookies === 'object' ? parsed.cookies : parsed;
        const out = {};
        for (const [k, v] of Object.entries(src)) {
          if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) out[k.trim()] = v.trim();
        }
        return Object.keys(out).length ? out : null;
      }
    } catch {
      return null;
    }
  }
  const cleaned = text.replace(/^cookie\s*:\s*/i, '');
  const out = {};
  for (const part of cleaned.split(/[;\r\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (name && value) out[name] = value;
  }
  return Object.keys(out).length ? out : null;
}

function waitExit(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    child.once('exit', () => {
      clearTimeout(t);
      r();
    });
  });
}

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal && signal.aborted) return resolve();
  const t = setTimeout(() => {
    if (signal) signal.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  function onAbort() {
    clearTimeout(t);
    resolve();
  }
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
});

async function open(profile, url, { headless = false, browser = findBrowser() } = {}) {
  if (!browser) {
    throw Object.assign(
      new Error('未找到 Chrome、Chromium、Edge 或 Brave，请先安装浏览器或配置 GEMINI_WEB_BROWSER。'),
      { code: 'browser_missing' },
    );
  }
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(profile, 0o700); } catch { /* ignore */ }
  const port = await freePort();
  const child = spawn(browser, browserArgs(profile, port, url, { headless }), {
    stdio: 'ignore',
    detached: false,
    env: process.env,
  });
  let exited = false;
  child.once('error', () => { exited = true; });
  child.once('exit', () => { exited = true; });
  return {
    get exited() {
      return exited;
    },
    async cookies() {
      const r = await cdp(port, 'Storage.getCookies');
      return googleCookies(r && r.cookies);
    },
    async pages() {
      const list = await loopbackJson(port, '/json/list', 1500);
      return (Array.isArray(list) ? list : [])
        .filter((t) => t && t.type === 'page' && typeof t.url === 'string')
        .map((t) => t.url);
    },
    async close() {
      if (!exited) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        await waitExit(child, 2000);
      }
      if (!exited) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        await waitExit(child, 1000);
      }
    },
  };
}

function onGemini(urls) {
  return (urls ?? []).some((u) => {
    try {
      const x = new URL(u);
      return x.protocol === 'https:' && x.hostname === 'gemini.google.com';
    } catch {
      return false;
    }
  });
}

function hostOf(u) {
  try { return new URL(u).hostname; } catch { return ''; }
}

function signInFailure(r) {
  const why = r && r.error ? `（${r.error}）` : '';
  switch (r && r.state) {
    case 'cancelled':
      return '登录已取消。';
    case 'away': {
      const at = hostOf(r.url);
      return `窗口未停在 Gemini${at ? `（停在 ${at}）` : ''}${why}，请重试并在登录完成后等待打开 gemini.google.com。`;
    }
    case 'refused':
      return `窗口已打开 Gemini，但服务端未将读回的 Cookie 识别为已登录${why}。请确保 Chrome 与 Cindy 使用相同的代理出口后重试。`;
    default:
      return r && r.closed
        ? '在完成 Google 登录前窗口被关闭，请重试。'
        : '等待 Google 登录超时，请重试。';
  }
}

async function signIn(
  profile,
  {
    timeout = 5 * 60_000,
    poll = 1000,
    settle = 2500,
    recheck = 5000,
    ready = async () => true,
    opener = open,
    signal,
  } = {},
) {
  if (signal && signal.aborted) return { state: 'cancelled' };
  const b = await opener(profile, SIGN_IN);
  let session = null;
  let gemini = false;
  let url = '';
  let error = '';
  let checkedAt = -Infinity;
  let seenPage = false;
  let empty = 0;

  const check = async (c) => {
    checkedAt = Date.now();
    try {
      const r = await ready(c);
      if (r) return { cookies: c, ready: r };
      error = '';
    } catch (e) {
      error = String((e && e.message) || e);
    }
    return null;
  };

  try {
    const end = Date.now() + timeout;
    while (Date.now() < end && !b.exited && !(signal && signal.aborted)) {
      const c = await b.cookies().catch(() => null);
      const pages = b.pages ? await b.pages().catch(() => null) : undefined;
      if (pages) {
        if (pages.length) {
          seenPage = true;
          empty = 0;
        } else if (seenPage && ++empty >= 2) {
          break;
        }
        const away = pages.find((u) => !onGemini([u]));
        if (away) url = away;
      }
      if (c && hasSession(c)) {
        session = c;
        if (pages === undefined || (pages && onGemini(pages))) {
          if (!gemini) {
            gemini = true;
            await sleep(settle, signal);
            if (signal && signal.aborted) return { state: 'cancelled' };
          }
          if (Date.now() - checkedAt >= recheck) {
            const now = (await b.cookies().catch(() => null)) ?? c;
            if (hasSession(now)) session = now;
            const ok = await check(session);
            if (ok) return ok;
          }
        }
      }
      await sleep(poll, signal);
    }
    if (signal && signal.aborted) return { state: 'cancelled' };
    if (!session) return { state: 'none', closed: b.exited || (seenPage && empty >= 2) };
    const last = await b.cookies().catch(() => null);
    if (last && hasSession(last)) session = last;
    const ok = await check(session);
    if (ok) return ok;
    return gemini ? { state: 'refused', error } : { state: 'away', url, error };
  } finally {
    await b.close();
  }
}

async function renew(profile, { before = {}, timeout = 20_000, poll = 700, opener = open, signal } = {}) {
  if (!profile || !fs.existsSync(profile)) return null;
  if (signal && signal.aborted) return null;
  const b = await opener(profile, GEMINI, { headless: true });
  try {
    const end = Date.now() + timeout;
    let last = null;
    while (Date.now() < end && !b.exited && !(signal && signal.aborted)) {
      const c = await b.cookies().catch(() => null);
      if (c && hasSession(c)) {
        last = c;
        if (c['__Secure-1PSIDTS'] !== before['__Secure-1PSIDTS']) return c;
      }
      await sleep(poll, signal);
    }
    return last;
  } finally {
    await b.close();
  }
}

module.exports = {
  SIGN_IN,
  NEED,
  browserArgs,
  findBrowser,
  googleCookies,
  hasSession,
  onGemini,
  open,
  parseCookieInput,
  renew,
  signIn,
  signInFailure,
};
