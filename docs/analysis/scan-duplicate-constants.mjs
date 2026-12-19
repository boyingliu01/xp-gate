/**
 * L1 scan: the same `CONST NAME = VALUE` defined in more than one file.
 *
 * Produced the "L1" half of #927. This is a DIAGNOSTIC, not a gate: it was
 * evaluated for that role and rejected, because ~20% of what it reports is a
 * legitimate repeat (path helpers, argv probes) and a gate with a 20% false
 * positive rate trains people to bypass it (#924).
 *
 * Run: node docs/analysis/scan-duplicate-constants.mjs
 *
 * Scope excludes tests, fixtures, the src/npm-package mirrors (byte-identical by
 * construction, so they would double every hit) and coverage output.
 */
// L1: 同一 NAME = VALUE 跨文件重复（多语言）
import { createRequire } from 'node:module';
const requireCjs = createRequire(import.meta.url);
const { enumerateTracked } = requireCjs('../../src/npm-package/lib/enumerate-tracked.cjs');

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Tracked paths via the shared enumerator (#937). */
function trackedPaths() {
  return enumerateTracked(process.cwd()) ?? [];
}

/** Whether a tracked path is a scannable source file (not test/mirror/coverage). */
function isScannableFile(f) {
  return /\.(ts|tsx|js|mjs|cjs)$/.test(f)
    && !/\.test\.|\.spec\.|__tests__|__fixtures__/.test(f)
    && !f.startsWith('src/npm-package/')
    && !f.startsWith('coverage/');
}

const files = trackedPaths().filter(isScannableFile);

const decl = /^\s*(?:export\s+)?(?:const|let|var|static\s+readonly)\s+([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=\s*(.+?);?\s*$/;
/** Record one constant declaration line into the duplicate map. */
function recordDeclaration(line, i, f) {
  const m = line.match(decl); if (!m) return;
  const val = m[2].trim();
  if (/path\.(resolve|join|dirname)|process\.(argv|env)|require\.main/.test(val)) return; // 噪音
  const key = `${m[1]} = ${val}`;
  (map.get(key) ?? map.set(key, []).get(key)).push(`${f}:${i + 1}`);
}

const map = new Map();
for (const f of files) {
  let src; try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
  src.split('\n').forEach((line, i) => recordDeclaration(line, i, f));
}
const dups = [...map.entries()].filter(([, l]) => l.length > 1)
  .sort((a, b) => b[1].length - a[1].length);
console.log(`L1: 扫描 ${files.length} 文件，跨文件重复常量 ${dups.length} 组\n`);
for (const [k, l] of dups) {
  console.log(`[${l.length}x] ${k.length > 90 ? k.slice(0, 90) + '…' : k}`);
  for (const loc of l) console.log(`      ${loc}`);
  console.log();
}
