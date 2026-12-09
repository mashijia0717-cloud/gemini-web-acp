'use strict';

/**
 * Built-in local workspace tools for the Gemini Web ACP harness.
 * Strictly disabled when launched with --cindy-remote-workspace or --cindy-host-tools-only.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_OUTPUT_CHARS = 48_000;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_GLOB_RESULTS = 200;
const MAX_GREP_RESULTS = 100;
const MAX_LS_ENTRIES = 200;
const DEFAULT_BASH_TIMEOUT_MS = 60_000;
const MAX_BASH_TIMEOUT_MS = 120_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache']);

function truncate(text, max = MAX_OUTPUT_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n... [truncated ${s.length - max} chars]`;
}

function expandHome(target) {
  if (target === '~') return os.homedir();
  if (target.startsWith('~/') || target.startsWith('~\\')) {
    return path.join(os.homedir(), target.slice(2));
  }
  return target;
}

function resolvePath(cwd, target) {
  if (typeof target !== 'string' || !target.trim()) throw new Error('file_path is required');
  const expanded = expandHome(target.trim());
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
}

function formatDirListing(dirPath, maxDepth = 1, maxEntries = MAX_LS_ENTRIES, signal = null) {
  const lines = [];
  const depthLimit = Math.max(1, Math.min(4, Number.isInteger(maxDepth) ? maxDepth : 1));
  const visit = (currentDir, relPrefix, depth) => {
    if (lines.length >= maxEntries || (signal && signal.aborted)) return;
    let entries;
    try { entries = fs.readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (lines.length >= maxEntries || (signal && signal.aborted)) return;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        lines.push(`${rel}/`);
        if (depth < depthLimit && !SKIP_DIRS.has(entry.name)) {
          visit(path.join(currentDir, entry.name), rel, depth + 1);
        }
      } else if (entry.isSymbolicLink()) {
        lines.push(`${rel}@`);
      } else {
        let sizeSuffix = '';
        try {
          const st = fs.statSync(path.join(currentDir, entry.name));
          sizeSuffix = ` (${st.size}B)`;
        } catch { /* ignore */ }
        lines.push(`${rel}${sizeSuffix}`);
      }
    }
  };
  visit(dirPath, '', 1);
  return lines;
}

function snapshotWorkspaceDir(cwd, maxEntries = 40) {
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  try {
    const stat = fs.statSync(cwd);
    if (!stat.isDirectory()) return '';
    const entries = fs.readdirSync(cwd, { withFileTypes: true });
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1;
      const bd = b.isDirectory() ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name);
    });
    if (!entries.length) return '(empty directory)';
    const shown = entries.slice(0, maxEntries).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    const more = entries.length > maxEntries ? `, ... (+${entries.length - maxEntries} more)` : '';
    return shown.join(', ') + more;
  } catch {
    return '';
  }
}

function normalizeToolInput(name, rawInput) {
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? { ...rawInput } : {};
  const lower = String(name || '').toLowerCase();
  if (lower === 'read') {
    if (input.file_path == null) {
      const alias = input.path ?? input.filePath ?? input.filename ?? input.file;
      if (alias != null) input.file_path = alias;
    }
    if (input.offset == null) {
      const alias = input.start_line ?? input.startLine ?? input.from_line;
      if (alias != null && Number.isFinite(Number(alias))) input.offset = Math.trunc(Number(alias));
    }
    if (input.limit == null) {
      const endLine = input.end_line ?? input.endLine ?? input.to_line;
      const maxAlias = input.max_lines ?? input.maxLines ?? input.num_lines;
      if (maxAlias != null && Number.isFinite(Number(maxAlias))) {
        input.limit = Math.trunc(Number(maxAlias));
      } else if (endLine != null && Number.isFinite(Number(endLine))) {
        const start = Number.isInteger(input.offset) ? input.offset : 1;
        input.limit = Math.max(1, Math.trunc(Number(endLine)) - start + 1);
      }
    }
  } else if (lower === 'write') {
    if (input.file_path == null) {
      const alias = input.path ?? input.filePath ?? input.filename ?? input.file;
      if (alias != null) input.file_path = alias;
    }
    if (input.content == null) {
      const alias = input.text ?? input.data ?? input.body;
      if (alias != null) input.content = alias;
    }
  } else if (lower === 'edit') {
    if (input.file_path == null) {
      const alias = input.path ?? input.filePath ?? input.filename ?? input.file;
      if (alias != null) input.file_path = alias;
    }
    if (input.old_string == null) {
      const alias = input.old_text ?? input.oldText ?? input.search ?? input.target;
      if (alias != null) input.old_string = alias;
    }
    if (input.new_string == null) {
      const alias = input.new_text ?? input.newText ?? input.replace ?? input.replacement;
      if (alias != null) input.new_string = alias;
    }
    if (input.replace_all == null && input.replaceAll != null) {
      input.replace_all = Boolean(input.replaceAll);
    }
  } else if (lower === 'glob') {
    if (input.pattern == null) {
      const alias = input.glob ?? input.query;
      if (alias != null) input.pattern = alias;
    }
    if (input.path == null) {
      const alias = input.dir ?? input.directory ?? input.cwd ?? input.root;
      if (alias != null) input.path = alias;
    }
  } else if (lower === 'grep') {
    if (input.pattern == null) {
      const alias = input.query ?? input.regex ?? input.text ?? input.search;
      if (alias != null) input.pattern = alias;
    }
    if (input.path == null) {
      const alias = input.dir ?? input.directory ?? input.file_path ?? input.filePath ?? input.cwd;
      if (alias != null) input.path = alias;
    }
    if (input.glob == null) {
      const alias = input.include ?? input.file_pattern ?? input.filePattern;
      if (alias != null) input.glob = alias;
    }
    if (input.case_insensitive == null) {
      const alias = input.ignore_case ?? input.ignoreCase;
      if (alias != null) input.case_insensitive = Boolean(alias);
    }
  } else if (lower === 'ls') {
    if (input.path == null) {
      const alias = input.dir ?? input.directory ?? input.cwd ?? input.file_path;
      if (alias != null) input.path = alias;
    }
    if (input.depth == null) {
      const alias = input.max_depth ?? input.maxDepth;
      if (alias != null && Number.isFinite(Number(alias))) input.depth = Math.trunc(Number(alias));
    }
  } else if (lower === 'bash') {
    if (input.command == null) {
      const alias = input.cmd ?? input.script;
      if (alias != null) input.command = alias;
    }
    if (input.cwd == null && input.workdir != null) {
      input.cwd = input.workdir;
    }
    if (input.timeout_ms == null && input.timeout != null && Number.isFinite(Number(input.timeout))) {
      input.timeout_ms = Number(input.timeout);
    }
  }
  return input;
}

function globToRegex(pattern) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
        else { re += '.*'; i += 1; }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  return new RegExp(re + '$');
}

function walkFiles(root, baseDir, out, maxFiles, signal) {
  if (out.length >= maxFiles || (signal && signal.aborted)) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (out.length >= maxFiles || (signal && signal.aborted)) return;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(path.join(root, entry.name), baseDir, out, maxFiles, signal);
    } else if (entry.isFile()) {
      const abs = path.join(root, entry.name);
      const rel = path.relative(baseDir, abs).split(path.sep).join('/');
      out.push({ abs, rel });
    }
  }
}

const LOCAL_TOOL_SPECS = [
  {
    name: 'Read',
    kind: 'read',
    routine: true,
    description: 'Read a text file from disk. Returns numbered lines.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute or workspace-relative file path' },
        offset: { type: 'integer', description: '1-based start line (optional)' },
        limit: { type: 'integer', description: 'Max lines to read (optional, default 300)' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'Write',
    kind: 'edit',
    routine: false,
    description: 'Create or overwrite a text file on disk.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute or workspace-relative file path' },
        content: { type: 'string', description: 'Full file content' },
      },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'Edit',
    kind: 'edit',
    routine: false,
    description: 'Replace an exact text snippet inside an existing file.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute or workspace-relative file path' },
        old_string: { type: 'string', description: 'Exact text to replace' },
        new_string: { type: 'string', description: 'Replacement text' },
        replace_all: { type: 'boolean', description: 'Replace all occurrences (optional)' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'LS',
    kind: 'search',
    routine: true,
    description: 'List files and subdirectories in a directory (optional depth 1-4).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (optional, defaults to cwd)' },
        depth: { type: 'integer', description: 'Max recursion depth 1-4 (optional, default 2)' },
      },
    },
  },
  {
    name: 'Glob',
    kind: 'search',
    routine: true,
    description: 'Find files matching a glob pattern under the workspace or target directory.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern, e.g. "**/*.js" or "src/*.ts" (optional, default "**/*")' },
        path: { type: 'string', description: 'Base directory (optional, defaults to cwd)' },
      },
    },
  },
  {
    name: 'Grep',
    kind: 'search',
    routine: true,
    description: 'Search text or regex across files.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression or plain text to find' },
        path: { type: 'string', description: 'Directory or file to search (optional, defaults to cwd)' },
        glob: { type: 'string', description: 'Optional file glob filter, e.g. "*.js"' },
        case_insensitive: { type: 'boolean', description: 'Case-insensitive search (optional)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'Bash',
    kind: 'execute',
    routine: false,
    description: 'Run a shell command in the workspace directory and return stdout/stderr and exit code.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        cwd: { type: 'string', description: 'Working directory (optional, defaults to workspace cwd)' },
        timeout_ms: { type: 'integer', description: 'Timeout in ms (optional, max 120000)' },
      },
      required: ['command'],
    },
  },
];

const LOCAL_TOOL_MAP = new Map(LOCAL_TOOL_SPECS.map((t) => [t.name, t]));
const LOCAL_TOOL_LOWER_MAP = new Map(LOCAL_TOOL_SPECS.map((t) => [t.name.toLowerCase(), t]));

function findLocalToolSpec(name) {
  if (typeof name !== 'string' || !name.trim()) return null;
  return LOCAL_TOOL_MAP.get(name) || LOCAL_TOOL_LOWER_MAP.get(name.trim().toLowerCase()) || null;
}

async function executeLocalTool(name, args, { cwd, signal }) {
  const spec = findLocalToolSpec(name);
  const canonical = spec ? spec.name : name;
  const input = normalizeToolInput(canonical, args);
  switch (canonical) {
    case 'Read': {
      const abs = resolvePath(cwd, input.file_path);
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        const listing = formatDirListing(abs, 2, MAX_LS_ENTRIES, signal);
        return {
          text: truncate(
            `Directory listing of ${abs} (${listing.length} entries; call Read on a specific file path to view contents):\n` +
            (listing.length ? listing.join('\n') : '(empty directory)'),
          ),
          locations: [{ path: abs }],
        };
      }
      if (!stat.isFile()) throw new Error(`Not a file: ${abs}`);
      if (stat.size > MAX_READ_BYTES) {
        throw new Error(`File too large (${stat.size} bytes; limit ${MAX_READ_BYTES})`);
      }
      const buf = fs.readFileSync(abs);
      const probeLen = Math.min(buf.length, 8192);
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) {
          return {
            text: `[Binary file: ${abs} (${stat.size} bytes), cannot display as UTF-8 text]`,
            locations: [{ path: abs }],
          };
        }
      }
      const lines = buf.toString('utf8').split(/\r?\n/);
      const start = Math.max(1, Number.isInteger(input.offset) ? input.offset : 1);
      const limit = Math.max(1, Math.min(2000, Number.isInteger(input.limit) ? input.limit : 300));
      const charOffset = Number.isInteger(input.char_offset) && input.char_offset >= 0 ? input.char_offset : 0;
      const charLimit = Number.isInteger(input.char_limit) && input.char_limit > 0
        ? Math.min(20_000, input.char_limit)
        : 4000;
      const slice = lines.slice(start - 1, start - 1 + limit);
      const body = slice.map((l, idx) => {
        if (l.length > charLimit || charOffset > 0) {
          const seg = l.slice(charOffset, charOffset + charLimit);
          const suffix = charOffset + seg.length < l.length
            ? ` ... [line truncated at chars ${charOffset}-${charOffset + seg.length} of ${l.length}; use Grep or Read with char_offset/char_limit]`
            : '';
          return `${start + idx}: ${seg}${suffix}`;
        }
        return `${start + idx}: ${l}`;
      }).join('\n');
      const endLine = slice.length ? start + slice.length - 1 : start;
      return {
        text: truncate(`Showing lines ${start}-${endLine} of ${lines.length} (${abs}):\n${body}`),
        locations: [{ path: abs, line: start }],
      };
    }

    case 'Write': {
      const abs = resolvePath(cwd, input.file_path);
      const content = typeof input.content === 'string' ? input.content : String(input.content ?? '');
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      return {
        text: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${abs}`,
        locations: [{ path: abs, line: 1 }],
      };
    }

    case 'Edit': {
      const abs = resolvePath(cwd, input.file_path);
      const oldStr = String(input.old_string ?? '');
      const newStr = String(input.new_string ?? '');
      if (!oldStr) throw new Error('old_string must be non-empty');
      const before = fs.readFileSync(abs, 'utf8');
      const applyReplace = (src, needle, repl) => {
        if (!src.includes(needle)) return null;
        if (input.replace_all) {
          const parts = src.split(needle);
          return { after: parts.join(repl), count: parts.length - 1 };
        }
        const idx = src.indexOf(needle);
        if (src.indexOf(needle, idx + needle.length) !== -1) {
          throw new Error('old_string matched multiple times; provide more context or set replace_all: true');
        }
        return { after: src.slice(0, idx) + repl + src.slice(idx + needle.length), count: 1 };
      };
      let res = applyReplace(before, oldStr, newStr);
      if (!res && before.includes('\r\n')) {
        const normBefore = before.replace(/\r\n/g, '\n');
        const normOld = oldStr.replace(/\r\n/g, '\n');
        const normNew = newStr.replace(/\r\n/g, '\n');
        const normRes = applyReplace(normBefore, normOld, normNew);
        if (normRes) {
          res = { after: normRes.after.replace(/\n/g, '\r\n'), count: normRes.count };
        }
      }
      if (!res) {
        const firstLine = oldStr.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
        let hint = '';
        if (firstLine && firstLine.length >= 4) {
          const allLines = before.split(/\r?\n/);
          const near = [];
          for (let li = 0; li < allLines.length && near.length < 5; li++) {
            if (allLines[li].includes(firstLine)) near.push(li + 1);
          }
          if (near.length) hint = ` Hint: first line of old_string appears near line(s) ${near.join(', ')}.`;
        }
        throw new Error(`old_string not found in ${abs}.${hint} Call Read on ${abs} first to verify the exact current lines.`);
      }
      fs.writeFileSync(abs, res.after, 'utf8');
      return {
        text: `Replaced ${res.count} occurrence(s) in ${abs}`,
        locations: [{ path: abs }],
      };
    }

    case 'LS': {
      const target = input.path ? resolvePath(cwd, input.path) : cwd;
      const stat = fs.statSync(target);
      if (!stat.isDirectory()) {
        return { text: `${target} (${stat.size}B, file)`, locations: [{ path: target }] };
      }
      const depth = Number.isInteger(input.depth) ? input.depth : 2;
      const listing = formatDirListing(target, depth, MAX_LS_ENTRIES, signal);
      return {
        text: truncate(
          `Directory ${target} (${listing.length} entries):\n` +
          (listing.length ? listing.join('\n') : '(empty directory)'),
        ),
        locations: [{ path: target }],
      };
    }

    case 'Glob': {
      const pattern = String(input.pattern ?? '').trim() || '**/*';
      const base = input.path ? resolvePath(cwd, input.path) : cwd;
      const files = [];
      walkFiles(base, base, files, 5000, signal);
      const re = globToRegex(pattern);
      const matches = files.filter((f) => re.test(f.rel) || re.test(path.basename(f.rel))).slice(0, MAX_GLOB_RESULTS);
      return {
        text: matches.length ? matches.map((m) => m.rel).join('\n') : '(no matches)',
      };
    }

    case 'Grep': {
      const pat = String(input.pattern ?? '');
      if (!pat) throw new Error('pattern is required');
      const flags = input.case_insensitive ? 'i' : '';
      let re;
      try { re = new RegExp(pat, flags); } catch { re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags); }
      const target = input.path ? resolvePath(cwd, input.path) : cwd;
      const globRe = input.glob ? globToRegex(String(input.glob)) : null;
      const files = [];
      const stat = fs.statSync(target);
      if (stat.isFile()) {
        files.push({ abs: target, rel: path.relative(cwd, target) || path.basename(target) });
      } else {
        walkFiles(target, target, files, 3000, signal);
      }
      const hits = [];
      for (const f of files) {
        if (hits.length >= MAX_GREP_RESULTS || (signal && signal.aborted)) break;
        if (globRe && !globRe.test(f.rel) && !globRe.test(path.basename(f.rel))) continue;
        let fstat;
        try { fstat = fs.statSync(f.abs); } catch { continue; }
        if (fstat.size > 512 * 1024) continue;
        let text;
        try { text = fs.readFileSync(f.abs, 'utf8'); } catch { continue; }
        if (text.includes('\u0000')) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < MAX_GREP_RESULTS; i++) {
          const m = re.exec(lines[i]);
          if (!m) continue;
          if (lines[i].length <= 300) {
            hits.push(`${f.rel}:${i + 1}:${lines[i]}`);
          } else {
            const winStart = Math.max(0, m.index - 120);
            const winEnd = Math.min(lines[i].length, m.index + m[0].length + 180);
            const prefix = winStart > 0 ? '…' : '';
            const suffix = winEnd < lines[i].length ? '…' : '';
            hits.push(`${f.rel}:${i + 1}:[col ${m.index}] ${prefix}${lines[i].slice(winStart, winEnd)}${suffix}`);
          }
        }
      }
      return {
        text: hits.length ? truncate(hits.join('\n')) : '(no matches)',
      };
    }

    case 'Bash': {
      const command = String(input.command ?? '').trim();
      if (!command) throw new Error('command is required');
      const runCwd = input.cwd ? resolvePath(cwd, input.cwd) : cwd;
      const timeoutMs = Math.max(
        1000,
        Math.min(MAX_BASH_TIMEOUT_MS, Number.isFinite(input.timeout_ms) ? Number(input.timeout_ms) : DEFAULT_BASH_TIMEOUT_MS),
      );
      return await runShell(command, runCwd, timeoutMs, signal);
    }

    default:
      throw new Error(`Unknown local tool: ${name}`);
  }
}

function runShell(command, cwd, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Command cancelled'));
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.COMSPEC || 'cmd.exe') : '/bin/bash';
    const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
    const child = spawn(shell, shellArgs, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let timedOut = false;
    let aborted = false;
    const append = (chunk) => {
      if (out.length < MAX_OUTPUT_CHARS * 2) out += chunk.toString('utf8');
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    const killChild = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 1500).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      cleanup();
      if (aborted) return reject(new Error('Command cancelled'));
      const prefix = timedOut ? `[timed out after ${timeoutMs}ms]\n` : '';
      const text = truncate(`${prefix}${out}`.trim() || `(exit code ${code ?? 0})`);
      resolve({ text: `Exit code: ${code ?? 0}\n${text}`, exitCode: code ?? 0 });
    });
  });
}

module.exports = {
  LOCAL_TOOL_SPECS,
  LOCAL_TOOL_MAP,
  executeLocalTool,
  findLocalToolSpec,
  normalizeToolInput,
  snapshotWorkspaceDir,
};
