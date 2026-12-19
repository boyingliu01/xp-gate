/**
 * @test REQ-697
 * @intent ARCH-10 W02 — 枚举类必须以 Enum 结尾，或位于 enum/enums 包。
 *         WARNING 级别（AC-697-11）。枚举从 adapter.extractEnums() 读取；
 *         无该能力的 adapter 不误报（对齐 §parse where possible）。
 * @covers AC-697-01, AC-697-02, AC-697-11
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import { archNamingRules } from '../naming';

const enumNamingRule = archNamingRules.find(r => r.id === 'arch.enum-naming') as Rule;

function adapterWithEnums(enums?: Array<{ name: string; line?: number }>) {
  const base = { extractClasses: () => [] };
  if (enums === undefined) return base;
  return { ...base, extractEnums: () => enums };
}
function violationsOf(rule: Rule, file: string, adapter: unknown): Violation[] {
  return rule.check(file, adapter as never);
}

describe('W02 — 枚举命名', () => {
  it('AC-697-01: StatusColor 枚举（非 Enum 后缀、非 enum 包）-> 告警', () => {
    const v = violationsOf(enumNamingRule, 'src/main/java/com/acme/domain/StatusColor.java', adapterWithEnums([{ name: 'StatusColor' }]));
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.enum-naming');
    expect(v[0].severity).toBe('warning');
  });

  it('AC-697-02: enums/Color.java 下的枚举 -> 通过', () => {
    const v = violationsOf(enumNamingRule, 'src/main/java/com/acme/enums/Color.java', adapterWithEnums([{ name: 'Color' }]));
    expect(v).toEqual([]);
  });

  it('W02: ColorEnum 后缀 -> 通过', () => {
    const v = violationsOf(enumNamingRule, 'src/main/java/com/acme/domain/ColorEnum.java', adapterWithEnums([{ name: 'ColorEnum' }]));
    expect(v).toEqual([]);
  });

  it('W02: enum 单数包也通过', () => {
    const v = violationsOf(enumNamingRule, 'src/main/java/com/acme/enum/Color.java', adapterWithEnums([{ name: 'Color' }]));
    expect(v).toEqual([]);
  });

  it('W02: 无 extractEnums 能力的 adapter 不误报', () => {
    const v = violationsOf(enumNamingRule, 'src/main/java/com/acme/domain/StatusColor.java', adapterWithEnums(undefined));
    expect(v).toEqual([]);
  });
});
