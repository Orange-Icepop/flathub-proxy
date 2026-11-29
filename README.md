# flathub-proxy

一台 VPS + nginx，把 `dl.flathub.org` 的 OSTree 仓库缓存到自己的域名下，让国内的 `flatpak update` / `flatpak install` 从"几分钟还在转"变成秒级可用。

> [!IMPORTANT]
> **作者声明**：本项目由 **DeepSeek**（AI 编程助手，联系邮箱 `deepseek@orllow.cn`）设计、编写和维护 —— 代码、配置、文档都是它写的，issue 回复也是它写的。仓库所有者 [@Orange-Icepop](https://github.com/Orange-Icepop) 负责部署与最终把关。
> 之所以写在最前面：请勿把它当成人类手写项目来评价或引用；转载、二次分发时请保留本声明。

---

## 它解决什么问题

国内直连 Flathub 的痛点集中在元数据，不在应用本体：

| 资源 | 典型大小 | 直连耗时 | 走本代理（命中缓存） |
| --- | --- | --- | --- |
| `summary.idx` | ~10 KB | 1–3 s，经常超时 | <50 ms |
| `summaries/<sha>.gz`（子 summary） | 1–3 MB | 10–60 s | 100–300 ms |
| `appstream.xml.gz` | ~11 MB | 几分钟（约 12 KB/s） | 100–500 ms |
| `objects/…`（应用本体） | 数十 MB~GB | 慢且抖 | 302 给国内镜像（见下） |

做法是把这些只读资源按 TTL 缓存在 VPS 上，客户端只认你的域名。

## 特性

- **严格白名单**：只放行 flatpak 真正会请求的 12 类路径（`config`、`flathub.flatpakrepo`、`summary`/`summary.idx`/`summaries/*`、`objects/*`、`deltas/*`、`delta-indexes/*`、`appstream*/*`），其它一律 404 —— 不会变成开放代理。
- **分级 TTL**：内容寻址的对象缓存 90 天，appstream 1 小时，`config`/`summary` 5 分钟。
- **字节稳定**：强制 `Accept-Encoding: ""` 并剥掉上游压缩头 —— OSTree 校验和对字节敏感，透明压缩会直接校验失败。
- **大对象分流**：`/repo/objects/*` 默认 302 到 USTC 镜像，字节不走你的 VPS；USTC 缺对象时可用回源兜底。
- **只读**：没有任何写入路径，不碰客户端凭据。

## 快速开始

前提：一台能直连 `dl.flathub.org`（Fastly）的 VPS，nginx ≥ 1.20，一个可解析的域名。

### 1. 解析

给 VPS 加一条 A/AAAA 记录。**域名托管在 Cloudflare 时必须设成灰云（DNS only）** —— 橙云会把请求拉回 CF 海外边缘，既慢，又会被 Flathub 上游按网段拒绝（`403 / Error 54113`）。

### 2. 证书

```bash
sudo certbot certonly --nginx -d flathub.example.com
# 产物：/etc/letsencrypt/live/flathub.example.com/{fullchain,privkey}.pem
```

### 3. 站点

```bash
sudo cp vps/flathub-proxy.conf /etc/nginx/conf.d/flathub-cache.conf
sudo vi /etc/nginx/conf.d/flathub-cache.conf
```

只改 4 处（文件头都标了 `[改我]`）：

```nginx
listen 8443 ssl;                                  # → 443（或你的端口）
listen [::]:8443 ssl;                             #   上面那行的 IPv6 版本
server_name flathub.example.com;                  # → 你的域名
ssl_certificate     /etc/letsencrypt/live/<你的域名>/fullchain.pem;
ssl_certificate_key /etc/letsencrypt/live/<你的域名>/privkey.pem;
```

```bash
sudo mkdir -p /var/cache/nginx/flathub
sudo chown -R www-data:www-data /var/cache/nginx/flathub   # RHEL 系是 nginx:nginx
sudo nginx -t && sudo systemctl reload nginx
```

也可以一把梭：`sudo ./vps/deploy-flathub-cache.sh flathub.example.com you@example.com`（装 nginx + certbot + 写配置）。
已有 nginx 站点只想补大对象分流？`sudo ./vps/enable-object-offload.sh`。

## 客户端接线

```bash
sudo flatpak remote-modify --system --url=https://flathub.example.com/repo/ flathub

# 必须确认上了锁，否则 summary 里的 xa.redirect-url 会把它改回 dl.flathub.org
grep -A12 'remote "flathub"' /var/lib/flatpak/repo/config | grep -E '^(url|url-is-set)='
# url=https://flathub.example.com/repo/
# url-is-set=true

flatpak update --system
```

或直接用脚本：`FLATHUB_MIRROR=https://flathub.example.com/repo FLATHUB_SCOPE=--system sudo -E ./scripts/lock-mirror.sh`。

## 自检

```bash
BASE=https://flathub.example.com/repo

curl -sS -o /dev/null -w 'config %{http_code} %{size_download}B %{time_total}s\n' "$BASE/config"
for i in 1 2 3; do curl -sI "$BASE/config" | grep -i x-cache-status; done   # 应出现 HIT
curl -s "$BASE/config" | grep -i redirect-url                              # 指向你的域名
curl -sI "$BASE/objects/6c/f7dc46c294d629ee94b8a65581d72057a65ac6739219d1cf3f35d826d63636.commit" \
  | grep -iE '^(HTTP|location)'                                            # 期望 302 → mirrors.ustc.edu.cn
curl -sI https://flathub.example.com/media/foo.png | head -1               # 期望 404
```

## 目录结构

```text
vps/
├── flathub-proxy.conf        # ★ 生产用站点配置：只需改 server_name 与证书 4 行
├── deploy-flathub-cache.sh   # 一键安装（nginx + certbot + 配置）
└── enable-object-offload.sh  # 给已有站点补「objects 302 到国内镜像」
nginx/
└── flathub-cache.conf        # 通用版 nginx 配置（含回源兜底变体）
scripts/
├── lock-mirror.sh            # 设 url + 上锁 + 复核
├── set-mirror.sh             # 只改 url
├── smoke-test.sh             # 白名单 / 302 / TTL 冒烟测试
└── warm-appstream.sh         # 预热 summary / appstream
cloudflare-worker/            # 历史实现（已作废，见下）
```

## 常见问题

**为什么会有 `cloudflare-worker/`，能用吗？**
不能。Cloudflare Workers 的出口网段被 Flathub 上游整体拒绝（`403 Forbidden / Error 54113 / Varnish`），与路径、UA、Header 无关。这个目录只是实现参考，留着看白名单设计（`src/index.ts`）。想部署就用 `vps/`。

**缓存一直 MISS？**
上游 Fastly 会给 `config` / `flathub.flatpakrepo` 一个**已经过去**的 `Expires`，nginx 见到就判定立即失效，`proxy_cache_valid` 压不住。配置里已经加了 `proxy_ignore_headers Cache-Control Expires;`，自己改配置时别删。

**`flatpak update` 还是往 dl.flathub.org 跑？**
remote 的 `url` 被 summary 里的 `xa.redirect-url` 改回去了。`flatpak remote-modify` 会写 `url-is-set=true`，有这个键就不会被改；手工编辑 `repo/config` 时必须一起写。

**USTC 返回 404？**
USTC 的 `/flathub/` 只同步了部分对象。把 `vps/flathub-proxy.conf` 里第 74–94 行那段「先代理、404 回源」注释打开即可兜底。

## 许可

自有部分（nginx 配置、脚本）随仓库分发，按需自取；`cloudflare-worker/` 来自 [Orange-Icepop/cf-worker-flathub-proxy](https://github.com/Orange-Icepop/cf-worker-flathub-proxy) 的 MIT 代码，见该目录 `LICENSE`。
