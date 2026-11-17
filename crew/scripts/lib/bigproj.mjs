// 和 bigproj 联动：仓库在 bigproj workspace 里、任务单带 dev_record 时，按阶段更新开发交付表的那一行。
// 通过调用 bigproj 自己的脚本完成，crew 不直接碰飞书。失败只记警告，不影响任务。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export function bigprojScript(config) {
  const c = [
    config.bigproj && config.bigproj.script,
    join(HERE, "..", "..", "..", "bigproj", "scripts", "bigproj.mjs"),
    join(homedir(), ".claude", "skills", "bigproj", "scripts", "bigproj.mjs"),
    join(homedir(), ".codex", "skills", "bigproj", "scripts", "bigproj.mjs"),
    join(homedir(), "Code", "obsidian_notes", "90_Meta", "Skills", "bigproj", "scripts", "bigproj.mjs"),
  ].filter(Boolean);
  return c.find((p) => existsSync(p)) || null;
}

export function inWorkspace(root) {
  let d = resolve(root);
  for (;;) {
    if (existsSync(join(d, ".bigproj", "manifest.json")) || existsSync(join(d, ".bigproj", "project.json"))) return d;
    const p = dirname(d);
    if (p === d) return null;
    d = p;
  }
}

function run(config, root, args) {
  const script = bigprojScript(config);
  if (!script) return { ok: false, error: "找不到 bigproj 的脚本" };
  const r = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", timeout: 120000 });
  try {
    const d = JSON.parse(r.stdout);
    return d.ok ? { ok: true, data: d } : { ok: false, error: (d.error && d.error.message) || "bigproj 报错" };
  } catch {
    return { ok: false, error: (r.stderr || r.stdout || "").trim().slice(0, 300) || `退出码 ${r.status}` };
  }
}

export function createDevRecord(config, root, { title, session }) {
  if (!inWorkspace(root)) return { ok: false, error: "不在 bigproj workspace 里" };
  const r = run(config, root, ["task", "upsert", "--title", title, "--set", "工作项类型=开发", "--session", session, "--yes"]);
  return r.ok ? { ok: true, record: r.data.record } : r;
}

export function updateDevRecord(config, root, record, fields, session) {
  if (!record || !inWorkspace(root)) return { ok: false, skipped: true };
  const args = ["task", "upsert", "--record", record];
  for (const [k, v] of Object.entries(fields)) if (v != null) args.push("--set", `${k}=${v}`);
  if (session) args.push("--session", session);
  args.push("--yes");
  return run(config, root, args);
}
