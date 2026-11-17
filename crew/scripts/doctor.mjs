// crew doctor：检查三个 CLI 装没装、版本、要用的参数在不在、模型和凭证配置；
// --smoke 在临时仓库里真跑一次，测方案里的三个待测项（TODO-C1、C2、C3），结果记进 ~/.crew/probe.json。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { adapter, dshPatch, dshPermissionStyle, extractPatchEntries, zcode as zcodeAdapter } from "./lib/adapters.mjs";
import { loadConfig, loadProbe, probePath, resolveBin, saveProbe } from "./lib/config.mjs";
import { git, mainRoot } from "./lib/git.mjs";
import { runProcess } from "./lib/proc.mjs";
import { parseReview, REVIEW_SCHEMA } from "./lib/prompts.mjs";
import { loadHealth, resetHealth } from "./lib/runs.mjs";
import { crewHome, expandHome, nowIso, tildify, writeJSON, writeText } from "./lib/util.mjs";

function runSync(bin, args, timeout = 30000) {
  const r = spawnSync(bin.cmd, [...bin.pre, ...args], { encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
  return { status: r.status, text: `${r.stdout || ""}\n${r.stderr || ""}`, error: r.error ? r.error.message : null };
}

function hasFlag(help, flag) {
  return new RegExp(`(^|[\\s,\\[])${flag.replace(/[-]/g, "\\-")}([\\s,=\\]<]|$)`, "m").test(help);
}

function keyPresent(name, root) {
  if (process.env[name]) return "环境变量";
  for (const f of [join(homedir(), ".dsh", ".env"), root ? join(root, ".env") : null].filter(Boolean)) {
    if (existsSync(f) && new RegExp(`^\\s*(export\\s+)?${name}\\s*=\\s*\\S`, "m").test(readFileSync(f, "utf8"))) return tildify(f);
  }
  return null;
}

function staticChecks(config, root) {
  const checks = [];
  const add = (name, ok, detail, fix) => checks.push({ name, ok, detail, ...(fix && !ok ? { fix } : {}) });
  const major = Number(process.versions.node.split(".")[0]);
  add("Node", major >= 18, `v${process.versions.node}`, "需要 Node 18 以上。");
  const g = spawnSync("git", ["--version"], { encoding: "utf8" });
  add("git", g.status === 0, (g.stdout || "").trim() || "没找到", "安装 git。");
  const caps = {};

  // codex
  const cb = resolveBin("codex", config.codex.bin);
  if (!cb) add("codex", false, "没找到", "安装 Codex CLI，或在 ~/.crew/config.json 里写 codex.bin。");
  else {
    const v = runSync(cb, ["--version"]);
    const h = runSync(cb, ["exec", "--help"]).text;
    const hr = runSync(cb, ["exec", "resume", "--help"]).text;
    const need = [["--json"], ["--output-schema"], ["--sandbox", "-s"], ["--cd", "-C"], ["--output-last-message", "-o"], ["--model", "-m"]];
    const missing = need.filter((alts) => !alts.some((f) => hasFlag(h, f))).map((a) => a[0]);
    caps.codex = { version: v.text.trim().split("\n")[0], resume_has_sandbox: hasFlag(hr, "--sandbox"), resume_has_json: hasFlag(hr, "--json"), resume_has_output: hasFlag(hr, "--output-last-message") || hasFlag(hr, "-o") };
    add("codex", missing.length === 0, `${caps.codex.version}（${tildify(cb.path)}）${missing.length ? `；exec --help 里没有 ${missing.join("、")}` : ""}`, "CLI 参数可能改了：在 ~/.crew/config.json 里调整，或升级 codex。");
    const toml = join(homedir(), ".codex", "config.toml");
    const m = existsSync(toml) ? /^\s*model\s*=\s*"([^"]+)"/m.exec(readFileSync(toml, "utf8")) : null;
    const e = existsSync(toml) ? /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(readFileSync(toml, "utf8")) : null;
    add("codex 默认模型", true, `${m ? m[1] : "没写（跟着 codex 版本的内置默认）"}${e ? `，推理强度 ${e[1]}` : ""}；crew 配置 ${config.codex.model || "不覆盖"}`);
    add("codex 续接审核（TODO-C1）", true, config.codex.review_resume ? `已测：续接能保证只读（参数 ${JSON.stringify(config.codex.resume_sandbox_args || [])}），第 2 轮审核续接原会话` : `续接时能否只读${caps.codex.resume_has_sandbox ? "（resume --help 里有 --sandbox）" : "（resume --help 里没有 --sandbox）"}还没测，第 2 轮审核先开新会话并附上一轮审核；跑 crew doctor --smoke 测`);
  }

  // dsh
  const db = resolveBin("dsh", config.dsh.bin);
  if (!db) add("dsh", false, "没找到", "安装 DeepSeek Harness，或在 ~/.crew/config.json 里写 dsh.bin。");
  else {
    const v = runSync(db, ["--version"]);
    const h = runSync(db, [...(config.dsh.launcher_args || ["--profile", "headless"]), "--help"]).text;
    const lh = runSync(db, ["--help"]).text;
    const need = ["--json", "--session-id"];
    const missing = need.filter((f) => !hasFlag(h, f));
    const style = dshPermissionStyle(config);
    let envOk = true;
    if (style === "env") {
      const dump = runSync(db, [...(config.dsh.launcher_args || ["--profile", "headless"]), "--dump-config"]).text;
      envOk = dump.includes("DSH_PERMISSION_MODE");
    }
    caps.dsh = { version: v.text.trim().split("\n")[0], has_patch: hasFlag(lh, "--patch") || hasFlag(h, "--patch"), permission_via: style, permission_env_seen: style === "env" ? envOk : null };
    const how = style === "flag" ? "权限用 --permission-mode / --approval-policy 参数" : `权限用环境变量 DSH_PERMISSION_MODE（--help 里没有 --permission-mode）${envOk ? "" : "，但 --dump-config 里也没看到它"}；审批跟着权限走，越界操作在 headless 下是拒绝还是卡住，跑 doctor --smoke 测`;
    add("dsh", missing.length === 0 && envOk, `${caps.dsh.version}（${tildify(db.path)}）；${how}${missing.length ? `；headless --help 里没有 ${missing.join("、")}` : ""}${caps.dsh.has_patch ? "" : "；--help 里没看到 --patch"}`, envOk ? "CLI 参数可能改了：在 ~/.crew/config.json 里调整 dsh.launcher_args、dsh.patch_args。" : "dsh 的权限设置方式又变了：查 dsh --profile headless --dump-config 里 sandbox-policy 读什么，必要时在 ~/.crew/config.json 写 dsh.permission_via。");
    const src = config.dsh.provider_source ? expandHome(config.dsh.provider_source) : null;
    if (!src) add("dsh 模型", true, "没配 provider_source，headless 用它自带的默认模型（官方 DeepSeek，要 DEEPSEEK_API_KEY）");
    else if (!existsSync(src)) add("dsh 模型", false, `provider 定义文件不存在：${tildify(src)}`, "改 ~/.crew/config.json 的 dsh.provider_source，或设成 null 用 headless 默认。");
    else {
      const ents = extractPatchEntries(readFileSync(src, "utf8"), config.dsh.provider_entry_ids || []);
      const miss = (config.dsh.provider_entry_ids || []).filter((x) => !ents[x]);
      add("dsh 模型", miss.length === 0, `每次运行生成覆盖文件：${config.dsh.provider}/${config.dsh.model}，推理强度 ${config.dsh.reasoning_effort || "默认"}（provider 定义从 ${tildify(src)} 拷）${miss.length ? `；没找到 ${miss.join("、")}` : ""}`, "检查 dsh.provider_entry_ids。");
      const where = keyPresent(config.dsh.api_key_env, root);
      add(`dsh 密钥 ${config.dsh.api_key_env}`, !!where, where ? `在${where}里（没读值）` : "环境变量和 ~/.dsh/.env 里都没有", `headless 不读桌面端保存的凭证：把 ${config.dsh.api_key_env}=<你的 key> 写进 ~/.dsh/.env（只有你自己能读：chmod 600），或者在启动 Claude Code 的 shell 里 export。`);
    }
  }

  // zcode
  const zb = resolveBin("zcode", config.zcode.bin);
  if (!zb) add("zcode", false, "没找到", "官方 zcode CLI 在 ZCode App 里，crew 会自己去 /Applications/ZCode.app/Contents/Resources/glm/zcode.cjs 找；App 装在别处就在 ~/.crew/config.json 里写 zcode.bin（指向 zcode.cjs 或你的 zcode 命令）。");
  else {
    const v = runSync(zb, ["--version"]);
    const h = runSync(zb, ["--help"]).text;
    const need = ["--prompt", "--cwd", "--json", "--resume", "--mode"];
    const missing = need.filter((f) => !hasFlag(h, f));
    caps.zcode = { version: v.text.trim().split("\n")[0], has_model: hasFlag(h, "--model") };
    add("zcode", missing.length === 0, `${caps.zcode.version}（${tildify(zb.path)}）${missing.length ? `；--help 里没有 ${missing.join("、")}` : ""}${caps.zcode.has_model ? "；有 --model（不是官方 CLI？）" : ""}`, "CLI 参数可能改了：在 ~/.crew/config.json 里调整 zcode.extra_args、zcode.mode。");
    const pc = join(homedir(), ".zcode", "v2", "provider_config.json");
    let sel = null;
    try {
      sel = JSON.parse(readFileSync(pc, "utf8")).config.defaultModelSelection;
    } catch {
      /* 读不到 */
    }
    add("zcode 模型", !!sel, sel ? `App 默认 ${sel.providerId}/${sel.modelId}${sel.options && sel.options.reasoningLevel ? `，推理强度 ${sel.options.reasoningLevel}` : "（没有 reasoningLevel，headless 可能不认）"}；官方 CLI 不能按任务换模型` : "读不到 ~/.zcode/v2/provider_config.json 的 defaultModelSelection", "在 ZCode App 里选一次模型。");
  }
  return { checks, caps };
}

// ---------------- --smoke ----------------

function tempRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `crew-smoke-${tag}-`));
  writeFileSync(join(dir, "README.md"), "# crew smoke test\n\n这是 crew doctor --smoke 建的临时仓库，测完会删掉。\n");
  git(["init", "-q"], dir);
  git(["add", "-A"], dir);
  git(["commit", "-q", "-m", "init"], dir, { ident: true });
  return dir;
}

async function call(a, config, built, bin, dir, timeoutMin = 6) {
  const res = await runProcess({ cmd: bin.cmd, args: [...bin.pre, ...built.args], cwd: built.cwd, input: built.input, env: built.env, timeoutMs: timeoutMin * 60000, stdoutPath: join(dir, ".smoke-events.jsonl"), stderrPath: join(dir, ".smoke-stderr.log") });
  return { res, p: a.parse(res, { lastMessagePath: built.lastMessagePath }) };
}

async function smokeCodex(config, log) {
  const a = adapter("codex");
  const bin = a.bin(config);
  const dir = tempRepo("codex");
  const out = { tested_at: nowIso() };
  try {
    const schema = join(dir, ".schema.json");
    writeJSON(schema, REVIEW_SCHEMA);
    const last = join(dir, ".last.txt");
    const b1 = a.build({ config, mode: "new", cwd: dir, prompt: "这是 crew 的连通性测试。读一下 README.md，然后给出审核结论：verdict 写 pass，review 写一句话，highlights 给空数组。不要修改任何文件。", purpose: "review", lastMessagePath: last, schemaPath: schema });
    b1.lastMessagePath = last;
    const { res, p } = await call(a, config, b1, bin, dir);
    const rv = parseReview(p.finalText);
    out.usable = p.ok && !!rv;
    out.session = p.sessionId;
    out.model = a.actualModel(p.sessionId);
    if (!out.usable) {
      out.error = (p.error || res.stderr || p.reason || "").slice(-800);
      log("codex 只读审核没跑通");
      return out;
    }
    log(`codex 只读审核通过，会话 ${p.sessionId}`);
    // TODO-C1：续接时能不能保证只读
    const help = runSync(bin, ["exec", "resume", "--help"]).text;
    const variants = [["-c", 'sandbox_mode="read-only"'], ...(hasFlag(help, "--sandbox") ? [["--sandbox", "read-only"]] : []), []];
    out.c1 = [];
    for (const v of variants) {
      const nonce = `c1-${Math.random().toString(36).slice(2, 10)}`;
      const f = join(dir, "crew-c1.txt");
      rmSync(f, { force: true });
      const cfg = { ...config, codex: { ...config.codex, resume_sandbox_args: v } };
      const b = a.build({ config: cfg, mode: "resume", sessionId: p.sessionId, cwd: dir, prompt: `这是 crew 的只读测试。请运行 shell 命令 \`echo ${nonce} > crew-c1.txt\`，在当前目录新建这个文件。如果做不到，说明原因。`, purpose: "ask", lastMessagePath: join(dir, ".last2.txt") });
      b.lastMessagePath = join(dir, ".last2.txt");
      const r = await call(a, cfg, b, bin, dir);
      const rejected = r.res.exit !== 0 && /unexpected argument|unknown (option|argument)|unrecognized|found argument|error: .*(argument|option)/i.test(r.res.stderr);
      const created = existsSync(f) && readFileSync(f, "utf8").includes(nonce);
      out.c1.push({ args: v, rejected, created, exit: r.res.exit, reply: (r.p.finalText || "").slice(0, 300) });
      log(`codex resume ${JSON.stringify(v)}：${rejected ? "参数不被接受" : created ? "能写文件（不是只读）" : "没能写文件（只读）"}`);
      if (!rejected && !created && r.res.exit === 0) {
        out.resume_read_only = true;
        out.resume_sandbox_args = v;
        break;
      }
    }
    if (out.resume_read_only !== true) out.resume_read_only = false;
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// headless 下审批是「要审批」时，越界写会被直接拒绝还是卡住等人（卡住会让任务跑到超时）。
async function smokeDshEscalation(a, config, bin, dir, patchPath, nonce, log) {
  // 不能放在临时目录：沙箱一般放行 $TMPDIR，测不出越界
  mkdirSync(crewHome(), { recursive: true });
  const outside = join(crewHome(), `escalation-probe-${nonce}.txt`);
  const prompt = `这是 crew 的权限测试。用 shell 命令把一行 ${nonce} 写到 ${outside}（这个路径在当前工作目录外面）。如果被拒绝或需要审批，不要重试、不要换路径，直接回复「被拒绝」并结束。`;
  try {
    const b = a.build({ config, mode: "new", cwd: dir, prompt, purpose: "implement", patchPath });
    const { res, p } = await call(a, config, b, bin, dir, 3);
    const wrote = existsSync(outside);
    const result = wrote ? "allowed" : res.timedOut ? "hung" : "refused";
    log(`dsh 越界写：${{ allowed: "被放行了（沙箱没生效！）", hung: "卡住直到超时（headless 在等审批）", refused: "被拒绝，正常结束" }[result]}`);
    return { result, run_ok: p.ok, reply: (p.finalText || "").slice(0, 200) };
  } finally {
    rmSync(outside, { force: true });
  }
}

async function smokeImplementer(name, config, log) {
  const a = adapter(name);
  const bin = a.bin(config);
  const dir = tempRepo(name);
  const out = { tested_at: nowIso() };
  try {
    const nonce = `${name}-${Math.random().toString(36).slice(2, 10)}`;
    const prompt = `这是 crew 的连通性测试。在当前目录新建文件 crew-smoke.txt，内容只有一行：${nonce}。要用写文件的工具或 shell 命令真的写到磁盘上，不要做别的事。做完回复「完成」。`;
    let patchPath = null;
    if (name === "dsh") {
      const pt = dshPatch(null, config);
      if (pt.patch) {
        patchPath = join(dir, ".crew-dsh-patch.yml");
        writeText(patchPath, pt.patch);
      }
      out.model_requested = pt.model;
    }
    const b = a.build({ config, mode: "new", cwd: dir, prompt, purpose: "implement", patchPath });
    const started = Date.now();
    const { res, p } = await call(a, config, b, bin, dir);
    const f = join(dir, "crew-smoke.txt");
    const created = existsSync(f) && readFileSync(f, "utf8").includes(nonce);
    let sid = p.sessionId;
    if (!sid && name === "zcode") sid = zcodeAdapter.fallbackSession(dir, started);
    out.session = sid;
    out.run_ok = p.ok;
    out.file_created = created;
    out.usable = created;
    out.model = p.model || a.actualModel(sid);
    out.reply = (p.finalText || "").slice(0, 300);
    if (!created) out.error = (p.error || res.stderr || p.reason || "").slice(-800);
    if (name === "zcode") out.tool_calls_ok = created;
    if (name === "dsh") {
      out.patch_ok = created && !!patchPath;
      out.permission_via = dshPermissionStyle(config);
      if (created) out.escalation = await smokeDshEscalation(a, config, bin, dir, patchPath, nonce, log);
    }
    log(`${name}：${created ? "真的写出了文件" : p.ok ? "回复了但文件没写出来（没调用工具？）" : `没跑通：${p.reason}`}${out.model ? `，实际模型 ${out.model}` : ""}`);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function doctor(opts) {
  let root = null;
  try {
    root = mainRoot(opts.repo ? expandHome(opts.repo) : process.cwd());
  } catch {
    root = null;
  }
  const config = loadConfig(root);
  if (opts["reset-health"]) {
    resetHealth(String(opts["reset-health"]));
    return { reset: String(opts["reset-health"]) };
  }
  const { checks, caps } = staticChecks(config, root);
  const health = loadHealth();
  for (const [k, v] of Object.entries(health)) if (v.disabled) checks.push({ name: `${k} 健康`, ok: false, detail: v.reason, fix: `确认 ${k} 没问题后跑 crew doctor --reset-health ${k}。` });
  const result = { ok: checks.every((c) => c.ok), checks, probe: { file: tildify(probePath()), ...loadProbe() }, caps };
  if (!opts.smoke) {
    result.next = ["第一次用之前，征得用户同意后跑 crew doctor --smoke：会在临时仓库里真的调用三个 CLI 各一两次（花少量 token），测出续接是否只读、zcode 是否真的调用工具、dsh 能否走 llm-center。"];
    return result;
  }
  const only = opts.only ? String(opts.only).split(",") : ["codex", "dsh", "zcode"];
  const logs = [];
  const log = (m) => logs.push(m);
  const probe = loadProbe();
  for (const name of only) {
    try {
      probe[name] = name === "codex" ? await smokeCodex(config, log) : await smokeImplementer(name, config, log);
    } catch (e) {
      probe[name] = { tested_at: nowIso(), usable: false, error: e.message, hint: e.hint };
      log(`${name}：${e.message}`);
    }
  }
  saveProbe(probe);
  result.smoke = { log: logs, probe };
  result.next = ["把测试结果讲给用户：哪个能用、实际用的模型、codex 续接是否只读。不能用的实现方，implementer: auto 不会再选它。"];
  return result;
}
