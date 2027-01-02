'use strict';

/**
 * Gate 6 layer-boundary checker — JS port of the deleted githooks/gate-6-layers.sh
 * (S6: the shell twin was removed in favour of the TS/scenario path).
 *
 * Reads the project layer config (architecture.yaml by default, with the
 * historical YAML dialect: singular/plural pattern keys, flow and block lists,
 * map and sequence forms), walks the source tree (git ls-files when in a repo,
 * recursive readdir otherwise, honouring .gitignore via git), resolves relative
 * imports and reports cross-layer edges.
 *
 * Verdict contract (exit codes, unchanged):
 *   0 PASS, 1 FAIL (new violations), 2 BLOCK (config unusable), 3 WARN
 *   (no config / only baselined violations / vacuous config).
 *
 * Env knobs (unchanged):
 *   XP_GATE_LAYER_CONFIG    default architecture.yaml
 *   XP_GATE_LAYER_BASELINE  default .layer-baseline.json
 *   XP_GATE_LAYER_SCAN_ROOT default .
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const LANGUAGE_EXTENSIONS = require('./language-extensions.json');

const CONFIG = process.env.XP_GATE_LAYER_CONFIG || 'architecture.yaml';
const BASELINE = process.env.XP_GATE_LAYER_BASELINE || '.layer-baseline.json';
// XP_GATE_REPO_ROOT is honoured as the base for relative config/baseline/scan
// paths (callers such as issue-972 and the hook set it instead of relying on cwd).
const BASE_ROOT = path.resolve(process.env.XP_GATE_REPO_ROOT || process.cwd());
const resolveFromBase = (p) => (path.isAbsolute(p) ? p : path.resolve(BASE_ROOT, p));
const CONFIG_PATH = resolveFromBase(CONFIG);
const BASELINE_PATH = resolveFromBase(BASELINE);
const SCAN_ROOT = resolveFromBase(process.env.XP_GATE_LAYER_SCAN_ROOT || '.');

// Languages scanFile() actually parses.
const PARSED_EXTS = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'java', 'py', 'rs']);
// Languages the scanner enumerates. Unparsed ones are still counted so a repo
// whose layers are entirely in an unsupported language reports WARN (not a
// silent PASS) — a false "verified" is worse than an honest "not checked"
// (walkthrough AR-01/AR-02).
// Layer-scan enumeration list comes from the shared contract (walkthrough AR-02).
const SOURCE_EXTS = LANGUAGE_EXTENSIONS.layers;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.stryker-tmp', 'build', 'target', 'vendor']);

function say(text) {
  // Synchronous fd write: process.stdout.write on a pipe is buffered and can
  // be truncated when process.exit runs right after (walkthrough F3).
  fs.writeSync(1, `     ${text}\n`);
}

function verdict(code, text, reason) {
  if (text) say(text);
  if (reason) say(`       reason: ${reason}`);
  process.exit(code);
}

function parseConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return parseLayers(text);
}

function cleanList(v) {
  v = String(v || '').trim().replace(/#.*$/, '').trim();
  v = v.replace(/^\[/, '').replace(/\]$/, '');
  const out = [];
  for (const raw of v.split(',')) {
    const item = raw.trim().replace(/^["']|["']$/g, '');
    if (item) out.push(item);
  }
  return out;
}

/**
 * Parse the `layers:` block from a YAML-ish layer config into rows of
 * { name, pattern, allowed: string[], forbidden: string[] }.
 */
function parseLayers(text) {
  const lines = text.split(/\r?\n/);
  const rows = [];
  let inLayers = false;
  let layerIndent = -1;
  let current = null;
  let listKey = null;
  const flush = () => {
    if (!current || !current.name) { current = null; return; }
    rows.push({ name: current.name, patterns: current.patterns.slice(), allowed: current.allowed.slice(), forbidden: current.forbidden.slice() });
    current = null;
  };
  const ensure = () => {
    if (!current) current = { name: '', patterns: [], allowed: [], forbidden: [] };
  };
  for (const rawLine of lines) {
    if (/^[ \t]*#/.test(rawLine)) continue;
    if (/^[ \t]*$/.test(rawLine)) continue;
    const indentMatch = rawLine.match(/^[ \t]*/);
    const indent = indentMatch ? indentMatch[0].length : 0;
    // Strip a trailing inline comment before any structural match, so
    // `domain: # core` is still a layer header and `- path # note` a clean item.
    const body = rawLine.trim().replace(/[ \t]+#.*$/, '').trim();
    if (!inLayers) {
      if (body === 'layers:') inLayers = true;
      continue;
    }
    // A zero-indent sequence item (`- name: X` directly under `layers:`) is
    // still part of the block; only a zero-indent KEY ends it (AR-05).
    if (indent === 0 && !/^-([ \t]|$)/.test(body)) break;
    if (layerIndent < 0) layerIndent = indent;
    if (indent === layerIndent && /^[A-Za-z0-9_.-]+:[ \t]*$/.test(body)) {
      flush();
      current = { name: body.slice(0, body.indexOf(':')), patterns: [], allowed: [], forbidden: [] };
      listKey = null;
      continue;
    }
    if (indent === layerIndent && body.startsWith('- ')) {
      if (/^-[ \t]*name:[ \t]*/.test(body)) {
        flush();
        let name = body.slice(body.indexOf(':') + 1).trim().replace(/^["']|["']$/g, '');
        name = name.replace(/[ \t]+#.*$/, '');
        current = { name, patterns: [], allowed: [], forbidden: [] };
        listKey = null;
      }
      continue;
    }
    if (!current || !current.name) continue;
    if (/^name:/.test(body)) {
      current.name = body.slice(5).trim().replace(/[ \t]+#.*$/, '').trim().replace(/^["']|["']$/g, '');
    } else if (/^(patterns?|paths?):/.test(body)) {
      const rest = body.slice(body.indexOf(':') + 1);
      const list = cleanList(rest);
      current.patterns.push(...list);
      listKey = list.length ? null : 'patterns';
    } else if (/^(allowedImports|allowed_imports):/.test(body)) {
      const rest = body.slice(body.indexOf(':') + 1);
      const list = cleanList(rest);
      current.allowed.push(...list);
      listKey = list.length ? null : 'allowed';
    } else if (/^(forbiddenImports|forbidden_imports):/.test(body)) {
      const rest = body.slice(body.indexOf(':') + 1);
      const list = cleanList(rest);
      current.forbidden.push(...list);
      listKey = list.length ? null : 'forbidden';
    } else if (listKey && /^- /.test(body)) {
      // strip a trailing inline comment before unquoting: `- src/domain # note`
      // must not keep `# note` as part of the pattern/layer token (TC-02).
      const item = body.slice(2).trim().replace(/[ \t]+#.*$/, '').trim().replace(/^["']|["']$/g, '');
      if (!item) continue;
      current[listKey].push(item);
    } else if (/^[A-Za-z0-9_-]+:/.test(body)) {
      listKey = null;
    }
  }
  flush();
  return rows;
}

function globToRegex(glob) {
  // Glob semantics, with regex metacharacters escaped:
  //   **/  -> zero or more directories   (src/**/*.ts matches src/a.ts)
  //   **   -> any characters incl. /
  //   *    -> any characters except /
  //   ?    -> one character except /
  let out = '';
  const str = String(glob);
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '*') {
      if (str[i + 1] === '*') {
        i += 1;
        if (str[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\.+^${}()|[]'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

function resolveLayer(file, rows, existingFiles) {
  // existingFiles is a Map<lowercased path, actual path> from buildIndex (or a
  // plain Set for callers/tests); lookups are case-insensitive so a file with an
  // uppercase extension (.TS/.PY) is still resolved.
  const lookup = (candidate) => {
    if (!existingFiles) return undefined;
    if (existingFiles instanceof Map) {
      const hit = existingFiles.get(candidate.toLowerCase());
      return hit === undefined ? null : hit;
    }
    return existingFiles.has(candidate) ? candidate : null;
  };
  const direct = lookup(file);
  let best = null;
  let bestLen = -1;
  if (!existingFiles || (direct !== null && direct !== undefined)) {
    const matchTarget = direct || file;
    for (const row of rows) {
      for (const pat of row.patterns) {
        const re = globToRegex(pat);
        if (pat.length > bestLen && (re.test(file) || re.test(matchTarget))) {
          best = row.name;
          bestLen = pat.length;
        }
      }
    }
    if (best !== null) return { layer: best, resolved: direct || file };
  }
  // #862: a file-level pattern keeps its extension while the resolved import
  // target has it stripped; retry with known extensions and directory indexes.
  if (/[.](ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i.test(file)) return { layer: null, resolved: null };
  for (const ext of ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts']) {
    for (const candidate of [`${file}.${ext}`, `${file}/index.${ext}`]) {
      const actual = lookup(candidate);
      if (existingFiles && !actual) continue;
      const matchTarget = actual || candidate;
      let found = null;
      let foundLen = -1;
      for (const row of rows) {
        for (const pat of row.patterns) {
          const re = globToRegex(pat);
          if (pat.length > foundLen && re.test(matchTarget)) {
            found = row.name;
            foundLen = pat.length;
          }
        }
      }
      if (found !== null) return { layer: found, resolved: matchTarget };
    }
  }
  return { layer: null, resolved: null };
}

/** Layer name only (kept for callers that classify a concrete file). */
function layerOf(file, rows, existingFiles) {
  return resolveLayer(file, rows, existingFiles).layer;
}

function collectFiles() {
  const root = path.resolve(SCAN_ROOT);
  try {
    // -z: paths are emitted verbatim (no quoting of spaces/quotes/unicode), so a
    // file whose name git would otherwise C-quote cannot silently escape the
    // layer scan (walkthrough TC-02/SEC-01).
    // Enumerate every path and filter by lowercased extension in JS: git
    // pathspecs are case-sensitive, so a committed `X.TS` would otherwise be
    // omitted on a case-sensitive filesystem and evade the layer scan
    // (walkthrough TC-02/SEC-02).
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const exts = new Set(SOURCE_EXTS);
    return out.split('\0').filter(Boolean).filter((f) => exts.has(path.extname(f).slice(1).toLowerCase()));
  } catch {
    const out = [];
    const walk = (dir, rel) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const r = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name)) continue;
          walk(path.join(dir, ent.name), r);
        } else if (SOURCE_EXTS.includes(path.extname(ent.name).slice(1).toLowerCase())) {
          out.push(r);
        }
      }
    };
    walk(root, '');
    return out;
  }
}

function resolveSpec(fromFile, spec) {
  spec = spec.replace(/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i, '');
  if (!/^\.\.?\//.test(spec)) return '';
  const dirs = fromFile.split('/').slice(0, -1);
  let trail = spec;
  const rest = [];
  while (trail.startsWith('./') || trail.startsWith('../')) {
    if (trail.startsWith('./')) { trail = trail.slice(2); continue; }
    trail = trail.slice(3);
    if (dirs.length === 0) return '';
    dirs.pop();
  }
  rest.push(trail);
  return [...dirs, ...rest].filter(Boolean).join('/');
}

function parseImports(line) {
  const specs = [];
  let rest = line;
  const re = /import\s+(?:static\s+)?[A-Za-z_][A-Za-z0-9_.]*\s*;|import\s+[A-Za-z_][A-Za-z0-9_.]*(?:,?\s+[A-Za-z_][A-Za-z0-9_.]*)*\s*$|from\s+[A-Za-z_][A-Za-z0-9_.]*\s+import|from\s+"[^"]+"|from\s+'[^']+'|require\(\s*"[^"]+"\s*\)|require\(\s*'[^']+'\s*\)/g;
  let m;
  while ((m = re.exec(rest)) !== null) {
    specs.push({ kind: 'import', spec: m[0] });
    void rest;
  }
  return specs;
}

function buildIndex(files) {
  const java = new Map();
  const py = new Map();
  const rs = new Map();
  const fileMap = new Map();
  const javaTop = new Set();
  const pyTop = new Set();
  const addTop = (set, key) => { const first = key.split('.')[0]; if (first) set.add(first); };
  for (const f of files) {
    fileMap.set(f.toLowerCase(), f);
    const lower = f.toLowerCase();
    if (lower.endsWith('.java')) {
      const stem = f.slice(0, -5);
      const rel = stem.includes('/java/') ? stem.slice(stem.indexOf('/java/') + 6) : stem;
      const k1 = rel.split('/').join('.');
      const k2 = stem.split('/').join('.').replace(/^\./, '');
      java.set(k1, f);
      java.set(k2, f);
      addTop(javaTop, k1);
      addTop(javaTop, k2);
    } else if (lower.endsWith('.py')) {
      const stem = f.slice(0, -3);
      const noInit = stem.replace(/\/__init__$/i, '');
      const k1 = noInit.split('/').join('.');
      py.set(k1, f);
      py.set(noInit, f);
      addTop(pyTop, k1);
      if (noInit.startsWith('src/')) {
        const k2 = noInit.slice(4).split('/').join('.');
        py.set(k2, f);
        addTop(pyTop, k2);
      }
    } else if (lower.endsWith('.rs')) {
      // #1189: Rust `use crate::module::item` resolves through a module index
      // relative to the crate's src/ (main.rs/lib.rs are crate roots, not modules).
      let stem = f.slice(0, -3).replace(/\/mod$/i, '');
      const srcMatch = stem.match(/(?:^|\/)src\/(.+)$/);
      const rel = srcMatch ? srcMatch[1] : stem;
      if (rel && rel !== 'main' && rel !== 'lib') {
        rs.set(rel.split('/').join('.'), f);
      }
    }
  }
  return { java, py, rs, files: fileMap, javaTop, pyTop };
}

/**
 * Resolve Python import targets to scanned files.
 *
 * `dots` is the leading dot string of a relative `from` (`''` = absolute),
 * `module` the dotted module after the dots (or ''), `names` the imported
 * symbols. Absolute imports look up by dotted module key; relative imports
 * resolve against the current file's package path. Prefix matching lets
 * `from ..infra import db` resolve to `src/infra/db.py` when no module file
 * exists for the package itself.
 */
function resolvePyTargets(file, dots, module, nameList, index) {
  const dir = file.split('/').slice(0, -1);
  let base = [];
  if (dots) {
    const up = dots.length - 1;
    base = up > 0 ? dir.slice(0, Math.max(0, dir.length - up)) : dir;
  }
  const wildcard = nameList.includes('*');
  const names = nameList.filter((n) => n !== '*');
  const modParts = module ? module.split('.') : [];
  const candidates = [];
  // A module-only candidate must match an actual module file; with imported
  // names present its prefix fallback would pick an arbitrary first file under
  // the package (walkthrough TC-01). `from ..pkg import *` resolves every file
  // under the package (SEC-01).
  if (module) candidates.push({ parts: [...base, ...modParts], prefixOk: names.length === 0 || wildcard });
  if (module && names.length > 0) {
    for (const n of names) candidates.push({ parts: [...base, ...modParts, n], prefixOk: true });
  } else if (!module) {
    for (const n of names) candidates.push({ parts: [...base, n], prefixOk: true });
  }
  if (!module && wildcard) candidates.push({ parts: base, prefixOk: true });
  const out = [];
  const add = (tgt) => { if (tgt && !out.includes(tgt)) out.push(tgt); };
  for (const { parts, prefixOk } of candidates) {
    if (parts.length === 0) continue;
    const key = parts.join('.');
    if (index.py.has(key)) { add(index.py.get(key)); continue; }
    if (!prefixOk) continue;
    for (const [k, v] of index.py) {
      if (k.startsWith(`${key}.`) || k.startsWith(`${key}/`)) add(v);
    }
  }
  return out;
}

/** Does any entry (name or glob) match either the layer name or target path? */
function matchesLayerEntry(list, dst, tgt) {
  return list.some((p) => p === dst || p === tgt || globToRegex(p).test(tgt) || globToRegex(p).test(dst));
}

/**
 * Record an edge finding. Forbidden entries get the same glob treatment as
 * allowed entries and always win over a broad allow glob (walkthrough SEC-02).
 */
function recordEdge(findings, rows, file, src, dst, tgt, resolvedTarget = tgt) {
  const row = rows.find((r) => r.name === src);
  if (!row) return;
  // Policy matching uses the resolved file path; the finding/baseline keeps the
  // original import target so existing baselines stay compatible.
  const matchPath = resolvedTarget || tgt;
  if (matchesLayerEntry(row.forbidden, dst, matchPath)) {
    findings.push([file, src, dst, tgt, 'forbidden']);
    return;
  }
  if (!row.allowed.includes(dst) && !matchesLayerEntry(row.allowed, dst, matchPath)) {
    findings.push([file, src, dst, tgt]);
  }
}

/**
 * Strip C-style comments (`//`, `/* *\/`) while respecting string literals.
 * Quote/block/triple state persists across lines; a continuation line inside a
 * string emits only the code after its closing delimiter, so import-shaped text
 * inside a multi-line template literal or Java text block is not seen as code.
 */
function stripCLikeComments(rawLine, state) {
  let out = '';
  let i = 0;
  if (state.triple) {
    const end = rawLine.indexOf(state.triple);
    if (end === -1) return '';
    state.triple = null;
    i = end + 3;
  }
  let mode = 'code';
  if (state.quote === '`') mode = state.templateExprDepth > 0 ? 'expr' : 'tpl';
  while (i < rawLine.length) {
    const ch = rawLine[i];
    if (mode === 'tpl') {
      if (ch === '\\') {
        state.templateBuffer += rawLine[i + 1] || '';
        i += 2;
        continue;
      }
      if (ch === '`') {
        if (!state.templateHasExpr) out += JSON.stringify(state.templateBuffer || '');
        state.quote = null;
        state.templateExprDepth = 0;
        state.templateBuffer = '';
        state.templateHasExpr = false;
        i += 1;
        mode = 'code';
        continue;
      }
      if (ch === '$' && rawLine[i + 1] === '{') {
        state.templateHasExpr = true;
        state.templateExprDepth = 1;
        out += ' ';
        i += 2;
        mode = 'expr';
        continue;
      }
      state.templateBuffer += ch;
      i += 1;
      continue;
    }
    if (mode === 'expr') {
      if (state.inBlock) {
        if (ch === '*' && rawLine[i + 1] === '/') { state.inBlock = false; i += 2; }
        else i += 1;
        continue;
      }
      if (state.innerQuote) {
        out += ch;
        if (ch === '\\' && i + 1 < rawLine.length) { out += rawLine[i + 1]; i += 2; continue; }
        if (ch === state.innerQuote) state.innerQuote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { state.innerQuote = ch; out += ch; i += 1; continue; }
      if (ch === '/' && rawLine[i + 1] === '/') break;
      if (ch === '/' && rawLine[i + 1] === '*') { state.inBlock = true; i += 2; continue; }
      if (ch === '{') { state.templateExprDepth += 1; out += ch; i += 1; continue; }
      if (ch === '}') {
        state.templateExprDepth -= 1;
        if (state.templateExprDepth <= 0) {
          state.templateExprDepth = 0;
          out += ' ';
          i += 1;
          mode = 'tpl';
          continue;
        }
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state.inBlock) {
      if (ch === '*' && rawLine[i + 1] === '/') { state.inBlock = false; i += 2; }
      else i += 1;
      continue;
    }
    if (state.quote) {
      out += ch;
      if (ch === '\\' && i + 1 < rawLine.length) { out += rawLine[i + 1]; i += 2; continue; }
      if (ch === state.quote) state.quote = null;
      i += 1;
      continue;
    }
    // Java text blocks (""" ... """) span lines; JS/TS has no such literal, so
    // stray triple quotes must not swallow later imports.
    if (state.allowTriple && rawLine.slice(i, i + 3) === '"""') {
      state.triple = '"""';
      out += '"""';
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") { state.quote = ch; out += ch; i += 1; continue; }
    if (ch === '`') {
      state.quote = '`';
      state.templateExprDepth = 0;
      state.templateBuffer = '';
      state.templateHasExpr = false;
      i += 1;
      mode = 'tpl';
      continue;
    }
    if (ch === '/' && rawLine[i + 1] === '/') break;
    if (ch === '/' && rawLine[i + 1] === '*') { state.inBlock = true; i += 2; continue; }
    out += ch;
    i += 1;
  }
  // Single/double quoted literals cannot span lines in JS/TS/Java.
  if (state.quote && state.quote !== '`') state.quote = null;
  if (state.innerQuote) state.innerQuote = null;
  return out;
}
function stripPyComments(rawLine, state) {
  let out = '';
  let quote = null;
  let i = 0;
  while (i < rawLine.length) {
    if (state.triple) {
      if (rawLine.slice(i, i + 3) === state.triple) { state.triple = null; i += 3; continue; }
      if (rawLine[i] === '\\') { i += 2; continue; }
      i += 1;
      continue;
    }
    const ch = rawLine[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < rawLine.length) { out += rawLine[i + 1]; i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (rawLine.slice(i, i + 3) === '"""' || rawLine.slice(i, i + 3) === "'''") {
      state.triple = rawLine.slice(i, i + 3);
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; i += 1; continue; }
    if (ch === '#') break;
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Prepare Python comment-stripped logical lines: a parenthesized
 * `from ..infra import (\n db,\n)` statement is joined into one line so its
 * imported names are parsed (walkthrough TC-02).
 */
function preparePyLines(text) {
  const out = [];
  let buf = null;
  let depth = 0;
  const state = { triple: null };
  const addDepth = (line) => {
    for (let k = 0; k < line.length; k += 1) {
      if (line[k] === '(') depth += 1;
      else if (line[k] === ')') depth -= 1;
    }
  };
  for (const raw of text.split(/\r?\n/)) {
    let line = stripPyComments(raw, state);
    if (buf !== null) {
      const ends = /\\\s*$/.test(line);
      const content = ends ? line.replace(/\\\s*$/, '') : line;
      buf += ' ' + content;
      addDepth(content);
      if (ends) continue;
      if (depth <= 0) { out.push(buf); buf = null; }
      continue;
    }
    if (/^\s*from\s+\S+\s+import\b/.test(line)) {
      const ends = /\\\s*$/.test(line);
      if (ends) line = line.replace(/\\\s*$/, '');
      const before = depth;
      depth = 0;
      addDepth(line);
      const d = depth;
      depth = before; // reset temp, use local below
      if (d > 0 || ends) { buf = line; depth = d; continue; }
      depth = 0;
    }
    out.push(line);
  }
  if (buf !== null) out.push(buf);
  return out;
}


/**
 * Prepare comment-stripped logical lines for JS/TS/Java. A multi-line
 * `import {\n x\n} from "..."` (or `export { ... } from`) is joined so the
 * specifier is parsed (walkthrough AR-01).
 */
function netBraceDepth(line) {
  let d = 0;
  for (const ch of line) {
    if (ch === '{' || ch === '(' || ch === '[') d += 1;
    else if (ch === '}' || ch === ')' || ch === ']') d -= 1;
  }
  return d;
}

/** Does this line start an import/export statement that continues below? */
function statementNeedsContinuation(line, nextLine) {
  const trimmed = line.trim();
  if (!/^(import|export)\b/.test(trimmed)) return false;
  if (/\bfrom\s*["'`]/.test(trimmed) || /^import\s*["'`]/.test(trimmed)) return false;
  if (/^export\s+(default|const|let|var|function|class|async)\b/.test(trimmed)) return false;
  if (netBraceDepth(line) > 0) return true;
  if (/\bfrom\s*$/.test(trimmed)) return true;
  if (/^import\b/.test(trimmed) && !/;\s*$/.test(trimmed)) return true;
  if (/^export\s+(type\s+)?[{*]/.test(trimmed)) {
    if (nextLine !== undefined && /^from\s*["'`]/.test(nextLine.trim())) return true;
    if (/[};]\s*$/.test(trimmed)) return false;
    return true;
  }
  return false;
}

function prepareJsLines(text, ext) {
  const state = { inBlock: false, quote: null, triple: null, allowTriple: ext === 'java', templateExprDepth: 0, innerQuote: null, templateBuffer: '', templateHasExpr: false };
  const stripped = text.split(/\r?\n/).map((raw) => stripCLikeComments(raw, state));
  const out = [];
  let pending = null;
  let depth = 0;
  for (let idx = 0; idx < stripped.length; idx += 1) {
    const line = stripped[idx];
    if (pending !== null) {
      pending += ' ' + line;
      depth += netBraceDepth(line);
      if (depth <= 0) { out.push(pending); pending = null; depth = 0; }
      continue;
    }
    if (statementNeedsContinuation(line, stripped[idx + 1])) {
      pending = line;
      depth = netBraceDepth(line);
      continue;
    }
    out.push(line);
  }
  if (pending !== null) out.push(pending);
  return out;
}
function extractJsSpecs(line) {
  const specs = [];
  let unresolved = false;
  const n = line.length;
  let i = 0;
  const isId = (c) => /[A-Za-z0-9_$]/.test(c);
  const skipWs = (idx) => { let p = idx; while (p < n && /\s/.test(line[p])) p += 1; return p; };
  const isQuote = (c) => c === '"' || c === "'" || c === '`';
  const readString = (start) => {
    const q = line[start];
    let j = start + 1;
    let val = '';
    while (j < n) {
      const c = line[j];
      if (c === '\\') { val += line[j + 1] || ''; j += 2; continue; }
      if (c === q) return { value: val, end: j + 1 };
      val += c;
      j += 1;
    }
    return { value: val, end: n };
  };
  const scanForFrom = (start) => {
    let p = start;
    while (p < n) {
      const cc = line[p];
      if (isQuote(cc)) { p = readString(p).end; continue; }
      if (cc === ';') return null;
      if (isId(cc) && (p === 0 || !isId(line[p - 1]))) {
        let e = p;
        while (e < n && isId(line[e])) e += 1;
        const w = line.slice(p, e);
        if (w === 'from') {
          let q = e;
          while (q < n && /\s/.test(line[q])) q += 1;
          if (isQuote(line[q])) {
            const s = readString(q);
            return { value: s.value, end: s.end };
          }
        }
        p = e;
        continue;
      }
      p += 1;
    }
    return null;
  };
  const readTemplate = (start) => {
    const inner = [];
    let subUnresolved = false;
    let j = start + 1;
    while (j < n) {
      const tc = line[j];
      if (tc === '\\') { j += 2; continue; }
      if (tc === '`') return { specs: inner, unresolved: subUnresolved, end: j + 1 };
      if (tc === '$' && line[j + 1] === '{') {
        let depth = 1;
        let q = j + 2;
        const exprStart = q;
        while (q < n && depth > 0) {
          const cc = line[q];
          if (cc === '"' || cc === "'" || cc === '`') { q = readString(q).end; continue; }
          if (cc === '{') depth += 1;
          else if (cc === '}') { depth -= 1; if (depth === 0) break; }
          q += 1;
        }
        const expr = line.slice(exprStart, q);
        if (expr) {
          const r = extractJsSpecs(expr);
          inner.push(...r.specs);
          if (r.unresolved) subUnresolved = true;
        }
        j = q + 1;
        continue;
      }
      j += 1;
    }
    return { specs: inner, unresolved: subUnresolved, end: n };
  };
  while (i < n) {
    const c = line[i];
    if (c === '`') {
      const tpl = readTemplate(i);
      specs.push(...tpl.specs);
      if (tpl.unresolved) unresolved = true;
      i = tpl.end;
      continue;
    }
    if (c === '"' || c === "'") { i = readString(i).end; continue; }
    if (isId(c) && (i === 0 || (!isId(line[i - 1]) && line[i - 1] !== '.'))) {
      let j = i;
      while (j < n && isId(line[j])) j += 1;
      const word = line.slice(i, j);
      if (word === 'require') {
        let k = j;
        while (k < n && /\s/.test(line[k])) k += 1;
        if (line[k] === '(') {
          k += 1;
          while (k < n && /\s/.test(line[k])) k += 1;
          if (isQuote(line[k])) {
            const q = line[k];
            const s = readString(k);
            const after = skipWs(s.end);
            if ((q === '`' && s.value.includes('${')) || line[after] === '+') unresolved = true;
            else specs.push(s.value);
            i = s.end;
            continue;
          }
          // `require(require.resolve('pkg', { paths: [...] }))` is a computed
          // call at the AST level, but its specifier is a static string. Treat
          // it like a direct require so a resolved external package (or a
          // resolved local module) does not look like an uncheckable dynamic
          // edge; a genuinely computed expression still marks the coverage gap.
          const resolveCall = /^require\s*\.\s*resolve\s*\(/.exec(line.slice(k));
          if (resolveCall) {
            let p = k + resolveCall[0].length;
            while (p < n && /\s/.test(line[p])) p += 1;
            if (isQuote(line[p])) {
              const q = line[p];
              const s = readString(p);
              const after = skipWs(s.end);
              if (!((q === '`' && s.value.includes('${')) || line[after] === '+')) {
                specs.push(s.value);
                i = s.end;
                continue;
              }
            }
          }
          // computed require(...) — cannot resolve; surface as a coverage gap
          // rather than silently ignoring the edge (walkthrough SEC-02).
          unresolved = true;
        }
      } else if (word === 'import') {
        let k = j;
        while (k < n && /\s/.test(line[k])) k += 1;
        if (isQuote(line[k])) { const s = readString(k); specs.push(s.value); i = s.end; continue; }
        if (line[k] === '(') {
          let k2 = k + 1;
          while (k2 < n && /\s/.test(line[k2])) k2 += 1;
          if (isQuote(line[k2])) {
            const q = line[k2];
            const s = readString(k2);
            const after = skipWs(s.end);
            if ((q === '`' && s.value.includes('${')) || line[after] === '+') unresolved = true;
            else specs.push(s.value);
            i = s.end;
            continue;
          }
          unresolved = true;
        } else {
          const found = scanForFrom(k);
          if (found) { specs.push(found.value); i = found.end; continue; }
        }
      } else if (word === 'export') {
        const found = scanForFrom(j);
        if (found) { specs.push(found.value); i = found.end; continue; }
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return { specs, unresolved };
}
function scanFile(file, text, rows, index, coverage) {
  const srcInfo = resolveLayer(file, rows, index.files);
  const src = srcInfo.layer;
  if (!src) return [];
  const findings = [];
  const ext = path.extname(file).slice(1).toLowerCase();
  const pyMode = ext === 'py';
  // Logical lines: Python joins parenthesized imports; JS/TS/Java joins
  // multi-line import/export statements and strips comments with persistent
  // string state.
  const lines = pyMode ? preparePyLines(text) : prepareJsLines(text, ext);
  for (const line of lines) {
    if (!line.trim()) continue;
    if (ext === 'py') {
      const pyImportLine = /^[ \t]*import\s+(.+)$/.exec(line);
      const pyFrom = /^[ \t]*from\s+(\.*)([A-Za-z_][A-Za-z0-9_.]*)?\s+import\s+(.+)$/.exec(line);
      let pyTargets = [];
      let pyInternalUnresolved = false;
      if (pyImportLine) {
        const mods = pyImportLine[1]
          .split(',')
          .map((x) => x.trim().split(/\s+as\s+/)[0].trim())
          .filter(Boolean);
        for (const mod of mods) {
          const resolved = resolvePyTargets(file, '', mod, [], index);
          pyTargets.push(...resolved);
          if (resolved.length === 0 && index.pyTop.has(mod.split('.')[0])) pyInternalUnresolved = true;
        }
      } else if (pyFrom) {
        const names = pyFrom[3]
          .replace(/[()]/g, '')
          .split(',')
          .map((x) => x.trim().split(/\s+as\s+/)[0].trim())
          .filter(Boolean);
        pyTargets = resolvePyTargets(file, pyFrom[1], pyFrom[2] || '', names, index);
        if (pyTargets.length === 0) {
          const mod = pyFrom[2] || '';
          const internal = Boolean(pyFrom[1])
            || (mod && index.pyTop.has(mod.split('.')[0]))
            || names.some((n) => n !== '*' && index.pyTop.has(n.split('.')[0]));
          if (internal) pyInternalUnresolved = true;
        }
      }
      if (pyInternalUnresolved && coverage) coverage.unresolvedImports += 1;
      if (pyTargets.length > 0) {
        for (const tgt of pyTargets) {
          const tInfo = resolveLayer(tgt, rows, index.files);
          if (!tInfo.layer || tInfo.layer === src) continue;
          recordEdge(findings, rows, file, src, tInfo.layer, tgt, tInfo.resolved);
        }
        continue;
      }
      if (pyImportLine || pyFrom) continue;
    }
    if (ext === 'java') {
      const javaImport = /^[ \t]*import\s+(?:static\s+)?([A-Za-z_][A-Za-z0-9_.]*)(\.\*)?\s*;/.exec(line);
      if (javaImport) {
        const wildcard = Boolean(javaImport[2]);
        const targets = [];
        if (wildcard) {
          const prefix = javaImport[1];
          for (const [k, v] of index.java) {
            if (k === prefix || k.startsWith(`${prefix}.`)) targets.push(v);
          }
        } else {
          let probe = javaImport[1];
          while (!index.java.has(probe) && probe.includes('.')) probe = probe.slice(0, probe.lastIndexOf('.'));
          const tgt = index.java.get(probe);
          if (tgt) targets.push(tgt);
        }
        if (targets.length === 0 && coverage) {
          const first = javaImport[1].split('.')[0];
          if (index.javaTop.has(first)) coverage.unresolvedImports += 1;
        }
        for (const tgt of targets) {
          const tInfo = resolveLayer(tgt, rows, index.files);
          if (!tInfo.layer || tInfo.layer === src) continue;
          recordEdge(findings, rows, file, src, tInfo.layer, tgt, tInfo.resolved);
        }
        continue;
      }
    }
    if (ext === 'rs') {
      // #1189: Rust `use crate::...` imports. Bare `crate::a::b::Item` resolves
      // to the first indexed module prefix (a.rs or a/b.rs).
      const useRe = /(?:pub\s+)?use\s+crate::([A-Za-z0-9_:{},* \t]+)/g;
      let rm;
      while ((rm = useRe.exec(line)) !== null) {
        let spec = rm[1].replace(/::\{.*$/, '').replace(/::\*$/, '').replace(/\*$/, '').trim();
        let dotted = spec.replace(/::/g, '.');
        while (dotted && !index.rs.has(dotted)) {
          const cut = dotted.lastIndexOf('.');
          if (cut === -1) break;
          dotted = dotted.slice(0, cut);
        }
        if (!dotted || !index.rs.has(dotted)) continue;
        const tgt = index.rs.get(dotted);
        const tInfo = resolveLayer(tgt, rows, index.files);
        if (!tInfo.layer || tInfo.layer === src) continue;
        recordEdge(findings, rows, file, src, tInfo.layer, tgt, tInfo.resolved);
      }
      continue;
    }
    if (!['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts'].includes(ext)) continue;
    const parsed = extractJsSpecs(line);
    if (parsed.unresolved && coverage) coverage.unresolvedDynamic += 1;
    for (const spec of parsed.specs) {
      const tgt = resolveSpec(file, spec);
      if (!tgt) continue;
      const tInfo = resolveLayer(tgt, rows, index.files);
      if (!tInfo.layer || tInfo.layer === src) continue;
      recordEdge(findings, rows, file, src, tInfo.layer, tgt, tInfo.resolved);
    }
  }
  return findings;
}
function loadBaseline() {
  try {
    const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    return new Set((parsed.accepted || []).map((e) => (typeof e === 'string' ? e : [e.file, e.from, e.to, e.imports].join('\t'))));
  } catch {
    return null;
  }
}

if (!fs.existsSync(CONFIG_PATH)) {
  if (process.env.XP_GATE_LAYER_CONFIG) {
    // An explicit operator config that is missing fails closed (exit 2), even
    // when the checker is invoked directly — the caller's no-config skip path
    // must not downgrade it (walkthrough AR-02).
    verdict(2, `❌ BLOCKED - XP_GATE_LAYER_CONFIG points to a missing config (${CONFIG}).`, 'layer_config_missing');
  }
  verdict(3, `⚠️  No layer config (${CONFIG}) — layer boundaries NOT checked.`, 'no_layer_config');
}
const rows = parseConfig(CONFIG_PATH);
if (!rows.length) verdict(2, `❌ BLOCKED - ${CONFIG} exists but declares no usable layers.`, 'layer_config_unparsable');
const layerCount = rows.length;
const files = collectFiles();
if (!files.length) verdict(3, `⚠️  No source files under ${SCAN_ROOT} — layer boundaries NOT checked.`, 'no_source_files');
const index = buildIndex(files);
let seen = 0;
let classified = 0;
const unparsedLangs = new Set();
let unparsedCount = 0;
let unreadableCount = 0;
const unreadableFiles = [];
const coverage = { unresolvedDynamic: 0, unresolvedImports: 0 };
let rootReal = path.resolve(SCAN_ROOT);
try { rootReal = fs.realpathSync(rootReal); } catch { /* keep resolved path */ }
const findings = [];
for (const f of files) {
  const ext = path.extname(f).slice(1).toLowerCase();
  const inLayer = layerOf(f, rows, index.files);
  seen += 1;
  if (inLayer) {
    classified += 1;
    if (!PARSED_EXTS.has(ext)) { unparsedCount += 1; unparsedLangs.add(ext); }
  }
  const full = path.join(SCAN_ROOT, f);
  let text = null;
  try {
    // Confine reads: a tracked symlink must not escape the scan root
    // (walkthrough SEC-03).
    const real = fs.realpathSync(full);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new Error('outside scan root');
    }
    text = fs.readFileSync(full, 'utf8');
  } catch {
    text = null;
  }
  if (text === null) {
    if (inLayer) { unreadableCount += 1; unreadableFiles.push(f); }
    continue;
  }
  if (!PARSED_EXTS.has(ext)) continue;
  findings.push(...scanFile(f, text, rows, index, coverage));
}
function coverageGapText() {
  const parts = [];
  if (unreadableCount > 0) {
    const sample = unreadableFiles.slice(0, 5).join(', ');
    parts.push(`${unreadableCount} classified file(s) could not be read or resolve outside the scan root (${sample}${unreadableFiles.length > 5 ? ', ...' : ''})`);
  }
  if (coverage.unresolvedDynamic > 0) {
    parts.push(`${coverage.unresolvedDynamic} computed dynamic import/require specifier(s) could not be resolved`);
  }
  if (coverage.unresolvedImports > 0) {
    parts.push(`${coverage.unresolvedImports} internal Python/Java import(s) could not be resolved to a scanned file`);
  }
  if (unparsedCount > 0) {
    parts.push(`${unparsedCount} classified file(s) use language(s) this checker cannot parse (${[...unparsedLangs].sort().join(', ')})`);
  }
  return parts.join('; ');
}
function coverageGapReason() {
  if (unreadableCount > 0) return 'layer_source_unreadable';
  if (coverage.unresolvedDynamic > 0) return 'layer_dynamic_import_unresolved';
  if (coverage.unresolvedImports > 0) return 'layer_import_unresolved';
  return 'layer_languages_unparsed';
}
if (findings.length === 0) {
  if (classified === 0) {
    verdict(3, `⚠️  0 of ${seen} scanned file(s) match any of the ${layerCount} declared layer(s) — nothing was actually checked.`, 'layer_config_matches_no_files');
  }
  const gap = coverageGapText();
  if (gap) {
    verdict(3, `⚠️  ${gap} — layer boundaries NOT fully checked.`, coverageGapReason());
  }
  verdict(0, `✅ Layer boundaries verified (${layerCount} layers, ${classified} file(s) classified, 0 violations).`, 'layers_checked');
}
const total = findings.length;
let newFindings = findings;
// Raw/policy-off inventory reports every violation; a baseline must not hide
// existing debt (and a malformed baseline is irrelevant when it is not read).
const policyOff = process.env.XP_GATE_POLICY_MODE === 'off';
const known = !policyOff && fs.existsSync(BASELINE_PATH) ? loadBaseline() : null;
if (!policyOff && fs.existsSync(BASELINE_PATH) && !known) verdict(2, `❌ BLOCKED - ${BASELINE} exists but cannot be parsed (fail-closed).`, 'layer_baseline_unreadable');
if (known) newFindings = findings.filter((f) => !known.has([f[0], f[1], f[2], f[3]].join('\t')));
if (newFindings.length === 0) {
  const gap = coverageGapText();
  if (gap) {
    verdict(
      3,
      `⚠️  ${total} layer violation(s), all in baseline — no new violations; ${gap} — layer boundaries NOT fully checked.`,
      coverageGapReason(),
    );
  }
  verdict(3, `⚠️  ${total} layer violation(s), all in baseline — no new violations.`, 'layers_checked_baselined');
}
const forbiddenSeen = newFindings.filter((f) => f[4] === 'forbidden').length;
say(`❌ BLOCKED - ${newFindings.length} new layer violation(s) (of ${total} total):`);
for (const f of newFindings.slice(0, 10)) {
  const suffix = f[4] === 'forbidden' ? '  (forbiddenImports)' : '';
  say(`   - ${f[0]}  [${f[1]} -> ${f[2]}]  imports ${f[3]}${suffix}`);
}
if (newFindings.length > 10) say(`   ... and ${newFindings.length - 10} more`);
if (forbiddenSeen > 0) say('   Some edges are listed in a layer\'s forbiddenImports, an explicit denial.');
const gapText = coverageGapText();
if (gapText) say(`   NOTE: ${gapText} — layer boundaries NOT fully checked.`);
say('   A layer may import only what its allowedImports lists.');
say(`   To accept an existing violation, record it in ${BASELINE}.`);
verdict(1, '', forbiddenSeen > 0 ? 'layer_violation_forbidden_import' : 'layer_violation_unlisted_import');
