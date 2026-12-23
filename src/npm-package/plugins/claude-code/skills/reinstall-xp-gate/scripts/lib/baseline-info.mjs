/** Read-only projection helpers for the pre-uninstall baseline. */
import path from 'node:path';
import { packageDir, gitConfig } from './proc.mjs';
import { readJson } from './util.mjs';

const ERROR_DETAIL_MAX_WIDTH = 500;

/** xp-gate 包与版本；未安装时两者都为空。 */
export function xpGateInfo(pkg = packageDir()) {
  return { packageDir: pkg, version: (pkg && readJson(path.join(pkg, 'package.json'))?.version) || '' };
}
/** 用户配置面：mode/templateDir 来自 xp-gate.json，hooksPath 来自 git 全局配置。 */
export function configInfo(appConfig) {
  return { mode: appConfig?.mode || '', templateDir: appConfig?.templateDir || '', hooksPath: gitConfig('core.hooksPath') };
}
/** Delphi 外部三席配置。用 ?? null 而非 || null：空数组是合法值。 */
export function delphiInfo(delphi) {
  return { channels: delphi?.channels ?? null, pinned_models: delphi?.pinned_models ?? null, active_profile: delphi?.active_profile ?? null };
}
/** doctor 结果：能解析出 JSON 就投影关键字段，否则记下 stderr 便于排障。 */
export function doctorInfo(doctor) {
  if (!doctor.json) return { error: String(doctor.stderr || '').slice(0, ERROR_DETAIL_MAX_WIDTH) };
  return { ok: doctor.json.ok, issues: doctor.json.issues, checks: doctor.json.checks };
}
