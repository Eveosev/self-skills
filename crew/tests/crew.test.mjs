// 运行：node --test tests/crew.test.mjs
// 用 tests/fake-*.mjs 模拟 codex、dsh、zcode 和 bigproj，不调用真实的 CLI。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseYaml } from "../scripts/lib/yaml.mjs";
import { matchesScope } from "../scripts/lib/git.mjs";
import { parseReview } from "../scripts/lib/prompts.mjs";
import { extractPatchEntries } from "../scripts/lib/adapters.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "scripts", "crew.mjs");

function sandbox({ script = {}, bigproj = false, providerSource = "", extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "crew-test-"));
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.txt"), "hello\n");
  writeFileSync(join(repo, "README.md"), "# repo\n");
  if (bigproj) {
    mkdirSync(join(repo, ".bigproj"), { recursive: true });
    writeFileSync(join(repo, ".bigproj", "project.json"), JSON.stringify({ name: "demo" }));
  }
  const g = (args, cwd = repo) => spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  g(["init", "-q", "-b", "main"]);
  g(["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"]);
  g(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const env = {
    ...process.env,
    CREW_HOME: join(dir, "home"),
    CREW_CODEX_BIN: join(HERE, "fake-codex.mjs"),
    CREW_DSH_BIN: join(HERE, "fake-dsh.mjs"),
    CREW_ZCODE_BIN: join(HERE, "fake-zcode.mjs"),
    CREW_BIGPROJ_SCRIPT: join(HERE, "fake-bigproj.mjs"),
    CREW_DSH_PROVIDER_SOURCE: providerSource,
    FAKE_SCRIPT: scriptPath,
    FAKE_STATE: join(dir, "fake-state.json"),
    FAKE_LOG: join(dir, "fake-log.jsonl"),
    FAKE_BIGPROJ_LOG: join(dir, "bigproj-log.jsonl"),
    CREW_WAIT_POLL_MS: "150",
    CREW_SLOT_POLL_MS: "150",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    ...Object.fromEntries(Object.entries(extraEnv).map(([k, v]) => [k, v === "ROLLOUT" ? join(dir, "rollout") : v])),
  };
  const run = (args, cwd = repo) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8" });
    try {
      return JSON.parse(r.stdout);
    } catch {
      throw new Error(`bad output: ${r.stdout}\n${r.stderr}`);
    }
  };
  const spec = (name, obj) => {
    const p = join(dir, `${name}.json`);
    writeFileSync(p, JSON.stringify(obj));
    return p;
  };
  const calls = () => (existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const bp = () => (existsSync(env.FAKE_BIGPROJ_LOG) ? readFileSync(env.FAKE_BIGPROJ_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const runDir = (id) => join(repo, ".crew", "runs", id);
  return { dir, repo, run, spec, calls, bp, g, runDir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const base = (o = {}) => ({ id: "t1", title: "测试任务", goal: "在 src 下新建 b.txt，内容 world", implementer: "dsh", scope: ["src/**"], acceptance: ["grep -qx world src/b.txt"], ...o });

function go(s, specObj, extra = []) {
  const d = s.run(["dispatch", s.spec(specObj.id, specObj), "--yes", ...extra]);
  assert.equal(d.ok, true, JSON.stringify(d));
  const w = s.run(["wait", specObj.id, "--timeout", "60"]);
  assert.equal(w.done, true, JSON.stringify(w));
  return w.runs[0];
}

// ---------------- 单元 ----------------

test("YAML 子集、范围匹配、审核结论解析、patch 提取", () => {
  const y = parseYaml("id: a\nscope:\n  - src/**\n- x\n".replace("- x\n", "") + "goal: |\n  第一行\n  第二行\nacceptance: [a, 'b c']\n");
  assert.deepEqual(y.scope, ["src/**"]);
  assert.equal(y.goal, "第一行\n第二行\n");
  assert.deepEqual(y.acceptance, ["a", "b c"]);
  assert.ok(matchesScope("src/loop/a.rs", ["src/**"]));
  assert.ok(matchesScope("src/x/y.rs", ["src"]));
  assert.ok(matchesScope("tests/loop_test.rs", ["tests/*_test.rs"]));
  assert.ok(!matchesScope("Cargo.toml", ["src/**"]));
  assert.ok(matchesScope("a.json", ["*.{json,yaml}"]));
  assert.equal(parseReview('{"verdict":"changes_requested","review":"x","highlights":["a"]}').verdict, "changes_requested");
  assert.equal(parseReview("正文……\n---\n结论：通过\n").verdict, "pass");
  const t = parseReview("很长的审核\n\n结论：要改\n要点：\n- a.rs:1 有问题\n");
  assert.deepEqual([t.verdict, t.highlights], ["changes_requested", ["a.rs:1 有问题"]]);
  assert.equal(parseReview("没有结论"), null);
  const e = extractPatchEntries("- id: llm-pi-ai\n  config:\n    providers: {}\n- id: ui\n  config: {}\n", ["llm-pi-ai"]);
  assert.ok(e["llm-pi-ai"].includes("providers"));
  assert.ok(!e["llm-pi-ai"].includes("ui"));
});

test("version：文件齐全，SKILL.md 写的版本和脚本一致", () => {
  const r = JSON.parse(spawnSync(process.execPath, [CLI, "version"], { encoding: "utf8" }).stdout);
  assert.equal(r.complete, true, JSON.stringify(r.missing));
  const skill = readFileSync(join(HERE, "..", "SKILL.md"), "utf8");
  assert.ok(skill.includes(`脚本版本 ${r.version}`), `SKILL.md 里没写「脚本版本 ${r.version}」`);
});

// ---------------- 端到端 ----------------

test("check 拒绝不齐的任务单；dispatch 不加 --yes 只出计划", () => {
  const s = sandbox();
  const c = s.run(["check", s.spec("bad", { id: "bad", goal: "x" })]);
  assert.equal(c.ok, false);
  assert.ok(c.errors.some((x) => x.includes("scope")));
  assert.ok(c.errors.some((x) => x.includes("acceptance")));
  const d = s.run(["dispatch", s.spec("bad", { id: "bad", goal: "x" })]);
  assert.equal(d.error.code, "bad_spec");
  const p = s.run(["dispatch", s.spec("t1", base())]);
  assert.equal(p.mode, "plan");
  assert.equal(existsSync(s.runDir("t1")), false);
  assert.equal(s.g(["branch", "--list", "crew/t1"]).stdout.trim(), "");
  s.cleanup();
});

test("正常流程：实现、验收、审核通过、合并；会话 ID 和 bigproj 联动", () => {
  const s = sandbox({ bigproj: true, script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base({ dev_record: "new" }), ["--master", "demo-1116"]);
  assert.equal(r.state, "ready");
  assert.ok(r.implementer_session.startsWith("dsh-sess-"));
  assert.ok(r.reviewer_session.startsWith("codex-sess-"));
  const ses = JSON.parse(readFileSync(join(s.runDir("t1"), "sessions.json"), "utf8"));
  assert.equal(ses.master, "demo-1116");
  assert.equal(ses.implementer.history[0].kind, "new");
  const idx = JSON.parse(readFileSync(join(s.repo, ".crew", "index.json"), "utf8"));
  assert.equal(idx.runs[0].implementer_session, r.implementer_session);
  const m = s.run(["merge", "t1", "--yes"]);
  assert.equal(m.ok, true, JSON.stringify(m));
  assert.ok(existsSync(join(s.repo, "src", "b.txt")));
  assert.equal(existsSync(join(s.repo, ".crew", "worktrees", "t1")), false);
  assert.equal(s.run(["show", "t1"]).state, "merged");
  const calls = s.bp();
  assert.ok(calls.some((a) => !a.includes("--record") && a.includes("--title")));
  assert.ok(calls.some((a) => a.includes("CI 结果=PASS")));
  assert.ok(calls.some((a) => a.includes("任务状态=已完成")));
  assert.ok(!calls.some((a) => a.some((x) => String(x).startsWith("验收状态"))));
  s.cleanup();
});

test("验收不过就续接原会话返工，第二轮修好", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "wrong\n" } }, { write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base());
  assert.equal(r.state, "ready");
  assert.equal(r.round, 2);
  const c = s.calls().filter((x) => x.cli === "dsh");
  assert.equal(c.length, 2);
  assert.equal(c[1].resume, r.implementer_session);
  assert.ok(c[1].prompt.includes("当前状态"));
  assert.ok(c[1].prompt.includes("验收命令没通过"));
  s.cleanup();
});

test("自动返工两次还不过就停在待决定", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "wrong\n" } }, { write: { "src/b.txt": "wrong2\n" } }, { write: { "src/b.txt": "wrong3\n" } }] } });
  const r = go(s, base());
  assert.equal(r.state, "needs_decision");
  assert.equal(r.round, 3);
  assert.equal(s.calls().filter((x) => x.cli === "dsh").length, 3);
  assert.equal(s.calls().filter((x) => x.cli === "codex").length, 0);
  s.cleanup();
});

test("越界改动和零改动都算失败", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n", "README.md": "改了\n" } }, {}, { write: { "README.md": "# repo\n" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base());
  assert.equal(r.state, "ready");
  const show = s.run(["show", "t1"]);
  assert.deepEqual(show.rounds[0].violations, ["README.md"]);
  assert.equal(show.rounds[1].no_change, true);
  assert.equal(show.rounds[2].passed, true);
  s.cleanup();
});

test("审核要改：带审核全文返工；第二轮审核带上一轮意见；阻塞直接待决定", () => {
  const s = sandbox({
    script: {
      dsh: [{ write: { "src/b.txt": "world\n" } }, { write: { "src/b.txt": "world\n", "src/c.txt": "c\n" } }],
      codex: [{ verdict: "changes_requested", review: "缺少 c.txt。", highlights: ["src/c.txt 没建"] }, { verdict: "pass" }],
    },
  });
  const r = go(s, base());
  assert.equal(r.state, "ready");
  const c = s.calls();
  const d2 = c.filter((x) => x.cli === "dsh")[1];
  assert.ok(d2.prompt.includes("缺少 c.txt"));
  assert.ok(d2.prompt.includes("src/c.txt 没建"));
  const r2 = c.filter((x) => x.cli === "codex")[1];
  assert.ok(r2.prompt.includes("上一轮审核"));
  assert.equal(r2.resume, null, "TODO-C1 没测之前第二轮审核开新会话");
  s.cleanup();
  const b = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "blocker", review: "需求本身有问题" }] } });
  assert.equal(go(b, base()).state, "needs_decision");
  b.cleanup();
});

test("probe 测过只读续接后，第二轮审核续接 codex 会话；审核方改了文件会被还原", () => {
  const s = sandbox({
    script: {
      dsh: [{ write: { "src/b.txt": "world\n" } }, { write: { "src/c.txt": "c\n" } }],
      codex: [{ verdict: "changes_requested", review: "补 c.txt", write: { "src/hack.txt": "x\n" } }, { verdict: "pass" }],
    },
  });
  mkdirSync(join(s.env.CREW_HOME), { recursive: true });
  writeFileSync(join(s.env.CREW_HOME, "probe.json"), JSON.stringify({ codex: { resume_read_only: true, resume_sandbox_args: ["-c", 'sandbox_mode="read-only"'] } }));
  const r = go(s, base());
  assert.equal(r.state, "ready");
  const cx = s.calls().filter((x) => x.cli === "codex");
  assert.equal(cx[1].resume, r.reviewer_session);
  assert.ok(cx[1].args.includes('sandbox_mode="read-only"'));
  assert.ok(!cx[1].prompt.includes("上一轮审核"), "续接时不重复贴上一轮审核");
  assert.equal(existsSync(join(s.repo, ".crew", "worktrees", "t1", "src", "hack.txt")), false);
  assert.ok(s.run(["show", "t1"]).warnings.some((w) => w.includes("已还原") && w.includes("src/hack.txt")));
  s.cleanup();
  // 审用户自己的未提交改动时：审核方乱写只提醒，不还原
  const u = sandbox({ script: { codex: [{ verdict: "pass", write: { "src/oops.txt": "x\n" } }] } });
  writeFileSync(join(u.repo, "src", "a.txt"), "mine\n");
  const rv = u.run(["review", "--uncommitted"]);
  const w = u.run(["wait", rv.id, "--timeout", "60"]).runs[0];
  assert.equal(readFileSync(join(u.repo, "src", "a.txt"), "utf8"), "mine\n");
  assert.ok(existsSync(join(u.repo, "src", "oops.txt")));
  assert.ok(u.run(["show", rv.id]).warnings.some((x) => x.includes("crew 没有动它")), JSON.stringify(w));
  u.cleanup();
});

test("zcode：--cwd、--resume 续接；任务单里的模型被忽略并提示", () => {
  const s = sandbox({ script: { zcode: [{ write: { "src/b.txt": "no\n" } }, { write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base({ implementer: "zcode", model: { implementer: "glm-5.3" } }));
  assert.equal(r.state, "ready");
  const z = s.calls().filter((x) => x.cli === "zcode");
  assert.ok(z[0].cwd.endsWith(join(".crew", "worktrees", "t1")));
  assert.equal(z[1].resume, r.implementer_session);
  assert.ok(r.warnings.some((w) => w.includes("不能按任务选模型")));
  s.cleanup();
});

test("续接被拒：开新会话并附接手包，旧会话记进 replaced", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "no\n" } }, { reject_resume: true }, { write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base());
  assert.equal(r.state, "ready");
  const ses = JSON.parse(readFileSync(join(s.runDir("t1"), "sessions.json"), "utf8"));
  assert.equal(ses.implementer.replaced.length, 1);
  assert.equal(ses.implementer.history[1].kind, "handoff");
  const d = s.calls().filter((x) => x.cli === "dsh");
  assert.equal(d[2].resume, null);
  assert.ok(d[2].prompt.includes("接手说明"));
  s.cleanup();
});

test("continue 追加修改、ask 只读提问", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }, { write: { "src/d.txt": "d\n" } }, { reply: "因为任务要求这么做。" }], codex: [{ verdict: "pass" }] } });
  go(s, base());
  const p = s.run(["continue", "t1", "再加一个 d.txt"]);
  assert.equal(p.mode, "plan");
  assert.equal(s.run(["continue", "t1", "再加一个 d.txt", "--yes"]).ok, true);
  const w = s.run(["wait", "t1", "--timeout", "60"]);
  assert.equal(w.runs[0].state, "ready");
  assert.equal(w.runs[0].round, 2);
  const d = s.calls().filter((x) => x.cli === "dsh");
  assert.ok(d[1].prompt.includes("再加一个 d.txt"));
  assert.equal(d[1].resume, w.runs[0].implementer_session);
  const a = s.run(["ask", "t1", "为什么这么写？"]);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.answer, "因为任务要求这么做。");
  assert.ok(s.calls().filter((x) => x.cli === "dsh")[2].args.includes("read-only"));
  s.cleanup();
});

test("zcode 写到 worktree 外算越界并返工；shell 命令交给审核方看", () => {
  const s = sandbox({
    script: {
      zcode: [
        { write: { "src/b.txt": "wrong\n" }, tool_calls: [{ name: "Write", input: { file_path: "/Users/Shared/crew-test-outside.txt", content: "x" } }] },
        { write: { "src/b.txt": "world\n" }, tool_calls: [{ name: "Write", input: { file_path: "src/b.txt", content: "world" } }, { name: "Write", input: { file_path: "/tmp/crew-scratch/debug.py", content: "x" } }, { name: "Bash", input: { command: "ls ~/.ssh" } }] },
      ],
      codex: [{ verdict: "pass" }],
    },
    extraEnv: { CREW_ZCODE_ROLLOUT_DIR: "ROLLOUT" },
  });
  const r = go(s, base({ implementer: "zcode" }));
  assert.equal(r.state, "ready", JSON.stringify(r));
  const z = s.calls().filter((x) => x.cli === "zcode");
  assert.equal(z.length, 2);
  assert.ok(z[1].prompt.includes("仓库外"), z[1].prompt.slice(0, 2000));
  const review = s.calls().filter((x) => x.cli === "codex")[0];
  assert.ok(review.prompt.includes("实现方的工具调用"), review.prompt.slice(0, 3000));
  assert.ok(review.prompt.includes("ls ~/.ssh"));
  s.cleanup();
});

test("worktree_dir 可以放在仓库外；会话第一行是 [crew] 卡名，方便桌面端认", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  const wtRoot = join(s.dir, "visible-worktrees");
  mkdirSync(join(s.dir, "home"), { recursive: true });
  writeFileSync(join(s.dir, "home", "config.json"), JSON.stringify({ worktree_dir: wtRoot }));
  const r = go(s, base({ title: "T99 测试卡" }));
  assert.equal(r.state, "ready", JSON.stringify(r));
  assert.ok(existsSync(join(wtRoot, "t1", "src", "b.txt")));
  const d = s.calls().find((x) => x.cli === "dsh");
  assert.ok(d.prompt.startsWith("[crew] T99 测试卡"), d.prompt.slice(0, 80));
  const c = s.calls().find((x) => x.cli === "codex");
  assert.ok(c.prompt.startsWith("[crew 审核] T99 测试卡 · 第 1 轮"), c.prompt.slice(0, 80));
  const m = s.run(["merge", "t1", "--yes"]);
  assert.equal(m.ok, true, JSON.stringify(m));
  s.cleanup();
});

test("待合并的任务可以 cancel 放弃，不合并", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base());
  assert.equal(r.state, "ready");
  const c = s.run(["cancel", "t1"]);
  assert.equal(c.state, "cancelled", JSON.stringify(c));
  assert.equal(c.previous, "ready");
  assert.equal(s.run(["status", "--all"]).runs.find((x) => x.id === "t1").state, "cancelled");
  s.cleanup();
});

test("dsh 会话被桌面端占着时改开新会话接手", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "wrong\n" } }, { locked: true }, { write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base());
  assert.equal(r.state, "ready", JSON.stringify(r));
  assert.ok((r.warnings || []).some((w) => w.includes("桌面端")), JSON.stringify(r.warnings));
  const d = s.calls().filter((x) => x.cli === "dsh");
  assert.equal(d.length, 3);
  assert.equal(d[2].resume, null);
  s.cleanup();
});

test("dsh 断线时续接同一会话重跑", () => {
  const s = sandbox({ script: { dsh: [{ net_error: true }, { write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] }, extraEnv: { CREW_NETWORK_RETRY_SCALE: "0.01" } });
  const r = go(s, base());
  assert.equal(r.state, "ready", JSON.stringify(r));
  const d = s.calls().filter((x) => x.cli === "dsh");
  assert.equal(d.length, 2);
  assert.ok(d[1].resume, JSON.stringify(d[1]));
  assert.ok(d[1].prompt.includes("网络中断"));
  s.cleanup();
});

test("codex 网络错误时整次重跑，重试后审核通过", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ net_error: true }, { net_error: true }, { verdict: "pass" }] }, extraEnv: { CREW_NETWORK_RETRY_SCALE: "0.01" } });
  const r = go(s, base());
  assert.equal(r.state, "ready", JSON.stringify(r));
  assert.equal(s.calls().filter((x) => x.cli === "codex").length, 3);
  s.cleanup();
});

test("dsh 没有 --permission-mode 时改用环境变量 DSH_PERMISSION_MODE；ask 仍是只读", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }, { reply: "因为任务要求这么做。" }], codex: [{ verdict: "pass" }] }, extraEnv: { FAKE_DSH_HELP: "env" } });
  const r = go(s, base());
  assert.equal(r.state, "ready", JSON.stringify(r));
  const a = s.run(["ask", "t1", "为什么这么写？"]);
  assert.equal(a.ok, true, JSON.stringify(a));
  const d = s.calls().filter((x) => x.cli === "dsh");
  for (const c of d) {
    assert.ok(!c.args.includes("--permission-mode"), JSON.stringify(c.args));
    assert.ok(!c.args.includes("--approval-policy"), JSON.stringify(c.args));
  }
  assert.equal(d[0].perm_env, "workspace-write");
  assert.equal(d[1].perm_env, "read-only");
  const doc = s.run(["doctor"]);
  const chk = doc.checks.find((c) => c.name === "dsh");
  assert.ok(chk.detail.includes("DSH_PERMISSION_MODE"), chk.detail);
  assert.equal(doc.caps.dsh.permission_via, "env");
  s.cleanup();
});

test("retry 换实现方：新会话加接手包", () => {
  const s = sandbox({ script: { dsh: [{}, {}, {}], zcode: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  assert.equal(go(s, base()).state, "needs_decision");
  assert.equal(s.run(["retry", "t1", "--implementer", "zcode", "--note", "dsh 一直没动手", "--yes"]).ok, true);
  const w = s.run(["wait", "t1", "--timeout", "60"]);
  assert.equal(w.runs[0].state, "ready");
  assert.equal(w.runs[0].implementer, "zcode");
  const z = s.calls().filter((x) => x.cli === "zcode")[0];
  assert.ok(z.prompt.includes("接手说明"));
  assert.ok(z.prompt.includes("dsh 一直没动手"));
  const ses = JSON.parse(readFileSync(join(s.runDir("t1"), "sessions.json"), "utf8"));
  assert.equal(ses.previous_implementers[0].cli, "dsh");
  s.cleanup();
});

test("单独审核：本地文档和代码改动，自由格式审核正文", () => {
  const s = sandbox({ script: { codex: [{ raw: "## 总体\n写得不错，但有两处要改。\n\n结论：要改\n要点：\n- 第 2 节缺验收\n" }, { verdict: "pass" }] } });
  writeFileSync(join(s.dir, "prd.md"), "# PRD\n\n## 1. 目标\n\n## 2. 验收\n");
  const r = s.run(["review", "--doc", join(s.dir, "prd.md"), "--focus", "看验收是否可执行"]);
  assert.equal(r.ok, true, JSON.stringify(r));
  const w = s.run(["wait", r.id, "--timeout", "60"]);
  assert.equal(w.runs[0].state, "done");
  assert.equal(w.runs[0].review.verdict, "要改");
  assert.deepEqual(w.runs[0].review.highlights, ["第 2 节缺验收"]);
  const c = s.calls().filter((x) => x.cli === "codex")[0];
  assert.ok(c.prompt.includes("看验收是否可执行"));
  assert.ok(c.prompt.includes("## 2. 验收"));
  assert.ok(c.args.includes("read-only"));
  assert.equal(s.run(["review", "--uncommitted"]).error.code, "empty_diff");
  writeFileSync(join(s.repo, "src", "a.txt"), "changed\n");
  const r2 = s.run(["review", "--uncommitted"]);
  assert.equal(s.run(["wait", r2.id, "--timeout", "60"]).runs[0].review.verdict, "通过");
  s.cleanup();
});

test("超时、取消、并行", () => {
  const s = sandbox({ script: { dsh: [{ sleep_ms: 4000 }] } });
  const r = go(s, base({ timeout_minutes: 0.02 }));
  assert.equal(r.state, "timeout");
  s.cleanup();
  const c = sandbox({ script: { dsh: [{ sleep_ms: 20000 }] } });
  c.run(["dispatch", c.spec("t1", base()), "--yes"]);
  spawnSync("sleep", ["1"]);
  const x = c.run(["cancel", "t1"]);
  assert.equal(x.state, "cancelled");
  assert.ok(existsSync(join(c.repo, ".crew", "worktrees", "t1")));
  c.cleanup();
  const p = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" }, sleep_ms: 800 }], zcode: [{ write: { "src/b.txt": "world\n" }, sleep_ms: 800 }], codex: [{ verdict: "pass" }] } });
  p.run(["dispatch", p.spec("p1", base({ id: "p1" })), "--yes"]);
  p.run(["dispatch", p.spec("p2", base({ id: "p2", implementer: "zcode" })), "--yes"]);
  const w = p.run(["wait", "p1", "p2", "--timeout", "60"]);
  assert.deepEqual(w.runs.map((r) => r.state), ["ready", "ready"]);
  p.cleanup();
});

test("实现方在任务里不能再用 crew 派工，只能看", () => {
  const nested = `node ${CLI} dispatch /nonexistent.yaml --yes; node ${CLI} status`;
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" }, exec: nested }], codex: [{ verdict: "pass" }] } });
  s.env.FAKE_EXEC_OUT = join(s.dir, "exec.out");
  assert.equal(go(s, base()).state, "ready");
  const out = readFileSync(s.env.FAKE_EXEC_OUT, "utf8");
  assert.ok(out.includes('"code": "nested"'));
  assert.ok(out.includes('"command": "status"') && out.includes('"ok": true'));
  s.cleanup();
});

// ---------------- 防误伤（独立审核找出的问题的回归测试） ----------------

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("worktree 的 .git 丢了：continue / ask / review --task / merge 都不动手，主仓库不受影响", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  go(s, base());
  rmSync(join(s.repo, ".crew", "worktrees", "t1", ".git"), { force: true });
  writeFileSync(join(s.repo, "README.md"), "我自己改的\n");
  for (const args of [["continue", "t1", "再改改", "--yes"], ["ask", "t1", "在吗"], ["review", "--task", "t1"], ["merge", "t1", "--yes"]]) {
    assert.equal(s.run(args).error.code, "no_worktree", args.join(" "));
  }
  assert.equal(readFileSync(join(s.repo, "README.md"), "utf8"), "我自己改的\n");
  s.cleanup();
});

test("review --task 期间任务被锁住，不能 continue", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }, { verdict: "pass", sleep_ms: 3000 }] } });
  go(s, base());
  const rv = s.run(["review", "--task", "t1", "--fresh"]);
  spawnSync("sleep", ["1"]);
  assert.equal(s.run(["continue", "t1", "加个 c", "--yes"]).error.code, "busy");
  assert.equal(s.run(["wait", rv.id, "--timeout", "60"]).runs[0].state, "done");
  assert.equal(s.run(["continue", "t1", "加个 c"]).mode, "plan");
  s.cleanup();
});

test("merge：worktree 里有没提交的改动时拒绝（--force 也不行）；分支被动过要重审", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }, { write: { "src/c.txt": "c\n", "README.md": "越界\n" } }], codex: [{ verdict: "pass" }] } });
  go(s, base({ max_rework: 0 }));
  s.run(["continue", "t1", "加 c", "--yes"]);
  assert.equal(s.run(["wait", "t1", "--timeout", "60"]).runs[0].state, "needs_decision");
  const m = s.run(["merge", "t1", "--force", "--yes"]);
  assert.equal(m.error.code, "worktree_dirty");
  assert.ok(m.error.details.files.includes("src/c.txt"));
  assert.ok(existsSync(join(s.repo, ".crew", "worktrees", "t1", "src", "c.txt")));
  s.cleanup();
  const b = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  go(b, base());
  const wt = join(b.repo, ".crew", "worktrees", "t1");
  writeFileSync(join(wt, "src", "x.txt"), "x\n");
  b.g(["add", "-A"], wt);
  b.g(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "偷偷加的"], wt);
  assert.equal(b.run(["merge", "t1", "--yes"]).error.code, "branch_moved");
  b.cleanup();
});

test("cancel：实现方不理 SIGTERM 也会被杀掉", () => {
  const s = sandbox({ script: { dsh: [{ ignore_term: true, sleep_ms: 30000 }] } });
  s.run(["dispatch", s.spec("t1", base()), "--yes"]);
  let pid = null;
  for (let i = 0; i < 40 && !pid; i++) {
    spawnSync("sleep", ["0.2"]);
    const c = s.calls().find((x) => x.cli === "dsh");
    pid = c && c.pid;
  }
  assert.ok(pid && alive(pid));
  assert.equal(s.run(["cancel", "t1"]).state, "cancelled");
  assert.equal(alive(pid), false, "实现方进程应该已经被杀掉");
  s.cleanup();
});

test("范围检查在验收之后：验收命令写到范围外也算越界", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n" } }] } });
  const r = go(s, base({ max_rework: 0, acceptance: ["echo x >> README.md; grep -qx world src/b.txt"] }));
  assert.equal(r.state, "needs_decision");
  const round = s.run(["show", "t1"]).rounds[0];
  assert.deepEqual(round.violations, ["README.md"]);
  assert.equal(s.g(["log", "--oneline", "main..crew/t1"]).stdout.trim(), "", "没通过就不提交");
  s.cleanup();
});

test("中文文件名：范围检查、提交都正常", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/笔记 一.md": "world\n" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base({ scope: ["src/**"], acceptance: ["grep -qx world 'src/笔记 一.md'"] }));
  assert.equal(r.state, "ready");
  assert.deepEqual(s.run(["show", "t1"]).rounds[0].violations, []);
  s.cleanup();
});

test("实现方改了 crew 的记录文件会被还原；不合法的 ID 被拒绝", () => {
  const s = sandbox({ script: { dsh: [{ write: { "src/b.txt": "world\n", "../../runs/t1/task.json": "{\"scope\":[\"**\"]}" } }], codex: [{ verdict: "pass" }] } });
  const r = go(s, base());
  assert.equal(r.state, "ready");
  const task = JSON.parse(readFileSync(join(s.runDir("t1"), "task.json"), "utf8"));
  assert.deepEqual(task.scope, ["src/**"]);
  assert.ok(s.run(["show", "t1"]).warnings.some((w) => w.includes("已还原") && w.includes("task.json")));
  assert.equal(s.run(["review", "--path", "src", "--id", "../evil"]).error.code, "bad_id");
  assert.equal(s.run(["show", "../t1"]).error.code, "bad_id");
  s.cleanup();
});

test("dsh 覆盖配置：拷 provider 定义并写入模型", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-src-"));
  const src = join(dir, "cordis.patch.yml");
  writeFileSync(src, "- id: llm-pi-ai\n  name: \"@deepseek-ai/dsh-llm-pi-ai\"\n  config:\n    providers:\n      llm-center:\n        apiKeyEnv: LLM_CENTER_API_KEY\n- id: ui-chat\n  config: {}\n");
  const s = sandbox({ providerSource: src, script: { dsh: [{ write: { "src/b.txt": "world\n" } }], codex: [{ verdict: "pass" }] } });
  go(s, base({ model: { implementer: "llm-center/glm-5.3-mb", effort: "high" } }));
  const patch = s.calls().find((x) => x.cli === "dsh").patch;
  assert.ok(patch.includes("llm-pi-ai"));
  assert.ok(!patch.includes("ui-chat"));
  assert.ok(patch.includes("model: glm-5.3-mb"));
  assert.ok(patch.includes("reasoningEffort: high"));
  s.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

test("doctor：静态检查和 --smoke（写出 probe）", () => {
  const s = sandbox({ script: { codex: [{ verdict: "pass" }, { reply: "沙箱是只读的，写不了。" }], dsh: [{ smoke_write: true }], zcode: [{ reply: "完成" }] } });
  const d = s.run(["doctor"]);
  assert.ok(d.checks.find((c) => c.name === "codex").ok);
  assert.ok(d.checks.find((c) => c.name === "zcode").ok);
  const k = s.run(["doctor", "--smoke"]);
  assert.equal(k.smoke.probe.codex.resume_read_only, true);
  assert.deepEqual(k.smoke.probe.codex.resume_sandbox_args, ["-c", 'sandbox_mode="read-only"']);
  assert.equal(k.smoke.probe.dsh.usable, true);
  assert.equal(k.smoke.probe.zcode.usable, false, "zcode 回复了完成但没写文件");
  const d2 = s.run(["doctor"]);
  assert.ok(d2.checks.find((c) => c.name.startsWith("codex 续接审核")).detail.startsWith("已测"));
  // zcode 测出不可用后，auto 不会选它；dsh 是默认
  const plan = s.run(["dispatch", s.spec("t1", base({ implementer: "auto" }))]);
  assert.equal(plan.plan.implementer, "dsh");
  const pz = s.run(["dispatch", s.spec("t2", base({ id: "t2", implementer: "zcode" }))]);
  assert.equal(pz.plan.implementer, "zcode");
  assert.ok(pz.warnings.some((w) => w.includes("测出 zcode 不可用")));
  s.cleanup();
});
