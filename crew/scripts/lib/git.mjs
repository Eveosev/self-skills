// git 操作。所有调用都带 GIT_OPTIONAL_LOCKS=0：git status 之类不去抢 index.lock，
// 避免和用户自己的 git、编辑器、其他 Agent 抢锁或留下锁文件。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fail } from "./util.mjs";

const IDENT = ["-c", "user.name=crew", "-c", "user.email=crew@localhost"];
// 中文等非 ASCII 文件名原样输出，不转成 "\344\270..."，否则范围检查永远对不上
const BASE = ["-c", "core.quotePath=false"];

export function git(args, cwd, { allowFail = false, input, env = {}, ident = false } = {}) {
  const full = [...BASE, ...(ident ? IDENT : []), ...args];
  const r = spawnSync("git", full, {
    cwd,
    input,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...env },
  });
  if (r.error) fail("git_missing", `git 无法运行：${r.error.message}`);
  const out = { ok: r.status === 0, status: r.status, out: (r.stdout || "").replace(/\n$/, ""), err: (r.stderr || "").trim() };
  if (!out.ok && !allowFail) fail("git_failed", `git ${args.join(" ")} 失败：${(out.err || out.out).slice(0, 600)}`);
  return out;
}

// 主仓库根目录：在 crew 自己的 worktree 里运行时也能找回主仓库。
export function mainRoot(cwd) {
  const r = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, { allowFail: true });
  let common = r.ok ? r.out : null;
  if (!common) {
    const r2 = git(["rev-parse", "--git-common-dir"], cwd, { allowFail: true });
    if (!r2.ok) return null;
    common = isAbsolute(r2.out) ? r2.out : resolve(cwd, r2.out);
  }
  if (basename(common) === ".git") return dirname(common);
  const top = git(["rev-parse", "--show-toplevel"], cwd, { allowFail: true });
  return top.ok ? top.out : null;
}

export function commonDir(root) {
  const r = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], root, { allowFail: true });
  if (r.ok) return r.out;
  return join(root, ".git");
}

export function currentBranch(dir) {
  const r = git(["rev-parse", "--abbrev-ref", "HEAD"], dir, { allowFail: true });
  return r.ok && r.out !== "HEAD" ? r.out : null;
}

export function revParse(dir, ref) {
  const r = git(["rev-parse", "--verify", `${ref}^{commit}`], dir, { allowFail: true });
  return r.ok ? r.out : null;
}

export function branchExists(root, branch) {
  return git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], root, { allowFail: true }).ok;
}

// 把 .crew/ 加进 <git 目录>/info/exclude：只在本机生效，不改仓库里的 .gitignore。
// worktree 共用这个目录，所以 worktree 里也会忽略 .crew/。
export function ensureExcluded(root) {
  const dir = join(commonDir(root), "info");
  const p = join(dir, "exclude");
  const text = existsSync(p) ? readFileSync(p, "utf8") : "";
  if (/^\/?\.crew\/?\s*$/m.test(text)) return false;
  mkdirSync(dir, { recursive: true });
  appendFileSync(p, `${text && !text.endsWith("\n") ? "\n" : ""}# crew 的运行记录和 worktree\n/.crew/\n`);
  return true;
}

export function worktreeAdd(root, path, branch, base) {
  git(["worktree", "add", "-b", branch, path, base], root);
}

// 只删干净的 worktree，不加 --force：有没提交的改动就留着，由调用方报告。
export function worktreeRemove(root, path) {
  const r = git(["worktree", "remove", path], root, { allowFail: true });
  return { removed: r.ok, error: r.ok ? null : r.err || r.out };
}

function realOrNull(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

// dir 确实是 root 的一个 crew worktree：路径就是 expected，它自己是 git 顶层目录，
// git 目录在主仓库的 <common>/worktrees/ 下。.git 丢了的残留目录会让 git 往上找到主仓库，
// 那样 reset / clean / add 就会落到主仓库上——所以每次动手前都要过这一关。
export function isCrewWorktree(root, dir, expected) {
  const rd = realOrNull(dir);
  const re = realOrNull(expected);
  const rr = realOrNull(root);
  if (!rd || !re || !rr || rd !== re || rd === rr || rr.startsWith(rd + sep)) return false;
  const env = { GIT_CEILING_DIRECTORIES: dirname(rd) };
  const top = git(["rev-parse", "--show-toplevel"], rd, { allowFail: true, env });
  if (!top.ok || realOrNull(top.out) !== rd) return false;
  let gd = git(["rev-parse", "--path-format=absolute", "--git-dir"], rd, { allowFail: true, env });
  if (!gd.ok) {
    gd = git(["rev-parse", "--git-dir"], rd, { allowFail: true, env });
    if (gd.ok && !isAbsolute(gd.out)) gd.out = resolve(rd, gd.out);
  }
  const common = realOrNull(commonDir(root));
  const g = gd.ok ? realOrNull(gd.out) : null;
  return !!(g && common && g.startsWith(join(common, "worktrees") + sep));
}

// git status -z：[{ xy, path }]，路径原样（含空格、中文、换行）
export function statusEntries(dir, extra = ["-uall"]) {
  const out = git(["status", "--porcelain=v1", "-z", "--no-renames", ...extra], dir, { allowFail: true }).out;
  return out
    .split("\0")
    .filter(Boolean)
    .map((e) => ({ xy: e.slice(0, 2), path: e.slice(3) }));
}

function zlist(args, dir) {
  return git(args, dir, { allowFail: true }).out.split("\0").filter(Boolean);
}

// 工作区当前状态的指纹（含未跟踪文件）：只读，不动 index。
// 软链只记它指向哪里，不跟进去；FIFO、设备文件之类只记类型，不读。
export function fingerprint(dir) {
  const head = git(["rev-parse", "HEAD"], dir, { allowFail: true }).out;
  const entries = statusEntries(dir);
  const h = createHash("sha256").update(head).update("\n");
  for (const { xy, path } of entries) {
    h.update(xy).update(path).update("\0");
    const p = join(dir, path);
    try {
      const s = lstatSync(p);
      if (s.isSymbolicLink()) h.update("link:").update(readlinkSync(p));
      else if (!s.isFile()) h.update(s.isDirectory() ? "dir" : "special");
      else if (s.size > 64 * 1024 * 1024) h.update(`big:${s.size}:${s.mtimeMs}`);
      else h.update(readFileSync(p));
    } catch {
      h.update("<gone>");
    }
    h.update("\0");
  }
  return h.digest("hex");
}

// 相对 base 改了哪些文件（已提交 + 未提交 + 未跟踪），路径相对仓库根。
export function changedFiles(dir, base) {
  const a = zlist(["diff", "--name-only", "-z", "--no-renames", base], dir);
  const b = zlist(["ls-files", "-z", "--others", "--exclude-standard"], dir);
  return [...new Set([...a, ...b])].sort();
}

// 相对 base 的 diff（含未跟踪文件）：先 git add -A 到 index（这是 crew 自己的 worktree），再比较。
export function diffVsBase(dir, base) {
  git(["add", "-A"], dir, { allowFail: true });
  const stat = git(["diff", "--cached", "--stat", base], dir, { allowFail: true }).out;
  const patch = git(["diff", "--cached", "--no-color", base], dir, { allowFail: true }).out;
  const short = git(["diff", "--cached", "--shortstat", base], dir, { allowFail: true }).out.trim();
  return { stat, patch, short };
}

export function commitAll(dir, message) {
  git(["add", "-A"], dir);
  const staged = git(["diff", "--cached", "--quiet"], dir, { allowFail: true });
  if (staged.ok) return null;
  const hasIdent = git(["config", "user.email"], dir, { allowFail: true }).ok;
  git(["commit", "-q", "--no-verify", "-m", message], dir, { ident: !hasIdent });
  return git(["rev-parse", "HEAD"], dir).out;
}

// 主工作区里有没有已跟踪文件的改动（未跟踪的不算）。
export function trackedDirty(dir) {
  return git(["status", "--porcelain=v1", "--untracked-files=no"], dir, { allowFail: true }).out.trim();
}

// 正在合并（用户自己的 merge 还没收尾）
export function mergeInProgress(dir) {
  return git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], dir, { allowFail: true }).ok;
}

export function mainStatus(root) {
  return git(["status", "--porcelain=v1", "-uall"], root, { allowFail: true }).out;
}

// ---------- 范围检查 ----------

function globToRegex(glob) {
  let g = glob.trim().replace(/^\.\//, "");
  if (g.endsWith("/")) g += "**";
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const j = g.indexOf("}", i);
      if (j > i) {
        re += "(?:" + g.slice(i + 1, j).split(",").map((x) => x.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|") + ")";
        i = j;
      } else re += "\\{";
    } else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  // 不带通配符的写法也匹配它下面的文件：src/loop 等于 src/loop/**
  const plain = !/[*?{]/.test(glob);
  return new RegExp(`^${re}${plain ? "(?:/.*)?" : ""}$`);
}

export function matchesScope(file, scope) {
  return scope.some((g) => globToRegex(g).test(file));
}

export function scopeViolations(files, scope) {
  return files.filter((f) => !matchesScope(f, scope));
}
