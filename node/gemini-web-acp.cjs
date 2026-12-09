'use strict';

/**
 * Gemini Web ACP v1 task engine (`harnesses[].entry`).
 *
 * Speaks newline-delimited JSON-RPC 2.0 ACP over stdio directly with Cindy:
 *   - initialize, session/new, session/resume, session/load, session/list,
 *     session/close, session/set_config_option, session/prompt, session/cancel
 *   - Streams agent_thought_chunk & agent_message_chunk from Gemini StreamGenerate
 *   - Runs a full tool-call loop (local workspace tools + Cindy HTTP MCP tools)
 *     with ACP session/request_permission and per-turn permissionGate support
 *   - Honors --cindy-account-dir, --cindy-remote-workspace, --cindy-guest-workspace,
 *     and --cindy-host-tools-only
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const {
  KNOWN,
  MAX_PROMPT,
  MODELS,
  Session,
  VISITOR,
  effortsForModel,
  resolveThinkingLevel,
} = require('./lib/gemini.cjs');
const { renew } = require('./lib/browser.cjs');
const {
  Streamer,
  compactHostBriefing,
  flatten,
  flattenContinuation,
  looksLikeFalseToolRefusal,
  splitHostBriefing,
} = require('./lib/prompt.cjs');
const { sanitizedProxyFor } = require('./lib/http.cjs');
const {
  accountDirProblem,
  chromeProfileDir,
  modelsMapToHarnessList,
  readAccount,
  readCachedModels,
  readJsonSafe,
  sessionsDir,
  writeAccount,
  writeCachedModels,
  writeJsonAtomic,
} = require('./lib/account-store.cjs');
const {
  LOCAL_TOOL_SPECS,
  executeLocalTool,
  findLocalToolSpec,
  normalizeToolInput,
  snapshotWorkspaceDir,
} = require('./lib/local-tools.cjs');
const { McpHub } = require('./lib/mcp-client.cjs');

const ACP_PROTOCOL_VERSION = 1;
const ACP_ERROR_AUTH_REQUIRED = -32000;
const ACP_ERROR_RESOURCE_NOT_FOUND = -32002;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

const MAX_TOOL_ROUNDS = 40;
const MAX_TOOL_RESULT_CHARS = 32_000;
const MODELS_CACHE_TTL_MS = 15 * 60_000;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const STATEFUL_CONTEXT_WINDOW_TOKENS = 1_000_000;
const VISITOR_CONTEXT_WINDOW_TOKENS = 200_000;

function parseArgv(argv) {
  let accountDir;
  let remoteWorkspace = false;
  let guestWorkspace = false;
  let hostToolsOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cindy-remote-workspace') remoteWorkspace = true;
    else if (arg === '--cindy-guest-workspace') guestWorkspace = true;
    else if (arg === '--cindy-host-tools-only') hostToolsOnly = true;
    else if (arg === '--cindy-account-dir') {
      accountDir = argv[++i];
      if (!accountDir) {
        process.stderr.write('[gemini-web-acp] Missing path after --cindy-account-dir\n');
        process.exit(1);
      }
    }
  }
  if (accountDir !== undefined) {
    const err = accountDirProblem(accountDir);
    if (err) {
      process.stderr.write(`[gemini-web-acp] Invalid --cindy-account-dir: ${err}\n`);
      process.exit(1);
    }
  }
  return { accountDir, remoteWorkspace, guestWorkspace, hostToolsOnly };
}

function classifyError(err, modelId) {
  const msg = String((err && err.message) || err || 'Unknown error');
  const code = err && err.code;
  const status = err && err.status;
  if (err && err.signIn) {
    return {
      code: ACP_ERROR_AUTH_REQUIRED,
      message: msg,
      data: { _meta: { cindy: { kind: 'auth-required' } } },
    };
  }
  if (code === 'rate_limited' || status === 429) {
    return {
      code: -32001,
      message: msg,
      data: { _meta: { cindy: { kind: 'usage-limit', ...(modelId ? { model: modelId } : {}) } } },
    };
  }
  if (
    code === 'gemini_blocked' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /Proxy CONNECT failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|socket hang up/i.test(msg)
  ) {
    const proxy = sanitizedProxyFor('https://gemini.google.com/app');
    return {
      code: -32001,
      message: msg,
      data: { _meta: { cindy: { kind: 'network-error', ...(proxy ? { proxy } : {}) } } },
    };
  }
  if (code === 'gemini_temporary' || code === 'gemini_timeout' || status === 503 || status === 504) {
    return {
      code: -32001,
      message: msg,
      data: { _meta: { cindy: { kind: 'overloaded', ...(modelId ? { model: modelId } : {}) } } },
    };
  }
  return { code: JSONRPC_INTERNAL_ERROR, message: msg };
}

function sortModelsMap(modelsTable) {
  const entries = Object.entries(modelsTable || {});
  const score = ([id, m]) => {
    if (/carbon/i.test(id) || /carbon/i.test(m?.name || '') || m?.mode === 8) return 0;
    if (/neon/i.test(id) || /neon/i.test(m?.name || '')) return 1;
    if (/pro/i.test(id) || /pro/i.test(m?.name || '')) return 2;
    if (id === 'gemini-auto') return 3;
    return 4;
  };
  entries.sort((a, b) => score(a) - score(b));
  return Object.fromEntries(entries);
}

function makeConfigOptions(modelsTable, currentModelId, currentMode, currentEffort = '') {
  const sorted = sortModelsMap(modelsTable);
  const list = modelsMapToHarnessList(sorted);
  const modelOptions = list.map((m) => ({
    value: m.id,
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
  }));
  const activeModel = modelOptions.some((o) => o.value === currentModelId)
    ? currentModelId
    : (modelOptions[0]?.value || 'gemini-auto');

  const options = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: activeModel,
      options: modelOptions,
    },
    {
      id: 'mode',
      name: 'Permission Mode',
      category: 'mode',
      type: 'select',
      currentValue: currentMode,
      options: [
        { value: 'default', name: 'Ask each time', description: 'Confirm file edits, commands and external tools' },
        { value: 'acceptEdits', name: 'Auto-accept edits', description: 'Allow file edits automatically, confirm commands' },
        { value: 'auto', name: 'Auto', description: 'Use Cindy automatic approval review' },
        { value: 'plan', name: 'Plan', description: 'Read-only planning mode' },
      ],
    },
  ];

  const activeMeta = sorted[activeModel] || KNOWN[activeModel];
  const efforts = effortsForModel(activeMeta);
  if (efforts.length) {
    const labels = {
      low: { name: 'Low (Fast)', description: 'Fastest response time' },
      medium: { name: 'Medium', description: 'Balanced reasoning depth and speed' },
      high: { name: 'High', description: 'Deepest thinking for complex problems' },
    };
    const activeEffort = efforts.includes(currentEffort)
      ? currentEffort
      : (efforts.includes('low') ? 'low' : efforts[0]);
    options.push({
      id: 'thought_level',
      name: 'Thinking Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: activeEffort,
      options: efforts.map((e) => ({
        value: e,
        name: labels[e]?.name || e,
        description: labels[e]?.description || '',
      })),
    });
  }

  return options;
}

function decodeResourceUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return '';
  if (uri.startsWith('file://')) {
    try { return decodeURIComponent(new URL(uri).pathname); } catch { /* fallback */ }
  }
  return uri.trim();
}

function formatBlockRef(b) {
  if (!b || typeof b !== 'object') return '';
  if (b.type === 'resource_link') {
    const decoded = decodeResourceUri(b.uri);
    const label = b.name || decoded || '';
    if (decoded && decoded !== label) {
      return `[Attached file: ${label} (${decoded}) — call Read on this path to inspect it]`;
    }
    return `[Attached file: ${label}${decoded ? ' — call Read on this path to inspect it' : ''}]`;
  }
  if (b.type === 'resource' && b.resource && typeof b.resource === 'object') {
    const decoded = decodeResourceUri(b.resource.uri);
    const header = decoded ? `[Embedded file: ${decoded}]` : '[Embedded resource]';
    if (typeof b.resource.text === 'string' && b.resource.text) {
      return `${header}\n${b.resource.text}`;
    }
    return header;
  }
  if (b.type === 'image') return '[Image attached — note: Gemini Web channel is text-only]';
  return '';
}

function promptBlocksToText(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else {
      const ref = formatBlockRef(b);
      if (ref) parts.push(ref);
    }
  }
  return parts.join('\n').trim();
}

function extractSystemPromptText(systemPrompt) {
  if (!systemPrompt) return '';
  if (typeof systemPrompt === 'string') return systemPrompt.trim();
  if (Array.isArray(systemPrompt.content)) return promptBlocksToText(systemPrompt.content);
  return '';
}

function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 1;
  // CJK/non-ASCII chars average ~1.5 chars/token; ASCII averages ~4 chars/token.
  let nonAscii = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) nonAscii++;
  }
  const ascii = s.length - nonAscii;
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii / 1.5));
}

function trimMessagesForBudget(messages, tools) {
  // Keep prompt comfortably under MAX_PROMPT (600K chars) by truncating oldest tool results first.
  const copy = messages.map((m) => ({ ...m }));
  let prompt = flatten({ messages: copy, tools });
  if (prompt.length <= MAX_PROMPT - 4000) return { prompt, messages: copy };

  for (let i = 0; i < copy.length && prompt.length > MAX_PROMPT - 4000; i++) {
    if (copy[i].role === 'tool' && typeof copy[i].content === 'string' && copy[i].content.length > 1500) {
      copy[i].content = copy[i].content.slice(0, 1200) + '\n... [earlier tool output trimmed to fit context]';
      prompt = flatten({ messages: copy, tools });
    }
  }
  // If still too long, drop oldest non-system user/assistant/tool messages.
  while (prompt.length > MAX_PROMPT - 4000 && copy.length > 4) {
    const idx = copy.findIndex((m) => m.role !== 'system' && m.role !== 'developer');
    if (idx < 0 || idx >= copy.length - 2) break;
    copy.splice(idx, 1);
    prompt = flatten({ messages: copy, tools });
  }
  return { prompt, messages: copy };
}

function splitPromptBlocks(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return { briefing: '', userText: '' };
  const briefings = [];
  const userParts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      const split = splitHostBriefing(b.text);
      if (split.briefing) briefings.push(split.briefing);
      if (split.userText) userParts.push(split.userText);
    } else {
      const ref = formatBlockRef(b);
      if (ref) userParts.push(ref);
    }
  }
  const briefing = briefings.join('\n\n').trim();
  const userText = userParts.join('\n').trim();
  if (!userText && briefing) {
    return { briefing: '', userText: briefing };
  }
  return { briefing, userText };
}

function buildSystemMessage({
  cwd,
  remoteWorkspace,
  hostToolsOnly,
  mode,
  personalSystemPrompt,
  hostBriefing,
  includeWorkspaceSnapshot = true,
}) {
  const lines = [];
  if (hostToolsOnly) {
    lines.push('Only the provided application MCP tools are available in this session.');
  } else if (remoteWorkspace) {
    lines.push(
      `Remote project path (on user's machine): ${cwd}. Use the provided remote workspace tools via <tool_call> to read/edit files and run commands.`,
    );
  } else {
    const shellName = process.platform === 'win32' ? 'cmd.exe' : '/bin/bash';
    lines.push(`Working directory: ${cwd}\nHost platform: ${process.platform}/${process.arch} (shell: ${shellName})`);
    if (includeWorkspaceSnapshot) {
      const snapshot = snapshotWorkspaceDir(cwd, 40);
      if (snapshot) {
        lines.push(`Top-level entries currently in working directory: ${snapshot}`);
      }
    }
  }
  if (mode === 'plan') {
    lines.push('Current mode is PLAN (read-only). Do not modify files or run mutating commands.');
  }
  if (hostBriefing) {
    lines.push(hostBriefing);
  }
  if (personalSystemPrompt) {
    lines.push('User instructions:\n' + personalSystemPrompt);
  }
  return lines.join('\n\n');
}

function createAcpServer({
  flags = parseArgv(process.argv.slice(2)),
  input = process.stdin,
  output = process.stdout,
  fetchImpl,
} = {}) {
  const sessions = new Map();
  const pendingOutgoing = new Map();
  let outgoingSeq = 1;
  let shuttingDown = false;

  // In remote/guest/hostToolsOnly modes, switch cwd of this process to a clean empty directory
  // and clean it up when the ACP server closes/exits so /tmp never accumulates empty dirs.
  let isolatedDir = null;
  const cleanupIsolatedDir = () => {
    if (!isolatedDir) return;
    const dir = isolatedDir;
    isolatedDir = null;
    try { process.chdir(os.tmpdir()); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  if (flags.remoteWorkspace || flags.guestWorkspace || flags.hostToolsOnly) {
    try {
      isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-gemini-web-isolated-'));
      process.chdir(isolatedDir);
      process.once('exit', cleanupIsolatedDir);
    } catch { /* ignore */ }
  }

  function writeLine(obj) {
    if (shuttingDown) return;
    output.write(JSON.stringify(obj) + '\n');
  }

  function sendNotification(method, params) {
    writeLine({ jsonrpc: '2.0', method, params });
  }

  function sendRequest(method, params, signal) {
    const id = `srv_${outgoingSeq++}`;
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(new Error('Cancelled'));
      const onAbort = () => {
        pendingOutgoing.delete(id);
        reject(new Error('Cancelled'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      pendingOutgoing.set(id, {
        resolve: (res) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        reject: (err) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
      writeLine({ jsonrpc: '2.0', id, method, params });
    });
  }

  function buildGeminiSession(account) {
    if (!account || account.mode === 'visitor') {
      return new Session({ cookies: null, ...(fetchImpl ? { fetchImpl } : {}) });
    }
    const profileDir = account.hasProfile ? chromeProfileDir(flags.accountDir) : null;
    const session = new Session({
      cookies: account.cookies,
      authUser: account.authUser,
      ...(fetchImpl ? { fetchImpl } : {}),
      renew: profileDir ? () => renew(profileDir, { before: session.cookies || {} }) : null,
      onCookies: (freshCookies) => {
        try {
          writeAccount(flags.accountDir, {
            ...account,
            cookies: freshCookies,
          });
        } catch { /* best effort */ }
      },
    });
    return session;
  }

  async function resolveModelsForAccount(account, geminiSession) {
    if (!account) {
      // If an explicit --cindy-account-dir has no saved account, fail fast with auth-required.
      if (flags.accountDir) {
        const err = new Error('This Gemini Web account is not signed in. Please sign in under Settings → Model Providers.');
        err.signIn = true;
        throw err;
      }
      // Default login with no saved account yet: advertise KNOWN models so session/new
      // matches PUT /harnesses; gemini-auto works immediately as visitor, paid models
      // prompt for sign-in on session/prompt.
      return { ...KNOWN };
    }
    if (account.mode === 'visitor') return { ...VISITOR };

    const cached = readCachedModels(flags.accountDir);
    if (
      cached &&
      cached.models &&
      Object.keys(cached.models).length &&
      cached.accountTier &&
      Date.now() - cached.updatedAt < MODELS_CACHE_TTL_MS
    ) {
      geminiSession.accountTier = cached.accountTier;
      return cached.models;
    }
    try {
      const live = await geminiSession.catalog({ signal: AbortSignal.timeout(18_000) });
      writeCachedModels(flags.accountDir, live.models, live.accountTier);
      return live.models;
    } catch (err) {
      if (err && err.signIn) throw err;
      if (cached && cached.models && Object.keys(cached.models).length) {
        if (cached.accountTier) geminiSession.accountTier = cached.accountTier;
        return cached.models;
      }
      return { ...KNOWN };
    }
  }

  function sessionFileFor(sessionId, storageDirectory) {
    if (!SESSION_ID_RE.test(sessionId)) return null;
    const root = storageDirectory ? path.resolve(storageDirectory) : sessionsDir(flags.accountDir);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    return path.join(root, `${sessionId}.json`);
  }

  function saveSessionTranscript(sess) {
    const file = sessionFileFor(sess.id, sess.storageDirectory);
    if (!file) return;
    try {
      writeJsonAtomic(file, {
        sessionId: sess.id,
        cwd: sess.cwd,
        modelId: sess.modelId,
        mode: sess.mode,
        effort: sess.effort || '',
        geminiConv: sess.geminiConv || null,
        cumulativeUsedTokens: sess.cumulativeUsedTokens || 0,
        lastPendingUserText: sess.lastPendingUserText || '',
        updatedAt: Date.now(),
        messages: sess.messages,
      }, 0o600);
    } catch { /* ignore */ }
  }

  async function openSessionState(params, { resumeId } = {}) {
    const metaCindy = params && params._meta && params._meta.cindy;
    const hostToolsOnly = Boolean(flags.hostToolsOnly || (metaCindy && metaCindy.hostToolsOnly));
    let storageDirectory = null;

    if (hostToolsOnly) {
      if (!metaCindy || metaCindy.hostToolsOnly !== true || typeof metaCindy.storageDirectory !== 'string' || !path.isAbsolute(metaCindy.storageDirectory)) {
        const err = new Error('hostToolsOnly requires _meta.cindy.hostToolsOnly and an absolute storageDirectory');
        err.rpcCode = JSONRPC_INVALID_PARAMS;
        throw err;
      }
      storageDirectory = path.resolve(metaCindy.storageDirectory);
    }

    const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : process.cwd();
    const account = readAccount(flags.accountDir);
    const geminiSession = buildGeminiSession(account);
    const modelsTable = sortModelsMap(await resolveModelsForAccount(account, geminiSession));

    const sessionId = resumeId || `gw_${crypto.randomBytes(10).toString('hex')}`;
    let restoredModel = Object.keys(modelsTable)[0] || 'gemini-auto';
    let restoredMessages = [];
    let restoredMode = 'default';
    let restoredEffort = '';
    let restoredGeminiConv = null;
    let restoredUsedTokens = 0;
    let restoredPendingUserText = '';

    if (resumeId) {
      const file = sessionFileFor(resumeId, storageDirectory);
      if (!file || !fs.existsSync(file)) {
        const err = new Error(`Session not found: ${resumeId}`);
        err.rpcCode = ACP_ERROR_RESOURCE_NOT_FOUND;
        throw err;
      }
      const saved = readJsonSafe(file, 16 * 1024 * 1024);
      if (!saved || !Array.isArray(saved.messages)) {
        const err = new Error(`Corrupted session transcript: ${resumeId}`);
        err.rpcCode = ACP_ERROR_RESOURCE_NOT_FOUND;
        throw err;
      }
      restoredMessages = saved.messages;
      if (typeof saved.modelId === 'string' && modelsTable[saved.modelId]) restoredModel = saved.modelId;
      if (typeof saved.mode === 'string') restoredMode = saved.mode;
      if (typeof saved.effort === 'string' && ['low', 'medium', 'high'].includes(saved.effort)) {
        restoredEffort = saved.effort;
      }
      if (saved.geminiConv && typeof saved.geminiConv.cid === 'string' && saved.geminiConv.cid) {
        restoredGeminiConv = {
          cid: saved.geminiConv.cid,
          rid: typeof saved.geminiConv.rid === 'string' ? saved.geminiConv.rid : '',
          rcid: typeof saved.geminiConv.rcid === 'string' ? saved.geminiConv.rcid : '',
          token: typeof saved.geminiConv.token === 'string' ? saved.geminiConv.token : '',
          modelId: typeof saved.geminiConv.modelId === 'string' ? saved.geminiConv.modelId : restoredModel,
          mode: typeof saved.geminiConv.mode === 'string' ? saved.geminiConv.mode : restoredMode,
          turns: Number.isInteger(saved.geminiConv.turns) && saved.geminiConv.turns >= 0 ? saved.geminiConv.turns : 0,
          toolsSeeded: saved.geminiConv.toolsSeeded !== false,
        };
      }
      if (typeof saved.cumulativeUsedTokens === 'number' && Number.isFinite(saved.cumulativeUsedTokens) && saved.cumulativeUsedTokens >= 0) {
        restoredUsedTokens = saved.cumulativeUsedTokens;
      }
      if (typeof saved.lastPendingUserText === 'string' && saved.lastPendingUserText.trim()) {
        restoredPendingUserText = saved.lastPendingUserText.trim();
      }
    }

    const mcpHub = new McpHub({
      hostToolsOnly,
      remoteWorkspace: Boolean(flags.remoteWorkspace || flags.guestWorkspace),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    const mcpOutcome = await mcpHub.connectAll(params.mcpServers || []);
    if (hostToolsOnly) {
      const expected = Array.isArray(params.mcpServers) ? params.mcpServers.filter((s) => s && s.type === 'http') : [];
      if (expected.length !== 1 || mcpOutcome.connected.length !== 1) {
        mcpHub.close();
        throw new Error('Failed to initialize the required application MCP server in hostToolsOnly mode');
      }
    }

    const personalSystemPrompt = extractSystemPromptText(params.systemPrompt);
    const sess = {
      id: sessionId,
      cwd,
      account,
      geminiSession,
      modelsTable,
      modelId: restoredModel,
      mode: restoredMode,
      effort: restoredEffort,
      remoteWorkspace: Boolean(flags.remoteWorkspace || flags.guestWorkspace),
      hostToolsOnly,
      storageDirectory,
      personalSystemPrompt,
      hostBriefing: '',
      geminiConv: restoredGeminiConv,
      cumulativeUsedTokens: restoredUsedTokens,
      lastPendingUserText: restoredPendingUserText,
      mcpHub,
      messages: restoredMessages,
      allowedTools: new Set(),
      pendingSteering: [],
      runningTurn: false,
      activeAbort: null,
    };
    sessions.set(sessionId, sess);
    saveSessionTranscript(sess);

    // Pre-warm Gemini /app page tokens in the background so Turn 1 does not pay
    // a cold GET /app round-trip right before StreamGenerate.
    if (account && account.mode === 'google' && !geminiSession.tok) {
      geminiSession.tokens({ signal: AbortSignal.timeout(15_000) }).catch(() => {});
    }

    const configOptions = makeConfigOptions(modelsTable, sess.modelId, sess.mode, sess.effort);
    return {
      sessionId,
      configOptions,
      ...(hostToolsOnly ? { _meta: { cindy: { hostToolsOnly: true } } } : {}),
    };
  }

  function availableToolsFor(sess) {
    const localEnabled = !sess.remoteWorkspace && !sess.hostToolsOnly;
    const list = [];
    if (localEnabled) {
      for (const t of LOCAL_TOOL_SPECS) {
        if (sess.mode === 'plan' && !t.routine) continue;
        list.push({ name: t.name, description: t.description, parameters: t.parameters });
      }
    }
    for (const t of sess.mcpHub.toolSpecs()) {
      list.push(t);
    }
    return list;
  }

  function needsPermission(sess, { toolName, kind, routine, gateScope }) {
    if (gateScope === 'all-tool-calls') return true;
    if (sess.mode === 'auto') return true; // Let Cindy's unified auto-review evaluate
    if (sess.allowedTools.has(toolName)) return false;
    if (routine && (kind === 'read' || kind === 'search')) return false;
    if (sess.mode === 'acceptEdits' && kind === 'edit') return false;
    return true;
  }

  async function requestPermission(sess, { toolCallId, toolName, kind, routine, rawInput, turnId, signal }) {
    const params = {
      sessionId: sess.id,
      toolCall: {
        toolCallId,
        title: toolName,
        name: toolName,
        kind,
        status: 'pending',
        rawInput,
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Allow for session', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
      _meta: {
        permissionGate: {
          ...(turnId ? { turnId } : {}),
          ...(routine ? { routine: true } : {}),
        },
      },
    };
    const res = await sendRequest('session/request_permission', params, signal);
    const outcome = res && res.outcome;
    if (!outcome || outcome.outcome !== 'selected') return 'rejected';
    if (outcome.optionId === 'allow_always') {
      sess.allowedTools.add(toolName);
      return 'allowed';
    }
    if (outcome.optionId === 'allow_once') return 'allowed';
    return 'rejected';
  }

  async function runPromptTurn(sess, params) {
    const split = splitPromptBlocks(params.prompt);
    if (split.briefing) sess.hostBriefing = split.briefing;
    let userText = split.userText;
    // If Cindy's automatic interrupted-turn recovery fires when no prior turn was committed yet,
    // restore the original user question instead of sending a contextless [UI_ACTION_TRIGGER].
    if (
      userText.startsWith('[UI_ACTION_TRIGGER]') &&
      sess.messages.length === 0 &&
      sess.lastPendingUserText
    ) {
      userText = sess.lastPendingUserText;
    }
    const gate = params && params._meta && params._meta.permissionGate;
    const turnId = gate && typeof gate.turnId === 'string' ? gate.turnId : undefined;
    const gateScope = gate && typeof gate.scope === 'string' ? gate.scope : undefined;

    if (sess.activeAbort) {
      sess.activeAbort.abort(new Error('Superseded by new prompt'));
    }
    const abort = new AbortController();
    sess.activeAbort = abort;

    sess.messages.push({ role: 'user', content: userText });
    sess.lastPendingUserText = userText;

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalThoughtTokens = 0;
    let pendingToolResults = [];
    let pendingNudgeText = '';
    let didRefusalNudge = false;
    let parseRepairAttempts = 0;
    let hasAssistantResponse = false;
    sess.runningTurn = true;

    const drainSteering = () => {
      if (!Array.isArray(sess.pendingSteering) || !sess.pendingSteering.length) return '';
      return sess.pendingSteering.splice(0, sess.pendingSteering.length).filter(Boolean).join('\n\n').trim();
    };

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        if (abort.signal.aborted) {
          saveSessionTranscript(sess);
          return { stopReason: 'cancelled' };
        }

        const tools = availableToolsFor(sess);
        const toolNames = tools.map((t) => t.name);
        const sysMsg = {
          role: 'system',
          content: buildSystemMessage({
            cwd: sess.cwd,
            remoteWorkspace: sess.remoteWorkspace,
            hostToolsOnly: sess.hostToolsOnly,
            mode: sess.mode,
            personalSystemPrompt: sess.personalSystemPrompt,
            hostBriefing: sess.hostBriefing,
          }),
        };
        const minimalSysMsg = {
          role: 'system',
          content: buildSystemMessage({
            cwd: sess.cwd,
            remoteWorkspace: sess.remoteWorkspace,
            hostToolsOnly: sess.hostToolsOnly,
            mode: sess.mode,
            personalSystemPrompt: sess.personalSystemPrompt,
            hostBriefing: '',
          }),
        };
        if (!sess.account && sess.modelId !== 'gemini-auto') {
          const authErr = new Error(
            `模型 ${sess.modelId} 需要登录 Google 账号。请前往「设置 → 模型供应商 → Gemini 网页版」添加账号后再试。`,
          );
          authErr.signIn = true;
          throw authErr;
        }

        const isStatefulAccount = Boolean(sess.account && sess.account.mode === 'google');
        const baseModelMeta = !isStatefulAccount
          ? {}
          : (sess.modelsTable[sess.modelId] || KNOWN[sess.modelId] || MODELS['gemini-auto']);
        const resolvedLevel = resolveThinkingLevel(baseModelMeta, sess.effort);
        const modelMeta = !isStatefulAccount
          ? {}
          : { ...baseModelMeta, ...(resolvedLevel > 0 ? { thinkingLevel: resolvedLevel } : { thinkingLevel: 0 }) };

        // Reset server-side conversation if the user switched models mid-chat (avoids Gemini error 1050).
        if (sess.geminiConv && sess.geminiConv.modelId && sess.geminiConv.modelId !== sess.modelId) {
          sess.geminiConv = null;
          sess.cumulativeUsedTokens = 0;
        }

        // If a prior turn had to fall back to a tool-less prompt, rebuild fresh with tools now.
        const canContinue = Boolean(
          isStatefulAccount &&
          sess.geminiConv &&
          sess.geminiConv.cid &&
          sess.geminiConv.rid &&
          sess.geminiConv.rcid &&
          (tools.length === 0 || sess.geminiConv.toolsSeeded !== false),
        );

        let prompt;
        let conversationOpt = isStatefulAccount ? { stateful: true, turns: 0 } : null;
        let usedToolsInPrompt = tools.length > 0;
        if (canContinue) {
          const modeChanged = sess.geminiConv.mode && sess.geminiConv.mode !== sess.mode;
          const modeNote = modeChanged
            ? (sess.mode === 'plan'
              ? '[Mode update: switched to PLAN (read-only) mode. Do not modify files or run mutating commands.]'
              : `[Mode update: switched to ${sess.mode} mode.]`)
            : '';
          if (pendingNudgeText) {
            prompt = pendingNudgeText;
            pendingNudgeText = '';
          } else {
            prompt = flattenContinuation({
              userText: round === 0 ? userText : '',
              toolResults: round > 0 ? pendingToolResults : [],
              modeNote,
              toolNames: round === 0 ? toolNames : [],
            });
          }
          conversationOpt = {
            stateful: true,
            cid: sess.geminiConv.cid,
            rid: sess.geminiConv.rid,
            rcid: sess.geminiConv.rcid,
            token: sess.geminiConv.token || '',
            turns: Number.isInteger(sess.geminiConv.turns) ? sess.geminiConv.turns : 1,
          };
        } else {
          pendingNudgeText = '';
          prompt = trimMessagesForBudget([sysMsg, ...sess.messages], tools).prompt;
        }

        let streamer = new Streamer({ knownTools: tools });
        const startedAt = Date.now();
        const emitDeltas = (delta) => {
          if (delta.reasoning) {
            sendNotification('session/update', {
              sessionId: sess.id,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: delta.reasoning },
              },
            });
          }
          if (delta.content) {
            sendNotification('session/update', {
              sessionId: sess.id,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: delta.content },
              },
            });
          }
        };

        const runFreshFallbackOnGeminiFailed = async (originalErr, triedPrompt) => {
          // Stage 1: drop Cindy hostBriefing (<cindy-skills>/<ghost-roster>) while KEEPING tools.
          if (tools.length > 0 && sess.hostBriefing) {
            const minimalPrompt = trimMessagesForBudget([minimalSysMsg, ...sess.messages], tools).prompt;
            if (minimalPrompt && minimalPrompt !== triedPrompt) {
              try {
                streamer = new Streamer({ knownTools: tools });
                prompt = minimalPrompt;
                usedToolsInPrompt = true;
                return await sess.geminiSession.ask(minimalPrompt, {
                  model: modelMeta,
                  conversation: isStatefulAccount ? { stateful: true, turns: 0 } : null,
                  signal: abort.signal,
                  onUpdate: (snap) => emitDeltas(streamer.update(snap)),
                });
              } catch (stage1Err) {
                if (abort.signal.aborted || !stage1Err || stage1Err.code !== 'gemini_failed') {
                  throw stage1Err;
                }
              }
            }
          }
          // Stage 2: retry cleanly with conversation only, and mark toolsSeeded=false so next turn re-seeds tools.
          const cleanPrompt = flatten({ messages: sess.messages, tools: [] });
          if (cleanPrompt && cleanPrompt !== triedPrompt) {
            streamer = new Streamer({ knownTools: [] });
            prompt = cleanPrompt;
            usedToolsInPrompt = false;
            return await sess.geminiSession.ask(cleanPrompt, {
              model: modelMeta,
              conversation: isStatefulAccount ? { stateful: true, turns: 0 } : null,
              signal: abort.signal,
              onUpdate: (snap) => emitDeltas(streamer.update(snap)),
            });
          }
          throw originalErr;
        };

        let final;
        let usedFreshConversation = !canContinue;
        try {
          final = await sess.geminiSession.ask(prompt, {
            model: modelMeta,
            conversation: conversationOpt,
            signal: abort.signal,
            onUpdate: (snap) => emitDeltas(streamer.update(snap)),
          });
        } catch (askErr) {
          if (abort.signal.aborted) throw askErr;
          process.stderr.write(
            `[gemini-web-acp] ask error: model=${sess.modelId} code=${askErr && askErr.code || 'unknown'} round=${round} continue=${canContinue} promptLen=${prompt.length}\n`,
          );
          // If continuing an older server-side chat fails (e.g., 1050 model inconsistent, deleted/stale chat),
          // seamlessly rebuild a fresh stateful conversation seeded with the transcript.
          const recoverableContinuationError = Boolean(
            canContinue &&
            askErr &&
            ['gemini_model_inconsistent', 'gemini_conversation_lost', 'gemini_refused', 'gemini_failed', 'no_content', 'gemini_error'].includes(askErr.code),
          );
          if (recoverableContinuationError) {
            sess.geminiConv = null;
            sess.cumulativeUsedTokens = 0;
            usedFreshConversation = true;
            streamer = new Streamer({ knownTools: tools });
            const rebuiltPrompt = trimMessagesForBudget([sysMsg, ...sess.messages], tools).prompt;
            prompt = rebuiltPrompt;
            try {
              final = await sess.geminiSession.ask(rebuiltPrompt, {
                model: modelMeta,
                conversation: isStatefulAccount ? { stateful: true, turns: 0 } : null,
                signal: abort.signal,
                onUpdate: (snap) => emitDeltas(streamer.update(snap)),
              });
            } catch (rebuildErr) {
              if (rebuildErr && rebuildErr.code === 'gemini_failed' && round === 0 && !abort.signal.aborted) {
                final = await runFreshFallbackOnGeminiFailed(rebuildErr, rebuiltPrompt);
              } else {
                throw rebuildErr;
              }
            }
          } else if (askErr && askErr.code === 'gemini_failed' && round === 0) {
            final = await runFreshFallbackOnGeminiFailed(askErr, prompt);
          } else {
            throw askErr;
          }
        }

        hasAssistantResponse = true;
        sess.lastPendingUserText = '';

        // Persist the updated server-side Gemini conversation IDs for 1M multi-turn continuity.
        const nextCid = (final && final.cid) || (!usedFreshConversation && sess.geminiConv ? sess.geminiConv.cid : '');
        const prevTurns = !usedFreshConversation && sess.geminiConv && Number.isInteger(sess.geminiConv.turns)
          ? sess.geminiConv.turns
          : 0;
        const prevToolsSeeded = !usedFreshConversation && sess.geminiConv
          ? sess.geminiConv.toolsSeeded !== false
          : usedToolsInPrompt;
        if (isStatefulAccount && nextCid && final && final.rid && final.rcid) {
          sess.geminiConv = {
            cid: nextCid,
            rid: final.rid,
            rcid: final.rcid,
            token: typeof final.token === 'string' ? final.token : '',
            modelId: sess.modelId,
            mode: sess.mode,
            turns: prevTurns + 1,
            toolsSeeded: usedFreshConversation ? usedToolsInPrompt : prevToolsSeeded,
          };
        }

        emitDeltas(streamer.update(final));
        const finished = streamer.finish(final);
        if (finished.content) {
          sendNotification('session/update', {
            sessionId: sess.id,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: finished.content },
            },
          });
        }

        const durationMs = Math.max(1, Date.now() - startedAt);
        const reqIn = estimateTokens(prompt);
        const reqThought = final.reasoning ? estimateTokens(final.reasoning) : 0;
        const reqOut = estimateTokens(final.text) + reqThought;
        totalInputTokens += reqIn;
        totalOutputTokens += reqOut;
        totalThoughtTokens += reqThought;

        const contextWindow = isStatefulAccount ? STATEFUL_CONTEXT_WINDOW_TOKENS : VISITOR_CONTEXT_WINDOW_TOKENS;
        if (usedFreshConversation || !isStatefulAccount) {
          sess.cumulativeUsedTokens = reqIn + reqOut;
        } else {
          sess.cumulativeUsedTokens = (sess.cumulativeUsedTokens || 0) + reqIn + reqOut;
        }

        sendNotification('session/update', {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'usage_update',
            used: Math.min(contextWindow, sess.cumulativeUsedTokens),
            size: contextWindow,
            _meta: {
              cindy: {
                requestUsage: {
                  outputTokens: reqOut,
                  ...(reqThought > 0 ? { thoughtTokens: reqThought } : {}),
                  durationMs,
                },
              },
            },
          },
        });

        if (!finished.calls.length) {
          const assistantText = finished.text || final.text || '';

          // 1. Self-healing retry if Gemini emitted a malformed <tool_call> JSON block.
          if (
            tools.length > 0 &&
            usedToolsInPrompt &&
            finished.hasMalformedToolCall &&
            parseRepairAttempts < 2
          ) {
            parseRepairAttempts += 1;
            sess.messages.push({ role: 'assistant', content: assistantText });
            pendingNudgeText =
              '[Cindy Runtime Notice] Your <tool_call> block could not be parsed as valid JSON. ' +
              'Please re-emit a valid JSON tool call (escape backslashes and newlines cleanly, or use Edit with a smaller snippet) and stop immediately after </tool_call>.';
            sess.messages.push({ role: 'user', content: pendingNudgeText });
            continue;
          }

          // 2. Self-healing 1-shot nudge if Gemini falsely claims workspace tools are unbound/unavailable.
          if (
            tools.length > 0 &&
            usedToolsInPrompt &&
            !didRefusalNudge &&
            round === 0 &&
            looksLikeFalseToolRefusal(assistantText)
          ) {
            didRefusalNudge = true;
            sess.messages.push({ role: 'assistant', content: assistantText });
            const preview = toolNames.slice(0, 10).join(', ');
            pendingNudgeText =
              `[Cindy Runtime Correction] Your workspace tools ARE live and executed by the local Cindy bridge right now (${preview}). ` +
              `Do NOT claim tools are unbound or guess file contents. ` +
              `Immediately emit <tool_call>{"name":"...","arguments":{...}}</tool_call> (for example LS, Glob, Grep, Read, or Bash) to inspect the real workspace, and stop immediately after </tool_call>.`;
            sess.messages.push({ role: 'user', content: pendingNudgeText });
            if (assistantText.trim()) {
              sendNotification('session/update', {
                sessionId: sess.id,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '\n\n' },
                },
              });
            }
            continue;
          }

          // 3. If the user sent a mid-turn steering message while this response was streaming,
          //    continue inside the same turn to address the interjection immediately.
          const steered = drainSteering();
          if (steered) {
            sess.messages.push({ role: 'assistant', content: assistantText });
            pendingNudgeText = `[User steering update during current turn]\n${steered}`;
            sess.messages.push({ role: 'user', content: pendingNudgeText });
            if (assistantText.trim()) {
              sendNotification('session/update', {
                sessionId: sess.id,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '\n\n' },
                },
              });
            }
            continue;
          }

          sess.messages.push({ role: 'assistant', content: assistantText });
          saveSessionTranscript(sess);
          return {
            stopReason: 'end_turn',
            usage: {
              inputTokens: totalInputTokens,
              outputTokens: totalOutputTokens,
              ...(totalThoughtTokens > 0 ? { thoughtTokens: totalThoughtTokens } : {}),
              totalTokens: totalInputTokens + totalOutputTokens,
            },
          };
        }

        // Record assistant tool_calls turn and collect tool results for the next stateful round.
        sess.messages.push({
          role: 'assistant',
          content: finished.text || '',
          tool_calls: finished.calls,
        });
        pendingToolResults = [];
        const recordToolResult = (toolCallId, toolName, content) => {
          sess.messages.push({ role: 'tool', tool_call_id: toolCallId, name: toolName, content });
          pendingToolResults.push({ tool_call_id: toolCallId, name: toolName, content });
        };

        // Execute each requested tool call sequentially.
        for (const call of finished.calls) {
          if (abort.signal.aborted) {
            saveSessionTranscript(sess);
            return { stopReason: 'cancelled' };
          }
          const toolCallId = call.id || `call_${crypto.randomBytes(6).toString('hex')}`;
          const requestedName = call.function?.name || '';
          let rawInput = {};
          try { rawInput = JSON.parse(call.function?.arguments || '{}'); } catch { rawInput = {}; }

          const localSpec = (!sess.remoteWorkspace && !sess.hostToolsOnly) ? findLocalToolSpec(requestedName) : null;
          const mcpBinding = localSpec ? null : sess.mcpHub.getBinding(requestedName);
          const toolName = localSpec ? localSpec.name : (mcpBinding ? mcpBinding.exposedName : requestedName);
          const kind = localSpec ? localSpec.kind : (mcpBinding ? mcpBinding.kind : 'other');
          const routine = localSpec ? localSpec.routine : (mcpBinding ? mcpBinding.routine : false);

          if (localSpec || (mcpBinding && mcpBinding.serverName === 'cindy_exec')) {
            rawInput = normalizeToolInput(localSpec ? localSpec.name : mcpBinding.toolName, rawInput);
          }

          sendNotification('session/update', {
            sessionId: sess.id,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              title: toolName,
              name: toolName,
              kind,
              status: 'pending',
              rawInput,
            },
          });

          if (!localSpec && !mcpBinding) {
            const errText = `Unknown or unavailable tool: ${requestedName}. Available tools: ${toolNames.slice(0, 15).join(', ')}`;
            sendNotification('session/update', {
              sessionId: sess.id,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: 'failed',
                content: [{ type: 'content', content: { type: 'text', text: errText } }],
              },
            });
            recordToolResult(toolCallId, requestedName, errText);
            continue;
          }

          const isWorkspaceTool = Boolean(localSpec || (mcpBinding && mcpBinding.serverName === 'cindy_exec'));
          if (sess.mode === 'plan' && !routine && isWorkspaceTool) {
            const denied = `Tool ${toolName} is blocked in Plan (read-only) mode.`;
            sendNotification('session/update', {
              sessionId: sess.id,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: 'failed',
                content: [{ type: 'content', content: { type: 'text', text: denied } }],
              },
            });
            recordToolResult(toolCallId, toolName, denied);
            continue;
          }

          if (needsPermission(sess, { toolName, kind, routine, gateScope })) {
            const decision = await requestPermission(sess, {
              toolCallId, toolName, kind, routine, rawInput, turnId, signal: abort.signal,
            });
            if (decision !== 'allowed') {
              const denied = `User or policy denied permission to run ${toolName}.`;
              sendNotification('session/update', {
                sessionId: sess.id,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId,
                  status: 'failed',
                  content: [{ type: 'content', content: { type: 'text', text: denied } }],
                },
              });
              recordToolResult(toolCallId, toolName, denied);
              continue;
            }
          }

          sendNotification('session/update', {
            sessionId: sess.id,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: 'in_progress',
            },
          });

          try {
            let resultText;
            let locations;
            let isError = false;
            if (localSpec) {
              const r = await executeLocalTool(localSpec.name, rawInput, { cwd: sess.cwd, signal: abort.signal });
              resultText = r.text;
              locations = r.locations;
            } else {
              const r = await mcpBinding.client.callTool(mcpBinding.toolName, rawInput, { signal: abort.signal });
              resultText = r.text;
              isError = r.isError;
              if (
                mcpBinding.serverName === 'cindy_exec' &&
                typeof rawInput.file_path === 'string' &&
                rawInput.file_path.trim()
              ) {
                locations = [{ path: rawInput.file_path.trim() }];
              }
            }
            const clipped = String(resultText || '').slice(0, MAX_TOOL_RESULT_CHARS);
            sendNotification('session/update', {
              sessionId: sess.id,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: isError ? 'failed' : 'completed',
                content: [{ type: 'content', content: { type: 'text', text: clipped } }],
                ...(locations ? { locations } : {}),
                rawOutput: clipped,
              },
            });
            recordToolResult(toolCallId, toolName, clipped);
          } catch (toolErr) {
            if (abort.signal.aborted) {
              saveSessionTranscript(sess);
              return { stopReason: 'cancelled' };
            }
            const errText = `Tool error: ${String((toolErr && toolErr.message) || toolErr)}`;
            sendNotification('session/update', {
              sessionId: sess.id,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: 'failed',
                content: [{ type: 'content', content: { type: 'text', text: errText } }],
              },
            });
            recordToolResult(toolCallId, toolName, errText);
          }
        }

        // Inject any mid-turn user steering received during this tool round before the next Gemini call.
        const steeredMidTool = drainSteering();
        if (steeredMidTool) {
          const steeringNote = `[User steering update during current turn]\n${steeredMidTool}`;
          pendingToolResults.push({ name: 'user_steering', content: steeringNote });
          sess.messages.push({ role: 'user', content: steeringNote });
        }
      }

      saveSessionTranscript(sess);
      return {
        stopReason: 'max_turn_requests',
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          ...(totalThoughtTokens > 0 ? { thoughtTokens: totalThoughtTokens } : {}),
          totalTokens: totalInputTokens + totalOutputTokens,
        },
      };
    } catch (err) {
      if (!hasAssistantResponse && sess.messages.length && sess.messages[sess.messages.length - 1].role === 'user') {
        sess.messages.pop();
      }
      saveSessionTranscript(sess);
      if (abort.signal.aborted || (err && err.name === 'AbortError')) {
        return { stopReason: 'cancelled' };
      }
      throw err;
    } finally {
      sess.runningTurn = false;
      if (sess.activeAbort === abort) sess.activeAbort = null;
    }
  }

  async function handleRequest(msg) {
    const { id, method, params = {} } = msg;
    try {
      let result;
      switch (method) {
        case 'initialize': {
          result = {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentInfo: {
              name: 'gemini-web-acp',
              title: 'Gemini Web',
              version: '0.1.2',
            },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: false, audio: false, embeddedContext: true },
              mcpCapabilities: { http: true, sse: false },
              sessionCapabilities: {
                resume: {},
                close: {},
                list: {},
                systemPrompt: {},
              },
            },
            authMethods: [
              { id: 'google-browser', name: 'Google Browser Sign-In' },
              { id: 'google-cookie', name: 'Paste Gemini Cookie' },
              { id: 'visitor', name: 'Visitor Mode (No Sign-In)' },
            ],
            _meta: {
              permissionGate: { supported: true },
              steering: { supported: true },
            },
          };
          break;
        }

        case 'session/new': {
          result = await openSessionState(params);
          break;
        }

        case 'session/resume':
        case 'session/load': {
          if (typeof params.sessionId !== 'string' || !params.sessionId) {
            throw Object.assign(new Error('sessionId is required'), { rpcCode: JSONRPC_INVALID_PARAMS });
          }
          result = await openSessionState(params, { resumeId: params.sessionId });
          break;
        }

        case 'session/list': {
          const dir = sessionsDir(flags.accountDir);
          let entries = [];
          try {
            entries = fs.readdirSync(dir)
              .filter((f) => f.endsWith('.json'))
              .map((f) => readJsonSafe(path.join(dir, f)))
              .filter((d) => d && typeof d.sessionId === 'string')
              .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
              .slice(0, 50)
              .map((d) => ({ sessionId: d.sessionId, cwd: d.cwd || process.cwd(), updatedAt: new Date(d.updatedAt || Date.now()).toISOString() }));
          } catch { entries = []; }
          result = { sessions: entries };
          break;
        }

        case 'session/close': {
          const sess = sessions.get(params.sessionId);
          if (sess) {
            if (sess.activeAbort) sess.activeAbort.abort(new Error('Session closed'));
            sess.mcpHub.close();
            sessions.delete(params.sessionId);
          }
          result = {};
          break;
        }

        case 'session/set_config_option': {
          const sess = sessions.get(params.sessionId);
          if (!sess) throw Object.assign(new Error('Unknown sessionId'), { rpcCode: ACP_ERROR_RESOURCE_NOT_FOUND });
          const { configId, value } = params;
          if (configId === 'model') {
            const rawVal = String(value || '');
            const candidate = rawVal === 'default'
              ? (Object.keys(sortModelsMap(sess.modelsTable))[0] || 'gemini-auto')
              : rawVal;
            if (sess.modelsTable[candidate] || KNOWN[candidate]) {
              sess.modelId = candidate;
              if (!sess.modelsTable[candidate] && KNOWN[candidate]) {
                sess.modelsTable[candidate] = KNOWN[candidate];
              }
            }
          } else if (configId === 'mode') {
            const candidate = String(value || '');
            const normalized = candidate === 'accept-edits' ? 'acceptEdits' : candidate;
            if (['default', 'acceptEdits', 'auto', 'plan'].includes(normalized)) {
              sess.mode = normalized;
            }
          } else if (configId === 'thought_level') {
            const candidate = String(value || '').toLowerCase();
            if (['low', 'medium', 'high'].includes(candidate)) {
              sess.effort = candidate;
            }
          }
          saveSessionTranscript(sess);
          result = { configOptions: makeConfigOptions(sess.modelsTable, sess.modelId, sess.mode, sess.effort) };
          break;
        }

        case '_session/steering': {
          const sess = sessions.get(params.sessionId);
          if (!sess) throw Object.assign(new Error('Unknown sessionId'), { rpcCode: ACP_ERROR_RESOURCE_NOT_FOUND });
          if (!sess.runningTurn) {
            result = { outcome: 'promptRequired', reason: 'noRunningTurn' };
            break;
          }
          const steeredText = splitPromptBlocks(params.prompt).userText || promptBlocksToText(params.prompt);
          if (steeredText) {
            sess.pendingSteering.push(steeredText);
          }
          result = { outcome: 'injected' };
          break;
        }

        case 'session/prompt': {
          const sess = sessions.get(params.sessionId);
          if (!sess) throw Object.assign(new Error('Unknown sessionId'), { rpcCode: ACP_ERROR_RESOURCE_NOT_FOUND });
          result = await runPromptTurn(sess, params);
          break;
        }

        default:
          throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: JSONRPC_METHOD_NOT_FOUND });
      }

      writeLine({ jsonrpc: '2.0', id, result });
    } catch (err) {
      const classified = err && typeof err.rpcCode === 'number'
        ? { code: err.rpcCode, message: String(err.message || err) }
        : classifyError(err, sessions.get(params.sessionId)?.modelId);
      writeLine({ jsonrpc: '2.0', id, error: classified });
    }
  }

  function handleNotification(msg) {
    if (msg.method === 'session/cancel') {
      const sid = msg.params && msg.params.sessionId;
      const sess = sessions.get(sid);
      if (sess && sess.activeAbort) {
        sess.activeAbort.abort(new Error('Cancelled by client'));
      }
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    // Response to our outgoing request (e.g. session/request_permission)
    if (msg.method === undefined && msg.id !== undefined) {
      const pending = pendingOutgoing.get(msg.id);
      if (!pending) return;
      pendingOutgoing.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || 'Client RPC error'));
      else pending.resolve(msg.result);
      return;
    }
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined) void handleRequest(msg);
      else handleNotification(msg);
    }
  }

  function start() {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }
      handleMessage(msg);
    });
    rl.on('close', () => {
      shuttingDown = true;
      for (const sess of sessions.values()) {
        if (sess.activeAbort) sess.activeAbort.abort(new Error('Transport closed'));
        sess.mcpHub.close();
      }
      sessions.clear();
      cleanupIsolatedDir();
      // Flush stdout before exiting (plugin-harnesses.md §4.6.4 pitfall #1).
      if (output === process.stdout) {
        output.write('', () => process.exit(0));
      }
    });
    return rl;
  }

  return { start, handleMessage, sessions };
}

if (process.env.GEMINI_WEB_ACP_TEST !== '1') {
  createAcpServer().start();
}

module.exports = {
  createAcpServer,
  classifyError,
  makeConfigOptions,
  parseArgv,
};
