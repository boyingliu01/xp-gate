/**
 * Two spellings of one configuration key, in the same project.
 *
 * ## What this rule is for
 *
 * #901 records a real defect in a consumer project:
 *
 *     whale.audit.dbtype          = postgresql   // the rule layer reads this
 *     whale.audit.explain.dialect = postgresql   // the plan layer reads this
 *
 * The operator set only the second, so the rule layer fell back to MySQL while
 * the plan layer used PostgreSQL. Code duplication found nothing — the two keys
 * have separate readers, separate purposes and passing tests. The duplication was
 * in the CONFIGURATION: one fact with two assignment points.
 *
 * The fix in that project was to delete one key, which is the same conclusion this
 * repository reached about its own duplication (#927): remove the second place,
 * do not keep the two in step.
 *
 * ## What this rule can and cannot see
 *
 * It compares the NORMALISED form of every key the project reads: lower-cased,
 * with `-` and `_` removed. So it finds:
 *
 *     cacheMaxEntries / cache-max-entries / cache_max_entries   (same key, 3 styles)
 *     audit.timeout / audit.timeOut
 *
 * It does NOT find `dbtype` vs `explain.dialect`. Those two names share nothing,
 * and no lexical comparison can tell that they mean the same fact — the issue says
 * so itself, and measuring it changed the design: an earlier version of this rule
 * was evaluated against exactly that pair and reported nothing.
 *
 * That limitation is stated here rather than papered over with a similarity
 * threshold. A threshold loose enough to match `dbtype`/`dialect` also matches
 * thousands of unrelated pairs, which is how a check stops being read (#924).
 *
 * ## Why it is advisory
 *
 * Two styles of one key is often deliberate (a legacy name kept for
 * compatibility). The finding says "these are the same key spelled differently",
 * which is a question for the author, not a verdict.
 */

/** A configuration key as it appears in a source file. */
export interface ConfigKeyRead {
  /** The key exactly as written. */
  key: string
  /** File and line, for the report. */
  where: string
}

/**
 * The comparison form of a key.
 *
 * Lower-cased and stripped of `-`/`_`, because those are the only differences this
 * rule can act on. Dots are KEPT: `a.b` and `ab` are different keys, and folding
 * them would report every nested key against its flattened sibling.
 *
 * @param key the key as written
 * @returns the form compared for equality
 */
export function normaliseConfigKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, '')
}

/**
 * Groups of keys that are the same key in different spellings.
 *
 * @param reads every key the project reads
 * @returns groups of two or more, each sorted for a stable report
 */
export function findKeyCollisions(reads: readonly ConfigKeyRead[]): ConfigKeyRead[][] {
  const byNormalised = new Map<string, ConfigKeyRead[]>()
  for (const read of reads) {
    const form = normaliseConfigKey(read.key)
    const existing = byNormalised.get(form)
    if (existing) existing.push(read)
    else byNormalised.set(form, [read])
  }

  const groups: ConfigKeyRead[][] = []
  for (const group of byNormalised.values()) {
    // Same spelling everywhere is the normal case, not a collision.
    const distinct = new Set(group.map((r) => r.key))
    if (distinct.size < 2) continue
    groups.push(group.slice().sort((a, b) => a.where.localeCompare(b.where)))
  }
  return groups.sort((a, b) => a[0].where.localeCompare(b[0].where))
}
