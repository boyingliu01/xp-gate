/** Raised when config on disk cannot be turned into a usable review setup. */
export class DelphiSetupError extends Error {}

/**
 * Unified configuration/protocol validation error for the DSH plugin.
 *
 * Config loaders, settings validation, threshold validation and seat validation
 * all throw this class (or its DelphiSetupError parent), so a caller can report
 * any misconfiguration through one handler.
 */
export class DelphiConfigError extends DelphiSetupError {}
