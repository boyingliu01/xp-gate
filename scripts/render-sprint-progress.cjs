#!/usr/bin/env node
/**
 * render-sprint-progress.cjs
 *
 * Reads sprint-state.json and renders an ASCII progress dashboard.
 * Usage: node scripts/render-sprint-progress.cjs [path-to-sprint-state.json]
 *
 * Exit codes:
 *   0 - rendered successfully
 *   1 - file not found or parse error
 */

const fs = require('fs');
const path = require('path');

// ── Phase definitions (ordered, 6 phases — compact redesign v2) ─────────
// Old 11-phase → New 6-phase mapping:
//   -1 ISOLATE + -0.5 AUTO-ESTIMATE → 1 PREP
//   0 THINK + 1 PLAN                → 2 DESIGN
//   2 BUILD                         → 3 BUILD
//   3 REVIEW + 4 FEEDBACK           → 4 VERIFY
//   5 SHIP + 6 LAND                 → 5 SHIP
//   7 USER ACCEPTANCE + 8 CLEANUP   → 6 CLOSE
const PHASE_PREP = 1;
const PHASE_DESIGN = 2;
const PHASE_BUILD = 3;
const PHASE_VERIFY = 4;
const PHASE_SHIP = 5;
const PHASE_CLOSE = 6;

const PHASES = [
  { num: PHASE_PREP, name: 'PREP',   label: 'Phase 1/6' },
  { num: PHASE_DESIGN, name: 'DESIGN', label: 'Phase 2/6' },
  { num: PHASE_BUILD, name: 'BUILD',  label: 'Phase 3/6' },
  { num: PHASE_VERIFY, name: 'VERIFY', label: 'Phase 4/6' },
  { num: PHASE_SHIP, name: 'SHIP',   label: 'Phase 5/6' },
  { num: PHASE_CLOSE, name: 'CLOSE',  label: 'Phase 6/6' },
];

// ── Legacy phase number → new phase number mapping (backward compat) ────
// Only map numbers that are UNAMBIGUOUSLY legacy:
//   - Negative numbers (-1, -0.5) are always legacy
//   - 0 is always legacy (THINK, doesn't exist in new model)
//   - 7, 8 are always legacy (USER ACCEPTANCE, CLEANUP — not in new model's 1-6)
// Numbers 1-6 are ambiguous (could be old or new), so they are NOT mapped here.
// For legacy 1-6, the phase_history entry's phase_name provides disambiguation.
const LEGACY_PHASE_MAP = {
  '-1': PHASE_PREP,       // ISOLATE → PREP
  '-0.5': PHASE_PREP,     // AUTO-ESTIMATE → PREP
  '0': PHASE_DESIGN,      // THINK → DESIGN
  '7': PHASE_CLOSE,       // USER ACCEPTANCE → CLOSE
  '8': PHASE_CLOSE,       // CLEANUP → CLOSE
};

/**
 * Detect whether a sprint-state uses legacy 11-phase or new 6-phase model.
 * Legacy markers: negative phase numbers, 0, 7, 8, or legacy phase names.
 * @param {object} state
 * @returns {boolean}
 */
function isLegacyState(state) {
  // Explicit schema version check
  if (state.schema_version === 2 || state.phase_model === 'compact') {
    return false;
  }
  if (isLegacyPhaseValue(state.phase)) return true;
  // Check phase_history for legacy markers
  const history = state.phase_history;
  if (!history) return false;
  return history.some((h) => isLegacyHistoryEntry(h));
}

// Phase numbers that do not exist in the current 6-phase model. Negative values
// came from the pre-compact model; 0 and 7/8 were sentinels for "not started"
// and post-close bookkeeping.
const LEGACY_PHASE_NUMBERS = ['-1', '-0.5', '0', '7', '8'];

/**
 * True when `phase` is an unambiguous legacy phase number.
 * `undefined` and `null` mean "never recorded", which is not legacy.
 * @param {unknown} phase
 * @returns {boolean}
 */
function isLegacyPhaseValue(phase) {
  if (phase === undefined || phase === null) return false;
  return LEGACY_PHASE_NUMBERS.includes(String(phase));
}

/**
 * True when a phase_history entry carries a legacy number or a name the current
 * model does not have.
 * @param {{ phase?: unknown, phase_name?: string }} entry
 * @returns {boolean}
 */
function isLegacyHistoryEntry(entry) {
  if (isLegacyPhaseValue(entry.phase)) return true;
  return Boolean(entry.phase_name && LEGACY_ONLY_NAMES[entry.phase_name]);
}

// Phase names that only exist in legacy model (not in new 6-phase)
const LEGACY_ONLY_NAMES = {
  'ISOLATE': true,
  'AUTO-ESTIMATE': true,
  'THINK': true,
  'PLAN': true,
  'REVIEW': true,
  'FEEDBACK': true,
  'LAND': true,
  'USER ACCEPT': true,
  'USER ACCEPTANCE': true,
};

// Legacy phase names → new phase numbers (for phase_name based disambiguation)
const LEGACY_PHASE_NAMES = {
  'ISOLATE': PHASE_PREP,
  'AUTO-ESTIMATE': PHASE_PREP,
  'THINK': PHASE_DESIGN,
  'PLAN': PHASE_DESIGN,
  'BUILD': PHASE_BUILD,
  'REVIEW': PHASE_VERIFY,
  'USER ACCEPT': PHASE_CLOSE,
  'USER ACCEPTANCE': PHASE_CLOSE,
  'FEEDBACK': PHASE_VERIFY,
  'SHIP': PHASE_SHIP,
  'LAND': PHASE_SHIP,
  'CLEANUP': PHASE_CLOSE,
};

// Legacy phase numbers 1-6 → new phase numbers (only applied when isLegacyState)
const LEGACY_NUM_MAP_1_6 = {
  [PHASE_PREP]: PHASE_DESIGN,     // PLAN → DESIGN
  [PHASE_DESIGN]: PHASE_BUILD,    // BUILD → BUILD
  [PHASE_BUILD]: PHASE_VERIFY,    // REVIEW → VERIFY
  [PHASE_VERIFY]: PHASE_VERIFY,   // FEEDBACK → VERIFY
  [PHASE_SHIP]: PHASE_SHIP,       // SHIP → SHIP
  [PHASE_CLOSE]: PHASE_SHIP,      // LAND → SHIP
};

/**
 * Normalize a phase number: if it's a legacy number, map to new.
 * @param {number} phaseNum
 * @param {boolean} isLegacy - if true, treat 1-6 as legacy numbers too
 * @returns {number}
 */
function normalizePhaseNum(phaseNum, isLegacy) {
  const key = String(phaseNum);
  // Unambiguous legacy numbers always map
  if (LEGACY_PHASE_MAP[key] !== undefined) {
    return LEGACY_PHASE_MAP[key];
  }
  // Ambiguous 1-6: only map if we know this is a legacy state
  if (isLegacy && LEGACY_NUM_MAP_1_6[phaseNum] !== undefined) {
    return LEGACY_NUM_MAP_1_6[phaseNum];
  }
  return phaseNum;
}

/**
 * Normalize a phase_history entry to new phase number.
 * Uses phase_name for disambiguation when available.
 * @param {{phase: number, phase_name?: string}} entry
 * @param {boolean} isLegacy
 * @returns {number}
 */
function normalizeHistoryPhase(entry, isLegacy) {
  // If entry has phase_name and it's a legacy name, use name-based mapping
  if (entry.phase_name && LEGACY_PHASE_NAMES[entry.phase_name] !== undefined) {
    return LEGACY_PHASE_NAMES[entry.phase_name];
  }
  // Fall back to number-based mapping
  return normalizePhaseNum(entry.phase, isLegacy);
}

const STATUS_ICONS = {
  completed: '\u2705',
  running:   '\uD83D\uDD04',
  paused:    '\u23F8\uFE0F',
  pending:   '\u2B1C',
  skipped:   '\u23ED\uFE0F',
  failed:    '\u274C',
};

const PROGRESS_CHARS = {
  completed: '\u2588',
  running:   '\u2593',
  pending:   '\u2591',
  skipped:   '\u2592',
};

// ── Next-action lookup (6-phase model) ──────────────────────────────────
const NEXT_ACTIONS = {
  '1:completed':   ['确认设计', '检查 worktree 路径和规模评估，准备进入设计阶段'],
  '1:running':     ['准备环境', '正在创建 worktree 和评估规模'],
  '1:paused':      ['确认评估', '查看 PREP 结果，确认流程级别'],
  '2:completed':   ['确认设计', '设计已通过 Delphi 共识，检查 specification.yaml'],
  '2:running':     ['等待设计', 'brainstorming + autoplan + delphi-review 进行中'],
  '2:paused':      ['审阅设计', '设计文档等待您的 APPROVED 确认'],
  '3:completed':   ['开始验证', 'BUILD 完成，进入 Phase 4 VERIFY'],
  '3:running':     ['等待构建', 'ralph-loop 迭代中，无需操作'],
  '4:completed':   ['准备发布', '验证完成，准备进入 Phase 5 SHIP'],
  '4:running':     ['等待验证', 'code-walkthrough + QA + retro 进行中'],
  '4:paused':      ['等待验证', '验证阶段暂停，检查评审结果'],
  '5:completed':   ['确认合并', 'PR 已创建/合并，确认部署结果'],
  '5:running':     ['等待发布', 'PR 创建 + 合并 + 部署进行中'],
  '5:paused':      ['确认合并', 'PR 已创建，确认是否合并'],
  '6:completed':   ['Sprint 完成', '检查 Sprint Summary，如有 emergent issues 考虑 Sprint 2'],
  '6:running':     ['等待收尾', '用户验收或清理进行中'],
  '6:paused':      ['执行验收', '必须人工验收，请实际使用后确认'],
};

// ── Helpers ─────────────────────────────────────────────────────────────

/**
 * Format seconds into human-readable duration.
 * @param {number|null|undefined} secs
 * @returns {string}
 */
/** Seconds in one minute, hour and day. */
const MINUTE = 60;
const HOUR = MINUTE * 60;
const DAY = HOUR * 24;

/** `h m`, from a value already known to be at least an hour. */
function hoursAndMinutes(secs) {
  return `${Math.floor(secs / HOUR)}h ${Math.floor((secs % HOUR) / MINUTE)}m`;
}

/** `d h`, from a value already known to be at least a day. */
function daysAndHours(secs) {
  return `${Math.floor(secs / DAY)}d ${Math.floor((secs % DAY) / HOUR)}h`;
}

/**
 * Format a duration in seconds as a compact human string.
 *
 * Sub-minute values are ROUNDED rather than floored: a 45-second step printed as `0m`
 * would look like it did not run. Everything above a minute is floored, because a
 * fractional unit reads as precision the measurement does not have.
 */
function formatDuration(secs) {
  if (isUnmeasured(secs)) return '-';
  if (secs < MINUTE) return `${Math.round(secs)}s`;
  return formatLongDuration(secs);
}

/** Whether this duration was never measured, or is negative. */
function isUnmeasured(secs) {
  return secs == null || secs < 0;
}

/** Minutes, or a two-part hour/day form for anything longer. */
function formatLongDuration(secs) {
  if (secs < HOUR) return `${Math.floor(secs / MINUTE)}m`;
  return secs < DAY ? hoursAndMinutes(secs) : daysAndHours(secs);
}

/**
 * Format ISO timestamp to "YYYY-MM-DD HH:MM".
 * @param {string|null} iso
 * @returns {string}
 */
function formatTimestamp(iso) {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '-';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '-';
  }
}

/**
 * Get phase status from phase_history array or infer from currentPhase.
 * Handles both new (1-6) and legacy (-1 to 8) phase numbers.
 * @param {Array|null} history
 * @param {number} phaseNum - new phase number (1-6)
 * @param {number} currentPhase - normalized new phase number (1-6)
 * @param {boolean} isLegacy - whether the source state is legacy
 * @returns {string}
 */
/**
 * The history entry recorded for a phase, or undefined.
 *
 * LEGACY histories number phases differently, so the comparison goes through
 * `normalizeHistoryPhase` rather than reading the number directly -- otherwise a legacy
 * sprint reports every phase as pending.
 */
function findPhaseEntry(history, phaseNum, isLegacy) {
  if (!history) return undefined;
  return history.find((h) => normalizeHistoryPhase(h, isLegacy) === phaseNum);
}

function getPhaseStatus(history, phaseNum, currentPhase, isLegacy) {
  const entry = findPhaseEntry(history, phaseNum, isLegacy);
  if (entry) return entry.status;
  // Backward compat: infer from currentPhase
  return PHASE_STATUS_BY_ORDER[Math.sign(phaseNum - currentPhase)];
}

/**
 * The status a phase has, relative to the current one.
 *
 * Phases before the current one are done, the current one is running, and later ones are
 * pending. As a table on `Math.sign` there is no "unreachable" arm, and the three-way
 * comparison reads as the rule rather than as three separate conditions.
 */
const PHASE_STATUS_BY_ORDER = {
  [-1]: 'completed',
  0: 'running',
  1: 'pending',
};

/**
 * Get phase duration from phase_history.
 * @param {Array|null} history
 * @param {number} phaseNum - new phase number (1-6)
 * @param {boolean} isLegacy
 * @returns {number|null}
 */
function getPhaseDuration(history, phaseNum, isLegacy) {
  const entry = findPhaseEntry(history, phaseNum, isLegacy);
  return entry ? entry.duration_seconds : null;
}

// ── Main render ─────────────────────────────────────────────────────────

/**
 * Render sprint progress dashboard.
 * @param {object} state - parsed sprint-state.json
 * @returns {string} rendered ASCII dashboard
 */
// Box geometry for every dashboard line. Kept at module scope so each section
// renderer below shares one definition of the width and padding rule.
const DASHBOARD_WIDTH = 60;

function padLine(left, right) {
  const content = `  ${left}`;
  const rightPart = right ? `  ${right}` : '';
  const gap = DASHBOARD_WIDTH - content.length - rightPart.length;
  return '|' + content + ' '.repeat(Math.max(1, gap)) + rightPart + '|';
}

/** One row per phase, resolved against the sprint history. */
function buildPhaseRows(state, currentPhase, isLegacy) {
  const history = state.phase_history || null;
  return PHASES.map((p) => {
    const status = getPhaseStatus(history, p.num, currentPhase, isLegacy);
    const icon = STATUS_ICONS[status] || STATUS_ICONS.pending;
    const duration = formatDuration(getPhaseDuration(history, p.num, isLegacy));
    return { ...p, status, icon, duration };
  });
}

/** Progress bar plus completion percentage. */
function buildProgress(phaseRows) {
  const total = PHASES.length;
  const completedCount = phaseRows.filter((r) => r.status === 'completed').length;
  return {
    pct: Math.round((completedCount / total) * 100),
    bar: phaseRows.map((r) => PROGRESS_CHARS[r.status] || PROGRESS_CHARS.pending).join(''),
  };
}

/** The next action and its one-line detail for a phase/status pair. */
function nextActionFor(currentPhase, currentStatus) {
  if (currentStatus === 'failed') {
    return ['\u5904\u7406\u9519\u8BEF', '\u67E5\u770B\u9519\u8BEF\u4FE1\u606F\uFF0C\u51B3\u5B9A\u4FEE\u590D\u6216\u653E\u5F03'];
  }
  const known = NEXT_ACTIONS[`${currentPhase}:${currentStatus}`];
  if (known) return known;
  return ['\u7EE7\u7EED\u6267\u884C', '\u51C6\u5907\u8FDB\u5165\u4E0B\u4E00\u9636\u6BB5'];
}

/** Declared outputs of the sprint, one indented line each. */
function buildOutputLines(outputs) {
  const keys = Object.keys(outputs);
  if (keys.length === 0) return ['    (\u65E0)'];
  return keys.map((k) => `    ${k}: ${outputs[k]}`);
}

/**
 * The dashboard's header block.
 *
 * The request and branch lines carry no right-hand value, so they get an empty cell
 * rather than a blank one -- `padLine` needs the cell to keep the border aligned.
 */
function headerLines(state, { border, empty, id, taskDesc, branch }) {
  return [
    border,
    padLine('SPRINT PROGRESS', id),
    border,
    padLine(`\u9700\u6C42: ${taskDesc}`, ''),
    padLine(`\u5206\u652F: ${branch}`, ''),
    padLine(`\u72B6\u6001: ${state.status || '-'}`, `\u542F\u52A8: ${formatTimestamp(state.started_at)}`),
    border,
    empty,
  ];
}

/** The placeholder printed for a field the state does not carry. */
const UNKNOWN_FIELD = '-';

/**
 * The header fields a dashboard shows.
 *
 * Every one falls back to a VISIBLE placeholder rather than an empty string: a blank
 * where the branch should be reads as "no branch", which is a different claim from
 * "not recorded".
 */
function headerFields(state) {
  const isolation = state.isolation || {};
  return {
    id: state.id || UNKNOWN_FIELD,
    taskDesc: state.task_description || UNKNOWN_FIELD,
    branch: isolation.branch || UNKNOWN_FIELD,
  };
}

/** The phase the sprint is on, normalised out of either numbering scheme. */
function currentPhaseOf(state, isLegacy) {
  return normalizePhaseNum(state.phase != null ? state.phase : 1, isLegacy);
}

function renderDashboard(state) {
  const { id, taskDesc, branch } = headerFields(state);
  const isLegacy = isLegacyState(state);
  const currentPhase = currentPhaseOf(state, isLegacy);
  const phaseRows = buildPhaseRows(state, currentPhase, isLegacy);
  const { pct, bar } = buildProgress(phaseRows);
  const currentDef = PHASES.find((p) => p.num === currentPhase) || PHASES[0];
  const currentStatus = getPhaseStatus(state.phase_history || null, currentPhase, currentPhase, isLegacy);
  const [nextAction, nextDetail] = nextActionFor(currentPhase, currentStatus);

  const border = '+' + '='.repeat(DASHBOARD_WIDTH) + '+';
  const empty = '|' + ' '.repeat(DASHBOARD_WIDTH) + '|';
  const outputs = state.outputs || {};

  const lines = headerLines(state, { border, empty, id, taskDesc, branch });

  pushBody(lines, { empty, border, phaseRows, bar, pct, currentPhase, currentDef, currentStatus, nextAction, nextDetail, outputs });
  return lines.join('\n');
}

/** The rows after the header: phases, the progress bar, the current phase, outputs. */
function pushBody(lines, ctx) {
  const { empty, border, phaseRows, bar, pct, currentPhase, currentDef, currentStatus, nextAction, nextDetail, outputs } = ctx;
  pushPhaseRows(lines, phaseRows);
  lines.push(empty);
  lines.push(padLine(`[${bar}] ${pct}%`, ''));
  lines.push(border);
  pushCurrentPhase(lines, empty, currentPhase, currentDef, currentStatus, nextAction, nextDetail);
  lines.push(border);
  pushOutputLines(lines, outputs);
  lines.push(border);
}

/** Append one padded row per phase. */
function pushPhaseRows(lines, phaseRows) {
  for (const r of phaseRows) {
    lines.push(padLine(`${r.icon} ${r.label} ${r.name.padEnd(14)}`, r.duration));
  }
}

/** Append the "where are we now / what next" block. */
function pushCurrentPhase(lines, empty, currentPhase, currentDef, currentStatus, nextAction, nextDetail) {
  lines.push(padLine(`> \u5F53\u524D: Phase ${currentPhase} ${currentDef.name}`, ''));
  lines.push(padLine(`  \u72B6\u6001: ${currentStatus}`, ''));
  lines.push(empty);
  lines.push(padLine(`\u4E0B\u4E00\u6B65: ${nextAction}`, ''));
  lines.push(padLine(`  ${nextDetail}`, ''));
}

/** Append the deliverables block. */
function pushOutputLines(lines, outputs) {
  lines.push(padLine('\u8F93\u51FA\u7269:', ''));
  for (const line of buildOutputLines(outputs)) {
    lines.push(padLine(line, ''));
  }
}

// ── CLI entry ───────────────────────────────────────────────────────────

function main() {
  const statePath = process.argv[2] || path.join(process.cwd(), '.sprint-state', 'sprint-state.json');

  if (!fs.existsSync(statePath)) {
    console.log(`[INFO] \u672A\u627E\u5230\u6D3B\u8DC3\u7684 Sprint\u3002\u6587\u4EF6\u4E0D\u5B58\u5728: ${statePath}`);
    console.log('\u8BF7\u5148\u8FD0\u884C /sprint-flow "[\u9700\u6C42\u63CF\u8FF0]" \u542F\u52A8\u65B0 Sprint\u3002');
    process.exit(1);
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (err) {
    console.error(`[ERROR] \u65E0\u6CD5\u89E3\u6790 sprint-state.json: ${err.message}`);
    process.exit(1);
  }

  const dashboard = renderDashboard(state);
  console.log(dashboard);

  if (state.status === 'completed') {
    console.log('\n[INFO] Sprint \u5DF2\u5B8C\u6210\u3002');
  }
}

// Export for testing
module.exports = { renderDashboard, formatDuration, formatTimestamp, getPhaseStatus, normalizePhaseNum, normalizeHistoryPhase, isLegacyState, LEGACY_PHASE_MAP, LEGACY_PHASE_NAMES, LEGACY_NUM_MAP_1_6, PHASES, STATUS_ICONS, PROGRESS_CHARS, NEXT_ACTIONS };

// Run if executed directly
if (require.main === module) {
  main();
}
