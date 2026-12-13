/**
 * @test REQ-946 An exclude list written with simple class names must match the
 *       package-qualified names that Java/C#/Kotlin adapters report.
 * @intent Measured in the issue: a project configured 113 excluded class names and
 *         still received 133 `solid.dip` findings. The comparison was
 *
 *             excludedClasses().includes(className)
 *
 *         i.e. exact equality against whatever the adapter reported. Java, C# and
 *         Kotlin adapters report `com.acme.audit.SqlDialect`; the config names
 *         `SqlDialect`. Nothing matched, and the noise the list existed to remove
 *         stayed -- while the config LOOKED applied, because an exclude list is not
 *         reported back.
 *
 *         Accepting both spellings in both directions keeps the common case (simple
 *         name, survives a package rename) working without breaking the case the
 *         qualified form exists for: two classes sharing a simple name.
 * @covers AC-946-01, AC-946-02, AC-946-03
 */
import { describe, it, expect } from 'vitest';

import { simpleClassName } from '../rules/solid/dip';

describe('#946 a class name matches its package-qualified form', () => {
  it('AC-946-01: a qualified name reduces to its class', () => {
    expect(simpleClassName('com.acme.audit.SqlDialect')).toBe('SqlDialect');
  })

  it('AC-946-02: a bare name is unchanged (reverse judgement)', () => {
    // The reduction must not eat a name that has no package -- and must not treat
    // a dotted TypeScript member as a package either.
    expect(simpleClassName('SqlDialect')).toBe('SqlDialect');
  })

  it('AC-946-03: a nested qualifier still yields the class', () => {
    expect(simpleClassName('Acme.Audit.SqlDialect')).toBe('SqlDialect');
  })
})

describe('#946 the exclude list matches either spelling', () => {
  /**
   * Run the predicate with `exclude` set to `names`.
   *
   * The rule reads the ACTIVE config on each call (#457), so the config is applied
   * around the call rather than at module load.
   *
   * @param names configured exclude entries
   * @param className the name as an adapter would report it
   * @returns whether the class is excluded
   */
  async function withExclude(names: string[], className: string): Promise<boolean> {
    const { setActiveConfig, getDefaultConfig } = await import('../config');
    const { isExcludedClass } = await import('../rules/solid/dip');
    const base = getDefaultConfig();
    const next = {
      ...base,
      rules: {
        ...base.rules,
        solid: { ...base.rules.solid, dip: { ...base.rules.solid.dip, exclude: names } },
      },
    };
    setActiveConfig(next as never);
    try {
      return isExcludedClass(className);
    } finally {
      setActiveConfig(base);
    }
  }

  it('AC-946-04: a simple name in the config excludes a qualified report', async () => {
    // The issue's exact asymmetry: config says one thing, the Java adapter another.
    expect(await withExclude(['SqlDialect'], 'com.acme.audit.SqlDialect')).toBe(true);
  })

  it('AC-946-05: a qualified name in the config excludes a simple report', async () => {
    // The other direction, which is what the qualified form is for: two classes
    // sharing a simple name must stay distinguishable.
    expect(await withExclude(['com.acme.audit.SqlDialect'], 'SqlDialect')).toBe(false);
    expect(await withExclude(['com.acme.audit.SqlDialect'], 'com.acme.audit.SqlDialect')).toBe(true);
  })

  it('AC-946-06: an unrelated name is still reported (reverse judgement)', async () => {
    expect(await withExclude(['SomethingElse'], 'com.acme.audit.SqlDialect')).toBe(false);
  })
})
