# Loop Engineering

[English](README.md) | [简体中文](README.zh-CN.md)

**版本：0.8.1 · 2026 年 11 月 4 日。** 参见 [CHANGELOG](CHANGELOG.zh-CN.md)。本次版本的验证结果必须以实际执行记录为准；历史验收结果不构成 0.8.1 验证。

**从 Prompt Engineering 走向 Loop Engineering。**

这是一个面向通用软件工程、保留可选 Physical AI 专业角色的 Codex 插件，将工作组织为有明确作用域的闭环：发现事实、确定计划、独立联合审查、封存执行 Harness、分批实现、验证真实输出、审查集成结果，并形成不可变 Handoff。经审查的项目知识可参与后续规划，但不会授予执行权限。

## 一个公开入口

```text
$loop-engineering 实现控制器诊断，包含验收检查与回滚说明
$loop-engineering plan 规划运行时重构，暂不实现
$loop-engineering review 独立审查这份计划
$loop-engineering status
$loop-engineering watch
$loop-engineering knowledge 查找适用的录制器经验
$loop-engineering resume loop-example
```

`$loop-engineering` 是唯一公开 Skill 入口。`plan`、`review`、`status`、`watch`、`knowledge`、`resume` 是请求模式。没有任务时只提供帮助或澄清，不创建空 Loop。0.8.1 不包含 TUI、独立终端客户端或宿主斜杠命令适配器。

| 请求 | 权限与持久化 |
|---|---|
| 明确使用公开入口实施任务，或明确授权持久化实施 | 创建限定作用域的持久 Loop。默认包含提案、经独立审查的项目记忆采纳及有界计划修订；用户可明确限制。 |
| 普通语义发现 | 默认 Session-only。仅发现或选中 Skill 不能授权写入 `.ai-loop/`。 |
| 显式使用入口规划或审查 | 默认创建持久 PLAN/REVIEW 控制记录、快照、报告和限定知识提案；不授予源码写入，不要求源码 Diff、实施 WaveInput 或 H1。计划不会自动实施。 |
| 不修改源码 / 不写任何文件 | 前者仍可保存分析控制记录；后者禁止所有目录、锁、临时文件、回执和状态写入。 |
| 状态或 watch | 只读，不启动、续接、恢复、修复或创建目录。 |
| 知识查询 | 只检索，不因命中查询而生成提案或采纳。 |
| 继续 / resume | 同一任务复用经校验的当前版本授权；多个候选或作用域变化必须先明确目标。 |

按动作与目标解析明确限制；Session-only、提案/采纳/修订限制和持久化禁止优先。引用命令不构成授权。Schema-v2 策略可以选择开启限定持久化与提案；工作流不能自行启用授权。参见[工作流](assets/loop-engineering/workflow.md)与[运行命令](assets/loop-engineering/runtime.md)。

明确禁止修改插件、全局配置或其他项目时，保守地禁止源码写入；只读 REVIEW 仍可保存获授权的控制记录。这不为 IMPLEMENT 创建按路径放行的写入例外；混合未知目标、禁止磁盘写入或禁止控制记录写入仍会阻塞。

## 实施前、每批完成后及 Handoff 前联合审查

实施的 PLAN、BATCH、FINAL_INTEGRATED，以及 FULL 分析的 FINAL_DELIVERABLE 门禁要求两类独立审查：正确性/可行性、约束/证据。HIGH 风险增加安全/环境审查。审查者及会话必须彼此独立，并独立于作者。各方审查相同的精确对象与验收条件；原始响应复制到受控存储并核对摘要。

缺失、超时、冲突、REVISE 或拒绝均阻断门禁。每道门禁最多两轮。控制器依据持久化回执推导通过，调用方填写 `PASSED` 或子进程退出成功不能替代审查。最终 verdict 必须通过 `review_gate_id` 绑定当前集成对象。

H0 支持探索。计划审查通过后才能封存 H1，绑定路径、能力、预算、角色、验证门禁与实际采集的 WaveInput。调度使用工作项、worktree、租约、attempt 和 fencing token。计划修订停止新调度，必须在发布或提升锁保护的不可变候选前，真实 settle 所有 OPEN/ABANDONED reservation，并确认 live worker 已实际完成或被明确停止；reconcile 或租约到期本身不证明 worker 已停止。可以保留 pending bundle，但旧 H1 结果仍受 fencing 限制；重新联合审查、提升后必须生成新的 WaveInput/H1，旧结果不能靠重新标记成为当前结果。修订不能扩大权限。参见[审查细节](assets/loop-engineering/review.md)。

## 分析报告与有界工作流

显式 PLAN/REVIEW 按 NEW → ORIENTING → CONTRACTED → ANALYZING → REVIEWING → FINALIZING → HANDOFF_READY 推进。先采集明确范围的 Git、文件系统或纯文本快照，再按 AUTO 选择 COMPACT 或 FULL；FULL 执行固定 FIND → VERIFY 工作项并汇总通过校验的独立结构化结果。最终审查绑定快照、授权、任务作用域和报告摘要；输入漂移使报告失效。返工仍受同一逻辑门禁最多两轮限制。报告可如实保留 OPEN HIGH 项目缺陷，审查完成不表示缺陷已修复。

COMMAND 证据记录实际执行；OBSERVATION 标记为 OBSERVED，不包含命令、退出码或 PASS。分析命令及版本探测均使用 Linux bubblewrap：私有只读源码副本、私有 scratch、独立网络/PID 命名空间，不暴露宿主 home 和运行时 socket。隔离不可用就阻断命令，仍可采集明确标注的静态观察。输出导入拒绝链接、特殊文件和路径越界，并对实际复制字节计算摘要。

实施、分析、正式审查和知识审查共用四个子代理槽位，加一个主代理。受管会话使用 Linux bubblewrap PID 命名空间及私有 `/dev`/devpts 挂载，支持 Codex 创建终端；派发前验证命名空间 init 进程；命名空间及外层进程组均结束后才释放槽位，覆盖脱离进程组的后代。未知 spawn 窗口或无法验证的原生会话继续占槽；心跳超时不能证明退出。进度快照区分已提交状态、attempt 和观察性活动；模型字段表示请求配置，不证明后端身份。

设计借鉴 TokenRollAI/claude-code-workflow-research 的有界管线、进度和恢复契约，参考提交为 `711518bb6922e7085fa2c460b5eb0fdd213ad6ac`。该仓库记录观察到的工作流契约/输出，并非 Claude 官方调度器源码。插件不执行任意 workflow JavaScript，也不声称复制宿主 `/workflows` 界面。

0.8.1 默认按风险选择 AUTO 审查深度：仅在显式 LOW 风险、普通难度、单模块、无证据冲突且没有 HIGH/CRITICAL 候选时，允许协调者冻结报告后由一名独立复核者联合检查正确性与约束（COMPACT）。缺少判断信息、风险更高或已经登记 FIND/VERIFY 工作时使用 FULL。显式调用仍创建 `.ai-loop/`；COMPACT 只能升级为 FULL，且保留同一逻辑门禁的两轮总预算。

协议 v2 的 FIND 返回 `FINDINGS|UNVERIFIED`，VERIFY 返回 `ADJUDICATED|UNVERIFIED`。SUPPORTED 和 REFUTED 都表示该候选已完成裁决；必需证据 INSUFFICIENT 仍阻塞。原始候选和反证保留，只有得到支持的候选进入有效项目缺陷。源码证据包绑定文件与切片摘要、已读引用、覆盖范围和反例搜索，零发现也需声明覆盖情况。独立复核者会看到候选，不等于盲审发现。

`analysis-context` 返回下一步命令、剩余预算及实际进程指标，先诊断再决定是否进行一次格式/覆盖修复或已确认结束的进程重试；证据不足不重复盲试。`analysis-preflight` 在消耗模型尝试前检查封存的 `ros2-native` Humble 依赖闭包。缺少头文件或安装包会提前阻塞。生成的冒烟工程检查依赖，项目命令单独执行：环境失败记录 NOT_RUN 和空项目退出码，实际执行后的项目失败记录 FAIL。要求动态证据时不能用静态结论代替。不会安装软件包、添加任意挂载或开放网络回退。

适配器将绑定的阶段 schema 投影为模型服务支持的结构；本地仍完整检查去重、数量、大小和源码覆盖约束，并保留两层 schema 的摘要。调用失败且未生成结果文件时，记录失败回执并保留输出缺失的事实。

`analysis-finish` 将已获审查通过的报告收口，或保存 BLOCKED/PAUSED 检查点，再生成复盘；重复调用复用已提交结果，支持 Handoff 已提交但 COMPLETE 尚未落盘的恢复，以及缺失复盘 Markdown 的修复。只有当前终止边界的复盘已持久化，且没有存活或状态未知的子进程时，才返回 `final_reply_ready:true`。恢复后旧复盘成为历史，再次停止需保存当前检查点。协调者收到就绪结果后立即回复。过期账本投影仍需先执行错误中给出的 reconcile。具体字段见[运行参考](assets/loop-engineering/runtime.md)。

缺少原生 token 指标时记录 null，各会话耗时之和不等于墙钟时间或纯模型耗时。MDAS 实践证明的是治理增益，本版本不宣称缺陷发现率或交付速度提升。旧 v1 协议只保留历史读取，不自动重写候选，也不引入通用工作流引擎。

## 只读进度快照

将 `PLUGIN` 替换为已加载插件目录，再执行：

```text
node PLUGIN/dist/cli/loopctl.js status --workspace REPO --loop-id loop-example
node PLUGIN/dist/cli/loopctl.js watch --workspace REPO --loop-id loop-example
```

`watch` 在终端和重定向输出时都只打印一次 JSON 快照后退出。多个 Loop 时可省略 `--loop-id` 列出候选，再显式指定。快照包含 Main 已提交状态、代理任务、请求模型、活动和工作项计数；缺失或过期事实保留 UNKNOWN/STALE。查询不创建状态、不恢复或控制任务。没有键盘导航、全屏界面、持续刷新或 TUI 控制层。

## 经审查的项目知识

已完成且获授权的工作根据真实经验及校验过的 Handoff/证据来源生成提案；没有有用经验就不制造提案。知识按候选 → 独立审查回执 → 本地项目清单采纳推进。必须有证据/领域与冲突/反例审查；HIGH 风险增加安全/环境审查。检查隐私、风险、适用范围、反例、依赖与仅建议权限，采纳时重新校验候选及知识版本摘要。每条稳定 lineage 的知识审查最多两轮，更换审查 session 或 candidate 摘要不能重置预算；第二轮仍未解决则阻断采纳。

提案 APPROVED、项目记忆已采纳和工程变更 APPLIED 是不同状态。采纳不修改源码、AGENTS、Skills、策略或全局 Codex memories。APPLIED 必须来自另一个完成的 IMPLEMENT Loop，并有已提交 H1 和最终集成审查；PLAN/REVIEW 完成或项目记忆采纳均不能标记工程建议已落实。检索按作用域和依赖过滤，报告来源及失效信息。纠正、合并、撤销必须明确目标并重新审查。不提供全局或外部知识库同步。参见[知识协议与 CLI](assets/loop-engineering/knowledge.md)。

## 收尾与证据边界

最终答复前，协调器在验证 Handoff 后或提交 PAUSED/BLOCKED checkpoint 后记录 recap，报告完成工作、真实验证、剩余门禁、续接入口及提案/采纳结果。收尾或采纳被中断时可以保持 pending，不重新打开或作废不可变 Handoff。没有宿主 SessionEnd hook；突然终止后可能需要授权重试及租约/协调检查。

本地测试仅证明其声明的软件范围。回放、仿真、HIL、实物运行是不同证据环境。摘要检测本地漂移，不能证明远程模型后端身份，也不能让同用户权限下的恶意进程变可信。参见 [SECURITY](SECURITY.md)。

checkpoint 支持 ANALYZING 与中文内容；单个账本事务原子提交 checkpoint 和 PAUSED/BLOCKED 状态，公开 checkpoint 文件是可重建投影。checkpoint/recap 按选定的已提交边界保留 FAIL、OBSERVATION、已验证完成项和分析上下文，不以新状态回填旧记录缺失的信息。

## 模型与隔离

| 工作 | 请求模型 | 推理强度 |
|---|---|---|
| 普通 LOW/MEDIUM 风险任务 | `gpt-6.1-sol` | `high` |
| 困难、不确定、HIGH 风险、跨模块或证据冲突；安全/环境审查 | `gpt-6-astra` | `high` |

模型升级保留语义角色与访问边界。独立审查使用全新 `codex exec --sandbox read-only` 会话。原生代理 TOML 声明角色与请求的模型配置，本身不强制 sandbox。模型不可用时报告真实错误并阻断，不静默回退 GPT-5.6、fast 模型或其他别名。请求配置不是后端身份认证。

隔离的 PLAN/REVIEW 证据可选用 `toolchain: {profile: "system-cxx", compiler: "/usr/bin/g++"}`，只读访问系统编译器、头文件和库，包含 `/usr/include`。编译器版本和 C++17 编译/链接/运行预检均在相同隔离下执行；证据区分版本探测、工具链预检、任务命令及输出导入失败。这不是通用 ROS 或交叉编译 SDK，也不授予实施或源码写入权限。

## 本地安装与更新

插件 ID 为 `loop-engineering`，显示名称为 Loop Engineering。在源码目录运行 `python3 tooling/sync-native-agents.py --apply`，按归属摘要、冲突检查与备份协调插件自有原生代理配置，保留无关配置。随后使用官方 plugin-creator 的 `read_marketplace_name.py` 与 `update_plugin_cachebuster.py`，再通过 `codex plugin add loop-engineering@personal` 更新 personal marketplace 安装。辅助脚本位置从当前安装的 plugin-creator Skill 解析，不写死缓存版本。manifest 可在基础版本 0.8.1 后附 `+codex.<timestamp>` 缓存后缀。更新后新建 Codex 线程加载。旧 `install-local.py` 迁移流程已移除。

## 环境要求与验证

需要 Node.js `>=22`、Git 工作使用 Git，以及宿主 sandbox/文件系统权限。Node ESM 运行时没有生产 npm 依赖。受管代理进程和 PLAN/REVIEW 命令执行需要 Linux bubblewrap。代理进程隔离使用私有 `/proc`、`/dev`/devpts 挂载，保留会话所需的其他文件系统、网络与配置，由 Codex 继续执行只读 sandbox；证据命令使用前述更严格的私有源码/scratch 隔离。缺少进程隔离时阻断受管会话；缺少命令隔离时仍可保存明确标注的静态观察。

```text
npm ci --ignore-scripts
npm run build
npm test
```

`npm test` 依次执行类型检查、Schema、单元、CLI、故障测试、源码/dist 一致性和插件校验。测试组共用 `.test-dist`，必须顺序执行。完整生命周期 CI 使用 Linux 与 bubblewrap；Windows/macOS CI 检查可移植类型、Schema 和包一致性。记录实际命令、退出码、输出、源码版本及未执行门禁。配置 CI 任务不表示远程 CI、后端身份认证、部署或硬件验证已经运行。

## 许可证

Copyright (c) 2026 Tsung Xu。**双重许可，二选一：**

- **GNU AGPL-3.0-only**：开源许可见 [`LICENSE`](LICENSE)；使用、修改与分发须遵守该许可。
- **商业许可**：无法遵守 AGPL-3.0 的闭源或专有用途，可另行取得商业许可。
