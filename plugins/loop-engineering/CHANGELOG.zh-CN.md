# 变更日志

[English](CHANGELOG.md) | [简体中文](CHANGELOG.zh-CN.md)

本文件记录 Loop Engineering 的重要变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.8.1] - 2026-11-04

- 公开插件 ID 与显示名改为 `loop-engineering` / Loop Engineering；保留 `$loop-engineering` 调用和基础版本 0.8.1。直接迁移本地 marketplace 安装，不保留旧名别名；保持 Schema、归属和子代理槽位的持久标识稳定。
- 完全删除 TUI：Codex 独立终端客户端及启动器安装脚本、交互工作流视图、宿主专属控制/初始化/导出桥接、Rust 骨架、Claude UI 试验和截图资源。
- `loopctl watch` 在所有输出环境均改为一次性只读 JSON 快照；删除键盘输入、raw mode、全屏渲染、刷新计时器和界面控制。
- 保留唯一 `$loop-engineering` Skill、有界代理调度、进程隔离、正式审查、证据、检查点和项目知识；进程遥测脱离已删除的视图契约。
- 同步中英文 README、Skill、版本元数据及交付校验。历史版本条目和产品目录外的验证记录保留为历史。

## [0.8.0] - 2026-11-04

- 合并实时消息与使用不同 ID 的历史快照，避免重复输出，保留 Unicode 观察记录，并修复真实 Node Esc 键事件的返回导航。Main 执行状态与账本审批分开显示，提示信息不遮挡进度。

- 新增 `codex-loop`，在同一终端通过 stdio 使用真实安装的 Codex app-server。官方 `codex` 命令保持不变，当前 Main 是唯一协调者；保留原始用户请求与既有授权边界。
- 支持 `/loop-engineering <任务>` 启动，以及 `/workflows` 从工作流列表进入阶段/代理、Prompt、活动和 Outcome。增加暂停/恢复、停止、单次操作审批、问题回答、只读 watch，以及同一持久 Main 的显式恢复。
- 以 Linux bubblewrap 与 pidfd 身份约束所属本地进程，以只读挂载保护 execution-control 文件；验证进程终止后才能提交已暂停/已停止回执。暂停终止这些进程，恢复重建持久线程。外部作业不在控制范围内，不支持的远程工具被禁用。
- `s` 或 `/save` 导出 JSON、Markdown 与校验和组成的本次运行报告，不保存可复用模板。分开显示请求模型与后端模型；困难任务使用 Astra/high，普通任务使用 Sol/high，不静默回退；缺失 token 数据显示 `--`。
- 会话结束、结果有效、审查批准分别记录。TUI 观察、用户单次操作审批与报告导出不能绕过账本、证据、独立审查和正式 Handoff。记录可移植 Node 入口与可选本地启动器；Rust native-runtime 仍为未集成研究骨架。

Codex 宿主验证必须来自留存的真实本地运行。现有 Claude UI 试验、合成 fixture 和历史插件验收均不构成此客户端验证；不暗示远程 CI、后端身份认证、部署或硬件验收已完成。

## [0.7.0] - 2026-11-03

- 将完整的插件、全局配置及其他项目保护目标识别为保守的源码写入禁止，显式只读分析仍可保存获授权控制记录；未知混合目标及磁盘/控制记录禁写仍保持拒绝。保留逗号后的并列限制，正确处理显式提案/采纳禁令，两个能力仍分别授权。
- 将严格阶段 schema 与发送给模型的结构投影分开并绑定会话；调用失败且没有结果文件时仍能保留失败回执。复盘就绪绑定当前终止边界及已结算的子进程，覆盖恢复后再次阻塞的场景。
- 分离进程成功、协议有效与候选裁决。v2 VERIFY 使用 ADJUDICATED，支持和反驳都可完成核实；必需证据不足仍阻塞且不盲目重试。保留候选原文、反证及显式映射，只有 SUPPORTED 进入有效缺陷。
- 新增真实源码证据包，绑定文件/字节切片摘要、引用、覆盖范围和反例搜索。在原有每阶段两次上限内只允许一次已诊断修复；v1 保留历史读取，不能继续执行。
- 默认 AUTO 审查：明确低风险的局部分析采用冻结报告加一名独立联合复核者，信息不足或较高风险采用 FULL。COMPACT 只能升级为 FULL，保留旧回执和同一两轮预算；实施门禁保持完整。
- 新增封存的 ROS 2 Humble 原生依赖环境，在消耗尝试前预检并绑定必需动态证据。环境不可用记录 NOT_RUN/空项目退出码，实际项目执行失败记录 FAIL；不自动安装软件、任意挂载或开放网络。
- 新增只读 analysis-context/source-packet、不可变 analysis-preflight 和幂等 analysis-finish。支持 Handoff 已提交但 COMPLETE 未落盘的恢复、中文检查点及复盘投影修复；过期账本投影需先显式 reconcile。
- 记录实际会话耗时和可用 token 指标，未知值保持 null；同步唯一 Skill、运行/审查说明及中英双语文档，过程产物保存在插件外部。

实际测试与本地安装结果以保留的执行记录为准。模拟夹具不代表原生模型验收；本版本不宣称已证明缺陷发现或交付效率提升。

## [0.6.1] - 2026-11-03

- 将 FIND、VERIFY 分为独立 Schema 与包内阶段提示模板。FIND 返回 FINDINGS 或 UNVERIFIED；VERIFY 保留绑定的 FIND findings，并对每个 finding ID 恰好检查一次。所有 checks 均为 SUPPORTED 才可 VERIFIED；VERIFIED 不表示项目缺陷已修复。
- 重试绑定真实上一轮输出、拒绝理由、阶段 Schema/模板摘要与 attempt 身份；每工作项/阶段最多两次。缺少新协议的旧 workflow 仅保留历史读取，不可新执行，不重写历史或重置预算。
- checkpoint 支持 ANALYZING 与中文内容；单个账本事务原子提交 checkpoint 和 PAUSED/BLOCKED 状态，公开文件是可重建投影。checkpoint/recap 按选定的已提交边界包含 FAIL、OBSERVATION、已验证完成项和分析上下文，不向旧记录回填缺失信息。
- 仅为隔离的 PLAN/REVIEW 证据增加可选 `system-cxx`，只读系统头文件包含 `/usr/include`；执行编译器版本和 C++17 编译/链接/运行预检，区分版本探测、工具链预检、任务命令及输出导入失败。它不是通用 ROS 或交叉编译 SDK 配置。
- 保留入口契约版本 0.6.0；新协议模板作为产品资源打包，开发验收产物留在包外。本版本不新增自动 FIND 重写或统一 workflow driver。

验证及安装/live 验收以本版本实际运行记录为准；此条目不宣称任何未运行门禁已通过。

## [0.6.0] - 2026-11-02

- 将 IMPLEMENT、PLAN、REVIEW 任务类型与持久化、能力分离。显式规划/审查默认保存控制记录但不授予源码写入；禁止文件系统写入时不创建状态、锁或临时文件。 按分句识别讨论请求，避免后续持久化说明或工程主题词将实际审查任务误判为只读问答。
- 增加可验证初始化 genesis、一次性 Bootstrap、同请求初始化续接、授权 v3 和项目级撤权写入锁。直接拒绝旧授权，不自动转换。
- 增加明确范围的 Git/文件系统/纯文本快照、固定 FIND → VERIFY 队列、结构化回执、共用四子代理槽位、崩溃恢复及逻辑任务/attempt 进度。
- 受管代理终止绑定经过验证的 Linux bubblewrap PID 命名空间及外层进程组；私有 `/dev`/devpts 挂载支持 Codex 在用户命名空间内创建 PTY；脱离组后代或未知原生进程身份不能释放槽位。租约结算失败时保留进程身份以便恢复。
- 增加无需 H1 或伪造源码 Diff 的分析报告与 FINAL_DELIVERABLE 审查；保留未解决项目缺陷，不宣称已修复。
- 区分 COMMAND 与 OBSERVATION 证据。分析命令/版本探测必须使用 Linux bubblewrap 严格隔离；输出导入拒绝不安全路径并对实际复制字节计算摘要。
- 完成的规划/审查支持复盘和知识提案；APPLIED 必须来自独立完成的 IMPLEMENT Handoff、已提交 H1 及最终集成审查。
- 在经过 Schema 校验的内容字段中保留中文经验、观察与审查理由；状态、权限和枚举仍严格校验。
- 同步唯一 Skill、运行指南、双语 README 和更新日志。

验证结论以实际运行记录为准。夹具审查回执不构成模型审查，软件本地测试不构成远程安装、部署或硬件证据。

## [0.5.0] - 2026-11-02

本条记录描述已实现的本地版本。全量验证与安装验收应以最终执行记录为准，此处不新增通过数量，也不声称远程或硬件发布。

### 新增

- 唯一公开 `$loop-engineering` 入口，支持实施、plan、review、status、watch、knowledge、resume 模式；空调用返回帮助，不创建 Loop。模式不代表宿主已注册斜杠命令。
- PLAN/BATCH/FINAL_INTEGRATED 独立联合门禁：两类审查，HIGH 风险三类，作者/会话独立、精确对象绑定、原始回执复制与摘要校验，每门禁最多两轮。新增 `review-round`、`review-subject`、`plan-revision`、`plan-promote`；最终 verdict 绑定 `review_gate_id`。
- 锁保护的有界计划修订与调度围栏：候选发布/提升前真实 settle 所有 OPEN/ABANDONED reservation；reconcile 本身不停止 live worker。可以保留 pending bundle，但旧 H1 结果仍受 fencing 限制；经审查提升后，继续实施前需要新 WaveInput/H1。
- 前台只读 `loopctl watch` TUI：主账本阶段与观察事件分开，执行期间记录真实 stdout/stderr，显示任务数量、UNKNOWN/STALE，支持选择、滚动、展开、resize、重连和非 TTY JSON；关闭查看器不停止任务。
- 项目本地知识候选、证据/领域与冲突/反例审查（HIGH 风险增加安全/环境）、原始回执复制、隐私/风险检查、审查后采纳、作用域/依赖检索，以及显式纠正/合并/撤销和版本/冲突检查。每条稳定 lineage 的知识审查最多两轮，更换 session 或 candidate 摘要不能重置预算。

### 变更

- 明确的限定实施默认授权持久化、提案、经审查记忆采纳与计划修订，服从用户限制；普通语义发现仍为 Session-only。APPROVED、项目记忆已采纳与工程 APPLIED 保持不同状态。
- 当前授权 grant、项目策略与知识提案要求 v2；旧公开命令与旧契约版本返回迁移提示，不保留兼容或自动数据转换路径。现有产物及基线备份保留。
- 使用 `tooling/sync-native-agents.py --apply` 按归属摘要、冲突检查与备份同步插件自有原生代理；缓存更新使用官方 plugin-creator 辅助脚本及 `codex plugin add`。

### 移除

- 四个 `pi-*` 公开 Skills 与过期别名、旧迁移安装器、可执行 Release 核心/CLI 和发布代理。历史 Release Schema 记录仅为数据，不能执行动作。

### 边界

- recap 在最终答复前编排，不依赖宿主 SessionEnd hook；崩溃可能留下 pending 收尾/采纳。不提供全局/外部知识同步，不自动修改源码、策略、Skill 或全局记忆。
- 普通任务请求 Sol/high，困难、不确定和关键任务请求 Astra/high，不静默回退。配置别名不能证明后端身份；本地软件检查不构成部署、HIL 或真机证据。

## [0.4.0] - 2026-11-02

该日期表示本地验收完成，不代表远程发布或硬件验证。

### 新增

- 分离 Skill 发现与持久化授权；增加自然语言启动、作用域内续接、Schema-v2 项目策略独立开关，以及绑定仓库、任务、请求和策略的已提交授权记录。
- 在 Handoff 完成或提交 PAUSED/BLOCKED 检查点后自动生成 recap，独立保存于 `.ai-loop/closeouts/<loop-id>/<source-digest>/`；状态查询只报告收尾状态，不执行修复。
- 增加 Schema-v2 知识提案，要求真实经验、适用范围、反例及已完成来源的校验引用；保持 v1 可读，未评审字段明确为 `NOT_ASSESSED`。

### 变更

- 直接“继续”可在原作用域内复用已校验 Loop 与授权；普通语义发现默认 Session-only，独立审查/状态查询保持只读，知识提案独立授权。
- recap 校验历史来源与证据字节，不重写封存 Handoff；提案重试按来源/经验去重，生命周期变更共用每提案锁。
- 同步四个 Skills 的描述、显示名称与默认提示、中英文 README/CHANGELOG、运行协议/工作流引用及 20 个 Schema 的校验。
- 保持普通任务 `gpt-6.1-sol / high`，困难/不确定/高风险任务和关键审查 `gpt-6-astra / high`；18 个原生代理配置保留角色边界，禁止静默模型回退。

### 修复

- 防止新建请求中的未来“继续”说明将 START 误判为 RESUME；禁止持久化时仍可按原任务执行 Session-only 实现。
- 覆盖不同动词、引用/换行目标、中文请求及 `Example:` 上下文中的持久化禁止；引用的知识技能调用不再覆盖真实禁止指令。
- 只禁止知识提案的保存位置或 `.ai-loop.md` 文件时，保留另行授权的持久 Loop；部署术语不再覆盖独立只读审查。
- 重验收尾/提案来源完整性与重试授权，保留封存文件；经授权重试可修复未完成 Markdown，拒绝符号链接和 CAS 冲突。

### 验证与边界

- 完整本地回归 **395 项通过**（275 项单元、80 项 CLI、40 项故障测试），另通过类型检查、20 个 Schema、源码/dist 一致性与插件校验。
- 真实 Codex 会话验证持久化启动、原线程续接和只读审查；授权/收尾变更及最终 Astra/high 授权修正均获得对应范围的独立批准。
- 验证真实候选知识提案、确定性重试、JSON/Markdown 不变及 63 个封存文件保留；18 条命令的控制器夹具采集真实证据并完成 FRESH Handoff/recap，其合成 review verdict 与模型审查证据分开记录。
- 明确 recap 由 Skill 在最终答复前执行，并非宿主 SessionEnd hook；原始消息来源保证为 `ORCHESTRATION_ONLY`，突然终止可能需要租约到期/恢复检查。请求别名不独立证明后端模型身份，也不代表自动应用知识或远程/硬件发布授权。

## [0.3.5] - 2026-10-30

- 插件更名为 `physical-ai-loop-engineering`，仅保留四个 `pi-*` Skill；增加可回滚的本地迁移和重名检查。
- 普通任务 Sol/high，困难任务 Astra/high；模型升级保留角色职责，生成原生 Agent 配置，独立审查使用单独只读会话。
- 修复引用/否定技能名误触持久化，分类器使用 stdin 安全传递原始请求。
- 打通 H1/WaveInput、真实命令采集、产物、哈希账本与不可变 Handoff；拒绝失败、陈旧、篡改、未登记、重复及误用为物理门禁的证据。
- 重算策略摘要并检查 ignored 输入、子模块变化，增加完整链路和故障回归。

## [0.3.0] - 2026-08-08

### 新增

- 将插件重命名为 **PAI Loop Engineering**（`pai-loop-engineering`），品牌主张为 **From Prompt Engineering to Loop Engineering for Physical AI.**
- 交付严格 TypeScript 控制面，以及面向 Node.js `>=22` 的已提交确定性 JavaScript ESM 运行时（`dist/`）。
- 仅暴露四个公开命令：`$loop-engineering`、`$status`、`$release`、`$knowledge-evolution`。
- 新增 H0/H1 Harness、Runtime Gate、WaveInput、Repository Coordinator、Dispatch Broker、不可变 Final Handoff、独立 Release Action Envelope，以及仅提案的 Knowledge Evolution。
- 新增 Source/Runtime Manifest、`check:dist` 与 `validate:plugin` 交付门禁。
- 新增 Windows/Linux/macOS × Node.js 22/24 的跨平台 CI。
- 新增默认英文、可显式选择简体中文的 LOOP/Knowledge Markdown 模板。

### 变更

- 用内部闭环与四个可发现 Skill，替换 Superworkflows “路由器 + 六个阶段命令”模型。
- 将共享触发分类移到 Skills 之外的 `assets/router/trigger-policy.json`。
- 将 Agent 配置重命名为 `pai-loop-` 命名空间，并声明明确的 Actor 能力契约。

### 移除

- 移除 `$superworkflows`、`$init`、`$run`、`$review`、`$learn` 及全部命令别名/Tombstone。
- 移除 Python 控制面、Shell 包装、双运行时桥接，以及 npm 生产依赖。
- 移除旧的编号 LOOP 阶段模板、`learning-proposal.md` 与 `project-profile.json`。
- 不再支持读取或迁移旧 Superworkflows 运行状态。请归档旧证据并 Bootstrap 新 Loop。

### 安全

- 文档化编排边界与宿主强制边界、证据/哈希链限制、Secret Handle、物理动作即时授权，以及回滚预期。
- 保持 Reviewer Actor 只读，并拒绝具备写能力的 Reviewer 契约。
- 保持 Release 权限与 Loop Handoff 完成相互独立。

## [0.2.5] - 2026-07-16

历史 Superworkflows 版本，仅供审计；v0.3 运行时不支持。

## [0.2.0] - 2026-07-15

历史 Superworkflows 版本，仅供审计；v0.3 运行时不支持。

## [0.1.0]

历史 Superworkflows 版本，仅供审计；v0.3 运行时不支持。
