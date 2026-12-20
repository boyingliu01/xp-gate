/**
 * @test REQ-727
 * @intent Java 命名规则 R10/R11/R12 —— 按包路径约束类名后缀。
 *         ArchUnit 33 条里这三条是纯 AST 模式匹配，不需要跑 Maven，
 *         因此能在 pre-commit 拦住，比 ArchUnit 快一个数量级。
 * @covers AC-727-01 AC-727-02 AC-727-03 AC-727-04 AC-727-05 AC-727-06 AC-727-07 AC-727-08
 */
import { describe, it, expect } from 'vitest';
import { Rule, Violation } from '../../../types';
import {
  controllerNamingRule,
  serviceNamingRule,
  repositoryNamingRule,
  valueObjectFinalFieldsRule,
  archNamingRules,
} from '../naming';
import { extractPackageSegments } from '../shared';

/** Minimal adapter surface the naming rules read: class names + positions. */
function adapterWithClasses(classes: Array<{ name: string; line?: number }>) {
  return { extractClasses: () => classes };
}

/** Call a rule and return only its violations, so each test reads as one assertion. */
function violationsOf(
  rule: Rule,
  file: string,
  classes: Array<{ name: string; line?: number }>,
): Violation[] {
  return rule.check(file, adapterWithClasses(classes) as never);
}

describe('R10 — interfaces/rest 下的类必须以 Controller 结尾', () => {
  it('AC-727-01: UserAPI 在 interfaces/rest 下 -> 违规', () => {
    const v = violationsOf(
      controllerNamingRule,
      'src/main/java/com/acme/interfaces/rest/UserAPI.java',
      [{ name: 'UserAPI' }],
    );
    expect(v).toHaveLength(1);
    expect((v[0] as { ruleId: string }).ruleId).toBe('arch.controller');
  });

  it('AC-727-02: UserController 在 interfaces/rest 下 -> 通过', () => {
    const v = violationsOf(
      controllerNamingRule,
      'src/main/java/com/acme/interfaces/rest/UserController.java',
      [{ name: 'UserController' }],
    );
    expect(v).toEqual([]);
  });
});

describe('R11 — application/service 下的类必须以 Service 或 ServiceImpl 结尾', () => {
  it('AC-727-03: OrderManager 在 application/service 下 -> 违规', () => {
    const v = violationsOf(
      serviceNamingRule,
      'src/main/java/com/acme/application/service/OrderManager.java',
      [{ name: 'OrderManager' }],
    );
    expect(v).toHaveLength(1);
    expect((v[0] as { ruleId: string }).ruleId).toBe('arch.service');
  });

  it('AC-727-04: OrderServiceImpl 在 application/service 下 -> 通过', () => {
    const v = violationsOf(
      serviceNamingRule,
      'src/main/java/com/acme/application/service/OrderServiceImpl.java',
      [{ name: 'OrderServiceImpl' }],
    );
    expect(v).toEqual([]);
  });
});

describe('R12 — infrastructure/repository 与 gateway 下的类必须以 Mapper/DAO/Repository 结尾', () => {
  // The suffix whitelist is case-SENSITIVE on purpose: `DAO` is the documented
  // form, so `UserDao` must be reported. Lower-casing before comparison would
  // silently accept it and the rule would stop enforcing the standard.
  it('AC-727-05: UserDao 在 infrastructure/repository 下 -> 违规（DAO 大写才算）', () => {
    const v = violationsOf(
      repositoryNamingRule,
      'src/main/java/com/acme/infrastructure/repository/UserDao.java',
      [{ name: 'UserDao' }],
    );
    expect(v).toHaveLength(1);
    expect((v[0] as { ruleId: string }).ruleId).toBe('arch.repository');
  });

  it('AC-727-06: UserMapper 在 infrastructure/repository 下 -> 通过', () => {
    const v = violationsOf(
      repositoryNamingRule,
      'src/main/java/com/acme/infrastructure/repository/UserMapper.java',
      [{ name: 'UserMapper' }],
    );
    expect(v).toEqual([]);
  });
  /**
   * Round 3 (architecture seat MC-01): the predicate alone is not the contract.
   * A rule that reads an unreadable layout must RETURN the skipped diagnostic --
   * otherwise the wiring could be deleted and every test above would still pass.
   */
  it('AC-727-09: 布局未识别时规则返回 info 级 skipped 诊断，而非静默空结果', () => {
    // No `src` + scope + `java` triple, so extractPackageSegments() is empty and
    // the rule cannot tell whether this is a rest controller at all.
    const file = 'java/com/acme/interfaces/rest/UserAPI.java';
    const classes = [{ name: 'UserAPI' }];

    const found = violationsOf(controllerNamingRule, file, classes);

    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe('info');
    expect(found[0]!.ruleId).toBe('arch.controller');
    // The message has to say the file was NOT examined, because "no violations"
    // and "not judged" look identical to whoever reads the report.
    expect(found[0]!.message).toMatch(/Skipped/i);
    expect(found[0]!.message).toMatch(/not examined|no recognisable Java source root/i);
  });

  it('AC-727-09: 标准布局下不产生该诊断（不误报）', () => {
    const file = 'src/main/java/com/acme/interfaces/rest/UserController.java';
    const found = violationsOf(controllerNamingRule, file, [{ name: 'UserController' }]);
    expect(found).toEqual([]);
  });

});

describe('包路径边界', () => {
  // Maven multi-module puts the module name before src/main/java. Anchoring the
  // match on the start of the path (or on "src/main/java" as a prefix) would
  // miss every class in every submodule -- the common shape, not an edge case.
  it('AC-727-07: Maven 多模块路径 core/src/main/java/... 正确识别为 interfaces/rest', () => {
    const v = violationsOf(
      controllerNamingRule,
      'core/src/main/java/com/acme/interfaces/rest/UserAPI.java',
      [{ name: 'UserAPI' }],
    );
    expect(v).toHaveLength(1);
  });

  // The case above does NOT pin down WHICH `src/.../java` is used: it holds a
  // single occurrence, so "first" and "last" agree. A mutation run proved this:
  // flipping the anchor to the first occurrence left every test green.
  //
  // Asserting through a rule cannot fix that, because the rules search for a
  // CONTIGUOUS run (`interfaces/rest`), and both anchors still contain it. So
  // this checks the extracted package directly -- the only assertion that
  // actually distinguishes the two behaviours.
  it('AC-727-07b: 路径含两处 src/main/java 时锚定最后一处（嵌套模块）', () => {
    expect(
      extractPackageSegments(
        'legacy/src/main/java/gen/src/main/java/com/acme/interfaces/rest/UserAPI.java',
      ),
    ).toEqual(['com', 'acme', 'interfaces', 'rest']);
  });

  it('AC-727-08: 非目标包 util/FooHelper.java 不误报任何命名规则', () => {
    const file = 'src/main/java/com/acme/util/FooHelper.java';
    const classes = [{ name: 'FooHelper' }];
    expect(violationsOf(controllerNamingRule, file, classes)).toEqual([]);
    expect(violationsOf(serviceNamingRule, file, classes)).toEqual([]);
    expect(violationsOf(repositoryNamingRule, file, classes)).toEqual([]);
  });
});

describe('naming rule helper extraction (CCN paydown)', () => {
  it('valueObjectFinalFieldsRule still flags non-final fields on Value/VO classes', () => {
    const rule = valueObjectFinalFieldsRule;
    const file = 'src/main/java/com/acme/domain/MoneyVO.java';
    const adapter = {
      extractClasses: () => [{
        name: 'MoneyVO',
        line: 4,
        code: 'class MoneyVO { public int amount; }',
      }],
    };
    const v = rule.check(file, adapter as never);
    expect(v.length).toBe(1);
    expect(v[0].message).toMatch(/non-final field/);
  });
  it('valueObjectFinalFieldsRule ignores non-Value classes', () => {
    const rule = valueObjectFinalFieldsRule;
    const file = 'src/main/java/com/acme/domain/Plain.java';
    const adapter = {
      extractClasses: () => [{ name: 'Plain', line: 1, code: 'class Plain { public int x; }' }],
    };
    expect(rule.check(file, adapter as never)).toEqual([]);
  });
});

describe('enumNamingRule helper extraction (CCN paydown)', () => {
  const enumRule = archNamingRules.find((r) => r.id === 'arch.enum-naming') as Rule;
  it('skips enums in an enum/enums package', () => {
    const adapter = { extractClasses: () => [], extractEnums: () => [{ name: 'Color', line: 1 }] };
    expect(enumRule.check('src/main/java/com/acme/enums/Color.java', adapter as never)).toEqual([]);
  });
  it('flags enums outside an enum package that do not end with Enum', () => {
    const adapter = { extractClasses: () => [], extractEnums: () => [
      { name: 'Status', line: 2 }, { name: 'PriorityEnum', line: 3 },
    ] };
    const v = enumRule.check('src/main/java/com/acme/domain/Status.java', adapter as never);
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/must end with "Enum"/);
  });
  it('no extractEnums capability yields no finding', () => {
    const adapter = { extractClasses: () => [] };
    expect(enumRule.check('src/main/java/com/acme/domain/Status.java', adapter as never)).toEqual([]);
  });
});
