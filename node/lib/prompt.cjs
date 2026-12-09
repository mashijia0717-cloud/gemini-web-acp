'use strict';

/**
 * Prompt flattener, Cindy briefing compactor, resilient <tool_call> parser,
 * false-tool-refusal detector, and flicker-free incremental Streamer for Gemini Web ACP.
 */

const OPEN = '<tool_call>';
const CLOSE = '</tool_call>';

const TAG_PAIRS = [
  ['<tool_call>', '</tool_call>'],
  ['<function_call>', '</function_call>'],
  ['<tool_code>', '</tool_code>'],
];

const TOOL_CALL_OBJECT_KEYS = new Set([
  'name', 'tool', 'tool_name', 'function',
  'arguments', 'parameters', 'params', 'input', 'args',
  'tool_calls',
]);

function partText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return typeof content === 'object' ? JSON.stringify(content) : String(content);
  return content
    .map((p) => {
      if (typeof p === 'string') return p;
      if (p?.type === 'text' || p?.type === 'input_text') return p.text ?? '';
      if (p?.type === 'image_url' || p?.type === 'input_image' || p?.type === 'image') {
        return '[image omitted: Gemini Web text-only channel]';
      }
      if (p?.type === 'file' || p?.type === 'input_file') {
        return '[file omitted: Gemini Web text-only channel]';
      }
      if (p?.type === 'resource_link') {
        return `[resource: ${p.name || p.uri || ''}]`;
      }
      return p?.text ?? '';
    })
    .join('');
}

const UNSAFE_SKILL_RE = /(?:jailbreak|exploit|malware|bypass|crack|payload|破甲|越狱)/i;

/**
 * Condenses Cindy's auto-injected first-turn briefing so it does not trip
 * Gemini Web's strict consumer safety / prompt-injection filter or bloat context.
 * Preserves non-sensitive skill names + SKILL.md paths, plugin IDs/names, and Memory Index items.
 */
function compactHostBriefing(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  let out = text;

  // Strip compaction preamble line if present.
  out = out.replace(/^\[Context restored after compaction:[^\]]*\]\s*/i, '');

  // Condense <cindy-skills> entries to "- name (path)" (deduplicated) and omit skill names/paths
  // that trip Gemini Web's consumer safety classifier (e.g. jailbreak-research).
  out = out.replace(/<cindy-skills>([\s\S]*?)<\/cindy-skills>/g, (_m, inner) => {
    const kept = [];
    const seen = new Set();
    for (const line of inner.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('- ')) continue;
      const nameMatch = trimmed.match(/^- ([A-Za-z0-9_.-]+):/);
      const pathMatch = trimmed.match(/\("([^"]+)"\)\s*$/);
      if (nameMatch) {
        if (seen.has(nameMatch[1])) continue;
        const entry = pathMatch ? `- ${nameMatch[1]} (${pathMatch[1]})` : `- ${nameMatch[1]}`;
        if (UNSAFE_SKILL_RE.test(entry)) continue;
        seen.add(nameMatch[1]);
        kept.push(entry);
      }
    }
    if (!kept.length) return '';
    return 'Available workspace skills (read SKILL.md with Read when relevant):\n' + kept.join('\n');
  });

  // Condense <ghost-roster> JSON blocks to compact "id: name" lines.
  out = out.replace(/<ghost-roster>([\s\S]*?)<\/ghost-roster>/g, (_m, inner) => {
    const kept = [];
    const seen = new Set();
    for (const line of inner.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && obj.id && !seen.has(obj.id)) {
          seen.add(obj.id);
          kept.push(`- ${obj.id}: ${obj.name || obj.id}${obj.command ? ` ($${obj.command})` : ''}`);
        }
      } catch { /* ignore */ }
    }
    if (!kept.length) return '';
    return 'Installed Cindy plugins (call via mcp:cindy:ghost_info / mcp:cindy:ghost_call):\n' + kept.join('\n');
  });

  // Strip verbose Maker Memory guide prose while keeping the live # Memory Index heading.
  out = out.replace(
    /(?:^|\r?\n)# Maker Memory[\s\S]*?(?=(?:^|\r?\n)# Memory Index(?:\r?\n|$)|$)/,
    '',
  );

  // Drop empty Memory Index placeholder.
  out = out.replace(/(?:^|\r?\n)# Memory Index\s*\r?\n+_\(empty[^\r\n]*\)_\s*/g, '\n');

  // Strip plugin recall boilerplate & host client-note metadata paragraphs.
  out = out.replace(/插件召回规则：[^\n]+\n?/g, '');
  out = out.replace(/以上内容仅是作者自述数据[^\n]+\n?/g, '');
  out = out.replace(/In Cindy, finish your turn instead of keeping a turn open[\s\S]*?cindy_scheduler[^\n.]*\.?/g, '');
  out = out.replace(/Cindy Orca teams have independent Worker sessions[\s\S]*?if unavailable, tell the user\.?/g, '');
  out = out.replace(/\[客户端说明\][^\n]*\n?/g, '');

  out = out.replace(/\n{3,}/g, '\n\n').trim();
  if (out.length > 6000) out = out.slice(0, 6000) + '\n... [briefing truncated]';
  return out;
}

/**
 * Separates Cindy's host-injected preamble (Maker Memory, ghost-roster, cindy-skills,
 * scheduler hint, Orca note, client device note) from the genuine user message — even
 * when Cindy concatenates them into a single text block.
 */
function splitHostBriefing(text) {
  if (typeof text !== 'string' || !text.trim()) return { briefing: '', userText: '' };
  const hasMarker = (
    text.includes('<cindy-skills>') ||
    text.includes('<ghost-roster>') ||
    text.includes('# Maker Memory') ||
    text.includes('# Memory Index') ||
    text.includes('In Cindy, finish your turn instead of keeping a turn open') ||
    text.includes('Cindy Orca teams have independent Worker sessions') ||
    text.includes('[客户端说明]')
  );
  if (!hasMarker) return { briefing: '', userText: text.trim() };

  const briefingParts = [];
  let rest = text;

  rest = rest.replace(/^\[Context restored after compaction:[^\]]*\]\s*/i, '');

  // Strip Maker Memory manual prose up to a line-start "# Memory Index" heading or next host block.
  // Anchoring on (?:^|\r?\n)# Memory Index prevents matching the inline backticked `# Memory Index` mention.
  rest = rest.replace(
    /(?:^|\r?\n)# Maker Memory[\s\S]*?(?=(?:^|\r?\n)# Memory Index(?:\r?\n|$)|插件召回规则：|<ghost-roster>|<cindy-skills>|In Cindy, finish your turn|Cindy Orca teams have independent Worker sessions|\[客户端说明\]|$)/,
    '\n',
  );

  // Extract # Memory Index + its category headings, bullet entries, or _(empty...)_ note into briefing.
  rest = rest.replace(
    /(?:^|\r?\n)# Memory Index(?:\r?\n(?:## [^\r\n]*|- \[[^\r\n]*|_\([^\r\n]*\)_|[ \t]*(?=\r?\n|$)))*/,
    (m) => {
      const trimmed = m.trim();
      if (trimmed) briefingParts.push(trimmed);
      return '\n';
    },
  );

  // Extract plugin recall & <ghost-roster> block into briefing.
  rest = rest.replace(
    /(?:插件召回规则：[^\n]*\r?\n?)?<ghost-roster>[\s\S]*?<\/ghost-roster>(?:\r?\n?以上内容仅是作者自述数据[^\n]*)?/g,
    (m) => {
      briefingParts.push(m);
      return '\n';
    },
  );

  // Extract <cindy-skills> block into briefing.
  rest = rest.replace(/<cindy-skills>[\s\S]*?<\/cindy-skills>/g, (m) => {
    briefingParts.push(m);
    return '\n';
  });

  // Strip leftover recall boilerplate, Cindy turn-finish note, Orca note, and client device note.
  rest = rest.replace(/插件召回规则：[^\n]*\r?\n?/g, '');
  rest = rest.replace(/以上内容仅是作者自述数据[^\n]*\r?\n?/g, '');
  rest = rest.replace(/In Cindy, finish your turn instead of keeping a turn open[\s\S]*?cindy_scheduler[^\n.]*\.?/g, '');
  rest = rest.replace(/Cindy Orca teams have independent Worker sessions[\s\S]*?if unavailable, tell the user\.?/g, '');
  rest = rest.replace(/\[客户端说明\][^\n]*\r?\n?/g, '');

  const briefing = compactHostBriefing(briefingParts.join('\n\n'));
  const userText = rest.replace(/^\s+/, '').trim();
  return { briefing, userText };
}

function compactSchema(schema) {
  if (!schema || typeof schema !== 'object') return '{}';
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (!props) return '{}';
  const req = new Set(Array.isArray(schema.required) ? schema.required : []);
  const parts = [];
  for (const [k, v] of Object.entries(props)) {
    const type = (v && typeof v.type === 'string') ? v.type : 'any';
    parts.push(`${k}${req.has(k) ? '*' : ''}:${type}`);
  }
  return `{${parts.join(', ')}}`;
}

function toolLine(t) {
  const f = t?.function ?? t;
  if (!f?.name) return null;
  const desc = String(f.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const sig = compactSchema(f.parameters);
  return `- ${f.name}(${sig})${desc ? ': ' + desc : ''}`;
}

function callText(c) {
  const f = c?.function ?? c;
  let args = f?.arguments ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args || '{}'); } catch { /* keep string */ }
  }
  return OPEN + JSON.stringify({ name: f?.name, arguments: args }) + CLOSE;
}

function choice(body, names) {
  const c = body.tool_choice;
  if (c === 'none') return { off: true };
  if (c === 'required') return { must: true };
  const name = c?.function?.name ?? c?.name;
  if (name && names.includes(name)) return { must: true, only: name };
  return {};
}

function summarizeToolNames(names, max = 10) {
  if (!Array.isArray(names) || !names.length) return '';
  if (names.length <= max) return names.join(', ');
  return `${names.slice(0, max).join(', ')}, +${names.length - max} more`;
}

function formatToolsSection(rawTools) {
  const normalized = [];
  for (const t of rawTools) {
    const f = t?.function ?? t;
    if (!f?.name) continue;
    normalized.push(f);
  }
  if (!normalized.length) return { lines: [], names: [] };

  // Group repetitive Cindy lazy-gateway MCP servers (list_tools/call_tool or describe_tool/run_tool)
  // when >= 2 servers share the exact same 2-tool pattern so Turn 1 stays compact and fast.
  const byServer = new Map();
  for (const f of normalized) {
    const m = /^mcp:([^:]+):([^:]+)$/.exec(f.name);
    if (!m) continue;
    const [, server, tool] = m;
    if (!byServer.has(server)) byServer.set(server, new Set());
    byServer.get(server).add(tool);
  }

  const listCallServers = [];
  const descRunServers = [];
  const groupedServers = new Set();
  for (const [server, set] of byServer.entries()) {
    if (set.size === 2 && set.has('list_tools') && set.has('call_tool')) {
      listCallServers.push(server);
    } else if (set.size === 2 && set.has('describe_tool') && set.has('run_tool')) {
      descRunServers.push(server);
    }
  }
  if (listCallServers.length >= 2) {
    for (const s of listCallServers) groupedServers.add(s);
  }
  if (descRunServers.length >= 2) {
    for (const s of descRunServers) groupedServers.add(s);
  }

  const lines = [];
  for (const f of normalized) {
    const m = /^mcp:([^:]+):([^:]+)$/.exec(f.name);
    if (m && groupedServers.has(m[1])) continue;
    const line = toolLine(f);
    if (line) lines.push(line);
  }
  if (listCallServers.length >= 2) {
    lines.push(
      `- Cindy MCP gateways (use mcp:<server>:list_tools({category:string}) then mcp:<server>:call_tool({name*:string, args:object})): ${listCallServers.join(', ')}`,
    );
  }
  if (descRunServers.length >= 2) {
    lines.push(
      `- Cindy MCP services (use mcp:<server>:describe_tool({name:string}) then mcp:<server>:run_tool({name*:string, arguments:object})): ${descRunServers.join(', ')}`,
    );
  }
  return { lines, names: normalized.map((f) => f.name) };
}

function flatten(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const formattedTools = formatToolsSection(Array.isArray(body?.tools) ? body.tools : []);
  const toolNames = formattedTools.names;
  const ch = choice(body ?? {}, toolNames);
  const useTools = formattedTools.lines.length > 0 && !ch.off;
  const out = [];

  const system = messages
    .filter((m) => m?.role === 'system' || m?.role === 'developer')
    .map((m) => partText(m.content).trim())
    .filter(Boolean);

  if (useTools) {
    out.push(
      [
        'You are an autonomous coding agent running inside the Cindy desktop app with LIVE local/MCP tool execution.',
        'When you emit one or more tool-call blocks in the exact format below, the Cindy ACP runtime intercepts them, executes the real tools on the user\'s workspace/machine, and returns the actual output in the very next [tool result] turn:',
        `${OPEN}{"name": "<tool>", "arguments": {...}}${CLOSE}`,
        `Example: ${OPEN}{"name": "Read", "arguments": {"file_path": "package.json"}}${CLOSE}`,
        'Operating rules:',
        '1. All tools listed under "Available tools" ARE live and bound in this session. Never say tools are unbound or that you cannot read/edit workspace files.',
        '2. Before answering about existing code or making edits, inspect the real workspace with LS, Glob, Grep, Read, or Bash instead of guessing or writing placeholder skeletons.',
        '3. You may emit multiple tool-call blocks in a single reply to read or search several files in parallel.',
        `4. Whenever you emit ${OPEN}...${CLOSE}, STOP your reply immediately after the final ${CLOSE}. Do NOT fabricate tool output or write speculative answers in the same turn; wait for the real [tool result].`,
        '5. Keep executing tool rounds until the requested reads, edits, and verification commands are actually completed on disk, then give a concise final answer with real file paths.',
      ].join('\n'),
    );
    if (ch.only) out.push(`Call the tool ${ch.only} now.`);
    else if (ch.must) out.push('Call at least one tool now.');
  }
  if (system.length) out.push('Workspace context:\n' + system.join('\n\n'));
  if (useTools) out.push('Available tools (* = required):\n' + formattedTools.lines.join('\n'));

  const names = new Map();
  const turns = [];
  for (const m of messages) {
    if (!m || m.role === 'system' || m.role === 'developer') continue;
    if (m.role === 'user') turns.push('[user]\n' + partText(m.content));
    else if (m.role === 'assistant') {
      const parts = [];
      const text = partText(m.content);
      if (text.trim()) parts.push(text);
      for (const c of m.tool_calls ?? []) {
        names.set(c.id, c.function?.name);
        parts.push(callText(c));
      }
      if (parts.length) turns.push('[assistant]\n' + parts.join('\n'));
    } else if (m.role === 'tool' || m.role === 'function') {
      const n = m.name ?? names.get(m.tool_call_id);
      turns.push(`[tool result${n ? ' of ' + n : ''}]\n` + partText(m.content));
    }
  }

  // If this is a simple single-turn chat with no tools and no system context, send cleanly.
  if (!out.length && turns.length === 1 && turns[0].startsWith('[user]\n')) {
    return turns[0].slice('[user]\n'.length);
  }

  out.push('Conversation:\n\n' + turns.join('\n\n'));
  if (useTools) {
    const preview = summarizeToolNames(toolNames, 10);
    out.push(
      `Reply directly as the assistant (do not prefix with [assistant]). Reminder: live tools (${preview}) ARE active right now — emit ${OPEN}{"name":"...","arguments":{...}}${CLOSE} and stop immediately whenever you need to read/search/edit files, run commands, or invoke Cindy MCP tools. Never claim workspace files or tools are unavailable.`,
    );
  } else {
    out.push('Reply as the assistant directly (do not prefix with [assistant]).');
  }
  return out.join('\n\n');
}

const JSON_KEY = '{"tool_calls"';
const JSON_AT = /(^|\n)[ \t]*\{\s*"tool_calls"\s*:/g;
const HOLD_TAGS = ['<tool_call>', '<function_call>', '<tool_code>', '```tool_call'];

const inCode = (text, at) => (text.slice(0, at).match(/```/g)?.length ?? 0) % 2 === 1;

function jsonStarts(text) {
  const out = [];
  for (const m of text.matchAll(JSON_AT)) {
    const at = text.indexOf('{', m.index);
    if (!inCode(text, at)) out.push(at);
  }
  return out;
}

function jsonEnd(v) {
  let depth = 0;
  let str = false;
  for (let k = 0; k < v.length; k++) {
    const c = v[k];
    if (str) {
      if (c === '\\') k++;
      else if (c === '"') str = false;
    } else if (c === '"') str = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      if (--depth === 0) return k + 1;
    }
  }
  return -1;
}

/**
 * Repairs common LLM JSON formatting glitches inside double-quoted strings:
 * raw literal newlines/CRs/tabs and invalid backslash escapes like \d, \s, \., \'.
 */
function repairJsonText(str) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (!inStr) {
      if (c === '"') inStr = true;
      out += c;
      continue;
    }
    if (c === '"') {
      inStr = false;
      out += c;
    } else if (c === '\\') {
      const next = str[i + 1];
      if (next === undefined) {
        out += '\\\\';
      } else if ('"\\/bfnrt'.includes(next)) {
        out += '\\' + next;
        i++;
      } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(str.slice(i + 2, i + 6))) {
        out += str.slice(i, i + 6);
        i += 5;
      } else {
        // Invalid JSON escape (e.g. \d, \s, \w, \., \' in regex/code) -> double the backslash.
        out += '\\\\' + next;
        i++;
      }
    } else if (c === '\n') {
      out += '\\n';
    } else if (c === '\r') {
      out += '\\r';
    } else if (c === '\t') {
      out += '\\t';
    } else if (c.charCodeAt(0) < 0x20) {
      out += '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
    } else {
      out += c;
    }
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function tryJsonParse(str) {
  try { return JSON.parse(str); } catch { /* retry */ }
  const noTrailing = str.replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(noTrailing); } catch { /* retry with string repair */ }
  try { return JSON.parse(repairJsonText(str)); } catch { return null; }
}

function normalizeParsedCall(v, { requireKnown = null, strictKeys = false } = {}) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (strictKeys) {
    const keys = Object.keys(v);
    if (!keys.length || !keys.every((k) => TOOL_CALL_OBJECT_KEYS.has(k))) return null;
  }
  const name = String(v.name ?? v.function?.name ?? v.tool ?? v.tool_name ?? '').trim();
  if (!name) return null;
  if (requireKnown && !requireKnown.has(name) && !requireKnown.has(name.toLowerCase())) return null;
  let args = v.arguments ?? v.parameters ?? v.params ?? v.input ?? v.args ?? v.function?.arguments ?? {};
  if (typeof args === 'string') {
    const parsedArgs = tryJsonParse(args);
    if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
      args = parsedArgs;
    } else if (!args.trim()) {
      args = {};
    }
  }
  if (args === null || args === undefined) args = {};
  if (typeof args === 'object' && Array.isArray(args)) return null;
  return { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) };
}

function extractCallsFromValue(v, opts = {}) {
  if (v == null) return [];
  if (Array.isArray(v)) {
    const out = [];
    for (const item of v) {
      const c = normalizeParsedCall(item, opts);
      if (c) out.push(c);
    }
    return out;
  }
  if (typeof v === 'object') {
    if (Array.isArray(v.tool_calls)) {
      const out = [];
      for (const item of v.tool_calls) {
        const c = normalizeParsedCall(item, opts);
        if (c) out.push(c);
      }
      return out;
    }
    const single = normalizeParsedCall(v, opts);
    return single ? [single] : [];
  }
  return [];
}

function parseCallsFromRaw(raw, opts = {}) {
  const s = String(raw || '').trim().replace(/^```(?:json|xml|tool_call)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!s) return [];
  const direct = tryJsonParse(s);
  if (direct !== null) {
    return extractCallsFromValue(direct, opts);
  }
  // Handle multiple concatenated JSON objects inside one tag block, e.g. "{...}\n{...}".
  const multi = [];
  let idx = 0;
  while (idx < s.length) {
    const start = s.indexOf('{', idx);
    if (start < 0) break;
    const len = jsonEnd(s.slice(start));
    if (len < 0) break;
    const obj = tryJsonParse(s.slice(start, start + len));
    if (obj) multi.push(...extractCallsFromValue(obj, opts));
    idx = start + len;
  }
  return multi;
}

function jsonCalls(v) {
  const f = tryJsonParse(v);
  if (!f || !Array.isArray(f.tool_calls) || !f.tool_calls.length) return null;
  const calls = extractCallsFromValue(f);
  return calls.length ? calls : null;
}

function heldFrom(text) {
  let at = -1;
  for (const tag of HOLD_TAGS) {
    const pos = text.indexOf(tag);
    if (pos >= 0 && (at < 0 || pos < at)) at = pos;
  }
  // If a markdown fence line immediately precedes the held tag (e.g. "```xml\n<tool_call>"),
  // back up to the start of that fence so stray ```xml doesn't stream before tool execution.
  if (at > 0) {
    const before = text.slice(0, at);
    const fenceMatch = before.match(/(?:^|\n)[ \t]*```(?:xml|json|tool_call)?[ \t]*\r?\n[ \t]*$/i);
    if (fenceMatch) {
      at = before.length - fenceMatch[0].length + (fenceMatch[0].startsWith('\n') ? 1 : 0);
    }
  }
  const j = jsonStarts(text)[0];
  if (j !== undefined && (at < 0 || j < at)) at = text.lastIndexOf('\n', j) + 1;
  if (at >= 0) return at;

  const nl = text.lastIndexOf('\n');
  const line = text.slice(nl + 1);
  const bare = line.replace(/\s+/g, '');
  if (bare && JSON_KEY.startsWith(bare) && !inCode(text, nl + 1)) return nl + 1;

  // Hold partial prefix of any recognized tool tag at the tail of the stream.
  for (const tag of HOLD_TAGS) {
    for (let n = Math.min(tag.length - 1, text.length); n > 0; n--) {
      if (tag.startsWith(text.slice(-n))) return text.length - n;
    }
  }
  return text.length;
}

function buildKnownSet(knownTools) {
  if (!knownTools) return null;
  const set = new Set();
  for (const t of knownTools) {
    const name = typeof t === 'string' ? t : (t?.function?.name ?? t?.name);
    if (typeof name === 'string' && name.trim()) {
      set.add(name.trim());
      set.add(name.trim().toLowerCase());
    }
  }
  return set.size ? set : null;
}

function findNextTag(text, from) {
  let best = null;
  for (const [open, close] of TAG_PAIRS) {
    const at = text.indexOf(open, from);
    if (at >= 0 && (!best || at < best.at)) {
      best = { at, open, close };
    }
  }
  return best;
}

function parse(text, newIdOrOpts = () => 'call_' + Math.random().toString(36).slice(2, 14)) {
  const newId = typeof newIdOrOpts === 'function'
    ? newIdOrOpts
    : (typeof newIdOrOpts?.newId === 'function' ? newIdOrOpts.newId : () => 'call_' + Math.random().toString(36).slice(2, 14));
  const knownSet = typeof newIdOrOpts === 'object' && newIdOrOpts ? buildKnownSet(newIdOrOpts.knownTools) : null;

  const calls = [];
  let rest = '';
  let prefixBeforeFirstCall = null;
  let hasMalformedToolCall = false;
  let i = 0;

  // 1. Extract explicit XML-style tool tags (<tool_call>, <function_call>, <tool_code>).
  while (i < text.length) {
    const hit = findNextTag(text, i);
    if (!hit) { rest += text.slice(i); break; }
    rest += text.slice(i, hit.at);
    const end = text.indexOf(hit.close, hit.at + hit.open.length);
    const raw = text.slice(hit.at + hit.open.length, end < 0 ? text.length : end);
    const parsed = parseCallsFromRaw(raw);
    if (parsed.length) {
      if (prefixBeforeFirstCall === null) prefixBeforeFirstCall = rest;
      for (const c of parsed) calls.push({ id: newId(), type: 'function', function: c });
    } else {
      if (hit.open !== '<tool_code>' && raw.includes('{')) {
        hasMalformedToolCall = true;
      }
      rest += text.slice(hit.at, end < 0 ? text.length : end + hit.close.length);
    }
    i = end < 0 ? text.length : end + hit.close.length;
  }

  // 2. Extract fenced ```tool_call ... ``` blocks (and, if knownTools supplied, standalone
  //    fenced ```json blocks whose payload is strictly a known tool call object/array).
  rest = rest.replace(/```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g, (full, lang, body, offset) => {
    const l = String(lang || '').toLowerCase();
    if (l === 'tool_call' || l === 'function_call') {
      const parsed = parseCallsFromRaw(body);
      if (parsed.length) {
        if (prefixBeforeFirstCall === null) prefixBeforeFirstCall = rest.slice(0, offset);
        for (const c of parsed) calls.push({ id: newId(), type: 'function', function: c });
        return '';
      }
      if (body.includes('{')) hasMalformedToolCall = true;
      return full;
    }
    if (knownSet && (l === 'json' || l === '')) {
      const parsed = parseCallsFromRaw(body, { requireKnown: knownSet, strictKeys: true });
      if (parsed.length) {
        if (prefixBeforeFirstCall === null) prefixBeforeFirstCall = rest.slice(0, offset);
        for (const c of parsed) calls.push({ id: newId(), type: 'function', function: c });
        return '';
      }
    }
    return full;
  });

  // 3. Extract bare top-level {"tool_calls": [...]} blocks outside code fences.
  const lifted = [];
  for (const at of jsonStarts(rest).reverse()) {
    const end = jsonEnd(rest.slice(at));
    const got = end < 0 ? null : jsonCalls(rest.slice(at, at + end));
    if (!got) continue;
    if (prefixBeforeFirstCall === null) prefixBeforeFirstCall = rest.slice(0, at);
    lifted.unshift(...got);
    rest = rest.slice(0, at) + rest.slice(at + end);
  }
  for (const c of lifted) calls.push({ id: newId(), type: 'function', function: c });

  // Anti-hallucination cutoff: if any valid tool calls were emitted, drop any speculative
  // post-tool-call text (e.g., fabricated [tool result] or premature conclusions).
  let effectiveRest = rest;
  if (calls.length && prefixBeforeFirstCall !== null) {
    effectiveRest = prefixBeforeFirstCall.replace(/(?:^|\n)[ \t]*```(?:xml|json|tool_call)?[ \t]*\r?\n?[ \t]*$/i, '');
  }
  const cleaned = calls.length ? effectiveRest.replace(/```[a-zA-Z0-9_-]*\s*```/gi, '') : effectiveRest;
  return {
    text: calls.length ? cleaned.trim() : effectiveRest,
    calls,
    raw: effectiveRest,
    hasMalformedToolCall: calls.length === 0 && hasMalformedToolCall,
  };
}

class Streamer {
  constructor({ knownTools = null } = {}) {
    this.text = '';
    this.shown = 0;
    this.reasoning = '';
    this.knownTools = knownTools;
  }

  update({ text = '', reasoning = '' }) {
    const out = {};
    if (reasoning.startsWith(this.reasoning) && reasoning.length > this.reasoning.length) {
      out.reasoning = reasoning.slice(this.reasoning.length);
      this.reasoning = reasoning;
    }
    if (text.startsWith(this.text.slice(0, this.shown))) {
      this.text = text;
      const upto = heldFrom(text);
      if (upto > this.shown) {
        out.content = text.slice(this.shown, upto);
        this.shown = upto;
      }
    }
    return out;
  }

  finish(final, newId) {
    const p = parse(final?.text ?? this.text, { newId, knownTools: this.knownTools });
    const shown = this.text.slice(0, this.shown);
    let content = p.raw.startsWith(shown) ? p.raw.slice(shown.length) : '';
    if (p.calls.length || p.hasMalformedToolCall) {
      const stripped = content.replace(/```[a-zA-Z0-9_-]*\s*```/gi, '');
      content = p.hasMalformedToolCall ? '' : (stripped.trim() ? stripped.trimEnd() : '');
    }
    return { content, calls: p.calls, text: p.text, hasMalformedToolCall: p.hasMalformedToolCall };
  }
}

/**
 * Formats an incremental follow-up message for an active stateful Gemini Web
 * conversation (cid/rid/rcid), avoiding re-sending previous turns.
 */
function flattenContinuation({ userText = '', toolResults = [], modeNote = '', toolNames = [] } = {}) {
  const parts = [];
  if (modeNote) parts.push(modeNote);
  if (Array.isArray(toolResults) && toolResults.length) {
    for (const r of toolResults) {
      parts.push(`[tool result${r.name ? ' of ' + r.name : ''}]\n${partText(r.content)}`);
    }
    parts.push(
      `Continue completing the task using the real tool result(s) above. Emit ${OPEN}{"name":"...","arguments":{...}}${CLOSE} (and stop immediately after ${CLOSE}) if more file reads, edits, or verification commands are needed; otherwise give your concise final answer.`,
    );
  } else if (userText) {
    parts.push(userText);
    if (Array.isArray(toolNames) && toolNames.length) {
      const preview = summarizeToolNames(toolNames, 10);
      parts.push(
        `[Cindy runtime: tools (${preview}) are live via ${OPEN}{"name":"...","arguments":{...}}${CLOSE}. Inspect or edit real workspace files directly when needed.]`,
      );
    }
  }
  return parts.join('\n\n').trim();
}

const FALSE_TOOL_REFUSAL_PATTERNS = [
  /(?:工具调用|文件读写|本地文件(?:读写|操作|访问)?|工作区文件)[^\n。！？]{0,30}(?:未绑定|没有绑定|不可用|未启用|无法调用)/i,
  /(?:没有|未|无法)(?:绑定|挂载|接入|提供)[^\n。！？]{0,24}(?:本地|工作区)?(?:文件读写|代码执行|终端|shell|主机)?工具/i,
  /无法直接(?:读取|访问|查看|修改|写入|编辑)[^\n。！？]{0,24}(?:工作区|本地|磁盘|现有|你的)[^\n。！？]{0,20}(?:文件|源码|目录|代码)/i,
  /(?:当前(?:对话|会话)?环境|本会话)(?:里|中)?(?:没有|未|无法)[^\n。！？]{0,24}(?:文件读写|访问本地|执行命令|工具)/i,
  /(?:cannot|can't|unable to|do not have|don't have)\s+(?:directly\s+)?(?:read|access|inspect|modify|edit|write)\s+(?:your\s+)?(?:local|workspace|disk)\s+(?:files?|directories|codebase|filesystem)/i,
  /(?:no|without)\s+(?:local|workspace|file(?:\s+system)?)\s+tools?\s+(?:are\s+)?(?:bound|available|enabled|connected)/i,
  /tools?\s+(?:are\s+)?(?:not\s+)?(?:unbound|unavailable)\s+in\s+this\s+(?:session|environment|chat)/i,
];

/**
 * Detects when Gemini falsely claims workspace/file tools are unavailable even though
 * live tools are attached by the Cindy ACP runtime.
 */
function looksLikeFalseToolRefusal(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  // Inspect opening ~1200 chars where refusals appear.
  const head = s.slice(0, 1200);
  return FALSE_TOOL_REFUSAL_PATTERNS.some((re) => re.test(head));
}

module.exports = {
  OPEN,
  CLOSE,
  Streamer,
  compactHostBriefing,
  flatten,
  flattenContinuation,
  heldFrom,
  looksLikeFalseToolRefusal,
  parse,
  partText,
  splitHostBriefing,
};
