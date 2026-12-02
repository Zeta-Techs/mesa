# 给 Agent 用的维护技能

这里的技能是**维护 Mesa 仓库本身**用的，不随应用分发给用户（用户用的内置技能在 `src-tauri/resources/skills/`，别放混）。
每个技能一个文件夹，里面一份 `SKILL.md`（开头有 name / description），哪家 Agent 都读得懂。

| 技能 | 管什么 |
|---|---|
| `mesa-cli-canary` | 让 Mesa 跟上十家 CLI：金丝雀日常维护（含「设为全局」写进去的配置外部还认不认），分清环境故障 / Mesa 自身问题 / CLI 变了，适配、更新基线与抓屏语料库；发版前逐家复核官方配置文档；改连接写法时按九条规则核对并用真 CLI 验证；判断哪家可以摘「测试版」 |
| `mesa-neat` | 整理收尾：规则、文档、代码地图、Claude 记忆对齐代码现状；清掉无调用方的命令、只剩测试在用的前端代码、编译告警；会话残留列候选。自带只读盘点脚本 `docs/agent-skills/mesa-neat/scripts/inventory.mjs` |

## 交给 Agent 的三种方式

**一、不装，直接说（任何 Agent 都行）**：在仓库根目录开一个对话，发：

```
按 docs/agent-skills/mesa-cli-canary/SKILL.md 做今天的金丝雀维护，最后用中文报告。不要推送。
```

```
按 docs/agent-skills/mesa-neat/SKILL.md 整理一遍 Mesa，最后用中文报告。不要推送。
```

**二、装成技能（以后说「做金丝雀维护」「洁癖」就行）**

- Mesa 里：技能页 → ZIP 导入（先打包：`cd docs/agent-skills && zip -r ~/Downloads/mesa-cli-canary.zip mesa-cli-canary`）→ 点这个技能 → **一键应用**，分发给本机装了的各家。
  改了仓库里的 SKILL.md 之后要重新导入（Cursor、Grok 是复制件，另点 **同步副本**）。
- 只给 Claude Code：做个链接，仓库里改了马上生效：

```bash
ln -s "$PWD/docs/agent-skills/mesa-cli-canary" ~/.claude/skills/mesa-cli-canary
ln -s "$PWD/docs/agent-skills/mesa-neat" ~/.claude/skills/mesa-neat
```

- 给其他 CLI：各家读自己的技能目录（与 Mesa 技能页「一键应用」同一张表，`src-tauri/src/agent_specs.rs` `skills_dir_for`），
  同样建软链接即可，仓库里改了各家同时生效：

| CLI | 技能目录 |
|---|---|
| Claude Code | `~/.claude/skills/` |
| Codex | `~/.codex/skills/` |
| Gemini CLI | `~/.gemini/skills/` |
| Antigravity CLI | `~/.gemini/config/skills/` |
| Qwen Code | `~/.qwen/skills/` |
| OpenCode | `~/.config/opencode/skills/` |
| Kimi Code | `~/.kimi-code/skills/` |
| CodeBuddy | `~/.codebuddy/skills/` |
| Grok Build | `~/.grok/skills/`（复制件，见下） |
| Cursor CLI | `~/.cursor/skills-cursor/`（复制件，见下） |

例如给 Codex 装：

```bash
ln -s "$PWD/docs/agent-skills/mesa-neat" ~/.codex/skills/mesa-neat
```

  Cursor、Grok 不认软链接，要复制整个目录过去（`cp -R docs/agent-skills/mesa-neat ~/.grok/skills/`），仓库里改了要重新复制。

- 都不装也行：`AGENTS.md` 主题索引里有「整理收尾」一行，读 AGENTS.md 的 Agent 听到「整理一下 Mesa」会自己去读 `SKILL.md`。

Windows 用目录联接（PowerShell，不需要管理员权限）：

```powershell
New-Item -ItemType Junction -Path "$HOME\.claude\skills\mesa-neat" -Target "$PWD\docs\agent-skills\mesa-neat"
```

**三、定时**：在 Claude 桌面版或 Mesa 的定时任务里，每天 10:00（金丝雀北京时间 9:17 开跑，十家约半小时）用方式一那句话开一个对话。
定时跑的时候没人看着，它只会做到「改好、提交在本地、写报告」，不会推送，`--accept` 也只接受本机平台的。
