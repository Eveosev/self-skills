#!/usr/bin/env node
// crew：让 Claude Code 调度 codex（审核）、dsh 和 zcode（实现）。用法见 SKILL.md 和 references/operations.md。
// 输出总是一个 JSON 对象；ok=false 时看 error.message 和 error.hint。
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, cancel, check, cont, dispatch, merge, retry, review, show, status, wait } from "./commands.mjs";
import { doctor } from "./doctor.mjs";
import { CrewError, VERSION } from "./lib/util.mjs";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REQUIRED = ["SKILL.md", "references/operations.md", "references/task-spec.md", "scripts/worker.mjs", "scripts/lib/adapters.mjs"];

function version() {
  const missing = REQUIRED.filter((f) => !existsSync(join(SKILL_DIR, f)));
  return { version: VERSION, skill_dir: SKILL_DIR, complete: missing.length === 0, missing, ok: missing.length === 0 };
}

const COMMANDS = { doctor, check, dispatch, wait, status, show, review, continue: cont, ask, retry, merge, cancel, version, help };
const READ_ONLY = new Set(["check", "status", "show", "version", "help"]);
const REPEATABLE = new Set(["doc", "path"]);
const BOOLEAN = new Set(["yes", "smoke", "full", "all", "fresh", "force", "implementer-role", "reviewer", "uncommitted", "help"]);

const USAGE = {
  doctor: "doctor [--smoke] [--only codex,dsh,zcode] [--reset-health <实现方>]   检查三个 CLI；--smoke 真跑一次测待测项",
  check: "check <任务单.yaml>                          只校验任务单",
  dispatch: "dispatch <任务单.yaml> [--master <会话名>] [--dev-record new|<记录ID>] [--yes]   派工（后台运行，立即返回）",
  wait: "wait [<ID>...] [--timeout 540]                等结果，最多 9 分钟一次",
  status: "status [--all]                               所有任务和审核一览",
  show: "show <ID> [--full]                             一个任务的轮次、验收、审核、会话",
  review: "review (--task <ID> | --base <分支> | --commit <提交> | --uncommitted | --doc <文件或飞书链接>... | --path <路径>...) [--focus <要求>] [--rubric <文件>] [--fresh]",
  continue: 'continue <ID> "<要求>" [--yes]                 续接实现方会话追加修改',
  ask: 'ask <ID> [--reviewer] "<问题>"                  续接实现方（默认）或审核方的会话问一句，只读',
  retry: "retry <ID> [--implementer dsh|zcode] [--note <意见>] [--yes]   待决定或失败后再来一轮",
  merge: "merge <ID> [--force] [--yes]                   合回基线分支，删 worktree",
  cancel: "cancel <ID>                                    停掉任务，保留 worktree 和记录",
  version: "version                                        脚本版本、skill 目录是否完整",
};

function help() {
  return { usage: Object.values(USAGE), note: "所有命令都可以加 --repo <仓库路径>，不加就用当前目录所在的仓库。会改东西的命令（dispatch、continue、retry、merge）不加 --yes 只出计划。" };
}

function parseArgs(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      args.push(a);
      continue;
    }
    let key = a.slice(2);
    let val;
    const eq = key.indexOf("=");
    if (eq >= 0) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (BOOLEAN.has(key)) val = true;
    else if (key === "implementer" && (i + 1 >= argv.length || argv[i + 1].startsWith("--") || !["dsh", "zcode"].includes(argv[i + 1]))) val = true;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) val = argv[++i];
    else val = true;
    if (REPEATABLE.has(key)) (opts[key] = opts[key] || []).push(val);
    else opts[key] = val;
  }
  return { args, opts };
}

function print(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  process.exitCode = code;
}

async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 18) return print({ ok: false, error: { code: "node_too_old", message: `需要 Node 18 以上，现在是 ${process.versions.node}` } }, 1);
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") return print({ ok: true, ...help() });
  const fn = COMMANDS[cmd];
  if (!fn) return print({ ok: false, error: { code: "unknown_command", message: `没有这个命令：${cmd}`, hint: `可用：${Object.keys(COMMANDS).join("、")}` } }, 1);
  const { args, opts } = parseArgs(rest);
  if (opts.help) return print({ ok: true, usage: USAGE[cmd] || "" });
  // 被 crew 派出去的实现方、审核方（以及验收命令）只能看，不能再派工
  if (process.env.CREW_INSIDE && !(READ_ONLY.has(cmd) || (cmd === "doctor" && !opts.smoke && !opts["reset-health"]))) {
    return print({ ok: false, command: cmd, error: { code: "nested", message: `你正在 crew 任务 ${process.env.CREW_INSIDE} 里运行，不能再用 crew ${cmd}。`, hint: "实现方只做任务单里的事；要拆子任务或要审核，在最终报告里写出来，交给调度方决定。" } }, 1);
  }
  try {
    const result = await fn(opts, args);
    print({ ok: result.ok !== false, command: cmd, ...result });
  } catch (e) {
    if (e instanceof CrewError) print({ ok: false, command: cmd, error: { code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}), ...(e.details ? { details: e.details } : {}) } }, 1);
    else print({ ok: false, command: cmd, error: { code: "internal", message: e && e.stack ? e.stack.split("\n").slice(0, 5).join(" | ") : String(e) } }, 2);
  }
}

main();
