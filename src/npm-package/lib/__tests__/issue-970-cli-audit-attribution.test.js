/**
 * @test REQ-970-S3 CLI gate audit attribution
 * @intent A CLI gate must leave a timestamp and real commit attribution so the
 *         audit health check can distinguish a recorded run from an orphan.
 * @covers AC-970-S3-04
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

it('refuses to write an unattributable CLI audit record outside a repository', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-cli-no-repo-'));
  const runner = path.resolve(__dirname, '../../../../githooks/lib/gate-entry-runner.sh');
  try {
    const result = spawnSync('bash', ['-c', 'source "$1"; record_gate_audit gate-1 code-quality PASS 0 1', '_', runner], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: dir },
    });
    expect(result.status).not.toBe(0);
    expect(fs.existsSync(path.join(dir, '.xp-gate/audit.jsonl'))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('refuses to write when the repository has no HEAD commit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-cli-empty-repo-'));
  const runner = path.resolve(__dirname, '../../../../githooks/lib/gate-entry-runner.sh');
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const result = spawnSync('bash', ['-c', 'source "$1"; record_gate_audit gate-1 code-quality PASS 0 1', '_', runner], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: dir },
    });
    expect(result.status).not.toBe(0);
    expect(fs.existsSync(path.join(dir, '.xp-gate/audit.jsonl'))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('attributes the record to the target repository HEAD, not a parent cwd', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-cli-parent-'));
  const repo = path.join(parent, 'repo');
  fs.mkdirSync(repo);
  const runner = path.resolve(__dirname, '../../../../githooks/lib/gate-entry-runner.sh');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'target');
    const targetHead = git('rev-parse', 'HEAD');
    execFileSync('bash', ['-c', 'source "$1"; cd "$2"; record_gate_audit gate-1 code-quality PASS 0 1', '_', runner, repo], { cwd: parent });
    const entry = JSON.parse(fs.readFileSync(path.join(repo, '.xp-gate/audit.jsonl'), 'utf8'));
    expect(entry.commit_hash).toBe(targetHead);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

it('records the current commit and timestamp for a CLI gate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-cli-audit-'));
  const runner = path.resolve(__dirname, '../../../../githooks/lib/gate-entry-runner.sh');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    execFileSync('bash', ['-c', 'source "$1"; record_gate_audit gate-1 code-quality PASS 0 1', '_', runner], { cwd: dir });
    const entry = JSON.parse(fs.readFileSync(path.join(dir, '.xp-gate/audit.jsonl'), 'utf8'));
    expect(entry.commit_hash).toBe(commit);
    expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(entry.source).toBe('cli');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
