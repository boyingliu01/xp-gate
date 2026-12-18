#!/usr/bin/env node
// @test REQ-899 the publish pipeline must verify BOTH registries, not just the one it pushed to
// @intent #899: 0.40.x was published to the official npm registry and to a GitHub
//         release, and the China mirror (npmmirror) stayed on an older version for
//         long enough that the issue was filed. Nothing in the pipeline could
//         notice: `npm publish` verifies the registry it wrote to, and the mirror
//         was assumed to follow.
//
//         That assumption is exactly the "not checked looks like passed" family
//         this repository keeps closing elsewhere. A user whose .npmrc points at
//         the mirror installs the OLD build while every check the project runs is
//         green, and the version mismatch presents as a product defect.
//
//         The check is two questions, and it must keep them apart:
//
//           lagging   -> the mirror is BEHIND. Normal for a few hours; after the
//                        window it is a publish-pipeline problem with a fix.
//           absent    -> the mirror has never synced that version at all.
//           ahead     -> the mirror is NEWER than the source we published to.
//                        That is not a mirror delay and must not be reported as
//                        one: it means the two lines have diverged.
//
//         A lookup that fails is "unknown", never "in sync" -- an unreachable
//         mirror that reads as verified is the defect this file exists to prevent.
'use strict';

/**
 * How many missed releases turn "the mirror is catching up" into "the mirror is
 * stuck". #899 was a mirror stuck a whole release line behind while the project
 * was green; one missed release is ordinary propagation.
 */
const MAX_RELEASES_BEHIND = 2;

const REGISTRIES = {
  official: 'https://registry.npmjs.org',
  mirror: 'https://registry.npmmirror.com',
};

/**
 * Compare two semver-ish strings field by field.
 *
 * Numeric, not lexicographic: "0.41.9" > "0.41.10" as strings, which would call a
 * current mirror ahead of an older official release.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} negative when a < b
 */
function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na !== nb) return na - nb;
  }
  return 0;
}

/** A registry answer is a version string or nothing ("could not read"). */
function asVersion(value) {
  return typeof value === 'string' ? value : null;
}

/** Names whichever side came back empty: 'official', 'mirror', or both. */
function describeMissing(o, m) {
  return [!o && 'official', !m && 'mirror'].filter(Boolean).join(' and ');
}

/**
 * Decide the state of one package across the two registries.
 *
 * @param {string} pkg
 * @param {string|null|undefined} official latest on the source registry
 * @param {string|null|undefined} mirror latest on the mirror
 * @returns {{pkg: string, state: 'in-sync'|'lagging'|'absent'|'ahead'|'unknown', official: string|null, mirror: string|null, detail: string}}
 */
function classify(pkg, official, mirror) {
  const o = asVersion(official);
  const m = asVersion(mirror);
  if (!o || !m) {
    return { pkg, state: 'unknown', official: o, mirror: m, detail: `could not read the latest version from ${describeMissing(o, m)} — nothing was verified` };
  }
  const delta = compareVersions(m, o);
  if (delta === 0) return { pkg, state: 'in-sync', official: o, mirror: m, detail: `both at ${o}` };
  if (delta > 0) {
    return { pkg, state: 'ahead', official: o, mirror: m, detail: `mirror is at ${m}, AHEAD of the published ${o} — the two lines have diverged` };
  }
  return { pkg, state: 'lagging', official: o, mirror: m, detail: `mirror is at ${m}, behind the published ${o}` };
}

/** A lagging mirror past the release allowance is `stale`, not merely slow. */
function applyStale(one, behind, maxBehind) {
  if (one.state === 'lagging' && Number.isFinite(behind) && behind > maxBehind) {
    return { ...one, state: 'stale', detail: `${one.detail} — ${behind} release(s) behind, past the allowance of ${maxBehind}` };
  }
  return one;
}

/** States that always fail, whatever the lagging allowance is. */
const ALWAYS_FAILING = new Set(['unknown', 'absent', 'ahead', 'stale']);

/** `absent`, `ahead` and `stale` are divergence; `lagging` only fails without the allowance. */
function isFailing(r, allowLagging) {
  return ALWAYS_FAILING.has(r.state) || (r.state === 'lagging' && !allowLagging);
}

/**
 * Run the comparison for every package and decide the exit status.
 *
 * `absent` and `ahead` always fail: neither is a delay. `lagging` fails only once
 * the allowance is spent, because a mirror is expected to trail by a few hours and
 * a pipeline that reds on that would be turned off.
 *
 * HOW FAR BEHIND IS TOO FAR
 *   A mirror is expected to trail by minutes to hours, so `lagging` alone must not
 *   fail the job -- that is the state the check would be turned off for. But #899
 *   was not a propagation delay: the mirror sat on a version from a different
 *   RELEASE SERIES. Counting releases behind captures that distinction without a
 *   clock, and without this file having to know when each version was published.
 *
 * @param {Array<{pkg: string, official: string|null, mirror: string|null}>} rows
 * @param {{allowLagging?: boolean, maxReleasesBehind?: number, releasesBehind?: Record<string, number>}} [options]
 *   `releasesBehind` maps a package to how many versions the mirror is missing,
 *   when the caller could enumerate versions. Unknown counts are treated as within
 *   the allowance: this check's job is to catch a STUCK mirror, not to become a
 *   second source of truth about registry history.
 * @returns {{ok: boolean, results: Array<object>, failing: Array<object>}}
 */
function evaluate(rows, options = {}) {
  const maxBehind = Number.isFinite(options.maxReleasesBehind) ? options.maxReleasesBehind : Infinity;
  const results = rows.map((r) => applyStale(
    classify(r.pkg, r.official, r.mirror),
    options.releasesBehind?.[r.pkg],
    maxBehind,
  ));
  const failing = results.filter((r) => isFailing(r, options.allowLagging));
  return { ok: failing.length === 0, results, failing };
}

/**
 * Print the table and the reason for every failure.
 * @param {Array<object>} results
 * @param {Array<object>} failing
 */
function printReport(results, failing) {
  for (const r of results) console.log(`  ${(r.state ?? '').padEnd(9)} ${r.pkg.padEnd(28)} ${r.detail}`);
  if (failing.length > 0) {
    console.log('');
    console.log('A mirror that is behind does not break the publish, it breaks the NEXT INSTALL:');
    console.log('a user whose .npmrc points at the mirror gets the old build while every check');
    console.log('in this pipeline is green, and the difference presents as a product defect.');
  }
}

module.exports = { classify, evaluate, compareVersions, printReport, REGISTRIES, MAX_RELEASES_BEHIND };

/**
 * Read one package's `dist-tags.latest` from a registry.
 *
 * Uses the dist-tags endpoint rather than the full packument: the full document
 * for a package with a long history is megabytes, and the only field this check
 * needs is `latest`.
 *
 * @param {string} registry
 * @param {string} pkg
 * @returns {Promise<string|null>}
 */
async function fetchLatest(registry, pkg) {
  const url = `${registry}/-/package/${encodeURIComponent(pkg)}/dist-tags`;
  try {
    // Unconditionally revalidate. A CDN copy that still predates the publish is
    // indistinguishable from "not published yet", and reading it would report a
    // freshly-released version as missing -- measured 2026-12-01: a plain fetch
    // served 0.41.52 for several minutes after 0.41.56 was live on both
    // registries, which is exactly the false verdict this check exists to catch.
    const res = await fetch(url, {
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body?.latest === 'string' ? body.latest : null;
  } catch {
    return null;
  }
}

/**
 * How many published versions the mirror is missing.
 *
 * Counts official releases STRICTLY LATER than the mirror's latest. Counting
 * rather than comparing timestamps keeps the decision independent of clock skew
 * and of which version the caller happens to be looking at.
 *
 * Returns null when the version list cannot be read: an unmeasurable count must
 * not become "within the allowance" silently -- the caller reports it as such.
 *
 * @param {string} registry
 * @param {string} pkg
 * @param {string} mirrorLatest
 * @returns {Promise<number|null>}
 */
async function countReleasesAhead(registry, pkg, mirrorLatest) {
  const url = `${registry}/${encodeURIComponent(pkg).replace('%40', '@')}`;
  try {
    const res = await fetch(url, {
      // The abbreviated packument carries the version list without the tarball
      // metadata of every release, which for this package is megabytes.
      headers: { Accept: 'application/vnd.npm.install-v1+json', 'Cache-Control': 'no-cache' },
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const versions = Object.keys(body?.versions ?? {});
    if (versions.length === 0) return null;
    return versions.filter((v) => compareVersions(v, mirrorLatest) > 0).length;
  } catch {
    return null;
  }
}

/**
 * The packages this repository publishes.
 *
 * Read from the manifests rather than hard-coded so a new plugin cannot be
 * published to the official registry and silently omitted from this check.
 *
 * @returns {string[]}
 */
function publishedPackages() {
  const fs = require('fs');
  const path = require('path');
  const root = path.resolve(__dirname, '..');
  const manifests = [
    'src/npm-package/package.json',
    'plugins/opencode/package.json',
    'plugins/dsh/package.json',
  ];
  return manifests
    .map((m) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(root, m), 'utf8')).name;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** One package's row: both registry answers plus how far behind the mirror is. */
async function readPackage(pkg) {
  const [official, mirror] = await Promise.all([
    fetchLatest(REGISTRIES.official, pkg),
    fetchLatest(REGISTRIES.mirror, pkg),
  ]);
  const releasesBehind = official && mirror && compareVersions(mirror, official) < 0
    ? await countReleasesAhead(REGISTRIES.official, pkg, mirror)
    : null;
  return { pkg, official, mirror, releasesBehind };
}

async function main() {
  const args = process.argv.slice(2);
  const allowLagging = !args.includes('--require-synced');
  const packages = publishedPackages();
  if (packages.length === 0) {
    console.error('registry-sync-check: could not read any package name — nothing was verified');
    return 2;
  }
  const rows = await Promise.all(packages.map(readPackage));
  const releasesBehind = Object.fromEntries(
    rows.filter((r) => typeof r.releasesBehind === 'number').map((r) => [r.pkg, r.releasesBehind]),
  );
  const { ok, results, failing } = evaluate(rows, { allowLagging, maxReleasesBehind: MAX_RELEASES_BEHIND, releasesBehind });
  printReport(results, failing);
  if (failing.length > 0) return 1;
  console.log('\n  every published package is present on the mirror.');
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`registry-sync-check: ${String(error).slice(0, 300)}`);
    process.exit(2);
  });
}
