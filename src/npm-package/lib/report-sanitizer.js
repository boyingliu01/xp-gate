'use strict';

/**
 * Sanitize reports before they leave the process.
 *
 * Reports carry tool output verbatim (finding messages, details, metrics
 * strings). A scanner can echo a matched credential or a user's email into
 * those strings, so every report/JSON writer runs the same sanitizer and
 * replaces secrets/PII with [REDACTED].
 */
const REDACTED = '[REDACTED]';
const SANITIZER_ERROR = '[redacted: sanitizer error]';
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /["']?(?:password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s"',;]{6,})/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];
const PII_PATTERNS = [
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]\d{3,4}[\s.-]\d{3,4}\b/g,
  /\+\d{10,13}\b/g,
  /\b1\d{10}\b/g,
];

function sanitizeString(value) {
  if (typeof value !== 'string') return value;
  try {
    let out = value;
    for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
    for (const pattern of PII_PATTERNS) out = out.replace(pattern, REDACTED);
    return out;
  } catch {
    return SANITIZER_ERROR;
  }
}

/** Define an own enumerable data property (never goes through the __proto__ setter). */
function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** A sanitized key that does not collide with an existing own key. */
function uniqueKey(target, key) {
  let candidate = key;
  let n = 1;
  while (Object.prototype.hasOwnProperty.call(target, candidate)) {
    candidate = `${key}#${n}`;
    n += 1;
  }
  return candidate;
}

/** Deep-sanitize every string (values and keys); non-plain leaves fail closed. */
function sanitizeValue(value, cache = new WeakMap()) {
  if (typeof value === 'string') return sanitizeString(value);
  if (!value || typeof value !== 'object') return value;
  if (cache.has(value)) return cache.get(value);
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return SANITIZER_ERROR;
  if (value instanceof Map) {
    const out = {};
    cache.set(value, out);
    for (const [key, item] of value) {
      setOwn(out, uniqueKey(out, sanitizeString(String(key))), sanitizeValue(item, cache));
    }
    return out;
  }
  if (value instanceof Set) {
    const out = [];
    cache.set(value, out);
    for (const item of value) out.push(sanitizeValue(item, cache));
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
    return SANITIZER_ERROR;
  }
  const out = Array.isArray(value) ? [] : {};
  cache.set(value, out);
  if (Array.isArray(value)) {
    for (const item of value) out.push(sanitizeValue(item, cache));
    return out;
  }
  for (const [key, item] of Object.entries(value)) {
    setOwn(out, uniqueKey(out, sanitizeString(key)), sanitizeValue(item, cache));
  }
  return out;
}

/** Shape-preserving fallback when sanitizeValue itself throws. */
function redactEveryString(value, cache = new WeakMap()) {
  if (typeof value === 'string') return SANITIZER_ERROR;
  if (!value || typeof value !== 'object') return value;
  if (cache.has(value)) return cache.get(value);
  if (Array.isArray(value)) {
    const out = [];
    cache.set(value, out);
    for (const item of value) out.push(redactEveryString(item, cache));
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return SANITIZER_ERROR;
  const out = {};
  cache.set(value, out);
  for (const [key, item] of Object.entries(value)) {
    // Keys are sanitized here too: a throwing getter must not turn the
    // fallback into a path that leaks a secret/PII-bearing key.
    setOwn(out, uniqueKey(out, sanitizeString(key)), redactEveryString(item, cache));
  }
  return out;
}

function sanitizeReport(report) {
  try {
    return sanitizeValue(report);
  } catch {
    try {
      return redactEveryString(report);
    } catch {
      return { error: SANITIZER_ERROR };
    }
  }
}

module.exports = { REDACTED, SANITIZER_ERROR, sanitizeString, sanitizeValue, sanitizeReport };
