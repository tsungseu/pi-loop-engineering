# UAI Scaling Plugins

Agent skills and plugins for engineering and data workflows across **UAIBot** (robotics and embodied AI) and **UAIDriving** (autonomous driving). [简体中文](README.zh-CN.md)

| Component | Use | Host | Version |
|---|---|---|---|
| [Loop Engineering](plugins/loop-engineering/README.md) | Plan, implement and review engineering work with evidence and handoff | Codex | 0.8.1 |
| [Scaling Me](skills/scaling-me/SKILL.md) | Offline camera and LiDAR pre-annotation, verification and MCAP review | Standalone skill + Python CLI | 0.1.0 |

## Install Loop Engineering

Requires Git, Node.js 22 or newer and a Codex CLI with plugin marketplace support. From a clone of this repository, run:

```sh
codex plugin marketplace add .
codex plugin add loop-engineering@uai-scaling-plugins
codex plugin list --marketplace uai-scaling-plugins
```

Start a new Codex thread and invoke `$loop-engineering status`. For native agent profiles, prerequisites for Linux managed sessions, and validation commands, see the [plugin guide](plugins/loop-engineering/README.md). Run plugin development commands from `plugins/loop-engineering/`.

## Install Scaling Me

From the repository root, copy the standalone skill to your Codex skills directory. In a Python 3.10 virtual environment, install the CLI from the same checkout.

```sh
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
cp -R skills/scaling-me "${CODEX_HOME:-$HOME/.codex}/skills/"
python -m pip install ./skills/scaling-me
scaling-me --help
```

## Upgrading from PI Loop Engineering

Remove the previous installation using its original host, including any Cursor local-plugin link, and register the marketplace above. Keep existing project evidence. Start a fresh workspace to validate the new installation and create a current authorization grant when starting a new task. Use `$loop-engineering status` for progress and `$loop-engineering knowledge` for knowledge queries. Version 0.8.1 ships one public skill for Codex. The former standalone release executor and the Claude Code/Cursor integrations are retired in this version.

The full Linux regression matrix uses Ubuntu 22.04 and Node 22/24. The sealed 0.8.1 C++ profile expects compiler helpers under its declared system library roots. Distributions that place cc1plus under /usr/libexec/gcc can fail compiler preflight. Check the preflight result before running C++ evidence commands.

## Repository layout and license

`plugins/` holds self-contained installable plugins. Standalone skills live in `skills/`. See the [Scaling Me skill and CLI guide](skills/scaling-me/SKILL.md) and its [AGPL-3.0-only license](skills/scaling-me/LICENSE). The [repository license](LICENSE) is AGPL-3.0-only. See the [component license](plugins/loop-engineering/LICENSE) and retained source notices for Loop Engineering.
