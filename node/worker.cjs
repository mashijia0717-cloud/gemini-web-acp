'use strict';

/**
 * Main JSON-RPC 2.0 stdio worker for the Gemini Web ACP plugin.
 *
 * Cindy Host calls (engine accounts, plugin-harnesses.md §4.6.4.2):
 *   - accountStatus({ harnessId, accountDir? })
 *   - accountLogin({ harnessId, accountDir?, methodId, secret? })
 *   - accountLoginCancel({ harnessId, accountDir? })
 *
 * Plugin logic/settings calls:
 *   - detect({ locale?, refreshModels? })
 *   - signIn({ methodId, secret? })
 *   - signOut()
 *   - cancelLogin()
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const {
  KNOWN,
  MODELS,
  Session,
  VISITOR,
} = require('./lib/gemini.cjs');
const {
  findBrowser,
  parseCookieInput,
  renew,
  signIn,
  signInFailure,
} = require('./lib/browser.cjs');
const {
  accountDirProblem,
  chromeProfileDir,
  defaultRootDir,
  deleteAccount,
  fingerprintOf,
  inferPlan,
  modelsMapToHarnessList,
  readAccount,
  readCachedModels,
  readJsonSafe,
  writeAccount,
  writeCachedModels,
  writeJsonAtomic,
} = require('./lib/account-store.cjs');

const HARNESS_ID = 'gemini-web';
const PLUGIN_VERSION = '0.1.2';
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const PROGRESS_INTERVAL_MS = 10_000;
const ACCOUNT_STATUS_DEADLINE_MS = 18_000;
const MODELS_CACHE_TTL_MS = 30 * 60_000;
const ACCOUNT_STATUS_CACHE_TTL_MS = 30 * 60_000;
const MESSAGE_MAX = 200;

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function replyError(id, code, message) {
  reply({ jsonrpc: '2.0', id, error: { code, message } });
}

function notify(method, params = {}) {
  reply({ jsonrpc: '2.0', method, params });
}

function cleanMessage(text) {
  if (typeof text !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!flat) return undefined;
  return flat.length > MESSAGE_MAX ? flat.slice(0, MESSAGE_MAX - 1) + '…' : flat;
}

function targetAccountOf(params, harnessRequired) {
  const harnessId = params && params.harnessId;
  if (harnessRequired ? harnessId !== HARNESS_ID : harnessId !== undefined && harnessId !== HARNESS_ID) return null;
  const accountDir = params && params.accountDir !== undefined ? params.accountDir : undefined;
  if (accountDir === undefined) return { key: '' };
  if (accountDirProblem(accountDir)) return null;
  return { key: accountDir, accountDir };
}

/** Shared non-secret catalog union across signed-in accounts so the model picker sees all live models. */
function unionCatalogPath() {
  return path.join(path.dirname(defaultRootDir()), 'catalog-union.json');
}

function readUnionCatalog() {
  const raw = readJsonSafe(unionCatalogPath());
  return raw && typeof raw === 'object' && raw.models && typeof raw.models === 'object' ? raw.models : {};
}

function mergeIntoUnionCatalog(modelsMap) {
  if (!modelsMap || typeof modelsMap !== 'object' || !Object.keys(modelsMap).length) return false;
  try {
    const prev = readUnionCatalog();
    const merged = { ...prev, ...modelsMap };
    const changed = JSON.stringify(prev) !== JSON.stringify(merged);
    if (changed) {
      writeJsonAtomic(unionCatalogPath(), { updatedAt: Date.now(), models: merged }, 0o600);
    }
    return changed;
  } catch {
    return false;
  }
}

function buildSessionForAccount(account, accountDir) {
  if (!account || account.mode === 'visitor') return new Session({ cookies: null });
  const profileDir = account.hasProfile ? chromeProfileDir(accountDir) : null;
  const session = new Session({
    cookies: account.cookies,
    authUser: account.authUser,
    renew: profileDir ? () => renew(profileDir, { before: session.cookies || {} }) : null,
    onCookies: (freshCookies) => {
      try {
        writeAccount(accountDir, { ...account, cookies: freshCookies });
      } catch { /* best effort */ }
    },
  });
  return session;
}

async function fetchOrReadModels(account, accountDir, { force = false, signal } = {}) {
  if (!account) return null;
  if (account.mode === 'visitor') return { ...VISITOR };
  const cached = readCachedModels(accountDir);
  if (
    !force &&
    cached &&
    cached.models &&
    Object.keys(cached.models).length &&
    cached.accountTier &&
    Date.now() - cached.updatedAt < MODELS_CACHE_TTL_MS
  ) {
    return cached.models;
  }
  const session = buildSessionForAccount(account, accountDir);
  try {
    const live = await session.catalog({ signal: signal || AbortSignal.timeout(15_000) });
    writeCachedModels(accountDir, live.models, live.accountTier);
    if (mergeIntoUnionCatalog(live.models)) notify('account-ready', { refreshed: true });
    return live.models;
  } catch (err) {
    if (err && err.signIn) throw err;
    if (cached && cached.models && Object.keys(cached.models).length) return cached.models;
    return { ...KNOWN };
  }
}

async function verifyCookiesLive(cookies, authUser) {
  const s = new Session({ cookies, authUser });
  const t = await s.page(AbortSignal.timeout(15_000));
  return t && t.at && t.bl ? { tokens: t, session: s } : null;
}

// Active browser login state (at most one at a time).
let activeLogin = null;

async function runAccountLogin(accountDir, methodId, secret) {
  const key = accountDir || '';
  if (methodId === 'visitor') {
    writeAccount(accountDir, { mode: 'visitor' });
    writeCachedModels(accountDir, VISITOR);
    notify('account-ready', { mode: 'visitor' });
    return { ok: true };
  }

  if (methodId === 'google-cookie') {
    const parsed = parseCookieInput(secret);
    if (!parsed || !parsed['__Secure-1PSID']) {
      return {
        ok: false,
        error: 'invalid-secret',
        message: cleanMessage('Cookie 中未找到 __Secure-1PSID，请粘贴完整的 google.com Cookie 或 JSON。'),
      };
    }
    let authUser = null;
    if (parsed.authuser !== undefined) {
      const n = Number.parseInt(parsed.authuser, 10);
      if (Number.isInteger(n) && n >= 0 && n <= 20) authUser = n;
      delete parsed.authuser;
    }
    let verified;
    try {
      verified = await verifyCookiesLive(parsed, authUser);
    } catch (err) {
      return {
        ok: false,
        error: 'failed',
        message: cleanMessage(String((err && err.message) || err)),
      };
    }
    if (!verified) {
      return {
        ok: false,
        error: 'invalid-secret',
        message: cleanMessage('Google 未将该 Cookie 识别为已登录状态，请确认 Cookie 未过期且代理出口一致。'),
      };
    }
    const email = verified.tokens.email || undefined;
    const saved = writeAccount(accountDir, {
      mode: 'google',
      cookies: verified.session.cookies || parsed,
      ...(email ? { email } : {}),
      authUser,
      hasProfile: false,
    });
    try {
      const live = await verified.session.catalog({ signal: AbortSignal.timeout(15_000) });
      writeCachedModels(accountDir, live.models, live.accountTier);
      mergeIntoUnionCatalog(live.models);
    } catch { /* fallback to KNOWN until next refresh */ }
    notify('account-ready', { mode: 'google', ...(saved.email ? { email: saved.email } : {}) });
    return { ok: true };
  }

  if (methodId === 'google-browser') {
    if (activeLogin) return { ok: false, error: 'busy', message: 'Another sign-in is already in progress.' };
    if (!findBrowser()) {
      return {
        ok: false,
        error: 'failed',
        message: cleanMessage('未找到 Chrome、Chromium、Edge 或 Brave 浏览器，请先安装或改用「粘贴 Gemini Cookie」登录。'),
      };
    }
    const abort = new AbortController();
    activeLogin = { key, abort };
    const progressTimer = setInterval(() => {
      notify('progress', { stage: 'waiting-for-browser' });
    }, PROGRESS_INTERVAL_MS);

    try {
      notify('progress', { stage: 'opening-browser' });
      const profileDir = chromeProfileDir(accountDir);
      const r = await signIn(profileDir, {
        timeout: LOGIN_TIMEOUT_MS,
        signal: abort.signal,
        ready: async (cookies) => {
          const v = await verifyCookiesLive(cookies, null);
          return v ? v.tokens : null;
        },
      });
      if (abort.signal.aborted || r?.state === 'cancelled') {
        return { ok: false, error: 'cancelled' };
      }
      if (!r || !r.cookies) {
        const isTimeout = r && r.state === 'none' && !r.closed;
        return {
          ok: false,
          error: isTimeout ? 'timeout' : 'failed',
          message: cleanMessage(signInFailure(r)),
        };
      }
      const email = r.ready && r.ready.email ? r.ready.email : undefined;
      const saved = writeAccount(accountDir, {
        mode: 'google',
        cookies: r.cookies,
        ...(email ? { email } : {}),
        authUser: null,
        hasProfile: true,
      });
      try {
        const session = buildSessionForAccount(saved, accountDir);
        const live = await session.catalog({ signal: AbortSignal.timeout(15_000) });
        writeCachedModels(accountDir, live.models, live.accountTier);
        mergeIntoUnionCatalog(live.models);
      } catch { /* best effort */ }
      notify('account-ready', { mode: 'google', ...(saved.email ? { email: saved.email } : {}) });
      return { ok: true };
    } catch (err) {
      if (abort.signal.aborted) return { ok: false, error: 'cancelled' };
      return { ok: false, error: 'failed', message: cleanMessage(String((err && err.message) || err)) };
    } finally {
      clearInterval(progressTimer);
      if (activeLogin && activeLogin.abort === abort) activeLogin = null;
    }
  }

  return { ok: false, error: 'unsupported', message: `Unknown login method: ${methodId}` };
}

async function readAccountStatus(accountDir, { force = false } = {}) {
  const account = readAccount(accountDir);
  if (!account) return { state: 'signed-out' };
  if (account.mode === 'visitor') {
    return {
      state: 'signed-in',
      identity: { name: 'Visitor (No Sign-In)', detail: 'gemini.google.com' },
      plan: 'Visitor',
      fingerprint: fingerprintOf(account),
      models: Object.keys(VISITOR),
    };
  }

  // Persistent 30-minute status cache so Cindy's periodic background account polls
  // return immediately without hitting gemini.google.com/app hundreds of times/day.
  const cached = readCachedModels(accountDir);
  if (
    !force &&
    cached &&
    cached.models &&
    Object.keys(cached.models).length &&
    cached.accountTier &&
    typeof cached.updatedAt === 'number' &&
    Date.now() - cached.updatedAt < ACCOUNT_STATUS_CACHE_TTL_MS
  ) {
    return {
      state: 'signed-in',
      identity: account.email ? { email: account.email } : { detail: 'Google Account' },
      plan: inferPlan(account, cached.models),
      fingerprint: fingerprintOf(account),
      models: Object.keys(cached.models),
    };
  }

  const session = buildSessionForAccount(account, accountDir);
  let tokens;
  try {
    tokens = await session.tokens({ signal: AbortSignal.timeout(ACCOUNT_STATUS_DEADLINE_MS - 3000) });
  } catch (err) {
    if (err && err.signIn) return { state: 'signed-out' };
    // Network hiccup: preserve last known signed-in state from cache if present.
    const cachedModels = cached && cached.models ? Object.keys(cached.models) : Object.keys(KNOWN);
    return {
      state: 'signed-in',
      identity: account.email ? { email: account.email } : { detail: 'Google Account' },
      plan: inferPlan(account, cached && cached.models),
      fingerprint: fingerprintOf(account),
      models: cachedModels,
    };
  }

  const email = tokens.email || account.email;
  if (email && email !== account.email) {
    try { writeAccount(accountDir, { ...account, email }); } catch { /* ignore */ }
  }

  let modelsMap;
  try {
    modelsMap = await fetchOrReadModels({ ...account, email }, accountDir, { force: true });
  } catch (err) {
    if (err && err.signIn) return { state: 'signed-out' };
    modelsMap = (cached && cached.models) || KNOWN;
  }

  return {
    state: 'signed-in',
    identity: email ? { email } : { detail: 'Google Account' },
    plan: inferPlan(account, modelsMap),
    fingerprint: fingerprintOf({ ...account, email }),
    models: Object.keys(modelsMap || KNOWN),
  };
}

async function runDetect({ refreshModels = false } = {}) {
  const browserPath = findBrowser();
  const account = readAccount(undefined);
  let accountInfo = { state: 'signed-out', mode: 'none' };
  let activeModelsMap = null;
  let modelsSource = 'default';
  let error = null;

  if (account && account.mode === 'visitor') {
    accountInfo = { state: 'signed-in', mode: 'visitor', plan: 'Visitor' };
    activeModelsMap = { ...VISITOR };
    modelsSource = 'visitor';
  } else if (account && account.mode === 'google') {
    try {
      activeModelsMap = await fetchOrReadModels(account, undefined, { force: Boolean(refreshModels) });
      modelsSource = 'live';
      accountInfo = {
        state: 'signed-in',
        mode: 'google',
        ...(account.email ? { email: account.email } : {}),
        plan: inferPlan(account, activeModelsMap),
      };
    } catch (err) {
      if (err && err.signIn) {
        accountInfo = { state: 'signed-out', mode: 'expired', ...(account.email ? { email: account.email } : {}) };
        error = cleanMessage(err.message);
      } else {
        const cached = readCachedModels(undefined);
        activeModelsMap = (cached && cached.models) || { ...KNOWN };
        modelsSource = cached && cached.models ? 'cached' : 'known';
        accountInfo = {
          state: 'signed-in',
          mode: 'google',
          ...(account.email ? { email: account.email } : {}),
          plan: inferPlan(account, activeModelsMap),
        };
        error = cleanMessage(String((err && err.message) || err));
      }
    }
  }

  // Merge union catalog from any Cindy-added engine accounts so all discovered models appear in picker.
  const union = readUnionCatalog();
  const publishedMap = activeModelsMap
    ? { ...union, ...activeModelsMap }
    : (Object.keys(union).length ? union : { ...KNOWN });

  // Order models: put Auto first, then remaining models (keep Carbon/Neon prominent).
  const entries = Object.entries(publishedMap);
  const score = ([id, m]) => {
    if (/carbon/i.test(id) || /carbon/i.test(m?.name || '') || m?.mode === 8) return 0;
    if (/neon/i.test(id) || /neon/i.test(m?.name || '')) return 1;
    if (/pro/i.test(id) || /pro/i.test(m?.name || '')) return 2;
    if (id === 'gemini-auto') return 3;
    return 4;
  };
  entries.sort((a, b) => score(a) - score(b));
  const orderedMap = Object.fromEntries(entries);
  const models = modelsMapToHarnessList(orderedMap);

  return {
    available: true,
    version: PLUGIN_VERSION,
    browserFound: Boolean(browserPath),
    browserName: browserPath ? path.basename(browserPath) : null,
    account: accountInfo,
    models,
    modelsSource,
    modes: ['default', 'acceptEdits', 'auto', 'plan'],
    defaultMode: 'default',
    ...(error ? { error } : {}),
  };
}

const handlers = {
  async accountStatus(params) {
    const target = targetAccountOf(params, true);
    if (!target) return null;
    return await readAccountStatus(target.accountDir);
  },

  async accountLogin(params) {
    const target = targetAccountOf(params, true);
    if (!target) return { ok: false, error: 'failed', message: 'Invalid harnessId or accountDir' };
    const methodId = typeof params.methodId === 'string' ? params.methodId : '';
    const secret = typeof params.secret === 'string' ? params.secret : undefined;
    return await runAccountLogin(target.accountDir, methodId, secret);
  },

  async accountLoginCancel(params) {
    const target = targetAccountOf(params, true);
    if (!target) return { ok: true };
    if (activeLogin && activeLogin.key === target.key) {
      activeLogin.abort.abort(new Error('Cancelled'));
    }
    return { ok: true };
  },

  async detect(params) {
    return await runDetect(params || {});
  },

  async signIn(params) {
    const methodId = params && typeof params.methodId === 'string' ? params.methodId : 'google-browser';
    const secret = params && typeof params.secret === 'string' ? params.secret : undefined;
    const result = await runAccountLogin(undefined, methodId, secret);
    const detection = await runDetect({ refreshModels: result.ok });
    return { result, detection };
  },

  async cancelLogin() {
    if (activeLogin && activeLogin.key === '') {
      activeLogin.abort.abort(new Error('Cancelled'));
    }
    return { ok: true };
  },

  async signOut() {
    deleteAccount(undefined);
    const detection = await runDetect({ refreshModels: false });
    return { ok: true, detection };
  },
};

function start() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try { req = JSON.parse(trimmed); } catch { return; }
    if (!req || typeof req !== 'object' || typeof req.method !== 'string') return;
    const fn = handlers[req.method];
    if (!fn) {
      if (req.id !== undefined) replyError(req.id, -32601, `Method not found: ${req.method}`);
      return;
    }
    try {
      const result = await fn(req.params || {});
      if (req.id !== undefined) reply({ jsonrpc: '2.0', id: req.id, result });
    } catch (err) {
      if (req.id !== undefined) {
        replyError(req.id, -32603, cleanMessage(String((err && err.message) || err)) || 'Internal error');
      }
    }
  });
  rl.on('close', () => {
    process.exit(0);
  });
}

if (process.env.GEMINI_WEB_ACP_TEST !== '1') {
  start();
}

module.exports = {
  handlers,
  runDetect,
  runAccountLogin,
  readAccountStatus,
};
