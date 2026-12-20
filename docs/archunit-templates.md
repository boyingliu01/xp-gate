# ArchUnit 规则模板库（ARCH-05 / #692）

XP-Gate 提供 33 条 ArchUnit 规则的测试片段，分两套模板。源码目录 `templates/archunit/` 保存按规则拆分的片段，`src/npm-package/lib/archunit-rules.js` 是机器可读的单一事实来源，`xp-gate arch scaffold` 据此生成可运行的 `*ArchitectureTest` 类。

## 模板 A（分层架构，21 条）

目录：`templates/archunit/layered/`

规则：R01–R13、W01–W08。

**启用判据**（对齐源文档 5.3 决策树）：项目采用经典分层（interface / application / domain / infrastructure），且**没有**独立 domain 包内的 port/inbound+outbound 端口体系。这是大多数 Spring Boot 分层项目的默认选择。

## 模板 B（DDD 架构，12 条）

目录：`templates/archunit/ddd/`

规则：R14–R22、B-ADP、B-EVT、W09（R09 在模板 B 复用模板 A 的同名片段）。

**启用判据**：项目有独立 `domain/model`、`domain/event`、`domain/port/{inbound,outbound}` 包，且适配器实现出站端口、领域事件继承统一基类。存在清晰的端口/适配器边界时选模板 B。

若同时具备两套结构，可两者都启用：`xp-gate arch scaffold --template both`。

## 生成脚手架

```bash
xp-gate arch scaffold                      # 生成模板 A + B 两个测试类
xp-gate arch scaffold --template layered   # 只生成分层模板
xp-gate arch scaffold --template ddd       # 只生成 DDD 模板
xp-gate arch scaffold --package com.acme   # 显式指定根包（否则从 pom.xml groupId 推断）
xp-gate arch scaffold --force              # 覆盖已存在的测试类
```

生成物位于 `src/test/java/<根包>/LayeredArchitectureTest.java` 与 `DddArchitectureTest.java`，类名以 `ArchitectureTest` 结尾，可被 Gate 6 的 `mvn test -Dtest='*Architecture*'` 发现。

## 机器可识别标注（供 ARCH-06 覆盖矩阵）

每条规则片段带两类标记：

- 注释 `// rule: R01`（或 `W08` / `B-ADP` 等）
- 字段 `@ArchTest static final ArchRule R01_<method> = ...`

ARCH-06 解析项目内 `*ArchitectureTest` 源码的这些标记，计算 33 条规则的覆盖矩阵。

## 占位符与定制

片段中的包路径使用 ArchUnit 的通配写法（`..domain..`、`..controller..`），无需改包名即可匹配任意根包。少数规则需要项目具体类型，片段注释中标注了替换点：

- R09 / R18：`DummyAnno` 替换为项目实际的 `@Autowired` / `@Value`
- B-ADP：`Runnable` 替换为项目实际的出站端口接口，并移除 `haveNameMatching("__XP_GATE_PLACEHOLDER_DO_NOT_MATCH__")` 守卫
- B-EVT：`Object` 替换为项目实际的领域事件基类，并移除同名占位守卫

B-ADP / B-EVT 是占位规则：默认带一个不匹配任何类的名字守卫，在 `allowEmptyShould(true)` 下恒真，不会误伤真实项目。按上面的说明替换类型并移除守卫后即成为实际约束。

W07（贫血模型）、R21（标识字段）使用自定义 `ArchCondition`，生成类中已附带实现，可按项目实体约定调整。
