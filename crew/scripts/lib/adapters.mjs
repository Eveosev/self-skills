// 三个 CLI 的适配：怎么拼命令、怎么从输出里拿会话 ID / 最终回复 / 成败 / 实际模型。
// 参数来自官方文档和社区资料，版本变化快，具体以本机 --help 为准（crew doctor 会核对）。
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveBin } from "./config.mjs";
import { parseJsonLines } from "./proc.mjs";
import { expandHome, fail } from "./util.mjs";

function need(name, configured) {
  const b = resolveBin(name, configured);
  if (!b) {
    const hint = {
      codex: "安装 Codex CLI（npm install -g @openai/codex 或 brew install codex），或在 ~/.crew/config.json 里写 codex.bin。",
      dsh: "安装 DeepSeek Harness 的 dsh，或在 ~/.crew/config.json 里写 dsh.bin。",
      zcode: "官方 zcode CLI 在 ZCode App 里，crew 会自己去 /Applications/ZCode.app/Contents/Resources/glm/zcode.cjs 找；App 装在别处就在 ~/.crew/config.json 里写 zcode.bin（指向 zcode.cjs 或你的 zcode 命令）。",
    }[name];
    fail("cli_missing", `找不到 ${name}。`, { hint });
  }
  return b;
}

function firstString(o, keys) {
  for (const k of keys) {
    const v = k.split(".").reduce((x, p) => (x == null ? x : x[p]), o);
    if (typeof v === "string" && v.trim()) return v;
  }
  return null;
}

function scanModel(obj) {
  // 在一个事件对象里找模型名
  let found = null;
  const walk = (o, depth) => {
    if (found || depth > 5 || !o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      if (found) return;
      if ((k === "model" || k === "modelId" || k === "model_id") && typeof v === "string" && v) found = v;
      else if (typeof v === "object") walk(v, depth + 1);
    }
  };
  walk(obj, 0);
  return found;
}

const RESUME_REJECT = /already owned by an active write handle|(unknown|no stored|not found|does not exist|refus|cannot (resume|adopt)|no such|invalid).{0,40}session|session.{0,40}(unknown|not found|does not exist|refus|missing|invalid)|找不到.{0,6}会话|会话.{0,10}(不存在|找不到)/i;

// ---------------- codex（审核） ----------------

export const codex = {
  name: "codex",
  bin(config) {
    return need("codex", config.codex.bin);
  },
  // purpose: review | ask
  build({ config, mode, sessionId, cwd, prompt, model, effort, lastMessagePath, schemaPath, skipGitCheck }) {
    const c = config.codex;
    const m = model || c.model;
    const e = effort || c.effort;
    const modelArgs = [...(m ? ["-m", m] : []), ...(e ? ["-c", `model_reasoning_effort="${e}"`] : [])];
    let args;
    if (mode === "resume") {
      args = ["exec", "-C", cwd, ...(skipGitCheck ? ["--skip-git-repo-check"] : []), "resume", sessionId, "--json", ...(lastMessagePath ? ["-o", lastMessagePath] : []), ...(c.resume_sandbox_args || []), ...modelArgs, ...(c.extra_args || []), "-"];
    } else {
      args = ["exec", "-C", cwd, "--sandbox", c.sandbox || "read-only", "--json", ...(lastMessagePath ? ["-o", lastMessagePath] : []), ...(schemaPath ? ["--output-schema", schemaPath] : []), ...modelArgs, ...(skipGitCheck ? ["--skip-git-repo-check"] : []), ...(c.extra_args || []), "-"];
    }
    return { args, input: prompt, cwd };
  },
  sessionFromEvent(ev) {
    return ev && ev.type === "thread.started" ? ev.thread_id || null : null;
  },
  parse(res, { lastMessagePath } = {}) {
    const events = parseJsonLines(res.stdout);
    let sessionId = null;
    let finalText = null;
    let failure = null;
    let usage = null;
    for (const ev of events) {
      if (!sessionId) sessionId = codex.sessionFromEvent(ev);
      if (ev.type === "item.completed" && ev.item && ev.item.type === "agent_message") finalText = ev.item.text || finalText;
      if (ev.type === "turn.completed" && ev.usage) usage = ev.usage;
      if (ev.type === "turn.failed") failure = firstString(ev, ["error.message", "message"]) || "turn.failed";
      if (ev.type === "error") failure = firstString(ev, ["message", "error.message"]) || "error";
    }
    if (lastMessagePath && existsSync(lastMessagePath)) {
      const t = readFileSync(lastMessagePath, "utf8").trim();
      if (t) finalText = t;
    }
    const ok = res.exit === 0 && !res.timedOut && !failure && !!finalText;
    return {
      sessionId,
      finalText,
      usage,
      ok,
      reason: ok ? "completed" : res.timedOut ? "timeout" : failure || (res.exit !== 0 ? `退出码 ${res.exit}` : "没有最终回复"),
      resumeRejected: !ok && RESUME_REJECT.test(`${res.stderr}\n${failure || ""}`),
      error: ok ? null : (failure || res.stderr || "").slice(-2000),
    };
  },
  // 实际模型：会话文件里 turn_context 之类的记录带 model（找不到返回 null）
  actualModel(sessionId) {
    if (!sessionId) return null;
    const root = join(homedir(), ".codex", "sessions");
    const file = findCodexSession(root, sessionId);
    if (!file) return null;
    const text = readFileSync(file, "utf8").split("\n").slice(0, 400);
    for (const line of text) {
      try {
        const m = scanModel(JSON.parse(line));
        if (m) return m;
      } catch {
        /* 跳过 */
      }
    }
    return null;
  },
};

function findCodexSession(root, id) {
  if (!existsSync(root)) return null;
  const years = readdirSync(root).filter((y) => /^\d{4}$/.test(y)).sort().reverse();
  let seen = 0;
  for (const y of years) {
    for (const m of readdirSync(join(root, y)).sort().reverse()) {
      for (const d of readdirSync(join(root, y, m)).sort().reverse()) {
        if (++seen > 60) return null;
        const dir = join(root, y, m, d);
        const f = readdirSync(dir).find((n) => n.includes(id) && n.endsWith(".jsonl"));
        if (f) return join(dir, f);
      }
    }
  }
  return null;
}

// ---------------- dsh（实现） ----------------

// 从桌面 profile 的 cordis.patch.yml 里按 id 拷出 provider 定义（顶层数组的条目，以「- id:」开头）。
export function extractPatchEntries(text, ids) {
  const lines = text.split("\n");
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    if (/^- /.test(line)) {
      if (cur) blocks.push(cur);
      cur = [line];
    } else if (cur && (line.startsWith(" ") || line.trim() === "")) cur.push(line);
    else if (cur && /^#/.test(line)) {
      blocks.push(cur);
      cur = null;
    } else if (cur) {
      blocks.push(cur);
      cur = null;
    }
  }
  if (cur) blocks.push(cur);
  const out = {};
  for (const b of blocks) {
    const m = /^-\s+id:\s*["']?([\w@./-]+)["']?\s*$/.exec(b[0]);
    if (m && ids.includes(m[1])) out[m[1]] = b.join("\n").replace(/\s+$/, "");
  }
  return out;
}

export function dshModel(spec, config) {
  const c = config.dsh;
  const want = spec && spec.model && spec.model.implementer;
  let provider = c.provider;
  let model = c.model;
  if (want) {
    const i = want.indexOf("/");
    if (i > 0) {
      provider = want.slice(0, i);
      model = want.slice(i + 1);
    } else model = want;
  }
  const effort = (spec && spec.model && spec.model.effort) || c.reasoning_effort || null;
  return { provider, model, effort };
}

// 生成 --patch 覆盖文件的内容；拿不到 provider 定义时返回 null（就用 headless 自带的默认模型）。
export function dshPatch(spec, config) {
  const c = config.dsh;
  if (!c.provider_source) return { patch: null, warning: "没配 dsh.provider_source，dsh headless 用它自带的默认模型。", model: null };
  const src = expandHome(c.provider_source);
  if (!existsSync(src)) return { patch: null, warning: `dsh 的 provider 定义文件不存在：${c.provider_source}；headless 用它自带的默认模型。`, model: null };
  const entries = extractPatchEntries(readFileSync(src, "utf8"), c.provider_entry_ids || ["llm-pi-ai"]);
  const missing = (c.provider_entry_ids || []).filter((id) => !entries[id]);
  const m = dshModel(spec, config);
  const parts = [
    "# crew 生成：从桌面 profile 拷 provider 定义，并指定这次运行用的模型。",
    ...Object.values(entries),
    "- id: agent-default-model",
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    "  config:",
    `    provider: ${m.provider}`,
    `    model: ${m.model}`,
    ...(m.effort ? [`    reasoningEffort: ${m.effort}`] : []),
    "",
  ];
  return {
    patch: parts.join("\n"),
    warning: missing.length ? `${c.provider_source} 里没找到 ${missing.join("、")}，覆盖文件里只写了模型选择。` : null,
    model: `${m.provider}/${m.model}`,
  };
}

// codex 连不上服务时的报错（不是任务本身失败），crew 会整次重跑。
const NETWORK_ERROR = /(Reconnecting\.\.\.|request timed out|connection error|ECONNRESET|ETIMEDOUT|socket hang up|stream disconnected|tls handshake|error sending request|waiting for network|connection (reset|refused|closed)|network is unreachable|dns error|failed to connect)/i;
export function isNetworkError(text) {
  return NETWORK_ERROR.test(String(text || ""));
}

// dsh 怎么设权限：旧版 headless 收 --permission-mode / --approval-policy；
// 0.2.1-rc.5 起这两个参数没了，改读环境变量 DSH_PERMISSION_MODE（审批跟着权限走：只有 danger-full-access 是 never）。
// dsh.permission_via：auto（默认，看 headless --help 有没有 --permission-mode）| flag | env。
const dshStyleCache = new Map();
export function dshPermissionStyle(config) {
  const c = config.dsh;
  if (c.permission_via === "flag" || c.permission_via === "env") return c.permission_via;
  const b = resolveBin("dsh", c.bin);
  if (!b) return "env";
  const launcher = c.launcher_args || ["--profile", "headless"];
  const key = `${b.path}|${launcher.join(" ")}`;
  if (!dshStyleCache.has(key)) {
    const r = spawnSync(b.cmd, [...b.pre, ...launcher, "--help"], { encoding: "utf8", timeout: 20000 });
    const help = `${r.stdout || ""}\n${r.stderr || ""}`;
    dshStyleCache.set(key, /(^|[\s,[])--permission-mode([\s,=\]<]|$)/m.test(help) ? "flag" : "env");
  }
  return dshStyleCache.get(key);
}

export const dsh = {
  name: "dsh",
  bin(config) {
    return need("dsh", config.dsh.bin);
  },
  build({ config, mode, sessionId, cwd, prompt, purpose, patchPath }) {
    const c = config.dsh;
    const perm = purpose === "ask" ? c.ask_permission_mode || c.permission_mode : c.permission_mode;
    const patchArgs = patchPath ? (c.patch_args || ["--patch", "{patch}"]).map((a) => a.replace("{patch}", patchPath)) : [];
    const viaFlag = dshPermissionStyle(config) === "flag";
    const args = [
      ...(c.launcher_args || ["--profile", "headless"]),
      ...patchArgs,
      "--json",
      ...(viaFlag && perm ? ["--permission-mode", perm] : []),
      ...(viaFlag && c.approval_policy ? ["--approval-policy", c.approval_policy] : []),
      ...(mode === "resume" && sessionId ? ["--session-id", sessionId] : []),
      ...(c.extra_args || []),
      "-",
    ];
    // 环境变量两种版本都设：新版靠它，旧版有参数时参数优先，多设无害。
    return { args, input: prompt, cwd, env: perm ? { DSH_PERMISSION_MODE: perm } : undefined };
  },
  sessionFromEvent(ev) {
    if (!ev) return null;
    if (ev.type === "session" || ev.type === "final") return firstString(ev, ["sessionId", "session_id", "session.id", "id"]);
    return null;
  },
  parse(res) {
    const events = parseJsonLines(res.stdout);
    let sessionId = null;
    let final = null;
    let lastText = null;
    let error = null;
    let model = null;
    let turnReason = null;
    for (const ev of events) {
      sessionId = sessionId || dsh.sessionFromEvent(ev);
      if (ev.type === "final") final = ev;
      // dsh 0.2.1-rc.5 起结束原因在 status/turn_end 上，final 只带 text
      if (ev.type === "status" && ev.phase === "turn_end" && ev.reason) turnReason = ev.reason;
      if (ev.type === "status" && ev.phase === "turn_end" && ev.reason && ev.reason.error) error = firstString(ev.reason.error, ["message", "code"]) || error;
      if (ev.type === "text") lastText = firstString(ev, ["text", "content", "delta"]) || lastText;
      if (ev.type === "error") error = firstString(ev, ["message", "error.message", "code"]) || "error";
      if (!model && (ev.type === "session" || ev.type === "status")) model = scanModel(ev);
    }
    const reasonObj = (final && final.reason) || turnReason;
    const reasonKind = reasonObj ? reasonObj.kind || reasonObj.type || null : null;
    const finalText = final ? firstString(final, ["text", "answer", "output", "message", "content", "result"]) || lastText : lastText;
    const ok = res.exit === 0 && !res.timedOut && reasonKind === "completed";
    const errText = `${res.stderr}\n${error || ""}`;
    return {
      sessionId: (final && dsh.sessionFromEvent(final)) || sessionId,
      finalText,
      ok,
      model,
      reason: ok ? "completed" : res.timedOut ? "timeout" : error || (reasonKind ? `结束原因 ${reasonKind}` : res.exit !== 0 ? `退出码 ${res.exit}` : "没有 final 事件"),
      resumeRejected: !ok && RESUME_REJECT.test(errText),
      error: ok ? null : errText.trim().slice(-2000),
    };
  },
  actualModel() {
    return null;
  },
};

// ---------------- zcode（实现，官方 CLI） ----------------

export const zcode = {
  name: "zcode",
  bin(config) {
    return need("zcode", config.zcode.bin);
  },
  build({ config, mode, sessionId, cwd, prompt, purpose }) {
    const c = config.zcode;
    // 审核和提问都只读：用 plan 模式（crew 还会在审核后还原 worktree 改动）
    const m = purpose === "ask" || purpose === "review" ? c.ask_mode || "plan" : c.mode || "build";
    const args = ["--cwd", cwd, "--prompt", prompt, "--mode", m, "--json", ...(mode === "resume" && sessionId ? ["--resume", sessionId] : []), ...(c.extra_args || [])];
    return { args, input: null, cwd };
  },
  sessionFromEvent(ev) {
    return ev ? firstString(ev, ["sessionId", "session_id", "session.id"]) : null;
  },
  parse(res) {
    let obj = null;
    const t = String(res.stdout || "").trim();
    try {
      obj = JSON.parse(t);
    } catch {
      const evs = parseJsonLines(t);
      obj = evs.length ? Object.assign({}, ...evs) : null;
    }
    const sessionId = obj ? zcode.sessionFromEvent(obj) : null;
    const finalText = obj ? firstString(obj, ["response", "text", "result", "output", "message"]) : null;
    const error = obj ? firstString(obj, ["error", "error.message"]) : null;
    const ok = res.exit === 0 && !res.timedOut && !!finalText && !error;
    const errText = `${res.stderr}\n${error || ""}`;
    return {
      sessionId,
      finalText,
      ok,
      usage: obj && obj.usage,
      reason: ok ? "completed" : res.timedOut ? "timeout" : error || (res.exit !== 0 ? `退出码 ${res.exit}` : "没有 response"),
      resumeRejected: !ok && RESUME_REJECT.test(errText),
      quota: /(429|1302|1113|quota|配额|余额|Too Many Requests|请求过于频繁|rate.?limit)/i.test(errText),
      error: ok ? null : errText.trim().slice(-2000),
    };
  },
  // 进程没吐出会话 ID 时，从 zcode 的会话库里按工作目录找最新的一条（只读打开）。
  fallbackSession(cwd, startedMs) {
    const db = join(homedir(), ".zcode", "cli", "db", "db.sqlite");
    if (!existsSync(db)) return null;
    const q = `select id, time_created from session where directory = '${String(cwd).replace(/'/g, "''")}' order by time_created desc limit 1;`;
    const r = spawnSync("sqlite3", ["-readonly", "-separator", "\t", db, q], { encoding: "utf8" });
    if (r.status !== 0 || !r.stdout.trim()) return null;
    const [id, created] = r.stdout.trim().split("\t");
    const c = Number(created);
    const ms = c > 1e12 ? c : c * 1000;
    return !startedMs || !c || ms >= startedMs - 60000 ? id : null;
  },
  // zcode 没有文件沙箱：从会话记录里取出它这次的工具调用（名字和参数），给 crew 查仓库外写入、给审核方看。
  toolCalls(sessionId) {
    if (!sessionId) return [];
    const dir = process.env.CREW_ZCODE_ROLLOUT_DIR || join(homedir(), ".zcode", "cli", "rollout");
    if (!existsSync(dir)) return [];
    const f = readdirSync(dir).find((n) => n.includes(sessionId) && n.endsWith(".jsonl"));
    if (!f) return [];
    const out = [];
    const seen = new Set();
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      try {
        const d = JSON.parse(line);
        for (const c of (d.response && d.response.toolCalls) || []) {
          const id = c.id || JSON.stringify(c);
          if (seen.has(id)) continue;
          seen.add(id);
          out.push({ name: c.name, input: c.input || c.arguments || {} });
        }
      } catch {
        /* 跳过 */
      }
    }
    return out;
  },
  actualModel(sessionId) {
    if (!sessionId) return null;
    const dir = join(homedir(), ".zcode", "cli", "rollout");
    if (!existsSync(dir)) return null;
    const f = readdirSync(dir).find((n) => n.includes(sessionId) && n.endsWith(".jsonl"));
    if (!f) return null;
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      try {
        const d = JSON.parse(line);
        const provider = firstString(d, ["request.providerId", "providerId", "request.model.providerId"]) || findKey(d, "providerId");
        const model = (typeof d.model === "string" && d.model) || findKey(d, "modelId");
        if (model) return provider ? `${provider}/${model}` : model;
      } catch {
        /* 跳过 */
      }
    }
    return null;
  },
};

function findKey(o, key, depth = 0) {
  if (!o || typeof o !== "object" || depth > 5) return null;
  if (typeof o[key] === "string") return o[key];
  for (const v of Object.values(o)) {
    const r = findKey(v, key, depth + 1);
    if (r) return r;
  }
  return null;
}

export const ADAPTERS = { codex, dsh, zcode };

export function adapter(name) {
  const a = ADAPTERS[name];
  if (!a) fail("unknown_cli", `不认识的 CLI：${name}`);
  return a;
}

export function fileMtime(p) {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}
