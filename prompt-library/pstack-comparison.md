# pstack × PI Loop Engineering

本手册是原创建议与提示词，不是 pstack 的移植或官方 Codex 版本。参考 Lauren Tan / poteto 的 [pstack README](https://github.com/cursor/plugins/blob/eb55343ae3a4756eb49fee9367d1e870992414b4/pstack/README.md)（上游快照 eb55343ae3a4756eb49fee9367d1e870992414b4），以及本仓库基线 b7231c4145bcb99679f5d5898f425eb4d0c39939 的工作流。

| 场景 | pstack 源码依据 | 本手册的适配 |
| --- | --- | --- |
| 需求 | [Feature](https://github.com/cursor/plugins/blob/eb55343ae3a4756eb49fee9367d1e870992414b4/pstack/skills/poteto-mode/playbooks/feature.md)、[architect](https://github.com/cursor/plugins/blob/eb55343ae3a4756eb49fee9367d1e870992414b4/pstack/skills/architect/SKILL.md) | 先明确数据形状、调用方、影响面；合理取舍，设计评审后审批 |
| 缺陷 | [Bug Fix](https://github.com/cursor/plugins/blob/eb55343ae3a4756eb49fee9367d1e870992414b4/pstack/skills/poteto-mode/playbooks/bug-fix.md) | 复现、竞争性假设、根因证据、同环境验收；未获许可不插桩或运行 |
| TODO | [Multi-phase Plan](https://github.com/cursor/plugins/blob/eb55343ae3a4756eb49fee9367d1e870992414b4/pstack/skills/poteto-mode/playbooks/multi-phase-plan.md) | 原 ID/优先级、DAG、共享写入边界、独立验收单元；不擅自创建 PR |
| 反证 | [Interrogate](https://github.com/cursor/plugins/blob/eb55343ae3a4756eb49fee9367d1e870992414b4/pstack/skills/interrogate/SKILL.md) | 已运行且证实的失败与静态风险分开；运行受权限约束 |
| 防复发 | [Poteto Mode](https://github.com/cursor/plugins/blob/eb55343ae3a4756eb49fee9367d1e870992414b4/pstack/skills/poteto-mode/SKILL.md)、[Correct](https://github.com/cursor/plugins/blob/eb55343ae3a4756eb49fee9367d1e870992414b4/pstack/skills/correct/SKILL.md) | 优先结构约束与自动化，规则/Skill 更新仅提案 |

## 差异与决策

pstack 默认追求高质量自主交付，Feature 与 Bug Fix 工作流包含实施及 PR；Multi-phase Plan 明确在方案交付后停止，但可能生成文件或原型。不能将所有 /poteto-mode 调用视为 Plan。pstack Interrogate 需要实际运行证实 finding；只读 Plan 无法执行时，本手册保留静态观察与未证实风险，不把它们报告为运行证据。

PI Loop Engineering 额外控制持久状态、H0/H1、Allowed Files、独立 Review、环境证据与 Final Handoff，发布/机器人动作必须单独授权。Codex 使用原生 Plan 与可移植提示词；Cursor 可选 pstack 单项辅助。禁止假定 Codex 已安装 pstack 或其宿主特定代理工具。已安装的 PI Loop 四个公共 Skill 保持不变（详见 [README](../README.md)）。

优先采用可执行合同、行为测试、接口/类型约束，而不是增长提示词。测试设计应能证伪目标行为；真实环境与资源不足就明确 Blocked/Not Run。基准变化记录相同条件、测量噪声和样本；没有真实硬件证据就不声明真机通过。不要复制 pstack 的默认模型 ID、后台机制或自动 PR 权限。

## 待验证项（不是已完成测试）

用同一小型项目和初始 commit，分别测试两种宿主：一个需求、一个可复现缺陷、一组含依赖的 P0–P2；比较目标覆盖、Plan 是否零源文件/持久状态写入、证据真实性、审批后范围遵守、失败/通过复现、未验证项关闭率（期望 0）。对比原生提示词与可用 pstack 辅助，记录成本及时间。不虚构行为测试结果。
