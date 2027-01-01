/**
 * Sprint-flow specification test-layer validation (#1182).
 *
 * Phase 2 (DESIGN) requires every acceptance criterion to declare a valid
 * test_type and every user-visible requirement to have at least one non-unit
 * (integration/e2e) criterion, unless it carries an explicit test_type_waiver.
 * Phase 4 (VERIFY) verifies that each declared integration/e2e layer actually
 * contains test files via `xp-gate test-layers --json`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { load: loadYaml } = require('js-yaml');

const TEST_TYPES = new Set(['unit', 'integration', 'e2e']);
const NON_UNIT_TYPES = new Set(['integration', 'e2e']);
const SPEC_CANDIDATES = [
  'specification.yaml',
  path.join('.sprint-state', 'phase-outputs', 'specification.yaml'),
];
const TEST_LAYERS_TIMEOUT_MS = 120000;

/** Read and parse the sprint specification, or null when absent/invalid. */
function loadSpecification(projectDir) {
  for (const rel of SPEC_CANDIDATES) {
    const file = path.join(projectDir, rel);
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    try {
      return { rel, doc: loadYaml(content), error: null };
    } catch (err) {
      return { rel, doc: null, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return null;
}

function specRoot(doc) {
  if (doc && typeof doc === 'object' && doc.specification && typeof doc.specification === 'object') {
    return doc.specification;
  }
  return doc && typeof doc === 'object' ? doc : {};
}

function criteriaFor(root, req) {
  if (Array.isArray(req.acceptance_criteria)) return req.acceptance_criteria;
  const top = Array.isArray(root.acceptance_criteria) ? root.acceptance_criteria : [];
  return top.filter((ac) => ac && ac.requirement === req.id);
}

function allCriteria(root, reqs) {
  const out = [];
  for (const req of reqs) {
    for (const ac of criteriaFor(root, req)) out.push({ req, ac });
  }
  const top = Array.isArray(root.acceptance_criteria) ? root.acceptance_criteria : [];
  for (const ac of top) {
    if (!out.some((entry) => entry.ac === ac)) out.push({ req: null, ac });
  }
  return out;
}

function criterionLabel(entry) {
  const id = entry.ac && typeof entry.ac.id === 'string' && entry.ac.id.length > 0
    ? entry.ac.id
    : 'acceptance criterion';
  return id;
}

/** Phase-2 DESIGN validation: test_type present/valid + user-visible non-unit. */
function collectSpecTestTypeIssues(projectDir) {
  const errors = [];
  const warnings = [];
  const loaded = loadSpecification(projectDir);
  if (!loaded) return { errors, warnings };
  if (loaded.error) {
    errors.push(`${loaded.rel}: invalid YAML (${loaded.error})`);
    return { errors, warnings };
  }
  const root = specRoot(loaded.doc);
  const reqs = Array.isArray(root.requirements) ? root.requirements : [];
  for (const entry of allCriteria(root, reqs)) {
    const type = entry.ac && entry.ac.test_type;
    if (!TEST_TYPES.has(type)) {
      errors.push(`${loaded.rel}: ${criterionLabel(entry)} must declare test_type unit|integration|e2e`);
    }
  }
  for (const req of reqs) {
    if (!req || req.user_visible !== true) continue;
    const acs = criteriaFor(root, req);
    const nonUnit = acs.some((ac) => ac && NON_UNIT_TYPES.has(ac.test_type));
    const waiver = typeof req.test_type_waiver === 'string' && req.test_type_waiver.trim() !== '';
    if (!nonUnit && !waiver) {
      errors.push(`${loaded.rel}: user-visible ${req.id || 'requirement'} needs an integration/e2e acceptance criterion or test_type_waiver`);
    }
    if (!nonUnit && waiver) {
      warnings.push(`${loaded.rel}: ${req.id} non-unit requirement waived: ${req.test_type_waiver}`);
    }
  }
  return { errors, warnings };
}

/** Phase-4 VERIFY: each declared integration/e2e AC must have layer test files. */
function collectPhase4LayerIssues(projectDir) {
  const loaded = loadSpecification(projectDir);
  if (!loaded || loaded.error) return [];
  const root = specRoot(loaded.doc);
  const reqs = Array.isArray(root.requirements) ? root.requirements : [];
  const entries = allCriteria(root, reqs).filter((entry) => entry.ac && NON_UNIT_TYPES.has(entry.ac.test_type));
  if (entries.length === 0) return [];
  const bin = path.resolve(__dirname, '..', 'bin', 'xp-gate.js');
  let stdout;
  try {
    stdout = execFileSync(process.execPath, [bin, 'test-layers', '--json', '--cwd', projectDir], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: TEST_LAYERS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
    });
  } catch (err) {
    return [`test-layers --gate failed to run: ${err instanceof Error ? err.message : String(err)}`];
  }
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    return ['test-layers --gate output is not valid JSON'];
  }
  const errors = [];
  for (const entry of entries) {
    const layer = entry.ac.test_type;
    const count = report && report.layers && report.layers[layer]
      ? Number(report.layers[layer].test_files)
      : 0;
    if (!(count > 0)) {
      errors.push(`specification.yaml: ${criterionLabel(entry)} declares test_type ${layer} but project has 0 ${layer} test files (test-layers --gate)`);
    }
  }
  return errors;
}

/** Phase dispatcher for phase-transition.js (2 = DESIGN, 4 = VERIFY). */
function collectSprintSpecIssues(phase, projectDir) {
  if (phase === 2) return collectSpecTestTypeIssues(projectDir);
  if (phase === 4) return { errors: collectPhase4LayerIssues(projectDir), warnings: [] };
  return { errors: [], warnings: [] };
}

function applySprintSpecIssues(phase, projectDir, errors, warnings, isLegacySprint, recordProblem) {
  const issues = collectSprintSpecIssues(phase, projectDir);
  for (const msg of issues.errors) recordProblem(msg, errors, warnings, isLegacySprint);
  warnings.push(...issues.warnings);
}

module.exports = { collectSpecTestTypeIssues, collectPhase4LayerIssues, collectSprintSpecIssues, applySprintSpecIssues };
