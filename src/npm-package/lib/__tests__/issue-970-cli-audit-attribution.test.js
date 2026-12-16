/**
 * @test REQ-970-S3 CLI gate audit attribution
 * @intent A CLI gate must leave a timestamp and real commit attribution so the
 *         audit health check can distinguish a recorded run from an orphan.
 * @covers AC-970-S3-04
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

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
