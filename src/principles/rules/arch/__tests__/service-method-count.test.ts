/**
 * @test REQ-697
 * @intent ARCH-10 W06 — application/service 包内类方法数 ≤ 30。与 god-class 不同，
 *         W06 只看 application/service 包，且仅 WARNING（AC-697-11 不阻塞）。
 * @covers AC-697-06, AC-697-07, AC-697-11
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import { serviceMethodCountRule } from '../naming';

function adapterWithClasses(classes: Array<{ name: string; methodCount?: number; line?: number }>) {
  return { extractClasses: () => classes };
}
function violationsOf(rule: Rule, file: string, classes: Array<{ name: string; methodCount?: number; line?: number }>): Violation[] {
  return rule.check(file, adapterWithClasses(classes) as never);
}

describe('W06 — application/service 类方法数 ≤ 30', () => {
  it('AC-697-06: BigService 31 个方法 -> 告警（warning）', () => {
    const v = violationsOf(serviceMethodCountRule, 'src/main/java/com/acme/application/service/BigService.java', [{ name: 'BigService', methodCount: 31 }]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.service-method-count');
    expect(v[0].severity).toBe('warning');
  });

  it('AC-697-07: DTO 31 个方法在 dto 包 -> 不告警（仅 application/service）', () => {
    const v = violationsOf(serviceMethodCountRule, 'src/main/java/com/acme/dto/BigDTO.java', [{ name: 'BigDTO', methodCount: 31 }]);
    expect(v).toEqual([]);
  });

  it('AC-697-06: 30 个方法 -> 通过（阈值边界）', () => {
    const v = violationsOf(serviceMethodCountRule, 'src/main/java/com/acme/application/service/Service.java', [{ name: 'Service', methodCount: 30 }]);
    expect(v).toEqual([]);
  });

  it('AC-697-06: 缺少 methodCount 的类不误报（不臆造数字）', () => {
    const v = violationsOf(serviceMethodCountRule, 'src/main/java/com/acme/application/service/X.java', [{ name: 'X' }]);
    expect(v).toEqual([]);
  });
});
