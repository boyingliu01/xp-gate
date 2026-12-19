/**
 * ARCH-09 (#696) — injection annotation rules R09 / R18.
 *
 * R09: Application/Infrastructure layers forbid @Autowired FIELD injection.
 * R18: Domain layer forbids @Autowired / @Value (field or setter).
 * Both ERROR by default. Constructor injection (incl. Lombok
 * @RequiredArgsConstructor) is legal — the rules only flag annotations on
 * fields/setters, which is what actually causes the problems (non-final field,
 * reflection in tests, implicit dependency).
 *
 * Parsed from the class `code` the adapter already exposes; no adapter change.
 */
import { Rule, Violation, Severity } from '../../types';
import { getActiveConfig } from '../../config';
import { extractPackageSegments, readSeverity } from './shared';

/** Contiguous package run (same contract as arch/naming.ts containsRun). */
function containsRun(segments: string[], wanted: string[]): boolean {
  for (let start = 0; start + wanted.length <= segments.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < wanted.length; offset += 1) {
      if (segments[start + offset] !== wanted[offset]) { matched = false; break; }
    }
    if (matched) return true;
  }
  return false;
}

const R09_ID = 'arch.autowired-field';
const R18_ID = 'arch.domain-injection';
const APP_INFRA_PACKAGES = [['application'], ['infrastructure']];
const DOMAIN_PACKAGE = [['domain']];

/**
 * Field/setter injection: an annotation token immediately preceding a field
 * declaration (possibly across whitespace/newlines) or a setter method.
 * `@Value("${x}") private String x;` and `@Autowired\nprivate Foo f;` both match.
 * Constructor params are NOT matched (no `private/public ... name;` field form).
 */
const FIELD_INJECTION = /@(Autowired|Inject)\s*(?:\([^)]*\))?\s*(?:public|private|protected)?\s*(?:final\s+)?[\w<>[\],.?$]+\s+\w+\s*(?:=[^;]*)?;/g;
const VALUE_FIELD = /@Value\s*\([^)]*\)\s*(?:public|private|protected)?\s*(?:final\s+)?[\w<>[\],.?$]+\s+\w+\s*(?:=[^;]*)?;/g;
const SETTER_INJECTION = /@(Autowired|Inject)\s*(?:\([^)]*\))?\s*public\s+void\s+set\w+\s*\(/g;

function hasFieldInjection(code: string, includeValue: boolean): boolean {
  // Module-level /g regexes keep lastIndex across calls. Reset BEFORE each
  // test (not after) so a true result that returns early cannot leave a stale
  // index that makes the next class alternate into a miss.
  FIELD_INJECTION.lastIndex = 0;
  if (FIELD_INJECTION.test(code)) return true;
  SETTER_INJECTION.lastIndex = 0;
  if (SETTER_INJECTION.test(code)) return true;
  if (includeValue) {
    VALUE_FIELD.lastIndex = 0;
    if (VALUE_FIELD.test(code)) return true;
  }
  return false;
}

function buildInjectionRule(options: {
  id: string;
  name: string;
  packages: string[][];
  configKey: 'autowiredField' | 'domainInjection';
  includeValue: boolean;
}): Rule {
  return {
    id: options.id,
    name: options.name,
    threshold: 0,
    severity: 'error',
    check: (file: string, adapter: unknown): Violation[] => {
      const severity: Severity = readSeverity(getActiveConfig().rules.arch, options.configKey, 'error');
      const segments = extractPackageSegments(file);
      if (!options.packages.some((wanted) => containsRun(segments, wanted))) return [];
      const classes = (adapter as { extractClasses?: () => Array<{ name?: string; code?: string; line?: number }> }).extractClasses?.() ?? [];
      return classes
        .filter((cls) => typeof cls.code === 'string' && hasFieldInjection(cls.code, options.includeValue))
        .map((cls) => ({
          file,
          line: cls.line ?? 1,
          ruleId: options.id,
          message: `Class "${cls.name}" uses field/setter injection (${options.name})`,
          severity,
        }));
    },
  };
}

/** R09 — Application/Infrastructure layers forbid @Autowired field injection. */
export const autowiredFieldRule: Rule = buildInjectionRule({
  id: R09_ID, name: 'Autowired Field Injection Rule (R09)',
  packages: APP_INFRA_PACKAGES, configKey: 'autowiredField', includeValue: false,
});

/** R18 — Domain layer forbids @Autowired / @Value injection. */
export const domainInjectionRule: Rule = buildInjectionRule({
  id: R18_ID, name: 'Domain Injection Rule (R18)',
  packages: DOMAIN_PACKAGE, configKey: 'domainInjection', includeValue: true,
});

export const archInjectionRules: Rule[] = [autowiredFieldRule, domainInjectionRule];
