# 报错和异常

先看 `error.code` 和 `error.hint`；任务层面的问题看 `crew show <ID>` 的 `message`、`warnings`、最后一轮的 `run.reason` 和 `.crew/runs/<ID>/worker.log`。

## 命令报错

| code | 原因 | 怎么办 |
|---|---|---|
| `not_git` | 当前目录不在 git 仓库里 | 到要开发的仓库里跑，或加 `--repo` |
| `bad_spec` | 任务单缺 id、goal、scope 或 acceptance，或字段值不对 | 按 `details.errors` 补齐；先 `check` |
| `bad_yaml` / `bad_json` | 任务单格式不对 | crew 只认 YAML 的常用子集（映射、列表、`|` 多行、`[a, b]`）；复杂的就写 JSON |
| `exists` / `branch_exists` | id 用过了 | 换 id；要接着做原来的任务用 continue 或 retry |
| `cli_missing` | 找不到 codex、dsh 或 zcode | 按 hint 装，或在 `~/.crew/config.json` 里写 `bin` 的完整路径 |
| `busy` | 任务还在跑 | `wait`；确实要停就 `cancel` |
| `not_ready` | 合并时任务不是「待合并」 | 先讲清楚状态；用户自己看过、确认要合才加 `--force` |
| `wrong_branch` / `dirty` | 主仓库不在基线分支上，或有未提交的已跟踪改动 | 告诉用户，由用户切分支或提交；不要替用户 stash |
| `worktree_dirty` | 合并时任务 worktree 里还有没提交的改动（没通过检查的那轮） | 把 `details.files` 讲给用户：要这些改动就 `continue` 让实现方收尾，不要就由用户自己清掉。`--force` 也跳不过，crew 不会替用户丢改动 |
| `branch_moved` | 审核通过之后任务分支又有了新提交 | `review --task <ID>` 重审；用户确认后才 `--force` |
| `merge_in_progress` | 主仓库里有用户自己没收尾的合并 | 让用户先完成或放弃 |
| `no_worktree` | worktree 不在了，或者 `.git` 丢了成了残留目录 | crew 不会在里面动手（否则 git 会落到主仓库）。让用户检查那个目录；改动还在分支上的话用 `review --commit` 审、手动合 |
| `bad_id` | ID 不合法 | 只能用小写字母、数字和 . _ - |
| `nested` | 在 crew 派出去的进程里调用了 crew | 实现方、审核方不该派工；把需要拆的子任务写进报告 |
| `merge_conflict` | 基线在派工后有了冲突的新提交，合并已撤销 | 让用户选：自己在主仓库 `git merge crew/<ID>` 解决冲突，或基于新基线用新 id 重新派 |
| `empty_diff` | `review --uncommitted` 等没有改动可审 | 确认审的对象 |
| `feishu_fetch_failed` / `lark_cli_missing` | 拉不下飞书文档 | `lark-cli auth status`；缺权限按 lark-cli 的 hint 授权（链接放回复最后）；或让用户导出成本地文件再 `--doc <文件>` |
| `ask_failed` | 续接提问没成功 | 看 `details.dir` 里的 stderr.log；会话可能被对方 CLI 清掉了 |
| `unknown_run` | 没有这个 ID | `status --all` |

## 任务卡住或结果不对

**实现方说做完了，但「没有任何改动」。** crew 用 git 判断，不信报告。多半是 CLI 在无交互模式下没调用工具（zcode 最常见，TODO-C2），或者把改动写到了别的目录。连续两次都这样，crew 会把这个实现方标为暂停。先跑 `doctor --smoke --only <它>` 确认，再决定换实现方还是 `doctor --reset-health <它>`。

**越界。** `show` 的 `violations` 列出范围外的文件。确实需要改就和用户确认后把路径加进 scope，用新 id 重新派；否则返工时 crew 已经告诉它了。`by_acceptance` 里的是跑验收命令时写出来的（比如格式化工具、快照、日志文件），不是实现方的错：改验收命令，或者把产物路径加进 .gitignore。

**「实现方运行期间 crew 的记录文件被改了，已还原」。** 实现方（多半是没有文件沙箱的 zcode）碰了 `.crew/` 下的文件。crew 已经还原；经常出现就别再给它派活，或者在任务单 constraints 里再强调一次。

**验收一直不过。** 看 `rounds/<n>/acceptance/<k>.err.log`。先排除验收命令本身的问题：在 worktree 里能不能跑（依赖没装、要联网、路径写错）。命令有问题就是任务单的问题，和用户说清楚后重新派，别让实现方反复返工。

**审核一直「要改」。** 读 `reviews/<n>/review.md`。如果审核意见超出了任务范围（比如要求重构别处），这是任务拆分的问题，告诉用户，由用户决定是另开任务还是放宽范围。

**审核「阻塞」。** codex 认为方向或需求有问题。原样把审核正文讲给用户，这是要人拍板的事。

**超时。** 一轮实现超过 `timeout_minutes`，crew 杀掉了整个进程组。看 `rounds/<n>/events.jsonl` 最后在干什么：卡在等待交互（权限、确认）说明参数不对；一直在干活说明任务太大，拆小或调大超时再 retry。

**限流、额度用完。** 状态停在「待决定」，message 里有说明。等一会儿 retry，或换实现方。

**stale。** 后台 worker 没了（机器重启、进程被杀）。`show` 看停在哪一轮，`retry` 接着来；worktree 里已有的改动会保留。

**续接被拒。** 会话找不到、工作目录对不上时，crew 自动开新会话并发接手包，旧会话记进 `sessions.json` 的 `replaced`，不用处理。

**模型不对。** `show` 的 `run.model` 里有要求的和实际的。zcode 只能用 App 里的默认模型，要换在 App 里换。dsh 不对时检查 `dsh.provider_source` 指向的文件和 `doctor` 里 dsh 的几项。

**doctor 说 dsh 的 headless --help 里没有 --permission-mode。** dsh 0.2.1-rc.5 起改用环境变量 `DSH_PERMISSION_MODE`，crew 默认（`dsh.permission_via: auto`）会自动切过去，doctor 里写明「权限用环境变量」就没问题。要是 doctor 说 `--dump-config` 里也没看到它，说明 dsh 又改了权限方式，查 `dsh --profile headless --dump-config` 的 sandbox-policy 读什么，再在 `~/.crew/config.json` 写 `dsh.permission_via`。

**zcode 报「无法定位 CLI ZCode Built-in Provider Config」。** ZCode 3.17.2 自带 CLI 的路径 bug：它在 `glm/provider/` 和根目录 `/config/provider/` 找，文件实际在 `Contents/Resources/config/provider/`。按 operations.md 配置项表里 `zcode.bin` 那行建垫片。

**zcode 回复「No permission client configured for Write/Bash」。** headless 的 build 模式没人审批，写操作全被拒。`zcode.mode` 设 `yolo`（没有沙箱，靠 crew 的工具调用审计和 codex 审核把关），或者别用 zcode。

**dsh 报没有 key。** headless 不读桌面端保存的凭证。让用户自己把 `LLM_CENTER_API_KEY=<key>` 写进 `~/.dsh/.env` 并 `chmod 600`，或在启动 Claude Code 的 shell 里 export。不要让用户把 key 贴进对话，也不要替用户写。

**审核方改了文件。** codex 应该只读。审 crew worktree 时 crew 已经还原；审用户工作区时只警告，让用户自己 `git status` 看。经常发生就说明 codex 的只读参数没生效，跑 `doctor --smoke --only codex`。

## 待测项（第一次在 Mac 上用时由 doctor --smoke 测）

- **TODO-C1**：`codex exec resume` 能不能保证只读。测出来之前，第二轮审核开新会话并附上一轮审核全文；`ask --reviewer` 会给警告。
- **TODO-C2**：官方 zcode CLI 无交互时用不用 App 的默认模型、会不会真的调用工具。
- **TODO-C3**：dsh `--profile headless --patch <crew 生成的文件>` 能不能用上 llm-center 的模型。

结果在 `~/.crew/probe.json`。CLI 升级后可以重测。
