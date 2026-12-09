'use strict';

/**
 * Direct WebChannel (`processSession`) client for gemini.google.com, matching
 * Gemini Web's current live streaming transport so 4 Neon / 4 Hydrogen / Auto
 * run in fast normal chat mode (no 13s StreamGenerate Task-mode startup) while
 * supporting native 1M stateful multi-turn via cid + continuation token.
 */

const crypto = require('node:crypto');

const CHANNEL_URL = 'https://geminiweb-pa.clients6.google.com/v1/processSession';
const GEMINI_ORIGIN = 'https://gemini.google.com';
const CHANNEL_COMMITTED = 'response_committed';
const CHANNEL_END_MESSAGE = [null, null, null, [1]];
const CLIENT_FEATURES = [4, 33, 22, 5, 6, 8, 16, 19, 20, 38];
const HOST_TIMEZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
})();

const uuid = () => crypto.randomUUID().toUpperCase();

function appendVarint(out, n) {
  let v = BigInt(n);
  if (v < 0n) v = BigInt.asUintN(64, v);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

function appendTag(out, fieldNumber, wireType) {
  appendVarint(out, (fieldNumber << 3) | wireType);
}

function packedInts(arr) {
  return { __packedInts: arr };
}

/**
 * Encodes a JSPB positional array (1-indexed field numbers) into protobuf wire bytes.
 * Matches Google's x-goog-ext-*-bin header encoding (packedInts() for Go []int,
 * plain Array for nested messages like pageDuration / timing / [buildLabel]).
 */
function encodeJSPB(values) {
  if (!Array.isArray(values)) return Buffer.alloc(0);
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const val = values[i];
    if (val === null || val === undefined) continue;
    const field = i + 1;
    if (typeof val === 'number' && Number.isInteger(val)) {
      appendTag(out, field, 0);
      appendVarint(out, val);
    } else if (typeof val === 'boolean') {
      appendTag(out, field, 0);
      appendVarint(out, val ? 1 : 0);
    } else if (typeof val === 'string') {
      const buf = Buffer.from(val, 'utf8');
      appendTag(out, field, 2);
      appendVarint(out, buf.length);
      for (const b of buf) out.push(b);
    } else if (val && typeof val === 'object' && Array.isArray(val.__packedInts)) {
      const packed = [];
      for (const el of val.__packedInts) appendVarint(packed, el);
      appendTag(out, field, 2);
      appendVarint(out, packed.length);
      for (const b of packed) out.push(b);
    } else if (Array.isArray(val)) {
      const nested = encodeJSPB(val);
      appendTag(out, field, 2);
      appendVarint(out, nested.length);
      for (const b of nested) out.push(b);
    }
  }
  return Buffer.from(out);
}

function jspbField(container, index) {
  if (!Array.isArray(container) || !container.length) return undefined;
  if (index >= 0 && index < container.length) {
    const v = container[index];
    if (v !== null && v !== undefined && (typeof v !== 'object' || Array.isArray(v))) {
      return v;
    }
  }
  const tail = container[container.length - 1];
  if (tail && typeof tail === 'object' && !Array.isArray(tail)) {
    const v = tail[String(index + 1)];
    if (v !== null && v !== undefined) return v;
  }
  return undefined;
}

function jspbString(container, index) {
  const v = jspbField(container, index);
  return typeof v === 'string' ? v : '';
}

function canUseProcessSession(cookies) {
  if (!cookies || typeof cookies !== 'object') return false;
  return Boolean(cookies.SAPISID || cookies['__Secure-1PAPISID'] || cookies['__Secure-3PAPISID']);
}

function sapisidHash(cookies, nowMs = Date.now()) {
  const stamp = String(Math.floor(nowMs / 1000));
  const mk = (cookieName) => {
    const val = cookies[cookieName];
    if (!val) return null;
    const digest = crypto.createHash('sha1').update(`${stamp} ${val} ${GEMINI_ORIGIN}`).digest('hex');
    return `${stamp}_${digest}`;
  };
  const parts = [];
  const h0 = mk('SAPISID');
  const h1 = mk('__Secure-1PAPISID');
  const h3 = mk('__Secure-3PAPISID');
  if (h0) parts.push(`SAPISIDHASH ${h0}`);
  if (h1) parts.push(`SAPISID1PHASH ${h1}`);
  if (h3) parts.push(`SAPISID3PHASH ${h3}`);
  return parts.join(' ');
}

function channelZX() {
  const limit = 0x7fffffff;
  const a = Math.floor(Math.random() * limit);
  const b = Math.abs((Math.floor(Math.random() * limit) ^ (Date.now() & 0x7fffffff)) | 0);
  return a.toString(36) + b.toString(36);
}

function channelEscape(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function pageDuration(ms) {
  const secs = Math.trunc(ms / 1000);
  const nanos = Math.trunc((ms - secs * 1000) * 1e6);
  const out = [secs === 0 ? null : secs, nanos === 0 ? null : nanos];
  while (out.length && out[out.length - 1] === null) out.pop();
  return out;
}

function buildChannelModelHeaderBytes(model = {}, { bl = '', tier = null, chatMode = 0, clientId = uuid(), thinkingLevel = 1 } = {}) {
  const tierCode = (tier && Number.isInteger(tier.tierCode) && tier.tierCode > 0) ? tier.tierCode : 1;
  const enterpriseTier = (tier && Number.isInteger(tier.enterpriseTier)) ? tier.enterpriseTier : 0;
  let tierSlot = null;
  let enterpriseSlot = null;
  if (enterpriseTier !== 0 && tierCode !== 3 && tierCode !== 6) {
    enterpriseSlot = enterpriseTier;
  } else {
    tierSlot = tierCode;
  }
  const timing = [pageDuration(1500), pageDuration(Date.now()), HOST_TIMEZONE];
  const arr = [
    1, null, null, null, model.hex || null, null, 'en', chatMode,
    packedInts(CLIENT_FEATURES), null, null, tierSlot, enterpriseSlot, null,
    model.mode ?? 1, thinkingLevel > 0 ? thinkingLevel : null, clientId,
    bl ? [bl] : null, null, timing,
  ];
  while (arr.length < 27) arr.push(null);
  if (typeof model.variant === 'string' && model.variant) arr[24] = model.variant;
  arr.push(HOST_TIMEZONE);
  return encodeJSPB(arr);
}

function buildChannelHeaders({ cookies, authUser, apiKey, serverToken, modelHeaderBytes, requestId }) {
  const lines = [];
  if (cookies) {
    const auth = sapisidHash(cookies);
    if (auth) lines.push(`Authorization:${auth}`);
    lines.push(`X-Goog-AuthUser:${Number.isInteger(authUser) ? authUser : 0}`);
  }
  lines.push(
    `X-Goog-Api-Key:${apiKey}`,
    `X-Server-Token:${serverToken}`,
    `x-goog-ext-525001261-bin:${modelHeaderBytes.toString('base64')}`,
    `x-goog-ext-73010989-bin:${encodeJSPB([0]).toString('base64')}`,
    `x-goog-ext-525005358-bin:${encodeJSPB([requestId, 1]).toString('base64')}`,
    `x-goog-ext-73010990-bin:${encodeJSPB([0, 0, 0]).toString('base64')}`,
    'X-WebChannel-Content-Type:application/json+protobuf',
  );
  return lines.join('\r\n') + '\r\n';
}

function buildChannelInner(model = {}, conversation = null, { requestId, contextId, thinkingLevel = 1, isCarbon = false, forceTask = false }) {
  const useTask = Boolean(isCarbon || forceTask);
  const inner = new Array(99).fill(null);
  const stateful = Boolean(conversation && conversation.stateful);
  const turns = conversation && Number.isInteger(conversation.turns) && conversation.turns >= 0 ? conversation.turns : 0;
  inner[0] = ['', 0, null, null, null, null, 0];
  inner[1] = ['en'];
  inner[4] = contextId;
  inner[6] = [0];
  inner[7] = 1;
  inner[10] = 1;
  inner[11] = 0;
  inner[17] = [[turns]];
  inner[18] = 0;
  inner[27] = 1;
  inner[30] = [4, 27, 28, 16, 19, 12];
  inner[41] = [2];
  inner[45] = stateful ? null : 1;
  inner[49] = useTask ? 40 : 0;
  if (useTask) inner[83] = 1;
  inner[53] = 0;
  inner[59] = requestId;
  inner[61] = [];
  inner[68] = useTask ? 2 : 1;
  if (conversation && typeof conversation.cid === 'string' && conversation.cid) {
    const token = stateful && typeof conversation.token === 'string' ? conversation.token : '';
    inner[71] = [conversation.cid, null, null, null, null, null, null, token];
  }
  if (model.hex) {
    inner[79] = model.mode ?? 1;
    if (thinkingLevel > 0) inner[80] = thinkingLevel;
  }
  inner[91] = useTask ? 1 : 0;
  inner[96] = 1;
  inner[98] = 1;
  return inner;
}

/**
 * Incremental parser for WebChannel `<length>\n<jsonArray>` framing.
 * Extracts complete JSON arrays immediately as bytes arrive without waiting for EOF.
 */
class WebChannelParser {
  constructor() {
    this.buf = '';
  }

  push(chunk) {
    this.buf += chunk;
    const out = [];
    while (true) {
      // Skip whitespace and leading length digits.
      let pos = 0;
      while (pos < this.buf.length && /[\s0-9]/.test(this.buf[pos])) pos++;
      if (pos >= this.buf.length) {
        this.buf = '';
        break;
      }
      if (this.buf[pos] !== '[') {
        // Unexpected prefix; advance one line.
        const nl = this.buf.indexOf('\n', pos);
        if (nl < 0) break;
        this.buf = this.buf.slice(nl + 1);
        continue;
      }
      const end = findJsonEnd(this.buf, pos);
      if (end < 0) {
        if (pos > 0) this.buf = this.buf.slice(pos);
        break;
      }
      const raw = this.buf.slice(pos, end);
      this.buf = this.buf.slice(end);
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) out.push(parsed);
      } catch { /* ignore malformed frame */ }
    }
    return out;
  }
}

function findJsonEnd(s, start) {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === '}') {
      if (--depth === 0) return i + 1;
    }
  }
  return -1;
}

function extractBardStatus(status) {
  if (!Array.isArray(status)) return null;
  const inner = status[0]?.[0];
  if (!Array.isArray(inner)) return null;
  const bardCode = inner[2]?.[0]?.[1]?.[0];
  if (Number.isInteger(bardCode)) return { bardCode };
  const rpcCode = inner[0];
  const message = typeof inner[1] === 'string' ? inner[1] : '';
  return { rpcCode: Number.isInteger(rpcCode) ? rpcCode : null, message };
}

function applyRootPayload(state, root, { clean }) {
  let changed = false;
  state.frames++;
  const ids = Array.isArray(root?.[1]) ? root[1] : null;
  if (ids) {
    if (typeof ids[0] === 'string' && ids[0]) state.cid = ids[0];
    if (typeof ids[1] === 'string' && ids[1]) state.rid = ids[1];
  }
  const tok = jspbString(root, 25);
  if (tok && tok !== CHANNEL_COMMITTED) state.token = tok;
  const modelName = jspbString(root, 42);
  if (modelName) state.model = modelName;

  const candidates = Array.isArray(root?.[4]) ? root[4] : null;
  const c = candidates && Array.isArray(candidates[0]) ? candidates[0] : null;
  if (c) {
    if (typeof c[0] === 'string' && c[0]) state.rcid = c[0];
    const t = c[1]?.[0];
    if (typeof t === 'string') {
      state.content = true;
      const ct = clean(t);
      if (ct.length >= state.text.length && ct !== state.text) {
        state.text = ct;
        changed = true;
      }
    }
    const th = jspbField(c, 37)?.[0]?.[0];
    if (typeof th === 'string' && th.length > state.reasoning.length) {
      state.reasoning = th;
      changed = true;
    }
  }
  return { changed, committed: tok === CHANNEL_COMMITTED, hasToken: Boolean(tok && tok !== CHANNEL_COMMITTED) };
}

async function askViaProcessSession({
  session,
  prompt,
  model = {},
  conversation = null,
  tokens,
  signal,
  onUpdate,
  onActivity,
  clean,
  mayBeFailure,
  outcome,
  resolveThinkingLevel,
  isCarbonModel,
  GeminiError,
  forceTask = false,
}) {
  const requestId = uuid();
  const contextId = crypto.randomBytes(16).toString('hex');
  const thinkingLevel = resolveThinkingLevel(model);
  const stateful = Boolean(conversation && conversation.stateful);
  const isCarbon = isCarbonModel(model);

  const modelHeaderBytes = buildChannelModelHeaderBytes(model, {
    bl: tokens.bl,
    tier: session.accountTier,
    chatMode: stateful ? 0 : 1,
    clientId: session.clientId,
    thinkingLevel,
  });
  const httpHeaders = buildChannelHeaders({
    cookies: session.cookies,
    authUser: session.authUser,
    apiKey: tokens.apiKey,
    serverToken: tokens.serverToken,
    modelHeaderBytes,
    requestId,
  });

  const channelReq = async (method, query, body = null, { beacon = false, reqSignal = signal } = {}) => {
    const h = session.headers({
      accept: '*/*',
      'accept-encoding': 'identity',
      origin: GEMINI_ORIGIN,
      referer: `${GEMINI_ORIGIN}/`,
      ...(beacon
        ? { 'content-type': 'text/plain;charset=UTF-8' }
        : method === 'POST'
          ? { 'content-type': 'application/x-www-form-urlencoded' }
          : {}),
    });
    const res = await session.fetch(`${CHANNEL_URL}?${query}`, {
      method,
      headers: h,
      ...(body !== null ? { body } : {}),
      signal: reqSignal,
    });
    session.took(res);
    return res;
  };

  // 1. Handshake to establish WebChannel session (gsessionid + SID).
  let rid = Math.floor(Math.random() * 100000);
  const openQuery =
    `VER=8&RID=${rid}&CVER=22&X-HTTP-Session-Id=gsessionid` +
    `&%24httpHeaders=${channelEscape(httpHeaders)}&zx=${channelZX()}&t=1`;
  const openRes = await channelReq('POST', openQuery, 'count=0');
  if (!openRes.ok) {
    const errBody = await openRes.text().catch(() => '');
    const err = new GeminiError(`processSession 握手回复 HTTP ${openRes.status}: ${errBody.slice(0, 120)}`, {
      code: openRes.status === 401 || openRes.status === 403 ? 'channel_auth' : 'channel_open_failed',
      status: openRes.status,
    });
    throw err;
  }
  const openBody = await openRes.text();
  const sidMatch = openBody.match(/\["c","([^"]+)"/);
  const gsessionid = openRes.headers.get('x-http-session-id') || '';
  if (!sidMatch || !gsessionid) {
    throw new GeminiError('processSession 握手未返回会话 ID', { code: 'channel_open_failed', status: 502 });
  }
  const sid = sidMatch[1];
  rid += 1;
  let ofs = 0;
  let aid = 0;
  let ended = false;

  const sendMessages = async (messages, reqSignal = signal) => {
    const parts = [`count=${messages.length}`, `ofs=${ofs}`];
    for (let i = 0; i < messages.length; i++) {
      parts.push(`req${i}___data__=${channelEscape(JSON.stringify(messages[i]))}`);
    }
    const q =
      `VER=8&gsessionid=${channelEscape(gsessionid)}&SID=${channelEscape(sid)}` +
      `&RID=${rid}&AID=${aid}&zx=${channelZX()}&t=1`;
    rid += 1;
    ofs += messages.length;
    const res = await channelReq('POST', q, parts.join('&'), { reqSignal });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new GeminiError(`processSession 上行回复 HTTP ${res.status}: ${txt.slice(0, 120)}`, {
        code: 'channel_send_failed',
        status: res.status,
      });
    }
    await res.text().catch(() => '');
  };

  const sendEnd = async () => {
    if (ended) return;
    ended = true;
    await sendMessages([CHANNEL_END_MESSAGE], AbortSignal.timeout(8_000)).catch(() => {});
  };

  const terminate = () => {
    const q =
      `VER=8&gsessionid=${channelEscape(gsessionid)}&SID=${channelEscape(sid)}` +
      `&RID=${rid}&TYPE=terminate&zx=${channelZX()}`;
    rid += 1;
    channelReq('POST', q, '', { beacon: true, reqSignal: AbortSignal.timeout(5_000) })
      .then((r) => r.text().catch(() => ''))
      .catch(() => {});
  };

  // 2. Build config + prompt messages and start downlink poll concurrently with uplink send.
  const inner = buildChannelInner(model, conversation, { requestId, contextId, thinkingLevel, isCarbon, forceTask });
  const msg1 = [[[1, model.hex || '', 'en', requestId], 0, null, null, null, null, null, [null, null, null, null, [inner, null, null, 1]]]];
  const msg2 = [null, [1, null, null, null, null, null, null, null, [prompt]]];

  const pollAbort = new AbortController();
  const onParentAbort = () => pollAbort.abort(signal.reason || new Error('Aborted'));
  if (signal) {
    if (signal.aborted) {
      terminate();
      throw signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let sendErr = null;
  const sendPromise = sendMessages([msg1, msg2], pollAbort.signal).catch((e) => {
    sendErr = e;
    pollAbort.abort(e);
  });

  const state = {
    text: '',
    reasoning: '',
    model: '',
    cid: '',
    rid: '',
    rcid: '',
    token: '',
    frames: 0,
    content: false,
    refusal: null,
    error: null,
    done: false,
  };
  let shown = { text: '', reasoning: '' };
  const emitUpdate = () => {
    const text = mayBeFailure(state.text) ? '' : state.text;
    if (text === shown.text && state.reasoning === shown.reasoning) return;
    shown = { text, reasoning: state.reasoning };
    if (onUpdate) onUpdate(shown);
  };

  try {
    let finished = false;
    while (!finished) {
      const q =
        `gsessionid=${channelEscape(gsessionid)}&VER=8&RID=rpc&SID=${channelEscape(sid)}` +
        `&AID=${aid}&CI=0&TYPE=xmlhttp&zx=${channelZX()}&t=1`;
      const pollRes = await channelReq('GET', q, null, { reqSignal: pollAbort.signal });
      if (!pollRes.ok) {
        const txt = await pollRes.text().catch(() => '');
        throw new GeminiError(`processSession 下行回复 HTTP ${pollRes.status}: ${txt.slice(0, 120)}`, {
          code: 'channel_poll_failed',
          status: pollRes.status,
        });
      }
      const parser = new WebChannelParser();
      const dec = new TextDecoder();
      for await (const chunk of pollRes.body) {
        if (onActivity) onActivity();
        const batches = parser.push(dec.decode(chunk, { stream: true }));
        for (const items of batches) {
          for (const item of items) {
            if (!Array.isArray(item) || item.length < 2) continue;
            const idNum = Number(item[0]);
            if (Number.isInteger(idNum) && idNum > aid) aid = idNum;
            const content = item[1];
            if (content && typeof content === 'object' && !Array.isArray(content)) {
              const sm = content.__sm__;
              if (sm && sm.status) {
                const st = extractBardStatus(sm.status);
                if (st && st.bardCode != null) {
                  state.error = st.bardCode;
                  finished = true;
                  break;
                }
                if (st && st.rpcCode === 16) {
                  throw new GeminiError(
                    'Google 账号登录已失效，请在「设置 → 模型供应商 → Gemini 网页版」重新登录。',
                    { code: 'gemini_signed_out', status: 401, signIn: true },
                  );
                }
                if (st && st.rpcCode != null) {
                  state.refusal = st.message || st.rpcCode;
                  finished = true;
                  break;
                }
              }
              continue;
            }
            if (!Array.isArray(content)) continue;
            if (content[0] === 'noop') continue;
            if (content[0] === 'close') {
              finished = true;
              break;
            }
            const message = Array.isArray(content[0]) ? content[0] : null;
            if (!message) continue;
            if (message.length === 4 && message[1] === null && Array.isArray(message[3])) {
              state.done = true;
              finished = true;
              break;
            }
            const list = Array.isArray(message[1]?.[6]) ? message[1][6] : [];
            for (const entry of list) {
              const root = Array.isArray(entry?.[3]?.[3]) ? entry[3][3] : null;
              if (!root) continue;
              // Skip heartbeat frames [{"37":[n]}]
              if (root.length === 1 && root[0] && typeof root[0] === 'object' && !Array.isArray(root[0]) && root[0]['37']) {
                continue;
              }
              const res = applyRootPayload(state, root, { clean });
              if (res.changed) emitUpdate();
              if (res.committed) {
                void sendEnd();
              } else if (res.hasToken) {
                state.done = true;
                finished = true;
                break;
              }
            }
            if (finished) break;
          }
          if (finished) break;
        }
        if (finished) break;
      }
      if (finished) {
        try { pollRes.body.destroy?.(); } catch { /* ignore */ }
      }
    }
    await sendPromise;
    if (sendErr) throw sendErr;
    const out = outcome(state);
    out.token = state.token || '';
    return out;
  } finally {
    if (signal) signal.removeEventListener('abort', onParentAbort);
    void sendEnd().finally(() => terminate());
  }
}

module.exports = {
  CHANNEL_URL,
  WebChannelParser,
  askViaProcessSession,
  buildChannelInner,
  buildChannelModelHeaderBytes,
  canUseProcessSession,
  encodeJSPB,
  jspbField,
  jspbString,
  packedInts,
  sapisidHash,
};
