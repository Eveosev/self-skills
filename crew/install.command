#!/bin/bash
# 在访达里双击即可：把 crew 装到本机各个 Agent 平台，并检查三个 CLI。
cd "$(dirname "$0")" || exit 1
bash scripts/install.sh
echo
read -n 1 -s -r -p "按任意键关闭窗口"
echo
