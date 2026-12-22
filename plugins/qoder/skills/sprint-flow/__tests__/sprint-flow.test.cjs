/**
 * @test REQ-SF-001 Sprint Flow Trigger Accuracy
 * @intent Verify that sprint-flow SKILL.md trigger detection correctly distinguishes
 *        between valid sprint-flow requests and unrelated queries
 * @covers AC-SF-001-01, AC-SF-001-02, AC-SF-001-03
 */
const fs = require('fs');
const path = require('path');

const SKILL_MD_PATH = path.join(__dirname, '..', 'SKILL.md');
const REFERENCES_DIR = path.join(__dirname, '..', 'references');
const PHASE_OVERVIEW_PATH = path.join(REFERENCES_DIR, 'phase-overview.md');
const PHASE_2_BUILD_PATH = path.join(REFERENCES_DIR, 'phase-3-build.md');
const ORCHESTRATION_RULES_PATH = path.join(REFERENCES_DIR, 'orchestration-rules.md');

let skillContent = '';
let phaseOverviewContent = '';

function loadSkillMd() {
  try {
    skillContent = fs.readFileSync(SKILL_MD_PATH, 'utf-8');
    if (fs.existsSync(PHASE_OVERVIEW_PATH)) {
      phaseOverviewContent = fs.readFileSync(PHASE_OVERVIEW_PATH, 'utf-8');
    }
  } catch (err) {
    throw new Error(`cannot load skill docs: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

// Search across SKILL.md AND references/phase-overview.md (progressive disclosure: sections
// like "Unique Value Proposition" and "Phase Flow Consistency" moved to reference file).
function contentIncludes(str) {
  return skillContent.includes(str) || phaseOverviewContent.includes(str);
}
function contentSplit(str) {
  // Return the part after str from whichever file contains it.
  // Throws descriptive error instead of returning undefined so callers
  // get a clear assertion message rather than a TypeError crash.
  if (skillContent.includes(str)) return skillContent.split(str)[1];
  if (phaseOverviewContent.includes(str)) return phaseOverviewContent.split(str)[1];
  throw new Error(`Section "${str}" not found in SKILL.md or references/phase-overview.md`);
}

function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  const yaml = match[1];
  const result = {};
  // Parse simple YAML key-value pairs and lists
  const lines = yaml.split('\n');
  let currentKey = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const kvMatch = trimmed.match(/^(\w[\w_]*):\s*(.*)/);
    if (kvMatch) {
      currentKey = kvMatch[1];
      const val = kvMatch[2].trim();
      if (val === '') {
        result[currentKey] = [];
      } else if (val.startsWith('"') || val.startsWith("'")) {
        result[currentKey] = val.slice(1, -1);
      } else {
        result[currentKey] = val;
      }
    } else if (trimmed.startsWith('- ') && currentKey) {
      const item = trimmed.slice(2).trim().replace(/^["'](.*)["'].*$/, '$1');
      if (!Array.isArray(result[currentKey])) result[currentKey] = [];
      result[currentKey].push(item);
    }
  }
  return result;
}

// === Trigger Accuracy Tests ===

function testPositiveTriggersArePresent() {
  const frontmatter = parseFrontmatter(skillContent);
  const triggers = frontmatter.triggers || [];
  const required = ['/sprint-flow', 'start sprint', '开发新功能', '一键开发'];
  const missing = required.filter(r => !triggers.some(t => t.includes(r)));
  if (missing.length > 0) {
    throw new Error(`Missing positive triggers: ${missing.join(', ')}`);
  }
  console.log('  ✓ Positive triggers are present');
}

function testNegativeTriggersArePresent() {
  const frontmatter = parseFrontmatter(skillContent);
  const negTriggers = frontmatter.triggers_negative_examples || [];
  if (negTriggers.length < 8) {
    throw new Error(`triggers_negative_examples must have at least 8 entries, got ${negTriggers.length}`);
  }
  console.log(`  ✓ Negative triggers have ${negTriggers.length} entries (>= 8 required)`);
}

function testNegativeTriggerPhrases() {
  // These phrases must NOT trigger sprint-flow
  const shouldNotTrigger = [
    '实现排序算法',
    '实现一下',
    '帮我实现这个函数',
    '怎么实现登录功能',
    'start spring boot',
    '开发环境配置',
    '一键部署',
    '新功能建议',
    'implement a sort function',
    'how to implement auth',
  ];
  for (const phrase of shouldNotTrigger) {
    // Verify phrase is in triggers_negative_examples
    const frontmatter = parseFrontmatter(skillContent);
    const negTriggers = frontmatter.triggers_negative_examples || [];
    const found = negTriggers.some(n => n.includes(phrase) || phrase.includes(n));
    if (!found) {
      throw new Error(`Negative trigger phrase "${phrase}" not found in triggers_negative_examples`);
    }
  }
  console.log(`  ✓ All ${shouldNotTrigger.length} negative trigger phrases verified`);
}

function testPositiveTriggerPhrases() {
  const shouldTrigger = [
    '开发用户认证模块',
    '/sprint-flow',
    '一键开发 REST API',
  ];
  for (const phrase of shouldTrigger) {
    const frontmatter = parseFrontmatter(skillContent);
    const triggers = frontmatter.triggers || [];
    // Match against frontmatter triggers OR check body trigger table for broader patterns
    const matched = triggers.some(t =>
      phrase.includes(t) || t.includes(phrase) || phrase.includes('/sprint-flow')
    ) || skillContent.includes(phrase);
    if (!matched) {
      throw new Error(`Positive trigger phrase "${phrase}" should match at least one trigger`);
    }
  }
  console.log(`  ✓ All ${shouldTrigger.length} positive trigger phrases verified`);
}

function testNegativeTestCasesExist() {
  // Count test case entries by matching "input:" lines in triggers_negative_test_cases YAML block
  const fmMatch = skillContent.match(/^---\n([\s\S]*?)\n---/);
  if (!fmMatch) throw new Error('Frontmatter not found');
  const yaml = fmMatch[1];

  // Find triggers_negative_test_cases block and count "- input:" lines within it
  const testCasesSection = yaml.split('triggers_negative_test_cases:')[1];
  if (!testCasesSection) throw new Error('triggers_negative_test_cases not found in frontmatter');

  const count = (testCasesSection.match(/^\s+- input:/gm) || []).length;
  if (count < 11) {
    throw new Error(`triggers_negative_test_cases must have at least 11 entries, got ${count}`);
  }
  console.log(`  ✓ Negative test cases have ${count} entries (>= 11 required)`);
}

// === Phase Transition Tests ===

function testWorkflowStepsOrder() {
  const frontmatter = parseFrontmatter(skillContent);
  const steps = frontmatter.workflow_steps || [];
  if (steps.length !== 6) {
    throw new Error(`workflow_steps must have exactly 6 entries, got ${steps.length}`);
  }

  const expectedOrder = [
    'PREP', 'DESIGN', 'BUILD', 'VERIFY', 'SHIP', 'CLOSE',
  ];

  for (let i = 0; i < expectedOrder.length; i++) {
    if (!steps[i].includes(expectedOrder[i])) {
      throw new Error(
        `workflow_steps[${i}] should contain "${expectedOrder[i]}", got "${steps[i]}"`
      );
    }
  }
  console.log('  ✓ workflow_steps order matches canonical 6-phase sequence');
}

function testPhaseFlowDiagramOrder() {
  // The Phase Flow diagram in the body must show: PREP → ... → SHIP → CLOSE
  const flowMatch = skillContent.match(/PREP →.*CLOSE/);
  if (!flowMatch) {
    throw new Error('Phase Flow diagram not found in SKILL.md body');
  }
  const flow = flowMatch[0];

  // Verify VERIFY comes before SHIP
  const verifyPos = flow.indexOf('VERIFY');
  const shipPos = flow.indexOf('SHIP');
  const closePos = flow.indexOf('CLOSE');
  if (verifyPos === -1 || shipPos === -1 || closePos === -1) {
    throw new Error('Phase Flow diagram missing required phases');
  }
  if (verifyPos > shipPos) {
    throw new Error('VERIFY must come before SHIP in phase flow diagram');
  }
  if (shipPos > closePos) {
    throw new Error('SHIP must come before CLOSE in phase flow diagram');
  }
  console.log('  ✓ Phase Flow diagram has correct ordering');
}

function testPhaseFlowConsistencySectionExists() {
  if (!contentIncludes('Phase Flow Consistency')) {
    throw new Error('SKILL.md or references/phase-overview.md must contain "Phase Flow Consistency" section');
  }
  console.log('  ✓ Phase Flow Consistency section exists');
}

function testCanonicalPhaseOrderTableExists() {
  if (!contentIncludes('Canonical Phase Order')) {
    throw new Error('SKILL.md or references/phase-overview.md must contain "Canonical Phase Order" table');
  }
  console.log('  ✓ Canonical Phase Order table exists');
}

function testAll11PhasesInPhaseFlowConsistency() {
  const section = contentSplit('Phase Flow Consistency');
  const requiredPhases = [
    'PREP', 'DESIGN', 'BUILD', 'VERIFY', 'SHIP', 'CLOSE',
  ];
  for (const phase of requiredPhases) {
    if (!section.includes(phase)) {
      throw new Error(`Phase Flow Consistency section missing phase: ${phase}`);
    }
  }
  console.log('  ✓ All 6 phases referenced in Phase Flow Consistency section');
}

// === Force Levels Tests ===

function testForceLevelsDocumentExists() {
  const forceLevelsPath = path.join(REFERENCES_DIR, 'force-levels.md');
  if (!fs.existsSync(forceLevelsPath)) {
    throw new Error('references/force-levels.md must exist');
  }
  const content = fs.readFileSync(forceLevelsPath, 'utf-8');
  if (!content.includes('轻量') || !content.includes('标准') || !content.includes('复杂')) {
    throw new Error('force-levels.md must document lightweight/standard/complex levels');
  }
  console.log('  ✓ force-levels.md exists and documents three levels');
}

function testForceLevelsRequiresDelphi() {
  const forceLevelsContent = fs.readFileSync(
    path.join(REFERENCES_DIR, 'force-levels.md'), 'utf-8'
  );
  if (!forceLevelsContent.includes('Delphi') && !forceLevelsContent.includes('delphi')) {
    throw new Error('force-levels.md must reference Delphi review requirement');
  }
  console.log('  ✓ force-levels.md requires Delphi review for all levels');
}

// === Value Proposition Tests ===

function testUniqueValuePropositionExists() {
  if (!contentIncludes('Unique Value Proposition')) {
    throw new Error('SKILL.md or references/phase-overview.md must contain "Unique Value Proposition" section');
  }
  console.log('  ✓ Unique Value Proposition section exists');
}

function testUvpMentionsContextIsolation() {
  const section = contentSplit('Unique Value Proposition');
  // Guards the MECHANISM, not a number. This assertion used to require the
  // literal '40' and '67' -- a figure with no measurement behind it anywhere in
  // the repo, copied between docs and pinned here so it could never be corrected.
  // What actually distinguishes ralph-loop is that a REQ starts from a clean
  // context instead of inheriting one: that is checkable and does not rot.
  const mentionsIsolation =
    /clean context|context (?:does not|doesn't) accumulate|no cross-REQ context accumulation|Context Growth/i.test(
      section
    );
  if (!mentionsIsolation) {
    throw new Error(
      'Unique Value Proposition must explain the per-REQ clean-context mechanism'
    );
  }
  // And it must not resurrect an unsourced percentage as if it were measured.
  const unsourcedPercentage = /\b\d{1,3}\s*[-–]\s*\d{1,3}%\s*(?:token|Token)/.test(section);
  if (unsourcedPercentage) {
    throw new Error(
      'UVP states a token-savings percentage range; no measurement backs it, so do not reinstate one without data'
    );
  }
  console.log('  ✓ UVP explains per-REQ clean context without an unsourced figure');
}

function testUvpMentionsHardGate() {
  const section = contentSplit('Unique Value Proposition');
  if (!section.includes('HARD-GATE')) {
    throw new Error('Unique Value Proposition must mention HARD-GATE discipline');
  }
  console.log('  ✓ UVP mentions HARD-GATE discipline');
}

function testUvpMentionsEmergentRequirements() {
  const section = contentSplit('Unique Value Proposition');
  if (!section.toLowerCase().includes('emergent')) {
    throw new Error('Unique Value Proposition must mention emergent requirements');
  }
  console.log('  ✓ UVP mentions emergent requirements');
}

// === Phase Timing Tests ===

function testTimingSectionExists() {
  const phase2BuildContent = fs.readFileSync(PHASE_2_BUILD_PATH, 'utf-8');
  if (!phase2BuildContent.includes('Timing & Stability')) {
    throw new Error('phase-3-build.md must contain "Timing & Stability" section');
  }
  console.log('  ✓ Timing & Stability section exists in phase-3-build.md');
}

function testTimeoutRecommendationsExist() {
  const phase2BuildContent = fs.readFileSync(PHASE_2_BUILD_PATH, 'utf-8');
  const timeoutSection = phase2BuildContent.split('Timing & Stability')[1];
  if (!timeoutSection || !timeoutSection.includes('Timeout')) {
    throw new Error('Timing & Stability section must include timeout recommendations');
  }
  console.log('  ✓ Timeout recommendations exist');
}

function testExecutionTimeEstimatesExist() {
  const phase2BuildContent = fs.readFileSync(PHASE_2_BUILD_PATH, 'utf-8');
  if (!phase2BuildContent.includes('Expected Time')) {
    throw new Error('phase-3-build.md must include expected execution time estimates');
  }
  console.log('  ✓ Expected execution time estimates exist');
}

// === Orchestration Rules Tests ===

function testOrchestrationRulesExists() {
  if (!fs.existsSync(ORCHESTRATION_RULES_PATH)) {
    throw new Error('references/orchestration-rules.md must exist');
  }
  console.log('  ✓ orchestration-rules.md exists');
}

function testPhaseSubagentMatrixOrder() {
  const orchContent = fs.readFileSync(ORCHESTRATION_RULES_PATH, 'utf-8');
  // The matrix order reflects file names, but phases should all be present
  for (const phase of ['PREP', 'DESIGN', 'BUILD', 'VERIFY', 'SHIP', 'CLOSE']) {
    if (!orchContent.includes(phase)) {
      throw new Error(`orchestration-rules.md missing phase: ${phase}`);
    }
  }
  console.log('  ✓ Orchestration rules covers all key phases');
}

// === Run All Tests ===

function runTests(opts = {}) {
  const { exitOnFail = false } = opts;
  let passed = 0;
  let failed = 0;
  const errors = [];

  const tests = [
    { name: 'Positive triggers are present', fn: testPositiveTriggersArePresent },
    { name: 'Negative triggers have >= 8 entries', fn: testNegativeTriggersArePresent },
    { name: 'Negative trigger phrases verified', fn: testNegativeTriggerPhrases },
    { name: 'Positive trigger phrases verified', fn: testPositiveTriggerPhrases },
    { name: 'Negative test cases exist (>= 11)', fn: testNegativeTestCasesExist },
    { name: 'workflow_steps order matches canonical', fn: testWorkflowStepsOrder },
    { name: 'Phase Flow diagram has correct ordering', fn: testPhaseFlowDiagramOrder },
    { name: 'Phase Flow Consistency section exists', fn: testPhaseFlowConsistencySectionExists },
    { name: 'Canonical Phase Order table exists', fn: testCanonicalPhaseOrderTableExists },
    { name: 'All 6 phases in consistency section', fn: testAll11PhasesInPhaseFlowConsistency },
    { name: 'force-levels.md exists with three levels', fn: testForceLevelsDocumentExists },
    { name: 'force-levels.md requires Delphi review', fn: testForceLevelsRequiresDelphi },
    { name: 'Unique Value Proposition exists', fn: testUniqueValuePropositionExists },
    { name: 'UVP explains per-REQ clean context (no unsourced figure)', fn: testUvpMentionsContextIsolation },
    { name: 'UVP mentions HARD-GATE', fn: testUvpMentionsHardGate },
    { name: 'UVP mentions emergent requirements', fn: testUvpMentionsEmergentRequirements },
    { name: 'Timing & Stability section exists', fn: testTimingSectionExists },
    { name: 'Timeout recommendations exist', fn: testTimeoutRecommendationsExist },
    { name: 'Execution time estimates exist', fn: testExecutionTimeEstimatesExist },
    { name: 'orchestration-rules.md exists', fn: testOrchestrationRulesExists },
    { name: 'Orchestration covers all key phases', fn: testPhaseSubagentMatrixOrder },
    { name: 'Uncommitted Changes Gate section exists', fn: testUncommittedGateExists },
    { name: 'Uncommitted gate has escape valve', fn: testUncommittedGateEscapeValve },
    { name: 'Uncommitted gate has log path', fn: testUncommittedGateLogPath },
  ];

  loadSkillMd();

  for (const { name, fn } of tests) {
    try {
      fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`FAIL: ${name}: ${e.message}`);
    }
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  for (const e of errors) console.log(e);

  if (exitOnFail && failed > 0) {
    process.exit(1);
  }
  return failed > 0 ? 1 : 0;
}

// Uncommitted Changes Gate tests (must run after the section is added)
function testUncommittedGateExists() {
  const phase2BuildContent = fs.readFileSync(PHASE_2_BUILD_PATH, 'utf-8');
  if (!phase2BuildContent.includes('Uncommitted Changes Gate')) {
    throw new Error('phase-3-build.md must contain "Uncommitted Changes Gate" section');
  }
  console.log('  ✓ Uncommitted Changes Gate section exists');
}

function testUncommittedGateEscapeValve() {
  const phase2BuildContent = fs.readFileSync(PHASE_2_BUILD_PATH, 'utf-8');
  if (!phase2BuildContent.includes('SKIP_UNCOMMITTED_GATE')) {
    throw new Error('Uncommitted Changes Gate must provide SKIP_UNCOMMITTED_GATE escape valve');
  }
  console.log('  ✓ Uncommitted gate has SKIP_UNCOMMITTED_GATE escape valve');
}

function testUncommittedGateLogPath() {
  const phase2BuildContent = fs.readFileSync(PHASE_2_BUILD_PATH, 'utf-8');
  if (!phase2BuildContent.includes('.sprint-state/uncommitted-gate-log.json')) {
    throw new Error('Uncommitted Changes Gate must log to .sprint-state/uncommitted-gate-log.json');
  }
  console.log('  ✓ Uncommitted gate logs to .sprint-state/uncommitted-gate-log.json');
}

// When run directly (node script.js), call with exitOnFail for CLI behavior.
if (require.main === module) {
  const exitCode = runTests({ exitOnFail: true });
  process.exit(exitCode);
}

// Vitest discovery — wrap each test function as a vitest it() block
describe('sprint-flow SKILL.md', () => {
  beforeAll(() => { loadSkillMd(); });

  const tests = [
    { name: 'Positive triggers are present', fn: testPositiveTriggersArePresent },
    { name: 'Negative triggers have >= 8 entries', fn: testNegativeTriggersArePresent },
    { name: 'Negative trigger phrases verified', fn: testNegativeTriggerPhrases },
    { name: 'Positive trigger phrases verified', fn: testPositiveTriggerPhrases },
    { name: 'Negative test cases exist (>= 11)', fn: testNegativeTestCasesExist },
    { name: 'workflow_steps order matches canonical', fn: testWorkflowStepsOrder },
    { name: 'Phase Flow diagram has correct ordering', fn: testPhaseFlowDiagramOrder },
    { name: 'Phase Flow Consistency section exists', fn: testPhaseFlowConsistencySectionExists },
    { name: 'Canonical Phase Order table exists', fn: testCanonicalPhaseOrderTableExists },
    { name: 'All 6 phases in consistency section', fn: testAll11PhasesInPhaseFlowConsistency },
    { name: 'force-levels.md exists with three levels', fn: testForceLevelsDocumentExists },
    { name: 'force-levels.md requires Delphi review', fn: testForceLevelsRequiresDelphi },
    { name: 'Unique Value Proposition exists', fn: testUniqueValuePropositionExists },
    { name: 'UVP explains per-REQ clean context (no unsourced figure)', fn: testUvpMentionsContextIsolation },
    { name: 'UVP mentions HARD-GATE', fn: testUvpMentionsHardGate },
    { name: 'UVP mentions emergent requirements', fn: testUvpMentionsEmergentRequirements },
    { name: 'Timing & Stability section exists', fn: testTimingSectionExists },
    { name: 'Timeout recommendations exist', fn: testTimeoutRecommendationsExist },
    { name: 'Execution time estimates exist', fn: testExecutionTimeEstimatesExist },
    { name: 'orchestration-rules.md exists', fn: testOrchestrationRulesExists },
    { name: 'Orchestration covers all key phases', fn: testPhaseSubagentMatrixOrder },
    { name: 'Uncommitted Changes Gate section exists', fn: testUncommittedGateExists },
    { name: 'Uncommitted gate has escape valve', fn: testUncommittedGateEscapeValve },
    { name: 'Uncommitted gate has log path', fn: testUncommittedGateLogPath },
  ];

  for (const { name, fn } of tests) {
    it(name, () => { fn(); });
  }
});

module.exports = { runTests };
