'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Fixture filesystem helpers for `lib/__tests__` suites.
 *
 * Every step adds the path to the thrown message and keeps the original error
 * as `cause`, so a failing fixture says which file it could not touch instead of
 * a bare ENOENT from somewhere in a test body.
 */

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new Error(`cannot create directory ${dir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function readBytes(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function appendText(file, text) {
  try {
    fs.appendFileSync(file, text);
  } catch (err) {
    throw new Error(`cannot append ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function copyFile(from, to) {
  try {
    fs.copyFileSync(from, to);
  } catch (err) {
    throw new Error(`cannot copy ${from} to ${to}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function copyTree(from, to) {
  try {
    fs.cpSync(from, to, { recursive: true });
  } catch (err) {
    throw new Error(`cannot copy tree ${from} to ${to}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function writeText(file, text) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  } catch (err) {
    throw new Error(`cannot write ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function removeFile(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    throw new Error(`cannot remove ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function listDir(dir, options) {
  try {
    return fs.readdirSync(dir, options);
  } catch (err) {
    throw new Error(`cannot list ${dir}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function statOf(file) {
  try {
    return fs.statSync(file);
  } catch (err) {
    throw new Error(`cannot stat ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (err) {
    throw new Error(`cannot stat ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function removeTree(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (err) {
    throw new Error(`cannot remove tree ${target}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

module.exports = {
  ensureDir,
  readText,
  readBytes,
  appendText,
  copyFile,
  copyTree,
  writeText,
  listDir,
  statOf,
  isFile,
  removeFile,
  removeTree,
};
