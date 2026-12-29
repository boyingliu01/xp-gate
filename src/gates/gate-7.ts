/**
 * Gate 7: IaC Security Scanning (Terraform, Kubernetes, Docker, PowerShell DSC)
 * Detects security issues in Infrastructure as Code files.
 * TypeScript rewrite of githooks/adapters/gate-7.sh for cross-platform Node.js CLI.
 */
import path from 'path';
import fs from 'fs';
import {
  GateInput, GateOutput, isToolAvailable, runTool, recordAudit, filterIaCFiles,
} from './common';
import { runGateCli } from './gate-scope';

export function runGate7(input: GateInput): GateOutput {
  const startMs = Date.now();
  const cwd = input.cwd || process.cwd();
  const messages: string[] = [];

  messages.push('');
  messages.push('→ Gate 7: IaC Security Scanning (Terraform, Kubernetes, Docker)...');

  // Filter to IaC files (includes PowerShell DSC per design)
  const iacFiles = filterIaCFiles(input.changedFiles);

  if (iacFiles.length === 0) {
    // #800: "nothing to scan" is never "scanned and clean". The shell twin
    // (githooks/gate-7.sh) already SKIPs with this reason; this TS handler used
    // to PASS, so the scenario path (which runs the TS handler) reported a
    // security gate as passed while scanning nothing.
    messages.push('⏭️  SKIPPED - IaC security (no_iac_files_changed)');
    recordAudit('gate-7', 'iac-security', 'SKIP', 0, startMs);
    return { status: 'SKIP', messages, exitCode: 0 };
  }

  // checkov is the PREFERRED engine (see the module header and the fallback
  // message below), so it is tried FIRST. #650: the adapter lookup used to run
  // before this and SKIP the gate whenever a consumer project had no vendored
  // `githooks/adapters/iac.sh` -- even with checkov installed and on PATH. A
  // security gate that skips because an optional helper script is absent, while
  // the real scanner is available, reports "nothing to check" about code that was
  // never checked. The bash adapter is the FALLBACK, so it is consulted after.
  const checkov = isToolAvailable('checkov', cwd);
  if (checkov.available) {
    return runCheckov(checkov.path, checkov.via, iacFiles, cwd, startMs, messages);
  }

  // Fallback: run the bash IaC adapter via bash
  messages.push('⚠️  checkov not installed — falling back to bash IaC adapter');
  messages.push('   Install: pip install checkov');

  return runBashAdapter(iacFiles, cwd, startMs, messages);
}

/**
 * Fallback path: hand the IaC files to the project's bash adapter.
 *
 * Extracted from `runGate7` so the primary (checkov) path stays readable and the
 * entry point stays inside the long-function limit. A missing adapter is a SKIP,
 * never a PASS: no scan ran, so there is no evidence to report as clean.
 */
function runBashAdapter(
  iacFiles: string[],
  cwd: string,
  startMs: number,
  messages: string[]
): GateOutput {
  const adapterPath = findIaCAdapter(cwd);
  if (!adapterPath) {
    messages.push('ℹ️  SKIP - IaC adapter not found');
    messages.push('⏭️  SKIPPED - IaC security (no IaC adapter found)');
    recordAudit('gate-7', 'iac-security', 'SKIP', 0, startMs);
    return { status: 'SKIP', messages, exitCode: 0 };
  }

  const result = runTool('bash', [adapterPath, ...iacFiles], { cwd });
  const combinedOutput = result.stdout + result.stderr;

  if (result.exitCode === 0) {
    messages.push(combinedOutput);
    messages.push('✅ PASSED - IaC security scan.');
    recordAudit('gate-7', 'iac-security', 'PASS', 0, startMs);
    return { status: 'PASS', messages, exitCode: 0 };
  }

  messages.push(combinedOutput);
  messages.push('');
  messages.push('❌ BLOCKED - IaC security issues detected');
  messages.push('Fix the security issues above before committing.');
  messages.push('Tip: Install checkov for comprehensive IaC scanning: pip install checkov');
  recordAudit('gate-7', 'iac-security', 'FAIL', result.exitCode, startMs);
  return { status: 'FAIL', messages, exitCode: 1 };
}

function runCheckov(
  cmdPath: string,
  via: string,
  files: string[],
  cwd: string,
  startMs: number,
  messages: string[]
): GateOutput {
  const checkovCmd = via === 'npx' ? 'npx' : cmdPath;
  const checkovArgs = via === 'npx' ? ['-y', 'checkov'] : [];

  // Detect config file
  const configPath = path.join(cwd, '.checkov.yaml');
  if (fs.existsSync(configPath)) {
    checkovArgs.push('--config-file', configPath);
  }

  // Run checkov on the changed IaC files
  checkovArgs.push('--file', ...files, '--quiet', '--compact');

  const result = runTool(checkovCmd, checkovArgs, { cwd });
  return checkovVerdict(result.exitCode, result.stdout + result.stderr, startMs, messages);
}

/**
 * The verdict for a completed checkov run.
 *
 * Split from `runCheckov` for two reasons that point the same way: the inline
 * version raised that function's complexity from its recorded 5 to 8 (Gate 3's
 * ratchet refused the commit), and it repeated four consecutive
 * `messages.push(...)` lines, which is exactly the run the duplication rule
 * looks for. One push, one branch.
 *
 * @param exitCode checkov's exit status: 0 clean, 1 findings, anything else an error
 * @param output its stdout and stderr, shown either way
 * @param startMs start of the gate run
 * @param messages output buffer
 * @returns the gate verdict
 */
function checkovVerdict(exitCode: number, output: string, startMs: number, messages: string[]): GateOutput {
  const clean = exitCode === 0;
  messages.push(output, ...(clean ? CHECKOV_CLEAN_LINES : CHECKOV_BLOCKED_LINES));
  const status = clean ? 'PASS' : 'FAIL';
  recordAudit('gate-7', 'iac-security', status, clean ? 0 : exitCode, startMs);
  return { status, messages, exitCode: clean ? 0 : 1 };
}

/** What a clean checkov run says. */
const CHECKOV_CLEAN_LINES = ['✅ PASSED - IaC security scan.'];

/** What a checkov run with findings says. */
const CHECKOV_BLOCKED_LINES = [
  '',
  '❌ BLOCKED - IaC security issues detected',
  'Fix the security issues above before committing.',
];

function findIaCAdapter(cwd: string): string | null {
  const candidates = [
    path.join(cwd, 'githooks', 'adapters', 'iac.sh'),
    path.join(cwd, 'githooks', 'adapters', 'iac', 'iac.sh'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

// ── CLI Entry Point ──
// #909: the entry body is shared, so the scope cannot reach three of the
// four gates again. See gate-scope.ts:runGateCli.
if (process.argv.includes('--run')) runGateCli(runGate7);
