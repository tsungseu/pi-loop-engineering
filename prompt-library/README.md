# Verification-driven engineering prompts | 验证驱动提示词

面向已有主体代码的工程项目，覆盖新需求导入、缺陷解决、TODO / P0–P2 治理。借鉴 Lauren Tan (poteto) 的 pstack，保留 PI Loop Engineering 的权限边界。此目录是可复制的提示词手册，不是新的插件 Skill，不改变四个公共 Skill 或运行时。

## 选择入口

| 任务 | 适用范围 | 完成依据 |
| --- | --- | --- |
| Requirement | 需求文档、功能/接口扩展、指标变更、平台适配 | 新行为满足合同，原有不变量保持 |
| Defect | 已承诺行为失效、崩溃、丢帧、性能回归 | 根因证据、原复现修复、相关回归 |
| TODO | 混合问题、P0–P2、技术债、Review 或验收遗留项 | 逐项独立验收，未证实项保留 |

先使用宿主原生 Plan 模式，仅输出 Plan + Review。明确实施授权后切换到可执行模式。选用一个执行编排器：PI Loop Engineering 或 pstack/原生 Agent；不要同时让两个编排器控制写入、提交与发布。

- [Codex 提示词（完整版、极简版、实施、验收）](codex.md)
- [Cursor 提示词（原生 Plan、pstack 辅助、实施）](cursor.md)
- [pstack 对比、来源与设计取舍](pstack-comparison.md)

## 统一输入与输出

输入：目标、材料路径或附件、相关实现、约束与验证记录。材料不完整时，注明假设、仅询问无法通过允许的只读调查解决且阻塞决策的问题。

Plan 输出：目标/非目标；事实与证据；不变量/接口；候选方案及取舍；变更范围与依赖；可执行验收及回归；独立评审发现或自审限制；修订后的方案与待决项。

Plan 阶段禁止源文件、配置、测试、索引、持久 Loop 状态写入；仅允许授权内无副作用的调查。宿主自行保存计划的行为由宿主权限管理。需要修改或有副作用的探针、构建、运行，列为后续授权动作；不宣称已运行。

实施后记录基准提交、环境、命令、输入、预期、实际、退出码、证据路径及对应任务 ID。验证状态为 Passed / Failed / Not Run / Blocked；实施状态为 Pending / In Progress / Implemented / Blocked。两者独立。静态源码、历史记录、当前运行证据分别标明；历史结果需验证适用性，不以仿真/CPU 通过替代 HIL 或真机证据。未满足验收的任务不得关闭。

## 共用收口提示词

```text
只读核对批准目标、实际 diff 和当前证据；挑战需求覆盖、根因、系统不变量及回归。输出逐项验收状态、命令和证据、剩余风险与最小补证动作。独立 reviewer 不可用时明确为自审，不将 Not Run 或 Blocked 标为通过。不要修改文件。
```

```text
复盘反复出现的错误类别；优先用架构、类型、接口、测试/Lint/CI 建立防复发约束，再考虑规则或 Skill 文本。提出可证伪检查和收益，默认只提案，不自动修改全局 AGENTS.md。
```

## 权限边界

本仓库 [工作流](../assets/loop-engineering/workflow.md) 和 [Skill](../skills/loop-engineering/SKILL.md) 优先于示例。显式 `$loop-engineering` 可能授权持久 Loop 写入；纯规划不发送此 token。H1 未封存不得写源码；实施阶段也不得自行发布、push、创建 PR、部署、运行 HIL 或操作真机。Release 使用单独且绑定动作与目标的授权。对已有 Loop 使用精确 ID，不按标题相似度恢复。

本文档示例尚未在实际 Codex/Cursor 会话运行评测；它们不是硬隔离机制。使用宿主 sandbox、审批及项目规则。
