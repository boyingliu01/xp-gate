// @no-test-required: shared numeric gate exit codes; their behavior is covered by check-tally and arch tests.
'use strict';

const vocabulary = require('./gate-vocabulary.js');

/**
 * Numeric gate exit codes, derived from the unified status vocabulary.
 * Kept as named exports for existing consumers (check, tally, arch, runner).
 */
const GATE_WARN_EXIT = vocabulary.exitCodeFromStatus(vocabulary.STATUS.WARN);
const GATE_NOT_CHECKED_EXIT = vocabulary.exitCodeFromStatus(vocabulary.STATUS.NOT_CHECKED);
const GATE_ERROR_EXIT = vocabulary.exitCodeFromStatus(vocabulary.STATUS.ERROR);
const GATE_BLOCK_EXIT = vocabulary.exitCodeFromStatus(vocabulary.STATUS.BLOCK);
/** The string sentinel a gate runner returns for a SKIP verdict. */
const GATE_NOT_RUN = vocabulary.SKIP_SENTINEL;

module.exports = {
  GATE_WARN_EXIT,
  GATE_NOT_CHECKED_EXIT,
  GATE_ERROR_EXIT,
  GATE_BLOCK_EXIT,
  GATE_NOT_RUN,
};
