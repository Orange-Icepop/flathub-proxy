#!/usr/bin/env bash
# 在 VPS 上给 Flathub 做一层 nginx 缓存反代（取源走 VPS 自己的出口）。
#
#   sudo ./deploy-flathub-cache.sh flathub.example.com you@example.com
#
# 前提：该域名已经有 A 记录指向这台机器。若走 Cloudflare，请设成 **灰云（DNS only）**——
# 橙云会让 Worker/CF 的海外边缘参与进来，还会撞上"拒绝海外 IP"的 WAF 规则。
set -euo pipefail

DOMAIN="${1:?用法: $0 <域名> [letsencrypt 邮箱]}"
EMAIL="${2:-admin@${DOMAIN}}"
CACHE_DIR=/var/cache/nginx/flathub
CONF=/etc/nginx/conf.d/flathub-cache.conf

echo "== 0. 预检：这台机器能不能直连 Fastly"
code=$(curl -s -o /dev/null -m 20 -w '%{http_code}' https://dl.flathub.org/repo/config || echo 000)
if [ "$code" != "200" ]; then
  echo "   ✗ https://dl.flathub.org/repo/config 返回 $code"
  echo "     取源被拦的话，这一层缓存也就没意义了。先确认出口（换机器 / 挂代理）再跑。"
  exit 1
fi
echo "   ✓ 取源 200"

echo "== 1. 安装 nginx + certbot"
if command -v apt-get >/dev/null; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y nginx certbot python3-certbot-nginx curl
elif command -v dnf >/dev/null; then
  dnf install -y nginx certbot python3-certbot-nginx curl
fi

echo "== 2. 缓存目录"
mkdir -p "$CACHE_DIR"
chown -R www-data:www-data "$CACHE_DIR" 2>/dev/null || chown -R nginx:nginx "$CACHE_DIR"

echo "== 3. 写 $CONF"
cat > "$CONF" <<EOF
proxy_cache_path $CACHE_DIR levels=1:2 keys_zone=flathub:100m max_size=50g inactive=30d use_temp_path=off;

server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;

    client_max_body_size 0;
    proxy_http_version 1.1;
    proxy_set_header Host dl.flathub.org;
    proxy_set_header Connection "";
    proxy_set_header Accept-Encoding "";   # 让源站发原始字节
    proxy_ssl_server_name on;
    proxy_ssl_name dl.flathub.org;
    proxy_max_temp_file_size 4096m;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;

    # 主力对象 302 到国内镜像（实测 USTC 16.6 MB/s vs 本机反代 4.7 MB/s）
    # USTC 的 flathub 只同步 config / objects / summary.idx / deltas，metadata 仍在本地反代
    location ~ ^/repo/objects/ {
        rewrite ^/repo/(objects/.+)$ https://mirrors.ustc.edu.cn/flathub/$1 redirect;
    }

    # 不可变：静态 delta、delta 索引、内容寻址的子 summary（objects 已分流到国内镜像）
    location ~ ^/repo/(objects|deltas|delta-indexes|summaries)/ {
        proxy_pass https://dl.flathub.org;
        proxy_cache flathub;
        proxy_cache_valid 200 302 90d;
        proxy_cache_key "\$scheme\$request_method\$host\$request_uri";
        proxy_ignore_headers Cache-Control Expires Set-Cookie;
        proxy_cache_use_stale error timeout updating http_500 http_502 http_503 http_504;
        proxy_cache_lock on;
        add_header X-Cache-Status \$upstream_cache_status always;
    }

    # 每天变：appstream（约 11 MB）
    location ~ ^/repo/appstream2?/ {
        proxy_pass https://dl.flathub.org;
        proxy_cache flathub;
        proxy_cache_valid 200 1h;
        proxy_ignore_headers Cache-Control Expires;
        proxy_cache_key "\$scheme\$request_method\$host\$request_uri";
        proxy_cache_revalidate on;          # 过期后带 If-None-Match 回源，命中 304 就续期
        proxy_cache_background_update on;   # 过期瞬间先发旧的，后台刷新（要配 use_stale updating）
        proxy_cache_use_stale updating error timeout;
        proxy_cache_lock on;
        add_header X-Cache-Status \$upstream_cache_status always;
    }

    # 可变索引：config / flatpakrepo / summary / summary.idx
    location ~ ^/repo/(config|flathub\.flatpakrepo|summary(\.idx)?(\.sig)?)$ {
        proxy_pass https://dl.flathub.org;
        proxy_cache flathub;
        proxy_cache_valid 200 5m;
        proxy_ignore_headers Cache-Control Expires;
        proxy_cache_key "\$scheme\$request_method\$host\$request_uri";
        proxy_cache_revalidate on;
        proxy_cache_background_update on;
        proxy_cache_use_stale updating error timeout;
        proxy_cache_lock on;
        add_header X-Cache-Status \$upstream_cache_status always;
    }

    location / { return 404; }
}
EOF

echo "== 4. 语法检查 + 起服务"
nginx -t
systemctl enable --now nginx
systemctl reload nginx

echo "== 5. 申请证书"
certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect || {
  echo "   证书申请失败，先确认 80 端口能从公网访问、DNS 已生效。"; }

echo "== 6. 自检"
curl -s -o /dev/null -w "   /repo/config      %{http_code}\n" "https://$DOMAIN/repo/config"
curl -s -o /dev/null -w "   /repo/summary.idx %{http_code} %{size_download}B\n" "https://$DOMAIN/repo/summary.idx"

cat <<EOF

== 客户端接上（会自动写入 url-is-set=true，锁住 remote）
   flatpak remote-modify --url=https://$DOMAIN/repo/ flathub
   sudo flatpak remote-modify --system --url=https://$DOMAIN/repo/ flathub
   grep -E '^(url|url-is-set)=' ~/.local/share/flatpak/repo/config

== 预热（第一次取 appstream / summary 最慢）
   curl -s -o /dev/null https://$DOMAIN/repo/appstream/x86_64/appstream.xml.gz
   curl -s -o /dev/null https://$DOMAIN/repo/summary.idx
EOF
