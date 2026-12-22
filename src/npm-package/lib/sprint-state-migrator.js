/**
 * Sprint State Migrator — legacy phase migration + rollback helpers.
 *
 * Extracted from SprintStateManager to satisfy god-class rule (≤15 methods).
 *
 * @module sprint-state-migrator
 */

'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Legacy phase number → v1 phase mapping
 */
/** v1 phase numbers (1-based), named so the legacy map reads as phases. */
const PHASE_PREP = 1;
const PHASE_DESIGN = 2;
const PHASE_BUILD = 3;
const PHASE_VERIFY = 4;
const PHASE_SHIP = 5;
const PHASE_CLOSE = 6;

const LEGACY_PHASE_MAP = {
  '-1': { phase: PHASE_PREP, phase_name: 'PREP' },
  '-0.5': { phase: PHASE_PREP, phase_name: 'PREP' },
  '0': { phase: PHASE_DESIGN, phase_name: 'DESIGN' },
  '1': { phase: PHASE_DESIGN, phase_name: 'DESIGN' },
  '2': { phase: PHASE_BUILD, phase_name: 'BUILD' },
  '3': { phase: PHASE_VERIFY, phase_name: 'VERIFY' },
  '4': { phase: PHASE_VERIFY, phase_name: 'VERIFY' },
  '5': { phase: PHASE_SHIP, phase_name: 'SHIP' },
  '6': { phase: PHASE_SHIP, phase_name: 'SHIP' },
  '7': { phase: PHASE_CLOSE, phase_name: 'CLOSE' },
  '8': { phase: PHASE_CLOSE, phase_name: 'CLOSE' },
};

const PHASE_NAMES = ['PREP', 'DESIGN', 'BUILD', 'VERIFY', 'SHIP', 'CLOSE'];

/**
 * Migrate legacy sprint-state.json to v1 schema.
 *
 * @param {Object} state - Raw state from file
 * @param {string} stateDir - Path to .sprint-state directory
 * @returns {Object} Migrated state with _schema_version: 1
 */
function migrateState(state, stateDir) {
  const warnings = [];

  state._schema_version = 1;

  if (!state.task_description) {
    state.task_description = '-';
    warnings.push('task_description was missing, set to "-"');
  }

  if (!state.id) {
    state.id = `sprint-${Date.now()}`;
    warnings.push('id was missing, generated from timestamp');
  }

  if (!state.status) { state.status = 'in_progress'; }
  if (!state.started_at) { state.started_at = new Date().toISOString(); }
  if (!state.phase_history) { state.phase_history = []; }
  if (!state.isolation) { state.isolation = { worktree_path: null, branch: null }; }

  state.phase_history = state.phase_history.map(entry =>
    normalizePhaseEntry(entry, warnings),
  );

  const currentPhaseNum = String(state.phase);
  const currentMapped = LEGACY_PHASE_MAP[currentPhaseNum];
  if (currentMapped) {
    state.phase = currentMapped.phase;
    warnings.push(`Migrated current phase ${currentPhaseNum} → ${currentMapped.phase}`);
  }

  state.phase_history = state.phase_history.map(entry => {
    if (entry.timestamp && !entry.started_at) {
      entry.started_at = entry.timestamp;
    }
    return entry;
  });

  if (warnings.length > 0) {
    logMigrationWarnings(warnings, stateDir);
  }

  return state;
}

/**
 * Migrate and normalize a single phase_history entry.
 *
 * Two passes, in this order:
 *   1. legacy numbering → current numbering via LEGACY_PHASE_MAP;
 *   2. field normalization: phase 1 historically carried `name` while phase 2+
 *      carried `phase_name` (transitionPhase always writes `phase_name`).
 *      Normalize to `phase_name` as the single canonical field, in BOTH
 *      directions so a half-migrated file converges. The legacy `name` is kept
 *      (not deleted) so any reader still consulting it keeps working.
 *
 * Ordering matters: the normalization must run for every entry, including those
 * the legacy remap just rewrote — LEGACY_PHASE_MAP covers every phase 1-6, so
 * gating normalization on "not remapped" would skip exactly the legacy files it
 * exists for. (#507 left such a file: phase 1 with `name: 'PREP'`, phase 2+
 * with `phase_name`.)
 *
 * @param {Object} entry - One phase_history entry (possibly legacy-shaped)
 * @param {string[]} warnings - Accumulator for human-readable migration notes
 * @returns {Object} The normalized entry
 */
function normalizePhaseEntry(entry, warnings) {
  const phaseNum = String(entry.phase);
  const mapped = LEGACY_PHASE_MAP[phaseNum];
  if (mapped) {
    warnings.push(`Migrated legacy phase ${entry.phase} → ${mapped.phase} (${mapped.phase_name})`);
    entry = { ...entry, phase: mapped.phase, phase_name: mapped.phase_name };
  }

  if (!entry.phase_name && entry.name) {
    entry.phase_name = entry.name;
  }
  if (!entry.phase_name && entry.phase >= PHASE_PREP && entry.phase <= PHASE_CLOSE) {
    entry.phase_name = PHASE_NAMES[entry.phase - 1];
  }
  if (!entry.name && entry.phase_name) {
    entry.name = entry.phase_name;
  }
  return entry;
}

/**
 * Create initial sprint state for new sprints.
 *
 * @param {string} projectRoot - Project root directory
 * @returns {Object} Initial state
 */
function createInitialState(projectRoot) {
  return {
    _schema_version: 1,
    evidence_schema_version: 2,
    id: `sprint-${Date.now()}`,
    task_description: '-',
    phase: 1,
    status: 'in_progress',
    started_at: new Date().toISOString(),
    phase_history: [],
    isolation: { worktree_path: projectRoot, branch: null },
    outputs: {},
    metrics: {},
  };
}

/**
 * Log migration warnings to file.
 *
 * @param {string[]} warnings - Array of warning messages
 * @param {string} stateDir - Path to .sprint-state directory
 */
function logMigrationWarnings(warnings, stateDir) {
  try {
    if (!fs.existsSync(stateDir)) {
      fs.mkdirSync(stateDir, { recursive: true });
    }

    const warningsFile = path.join(stateDir, 'migration-warnings.json');
    const existing = fs.existsSync(warningsFile)
      ? JSON.parse(fs.readFileSync(warningsFile, 'utf8'))
      : [];

    existing.push({ timestamp: new Date().toISOString(), warnings });
    fs.writeFileSync(warningsFile, JSON.stringify(existing, null, 2), 'utf8');
  } catch (err) {
    // Migration must still return the migrated state; a failure to persist the
    // warning log is reported to stderr and never thrown.
    console.warn(`[WARN] could not write migration warnings: ${err.message}`);
  }
}

/**
 * Rollback to backup state.
 *
 * @param {string} stateFile - Path to sprint-state.json
 * @param {string} backupFile - Path to sprint-state.json.backup
 * @returns {boolean} True if rollback succeeded
 */
function rollbackState(stateFile, backupFile) {
  if (!fs.existsSync(backupFile)) { return false; }
  fs.copyFileSync(backupFile, stateFile);
  return true;
}

module.exports = {
  LEGACY_PHASE_MAP,
  migrateState,
  createInitialState,
  rollbackState,
};
