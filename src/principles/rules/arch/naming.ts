import { Rule, Violation, Severity } from '../../types';
import { getActiveConfig } from '../../config';
import { extractPackageSegments, classNamesOf, readSeverity, isUnrecognisedJavaLayout } from './shared';

/**
 * ARCH-07 (#694) — Java naming rules R10 / R11 / R12.
 *
 * These are the only three of the 33 ArchUnit rules that need nothing but the
 * file path and the class names, so they run in pre-commit instead of waiting
 * for Maven. That is the whole point: the expensive rules live behind
 * `mvn test` and therefore rarely run locally.
 *
 * The package is read from the FILE PATH, not from the `package` declaration or
 * an import. A path is what the hook actually has, it survives files whose
 * package statement disagrees with their location (a real and common mistake),
 * and it works before the file compiles.
 */

/** Rule ids. Namespaced `arch.*` so they group apart from clean-code and solid. */
const CONTROLLER_RULE_ID = 'arch.controller';
const SERVICE_RULE_ID = 'arch.service';
const REPOSITORY_RULE_ID = 'arch.repository';

/** The controller package, relative to the source root. */
const CONTROLLER_PACKAGE = ['interfaces', 'rest'];
/** The service package, relative to the source root. */
const SERVICE_PACKAGE = ['application', 'service'];
/** The two persistence packages that share one naming rule. */
const REPOSITORY_PACKAGES = [
  ['infrastructure', 'repository'],
  ['infrastructure', 'gateway'],
];

/**
 * Whether `segments` contains `wanted` as a contiguous run.
 *
 * A contiguous run, not a set: `interfaces/rest` must match a package that
 * reads exactly that way. Treating it as a set would also match
 * `rest/interfaces`, which is a different package.
 */
function containsRun(segments: string[], wanted: string[]): boolean {
  for (let start = 0; start + wanted.length <= segments.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < wanted.length; offset += 1) {
      if (segments[start + offset] !== wanted[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** Whether a class name ends with any of `suffixes`. Case-sensitive by design. */
function endsWithAny(name: string, suffixes: string[]): boolean {
  return suffixes.some((suffix) => name.endsWith(suffix));
}

/**
 * Build one naming rule.
 *
 * All three share the same shape: "inside package P, every class name must end
 * with one of S". Writing them once, parameterised, keeps the package-matching
 * and severity-reading logic from drifting between the three.
 */
/**
 * The `info` finding a naming rule reports for a file it could not judge.
 *
 * Returns null when the layout IS recognised, so the rule proceeds normally.
 * Kept as a separate function so the shared `check()` body stays readable: the
 * skip path is one concern, the naming test is another.
 *
 * Deliberately consulted BEFORE the package-scope test. `inScope` asks "is this
 * package in my remit?", not "should this file be analysed" -- the analyzer has
 * already applied the user's path filters before calling `check()`. Do not add
 * path filtering inside a rule, or this diagnostic would bypass those filters.
 */
function unrecognisedLayoutFinding(file: string, ruleId: string): Violation | null {
  if (!isUnrecognisedJavaLayout(file)) return null;
  return {
    file,
    line: 1,
    ruleId,
    message:
      `Skipped: ${file} has no recognisable Java source root, so this rule ` +
      'could not judge it. Use a standard src/<scope>/java layout, or read ' +
      'this empty result as "not examined" rather than "no violations".',
    severity: 'info',
  };
}

function buildNamingRule(options: {
  id: string;
  name: string;
  /** Package runs; a class is in scope when ANY of them matches. */
  packages: string[][];
  suffixes: string[];
  /** Human-readable package description used in the message. */
  packageLabel: string;
  /** Shown after "must end with", already joined for display. */
  suffixLabel: string;
  configKey: 'controller' | 'service' | 'repository';
}): Rule {
  return {
    id: options.id,
    name: options.name,
    threshold: 0,
    severity: 'error',
    check: (file: string, adapter: unknown): Violation[] => {
      // Read the ACTIVE config per invocation; a module-load snapshot was #457.
      const severity: Severity = readSeverity(
        getActiveConfig().rules.arch,
        options.configKey,
        'error',
      );

      // A Java/Kotlin file whose source root we cannot read yields no segments,
      // so the package test below never matches and this rule silently reports
      // nothing -- which reads as "clean". Announce the skip instead.
      const skipped = unrecognisedLayoutFinding(file, options.id);
      if (skipped) return [skipped];

      const segments = extractPackageSegments(file);
      const inScope = options.packages.some((wanted) => containsRun(segments, wanted));
      // Out-of-scope files are the common case; bail before touching the adapter.
      if (!inScope) return [];

      return classNamesOf(adapter)
        .filter((cls) => !endsWithAny(cls.name, options.suffixes))
        .map((cls) => ({
          file,
          line: cls.line ?? 1,
          ruleId: options.id,
          message:
            `Class "${cls.name}" in ${options.packageLabel} must end with ` +
            `${options.suffixLabel} (found "${cls.name}")`,
          severity,
        }));
    },
  };
}

/** R10 — classes in `interfaces/rest` must be `*Controller`. */
export const controllerNamingRule: Rule = buildNamingRule({
  id: CONTROLLER_RULE_ID,
  name: 'Controller Naming Rule (R10)',
  packages: [CONTROLLER_PACKAGE],
  suffixes: ['Controller'],
  packageLabel: 'interfaces/rest',
  suffixLabel: '"Controller"',
  configKey: 'controller',
});

/** R11 — classes in `application/service` must be `*Service` or `*ServiceImpl`. */
export const serviceNamingRule: Rule = buildNamingRule({
  id: SERVICE_RULE_ID,
  name: 'Service Naming Rule (R11)',
  packages: [SERVICE_PACKAGE],
  // `ServiceImpl` is listed explicitly rather than implied by `Service`:
  // it documents that both forms are sanctioned, and a future reader cannot
  // mistake `Service` alone for the whole intent.
  suffixes: ['Service', 'ServiceImpl'],
  packageLabel: 'application/service',
  suffixLabel: '"Service" or "ServiceImpl"',
  configKey: 'service',
});

/** R12 — classes in `infrastructure/repository` or `.../gateway` must be persistence-named. */
export const repositoryNamingRule: Rule = buildNamingRule({
  id: REPOSITORY_RULE_ID,
  name: 'Repository Naming Rule (R12)',
  packages: REPOSITORY_PACKAGES,
  // `DAO` is uppercase because that is the documented form. `Dao` is NOT
  // accepted, and the case sensitivity is deliberate: see AC-694-05, where
  // `UserDao` must be reported. Lower-casing here would make the rule accept
  // the very name the standard rejects.
  suffixes: ['Mapper', 'DAO', 'Repository'],
  packageLabel: 'infrastructure/repository or infrastructure/gateway',
  suffixLabel: '"Mapper", "DAO" or "Repository"',
  configKey: 'repository',
});

/**
 * #697 ARCH-10 W03/W04/W05 — forbidden suffixes in the Application/Domain layers.
 *
 * Unlike R10-R12 (a class MUST end with a suffix), these rules forbid a suffix
 * in a package scope. All three are WARNING by default (AC-697-11): they record
 * but do not block, matching the source document's guidance level.
 */
const HANDLER_RULE_ID = 'arch.handler-suffix';
const MANAGER_RULE_ID = 'arch.manager-suffix';
const PROCESSOR_RULE_ID = 'arch.processor-suffix';
/** The two layers W03-W05 apply to. */
const APP_DOMAIN_PACKAGES = [['application'], ['domain']];

/**
 * Shared preamble for the #697 warning rules: read severity, emit the
 * unrecognised-layout diagnostic, and (optionally) check package scope.
 * Returns null when the rule should proceed (caller has severity + segments).
 * Factored out so the W03-W09 rules don't drift on this boilerplate (#697).
 */
function warningPreamble(
  file: string,
  ruleId: string,
  configKey: 'handler' | 'manager' | 'processor' | 'serviceMethodCount' | 'domainBusinessMethod' | 'valueObjectFinalFields' | 'enumNaming',
): { severity: Severity; skipped: Violation } | { severity: Severity; segments: string[] } {
  const severity: Severity = readSeverity(getActiveConfig().rules.arch, configKey, 'warning');
  const skipped = unrecognisedLayoutFinding(file, ruleId);
  if (skipped) return { severity, skipped };
  return { severity, segments: extractPackageSegments(file) };
}

/** The classes an adapter reports, or [] when it cannot. */
function classesOf(adapter: unknown): unknown[] {
  return (adapter as { extractClasses?: () => unknown[] }).extractClasses?.() ?? [];
}

function buildForbiddenSuffixRule(options: {
  id: string;
  name: string;
  suffix: string;
  configKey: 'handler' | 'manager' | 'processor';
}): Rule {
  return {
    id: options.id,
    name: options.name,
    threshold: 0,
    severity: 'warning',
    check: (file: string, adapter: unknown): Violation[] => {
      const pre = warningPreamble(file, options.id, options.configKey);
      if ('skipped' in pre) return [pre.skipped];
      if (!APP_DOMAIN_PACKAGES.some((wanted) => containsRun(pre.segments, wanted))) return [];
      return classNamesOf(adapter)
        .filter((cls) => cls.name.endsWith(options.suffix))
        .map((cls) => ({
          file,
          line: cls.line ?? 1,
          ruleId: options.id,
          message:
            `Class "${cls.name}" in application/domain must not end with ` +
            `"${options.suffix}" (ARCH-10 ${options.name})`,
          severity: pre.severity,
        }));
    },
  };
}

/** W03 — Application/Domain classes must not end with `Handler`. */
export const handlerSuffixRule: Rule = buildForbiddenSuffixRule({
  id: HANDLER_RULE_ID,
  name: 'Handler Suffix Rule (W03)',
  suffix: 'Handler',
  configKey: 'handler',
});

/** W04 — Application/Domain classes must not end with `Manager`. */
export const managerSuffixRule: Rule = buildForbiddenSuffixRule({
  id: MANAGER_RULE_ID,
  name: 'Manager Suffix Rule (W04)',
  suffix: 'Manager',
  configKey: 'manager',
});

/** W05 — Application/Domain classes must not end with `Processor`. */
export const processorSuffixRule: Rule = buildForbiddenSuffixRule({
  id: PROCESSOR_RULE_ID,
  name: 'Processor Suffix Rule (W05)',
  suffix: 'Processor',
  configKey: 'processor',
});

/**
 * #697 ARCH-10 W06 — Application Service method count ≤ 30.
 *
 * Distinct from clean-code.god-class (same 30 limit but ANY class, no package
 * scope): W06 applies ONLY to application/service, so a 31-method DTO elsewhere
 * is not W06's concern. WARNING by design (AC-697-11).
 */
const SERVICE_METHOD_COUNT_RULE_ID = 'arch.service-method-count';
const SERVICE_METHOD_LIMIT = 30;

export const serviceMethodCountRule: Rule = {
  id: SERVICE_METHOD_COUNT_RULE_ID,
  name: 'Application Service Method Count Rule (W06)',
  threshold: SERVICE_METHOD_LIMIT,
  severity: 'warning',
  check: (file: string, adapter: unknown): Violation[] => {
    const pre = warningPreamble(file, SERVICE_METHOD_COUNT_RULE_ID, 'serviceMethodCount');
    if ('skipped' in pre) return [pre.skipped];
    if (!containsRun(pre.segments, SERVICE_PACKAGE)) return [];
    return classesOf(adapter)
      .filter((cls) => {
        const c = cls as { methodCount?: number };
        return Number.isFinite(c.methodCount) && (c.methodCount as number) > SERVICE_METHOD_LIMIT;
      })
      .map((cls) => {
        const c = cls as { name?: string; line?: number; methodCount: number };
        return {
          file,
          line: c.line ?? 1,
          ruleId: SERVICE_METHOD_COUNT_RULE_ID,
          message: `Application Service "${c.name}" has ${c.methodCount} methods (> ${SERVICE_METHOD_LIMIT}, W06)`,
          severity: pre.severity,
        };
      });
  },
};

/**
 * #697 ARCH-10 W07 — a Domain Model entity must have at least one business
 * method (not a getter/setter/equals/hashCode/toString). Domain package only.
 * WARNING by design (AC-697-11).
 */
const DOMAIN_BUSINESS_METHOD_RULE_ID = 'arch.domain-business-method';
/** Methods that do not count as business behaviour. */
const NON_BUSINESS_METHODS = new Set(['equals', 'hashCode', 'toString']);

/** Whether a method name is a getter/setter or an Object method. */
function isBusinessMethod(name: string): boolean {
  if (NON_BUSINESS_METHODS.has(name)) return false;
  if (/^get[A-Z]/.test(name) || /^set[A-Z]/.test(name) || /^is[A-Z]/.test(name)) return false;
  return true;
}

export const domainBusinessMethodRule: Rule = {
  id: DOMAIN_BUSINESS_METHOD_RULE_ID,
  name: 'Domain Business Method Rule (W07)',
  threshold: 0,
  severity: 'warning',
  check: (file: string, adapter: unknown): Violation[] => {
    const pre = warningPreamble(file, DOMAIN_BUSINESS_METHOD_RULE_ID, 'domainBusinessMethod');
    if ('skipped' in pre) return [pre.skipped];
    if (!containsRun(pre.segments, ['domain'])) return [];
    return classesOf(adapter)
      .filter((cls) => {
        const c = cls as { methods?: string[] };
        // Missing methods => cannot judge => no finding (do not fabricate).
        return Array.isArray(c.methods) && !c.methods.some(isBusinessMethod);
      })
      .map((cls) => {
        const c = cls as { name?: string; line?: number };
        return {
          file,
          line: c.line ?? 1,
          ruleId: DOMAIN_BUSINESS_METHOD_RULE_ID,
          message: `Domain entity "${c.name}" has no business method (only getters/setters/Object methods, W07)`,
          severity: pre.severity,
        };
      });
  },
};

/**
 * #697 ARCH-10 W08/W09 — classes ending in `Value`/`VO` must have all fields
 * `final`. Source doc merges W-8~W-9 into one narrative but the appendix indexes
 * two rules; registered twice (same logic) per the issue. WARNING by design.
 */
const VALUE_OBJECT_FINAL_RULE_ID = 'arch.value-object-final-fields';
/** A field declaration inside a class body (not a method: no `(` before `;`). */
const FIELD_DECL = /(?<=[;{])\s*((?:(?:public|private|protected|static|final|transient|volatile)\s+)*)([\w<>[\],.]+)\s+(\w+)\s*(?:=[^;]*)?;/g;

/** Whether a `*Value`/`*VO` class has any non-final field in its code. */
function hasNonFinalField(code: string): boolean {
  FIELD_DECL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FIELD_DECL.exec(code)) !== null) {
    const modifiers = match[1] || '';
    // Skip static constants (static final already has final) and methods.
    if (!/\bfinal\b/.test(modifiers)) return true;
  }
  return false;
}

function isValueObjectWithNonFinalField(cls: unknown): boolean {
  const c = cls as { name?: string; code?: string };
  return typeof c.name === 'string' && /(Value|VO)$/.test(c.name)
    && typeof c.code === 'string' && hasNonFinalField(c.code);
}

export const valueObjectFinalFieldsRule: Rule = {
  id: VALUE_OBJECT_FINAL_RULE_ID,
  name: 'Value Object Final Fields Rule (W08/W09)',
  threshold: 0,
  severity: 'warning',
  check: (file: string, adapter: unknown): Violation[] => {
    const pre = warningPreamble(file, VALUE_OBJECT_FINAL_RULE_ID, 'valueObjectFinalFields');
    if ('skipped' in pre) return [pre.skipped];
    return classesOf(adapter)
      .filter(isValueObjectWithNonFinalField)
      .map((cls) => {
        const c = cls as { name?: string; line?: number };
        return {
          file,
          line: c.line ?? 1,
          ruleId: VALUE_OBJECT_FINAL_RULE_ID,
          message: `Value object "${c.name}" has a non-final field (W08/W09)`,
          severity: pre.severity,
        };
      });
  },
};

/**
 * #697 ARCH-10 W02 — an enum class must end with `Enum` OR live in an
 * `enum`/`enums` package. WARNING by design (AC-697-11). Reads the OPTIONAL
 * `extractEnums()` capability; an adapter without it yields no finding
 * (never fabricate an enum from a class name).
 */
const ENUM_NAMING_RULE_ID = 'arch.enum-naming';
const ENUM_PACKAGES = [['enum'], ['enums']];

function inEnumPackages(segments: string[]): boolean {
  return ENUM_PACKAGES.some((wanted) => containsRun(segments, wanted));
}

function isMisnamedEnum(e: { name?: string }): boolean {
  return typeof e.name === 'string' && !e.name.endsWith('Enum');
}

const enumNamingRule: Rule = {
  id: ENUM_NAMING_RULE_ID,
  name: 'Enum Naming Rule (W02)',
  threshold: 0,
  severity: 'warning',
  check: (file: string, adapter: unknown): Violation[] => {
    const pre = warningPreamble(file, ENUM_NAMING_RULE_ID, 'enumNaming');
    if ('skipped' in pre) return [pre.skipped];
    const extract = (adapter as { extractEnums?: () => Array<{ name?: string; line?: number }> }).extractEnums;
    if (typeof extract !== 'function') return [];
    if (inEnumPackages(pre.segments)) return [];
    return extract.call(adapter)
      .filter(isMisnamedEnum)
      .map((e) => ({
        file,
        line: e.line ?? 1,
        ruleId: ENUM_NAMING_RULE_ID,
        message: `Enum "${e.name}" must end with "Enum" or live in an enum/enums package (W02)`,
        severity: pre.severity,
      }));
  },
};

export const archNamingRules: Rule[] = [
  controllerNamingRule,
  serviceNamingRule,
  repositoryNamingRule,
  handlerSuffixRule,
  managerSuffixRule,
  processorSuffixRule,
  serviceMethodCountRule,
  domainBusinessMethodRule,
  valueObjectFinalFieldsRule,
  enumNamingRule,
];
