/**
 * Sprint staleness, as the DSH design-review guard sees it (#915).
 *
 * WHY THIS IS ITS OWN MODULE
 * --------------------------
 * `doctor.js` is 4 400 lines and already carries a `large-file` debt in the
 * warnings baseline. Touching it forces the Boy Scout rule to demand that
 * warning be cleared -- which a 4 400-line module cannot do in a sprint about
 * the guard. Putting the new check in its own module keeps this change off that
 * file entirely, and gives the check one obvious home.
 *
 * WHAT IT REPORTS
 * ---------------
 * The DSH guard stands down for a sprint that has not been touched in 14 days
 * (`STALE_SPRINT_DAYS` in plugins/dsh/src/hooks.ts). Standing down SILENTLY
 * makes an abandoned sprint and a protected one look identical from outside --
 * the "absence of a verdict scored as a pass" shape this repository keeps
 * fixing. `doctor` is the surface a user reaches for to ask "what is my
 * installation actually doing", and it works from a shell where the guard is
 * not in the way.
 */

const fs = require('fs');
const path = require('path');

/**
 * Days a sprint may sit untouched before the DSH guard stands down.
 *
 * Must match `STALE_SPRINT_DAYS` in plugins/dsh/src/hooks.ts. It is duplicated
 * because the two live in different packages with different module systems, and
 * importing the plugin into the CLI would ship the plugin inside the CLI. The
 * duplication is guarded by a test that measures BOTH sides of the boundary
 * (13 days active, 15 days stale), so a change on either side alone turns it red.
 */
const STALE_SPRINT_DAYS = 14;

/** Milliseconds in one day. */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Report whether this project's sprint is stale enough that the guard has
 * stood down.
 *
 * @param {string} [projectRoot] project directory; defaults to cwd
 * @returns {{name: string, status: 'PASS'|'WARN'|'SKIP', detail: string}}
 */
function checkSprintStaleness(projectRoot) {
  const root = projectRoot || process.cwd();
  const stateFile = path.join(root, '.sprint-state', 'sprint-state.json');
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(stateFile).mtimeMs;
  } catch {
    // No sprint, or unreadable state. Both mean "nothing to say" -- which is
    // not the same as passing, so the status says SKIP with the reason.
    return { name: 'Sprint state', status: 'SKIP', detail: 'no .sprint-state/sprint-state.json' };
  }
  const ageDays = (Date.now() - mtimeMs) / MS_PER_DAY;
  // A state file dated in the FUTURE (clock skew, a restored backup, a checkout
  // from an archive) yields a negative age, which satisfies `<= STALE_SPRINT_DAYS`
  // and would be reported as "active". An age that cannot be trusted is not
  // "fresh": it is unmeasured, and unmeasured is not a pass.
  if (ageDays < 0) {
    return {
      name: 'Sprint state',
      status: 'SKIP',
      detail: `state file is dated ${Math.abs(Math.floor(ageDays))} day(s) in the future -- ` +
        'age cannot be trusted, so staleness was NOT measured',
    };
  }
  if (ageDays <= STALE_SPRINT_DAYS) {
    return { name: 'Sprint state', status: 'PASS', detail: `active (${Math.floor(ageDays)} day(s) old)` };
  }
  return {
    name: 'Sprint state',
    status: 'WARN',
    detail:
      `stale: ${Math.floor(ageDays)} days since it last changed -- ` +
      `the DSH design-review guard is NOT enforcing for this sprint ` +
      `(delete .sprint-state/ to clear it)`,
  };
}

module.exports = { checkSprintStaleness, STALE_SPRINT_DAYS };
