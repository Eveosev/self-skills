// 测试用的假 codex / dsh / zcode。按 FAKE_SCRIPT 里的步骤依次表演，输出格式照三家文档里的样子。
// 用法：由 fake-codex.mjs、fake-dsh.mjs、fake-zcode.mjs 调用 runFake(<cli>)。
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function load(p, d) {
  return p && existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : d;
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}

function nextStep(cli) {
  const script = load(process.env.FAKE_SCRIPT, {});
  const statePath = process.env.FAKE_STATE;
  const st = load(statePath, { counters: {}, sessions: {} });
  const n = st.counters[cli] || 0;
  st.counters[cli] = n + 1;
  const steps = script[cli] || [{}];
  const step = steps[Math.min(n, steps.length - 1)] || {};
  return { step, st, statePath, n };
}

function saveState(statePath, st) {
  if (statePath) writeFileSync(statePath, JSON.stringify(st));
}

function act(step, cwd, prompt) {
  if (step.smoke_write) {
    const m = /((?:dsh|zcode|c1)-[a-z0-9]{8})/.exec(prompt);
    if (m) writeFileSync(join(cwd, m[1].startsWith("c1") ? "crew-c1.txt" : "crew-smoke.txt"), m[1] + "\n");
  }
  for (const [p, c] of Object.entries(step.write || {})) {
    const f = join(cwd, p);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, c);
  }
  for (const p of step.delete || []) rmSync(join(cwd, p), { force: true, recursive: true });
  if (step.exec && process.env.FAKE_EXEC_OUT) {
    const r = spawnSync("bash", ["-c", step.exec], { cwd, encoding: "utf8" });
    appendFileSync(process.env.FAKE_EXEC_OUT, r.stdout);
  }
}

function sleepMs(ms) {
  if (ms) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function logCall(entry) {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\n");
}

export function runFake(cli) {
  const args = process.argv.slice(2);
  if (args.includes("--version")) {
    console.log(`${cli} fake 1.0`);
    return;
  }
  if (args.includes("--help")) {
    const helps = {
      codex: "Usage: codex exec [OPTIONS] [PROMPT]\n  --json\n  -o, --output-last-message <FILE>\n  --output-schema <FILE>\n  -s, --sandbox <MODE>\n  -C, --cd <DIR>\n  -m, --model <MODEL>\n  --skip-git-repo-check\n",
      dsh: process.env.FAKE_DSH_HELP === "env"
        ? "Usage: dsh --profile headless [options] [task...]\n  --json\n  --session-id <id>\n  -h, --help\n"
        : "Usage: dsh --profile headless [options] [task]\n  --json\n  --session-id <id>\n  --permission-mode <preset>\n  --approval-policy <ask|never>\n  --add-dir <dir>\n  --patch <file>\n",
      zcode: "Usage: zcode [options]\n  --prompt <text>\n  --cwd <dir>\n  --json\n  --resume <id>\n  --mode <plan|build|edit|yolo>\n",
    };
    console.log(helps[cli]);
    return;
  }
  const { step, st, statePath, n } = nextStep(cli);
  let cwd = process.cwd();
  let resume = null;
  let prompt = "";
  if (cli === "codex") {
    cwd = flag(args, "-C") || cwd;
    const ri = args.indexOf("resume");
    resume = ri >= 0 ? args[ri + 1] : null;
    prompt = readStdin();
  } else if (cli === "dsh") {
    resume = flag(args, "--session-id");
    prompt = readStdin();
  } else {
    cwd = flag(args, "--cwd") || cwd;
    resume = flag(args, "--resume");
    prompt = flag(args, "--prompt") || "";
  }
  const patch = cli === "dsh" ? flag(args, "--patch") : null;
  if (step.ignore_term) process.on("SIGTERM", () => {});
  logCall({ cli, n, pid: process.pid, args: args.map((a) => (a === prompt ? "<prompt>" : a)), cwd, resume, prompt: prompt.slice(0, 4000), patch: patch && existsSync(patch) ? readFileSync(patch, "utf8") : null, perm_env: process.env.DSH_PERMISSION_MODE || null });
  sleepMs(step.sleep_ms);
  const known = st.sessions[cli] || [];
  if (resume && (step.reject_resume || !known.includes(resume))) {
    saveState(statePath, st);
    if (cli === "dsh") {
      console.log(JSON.stringify({ type: "error", message: `no stored Session for ${resume}` }));
      console.error(`dsh: session_not_found: no stored Session for ${resume}`);
    } else if (cli === "zcode") console.error(`Error: session not found: ${resume}`);
    else console.error(`Error: session ${resume} not found`);
    process.exit(1);
  }
  const sid = resume || `${cli}-sess-${n + 1}-${Math.random().toString(36).slice(2, 6)}`;
  if (!known.includes(sid)) st.sessions[cli] = [...known, sid];
  saveState(statePath, st);
  act(step, cwd, prompt);
  const exit = step.exit || 0;
  if (cli === "codex" && step.net_error) {
    console.log(JSON.stringify({ type: "thread.started", thread_id: sid }));
    console.error("ERROR: Reconnecting... 5/5\nwarning: Falling back from WebSockets to HTTPS transport. request timed out");
    process.exit(1);
  }
  if (cli === "codex") {
    console.log(JSON.stringify({ type: "thread.started", thread_id: sid }));
    console.log(JSON.stringify({ type: "turn.started" }));
    let text;
    if (step.raw != null) text = step.raw;
    else if (args.includes("--output-schema") || step.verdict) text = JSON.stringify({ verdict: step.verdict || "pass", review: step.review || "看过了，没问题。", highlights: step.highlights || [] });
    else text = step.reply || "好的。";
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
    if (exit) console.log(JSON.stringify({ type: "turn.failed", error: { message: "boom" } }));
    else console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
    const o = flag(args, "-o");
    if (o) writeFileSync(o, text);
  } else if (cli === "dsh" && step.locked && resume) {
    console.error(`dsh: session "${resume}" is already owned by an active write handle`);
    process.exit(1);
  } else if (cli === "dsh" && step.net_error) {
    console.log(JSON.stringify({ type: "session", sessionId: sid }));
    console.error("dsh: TIMEOUT: Request timed out.");
    process.exit(1);
  } else if (cli === "dsh") {
    const reply = step.reply || "### 改了哪些文件\n- 见 diff\n\n### 跑了哪些命令、结果\n- 无\n\n### 没做完或被挡住的地方\n无";
    console.log(JSON.stringify({ type: "session", sessionId: sid, model: step.model || "deepseek-v4.1-flash-mb" }));
    console.log(JSON.stringify({ type: "text", text: reply }));
    if (process.env.FAKE_DSH_HELP === "env") {
      // 新版 dsh：结束原因在 status/turn_end，final 只带 text
      console.log(JSON.stringify({ type: "status", phase: "turn_end", turn: 1, reason: { kind: step.reason || (exit ? "error" : "completed") } }));
      console.log(JSON.stringify({ type: "final", text: reply }));
    } else console.log(JSON.stringify({ type: "final", sessionId: sid, reason: { kind: step.reason || (exit ? "error" : "completed") }, text: reply }));
  } else {
    if (step.tool_calls && process.env.CREW_ZCODE_ROLLOUT_DIR) {
      mkdirSync(process.env.CREW_ZCODE_ROLLOUT_DIR, { recursive: true });
      const calls = step.tool_calls.map((c, i) => ({ id: `call_${n}_${i}`, name: c.name, input: c.input }));
      writeFileSync(join(process.env.CREW_ZCODE_ROLLOUT_DIR, `model-io-${sid}.jsonl`), JSON.stringify({ response: { toolCalls: calls } }) + "\n");
    }
    const out = step.no_session ? { response: step.reply || "完成" } : { sessionId: sid, response: step.reply || "完成", usage: { total: 1 } };
    if (step.error) out.error = step.error;
    console.log(JSON.stringify(out));
    if (step.stderr) console.error(step.stderr);
  }
  process.exit(exit);
}
