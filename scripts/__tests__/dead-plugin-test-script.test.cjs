/**
 * @test REQ-486
 * @intent scripts/test-plugins.sh 在 Windows/Git Bash 必然假失败且无调用方，与全绿的
 *         .mjs 孪生构成永久红的守卫负资产；删除后必须没有任何现役文件再引用它（#486）
 * @covers AC-486-01, AC-486-02, AC-486-03
 */
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const TEXT_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.json', '.md', '.yml', '.yaml', '.sh']);
// gitignored scratch dirs: their contents are never part of the repo, so a note
// a developer left in one is not a live reference. `.delphi-work` holds review
// inputs and diffs during a sprint and was the actual cause of a spurious hit.
const SKIPPED_DIRS = new Set([
  'node_modules', '.stryker-tmp', 'dist', '.git',
  '.sprint-state', '.xp-gate', '.delphi-work', '.worktrees', '.sprint-history',
  // `.agent-tmp` is an ignored scratch tree, and `.agents` holds the DSH
  // agent's worktrees — other checkouts of this repository, not references in
  // this one. Both were measured producing phantom hits (18 paths, all under
  // `.agents/worktrees/`) on 2026-12-26.
  '.agent-tmp',
]);

// docs/plans/*, CHANGELOG and evidence artifacts record what happened; they are
// not live references and must not fail this guard.
const EXEMPT_PATHS = [
  'docs' + path.sep,
  'CHANGELOG.md',
  '.code-walkthrough-result.json',
  '.qoder' + path.sep,
  // REQ-486 describes the deletion, so it necessarily names the script.
  'specification.yaml',
  // This guard necessarily names the script it forbids.
  'scripts' + path.sep + '__tests__' + path.sep + 'dead-plugin-test-script.test.cjs',
];

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read directory ${dir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      // `.agents/worktrees` is the DSH agent's worktree root (other checkouts of
      // this repo, not references in this one). `.agents/` itself is still
      // walked: it can hold tracked skills/content.
      if (entry.name === 'worktrees' && path.basename(dir) === '.agents') continue;
      yield* walk(path.join(dir, entry.name));
      continue;
    }
    if (entry.isFile()) yield path.join(dir, entry.name);
  }
}

function liveFilesReferencing(name) {
  const hits = [];
  for (const file of walk(repoRoot)) {
    if (!TEXT_EXTENSIONS.has(path.extname(file))) continue;
    const relative = path.relative(repoRoot, file);
    if (EXEMPT_PATHS.some((exempt) => relative.startsWith(exempt))) continue;
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (content.includes(name)) hits.push(relative);
  }
  return hits;
}

describe('dead plugin-test script (#486)', () => {
  it('leaves no scripts/test-plugins.sh behind', () => {
    expect(fs.existsSync(path.join(repoRoot, 'scripts', 'test-plugins.sh'))).toBe(false);
  });

  it('keeps the cross-platform twin that replaces it', () => {
    // Anti-vacuity: deleting both halves would also satisfy the first check.
    expect(fs.existsSync(path.join(repoRoot, 'scripts', 'test-plugins.mjs'))).toBe(true);
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:plugins']).toContain('test-plugins.mjs');
  });

  it.each(['AGENTS.md', path.join('plugins', 'AGENTS.md')])(
    'points %s at the twin instead of the deleted script',
    (relativeDoc) => {
      const doc = fs.readFileSync(path.join(repoRoot, relativeDoc), 'utf8');
      expect(doc).toContain('test-plugins.mjs');
      expect(doc).not.toContain('test-plugins.sh');
    }
  );

  it('has no remaining live reference to the deleted script', () => {
    const hits = liveFilesReferencing('test-plugins.sh');
    // Anti-vacuity: the scan really walks the tree — a script the suite still
    // owns must be found by the same helper.
    expect(liveFilesReferencing('test-plugins.mjs')).toContain(
      path.join('scripts', 'test-plugins.mjs')
    );
    expect(hits).toEqual([]);
  });
});
