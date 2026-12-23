import fs from 'node:fs';
import path from 'node:path';
import { HOME, packageDir, runNpm, xpJson } from './proc.mjs';
import { discoverSkillRoots, nativeDelphiAgents } from './agents.mjs';
import { bundledSkills } from './skills.mjs';
import { isFile, readJson, stamp, writeJson } from './util.mjs';
import { contextualError } from './io-error.mjs';
import { xpGateInfo, configInfo, delphiInfo, doctorInfo } from './baseline-info.mjs';
export { xpGateInfo, configInfo, delphiInfo, doctorInfo } from './baseline-info.mjs';

/** Files in `~/.config/xp-gate` that are USER configuration, not install state. */
const USER_CONFIG_FILES = ['.delphi-config.json', 'xp-gate.json'];
const NPM_VERSION_TIMEOUT_MS = 20000;

export function cfgDir() {
  return path.join(HOME, '.config', 'xp-gate');
}

export function runsRoot() {
  return path.join(HOME, '.local', 'share', 'xp-gate', 'reinstall-runs');
}

export function makeRunDir() {
  const dir = path.join(runsRoot(), stamp());
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (err) { throw contextualError(`cannot create run dir ${dir}`, err); }
  return dir;
}

/**
 * The newest run directory that still holds a copy of `name`, or ''.
 *
 * Needed because a reinstall can crash BETWEEN uninstall and install (observed
 * 2026-12-04: `ENOENT lstat` in the residue step). `--purge` has already deleted
 * `~/.config/xp-gate` by then, so the NEXT snapshot finds nothing to copy and
 * the config is unrecoverable -- each retry re-creates the loss rather than
 * repairing it. Falling back to the most recent surviving snapshot breaks that
 * self-destruct loop.
 */
export function newestSnapshotOf(name) {
  let dirs = [];
  try {
    dirs = fs.readdirSync(runsRoot(), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()          // timestamps sort lexicographically
      .reverse();
  } catch {
    return '';
  }
  for (const d of dirs) {
    const candidate = path.join(runsRoot(), d, name);
    if (isFile(candidate)) return candidate;
  }
  return '';
}

/** 只复制用户配置，不复制 xp-gate 生成的安装状态。 */
export function snapshotConfig(runDir) {
  const copied = [];
  for (const name of USER_CONFIG_FILES) {
    const src = path.join(cfgDir(), name);
    if (isFile(src)) {
      fs.copyFileSync(src, path.join(runDir, name));
      copied.push(name);
      continue;
    }
    // Missing now, but a previous run may have kept it -- restore that instead
    // of silently proceeding with a snapshot that cannot recover the config.
    const fallback = newestSnapshotOf(name);
    if (fallback) {
      fs.copyFileSync(fallback, path.join(runDir, name));
      copied.push(`${name} (from ${path.basename(path.dirname(fallback))})`);
    }
  }
  return copied;
}

function npmVersion() {
  return String(runNpm(['-v'], { timeout: NPM_VERSION_TIMEOUT_MS }).stdout || '').trim();
}

/**
 * 卸载前的只读基线。每一步都必须在 purge 之前拿到，因为 purge 之后版本、
 * 配置、hooksPath 都会消失，没有基线就无法判断重装是否真的成功。
 */
export function collectBaseline() {
  const pkg = packageDir();
  return {
    createdAt: new Date().toISOString(),
    platform: process.platform,
    home: HOME,
    node: process.version,
    nodePath: process.execPath,
    npm: npmVersion(),
    xpGate: xpGateInfo(pkg),
    config: configInfo(readJson(path.join(cfgDir(), 'xp-gate.json'))),
    delphi: delphiInfo(readJson(path.join(cfgDir(), '.delphi-config.json'))),
    doctor: doctorInfo(xpJson(['doctor', '--json'])),
    agents: discoverSkillRoots(),
    bundledSkills: bundledSkills(pkg),
    nativeAgents: nativeDelphiAgents(),
  };
}

export function writeBaseline(runDir, baseline) {
  writeJson(path.join(runDir, 'baseline.json'), baseline);
}
