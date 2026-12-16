/**
 * @test REQ-970-S3 CLI gate audit attribution
 * @intent CLI audit records identify the target commit; unavailable telemetry
 *         must not fabricate attribution or change the computed gate verdict.
 * @covers AC-970-S3-04
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const runner = path.resolve(__dirname, '../../../../githooks/lib/gate-entry-runner.sh');
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xp-cli-audit-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function initCommit(dir) {
  git(dir, 'init', '-q');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'fixture');
  return git(dir, 'rev-parse', 'HEAD');
}
function record(cwd, root) {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'PROJECT_ROOT']) delete env[key];
  env.GIT_CEILING_DIRECTORIES = cwd;
  if (root) env.PROJECT_ROOT = root;
  const result = spawnSync('bash', ['-c', 'source "$1"; now_ms(){ echo 100; }; record_gate_audit gate-1 code-quality PASS 0 100', '_', runner], { cwd, env, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}
function cleanup(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

it('does not invent attribution outside a repository or without HEAD', () => {
  const dir = temp();
  try {
    for (const emptyRepo of [false, true]) {
      if (emptyRepo) git(dir, 'init', '-q');
      const result = record(dir);
      expect(result.stderr).toContain('no commit HEAD');
      expect(fs.existsSync(path.join(dir, '.xp-gate/audit.jsonl'))).toBe(false);
    }
  } finally { cleanup(dir); }
});

it('appends the target commit and UTC timestamp, not the caller commit', () => {
  const parent = temp();
  try {
    initCommit(parent);
    const repo = path.join(parent, 'child');
    fs.mkdirSync(repo);
    const commit = initCommit(repo);
    const result = record(parent, repo);
    expect(result.stderr).toBe('');
    const entry = JSON.parse(fs.readFileSync(path.join(repo, '.xp-gate/audit.jsonl'), 'utf8'));
    expect(entry.commit_hash).toBe(commit);
    expect(entry.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(entry.source).toBe('cli');
    expect(fs.existsSync(path.join(parent, '.xp-gate/audit.jsonl'))).toBe(false);
  } finally { cleanup(parent); }
});

it('escapes JSON fields and tolerates a malformed start time', () => {
  const dir = temp();
  try {
    initCommit(dir);
    const result = spawnSync('bash', ['-c', 'source "$1"; record_gate_audit "gate\\\"1" "quality\\\\gate" PASS nope garbage "quote\\\" slash\\\\ line\\nnext"', '_', runner], { cwd: dir, encoding: 'utf8' });
    expect(result.status).toBe(0);
    const entry = JSON.parse(fs.readFileSync(path.join(dir, '.xp-gate/audit.jsonl'), 'utf8'));
    expect(entry.gate_id).toBe('gate"1');
    expect(entry.gate_name).toBe('quality\\gate');
    expect(entry.detail).toContain('quote" slash\\');
    expect(entry.detail).toContain('line\\nnext');
    expect(entry.duration_ms).toBeNull();
    expect(entry.duration_reason).toBe('start_or_end_ms_unavailable');
    expect(entry.issues_found).toBe(0);
  } finally { cleanup(dir); }
});


it('escapes every ASCII control byte into valid JSON', () => {
  const dir = temp();
  try {
    initCommit(dir);
    // Shell arguments cannot contain NUL; exercise all representable controls.
    const controls = Array.from({ length: 31 }, (_, i) => String.fromCharCode(i + 1)).join('');
    const result = spawnSync('bash', ['-c', 'source "$1"; record_gate_audit gate-1 name PASS 0 100 "$2"', '_', runner, controls], { cwd: dir, encoding: 'utf8' });
    expect(result.status).toBe(0);
    const entry = JSON.parse(fs.readFileSync(path.join(dir, '.xp-gate/audit.jsonl'), 'utf8'));
    expect(entry.detail).toBe(controls);
  } finally { cleanup(dir); }
});


it('reports an unwritable audit directory without changing the gate verdict', () => {
  const dir = temp();
  try {
    initCommit(dir);
    fs.writeFileSync(path.join(dir, '.xp-gate'), 'not a directory');
    const result = record(dir);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('audit directory could not be created');
    expect(fs.readFileSync(path.join(dir, '.xp-gate'), 'utf8')).toBe('not a directory');
  } finally { cleanup(dir); }
});
