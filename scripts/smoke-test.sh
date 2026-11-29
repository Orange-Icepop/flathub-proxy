#!/usr/bin/env bash
# Flathub 镜像/反代端到端自检
#
# 用法: ./smoke-test.sh https://flathub.example.com/repo [x86_64]
set -euo pipefail

BASE="$1"
if [ -z "$BASE" ]; then
  echo "用法: $0 <base_url> [arch]" >&2
  exit 2
fi
BASE=$(printf '%s' "$BASE" | sed 's:/*$::')
ARCH="$2"
if [ -z "$ARCH" ]; then
  ARCH=x86_64
fi

echo "== 1. config（应 ~362 B） =="
curl -fsS -o /dev/null -w 'HTTP %{http_code}, %{size_download} bytes\n' "$BASE/config"

echo "== 2. summary.idx（应 ~10 KB；404 说明镜像太旧/不完整） =="
curl -fsS -o /dev/null -w 'HTTP %{http_code}, %{size_download} bytes\n' "$BASE/summary.idx"

echo "== 3. appstream（应 ~8-11 MB） =="
curl -fsS -o /dev/null -w 'HTTP %{http_code}, %{size_download} bytes\n' "$BASE/appstream/$ARCH/appstream.xml.gz"

echo "== 4. 缓存命中情况（自建反代才有 X-Cache-Status / X-Flathub-Cache） =="
curl -sS -D- -o /dev/null "$BASE/summary.idx" | grep -iE 'x-cache-status|x-flathub-cache|age:|cache-control' || true

echo
echo "== 5. 建议再用 flatpak 验证 =="
echo "   OSTREE_DEBUG_HTTP=1 flatpak update --appstream -v"
