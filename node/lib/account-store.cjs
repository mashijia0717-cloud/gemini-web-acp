'use strict';

/**
 * Per-account isolated storage for Gemini Web credentials, browser profile,
 * cached live model catalog, and persisted ACP session transcripts.
 *
 * When Cindy passes `accountDir` (or `--cindy-account-dir <abs>`), all reads and
 * writes stay strictly inside that directory and NEVER fall back to the default
 * account directory.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ACCOUNT_FILE = 'account.json';
const MODELS_FILE = 'models.json';
const PROFILE_DIR = 'chrome-profile';
const SESSIONS_DIR = 'sessions';

function defaultRootDir(env = process.env, platform = process.platform) {
  if (env.CINDY_GEMINI_WEB_HOME) return env.CINDY_GEMINI_WEB_HOME;
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || env.APPDATA || os.tmpdir(), 'cindy-gemini-web-acp', 'default');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir() || os.tmpdir(), '.config'), 'cindy-gemini-web-acp', 'default');
}

function accountDirProblem(accountDir) {
  if (typeof accountDir !== 'string' || !accountDir.trim()) return 'empty accountDir';
  if (!path.isAbsolute(accountDir)) return 'accountDir must be absolute';
  if (/[\u0000-\u001f\u007f]/.test(accountDir)) return 'accountDir contains control characters';
  return null;
}

function resolveAccountBaseDir(accountDir) {
  if (accountDir !== undefined && accountDir !== null) {
    const err = accountDirProblem(accountDir);
    if (err) throw new Error(`Invalid accountDir: ${err}`);
    return path.resolve(accountDir);
  }
  return defaultRootDir();
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* ignore on Windows */ }
  return dir;
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  try { fs.chmodSync(tmp, mode); } catch { /* ignore */ }
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, maxBytes = 2 * 1024 * 1024) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readAccount(accountDir) {
  const base = resolveAccountBaseDir(accountDir);
  const raw = readJsonSafe(path.join(base, ACCOUNT_FILE));
  if (!raw || typeof raw !== 'object') return null;
  if (raw.mode === 'visitor') {
    return {
      mode: 'visitor',
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    };
  }
  if (raw.mode === 'google' && raw.cookies && typeof raw.cookies === 'object') {
    return {
      mode: 'google',
      cookies: raw.cookies,
      email: typeof raw.email === 'string' && raw.email ? raw.email : undefined,
      authUser: Number.isInteger(raw.authUser) ? raw.authUser : null,
      hasProfile: Boolean(raw.hasProfile),
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    };
  }
  return null;
}

function writeAccount(accountDir, record) {
  const base = resolveAccountBaseDir(accountDir);
  const payload = {
    ...record,
    updatedAt: Date.now(),
  };
  writeJsonAtomic(path.join(base, ACCOUNT_FILE), payload, 0o600);
  return payload;
}

function deleteAccount(accountDir) {
  const base = resolveAccountBaseDir(accountDir);
  try { fs.unlinkSync(path.join(base, ACCOUNT_FILE)); } catch { /* ignore */ }
  try { fs.unlinkSync(path.join(base, MODELS_FILE)); } catch { /* ignore */ }
}

function chromeProfileDir(accountDir) {
  const base = resolveAccountBaseDir(accountDir);
  return path.join(base, PROFILE_DIR);
}

function sessionsDir(accountDir) {
  const base = resolveAccountBaseDir(accountDir);
  return ensurePrivateDir(path.join(base, SESSIONS_DIR));
}

function readCachedModels(accountDir) {
  const base = resolveAccountBaseDir(accountDir);
  const raw = readJsonSafe(path.join(base, MODELS_FILE));
  if (!raw || typeof raw !== 'object' || !raw.models || typeof raw.models !== 'object') return null;
  return raw;
}

function writeCachedModels(accountDir, modelsMap, accountTier = null) {
  const base = resolveAccountBaseDir(accountDir);
  writeJsonAtomic(path.join(base, MODELS_FILE), {
    updatedAt: Date.now(),
    models: modelsMap,
    ...(accountTier && typeof accountTier === 'object' ? { accountTier } : {}),
  }, 0o600);
}

function fingerprintOf(account) {
  if (!account) return undefined;
  if (account.mode === 'visitor') return 'gemini-web-visitor';
  const seed = account.email
    ? `gemini-web-email:${account.email.toLowerCase()}`
    : `gemini-web-psid:${String(account.cookies?.['__Secure-1PSID'] || '')}`;
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

function inferPlan(account, modelsMap) {
  if (!account) return undefined;
  if (account.mode === 'visitor') return 'Visitor';
  const entries = Object.entries(modelsMap || {});
  const hasCarbon = entries.some(([id, m]) => /carbon/i.test(id) || /carbon/i.test(m?.name || '') || m?.mode === 8);
  const hasNeon = entries.some(([id, m]) => /neon/i.test(id) || /neon/i.test(m?.name || ''));
  if (hasCarbon) return 'Ultra / Carbon';
  if (hasNeon) return 'Pro / Neon';
  return 'Google Account';
}

function modelsMapToHarnessList(modelsMap) {
  const LEVEL_TO_EFFORT = { 1: 'low', 4: 'medium', 2: 'high' };
  const EFFORT_ORDER = ['low', 'medium', 'high'];
  const out = [];
  const seen = new Set();
  for (const [id, m] of Object.entries(modelsMap || {})) {
    if (!id || seen.has(id) || !m || typeof m.name !== 'string' || !m.name.trim()) continue;
    seen.add(id);
    const item = {
      id: id.slice(0, 256),
      name: m.name.trim().slice(0, 200),
    };
    if (typeof m.description === 'string' && m.description.trim()) {
      item.description = m.description.trim().slice(0, 200);
    }
    if (Array.isArray(m.thinkingLevels) && m.thinkingLevels.length) {
      const present = new Set();
      for (const lv of m.thinkingLevels) {
        const eff = LEVEL_TO_EFFORT[lv];
        if (eff) present.add(eff);
      }
      const efforts = EFFORT_ORDER.filter((e) => present.has(e));
      if (efforts.length) {
        item.efforts = efforts;
        item.defaultEffort = efforts.includes('low') ? 'low' : efforts[0];
      }
    }
    out.push(item);
  }
  return out;
}

module.exports = {
  accountDirProblem,
  chromeProfileDir,
  defaultRootDir,
  deleteAccount,
  ensurePrivateDir,
  fingerprintOf,
  inferPlan,
  modelsMapToHarnessList,
  readAccount,
  readCachedModels,
  readJsonSafe,
  resolveAccountBaseDir,
  sessionsDir,
  writeAccount,
  writeCachedModels,
  writeJsonAtomic,
};
