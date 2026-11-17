// 发给实现方和审核方的提示词。都用中文，结构固定，方便对方照做、也方便事后回看。
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { head, tail, VERDICT_LABEL } from "./util.mjs";

const REPORT_FORMAT = [
  "## 报告格式（最后一条回复必须按这个格式，crew 会原样存下来）",
  "",
  "### 改了哪些文件",
  "（每行一个路径，后面一句话说改了什么）",
  "",
  "### 跑了哪些命令、结果",
  "（命令、退出码、关键输出）",
  "",
  "### 没做完或被挡住的地方",
  "（没有就写「无」）",
].join("\n");

function list(items, empty = "（无）") {
  return items && items.length ? items.map((x) => `- ${x}`).join("\n") : empty;
}

export function taskBlock(spec) {
  return [
    `- 任务 ID：${spec.id}`,
    `- 标题：${spec.title}`,
    "- 目标：",
    spec.goal.split("\n").map((l) => `  ${l}`).join("\n"),
    ...(spec.notes ? ["- 备注：", spec.notes.split("\n").map((l) => `  ${l}`).join("\n")] : []),
  ].join("\n");
}

// 第一轮：完整任务说明
// 会话标题：dsh、zcode、codex 的桌面端都按第一条消息的开头给会话起名，第一行放「任务号＋卡名＋角色」方便认。
export function sessionTitle(spec, role, round) {
  const name = String((spec && (spec.title || spec.id)) || "任务").replace(/\s+/g, " ").trim();
  return `[crew${role === "review" ? " 审核" : ""}] ${name}${round ? ` · 第 ${round} 轮` : ""}`;
}

export function implementPrompt(spec, { worktree, branch }) {
  const extra = Object.keys(spec.extra || {}).length ? ["", "## 任务单里的其他字段", "```json", JSON.stringify(spec.extra, null, 2), "```"] : [];
  return [
    sessionTitle(spec, "implement"),
    "",
    "你是被派来完成一个明确编码任务的 Agent。只做任务单里写的事，做完按报告格式汇报。",
    "",
    "## 任务",
    taskBlock(spec),
    "",
    "## 工作目录",
    `你在 git worktree \`${worktree}\` 里工作（分支 \`${branch}\`）。只改这个目录里的文件。`,
    "",
    "## 允许改的文件（范围外的改动会被判失败）",
    list(spec.scope),
    "",
    "## 开工前先读",
    list(["仓库里的 AGENTS.md（如果有）", ...spec.context]),
    ...(spec.skills.length ? ["", "## 可以用的 skills", list(spec.skills)] : []),
    "",
    "## 约束",
    list([
      ...spec.constraints,
      "不要提交、不要合并、不要推送，不要切换或新建分支，不要改 .git；提交由 crew 负责。",
      "需要改范围外的文件才能完成时，不要改，停下来在报告里说明原因。",
      "不要读写 .crew/ 目录，不要用 crew 再派任务或发起审核；觉得该拆子任务、该请人审，写在报告里。",
    ]),
    "",
    "## 验收（你做完后 crew 会在这个目录里逐条运行，全部退出码 0 才算通过；你可以先自己跑）",
    list(spec.acceptance.map((a) => `\`${a.run}\``)),
    ...extra,
    "",
    REPORT_FORMAT,
    "",
  ].join("\n");
}

// 每次续接都带的「当前状态」：长会话被压缩后关键信息也不会丢
export function statusHeader(spec, { round, reworkUsed, maxRework, openIssues, manual }) {
  return [
    "## 当前状态（crew 每轮都会重发这一段）",
    `- 任务：${spec.id}（${spec.title}）`,
    `- 目标：${spec.goal.split("\n")[0]}${spec.goal.includes("\n") ? "…（完整目标见第一轮任务说明）" : ""}`,
    manual ? `- 这是一次手动追加的修改（第 ${round} 轮），不占自动返工次数` : `- 现在是第 ${round} 轮，自动返工第 ${reworkUsed} 次（上限 ${maxRework} 次）`,
    `- 允许改的范围：${spec.scope.join("、")}`,
    "- 还没解决的问题：",
    openIssues && openIssues.length ? openIssues.map((x) => `  - ${x}`).join("\n") : "  - （无）",
  ].join("\n");
}

export function failureSection(check) {
  const parts = ["## 上一轮为什么没通过"];
  if (check.runFailed) parts.push(`- 你的运行没有正常结束：${check.runFailed}`);
  if (check.noChange) parts.push("- 这一轮工作区没有任何改动。如果你认为已经做完，说明理由；如果你以为改了文件，请确认真的写进了磁盘。");
  if (check.violations && check.violations.length) {
    parts.push("- 改了允许范围以外的文件（请撤销这些改动，或在报告里说明为什么必须改）：");
    parts.push(...check.violations.map((f) => `  - ${f}`));
  }
  for (const a of check.acceptance || []) {
    if (a.ok) continue;
    parts.push(`- 验收命令没通过：\`${a.run}\`（${a.timedOut ? "超时" : `退出码 ${a.exit}`}）`);
    parts.push("```text", tail(a.output, 3000), "```");
  }
  if (check.review) {
    parts.push(`- 审核结论：${VERDICT_LABEL[check.review.verdict] || check.review.verdict}。审核全文：`);
    parts.push("", check.review.review.trim(), "");
  }
  return parts.join("\n");
}

export function revisionPrompt(spec, ctx, check) {
  return [
    statusHeader(spec, ctx),
    "",
    failureSection(check),
    "",
    "## 要你做的",
    "按上面的问题修改。只改允许范围内的文件，不要提交。做完照第一轮的报告格式汇报。",
    "",
    REPORT_FORMAT,
    "",
  ].join("\n");
}

export function continuePrompt(spec, ctx, request) {
  return [
    statusHeader(spec, { ...ctx, manual: true }),
    "",
    "## 新的要求",
    request,
    "",
    "只改允许范围内的文件，不要提交。做完照报告格式汇报。",
    "",
    REPORT_FORMAT,
    "",
  ].join("\n");
}

// 续接不了、或换了实现方时：新会话第一条消息带上之前的全部进展
export function handoffPrompt(spec, { worktree, branch }, prior) {
  return [
    implementPrompt(spec, { worktree, branch }),
    "## 接手说明",
    `这个任务之前由 ${prior.from || "别的实现方"} 做过 ${prior.rounds || 0} 轮${prior.reason ? `（换人的原因：${prior.reason}）` : ""}。工作目录里保留着之前的改动，下面是之前的进展，在此基础上继续。`,
    "",
    ...(prior.request ? ["### 这次要做的", prior.request, ""] : []),
    "### 上一轮的实现报告",
    prior.report ? head(prior.report, 6000) : "（无）",
    "",
    "### 当前相对基线的改动",
    "```text",
    prior.diffstat || "（无改动）",
    "```",
    ...(prior.patch ? ["```diff", head(prior.patch, 40000), "```"] : []),
    "",
    ...(prior.check ? [failureSection(prior.check), ""] : []),
  ].join("\n");
}

// ---------------- 审核 ----------------

const DEFAULT_FOCUS = {
  task: "对照任务单审这次改动：是否达成目标、逻辑是否正确、边界条件和错误处理、测试是否覆盖了改动、有没有越出任务范围或违反约束、有没有留下调试代码。",
  code: "审这段代码改动：正确性、边界条件、错误处理、可读性、测试覆盖、潜在的回归。",
  doc: "审这份方案或文档：目标是否清楚、每个目标能否验收、有没有遗漏和自相矛盾、和已有设计是否一致、表述是否简洁清楚。",
  path: "审这些文件：按它们的类型挑最重要的问题说。",
};

function readRubric(root, rubric) {
  if (!rubric) return null;
  const p = isAbsolute(rubric) ? rubric : join(root, rubric);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

export function reviewPrompt({ kind, root, spec, materials, focus, rubric, previous, resumed = false, round = null }) {
  const rubricText = readRubric(root, rubric);
  return [
    ...(spec ? [sessionTitle(spec, "review", round), ""] : []),
    "你是只读审核方。不要修改任何文件，不要运行会改动文件、提交或推送的命令；可以读文件、可以跑只读的命令（如 git diff、git log、测试列表）。",
    ...(resumed && previous
      ? ["", `## 这是复审`, `实现方按你上一轮的意见（结论：${VERDICT_LABEL[previous.verdict] || previous.verdict}）改过了。你上一轮的审核就在这个对话里，不再重贴。请先逐条核对上一轮的问题有没有解决，再看这轮改动有没有新问题。下面是最新的材料。`]
      : []),
    "",
    "## 审核对象",
    materials.target,
    "",
    "## 审核重点",
    focus || DEFAULT_FOCUS[kind] || DEFAULT_FOCUS.path,
    ...(rubricText ? ["", "## 审核清单（按这份逐条看）", rubricText.trim()] : []),
    ...(spec ? ["", "## 任务单", taskBlock(spec), "", "允许改的范围：", list(spec.scope), "", "约束：", list(spec.constraints)] : []),
    ...(materials.acceptance ? ["", "## crew 跑的验收结果", materials.acceptance] : []),
    ...(materials.report ? ["", "## 实现方的报告（仅供参考，以代码和验收结果为准）", head(materials.report, 6000)] : []),
    ...(materials.tools ? ["", materials.tools] : []),
    ...(materials.body ? ["", materials.body] : []),
    ...(previous && !resumed
      ? ["", "## 上一轮审核（请逐条核对这些问题这轮有没有解决，再看有没有新问题）", `上一轮结论：${VERDICT_LABEL[previous.verdict] || previous.verdict}`, "", previous.review.trim()]
      : []),
    "",
    "## 输出",
    "最终回复是一个 JSON 对象，字段：",
    "- verdict：pass（可以合并/可以采纳）、changes_requested（需要再改）、blocker（方向或需求有问题，需要人来决定）三选一。",
    "- review：审核正文，Markdown，格式自由：总体意见、逐条问题、修改建议、示例代码都可以。具体问题尽量带「文件:行号」。",
    "- highlights：返工时最先要处理的要点，一条一句；没有就给空数组。",
    "",
  ].join("\n");
}

export function askPrompt(question, { role }) {
  return [
    `crew 转来一个问题（你是这个任务的${role === "reviewer" ? "审核方" : "实现方"}）。只回答问题，不要修改任何文件，不要运行会改动文件的命令。`,
    "",
    question,
    "",
  ].join("\n");
}

// ---------------- 审核结论解析 ----------------

const VERDICTS = { pass: "pass", 通过: "pass", changes_requested: "changes_requested", 要改: "changes_requested", 需要修改: "changes_requested", blocker: "blocker", 阻塞: "blocker" };

export function parseReview(text) {
  const t = String(text || "").trim();
  if (!t) return null;
  const tryJson = (s) => {
    try {
      const o = JSON.parse(s);
      if (o && typeof o === "object" && o.verdict) {
        const v = VERDICTS[String(o.verdict).trim()] || null;
        if (v) return { verdict: v, review: String(o.review || ""), highlights: Array.isArray(o.highlights) ? o.highlights.map(String) : [], source: "json" };
      }
    } catch {
      /* 不是 JSON */
    }
    return null;
  };
  const j = tryJson(t) || tryJson((/```(?:json)?\s*([\s\S]*?)```/.exec(t) || [])[1] || "") || tryJson(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1));
  if (j) return j;
  // 退路：正文末尾的「结论：通过 / 要改 / 阻塞」
  const m = /(?:结论|verdict)\s*[：:]\s*(通过|要改|需要修改|阻塞|pass|changes_requested|blocker)/i.exec(t);
  if (!m) return null;
  const hl = [];
  const after = t.slice(m.index);
  const hm = /要点\s*[：:]\s*\n([\s\S]*)/.exec(after);
  if (hm) for (const line of hm[1].split("\n")) if (/^\s*[-*]\s+/.test(line)) hl.push(line.replace(/^\s*[-*]\s+/, "").trim());
  return { verdict: VERDICTS[m[1].toLowerCase()] || VERDICTS[m[1]], review: t, highlights: hl, source: "text" };
}

export const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "review", "highlights"],
  properties: {
    verdict: { type: "string", enum: ["pass", "changes_requested", "blocker"] },
    review: { type: "string" },
    highlights: { type: "array", items: { type: "string" } },
  },
};
