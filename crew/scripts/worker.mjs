#!/usr/bin/env node
// 后台 worker：一个任务（或一次审核）一个进程，由 crew dispatch / continue / retry / review 启动。
// 流程：实现 → 范围检查 → 验收 → 提交 → 审核 → 返工（最多 max_rework 次）→ 待合并 / 待决定。
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { adapter, dshPatch, isNetworkError, zcode } from "./lib/adapters.mjs";
import { updateDevRecord } from "./lib/bigproj.mjs";
import { loadConfig } from "./lib/config.mjs";
import { changedFiles, commitAll, diffVsBase, fingerprint, git, isCrewWorktree, mainStatus, scopeViolations, statusEntries } from "./lib/git.mjs";
import { runProcess } from "./lib/proc.mjs";
import { continuePrompt, handoffPrompt, implementPrompt, parseReview, REVIEW_SCHEMA, reviewPrompt, revisionPrompt } from "./lib/prompts.mjs";
import {
  acquireLock,
  acquireSlot,
  addHistory,
  loadSessions,
  loadState,
  noteImplementerResult,
  refreshIndex,
  releaseLock,
  releaseSlot,
  runDir,
  saveState,
  updateSessions,
  worktreePath,
} from "./lib/runs.mjs";
import { head, killGroupAndWait, nowIso, readJSON, readText, tail, VERDICT_LABEL, writeJSON, writeText } from "./lib/util.mjs";

const argv = process.argv.slice(2);
const arg = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : null;
};
const ROOT = arg("--root");
const ID = arg("--id");
if (!ROOT || !ID) {
  console.error("用法：worker.mjs --root <仓库> --id <任务ID>");
  process.exit(2);
}
const DIR = runDir(ROOT, ID);
// 实现方、审核方和验收命令都从这里继承环境变量。crew.mjs 看到它就不让再派工，防止套娃。
process.env.CREW_INSIDE = ID;
const config = loadConfig(ROOT);
const req = readJSON(join(DIR, "request.json"), {});
// 任务的 worktree：只由任务 ID 推出来，不用 state.json 里记的
const WT = worktreePath(ROOT, config, ID);
let slot = null;
let childPid = null;
let stopping = false;
let lastTouch = 0;
let extraLocks = [];

// 每次 add / commit / reset / clean 之前都要确认 WT 还是一个正常的 crew worktree，
// 不然 git 会往上找到主仓库，把操作落到用户的工作区上。
function assertWorktree() {
  if (!isCrewWorktree(ROOT, WT, WT)) throw new Error(`${WT} 不是一个完好的 crew worktree（.git 丢了或被换了），为了不误动主仓库，crew 停下了。`);
}

function log(msg) {
  mkdirSync(DIR, { recursive: true });
  appendFileSync(join(DIR, "worker.log"), `${nowIso()} ${msg}\n`);
}

function state() {
  return loadState(ROOT, ID);
}

function set(patch) {
  const s = saveState(ROOT, ID, patch);
  refreshIndex(ROOT);
  return s;
}

function touch() {
  const n = Date.now();
  if (n - lastTouch > 5000) {
    lastTouch = n;
    saveState(ROOT, ID, { last_event_at: nowIso() });
  }
}

function safeFingerprint(dir) {
  try {
    return existsSync(dir) ? fingerprint(dir) : null;
  } catch {
    return null;
  }
}

function warn(msg) {
  const s = state();
  saveState(ROOT, ID, { warnings: [...(s.warnings || []), msg] });
  log(`警告：${msg}`);
}

function cancelled() {
  return stopping || existsSync(join(DIR, "cancel"));
}

// 杀掉正在跑的 CLI（整个进程组），确认它真的没了再返回
async function killChild() {
  const pid = childPid;
  if (!pid) return;
  await killGroupAndWait(pid, 8000);
}

function dev(fields) {
  const s = state();
  if (!s.dev_record) return;
  const r = updateDevRecord(config, ROOT, s.dev_record, fields, s.id);
  if (!r.ok && !r.skipped) warn(`更新 bigproj 开发交付失败：${r.error}`);
}

function finalize(st, message, extra = {}) {
  if (st === "ready" && existsSync(WT)) {
    // 记下审核通过的那个提交：merge 时分支头要是它，否则说明之后又有人动过
    const sha = git(["rev-parse", "HEAD"], WT, { allowFail: true });
    if (sha.ok) extra = { ready_commit: sha.out, ...extra };
  }
  set({ state: st, message, finished_at: nowIso(), pid: null, child_pid: null, ...extra });
  addHistory(ROOT, ID, { event: st, message });
  log(`结束：${st} ${message}`);
  if (st === "ready") dev({ 阻塞状态: "正常", 下一步动作: `待合并：crew merge ${ID} --yes` });
  else if (["needs_decision", "timeout", "failed"].includes(st)) dev({ 阻塞状态: "阻塞", 下一步动作: message });
}

async function onSignal() {
  if (stopping) return;
  stopping = true;
  await killChild();
  finalize("cancelled", "已取消（工作目录和记录都保留）");
  cleanup();
  process.exit(0);
}
process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);

function cleanup() {
  releaseSlot(ROOT, slot);
  for (const id of extraLocks) releaseLock(ROOT, id);
  releaseLock(ROOT, ID);
  refreshIndex(ROOT);
}

// 实现方（尤其是没有文件沙箱的 zcode）可能碰到 .crew/ 下 crew 自己的记录。
// 运行前后各拍一张，被改了就还原并提醒。state.json 只看关键字段（其他字段 worker 自己在写）。
const STATE_KEYS = ["worktree", "branch", "base", "base_commit", "implementer", "kind"];
function snapshotCrewFiles() {
  const files = [join(DIR, "task.json"), join(DIR, "request.json"), join(ROOT, ".crew", "config.json")];
  const st = readJSON(join(DIR, "state.json"), {});
  return { files: files.map((f) => [f, readText(f, null)]), state: Object.fromEntries(STATE_KEYS.map((k) => [k, st[k]])) };
}
function restoreCrewFiles(snap) {
  const touched = [];
  for (const [f, text] of snap.files) {
    const now = readText(f, null);
    if (now === text) continue;
    touched.push(f.slice(ROOT.length + 1));
    if (text == null) rmSync(f, { force: true });
    else writeText(f, text);
  }
  const st = readJSON(join(DIR, "state.json"), {});
  const bad = STATE_KEYS.filter((k) => JSON.stringify(st[k]) !== JSON.stringify(snap.state[k]));
  if (bad.length) {
    saveState(ROOT, ID, snap.state);
    touched.push(`state.json（${bad.join("、")}）`);
  }
  if (touched.length) warn(`实现方运行期间 crew 的记录文件被改了，已还原：${touched.join("、")}。`);
}

// ---------------- 调一次 CLI ----------------

// 审核方 CLI：默认 codex；config.reviewer_cli 可临时切到 zcode（例如 codex 额度用完时，payne 2026-11-19 同意）。
function reviewerCli() {
  const c = String(config.reviewer_cli || "codex");
  return c === "zcode" ? "zcode" : "codex";
}

async function callAgent({ cli, purpose, mode, sessionId, prompt, dir, spec, cwd, timeoutMin, model, effort, onSession }) {
  const a = adapter(cli);
  const bin = a.bin(config);
  writeText(join(dir, "prompt.md"), prompt);
  const files = { lastMessagePath: null, schemaPath: null, patchPath: null };
  let requested = null;
  if (cli === "codex") {
    files.lastMessagePath = join(dir, "last-message.txt");
    rmSync(files.lastMessagePath, { force: true });
    if (purpose === "review" && mode !== "resume") {
      files.schemaPath = join(dir, "review-schema.json");
      writeJSON(files.schemaPath, REVIEW_SCHEMA);
    }
    requested = model || config.codex.model || "（codex 配置的默认模型）";
  } else if (cli === "dsh") {
    const p = dshPatch(spec, config);
    if (p.warning) warn(p.warning);
    if (p.patch) {
      files.patchPath = join(dir, "dsh-patch.yml");
      writeText(files.patchPath, p.patch);
    }
    requested = p.model || "（dsh headless 默认模型）";
  } else if (cli === "zcode") {
    requested = "（ZCode App 里设的默认模型）";
    if (spec && spec.model && spec.model.implementer) warn(`官方 zcode CLI 不能按任务选模型，任务单里的 model.implementer（${spec.model.implementer}）被忽略。`);
  }
  let built = a.build({ config, mode, sessionId, cwd, prompt, purpose, model, effort, ...files, skipGitCheck: false });
  const shown = built.args.map((x) => (x === prompt ? "<prompt.md>" : x));
  const started = Date.now();
  let captured = null;
  const snap = purpose === "implement" ? snapshotCrewFiles() : null;
  const netCfg = cli === "codex" || cli === "dsh" ? config[cli] || {} : {};
  const retries = Math.max(0, Number(netCfg.network_retries ?? 0));
  const delays = netCfg.network_retry_delays_s || [30];
  let res;
  let parsed;
  for (let attempt = 0; ; attempt++) {
  res = await runProcess({
    cmd: bin.cmd,
    args: [...bin.pre, ...built.args],
    cwd: built.cwd,
    input: built.input,
    env: built.env,
    timeoutMs: Math.round(timeoutMin * 60000),
    stdoutPath: join(dir, "events.jsonl"),
    stderrPath: join(dir, "stderr.log"),
    onSpawn: (pid) => {
      childPid = pid;
      saveState(ROOT, ID, { child_pid: pid });
    },
    onLine: (line) => {
      touch();
      const t = line.trim();
      if (!t.startsWith("{")) return;
      const sid = a.sessionFromEvent(JSON.parse(t));
      if (sid && sid !== captured) {
        captured = sid;
        if (onSession) onSession(sid);
      }
    },
  });
  childPid = null;
  saveState(ROOT, ID, { child_pid: null });
  parsed = a.parse(res, files);
  if (parsed.ok || res.timedOut || attempt >= retries || !isNetworkError(`${res.stderr}\n${parsed.error || ""}\n${parsed.reason || ""}`)) break;
  const waitS = Number(delays[Math.min(attempt, delays.length - 1)]) * Number(process.env.CREW_NETWORK_RETRY_SCALE || 1);
  warn(`${cli}（${purpose}）连不上服务，第 ${attempt + 1}/${retries} 次重试，${Math.round(waitS)} 秒后重跑。`);
  addHistory(ROOT, ID, { event: "network_retry", cli, purpose, attempt: attempt + 1 });
  const until = Date.now() + waitS * 1000;
  while (Date.now() < until) {
    touch();
    await new Promise((r) => setTimeout(r, Math.min(5000, Math.max(0, until - Date.now()))));
  }
  if (files.lastMessagePath) rmSync(files.lastMessagePath, { force: true });
  // dsh：断线前已经有会话就续接它，让它从中断处接着做，不重发整份任务
  const brokenSid = parsed.sessionId || captured;
  if (cli === "dsh" && brokenSid) {
    built = a.build({ config, mode: "resume", sessionId: brokenSid, cwd, prompt: `上一次请求因网络中断（${String(parsed.reason || "").slice(0, 120)}）没有完成。请从中断处继续完成原任务，做完按原来的报告格式汇报。`, purpose, model, effort, ...files, skipGitCheck: false });
  }
  }
  if (snap) restoreCrewFiles(snap);
  let sid = parsed.sessionId || captured || (mode === "resume" ? sessionId : null);
  if (!sid && cli === "zcode") sid = zcode.fallbackSession(cwd, started);
  if (sid && sid !== captured && onSession) onSession(sid);
  let actual = parsed.model || null;
  try {
    actual = actual || a.actualModel(sid);
  } catch {
    /* 读不到就算了 */
  }
  const out = { ...parsed, sessionId: sid, exit: res.exit, signal: res.signal, timedOut: res.timedOut, spawnError: res.spawnError, model: { requested, actual }, duration_s: Math.round((Date.now() - started) / 1000) };
  writeJSON(join(dir, "run.json"), { cli, purpose, mode, command: [bin.path, ...shown], cwd, ...out, finalText: undefined, started_at: new Date(started).toISOString(), ended_at: nowIso() });
  if (parsed.finalText) writeText(join(dir, purpose === "review" ? "final.md" : "report.md"), parsed.finalText);
  if (res.spawnError) out.reason = `启动失败：${res.spawnError}`;
  return out;
}

// ---------------- 实现一轮 ----------------

function priorInfo(st) {
  const r = st.round || 0;
  const rd = join(DIR, "rounds", String(r));
  const check = readJSON(join(rd, "check.json"), null);
  const lastReview = st.last_review ? readJSON(join(DIR, "reviews", String(st.last_review), "review.json"), null) : null;
  return {
    rounds: r,
    report: readText(join(rd, "report.md"), null),
    diffstat: readText(join(rd, "diffstat.txt"), null),
    patch: readText(join(rd, "diff.patch"), null),
    check: check && !check.passed ? check : lastReview && lastReview.ok && lastReview.verdict !== "pass" ? { review: lastReview } : null,
  };
}

async function implementRound(spec, round, kind, prompt, { request } = {}) {
  const st = state();
  const impl = st.implementer;
  const wt = WT;
  assertWorktree();
  const rd = join(DIR, "rounds", String(round));
  const ses = loadSessions(ROOT, ID);
  let mode = kind === "resume" && ses.implementer && ses.implementer.session_id ? "resume" : "new";
  let usePrompt = prompt;
  if (kind === "resume" && mode === "new") {
    usePrompt = handoffPrompt(spec, { worktree: wt, branch: st.branch }, { ...priorInfo(st), from: impl, reason: "没有可续接的会话", request: prompt });
  }
  const before = fingerprint(wt);
  const mainBefore = mainStatus(ROOT);
  const onSession = (sid) =>
    updateSessions(ROOT, ID, (s) => {
      if (!s.implementer || s.implementer.cli !== impl) s.implementer = { cli: impl, session_id: sid, cwd: wt, model: {}, history: [], replaced: [] };
      if (s.implementer.session_id && s.implementer.session_id !== sid) {
        s.implementer.replaced.push({ session_id: s.implementer.session_id, at: nowIso(), reason: "续接失败，开了新会话" });
      }
      s.implementer.session_id = sid;
    });
  log(`第 ${round} 轮：${impl} ${mode === "resume" ? "续接" : "新会话"}`);
  const started = nowIso();
  let r = await callAgent({ cli: impl, purpose: "implement", mode, sessionId: mode === "resume" ? ses.implementer.session_id : null, prompt: usePrompt, dir: rd, spec, cwd: wt, timeoutMin: spec.timeout_minutes, model: spec.model.implementer, effort: spec.model.effort, onSession });
  let finalMode = mode;
  if (mode === "resume" && !r.ok && !r.timedOut && r.resumeRejected && !cancelled()) {
    warn(`第 ${round} 轮：${impl} 拒绝续接会话 ${ses.implementer.session_id}，改为开新会话并附接手包。`);
    if (/active write handle/.test(`${r.error || ""}\n${r.reason || ""}`)) warn(`会话 ${ses.implementer.session_id} 被别的进程占着（多半是在 DeepSeek Harness 桌面端打开了它）。桌面端里只看、不要发消息；新会话接手后旧会话不再使用。`);
    updateSessions(ROOT, ID, (s) => {
      s.implementer.replaced.push({ session_id: s.implementer.session_id, at: nowIso(), reason: `续接被拒：${(r.error || r.reason || "").slice(0, 200)}` });
      s.implementer.session_id = null;
    });
    const hp = handoffPrompt(spec, { worktree: wt, branch: st.branch }, { ...priorInfo(state()), from: impl, reason: "原会话续接失败", request: request || prompt });
    r = await callAgent({ cli: impl, purpose: "implement", mode: "new", prompt: hp, dir: join(rd, "handoff"), spec, cwd: wt, timeoutMin: spec.timeout_minutes, model: spec.model.implementer, effort: spec.model.effort, onSession });
    finalMode = "handoff";
  }
  updateSessions(ROOT, ID, (s) => {
    if (!s.implementer) s.implementer = { cli: impl, session_id: r.sessionId, cwd: wt, model: {}, history: [], replaced: [] };
    s.implementer.model = r.model;
    s.implementer.history.push({ round, kind: finalMode, started, ended: nowIso(), exit: r.exit, reason: r.reason, session_id: r.sessionId });
  });
  if (r.model.actual && r.model.requested && !r.model.requested.startsWith("（") && !r.model.requested.endsWith(r.model.actual) && r.model.actual !== r.model.requested) {
    warn(`第 ${round} 轮：要求的模型是 ${r.model.requested}，实际用的是 ${r.model.actual}。`);
  }
  return { r, before, mainBefore, rd };
}

async function runAcceptance(spec, rd, wt, round) {
  const results = [];
  for (let k = 0; k < spec.acceptance.length; k++) {
    if (cancelled()) break;
    const a = spec.acceptance[k];
    const tm = a.timeout_minutes || config.acceptance_timeout_minutes || 15;
    const res = await runProcess({
      cmd: "/bin/bash",
      args: ["-c", a.run],
      cwd: wt,
      env: { CREW_TASK: ID, CREW_WORKTREE: wt, CREW_ROUND: String(round) },
      timeoutMs: tm * 60000,
      stdoutPath: join(rd, "acceptance", `${k + 1}.out.log`),
      stderrPath: join(rd, "acceptance", `${k + 1}.err.log`),
      onSpawn: (pid) => (childPid = pid),
      onLine: () => touch(),
    });
    childPid = null;
    const output = `${res.stdout}${res.stderr ? "\n" + res.stderr : ""}`;
    results.push({ run: a.run, name: a.name || null, exit: res.exit, timedOut: res.timedOut, ok: res.exit === 0 && !res.timedOut, output: tail(output, 6000) });
  }
  return results;
}

// zcode 没有文件沙箱（yolo 模式）：写文件类工具的路径直接判断；shell 命令交给审核方看。
const WRITE_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit|Create|ApplyPatch|apply_patch|write_file|edit_file)$/i;
const SHELL_TOOLS = /^(Bash|Shell|shell|exec|run_command|terminal)$/i;
function zcodeToolAudit(sessionId, wt, rd) {
  let calls = [];
  try {
    calls = zcode.toolCalls(sessionId);
  } catch {
    calls = [];
  }
  const root = realpathOr(wt);
  const outside = [];
  const shell = [];
  for (const c of calls) {
    const inp = c.input || {};
    if (WRITE_TOOLS.test(c.name || "")) {
      const p = inp.file_path || inp.path || inp.notebook_path || inp.filePath;
      if (typeof p === "string" && p) {
        const abs = realpathOr(isAbsolute(p) ? p : join(wt, p));
        if (abs !== root && !abs.startsWith(root + "/") && !inTempDir(abs)) outside.push(p);
      }
    } else if (SHELL_TOOLS.test(c.name || "")) {
      shell.push(String(inp.command || inp.cmd || JSON.stringify(inp)).slice(0, 400));
    }
  }
  const audit = { session: sessionId, calls: calls.length, outside_writes: [...new Set(outside)], shell };
  writeJSON(join(rd, "tool-audit.json"), audit);
  return audit;
}

// 系统临时目录不算越界：任务单允许实现方在那里放调试脚本、草稿
function inTempDir(abs) {
  const roots = [tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"].map((d) => realpathOr(d));
  return roots.some((r) => abs === r || abs.startsWith(r + "/"));
}

function realpathOr(p) {
  let cur = resolve(p);
  const rest = [];
  while (!existsSync(cur) && dirname(cur) !== cur) {
    rest.unshift(basename(cur));
    cur = dirname(cur);
  }
  try {
    cur = realpathSync(cur);
  } catch {
    /* 用原路径 */
  }
  return rest.length ? join(cur, ...rest) : cur;
}

async function checkRound(spec, round, { r, before, mainBefore, rd }) {
  const st = state();
  const wt = WT;
  set({ state: "checking", message: `第 ${round} 轮验收中` });
  assertWorktree();
  // 「有没有改动」只看实现方自己：在验收命令跑之前取指纹
  const after = fingerprint(wt);
  // 上一轮没通过（比如越界）时改动留在工作区没提交；这一轮实现方不再改也不算「没改动」，
  // 否则放宽范围后重试会一直卡在「没有任何改动」。
  const pending = statusEntries(wt).length > 0;
  const noChange = before === after && !pending;
  const implFiles = changedFiles(wt, st.base_commit);
  const mainChanged = mainStatus(ROOT) !== mainBefore;
  const runFailed = r.ok ? null : `${r.reason}${r.error ? `\n${tail(r.error, 1500)}` : ""}`;
  const acceptance = r.timedOut ? [] : await runAcceptance(spec, rd, wt, round);
  // 范围检查放在验收之后：要提交的就是检查过的这些文件（验收命令写出来的也算在内）
  assertWorktree();
  const files = changedFiles(wt, st.base_commit);
  const violations = scopeViolations(files, spec.scope);
  const byAcceptance = violations.filter((f) => !implFiles.includes(f));
  const diff = diffVsBase(wt, st.base_commit);
  writeText(join(rd, "diff.patch"), diff.patch);
  writeText(join(rd, "diffstat.txt"), diff.stat || "（无改动）");
  const tools = st.implementer === "zcode" ? zcodeToolAudit(r.sessionId, wt, rd) : null;
  if (tools && tools.outside_writes.length) {
    for (const p of tools.outside_writes) violations.push(`仓库外：${p}`);
    warn(`第 ${round} 轮 zcode 写了 worktree 外的文件：${tools.outside_writes.slice(0, 5).join("、")}。已算作越界，请人工看一眼这些文件。`);
  }
  const passed = !runFailed && !noChange && violations.length === 0 && acceptance.length === spec.acceptance.length && acceptance.every((a) => a.ok);
  const check = { round, passed, runFailed, noChange, files, violations, by_acceptance: byAcceptance, acceptance, mainChanged, diffshort: diff.short, quota: !!r.quota, tools: tools ? { outside_writes: tools.outside_writes, shell_commands: tools.shell.length } : null };
  writeJSON(join(rd, "check.json"), check);
  if (byAcceptance.length) warn(`第 ${round} 轮的验收命令在范围外写了文件：${byAcceptance.slice(0, 5).join("、")}。要么把它们加进 .gitignore / scope，要么改验收命令。`);
  if (mainChanged) warn(`第 ${round} 轮期间主工作区有变化：可能是你自己在改，也可能是实现方越界写到了 worktree 外面，请看一眼 git status。`);
  const h = noteImplementerResult(st.implementer, { changed: !noChange });
  if (h.disabled) warn(`${st.implementer} 连续两次没有任何改动，已标为不可用（implementer: auto 不会再选它）；确认没问题后跑 crew doctor --reset-health ${st.implementer}。`);
  dev({
    实际进展与产出: `分支 ${st.branch}，第 ${round} 轮（${st.implementer}）：${diff.short || "无改动"}`,
    测试证据: acceptance.map((a) => `${a.ok ? "✓" : "✗"} ${a.run}${a.ok ? "" : `（${a.timedOut ? "超时" : `退出码 ${a.exit}`}）`}`).join("\n") || "（没跑验收）",
    "CI 结果": passed ? "PASS" : "FAIL",
  });
  addHistory(ROOT, ID, { event: "checked", round, passed, noChange, violations: violations.length, acceptance: acceptance.map((a) => a.ok) });
  return check;
}

function failureSummary(check) {
  const parts = [];
  if (check.runFailed) parts.push(`实现方运行失败（${check.runFailed.split("\n")[0]}）`);
  if (check.noChange) parts.push("没有任何改动");
  if (check.violations.length) parts.push(`改了范围外的文件：${check.violations.slice(0, 5).join("、")}${check.violations.length > 5 ? " 等" : ""}`);
  const bad = check.acceptance.filter((a) => !a.ok);
  if (bad.length) parts.push(`验收没通过：${bad.map((a) => a.run).join("；")}`);
  return parts.join("；") || "没通过";
}

function openIssues(check, review) {
  const out = [];
  if (check) {
    if (check.runFailed) out.push(`上一轮运行没有正常结束：${check.runFailed.split("\n")[0]}`);
    if (check.noChange) out.push("上一轮没有任何改动");
    for (const f of check.violations || []) out.push(`越界改动：${f}${(check.by_acceptance || []).includes(f) ? "（是跑验收命令时写出来的，不一定是你改的）" : ""}`);
    for (const a of (check.acceptance || []).filter((x) => !x.ok)) out.push(`验收没通过：${a.run}`);
  }
  if (review) out.push(...(review.highlights && review.highlights.length ? review.highlights : [`审核结论「${VERDICT_LABEL[review.verdict]}」，见审核全文`]));
  return out;
}

// 提交前再查一次范围：检查和提交之间如果还有进程在写文件，宁可不提交
function commitRound(spec, round) {
  const st = state();
  assertWorktree();
  const late = scopeViolations(changedFiles(WT, st.base_commit), spec.scope);
  if (late.length) return { ok: false, reason: `准备提交时发现范围外的文件：${late.slice(0, 5).join("、")}（检查之后才出现，可能有后台进程还在写）` };
  const sha = commitAll(WT, `crew(${ID}): 第 ${round} 轮（${st.implementer}）\n\n${st.title}`);
  if (sha) writeText(join(DIR, "rounds", String(round), "commit"), sha + "\n");
  addHistory(ROOT, ID, { event: "committed", round, sha });
  return { ok: true, sha };
}

// ---------------- 审核 ----------------

async function reviewTask(spec, round, check, previous, { fresh = false } = {}) {
  const st = state();
  const wt = WT;
  set({ state: "reviewing", message: `第 ${round} 轮审核中（${reviewerCli()}）`, last_review: round });
  const rd = join(DIR, "reviews", String(round));
  const diff = git(["diff", "--no-color", `${st.base_commit}...HEAD`], wt, { allowFail: true }).out;
  const accText = (check ? check.acceptance : []).map((a) => `- ${a.ok ? "通过" : "没通过"}：\`${a.run}\`${a.ok ? "" : `（${a.timedOut ? "超时" : `退出码 ${a.exit}`}）`}`).join("\n");
  const materials = {
    target: `任务 ${ID} 的改动：worktree \`${wt}\`，分支 \`${st.branch}\`，相对基线 \`${st.base}\`（${String(st.base_commit).slice(0, 12)}）。完整 diff 可以用 \`git diff ${st.base_commit}...HEAD\` 看。`,
    acceptance: accText || null,
    report: readText(join(DIR, "rounds", String(round), "report.md"), null) || readText(join(DIR, "rounds", String(round), "handoff", "report.md"), null),
    tools: toolAuditText(round),
    body: diff.length > 80000 ? `## 改动（太长，只给了前 80KB，其余请自己用 git diff 看）\n\`\`\`diff\n${head(diff, 80000)}\n\`\`\`` : `## 改动\n\`\`\`diff\n${diff}\n\`\`\``,
  };
  const ses = loadSessions(ROOT, ID);
  const canResume = Boolean(previous && !fresh && config.codex.review_resume && ses.reviewer && ses.reviewer.session_id && (ses.reviewer.cli || "codex") === reviewerCli());
  const prompt = reviewPrompt({ kind: "task", root: ROOT, spec, materials, focus: spec.review.focus, rubric: spec.review.rubric, previous: fresh ? null : previous, resumed: canResume, round });
  return runReview({ rd, prompt, cwd: wt, mode: canResume ? "resume" : "new", sessionId: canResume ? ses.reviewer.session_id : null, spec, round, guardDir: WT });
}

function toolAuditText(round) {
  const p = join(DIR, "rounds", String(round), "tool-audit.json");
  if (!existsSync(p)) return null;
  let a;
  try {
    a = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
  if (!a.shell.length && !a.outside_writes.length) return null;
  return [
    "## 实现方的工具调用（zcode 没有文件沙箱，请检查有没有动 worktree 外的东西）",
    `worktree：\`${WT}\`。写文件类工具写到 worktree 外的路径：${a.outside_writes.length ? a.outside_writes.map((x) => `\`${x}\``).join("、") : "无"}。`,
    "它跑过的 shell 命令（按顺序，每条截到 400 字）：",
    ...a.shell.slice(0, 80).map((c) => "- `" + c.replace(/`/g, "'").replace(/\n/g, " ⏎ ") + "`"),
    ...(a.shell.length > 80 ? [`- ……共 ${a.shell.length} 条，其余见 ${p}`] : []),
    "",
    "任务单「验收命令」里出现的路径（例如 `--output` 指定的报告目录、`$PRIVATE_DIR` 下的验收输出）是派工方指定的，实现方照着跑验收写到那里不算越界。",
    "除此之外，如果有命令写入、删除或移动了 worktree 外的文件（系统临时目录里它自己建的除外），或改了全局配置、装了全局软件，结论给 blocker，并在 review 里列出命令。",
  ].join("\n");
}

// guardDir：crew 的 worktree（路径必须是由任务 ID 推出来的那个），审核前是干净的，
//   审核方动了就还原（含新建的未跟踪文件）。条件不满足就降级成只提醒。
// watchDir：用户自己的目录（比如审 --uncommitted），只提醒，绝不还原。
async function runReview({ rd, prompt, cwd, mode, sessionId, spec, round, guardDir, watchDir }) {
  if (guardDir && !(isCrewWorktree(ROOT, guardDir, guardDir) && statusEntries(guardDir).length === 0)) {
    watchDir = watchDir || guardDir;
    guardDir = null;
  }
  const before = guardDir ? fingerprint(guardDir) : null;
  const watchBefore = !guardDir && watchDir ? safeFingerprint(watchDir) : null;
  const started = nowIso();
  const rcli = reviewerCli();
  const onSession = (sid) =>
    updateSessions(ROOT, ID, (s) => {
      if (!s.reviewer || s.reviewer.cli !== rcli) s.reviewer = { cli: rcli, session_id: sid, model: {}, history: (s.reviewer && s.reviewer.history) || [] };
      s.reviewer.session_id = sid;
    });
  const r = await callAgent({ cli: rcli, purpose: "review", mode, sessionId, prompt, dir: rd, spec, cwd, timeoutMin: config.review_timeout_minutes || 20, model: spec && spec.model.reviewer, effort: spec && spec.model.reviewer_effort, onSession });
  updateSessions(ROOT, ID, (s) => {
    if (!s.reviewer) s.reviewer = { cli: rcli, session_id: r.sessionId, model: {}, history: [] };
    s.reviewer.model = r.model;
    s.reviewer.history.push({ round, kind: mode, started, ended: nowIso(), exit: r.exit, reason: r.reason, session_id: r.sessionId });
  });
  if (guardDir && fingerprint(guardDir) !== before) {
    const touched = statusEntries(guardDir).map((e) => e.path);
    if (isCrewWorktree(ROOT, guardDir, guardDir)) {
      git(["reset", "-q", "--hard", "HEAD"], guardDir, { allowFail: true });
      git(["clean", "-fdq"], guardDir, { allowFail: true });
      warn(`审核期间 worktree 被改动了（审核方应该只读），已还原：${touched.slice(0, 10).join("、") || "（提交记录）"}`);
    } else warn(`审核期间 ${guardDir} 被改动了，而且它已经不是完好的 worktree，crew 没有动它，请自己看。`);
  } else if (watchBefore && safeFingerprint(watchDir) !== watchBefore) {
    warn(`审核期间 ${watchDir} 有文件变化（审核方应该只读，也可能是你自己在改）。crew 没有动它，请自己看一眼 git status。`);
  }
  const review = parseReview(r.finalText);
  if (!review) {
    writeJSON(join(rd, "review.json"), { ok: false, reason: r.reason, error: r.error, raw: r.finalText || null });
    return { ok: false, reason: r.ok ? "审核回复里找不到结论（通过 / 要改 / 阻塞）" : `审核没跑成：${r.reason}`, error: r.error };
  }
  writeJSON(join(rd, "review.json"), { ok: true, ...review, model: r.model, session_id: r.sessionId });
  writeText(join(rd, "review.md"), `# 审核结论：${VERDICT_LABEL[review.verdict]}\n\n${review.review.trim()}\n${review.highlights.length ? `\n## 要点\n\n${review.highlights.map((x) => `- ${x}`).join("\n")}\n` : ""}`);
  addHistory(ROOT, ID, { event: "reviewed", round, verdict: review.verdict });
  set({ verdict: review.verdict });
  return { ok: true, review };
}

// ---------------- 主流程 ----------------

async function autoLoop(spec, { round, kind, prompt, request, previousReview = null }) {
  let reworkUsed = state().rework_used || 0;
  const max = spec.max_rework;
  for (;;) {
    if (cancelled()) return;
    set({ state: "implementing", round, rework_used: reworkUsed, message: `第 ${round} 轮实现中（${state().implementer}${kind === "resume" ? "，续接" : ""}）` });
    const run = await implementRound(spec, round, kind, prompt, { request });
    if (cancelled()) return;
    if (run.r.timedOut) return finalize("timeout", `第 ${round} 轮超过 ${spec.timeout_minutes} 分钟没做完，已停止（工作目录保留，可以 crew continue 或 crew retry）`);
    const check = await checkRound(spec, round, run);
    if (cancelled()) return;
    if (!check.passed) {
      if (check.quota) return finalize("needs_decision", `实现方被限流或配额用尽，暂停：${failureSummary(check)}`);
      if (reworkUsed < max) {
        reworkUsed++;
        round++;
        kind = "resume";
        request = null;
        prompt = revisionPrompt(spec, { round, reworkUsed, maxRework: max, openIssues: openIssues(check, null) }, check);
        addHistory(ROOT, ID, { event: "rework", round, why: failureSummary(check) });
        continue;
      }
      return finalize("needs_decision", `自动返工 ${max} 次后仍没通过：${failureSummary(check)}`);
    }
    const cm = commitRound(spec, round);
    if (!cm.ok) return finalize("needs_decision", cm.reason);
    const rv = await reviewTask(spec, round, check, previousReview);
    if (cancelled()) return;
    if (!rv.ok) return finalize("needs_decision", `${rv.reason}（改动已提交到 ${state().branch}，可以 crew review --task ${ID} 重审）`);
    previousReview = rv.review;
    if (rv.review.verdict === "pass") return finalize("ready", `第 ${round} 轮通过验收和审核，待合并`);
    if (rv.review.verdict === "blocker") return finalize("needs_decision", "审核结论：阻塞（方向或需求有问题，需要人来决定）");
    if (reworkUsed < max) {
      reworkUsed++;
      round++;
      kind = "resume";
      request = null;
      prompt = revisionPrompt(spec, { round, reworkUsed, maxRework: max, openIssues: openIssues(null, rv.review) }, { review: rv.review });
      addHistory(ROOT, ID, { event: "rework", round, why: "审核要求修改" });
      continue;
    }
    return finalize("needs_decision", `自动返工 ${max} 次后审核仍要求修改`);
  }
}

async function manualRound(spec, text) {
  const st = state();
  const round = (st.round || 0) + 1;
  set({ state: "implementing", round, message: `第 ${round} 轮（手动追加）实现中` });
  const prompt = continuePrompt(spec, { round, reworkUsed: st.rework_used || 0, maxRework: spec.max_rework, openIssues: [] }, text);
  const run = await implementRound(spec, round, "resume", prompt, { request: text });
  if (cancelled()) return;
  if (run.r.timedOut) return finalize("timeout", `第 ${round} 轮超过 ${spec.timeout_minutes} 分钟没做完，已停止`);
  const check = await checkRound(spec, round, run);
  if (!check.passed) return finalize("needs_decision", `手动追加的第 ${round} 轮没通过：${failureSummary(check)}`);
  const cm = commitRound(spec, round);
  if (!cm.ok) return finalize("needs_decision", cm.reason);
  const prev = st.last_review ? readJSON(join(DIR, "reviews", String(st.last_review), "review.json"), null) : null;
  const rv = await reviewTask(spec, round, check, prev && prev.ok ? prev : null);
  if (!rv.ok) return finalize("needs_decision", rv.reason);
  if (rv.review.verdict === "pass") return finalize("ready", `第 ${round} 轮（手动追加）通过验收和审核，待合并`);
  return finalize("needs_decision", `第 ${round} 轮（手动追加）审核结论：${VERDICT_LABEL[rv.review.verdict]}`);
}

async function retryRun(spec, { implementer, note }) {
  const st = state();
  const round = (st.round || 0) + 1;
  const prior = priorInfo(st);
  const changing = implementer && implementer !== st.implementer;
  if (changing) {
    updateSessions(ROOT, ID, (s) => {
      if (s.implementer) {
        s.previous_implementers = [...(s.previous_implementers || []), { ...s.implementer, replaced_at: nowIso() }];
        s.implementer = null;
      }
    });
    set({ implementer, rework_used: 0 });
    const prompt = handoffPrompt(spec, { worktree: WT, branch: st.branch }, { ...prior, from: st.implementer, reason: note ? `换实现方：${note}` : "换实现方", request: note || null });
    return autoLoop(spec, { round, kind: "handoff", prompt, request: note });
  }
  set({ rework_used: 0 });
  const lastCheck = prior.check || { review: null };
  const issues = openIssues(lastCheck.review ? null : lastCheck, lastCheck.review || null);
  const base = lastCheck.review || lastCheck.acceptance ? revisionPrompt(spec, { round, reworkUsed: 0, maxRework: spec.max_rework, openIssues: issues }, lastCheck) : continuePrompt(spec, { round, reworkUsed: 0, maxRework: spec.max_rework, openIssues: issues }, "继续完成任务。");
  const prompt = note ? `${base}\n## 调度方补充的意见\n${note}\n` : base;
  return autoLoop(spec, { round, kind: "resume", prompt, request: note });
}

// 单独的审核（crew review）：对象可以是任务、代码改动、文档、路径
async function standaloneReview() {
  const st = state();
  let guardDir = null;
  if (st.task_ref) {
    // 审某个任务时也占住那个任务的锁：审核期间不许 continue / retry / ask 动它的 worktree
    if (!acquireLock(ROOT, st.task_ref)) return finalize("failed", `任务 ${st.task_ref} 正在跑，等它停下再审。`);
    extraLocks.push(st.task_ref);
    const expected = worktreePath(ROOT, config, st.task_ref);
    if (st.guard_dir && st.guard_dir === expected) guardDir = expected;
  }
  set({ state: "reviewing", message: `审核中（${reviewerCli()}）` });
  const rd = join(DIR, "reviews", "1");
  const r = await runReview({ rd, prompt: readText(join(DIR, "review-prompt.md")), cwd: st.cwd, mode: st.resume_session ? "resume" : "new", sessionId: st.resume_session || null, spec: st.spec || null, round: 1, guardDir, watchDir: st.watch_dir || (st.task_ref ? worktreePath(ROOT, config, st.task_ref) : null) });
  if (!r.ok) return finalize("failed", r.reason);
  if (st.task_ref) {
    // 记到被审的那个任务上，方便 show 一起看
    const t = join(runDir(ROOT, st.task_ref), "state.json");
    const ts = readJSON(t, null);
    if (ts) writeJSON(t, { ...ts, extra_reviews: [...(ts.extra_reviews || []), { id: ID, verdict: r.review.verdict, at: nowIso() }] });
  }
  return finalize("done", `审核结论：${VERDICT_LABEL[r.review.verdict]}`, { verdict: r.review.verdict });
}

async function main() {
  if (!acquireLock(ROOT, ID)) {
    console.error("这个任务已经有一个 worker 在跑。");
    process.exit(3);
  }
  rmSync(join(DIR, "cancel"), { force: true });
  set({ pid: process.pid, worker_started_at: nowIso() });
  const st = state();
  try {
    if (req.mode === "review") {
      await standaloneReview();
      return;
    }
    const spec = readJSON(join(DIR, "task.json"));
    if (st.worktree && st.worktree !== WT) throw new Error(`state.json 里记的 worktree（${st.worktree}）和任务 ID 推出的（${WT}）对不上，可能被改过；crew 只用后者。请先核对。`);
    set({ state: "queued", message: "等待实现名额" });
    slot = await acquireSlot(ROOT, st.implementer, config, {
      shouldStop: cancelled,
      onWait: (n, max) => saveState(ROOT, ID, { message: `排队中：已有 ${n} 个任务在跑（上限 ${max}）` }),
    });
    if (!slot) return;
    if (req.mode === "dispatch") {
      dev({ 任务状态: "进行中", 阻塞状态: "正常" });
      const prompt = implementPrompt(spec, { worktree: WT, branch: st.branch });
      await autoLoop(spec, { round: 1, kind: "new", prompt });
    } else if (req.mode === "continue") {
      await manualRound(spec, req.text);
    } else if (req.mode === "retry") {
      await retryRun(spec, { implementer: req.implementer, note: req.note });
    } else throw new Error(`不认识的 mode：${req.mode}`);
  } catch (e) {
    log(`出错：${e && e.stack ? e.stack : e}`);
    if (!cancelled()) finalize("failed", `crew 自己出错了：${e && e.message ? e.message : e}`);
  } finally {
    if (cancelled()) {
      const s = state();
      if (!["cancelled", "ready", "needs_decision", "failed", "timeout", "merged", "done"].includes(s.state)) finalize("cancelled", "已取消（工作目录和记录都保留）");
    }
    cleanup();
  }
}

main().then(() => process.exit(0));
