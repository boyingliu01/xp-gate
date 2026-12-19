/**
 * @test REQ-697
 * @intent ARCH-10 W07 — Domain Model 实体至少有一个业务方法（非 getter/setter/
 *         equals/hashCode/toString）。仅 domain 包，WARNING 级别。
 * @covers AC-697-08, AC-697-09, AC-697-11
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import { domainBusinessMethodRule } from '../naming';

function adapterWithClasses(classes: Array<{ name: string; methods?: string[]; line?: number }>) {
  return { extractClasses: () => classes };
}
function violationsOf(rule: Rule, file: string, classes: Array<{ name: string; methods?: string[]; line?: number }>): Violation[] {
  return rule.check(file, adapterWithClasses(classes) as never);
}
const DOMAIN = 'src/main/java/com/acme/domain/Order.java';

describe('W07 — Domain Model 实体至少一个业务方法', () => {
  it('AC-697-08: 只有 getter/setter 的实体 -> 告警', () => {
    const v = violationsOf(domainBusinessMethodRule, DOMAIN, [{ name: 'Order', methods: ['getStatus', 'setStatus', 'getId'] }]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.domain-business-method');
    expect(v[0].severity).toBe('warning');
  });

  it('AC-697-09: 含业务方法 cancel 的实体 -> 通过', () => {
    const v = violationsOf(domainBusinessMethodRule, DOMAIN, [{ name: 'Order', methods: ['getStatus', 'cancel'] }]);
    expect(v).toEqual([]);
  });

  it('W07: equals/hashCode/toString 不算业务方法', () => {
    const v = violationsOf(domainBusinessMethodRule, DOMAIN, [{ name: 'Order', methods: ['equals', 'hashCode', 'toString'] }]);
    expect(v).toHaveLength(1);
  });

  it('W07: 非 domain 包不告警', () => {
    const v = violationsOf(domainBusinessMethodRule, 'src/main/java/com/acme/application/service/Order.java', [{ name: 'Order', methods: ['getStatus'] }]);
    expect(v).toEqual([]);
  });

  it('W07: 缺少 methods 字段不误报（不臆造）', () => {
    const v = violationsOf(domainBusinessMethodRule, DOMAIN, [{ name: 'Order' }]);
    expect(v).toEqual([]);
  });
});
