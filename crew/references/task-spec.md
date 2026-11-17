# 任务单

一个实现任务一份任务单，YAML 或 JSON。`crew check <文件>` 只校验不派工。缺 `id`、`goal`、`scope`、`acceptance` 中任何一个都不派。

## 完整示例

```yaml
id: runtime-loop-cancel          # 必填。任务 ID，也是分支名 crew/<id> 和 worktree 目录名；小写字母、数字、. _ -
title: 给 loop 加取消             # 给人看的名字，默认等于 id
goal: |                          # 必填。做成什么样，写成能检验的结果
  loop 运行中收到 cancel 后在下一个 step 前退出，状态记为 cancelled；
  已经派出的 step 跑完再退出，不再派新 step。
implementer: dsh                 # dsh、zcode 或 auto（默认 auto，等于 dsh）
base: main                       # 从哪个分支开，默认主仓库当前分支；merge 也合回这里
scope:                           # 必填。允许改的路径；改了别的算越界
  - src/loop/**
  - tests/loop/**
context:                         # 实现方开工前要读的文件（相对仓库根）
  - docs/runtime/11 MVP实施文档.md
  - src/loop/runner.rs
acceptance:                      # 必填。crew 在 worktree 里逐条跑，全部退出码 0 才算通过
  - cargo test -p loop
  - run: cargo clippy -p loop -- -D warnings
    name: clippy                 # 可选，显示用
    timeout_minutes: 10          # 可选，单条命令超时，默认 15
constraints:                     # 不许做的事，原样写进提示
  - 不改公开接口 LoopContract
  - 不加新依赖
timeout_minutes: 30              # 整个任务每轮实现的超时，默认 30，最多 240
max_rework: 2                    # 自动返工上限，0 到 5，默认 2
model:                           # 可选
  implementer: llm-center/deepseek-v4.1-flash-mb   # 只对 dsh 有效（provider/模型 或 只写模型）
  effort: max                                       # dsh 的推理强度
  reviewer: gpt-6.1-sol                             # codex 审核用的模型，默认用 ~/.codex/config.toml
  reviewer_effort: high
skills: [rust-style]             # 点名让实现方用它自己装的哪些 skill
review:
  focus: 重点看取消信号的检查时机和测试是否覆盖「取消后不再派新 step」
  rubric: docs/review/rust-checklist.md   # 审核清单文件（相对仓库根）
dev_record: rec...               # 可选：bigproj 开发交付表里的记录 ID；写 new 就新建一行
notes: 之前在 runner.rs:120 附近试过一次，取消检查放错了位置   # 给实现方的补充说明
```

`model` 也可以直接写成字符串，等于 `model.implementer`。不认识的字段会给警告，并原样带给实现方。

## 怎么写好

**goal 写结果，不写过程。** 「cancel 后在下一个 step 前退出，状态记为 cancelled」比「给 loop 加取消功能」好：实现方知道做到什么程度，codex 审核也有标准可对。

**scope 尽量窄。** crew 用它判断越界：实现方改了 scope 以外的文件，这一轮就算失败，返工时会列出越界文件。写法：

| 写法 | 匹配 |
|---|---|
| `src/loop` | 这个目录下所有文件（也匹配同名文件） |
| `src/loop/**` | 同上 |
| `src/*.rs` | src 下一层的 .rs，不含子目录 |
| `tests/**/*_test.rs` | tests 下任意深度的 `_test.rs` |
| `*.{json,yaml}` | 仓库根的 json 和 yaml |

`**`、`*`、`.` 等于不设范围，check 会警告。要改 `Cargo.toml`、`package.json` 这类文件就明确列出来。并行的几个任务 scope 不要交叉，否则合并时容易冲突。

**acceptance 要能自动判对错。** 每条是一个 shell 命令（`bash -c`，工作目录是 worktree），退出码 0 算过。好的验收命令：跑相关测试、类型检查、lint、`grep -q` 检查关键产物、一个小脚本对比输出。不要用需要交互、联网或要人看的命令。实现方报告里说「测过了」不算数，只认这里的结果。命令里可以用环境变量 `CREW_TASK`、`CREW_WORKTREE`、`CREW_ROUND`。

验收命令应该在实现完成前是失败的。全新功能可以先让实现方写测试，验收就是跑这个测试文件：`cargo test -p loop cancel_`；但要在 goal 里写清楚测试要覆盖什么，否则它可能写一个空测试。

**context 给够但别全给。** 列实现方必须读的设计文档和关键源码；AGENTS.md 不用列，实现方会自己读。

**一个任务一件事。** 改动超过几百行、要跨好几个模块的，拆成几个任务按顺序派（后一个的 base 写前一个合并后的分支），或者先派一个「搭骨架」的任务。

## 选哪个实现方

| | dsh | zcode |
|---|---|---|
| 模型 | 能按任务指定（`model.implementer`），默认读 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 llm-center 配置 | 只能用 ZCode App 里设的默认模型，任务单里写了也不生效（会给警告） |
| 沙箱 | 有，只能写 worktree，默认不联网 | 没有文件沙箱，crew 事后检查主工作区 |
| 续接 | `--session-id`，只能在原 worktree | `--resume`，会话绑定工作目录 |
| 适合 | 大多数任务 | 用户点名、想要 GLM 的另一版、dsh 做不好时换人、并行分担 |

## 审核方

codex 不用写在任务单里，每个任务验收通过后都会审。审核的要求写在 `review.focus`（这次看什么）和 `review.rubric`（按哪份清单看）里；都不写时按默认看正确性、边界条件、测试覆盖和有没有越出任务范围。
