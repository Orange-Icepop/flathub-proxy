#!/usr/bin/env bash
# lock-mirror.sh —— 把 flathub remote 指到反代，并写入 url-is-set=true 锁住它
#
# 原理：flatpak_dir_update_remote_configuration_for_state()（common/flatpak-dir.c:15287-15395）
# 会把 summary metadata 里的 xa.redirect-url 映射成 url 参数，但只在 <key>-is-set 不为 true 时才写。
# CLI 的 --url= 与 --no-follow-redirect 都会写 url-is-set=true（flatpak-builtins-remote-modify.c:127-136 / :278），
# 所以只要走 CLI 设置，summary 就改不动它。
#
# 用法：
#   FLATHUB_MIRROR=https://flathub.example.com/repo ./lock-mirror.sh
#   FLATHUB_MIRROR=https://flathub.example.com/repo FLATHUB_SCOPE=--system sudo -E ./lock-mirror.sh
set -uo pipefail

MIRROR="${FLATHUB_MIRROR:-https://flathub.example.com/repo}"
SCOPE="${FLATHUB_SCOPE:-}"          # 空 = 用户级；--system = 系统级
REMOTE="${FLATHUB_REMOTE:-flathub}"

command -v flatpak >/dev/null 2>&1 || { echo "flatpak 不在 PATH 里" >&2; exit 127; }

# shellcheck disable=SC2086
flatpak remote-modify ${SCOPE} --url="$MIRROR" "$REMOTE" || exit 1
# shellcheck disable=SC2086
flatpak remote-modify ${SCOPE} --no-follow-redirect "$REMOTE" || exit 1

if [ "$SCOPE" = "--system" ]; then
  cfg="/var/lib/flatpak/repo/config"
else
  cfg="${XDG_DATA_HOME:-$HOME/.local/share}/flatpak/repo/config"
fi
echo "--- $cfg"
grep -A12 "remote \"$REMOTE\"" "$cfg" 2>/dev/null | grep -E "^(url|url-is-set|xa.title)=" || echo "(读不到 config，可能要用 sudo)"

# 期望看到 url=<MIRROR> 且 url-is-set=true；两者都在，flatpak update 就不会被 xa.redirect-url 改写
