import { Rule, Violation, Severity } from '../../types';
import { getActiveConfig } from '../../config';

// Value objects, not collaborators. Every entry here is a type that ordinary
// code CONSTRUCTS from data it already has, and that has no injectable
// alternative: you cannot pass in a Date/Map/RegExp factory any more usefully
// than you can pass in the number 1. Constructing one is not the inversion being
// bypassed, so reporting it teaches the wrong lesson (#676).
const DEFAULT_EXCLUDED_CLASSES = [
  'Date', 'Map', 'Set', 'Error', 'Array', 'Object', 'Promise',
  'RegExp', 'Number', 'String', 'Boolean', 'BigInt', 'Symbol', 'WeakMap', 'WeakSet',
  // #911: runtime-provided platform globals. `new URL(p)` is a VALUE the
  // platform hands you, not a collaborator with an alternative implementation --
  // the issue names these three as examples of the same false positive as the
  // error subclasses, and asking for them to be injected is meaningless.
  'URL', 'URLSearchParams', 'AbortController', 'AbortSignal', 'WebSocket',
  'TextEncoder', 'TextDecoder', 'Headers', 'Request', 'Response', 'FormData',
];

/**
 * Read the excluded list from the ACTIVE config on each call.
 *
 * A module-load snapshot was #457: a project's `.principlesrc` override was
 * parsed but never consulted.
 *
 * The config entry EXTENDS the built-in value-object list rather than replacing
 * it (#676). Replacing meant a project that added one name silently lost every
 * default exemption -- `.principlesrc` here lists 7 entries, so `new RegExp()`
 * was reported even though the default list would have excused it. A project
 * cannot reasonably be expected to restate the built-ins it never knew about.
 */
function excludedClasses(): (string | number)[] {
  const configured = getActiveConfig().rules['solid']['dip'].exclude ?? [];
  return [...new Set([...DEFAULT_EXCLUDED_CLASSES, ...configured])];
}

/**
 * Error-type suffixes, exempt regardless of where the subclass is declared.
 *
 * #911: the exclusion list matched names EXACTLY, so `Error` was exempt and
 * `DomainError` was not -- but domain code always throws a subclass, and the
 * suggestion ("prefer dependency injection") asks the author to inject an error
 * CONSTRUCTOR, which is not a thing any framework supports and no reviewer
 * wants. A same-file `extends Error` clause is the stronger signal and is
 * checked first; this is the fallback for a subclass declared in another file,
 * which this rule cannot see (it receives one class body at a time).
 *
 * The suffixes are conventional across Java, C#, Python, TypeScript and Kotlin,
 * which is what makes a name test acceptable where an AST test is unavailable.
 */
const ERROR_TYPE_SUFFIXES = ['Error', 'Exception', 'Fault'];

/** Suffixes that mark a class as an ASSEMBLER rather than a collaborator. */
const ASSEMBLER_SUFFIXES = ['Factory', 'Builder'];

/**
 * The part of a possibly package-qualified class name that a config would use.
 *
 * Adapters report what the AST holds. For Java, C# and Kotlin that is often the
 * fully qualified name (`com.acme.audit.SqlDialect`); for TypeScript it is the
 * bare identifier. A configuration file is written by a human and names the class,
 * not its package.
 *
 * Returns the input unchanged when it has no dots.
 *
 * @param name the class name as the adapter reported it
 * @returns the last dot-separated segment
 */
export function simpleClassName(name: string): string {
  const cut = name.lastIndexOf('.')
  return cut === -1 ? name : name.slice(cut + 1)
}

/**
 * Whether the configured exclude list names this class.
 *
 * #946: the comparison was `excludedClasses().includes(className)` -- exact
 * equality against the raw name. A project that excluded 113 classes still saw
 * 133 findings because its adapters report `com.acme.SqlDialect` while the config
 * names `SqlDialect`; nothing matched, and the noise the list was written to
 * remove stayed.
 *
 * Both spellings are accepted in both directions: the config may name the simple
 * class (the common case, and the only option that survives a package rename) or
 * the qualified one (for two classes sharing a simple name).
 *
 * @param className the name as reported by the adapter
 * @returns true when the class is excluded
 */
export function isExcludedClass(className: string): boolean {
  const excluded = excludedClasses()
  if (excluded.length === 0) return false
  if (excluded.includes(className)) return true
  const simple = simpleClassName(className)
  // Only worth a second lookup when the reported name was qualified.
  return simple !== className && excluded.includes(simple)
}

const shouldSkipInstantiation = (className: string, code: string): boolean => {
  const reasons = [
    isExcludedClass(className),
    ASSEMBLER_SUFFIXES.some((suffix) => className.endsWith(suffix)),
    isErrorType(className, code),
  ];
  return reasons.some(Boolean);
};

/**
 * Whether `new <className>` is constructing an error rather than a collaborator.
 *
 * Two signals, in order of strength:
 *   1. the class is declared in this same body as `extends Error` (or
 *      extends anything whose name ends in an error suffix);
 *   2. its name carries an error-type suffix.
 *
 * @param className the class being instantiated
 * @param code the body being inspected
 * @returns true when this is control flow, not a dependency
 */
function isErrorType(className: string, code: string): boolean {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declaresExtension = new RegExp(
    `\\bclass\\s+${escaped}\\s+extends\\s+[\\w.]*(?:Error|Exception|Fault)\\b`,
  ).test(code);
  if (declaresExtension) return true;
  return ERROR_TYPE_SUFFIXES.some((suffix) => className.endsWith(suffix));
}

/**
 * Composition-root markers (#627): a class whose JOB is to construct and wire
 * concrete implementations. `new` there is dependency injection working, not being
 * bypassed -- measured on a real 178-file Java repo, all 29 `solid.dip` warnings
 * landed on 9 such wiring points.
 *
 * Matched against the class body text rather than a parsed AST because the rule
 * consumes whatever each language adapter emits as "class code", and those shapes
 * differ. These markers are conventions with low ambiguity, which is what makes a
 * text test acceptable here.
 */
const COMPOSITION_ROOT_MARKERS: RegExp[] = [
  // Spring / Quarkus / Micronaut configuration and bean producers.
  /@Configuration\b/, /@Bean\b/, /@Provides\b/, /@Produces\b/, /@Factory\b/,
  // DI module definitions (Dagger / Guice / Spring Java Config).
  /@Module\b/, /extends\s+AbstractModule\b/, /implements\s+Module\b/,
  // Framework lifecycle entry points: the framework built the object, so wiring
  // belongs in these methods.
  /\bvoid\s+init\s*\(/, /\bvoid\s+initialize\s*\(/, /\bvoid\s+afterPropertiesSet\s*\(/,
  /\bvoid\s+onCreate\s*\(/,
];

/** A static factory method -- the class is an assembler by construction. */
const STATIC_FACTORY_METHOD = /\bstatic\s+[\w<>\[\],.?\s]+\s+\w+\s*\(/;

/**
 * True when this class body is a composition root.
 *
 * A class whose name ends in Factory is already handled by
 * shouldSkipInstantiation for its PRODUCT names; this covers the assEMBLER itself,
 * e.g. `PlanCollectorFactory.assemble()` which news eight collaborators.
 */
function isCompositionRoot(code: string, className?: string): boolean {
  if (className && /(?:Factory|Assembler|Module|Config|Configuration|Provider)$/.test(className)) {
    return true;
  }
  if (COMPOSITION_ROOT_MARKERS.some((marker) => marker.test(code))) return true;
  return STATIC_FACTORY_METHOD.test(code);
}

/** `new Foo(` -> `Foo`. */
function classNameFromNewMatch(match: string): string {
  return match.replace(/new\s+/, '').replace(/\s*\(/, '');
}

/**
 * Violations for one class body: each `new X(` that is not exempt.
 *
 * #626: every violation used to carry the CLASS DECLARATION line, because the
 * adapter only reports where the class starts and the match itself carried no
 * position. A 200-line class with one instantiation on line 187 therefore pointed
 * the developer at line 1 -- the message named the right file and the wrong place,
 * which is the least useful combination: it looks actionable and is not.
 *
 * The offset of each match within the class body is now added to the class's
 * starting line, so the reported line is the `new` expression itself. Multi-line
 * matches count their newlines, since a match may span `new Foo(\n  arg,\n)`.
 *
 * `classBodyStartLine` is the line the adapter says the class begins on; when the
 * adapter cannot say (0), the violation keeps 0 rather than inventing line 1 --
 * a placeholder 1 would look like a real location.
 */
function instantiationViolations(
  code: string, classBodyStartLine: number, file: string, severity: Severity,
): Violation[] {
  const violations: Violation[] = [];
  const newPattern = /new\s+(\w+)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = newPattern.exec(code)) !== null) {
    const className = classNameFromNewMatch(match[0]);
    if (shouldSkipInstantiation(className, code)) continue;
    // Offset -> line: count the newlines between the class start and this match.
    const linesIntoBody = (code.slice(0, match.index).match(/\n/g) || []).length;
    const line = classBodyStartLine > 0 ? classBodyStartLine + linesIntoBody : 0;
    violations.push({
      file,
      line,
      ruleId: 'solid.dip',
      severity,
      message: `Direct instantiation detected: new ${className}(). Prefer dependency injection for flexibility.`,
    });
  }
  return violations;
}

/** Rule severity from the active config, defaulting to warning. */
function configuredSeverity(): Severity {
  const settings = getActiveConfig().rules['solid']['dip'];
  return (settings.severity as Severity) ?? 'warning';
}

/**
 * Violations contributed by ONE extracted class.
 *
 * Split out of `dipRule.check` to keep that function inside the CCN ratchet: the
 * #627 composition-root test and the #626 line arithmetic each added a branch, and
 * the ratchet is there to force exactly this trade rather than a baseline refresh.
 */
/** A class as the adapter reports it. */
interface DipClass {
  code?: string;
  line?: number;
  name?: string;
}

function classViolations(
  clsAny: unknown, file: string, severity: Severity,
): Violation[] {
  const cls = clsAny as DipClass;
  if (!cls.code || isCompositionRoot(cls.code, cls.name)) return [];
  return instantiationViolations(cls.code, cls.line || 0, file, severity);
}


export const dipRule: Rule = {
  id: 'solid.dip',
  name: 'Dependency Inversion Principle Rule',
  threshold: 0,
  severity: 'warning',
  check: (file: string, adapter: import('../../types').Adapter): Violation[] => {
    const severity = configuredSeverity();
    return (adapter.extractClasses() || []).flatMap((clsAny) =>
      classViolations(clsAny, file, severity),
    );
  }
};
