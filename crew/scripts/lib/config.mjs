// 配置：默认值 < ~/.crew/config.json < <仓库>/.crew/config.json；doctor --smoke 的测试结果记在 ~/.crew/probe.json。
// 三个 CLI 的参数都放在这里，CLI 升级改了参数时改配置就行，不用改代码。
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { crewHome, expandHome, readJSON, writeJSON } from "./util.mjs";

export const DEFAULTS = {
  max_parallel: 3,
  per_implementer_parallel: { dsh: 3, zcode: 2 },
  max_rework: 2,
  timeout_minutes: 30,
  review_timeout_minutes: 20,
  acceptance_timeout_minutes: 15,
  ask_timeout_minutes: 8,
  default_implementer: "dsh",
  worktree_dir: ".crew/worktrees",
  codex: {
    bin: "codex",
    model: null,
    effort: null,
    sandbox: "read-only",
    extra_args: [],
    // 网络错误（Reconnecting… / request timed out / TLS 断开等）时整次重跑的次数和每次前的等待秒数。
    // codex 内置 provider 的 stream_max_retries 不能用 -c 覆盖，只能在 crew 这层重试。
    network_retries: 4,
    network_retry_delays_s: [30, 60, 120, 240],
    // null = 按 doctor --smoke 的测试结果（TODO-C1）；true / false = 强制
    review_resume: null,
    // 续接时让它只读的参数；null = 按测试结果，测出来之前不续接审核
    resume_sandbox_args: null,
  },
  dsh: {
    bin: "dsh",
    launcher_args: ["--profile", "headless"],
    patch_args: ["--patch", "{patch}"],
    // 权限怎么传：auto 看 headless --help 有没有 --permission-mode；没有就用环境变量 DSH_PERMISSION_MODE
    permission_via: "auto",
    permission_mode: "workspace-write",
    // 只在参数方式下生效；环境变量方式下审批跟着权限走
    approval_policy: "never",
    ask_permission_mode: "read-only",
    // 从桌面 profile 里拷 provider 定义（llm-pi-ai 那一条），再写入 agent-default-model；
    // headless profile 自己的 patch 是空的，不这么做就用不到 llm-center。
    provider_source: "~/.dsh/profiles/desktop/cordis.patch.yml",
    provider_entry_ids: ["llm-pi-ai"],
    provider: "llm-center",
    model: "deepseek-v4.1-flash-mb",
    reasoning_effort: "max",
    api_key_env: "LLM_CENTER_API_KEY",
    // llm-center 断线（Connection error / Request timed out）时续接同一会话重跑的次数和等待秒数
    network_retries: 2,
    network_retry_delays_s: [30, 90],
    extra_args: [],
  },
  zcode: {
    bin: null,
    mode: "build",
    ask_mode: "plan",
    extra_args: [],
  },
  bigproj: {
    script: null,
  },
  lark: {
    bin: "lark-cli",
  },
};

function merge(a, b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return b === undefined ? a : b;
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && a && typeof a[k] === "object" && !Array.isArray(a[k]) ? merge(a[k], v) : v;
  }
  return out;
}

export function probePath() {
  return join(crewHome(), "probe.json");
}

export function loadProbe() {
  return readJSON(probePath(), {});
}

export function saveProbe(p) {
  writeJSON(probePath(), p);
}

export function loadConfig(root) {
  let c = merge(DEFAULTS, readJSON(join(crewHome(), "config.json"), {}));
  if (root) c = merge(c, readJSON(join(root, ".crew", "config.json"), {}));
  // 测试或临时换可执行文件用
  if (process.env.CREW_CODEX_BIN) c.codex.bin = process.env.CREW_CODEX_BIN;
  if (process.env.CREW_DSH_BIN) c.dsh.bin = process.env.CREW_DSH_BIN;
  if (process.env.CREW_ZCODE_BIN) c.zcode.bin = process.env.CREW_ZCODE_BIN;
  if (process.env.CREW_BIGPROJ_SCRIPT) c.bigproj.script = process.env.CREW_BIGPROJ_SCRIPT;
  if (process.env.CREW_LARK_BIN) c.lark.bin = process.env.CREW_LARK_BIN;
  if (process.env.CREW_DSH_PROVIDER_SOURCE !== undefined) c.dsh.provider_source = process.env.CREW_DSH_PROVIDER_SOURCE || null;
  const probe = loadProbe();
  if (c.codex.review_resume == null) c.codex.review_resume = probe.codex && probe.codex.resume_read_only === true;
  if (c.codex.resume_sandbox_args == null && probe.codex && probe.codex.resume_sandbox_args) c.codex.resume_sandbox_args = probe.codex.resume_sandbox_args;
  c._probe = probe;
  return c;
}

const EXTRA = {
  codex: ["/opt/homebrew/bin/codex", "/usr/local/bin/codex", "~/.npm-global/bin/codex", "~/.local/bin/codex", "~/.volta/bin/codex"],
  dsh: ["/opt/homebrew/bin/dsh", "/usr/local/bin/dsh", "~/.npm-global/bin/dsh", "~/.local/bin/dsh", "~/.dsh/bin/dsh", "~/.volta/bin/dsh"],
  zcode: ["~/.local/bin/zcode", "/opt/homebrew/bin/zcode", "/usr/local/bin/zcode", "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs", "~/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"],
  "lark-cli": ["/opt/homebrew/bin/lark-cli", "/usr/local/bin/lark-cli", "~/.npm-global/bin/lark-cli"],
};

function executable(p) {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return existsSync(p) && /\.(c|m)?js$/.test(p);
  }
}

// 返回 { cmd, pre, path }；.js/.cjs/.mjs 用当前 node 跑。找不到返回 null。
export function resolveBin(name, configured) {
  const tryPath = (p) => {
    const full = expandHome(p);
    if (!full || !existsSync(full) || !executable(full)) return null;
    return /\.(c|m)?js$/.test(full) ? { cmd: process.execPath, pre: [full], path: full } : { cmd: full, pre: [], path: full };
  };
  if (configured && (configured.includes("/") || configured.startsWith("~"))) return tryPath(configured);
  const base = configured || name;
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const r = tryPath(join(dir, base));
    if (r) return r;
  }
  for (const c of EXTRA[base] || EXTRA[name] || []) {
    const r = tryPath(c);
    if (r) return r;
  }
  return null;
}

export function home() {
  return homedir();
}
