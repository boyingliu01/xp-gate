# ARCH-11 B-ADP / B-EVT 口径澄清（AC-7）

- 日期：2026-12-21
- 关联：#685（父单）、#698（ARCH-11）、#692（ARCH-05，模板库）
- 状态：口径已澄清；Gate 4 静态实现暂缓（需项目自定义类型名），模板实现见 #692

## 背景

#698 的 R21（Domain 实体标识字段）口径明确，已在 commit `85c5fdb1` 实现并合并（Gate 4 规则 `arch.domain-identifier`，REQ-698 六个 AC，8 个测试）。

B-ADP / B-EVT 在源文档正文无章节定义，只出现在附录索引，#698 因此标注 `needs-design`，AC-7 要求「口径写入父单 #685 与本文档后，再拆实现任务」。

## 口径（基于 #692 模板库已确立的语义）

### B-ADP — 适配器必须实现出站端口

- **判定对象**：包名含 `..adapter..` 且类名以 `Adapter` 结尾的类。
- **判定条件**：该类必须实现项目定义的出站端口接口（Outbound Port）。
- **项目特定信息**：出站端口接口名因项目而异，无法从规则本身推断。#692 的模板 `B-ADP_adapter_implements_outbound_port.java.txt` 使用占位符 `Runnable.class` 作为 stand-in，并带一个不匹配任何类的名字守卫 `__XP_GATE_PLACEHOLDER_DO_NOT_MATCH__`，默认恒真（不会误伤真实项目）。
- **启用方式**：项目方复制模板后，移除名字守卫，把 `Runnable.class` 替换为项目实际的出站端口接口，再纳入 `*ArchitectureTest` 由 Gate 6 执行。

### B-EVT — 领域事件必须继承基类

- **判定对象**：包名含 `..domain.event..` 的类。
- **判定条件**：该类必须继承项目定义的领域事件基类（DomainEvent base）。
- **项目特定信息**：基类全限定名因项目而异。#692 的模板 `B-EVT_event_extends_base.java.txt` 使用占位符 `Object.class` 作为 stand-in，并带同样的名字守卫，默认恒真。
- **启用方式**：项目方复制模板后，移除名字守卫，把 `Object.class` 替换为项目实际的领域事件基类，再纳入 `*ArchitectureTest` 由 Gate 6 执行。

## 为何 Gate 4 静态实现暂缓

Gate 4 principles 是纯静态分析，不读取项目运行时类型层次。B-ADP/B-EVT 的判定依赖项目特定的端口接口名与事件基类 FQN，无法通过通用启发式可靠判定（把「所有 Adapter 必须 implements 任意接口」「所有 event 类必须 extends 任意类」写死会产生大量误报，违背「宁可漏报不可误报」的原则）。

因此这两条规则的落地形态是 **ArchUnit 模板（#692）+ 项目方定制**，而非 Gate 4 内置静态规则。若后续需要 Gate 4 静态版本，需先引入配置项（如 `.principlesrc` 中声明出站端口接口与事件基类 FQN），再拆独立实现任务。

## 结论

- R21：已实现并合并（#698 主交付完成）。
- B-ADP / B-EVT：口径如上，模板已由 #692 提供（opt-in，需项目定制）；#698 的 AC-7 至此满足。
- 未来若需 Gate 4 静态版 B-ADP/B-EVT，另开 issue 并先定义配置项。
