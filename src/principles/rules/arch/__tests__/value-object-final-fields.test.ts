/**
 * @test REQ-697
 * @intent ARCH-10 W08/W09 — 以 Value/VO 结尾的类，所有字段必须 final。
 *         源文档正文合并叙述（W-8~W-9），附录索引计两条，按「同一逻辑两次注册」实现。
 *         WARNING 级别（AC-697-11）。字段从 class code 解析，无需改 adapter。
 * @covers AC-697-10, AC-697-11
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import { valueObjectFinalFieldsRule } from '../naming';

function adapterWithClasses(classes: Array<{ name: string; code?: string; line?: number }>) {
  return { extractClasses: () => classes };
}
function violationsOf(rule: Rule, file: string, classes: Array<{ name: string; code?: string; line?: number }>): Violation[] {
  return rule.check(file, adapterWithClasses(classes) as never);
}

describe('W08/W09 — Value/VO 类字段必须 final', () => {
  it('AC-697-10: MoneyValue 有非 final 字段 -> 告警', () => {
    const v = violationsOf(valueObjectFinalFieldsRule, 'src/main/java/com/acme/domain/MoneyValue.java', [
      { name: 'MoneyValue', code: 'class MoneyValue { private String amount; }' },
    ]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.value-object-final-fields');
    expect(v[0].severity).toBe('warning');
  });

  it('W08/W09: 所有字段 final -> 通过', () => {
    const v = violationsOf(valueObjectFinalFieldsRule, 'src/main/java/com/acme/domain/MoneyValue.java', [
      { name: 'MoneyValue', code: 'class MoneyValue { private final String amount; private final int scale; }' },
    ]);
    expect(v).toEqual([]);
  });

  it('W08/W09: VO 后缀同样适用', () => {
    const v = violationsOf(valueObjectFinalFieldsRule, 'src/main/java/com/acme/domain/UserVO.java', [
      { name: 'UserVO', code: 'class UserVO { public String name; }' },
    ]);
    expect(v).toHaveLength(1);
  });

  it('W08/W09: 非 Value/VO 类不告警', () => {
    const v = violationsOf(valueObjectFinalFieldsRule, 'src/main/java/com/acme/domain/Order.java', [
      { name: 'Order', code: 'class Order { private String status; }' },
    ]);
    expect(v).toEqual([]);
  });

  it('W08/W09: 缺少 code 不误报（不臆造）', () => {
    const v = violationsOf(valueObjectFinalFieldsRule, 'src/main/java/com/acme/domain/MoneyValue.java', [{ name: 'MoneyValue' }]);
    expect(v).toEqual([]);
  });

  it('W08/W09: 连续的 final 与非 final 字段都要检查（正则消费分号回归）', () => {
    const v = violationsOf(valueObjectFinalFieldsRule, 'src/main/java/com/acme/domain/MoneyValue.java', [
      { name: 'MoneyValue', code: 'class MoneyValue { final int a; int b; }' },
    ]);
    expect(v).toHaveLength(1); // the non-final second field must be caught
  });
});
