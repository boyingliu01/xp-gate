/**
 * One-step install command — delegates to init + doctor.
 *
 * `xp-gate install` is the single entry point for new users.
 * It wraps init (which already handles hooks, bootstrap, language detection,
 * and baseline creation) and follows up with doctor --fix for health verification.
 *
 * Local mode:  init --core-only --yes → auto baseline → doctor --fix
 * Global mode: init --global --yes   → doctor --fix
 */
const path = require('path');

async function install(args = []) {
  const isGlobal = args.includes('--global');

  console.log('XP-Gate One-Step Install');
  console.log('========================\n');

  // Build init args: always auto-yes for non-interactive friendliness
  const initArgs = isGlobal ? ['--global', '--yes'] : ['--core-only', '--yes'];

  const { init } = require('./init.js');
  const code = await init(initArgs);

  if (code !== 0) {
    console.error('\nInstallation encountered errors.');
    console.error('Run "xp-gate doctor" for diagnostics.');
    return code;
  }

  // Post-install: run doctor --fix to verify and report
  console.log('\n━━━ Post-Install Health Check ━━━\n');
  const { doctor } = require('./doctor.js');
  const doctorCode = await doctor(['--fix']);

  // #712: the Delphi chain had NO execution point in the install path. `doctor`
  // covers the gates and hooks; `doctorDelphi` covers seat distinctness, the
  // local-only rule, pinned seats and the skill/runner parity, and it was
  // reachable only from `xp-gate doctor delphi`. Between installs and the next
  // review, nothing confirmed Delphi still worked -- you found out when a review
  // failed.
  //
  // The exit code is deliberately NOT propagated (#503): a hosted seat or a
  // missing optional runner is a diagnostic about the environment, not a failed
  // install, and returning it would make `xp-gate install && next-step` fail on
  // a successful install. What must exist is the OUTPUT -- silence is the defect
  // this is fixing.
  await reportDelphiChain();

  if (doctorCode === 0) {
    console.log('\n✓ Installation complete and verified!');
  } else {
    // Doctor findings (hook/module drift needing a human judgement, #495) are
    // diagnostics about the environment, not a failed install. Returning its
    // code made `xp-gate install && next-step` fail on a successful install (#503).
    console.log('\n⚠ Installation complete, but doctor reported issues.');
    console.log('  Review them with "xp-gate doctor" — the install itself succeeded.');
  }

  return 0;
}


/**
 * Run the Delphi chain check and print it (#712).
 *
 * Split out of `install()` for the same reason every other check here is: the
 * steps are independent questions, and inlining this one pushed the function past
 * the length limit. It also makes the intent legible — the install path calls it
 * unconditionally, which is the point.
 *
 * The exit code is deliberately NOT propagated (#503): a hosted seat or a missing
 * optional runner is a diagnostic about the environment, not a failed install.
 * What must exist is the OUTPUT — silence is the defect this fixes.
 */
async function reportDelphiChain() {
  console.log('\n━━━ Delphi Review Chain ━━━\n');
  try {
    const { doctorDelphi } = require('./doctor.js');
    await doctorDelphi({ projectDir: process.cwd() });
  } catch (err) {
    // A crash in the Delphi check must not take the install with it, but it must
    // not disappear either.
    console.log(`  ⚠ Delphi chain check could not run: ${err && err.message ? err.message : String(err)}`);
  }
}

module.exports = { install, reportDelphiChain };
