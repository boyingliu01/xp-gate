// @no-test-required: shared numeric gate exit codes; their behavior is covered by check-tally and arch tests.
'use strict';

/** Exit code meaning a gate reported WARN. */
const GATE_WARN_EXIT = 3;
/** Exit code meaning a gate was not checked (distinct from pass/fail). */
const GATE_NOT_CHECKED_EXIT = 4;

module.exports = { GATE_WARN_EXIT, GATE_NOT_CHECKED_EXIT };
