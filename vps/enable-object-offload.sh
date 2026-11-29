#!/usr/bin/env bash
# 在已有的 flathub nginx 站点配置里插入「/repo/objects/* 302 到国内镜像」的 location。
# 幂等：已经插过就什么都不做。
#   sudo CONF=/etc/nginx/conf.d/flathub-cache.conf ./enable-object-offload.sh
#   MIRROR=https://mirrors.sjtug.sjtu.edu.cn/flathub ...   # 换镜像
# 只分流 objects：国内镜像没有 summary / appstream，别把元数据也指过去。
set -euo pipefail

CONF=${CONF:-/etc/nginx/conf.d/flathub-cache.conf}
MIRROR=${MIRROR:-https://mirrors.ustc.edu.cn/flathub}
ANCHOR='location ~ ^/repo/(objects|deltas'

[[ -f $CONF ]] || { echo "找不到 $CONF"; exit 1; }
if grep -q "$MIRROR" "$CONF"; then echo "已经配过 $MIRROR，跳过"; exit 0; fi
grep -q "^ *$ANCHOR" "$CONF" || { echo "没找到锚点（$ANCHOR），先确认这是 flathub 的 server 块"; exit 1; }

SNIP=$(cat <<EOF
    # ---- 主力对象分流：OSTree 对象 302 到国内镜像，字节不经过本机 ----
    # 实测同一 93 MB 对象：USTC 16.6 MB/s ｜ 本机反代 4.7 MB/s ｜ 直连 dl.flathub.org 25 KB/s
    location ~ ^/repo/objects/ {
        rewrite ^/repo/(objects/.+)\$ ${MIRROR}/\$1 redirect;
    }

EOF
)

cp -a "$CONF" "$CONF.bak.$(date +%Y%m%d%H%M%S)"
awk -v snip="$SNIP" -v anchor="$ANCHOR" '
  index($0, anchor) > 0 && !done { printf "%s\n", snip; done = 1 }
  { print }
' "$CONF" > "$CONF.new" && mv "$CONF.new" "$CONF"

echo "已插入 objects 分流 -> $MIRROR"
if command -v nginx >/dev/null; then
  nginx -t && systemctl reload nginx && echo '已 reload'
fi