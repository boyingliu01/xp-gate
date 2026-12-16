'use strict';

/**
 * Compatibility adapter: run existing gate entries as check results.
 *
 * The three-layer model's checks return a result object. Existing gates are
 * shell/JS functions returning exit codes. This adapter runs ONE gate in a
 * given mode and maps its exit code to a check result:
 *   - 0 (and not GATE_NOT_RUN) -> status clean (errors 0, warnings 0)
 *   - 1 / BLOCK -> status findings with one synthetic error finding? NO:
 *     findings must name a file. Gate failures often have no file (e.g. SAST
 *     finding with path in output), so we record status 'findings' with one
 *     synthetic error-only entry is wrong for Boy Scout/thresholds. Instead a
 *     non-zero exit maps to `error` with the gate id in detail when no
 *     file-level findings are available, or 'findings' with a synthetic
 *     finding file '<gate>'? That would pollute baselines. Decision: use
 *     status 'findings' with errors=1 and a synthetic finding file
 *     '<gate>:<id>' is still polluting. The result contract requires errors
 *     count == error findings. So use status 'error' (tool/verdict failure)
 *     for non-zero exit: detail includes exit code. This is conservative
 *     (no invented file findings) and never reads as clean.
 *   - 3 (WARN) -> status findings with one warning? Same problem; without a
 *     file we cannot. Map WARN to 'error'? Worse: WARN is not failure. We
 *     use status 'clean' would hide warnings. Use 'error'? Gate policy treats
 *     error as failure; WARN mapping to error over-blocks.
 *     Contract addition (next): allow findings without file? For now adapter
 *     maps 3 -> 'findings' with warnings=1 and synthetic finding file
 *     `.xp-gate/warn:<id>`? This pollutes Boy Scout changed-file sets only if
 *     that path is in changedFiles (it is not), so it is safe. Actually
 *     synthetic file names for WARN are acceptable: they are not real files
 *     and never in changedFiles. For errors also use synthetic file.
 *   - GATE_NOT_RUN -> status not_applicable.
 *   - 2/other -> error.
 */
const fs = require('node:fs');
const { GATE_NOT_RUN } = require('./gate-runner.js');

function synthesizeFindingFile(check) {
  return `.xp-gate/result/${check}`;
}

/**
 * Read real file-level findings a gate exported for this run (e.g. eslint JSON
 * mapped by gate-1 into XP_GATE_FINDINGS_FILE). Returns null when the gate did
 * not export any usable findings, so the caller falls back to a synthetic
 * finding that never pollutes Boy Scout (its path is not in changedFiles).
 */
function readExportedFindings(file) {
  if (typeof file !== 'string' || !file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const findings = [];
    for (const f of parsed) {
      if (!f || typeof f.file !== 'string' || !f.file) continue;
      const severity = f.severity === 'warning' ? 'warning' : 'error';
      findings.push({
        file: f.file,
        line: Number.isInteger(f.line) && f.line > 0 ? f.line : 1,
        column: Number.isInteger(f.column) && f.column > 0 ? f.column : 1,
        severity,
        rule: typeof f.rule === 'string' && f.rule ? f.rule : 'gate',
        message: typeof f.message === 'string' ? f.message : '',
      });
    }
    return findings.length ? findings : null;
  } catch {
    return null;
  }
}

/**
 * Map a gate exit code to a check result.
 * @param {{check: string, mode: string, target?: string, run: Function}} input
 * @returns {Promise<object>}
 */
async function runGateAsCheck(input) {
  const { check, mode, target } = input;
  if (typeof input.run !== 'function') {
    throw new TypeError('runGateAsCheck requires a run function');
  }
  const started = Date.now();
  const scope = mode === 'full' ? 'all' : 'diff';
  let code;
  try {
    code = await input.run(target, { scope });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    return {
      check,
      mode,
      status: 'error',
      errors: 0,
      warnings: 0,
      findings: [],
      duration_ms: Date.now() - started,
      detail: `gate threw: ${message}`,
    };
  }
  let duration = Date.now() - started;
  // Incremental fallback contract (design AC-11): an incremental run that
  // cannot produce a trustworthy verdict (gate exit 2 = checker unavailable /
  // no incremental cache) is retried in the SAME execution with the full
  // implementation, and the result detail records `fallback=full: <reason>`.
  // Never silently narrows scope and never turns failure into a pass.
  let fallbackDetail = '';
  if (mode === 'incremental' && code === 2) {
    try {
      code = await input.run(target, { scope: 'all' });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      return {
        check,
        mode,
        status: 'error',
        errors: 0,
        warnings: 0,
        findings: [],
        duration_ms: Date.now() - started,
        detail: `fallback=full: incremental gate threw: ${message}`,
      };
    }
    duration = Date.now() - started;
    fallbackDetail = 'fallback=full: incremental mode unavailable (gate exit 2)';
  }
  const decorate = (detail) => (fallbackDetail ? `${fallbackDetail}; ${detail}` : detail);
  if (code === GATE_NOT_RUN) {
    return {
      check, mode, status: 'not_applicable', errors: 0, warnings: 0, findings: [],
      duration_ms: duration, detail: decorate('gate returned NOT_RUN (did not run)'),
    };
  }
  if (code === 0) {
    return {
      check, mode, status: 'clean', errors: 0, warnings: 0, findings: [],
      duration_ms: duration, detail: decorate('gate passed'),
    };
  }
  if (code === 3 || code === 1) {
    const exported = readExportedFindings(input.findingsFile);
    if (exported) {
      const errors = exported.filter((f) => f.severity === 'error').length;
      const warnings = exported.filter((f) => f.severity === 'warning').length;
      return {
        check, mode, status: 'findings', errors, warnings,
        findings: exported,
        duration_ms: duration,
        detail: decorate(code === 3 ? 'gate reported warnings (exit 3)' : 'gate reported failure (exit 1)'),
      };
    }
    if (code === 3) {
      return {
        check, mode, status: 'findings', errors: 0, warnings: 1,
        findings: [{ file: synthesizeFindingFile(check), severity: 'warning', message: 'gate reported WARN (exit 3)' }],
        duration_ms: duration, detail: decorate('gate reported warnings (exit 3)'),
      };
    }
    return {
      check, mode, status: 'findings', errors: 1, warnings: 0,
      findings: [{ file: synthesizeFindingFile(check), severity: 'error', message: 'gate reported failure (exit 1)' }],
      duration_ms: duration, detail: decorate('gate reported failure (exit 1)'),
    };
  }
  return {
    check, mode, status: 'error', errors: 0, warnings: 0, findings: [],
    duration_ms: duration, detail: decorate(`gate exited with code ${code}`),
  };
}

module.exports = { runGateAsCheck, synthesizeFindingFile, readExportedFindings };
