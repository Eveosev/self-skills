#!/usr/bin/env bash
# 把 crew 装到本机已有的 Agent 平台：只建软链，不覆盖、不删除已有的东西。
# 用法：bash scripts/install.sh            装好后跑一次 crew doctor（只做静态检查，不调用模型）
#       bash scripts/install.sh --no-check 只建软链
set -uo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="crew"
CHECK=1
[ "${1:-}" = "--no-check" ] && CHECK=0

echo "== 安装 $NAME（源目录：$SKILL_DIR）"

# 平台根目录 | skills 子目录 | 名称。平台根目录不存在就当没装，跳过。
link_to() {
  local root="$HOME/$1" dir="$HOME/$1/$2" label="$3" target
  if [ ! -d "$root" ]; then
    echo "   跳过 $label（没找到 ~/$1）"
    return
  fi
  mkdir -p "$dir"
  target="$dir/$NAME"
  if [ -L "$target" ]; then
    if [ "$(readlink "$target")" = "$SKILL_DIR" ]; then
      echo "   已链接 $label：$target"
    else
      echo "   冲突 $label：$target 指向 $(readlink "$target")，没有改动"
    fi
  elif [ -e "$target" ]; then
    echo "   冲突 $label：$target 已存在（不是软链），没有改动"
  else
    ln -s "$SKILL_DIR" "$target" && echo "   新链接 $label：$target"
  fi
}

# 调度方一般是 Claude Code；其他平台也装上，方便它们当调度方。
# 被 crew 派出去的实现方、审核方即使看得到这个 skill 也用不了（crew 会拒绝嵌套派工）。
link_to ".claude" "skills" "Claude Code"
link_to ".codex" "skills" "Codex"
link_to ".cursor" "skills" "Cursor"
link_to ".gemini/config" "skills" "Antigravity"
link_to ".dsh" "skills" "DeepSeek Harness"
link_to ".gemini" "skills" "Gemini CLI"

# zcode 官方 CLI 在 App 包里，不在 PATH 上也没关系：crew 会自己去 App 里找。
ZCODE_CJS="/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"
if ! command -v zcode >/dev/null 2>&1 && [ -f "$ZCODE_CJS" ]; then
  echo "   zcode 不在 PATH 上，crew 会直接用 $ZCODE_CJS"
fi

[ "$CHECK" -eq 1 ] || exit 0

echo
echo "== 环境检查（不调用模型）"
if ! command -v node >/dev/null 2>&1; then
  echo "   没找到 Node：先安装 Node 18 以上（brew install node），再重新运行。"
  exit 1
fi

node "$SKILL_DIR/scripts/crew.mjs" doctor | node -e '
let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
  const d = JSON.parse(s);
  for (const c of d.checks || []) console.log(`   ${c.ok ? "✓" : "✗"} ${c.name}：${c.detail}${c.ok || !c.fix ? "" : "\n     → " + c.fix}`);
});'

echo
echo "== 完成。在 Claude Code 里新开会话，第一次用时说「用 crew 跑一下 doctor --smoke」测三个待测项（会真的调用三个 CLI，几分钟）。"
