/**
 * @test REQ-698
 * @intent ARCH-11 R21 — Domain 实体至少有一个标识字段（id / uuid / *Id / key）。
 *         ERROR 级别。复用 visibility.ts 的 scope-aware 字段解析，避免误报方法局部变量。
 * @covers AC-698-01, AC-698-02, AC-698-03, AC-698-04, AC-698-05, AC-698-06
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import { domainIdentifierRule } from '../ddd';

function adapterWithClasses(classes: Array<{ name: string; code?: string; line?: number }>) {
  return { extractClasses: () => classes };
}
function violationsOf(rule: Rule, file: string, classes: Array<{ name: string; code?: string; line?: number }>): Violation[] {
  return rule.check(file, adapterWithClasses(classes) as never);
}
const MODEL = 'src/main/java/com/acme/domain/model/Order.java';

describe('R21 — Domain 实体必须有标识字段', () => {
  it('AC-698-01: 无任何标识字段 -> 违规', () => {
    const v = violationsOf(domainIdentifierRule, MODEL, [{ name: 'Order', code: 'class Order { private String status; }' }]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.domain-identifier');
    expect(v[0].severity).toBe('error');
  });
  it('AC-698-02: private Long id -> 通过', () => {
    const v = violationsOf(domainIdentifierRule, MODEL, [{ name: 'Order', code: 'class Order { private Long id; }' }]);
    expect(v).toEqual([]);
  });
  it('AC-698-03: private String orderId（*Id 后缀）-> 通过', () => {
    const v = violationsOf(domainIdentifierRule, MODEL, [{ name: 'Order', code: 'class Order { private String orderId; }' }]);
    expect(v).toEqual([]);
  });
  it('AC-698-04: private String key -> 通过', () => {
    const v = violationsOf(domainIdentifierRule, MODEL, [{ name: 'Order', code: 'class Order { private String key; }' }]);
    expect(v).toEqual([]);
  });
  it('AC-698-05: private UUID uuid -> 通过', () => {
    const v = violationsOf(domainIdentifierRule, MODEL, [{ name: 'Order', code: 'class Order { private UUID uuid; }' }]);
    expect(v).toEqual([]);
  });
  it('AC-698-06: 只有 getName() 无标识字段 -> 违规', () => {
    const v = violationsOf(domainIdentifierRule, MODEL, [{ name: 'Order', code: 'class Order { public String getName() { return name; } }' }]);
    expect(v).toHaveLength(1);
  });
  it('R21: 非 domain 层不告警', () => {
    const v = violationsOf(domainIdentifierRule, 'src/main/java/com/acme/application/service/Order.java', [{ name: 'Order', code: 'class Order { private String status; }' }]);
    expect(v).toEqual([]);
  });
  it('R21: 方法局部变量 id 不算标识字段（scope-aware）', () => {
    const v = violationsOf(domainIdentifierRule, MODEL, [{ name: 'Order', code: 'class Order { private String status; void f() { int id = 1; } }' }]);
    expect(v).toHaveLength(1);
  });
});
