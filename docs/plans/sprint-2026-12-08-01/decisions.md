
## Decision DR-001
- **Phase**: 2/6 DESIGN
- **Question**: 白名单匹配是否应当丢弃命名空间前缀？
- **Options**: (A) 丢弃任意 `prefix/` 前缀后比对；(B) 只比对完整名称，不接受任何变换；(C) 只接受已知的、由本插件自身注册的命名空间，其余一律视为未知
- **Choice**: **C** — 5 轮 Delphi 全组 REQUEST_CHANGES 后修正
- **Rationale**: 三个专家一致指出：丢弃任意前缀会让 `xp-gate/skill` 归一到 `skill` 而获得豁免。任何 MCP 服务器只要注册一个名为 `xp-gate/skill` 的可写工具，就能绕过守卫。归一化只能在**我们有把握**的方向上放宽——即大小写与首尾空白（这两个不会改变工具的身份），不能放宽命名空间（它会）。
  AC-915-06 要求 `xp-gate/skill` 解析为 `skill`——**这条 AC 本身就是错的**，已作废并替换。
- **Timestamp**: 2026-12-08T20:35:00+08:00

## Decision DR-002
- **Phase**: 2/6 DESIGN
- **Question**: 安全主张是断言还是可验证的性质？
- **Options**: (A) 举例证明（"`Skill` 能通过、`xp-gate/skill` 不能"）；(B) 形式不变式 + 唯一真相源
- **Choice**: **B**
- **Rationale**: 第二轮 3/3 REQUEST_CHANGES，四条都成立：
  FC-01 只举例不足以支撑"lowercasing 不可能碰撞"；
  FC-02 `String(name)` 会把 `["bash"]` 强转成 `"bash"`，是真实的绕过面；
  FC-04 对抗用例只覆盖点名的前缀，任意前缀未被 pin；
  TC-01 canonical 与 display 的返回值未规定。
  改为：单一规范化函数 + 三条不变式（I1 豁免判定、I2 大小写/空白注入性、
  I3 命名空间不透明——**任何含 `/` 的名称一律被拦，与具体前缀无关**）。
  I3 是关键：它是变换的属性而非用例枚举，覆盖 FC-04 要求的全部前缀空间。
- **Timestamp**: 2026-12-08T20:52:00+08:00

## Decision DR-003
- **Phase**: 2/6 DESIGN
- **Question**: 第三轮的三条阻断意见如何处置？
- **Options**: (A) 全部接受并改设计；(B) 全部驳回；(C) 逐条判定
- **Choice**: **C** — 两条接受、一条记录为运维风险
- **Rationale**:
  - **接受 TC-01（I3 是错的）**：我写的 "No canonical name contains `/`" 与
    `canonical()` 的实际行为（保留 `/`）矛盾。改为 R0（注册表加载时校验：
    必须小写、无斜杠、无重复）+ 从定义重新推导 I3。
  - **接受 FC-01（注册表本身未被约束）**：新增 `assertCanonical`，使"构造即安全"
    真正成立，而不是依赖列表内容。
  - **接受 FC-03（I2 措辞不精确）**：改为按码点陈述（仅 ASCII 大小写与首尾
    U+0020/U+0009）。
  - **记录但不改 FC-02（mtime 生命周期）**：其失败方向是安全的——
    mtime 被保留只会让 sprint 显得**更旧**，守卫**更早**失效，即"更少保护"，
    而这正是 #915 要的效果；且 `SprintStateManager.save()` 是唯一写者。
    引入单调字段由同一份控制该文件的代码写入，不提供额外保证。
- **Timestamp**: 2026-12-08T21:10:00+08:00

## Decision DR-004 — PENDING USER
- **Phase**: 2/6 DESIGN
- **Question**: Delphi R2 在 5 轮内未达 ≥90% 共识，如何处置？
- **Options**:
  - A. 用户覆盖（记录理由），进入 BUILD —— 采用 revision 4 + ASCII-only 修正
  - B. 继续修改设计并重跑 R2（新一轮）
  - C. 缩减范围：只做 AC-915-06/07/08/08b（匹配正确性），放弃 AC-915-09/10（doctor 集成）
- **Current state**:
  - 架构席：**5 轮全部 APPROVED**（confidence 8→9）
  - 可行性席：**第 5 轮 APPROVED**，并逐条把 FC-01/02/03 标为 RESOLVED
  - 技术席：5 轮 REQUEST_CHANGES，但第 5 轮仅剩 1 major（mtime）+ 2 minor（ASCII）
  - **技术席的 2 条 minor 已在提交前修复**（ASCII-only fold）
  - 技术席的 1 条 major（mtime）已被可行性席独立接受为"失败方向安全"
- **Timestamp**: 2026-12-08T21:30:00+08:00

## Decision DR-005
- **Phase**: 3/6 BUILD
- **Question**: slice-3（doctor 集成）遇到既有债务阻塞，如何处置？
- **Options**: (A) 在 doctor.js 里接线，并清掉它的 large-file 告警；(B) 不接线，只交付模块与测试，记录遗留
- **Choice**: **B**
- **Rationale**: `src/npm-package/lib/doctor.js` 有 **4437 行**，`large-file` 阈值 1050。
  它已在 `.warnings-baseline.json` 中登记（`totalWarnings: 1`），而 Boy Scout 规则对
  **≤5 条告警的文件要求清零**——实测：即使该文件**未作任何修改**，
  `boy-scout --modified-files` 也返回 BLOCK。
  也就是说，"触碰 doctor.js" 这一动作本身就会阻断提交，与改动大小无关。
  `large-file` 规则没有 `allow:` 豁免机制（已核实 rules/ 目录无相关处理），
  唯一出路是把 4400 行拆开——这是独立的架构工作，不属于本 sprint。
  因此：交付 `sprint-staleness.js` 模块 + 完整测试，doctor 的接线另开 issue。
- **Timestamp**: 2026-12-08T22:10:00+08:00
