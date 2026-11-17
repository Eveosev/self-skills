// 够任务单用的 YAML 子集解析：映射、列表、标量、引号字符串、行内列表 [a, b]、块文本 | 和 >、注释。
// 不支持锚点、多文档、复杂键。解析不了就报错并指出行号。
import { fail } from "./util.mjs";

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function splitFlow(s) {
  const out = [];
  let cur = "";
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === "\\" && q === '"') cur += s[++i] || "";
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      q = c;
      cur += c;
    } else if (c === ",") {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function scalar(raw) {
  const s = raw.trim();
  if (s === "") return null;
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith("[") && s.endsWith("]")) return splitFlow(s.slice(1, -1)).map(scalar);
  if (s === "~" || s === "null") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function keyValue(text) {
  // key: value；key 不能以引号开头（简化）。
  const m = /^([^:#][^:]*?):(\s+|$)(.*)$/.exec(text);
  if (!m) return null;
  return { key: m[1].trim(), rest: m[3] };
}

export function parseYaml(src) {
  const lines = src.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").split("\n");
  const items = lines.map((raw, i) => {
    const noComment = stripComment(raw);
    return { no: i + 1, raw, text: noComment.trimEnd(), indent: raw.length - raw.trimStart().length };
  });
  let pos = 0;

  const skipBlank = () => {
    while (pos < items.length && items[pos].text.trim() === "") pos++;
  };

  function blockScalar(style, parentIndent) {
    const out = [];
    let ind = null;
    while (pos < items.length) {
      const it = items[pos];
      if (it.raw.trim() === "") {
        out.push("");
        pos++;
        continue;
      }
      if (it.indent <= parentIndent) break;
      if (ind === null) ind = it.indent;
      out.push(it.raw.slice(Math.min(ind, it.indent)));
      pos++;
    }
    while (out.length && out[out.length - 1] === "") out.pop();
    if (style.startsWith(">")) return out.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ") + "\n";
    return out.join("\n") + "\n";
  }

  function valueAfter(rest, indent) {
    const r = rest.trim();
    if (r === "|" || r === "|-" || r === ">" || r === ">-") {
      const v = blockScalar(r, indent);
      return r.endsWith("-") ? v.replace(/\n$/, "") : v;
    }
    if (r !== "") return scalar(r);
    skipBlank();
    if (pos < items.length && items[pos].indent > indent) return node(items[pos].indent);
    // 「key:」后面跟同级的列表也算它的值（YAML 允许 - 不缩进）
    if (pos < items.length && items[pos].indent === indent && items[pos].text.trim().startsWith("- ")) return node(indent);
    return null;
  }

  function node(indent) {
    skipBlank();
    if (pos >= items.length) return null;
    const first = items[pos].text.trim();
    if (first === "-" || first.startsWith("- ")) return list(indent);
    return map(indent);
  }

  function list(indent) {
    const arr = [];
    for (;;) {
      skipBlank();
      if (pos >= items.length) break;
      const it = items[pos];
      const t = it.text.trim();
      if (it.indent !== indent || !(t === "-" || t.startsWith("- "))) break;
      const body = t === "-" ? "" : t.slice(2);
      pos++;
      if (body.trim() === "") {
        arr.push(valueAfter("", indent));
        continue;
      }
      const kv = keyValue(body);
      if (kv && !body.trim().startsWith('"') && !body.trim().startsWith("'")) {
        // 列表里的映射：- key: value，后续键缩进到 key 的位置
        const childIndent = indent + 2 + (body.length - body.trimStart().length);
        const obj = {};
        obj[kv.key] = valueAfter(kv.rest, childIndent);
        skipBlank();
        if (pos < items.length && items[pos].indent === childIndent && !items[pos].text.trim().startsWith("- ")) Object.assign(obj, map(childIndent));
        arr.push(obj);
      } else arr.push(scalar(body));
    }
    return arr;
  }

  function map(indent) {
    const obj = {};
    for (;;) {
      skipBlank();
      if (pos >= items.length) break;
      const it = items[pos];
      if (it.indent < indent) break;
      if (it.indent > indent) fail("bad_yaml", `任务单第 ${it.no} 行缩进不对：${it.raw.trim()}`);
      const t = it.text.trim();
      if (t.startsWith("- ")) break;
      const kv = keyValue(t);
      if (!kv) fail("bad_yaml", `任务单第 ${it.no} 行看不懂：${it.raw.trim()}`, { hint: "每行应该是「键: 值」，列表项以「- 」开头。" });
      pos++;
      obj[kv.key] = valueAfter(kv.rest, indent);
    }
    return obj;
  }

  skipBlank();
  if (pos >= items.length) return {};
  const v = node(items[pos].indent);
  skipBlank();
  if (pos < items.length) fail("bad_yaml", `任务单第 ${items[pos].no} 行多出来了：${items[pos].raw.trim()}`);
  return v;
}

// 反过来：把对象写成 YAML（只用来存规范化后的任务单，给人看）。
export function toYaml(v, indent = 0) {
  const pad = " ".repeat(indent);
  const q = (s) => (/^[\w./@~-][^:#\n]*$/.test(s) && !/^(true|false|null|~|-?\d+(\.\d+)?)$/.test(s) && !/\s$/.test(s) ? s : JSON.stringify(s));
  if (Array.isArray(v)) {
    if (!v.length) return " []\n";
    return "\n" + v.map((x) => (x && typeof x === "object" ? `${pad}-${toYaml(x, indent + 2).replace(/^\n\s*/, " ")}` : `${pad}- ${typeof x === "string" ? q(x) : JSON.stringify(x)}\n`)).join("");
  }
  if (v && typeof v === "object") {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined);
    return "\n" + keys.map((k) => {
      const x = v[k];
      if (typeof x === "string" && x.includes("\n")) return `${pad}${k}: |\n${x.replace(/\n$/, "").split("\n").map((l) => pad + "  " + l).join("\n")}\n`;
      if (x && typeof x === "object") return `${pad}${k}:${toYaml(x, indent + 2)}`;
      return `${pad}${k}: ${typeof x === "string" ? q(x) : JSON.stringify(x)}\n`;
    }).join("");
  }
  return ` ${JSON.stringify(v)}\n`;
}
