#!/usr/bin/env bash
# 把 flathub remote 指向镜像 / 反代
#
# 用法:
#   ./set-mirror.sh https://mirrors.sjtug.sjtu.edu.cn/flathub
#   ./set-mirror.sh https://flathub.example.com/repo user
#   ./set-mirror.sh https://dl.flathub.org/repo/          # 恢复官方
#
# 第二个参数: system（默认，需 sudo）| user
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "用法: $0 <url> [system|user]" >&2
  exit 2
fi

URL="$1"
SCOPE="$2"
if [ -z "$SCOPE" ]; then
  SCOPE=system
fi

case "$SCOPE" in
  system)
    echo "==> sudo flatpak remote-modify flathub --url=$URL"
    sudo flatpak remote-modify flathub --url="$URL"
    ;;
  user)
    echo "==> flatpak remote-modify --user flathub --url=$URL"
    flatpak remote-modify --user flathub --url="$URL"
    ;;
  *)
    echo "第二个参数只能是 system 或 user" >&2
    exit 2
    ;;
esac

echo
echo "当前 remote:"
flatpak remotes --columns=name,url
echo
echo "验证: flatpak update --appstream -v"
