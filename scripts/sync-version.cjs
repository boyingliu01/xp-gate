#!/usr/bin/env node
// sync-version.cjs — 单源真理：从 VERSION 文件同步版本号到所有 package.json
//
// VERSION 文件是唯一版本源头（格式：MAJOR.MINOR.PATCH.MICRO）
// 根 package.json 使用完整的 MAJOR.MINOR.PATCH.MICRO
// src/npm-package/package.json 使用 MAJOR.MINOR.PATCH（npm semver）
//
// ⚠️ 所有输出必须走 console.error（stderr），不能走 console.log（stdout）。
//    本脚本挂在根 package.json 的 `prepare` 钩子上，`npm pack` 会触发它；
//    写 stdout 会把 `npm pack --json` 的 JSON 挤到后面，`jq` 直接报
//    "Invalid numeric literal"。0.32.2 的 dsh 插件就是这样漏发的（#723）。
//    守卫：scripts/__tests__/pack-stdout-clean.test.cjs
//
// 使用方式：
//   修改 VERSION 后，运行此脚本自动同步
//   或作为 prepare/postinstall hook 自动执行
//
// 跨平台：纯 Node.js 实现，无需 bash/sed/find 等 Unix 工具

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const VERSION_FILE = path.join(ROOT_DIR, 'VERSION');

// ---------- 读取并校验 VERSION ----------

if (!fs.existsSync(VERSION_FILE)) {
  console.error(`[sync-version] ERROR: VERSION file not found at ${VERSION_FILE}`);
  process.exit(1);
}

const FULL_VERSION = fs.readFileSync(VERSION_FILE, 'utf8').replace(/[\r\n\s]/g, '');

if (!/^\d+\.\d+\.\d+\.\d+$/.test(FULL_VERSION)) {
  console.error(`[sync-version] ERROR: VERSION '${FULL_VERSION}' does not match MAJOR.MINOR.PATCH.MICRO`);
  process.exit(1);
}

// npm semver 格式：去掉第4位
const NPM_VERSION = FULL_VERSION.replace(/\.\d+$/, '');

// ---------- 通用函数 ----------

/**
 * 更新 JSON 文件中的顶层 "version" 字段
 * @param {string} filePath - JSON 文件绝对路径
 * @param {string} newVersion - 新版本号
 */
/**
 * Sync one manifest, failing loudly if it cannot be rewritten.
 *
 * No try/catch INSIDE this function: the caller wraps it, and the ratchet is 1. The
 * distinction that matters is preserved -- a manifest that cannot be read or parsed is a
 * REAL failure, because continuing would report a synchronized version for a file that
 * was never touched -- and it is enforced by `syncOrExit` below.
 *
 * @param {string} filePath - JSON 文件绝对路径
 * @param {string} newVersion - 新版本号
 */
function syncJsonVersion(filePath, newVersion) {
  rewriteManifestVersion(filePath, newVersion);
}

/**
 * Run a sync step, exiting non-zero with the file named when it fails.
 *
 * The failure policy for every target lives in one place, which is also why
 * `syncJsonVersion` can be a single call: the "must not continue" rule is stated once
 * instead of restated per file kind.
 *
 * @param {() => void} step the sync to perform
 * @param {string} filePath the file it acts on, for the message
 */
function syncOrExit(step, filePath) {
  try {
    step();
  } catch (error) {
    console.error(`cannot sync ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

/**
 * Read a JSON file, set its version fields, write it back.
 *
 * Extracted so `syncJsonVersion` holds the failure policy and this holds the edit. The
 * two were interleaved in one try, which is what put the function over a ratchet of 1 --
 * the branch count was measuring "try + two nested calls", not any real complexity.
 *
 * @param {string} filePath - JSON 文件绝对路径
 * @param {string} newVersion - 新版本号
 */
function rewriteManifestVersion(filePath, newVersion) {
  try {
    const pkg = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    pkg.version = newVersion;
    syncLockfileRootVersion(pkg, newVersion);
    fs.writeFileSync(filePath, JSON.stringify(pkg, null, 2) + '\n');
  } catch (err) {
    throw new Error(`cannot rewrite ${filePath}: ${err.message}`);
  }
}

/**
 * 同步 npm lockfile 中第二处根版本号
 *
 * npm 会把根 manifest 的 version 存两份：顶层 `version` 与 `packages[""].version`。
 * 只写顶层会让两份互相矛盾，随后 `npm install` 会按自己的节奏"修正"其中一份
 * —— 漂移就以一份来由不明的 diff 形式回来，而不是在这里失败。
 *
 * 只对真正的 lockfile 生效（有 lockfileVersion 且存在 packages 映射），
 * 避免误改恰好带 packages 字段的普通 JSON。
 *
 * @param {object} pkg - 已解析的 JSON 对象（原地修改）
 * @param {string} newVersion - 新版本号
 */
function syncLockfileRootVersion(pkg, newVersion) {
  // `&&` short-circuits, so this assigns only to a string field of a real root entry.
  // Asking once -- "is this a lockfile with a string root version" -- instead of in two
  // nested guards, because both questions are about the parsed file, not about steps of
  // the edit.
  const rootEntry = isLockfile(pkg) ? pkg.packages[''] : undefined;
  if (typeof rootEntry?.version === 'string') {
    rootEntry.version = newVersion;
    return;
  }
  warnUnusableLockfileRoot(pkg);
}

/**
 * Say so when a real lockfile has no version to update (#742).
 *
 * The assignment above is guarded, so an old-format or partially broken lockfile keeps
 * its stale second version -- and the run reported success. That silence is the drift
 * family #741 fixed for the normal case: it resurfaces later as an unexplained diff.
 *
 * A warning rather than a throw: the top-level version WAS written correctly, and
 * refusing to bump would block every other manifest over one malformed lockfile.
 *
 * @param {object} pkg parsed lockfile
 */
function warnUnusableLockfileRoot(pkg) {
  if (!isLockfile(pkg)) return;
  console.warn(
    `[sync-version] WARNING: package-lock.json has no string packages[""].version `
      + `(lockfileVersion ${pkg.lockfileVersion}); its root version was left unchanged. `
      + 'Run `npm install --package-lock-only` to regenerate it.',
  );
}

/**
 * Whether this parsed JSON is an npm lockfile rather than an ordinary manifest.
 *
 * `lockfileVersion` AND a `packages` map: either alone can appear in a hand-written
 * JSON, and editing that would rewrite a field this tool has no business owning.
 *
 * @param {object} pkg parsed JSON
 * @returns {boolean}
 */
function isLockfile(pkg) {
  return pkg.lockfileVersion !== undefined && Boolean(pkg.packages);
}

/**
 * 递归查找目录下所有匹配文件名的文件（排除 node_modules 和 .git）
 * @param {string} dir - 起始目录
 * @param {string} fileName - 目标文件名
 * @returns {string[]} 匹配文件的绝对路径数组
 */
/** Directories never descended into: dependencies, VCS metadata and mutation sandboxes. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.stryker-tmp']);

/** The readable entries of a directory, or none when it cannot be read. */
function readEntries(currentDir) {
  try {
    return fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    // A directory we cannot read contributes nothing; the walk must not abort.
    return [];
  }
}

/** The path one entry contributes, or null when it is neither descended nor a match. */
function pathForEntry(currentDir, entry, fileName) {
  const fullPath = path.join(currentDir, entry.name);
  if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? null : fullPath;
  return entry.name === fileName ? fullPath : null;
}

/** Collect every `fileName` under `currentDir`, recursively. */
function walkInto(currentDir, fileName, results) {
  for (const entry of readEntries(currentDir)) {
    const found = pathForEntry(currentDir, entry, fileName);
    if (found === null) continue;
    if (entry.isDirectory()) walkInto(found, fileName, results);
    else results.push(found);
  }
}

/**
 * Find every file with this name under `dir`.
 *
 * @returns {{string[]}} absolute paths
 */
function findFiles(dir, fileName) {
  const results = [];
  walkInto(dir, fileName, results);
  return results;
}

/**
 * 安全执行 git 命令，失败时返回 fallback
 * @param {string} cmd - git 命令
 * @param {string} fallback - 失败时的默认值
 * @returns {string}
 */
function gitCmd(args, fallback) {
  try {
    return execFileSync('git', args, { cwd: ROOT_DIR, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch {
    return fallback;
  }
}

// ---------- JSON 版本号同步 ----------

const syncTargets = [
  { file: path.join(ROOT_DIR, 'package.json'), version: FULL_VERSION, label: 'root package.json' },
  { file: path.join(ROOT_DIR, 'src', 'npm-package', 'package.json'), version: NPM_VERSION, label: 'src/npm-package/package.json' },
  { file: path.join(ROOT_DIR, 'plugins', 'claude-code', '.claude-plugin', 'plugin.json'), version: NPM_VERSION, label: 'plugins/claude-code/.claude-plugin/plugin.json' },
  { file: path.join(ROOT_DIR, 'plugins', 'opencode', 'package.json'), version: NPM_VERSION, label: 'plugins/opencode/package.json' },
  { file: path.join(ROOT_DIR, 'plugins', 'qoder', 'plugin.json'), version: NPM_VERSION, label: 'plugins/qoder/plugin.json' },
  { file: path.join(ROOT_DIR, 'plugins', 'dsh', 'package.json'), version: NPM_VERSION, label: 'plugins/dsh/package.json' },
  // npm-package mirror copies (for Mirror Parity CI check)
  { file: path.join(ROOT_DIR, 'src', 'npm-package', 'plugins', 'claude-code', '.claude-plugin', 'plugin.json'), version: NPM_VERSION, label: 'src/npm-package/plugins/claude-code/.claude-plugin/plugin.json' },
  { file: path.join(ROOT_DIR, 'src', 'npm-package', 'plugins', 'opencode', 'package.json'), version: NPM_VERSION, label: 'src/npm-package/plugins/opencode/package.json' },
  { file: path.join(ROOT_DIR, 'src', 'npm-package', 'plugins', 'qoder', 'plugin.json'), version: NPM_VERSION, label: 'src/npm-package/plugins/qoder/plugin.json' },
  { file: path.join(ROOT_DIR, 'src', 'npm-package', 'plugins', 'dsh', 'package.json'), version: NPM_VERSION, label: 'src/npm-package/plugins/dsh/package.json' },
  // package-lock.json carries the root string version in TWO places (top-level and
  // packages[""]). It was absent from this list, so it sat at 0.22.0.0 while VERSION
  // read 0.36.0.0 — every `npm install` then rewrote it and left an unexplained diff
  // in an otherwise clean tree, and the lockfile a consumer's npm reads disagreed with
  // the published version. See #741.
  { file: path.join(ROOT_DIR, 'package-lock.json'), version: FULL_VERSION, label: 'package-lock.json' },
];

for (const target of syncTargets) {
  if (fs.existsSync(target.file)) {
    syncOrExit(() => syncJsonVersion(target.file, target.version), target.file);
    console.error(`[sync-version] ${target.label} -> ${target.version}`);
  }
}

// ---------- AGENTS.md 头部更新 ----------
//
// ⚠️ 只同步「内容属性」，不写「本次运行的属性」。
//
// 本脚本挂在 `prepare` 上，而 `npm ci` 会执行 `prepare`。如果这里写日期 / HEAD sha /
// 分支名，那么每一次全新安装都会产出与提交内容不同的 AGENTS.md —— 工作树在安装阶段
// 就被弄脏了。实测后果：mutation job 的 Stryker dry run 跑整套 vitest，其中
// in-tree drift guard 比对 src/principles 与 src/npm-package/principles，
// 而 `src/npm-package/principles/AGENTS.md` 与正本不一致，于是每个分支、每次运行
// 都失败在 `expected [ Array(1) ] to deeply equal []`，看上去像测试坏了，
// 实际是安装钩子污染了它正在准备的工作树（#752）。
//
// Version 是内容的属性（改 VERSION 才变），保留同步；其余的交给 /init-deep 这类
// 显式动作去写，不放在安装路径上。
// 守卫：scripts/__tests__/sync-version-deterministic.test.cjs

const agentsFiles = findFiles(ROOT_DIR, 'AGENTS.md');
let agentsCount = 0;

const replacements = [
  { pattern: /^\*\*Version:\*\*.*$/m, value: `**Version:** ${FULL_VERSION}` },
];

for (const agentsFile of agentsFiles) {
  let content = fs.readFileSync(agentsFile, 'utf8');
  let changed = false;

  for (const { pattern, value } of replacements) {
    if (pattern.test(content)) {
      content = content.replace(pattern, value);
      changed = true;
    }
  }

  if (changed) {
    fs.writeFileSync(agentsFile, content);
    agentsCount++;
  }
}

console.error(`[sync-version] AGENTS.md headers refreshed: ${agentsCount} files (version=${FULL_VERSION})`);
console.error(`[sync-version] OK — all package.json version fields synced from VERSION (${FULL_VERSION})`);
