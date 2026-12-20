#!/usr/bin/env node
'use strict';

// indexnow.cjs — notify Bing/Yandex/Seznam/Naver that our URLs changed.
//
// Design constraints (from the repo's discipline):
//   - Best effort: a notification failure must never break a publish.
//   - "Skipped" must be stated, not silent: absence of a configured key is
//     reported explicitly instead of looking like a successful submission.
//   - No runtime dependency: Node >= 18 built-in fetch only.
//   - All status goes to stderr so `npm pack --json` stdout stays clean.
//
// Environment:
//   INDEXNOW_KEY          required; 8-128 hex chars, matches the hosted key file
//   INDEXNOW_KEY_LOCATION full URL of https://host/<key>.txt
//   INDEXNOW_BASE_URL     optional landing-page base URL to include in submission
//   INDEXNOW_ENDPOINT     optional override (default https://api.indexnow.org/indexnow)
//   --dry-run             print the payload, do not send

const fs = require('fs');
const path = require('path');

const DEFAULT_ENDPOINT = 'https://api.indexnow.org/indexnow';
const REPO_ROOT = path.resolve(__dirname, '..');

function readVersion() {
  try {
    const raw = fs.readFileSync(path.join(REPO_ROOT, 'VERSION'), 'utf8').trim();
    return raw.replace(/\.\d+$/, ''); // npm semver: drop 4th component
  } catch (err) {
    throw new Error(`cannot read VERSION: ${err.message}`);
  }
}

function buildUrls(env) {
  // IndexNow validates that every submitted URL belongs to `host` (422 otherwise),
  // so only the site we actually control can be submitted. Re-crawling that page
  // is enough: it links out to npm and GitHub.
  const base = (env.INDEXNOW_BASE_URL || '').replace(/\/$/, '');
  const urls = base ? [base + '/', base + '/sitemap.xml'] : [];
  return [...new Set(urls)];
}

function buildPayload(env) {
  const key = env.INDEXNOW_KEY || '';
  const keyLocation = env.INDEXNOW_KEY_LOCATION || '';
  const host = (() => {
    try {
      return new URL(keyLocation).host;
    } catch {
      return '';
    }
  })();
  return {
    host,
    key,
    keyLocation,
    urlList: buildUrls(env),
  };
}

function keyLocationError(location) {
  try {
    new URL(location);
  } catch {
    return 'INDEXNOW_KEY_LOCATION is not a valid URL';
  }
  return null;
}

function skipReason(env) {
  if (!env.INDEXNOW_KEY) return 'INDEXNOW_KEY is not set';
  if (!env.INDEXNOW_BASE_URL) return 'INDEXNOW_BASE_URL is not set';
  if (!env.INDEXNOW_KEY_LOCATION) return 'INDEXNOW_KEY_LOCATION is not set';
  if (!/^[0-9a-fA-F]{8,128}$/.test(env.INDEXNOW_KEY)) return 'INDEXNOW_KEY must be 8-128 hex characters';
  return keyLocationError(env.INDEXNOW_KEY_LOCATION);
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const env = process.env;
  const reason = skipReason(env);
  const payload = buildPayload(env);

  console.error(`[indexnow] version=${readVersion()} urls=${payload.urlList.length}`);

  if (dryRun) {
    console.log(JSON.stringify(payload, null, 2));
    console.error(reason ? `[indexnow] DRY RUN — would SKIP: ${reason}` : '[indexnow] DRY RUN — payload printed, nothing submitted.');
    return;
  }

  if (reason) {
    console.error(`[indexnow] SKIP — ${reason}. No re-crawl was requested.`);
    process.exitCode = 0;
    return;
  }

  await submitPayload(env, payload);
}

/** POST the payload and report the outcome; submission failures are non-fatal. */
async function submitPayload(env, payload) {
  const endpoint = env.INDEXNOW_ENDPOINT || DEFAULT_ENDPOINT;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
    });
    // IndexNow returns 200 (accepted), 202 (queued), 400 (bad request).
    if (!res.ok) {
      console.error(`[indexnow] WARN — endpoint returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return;
    }
    console.error(`[indexnow] OK — ${payload.urlList.length} URLs submitted (HTTP ${res.status}).`);
  } catch (err) {
    console.error(`[indexnow] WARN — submission failed: ${err.message}. Publish continues.`);
  }
}

module.exports = { buildPayload, buildUrls, skipReason, readVersion, DEFAULT_ENDPOINT };

if (require.main === module) {
  main();
}
