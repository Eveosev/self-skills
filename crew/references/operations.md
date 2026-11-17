# 命令参考

```bash
node <skill 目录>/scripts/crew.mjs <命令> [参数] [--repo <仓库路径>]
```

每条命令输出一个 JSON 对象，`ok`、`command` 之外：出错时有 `error.code`、`error.message`、`error.hint`；会改东西的命令不加 `--yes` 时返回 `mode: "plan"` 和 `plan`，什么都不改。`warnings` 要转告用户，`next` 是建议的下一步。

## 状态

| state | label | 含义 | 下一步 |
|---|---|---|---|
| queued | 排队 | 等并发名额 | wait |
| implementing | 实现中 | 实现方在改 | wait |
| checking | 验收中 | crew 在跑范围检查和验收命令 | wait |
| reviewing | 审核中 | codex 在审 | wait |
| ready | 待合并 | 验收和审核都过了 | 讲给用户，确认后 merge |
| needs_decision | 待决定 | 自动返工用完、审核说阻塞、或额度用完 | 讲清卡点，让用户选 retry / continue / 放弃 |
| failed | 失败 | CLI 没跑起来、审核没给结论等 | 看 message 和日志，修好后 retry |
| timeout | 超时 | 一轮实现超过 timeout_minutes，进程组已杀 | retry（可以调大超时）或拆小 |
| cancelled | 已取消 | cancel 过 | retry 接着做，或放弃 |
| merged | 已合并 | — | — |
| done | 已完成 | 单独审核结束 | 讲审核正文 |

`stale`：状态还是进行中但后台进程已经没了（机器重启、被杀）。`show` 看最后一轮停在哪，用 `retry` 接着跑。

## doctor

`doctor [--smoke] [--only codex,dsh,zcode] [--reset-health <实现方>]`

不加参数只做静态检查：Node、git、三个 CLI 找不找得到、版本、`--help` 里有没有要用的参数、codex 配置的模型、dsh 的 provider 来源和 key 在不在（只报在不在，不读值）、zcode 的默认模型、TODO-C1 测没测、健康记录。每项 `{name, ok, detail, fix}`。

`--smoke` 在临时仓库里真跑一次（几分钟，用一点额度，先问用户）：

- codex：一次只读审核，确认拿得到结论；再用几种写法续接这个会话并让它写文件，看哪种写法下写不进去（TODO-C1）。结果 `probe.codex.resume_read_only` 和 `resume_sandbox_args`；测出来能保证只读，第二轮审核就续接原会话，否则开新会话附上一轮审核全文。
- dsh 另测一次越界写（往工作目录外写文件）：`probe.dsh.escalation.result` 为 `refused`（拒绝并正常结束，正常）、`hung`（卡住等审批直到超时，派工会超时）或 `allowed`（沙箱没生效，别用 dsh 派工）。
- dsh、zcode：让它建一个带随机串的文件，看文件到底出没出现；记下实际用的模型。zcode 只回复「完成」却没建文件，就是 TODO-C2 说的「headless 不调用工具」，`probe.zcode.usable: false`。dsh 的结果同时验证了 crew 生成的 `--patch`（TODO-C3）。

结果写进 `~/.crew/probe.json`，之后的命令自动按它走。`--reset-health dsh` 清掉「连续两次没改动、暂停使用」的标记。

## check

`check <任务单>`：只校验。返回 `spec`（规范化后的任务单）、`errors`（不为空就不能派）、`warnings`。字段见 task-spec.md。

## dispatch

`dispatch <任务单> [--master <会话名>] [--dev-record new|<记录ID>] [--yes]`

计划里有：实现方和选它的原因、worktree、分支、基线和提交、范围、验收、返工上限、超时。加 `--yes` 后：把 `/.crew/` 写进 `.git/info/exclude`，建 worktree 和分支 `crew/<id>`，拷任务单，需要时在 bigproj 开发交付表新建一行，在后台启动 worker，立即返回。同一个 id 只能派一次（`exists`），要接着做用 continue 或 retry。

后台流程：拿并发名额 → 实现（第 1 轮新会话）→ 检查 → 通过就提交到任务分支 → codex 审核 → 通过就 `ready`；任何一步不过就把原因发回实现方同一个会话返工，最多 `max_rework` 次。

检查的顺序：先在验收前取指纹判断实现方有没有改东西（`no_change`），再跑验收命令，**验收之后**再算改了哪些文件、有没有越界。所以验收命令在范围外写出的文件也算越界（`by_acceptance` 里单独列出），要么让它写到被 .gitignore 忽略的位置，要么改命令。提交前再查一次范围，检查之后才冒出来的越界文件会让这一轮停在「待决定」，不提交。没通过检查的轮次不提交，改动留在 worktree 里。

实现方跑完后，crew 会清掉它在同一进程组里留下的后台进程；还会核对 `.crew/runs/<ID>/task.json`、`request.json`、`.crew/config.json` 和 state.json 的关键字段有没有被它改过，改过就还原并警告。worktree 的路径只由任务 ID 推出，每次 add、commit、reset、clean 之前都确认它是一个完好的 crew worktree（`.git` 丢了的残留目录会让 git 往上找到主仓库，crew 会拒绝动手）。

## wait

`wait [<ID>...] [--timeout 540]`：不给 ID 就等所有进行中的。最多等 `--timeout` 秒（上限 590），返回 `done`（是否都停了）和每个的摘要。摘要字段：`state`、`label`、`implementer`、`round`、`rework_used`、`max_rework`、`verdict`、`message`、`review`（结论、要点、审核正文文件）、两个会话 ID、`warnings`。

## status

`status [--all]`：仓库里所有任务和审核的摘要，默认不含已合并和已取消（`hidden` 是藏起来的个数）。

## show

`show <ID> [--full]`：一个任务的全貌：每轮的实现（CLI、新会话还是续接、会话 ID、要求的和实际的模型、耗时）、检查结果（`no_change`、`violations`、每条验收的退出码、diff 统计、提交）、实现方报告；每轮审核（结论、要点、正文）；当前 diffstat 和提交列表；`sessions.json` 全文。报告和审核正文默认截断，`--full` 给全文。

## review

`review <对象> [--focus "<重点>"] [--rubric <文件>] [--fresh] [--id <审核ID>] [--master <会话名>]`

对象任选一种：

| 参数 | 审什么 | codex 拿到的材料 |
|---|---|---|
| `--task <ID>` | 某个 crew 任务的当前改动 | 任务单、相对基线的 diff；默认附上一轮审核（`--fresh` 不附） |
| `--base <分支>` | 当前分支相对某分支的改动 | `git diff <分支>...HEAD` |
| `--commit <提交>` | 一个提交 | `git show` |
| `--uncommitted` | 工作区里没提交的改动 | `git diff HEAD` 和未跟踪文件列表；没有改动报 `empty_diff` |
| `--doc <文件或飞书链接>`（可多个） | 方案、PRD、设计文档 | 文档全文；飞书链接先用 `lark-cli docs +fetch` 拉成 Markdown |
| `--path <路径>`（可多个） | 任意文件或目录 | 路径，codex 自己读 |

在后台跑，立即返回审核 ID（默认 `review-<时间>-<随机>`），用 `wait <审核ID>` 取结果，结束状态是 `done`。审核全文在 `.crew/runs/<审核ID>/reviews/1/review.md`。`--task` 审完会记到原任务的 `extra_reviews`，不改原任务状态；审核期间占住那个任务的锁，`continue`、`retry`、`ask` 会报 `busy`。已合并的任务不能 `--task` 审，用 `--commit <合并提交>`。

codex 在只读沙箱里跑。审 crew worktree（审核前是干净的）时如果它还是改了文件，crew 会还原并警告；审用户自己的工作区（`--uncommitted` 等）或者本来就有未提交改动的 worktree 时只警告、不还原。

## continue

`continue <ID> "<要求>" [--yes]`：续接实现方原来的会话追加修改，然后照常检查、提交、审核。只跑一轮，不自动返工；不过就停在「待决定」。任务在跑、已合并、worktree 不在时不行。

## ask

`ask <ID> [--reviewer] "<问题>" [--timeout <秒>]`：续接实现方（默认）或审核方的会话问一句，同步返回 `answer`。提问期间占住任务锁。只读：dsh 用 read-only 权限（新版 dsh 经环境变量 `DSH_PERMISSION_MODE`，旧版经 `--permission-mode`），zcode 用 `--mode plan`，codex 用只读沙箱；问完检查 worktree：原本是干净的就还原改动，原本就有没提交的改动就只警告。不改任务状态。问答记在 `.crew/runs/<ID>/asks/<时间>/`。codex 续接能不能保证只读要等 TODO-C1 测过，没测时会给警告。

## retry

`retry <ID> [--implementer dsh|zcode] [--note "<意见>"] [--yes]`：待决定、失败、超时、取消、stale 之后再来。自动返工次数重新计。

- 不换实现方：续接原会话，发上次的失败原因和 `--note`。
- 换实现方：给新实现方开新会话，第一条消息是接手包（任务单、上一轮报告、当前 diff、验收结果、审核全文、`--note`）。旧实现方记进 `sessions.json` 的 `previous_implementers`。

## merge

`merge <ID> [--force] [--yes]`：把 `crew/<ID>` 用 `--no-ff` 合回基线分支，删 worktree 和分支，运行记录保留，状态记为已合并，bigproj 开发交付改成已完成。不推送。

检查（不满足就报错，什么都不动）：

| 条件 | 报错 | `--force` 能跳过吗 |
|---|---|---|
| 状态是「待合并」 | `not_ready` | 能 |
| 分支头还是审核通过时的那个提交 | `branch_moved` | 能 |
| worktree 里没有未提交的改动（没通过检查的那轮会留在这里，删 worktree 会丢） | `worktree_dirty`，`details.files` 列出文件 | **不能** |
| 主仓库没有没收尾的合并 | `merge_in_progress` | 不能 |
| 主仓库当前在基线分支上，没有未提交的已跟踪改动 | `wrong_branch` / `dirty` | 不能 |

有冲突就撤销这次合并并报 `merge_conflict`。合并成功后只用不带 `--force` 的 `git worktree remove` 删 worktree；删不掉就留着（连同分支），在 `warnings` 里说明，状态记 `worktree_left: true`。

## cancel

`cancel <ID>`：worker 还在就给它发 SIGTERM，它会先 SIGTERM 正在跑的 CLI 整个进程组，8 秒后还在就 SIGKILL，确认没了再记成已取消；worker 已经没了就由 cancel 自己收拾残留的进程组。worktree、分支、记录都保留，可以 retry。任务已经停在待合并、待决定、失败或超时时，`cancel` 就是放弃（不合并），同样保留 worktree 和分支。

## version

`version`：脚本版本、skill 目录、文件是否齐全（`complete`、`missing`）。

## 运行记录

```
<仓库>/.crew/
  index.json                       所有任务一览（状态、两个会话 ID）
  worktrees/<ID>/                  任务的 worktree
  slots/                           并发名额
  runs/<ID>/
    task.yaml  task.json           原始任务单、规范化后的任务单
    state.json                     状态、轮次、消息、警告、历史
    sessions.json                  实现方和审核方的会话 ID、模型、每轮记录、被替换的会话
    request.json                   这次 worker 要做什么（dispatch / continue / retry / review）
    worker.log  worker.out.log     worker 日志
    dsh-patch.yml                  crew 给 dsh 生成的模型覆盖（有的话）
    rounds/<n>/
      prompt.md  events.jsonl  stderr.log  run.json  report.md
      handoff/                     续接被拒后开新会话的那次调用
      acceptance/<k>.out.log  <k>.err.log
      check.json  diff.patch  diffstat.txt  commit
    reviews/<n>/
      prompt.md  events.jsonl  stderr.log  run.json  review.json  review.md
```

会话 ID 一拿到就写进 `sessions.json`，不等运行结束。新的 Claude 会话接手时读 `status` 和 `show` 就够了。

锁和名额文件里记的是持有进程的 PID；crew 判断它还活着时会核对那个 PID 确实是 crew 自己的进程（`ps` 看命令行），所以重启后 PID 被别的程序复用也不会把任务卡成「在跑」。所有 ID 都要符合「小写字母、数字、. _ -，最长 63」，否则报 `bad_id`。

被 crew 启动的进程（实现方、审核方、验收命令）都带环境变量 `CREW_INSIDE=<ID>`，在里面运行 crew 只能 `check`、`status`、`show`、`version` 和不带 `--smoke` 的 `doctor`，其他命令报 `nested`。这只防误用，不防故意绕过。

## 配置

默认值 ← `~/.crew/config.json` ← `<仓库>/.crew/config.json`，后面的覆盖前面的。常用项：

| 键 | 默认 | 说明 |
|---|---|---|
| `worktree_dir` | `.crew/worktrees` | 任务 worktree 放哪；可以写仓库外的绝对路径（桌面端的文件选择框选不了隐藏目录 `.crew` 时用）。改它之前先把在跑的任务收尾，已有任务按新路径找不到 worktree |
| `max_parallel` | 3 | 全仓库同时跑的实现任务数 |
| `per_implementer_parallel` | `{dsh: 3, zcode: 2}` | 每个实现方的上限 |
| `max_rework` / `timeout_minutes` | 2 / 30 | 任务单没写时的默认值 |
| `review_timeout_minutes` / `acceptance_timeout_minutes` / `ask_timeout_minutes` | 20 / 15 / 8 | |
| `default_implementer` | dsh | `auto` 时先选谁 |
| `codex.bin` / `model` / `effort` / `extra_args` | codex / 用 config.toml | |
| `codex.review_resume` | null | null 按 doctor --smoke 结果；true / false 强制 |
| `dsh.bin` / `launcher_args` / `patch_args` | dsh / `["--profile","headless"]` / `["--patch","{patch}"]` | dsh 改了参数时改这里 |
| `codex.network_retries` / `network_retry_delays_s` | 4 / `[30,60,120,240]` | codex 报网络错误（Reconnecting…、request timed out、TLS 断开等）时整次重跑的次数和等待秒数；codex 内置 provider 的重试参数不能用 `-c` 改，所以放在 crew 这层 |
| `zcode.bin` / `zcode.mode` | 自动找 App 里的 zcode.cjs / build | ZCode 3.17.2 的 CLI 找不到自带 provider 配置时，`bin` 指向 `~/.crew/zcode-shim/zcode.cjs`（require App 里的原文件，旁边 `provider/` 软链到 `ZCode.app/Contents/Resources/config/provider`）；headless 下 build 模式没有审批客户端、写不了文件时，`mode` 设 `yolo`。yolo 没有沙箱：crew 每轮从 zcode 会话记录取工具调用，写文件类工具写到 worktree 外算越界，shell 命令全部交给 codex 审核 |
| `dsh.permission_via` / `permission_mode` / `approval_policy` | auto / workspace-write / never | 权限怎么传：auto 看 headless `--help` 有没有 `--permission-mode`，有就传参数，没有（dsh 0.2.1-rc.5 起）就设环境变量 `DSH_PERMISSION_MODE`；环境变量方式下审批跟着权限走，`approval_policy` 不生效 |
| `dsh.provider_source` / `provider_entry_ids` | `~/.dsh/profiles/desktop/cordis.patch.yml` / `["llm-pi-ai"]` | 从哪拷 provider 定义；设成 null 就用 headless 自带的默认 |
| `dsh.provider` / `model` / `reasoning_effort` | llm-center / deepseek-v4.1-flash-mb / max | 任务单没写模型时用 |
| `dsh.api_key_env` | LLM_CENTER_API_KEY | doctor 只检查它在不在（环境变量或 `~/.dsh/.env`） |
| `zcode.bin` / `mode` / `ask_mode` | 自动找 / build / plan | |
| `bigproj.script` | 自动找 | bigproj 脚本路径 |

环境变量（测试或临时换可执行文件）：`CREW_HOME`（默认 `~/.crew`）、`CREW_CODEX_BIN`、`CREW_DSH_BIN`、`CREW_ZCODE_BIN`、`CREW_BIGPROJ_SCRIPT`、`CREW_LARK_BIN`、`CREW_DSH_PROVIDER_SOURCE`。

会话标题：实现会话的第一条消息第一行是 `[crew] <卡名>`，审核是 `[crew 审核] <卡名> · 第 N 轮`；dsh、zcode、codex 桌面端按它给会话起名。
