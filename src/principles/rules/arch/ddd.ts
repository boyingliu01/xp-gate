/**
 * ARCH-11 (#698) — R21: a Domain entity must declare at least one identifier
 * field: `id`, `uuid`, `key`, or a `*Id`-suffixed name. ERROR by default.
 *
 * Field names come from the scope-aware `classFieldNames()` in visibility.ts —
 * method-local variables are not mistaken for fields (AC-698-06 regression).
 */
import { Rule, Violation, Severity } from '../../types';
import { getActiveConfig } from '../../config';
import { extractPackageSegments, readSeverity } from './shared';
import { classFieldNames } from './visibility';

const R21_ID = 'arch.domain-identifier';
const DOMAIN_PACKAGE = ['domain'];
const EXACT_ID_NAMES = new Set(['id', 'uuid', 'key']);

/** Whether any field name is an identifier per R21. */
function hasIdentifier(code: string): boolean {
  return classFieldNames(code).some((name) => EXACT_ID_NAMES.has(name) || /Id$/.test(name));
}

export const domainIdentifierRule: Rule = {
  id: R21_ID,
  name: 'Domain Identifier Rule (R21)',
  threshold: 0,
  severity: 'error',
  check: (file: string, adapter: unknown): Violation[] => {
    const severity: Severity = readSeverity(getActiveConfig().rules.arch, 'domainIdentifier', 'error');
    const segments = extractPackageSegments(file);
    if (!segments.some((seg) => seg === DOMAIN_PACKAGE[0])) return [];
    const classes = (adapter as { extractClasses?: () => Array<{ name?: string; code?: string; line?: number }> }).extractClasses?.() ?? [];
    return classes
      .filter((cls) => typeof cls.code === 'string' && !hasIdentifier(cls.code))
      .map((cls) => ({
        file,
        line: cls.line ?? 1,
        ruleId: R21_ID,
        message: `Domain entity "${cls.name}" has no identifier field (id/uuid/*Id/key, R21)`,
        severity,
      }));
  },
};

export const archDddRules: Rule[] = [domainIdentifierRule];
