/**
 * ARCH-05 (#692) — catalog of the 33 ArchUnit rules (21 layered / 12 DDD).
 *
 * Machine-readable source of truth for both the generated template snippets
 * and the `xp-gate arch scaffold` command. Each rule carries a `// rule: RXX`
 * marker (via its id) so ARCH-06 (#693) can parse coverage from generated code.
 *
 * Assertions use the ArchUnit fluent API against `classes()` (the analyzed
 * classes injected by @AnalyzeClasses). `{{PKG}}` is replaced with the project
 * root package at scaffold time.
 *
 * @module archunit-rules
 * @covers AC-692-01, AC-692-05, AC-692-06
 */
'use strict';

/** The 33 rules. Template A (layered) = 21, Template B (ddd) = 12. */
const EXPECTED_TOTAL_RULES = 33;
const EXPECTED_LAYERED_RULES = 21;
const EXPECTED_DDD_RULES = 12;
const ARCHUNIT_RULES = [
  // ---------- Template A: layered (21) ----------
  { id: 'R01', name: '严格四层依赖方向', severity: 'ERROR', template: 'layered', method: 'strict_layer_dependency',
    assertion: 'classes().that().resideInAPackage("..domain..").should().onlyDependOnClassesThat().resideInAnyPackage("..domain..", "java..", "javax..", "jakarta..")',
    note: 'Interface → Application → Domain ← Infrastructure；Domain 只能依赖自身与 JDK。' },
  { id: 'R02', name: 'Controller 禁止直接访问持久层', severity: 'ERROR', template: 'layered', method: 'controller_not_access_persistence',
    assertion: 'noClasses().that().resideInAPackage("..controller..").should().dependOnClassesThat().resideInAnyPackage("..mapper..", "..repository..", "..dao..")',
    note: 'Controller 只能经 Application 层访问持久层。' },
  { id: 'R03', name: 'Domain 层零框架依赖', severity: 'ERROR', template: 'layered', method: 'domain_no_framework_dependency',
    assertion: 'noClasses().that().resideInAPackage("..domain..").should().dependOnClassesThat().resideInAnyPackage("..springframework..", "..mybatis..", "..hibernate..", "javax.persistence..", "jakarta.persistence..")',
    note: 'Domain 包内禁止 Spring / JPA（javax/jakarta.persistence）/ MyBatis 等框架 import。' },
  { id: 'R04', name: 'Infra 实现不暴露给 Application', severity: 'ERROR', template: 'layered', method: 'infra_not_exposed_to_application',
    assertion: 'noClasses().that().resideInAPackage("..application..").should().dependOnClassesThat().resideInAPackage("..infrastructure..")',
    note: 'Application 只能依赖 Domain 抽象，不能直接依赖 Infrastructure 实现。' },
  { id: 'R05', name: 'Application 层禁止写原生 SQL', severity: 'ERROR', template: 'layered', method: 'application_no_raw_sql',
    assertion: 'noClasses().that().resideInAPackage("..application..").should().dependOnClassesThat().haveSimpleNameContaining("JdbcTemplate")',
    note: 'Application 层不得直接使用 JdbcTemplate 等原生 SQL 工具。' },
  { id: 'R06', name: '禁止循环依赖', severity: 'ERROR', template: 'layered', method: 'no_cyclic_dependency',
    assertion: 'slices().matching("{{PKG}}.(*)..").should().beFreeOfCycles()',
    note: '包级禁止循环依赖（ArchUnit slices）。' },
  { id: 'R07', name: 'Service 不得依赖 Controller', severity: 'ERROR', template: 'layered', method: 'service_not_depend_controller',
    assertion: 'noClasses().that().resideInAPackage("..service..").should().dependOnClassesThat().resideInAPackage("..controller..")',
    note: '反向分层：Service 不得依赖 Controller。' },
  { id: 'R08', name: 'DTO 不得依赖 Service', severity: 'ERROR', template: 'layered', method: 'dto_not_depend_service',
    assertion: 'noClasses().that().haveSimpleNameEndingWith("DTO").or().haveSimpleNameEndingWith("VO").should().dependOnClassesThat().resideInAnyPackage("..service..", "..repository..")',
    note: 'DTO / VO 是纯数据载体，不得依赖 Service / Repository。' },
  { id: 'R09', name: '禁止 @Autowired 字段注入', severity: 'ERROR', template: 'layered', method: 'no_autowired_field_injection',
    assertion: 'noFields().should().beAnnotatedWith({{DUMMY_ANNO}}.class)',
    note: '使用构造器注入而非字段注入；生成模板中 DummyAnno 需替换为项目实际的 @Autowired。' },
  { id: 'R10', name: 'Controller 必须以 Controller 结尾', severity: 'ERROR', template: 'layered', method: 'controller_naming',
    assertion: 'classes().that().resideInAPackage("..controller..").should().haveSimpleNameEndingWith("Controller")',
    note: 'rest / controller 包下类名后缀约定。' },
  { id: 'R11', name: 'Service 必须以 Service/ServiceImpl 结尾', severity: 'ERROR', template: 'layered', method: 'service_naming',
    assertion: 'classes().that().resideInAPackage("..service..").should().haveSimpleNameEndingWith("Service").orShould().haveSimpleNameEndingWith("ServiceImpl")',
    note: 'application/service 包下类名后缀约定。' },
  { id: 'R12', name: '数据访问类以 Mapper/DAO/Repository 结尾', severity: 'ERROR', template: 'layered', method: 'repository_naming',
    assertion: 'classes().that().resideInAnyPackage("..repository..", "..mapper..", "..dao..").should().haveSimpleNameEndingWith("Repository").orShould().haveSimpleNameEndingWith("Mapper").orShould().haveSimpleNameEndingWith("DAO")',
    note: 'infrastructure/repository 等包下类名后缀约定。' },
  { id: 'R13', name: 'Domain 字段必须 private', severity: 'ERROR', template: 'layered', method: 'domain_fields_private',
    assertion: 'fields().that().areDeclaredInClassesThat().resideInAPackage("..domain..").should().bePrivate()',
    note: 'Domain 包内字段可见性。' },
  { id: 'W01', name: '工具类不应依赖 Service', severity: 'WARNING', template: 'layered', method: 'util_not_depend_service',
    assertion: 'noClasses().that().haveSimpleNameEndingWith("Util").or().haveSimpleNameEndingWith("Utils").or().haveSimpleNameEndingWith("Helper").should().dependOnClassesThat().resideInAnyPackage("..service..", "..repository..")',
    note: '*Util / *Utils / *Helper 应为纯函数，不注入 Service / Repository。' },
  { id: 'W02', name: '枚举以 Enum 结尾或在 enum 包', severity: 'WARNING', template: 'layered', method: 'enum_naming',
    assertion: 'classes().that().areEnums().should().haveSimpleNameEndingWith("Enum").orShould().resideInAPackage("..enum..")',
    note: '枚举命名或包位置约定。' },
  { id: 'W03', name: '禁止 Handler 泛化后缀', severity: 'WARNING', template: 'layered', method: 'no_handler_suffix',
    assertion: 'noClasses().should().haveSimpleNameEndingWith("Handler")',
    note: '避免 Handler 这类无语义泛化后缀。' },
  { id: 'W04', name: '禁止 Manager 泛化后缀', severity: 'WARNING', template: 'layered', method: 'no_manager_suffix',
    assertion: 'noClasses().should().haveSimpleNameEndingWith("Manager")',
    note: '避免 Manager 这类无语义泛化后缀。' },
  { id: 'W05', name: '禁止 Processor 泛化后缀', severity: 'WARNING', template: 'layered', method: 'no_processor_suffix',
    assertion: 'noClasses().should().haveSimpleNameEndingWith("Processor")',
    note: '避免 Processor 这类无语义泛化后缀。' },
  { id: 'W06', name: 'Service 方法数 ≤ 30', severity: 'WARNING', template: 'layered', method: 'service_method_count',
    assertion: 'classes().that().resideInAPackage("..service..").should(new ArchCondition<JavaClass>("have at most 30 methods") {\n            @Override public void check(JavaClass c, ConditionEvents e) { int n = c.getMethods().size(); if (n > 30) e.add(SimpleConditionEvent.violated(c, c.getFullName() + " has " + n + " methods")); }\n            @Override public String getDescription() { return "have at most 30 methods"; }\n        })',
    note: 'Service 类方法数上限；ArchUnit 1.3 无内置 API，scaffold 用自定义 ArchCondition。' },
  { id: 'W07', name: '实体不应是贫血模型', severity: 'WARNING', template: 'layered', method: 'entity_not_anemic',
    assertion: 'classes().that().areAnnotatedWith({{ENTITY_ANNO}}.class).should(new ArchCondition<JavaClass>("have at least one business method") {\n            @Override public void check(JavaClass c, ConditionEvents e) { boolean ok = false; for (JavaMethod m : c.getMethods()) { String n = m.getName(); if (!n.startsWith("get") && !n.startsWith("set") && !n.startsWith("is")) { ok = true; break; } } if (!ok) e.add(SimpleConditionEvent.violated(c, c.getFullName() + " has no business method")); }\n            @Override public String getDescription() { return "have at least one business method"; }\n        })',
    note: '实体（@Entity）除 getter/setter 外应至少有一个业务方法；生成模板中 Entity 为本地占位注解。' },
  { id: 'W08', name: '值对象字段应 final（分层）', severity: 'WARNING', template: 'layered', method: 'value_object_fields_final',
    assertion: 'fields().that().areDeclaredInClassesThat().haveSimpleNameEndingWith("VO").should().beFinal()',
    note: '*VO / 值对象字段应 final（分层架构）。' },

  // ---------- Template B: DDD (12) ----------
  { id: 'R14', name: 'domain/model 零框架依赖', severity: 'ERROR', template: 'ddd', method: 'domain_model_no_framework',
    assertion: 'noClasses().that().resideInAPackage("..domain.model..").should().dependOnClassesThat().resideInAnyPackage("..springframework..", "..mybatis..", "..hibernate..", "javax.persistence..", "jakarta.persistence..")',
    note: 'domain/model 包禁止框架依赖（含 JPA javax/jakarta.persistence；与 R03 同语义、不同包范围）。' },
  { id: 'R15', name: 'Domain Event 不能依赖 Infrastructure', severity: 'ERROR', template: 'ddd', method: 'event_not_depend_infra',
    assertion: 'noClasses().that().resideInAPackage("..domain.event..").should().dependOnClassesThat().resideInAPackage("..infrastructure..")',
    note: 'domain/event 不得依赖 Infrastructure。' },
  { id: 'R16', name: 'Repository 接口只能在 Domain 层定义', severity: 'ERROR', template: 'ddd', method: 'repository_interface_in_domain',
    assertion: 'classes().that().areInterfaces().and().haveSimpleNameEndingWith("Repository").should().resideInAPackage("..domain..")',
    note: 'Repository 接口必须定义在 Domain 层。' },
  { id: 'R17', name: 'Domain Service 不能注入 Infra 实现', severity: 'ERROR', template: 'ddd', method: 'domain_service_no_infra',
    assertion: 'noClasses().that().resideInAPackage("..domain.service..").should().dependOnClassesThat().resideInAPackage("..infrastructure..")',
    note: 'Domain Service 不得依赖 Infrastructure 实现。' },
  { id: 'R18', name: 'Domain 层禁止 @Autowired/@Value', severity: 'ERROR', template: 'ddd', method: 'domain_no_injection_annotations',
    assertion: 'noFields().that().areDeclaredInClassesThat().resideInAPackage("..domain..").should().beAnnotatedWith({{DUMMY_ANNO}}.class)',
    note: 'Domain 层禁止字段注入注解；生成模板中 DummyAnno 需替换为项目实际的 @Autowired/@Value。' },
  { id: 'R19', name: 'Application Service 只能依赖 Domain', severity: 'ERROR', template: 'ddd', method: 'app_service_only_domain',
    assertion: 'classes().that().resideInAPackage("..application.service..").should().onlyDependOnClassesThat().resideInAnyPackage("..domain..", "java..", "javax..", "jakarta..", "..slf4j..", "..springframework.transaction..", "..springframework.stereotype..")',
    note: 'application/service 只能依赖 Domain 与批准的框架（事务/日志/stereotype）。' },
  { id: 'R20', name: '端口必须是接口', severity: 'ERROR', template: 'ddd', method: 'ports_are_interfaces',
    assertion: 'classes().that().resideInAPackage("..port..").should().beInterfaces()',
    note: 'domain/port/{inbound,outbound} 必须是 interface。' },
  { id: 'R21', name: 'Entity 必须有标识字段', severity: 'ERROR', template: 'ddd', method: 'entity_has_identifier',
    assertion: 'classes().that().resideInAPackage("..domain.model..").should(new ArchCondition<JavaClass>("have an id field") {\n            @Override public void check(JavaClass c, ConditionEvents e) { boolean ok = false; for (JavaField f : c.getAllFields()) { String n = f.getName(); if ("id".equals(n) || n.endsWith("Id") || "uuid".equals(n) || "key".equals(n)) { ok = true; break; } } if (!ok) e.add(SimpleConditionEvent.violated(c, c.getFullName() + " has no identifier field")); }\n            @Override public String getDescription() { return "have an id field"; }\n        })',
    note: 'domain/model 类必须有 id / uuid / *Id / key 标识字段（自定义 ArchCondition）。' },
  { id: 'R22', name: 'Entity 禁止 public setter', severity: 'ERROR', template: 'ddd', method: 'entity_no_public_setter',
    assertion: 'noMethods().that().areDeclaredInClassesThat().resideInAPackage("..domain.model..").should(new ArchCondition<JavaMethod>("not be a public setter") {\n            @Override public void check(JavaMethod m, ConditionEvents e) { if (m.getName().startsWith("set") && m.getModifiers().contains(JavaModifier.PUBLIC)) e.add(SimpleConditionEvent.violated(m, m.getFullName() + " is a public setter")); }\n            @Override public String getDescription() { return "not be a public setter"; }\n        })',
    note: '仅 domain/model 类的 setter 不得为 public（自定义 ArchCondition，方法级，已按包范围限定）。' },
  { id: 'B-ADP', name: '适配器必须实现出站端口', severity: 'ERROR', template: 'ddd', method: 'adapter_implements_outbound_port',
    assertion: 'classes().that().resideInAPackage("..adapter..").and().haveNameMatching("__XP_GATE_PLACEHOLDER_DO_NOT_MATCH__").should().implement(Runnable.class)',
    note: '占位规则：默认不匹配任何类（allowEmptyShould 下恒真），不会误伤真实适配器。启用时将 haveNameMatching 守卫去掉，并把 Runnable.class 换成项目的出站端口接口。' },
  { id: 'B-EVT', name: '领域事件必须继承基类', severity: 'ERROR', template: 'ddd', method: 'event_extends_base',
    assertion: 'classes().that().resideInAPackage("..domain.event..").and().haveNameMatching("__XP_GATE_PLACEHOLDER_DO_NOT_MATCH__").should().beAssignableTo(Object.class)',
    note: '占位规则：默认不匹配任何类（allowEmptyShould 下恒真），不会误伤真实领域事件。启用时将 haveNameMatching 守卫去掉，并把 Object.class 换成项目的领域事件基类。' },
  { id: 'W09', name: '值对象字段应 final（DDD）', severity: 'WARNING', template: 'ddd', method: 'value_object_fields_final_ddd',
    assertion: 'fields().that().areDeclaredInClassesThat().haveNameMatching(".*Value|.*VO").should().beFinal()',
    note: '*Value / *VO 字段应 final（DDD）。与 W08 同一逻辑、两模板各注册一次。' },
];

const TEMPLATE_A_RULES = ARCHUNIT_RULES.filter((r) => r.template === 'layered');
const TEMPLATE_B_RULES = ARCHUNIT_RULES.filter((r) => r.template === 'ddd');

/** Rules for a given template ('layered' | 'ddd'). */
function rulesForTemplate(template) {
  return ARCHUNIT_RULES.filter((r) => r.template === template);
}

/** Look up a rule by id. */
function ruleById(id) {
  return ARCHUNIT_RULES.find((r) => r.id === id);
}

/** Validate catalog integrity. Returns an array of error strings (empty = valid). */
function validateCatalog(rules = ARCHUNIT_RULES) {
  const errors = [];
  const ids = new Set();
  for (const r of rules) {
    if (!r.id || ids.has(r.id)) errors.push(`duplicate or missing id: ${r.id}`);
    ids.add(r.id);
    if (!r.assertion) errors.push(`${r.id}: missing assertion`);
    if (!r.method || !/^[A-Za-z0-9_]+$/.test(r.method)) errors.push(`${r.id}: invalid method name`);
    if (!['layered', 'ddd'].includes(r.template)) errors.push(`${r.id}: invalid template ${r.template}`);
    if (!['ERROR', 'WARNING'].includes(r.severity)) errors.push(`${r.id}: invalid severity ${r.severity}`);
  }
  if (rules.length !== EXPECTED_TOTAL_RULES) errors.push(`expected ${EXPECTED_TOTAL_RULES} rules, got ${rules.length}`);
  if (TEMPLATE_A_RULES.length !== EXPECTED_LAYERED_RULES) errors.push(`expected ${EXPECTED_LAYERED_RULES} layered rules, got ${TEMPLATE_A_RULES.length}`);
  if (TEMPLATE_B_RULES.length !== EXPECTED_DDD_RULES) errors.push(`expected ${EXPECTED_DDD_RULES} ddd rules, got ${TEMPLATE_B_RULES.length}`);
  return errors;
}

module.exports = {
  ARCHUNIT_RULES, TEMPLATE_A_RULES, TEMPLATE_B_RULES,
  rulesForTemplate, ruleById, validateCatalog,
};
