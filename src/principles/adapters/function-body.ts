/**
 * Locating a function BODY when the return type is an object literal.
 *
 * WHY THIS IS A MODULE
 *   #754 was not a TypeScript-specific bug: `{ a: number }` and `{ return 1 }`
 *   are the same brace at the same depth, and every adapter that finds a body by
 *   "first '{' after ')'" gets it wrong in the same way. It has now been found
 *   four times -- #754 (TS return annotation), #861 (C# declaration start), #873
 *   (PHP distance-to-EOF), #890 (TS object literal inside the body). Keeping the
 *   answer in one place makes the NEXT adapter able to reuse it instead of
 *   rediscovering the ambiguity.
 *
 * THE DISTINCTION
 *   A type annotation is a balanced group that is FOLLOWED by the function's real
 *   body (or by `=>`). A body is followed by whatever ends the declaration. So
 *   the question is answerable by looking at what comes after the matching brace,
 *   without a type checker -- and looking ahead is the only thing that separates
 *   the two cases here.
 */

/**
 * Index of the '}' that closes the '{' at `open`, or -1 when unbalanced.
 *
 * @param source text to scan (already masked if masking is in play)
 * @param open index of the opening brace
 * @returns index of the matching closing brace, or -1
 */
export function matchingBrace(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Index of the first non-whitespace character at or after `from`. */
function skipWhitespace(source: string, from: number): number {
  let i = from;
  while (i < source.length && /\s/.test(source[i] as string)) i++;
  return i;
}

/**
 * Given a candidate '{' that may open a return-type annotation, return the index
 * of the real body's '{', or -1 when this is the body (or is not an annotation).
 *
 * `(): { a: 1 } => ...` is reported as -1 on purpose: an arrow with an expression
 * body has no block, and returning the annotation would make a concise arrow look
 * like a measured block of length 1.
 *
 * @param source text to scan (already masked if masking is in play)
 * @param open index of the candidate '{'
 * @returns index of the body's '{', or -1
 */
export function bodyBraceAfterTypeAnnotation(source: string, open: number): number {
  const close = matchingBrace(source, open);
  if (close === -1) return -1;
  const i = skipWhitespace(source, close + 1);
  if (source.startsWith('=>', i)) return -1;
  return source[i] === '{' ? i : -1;
}

/** `=>` directly followed by a `{` block body (return type inferred). */
const ARROW_BLOCK_BODY = /^\s*(?::[^=]+)?=>\s*\{/;

/**
 * Does the brace sit directly behind the `=>` of the parameter list? Reads the
 * slice from the PARAMETER LIST start, so the `^\s*` anchor sees the whole head;
 * the shared ARROW_BLOCK_BODY constant deduplicates the pattern, not the slice.
 */
export function isArrowBlockBody(masked: string, afterParams: number, brace: number): boolean {
  return ARROW_BLOCK_BODY.test(masked.substring(afterParams, brace + 1));
}

/**
 * The next '{' past a skipped return-type annotation, or -1. A CANDIDATE, not a
 * verdict: the caller must re-test it with `isArrowBlockBody`, which also covers
 * the -1 cases here (no brace, unclosed annotation, non-body retry brace).
 */
export function nextArrowBraceCandidate(masked: string, afterParams: number): number {
  const brace = masked.indexOf('{', afterParams);
  if (brace === -1) return -1;
  if (isArrowBlockBody(masked, afterParams, brace)) return brace;
  const close = matchingBrace(masked, brace);
  return close === -1 ? -1 : masked.indexOf('{', close + 1);
}
