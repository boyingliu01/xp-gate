'use strict';

// Shared numeric constants for ccn-report.cjs. Kept in a small module so the
// report script stays under the file-size ceiling and the values have names.

const SECONDS_PER_HOUR = 3600;
const ANOMALY_MAX_MS = 2 * SECONDS_PER_HOUR * 1000; // anything above a 2h gate run is poisoned bookkeeping
/** lizard `long_name` field carrying "name@start-end". */
const FIELD_LONG_NAME_LOC = 5;
/** Cap on the lizard stdout buffer for one file, in MiB. */
const LIZARD_MAX_BUFFER_MIB = 32;
const LIZARD_MAX_BUFFER_BYTES = LIZARD_MAX_BUFFER_MIB * 1024 * 1024;
/** How many source lines after a declaration to look for its signature. */
const DECLARATION_SCAN_LINES = 400;
/** Worker-count bounds when the environment does not specify one. */
const DEFAULT_WORKER_FALLBACK = 4;
const MAX_DEFAULT_WORKERS = 8;
const MAX_REQUESTED_WORKERS = 32;
/** Quantiles reported for gate durations. */
const P50_QUANTILE = 0.5;
const P95_QUANTILE = 0.95;
/** How many unverified rows to print before refusing a baseline write. */
const MAX_UNVERIFIED_ROWS_SHOWN = 20;

module.exports = {
  ANOMALY_MAX_MS, FIELD_LONG_NAME_LOC, LIZARD_MAX_BUFFER_BYTES, DECLARATION_SCAN_LINES,
  DEFAULT_WORKER_FALLBACK, MAX_DEFAULT_WORKERS, MAX_REQUESTED_WORKERS,
  P50_QUANTILE, P95_QUANTILE, MAX_UNVERIFIED_ROWS_SHOWN,
};
