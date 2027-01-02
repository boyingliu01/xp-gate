/**
 * @test REQ-1189
 * @intent Rust has a G-ARCH architecture arm: archunit tests/architecture.rs (or
 *         architecture.yaml rust.checker) runs via cargo, and a missing cargo
 *         after the project opted in is fail-closed (not SKIP). The shell entry
 *         was removed by S6; this pins the ported scenario helper.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runRustArchitectureCheck, readRustChecker, findRustArchitecturePackages } = require('../gate-6-rust-arch.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gate6-rust-'));
}

function writeCargoStub(dir) {
  const p = path.join(dir, 'fake-cargo');
  fs.writeFileSync(p, '#!/bin/sh\nif [ -n "${CARGO_CWD_LOG:-}" ]; then pwd > "$CARGO_CWD_LOG"; fi\nexit "${CARGO_EXIT:-0}"\n');
  fs.chmodSync(p, 0o755);
  return p;
}

const cleanups = [];
afterEach(() => {
  while (cleanups.length) {
    const d = cleanups.pop();
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('#1189 Rust Gate-6 architecture arm', () => {
  it('reports NOT CONFIGURED (SKIP) for a Rust project without architecture config', () => {
    const dir = tmpDir(); cleanups.push(dir);
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    const r = runRustArchitectureCheck(dir, { ...process.env, XP_GATE_CARGO_BIN: '' });
    expect(r.verdict).toBe('SKIP');
    expect(r.reason).toBe('architecture_not_configured');
    expect(r.applicable).toBe(true);
    expect(r.messages.join('\n')).toContain('NOT CONFIGURED');
  });

  it('tests/architecture.rs + passing cargo test -> PASS in the package dir', () => {
    const dir = tmpDir(); cleanups.push(dir);
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'architecture.rs'), '#[test]\nfn a() {}\n');
    const cargo = writeCargoStub(dir);
    const log = path.join(dir, 'cwd.log');
    const r = runRustArchitectureCheck(dir, { ...process.env, XP_GATE_CARGO_BIN: cargo, CARGO_CWD_LOG: log, CARGO_EXIT: '0' });
    expect(r.verdict).toBe('PASS');
    expect(r.messages.join('\n')).toContain('cargo test --test architecture');
    expect(fs.readFileSync(log, 'utf8').trim()).toBe(fs.realpathSync(dir));
  });

  it('failing cargo test -> FAIL architecture_tests_failed', () => {
    const dir = tmpDir(); cleanups.push(dir);
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'architecture.rs'), '#[test]\nfn a() {}\n');
    const cargo = writeCargoStub(dir);
    const r = runRustArchitectureCheck(dir, { ...process.env, XP_GATE_CARGO_BIN: cargo, CARGO_EXIT: '1' });
    expect(r.verdict).toBe('FAIL');
    expect(r.reason).toBe('architecture_tests_failed');
    expect(r.messages.join('\n')).toContain('BLOCKED - Rust architecture');
  });

  it('cargo missing after opt-in is fail-closed (not SKIP)', () => {
    const dir = tmpDir(); cleanups.push(dir);
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'architecture.rs'), '#[test]\nfn a() {}\n');
    const r = runRustArchitectureCheck(dir, { ...process.env, XP_GATE_CARGO_BIN: '/nonexistent/cargo', PATH: '/usr/bin:/bin' });
    expect(r.verdict).toBe('FAIL');
    expect(r.reason).toBe('rust_cargo_missing');
  });

  it('nested crate (src-tauri) runs in that package directory', () => {
    const dir = tmpDir(); cleanups.push(dir);
    const crate = path.join(dir, 'src-tauri');
    fs.mkdirSync(path.join(crate, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "tauri-app"\n');
    fs.writeFileSync(path.join(crate, 'tests', 'architecture.rs'), '#[test]\nfn a() {}\n');
    const cargo = writeCargoStub(dir);
    const log = path.join(dir, 'cwd.log');
    const r = runRustArchitectureCheck(dir, { ...process.env, XP_GATE_CARGO_BIN: cargo, CARGO_CWD_LOG: log, CARGO_EXIT: '0' });
    expect(r.verdict).toBe('PASS');
    expect(findRustArchitecturePackages(dir)).toContain(crate);
    expect(fs.readFileSync(log, 'utf8').trim()).toBe(fs.realpathSync(crate));
  });

  it('architecture.yaml rust.checker is scoped to rust and its exit status is the verdict', () => {
    const dir = tmpDir(); cleanups.push(dir);
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.mkdirSync(path.join(dir, 'tools'));
    const checker = path.join(dir, 'tools', 'rust-arch.sh');
    fs.writeFileSync(checker, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(checker, 0o755);
    fs.writeFileSync(path.join(dir, 'architecture.yaml'), 'rust:\n  checker: "tools/rust-arch.sh"\n');
    expect(readRustChecker(dir)).toBe('tools/rust-arch.sh');
    const r = runRustArchitectureCheck(dir, process.env);
    expect(r.verdict).toBe('FAIL');
    expect(r.reason).toBe('architecture_tests_failed');
  });

  it('a non-Rust project is not applicable', () => {
    const dir = tmpDir(); cleanups.push(dir);
    const r = runRustArchitectureCheck(dir, process.env);
    expect(r.applicable).toBe(false);
    expect(r.messages).toEqual([]);
  });
});
