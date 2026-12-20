/**
 * @test REQ-695
 * @intent ARCH-08 R13/R22 — Domain 字段必须 private；领域实体禁止 public setter。
 *         ERROR 级别。从 class code 解析字段可见性与方法签名，无需改 adapter。
 * @covers AC-695-01, AC-695-02, AC-695-03, AC-695-04, AC-695-05, AC-695-06, AC-695-07, AC-695-09
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import { domainFieldVisibilityRule, domainPublicSetterRule, classFieldNames } from '../visibility';

function adapterWithClasses(classes: Array<{ name: string; code?: string; line?: number }>) {
  return { extractClasses: () => classes };
}
function violationsOf(rule: Rule, file: string, classes: Array<{ name: string; code?: string; line?: number }>): Violation[] {
  return rule.check(file, adapterWithClasses(classes) as never);
}
const DOMAIN = 'src/main/java/com/acme/domain/Order.java';

describe('R13 — Domain 字段必须 private', () => {
  it('AC-695-01: public String status -> 违规', () => {
    const v = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { public String status; }' }]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.domain-field-visibility');
    expect(v[0].severity).toBe('error');
  });
  it('AC-695-02: private final -> 通过', () => {
    const v = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { private final String status; }' }]);
    expect(v).toEqual([]);
  });
  it('AC-695-03: protected int count -> 违规', () => {
    const v = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { protected int count; }' }]);
    expect(v).toHaveLength(1);
  });
  it('AC-695-08: private static final Logger 放行', () => {
    const v = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { private static final Logger log; }' }]);
    expect(v).toEqual([]);
  });
  it('AC-695-09: 多字段同行 private int a, b -> 通过', () => {
    const v = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { private int a, b; }' }]);
    expect(v).toEqual([]);
  });
  it('AR-03/TC-02: 方法体内局部变量不得误报为字段', () => {
    const v = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { private String status; public void cancel(String r) { String msg = r; this.status = msg; } }' }]);
    expect(v).toEqual([]);
  });
  it('FC-02: 带初始化的 public 字段能识别', () => {
    const v = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { public String status = "new"; }' }]);
    expect(v).toHaveLength(1);
  });
  it('AR-05: @Id private 字段通过；@JsonProperty(...) public 字段告警', () => {
    const priv = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { @Id private Long id; }' }]);
    expect(priv).toEqual([]);
    const pub = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { @JsonProperty("x") public String status; }' }]);
    expect(pub).toHaveLength(1);
  });
  it('FC-03: 方法体闭合后的 public 字段不被跳过', () => {
    const v = violationsOf(domainFieldVisibilityRule, DOMAIN, [{ name: 'Order', code: 'class Order { private int x; void f() {} public int y; }' }]);
    expect(v).toHaveLength(1);
  });
  it('R13: 非 Domain 层不告警', () => {
    const v = violationsOf(domainFieldVisibilityRule, 'src/main/java/com/acme/application/service/Order.java', [{ name: 'Order', code: 'class Order { public String status; }' }]);
    expect(v).toEqual([]);
  });
});

describe('R22 — Domain 实体禁止 public setter', () => {
  it('AC-695-04: public void setStatus(String s) -> 违规', () => {
    const v = violationsOf(domainPublicSetterRule, DOMAIN, [{ name: 'Order', code: 'class Order { public void setStatus(String s) { this.status = s; } }' }]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.domain-public-setter');
    expect(v[0].severity).toBe('error');
  });
  it('AC-695-05: public void cancel(String reason) -> 通过（非 setter）', () => {
    const v = violationsOf(domainPublicSetterRule, DOMAIN, [{ name: 'Order', code: 'class Order { public void cancel(String reason) {} }' }]);
    expect(v).toEqual([]);
  });
  it('AC-695-06: private void setStatus(String s) -> 通过（非 public）', () => {
    const v = violationsOf(domainPublicSetterRule, DOMAIN, [{ name: 'Order', code: 'class Order { private void setStatus(String s) {} }' }]);
    expect(v).toEqual([]);
  });
  it('AC-695-07: getter public String getStatus() 不误报', () => {
    const v = violationsOf(domainPublicSetterRule, DOMAIN, [{ name: 'Order', code: 'class Order { public String getStatus() { return status; } }' }]);
    expect(v).toEqual([]);
  });
});

describe('visibility helper extraction edge cases (CCN paydown)', () => {
  it('classFieldNames collects only class-body field names, not method locals', () => {
    const code = `class Order {
      private String id;
      public int count = 0;
      public String first, second;
      void method() { int local = 1; return; }
    }`;
    expect(classFieldNames(code)).toEqual(['id', 'count', 'first', 'second']);
  });
  it('classFieldNames ignores annotations and method signatures', () => {
    const code = `class E {
      @JsonProperty("x") public String name;
      public void setX(String x) {}
      private static final int MAX = 3;
    }`;
    expect(classFieldNames(code)).toEqual(['name', 'MAX']);
  });
});
