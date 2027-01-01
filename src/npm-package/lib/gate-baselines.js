'use strict';

/**
 * Single registry of every baseline file xp-gate reads or writes.
 *
 * Analysis modules own their own baseline semantics; this module owns the
 * PATHS so a rename cannot leave one owner reading the old location while the
 * others (and gate-rules / capability reports) describe a different file.
 */
const BASELINE_FILES = Object.freeze({
  lint: '.xp-gate/lint-baseline.json',
  ccn: '.ccn-baseline.json',
  architecture: '.architecture-baseline.json',
  layer: '.layer-baseline.json',
  layerContract: '.layer-contract-baseline.json',
  warnings: '.warnings-baseline.json',
  cognitive: '.cognitive-baseline.json',
  coverage: '.coverage-baseline.json',
  compiler: '.xp-gate/compiler-warnings-baseline.json',
  compilerRawDisabled: '.xp-gate/compiler-warnings-baseline.raw-off-disabled',
});

module.exports = { BASELINE_FILES };
