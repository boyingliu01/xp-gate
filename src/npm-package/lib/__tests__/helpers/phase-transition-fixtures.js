'use strict';

const { execSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { copyTree, writeText } = require('./fs-fixture.js');

/** Run git in `cwd` with ambient git env vars stripped, naming the command on failure. */
function git(command, cwd) {
  const env = { ...process.env };
  for (const name of [
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE',
    'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE',
    'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX',
    'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR',
  ]) {
    delete env[name];
  }
  try {
    return execSync(`git ${command}`, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    throw new Error(`cannot run git ${command}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

// A pre-initialised repository, created once per test FILE rather than once per
// test. `git init` + three `git config` + `git add` is four process launches that
// have nothing to do with what these tests assert; on Windows each launch costs
// ~130 ms, so this fixture was ~0.5 s of pure process overhead per repository and
// the file builds 20 of them (84 s measured, the single slowest test file in the
// suite). Copying the prepared tree is one filesystem operation instead.
let _repoTemplate = null;

function repoTemplate() {
  if (_repoTemplate) return _repoTemplate;
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-transition-template-'));
  } catch (err) {
    throw new Error(`cannot create the repository template: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  git('init --quiet --template=', dir);
  git('config core.hooksPath /dev/null', dir);
  git('config user.email "test@test.com"', dir);
  git('config user.name "Test"', dir);
  _repoTemplate = dir;
  return dir;
}

/** Remove the cached template directory and clear the module-level cache. */
function resetRepoTemplate() {
  if (!_repoTemplate) return;
  try {
    fs.rmSync(_repoTemplate, { recursive: true, force: true });
  } catch (err) {
    throw new Error(`cannot remove the repository template: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  _repoTemplate = null;
}

function createRepository(dir, message) {
  // Copy the prepared template (init + config already done, so no process is
  // launched for either), then make the one commit that encodes `message`.
  if (!fs.existsSync(path.join(dir, '.git'))) copyTree(repoTemplate(), dir);
  writeText(path.join(dir, 'file.txt'), message);
  git('add file.txt', dir);
  git(`commit --quiet -m "${message}"`, dir);
  return git('rev-parse HEAD', dir);
}

const ROLE_MODEL = { architecture: 'model-a', technical: 'model-b', security: 'model-c', extra: 'model-d' };

/** A delphi expert verdict row for `role`, with optional field overrides. */
function expert(role, overrides = {}) {
  return {
    role,
    verdict: 'APPROVED',
    result_type: 'delphi_expert_result',
    requested_model: ROLE_MODEL[role],
    ...overrides,
  };
}

module.exports = { git, repoTemplate, resetRepoTemplate, createRepository, ROLE_MODEL, expert };
