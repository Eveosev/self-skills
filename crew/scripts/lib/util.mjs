// 通用工具：错误类型、JSON 读写、时间、slug。
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { homedir } from "node:os";

export const VERSION = "0.1.0";

export class CrewError extends Error {
  constructor(code, message, { hint, details } = {}) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.details = details;
  }
}

export function fail(code, message, extra) {
  throw new CrewError(code, message, extra);
}

export function readJSON(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if (fallback !== undefined) return fallback;
    fail("bad_json", `无法解析 ${path}：${e.message}`);
  }
}

// 原子写：先写临时文件再改名，避免并发读到半个文件。
export function writeJSON(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, path);
}

export function writeText(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function readText(path, fallback = null) {
  return existsSync(path) ? readFileSync(path, "utf8") : fallback;
}

export function nowIso() {
  return new Date().toISOString();
}

export function pad2(n) {
  return String(n).padStart(2, "0");
}

export function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

export function isSlug(s) {
  return /^[a-z0-9][a-z0-9._-]{0,62}$/.test(String(s || ""));
}

export function expandHome(p) {
  if (!p) return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return homedir() + p.slice(1);
  return p;
}

export function tildify(p) {
  const h = homedir();
  return p && p.startsWith(h + "/") ? "~" + p.slice(h.length) : p;
}

export function crewHome() {
  return process.env.CREW_HOME ? expandHome(process.env.CREW_HOME) : homedir() + "/.crew";
}

export function tail(s, n = 4000) {
  s = String(s || "");
  return s.length > n ? "…（前面省略）\n" + s.slice(-n) : s;
}

export function head(s, n = 4000) {
  s = String(s || "");
  return s.length > n ? s.slice(0, n) + "\n…（后面省略）" : s;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// 进程还在、而且确实是 crew 自己的进程（防止重启后 PID 被别的程序复用，任务永远显示「在跑」）。
// 没有 ps 的环境退回到只看 PID。
export function crewProcAlive(pid) {
  if (!pidAlive(pid)) return false;
  const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  if (r.error || r.status == null) return true;
  const cmd = (r.stdout || "").trim();
  if (!cmd) return false;
  return /crew\.mjs|worker\.mjs/.test(cmd);
}

// 进程组还有没有活着的成员
export function groupAlive(pgid) {
  if (!pgid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// 先礼后兵：SIGTERM 整个进程组，最多等 graceMs，还在就 SIGKILL。
export async function killGroupAndWait(pgid, graceMs = 8000) {
  if (!pgid) return;
  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
    return;
  }
  const until = Date.now() + graceMs;
  while (Date.now() < until && groupAlive(pgid)) await sleep(200);
  if (groupAlive(pgid)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
}

// 原子地新建文件：已存在就返回 false。先写临时文件再 link，别人不会读到空文件。
export function createExclusive(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, content);
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function asList(v) {
  if (v == null || v === "") return [];
  return Array.isArray(v) ? v : [v];
}

// 状态：内部用英文，给人看用中文。
export const STATE_LABEL = {
  queued: "排队",
  implementing: "实现中",
  checking: "验收中",
  reviewing: "审核中",
  ready: "待合并",
  needs_decision: "待决定",
  failed: "失败",
  timeout: "超时",
  cancelled: "已取消",
  merged: "已合并",
  done: "已完成",
};

export const SETTLED = new Set(["ready", "needs_decision", "failed", "timeout", "cancelled", "merged", "done"]);

export const VERDICT_LABEL = { pass: "通过", changes_requested: "要改", blocker: "阻塞" };
