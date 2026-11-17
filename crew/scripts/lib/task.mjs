// 任务单：读取（YAML 或 JSON）、校验、规范化。不齐的任务单不派工。
import { existsSync, readFileSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { parseYaml } from "./yaml.mjs";
import { asList, fail, isSlug } from "./util.mjs";

export const IMPLEMENTERS = ["dsh", "zcode"];

export function readSpec(path) {
  if (!existsSync(path)) fail("spec_missing", `任务单不存在：${path}`);
  const text = readFileSync(path, "utf8");
  if (extname(path) === ".json" || text.trimStart().startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch (e) {
      fail("bad_json", `任务单不是合法 JSON：${e.message}`);
    }
  }
  return parseYaml(text);
}

function str(v) {
  return v == null ? "" : String(v).trim();
}

// 返回 { spec, errors, warnings }；errors 非空就不能派工。
export function normalizeSpec(raw, { root, config } = {}) {
  const errors = [];
  const warnings = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { spec: null, errors: ["任务单应该是一个映射（键: 值）。"], warnings };
  const id = str(raw.id);
  if (!id) errors.push("缺 id（任务 ID，也是分支名 crew/<id> 和目录名）。");
  else if (!isSlug(id)) errors.push(`id 只能用小写字母、数字和 . _ -，最长 63 个字符：${id}`);
  const goal = str(raw.goal);
  if (!goal) errors.push("缺 goal：要写清这个任务做成什么样。");
  const scope = asList(raw.scope).map(str).filter(Boolean);
  if (!scope.length) errors.push("缺 scope：至少列一个允许改的路径（可以用 glob，如 src/loop/**）。");
  if (scope.some((s) => s === "**" || s === "*" || s === "." || s === "./")) warnings.push("scope 放开了整个仓库，范围检查形同虚设；能收窄就收窄。");
  const acceptance = asList(raw.acceptance)
    .map((a) => (a && typeof a === "object" ? { run: str(a.run || a.cmd || a.command), name: str(a.name), timeout_minutes: Number(a.timeout_minutes) || null } : { run: str(a), name: "", timeout_minutes: null }))
    .filter((a) => a.run);
  if (!acceptance.length) errors.push("缺 acceptance：至少一条验收命令（crew 自己在 worktree 里跑，全部退出码 0 才算通过）。");
  let implementer = str(raw.implementer || "auto").toLowerCase();
  if (![...IMPLEMENTERS, "auto"].includes(implementer)) errors.push(`implementer 只能是 ${IMPLEMENTERS.join("、")} 或 auto：${implementer}`);
  const context = asList(raw.context).map(str).filter(Boolean);
  if (root) {
    for (const c of context) {
      if (!existsSync(isAbsolute(c) ? c : join(root, c))) warnings.push(`context 里的文件不存在：${c}`);
    }
  }
  const model = typeof raw.model === "string" ? { implementer: raw.model } : raw.model && typeof raw.model === "object" ? { ...raw.model } : {};
  const review = raw.review && typeof raw.review === "object" ? raw.review : {};
  const tm = raw.timeout_minutes == null ? null : Number(raw.timeout_minutes);
  if (tm != null && !(tm > 0 && tm <= 240)) errors.push("timeout_minutes 应该在 1 到 240 之间。");
  const mr = raw.max_rework == null ? null : Number(raw.max_rework);
  if (mr != null && !(Number.isInteger(mr) && mr >= 0 && mr <= 5)) errors.push("max_rework 应该是 0 到 5 的整数。");
  const known = new Set(["id", "title", "goal", "implementer", "base", "scope", "context", "acceptance", "constraints", "timeout_minutes", "max_rework", "model", "skills", "review", "dev_record", "notes"]);
  for (const k of Object.keys(raw)) if (!known.has(k)) warnings.push(`不认识的字段 ${k}，会原样带给实现方。`);
  const spec = {
    id,
    title: str(raw.title) || id,
    goal,
    implementer,
    base: str(raw.base) || null,
    scope,
    context,
    acceptance,
    constraints: asList(raw.constraints).map(str).filter(Boolean),
    timeout_minutes: tm || (config ? config.timeout_minutes : 30),
    max_rework: mr == null ? (config ? config.max_rework : 2) : mr,
    model: {
      implementer: str(model.implementer) || null,
      effort: str(model.effort) || null,
      reviewer: str(model.reviewer) || null,
      reviewer_effort: str(model.reviewer_effort) || null,
    },
    skills: asList(raw.skills).map(str).filter(Boolean),
    review: { focus: str(review.focus) || null, rubric: str(review.rubric) || null },
    dev_record: str(raw.dev_record) || null,
    notes: str(raw.notes) || null,
    extra: Object.fromEntries(Object.entries(raw).filter(([k]) => !known.has(k))),
  };
  if (spec.review.rubric && root && !existsSync(resolve(root, spec.review.rubric))) warnings.push(`review.rubric 文件不存在：${spec.review.rubric}`);
  return { spec, errors, warnings };
}

// implementer: auto 时选谁：dsh 优先；doctor 测出 dsh 不可用、或 zcode 被标为可用且 dsh 不可用时换。
export function pickImplementer(spec, config, health = {}) {
  if (spec.implementer !== "auto") return { name: spec.implementer, why: "任务单指定" };
  const probe = config._probe || {};
  const bad = (n) => (probe[n] && probe[n].usable === false) || (health[n] && health[n].disabled);
  const first = config.default_implementer || "dsh";
  const other = first === "dsh" ? "zcode" : "dsh";
  if (!bad(first)) return { name: first, why: `auto：默认 ${first}` };
  if (!bad(other)) return { name: other, why: `auto：${first} 当前不可用，改用 ${other}` };
  return { name: first, why: `auto：两个实现方都被标为不可用，仍用 ${first}` };
}
