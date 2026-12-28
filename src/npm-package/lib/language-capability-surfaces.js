/**
 * Per-gate inspection helpers for the language-capability report.
 *
 * One function per gate surface, each returning the single row it produces.
 * Split out of a 264-line inspectLanguage() after Gate 4 measured it: the
 * original passed the report but failed clean-code.long-function (max 50
 * lines), and a report that cannot itself pass the gate it explains has no
 * standing to explain anything.
 *
 * Every helper takes (lang, exts, ctx) and returns one row. `ctx.read(rel)`
 * returns the file text or null, so "unreadable" is distinguishable from
 * "empty" -- an unreadable file is not evidence of wiring.
 */

/** The four functions pre-commit calls directly on a language adapter (#688). */
function inspectAdapterSurface(deps, lang, exts, ctx) {
  const adapterPath = `githooks/adapters/${lang}.sh`;
  if (ctx.root === null) return deps.row('adapter', lang, deps.STATE.UNKNOWN, 'githooks/ not found');
  const adapter = ctx.read(adapterPath);
  if (adapter === null) {
    return deps.row('adapter', lang, deps.STATE.NOT_IMPLEMENTED, `${adapterPath} missing`);
  }
  const required = ['run_static_analysis', 'run_lint', 'run_tests', 'run_coverage'];
  const missing = required.filter((fn) => !deps.definitionAndCall(adapter, fn).defined);
  return missing.length === 0
    ? deps.row('adapter', lang, deps.STATE.CHECKED, `${adapterPath}: 4/4 functions`)
    : deps.row('adapter', lang, deps.STATE.NOT_WIRED, `${adapterPath} lacks ${missing.join(', ')}`);
}

/** Gate 0: does detection emit this language? */
function inspectGate0(deps, lang, exts, ctx) {
  const src = ctx.read('githooks/gate-entries/gate-0-entry.sh');
  if (src === null) return deps.row('gate0-detect', lang, deps.STATE.UNKNOWN, 'gate-0-entry.sh unreadable');
  return deps.hasLanguageKey(src, lang)
    ? deps.row('gate0-detect', lang, deps.STATE.CHECKED, `_detect_ext_lang emits ${lang}`)
    : deps.row('gate0-detect', lang, deps.STATE.NOT_WIRED, `no _detect_ext_lang arm adds ${lang}`);
}

/**
 * Gate 1: the CHANGED-FILE SHORT-CIRCUIT is the decisive list. A language
 * missing from this alternation makes Gate 1 stand down before it looks at any
 * adapter, which is the exact #798 shape.
 */
function inspectGate1(deps, lang, exts, ctx) {
  const src = ctx.read('githooks/gate-entries/gate-1-entry.sh');
  if (src === null) return deps.row('gate-1', lang, deps.STATE.UNKNOWN, 'gate-1-entry.sh unreadable');
  // Read the `any_changed_files_match "\.(...)$"` call specifically: the file
  // contains several longer alternations (shell shebang handling) that would
  // match the token by accident.
  const scLine = src.split('\n').find((l) => l.includes('any_changed_files_match "\\\.(')) || '';
  const wired = deps.anyAlternationHas(scLine, exts);
  return deps.row(
    'gate-1',
    lang,
    wired ? deps.STATE.CHECKED : deps.STATE.NOT_WIRED,
    wired
      ? 'present in the changed-file short-circuit'
      : 'ABSENT from the changed-file short-circuit: Gate 1 stands down before the adapter runs',
  );
}

/** Gate 2: duplicate code (scenario handler in gate-runner.js). */
function inspectGate2(deps, lang, exts, ctx) {
  // Derive per-language coverage from the extension list the scenario gate-2
  // handler actually filters by (JSCPD_SCAN_EXTENSIONS in gate-runner.js), not
  // from a blanket CHECKED for every language (AR-03/TC-02/SC-02).
  const runner = ctx.read('src/npm-package/lib/gate-runner.js');
  if (runner === null) return deps.row('gate-2', lang, deps.STATE.UNKNOWN, 'src/npm-package/lib/gate-runner.js unreadable');
  const block = runner.match(/const JSCPD_SCAN_EXTENSIONS = \[([\s\S]*?)\];/);
  if (!block) {
    return deps.row('gate-2', lang, deps.STATE.NOT_IMPLEMENTED, 'gate-2 handler has no JSCPD_SCAN_EXTENSIONS list');
  }
  const supported = new Set([...block[1].matchAll(/'([a-z0-9]+)'|"([a-z0-9]+)"/g)].map((m) => m[1] || m[2]));
  const wired = exts.some((e) => supported.has(e));
  // The gate-2 handler exists, so an unsupported extension is NOT_WIRED (like
  // gates 3/4), never NOT_IMPLEMENTED (walkthrough TC-01).
  return wired
    ? deps.row('gate-2', lang, deps.STATE.CHECKED, `gate-2 jscpd handler scans ${lang} extensions`)
    : deps.row('gate-2', lang, deps.STATE.NOT_WIRED, `gate-2 jscpd handler does not scan ${lang} extensions`);
}

/**
 * Gate 3: the lizard population. The extension must appear in the gate at all;
 * whether the CURRENT repo’s baseline also declares it depends on whether that
 * repo HAS the language, so that second fact is reported as evidence, not folded
 * into the state -- it would otherwise make every language absent from this
 * repo report NOT WIRED, which is a fact about the repo, not about the wiring.
 */
/**
 * Read a gate family's extension set from the ONE place that defines it.
 *
 * The TS gate modules (src/gates/) do not carry literal extension lists: they
 * read `LIZARD_EXTENSIONS` in `src/gates/common.ts` for gate 3 and the
 * principles analyzer's extension handling for gate 4. Scanning only the gate
 * scripts therefore saw no `cs` anywhere and reported csharp's Gate 3 and Gate 4
 * as NOT WIRED -- permanently, for a language whose `.cs` the filter really does
 * accept (verified by feeding `A.cs` through the real regex).
 *
 * A reader that looks in the wrong file reports "not wired" for wired code,
 * which is the false-alarm direction that gets a check switched off.
 *
 * @param {object} ctx reader with `read(rel)`
 * @param {'ccn'|'principles'} family
 * @returns {string[]} alternation bodies from the classifier, empty when absent
 */
/** Collect `NAME=value` assignments from the classifier shell file. */
function classifierVariables(src) {
  const vars = new Map();
  for (const line of src.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?(XP_GATE_[A-Z0-9_]+)=(['"])(.*?)\2\s*$/);
    if (m) vars.set(m[1], m[3]);
  }
  return vars;
}

/** Expand `${VAR}` / `$VAR` references against collected shell variables. */
function expandClassifierValue(value, vars, depth = 0) {
  if (depth > 10) return value;
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced, bare) => {
      const name = braced || bare;
      if (!vars.has(name)) return match;
      return expandClassifierValue(vars.get(name), vars, depth + 1);
    },
  );
}

function classifierExtensionAlternations(ctx, family) {
  const src = ctx.read('githooks/lib/file-classifier.sh');
  if (src === null) return [];
  const varName = family === 'ccn' ? 'XP_GATE_CCN_EXTS' : 'XP_GATE_PRINCIPLES_EXTS';
  const vars = classifierVariables(src);
  const out = [];
  for (const line of src.split('\n')) {
    if (!line.includes(`${varName}=`)) continue;
    const m = line.match(new RegExp(`${varName}=(['"])(.*?)\\1`));
    if (m) out.push(expandClassifierValue(m[2], vars));
  }
  return out;
}

/** Does any alternation -- literal in the gate, or declared in the classifier -- name `ext`? */
function wiredInGate(deps, gateText, exts, ctx, family) {
  if (deps.anyAlternationHas(gateText, exts)) return true;
  return exts.some((ext) =>
    classifierExtensionAlternations(ctx, family).some((alt) => deps.hasExtensionToken(alt, ext)));
}

/**
 * Turn a TS extension list/regex into the shell-style `\.( … )$` shape the
 * shared alternation matcher understands: `LIZARD_EXTENSIONS = /\.(ts|php)$/`
 * already matches, while `['ts', 'php']` becomes `\.(ts|php)$`.
 */
function tsRegexText(text) {
  if (/\\\.\([^)]*\)/.test(text)) return text;
  const m = text.match(/=\s*\[([\s\S]*?)\]/);
  if (!m) return text;
  const exts = [...m[1].matchAll(/'([A-Za-z0-9]+)'|"([A-Za-z0-9]+)"/g)]
    .map((row) => row[1] || row[2])
    .filter(Boolean);
  return exts.length ? `\\.(${exts.join('|')})$` : text;
}

function inspectGate3(deps, lang, exts, ctx) {
  const common = ctx.read('src/gates/common.ts');
  if (common === null) {
    return deps.row('gate-3', lang, deps.STATE.UNKNOWN, 'src/gates/common.ts unreadable');
  }
  // The TS gate-3 handler filters through common.ts's LIZARD_EXTENSIONS. Derive
  // the answer SOLELY from that file: ORing the shell classifier would report
  // CHECKED for an extension LIZARD_EXTENSIONS excludes (walkthrough TC-03).
  const wired = deps.anyAlternationHas(tsRegexText(common), exts);
  if (!wired) {
    return deps.row(
      'gate-3',
      lang,
      deps.STATE.NOT_WIRED,
      'lizard population EXCLUDES the extension',
    );
  }
  let note = '';
  const baseline = ctx.read('.ccn-baseline.json');
  if (baseline !== null) {
    try {
      const declared = JSON.parse(baseline)?.population?.extensions || [];
      if (!exts.some((e) => declared.includes(`.${e}`))) {
        note =
          ' (no baseline entry in THIS repo: the population is derived from the files that exist, so nothing here is scored until such code is added)';
      }
    } catch {
      note = ' (.ccn-baseline.json is not valid JSON)';
    }
  }
  return deps.row('gate-3', lang, deps.STATE.CHECKED, `lizard population includes the extension${note}`);
}

/**
 * Gate 4: BOTH the filter and the analyzer map. Accepting a file in the filter
 * and dropping it in the map is the #717 defect: the gate reports a clean run
 * over code it never opened.
 */
function inspectGate4(deps, lang, exts, ctx) {
  const analyzer = ctx.read('src/principles/analyzer.ts');
  if (analyzer === null) {
    return deps.row('gate-4', lang, deps.STATE.UNKNOWN, 'src/principles/analyzer.ts unreadable');
  }
  // The scenario gate-4 handler filters the change set with SOURCE_FILE_EXTENSIONS
  // in gate-runner.js; derive the filter side from that ACTUAL list, not from a
  // shell-side classifier the TS path never reads (AR-03).
  const runner = ctx.read('src/npm-package/lib/gate-runner.js');
  if (runner === null) {
    return deps.row('gate-4', lang, deps.STATE.UNKNOWN, 'src/npm-package/lib/gate-runner.js unreadable');
  }
  const block = runner.match(/const SOURCE_FILE_EXTENSIONS = \[([\s\S]*?)\];/);
  if (!block) {
    return deps.row('gate-4', lang, deps.STATE.UNKNOWN, 'gate-runner.js has no SOURCE_FILE_EXTENSIONS list');
  }
  const supported = new Set([...block[1].matchAll(/'([a-z0-9]+)'|"([a-z0-9]+)"/g)].map((m) => m[1] || m[2]));
  const inFilter = exts.some((e) => supported.has(e));
  const inMap = exts.some((e) => analyzer.includes(`'.${e}':`));
  if (inFilter && inMap) {
    return deps.row('gate-4', lang, deps.STATE.CHECKED, 'filter + analyzer.ts adapterMap both present');
  }
  if (inFilter && !inMap) {
    return deps.row(
      'gate-4',
      lang,
      deps.STATE.NOT_WIRED,
      'FILTER ACCEPTS IT, analyzer.ts adapterMap has no entry -> file accepted then dropped (#717)',
    );
  }
  if (!inFilter && inMap) {
    return deps.row(
      'gate-4',
      lang,
      deps.STATE.NOT_WIRED,
      'adapterMap has an entry but the filter rejects the extension: the adapter is unreachable',
    );
  }
  return deps.row('gate-4', lang, deps.STATE.NOT_WIRED, 'extension absent from gate-runner SOURCE_FILE_EXTENSIONS');
}

/** Gate 5: test/coverage entry. An absent extension takes the #763 skip. */
function inspectGate5(deps, lang, exts, ctx) {
  const src = ctx.read('githooks/gate-entries/gate-5-entry.sh');
  if (src === null) return deps.row('gate-5', lang, deps.STATE.UNKNOWN, 'gate-5-entry.sh unreadable');
  const ceLine = src.split('\n').find((l) => l.includes('CODE_EXTENSIONS=')) || '';
  const wired = deps.anyAlternationHas(ceLine, exts);
  return wired
    ? deps.row('gate-5', lang, deps.STATE.CHECKED, 'CODE_EXTENSIONS includes the extension')
    : deps.row(
        'gate-5',
        lang,
        deps.STATE.NOT_WIRED,
        'ABSENT from CODE_EXTENSIONS: a commit touching only this language takes the "no code files changed" skip (#763)',
      );
}

/** Gate 6: architecture detector arm. */
function inspectGate6(deps, lang, exts, ctx) {
  // Gate 6 runs on the scenario path via src/npm-package/lib/arch.js. A language
  // is covered when arch.js's extension map names one of its extensions (or the
  // language name itself). Derive from that file, not a fabricated gate text (AR-04).
  const arch = ctx.read('src/npm-package/lib/arch.js');
  if (arch === null) return deps.row('gate-6', lang, deps.STATE.UNKNOWN, 'src/npm-package/lib/arch.js unreadable');
  const wired = deps.hasLanguageKey(arch, lang) || exts.some((e) => arch.includes(`'.${e}'`));
  return wired
    ? deps.row('gate-6', lang, deps.STATE.CHECKED, `arch.js language map covers ${lang}`)
    : deps.row('gate-6', lang, deps.STATE.NOT_IMPLEMENTED, `arch.js language map has no ${lang} extension`);
}

/**
 * Gate 9: build integrity arm.
 *
 * Only TypeScript and Java have a real half. Every OTHER language appears in a
 * `case` whose whole purpose is to MARK ITSELF AS MISSING: it sets
 * `_g9_rx` so the gate can report `<lang>:no_build_integrity_half` when the
 * change set touches that language. The word "csharp" therefore occurs in
 * `gate-9-entry.sh` while no build step for C# exists.
 *
 * A key-presence test cannot tell those apart, and read the marker as an
 * implementation -- exactly the mistake that makes a declared gap look closed.
 * The arm is recognised by the two languages that actually run something, and a
 * language whose only mention is inside the missing-half report is NOT IMPLEMENTED.
 */
function inspectGate9(deps, lang, exts, ctx) {
  const src = ctx.read('githooks/gate-entries/gate-9-entry.sh');
  if (src === null) return deps.row('gate-9', lang, deps.STATE.UNKNOWN, 'gate-9-entry.sh unreadable');

  // A language has a build half only when the script has a `case` arm that
  // actually DOES something for it. The MISSING-HALF reporter also carries the
  // language name (`csharp)  _g9_rx='\.cs$'`), whose entire job is to record
  // "<lang>:no_build_integrity_half" — counting that as an implementation is how
  // a declared gap reads as closed. So the arm must be a real statement line,
  // not the `_g9_rx` selector.
  const armRe = new RegExp(`^\\s*${lang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)\\s*(.+)$`, 'm');
  const arm = src.match(armRe);
  const isRealArm = Boolean(arm) && !/^_g9_rx\s*=/.test(arm[1].trim());
  if (isRealArm) {
    return deps.row('gate-9', lang, deps.STATE.CHECKED, `"${lang})" arm present`);
  }
  return deps.row('gate-9', lang, deps.STATE.NOT_IMPLEMENTED, 'no build arm: this language is SKIPped with no verdict');
}

/**
 * Gate 10: SAST ruleset. The measured question is whether ANY loaded ruleset
 * can analyse the language, which is why the baseline list is consulted rather
 * than the mere presence of a `p/` directory.
 */
function inspectGate10(deps, lang, exts, ctx) {
  const hasRuleset = ctx.root !== null && ctx.read(`sast/rulesets/p/${lang}`) !== null;
  if (hasRuleset) return deps.row('gate-10', lang, deps.STATE.CHECKED, `dedicated p/${lang} ruleset`);
  if (deps.SAST_BASELINE_LANGUAGES.has(lang)) {
    return deps.row('gate-10', lang, deps.STATE.CHECKED, 'covered by the p/security-audit baseline ruleset');
  }
  return deps.row(
    'gate-10',
    lang,
    deps.STATE.UNKNOWN,
    `no p/${lang} ruleset and the language is NOT in the p/security-audit baseline as measured: verify whether any loaded ruleset can analyse it before claiming coverage`,
  );
}

/** Gate 13: compiler strictness -- DEFINED (adapter) AND INVOKED (entry). */
function inspectGate13(deps, lang, exts, ctx) {
  const strictness = ctx.read('githooks/gate-13-compiler-strictness.sh');
  const entry13 = ctx.read('githooks/gate-entries/gate-13-entry.sh');
  if (strictness === null || entry13 === null) {
    return deps.row('gate-13', lang, deps.STATE.UNKNOWN, 'gate-13 files unreadable');
  }
  const fnName = `gate13_run_${lang}_analysis`;
  const { defined } = deps.definitionAndCall(strictness, fnName);
  const { called } = deps.definitionAndCall(entry13, fnName);
  if (!defined) {
    return deps.row('gate-13', lang, deps.STATE.NOT_IMPLEMENTED, `${fnName}() not defined`);
  }
  if (!called) {
    return deps.row(
      'gate-13',
      lang,
      deps.STATE.NOT_WIRED,
      `${fnName}() DEFINED BUT NEVER CALLED - the exact C# defect (#717 section 8)`,
    );
  }
  return deps.row('gate-13', lang, deps.STATE.CHECKED, `${fnName}() defined and invoked`);
}

/** CLI registry: LANGUAGE_REGISTRY key. */
/** Where LANGUAGE_REGISTRY actually lives. It used to be inline in language-tools.js. */
const REGISTRY_SOURCE = 'src/npm-package/lib/language-registry.js';

function inspectRegistry(deps, lang, exts, ctx) {
  const langTools = ctx.read(REGISTRY_SOURCE);
  if (langTools === null) {
    return deps.row('cli-registry', lang, deps.STATE.UNKNOWN, `${REGISTRY_SOURCE} unreadable`);
  }
  // [#731] The original pattern was `^\s{2}${lang}:\s*\{` with the `m` flag,
  // and it NEVER matched: under `m`, `\s` matches the newline that `^` just
  // anchored to, so `^\s{2}` demanded a blank line followed by another whitespace
  // run. Measured: `new RegExp('^\\s{2}csharp:\\s*\\{','m').test(src)` was false
  // against a file whose line 306 is literally `  csharp: {`. Every language was
  // therefore reported NOT WIRED here, including ones whose entry exists --
  // a false accusation that hid the real gaps by making them all look alike.
  // `[ \t]{2}` is what the pattern meant: two spaces of indentation.
  const registered = new RegExp(`^[ \\t]{2}${lang}:[ \\t]*\\{`, 'm').test(langTools);
  return deps.row(
    'cli-registry',
    lang,
    registered ? deps.STATE.CHECKED : deps.STATE.NOT_WIRED,
    registered
      ? 'LANGUAGE_REGISTRY entry present'
      : 'ABSENT from LANGUAGE_REGISTRY: detect-languages omits it, and the hook trusts that config without an extension fallback (#730)',
  );
}

/**
 * CI detection. `.github/workflows/` keeps a private copy of the detection
 * chain, so a language present locally can still be invisible to CI -- the
 * duplication is the reason this surface is checked separately.
 */
function inspectCiDetection(deps, lang, exts, ctx) {
  const src = ctx.read('.github/workflows/quality-gates.yml');
  if (src === null) {
    return deps.row('ci-detect', lang, deps.STATE.UNKNOWN, 'quality-gates.yml unreadable');
  }
  return deps.hasLanguageKey(src, lang)
    ? deps.row('ci-detect', lang, deps.STATE.CHECKED, 'CI detection chain names the language')
    : deps.row('ci-detect', lang, deps.STATE.NOT_WIRED, 'CI keeps a private copy of the chain and omits it');
}

/** The ordered surface list, one entry per checkable surface. */
const SURFACE_CHECKS = [
  ['adapter', inspectAdapterSurface],
  ['gate0-detect', inspectGate0],
  ['gate-1', inspectGate1],
  ['gate-2', inspectGate2],
  ['gate-3', inspectGate3],
  ['gate-4', inspectGate4],
  ['gate-5', inspectGate5],
  ['gate-6', inspectGate6],
  ['gate-9', inspectGate9],
  ['gate-10', inspectGate10],
  ['gate-13', inspectGate13],
  ['cli-registry', inspectRegistry],
  ['ci-detect', inspectCiDetection],
];

/**
 * Inspect every surface for one language.
 *
 * @param {string} lang
 * @param {{root: string|null, read: (rel: string) => string|null}} ctx
 * @returns {Array<{surface: string, language: string, state: string, evidence: string}>}
 */
function inspectLanguage(deps, lang, ctx) {
  const spec = deps.LANGUAGES ? deps.LANGUAGES[lang] : null;
  const exts = spec ? spec.extensions : [lang];
  return SURFACE_CHECKS.map(([, check]) => check(deps, lang, exts, ctx));
}


module.exports = {
  inspectLanguage,
  SURFACE_CHECKS,
};
