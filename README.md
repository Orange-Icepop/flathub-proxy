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
| `ORIGIN` | `https://dl.flathub.org` | 上游地址 |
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

此项目由DeepSeek编写。
