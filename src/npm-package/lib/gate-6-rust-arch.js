/**
 * #1189: Rust Gate 6 architecture arm.
 *
 * Ports the shell gate-6-entry Rust arm into the scenario path:
 *   - `architecture.yaml` `rust.checker` command/file (exit status is the verdict)
 *   - else archunit-style `tests/architecture.rs` in Cargo packages, run via
 *     `cargo test --test architecture` (missing cargo after opt-in is fail-closed)
 *   - no configuration -> SKIP architecture_not_configured
 *
 * The verdict logic is exported so it is directly testable with a stub cargo.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

/** Read `rust.checker` from architecture.yaml (top-level rust section only). */
function readRustChecker(root) {
  const cfg = path.join(root, 'architecture.yaml');
  let text;
  try { text = fs.readFileSync(cfg, 'utf8'); } catch { return ''; }
  let inRust = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    if (!/^\s/.test(raw)) {
      inRust = /^rust:\s*$/.test(raw.trim());
      continue;
    }
    if (!inRust) continue;
    const m = /^\s+checker:\s*(.*?)\s*$/.exec(raw);
    if (m) {
      return m[1].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
    }
  }
  return '';
}

/** Candidate repository files, via git when available, else a bounded walk. */
function listRepositoryFiles(root) {
  if (fs.existsSync(path.join(root, '.git'))) {
    const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
    if (r.status === 0) return r.stdout.split('\0').filter(Boolean);
  }
  const out = [];
  const skip = new Set(['node_modules', 'target', '.git', '.xp-gate', '.agents', 'coverage', 'dist', '.stryker-tmp']);
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (skip.has(ent.name)) continue;
        walk(path.join(dir, ent.name), r);
      } else if (ent.isFile()) {
        out.push(r);
      }
    }
  };
  walk(root, '');
  return out;
}

/** Rust packages carrying tests/architecture.rs, as absolute package dirs. */
function findRustArchitecturePackages(root) {
  const packages = new Set();
  for (const rel of listRepositoryFiles(root)) {
    const normalized = rel.replace(/\\/g, '/');
    if (!(normalized === 'tests/architecture.rs' || normalized.endsWith('/tests/architecture.rs'))) continue;
    const pkgRel = normalized === 'tests/architecture.rs'
      ? ''
      : normalized.slice(0, normalized.length - '/tests/architecture.rs'.length);
    const pkgDir = pkgRel ? path.join(root, pkgRel) : root;
    if (fs.existsSync(path.join(pkgDir, 'Cargo.toml'))) packages.add(pkgDir);
  }
  return [...packages].sort();
}

function isExecutableFile(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function onPath(name, env) {
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const candidate of [name, `${name}.exe`]) {
      const full = path.join(dir, candidate);
      if (isExecutableFile(full)) return full;
    }
  }
  return '';
}

function resolveCargo(env) {
  if (env.XP_GATE_CARGO_BIN !== undefined && env.XP_GATE_CARGO_BIN !== '') {
    return env.XP_GATE_CARGO_BIN;
  }
  const fromPath = onPath('cargo', env);
  if (fromPath) return fromPath;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  for (const candidate of [path.join(home, '.cargo', 'bin', 'cargo'), path.join(home, '.cargo', 'bin', 'cargo.exe')]) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return '';
}

function cargoUsable(cargo, env) {
  if (!cargo) return false;
  if (cargo === 'cargo') return Boolean(onPath('cargo', env));
  if (!cargo.includes('/') && !cargo.includes('\\')) return Boolean(onPath(cargo, env));
  return isExecutableFile(cargo);
}

/** Run the Rust architecture check. Returns {verdict, reason, applicable, messages}. */
function runRustArchitectureCheck(root, env = process.env) {
  const messages = [];
  const checker = readRustChecker(root);
  if (checker) {
    messages.push(`     Running Rust architecture checker: ${checker}`);
    const isFile = fs.existsSync(path.resolve(root, checker));
    const r = isFile
      ? spawnSync('bash', [path.resolve(root, checker)], { cwd: root, encoding: 'utf8', env })
      : spawnSync('bash', ['-c', checker], { cwd: root, encoding: 'utf8', env });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (out) messages.push(...out.trim().split('\n').slice(-20));
    if ((r.status ?? 1) !== 0) {
      messages.push('', '     ❌ BLOCKED - Rust architecture check failed');
      return { verdict: 'FAIL', reason: 'architecture_tests_failed', applicable: true, messages };
    }
    messages.push('     ✅ Rust architecture validation completed.');
    return { verdict: 'PASS', reason: '', applicable: true, messages };
  }

  const packages = findRustArchitecturePackages(root);
  const applicable = packages.length > 0 || fs.existsSync(path.join(root, 'Cargo.toml'));
  if (packages.length === 0) {
    if (applicable) {
      messages.push('     ℹ️  Rust architecture is NOT CONFIGURED — no tests/architecture.rs and no architecture.yaml rust.checker');
      messages.push('     ⏭️  SKIPPED - Rust architecture validation (NOT CONFIGURED)');
      return { verdict: 'SKIP', reason: 'architecture_not_configured', applicable: true, messages };
    }
    return { verdict: 'SKIP', reason: 'not_rust_project', applicable: false, messages };
  }

  const cargo = resolveCargo(env);
  if (!cargoUsable(cargo, env)) {
    messages.push('     ❌ BLOCKED - cargo not found; Rust architecture tests cannot run (fail-closed)');
    messages.push('     Install the Rust toolchain (https://rustup.rs).');
    return { verdict: 'FAIL', reason: 'rust_cargo_missing', applicable: true, messages };
  }

  for (const pkg of packages) {
    messages.push(`     Running Rust architecture tests (cargo test --test architecture) in ${path.relative(root, pkg) || '.'}...`);
    const r = spawnSync(cargo, ['test', '--test', 'architecture'], { cwd: pkg, encoding: 'utf8', env });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (out) messages.push(...out.trim().split('\n').slice(-20));
    if ((r.status ?? 1) !== 0) {
      messages.push('', '     ❌ BLOCKED - Rust architecture test(s) failed');
      messages.push('     Fix the layering violation(s) above before committing.');
      return { verdict: 'FAIL', reason: 'architecture_tests_failed', applicable: true, messages };
    }
  }
  messages.push('     ✅ Rust architecture validation completed.');
  return { verdict: 'PASS', reason: '', applicable: true, messages };
}

module.exports = {
  readRustChecker,
  findRustArchitecturePackages,
  resolveCargo,
  runRustArchitectureCheck,
};
