// @no-test-required: pure numeric constants shared by gate-audit and gate-audit-cli; behavior covered by gate-audit tests.
/** Hours of plausible duration before a recorded audit entry is treated as anomalous. */
const MAX_PLAUSIBLE_DURATION_HOURS = 6;
const MS_PER_HOUR = 60 * 60 * 1000;
/** No single gate runs longer than this; larger values indicate clock skew or a bad start time. */
export const MAX_PLAUSIBLE_DURATION_MS = MAX_PLAUSIBLE_DURATION_HOURS * MS_PER_HOUR;
