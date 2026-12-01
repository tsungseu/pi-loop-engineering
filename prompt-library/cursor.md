# Cursor 提示词

先使用 Cursor 原生 Plan 模式（模式选择器 / Shift+Tab；CLI 可用 /plan）。用 @ 选择相关文档、代码、日志或 Git diff。以下默认纯 Plan + Review，无须安装插件。

可选 pstack：在 Cursor 中安装 `/add-plugin pstack`，按上游说明运行 `/setup-pstack`（会修改本地模型规则，请自行确认）。Plan 阶段优先借鉴具体原则、使用允许范围内的只读技能；不要直接将 `/poteto-mode` 设为持久自定义模式并期待自动停在审批点。Feature/Bug Fix playbook 可能执行、提交、开 PR。不要假设自定义模式与原生 Plan 同时生效。

## 1. 新需求导入

完整版（原生 Plan）：
```text
基于 @需求材料、适用项目规则和现有代码，确认目标、非目标、需求差距和系统不变量。
先确定调用方、领域模型及接口合同，比较现有结构扩展与合理重构的取舍，给出最小必要增量方案、影响范围及行为验收。
按 pstack 的 foundational thinking、domain modeling、boundary discipline 和 blast-radius 思路反证设计，修订并列出风险与待决项。仅 Plan + Review，不写文件或持久状态，不运行有副作用的命令。
```

极简：
```text
基于 @需求材料，按现有实现与接口不变量设计最小必要增量方案、影响范围和可执行验收；反证并修订。仅 Plan + Review。
```

pstack 辅助：在允许的只读范围内按需选择 /architect、/how 或 /why；若其步骤需要原型写入、子代理写入或其他副作用，先列为待授权动作而非执行。

## 2. 项目缺陷

完整版（原生 Plan）：
```text
基于 @缺陷材料 和现有代码，明确预期/实际、触发条件、环境及影响。追踪首次违背不变量的位置，列竞争性根因假设和最小区分实验；证据不足则说明如何补证。
设计根因修复、同表面失败→通过验证与回归；优先通过接口/类型/自动化检查防复发。性能问题说明基线和测量阈值。
挑战根因与方案并修订。仅 Plan + Review，不修改文件；调试插桩、真机及有副作用测试待单独批准。
```

极简：
```text
基于 @缺陷材料，追踪根因而非症状，明确证据/假设、最小修复、失败→通过验证与防复发；反证并修订。仅 Plan + Review。
```

pstack 辅助：/how 与 /why 用于追踪；获实施许可后才按 /tdd 的失败先行或 bug-fix playbook 做验证。无法复现不要关闭缺陷。

## 3. TODO / P0–P2

完整版（原生 Plan）：
```text
基于 @TODO清单、代码及证据，逐项核查状态、保留 ID/原优先级、识别重复与共同根因；根据系统风险校准优先级，列依赖 DAG、共享写入冲突与必要前置。
按可独立验证单元分批，明确每批任务、文件边界、验收/回归、停止和回滚条件。挑战覆盖、依赖、风险、验收可执行性并修订。仅 Plan + Review，不修改文件或清单。
```

极简：
```text
核查 @TODO清单 真实状态、共同根因、优先级与依赖，按可独立验收单元分批，明确范围/停止条件；反证并修订。仅 Plan + Review。
```

pstack 辅助：借鉴 multi-phase-plan 的依赖图和每个单元独立证据，不执行其写计划文件或 prototype 的步骤，除非另外批准。P0 阻断/重大风险，P1 重要缺陷/指标，P2 一般改进；必要前置可先执行。

## 4. 批准后实施（选择一个编排器）

原生 Agent 或已装 pstack 的 Cursor：
```text
方案【计划路径/版本】已批准，仅授权【任务ID/文件/环境】。以基线/失败用例起步，按可验证单元实施。真实行为验收和回归后独立审查实际 diff；修正已证实问题。超范围或失败时停下报告。只交付本地变更与证据，不 commit/push/PR/merge/deploy/HIL/真机，除非另有明确授权。
```

如果选用 pstack，可先从 / 菜单附加 /poteto-mode 再发送批准后的提示词；显式禁止其提交和 Opening a PR 等收尾步骤。若该版本无法尊重限制，退出 pstack，改用原生 Agent 或 PI Loop Engineering。不要把文本约束当硬权限。

如果选用 PI Loop Engineering，在宿主技能菜单选中已安装的 loop-engineering 并按插件的实际分类规则明确授权；需要持久 Loop 时发送插件契约要求的精确 `$loop-engineering`（它是插件 trigger token，不是 Cursor slash command）及批准范围；检查 classifier 结果。不能确认持久模式就按 session-only，不自行创建 .ai-loop/。遵循 H0/H1 与 Final Handoff，不同时启用 pstack 编排。

## 5. Review / 验收 / 防复发

```text
对【方案/实际 diff】做独立只读反证评审，依据目标与不变量寻找可证明的失败；报告文件位置、复现命令、预期/实际及待验证风险。不修改文件，不启动有副作用的实验。
```

pstack /interrogate 对实际 diff 或设计进行反证，通常会创建临时 worktree、运行探针；需要相应授权，不能当作严格只读 Plan 的默认动作。/correct 和 /reflect 可在复盘时借鉴，默认仅输出提案，不自动写规则。无可用 reviewer 时注明自审。参阅 [共用验收模板](README.md)。

参考：[Cursor Plan](https://cursor.com/docs/agent/plan-mode)、[Cursor Skills](https://cursor.com/docs/skills)、[pstack](https://github.com/cursor/plugins/tree/main/pstack)。
