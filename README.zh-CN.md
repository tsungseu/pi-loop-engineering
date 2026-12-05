# UAI Scaling Plugins

UAI 的技能与插件仓，服务 **UAIBot**（机器人与具身智能）和 **UAIDriving**（自动驾驶）的工程与数据工作流。[English](README.md)

| 组件 | 用途 | 宿主 | 版本 |
|---|---|---|---|
| [Loop Engineering](plugins/loop-engineering/README.zh-CN.md) | 工程任务规划、实施、独立审查、证据归档与交接 | Codex | 0.8.1 |
| [Scaling Me](skills/scaling-me/SKILL.md) | 离线相机与 LiDAR 预标注、结果校验及 MCAP 回读 | 独立 Skill 与 Python CLI | 0.1.0 |

## 安装 Loop Engineering

准备 Git、Node.js 22 或更高版本，以及支持插件市场的 Codex CLI。在本仓库的本地检出目录运行：

```sh
codex plugin marketplace add .
codex plugin add loop-engineering@uai-scaling-plugins
codex plugin list --marketplace uai-scaling-plugins
```

开启新的 Codex 会话，输入 `$loop-engineering status`。原生角色配置、Linux 托管会话前提及验证命令见[插件指南](plugins/loop-engineering/README.zh-CN.md)。开发命令的工作目录为 `plugins/loop-engineering/`。

## 安装 Scaling Me

在仓库根目录将独立 Skill 复制到 Codex 技能目录，并在 Python 3.10 虚拟环境中安装 CLI。

```sh
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
cp -R skills/scaling-me "${CODEX_HOME:-$HOME/.codex}/skills/"
python -m pip install ./skills/scaling-me
scaling-me --help
```

## 从 PI Loop Engineering 升级

先通过原宿主移除旧插件及用户创建的 Cursor 本地插件链接，再按上方步骤注册市场。保留已有项目记录，在新工作区验证安装，并在开启新任务时建立当前版本的授权。进度和知识查询分别使用 `$loop-engineering status` 与 `$loop-engineering knowledge`。0.8.1 提供一个 Codex 公开技能入口，旧版的独立发布执行器及 Claude Code、Cursor 集成在本版退役。

Linux 全量回归使用 Ubuntu 22.04 和 Node 22/24。0.8.1 的 C++ 隔离配置从已声明的系统库目录加载编译器组件；把 cc1plus 放在 /usr/libexec/gcc 的发行版可能无法通过编译预检。运行 C++ 证据命令前先核对预检结果。

## 目录与许可

`plugins/` 存放独立安装的插件。独立 Skill 放在 `skills/`。参见 [Scaling Me 使用说明](skills/scaling-me/SKILL.md)和[组件许可证](skills/scaling-me/LICENSE)。[仓库许可](LICENSE)为 AGPL-3.0-only。Loop Engineering 的许可和署名见[组件许可证](plugins/loop-engineering/LICENSE)及源码声明。
