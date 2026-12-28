/**
 * Tests for phase-transition CLI command
 * @test REQ-338 Phase transition CLI + dashboard rendering
 * @intent Verify phase-transition command updates state and renders dashboard
 * @covers AC-338-01 (CLI transitions phase and writes state)
 * @covers AC-338-02 (--render flag outputs ASCII dashboard)
 * @covers AC-338-03 (invalid inputs return error exit code)
 * @covers AC-338-04 (--outputs flag records outputs in state)
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureDir, readText, writeText,
} from './helpers/fs-fixture.js';
import {
  handlePhaseTransition,
  renderDashboard,
  PHASE_NAMES,
  checkWalkthrough,
  checkBypassAudit,
} from '../phase-transition.js';
import { stringDisplayWidth } from '../sprint-format.js';
import { git, createRepository, expert, resetRepoTemplate } from './helpers/phase-transition-fixtures.js';

describe('phase-transition', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-transition-test-'));
    createRepository(tmpDir, 'initial commit');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  afterAll(() => {
    resetRepoTemplate();
  });

  /** Helper: write phase 2 evidence (requirements-reviewed.json) so phase 2 completed passes */
  function writePhase2Evidence(dir) {
    const headCommit = fs.existsSync(path.join(dir, '.git'))
      ? git('rev-parse HEAD', dir)
      : createRepository(dir, 'phase 2 evidence');
    const requirementsStatement = 'Phase 2 evidence fixture';
    const timestamp = new Date().toISOString();
    const requirementsHash = crypto.createHash('sha256')
      .update(`${requirementsStatement}${timestamp.slice(0, 10)}`, 'utf8')
      .digest('hex');
    const outputsDir = path.join(dir, '.sprint-state', 'phase-outputs');
    ensureDir(outputsDir);
    writeText(path.join(outputsDir, 'requirements-reviewed.json'), JSON.stringify({
      verdict: 'APPROVED',
      requirements_statement: requirementsStatement,
      context_file_used: null,
      requirements_hash: requirementsHash,
      head_commit: headCommit,
      consensus_ratio: 0.9,
      expert_verdicts: [
        expert('architecture'),
        expert('technical'),
        expert('security'),
      ],
      timestamp,
    }));
  }

  /** Helper: write phase 4 evidence (test-alignment-report.json) so phase 4 completed passes */
  function writePhase4Evidence(dir) {
    const headCommit = fs.existsSync(path.join(dir, '.git'))
      ? git('rev-parse HEAD', dir)
      : createRepository(dir, 'phase 4 evidence');
    const outputsDir = path.join(dir, '.sprint-state', 'phase-outputs');
    ensureDir(outputsDir);
    writeText(path.join(outputsDir, 'test-alignment-report.json'), JSON.stringify({
      alignment_status: 'PASS',
      head_commit: headCommit,
      spec_hash: null,
      timestamp: new Date().toISOString(),
    }));
  }

  describe('handlePhaseTransition()', () => {
    it('returns 0 and shows help with --help', async () => {
      const code = await handlePhaseTransition(['--help']);
      expect(code).toBe(0);
    });

    it('returns 1 for missing arguments', async () => {
      const code = await handlePhaseTransition([]);
      expect(code).toBe(1);
    });

    it('returns 1 for invalid phase number', async () => {
      const code = await handlePhaseTransition(['7', 'completed']);
      expect(code).toBe(1);
    });

    it('returns 1 for invalid status', async () => {
      const code = await handlePhaseTransition(['1', 'invalid_status']);
      expect(code).toBe(1);
    });

    it('transitions phase and writes state file', async () => {
      const code = await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);
      expect(code).toBe(0);

      const stateFile = path.join(tmpDir, '.sprint-state', 'sprint-state.json');
      expect(fs.existsSync(stateFile)).toBe(true);

      const state = JSON.parse(readText(stateFile));
      expect(state.phase).toBe(1);
      expect(state.phase_history).toHaveLength(1);
      expect(state.phase_history[0].status).toBe('completed');
      expect(state.phase_history[0].phase_name).toBe('PREP');
    });

    it('rejects a non-git project directory (#1200)', async () => {
      const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-transition-nongit-'));
      try {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const code = await handlePhaseTransition(['1', 'completed', '--dir', nonGit]);
        const stderr = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
        errorSpy.mockRestore();
        expect(code).toBe(1);
        expect(stderr).toContain('not a git repository');
        expect(fs.existsSync(path.join(nonGit, '.sprint-state'))).toBe(false);
      } finally {
        fs.rmSync(nonGit, { recursive: true, force: true });
      }
    });

    it('records guard_owner_session_id from XP_GATE_GUARD_OWNER (#1195)', async () => {
      const prev = process.env.XP_GATE_GUARD_OWNER;
      process.env.XP_GATE_GUARD_OWNER = 'session-xyz';
      try {
        const code = await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);
        expect(code).toBe(0);
      } finally {
        if (prev === undefined) delete process.env.XP_GATE_GUARD_OWNER;
        else process.env.XP_GATE_GUARD_OWNER = prev;
      }
      const state = JSON.parse(readText(path.join(tmpDir, '.sprint-state', 'sprint-state.json')));
      expect(state.guard_owner_session_id).toBe('session-xyz');
    });

    it('records outputs when --outputs flag is provided', async () => {
      writePhase2Evidence(tmpDir);
      const outputs = JSON.stringify({ spec: 'path/to/spec.yaml' });
      const code = await handlePhaseTransition(['2', 'completed', '--outputs', outputs, '--dir', tmpDir]);
      expect(code).toBe(0);

      const stateFile = path.join(tmpDir, '.sprint-state', 'sprint-state.json');
      const state = JSON.parse(readText(stateFile));
      expect(state.outputs.spec).toBe('path/to/spec.yaml');
    });

    it('returns 1 for invalid --outputs JSON', async () => {
      const code = await handlePhaseTransition(['1', 'completed', '--outputs', 'not-json', '--dir', tmpDir]);
      expect(code).toBe(1);
    });

    it('transitions through multiple phases sequentially', async () => {
      await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);
      await handlePhaseTransition(['2', 'in_progress', '--dir', tmpDir]);
      writePhase2Evidence(tmpDir);
      await handlePhaseTransition(['2', 'completed', '--dir', tmpDir]);
      await handlePhaseTransition(['3', 'in_progress', '--dir', tmpDir]);

      const stateFile = path.join(tmpDir, '.sprint-state', 'sprint-state.json');
      const state = JSON.parse(readText(stateFile));

      expect(state.phase).toBe(3);
      expect(state.phase_history).toHaveLength(3);
      expect(state.phase_history[0].status).toBe('completed');
      expect(state.phase_history[1].status).toBe('completed');
      expect(state.phase_history[2].status).toBe('in_progress');
    });

    it('updates existing entry when same phase is transitioned again', async () => {
      await handlePhaseTransition(['1', 'in_progress', '--dir', tmpDir]);
      await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);

      const stateFile = path.join(tmpDir, '.sprint-state', 'sprint-state.json');
      const state = JSON.parse(readText(stateFile));

      // Should NOT have duplicate entries
      expect(state.phase_history).toHaveLength(1);
      expect(state.phase_history[0].status).toBe('completed');
      expect(state.phase_history[0].completed_at).toBeDefined();
    });
  });

  describe('renderDashboard()', () => {
    it('returns "No sprint state found" for null state', () => {
      const result = renderDashboard(null);
      expect(result).toBe('No sprint state found');
    });

    it('renders dashboard with all 6 phases', () => {
      const state = {
        id: 'sprint-test-123',
        task_description: 'Test feature',
        phase: 3,
        status: 'in_progress',
        started_at: '2026-07-21T10:00:00Z',
        phase_history: [
          { phase: 1, phase_name: 'PREP', status: 'completed', duration_seconds: 120 },
          { phase: 2, phase_name: 'DESIGN', status: 'completed', duration_seconds: 300 },
          { phase: 3, phase_name: 'BUILD', status: 'in_progress' },
        ],
        isolation: { branch: 'sprint/test-branch' },
        outputs: {},
      };

      const result = renderDashboard(state);

      expect(result).toContain('SPRINT PROGRESS');
      expect(result).toContain('sprint-test-123');
      expect(result).toContain('Test feature');
      expect(result).toContain('sprint/test-branch');
      expect(result).toContain('Phase 1/6');
      expect(result).toContain('Phase 6/6');
      expect(result).toContain('✅'); // completed phases
      expect(result).toContain('🔄'); // in_progress phase
      expect(result).toContain('⏳'); // pending phases
    });

    it('shows outputs section when outputs exist', () => {
      const state = {
        id: 'sprint-out',
        task_description: 'Feature',
        phase: 2,
        status: 'in_progress',
        started_at: '2026-07-21T10:00:00Z',
        phase_history: [],
        isolation: { branch: 'test' },
        outputs: { spec: 'design.yaml', pr: '#42' },
      };

      const result = renderDashboard(state);
      expect(result).toContain('输出物');
      expect(result).toContain('spec: design.yaml');
      expect(result).toContain('pr: #42');
    });

    it('renders an explicit warning when worktree isolation failed', () => {
      const result = renderDashboard({
        id: 'sprint-nogit',
        task_description: 'Feature',
        phase: 1,
        status: 'in_progress',
        phase_history: [],
        isolation: { branch: 'unknown', worktree_failed: true, worktree_error: 'not a git repository' },
      });
      expect(result).toContain('WORKTREE ISOLATION FAILED');
      expect(result).toContain('not a git repository');
    });

    it('keeps multi-line worktree failure reasons on one dashboard row', () => {
      const result = renderDashboard({
        id: 'sprint-nogit',
        task_description: 'Feature',
        phase: 1,
        status: 'in_progress',
        phase_history: [],
        isolation: { branch: 'unknown', worktree_failed: true, worktree_error: 'line1\nline2' },
      });
      expect(result).toContain('line1 line2');
    });

    it('sanitises ANSI escapes, pipes and Unicode line separators in the reason', () => {
      const result = renderDashboard({
        id: 'sprint-nogit',
        task_description: 'Feature',
        phase: 1,
        status: 'in_progress',
        phase_history: [],
        isolation: {
          branch: 'unknown',
          worktree_failed: true,
          worktree_error: '\u001b[31mred\u001b[0m | detail\u2028next',
        },
      });
      expect(result).not.toContain('\u001b');
      expect(result).toContain('red / detail next');
    });

    it('strips full ECMA-48 CSI sequences and keeps wide-character dashboard rows aligned', () => {
      const result = renderDashboard({
        id: 'sprint-nogit',
        task_description: 'Feature',
        phase: 1,
        status: 'in_progress',
        phase_history: [],
        isolation: {
          branch: 'unknown',
          worktree_failed: true,
          worktree_error: '\u001b[38:2::255:0:0m彩色\u001b[0m理由'.repeat(30),
        },
      });
      expect(result).not.toContain('[38:2::255:0:0m');
      const reasonRow = result.split('\n').find((line) => line.includes('原因:'));
      expect(reasonRow).toBeDefined();
      expect(stringDisplayWidth(reasonRow)).toBe(60);
    });

    it('handles minimal state gracefully', () => {
      const state = {
        id: 'sprint-min',
        phase: 1,
        status: 'in_progress',
        phase_history: [],
      };

      const result = renderDashboard(state);
      expect(result).toContain('SPRINT PROGRESS');
      expect(result).toContain('sprint-min');
    });
  });

  describe('repository-scoped Git checks', () => {
    it('checks walkthrough ancestry in projectDir when hook Git variables point elsewhere', () => {
      const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-outer-'));
      const targetCommit = createRepository(tmpDir, 'target commit');
      createRepository(outerDir, 'outer commit');
      fs.writeFileSync(path.join(tmpDir, '.code-walkthrough-result.json'), JSON.stringify({
        verdict: 'APPROVED',
        commit: targetCommit,
        expires: new Date(Date.now() + 3600000).toISOString(),
      }));
      const previousGitDir = process.env.GIT_DIR;
      const previousWorkTree = process.env.GIT_WORK_TREE;
      process.env.GIT_DIR = path.join(outerDir, '.git');
      process.env.GIT_WORK_TREE = outerDir;

      try {
        expect(checkWalkthrough(tmpDir).ok).toBe(true);
      } finally {
        if (previousGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = previousGitDir;
        if (previousWorkTree === undefined) delete process.env.GIT_WORK_TREE;
        else process.env.GIT_WORK_TREE = previousWorkTree;
        fs.rmSync(outerDir, { recursive: true, force: true });
      }
    });

    it('rejects a walkthrough bound to an older ancestor commit', () => {
      const reviewedCommit = createRepository(tmpDir, 'reviewed commit');
      fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'new unreviewed change');
      git('add file.txt', tmpDir);
      git('commit --quiet -m "unreviewed commit"', tmpDir);
      fs.writeFileSync(path.join(tmpDir, '.code-walkthrough-result.json'), JSON.stringify({
        verdict: 'APPROVED',
        commit: reviewedCommit,
        expires: new Date(Date.now() + 3600000).toISOString(),
      }));

      expect(checkWalkthrough(tmpDir).ok).toBe(false);
    });

    it('accepts a walkthrough bound to the current HEAD commit', () => {
      const reviewedCommit = createRepository(tmpDir, 'reviewed commit');
      fs.writeFileSync(path.join(tmpDir, '.code-walkthrough-result.json'), JSON.stringify({
        verdict: 'APPROVED',
        commit: reviewedCommit,
        expires: new Date(Date.now() + 3600000).toISOString(),
      }));

      expect(checkWalkthrough(tmpDir).ok).toBe(true);
    });

    it('checks bypass commits in projectDir when hook Git variables point elsewhere', () => {
      const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-outer-'));
      const targetCommit = createRepository(tmpDir, 'target bypass');
      createRepository(outerDir, 'outer commit');
      const auditDir = path.join(tmpDir, '.xp-gate');
      fs.mkdirSync(auditDir, { recursive: true });
      fs.writeFileSync(path.join(auditDir, 'bypass-audit.jsonl'), JSON.stringify({
        type: 'precommit_bypass',
        commit: targetCommit,
      }));
      const previousGitDir = process.env.GIT_DIR;
      const previousWorkTree = process.env.GIT_WORK_TREE;
      process.env.GIT_DIR = path.join(outerDir, '.git');
      process.env.GIT_WORK_TREE = outerDir;

      try {
        const result = checkBypassAudit(tmpDir);
        expect(result.ok).toBe(false);
        expect(result.bypassedCommits).toEqual([targetCommit]);
      } finally {
        if (previousGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = previousGitDir;
        if (previousWorkTree === undefined) delete process.env.GIT_WORK_TREE;
        else process.env.GIT_WORK_TREE = previousWorkTree;
        fs.rmSync(outerDir, { recursive: true, force: true });
      }
    });

    it('does not execute shell syntax from a walkthrough commit value', () => {
      const targetCommit = createRepository(tmpDir, 'target commit');
      const markerFile = path.join(tmpDir, 'walkthrough-injection-marker');
      fs.writeFileSync(path.join(tmpDir, '.code-walkthrough-result.json'), JSON.stringify({
        verdict: 'APPROVED',
        commit: `${targetCommit}; touch ${markerFile}; #`,
        expires: new Date(Date.now() + 3600000).toISOString(),
      }));

      const result = checkWalkthrough(tmpDir);

      expect(result.ok).toBe(false);
      expect(fs.existsSync(markerFile)).toBe(false);
    });

    it.each([
      ['missing', undefined],
      ['null', null],
      ['numeric', 123],
      ['empty', ''],
      ['malformed', 'not-a-commit'],
    ])('rejects a %s walkthrough commit', (_label, commit) => {
      createRepository(tmpDir, 'target commit');
      const walkthrough = {
        verdict: 'APPROVED',
        expires: new Date(Date.now() + 3600000).toISOString(),
      };
      if (commit !== undefined) walkthrough.commit = commit;
      fs.writeFileSync(
        path.join(tmpDir, '.code-walkthrough-result.json'),
        JSON.stringify(walkthrough)
      );

      expect(checkWalkthrough(tmpDir).ok).toBe(false);
    });

    it('does not execute shell syntax from a bypass-audit commit value', () => {
      const targetCommit = createRepository(tmpDir, 'target bypass');
      const markerFile = path.join(tmpDir, 'bypass-injection-marker');
      const auditDir = path.join(tmpDir, '.xp-gate');
      fs.mkdirSync(auditDir, { recursive: true });
      fs.writeFileSync(path.join(auditDir, 'bypass-audit.jsonl'), JSON.stringify({
        type: 'precommit_bypass',
        commit: `${targetCommit}; touch ${markerFile}; #`,
      }));

      const result = checkBypassAudit(tmpDir);

      expect(result.bypassedCommits).toEqual([]);
      expect(fs.existsSync(markerFile)).toBe(false);
    });
  });
  describe('Layer 1: Pre-transition gate check', () => {
    it('warns when previous phase not completed', async () => {
      // Set up: Phase 1 completed, then try Phase 3 in_progress (skipping Phase 2)
      await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const code = await handlePhaseTransition(['3', 'in_progress', '--dir', tmpDir]);
      expect(code).toBe(0);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Phase 2 (DESIGN) not recorded')
      );
      warnSpy.mockRestore();
    });

    it('does NOT warn when previous phase is completed', async () => {
      await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);
      writePhase2Evidence(tmpDir);
      await handlePhaseTransition(['2', 'completed', '--dir', tmpDir]);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const code = await handlePhaseTransition(['3', 'in_progress', '--dir', tmpDir]);
      expect(code).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('does NOT warn when previous phase is skipped', async () => {
      await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);
      await handlePhaseTransition(['2', 'skipped', '--dir', tmpDir]);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const code = await handlePhaseTransition(['3', 'in_progress', '--dir', tmpDir]);
      expect(code).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('skips check when no sprint-state.json exists', async () => {
      // No state file — fresh project
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const code = await handlePhaseTransition(['2', 'in_progress', '--dir', tmpDir]);
      expect(code).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('does NOT check for Phase 1 (no predecessor)', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const code = await handlePhaseTransition(['1', 'in_progress', '--dir', tmpDir]);
      expect(code).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('handles phase_history with gaps correctly', async () => {
      // Set up: Phase 1 completed, Phase 3 completed (gap at Phase 2)
      await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);
      // Manually add Phase 3 without Phase 2
      const stateFile = path.join(tmpDir, '.sprint-state', 'sprint-state.json');
      const state = JSON.parse(readText(stateFile));
      state.phase_history.push({ phase: 3, phase_name: 'BUILD', status: 'completed' });
      state.phase = 3;
      writeText(stateFile, JSON.stringify(state));

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const code = await handlePhaseTransition(['4', 'in_progress', '--dir', tmpDir]);
      expect(code).toBe(0);
      // Phase 3 is completed, so no warning for Phase 3→4 transition
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  describe('Layer 1.5: Phase 6 auto-trigger', () => {
    it('outputs sprint-audit reminder on Phase 6 completed', async () => {
      // Set up state through Phase 5
      await handlePhaseTransition(['1', 'completed', '--dir', tmpDir]);
      writePhase2Evidence(tmpDir);
      await handlePhaseTransition(['2', 'completed', '--dir', tmpDir]);
      await handlePhaseTransition(['3', 'completed', '--dir', tmpDir]);
      writePhase4Evidence(tmpDir);
      await handlePhaseTransition(['4', 'completed', '--dir', tmpDir]);
      await handlePhaseTransition(['5', 'completed', '--dir', tmpDir]);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const code = await handlePhaseTransition(['6', 'completed', '--dir', tmpDir]);
      expect(code).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('sprint-audit')
      );
      logSpy.mockRestore();
    });
  });

  describe('PHASE_NAMES export', () => {
    it('exports PHASE_NAMES as shared constant', () => {
      expect(PHASE_NAMES).toBeDefined();
      expect(PHASE_NAMES[1]).toBe('PREP');
      expect(PHASE_NAMES[6]).toBe('CLOSE');
    });
  });
});
