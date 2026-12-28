/**
 * Tests for phase-transition evidence validation
 * @test REQ-338 Phase transition CLI + dashboard rendering
 * @intent Verify phase-transition evidence validation (schema v2 alignment/requirements)
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureDir, readText, writeText } from './helpers/fs-fixture.js';
import { git, createRepository, expert, resetRepoTemplate } from './helpers/phase-transition-fixtures.js';
import { handlePhaseTransition, validateEvidence } from '../phase-transition.js';

describe('phase-transition evidence validation', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-transition-evidence-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  afterAll(() => {
    resetRepoTemplate();
  });

  describe('evidence validation', () => {
    /** Helper: create a sprint-state.json with given evidence_schema_version */
    function createSprintState(dir, evidenceSchemaVersion) {
      const stateDir = path.join(dir, '.sprint-state');
      ensureDir(stateDir);
      const state = {
        _schema_version: 1,
        id: 'sprint-test-evidence',
        task_description: 'Evidence test',
        phase: 4,
        status: 'in_progress',
        started_at: new Date().toISOString(),
        phase_history: [
          { phase: 1, phase_name: 'PREP', status: 'completed' },
          { phase: 2, phase_name: 'DESIGN', status: 'completed' },
          { phase: 3, phase_name: 'BUILD', status: 'completed' },
          { phase: 4, phase_name: 'VERIFY', status: 'in_progress' },
        ],
        isolation: { worktree_path: dir, branch: null },
        outputs: {},
        metrics: {},
      };
      if (evidenceSchemaVersion !== undefined) {
        state.evidence_schema_version = evidenceSchemaVersion;
      }
      writeText(path.join(stateDir, 'sprint-state.json'), JSON.stringify(state, null, 2));
    }

    /** Helper: write a test-alignment-report.json */
    function writeAlignmentReport(dir, report) {
      const outputsDir = path.join(dir, '.sprint-state', 'phase-outputs');
      ensureDir(outputsDir);
      writeText(path.join(outputsDir, 'test-alignment-report.json'), JSON.stringify(report, null, 2));
    }

    /** A passing test-alignment report for the given HEAD. */
    function passingAlignment(headCommit, overrides = {}) {
      return {
        alignment_status: 'PASS',
        head_commit: headCommit,
        spec_hash: null,
        timestamp: new Date().toISOString(),
        ...overrides,
      };
    }

    /** Write a requirements review and validate the schema-v2 evidence. */
    function validateRequirements(evidence) {
      writeRequirementsReview(tmpDir, evidence);
      return validateEvidence(2, tmpDir);
    }

    function writeRequirementsReview(dir, report) {
      const outputsDir = path.join(dir, '.sprint-state', 'phase-outputs');
      ensureDir(outputsDir);
      writeText(path.join(outputsDir, 'requirements-reviewed.json'), JSON.stringify(report, null, 2));
    }

    function validRequirementsReview(dir, overrides = {}) {
      const headCommit = fs.existsSync(path.join(dir, '.git'))
        ? git('rev-parse HEAD', dir)
        : createRepository(dir, 'reviewed requirements');
      const review = {
        verdict: 'APPROVED',
        requirements_statement: 'The release must preserve current quality gates.',
        context_file_used: null,
        timestamp: '2026-08-20T10:30:00.000Z',
        head_commit: headCommit,
        consensus_ratio: 0.9,
        expert_verdicts: [
          expert('architecture'),
          expert('technical'),
          expert('security'),
        ],
        ...overrides,
      };
      const contextContent = review.context_file_used
        ? readText(path.join(dir, review.context_file_used))
        : '';
      return {
        ...review,
        requirements_hash: overrides.requirements_hash ?? crypto
          .createHash('sha256')
          .update(`${review.requirements_statement}${contextContent}${review.timestamp.slice(0, 10)}`, 'utf8')
          .digest('hex'),
      };
    }

    it('BLOCKs schema-v2 requirements evidence without head_commit', () => {
      createSprintState(tmpDir, 2);
      const result = validateRequirements({
        verdict: 'APPROVED',
        requirements_hash: 'requirements-v1',
      });

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('head_commit'))).toBe(true);
    });

    it('BLOCKs schema-v2 requirements evidence bound to a stale HEAD', () => {
      const reviewedCommit = createRepository(tmpDir, 'reviewed requirements');
      fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'requirements changed');
      git('add file.txt', tmpDir);
      git('commit --quiet -m "changed requirements"', tmpDir);
      createSprintState(tmpDir, 2);
      const result = validateRequirements(validRequirementsReview(tmpDir, { head_commit: reviewedCommit }));

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('head_commit mismatch'))).toBe(true);
    });

    it('accepts schema-v2 requirements evidence bound to the current HEAD', () => {
      createSprintState(tmpDir, 2);
      const result = validateRequirements(validRequirementsReview(tmpDir));

      expect(result.ok).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it.each([
      ['requirements_statement', { requirements_statement: undefined }],
      ['timestamp', { timestamp: undefined }],
      ['consensus_ratio', { consensus_ratio: undefined }],
      ['expert_verdicts', { expert_verdicts: undefined }],
      ['head_commit', { head_commit: undefined }],
      ['requirements_hash', { requirements_hash: undefined }],
    ])('BLOCKs schema-v2 requirements evidence missing %s', (field, overrides) => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir);
      delete evidence[field];
      const result = validateRequirements({ ...evidence, ...overrides });

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes(field))).toBe(true);
    });

    it.each([
      ['non-hex hash', 'requirements-v1'],
      ['short hash', 'abc123'],
      ['valid-looking stale hash', '0'.repeat(64)],
    ])('BLOCKs schema-v2 requirements evidence with %s', (_label, requirementsHash) => {
      createSprintState(tmpDir, 2);
      const result = validateRequirements(validRequirementsReview(tmpDir, {
        requirements_hash: requirementsHash,
      }));

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('requirements_hash'))).toBe(true);
    });

    it('accepts an uppercase recomputable requirements hash', () => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir);
      evidence.requirements_hash = evidence.requirements_hash.toUpperCase();
      writeRequirementsReview(tmpDir, evidence);

      expect(validateEvidence(2, tmpDir).ok).toBe(true);
    });

    it('BLOCKs when requirements_statement changes after hashing', () => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir);
      evidence.requirements_statement = 'Changed after review.';
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('requirements_hash mismatch'))).toBe(true);
    });

    it('accepts a recomputable hash using a project-relative context file', () => {
      createSprintState(tmpDir, 2);
      fs.writeFileSync(path.join(tmpDir, 'CONTEXT.md'), 'bounded context\n', 'utf8');
      writeRequirementsReview(tmpDir, validRequirementsReview(tmpDir, {
        context_file_used: 'CONTEXT.md',
      }));

      expect(validateEvidence(2, tmpDir).ok).toBe(true);
    });

    it('BLOCKs when context file content changes after hashing', () => {
      createSprintState(tmpDir, 2);
      fs.writeFileSync(path.join(tmpDir, 'CONTEXT.md'), 'original context\n', 'utf8');
      const evidence = validRequirementsReview(tmpDir, { context_file_used: 'CONTEXT.md' });
      fs.writeFileSync(path.join(tmpDir, 'CONTEXT.md'), 'changed context\n', 'utf8');
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('requirements_hash mismatch'))).toBe(true);
    });

    it.each([
      ['missing path', 'missing/CONTEXT.md'],
      ['absolute path', '/tmp/CONTEXT.md'],
      ['traversal path', '../CONTEXT.md'],
    ])('BLOCKs schema-v2 requirements evidence with %s context', (_label, contextFileUsed) => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir);
      evidence.context_file_used = contextFileUsed;
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('context_file_used'))).toBe(true);
    });

    it('BLOCKs a context symlink that resolves outside the project root', () => {
      createSprintState(tmpDir, 2);
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'requirements-context-'));
      const outsideFile = path.join(outsideDir, 'CONTEXT.md');
      fs.writeFileSync(outsideFile, 'outside context\n', 'utf8');
      // Creating a symlink needs SeCreateSymbolicLinkPrivilege (or Developer Mode)
      // on Windows and fails with EPERM otherwise. Returning early here would
      // leave an assertion that can never fail, so the gap is reported instead --
      // and the try/finally below still cleans up the temp dir.
      try {
        fs.symlinkSync(outsideFile, path.join(tmpDir, 'CONTEXT.md'));
      } catch (error) {
        fs.rmSync(outsideDir, { recursive: true, force: true });
        console.warn(
          '[skip] symlink privilege unavailable on this host; the outside-root ' +
            'context symlink rejection is NOT covered by this run.',
        );
        expect(error.code).toBe('EPERM');
        return;
      }
      const evidence = validRequirementsReview(tmpDir, { context_file_used: 'CONTEXT.md' });
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('context_file_used'))).toBe(true);
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    it.each([
      ['invalid timestamp', 'not-a-timestamp'],
      ['invalid calendar date', '2026-02-30T10:30:00.000Z'],
    ])('BLOCKs schema-v2 requirements evidence with %s', (_label, timestamp) => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir);
      evidence.timestamp = timestamp;
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('timestamp'))).toBe(true);
    });

    it.each([
      ['missing expert_verdicts', { expert_verdicts: undefined }, 'expert_verdicts'],
      ['too few expert_verdicts', { expert_verdicts: [
        expert('architecture'),
        expert('technical'),
      ] }, 'exactly 3'],
      ['too many expert_verdicts', { expert_verdicts: [
        expert('architecture'),
        expert('technical'),
        expert('security'),
        expert('extra'),
      ] }, 'exactly 3'],
      ['duplicate role', { expert_verdicts: [
        expert('architecture'),
        expert('architecture', { requested_model: 'model-b' }),
        expert('security'),
      ] }, 'roles'],
      ['missing role', { expert_verdicts: [
        expert('architecture'),
        expert('technical'),
        { verdict: 'APPROVED', result_type: 'delphi_expert_result', requested_model: 'model-c' },
      ] }, 'roles'],
      ['non-approved expert verdict', { expert_verdicts: [
        expert('architecture'),
        { role: 'technical', verdict: 'REQUEST_CHANGES', result_type: 'delphi_expert_result', requested_model: 'model-b' },
        expert('security'),
      ] }, 'APPROVED'],
      ['wrong result_type', { expert_verdicts: [
        { role: 'architecture', verdict: 'APPROVED', result_type: 'summary', requested_model: 'model-a' },
        expert('technical'),
        expert('security'),
      ] }, 'result_type'],
      ['blank requested_model', { expert_verdicts: [
        expert('architecture', { requested_model: '   ' }),
        expert('technical'),
        expert('security'),
      ] }, 'requested_model'],
      ['duplicate trimmed requested_model', { expert_verdicts: [
        expert('architecture'),
        expert('technical', { requested_model: ' model-a ' }),
        expert('security'),
      ] }, 'distinct'],
    ])('BLOCKs schema-v2 requirements evidence with %s', (_label, overrides, expectedError) => {
      createSprintState(tmpDir, 2);
      const result = validateRequirements(validRequirementsReview(tmpDir, overrides));

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes(expectedError))).toBe(true);
    });

    it.each([
      ['error true', { error: true }],
      ['error string', { error: 'provider failed' }],
      ['error false-shaped string', { error: 'false' }],
      ['fallback true', { fallback: true }],
      ['fallback object', { fallback: { provider: 'local' } }],
      ['fallback false-shaped number', { fallback: 0 }],
    ])('BLOCKs schema-v2 requirements evidence with an expert %s marker', (_label, marker) => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir);
      Object.assign(evidence.expert_verdicts[0], marker);
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('error or fallback marker'))).toBe(true);
    });

    it('accepts schema-v2 expert records with omitted or explicitly clear markers', () => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir);
      evidence.expert_verdicts[0].error = false;
      evidence.expert_verdicts[0].fallback = null;
      evidence.expert_verdicts[1].error = null;
      evidence.expert_verdicts[1].fallback = false;
      writeRequirementsReview(tmpDir, evidence);

      expect(validateEvidence(2, tmpDir).ok).toBe(true);
    });

    it('does not include arbitrary expert payloads in validation errors', () => {
      createSprintState(tmpDir, 2);
      const result = validateRequirements(validRequirementsReview(tmpDir, {
        verdict: 'REQUEST_CHANGES',
        expert_verdicts: [{ private_payload: 'do-not-leak' }],
      }));

      expect(result.ok).toBe(false);
      expect(result.errors.join('\n')).not.toContain('do-not-leak');
    });

    it.each([
      ['missing', undefined],
      ['non-number', '0.95'],
      ['below threshold', 0.89],
      ['above one', 1.01],
      ['non-finite', Number.POSITIVE_INFINITY],
    ])('BLOCKs schema-v2 requirements evidence with %s consensus_ratio', (_label, consensusRatio) => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir, { consensus_ratio: consensusRatio });
      if (consensusRatio === undefined) delete evidence.consensus_ratio;
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('consensus_ratio'))).toBe(true);
    });

    it('BLOCKs schema-v2 requirements evidence when Git HEAD cannot be resolved', () => {
      createSprintState(tmpDir, 2);
      const evidence = validRequirementsReview(tmpDir);
      fs.rmSync(path.join(tmpDir, '.git'), { recursive: true, force: true });
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('resolve current Git HEAD'))).toBe(true);
    });

    it.each([
      ['invalid expert evidence', { expert_verdicts: [] }, 'expert_verdicts'],
      ['expert failure marker', { expert_verdicts: [
        { role: 'architecture', verdict: 'APPROVED', result_type: 'delphi_expert_result', requested_model: 'model-a', error: true },
        expert('technical'),
        expert('security'),
      ] }, 'error or fallback marker'],
      ['unresolved HEAD', null, 'resolve current Git HEAD'],
      ['stale HEAD', { head_commit: 'deadbeef00000000000000000000000000000000' }, 'head_commit mismatch'],
      ['stale requirements hash', { requirements_hash: '0'.repeat(64) }, 'requirements_hash'],
      ['invalid timestamp', { timestamp: 'not-a-timestamp' }, 'timestamp'],
      ['unsafe context path', { context_file_used: '../CONTEXT.md' }, 'context_file_used'],
    ])('WARNs but accepts legacy requirements evidence with %s', (_label, overrides, expectedWarning) => {
      const evidence = validRequirementsReview(tmpDir);
      if (overrides) Object.assign(evidence, overrides);
      if (overrides === null) fs.rmSync(path.join(tmpDir, '.git'), { recursive: true, force: true });
      createSprintState(tmpDir);
      const result = validateRequirements(evidence);

      expect(result.ok).toBe(true);
      expect(result.warnings.some(warning => warning.includes(expectedWarning))).toBe(true);
    });

    it.each([
      ['missing', undefined],
      ['stale', 'deadbeef00000000000000000000000000000000'],
    ])('WARNs but accepts legacy requirements evidence with %s head_commit', (_label, headCommit) => {
      createRepository(tmpDir, 'reviewed requirements');
      createSprintState(tmpDir);
      const report = {
        verdict: 'APPROVED',
        requirements_hash: 'requirements-v1',
      };
      if (headCommit !== undefined) report.head_commit = headCommit;
      const result = validateRequirements(report);

      expect(result.ok).toBe(true);
      expect(result.warnings.some(warning => warning.includes('head_commit'))).toBe(true);
    });

    it('(a) BLOCKs when evidence file is missing for new sprint (evidence_schema_version >= 2)', () => {
      createSprintState(tmpDir, 2);
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0]).toContain('test-alignment-report.json');
    });

    it('(b) BLOCKs when alignment_status is FAIL', () => {
      createSprintState(tmpDir, 2);
      writeAlignmentReport(tmpDir, {
        alignment_status: 'FAIL',
        head_commit: 'unknown',
        spec_hash: null,
        timestamp: new Date().toISOString(),
      });
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('alignment') || e.includes('PASS'))).toBe(true);
    });

    it('(c) BLOCKs when head_commit is stale (does not match current HEAD)', () => {
      createRepository(tmpDir, 'aligned tests');
      createSprintState(tmpDir, 2);
      writeAlignmentReport(tmpDir, {
        alignment_status: 'PASS',
        head_commit: 'deadbeef00000000000000000000000000000000',
        spec_hash: null,
        timestamp: new Date().toISOString(),
      });
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('head_commit'))).toBe(true);
    });

    it('BLOCKs schema-v2 phase 4 evidence when Git HEAD cannot be resolved', () => {
      createSprintState(tmpDir, 2);
      writeAlignmentReport(tmpDir, {
        alignment_status: 'PASS',
        head_commit: 'unknown',
        spec_hash: null,
      });

      const result = validateEvidence(4, tmpDir);

      expect(result.ok).toBe(false);
      expect(result.errors.some(error => error.includes('resolve current Git HEAD'))).toBe(true);
    });

    it('WARNs but accepts legacy phase 4 evidence when Git HEAD cannot be resolved', () => {
      createSprintState(tmpDir);
      writeAlignmentReport(tmpDir, {
        alignment_status: 'PASS',
        head_commit: 'unknown',
        spec_hash: null,
      });

      const result = validateEvidence(4, tmpDir);

      expect(result.ok).toBe(true);
      expect(result.warnings.some(warning => warning.includes('resolve current Git HEAD'))).toBe(true);
    });

    it('(d) BLOCKs when evidence file is malformed JSON (treated as missing)', () => {
      createSprintState(tmpDir, 2);
      const outputsDir = path.join(tmpDir, '.sprint-state', 'phase-outputs');
      fs.mkdirSync(outputsDir, { recursive: true });
      fs.writeFileSync(path.join(outputsDir, 'test-alignment-report.json'), '{invalid json!!!');
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('malformed'))).toBe(true);
    });

    it('(e) WARNs but does NOT block for legacy sprint (no evidence_schema_version)', () => {
      createSprintState(tmpDir); // no evidence_schema_version
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(true);
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.warnings[0]).toContain('evidence_schema_version');
    });

    it('(f) allows bypass with --skip-evidence and --reason via handlePhaseTransition', async () => {
      git('init --quiet --template=', tmpDir);
      createSprintState(tmpDir, 2);
      // No evidence file — would normally BLOCK
      const code = await handlePhaseTransition([
        '4', 'completed', '--dir', tmpDir,
        '--skip-evidence', 'Emergency hotfix',
      ]);
      expect(code).toBe(0);

      // Verify audit entry was written
      const auditFile = path.join(tmpDir, '.xp-gate', 'audit.jsonl');
      expect(fs.existsSync(auditFile)).toBe(true);
      const lines = readText(auditFile).trim().split('\n');
      const lastEntry = JSON.parse(lines[lines.length - 1]);
      expect(lastEntry.event).toBe('evidence_skipped');
      expect(lastEntry.phase).toBe(4);
      expect(lastEntry.reason).toBe('Emergency hotfix');
      expect(lastEntry.commit_hash).toBe('unknown');
    });

    it('(g) rejects --skip-evidence without --reason', async () => {
      git('init --quiet --template=', tmpDir);
      createSprintState(tmpDir, 2);
      const code = await handlePhaseTransition([
        '4', 'completed', '--dir', tmpDir,
        '--skip-evidence',
      ]);
      expect(code).toBe(1);
    });

    it('returns ok for phases without evidence requirements (phase 1, 3, 5, 6)', () => {
      createSprintState(tmpDir, 2);
      for (const phase of [1, 3, 5, 6]) {
        const result = validateEvidence(phase, tmpDir);
        expect(result.ok).toBe(true);
        expect(result.errors).toHaveLength(0);
      }
    });

    it('accepts valid phase 4 evidence with head_commit matching current HEAD', () => {
      const currentHead = createRepository(tmpDir, 'aligned tests');
      createSprintState(tmpDir, 2);
      writeAlignmentReport(tmpDir, passingAlignment(currentHead));
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('validates spec_hash when specification.yaml exists', () => {
      const currentHead = createRepository(tmpDir, 'aligned specification');
      createSprintState(tmpDir, 2);
      // Create a specification.yaml
      const specContent = 'requirements:\n  - id: REQ-001\n';
      fs.writeFileSync(path.join(tmpDir, 'specification.yaml'), specContent);

      // Compute expected hash
      const crypto = require('crypto');
      const expectedHash = crypto.createHash('sha256').update(specContent, 'utf8').digest('hex');

      writeAlignmentReport(tmpDir, passingAlignment(currentHead, { spec_hash: expectedHash }));
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(true);
    });

    // ------------------------------------------------------------------
    // #834: the evidence gate bound spec_hash to the WHOLE root spec, so a
    // sprint that legitimately scores against its own scope slice could never
    // pass it -- a real PASS was forced to spend the `--skip-evidence` quota to
    // work around a BINDING problem rather than a missing-evidence one. The
    // same block also skipped validation silently when the root spec was absent.
    // ------------------------------------------------------------------

    const sha256 = (text) => require('crypto').createHash('sha256').update(text, 'utf8').digest('hex');

    it('AC-834-01: spec_path selects the file whose hash is verified', () => {
      const currentHead = createRepository(tmpDir, 'scoped specification');
      createSprintState(tmpDir, 2);
      // The root spec changed after the report was generated, but the sprint
      // scored against its own slice, which did NOT change.
      fs.writeFileSync(path.join(tmpDir, 'specification.yaml'), 'requirements:\n  - id: REQ-ROOT-NEW\n');
      const scopeDir = path.join(tmpDir, '.sprint-state', 'phase-outputs');
      fs.mkdirSync(scopeDir, { recursive: true });
      const scope = 'requirements:\n  - id: REQ-M0L-01\n';
      fs.writeFileSync(path.join(scopeDir, 'specification-m0l-scope.yaml'), scope);

      writeAlignmentReport(tmpDir, passingAlignment(currentHead, { spec_path: '.sprint-state/phase-outputs/specification-m0l-scope.yaml', spec_hash: sha256(scope) }));
      const result = validateEvidence(4, tmpDir);
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
    });

    it('AC-834-02: a scoped report still BLOCKs when its own slice is stale', () => {
      // The strength of the invariant must not weaken with the scope: binding to
      // a different file is not the same as not binding.
      const currentHead = createRepository(tmpDir, 'stale slice');
      createSprintState(tmpDir, 2);
      const scopeDir = path.join(tmpDir, '.sprint-state', 'phase-outputs');
      fs.mkdirSync(scopeDir, { recursive: true });
      fs.writeFileSync(path.join(scopeDir, 'scope.yaml'), 'requirements:\n  - id: REQ-CHANGED\n');

      writeAlignmentReport(tmpDir, passingAlignment(currentHead, { spec_path: '.sprint-state/phase-outputs/scope.yaml', spec_hash: sha256('requirements:\n  - id: REQ-ORIGINAL\n') }));
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('scope.yaml'))).toBe(true);
    });

    it('AC-834-03: a named spec that is GONE is an error, not a silent skip', () => {
      // Before: `if (fs.existsSync(specPath))` meant a renamed or absent root spec
      // disabled the entire anti-staleness check with no output at all.
      const currentHead = createRepository(tmpDir, 'spec renamed away');
      createSprintState(tmpDir, 2);
      writeAlignmentReport(tmpDir, passingAlignment(currentHead, { spec_hash: sha256('anything') }));
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.some(m => /does not exist/i.test(m))).toBe(true);
    });

    it('AC-834-03b: NO spec at all is a WARNING with a reason, never silence and never a block', () => {
      // The defect was the SILENCE, not the absence: a project that keeps no
      // specification.yaml is legitimate. What it may not do is look verified.
      const currentHead = createRepository(tmpDir, 'no spec declared');
      createSprintState(tmpDir, 2);
      writeAlignmentReport(tmpDir, passingAlignment(currentHead));
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(true);
      expect(result.warnings.some(m => /NOT verified/i.test(m))).toBe(true);
    });

    it('AC-834-04: spec_path may not escape the repository', () => {
      // The field is attacker-controlled evidence. It must not read an arbitrary
      // path, or the hash check becomes a way to make the gate hash anything.
      const currentHead = createRepository(tmpDir, 'escape attempt');
      createSprintState(tmpDir, 2);
      fs.writeFileSync(path.join(tmpDir, 'specification.yaml'), 'requirements:\n  - id: REQ-001\n');
      writeAlignmentReport(tmpDir, passingAlignment(currentHead, { spec_path: '../../etc/hostname', spec_hash: sha256('x') }));
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => /spec_path/.test(e))).toBe(true);
    });

    it('BLOCKs when spec_hash does not match specification.yaml', () => {
      const currentHead = createRepository(tmpDir, 'stale specification');
      createSprintState(tmpDir, 2);
      fs.writeFileSync(path.join(tmpDir, 'specification.yaml'), 'requirements:\n  - id: REQ-001\n');
      writeAlignmentReport(tmpDir, passingAlignment(currentHead, { spec_hash: 'wronghash000000000000000000000000000000000000000000000000000000' }));
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('spec_hash'))).toBe(true);
    });

    it('BLOCKs when required fields are missing from evidence', () => {
      createSprintState(tmpDir, 2);
      writeAlignmentReport(tmpDir, {
        alignment_status: 'PASS',
        // missing head_commit and spec_hash
      });
      const result = validateEvidence(4, tmpDir);
      expect(result.ok).toBe(false);
      expect(result.errors.some(e => e.includes('head_commit'))).toBe(true);
    });

    it('does NOT validate evidence for non-completed statuses', async () => {
      git('init --quiet --template=', tmpDir);
      createSprintState(tmpDir, 2);
      // in_progress should not trigger evidence validation
      const code = await handlePhaseTransition(['4', 'in_progress', '--dir', tmpDir]);
      expect(code).toBe(0);
    });

    it('handlePhaseTransition BLOCKs phase 4 completed without evidence for new sprint', async () => {
      git('init --quiet --template=', tmpDir);
      createSprintState(tmpDir, 2);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const code = await handlePhaseTransition(['4', 'completed', '--dir', tmpDir]);
      expect(code).toBe(1);
      errorSpy.mockRestore();
    });

    it('handlePhaseTransition allows phase 4 completed with valid evidence', async () => {
      const currentHead = createRepository(tmpDir, 'aligned tests');
      createSprintState(tmpDir, 2);
      writeAlignmentReport(tmpDir, passingAlignment(currentHead));
      const code = await handlePhaseTransition(['4', 'completed', '--dir', tmpDir]);
      expect(code).toBe(0);
    });
  });
});
