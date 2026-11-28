// crew 的各个命令。每个命令返回一个对象，由 crew.mjs 打印成 JSON。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { adapter } from "./lib/adapters.mjs";
import { createDevRecord, updateDevRecord } from "./lib/bigproj.mjs";
import { loadConfig, resolveBin } from "./lib/config.mjs";
import { branchExists, currentBranch, ensureExcluded, fingerprint, git, isCrewWorktree, mainRoot, mergeInProgress, revParse, statusEntries, trackedDirty, worktreeAdd, worktreeRemove } from "./lib/git.mjs";
import { runProcess } from "./lib/proc.mjs";
import { askPrompt, reviewPrompt } from "./lib/prompts.mjs";
import { acquireLock, effectiveState, listRuns, loadHealth, loadSessions, loadState, lockedBy, refreshIndex, releaseLock, runDir, runExists, saveSessions, saveState, summarize, workerAlive, worktreePath } from "./lib/runs.mjs";
import { normalizeSpec, pickImplementer, readSpec } from "./lib/task.mjs";
import { expandHome, fail, groupAlive, head, killGroupAndWait, nowIso, readJSON, readText, SETTLED, sleep, stamp, STATE_LABEL, tildify, VERDICT_LABEL, writeJSON, writeText } from "./lib/util.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER = join(HERE, "worker.mjs");

export function repoRoot(opts) {
  const start = opts.repo ? resolve(expandHome(opts.repo)) : process.cwd();
  const root = mainRoot(start);
  if (!root) fail("not_git", `${tildify(start)} 不在 git 仓库里。`, { hint: "在要开发的仓库里运行，或者加 --repo <仓库路径>。" });
  return root;
}

function startWorker(root, id) {
  const dir = runDir(root, id);
  const out = openSync(join(dir, "worker.out.log"), "a");
  const child = spawn(process.execPath, [WORKER, "--root", root, "--id", id], { cwd: root, detached: true, stdio: ["ignore", out, out], env: process.env });
  child.unref();
  saveState(root, id, { pid: child.pid });
  return child.pid;
}

function lastReview(root, id) {
  const st = loadState(root, id);
  if (!st.last_review) return null;
  const r = readJSON(join(runDir(root, id), "reviews", String(st.last_review), "review.json"), null);
  return r && r.ok ? r : null;
}

function brief(root, st) {
  const ses = loadSessions(root, st.id);
  const s = summarize(st, ses);
  if (SETTLED.has(st.state)) {
    const rv = st.kind === "review" ? readJSON(join(runDir(root, st.id), "reviews", "1", "review.json"), null) : lastReview(root, st.id);
    if (rv && rv.ok) {
      s.review = { verdict: VERDICT_LABEL[rv.verdict], highlights: rv.highlights, file: tildify(join(runDir(root, st.id), "reviews", String(st.kind === "review" ? 1 : st.last_review), "review.md")) };
    }
  }
  if (st.warnings && st.warnings.length) s.warnings = st.warnings.slice(-5);
  return s;
}

// ---------------- check / dispatch ----------------

function loadSpec(root, config, path) {
  if (!path) fail("missing_arg", "要给任务单文件路径。", { hint: "crew check <任务单.yaml>" });
  const p = resolve(expandHome(path));
  const raw = readSpec(p);
  const r = normalizeSpec(raw, { root, config });
  return { ...r, path: p };
}

export function check(opts, args) {
  const root = repoRoot(opts);
  const config = loadConfig(root);
  const { spec, errors, warnings } = loadSpec(root, config, args[0]);
  return { ok: errors.length === 0, spec, errors, warnings, next: errors.length ? ["按 errors 补齐任务单再派工。"] : [] };
}

export function dispatch(opts, args) {
  const root = repoRoot(opts);
  const config = loadConfig(root);
  const { spec, errors, warnings, path } = loadSpec(root, config, args[0]);
  if (errors.length) fail("bad_spec", `任务单不齐，不派工：${errors.join(" ")}`, { details: { errors } });
  if (runExists(root, spec.id)) fail("exists", `任务 ${spec.id} 已经有记录了。`, { hint: "换一个 id；或者用 crew status / crew show 看它的状态，用 crew continue / crew retry 接着做。" });
  const branch = `crew/${spec.id}`;
  if (branchExists(root, branch)) fail("branch_exists", `分支 ${branch} 已存在。`, { hint: "换一个 id，或者先删掉这个分支。" });
  const base = spec.base || currentBranch(root);
  if (!base) fail("no_base", "主仓库当前不在任何分支上（detached HEAD），任务单里要写 base。");
  const baseCommit = revParse(root, base);
  if (!baseCommit) fail("bad_base", `找不到基线 ${base}。`);
  const health = loadHealth();
  const pick = pickImplementer(spec, config, health);
  const probeOf = (config._probe || {})[pick.name];
  if (probeOf && probeOf.usable === false) warnings.push(`doctor --smoke（${probeOf.tested_at || "之前"}）测出 ${pick.name} 不可用：冒烟任务没写出文件${probeOf.error ? `（${String(probeOf.error).slice(0, 160)}）` : ""}。这个任务可能白跑，可以换实现方，或者先重跑 crew doctor --smoke --only ${pick.name}。`);
  if (health[pick.name] && health[pick.name].disabled) warnings.push(`${pick.name} 被标为暂停使用：${health[pick.name].reason || "连续两次运行没有任何改动"}。确认它正常后用 crew doctor --reset-health ${pick.name} 恢复。`);
  adapter(pick.name).bin(config);
  adapter("codex").bin(config);
  const wt = worktreePath(root, config, spec.id);
  const devRecord = opts["dev-record"] || spec.dev_record || null;
  const plan = {
    id: spec.id,
    title: spec.title,
    implementer: pick.name,
    why: pick.why,
    reviewer: "codex",
    worktree: tildify(wt),
    branch,
    base: `${base}（${baseCommit.slice(0, 12)}）`,
    scope: spec.scope,
    acceptance: spec.acceptance.map((a) => a.run),
    max_rework: spec.max_rework,
    timeout_minutes: spec.timeout_minutes,
    dev_record: devRecord,
    master: opts.master || null,
  };
  if (!opts.yes) {
    return { mode: "plan", plan, warnings, next: ["这是计划，还没有执行。把任务单要点和计划讲给用户，确认后加 --yes 重跑同一条命令。"] };
  }
  ensureExcluded(root);
  const dir = runDir(root, spec.id);
  mkdirSync(dir, { recursive: true });
  copyFileSync(path, join(dir, `task${path.endsWith(".json") ? ".json.orig" : ".yaml"}`));
  writeJSON(join(dir, "task.json"), spec);
  mkdirSync(dirname(wt), { recursive: true });
  worktreeAdd(root, wt, branch, baseCommit);
  const allWarnings = [...warnings];
  let record = devRecord;
  if (devRecord === "new") {
    const r = createDevRecord(config, root, { title: spec.title, session: spec.id });
    if (r.ok) record = r.record;
    else {
      record = null;
      allWarnings.push(`没能在 bigproj 开发交付表里新建记录：${r.error}`);
    }
  }
  writeJSON(join(dir, "state.json"), {
    id: spec.id,
    kind: "task",
    title: spec.title,
    state: "queued",
    implementer: pick.name,
    implementer_why: pick.why,
    base,
    base_commit: baseCommit,
    branch,
    worktree: wt,
    master: opts.master || null,
    dev_record: record,
    max_rework: spec.max_rework,
    round: 0,
    rework_used: 0,
    created_at: nowIso(),
    updated_at: nowIso(),
    history: [{ at: nowIso(), event: "dispatched", implementer: pick.name }],
    warnings: allWarnings,
  });
  saveSessions(root, spec.id, { task: spec.id, master: opts.master || null, implementer: null, reviewer: null });
  writeJSON(join(dir, "request.json"), { mode: "dispatch" });
  const pid = startWorker(root, spec.id);
  refreshIndex(root);
  return { mode: "started", id: spec.id, worker_pid: pid, plan, warnings: allWarnings, next: [`用 crew wait ${spec.id} 等结果（每次最多等 9 分钟，没完就再跑一次）。并行的任务先全部派出去再一起 wait。`] };
}

// ---------------- wait / status / show ----------------

export async function wait(opts, args) {
  const root = repoRoot(opts);
  let ids = args.length ? args : listRuns(root).filter((s) => !SETTLED.has(s.state)).map((s) => s.id);
  for (const id of ids) loadState(root, id);
  const limit = Math.min(Number(opts.timeout) || 540, 590) * 1000;
  const poll = Number(process.env.CREW_WAIT_POLL_MS || 3000);
  const t0 = Date.now();
  for (;;) {
    const states = ids.map((id) => loadState(root, id));
    const done = states.every((s) => SETTLED.has(s.state) || !workerAlive(s));
    if (done || Date.now() - t0 >= limit) {
      const runs = states.map((s) => brief(root, s));
      return { done, waited_s: Math.round((Date.now() - t0) / 1000), runs, next: done ? ["把结果用人话讲给用户；待合并的先 crew show 看 diff 和审核意见，用户确认后 crew merge <ID> --yes。"] : [`还有没结束的，再跑一次 crew wait ${ids.join(" ")}。`] };
    }
    await sleep(poll);
  }
}

export function status(opts) {
  const root = repoRoot(opts);
  const runs = listRuns(root)
    .filter((s) => opts.all || !["merged", "cancelled"].includes(s.state))
    .map((s) => brief(root, s));
  refreshIndex(root);
  return { repo: tildify(root), runs, hidden: opts.all ? 0 : listRuns(root).length - runs.length };
}

export function show(opts, args) {
  const root = repoRoot(opts);
  const id = args[0];
  if (!id) fail("missing_arg", "要给任务 ID。");
  const st = loadState(root, id);
  const dir = runDir(root, id);
  const ses = loadSessions(root, id);
  const out = { ...brief(root, st), dir: tildify(dir), worktree: st.worktree ? tildify(st.worktree) : null, base: st.base, base_commit: st.base_commit, dev_record: st.dev_record || null, master: st.master || null };
  const roundsDir = join(dir, "rounds");
  if (existsSync(roundsDir)) {
    out.rounds = readdirSync(roundsDir)
      .filter((n) => /^\d+$/.test(n))
      .sort((a, b) => a - b)
      .map((n) => {
        const rd = join(roundsDir, n);
        const c = readJSON(join(rd, "check.json"), null);
        const run = readJSON(join(rd, "run.json"), null) || readJSON(join(rd, "handoff", "run.json"), null);
        return {
          round: Number(n),
          run: run ? { cli: run.cli, mode: existsSync(join(rd, "handoff")) ? "handoff" : run.mode, ok: run.ok, reason: run.reason, session: run.sessionId, model: run.model, duration_s: run.duration_s } : null,
          passed: c ? c.passed : null,
          no_change: c ? c.noChange : null,
          violations: c ? c.violations : null,
          acceptance: c ? c.acceptance.map((a) => ({ run: a.run, ok: a.ok, exit: a.exit, timedOut: a.timedOut })) : null,
          diff: c ? c.diffshort : null,
          commit: (readText(join(rd, "commit"), "") || "").trim() || null,
          report: opts.full ? readText(join(rd, "report.md"), null) || readText(join(rd, "handoff", "report.md"), null) : head(readText(join(rd, "report.md"), "") || readText(join(rd, "handoff", "report.md"), "") || "", 1500),
        };
      });
  }
  const reviewsDir = join(dir, "reviews");
  if (existsSync(reviewsDir)) {
    out.reviews = readdirSync(reviewsDir)
      .filter((n) => /^\d+$/.test(n))
      .sort((a, b) => a - b)
      .map((n) => {
        const r = readJSON(join(reviewsDir, n, "review.json"), null);
        if (!r) return { round: Number(n), ok: false };
        return r.ok ? { round: Number(n), verdict: VERDICT_LABEL[r.verdict], highlights: r.highlights, review: opts.full ? r.review : head(r.review, 4000), file: tildify(join(reviewsDir, n, "review.md")) } : { round: Number(n), ok: false, reason: r.reason };
      });
  }
  if (st.extra_reviews) out.extra_reviews = st.extra_reviews;
  if (st.kind === "task" && st.worktree && existsSync(st.worktree)) {
    out.diffstat = git(["diff", "--stat", `${st.base_commit}...HEAD`], st.worktree, { allowFail: true }).out || "（还没有提交）";
    out.commits = git(["log", "--oneline", `${st.base_commit}..HEAD`], st.worktree, { allowFail: true }).out.split("\n").filter(Boolean);
  }
  out.sessions = ses;
  out.history = (st.history || []).slice(-20);
  return out;
}

// ---------------- review ----------------

function fetchFeishu(config, url, outPath) {
  const bin = resolveBin("lark-cli", config.lark.bin);
  if (!bin) fail("lark_cli_missing", "审飞书文档要用 lark-cli，但没找到。", { hint: "npm install -g @larksuite/cli，然后 lark-cli auth login。" });
  const r = spawnSync(bin.cmd, [...bin.pre, "docs", "+fetch", "--doc", url, "--doc-format", "markdown", "--as", "user"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  let d = null;
  try {
    d = JSON.parse(r.stdout);
  } catch {
    /* 下面报错 */
  }
  if (!d || !d.ok) fail("feishu_fetch_failed", `拉不下来飞书文档 ${url}：${d && d.error ? d.error.message : (r.stderr || "").slice(0, 300)}`, { hint: d && d.error ? d.error.hint : "先 lark-cli auth status 看登录。" });
  const content = (d.data && d.data.document && d.data.document.content) || "";
  writeText(outPath, content);
  return content;
}

export function review(opts) {
  const root = repoRoot(opts);
  const config = loadConfig(root);
  adapter("codex").bin(config);
  const id = opts.id && opts.id !== true ? String(opts.id) : `review-${stamp()}-${Math.random().toString(36).slice(2, 6)}`;
  if (runExists(root, id)) fail("exists", `${id} 已存在。`);
  const dir = runDir(root, id);
  let kind;
  let materials;
  let spec = null;
  let previous = null;
  let cwd = root;
  let guard = null;
  let taskRef = null;
  let title;
  const docs = [].concat(opts.doc || []).filter((x) => x && x !== true);
  const paths = [].concat(opts.path || []).filter((x) => x && x !== true);
  if (opts.task) {
    kind = "task";
    taskRef = String(opts.task);
    const st = loadState(root, taskRef);
    if (st.kind !== "task") fail("bad_target", `${taskRef} 不是实现任务。`);
    const twt = worktreePath(root, config, taskRef);
    if (st.state === "merged") fail("merged", `任务 ${taskRef} 已经合并了。`, { hint: `合并后的改动用 crew review --commit ${st.merged_commit ? String(st.merged_commit).slice(0, 12) : "<提交>"} 审。` });
    if (!isCrewWorktree(root, twt, twt)) fail("no_worktree", `任务 ${taskRef} 的 worktree 不在了或者坏了：${tildify(twt)}`, { hint: "改动已提交在分支上的话，用 crew review --base <基线> 在那个分支上审，或者 crew review --commit <提交>。" });
    if (lockedBy(root, taskRef) || (!SETTLED.has(st.state) && workerAlive(st))) fail("busy", `任务 ${taskRef} 还在跑，等它停下再审。`);
    spec = readJSON(join(runDir(root, taskRef), "task.json"));
    const dirty = statusEntries(twt).length > 0;
    const diff = git(["diff", "--no-color", `${st.base_commit}...HEAD`], twt, { allowFail: true }).out;
    materials = {
      target: `任务 ${taskRef} 的改动：worktree \`${twt}\`，分支 \`${st.branch}\`，相对基线 \`${st.base}\`（${String(st.base_commit).slice(0, 12)}）。${dirty ? "工作区里还有没提交的改动，也一起看（git status、git diff）。" : ""}`,
      body: `## 改动\n\`\`\`diff\n${head(diff, 80000)}\n\`\`\``,
    };
    previous = opts.fresh ? null : lastReview(root, taskRef);
    cwd = twt;
    guard = dirty ? null : twt;
    title = `审核任务 ${taskRef}`;
  } else if (opts.base || opts.commit || opts.uncommitted) {
    kind = "code";
    let diff;
    if (opts.base) {
      diff = git(["diff", "--no-color", `${opts.base}...HEAD`], root).out;
      materials = { target: `当前分支相对 \`${opts.base}\` 的改动（\`git diff ${opts.base}...HEAD\`）。` };
      title = `审核相对 ${opts.base} 的改动`;
    } else if (opts.commit) {
      // 合并提交按第一父提交取 diff（干净合并的组合 diff 是空的）
      diff = git(["show", "--no-color", "--stat", "--patch", "--diff-merges=first-parent", String(opts.commit)], root).out;
      materials = { target: `提交 \`${opts.commit}\`（\`git show --diff-merges=first-parent ${opts.commit}\`；合并提交按第一父提交看）。` };
      title = `审核提交 ${opts.commit}`;
    } else {
      diff = git(["diff", "--no-color", "HEAD"], root).out;
      const untracked = git(["ls-files", "--others", "--exclude-standard"], root).out;
      materials = { target: `工作区里没提交的改动（\`git diff HEAD\`${untracked ? "，以及未跟踪的新文件" : ""}）。` };
      if (untracked) diff += `\n\n# 未跟踪的新文件\n${untracked}`;
      title = "审核未提交的改动";
    }
    if (!diff.trim()) fail("empty_diff", "没有改动可审。");
    materials.body = diff.length > 80000 ? `## 改动（太长，只给了前 80KB，其余请自己用 git 看）\n\`\`\`diff\n${head(diff, 80000)}\n\`\`\`` : `## 改动\n\`\`\`diff\n${diff}\n\`\`\``;
  } else if (docs.length) {
    kind = "doc";
    mkdirSync(join(dir, "docs"), { recursive: true });
    const parts = [];
    docs.forEach((d, i) => {
      let content;
      let label;
      if (/^https?:\/\//.test(d)) {
        content = fetchFeishu(config, d, join(dir, "docs", `${i + 1}.md`));
        label = `飞书文档 ${d}（已拉成本地 Markdown：${join(dir, "docs", `${i + 1}.md`)}）`;
      } else {
        const p = isAbsolute(d) ? d : resolve(process.cwd(), d);
        if (!existsSync(p)) fail("no_file", `文件不存在：${d}`);
        content = readFileSync(p, "utf8");
        label = `本地文件 \`${p}\``;
      }
      parts.push(`## 文档 ${i + 1}：${label}\n\n\`\`\`\`markdown\n${head(content, 150000)}\n\`\`\`\``);
    });
    materials = { target: docs.length === 1 ? "下面这份文档。" : `下面这 ${docs.length} 份文档。`, body: parts.join("\n\n") };
    title = `审核文档：${docs.map((d) => basename(d)).join("、")}`;
  } else if (paths.length) {
    kind = "path";
    materials = { target: `这些文件或目录：\n${paths.map((p) => `- \`${p}\``).join("\n")}\n（自己读，路径相对仓库根 \`${root}\`）` };
    title = `审核：${paths.join("、")}`;
  } else fail("missing_arg", "要说审什么。", { hint: "--task <ID>、--base <分支>、--commit <提交>、--uncommitted、--doc <文件或飞书链接>（可多个）、--path <路径>（可多个）。" });
  const prompt = reviewPrompt({ kind, root, spec, materials, focus: opts.focus && opts.focus !== true ? String(opts.focus) : null, rubric: opts.rubric && opts.rubric !== true ? String(opts.rubric) : null, previous });
  mkdirSync(dir, { recursive: true });
  ensureExcluded(root);
  writeText(join(dir, "review-prompt.md"), prompt);
  writeJSON(join(dir, "state.json"), { id, kind: "review", title, state: "queued", cwd, guard_dir: guard, watch_dir: guard ? null : cwd, task_ref: taskRef, spec, target_kind: kind, created_at: nowIso(), updated_at: nowIso(), history: [{ at: nowIso(), event: "review_started" }], warnings: [] });
  saveSessions(root, id, { task: id, master: opts.master || null, implementer: null, reviewer: null });
  writeJSON(join(dir, "request.json"), { mode: "review" });
  startWorker(root, id);
  return { id, title, kind, next: [`用 crew wait ${id} 等审核结果。`] };
}

// ---------------- continue / retry / ask ----------------

function requireIdle(root, id, config = loadConfig(root)) {
  const st = loadState(root, id);
  if (st.kind !== "task") fail("bad_target", `${id} 不是实现任务。`);
  if (lockedBy(root, id) || (!SETTLED.has(st.state) && workerAlive(st))) fail("busy", `任务 ${id} 还在跑（${STATE_LABEL[st.state] || st.state}），或者正在被审核、提问，等它停下再说。`, { hint: `crew wait ${id}；要停就 crew cancel ${id}。` });
  if (st.state === "merged") fail("merged", `任务 ${id} 已经合并了。`, { hint: "要接着改就新开一个任务。" });
  const wt = worktreePath(root, config, id);
  if (!isCrewWorktree(root, wt, wt)) fail("no_worktree", `任务 ${id} 的 worktree 不在了或者坏了（.git 丢了）：${tildify(wt)}`, { hint: "crew 不会在坏掉的 worktree 里动手。让用户检查这个目录，必要时用新 id 重新派工。" });
  return { ...st, worktree: wt };
}

export function cont(opts, args) {
  const root = repoRoot(opts);
  const [id, ...rest] = args;
  if (!id) fail("missing_arg", "要给任务 ID。");
  const text = (opts.text && opts.text !== true ? String(opts.text) : rest.join(" ")).trim();
  if (!text) fail("missing_arg", "要写清这次追加什么修改。", { hint: 'crew continue <ID> "<要求>"' });
  const st = requireIdle(root, id);
  const ses = loadSessions(root, id);
  const plan = { id, implementer: st.implementer, session: ses.implementer ? ses.implementer.session_id : null, request: text, note: ses.implementer && ses.implementer.session_id ? "续接实现方原来的会话" : "没有可续接的会话，会开新会话并附上接手包" };
  if (!opts.yes) return { mode: "plan", plan, next: ["确认后加 --yes 重跑。"] };
  writeJSON(join(runDir(root, id), "request.json"), { mode: "continue", text });
  saveState(root, id, { state: "queued", message: "手动追加修改，等待名额" });
  startWorker(root, id);
  return { mode: "started", id, next: [`crew wait ${id}`] };
}

export function retry(opts, args) {
  const root = repoRoot(opts);
  const config = loadConfig(root);
  const id = args[0];
  if (!id) fail("missing_arg", "要给任务 ID。");
  const st = requireIdle(root, id);
  const impl = opts.implementer && opts.implementer !== true ? String(opts.implementer) : null;
  if (impl) adapter(impl).bin(config);
  const note = opts.note && opts.note !== true ? String(opts.note) : null;
  const plan = { id, from_state: effectiveState(st), implementer: impl || st.implementer, change_implementer: !!(impl && impl !== st.implementer), note, rework_budget: loadConfig(root).max_rework };
  if (!opts.yes) return { mode: "plan", plan, next: ["确认后加 --yes 重跑。换实现方时会开新会话并附上接手包。"] };
  writeJSON(join(runDir(root, id), "request.json"), { mode: "retry", implementer: impl, note });
  saveState(root, id, { state: "queued", message: "重试，等待名额" });
  startWorker(root, id);
  return { mode: "started", id, next: [`crew wait ${id}`] };
}

export async function ask(opts, args) {
  const root = repoRoot(opts);
  const config = loadConfig(root);
  const [id, ...rest] = args;
  if (!id) fail("missing_arg", "要给任务 ID。");
  const role = opts.reviewer ? "reviewer" : "implementer";
  const q = (opts.question && opts.question !== true ? String(opts.question) : rest.join(" ")).trim();
  if (!q) fail("missing_arg", "要写问题。", { hint: 'crew ask <ID> --implementer "<问题>"' });
  const st = requireIdle(root, id, config);
  const ses = loadSessions(root, id);
  const rec = ses[role];
  if (!rec || !rec.session_id) fail("no_session", `任务 ${id} 还没有${role === "reviewer" ? "审核方" : "实现方"}的会话。`);
  const cli = rec.cli || (role === "reviewer" ? "codex" : st.implementer);
  const a = adapter(cli);
  const bin = a.bin(config);
  // 提问期间占住任务锁：不许同时 continue / retry / review --task 动这个 worktree
  if (!acquireLock(root, id)) fail("busy", `任务 ${id} 正在被别的命令使用。`);
  let child = null;
  const onSig = async () => {
    if (child) await killGroupAndWait(child, 5000);
    releaseLock(root, id);
    process.exit(130);
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  try {
    const wt = st.worktree;
    const dir = join(runDir(root, id), "asks", stamp());
    const prompt = askPrompt(q, { role });
    writeText(join(dir, "prompt.md"), prompt);
    const warnings = [];
    if (cli === "codex" && !config.codex.review_resume) warnings.push("codex 续接时能不能保证只读还没测过（TODO-C1，跑 crew doctor --smoke 测）；crew 会在问完后检查工作区。");
    const before = fingerprint(wt);
    const cleanBefore = statusEntries(wt).length === 0;
    const built = a.build({ config, mode: "resume", sessionId: rec.session_id, cwd: wt, prompt, purpose: "ask", lastMessagePath: cli === "codex" ? join(dir, "last-message.txt") : null });
    const res = await runProcess({ cmd: bin.cmd, args: [...bin.pre, ...built.args], cwd: built.cwd, input: built.input, env: { ...(built.env || {}), CREW_INSIDE: id }, timeoutMs: (Number(opts.timeout) || config.ask_timeout_minutes * 60) * 1000, stdoutPath: join(dir, "events.jsonl"), stderrPath: join(dir, "stderr.log"), onSpawn: (pid) => (child = pid) });
    child = null;
    const p = a.parse(res, { lastMessagePath: cli === "codex" ? join(dir, "last-message.txt") : null });
    if (fingerprint(wt) !== before) {
      if (cleanBefore && isCrewWorktree(root, wt, wt)) {
        const touched = statusEntries(wt).map((e) => e.path);
        git(["reset", "-q", "--hard", "HEAD"], wt, { allowFail: true });
        git(["clean", "-fdq"], wt, { allowFail: true });
        warnings.push(`提问期间 worktree 被改动了（提问应该只读），已还原：${touched.slice(0, 10).join("、") || "（提交记录）"}`);
      } else warnings.push("提问期间 worktree 被改动了；里面原本就有没提交的改动，crew 没有撤销，请 crew show 后自己看。");
    }
    writeJSON(join(dir, "run.json"), { cli, role, session: rec.session_id, exit: res.exit, timedOut: res.timedOut, ok: p.ok, reason: p.reason });
    if (p.finalText) writeText(join(dir, "answer.md"), p.finalText);
    if (!p.ok) fail("ask_failed", `提问没成功：${p.reason}`, { details: { error: p.error, dir: tildify(dir) } });
    return { id, role, cli, session: rec.session_id, answer: p.finalText, warnings };
  } finally {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    releaseLock(root, id);
  }
}

// ---------------- merge / cancel ----------------

export function merge(opts, args) {
  const root = repoRoot(opts);
  const config = loadConfig(root);
  const id = args[0];
  if (!id) fail("missing_arg", "要给任务 ID。");
  const st = requireIdle(root, id, config);
  if (st.state !== "ready" && !opts.force) fail("not_ready", `任务 ${id} 现在是「${STATE_LABEL[st.state] || st.state}」，不是待合并。`, { hint: "确实要合并（比如你自己看过了）就加 --force。" });
  // worktree 里还有没提交的改动（多半是没通过的那一轮）：合并只会带走已提交的部分，删 worktree 会把它们丢掉，所以不论 --force 都拒绝
  const left = statusEntries(st.worktree).map((e) => e.path);
  if (left.length) fail("worktree_dirty", `任务 ${id} 的 worktree 里还有 ${left.length} 个没提交的改动，合并会丢掉它们。`, { details: { files: left.slice(0, 30) }, hint: `这些改动没通过检查，所以 crew 没提交。要它们就 crew continue ${id} 让实现方收尾；不要的话请用户自己确认后在 worktree 里清掉，再合并。` });
  if (mergeInProgress(root)) fail("merge_in_progress", "主仓库里有一个没收尾的合并（MERGE_HEAD 存在）。", { hint: "先让用户完成或放弃那次合并。" });
  const cur = currentBranch(root);
  if (cur !== st.base) fail("wrong_branch", `主仓库当前在 ${cur || "detached HEAD"}，要先切到基线 ${st.base} 再合并。`);
  const dirty = trackedDirty(root);
  if (dirty) fail("dirty", "主仓库有没提交的改动，先提交或暂存再合并。", { details: { status: dirty.split("\n").slice(0, 20) } });
  const tip = revParse(root, st.branch);
  if (st.ready_commit && tip !== st.ready_commit && !opts.force) fail("branch_moved", `分支 ${st.branch} 的最新提交（${String(tip).slice(0, 12)}）不是审核通过的那个（${st.ready_commit.slice(0, 12)}），之后有人动过。`, { hint: `重新审一次：crew review --task ${id}；确认没问题再加 --force。` });
  const commits = git(["log", "--oneline", `${st.base_commit}..${st.branch}`], root, { allowFail: true }).out.split("\n").filter(Boolean);
  if (!commits.length) fail("nothing", `分支 ${st.branch} 上没有新提交。`);
  const stat = git(["diff", "--stat", `${st.base}...${st.branch}`], root, { allowFail: true }).out;
  const plan = { id, into: st.base, branch: st.branch, commits, diffstat: stat, then: ["删除 worktree", `删除分支 ${st.branch}`], keeps: `运行记录 ${tildify(runDir(root, id))}` };
  if (!opts.yes) return { mode: "plan", plan, next: ["把要合并的提交和改动讲给用户，确认后加 --yes。"] };
  const m = git(["merge", "--no-ff", "-m", `crew: 合并 ${id}（${st.title}）`, st.branch], root, { allowFail: true, ident: !git(["config", "user.email"], root, { allowFail: true }).ok });
  if (!m.ok) {
    // 前面确认过合并前没有 MERGE_HEAD，所以这里撤销的只会是我们自己这次
    if (mergeInProgress(root)) git(["merge", "--abort"], root, { allowFail: true });
    fail("merge_conflict", `合并有冲突，已经撤销：${(m.err || m.out).slice(0, 500)}`, { hint: `基线 ${st.base} 在派工后有了和这个任务冲突的新提交。让用户选：自己在主仓库 git merge ${st.branch} 并解决冲突；或者基于最新的 ${st.base} 用新 id 重新派工（任务单可以写明「参考分支 ${st.branch} 的做法」）。` });
  }
  const sha = git(["rev-parse", "HEAD"], root).out;
  const warnings = [];
  const rm = worktreeRemove(root, st.worktree);
  if (rm.removed) git(["branch", "-d", st.branch], root, { allowFail: true });
  else warnings.push(`已经合并了，但 worktree 没删掉（${String(rm.error || "").slice(0, 200)}），分支 ${st.branch} 也留着。请用户自己看一下 ${tildify(st.worktree)}，处理完后 git worktree remove 它。`);
  saveState(root, id, { state: "merged", message: `已合并到 ${st.base}（${sha.slice(0, 12)}）`, merged_commit: sha, merged_at: nowIso(), worktree_left: !rm.removed, ...(warnings.length ? { warnings: [...(st.warnings || []), ...warnings] } : {}) });
  if (st.dev_record) {
    const r = updateDevRecord(config, root, st.dev_record, { 任务状态: "已完成", 阻塞状态: "正常", 下一步动作: `已合并到 ${st.base}（${sha.slice(0, 12)}）` }, id);
    if (!r.ok && !r.skipped) warnings.push(`更新 bigproj 开发交付失败：${r.error}`);
  }
  refreshIndex(root);
  return { id, merged: sha, worktree_removed: rm.removed, warnings };
}

export async function cancel(opts, args) {
  const root = repoRoot(opts);
  const id = args[0];
  if (!id) fail("missing_arg", "要给任务 ID。");
  const st = loadState(root, id);
  if (["cancelled", "merged", "done"].includes(st.state)) return { id, state: st.state, note: "已经结束了，不用取消。" };
  // 停着但没收尾的（待合并、待决定、失败、超时）：取消就是放弃，不合并；worktree、分支、记录照样保留
  if (SETTLED.has(st.state)) {
    saveState(root, id, { state: "cancelled", message: `已放弃（原状态 ${st.state}，没有合并；工作目录和记录都保留）`, pid: null, child_pid: null });
    refreshIndex(root);
    return { id, state: "cancelled", previous: st.state, note: "已放弃，没有合并。worktree 和分支还在，要删先问用户。" };
  }
  writeFileSync(join(runDir(root, id), "cancel"), nowIso());
  // worker 活着就交给它：它会先杀掉正在跑的 CLI（整个进程组）、确认没了，再记成已取消
  if (workerAlive(st)) {
    try {
      process.kill(st.pid, "SIGTERM");
    } catch {
      /* 已退出 */
    }
    for (let i = 0; i < 40; i++) {
      const s = loadState(root, id);
      if (SETTLED.has(s.state)) return { id, state: s.state, message: s.message };
      if (!workerAlive(s)) break;
      await sleep(500);
    }
  }
  // worker 已经没了，但它启动的 CLI 可能还在：直接收拾进程组
  const s = loadState(root, id);
  if (s.child_pid && groupAlive(s.child_pid)) await killGroupAndWait(s.child_pid, 5000);
  saveState(root, id, { state: "cancelled", message: "已取消（工作目录和记录都保留）", pid: null, child_pid: null });
  refreshIndex(root);
  return { id, state: "cancelled" };
}
