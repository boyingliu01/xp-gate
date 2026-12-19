#!/usr/bin/env node
/**
 * Report configuration keys that are the same key spelled two ways (#901).
 *
 * ## What this does and does not do
 *
 * It scans source files for `config.get('key')`-shaped reads and groups the keys
 * by their normalised form (lower-cased, `-` and `_` removed). Two spellings of
 * one key are reported; two different keys that happen to mean the same fact are
 * NOT, and that limitation is the point.
 *
 * #901's own defect pairs `whale.audit.dbtype` with `whale.audit.explain.dialect`.
 * Measured: no lexical comparison finds that pair, because they share nothing. A
 * similarity threshold loose enough to match them also matches thousands of
 * unrelated pairs, which is how a check stops being read (#924).
 *
 * So this is a diagnostic, not a gate. It answers "did two subsystems grow the
 * same key with different spelling", which is a real and mechanically decidable
 * question; it does not answer "do these two keys mean the same thing", which is
 * not decidable from source.
 *
 * Usage: node scripts/check-config-keys.cjs [root]
 * Always exits 0 -- a diagnostic that fails a build is a gate, and this is not one.
 */
const fs = require('node:fs');
const path = require('node:path');
const { enumerateTracked } = require('../src/npm-package/lib/enumerate-tracked.cjs');

/** Source extensions worth scanning for configuration reads. */
const SOURCE_EXT = /\.(ts|tsx|js|mjs|cjs|java|kt|py|go|cs|rb|php|scala)$/;

/**
 * Key-looking reads in one file.
 *
 * Three shapes cover the call styles this repository and its consumers use:
 * `config.get('k')`, `getProperty("k")`, `settings['k']`.
 *
 * @param {string} text file contents
 * @returns {Array<{key: string, line: number}>}
 */
function readKeys(text) {
  const patterns = [
    /(?:config|settings|conf|props|properties)\.(?:get|getProperty|getOrElse)\(\s*['"]([^'"]+)['"]/g,
    /(?:config|settings|conf|props|properties)\[\s*['"]([^'"]+)['"]\s*\]/g,
  ];
  const found = [];
  for (const pattern of patterns) {
    for (const m of text.matchAll(pattern)) {
      const line = text.slice(0, m.index).split('\n').length;
      found.push({ key: m[1], line });
    }
  }
  return found;
}

/** The comparison form of a key: lower-cased, `-`/`_` removed, dots kept. */
function normalise(key) {
  return key.toLowerCase().replace(/[-_]/g, '');
}

/**
 * Every configuration read in the project, grouped by normalised key.
 *
 * @param {string} root repository root
 * @param {string[]} files tracked paths
 * @returns {Map<string, Array<{key: string, where: string}>>}
 */
function collectKeyReads(root, files) {
  const byForm = new Map();
  for (const file of files.filter((f) => SOURCE_EXT.test(f))) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, file), 'utf8');
    } catch {
      // Unreadable file: not evidence either way. Skipping is correct for a
      // diagnostic over a population, and the population size is printed, so
      // "clean" cannot be confused with "nothing scanned".
      continue;
    }
    for (const read of readKeys(text)) {
      const form = normalise(read.key);
      const entry = { key: read.key, where: `${file}:${read.line}` };
      const bucket = byForm.get(form);
      if (bucket) bucket.push(entry);
      else byForm.set(form, [entry]);
    }
  }
  return byForm;
}

/** Print the groups of conflicting key spellings to the operator. */
function printGroups(groups) {
  console.log(`⚠️  ${groups.length} key(s) spelled more than one way:`);
  for (const group of groups) {
    console.log(`\n  ${group.map((g) => g.key).join('  /  ')}`);
    for (const entry of group) console.log(`      ${entry.where}`);
  }
  console.log('\n  One fact with two assignment points can disagree with itself (#901).');
  console.log('  The fix is normally to delete one key, not to keep them in step.');
}

function main() {
  const root = process.argv[2] || process.cwd();
  let files;
  try {
    files = enumerateTracked(root);
  } catch (err) {
    console.error(`check-config-keys: cannot enumerate ${root}: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
  if (files === null) {
    console.error(`check-config-keys: ${root} is not a git repository — nothing scanned`);
    return 0;
  }

  const byForm = collectKeyReads(root, files);
  const groups = [...byForm.values()].filter((bucket) => new Set(bucket.map((b) => b.key)).size > 1);

  if (groups.length === 0) {
    console.log(`✅ no configuration key is spelled two ways (${byForm.size} distinct key(s) read)`);
    return 0;
  }

  printGroups(groups);
  return 0;
}

process.exit(main());
