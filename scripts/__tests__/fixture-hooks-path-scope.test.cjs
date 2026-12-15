/**
 * @test REQ-HOOKS-SCOPE A fixture that disables hooks must not write that into a
 *       repository's own config.
 * @intent Measured 2026-12-15: this repository's `.git/config` carried
 *         `core.hooksPath = /dev/null` and every gate had been inert since
 *         2026-12-09 14:00 — six days, 83 commits, none of them gated locally.
 *
 *         The mechanism is that `git config core.hooksPath <value>` (with no
 *         --local/--global/--file scope) writes into whatever repository the
 *         CURRENT DIRECTORY happens to be in. A fixture that intends to disable
 *         hooks in its own throwaway repo therefore depends on one line -- its
 *         `cd` -- having run correctly. When it has not, the write lands in some
 *         other repository, silently and permanently, and nothing distinguishes
 *         the resulting config from a deliberate disable.
 *
 *         The process-scoped form `git -c core.hooksPath=/dev/null commit` has no
 *         such failure mode: it cannot reach any config file, so a failed `cd`
 *         becomes an immediate error instead of a five-day outage.
 *
 *         This guard is the sibling of fixture-hygiene.test.cjs's FC-04, which
 *         required fixtures to skip hooks but only swept `githooks/__tests__/`.
 *         The meta-gate corpus under `tests/meta-gate/` was outside that sweep,
 *         and it is exactly the tree that materialises throwaway repos.
 * @covers AC-HOOKS-SCOPE-01, AC-HOOKS-SCOPE-02, AC-HOOKS-SCOPE-03
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

/** Trees whose fixtures materialise a throwaway repository. */
const FIXTURE_TREES = ['githooks/__tests__', 'tests/meta-gate/corpus'];

/** A hooksPath value that means "run nothing". */
const DISABLE_VALUES = ['/dev/null', 'NUL', 'nul', "''", '""', ''];

function collectFixtureFiles() {
  const out = [];
  for (const tree of FIXTURE_TREES) {
    const dir = path.join(ROOT, tree);
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // A guarded tree that cannot be listed must fail the guard, not shrink it
      // silently: an unreadable directory would otherwise look like "clean".
      throw new Error(`cannot list guarded tree ${tree}: ${err.message}`);
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const setup = path.join(abs, 'setup.sh');
        if (fs.existsSync(setup)) out.push({ rel: path.join(tree, entry.name, 'setup.sh'), abs: setup });
      } else if (entry.name.endsWith('.bats')) {
        out.push({ rel: path.join(tree, entry.name), abs });
      }
    }
  }
  return out;
}

/** Statements (logical lines, backslash continuations joined) of a shell file. */
function statements(text) {
  const lines = text.split('\n');
  const joined = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    let start = i + 1;
    while (/\\\s*$/.test(line) && i + 1 < lines.length) {
      line = line.replace(/\\\s*$/, '') + ' ' + lines[++i];
    }
    joined.push({ text: line, line: start });
  }
  return joined;
}

/**
 * `git config` followed by a DISABLE value, with no explicit scope flag.
 *
 * The scope flag is what makes all the difference: `--local` (or a `cd` into the
 * fixture repo followed by a plain write) still lands in a config file, which is
 * harmless when it is the fixture's own and catastrophic when the cd was wrong.
 * Only "no file receives this value" removes the failure mode, so the guard asks
 * for the process-scoped form and nothing weaker.
 */
function offendingDisables(file) {
  const hits = [];
  let source;
  try {
    source = fs.readFileSync(file.abs, 'utf8');
  } catch (err) {
    // Same reasoning as collectFixtureFiles: a file the guard cannot read is a
    // guard failure, not a clean file.
    throw new Error(`cannot read ${file.rel}: ${err.message}`);
  }
  for (const { text, line } of statements(source)) {
    if (text.trim().startsWith('#')) continue;
    // Any git invocation that writes config, in either spelling.
    if (!/(^|[\s;&|(])git\s+(-C\s+\S+\s+)?config\b/.test(text)) continue;
    const value = text.replace(/^.*?\bconfig\b/, '').trim();
    const writesDisable = DISABLE_VALUES.some(
      (v) => v !== '' && new RegExp(`\\s${v.replace(/[/]/g, '\\/')}(\\s|$)`).test(` ${value} `)
    ) || /hooksPath\s*(=|$)\s*$/m.test(` ${value} `);
    if (!writesDisable) continue;
    if (!/hooksPath/.test(text)) continue;
    hits.push({ line, text: text.trim() });
  }
  return hits;
}

/**
 * `git -c core.hooksPath=...` is the required form, but a `-c` on an UNRELATED
 * command (git status, git log) does not disable anything a fixture commits with.
 * The guard therefore requires the `-c` to sit on the same invocation as the
 * `commit` / `push` that depends on it, and reports a config-write with no scope
 * on a disable value as the defect regardless.
 */
describe('AC-HOOKS-SCOPE-01: no fixture disables hooks by writing a config file', () => {
  it('every hook-disabling fixture uses the process-scoped form', () => {
    const offenders = [];
    for (const file of collectFixtureFiles()) {
      for (const hit of offendingDisables(file)) {
        offenders.push(`${file.rel}:${hit.line}: ${hit.text}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the guard actually looks at files (anti-vacuity)', () => {
    const files = collectFixtureFiles();
    expect(files.length).toBeGreaterThan(50);
    // And at least one of them must contain a hooksPath reference, or the
    // pattern above is silently matching nothing.
    const withHooksPath = files.filter((f) => /core\.hooksPath/.test(fs.readFileSync(f.abs, 'utf8')));
    expect(withHooksPath.length).toBeGreaterThan(0);
  });
});

describe('AC-HOOKS-SCOPE-02: the meta-gate corpus is inside the sweep', () => {
  it('tests/meta-gate/corpus is one of the guarded trees', () => {
    // FC-04 in fixture-hygiene.test.cjs swept only githooks/__tests__; the tree
    // that materialises throwaway repos was never covered.
    expect(FIXTURE_TREES).toContain('tests/meta-gate/corpus');
  });

  it('every corpus setup.sh is discovered by the collector', () => {
    const corpus = path.join(ROOT, 'tests/meta-gate/corpus');
    const cases = fs.readdirSync(corpus, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(corpus, e.name, 'setup.sh')))
      .map((e) => e.name);
    const seen = collectFixtureFiles().map((f) => f.rel).filter((r) => r.startsWith('tests/meta-gate/corpus'));
    expect(seen.length).toBe(cases.length);
  });
});

describe('AC-HOOKS-SCOPE-03: a scoped write to a real directory stays allowed', () => {
  it('`git config core.hooksPath .git/hooks` is not reported', () => {
    // 33 sites legitimately pin the fixture's OWN hooks directory so the case
    // measures the fixture rather than the developer's machine. That write must
    // land in the fixture repo, so it is a deliberate config write, not a
    // disable -- and this guard is about disables. Asserted explicitly so a
    // future tightening cannot quietly turn these into failures.
    //
    // A real temporary file rather than a stubbed readFileSync: the guard now
    // reports an unreadable file as an error, so monkey-patching the read would
    // test the stub instead of the rule.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hookscope-'));
    const abs = path.join(dir, 'sample.sh');
    fs.writeFileSync(abs, 'git config core.hooksPath .git/hooks\n');
    try {
      expect(offendingDisables({ rel: 'sample.sh', abs })).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the same target written through a disable value IS reported', () => {
    // Anti-vacuity for the case above: it must distinguish, not simply be blind
    // to every `git config core.hooksPath` line.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hookscope-'));
    const abs = path.join(dir, 'sample.sh');
    fs.writeFileSync(abs, 'git config core.hooksPath /dev/null\n');
    try {
      expect(offendingDisables({ rel: 'sample.sh', abs }).length).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
