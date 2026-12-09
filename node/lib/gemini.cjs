'use strict';

/**
 * Direct client for the Gemini web app (gemini.google.com) endpoints, adapted
 * from @magpie-community/opencode-gemini-web-auth (MIT):
 *   - GET /app (or /u/<n>/app) for page tokens (SNlM0e, cfb2h, FdrFJe, oPEP7c)
 *   - POST /_/BardChatUi/data/batchexecute?rpcids=otAQ7b for account model list
 *   - POST /_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate
 *     for streaming temporary chats (no Gemini history pollution)
 *   - POST https://accounts.google.com/RotateCookies for short-lived cookie renewal
 */

const crypto = require('node:crypto');
const { proxyFetch } = require('./http.cjs');
const { askViaProcessSession, canUseProcessSession } = require('./channel.cjs');

const APP = 'https://gemini.google.com';
const GENERATE_SUFFIX = '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';
const BATCH_SUFFIX = '/_/BardChatUi/data/batchexecute';
const ROTATE = 'https://accounts.google.com/RotateCookies';

const CHROME = '146.0.0.0';
function userAgent(platform = process.platform) {
  const os = platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME} Safari/537.36`;
}

// Measured reliable inline limit on Gemini web StreamGenerate.
const MAX_PROMPT = 600_000;

class GeminiError extends Error {
  constructor(message, { code = 'gemini_error', status = 502, signIn = false } = {}) {
    super(message);
    this.name = 'GeminiError';
    this.code = code;
    this.status = status;
    this.signIn = signIn;
  }
}

const MODELS = {
  'gemini-auto': { name: 'Auto', hex: '', description: 'Adapts to your needs' },
  'gemini-3.6-flash': { name: '3.6 Flash', hex: 'fbb127bbb056c959', mode: 1 },
  'gemini-3.1-pro': { name: '3.1 Pro', hex: '9d8ca3786ebdfbea', mode: 3 },
};

const CARBON = '95a4c0abcba24364';
const CARBON_SLOTS = { 6: [1], 30: [], 49: 40, 68: 2, 83: 1, 91: 1, 96: 1, 98: 1 };
const CLIENT_FEATURES = [4, 33, 22, 5, 6, 8, 16, 19, 20, 38];
const HOST_TIMEZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
})();

const KNOWN = {
  ...MODELS,
  'gemini-4-hydrogen': {
    name: '4 Hydrogen',
    hex: '56fdd199312815e2',
    mode: 1,
    thinkingLevels: [1, 4, 2],
    description: 'Gemini Web 4 Hydrogen',
  },
  'gemini-neon': {
    name: '4 Neon',
    hex: 'e6fa609c3fa255c0',
    mode: 3,
    thinkingLevels: [1, 4, 2],
    description: 'Gemini Web 4 Neon',
  },
  'gemini-carbon': { name: '4 Carbon', hex: CARBON, mode: 8, description: 'Gemini Web 4 Carbon' },
};

const EFFORT_TO_LEVEL = {
  low: 1,
  medium: 4,
  high: 2,
};

const LEVEL_TO_EFFORT = {
  1: 'low',
  4: 'medium',
  2: 'high',
};

function effortsForModel(model = {}) {
  if (!model || !Array.isArray(model.thinkingLevels) || !model.thinkingLevels.length) return [];
  const order = ['low', 'medium', 'high'];
  const present = new Set();
  for (const lv of model.thinkingLevels) {
    const name = LEVEL_TO_EFFORT[lv];
    if (name) present.add(name);
  }
  return order.filter((e) => present.has(e));
}

const VISITOR = {
  'gemini-auto': MODELS['gemini-auto'],
};

const slug = (name) =>
  'gemini-' +
  String(name)
    .toLowerCase()
    .replace(/^gemini\s*/, '')
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');

const uuid = () => crypto.randomUUID().toUpperCase();

function isCarbonModel(model) {
  if (!model || typeof model !== 'object') return false;
  return model.hex === CARBON || model.mode === 8;
}

function resolveThinkingLevel(model = {}, effort = '') {
  if (typeof effort === 'string' && effort) {
    const requested = EFFORT_TO_LEVEL[effort.toLowerCase()];
    if (requested && Array.isArray(model.thinkingLevels) && model.thinkingLevels.includes(requested)) {
      return requested;
    }
  }
  if (Number.isInteger(model.thinkingLevel) && model.thinkingLevel > 0) return model.thinkingLevel;
  if (Array.isArray(model.thinkingLevels) && model.thinkingLevels.length) {
    // Default to Low (1) for fast time-to-first-token; users can switch to medium (4) or high (2) via effort.
    if (model.thinkingLevels.includes(1)) return 1;
    if (model.thinkingLevels.includes(4)) return 4;
    if (model.thinkingLevels.includes(2)) return 2;
    const valid = model.thinkingLevels.find((v) => Number.isInteger(v) && v > 0);
    if (valid) return valid;
  }
  // Models with no thinkingLevels (e.g. Auto mode=6) should NOT force a thinkingLevel,
  // except Carbon (mode=8) which uses slot 80=1 on StreamGenerate.
  return isCarbonModel(model) ? 1 : 0;
}

function innerRequest(prompt, model = {}, conversation = null) {
  const inner = new Array(99).fill(null);
  inner[0] = [prompt, 0, null, null, null, null, 0];
  inner[1] = ['en'];
  const cid = conversation && typeof conversation.cid === 'string' ? conversation.cid : '';
  const rid = conversation && typeof conversation.rid === 'string' ? conversation.rid : '';
  const rcid = conversation && typeof conversation.rcid === 'string' ? conversation.rcid : '';
  inner[2] = [cid, rid, rcid, null, null, null, null, null, null, ''];
  inner[6] = [0];
  inner[7] = 1;
  inner[10] = 1;
  inner[11] = 0;
  inner[17] = [[conversation && Number.isInteger(conversation.turns) && conversation.turns >= 0 ? conversation.turns : 0]];
  inner[18] = 0;
  inner[27] = 1;
  inner[30] = [4];
  inner[41] = [1];
  inner[45] = conversation && conversation.stateful ? null : 1; // null = stateful 1M chat, 1 = temporary chat
  inner[49] = 0;
  inner[53] = 0;
  inner[59] = uuid();
  inner[61] = [];
  inner[68] = 1;
  if (model.hex) {
    inner[79] = model.mode ?? 1;
    const level = resolveThinkingLevel(model);
    if (level > 0) inner[80] = level;
  }
  inner[91] = 0;
  inner[96] = 0;
  inner[98] = 1;
  if (isCarbonModel(model) || (conversation && conversation.stateful && model.mode === 3)) {
    for (const [k, v] of Object.entries(CARBON_SLOTS)) inner[k] = v;
  }
  return inner;
}

function modelHeader(model = {}, { bl = '', tier = null, chatMode = 0, clientId = uuid() } = {}) {
  if (!model.hex) return null;
  const tierCode = (tier && Number.isInteger(tier.tierCode) && tier.tierCode > 0) ? tier.tierCode : 1;
  const enterpriseTier = (tier && Number.isInteger(tier.enterpriseTier)) ? tier.enterpriseTier : 0;
  let tierSlot = null;
  let enterpriseSlot = null;
  if (enterpriseTier !== 0 && tierCode !== 3 && tierCode !== 6) {
    enterpriseSlot = enterpriseTier;
  } else {
    tierSlot = tierCode;
  }
  const level = resolveThinkingLevel(model);
  const arr = [
    1, null, null, null, model.hex, null, 'en', chatMode,
    CLIENT_FEATURES, null, null, tierSlot, enterpriseSlot, null,
    model.mode ?? 1, level > 0 ? level : null, clientId,
    bl ? [bl] : null,
  ];
  while (arr.length < 27) arr.push(null);
  if (typeof model.variant === 'string' && model.variant) arr[24] = model.variant;
  arr.push(HOST_TIMEZONE);
  return JSON.stringify(arr);
}

const FAILURE_TEXTS = [
  'Sorry, something went wrong. Please try your request again.',
  'Something went wrong. Please try again.',
  'Something went wrong.',
  'I encountered an error doing what you asked. Could you try again?',
  'I seem to be encountering an error. Can I try something else for you?',
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  "Normally I can help with things like this, but I don't seem to have access to that content. You can try again or ask me for something else.",
  '请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。',
  '身为一个语言模型，我没办法提供这方面的帮助。',
  '我只会生成文本，你提出的问题超出了我的程序逻辑范畴。',
  '我只是一个语言模型，理解不了这个问题，因此没法帮上忙。',
  '我是一个语言模型，这超出了我的设计用途。',
  '我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。',
  '我是一个文本 AI，这超出了我的能力范围。',
  '我无法提供这方面的帮助，因为我只是一个语言模型。',
  '我只是一个文本 AI，在这方面没法帮到你。',
  '由于程序代码的局限，我没法办到。',
  '我只是一个语言模型，无法提供这方面的帮助。',
  '我只是文字型 AI，這件事無法幫忙。',
  '我只是個語言模型，無法了解此內容，所以無法幫助你。',
  '我是語言模型，這件事恐怕幫不上忙。',
  '我幫不上忙，因為我只是個語言模型。',
  '我只是個語言模型，沒有必要的相關資訊或能力，所以幫不上忙。',
];

const ERROR_CARD = 'http://googleusercontent.com/card_content/';

const failureText = (t) => {
  const s = String(t ?? '').trim();
  if (!s) return false;
  if (s.startsWith(ERROR_CARD) && /^\d+$/.test(s.slice(ERROR_CARD.length))) return true;
  return FAILURE_TEXTS.includes(s);
};

const mayBeFailure = (t) => {
  const s = String(t ?? '').trim();
  if (!s) return false;
  if (ERROR_CARD.startsWith(s) || (s.startsWith(ERROR_CARD) && /^\d*$/.test(s.slice(ERROR_CARD.length)))) return true;
  return FAILURE_TEXTS.some((x) => x.startsWith(s));
};

function errorCode(e) {
  const c = Array.isArray(e && e[5]) ? e[5]?.[2]?.[0]?.[1]?.[0] : undefined;
  return Number.isInteger(c) ? c : null;
}

const ARTIFACT = /```(?:python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+\n[\s\S]*?```\n?/g;
const clean = (t) => t.replace(ARTIFACT, '');

class Frames {
  constructor() {
    this.buf = '';
    this.text = '';
    this.reasoning = '';
    this.model = '';
    this.cid = '';
    this.rid = '';
    this.rcid = '';
    this.frames = 0;
    this.content = false;
    this.refusal = null;
    this.error = null;
    this.done = false;
  }

  push(chunk) {
    this.buf += chunk;
    let i;
    let changed = false;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      changed = this.line(line) || changed;
    }
    return changed;
  }

  end() {
    const changed = this.buf ? this.line(this.buf) : false;
    this.buf = '';
    return changed;
  }

  line(line) {
    line = line.trim();
    if (!line.startsWith('[')) return false;
    let rows;
    try {
      rows = JSON.parse(line);
    } catch {
      return false;
    }
    let changed = false;
    for (const e of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(e) || e[0] !== 'wrb.fr') continue;
      this.frames++;
      const code = errorCode(e);
      if (code != null) this.error = code;
      if (typeof e[2] !== 'string') {
        if (Array.isArray(e[5])) this.refusal = e[5][0] ?? 'unknown';
        continue;
      }
      let b;
      try {
        b = JSON.parse(e[2]);
      } catch {
        continue;
      }
      if (Array.isArray(b?.[1])) {
        if (typeof b[1][0] === 'string' && b[1][0]) this.cid = b[1][0];
        if (typeof b[1][1] === 'string' && b[1][1]) this.rid = b[1][1];
      }
      if (typeof b?.[42] === 'string' && b[42]) this.model = b[42];
      const r = b?.[2];
      if (r && typeof r === 'object' && !Array.isArray(r) && r['46']) this.done = true;
      const c = b?.[4]?.[0];
      if (!Array.isArray(c)) continue;
      if (typeof c[0] === 'string' && c[0]) this.rcid = c[0];
      const t = c[1]?.[0];
      if (typeof t === 'string') {
        this.content = true;
        const ct = clean(t);
        if (ct.length >= this.text.length && ct !== this.text) {
          this.text = ct;
          changed = true;
        }
      }
      const th = c[37]?.[0]?.[0];
      if (typeof th === 'string' && th.length > this.reasoning.length) {
        this.reasoning = th;
        changed = true;
      }
    }
    return changed;
  }
}

function pageTokens(html) {
  const g = (k) => html.match(new RegExp(`"${k}":"([^"]*)"`))?.[1] ?? '';
  return {
    at: g('SNlM0e'),
    bl: g('cfb2h'),
    sid: g('FdrFJe'),
    email: g('oPEP7c'),
    apiKey: g('d2zJAe'),
    serverToken: g('PI9WOb'),
  };
}

const cookieHeader = (cookies) =>
  Object.entries(cookies ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

function mergeSetCookie(cookies, setCookies = []) {
  let changed = false;
  for (const sc of setCookies) {
    const first = String(sc).split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    const attrs = String(sc).toLowerCase();
    if (/domain=/.test(attrs) && !/domain=\.?(gemini\.)?google\.com(;|$)/.test(attrs)) continue;
    if (/max-age=0|expires=thu, 01 jan 1970/.test(attrs) || value === 'EXPIRED') continue;
    if (cookies[name] !== value) {
      cookies[name] = value;
      changed = true;
    }
  }
  return changed;
}

const setCookiesOf = (res) => (res && res.headers && typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []);

const TOKENS_FOR = 15 * 60_000;
const ROTATE_AFTER = 10 * 60_000;
const STREAM_IDLE_TIMEOUT_MS = 120_000;

function pathPrefixOf(authUser) {
  if (Number.isInteger(authUser) && authUser >= 0 && authUser <= 20) return `/u/${authUser}`;
  return '';
}

class Session {
  constructor({
    cookies = null,
    authUser = null,
    fetchImpl = proxyFetch,
    renew = null,
    onCookies = null,
    now = Date.now,
    platform = process.platform,
  } = {}) {
    this.cookies = cookies ? { ...cookies } : null;
    this.authUser = Number.isInteger(authUser) ? authUser : null;
    this.fetch = fetchImpl;
    this.renewProfile = renew;
    this.onCookies = onCookies;
    this.now = now;
    this.ua = userAgent(platform);
    this.tok = null;
    this.tokAt = 0;
    this.tokInflight = null;
    this.rotatedAt = now();
    this.renewing = null;
    this.accountTier = null;
    this.clientId = uuid();
  }

  get signedIn() {
    return !!this.cookies;
  }

  get prefix() {
    return pathPrefixOf(this.authUser);
  }

  headers(extra = {}) {
    const h = { 'user-agent': this.ua, 'accept-language': 'en-US,en;q=0.9', accept: '*/*', ...extra };
    if (this.cookies) h.cookie = cookieHeader(this.cookies);
    return h;
  }

  took(res) {
    if (this.cookies && mergeSetCookie(this.cookies, setCookiesOf(res))) this.saved();
  }

  saved() {
    try {
      if (this.onCookies) this.onCookies({ ...this.cookies });
    } catch { /* ignore */ }
  }

  async page(signal) {
    const res = await this.fetch(APP + this.prefix + '/app', {
      headers: this.headers({ accept: 'text/html' }),
      redirect: 'manual',
      signal,
    });
    this.took(res);
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get('location') ?? '';
      if (/\/sorry\//.test(to)) {
        throw new GeminiError(
          'Google 把当前网络出口判为自动流量（/sorry），请更换代理/网络或稍后再试。',
          { code: 'gemini_blocked', status: 503 },
        );
      }
      return { at: '', bl: '', sid: '', email: '', moved: to };
    }
    if (!res.ok) throw new GeminiError(`gemini.google.com/app 回复 HTTP ${res.status}`, { status: 502 });
    return pageTokens(await res.text());
  }

  async tokens({ signal, force = false } = {}) {
    if (!force && this.tok && this.now() - this.tokAt < TOKENS_FOR) return this.tok;
    if (!force && this.tokInflight) return this.tokInflight;
    const work = (async () => {
      let t = await this.page(signal);
      if (this.cookies && !t.at) {
        await this.renew(signal);
        t = await this.page(signal);
        if (!t.at) {
          throw new GeminiError(
            'Google 账号登录已失效，请在「设置 → 模型供应商 → Gemini 网页版」重新登录。',
            { code: 'gemini_signed_out', status: 401, signIn: true },
          );
        }
      }
      if (!t.bl) {
        throw new GeminiError('gemini.google.com/app 页面缺少 cfb2h，Gemini 网页版可能已改版。', { code: 'gemini_page_changed' });
      }
      this.tok = t;
      this.tokAt = this.now();
      return t;
    })().finally(() => {
      if (this.tokInflight === work) this.tokInflight = null;
    });
    if (!force) this.tokInflight = work;
    return work;
  }

  async rotate(signal) {
    if (!this.cookies?.['__Secure-1PSID']) return false;
    const pair = { '__Secure-1PSID': this.cookies['__Secure-1PSID'] };
    if (this.cookies['__Secure-1PSIDTS']) pair['__Secure-1PSIDTS'] = this.cookies['__Secure-1PSIDTS'];
    try {
      const res = await this.fetch(ROTATE, {
        method: 'POST',
        headers: {
          'user-agent': this.ua,
          'content-type': 'application/json',
          origin: 'https://accounts.google.com',
          cookie: cookieHeader(pair),
        },
        body: '[000,"-0000000000000000000"]',
        signal,
      });
      if (!res.ok) return false;
      this.rotatedAt = this.now();
      this.took(res);
      return true;
    } catch {
      return false;
    }
  }

  async renew(signal) {
    if (this.renewing) return this.renewing;
    this.renewing = (async () => {
      if (await this.rotate(signal)) {
        const t = await this.page(signal).catch(() => null);
        if (t?.at) return;
      }
      if (!this.renewProfile) return;
      const fresh = await this.renewProfile();
      if (fresh && typeof fresh === 'object') {
        this.cookies = { ...this.cookies, ...fresh };
        this.rotatedAt = this.now();
        this.saved();
      }
    })().finally(() => { this.renewing = null; });
    return this.renewing;
  }

  keepAlive() {
    if (this.cookies && !this.renewing && this.now() - this.rotatedAt > ROTATE_AFTER) {
      this.rotatedAt = this.now();
      this.rotate().catch(() => {});
    }
  }

  async ask(prompt, { model = {}, conversation = null, signal, onUpdate, idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS, useChannel = false } = {}) {
    if (prompt.length > MAX_PROMPT) {
      throw new GeminiError(
        `请求长度为 ${prompt.length} 字符，超过 Gemini 网页版单条消息上限 ${MAX_PROMPT}，请缩短或分段发送。`,
        { code: 'context_length_exceeded', status: 413 },
      );
    }
    this.keepAlive();
    for (let attempt = 0; ; attempt++) {
      const t = await this.tokens({ signal, force: attempt > 0 });
      const timeoutAc = new AbortController();
      let timedOut = false;
      let idleTimer = null;
      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (idleTimeoutMs > 0) {
          idleTimer = setTimeout(() => {
            timedOut = true;
            timeoutAc.abort(new Error('Gemini stream idle timeout'));
          }, idleTimeoutMs);
        }
      };
      const onParentAbort = () => timeoutAc.abort(signal.reason || new Error('Aborted'));
      if (signal) {
        if (signal.aborted) throw signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
        signal.addEventListener('abort', onParentAbort, { once: true });
      }
      resetIdle();
      try {
        // Direct StreamGenerate with `accept-encoding: identity` uses a single POST per round
        // and delivers ~4-10s per round on both initial turns and multi-round tool continuations
        // across all 4 models (Auto, 4 Hydrogen, 4 Neon, 4 Carbon). Opt-in WebChannel processSession
        // remains available via `useChannel: true`.
        const tryChannel = Boolean(
          useChannel &&
          this.cookies &&
          t.apiKey &&
          t.serverToken &&
          canUseProcessSession(this.cookies) &&
          !isCarbonModel(model) &&
          model.mode === 1,
        );
        if (tryChannel) {
          let emittedAny = false;
          const wrappedUpdate = (snap) => {
            emittedAny = true;
            if (onUpdate) onUpdate(snap);
          };
          try {
            return await askViaProcessSession({
              session: this,
              prompt,
              model,
              conversation,
              tokens: t,
              signal: timeoutAc.signal,
              onUpdate: wrappedUpdate,
              onActivity: resetIdle,
              clean,
              mayBeFailure,
              outcome,
              resolveThinkingLevel,
              isCarbonModel,
              GeminiError,
            });
          } catch (chErr) {
            if (timedOut || (signal && signal.aborted)) throw chErr;
            if (chErr && chErr.code === 'channel_auth' && attempt === 0) {
              if (this.cookies) await this.renew(signal);
              continue;
            }
            const fallbackCodes = new Set(['channel_open_failed', 'channel_send_failed', 'channel_poll_failed', 'channel_auth']);
            if (emittedAny || !chErr || !fallbackCodes.has(chErr.code)) {
              throw chErr;
            }
          }
        }
        const res = await this.post(prompt, model, t, timeoutAc.signal, conversation);
        if (res.ok) return await this.read(res, onUpdate, resetIdle);
        const body = await res.text().catch(() => '');
        if (attempt === 0 && (res.status === 400 || res.status === 401 || res.status === 403)) {
          if (this.cookies && res.status !== 400) await this.renew(signal);
          continue;
        }
        if (res.status === 429) {
          throw new GeminiError('Gemini 网页版返回请求过于频繁（HTTP 429），请稍后再试。', { code: 'rate_limited', status: 429 });
        }
        throw new GeminiError(`StreamGenerate 回复 HTTP ${res.status}：${body.slice(0, 200)}`, { status: 502 });
      } catch (err) {
        if (timedOut) {
          throw new GeminiError(
            `Gemini 网页版响应超时（${Math.round(idleTimeoutMs / 1000)} 秒无输出），请重试或切换模型。`,
            { code: 'gemini_timeout', status: 504 },
          );
        }
        throw err;
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        if (signal) signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  post(prompt, model, t, signal, conversation = null) {
    const q = new URLSearchParams({
      bl: t.bl,
      'f.sid': t.sid,
      hl: 'en',
      _reqid: String(10000 + Math.floor(Math.random() * 90000)),
      rt: 'c',
    });
    const form = { 'f.req': JSON.stringify([null, JSON.stringify(innerRequest(prompt, model, conversation))]) };
    if (t.at) form.at = t.at;
    const cid = conversation && typeof conversation.cid === 'string' ? conversation.cid : '';
    const referer = cid ? `${APP}${this.prefix}/app/${cid.replace(/^c_/, '')}` : `${APP}${this.prefix}/`;
    const h = this.headers({
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'accept-encoding': 'identity',
      'x-same-domain': '1',
      origin: APP,
      referer,
      'x-goog-ext-525005358-jspb': JSON.stringify([this.clientId, 1]),
    });
    const chatMode = conversation && conversation.stateful ? 0 : 1;
    const mh = modelHeader(model, {
      bl: t.bl,
      tier: this.accountTier,
      chatMode,
      clientId: this.clientId,
    });
    if (mh) h['x-goog-ext-525001261-jspb'] = mh;
    return this.fetch(APP + this.prefix + GENERATE_SUFFIX + '?' + q, {
      method: 'POST',
      headers: h,
      body: new URLSearchParams(form),
      signal,
    });
  }

  async read(res, onUpdate, onActivity) {
    this.took(res);
    const f = new Frames();
    const dec = new TextDecoder();
    let shown = { text: '', reasoning: '' };
    const update = () => {
      const text = mayBeFailure(f.text) ? '' : f.text;
      if (text === shown.text && f.reasoning === shown.reasoning) return;
      shown = { text, reasoning: f.reasoning };
      if (onUpdate) onUpdate(shown);
    };
    for await (const chunk of res.body) {
      if (onActivity) onActivity();
      if (f.push(dec.decode(chunk, { stream: true }))) update();
    }
    const tail = f.push(dec.decode());
    if (f.end() || tail) update();
    return outcome(f);
  }

  async catalog({ signal } = {}) {
    for (let attempt = 0; ; attempt++) {
      const t = await this.tokens({ signal, force: attempt > 0 });
      const form = { 'f.req': JSON.stringify([[['otAQ7b', '[]', null, 'generic']]]) };
      if (t.at) form.at = t.at;
      const q = new URLSearchParams({
        rpcids: 'otAQ7b',
        'source-path': this.prefix + '/app',
        bl: t.bl,
        'f.sid': t.sid,
        hl: 'en',
        _reqid: String(10000 + Math.floor(Math.random() * 90000)),
        rt: 'c',
      });
      const res = await this.fetch(APP + this.prefix + BATCH_SUFFIX + '?' + q, {
        method: 'POST',
        headers: this.headers({
          'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'x-same-domain': '1',
          origin: APP,
          referer: APP + this.prefix + '/',
        }),
        body: new URLSearchParams(form),
        signal,
      });
      if (attempt === 0 && (res.status === 400 || res.status === 401 || res.status === 403)) continue;
      if (!res.ok) throw new GeminiError(`otAQ7b 回复 HTTP ${res.status}`);
      const raw = await res.text();
      const parsed = parseCatalog(raw);
      if (Object.keys(parsed.models).length) {
        this.accountTier = parsed.accountTier;
        return parsed;
      }
      throw new GeminiError(`otAQ7b 回复中没有模型列表（${noModels(raw)}）`);
    }
  }

  async models({ signal } = {}) {
    const res = await this.catalog({ signal });
    return res.models;
  }
}

const ERRORS = {
  1013: { status: 502, code: 'gemini_temporary', say: 'Gemini 网页版出现临时错误（1013），重试通常即可恢复。' },
  1037: { status: 429, code: 'rate_limited', say: '当前账号在所选模型上的用量已达上限（1037），请等待恢复或切换其他模型。' },
  1050: { status: 400, code: 'gemini_model_inconsistent', say: 'Gemini 网页版提示所选模型与会话不一致（1050）。' },
  1052: { status: 502, code: 'gemini_model_unavailable', say: 'Gemini 网页版提示所选模型暂不可用或参数已过时（1052）。' },
  1060: { status: 503, code: 'gemini_blocked', say: 'Google 暂时限制了当前网络出口（1060），请更换代理或稍后再试。' },
  1095: { status: 429, code: 'rate_limited', say: '当前账号请求过于频繁（1095），请一两分钟后再试。' },
  1097: { status: 409, code: 'gemini_conversation_lost', say: '续接的 Gemini 网页会话已失效（1097），正在重建会话。' },
  1100: { status: 400, code: 'gemini_bad_attachment', say: 'Gemini 网页版无法处理请求附件（1100）。' },
};

function outcome(f) {
  if (f.error != null) {
    const e = ERRORS[f.error] ?? {
      status: 502,
      code: 'gemini_error',
      say: `Gemini 网页版返回错误 ${f.error}，通常是上游临时故障，重试即可。`,
    };
    throw new GeminiError(e.say, { code: e.code, status: e.status });
  }
  if (!f.content) {
    if (f.refusal != null) {
      throw new GeminiError(
        `Gemini 网页版拒绝了本次请求（错误 ${JSON.stringify(f.refusal)}），常见原因：上下文过长、账号套餐不含该模型或请求过快。`,
        { code: 'gemini_refused', status: 502 },
      );
    }
    throw new GeminiError(`Gemini 网页版回复为空（${f.frames} 帧）。`, { code: 'no_content' });
  }
  if (failureText(f.text)) {
    throw new GeminiError(
      `Gemini 网页版未生成有效回答，返回了上游出错文案：“${f.text.trim()}”。请重试、切换模型或缩短上下文。`,
      { code: 'gemini_failed', status: 502 },
    );
  }
  return {
    text: f.text,
    reasoning: f.reasoning,
    model: f.model,
    cid: f.cid,
    rid: f.rid,
    rcid: f.rcid,
  };
}

function noModels(raw) {
  const said = [`${raw.length} 字节`];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('[')) continue;
    let rows;
    try { rows = JSON.parse(line); } catch { continue; }
    for (const e of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(e) || e[0] !== 'wrb.fr' || e[1] !== 'otAQ7b') continue;
      if (typeof e[2] !== 'string') {
        said.push(`没有内容，状态 ${JSON.stringify(e[5] ?? null)}`);
        continue;
      }
      let b;
      try { b = JSON.parse(e[2]); } catch { said.push('内容不是 JSON'); continue; }
      const s15 = Array.isArray(b?.[15]) ? `${b[15].length} 项` : JSON.stringify(b?.[15] ?? null);
      said.push(`账号状态 ${JSON.stringify(b?.[14] ?? null)}，第 15 位 ${s15}`);
    }
  }
  if (said.length === 1) said.push('没有 otAQ7b 条目');
  return said.join('，');
}

function parseAccountTier(b) {
  const attrs = Array.isArray(b?.[16]) ? b[16] : [];
  const caps = Array.isArray(b?.[17]) ? b[17] : [];
  const has = (arr, target) => arr.some((x) => Number(x) === target);
  let tierCode = 1;
  if (has(attrs, 16) || has(caps, 106)) tierCode = 3;
  else if (has(caps, 198)) tierCode = 6;
  else if (has(attrs, 8) || (has(caps, 19) && !has(caps, 106))) tierCode = 2;
  else if (has(caps, 115)) tierCode = 4;

  let enterpriseTier = 0;
  if (has(attrs, 21)) enterpriseTier = 1;
  else if (has(attrs, 22)) enterpriseTier = 2;

  return { tierCode, enterpriseTier };
}

function parsePolicyMap(b, surface = 1) {
  const byMode = new Map();
  const rawEntries = Array.isArray(b?.[24]?.[1]) ? b[24][1] : [];
  for (const entry of rawEntries) {
    if (!Array.isArray(entry)) continue;
    const header = Array.isArray(entry[0]) ? entry[0] : null;
    const surfaces = Array.isArray(entry[3]) ? entry[3] : null;
    if (!header || !surfaces || surfaces[0] !== surface) continue;
    const mode = Number.isInteger(header[1]) ? header[1] : null;
    if (!mode) continue;
    const variant = typeof header[3] === 'string' ? header[3] : '';
    const options = Array.isArray(entry[1]) ? entry[1] : [];
    const levels = [];
    for (const opt of options) {
      if (Array.isArray(opt) && Number.isInteger(opt[0]) && opt[0] > 0) levels.push(opt[0]);
    }
    if (!variant && !byMode.has(mode)) {
      byMode.set(mode, levels);
    }
  }
  return byMode;
}

function parseCatalog(raw) {
  const out = {};
  let accountTier = { tierCode: 1, enterpriseTier: 0 };
  for (const line of raw.split('\n')) {
    if (!line.startsWith('[')) continue;
    let rows;
    try { rows = JSON.parse(line); } catch { continue; }
    for (const e of Array.isArray(rows) ? rows : []) {
      if (!Array.isArray(e) || e[0] !== 'wrb.fr' || e[1] !== 'otAQ7b' || typeof e[2] !== 'string') continue;
      let b;
      try { b = JSON.parse(e[2]); } catch { continue; }
      accountTier = parseAccountTier(b);
      const chatPolicy = parsePolicyMap(b, 1);
      const taskPolicy = parsePolicyMap(b, 2);
      for (const m of Array.isArray(b?.[15]) ? b[15] : []) {
        const [hex, name, description] = m ?? [];
        if (typeof hex !== 'string' || !/^[0-9a-f]{16}$/.test(hex) || typeof name !== 'string' || !name) continue;
        const mode = Number.isInteger(m[17]) ? m[17] : 1;
        const id = slug(name);
        if (!id || id === 'gemini-') continue;
        const entry = { name: name.trim(), hex, mode };
        const levels = chatPolicy.get(mode) || taskPolicy.get(mode) || [];
        if (levels.length) entry.thinkingLevels = levels;
        if (typeof description === 'string' && description.trim()) {
          entry.description = description.trim().slice(0, 200);
        }
        out[id] = entry;
      }
    }
  }
  return { models: out, accountTier };
}

function parseModels(raw) {
  return parseCatalog(raw).models;
}

module.exports = {
  APP,
  CARBON,
  CARBON_SLOTS,
  EFFORT_TO_LEVEL,
  FAILURE_TEXTS,
  Frames,
  GeminiError,
  KNOWN,
  LEVEL_TO_EFFORT,
  MAX_PROMPT,
  MODELS,
  Session,
  VISITOR,
  clean,
  cookieHeader,
  effortsForModel,
  errorCode,
  failureText,
  innerRequest,
  isCarbonModel,
  mayBeFailure,
  mergeSetCookie,
  modelHeader,
  noModels,
  outcome,
  pageTokens,
  parseAccountTier,
  parseCatalog,
  parseModels,
  resolveThinkingLevel,
  slug,
  userAgent,
};
