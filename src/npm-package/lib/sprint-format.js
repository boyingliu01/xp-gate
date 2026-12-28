'use strict';
/**
 * How a sprint's status and durations are rendered.
 *
 * These lived TWICE -- once in `phase-transition.js` and once in `sprint-status.js`
 * -- and the two copies had already diverged:
 *
 *   statusIcon      the phase-transition copy knows `failed` and `paused`; the
 *                   sprint-status copy falls through to the "pending" glyph for
 *                   both, so a failed phase rendered as pending.
 *   formatDuration  the two disagreed on the EMPTY marker and on anything past 24h:
 *                   `-` versus ``, and `2d 3h` versus `51h 0m`.
 *
 * Two renderings of the same fact is the failure this module ends: one
 * implementation, and the difference that is genuinely contextual (a table cell
 * needs a placeholder, a list row does not) expressed as an ARGUMENT rather than
 * as a second copy.
 */

/** Seconds in a minute, hour and day, named so the arithmetic reads. */
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/**
 * The status glyph for one phase or sprint row.
 *
 * A lookup, not a switch: six cases is six branches to the complexity metric, and a
 * table says the same thing without any. `PENDING_GLYPH` is the fallback for a status
 * this release does not know -- deliberately not a success glyph, because an unknown
 * state is not a good one.
 */
const STATUS_GLYPHS = {
  completed: '✅',
  in_progress: '🔄',
  skipped: '⏭️',
  failed: '❌',
  paused: '⏸️',
};
const PENDING_GLYPH = '⏳';

function statusIcon(status) {
  return STATUS_GLYPHS[status] || PENDING_GLYPH;
}

/**
 * The unit ladder, smallest first.
 *
 * `divisor` converts seconds to that unit; `remainer` names what the next-smaller
 * component is (minutes within an hour, hours within a day). A unit whose remainder
 * is 0 is not shown -- "2h 0m" is noise the reader has to filter.
 */
const DURATION_UNITS = [
  { divisor: 1, label: 's', remainder: 0, remainderDivisor: 1 },
  { divisor: SECONDS_PER_MINUTE, label: 'm', remainder: 0, remainderDivisor: 1 },
  { divisor: SECONDS_PER_MINUTE * MINUTES_PER_HOUR, label: 'h', remainder: 'm', remainderDivisor: SECONDS_PER_MINUTE },
  { divisor: SECONDS_PER_MINUTE * MINUTES_PER_HOUR * HOURS_PER_DAY, label: 'd', remainder: 'h', remainderDivisor: SECONDS_PER_MINUTE * MINUTES_PER_HOUR },
];

/**
 * Pick the largest unit that fits, and its remainder.
 *
 * @param {number} seconds positive
 * @returns {{value: number, label: string, remainder: number, remainderLabel: string}}
 */
function pickUnit(seconds) {
  const unit = DURATION_UNITS.reduce(
    (chosen, candidate) => (seconds >= candidate.divisor ? candidate : chosen),
    DURATION_UNITS[0],
  );
  const remainder = unit.remainder
    ? Math.floor(seconds / unit.remainderDivisor) % (unit.divisor / unit.remainderDivisor)
    : 0;
  return { value: Math.floor(seconds / unit.divisor), label: unit.label, remainder, remainderLabel: unit.remainder };
}

/**
 * A duration in seconds as the largest sensible unit.
 *
 * Seconds are the only unit below a minute, so 59 s reads "59s" and not "0m". Past a
 * day the unit is days, because "51h 0m" makes the reader do arithmetic the dashboard
 * exists to save.
 *
 * @param {number|null|undefined} seconds
 * @param {{empty?: string}} [options] what an unmeasured duration renders as. A TABLE
 *   cell needs a placeholder so the column keeps its width; a list row wants nothing
 *   at all. Both are legitimate, which is why this is a parameter and not a fork.
 * @returns {string}
 */
function formatDuration(seconds, options = {}) {
  const empty = options.empty === undefined ? '' : options.empty;
  if (seconds == null || seconds === 0) return empty;

  return renderUnit(pickUnit(seconds));
}

/**
 * Render a picked unit.
 *
 * A zero remainder is KEPT for hour and day units ("2h 0m"), not dropped: the
 * dashboard column relies on the width being stable, and dropping it makes rows of
 * the same table differ in length. My first version dropped it and two existing tests
 * caught the regression immediately.
 *
 * @param {{value: number, label: string, remainder: number, remainderLabel: string}} u
 * @returns {string}
 */
function renderUnit(u) {
  const head = `${u.value}${u.label}`;
  const tail = u.remainderLabel ? ` ${u.remainder}${u.remainderLabel}` : '';
  return `${head}${tail}`;
}

/** Maximum display length for one-line diagnostic text (fits a dashboard row). */
const MAX_INLINE_TEXT_LENGTH = 200;

/**
 * Remove ANSI escape sequences (CSI, OSC) with a linear scanner.
 *
 * A regex is tempting but both ends are wrong in practice: the parameter-byte
 * class is wider than `[0-9;?]` (ECMA-48 allows `0x30–0x3F`) and an OSC pattern
 * is a backtracking hazard on malformed input. The scanner consumes a full CSI
 * sequence when it is complete and drops only the ESC when it is not; any
 * surviving ESC is later neutralised by the per-codepoint control filter.
 *
 * @param {string} text
 * @returns {string}
 */
function stripAnsiSequences(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) !== 0x1b) {
      out += text[i];
      continue;
    }
    const next = text.charCodeAt(i + 1);
    if (next === 0x5b) { // '[' — CSI
      let j = i + 2;
      while (j < text.length && text.charCodeAt(j) >= 0x30 && text.charCodeAt(j) <= 0x3f) j += 1;
      while (j < text.length && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x2f) j += 1;
      if (j < text.length && text.charCodeAt(j) >= 0x40 && text.charCodeAt(j) <= 0x7e) {
        i = j;
        continue;
      }
      i = j - 1;
      continue;
    }
    if (next === 0x5d) { // ']' — OSC, terminated by BEL or ST (ESC \)
      let j = i + 2;
      while (j < text.length) {
        const code = text.charCodeAt(j);
        if (code === 0x07) break;
        if (code === 0x1b && text.charCodeAt(j + 1) === 0x5c) {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    // Two-byte escape (ESC + final byte 0x40–0x5F): drop both.
    if (next >= 0x40 && next <= 0x5f) i += 1;
  }
  return out;
}

/**
 * Approximate terminal cell width of one Unicode code point.
 * Combining marks are zero-width; CJK/fullwidth/emoji blocks are two cells.
 *
 * @param {number} code
 * @returns {number}
 */
function codePointWidth(code) {
  if (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  ) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) return 2;
  return 1;
}

/** Terminal cell width of a string. */
function stringDisplayWidth(text) {
  let width = 0;
  for (const ch of String(text ?? '')) width += codePointWidth(ch.codePointAt(0));
  return width;
}

/**
 * Truncate to a maximum terminal cell width without splitting surrogate pairs.
 * Appends an ellipsis when something was dropped.
 */
function truncateToWidth(text, maxWidth) {
  const str = String(text ?? '');
  if (stringDisplayWidth(str) <= maxWidth) return str;
  const ellipsis = '…';
  const limit = Math.max(0, maxWidth - stringDisplayWidth(ellipsis));
  let out = '';
  let width = 0;
  for (const ch of str) {
    const w = codePointWidth(ch.codePointAt(0));
    if (width + w > limit) break;
    out += ch;
    width += w;
  }
  return out + ellipsis;
}

/** Pad with spaces to an exact terminal cell width (truncating first if needed). */
function padToWidth(text, width) {
  const clipped = truncateToWidth(text, width);
  const pad = Math.max(0, width - stringDisplayWidth(clipped));
  return clipped + ' '.repeat(pad);
}

/**
 * Make untrusted one-line diagnostic text safe for terminal/frame rendering.
 *
 * Git stderr can contain ANSI escapes, control characters, line separators and
 * `|`; printed verbatim in the fixed-width dashboard those break the frame or
 * corrupt the terminal. Strip ANSI sequences, collapse all control/line
 * separators to spaces, neutralise `|`, and bound the length.
 *
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function sanitizeInlineText(value, maxLength = MAX_INLINE_TEXT_LENGTH) {
  const text = stripAnsiSequences(String(value ?? ''));
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    const isControl = code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    if (isControl || code === 0x2028 || code === 0x2029) out += ' ';
    else if (ch === '|') out += '/';
    else out += ch;
  }
  out = out.replace(/\s+/g, ' ').trim();
  return truncateToWidth(out, maxLength);
}

module.exports = {
  statusIcon,
  formatDuration,
  sanitizeInlineText,
  stringDisplayWidth,
  truncateToWidth,
  padToWidth,
};
