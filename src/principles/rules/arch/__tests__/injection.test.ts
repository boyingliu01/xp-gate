/**
 * @test REQ-696
 * @intent ARCH-09 R09/R18 — 禁止字段注入（@Autowired 字段 / @Value 字段）。
 *         R09: Application/Infrastructure 层；R18: Domain 层。ERROR 级别。
 *         构造器注入合法；注解跨行书写能识别。从 class code 解析，无需改 adapter。
 * @covers AC-696-01, AC-696-03, AC-696-04, AC-696-06
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import { autowiredFieldRule, domainInjectionRule } from '../injection';

function adapterWithClasses(classes: Array<{ name: string; code?: string; line?: number }>) {
  return { extractClasses: () => classes };
}
function violationsOf(rule: Rule, file: string, classes: Array<{ name: string; code?: string; line?: number }>): Violation[] {
  return rule.check(file, adapterWithClasses(classes) as never);
}

describe('R09 — Application/Infrastructure 禁止 @Autowired 字段注入', () => {
  it('AC-696-01: @Autowired private UserService -> 违规', () => {
    const v = violationsOf(autowiredFieldRule, 'src/main/java/com/acme/application/service/OrderService.java', [
      { name: 'OrderService', code: 'class OrderService { @Autowired private UserService userService; }' },
    ]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.autowired-field');
    expect(v[0].severity).toBe('error');
  });

  it('AC-696-02: final 字段 + 构造器注入 -> 通过', () => {
    const v = violationsOf(autowiredFieldRule, 'src/main/java/com/acme/application/service/OrderService.java', [
      { name: 'OrderService', code: 'class OrderService { private final UserService userService; public OrderService(UserService s){ userService=s; } }' },
    ]);
    expect(v).toEqual([]);
  });

  it('AC-696-06: 注解跨行书写能识别', () => {
    const v = violationsOf(autowiredFieldRule, 'src/main/java/com/acme/application/service/OrderService.java', [
      { name: 'OrderService', code: 'class OrderService { @Autowired\nprivate UserService userService; }' },
    ]);
    expect(v).toHaveLength(1);
  });

  it('R09: 非 App/Infrastructure 层不告警', () => {
    const v = violationsOf(autowiredFieldRule, 'src/main/java/com/acme/domain/Order.java', [
      { name: 'Order', code: 'class Order { @Autowired private UserService s; }' },
    ]);
    expect(v).toEqual([]);
  });
});

describe('R18 — Domain 层禁止 @Autowired/@Value', () => {
  it('AC-696-03: Domain @Value 字段 -> 违规', () => {
    const v = violationsOf(domainInjectionRule, 'src/main/java/com/acme/domain/Order.java', [
      { name: 'Order', code: 'class Order { @Value("${x}") private String x; }' },
    ]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.domain-injection');
  });

  it('AC-696-04: Domain @Autowired 字段 -> 违规', () => {
    const v = violationsOf(domainInjectionRule, 'src/main/java/com/acme/domain/Order.java', [
      { name: 'Order', code: 'class Order { @Autowired private Service s; }' },
    ]);
    expect(v).toHaveLength(1);
  });

  it('R18: 非 Domain 层不告警', () => {
    const v = violationsOf(domainInjectionRule, 'src/main/java/com/acme/application/service/OrderService.java', [
      { name: 'OrderService', code: 'class OrderService { @Value("${x}") private String x; }' },
    ]);
    expect(v).toEqual([]);
  });

  it('R09: 重复调用同一规则不因 /g lastIndex 交替漏报', () => {
    const file = 'src/main/java/com/acme/application/service/OrderService.java';
    const classes = [{ name: 'S', code: 'class S { @Autowired private Service s; }' }];
    // First call returns true and leaves lastIndex set; second must still catch it.
    expect(violationsOf(autowiredFieldRule, file, classes)).toHaveLength(1);
    expect(violationsOf(autowiredFieldRule, file, classes)).toHaveLength(1);
    expect(violationsOf(autowiredFieldRule, file, classes)).toHaveLength(1);
  });
});
