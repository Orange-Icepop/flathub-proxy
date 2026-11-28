# cf-worker-flathub-proxy

一个跑在 Cloudflare Workers 上的 Flathub / OSTree 只读缓存反代。它把 `dl.flathub.org` 的仓库访问搬到你的自有域名，借助 Cloudflare 边缘缓存加速 `flatpak update` / `flatpak install`，尤其是动辄十几 MB 的 appstream 与众多 objects。

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/Orange-Icepop/cf-worker-flathub-proxy">
    <img alt="Deploy to Cloudflare" src="https://img.shields.io/badge/Deploy%20to-Cloudflare-f38020?style=for-the-badge&logo=cloudflare&logoColor=white&labelColor=111827">
  </a>
</p>

## 特性

- **只放行 flatpak 需要的东西**：config、flatpakrepo、summary / summary.idx（含签名与 indexed sub-summary）、objects、deltas、appstream，其余路径一律 403。
- **协议兼容**：透传 `Range`、`If-Range`、`If-None-Match`、`If-Modified-Since`，支持断点续传与 304 直达。
- **字节稳定**：强制 `accept-encoding: identity` 并剥掉上游 `content-encoding`，避免 OSTree 校验和失配。
- **分层缓存**：objects / deltas / summaries 长缓存，summary 与 summary.idx 短缓存；带条件头时绕过缓存回源，防止缓存里只有 200 全量而白下一遍。

## 部署

方式一：点上面的 **Deploy to Cloudflare** 按钮，按提示授权后一路确认。

方式二：本地部署。

```bash
git clone https://github.com/Orange-Icepop/cf-worker-flathub-proxy.git
cd cf-worker-flathub-proxy
npm install
npx wrangler deploy
```

部署完成后在 Cloudflare 控制台给 Worker 绑定自己的域名（或直接用 `*.workers.dev` 子域）。`wrangler.toml` 里没有任何预设路由，域名完全由部署者决定。

## 客户端接入

```bash
# 用户级
flatpak remote-modify flathub --url=https://<your-domain>/repo

# 系统级
sudo flatpak remote-modify --system flathub --url=https://<your-domain>/repo
```

`remote-modify --url=` 会同时写入 `url-is-set=true`，此后即使上游 summary 里带 `xa.redirect-url`，flatpak 也不会把 url 改回 `dl.flathub.org`。

验证：

```bash
grep -A12 'remote "flathub"' /var/lib/flatpak/repo/config | grep -E '^(url|url-is-set)='
```

## 可调参数

`wrangler.toml` 的 `[vars]`：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ORIGIN` | `https://dl.flathub.org` | 上游地址；若 Cloudflare 出口被上游拦（403 + `54113`），换成自建 hop，见上节 |
| `PATH_PREFIX` | 空 | Worker 挂在子路径时填写 |
| `CACHE` | `1` | `0` 关掉边缘缓存，纯透传 |
| `REWRITE_URLS` | `1` | 改写 config / flatpakrepo 里的 url |
| `PUBLIC_ORIGIN` | 空 | 改写用的对外基址，留空按请求 Host 推断 |

## 本地开发

```bash
npm run dev        # wrangler dev
npm test           # 冒烟测试：白名单、方法、缓存、Range、URL 改写
npm run typecheck  # tsc --noEmit
```

## 已知问题：部署后所有请求 403（Fastly `54113`）

部署完如果 `/repo/config` 之类全部 `403`，响应体长这样：

```
403 Forbidden
Error 403 Forbidden
Forbidden
Error 54113
Details: cache-xxx-xxx 1795869678 3896200175
Varnish cache server
```

而响应头里仍带着 Worker 自己的 `x-flathub-rule` / `x-flathub-upstream` —— 说明 Worker 跑起来了、白名单也匹配了，**是上游把 Worker 的取源请求拒了**。

`54113` 是 Fastly 自家的 ASN。Fastly 文档（[Errors](https://www.fastly.com/documentation/guides/concepts/errors/)）写得很直白：只有 *routing errors* 阶段的响应才引用 54113，而这个阶段发生在**你服务的 VCL 之前**。也就是说请求还没碰到 Flathub，就被 Fastly 平台层拦下了。差别只在来源网络：同一台家用机器直连 `https://dl.flathub.org/repo/config` 是 `200`，Cloudflare Workers 出网就是 `403`。

### 进一步定位：不是「Fastly 封 Cloudflare」，是「Flathub 封 Cloudflare」

Fastly 平台上还有其他服务，可以拿来对照。`raw.githubusercontent.com` 落在 `185.199.108.0/24`，
`dl.flathub.org` 落在 `199.232.160.0/22`，两者都属 **AS54113（Fastly）**：

```
185.199.108.133  "54113 | 185.199.108.0/24 | US | ripencc"
199.232.161.91   "54113 | 199.232.160.0/22 | US | arin"
```

而在同一个 Cloudflare Worker 上把上游换成 `raw.githubusercontent.com`，取文件是 **200 / 1077 B** ——
即 Cloudflare 的出口访问 Fastly 边缘完全正常。所以 54113 不是 Fastly 平台对 Cloudflare 的封禁，
而是 **Flathub 这个服务自己配的 ACL**（按来源 ASN/IP 段拒），级别在 Flathub 的 VCL 里，只是错误码由 Fastly 边缘渲染。

实践含义：
- 换 hop 有效，因为 hop 的出口 ASN 不是 Cloudflare；
- 但机房 ASN 也可能在 Flathub 的黑名单里 —— hop 上线前必须先做那条 `curl` 预检；
- Worker 自己当 hop 没用（所有 Worker 共享 Cloudflare 出口）。

### 解决：给 Worker 换一个有正常出口的取源

Worker 只负责边缘缓存 + 路径白名单，取源可以换成你自己的机器（VPS、家里的 NAS 都行），见 [docs/hop-nginx.conf](docs/hop-nginx.conf)：

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name hop.example.com;

    ssl_certificate     /etc/letsencrypt/live/hop.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hop.example.com/privkey.pem;

    client_max_body_size 0;
    proxy_http_version 1.1;
    proxy_set_header Host dl.flathub.org;
    proxy_set_header Connection "";
    proxy_set_header Accept-Encoding "";
    proxy_ssl_server_name on;
    proxy_ssl_name dl.flathub.org;
    proxy_buffering off;
    proxy_read_timeout 600s;

    location / {
        proxy_pass https://dl.flathub.org;
    }
}
```

然后把 `ORIGIN` 指过去：

```toml
[vars]
ORIGIN = "https://hop.example.com"
```

Worker 代码不用动：它只拼 `ORIGIN + path`。`REWRITE_URLS` 依旧把对外地址改写成 Worker 自己的域名，客户端眼里只有 Worker。

这台 hop 机器不需要公网 IP —— Cloudflare Tunnel、家里 IPv6、任意一台 VPS 都可以。Worker → hop 走公网，hop → Fastly 用 hop 自己的出口，绕开被拦的机房段。

自检：

```bash
curl -sI https://hop.example.com/repo/config | head -1     # 在 hop 上跑，要 200
curl -s  https://<your-domain>/repo/config | head -8       # 经 Worker，要能看到 redirect-url=<your-domain>
```

如果 hop 换了机器还是 403，说明那台机器的出口同样在 Fastly 的黑名单里，换线路（家宽 / 别的区域 VPS）再试。

### 更省事的做法：整层挪到 VPS

如果不想维护两台机器，直接在一台能直连 Fastly 的 VPS 上跑 nginx 缓存反代即可，不需要 Cloudflare：

```bash
sudo ./vps/deploy-flathub-cache.sh flathub-vps.example.com admin@example.com
```

脚本会先预检 `https://dl.flathub.org/repo/config` 是否 `200`（出口被拦就退出），再装 nginx + certbot、写分级缓存的 server 块（objects/summaries 90 天、appstream 1 小时、config 5 分钟）、申请证书并自检。客户端只用一条 `flatpak remote-modify --url=`。

## License

MIT

## 白名单

Worker 内置一份显式路径白名单，前缀固定为 `/repo`。只有下面这些请求会被转发到上游，其余一律 `403`：

| 路径 | 方法 | 缓存 | 用途 |
|---|---|---|---|
| `/repo/config` | GET / HEAD | 300 s | remote 配置，url 会被改写成当前 Worker |
| `/repo/flathub.flatpakrepo` | GET / HEAD | 1 h | `.flatpakrepo` 快捷文件 |
| `/repo/summary`、`.sig`、`.idx`、`.idx.sig` | GET / HEAD | 600 s | 仓库元数据、签名与索引 |
| `/repo/summaries/<sha>.gz`、`.delta`、`.idx.sig` | GET / HEAD | 90 d | indexed summary 与静态增量（内容寻址） |
| `/repo/objects/batch` | POST | 不缓存 | OSTree 批处理协商 |
| `/repo/objects/<2 位>/<62 位>.<commit\|dirtree\|dirmeta\|filez\|file\|sig\|commitmeta>` | GET / HEAD | 90 d | OSTree 对象 |
| `/repo/deltas/…`、`/repo/delta-indexes/…` | GET / HEAD | 90 d | 增量对象 |
| `/repo/appstream2?/<arch>/appstream.xml(.gz)` | GET / HEAD | 1 h | AppStream 数据 |

白名单把 Worker 限定成一个只读的包仓库镜像，而不是通用代理：

- 不会被拿去转发任意站点，避免变成开放代理
- 不暴露上游的目录列表、API 或其他端点
- 路径含 `..`、重复斜杠、反斜杠或控制字符直接 `400`，未命中的路径 `403`，路径命中但方法不对 `405`

访问 `/` 或 `/__health` 会返回一段 JSON，列出当前生效的规则与缓存开关，方便部署后自检。

## 现成方案盘点（2026-11 检索）

想直接拿一个成品替代这套东西，答案是没有。这个需求的"标准做法"就是 nginx `proxy_cache`，
本仓库的 `vps/deploy-flathub-cache.sh` 已经是它比较完整的形态。

| 候选 | 现状 | 评价 |
|---|---|---|
| `flathub-infra` 组织 | 官网、构建、统计、`summary-files` 等，没有镜像工具 | 官方不提供自建镜像方案 |
| `m1manch/cf-flathub-reverse-proxy` | 30 行 Worker，2024-12-27 创建，两天后停更，2 star、0 issue | 核心就一句 `fetch("https://dl.flathub.org/repo" + pathname)`，无缓存、无白名单、无改写 |
| Solene《How to setup a local network cache for Flatpak》 | 文章 | 就是 `proxy_cache` 路线的经典配方，本仓库脚本的同类 |
| Flathub Discourse「Fixing My Local Nginx Cache Setup for Flatpaks」 | 帖子（已锁） | 同一套配置 + 一堆真实坑，见下 |
| `ostree pull --mirror`（官方文档） | 官方镜像方式 | 只能镜像 base content，**官方明确「not yet of static deltas」**，客户端退化成逐对象拉 |
| Pulp OSTree plugin / `ostree-releng-scripts` | 企业级 | 要跑 Pulp 或自己写 rsync 编排，为单机加速太重 |
| LANCache / Squid / apt-cacher-ng | 通用缓存 | 不认 OSTree 的 Range/ETag 语义，squashfs 大文件会坏 |

### 复刻这些方案时最容易踩的五个坑

1. **421 Misdirected Request**：`proxy_pass` 里用了变量（`set $flathub_cache https://dl.flathub.org;`）却没配 `proxy_ssl_name`，SNI 与 Host 对不上，Fastly 直接 421。本仓库用静态 `proxy_pass` + `proxy_ssl_server_name on` + `proxy_ssl_name dl.flathub.org` 规避。
2. **`proxy_cache_key "$request_filename"`**：换域名（HTTP→HTTPS、改端口）就整片失效，也容易误命中。这里用 `$scheme$request_method$host$request_uri`。
3. **不设 `proxy_set_header Accept-Encoding ""`**：缓存里存的是 gzip 后的字节，`Range` 请求和 `content-length` 全对不上，flatpak 报校验失败。本仓库与脚本都强制 identity。
4. **可变资源没锁**：几十个客户端同时撞 `summary`，全部回源。加 `proxy_cache_lock` + `proxy_cache_background_update`。
5. **把上游变更当成自己配错**：上面那个 Discourse 帖子最后的结局是「等了几天它自己好了」—— Flathub 侧的改动会让本地缓存突然 4xx/421，先 `curl` 直连上游确认再动配置。

此项目由DeepSeek编写。
