/**
 * @test REQ-697
 * @intent ARCH-10 W03/W04/W05 — Application/Domain 层禁止 Handler/Manager/Processor
 *         后缀。这些是纯类名+包路径检查，不需要跑 Maven，因此能在 pre-commit 拦截。
 *         全部为 WARNING 级别（AC-11）：不阻塞提交，只记录。
 * @covers AC-697-03, AC-697-04, AC-697-05, AC-697-11
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import {
  handlerSuffixRule,
  managerSuffixRule,
  processorSuffixRule,
} from '../naming';

/** Minimal adapter surface the naming rules read: class names + positions. */
function adapterWithClasses(classes: Array<{ name: string; line?: number }>) {
  return { extractClasses: () => classes };
}

function violationsOf(rule: Rule, file: string, classes: Array<{ name: string; line?: number }>): Violation[] {
  return rule.check(file, adapterWithClasses(classes) as never);
}

describe('W03/W04/W05 — Application/Domain 层禁止 Handler/Manager/Processor 后缀', () => {
  it('AC-697-03: application/service/OrderHandler.java -> W03 告警', () => {
    const v = violationsOf(handlerSuffixRule, 'src/main/java/com/acme/application/service/OrderHandler.java', [{ name: 'OrderHandler' }]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.handler-suffix');
    expect(v[0].severity).toBe('warning');
  });

  it('AC-697-04: domain/OrderProcessor.java -> W05 告警', () => {
    const v = violationsOf(processorSuffixRule, 'src/main/java/com/acme/domain/OrderProcessor.java', [{ name: 'OrderProcessor' }]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.processor-suffix');
    expect(v[0].severity).toBe('warning');
  });

  it('AC-697-05: Utils 包下 OrderHandler.java -> 不告警（不在 App/Domain 层）', () => {
    const v = violationsOf(handlerSuffixRule, 'src/main/java/com/acme/utils/OrderHandler.java', [{ name: 'OrderHandler' }]);
    expect(v).toEqual([]);
  });

  it('AC-697-03: Manager 后缀在 Domain 层 -> W04 告警', () => {
    const v = violationsOf(managerSuffixRule, 'src/main/java/com/acme/domain/UserManager.java', [{ name: 'UserManager' }]);
    expect(v).toHaveLength(1);
    expect(v[0].ruleId).toBe('arch.manager-suffix');
  });

  it('AC-697-11: 合规类名不告警（Order、OrderService）', () => {
    expect(violationsOf(handlerSuffixRule, 'src/main/java/com/acme/application/service/OrderService.java', [{ name: 'OrderService' }])).toEqual([]);
    expect(violationsOf(managerSuffixRule, 'src/main/java/com/acme/domain/Order.java', [{ name: 'Order' }])).toEqual([]);
  });

  it('AC-697-03: 规则 ID 与 severity 稳定（供报告/例外引用）', () => {
    expect(handlerSuffixRule.id).toBe('arch.handler-suffix');
    expect(managerSuffixRule.id).toBe('arch.manager-suffix');
    expect(processorSuffixRule.id).toBe('arch.processor-suffix');
  });
});
