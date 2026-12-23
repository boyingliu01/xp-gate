/**
 * L2 scan: functions whose AST SHAPE is identical once identifiers are folded
 * to `ID`, with string/number literals kept.
 *
 * Produced the "L2" half of #927. Also a DIAGNOSTIC, not a gate: structure says
 * nothing about intent, and the 33 groups it reports include pairs that should
 * NOT be merged (`fail` in two files differs only by its error prefix, and that
 * prefix is the reason each exists).
 *
 * Run: node docs/analysis/scan-duplicate-structure.cjs
 *
 * Requires the TypeScript compiler, resolved from this repo's node_modules.
 */
// L2: AST 结构相同、仅标识符不同 的函数对
const { enumerateTracked } = require('../../src/npm-package/lib/enumerate-tracked.cjs');
const fs = require('node:fs');
const ts = require('typescript');

/** Minimum AST-shape length for a function to be reported as a candidate. */
const MIN_FUNCTION_SHAPE_LENGTH = 150;

/** Whether a tracked path is a scannable source file (not test/mirror/coverage). */
function isScannableFile(f) {
  return /\.(ts|tsx|js|mjs|cjs)$/.test(f)
    && !/\.test\.|\.spec\.|__tests__|__fixtures__/.test(f)
    && !f.startsWith('src/npm-package/')
    && !f.startsWith('coverage/');
}

const files = (enumerateTracked(process.cwd()) ?? []).filter(isScannableFile);

function shape(node) {
  const p = [];
  (function w(x) {
    if (ts.isIdentifier(x)) { p.push('ID'); return; }
    if (ts.isStringLiteral(x)) { p.push('S:' + x.text.slice(0, 30)); return; }
    if (ts.isNumericLiteral(x)) { p.push('N:' + x.text); return; }
    p.push(ts.SyntaxKind[x.kind]);
    ts.forEachChild(x, w);
  })(node);
  return p.join(',');
}

const fns = [];
for (const f of files) {
  let src; try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
  const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true);
  (function v(n) {
    if (ts.isFunctionDeclaration(n) && n.body && n.name) {
      const s = shape(n.body);
      if (s.length > MIN_FUNCTION_SHAPE_LENGTH) {
        fns.push({ f, line: sf.getLineAndCharacterOfPosition(n.pos).line + 1, name: n.name.text, shape: s, len: s.length });
      }
    }
    ts.forEachChild(n, v);
  })(sf);
}

const by = new Map();
for (const fn of fns) {
  (by.get(fn.shape) ?? by.set(fn.shape, []).get(fn.shape)).push(fn);
}
const dups = [...by.values()].filter(g => g.length > 1);
console.log(`L2: ${files.length} 文件 / ${fns.length} 函数 / 结构重复 ${dups.length} 组\n`);
for (const g of dups) {
  const cross = new Set(g.map(x => x.f)).size > 1;
  console.log(`[${g.length}x, ${cross ? '跨文件' : '同文件'}, 形状${g[0].len}]`);
  for (const x of g) console.log(`      ${x.name}  ${x.f}:${x.line}`);
  console.log();
}
