/**
 * Deciding whether an agent plugin is current, behind, or unverifiable.
 *
 * Lives here rather than inside `verify.mjs` because `verify.mjs` is a script
 * with no exports: a rule that can only be exercised by running the whole
 * verification is a rule that never gets a unit test. This module is pure --
 * it takes the two versions already looked up -- so the decision table can be
 * pinned independently of the network.
 *
 * Why the comparison target is the plugin's own latest release, and not the
 * xp-gate CLI version:
 *
 * The check used to be `plugin.version === cli.version`, which happened to hold
 * while every package was published in lockstep. Measured 2026-12-01: the CLI
 * was 0.41.10 while both plugins were 0.41.51, so a fully current install
 * produced two FAILs. The plugins do not depend on the CLI package at all
 * (`dependencies` is empty; they peer-depend on the DSH runtime), so equal
 * version numbers were never a contract -- only a coincidence that expired.
 *
 * `unknown` is intentionally NOT treated as current: a failed lookup must not
 * read as "you are up to date", which is the probe-false-positive family this
 * project exists to avoid.
 */

import { cmpVersion } from './version.mjs';

/**
 * Ordered rules. The first whose `applies` returns true decides the verdict,
 * so the terminal row is unconditional. Written as data because the same
 * decisions spelled as if/else measured CCN 6 -- one over this project's
 * ceiling of 5 -- and adding a case should cost a row, not a branch.
 */
const RULES = [
  {
    applies: (_installed, latest) => !latest,
    verdict: (label, installed, _latest, _pkgName, lookupError) => ({
      status: 'WARN',
      // The reason is carried through: "could not check" without "why" is the
      // kind of dead end that trains operators to ignore the line.
      detail: `${label} ${installed || '?'}；无法确认最新版，未完成比对${lookupError ? `（${lookupError}）` : ''}`,
    }),
  },
  {
    applies: (installed, latest) => cmpVersion(installed, latest) < 0,
    verdict: (label, installed, latest, pkgName) => ({
      status: 'FAIL',
      detail: `${label} ${installed} (latest ${latest})；落后，请升级 ${pkgName}`,
    }),
  },
  {
    applies: () => true,
    verdict: (label, installed, latest) => ({
      status: 'PASS',
      detail: `${label} ${installed} (latest ${latest})`,
    }),
  },
];

/**
 * @param {{label?: string, installed: string, latest: string, pkgName?: string}} input
 * @returns {{status: 'PASS'|'FAIL'|'WARN', detail: string}}
 */
export function pluginVerdict({ label = 'plugin', installed, latest, pkgName = '', lookupError = '' }) {
  const row = RULES.find((r) => r.applies(installed, latest));
  return row.verdict(label, installed, latest, pkgName, lookupError);
}
