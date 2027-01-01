'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  collectSpecTestTypeIssues,
  collectPhase4LayerIssues,
} = require('../spec-test-types.js');

function withDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-types-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function spec(requirements) {
  return `specification:\n  requirements:\n${requirements}`;
}

describe('spec test_type validation (#1182)', () => {
  it('accepts criteria with a valid test_type', () => {
    withDir({ 'specification.yaml': spec('    - id: REQ-1\n      acceptance_criteria:\n        - id: AC-1\n          test_type: unit\n') }, (dir) => {
      expect(collectSpecTestTypeIssues(dir)).toEqual({ errors: [], warnings: [] });
    });
  });

  it('rejects missing and invalid test_type', () => {
    withDir({ 'specification.yaml': spec('    - id: REQ-1\n      acceptance_criteria:\n        - id: AC-1\n        - id: AC-2\n          test_type: smoke\n') }, (dir) => {
      const { errors } = collectSpecTestTypeIssues(dir);
      expect(errors.join('\n')).toContain('AC-1 must declare test_type');
      expect(errors.join('\n')).toContain('AC-2 must declare test_type');
    });
  });

  it('requires a user-visible requirement to have a non-unit criterion or waiver', () => {
    const body = '    - id: REQ-UI\n      user_visible: true\n      acceptance_criteria:\n        - id: AC-UI\n          test_type: unit\n';
    withDir({ 'specification.yaml': spec(body) }, (dir) => {
      expect(collectSpecTestTypeIssues(dir).errors.join('\n')).toContain('user-visible REQ-UI');
    });
    withDir({ 'specification.yaml': spec(`${body}      test_type_waiver: docs-only change\n`) }, (dir) => {
      const result = collectSpecTestTypeIssues(dir);
      expect(result.errors).toEqual([]);
      expect(result.warnings.join('\n')).toContain('waived: docs-only change');
    });
  });

  it('phase 4 flags an integration criterion when the layer has zero test files', () => {
    withDir({
      'specification.yaml': spec('    - id: REQ-1\n      acceptance_criteria:\n        - id: AC-1\n          test_type: integration\n'),
      'src/app.ts': 'export const x = 1;\n',
    }, (dir) => {
      const errors = collectPhase4LayerIssues(dir);
      expect(errors.join('\n')).toContain('AC-1 declares test_type integration');
    });
  });

  it('phase 4 accepts an integration criterion with an integration test file', () => {
    withDir({
      'specification.yaml': spec('    - id: REQ-1\n      acceptance_criteria:\n        - id: AC-1\n          test_type: integration\n'),
      'src/app.ts': 'export const x = 1;\n',
      'src/app.integration.test.ts': 'export const tested = true;\n',
    }, (dir) => {
      expect(collectPhase4LayerIssues(dir)).toEqual([]);
    });
  });
});
