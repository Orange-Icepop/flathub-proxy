#!/usr/bin/env bash
# 在 VPS 上预热 appstream 缓存
#
# 原理：flatpak 的 appstream 是 OSTree 分支 appstream2/<arch>，对象是内容寻址的。
# 这个脚本通过你自己的反代强制拉一次 appstream，把 nginx / Worker 的缓存焐热，
# 这样桌面端下一次 flatpak update 就是缓存命中，而不是跨境下 10 MB。
#
# 用法:
#   ./warm-appstream.sh https://flathub.example.com/repo
#
# cron（每小时一次，没更新时只拉 ~10 KB 的 summary.idx）:
#   0 * * * * /usr/local/bin/warm-appstream.sh https://flathub.example.com/repo >> /var/log/flathub-warmer.log 2>&1
#
# 定期清理: rm -rf /var/cache/flathub-warmer  （脚本会重建）
set -euo pipefail

BASE="$1"
if [ -z "$BASE" ]; then
  echo "用法: $0 <base_url>" >&2
  exit 2
fi
BASE=$(printf '%s' "$BASE" | sed 's:/*$::')

command -v flatpak >/dev/null 2>&1 || { echo "错误: 需要先安装 flatpak" >&2; exit 1; }

# 独立的数据目录，避免和真实安装混在一起
export FLATPAK_USER_DIR=/var/cache/flathub-warmer
mkdir -p "$FLATPAK_USER_DIR"

# 首次通过反代拿 .flatpakrepo 导入 GPG key；之后只需改 URL
flatpak --user remote-add --if-not-exists flathub "$BASE/flathub.flatpakrepo"
flatpak --user remote-modify flathub --url="$BASE"

# --appstream 走 ttl=0 分支（flatpak-builtins-update.c:95-97），强制刷新
flatpak --user update --noninteractive --appstream flathub

echo "warmed $(date -Is)"
