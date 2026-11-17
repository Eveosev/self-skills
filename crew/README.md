# crew

让 Claude Code 调度本机的三个 coding CLI：dsh、zcode 做有明确任务单的代码实现（每个任务一个 git worktree），codex 只读审核（任务改动、代码、方案、PRD、文档）。crew 自己跑验收命令、查改动范围、自动返工最多 2 轮、记下各家的会话 ID 以便续接，合并要人确认。Agent 怎么用见 [SKILL.md](SKILL.md)，命令细节见 [references/operations.md](references/operations.md)，设计见 vault 里的「crew-多Agent调度方案」。

## 安装

前提：Node 18 以上、git，以及 codex、dsh、zcode（官方 CLI，在 ZCode App 里）三个装好并各自登录过。

任选一种：

1. 在访达里双击 `install.command`。
2. 终端里运行 `bash scripts/install.sh`。
3. 用 self-skills 仓库的 `install_all_links.sh`（连同其他 skill 一起装）。

安装脚本只在本机已有的平台目录里建软链（`~/.claude/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.gemini/config/skills`、`~/.dsh/skills`、`~/.gemini/skills`），然后跑一次 `crew doctor`（只做静态检查，不调用模型）。目标已存在且不是指向这里的软链时不动，报冲突。可以重复运行，卸载就删掉那几个软链。

被 crew 派出去的实现方、审核方即使装了这个 skill 也只能 `status`、`show`，不能再派工（环境变量 `CREW_INSIDE`）。

## 第一次用

1. dsh 的 headless 模式不读桌面端保存的 key：把 `LLM_CENTER_API_KEY=<你的 key>` 写进 `~/.dsh/.env`，`chmod 600 ~/.dsh/.env`。`crew doctor` 会告诉你它在不在，不会读出值。
2. 在 Claude Code 里说「用 crew 跑一下 doctor --smoke」。它会在临时仓库里真的调用三个 CLI（几分钟，用一点额度），测三件文档里还不确定的事，结果存在 `~/.crew/probe.json`：
   - TODO-C1：`codex exec resume` 能不能保证只读。能的话，第二轮审核会续接 codex 原来的会话。
   - TODO-C2：zcode 无交互时用不用 App 里的默认模型、会不会真的改文件。
   - TODO-C3：crew 给 dsh 生成的 `--patch` 能不能用上 llm-center 的模型。
3. 之后在仓库里说「把 X 派给 dsh 做」「让 codex 审一下这份 PRD」就行。

Claude 桌面应用的隔离工作区里没有这三个 CLI，crew 要在本机的 Claude Code（或别的本机 Agent）里用，所以没有打 `.skill` 包。

## 配置

都有默认值，一般不用改。要改就写 `~/.crew/config.json`（全局）或 `<仓库>/.crew/config.json`（单个仓库），键见 [references/operations.md](references/operations.md#配置)。CLI 升级改了参数时，改配置里的 `launcher_args`、`patch_args` 之类就行，不用改代码。

## 开发

`node --test tests/crew.test.mjs`：用 `tests/fake-codex.mjs`、`fake-dsh.mjs`、`fake-zcode.mjs`、`fake-bigproj.mjs` 模拟，不调用真实 CLI，不碰飞书。

版本号在 `scripts/lib/util.mjs` 的 `VERSION`，SKILL.md「先找到脚本」一节写着同一个数，两处一起改。
