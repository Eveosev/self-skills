// 运行记录：<仓库>/.crew/runs/<ID>/ 下的 state.json、sessions.json、各轮文件；
// .crew/index.json 总索引；worker 锁；并发名额；实现方健康记录（~/.crew/health.json）。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createExclusive, crewHome, crewProcAlive, fail, isSlug, nowIso, readJSON, SETTLED, sleep, STATE_LABEL, writeJSON } from "./util.mjs";

export function crewDir(root) {
  return join(root, ".crew");
}

export function runsDir(root) {
  return join(root, ".crew", "runs");
}

// 所有 ID 都在这里校验一次：防止 ../ 之类把记录写到 .crew/runs 外面。
export function runDir(root, id) {
  if (!isSlug(id)) fail("bad_id", `ID 只能用小写字母、数字和 . _ -，最长 63 个字符：${id}`);
  return join(runsDir(root), id);
}

// 任务的 worktree 路径只由仓库和任务 ID 决定，不信 state.json 里记的（它在实现方够得着的地方）。
export function worktreePath(root, config, id) {
  if (!isSlug(id)) fail("bad_id", `ID 不合法：${id}`);
  return resolve(root, (config && config.worktree_dir) || ".crew/worktrees", id);
}

export function runExists(root, id) {
  return existsSync(join(runDir(root, id), "state.json"));
}

export function loadState(root, id) {
  const s = readJSON(join(runDir(root, id), "state.json"), null);
  if (!s) fail("unknown_run", `没有这个任务或审核：${id}`, { hint: "用 crew status 看有哪些。" });
  return s;
}

export function saveState(root, id, patch) {
  const p = join(runDir(root, id), "state.json");
  const cur = readJSON(p, {});
  const next = { ...cur, ...patch, updated_at: nowIso() };
  writeJSON(p, next);
  return next;
}

export function addHistory(root, id, entry) {
  const p = join(runDir(root, id), "state.json");
  const cur = readJSON(p, {});
  const h = cur.history || [];
  h.push({ at: nowIso(), ...entry });
  writeJSON(p, { ...cur, history: h, updated_at: nowIso() });
}

export function loadSessions(root, id) {
  return readJSON(join(runDir(root, id), "sessions.json"), { task: id, master: null, implementer: null, reviewer: null });
}

export function saveSessions(root, id, s) {
  writeJSON(join(runDir(root, id), "sessions.json"), s);
}

export function updateSessions(root, id, fn) {
  const s = loadSessions(root, id);
  fn(s);
  saveSessions(root, id, s);
  return s;
}

export function listRuns(root) {
  const d = runsDir(root);
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((n) => existsSync(join(d, n, "state.json")))
    .map((n) => readJSON(join(d, n, "state.json"), null))
    .filter(Boolean)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

// worker 是否还活着：state 里记了 pid，且进程存在。
export function workerAlive(state) {
  return !!(state && state.pid && crewProcAlive(state.pid));
}

export function effectiveState(st) {
  if (!st) return null;
  if (!SETTLED.has(st.state) && !workerAlive(st)) return "stale";
  return st.state;
}

export function summarize(st, sessions) {
  const eff = effectiveState(st);
  return {
    id: st.id,
    kind: st.kind,
    title: st.title,
    state: eff,
    label: eff === "stale" ? `worker 已退出（停在「${STATE_LABEL[st.state] || st.state}」，可以 crew retry）` : STATE_LABEL[eff] || eff,
    implementer: st.implementer || null,
    round: st.round || 0,
    rework_used: st.rework_used || 0,
    max_rework: st.max_rework,
    verdict: st.verdict || null,
    message: st.message || null,
    branch: st.branch || null,
    started_at: st.created_at,
    updated_at: st.updated_at,
    last_event_at: st.last_event_at || null,
    implementer_session: sessions && sessions.implementer ? sessions.implementer.session_id : null,
    reviewer_session: sessions && sessions.reviewer ? sessions.reviewer.session_id : null,
  };
}

export function refreshIndex(root) {
  try {
    const runs = listRuns(root).map((st) => summarize(st, loadSessions(root, st.id)));
    writeJSON(join(crewDir(root), "index.json"), { updated_at: nowIso(), runs });
  } catch {
    /* 索引只是给人看的，写失败不影响任务 */
  }
}

// ---------- worker 锁：一个任务（以及它的会话）同一时间只有一个进程 ----------

export function lockPath(root, id) {
  return join(runDir(root, id), "worker.lock");
}

function holder(p) {
  try {
    return Number(readFileSync(p, "utf8").trim()) || 0;
  } catch {
    return 0;
  }
}

// 锁文件里是持有者的 PID。持有者不在了（或 PID 被别的程序复用了）就当作过期锁清掉。
export function acquireLock(root, id) {
  const p = lockPath(root, id);
  for (let i = 0; i < 2; i++) {
    if (createExclusive(p, String(process.pid))) return true;
    const pid = holder(p);
    if (pid === process.pid) return true;
    if (pid && crewProcAlive(pid)) return false;
    rmSync(p, { force: true });
  }
  return false;
}

export function releaseLock(root, id) {
  const p = lockPath(root, id);
  if (holder(p) === process.pid) rmSync(p, { force: true });
}

export function lockedBy(root, id) {
  const p = lockPath(root, id);
  if (!existsSync(p)) return null;
  const pid = holder(p);
  return pid && pid !== process.pid && crewProcAlive(pid) ? pid : null;
}

// ---------- 并发名额：全仓库最多 max_parallel 个实现进程，每个实现方另有上限 ----------

function slotsDir(root) {
  return join(crewDir(root), "slots");
}

function liveSlots(root) {
  const d = slotsDir(root);
  if (!existsSync(d)) return [];
  const out = [];
  for (const f of readdirSync(d)) {
    if (f.endsWith(".tmp")) continue;
    const p = join(d, f);
    const pid = holder(p);
    if (pid && crewProcAlive(pid)) out.push(f);
    else rmSync(p, { force: true });
  }
  return out;
}

export async function acquireSlot(root, impl, config, { onWait, shouldStop } = {}) {
  mkdirSync(slotsDir(root), { recursive: true });
  const max = config.max_parallel || 3;
  const per = (config.per_implementer_parallel || {})[impl] || max;
  for (;;) {
    if (shouldStop && shouldStop()) return null;
    const live = liveSlots(root);
    const mine = live.filter((f) => f.startsWith(impl + "."));
    if (live.length < max && mine.length < per) {
      for (let n = 0; n < per; n++) {
        const name = `${impl}.${n}`;
        if (createExclusive(join(slotsDir(root), name), String(process.pid))) return name;
      }
    }
    if (onWait) onWait(live.length, max);
    await sleep(Number(process.env.CREW_SLOT_POLL_MS || 4000));
  }
}

export function releaseSlot(root, name) {
  if (name) rmSync(join(slotsDir(root), name), { force: true });
}

// ---------- 实现方健康：连续两次「零改动」就标为不可用（auto 不再选它） ----------

export function healthPath() {
  return join(crewHome(), "health.json");
}

export function loadHealth() {
  return readJSON(healthPath(), {});
}

export function noteImplementerResult(impl, { changed }) {
  const h = loadHealth();
  const e = h[impl] || { zero_streak: 0, disabled: false };
  e.zero_streak = changed ? 0 : (e.zero_streak || 0) + 1;
  if (e.zero_streak >= 2) {
    e.disabled = true;
    e.disabled_at = nowIso();
    e.reason = "连续两次运行没有任何改动（可能没调用工具、编造了结果）";
  }
  if (changed && e.disabled) {
    e.disabled = false;
    e.reason = null;
  }
  h[impl] = e;
  writeJSON(healthPath(), h);
  return e;
}

export function resetHealth(impl) {
  const h = loadHealth();
  delete h[impl];
  writeJSON(healthPath(), h);
}
