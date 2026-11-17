---
name: crew
description: Use when Claude should dispatch local coding-agent CLIs as subagents — 把有明确目标、范围和验收命令的实现任务派给 dsh 或 zcode（各自在独立 git worktree 里改），让 codex 只读审核代码改动、方案、PRD、设计文档或飞书文档；并行派工、等结果、看审核意见、自动返工、续接会话追问、合并。Triggers include 「派给 dsh/zcode 做」「让 codex 审一下」「并行开几个任务」「crew status」, or a repo containing .crew/runs/.
---

# crew：调度 codex、dsh、zcode

Claude 是调度方：拆任务、写任务单、讲结果、等用户拍板。dsh 和 zcode 是实现方，只做有明确任务单的代码实现，每个任务一个 git worktree（`.crew/worktrees/<ID>`，分支 `crew/<ID>`）。codex 是审核方，只读，审什么都行：任务改动、一段代码、方案、PRD、文档。crew 不信实现方的自报：改了什么看 git，过没过看 crew 自己跑的验收命令。

## 怎么调用

```bash
node <skill 目录>/scripts/crew.mjs <命令> [参数]
```

在要开发的仓库里运行，或者加 `--repo <仓库路径>`。输出总是一个 JSON 对象：`ok: false` 时读 `error.message` 和 `error.hint`；`warnings` 要转告用户；`next` 是下一步。

crew 要在装了这三个 CLI 的机器上跑（用户的 Mac，Claude Code 或别的本机 Agent）。如果当前环境是隔离沙盒（比如 Claude 桌面应用的 Linux 工作区），沙盒里没有这三个 CLI，也碰不到用户的登录，就别在沙盒里派工：告诉用户在本机的 Claude Code 里用 crew。

### 先找到脚本

本说明对应脚本版本 0.1.0。

1. 本会话第一次调用前跑下面这段，打印的第一个目录就是 skill 目录（先把 `<本 SKILL.md 所在目录>` 换成真实路径）：

   ```bash
   for d in "$CREW_SKILL_DIR" "<本 SKILL.md 所在目录>" \
     ~/.claude/skills/crew ~/.codex/skills/crew ~/.cursor/skills/crew \
     ~/.gemini/config/skills/crew ~/.gemini/skills/crew ~/.dsh/skills/crew \
     ~/Code/obsidian_notes/90_Meta/Skills/crew; do
     [ -n "$d" ] && [ -f "$d/scripts/crew.mjs" ] && { echo "$d"; break; }
   done
   ```

   什么都没打印：告诉用户 crew 没装完整，按 README 重新安装，先不要往下做。
2. 跑 `node <skill 目录>/scripts/crew.mjs version`：`version` 不是 0.1.0 就改读 `<skill 目录>/SKILL.md`；`complete: false` 就把 `missing` 告诉用户。
3. 之后每条命令都写 skill 目录的完整路径（有的环境每次 bash 都是新 shell）。

## 必须遵守

1. **只派明确的任务**。任务单要有目标、允许改的范围（scope）、至少一条验收命令（acceptance），缺了 crew 会拒绝。写法见 [references/task-spec.md](references/task-spec.md)。目标模糊、要做设计取舍、要改公共接口的事，先和用户讨论清楚，或者先让 codex 审方案，不要直接派。
2. **派工前给用户看**。先把任务怎么拆、每个任务单的要点（目标、范围、验收、实现方、为什么这么选）讲给用户；`dispatch` 不加 `--yes` 只出计划，用户确认后再加 `--yes` 重跑同一条命令。`continue`、`retry`、`merge` 也一样。
3. **合并一定要用户确认**。任务到「待合并」后，把 diff 统计、验收结果、审核结论和要点讲给用户，用户说可以才 `merge --yes`。不推送远程。`--force` 只在用户明确说「我看过了，就合」时用；`worktree_dirty` 不能用 `--force` 跳过，要把没提交的文件讲给用户。
4. **不直接改 worktree**。任务在跑时不要动 `.crew/worktrees/<ID>`；要追加修改用 `continue`，要自己改就等它停下、先告诉用户。`.crew/` 不进 git（crew 写在 `.git/info/exclude` 里）。
5. **密钥不经过 crew**。各 CLI 用自己的登录和配置；不要读、打印、传递任何 key。doctor 只报 key 在不在。
6. **第一次用先体检**。本机第一次用 crew 时跑 `doctor`；`doctor --smoke` 会真的调用三个 CLI（花几分钟和一点额度），先问用户同意再跑。它会测出 codex 续接能不能保证只读、zcode 无交互时会不会真动手、dsh 的模型覆盖能不能用，结果存在 `~/.crew/probe.json`，之后 crew 自动按结果走。

## 选实现方

任务单里 `implementer` 写 `dsh`、`zcode` 或 `auto`。由你按任务判断，判断不了就写 `auto`（等于 dsh）。

- **dsh**（默认）：有文件沙箱，只能写 worktree；能按任务指定模型（`model.implementer`，比如 `llm-center/deepseek-v4.1-flash-mb`）。大多数任务用它。
- **zcode**：官方 CLI 没有 `--model`，所有任务都用 ZCode App 里设的默认模型（用户本机是 glm-5.3-mb）；没有文件沙箱，crew 事后检查它有没有动主工作区。适合：用户点名要它、想用 GLM 再做一版对比、dsh 两轮没做好想换人、并行任务多时分担。`doctor --smoke` 测出它不动手（`probe.zcode.usable: false`）后，`auto` 不会再选它；任务单点名 zcode 时 dispatch 计划里会有警告，转告用户。实现方连续两次一个文件都没改，crew 也会把它标为暂停（`doctor` 里能看到，`doctor --reset-health <名字>` 恢复）。
- 并发：默认最多同时 3 个实现任务（dsh 3、zcode 2），多的排队。

## 常用流程

| 用户说 | 做什么 |
|---|---|
| 「把这几个改动派出去」/「让 dsh 实现 X」 | 拆成互不重叠的任务（scope 别交叉），每个写一份任务单（YAML 放在临时目录或 `.crew/specs/`）；`check` 过一遍；给用户看拆分和计划；确认后逐个 `dispatch <单> --yes --master <本会话名>`，**全部派完再** `wait <ID1> <ID2> …` |
| （等结果） | `wait` 最多等 9 分钟（`--timeout 540`，Bash 工具上限 10 分钟），`done: false` 就再 wait；结束后用人话汇报每个任务：状态、几轮、验收、审核结论和要点、warnings。细节用 `show <ID>`，审核全文在 `review.file` |
| 「待决定」/「失败」/「超时」 | 讲清卡在哪（`show` 的 rounds 和 reviews），给用户几个选项：`retry <ID> --note "<意见>"`（原实现方再来，自动返工次数重置）、`retry <ID> --implementer zcode`（换人，带接手包）、`continue`、你自己改、放弃。用户选了再做 |
| 「让 codex 审一下这个方案 / PRD / 文档」 | `review --doc <文件或飞书链接>`（可多个），按需加 `--focus "<这次重点>"`、`--rubric <清单文件>`；`wait <审核ID>`；把审核正文讲给用户（正文自由格式，别只念结论） |
| 「审一下我的改动 / 这个提交 / 这个分支」 | `review --uncommitted`、`--commit <提交>`、`--base <分支>`；某个 crew 任务再审一次用 `review --task <ID>`，想要不受上轮影响的意见加 `--fresh` |
| 「再让它改一下 …」 | `continue <ID> "<要求>"`（计划）→ 确认 → `--yes`；续接原会话，改完照常验收、审核；不自动返工 |
| 「问问它为什么这么写」 | `ask <ID> "<问题>"`（问实现方）或 `ask <ID> --reviewer "<问题>"`（问审核方）；同步返回，只读，不改任务状态 |
| 「合并吧」 | `merge <ID>`（计划，列出提交和改动）→ 确认 → `--yes`。主仓库要在基线分支上、没有未提交的已跟踪改动 |
| 「停掉」 | `cancel <ID>`，worktree 和记录都保留 |
| 「现在都什么情况」/ 新会话接手 | `status`（`--all` 含已合并、已取消）。会话 ID 不用你记，crew 记在 `.crew/runs/<ID>/sessions.json` |

返工是自动的：验收不过、改了范围外的文件、没改任何文件、审核说「要改」，crew 都会把原因（含审核全文）发回实现方的同一个会话，最多 2 轮（任务单 `max_rework` 可改）；审核说「阻塞」直接停在「待决定」。你不用在中间插手，等 wait 结果就行。

## 和 bigproj 联动

仓库是 bigproj workspace（有 `.bigproj/`）时：任务单写 `dev_record: <记录ID>` 或 `dispatch --dev-record new`，crew 会在开发交付表里更新那一行（任务状态、实际进展与产出、测试证据、CI 结果、会话名）。验收状态和验收人不碰，由人改。`--master` 按 bigproj 的会话命名「子项目-模块-任务-日期」写。

## 按需读的参考

- 每个命令的参数、输出、状态、运行记录目录、配置项：[references/operations.md](references/operations.md)
- 任务单字段和怎么写好验收命令、范围：[references/task-spec.md](references/task-spec.md)
- 报错和异常情况：[references/troubleshooting.md](references/troubleshooting.md)
