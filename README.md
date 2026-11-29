# Flathub 镜像 / 缓存代理方案调研

> [!WARNING]
> **Cloudflare Workers 的出口网段已被 Flathub 拉黑** —— 从 CF 发起的上游请求一律被拒：
> `403 Forbidden` / `Error 54113` / `Varnish cache server`（2026-11-28 实测，见 §12.1）。
> **本项目的 CF/Worker 部分已经作废**，代码仅留作历史对照，别再往 Cloudflare 上部署。
> 唯一可用的形态是 **VPS 模式**：把 [`vps/flathub-proxy.conf`](vps/flathub-proxy.conf) 丢到 VPS 的 nginx 上，
> 只改站点名与 SSL 证书两处即可，见 **§14**。

> 调研对象：flatpak 1.16.x（Arch 当前版本）、Flathub OSTree 仓库（`https://dl.flathub.org/repo`）
> 结论先说：**"元数据索引"不是一个文件**。现代 flatpak 拉的是
> `summary.idx`（约 10 KB）+ 按架构切分的子 summary（`summaries/<sha>.gz`，MB 级）+ appstream（约 10 MB），
> 那个 12 MB 的完整 `summary` 只有旧客户端才会下。
> 好消息：**除了 `summary.idx` / `config` / `appstream` 这几个可变文件，其余全是内容寻址（不可变）**，天生适合 CDN/边缘缓存。

---

## 0. TL;DR

1. **flatpak 的仓库就是一个 OSTree 仓库**，远程 URL 指向 `https://dl.flathub.org/repo/`。
2. 现代 flatpak（≥1.9，Arch 上就是）先取 `/repo/summary.idx`（约 10 KB），
   再取 `/repo/summaries/<sha>.gz`（该架构的子 summary）或 `/repo/summaries/<old>-<new>.delta`（增量，KB 级）。
   **只有取不到 `summary.idx` 时才回退去下 12 MB 的 `/repo/summary`。**
3. 每天 `flatpak update` 的大头其实是 **appstream2 分支（约 10 MB）** 和少量新对象，不是 summary。
   appstream 的缓存规则已被覆盖，但**冷缓存省不了流量**：要么用共享镜像，要么加 warmer，要么 `--no-enumerate` 跳过（见 §7）。
4. 缓存策略一句话：
   - 可变（`summary.idx`, `config`, `appstream/`）：短 TTL（1–5 分钟 / 1 小时）
   - 不可变（`objects/`, `/deltas/`, `/delta-indexes/`, `/summaries/` 下按校验和命名的文件）：长 TTL（90 天+）
   - **`summary` 和 `summary.sig` 必须成对，别分别缓存**（容易签名不匹配）
5. 国内已有现成镜像（**SJTUG / USTC / CERNET**），改一行命令就能用；
   想自控就把 Flathub 挂到你的 VPS 或现有 Cloudflare Worker 上，配置在本文附件里。

---

## 1. flatpak 怎么取 Flathub 元数据

### 1.1 仓库端点与实测大小

| 路径 | 实测大小 | Flathub CDN 的 Cache-Control | 可变性 |
|---|---|---|---|
| `/repo/config` | 362 B | `max-age=3600, public` | 基本不变 |
| `/repo/summary.idx` | 9.6–10 KB | `max-age=3600` | **每次仓库更新都变** |
| `/repo/summaries/<sha>.idx.sig` | ~1 KB | —（内容寻址） | 不可变 |
| `/repo/summaries/<sha>.gz` | MB 级（按架构） | —（内容寻址） | 不可变 |
| `/repo/summaries/<old>-<new>.delta` | KB–MB | —（内容寻址） | 不可变 |
| `/repo/summary`（旧） | **12,215,769 B** | — | 可变，仅旧客户端 |
| `/repo/summary.sig`（旧） | 560 B | — | 与 summary 成对 |
| `/repo/appstream/<arch>/appstream.xml.gz` | 8.2–10.7 MB | `max-age=604800` | 每天变 |
| `/repo/objects/…` | 随对象 | —（内容寻址） | 不可变 |
| `/repo/deltas/…`、`/repo/delta-indexes/…` | 随对象 | —（内容寻址） | 不可变 |
| `/repo/flathub.flatpakrepo` | 4,040 B | `max-age=3600` | 基本不变 |

数据来源：SJTUG 镜像实测（`config` 362 B、`summary.idx` 9,588 B、`appstream/x86_64` 8,193,486 B、
`appstream/aarch64` 9,199,646 B）；`dl.flathub.org` 响应头实测（`summary.idx` 10,001 B、
`appstream/x86_64` 10,741,848 B）；完整 summary 12,215,769 B 来自 flathub-infra/summary-files 的镜像快照。

Flathub CDN 响应头（2026-10 实测）：

```
HTTP/1.1 200 OK
Server: nginx
Content-Type: application/octet-stream
Cache-Control: max-age=3600
Via: 1.1 varnish, 1.1 varnish          # Fastly
X-Served-By: cache-lhr-egll1980037-LHR, cache-iad-kiad7000112-IAD
alt-svc: h3=":443";ma=86400            # 支持 HTTP/3
```

### 1.2 代码证据：先 index，后子 summary，最后才回退 full summary

`common/flatpak-dir.c`（flatpak main）：

| 位置 | 逻辑 |
|---|---|
| 13959–14102 | `flatpak_dir_remote_fetch_summary_index()`：下载 `<url>/summary.idx`，算 sha256 后去取 `<url>/summaries/<sha>.idx.sig`（回退 `summary.idx.sig`） |
| 14106–14243 | `flatpak_dir_remote_fetch_indexed_summary()`：先试 `summaries/<old>-<new>.delta`（增量），失败再取 `summaries/<sha>.gz`（zlib 解压后校验 sha256） |
| 14377–14447 | 取不到 index（404）时才回退到旧式 `<url>/summary` |
| 6100–6123 | appstream 走 **OSTree 分支** `appstream2/<arch>`（普通对象拉取），不是静态文件 |

`flatpak update` 会按 TTL（约一天）刷新 appstream：
`app/flatpak-builtins-update.c:276` → `update_appstream(..., FLATPAK_APPSTREAM_TTL, ...)`。

对应的源码链接：

- <https://github.com/flatpak/flatpak/blob/main/common/flatpak-dir.c#L13959-L14102>
- <https://github.com/flatpak/flatpak/blob/main/common/flatpak-dir.c#L14106-L14243>
- <https://github.com/flatpak/flatpak/blob/main/common/flatpak-dir.c#L14377-L14447>
- <https://github.com/flatpak/flatpak/blob/main/common/flatpak-dir.c#L6100-L6123>

### 1.3 一次 `flatpak update` 的流量构成

```
① summary.idx                     ~10 KB     每次 update 都取（可变）
② summaries/<sha>.idx.sig          ~1 KB     内容寻址
③ summaries/<old>-<new>.delta      KB 级     有历史子 summary 时只取增量
   （没有历史才取 summaries/<sha>.gz，MB 级）
④ appstream2/<arch> 分支对象       ~10 MB     按 TTL（约一天）刷新
⑤ 实际 app/runtime 的静态 delta    KB–MB     只在你安装/更新应用时
```

所以「元数据慢」在旧版 flatpak 上是 12 MB summary，在新版上是 ~10 MB appstream + 首次的子 summary。

---

## 2. 现成镜像 / 项目盘点

### 2.1 国内镜像（最省事）

| 镜像 | 地址 | 说明 |
|---|---|---|
| **SJTUG** | `https://mirrors.sjtug.sjtu.edu.cn/flathub` | 「智能缓存」：未命中 302 回源并后台缓存；**已预缓存全部 Flathub 分支**；`mirror.sjtu.edu.cn/flathub` 等价 |
| **USTC** | `https://mirrors.ustc.edu.cn/flathub` | 元数据（`config` / `summary.idx` / `summaries/`）每小时全量同步；`objects` 等按需缓存，未命中 302 回源；官方标注「测试中」 |
| **CERNET** | `https://mirrors.cernet.edu.cn/flathub` | MirrorZ 聚合页，背后就是上面这些站 |

配置（`--system` 安装加 `sudo`；`--user` 安装去掉 `sudo` 并加 `/--user`）：

```bash
# 先确保已用官方地址添加过 flathub（GPG key 来自 .flatpakrepo）
flatpak remote-add --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo

# 切到镜像
sudo flatpak remote-modify flathub --url=https://mirrors.sjtug.sjtu.edu.cn/flathub
# 或
sudo flatpak remote-modify flathub --url=https://mirrors.ustc.edu.cn/flathub
# 或你自己的反代
sudo flatpak remote-modify flathub --url=https://flathub.example.com/repo

# 恢复官方
sudo flatpak remote-modify flathub --url=https://dl.flathub.org/repo/
```

注意：这些镜像**不是完整镜像**，`objects` 未命中时会 302 回源 Flathub，所以仍需要到 `dl.flathub.org` 的基本连通性。

### 2.2 自建缓存项目

| 项目 | 形态 | 评价 |
|---|---|---|
| **aquaswim/flathub-cache** | 单个 nginx docker 镜像 | 直接可用，但缓存策略是「所有 200 一律 300d」，对 `summary.idx` 不安全（见 §5） |
| **credfeto/credfeto-linux-package-cache** | docker compose：pacman + AUR + Flathub | 一揽子方案，Flathub 部分同样是 nginx 缓存 |
| **Solene 的 LAN cache 教程**（2023） | nginx 配置 | 上面两个项目的源头；同样是粗粒度 TTL |
| **flathub-infra/summary-files** | GitHub 仓库，镜像 `stable.summary` / `beta.summary` | 只是 summary 快照，不是可用的镜像服务 |
| **flathub 官方** | — | 没有提供镜像工具，也没有 rsync/公共镜像列表 |

**结论：没有成熟的「Flathub 缓存代理」专用项目**，大家都在用 nginx 的 `proxy_cache` 手搓。
这正好是本文方案 B 的内容；如果你愿意接受第三方，直接用 SJTUG 更快。

### 2.3 全量镜像（不推荐）

`ostree pull --mirror` + `flatpak build-update-repo` + `git http-backend`/nginx 可以做真正的镜像，
但 Flathub 的对象总量是 **数百 GB～TB 级**，还要处理 GPG 重签名、static delta 重建。
除非你要给一个局域网/机房做离线源，否则不值得。

---

## 3. 方案对比

| 方案 | 成本 | 元数据速度 | 对象（应用）速度 | 维护 |
|---|---|---|---|---|
| **A. 用 SJTUG/USTC** | 0 | ★★★★★（同城/同网） | ★★★★（命中缓存快，未命中 302 回源） | 无 |
| **B. VPS nginx 缓存反代** | 已有 VPS | ★★★★（取决于你到 VPS） | ★★★ | 低 |
| **C. Cloudflare Worker** | 0，复用现有 Worker | ★★★（CF 边缘 → Fastly） | ★★★ | 无 |
| D. 自建全量镜像 | 数 TB 存储 | ★★★★★ | ★★★★★ | 高 |
| E. 只加速元数据（对象 302 回源） | 同上 B/C | ★★★★ | ★★（仍走原站） | 低 |

**给你的建议**：既然 AUR 的 Worker 已经跑通，Flathub 可以先试 **A（SJTUG）**，一条命令、立刻见效；
要自控/多设备共享，就按 **B** 在 VPS 上加一段 nginx（或按 **C** 在 Worker 上加一条路由），配置都在附件里。

---

## 4. 方案 B：VPS nginx 缓存反代（推荐自建）

完整配置：`nginx/flathub-cache.conf`。核心是**按路径分级 TTL**：

```nginx
# 不可变：内容寻址的对象 / 静态 delta / 子 summary
location ~ ^/repo/(objects|deltas|delta-indexes|summaries)/ {
    proxy_pass https://dl.flathub.org;
    proxy_cache flathub;
    proxy_cache_valid 200 302 90d;
    proxy_ignore_headers Cache-Control Expires Set-Cookie;
    proxy_cache_use_stale error timeout updating http_500 http_502 http_503 http_504;
    proxy_cache_lock on;
}

# 可变：索引，短 TTL
location = /repo/summary.idx {
    proxy_pass https://dl.flathub.org;
    proxy_cache flathub;
    proxy_cache_valid 200 5m;
    proxy_ignore_headers Cache-Control Expires;
}
```

要点：

- **`proxy_ignore_headers Cache-Control Expires`**：Flathub 给 `summary.idx` 的是 `max-age=3600`，
  不 ignore 的话你的 5 分钟 TTL 不生效，会最多 stale 1 小时。
- **`proxy_cache_lock on`**：并发请求同一个文件只回源一次。
- **`proxy_buffering on`**（默认）：大对象要落盘缓存，注意 `proxy_temp_path` 所在分区空间。
- 大对象缓存受 `proxy_max_temp_file_size` 影响，默认 1 GB，够用。
- 记得先建目录：`sudo mkdir -p /var/cache/nginx/flathub /var/cache/nginx/flathub_tmp`，属主给 nginx。
- **不要**给 `/repo/summary` 单独缓存（和 `summary.sig` 会配对失败），见 §5。

**省带宽变体**：如果 VPS 流量有限，只缓存元数据、对象直接 302 回源：

```nginx
location ~ ^/repo/(objects|deltas|delta-indexes)/ {
    return 302 https://dl.flathub.org$request_uri;
}
```

---

## 5. 方案 C：复用现有 Cloudflare Worker（**已作废**）

> 作废原因：Cloudflare 的出口网段被 Flathub 上游（Fastly/Varnish）整体拒绝，Worker 拿到的是
> `403 Forbidden / Error 54113`，跟路径、UA、Header 都无关 —— 这不是绕过的问题，是网段被判死。
> 代码保留在 `cloudflare-worker/` 仅供对照，**部署入口已从本文移除**。
> 要走反代请直接用 §14 的 VPS 模式。

Worker 行为：

- 只接受 `GET/HEAD`（flatpak 全是 GET），POST 返回 405；
- 只放行 `/repo/` 下的路径，根路径和其它路径返回 `403 Not permitted`（避免被当成 dl.flathub.org 的克隆站）；
- 按路径决定 TTL：`objects/deltas/delta-indexes/summaries` = 90 天，
  `summary.idx/config` = 5 分钟，`appstream` = 1 小时，其余不缓存；
- **`summary` / `summary.sig` 不缓存**（避免签名配对失败）；
- 带 `Range` 的请求直接透传、不缓存；
- 用 `cache.put(response.clone())` 流式入缓存，不把 10 MB 对象读进内存（Workers 128 MB 内存限制）；
- 响应体原样透传，不碰 `Content-Encoding`。

限制：CF 缓存单对象上限 512 MB（免费/Pro/Business），超过的不会缓存但仍会代理；
免费版 100,000 请求/天、子请求 50/次，对 flatpak 完全够用。

---

## 6. 验证与排错

```bash
BASE=https://flathub.example.com/repo

# 1) 元数据三件套
curl -sS -o /dev/null -w 'config      %{http_code} %{size_download}\n' "$BASE/config"
curl -sS -o /dev/null -w 'summary.idx %{http_code} %{size_download}\n' "$BASE/summary.idx"
curl -sS -o /dev/null -w 'appstream   %{http_code} %{size_download}\n' "$BASE/appstream/x86_64/appstream.xml.gz"

# 2) 看缓存是否命中（nginx: X-Cache-Status；worker: X-Flathub-Cache）
curl -sS -D- -o /dev/null "$BASE/summary.idx" | grep -iE 'x-cache-status|x-flathub-cache'

# 3) 端到端（最直观）
OSTREE_DEBUG_HTTP=1 flatpak update --appstream -v 2>&1 | tail -30
flatpak remote-ls --app flathub | head
```

切换后第一次 `flatpak update` 会重新下载 summary.idx 和 appstream，属正常现象。

常见问题：

| 现象 | 原因 |
|---|---|
| `GPG verification enabled, but no summary signatures found` | 反代把 `summaries/<sha>.idx.sig` 变成 404，或缓存了 `summary.idx` 却漏了签名 |
| `Invalid checksum for indexed summary` | 缓存层改写了内容（gzip/转码/截断），必须原样透传 |
| 更新迟迟看不到 | `summary.idx` 被长 TTL 缓存（Flathub CDN 自己才 1 小时；别学某些教程一刀切 300d） |
| `flatpak remote-ls` 报错但 `curl` 正常 | flatpak 的 UA/请求头被反代 WAF 拦了，检查 UA 透传 |
| 改了 URL 但下载还是走 `dl.flathub.org` | 镜像 302 回源（USTC/SJTUG 未命中时就是这样），属预期 |

---

## 7. appstream 专项：为什么缓存救不了它，以及三种真正有效的办法

先明确一点：现代 flatpak 的 appstream **不是**拉 `/repo/appstream/<arch>/appstream.xml.gz` 这个静态文件，
而是拉 OSTree 分支 `appstream2/<arch>`（`flatpak-dir.c:6105-6107`），落到 `/repo/objects/…` 和 `/repo/deltas/…`。
**所以上一节的缓存规则已经覆盖它了**，不需要额外配置。

但「覆盖」不等于「加速」。原因有三条：

1. **它是每天新生成的内容**：Flathub 更新 appstream 时 `appstream.xml.gz` 整体变化 → 新的 OSTree 对象 → 新的 URL。
   你的缓存里没有它，第一次请求必然 MISS。
2. **`--system` 安装连 static delta 都用不上**：`flatpak_dir_update_appstream()` 对系统安装会创建一个**临时子仓库**
   （`flatpak-dir.c:6177` → `flatpak_allocate_tmpdir("repo-")`），拉完 deploy 完就 `flatpak_rm_rf` 删掉（`flatpak-dir.c:6211`）。
   子仓库每次都是空的，没有「上一版 commit」，delta 无从谈起 → 每次都是完整 ~10 MB。
   （`--user` 安装直接拉进用户仓库，理论上可以吃 delta，但 gzip 内容差异大，收益有限。）
3. **TTL 是 24 小时**：`FLATPAK_APPSTREAM_TTL 86400`（`app/flatpak-builtins-utils.h:37`），
   一天最多触发一次；但每次触发就是一次 10 MB 的跨境传输，重复跑 `flatpak update` 不会重复下。

### 办法一：用共享镜像（最有效，零成本）

SJTUG / USTC 的缓存是**所有用户共用**的：当天的 appstream 对象只要有一个人拉过，后面的人就是缓存命中。
这是唯一「不需要你做任何事、又真能省流量」的方案。

### 办法二：自建缓存 + warmer（用你自己的反代）

单机自建缓存的命中率取决于「有没有人先拉过」。在自己的 VPS 上放一个 warmer，
每 N 小时通过**你自己的反代**强制拉一次 appstream，这样桌面端更新时就是 HIT：

```cron
0 * * * * /usr/local/bin/warm-appstream.sh https://flathub.example.com/repo >> /var/log/flathub-warmer.log 2>&1
```

脚本见 `scripts/warm-appstream.sh`。要点：

- `flatpak update --appstream <remote>` 走的是 ttl=0 分支（`app/flatpak-builtins-update.c:95-97`），会强制刷新；
- 上游没变化时只拉 ~10 KB 的 `summary.idx`，不会重复下 10 MB；
- 每天新增一个 10 MB 对象，90 天 TTL 下缓存会涨到几百 MB，用 `max_size` 控制即可。

### 办法三：干脆不更新 appstream（纯 CLI 用户）

`flatpak update` 会跳过标了 `noenumerate` 的 remote（`app/flatpak-builtins-utils.c:688`）：

```bash
sudo flatpak remote-modify flathub --no-enumerate
# 取消： sudo flatpak remote-modify flathub --enumerate
```

代价：`flatpak search`、`flatpak remote-ls` 的未安装应用、GNOME Software / KDE Discover
都看不到 Flathub 的未安装应用；**已装应用的更新不受影响**。
安装时建议显式指定 remote（`flatpak install flathub <ref>`），先小范围试一下再长期用。

### 顺带一提

- 多台机器共用同一个反代缓存时，第二台开始就基本不用再跨境下 appstream。
- `flatpak update` 一天最多更新一次 appstream（TTL 24h），所以一天跑多次 update 不会成倍消耗流量。

---

## 8. 用 KDE Discover 的话，还有三个额外问题

### 8.1 Discover 不走 CLI 的 24h TTL

`flatpak update` 的 appstream 有 24 小时 TTL（`app/flatpak-builtins-utils.c:679`），
但 **Discover 用的是 libflatpak**：`flatpak_installation_update_appstream_full_sync()`
直接调用 `flatpak_dir_update_appstream()`，**没有 TTL**（`common/flatpak-installation.c:2631-2656`）。
也就是说 Discover 每次决定刷新时，只要远端 appstream commit 变了，就会重新拉一次完整对象。

### 8.2 系统安装每次都从空的临时仓库拉

Discover 以普通用户身份 + system helper 工作，走的是 `flatpak_dir_update_appstream()` 里
「创建临时子仓库 → 拉取 → deploy → 删除」那条路（`flatpak-dir.c:6177`、`6211`）。
子仓库是空的，没有上一版 commit，**用不上 static delta** → 每次都是完整 ~10 MB。

### 8.3 图标和截图是写死在 appstream 里的绝对 URL，镜像管不着

Flathub 的 appstream 元数据里，图标/截图是类似这样的绝对地址：

```
https://dl.flathub.org/media/org/kde/krita/1348962dcc0842250c4ce6876acc36cc/icons/128x128/org.kde.krita.png
https://dl.flathub.org/media/org/kde/krita/1348962dcc0842250c4ce6876acc36cc/screenshots/image-1_1248x677@1.png
```

它们**不经过 flatpak remote**，所以任何「换 remote URL」的镜像/反代都覆盖不到。
Discover 的探索页、详情页会直接连 `dl.flathub.org/media/...` 拉这些图片（大量小请求 + 截图）。

### 对 Discover 用户的实际结论

| 流量 | 走哪 | 远端镜像能加速吗 |
|---|---|---|
| `summary.idx` / `/summaries/…`（~10 KB） | remote URL | ✅ |
| appstream 对象（~10 MB/次） | remote URL → 未命中时 **302 回 Flathub** | ❌ 除非缓存里已有 |
| 图标 / 截图（`/media/…`） | **直接 dl.flathub.org** | ❌ 完全不管 |

所以两个层面要分开治：

1. **appstream 对象**：用「自己不 302、由代理去源站拉」的反代（本仓库的 nginx / Worker），
   或者用带 warmer 的自建缓存；CN 镜像的 302 模型对这个对象无效。
2. **`/media/` 图标截图 + 镜像的 302 回源**：在客户端给 `dl.flathub.org` 加一条**正向代理规则**
   （Clash / sing-box：`DOMAIN-SUFFIX,flathub.org,DIRECT-PROXY`）。
   这一条同时解决「USTC 302 之后直连太慢」和「Discover 拉图慢」两个问题，不需要改 flatpak 配置。

两者可以叠加：remote 指向自建反代（保证 appstream 走 VPS），客户端代理只管 `dl.flathub.org` 的 media。

---

## 9. 几个坑

1. **`summary` 与 `summary.sig` 是成对的**。分别缓存会导致「签名和内容不匹配」。
   现代客户端走 `summary.idx` + 内容寻址签名，根本不需要这对文件；所以最稳的做法是**不缓存它们**。
2. **`summary.idx` 是可变文件**。Flathub 自己给它 `max-age=3600`，你设 5 分钟也合理；别设成 90 天。
3. **`flatpak remote-modify --url` 改的是整个 remote**，对象下载也走新地址。
   如果 VPS 流量有限，用 §4 的 302 变体让对象回源。
4. **镜像必须原样透传字节**。`X-Cache` / gzip / 内容改写都会破坏 OSTree 校验和与 GPG 签名。
5. **`--system` 要 sudo，`--user` 不要**；两个安装是独立的，改错了地方不生效。
6. **旧 flatpak 才会下 12 MB summary**。如果你的机器 flatpak 很老，先升级，元数据体积会立刻小一个数量级。
7. **`appstream` 每天刷新**，这是日常「元数据」流量的真正大头，缓存/就近镜像对它的收益最大。

---

## 10. 文件清单

```
.
├── README.md                      # 本文
├── nginx/flathub-cache.conf       # nginx 缓存反代（分级 TTL + 可选 302 变体）
├── vps/
│   ├── flathub-proxy.conf         # ★ VPS 模式只需改这个：server_name + 证书 4 行
│   ├── deploy-flathub-cache.sh    # 一键装 nginx + certbot + 写站点配置
│   └── enable-object-offload.sh   # 给已在跑的站点补「objects 302 到国内镜像」
├── cloudflare-worker/             # （已作废：CF 网段被 Flathub 拉黑）
│   ├── src/index.ts               # TS 严格白名单 Worker（历史实现）
│   ├── wrangler.toml              # 部署配置（ORIGIN / PATH_PREFIX / CACHE / REWRITE_URLS）
│   ├── tsconfig.json
│   ├── worker.test.mjs            # 单测（node worker.test.mjs，直接跑 TS 源文件）
│   ├── flathub-worker.js          # 旧 JS 版，保留对照
│   └── package.json
└── scripts/
    ├── set-mirror.sh                     # 切换 flathub remote 到镜像/反代
    ├── lock-mirror.sh                    # 设 url + 写 url-is-set=true 锁住 remote（对抗 xa.redirect-url）
    ├── warm-appstream.sh                 # 在 VPS 上预热 appstream 缓存（配 cron）
    └── smoke-test.sh                     # 端点自检
```

---

## 11. Cloudflare Worker：严格白名单版（TypeScript）（**已作废，见 §12.1**）

> 本章保留的是实现细节与踩坑记录（白名单设计、identity 编码、304 绕过、`url-is-set` 锁），
> 这些结论对 §14 的 VPS 版同样适用；但 Worker 本身因出口网段被拉黑已不可部署，部署链接已删除。

`cloudflare-worker/src/index.ts` 是历史实现。它只做一件事：把 **flatpak 真正会请求的路径**
按白名单转发到 `dl.flathub.org`，字节原样透传，其它一律拒绝。旧的 `flathub-worker.js` 保留对照。

### 11.1 白名单（就是全部规则）

| rule | 路径 | 方法 | 边缘缓存 | 备注 |
|---|---|---|---|---|
| `config` | `/repo/config` | GET, HEAD | 300 s | 会被改写 `redirect-url` |
| `flatpakrepo` | `/repo/flathub.flatpakrepo` | GET, HEAD | 3600 s | 会被改写 `Url=` |
| `summary` | `/repo/summary` | GET, HEAD | 600 s | 旧客户端；与 `.sig` 成对 |
| `summary.sig` | `/repo/summary.sig` | GET, HEAD | 600 s | |
| `summary.idx` | `/repo/summary.idx` | GET, HEAD | 600 s | 现代客户端入口，约 10 KB |
| `summary.idx.sig` | `/repo/summary.idx.sig` | GET, HEAD | 600 s | |
| `summaries` | `/repo/summaries/<hex>.gz`、`<old>-<new>.delta`、`<hex>.idx.sig` | GET, HEAD | 90 d immutable | 内容寻址 |
| `objects.batch` | `/repo/objects/batch` | **POST** | 不缓存 | 上游 404，ostree 自动回退逐对象 GET |
| `object` | `/repo/objects/<2hex>/<62hex>.{commit,commitmeta,dirtree,dirmeta,filez,file,sig}` | GET, HEAD | 90 d immutable | |
| `deltas` | `/repo/deltas/…` | GET, HEAD | 90 d immutable | 只限字符集与深度 |
| `delta-indexes` | `/repo/delta-indexes/…` | GET, HEAD | 90 d immutable | |
| `appstream` | `/repo/appstream2?/<arch>/appstream.xml[.gz]` | GET, HEAD | 3600 s | 每天变，实测 x86_64 11.3 MB |

白名单外（`/`、`/media/…`、`/api.github.com/…`、任意 `/repo/objects/zz/…`）→ **403**；
路径命中但方法不对 → **405 + Allow**；重复斜杠 / 反斜杠 / 控制字符 → **400**。
`/__health` 与 `/` 返回 JSON 自述（规则表 + 生效配置），方便 curl 验部署。

### 11.2 行为约定（这几条决定它能不能用）

1. **强制定向 `accept-encoding: identity`**，响应里剥掉 `content-encoding`：OSTree 校验和对字节敏感，
   任何压缩/解压来回都可能让客户端算出不同摘要。
2. **透传 `Range` / `If-Range` / `If-None-Match` / `If-Modified-Since`**；带 `Range` 的请求**不写缓存**
   （Worker 里拿到的是完整 200，做不了切片）。
3. **可变资源带条件头时绕过缓存回源**：否则客户端带 ETag 来，缓存里只有 200 全量，
   会白下载 11 MB 的 appstream。绕过之后上游的 304 直达客户端，代价只是一次空的边缘回源。
4. **只缓存 GET + 200**；HEAD / POST / 304 / 206 都不写。
5. 响应头 `x-flathub-rule`、`x-flathub-cache`（HIT/MISS）、`x-flathub-upstream`
   用于排查，不参与缓存键（键 = `<你的域名>/repo/...`，忽略 query）。

### 11.3 config / .flatpakrepo 的 URL 改写

`GET /repo/config` 里的 `[flatpak] redirect-url=https://dl.flathub.org/repo/` 会被换成
`https://<你的域名>/repo/`；`flathub.flatpakrepo` 的 `Url=` 同理（`RuntimeRepo=` 一并处理）。
改写后 `content-length` 重算。

> 实测（2026-11-28，VPS 版，域名以 `flathub.example.com` 代指）：`/repo/config` 返回
> `redirect-url=https://flathub.example.com/repo/`，`/repo/flathub.flatpakrepo` 返回
> `Url=https://flathub.example.com/repo/`；`appstream.xml.gz` HEAD 200 / 11 350 649 B；
> `summary.idx` HEAD 200 / 10 001 B / `etag "6b0aab6c-2711"`；`objects/batch` POST 404；`/media/…` 403。

### 11.4 `xa.redirect-url` 与 `url-is-set`（这里最容易误判）

Flathub 的 summary metadata 里带 `xa.redirect-url=https://dl.flathub.org/repo/`。
`flatpak_dir_update_remote_configuration_for_state()`（`common/flatpak-dir.c:15287` 的 supported_params 含它，
`:15342` 把它映射成 `url` 参数）看起来像"update 会把 remote url 改回上游"。
真正决定写不写的是下一层的 `*-is-set` 锁（`common/flatpak-dir.c:15387-15395`）：

```c
is_set_key = g_strconcat (key, "-is-set", NULL);      /* url -> url-is-set */
is_set = g_key_file_get_boolean (config, group, is_set_key, NULL);
if (!is_set) { ... 比较 current_val 与 new_val，不同才写 ... }
```

只要 remote config 里有 `url-is-set=true`，这段改写整段跳过。而 CLI 会自动写入它：

| 命令 | 写入的键 |
|---|---|
| `flatpak remote-modify <name> --url=<URL>` | `url` + `url-is-set=true`（`flatpak-builtins-remote-modify.c:127-136`） |
| `flatpak remote-modify <name> --no-follow-redirect` | `url-is-set=true`（`:278`） |
| `flatpak remote-modify <name> --follow-redirect` | `url-is-set=false`（`:272`） |
| `flatpak remote-add <name> <URL> --no-follow_redirect`（注意下划线） | `url-is-set=true`（`flatpak-builtins-remote-add.c:226-227`） |

实测（本机 NAS，2026-11-28）：`/var/lib/flatpak/repo/config` 里
`url=https://mirrors.cernet.edu.cn/flathub`、`url-is-set=true`，长期 `flatpak update` 从未被改回 `dl.flathub.org`。

结论：**用 `remote-modify --url=` 设过 url 的 remote 不会被 summary 改写**；
只有手工编辑 repo config、或复制来一份缺 `url-is-set` 的 config 时才会被覆盖。
Worker 侧不需要、也改不动 summary 里那个字段（GVariant 序列化体，非等长替换会破 offset 表且签名失配）。

```bash
# 一条命令搞定：设 url + 上锁（脚本见 scripts/lock-mirror.sh）
flatpak remote-modify --url=https://flathub.example.com/repo/ flathub
sudo flatpak remote-modify --system --url=https://flathub.example.com/repo/ flathub

# 校验：两行都要在
grep -A12 'remote "flathub"' /var/lib/flatpak/repo/config | grep -E '^(url|url-is-set)='
# url=https://flathub.example.com/repo/
# url-is-set=true
```

### 11.5 本地自检（不再有部署步骤）

CF 版已停用，部署命令与线上域名自检一并删除；代码本身仍可本地跑单测：

```bash
cd cloudflare-worker
npm i -D                       # wrangler + typescript + @cloudflare/workers-types
node worker.test.mjs           # 13 组断言（含 objects 302），全部用假 fetch/caches 跑
npx wrangler dev               # 本地起服务，不上传；出口仍受 CF 网段限制
```

`wrangler.toml` 的四个变量：`ORIGIN`（默认 `https://dl.flathub.org`）、
`PATH_PREFIX`（如 `/flathub`，默认空）、`CACHE=0` 关缓存、`REWRITE_URLS=0` 关改写；
`PUBLIC_ORIGIN` 可显式指定对外域名（默认取请求 origin）。


---

## 12. 部署位置的选择：Cloudflare Worker 还是自建 VPS

### 12.1 实测结论：Cloudflare 出口会被 Fastly 边缘拒绝

部署到 Cloudflare 之后，所有上游请求返回：

```
403 Forbidden
Error 54113
Details: cache-rtm-ehrd2290044-RTM 1795869678 3896200175
Varnish cache server
```

响应头里 Worker 自己的 `x-flathub-rule` / `x-flathub-upstream` 都在，说明 **Worker 正常、白名单正常，是上游把它拒了**。
`54113` 是 Fastly 自家 ASN，Fastly 文档写明只有 *routing errors* 阶段才引用它 —— 这个阶段在服务 VCL 之前，
请求根本没进入 Flathub。同一台家用机器直连 `https://dl.flathub.org/repo/config` 是 `200`。

差别只有来源网络：Cloudflare 机房段 → 403。

### 12.2 三条路，按落地成本排序

| 方案 | 做法 | 代价 |
|---|---|---|
| A. 自建 VPS 直连 | `vps/deploy-flathub-cache.sh`，nginx `proxy_cache` + certbot，域名灰云直连 | 一台 VPS；取源走 VPS 出口，**前提是 VPS 能直连 Fastly** |
| B. Worker + hop | Worker 保留边缘缓存，`ORIGIN` 指向一台自建 hop（`docs/hop-nginx.conf`） | 仍然多一台机器，且 hop 不能挂在被 WAF 拦的域名下 |
| C. 换上游 | 找非 Fastly 的全量 Flathub 镜像 | 目前没有（CERNET/USTC/SJTU 都不全） |

### 12.3 VPS 方案（推荐）

```bash
# 在 VPS 上，DNS 已把 flathub-vps.example.com 指到这台机器（Cloudflare 请设灰云）
sudo ./vps/deploy-flathub-cache.sh flathub-vps.example.com admin@example.com
```

脚本会先预检 `https://dl.flathub.org/repo/config` 是不是 `200` —— 出口被拦就当场退出，
不浪费时间配 nginx。然后装 nginx + certbot、写分级缓存的 server 块、申请证书、自检，最后打印客户端命令。

本机实测（2026-11-28，脚本生成的配置原样跑起来）：

```
/repo/config       first 200 1.45s → second 200 0.0003s（X-Cache-Status: HIT）
/repo/summary.idx  200 10001B
/etc/passwd        404（默认拒绝，不当开放代理）
```

客户端：

```bash
flatpak remote-modify --url=https://flathub-vps.example.com/repo/ flathub
sudo flatpak remote-modify --system --url=https://flathub-vps.example.com/repo/ flathub
```

`remote-modify --url=` 会同时写 `url-is-set=true`（§11.4），此后 summary 里的
`xa.redirect-url` 不会把地址改回 `dl.flathub.org`。用 `remote-add --from` 添加的 remote 没有这个键，
会被改回去 —— 这一点在本地实测里复现过。

### 12.4 线上踩到的缓存陷阱：Fastly 给的 `Expires` 在过去

线上部署（客户端 → Cloudflare 橙云 → VPS nginx → dl.flathub.org）实测，同一 URL 连打 3 次：

| 路径 | x-cache-status | 上游头 |
|---|---|---|
| `/repo/config` | MISS ×3 | `cache-control: max-age=3600, public` + `expires: Wed, 11 Nov 2026 03:50:12 GMT`（当天是 2026-11-28）|
| `/repo/flathub.flatpakrepo` | MISS ×3 | 同上，`expires: Mon, 24 Aug 2026 22:37:13 GMT` |
| `/repo/summary` | HIT | 不带 `expires` |
| `/repo/summary.idx` | HIT | 不带 `expires` |
| `/repo/summary.sig` | HIT | 不带 `expires` |

规律很干净：**上游带了过去的 `Expires` 的两个路径永远 MISS，不带的永远 HIT**。
`Cache-Control: max-age=3600` 看着完全正常，但 nginx 只要看到 `Expires` 已经在过去，就判定响应立即失效，
`proxy_cache_valid 200 5m` 也压不住 —— 于是每次请求都回源。

修法：给 appstream 与可变索引这两个 location 也补上 `proxy_ignore_headers Cache-Control Expires;`
（不可变 location 本来就是忽略的），TTL 完全交给 `proxy_cache_valid` 决定。
仓库里的 `vps/flathub-proxy.conf`（第 89、107 行）与 `vps/deploy-flathub-cache.sh`（第 73、87 行）已改；
已经部署的机器补一行即可：

```bash
sudo sed -i '/proxy_cache_valid 200 \(1h\|5m\);/a\        proxy_ignore_headers Cache-Control Expires;' /etc/nginx/conf.d/flathub-cache.conf
sudo nginx -t && sudo systemctl reload nginx
```

补完再验：`for i in 1 2 3; do curl -sI https://你的域名/repo/config | grep -i x-cache-status; done` 应当第二次起变 HIT。

### 12.5 线上验收数据（2026-11-28，flathub.example.com）

- `/repo/config` → 200，362 B。正文里 `redirect-url=https://dl.flathub.org/repo/` **仍未被改写**（nginx 版改不了文件内容），
  所以客户端必须用 `remote-modify --url=` 上锁，靠 `url-is-set=true` 顶住。
- `/repo/summary` → 200，12 908 529 B / 7.7 s ≈ **1.67 MB/s**；同一时刻本机直连 dl.flathub.org 取同一个文件约 25 KB/s。
- 独立 user dir 端到端：`remote-add --from .../repo/flathub.flatpakrepo mirrortest` 之后 `remote-list` 显示
  url = `https://dl.flathub.org/repo/`（就是 §12.3 说的那个坑），`remote-modify --url=https://镜像/repo/` 之后锁成镜像，
  `remote-ls` 正常列出 **3566** 个应用 —— 说明 summary、子 summary（summaries/<sha>.gz）、appstream、objects 全链路通。
- 系统级 `flatpak update`：Compat.i386 25.08/26.08 等 runtime 合计约 350 MB，约 11 分钟拉完并部署，
  期间 `/proc/<pid>/io` 的 `write_bytes` 稳定增长（瓶颈是每个对象的往返延迟，不是带宽）。

## 13. 只让元数据走反代、主力对象走国内镜像（2026-11-29 实测可行）

用户要的是「appstream 之类走反代、主力包走国内源」。先把约束摆清：

- flatpak **一个 remote 只有一个 `url`**，没有「元数据一个地址、对象另一个地址」的配置项（1.16.6 源码里 grep `contenturl` 是 0 命中）。
- mihomo 是 L4：`sniffer` 只能拿 SNI/Host，HTTPS 的 path 在 TLS 里，规则引擎看不到，**不可能按路径分流**。
- 所以分流点只能落在**反代自己身上**：对 `/repo/objects/*` 回 302，让 ostree/libcurl 自己跟到国内镜像；元数据仍由反代缓存。客户端零改动，`url-is-set=true` 也不用动。

### 13.1 国内镜像到底有什么（逐路径实测）

| 路径 | USTC | SJTU（mirror-intel） | 备注 |
|---|---|---|---|
| `/flathub/config` | **200**（362 B） | 301 → S3 | |
| `/flathub/summary` | 404 | 301 | 都拿不到整体 summary |
| `/flathub/summary.sig` | 404 | — | |
| `/flathub/summary.idx` | **200**（10 001 B） | 301 | |
| `/flathub/objects/…commit` | **200** | **200** | 含**当天**新装的 commit（GNOME Platform 51） |
| `/flathub/objects/…filez`（93 MB） | **200**，size 与上游一致 | **200** | 内容寻址，sha 相等即字节一致 |
| `/flathub/appstream/x86_64/appstream.xml.gz` | 404 | 301 | 所以 appstream 只能留在反代 |
| `/flathub/flathub.flatpakrepo` | 404 | — | |
| `/flathub/deltas/` | 403（目录存在、禁列表） | 404 | 具体 delta 文件未验证 |

TUNA / BFSU / NJU / ZJU / aliyun / iscas / huaweicloud 全部 404（huaweicloud 是假 200 的 HTML 门户）。

**结论：USTC 同步了 objects（而且很新），但没有 summary / appstream，所以只能把 `objects` 挑出去，其余留在自己这边。** 这正好对上想去的方向：占 99% 字节的对象走国内，几 MB 的元数据走反代。

（顺带记个测试坑：本地 repo 里对象是 `.file`（拉取时解压过），上游是 `.filez`，**扩展名不同、sha 相同**。拿本地 `.file` 名字请求上游必然 404，换 `.filez` 才对。）

### 13.2 速度：同一个对象、四种来源

2026-11-29，本机公网，同一 sha：

| 来源 | 字节 | 耗时 | 速度 |
|---|---|---|---|
| **USTC** | 93 131 727 | 5.62 s | **16.6 MB/s** |
| **USTC** | 87 627 209 | 5.20 s | **16.8 MB/s** |
| SJTU | 93 131 727 | 6.78 s | 13.7 MB/s |
| 自建反代（CF → VPS → Fastly） | 93 131 727 | 19.8 s | 4.7 MB/s |
| 直连 dl.flathub.org | summary 12.9 MB | — | ≈25 KB/s |

对象走 USTC ≈ 现在反代的 **3.5 倍**、直连的 **600 倍**，而且完全不占 VPS 带宽、不占 CF 配额。

### 13.3 怎么开

nginx（`vps/flathub-proxy.conf` 与 `vps/deploy-flathub-cache.sh` 已内置）：

```nginx
location ~ ^/repo/objects/ {
    rewrite ^/repo/(objects/.+)$ https://mirrors.ustc.edu.cn/flathub/$1 redirect;
}
```

必须写在不可变内容那个 location **之前** —— nginx 的正则 location 按书写顺序匹配。

Cloudflare Worker 版：`[vars]` 加 `OBJ_MIRROR = "https://mirrors.ustc.edu.cn/flathub"`，Worker 对 GET/HEAD 的 `/repo/objects/*` 回 302（自动剥掉 `/repo`，`objects/batch` 的 POST 不重定向）。`node worker.test.mjs` 已覆盖这条断言。

验证：

```bash
curl -sI https://你的域名/repo/objects/a9/389de767d3a789d9705aa42625e09e49968feb55f1b4b2adb5768474ae4e62.commit | grep -iE '^(HTTP|location)'
# 期望 302 + location: https://mirrors.ustc.edu.cn/flathub/objects/a9/...
```

### 13.4 风险与回退

- **302 之后 404 是硬失败**：ostree 不会换源重试。USTC 若滞后于 Flathub 的新 commit，会有窗口期。
- 不放心就用「先代理、404 回源」（`vps/flathub-proxy.conf` 里有完整注释片段）：`proxy_pass https://mirrors.ustc.edu.cn;` + `proxy_intercept_errors on; error_page 404 403 = @flathub_origin;`。代价是字节要过 VPS，**只有 VPS 在国内时**才划算。
- **deltas 别顺手一起分流**：`/flathub/deltas/` 只证明目录存在（403 禁列表），单个 delta 文件没验过。要分就先拿真实 delta 名测一遍。

### 13.5 mihomo 侧还能做的两件小事（可选）

302 之后是**客户端直连 USTC**，所以在 mihomo 里给它一条直连规则，别让流量又绕回代理：

```yaml
rules:
  - DOMAIN-SUFFIX,mirrors.ustc.edu.cn,DIRECT
  - DOMAIN-SUFFIX,flathub.example.com,你的VPS节点   # 元数据走代理或直连都行
```

USTC 是 v4/v6 双栈，教育网出口走 v6 往往更快；v4 抖动时用 `nameserver-policy` 让 `mirrors.ustc.edu.cn` 优先 AAAA，或在直连策略里开 `ipv6: true`。

---

## 14. VPS 模式（唯一推荐）

CF Worker 已经不可用（网段被上游判死，见开头警告与 §12.1），所以落地形态只剩一种：**一台能直连 Flathub/Fastly 的 VPS + nginx 缓存反代**。
整个部署只需要动两个东西：**站点名** 和 **TLS 证书**，其余配置（缓存分级、Expires 陷阱规避、objects 302 分流）都已经写好。

### 14.1 三步上线

**① 解析**：给 VPS 加一条 A/AAAA。如果域名托管在 Cloudflare，**必须设成灰云（DNS only）** —— 橙云会把请求拉回 CF 海外边缘，既慢又会撞上「CF 网段被拒」那堵墙（§12.1）。

**② 证书**：

```bash
# 80 端口空闲时用 nginx 插件；已经被占用就用 --standalone
sudo certbot certonly --nginx -d flathub.example.com
# 产物：/etc/letsencrypt/live/flathub.example.com/{fullchain,privkey}.pem
```

**③ 站点**：

```bash
sudo cp vps/flathub-proxy.conf /etc/nginx/conf.d/flathub-cache.conf
sudo vi /etc/nginx/conf.d/flathub-cache.conf
#   只改 4 处，文件头都标了 [改我]：
#     listen 8443 ssl;  /  listen [::]:8443 ssl;      → 443（或你自己的端口）
#     server_name flathub.example.com;                 → 你的域名
#     ssl_certificate     /etc/letsencrypt/live/<你的域名>/fullchain.pem;
#     ssl_certificate_key /etc/letsencrypt/live/<你的域名>/privkey.pem;

sudo mkdir -p /var/cache/nginx/flathub
sudo chown -R www-data:www-data /var/cache/nginx/flathub   # RHEL 系是 nginx:nginx
sudo nginx -t && sudo systemctl reload nginx
```

配置里已经包含的东西，别自己再发明一遍：

| 段 | 作用 | 为什么必须有 |
| --- | --- | --- |
| `proxy_cache_path … keys_zone=flathub:100m` | 50 GB / 30 天落盘缓存 | 元数据与对象都在这儿，冷启动只疼一次 |
| `^/repo/(objects\|deltas\|delta-indexes\|summaries)/` | 90 天不可变缓存 | commit 内容按哈希寻址，永不失效 |
| `location ~ ^/repo/objects/` | 302 到 USTC | 把大对象字节甩给教育网镜像（§13） |
| `appstream2?/…/appstream.xml.gz` | 1 小时 + revalidate | 11 MB 的包列表，不缓存就是每次 update 都重下 |
| `config` / `flathub.flatpakrepo` / `summary*` | 5 分钟 | 短 TTL，但要挡住 11 MB summary 的重复拉取 |
| `proxy_ignore_headers Cache-Control Expires` | 无视上游过期头 | **少了这行会永远 MISS**（§12.4：Fastly 给的 `Expires` 在过去） |
| `location / { return 404; }` | 兜底 | 别让它变成开放代理 |

### 14.2 客户端接线

```bash
sudo flatpak remote-modify --system --url=https://flathub.example.com/repo/ flathub
flatpak remotes
# flathub  https://flathub.example.com/repo/  system

# 关键：确认上了锁，否则 summary 里的 xa.redirect-url 会把它改回 dl.flathub.org（§11.4）
grep -A12 'remote "flathub"' /var/lib/flatpak/repo/config | grep -E '^(url|url-is-set)='
# url=https://flathub.example.com/repo/
# url-is-set=true

# 或者用现成脚本（自动设 url + 上锁 + 复核）
FLATHUB_MIRROR=https://flathub.example.com/repo FLATHUB_SCOPE=--system sudo -E ./scripts/lock-mirror.sh
```

### 14.3 自检（五条命令）

```bash
BASE=https://flathub.example.com/repo

# 1) 通不通：期望 200 + 362 B 左右
curl -sS -o /dev/null -w 'config %{http_code} %{size_download}B %{time_total}s\n' "$BASE/config"
# 2) 缓存生效：连打三次，第三/四次应出现 X-Cache-Status: HIT
for i in 1 2 3; do curl -sI "$BASE/config" | grep -i x-cache-status; done
# 3) 域名改写是否正确（用 VPS 版就要看到你自己的域名）
curl -s "$BASE/config" | grep -i redirect-url
# 4) 大对象分流：期望 302 + location 指向 mirrors.ustc.edu.cn
curl -sI "$BASE/objects/6c/f7dc46c294d629ee94b8a65581d72057a65ac6739219d1cf3f35d826d63636.commit" \
  | grep -iE '^(HTTP|location)'
# 5) 拦截生效：白名单外必须 404
curl -sI https://flathub.example.com/media/foo.png | head -1
```

### 14.4 加速上线的旁路

- **短 TTL 预热**：`scripts/warm-appstream.sh` 可以把 summary / summary.idx / appstream 先拉一遍，避免第一次 `flatpak update` 卡在 11 MB 上。
- **暂时没有公共证书**：先用 `openssl req -x509` 自签 + `/etc/hosts` 指到 VPS，客户端 `flatpak remote-modify` 前用 `curl --resolve` 验证链路，拿到正式证书后把 hosts 删掉即可（flatpak 本身会做 TLS 校验）。
- **只想先让元数据走反代、对象继续走 USTC**：§13 的 objects 302 段默认开着；若 USTC 缺对象（404），把第 74–94 行那段「先代理、404 回源」注释打开即可兜底。

### 14.5 回退

```bash
sudo flatpak remote-modify --system --url=https://dl.flathub.org/repo/ flathub
flatpak update --system -y --noninteractive   # 回到官方源，缓存不冲突
```

VPS 侧删掉一行即可：`sudo rm /etc/nginx/conf.d/flathub-cache.conf && sudo nginx -t && sudo systemctl reload nginx`（缓存目录 `/var/cache/nginx/flathub` 可留可删）。



