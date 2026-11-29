/**
 * flathub-mirror — dl.flathub.org 的严格白名单反代（Cloudflare Worker, TypeScript）
 *
 * 设计目标
 *  - 只放行 flatpak 客户端真正会请求的路径，其它一律 403（不做通用代理）。
 *  - 原样透传字节：不改 content-encoding、不动 body、不改 ETag/Range 语义。
 *  - 分层缓存：内容寻址（不可变）长缓存；summary/config/appstream（可变）短缓存。
 *  - 只改一处文本：/repo/config 与 /repo/flathub.flatpakrepo 里的 URL，
 *    把它们指回本 Worker，使 flatpak update 后续请求留在反代上。
 *
 * 环境变量（wrangler.toml [vars]）
 *  ORIGIN        上游源站，默认 https://dl.flathub.org
 *  PATH_PREFIX   挂载前缀，如 "/flathub"；默认空（域名根直接是 /repo/...）
 *  CACHE         "0" 关闭边缘缓存，默认开
 *  REWRITE_URLS  "0" 关闭 config/flatpakrepo 的 URL 改写，默认开
 *  PUBLIC_ORIGIN 显式指定对外域名，默认取请求的 origin
 *  OBJ_MIRROR    形如 https://mirrors.ustc.edu.cn/flathub：设了就把 /repo/objects/* 直接 302
 *                到国内镜像（实测 16.6 MB/s vs 本反代 4.7 MB/s），字节不经过 Worker。
 *                只对 objects 生效，因为国内镜像缺 summary / appstream。
 */

export interface Env {
  ORIGIN?: string;
  OBJ_MIRROR?: string;
  PATH_PREFIX?: string;
  CACHE?: string;
  REWRITE_URLS?: string;
  PUBLIC_ORIGIN?: string;
}

const DAY = 86400;
const HOP_HEADERS = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "set-cookie", "vary",
  "cf-ray", "cf-cache-status", "alt-svc", "server", "nel", "report-to",
];

interface Rule {
  id: string;
  methods: string[];
  test: RegExp;
  /** 边缘缓存秒数，0 表示不写缓存 */
  ttl: number;
  /** 可变资源：带条件请求（If-None-Match/If-Modified-Since）时绕过缓存回源，保留 304 语义 */
  mutable: boolean;
  /** 需要改写文本内容里的 URL */
  rewrite?: "config" | "flatpakrepo";
}

/**
 * 白名单。前缀固定是 /repo/，因为 flatpak remote 的 url 就指向 .../repo。
 * 每条都是 flatpak update / install / remote-add 真会打的路径。
 */
const RULES: Rule[] = [
  // —— 仓库配置 ——
  { id: "config", methods: ["GET", "HEAD"], test: /^\/repo\/config$/, ttl: 300, mutable: true, rewrite: "config" },
  { id: "flatpakrepo", methods: ["GET", "HEAD"], test: /^\/repo\/flathub\.flatpakrepo$/, ttl: 3600, mutable: true, rewrite: "flatpakrepo" },

  // —— 旧式整体 summary（仅旧客户端；与 .sig 成对，短 TTL）——
  { id: "summary", methods: ["GET", "HEAD"], test: /^\/repo\/summary$/, ttl: 600, mutable: true },
  { id: "summary.sig", methods: ["GET", "HEAD"], test: /^\/repo\/summary\.sig$/, ttl: 600, mutable: true },

  // —— 现代客户端：summary.idx + 内容寻址的子 summary ——
  { id: "summary.idx", methods: ["GET", "HEAD"], test: /^\/repo\/summary\.idx$/, ttl: 600, mutable: true },
  { id: "summary.idx.sig", methods: ["GET", "HEAD"], test: /^\/repo\/summary\.idx\.sig$/, ttl: 600, mutable: true },
  {
    id: "summaries",
    methods: ["GET", "HEAD"],
    // <sha256>.gz | <old>-<new>.delta | <sha256>.idx.sig（内容寻址，永久有效）
    test: /^\/repo\/summaries\/[0-9a-f]{8,64}(?:-[0-9a-f]{8,64})?\.(?:gz|delta|idx\.sig)$/,
    ttl: 90 * DAY,
    mutable: false,
  },

  // —— OSTree 对象 ——
  { id: "objects.batch", methods: ["POST"], test: /^\/repo\/objects\/batch$/, ttl: 0, mutable: false },
  {
    id: "object",
    methods: ["GET", "HEAD"],
    // objects/<2 位目录>/<62 位对象 id>.<类型>
    test: /^\/repo\/objects\/[0-9a-f]{2}\/[0-9a-f]{62}\.(?:commit|commitmeta|dirtree|dirmeta|filez|file|sig)$/,
    ttl: 90 * DAY,
    mutable: false,
  },

  // —— 静态 delta（内容寻址；路径形态随 ostree 版本略有差异，只限制字符集与深度）——
  { id: "deltas", methods: ["GET", "HEAD"], test: /^\/repo\/deltas\/[0-9a-z][0-9a-z.\/-]{1,180}$/, ttl: 90 * DAY, mutable: false },
  { id: "delta-indexes", methods: ["GET", "HEAD"], test: /^\/repo\/delta-indexes\/[0-9a-z][0-9a-z.\/-]{1,180}$/, ttl: 90 * DAY, mutable: false },

  // —— appstream（每天变；legacy 路径上游仍在服务）——
  {
    id: "appstream",
    methods: ["GET", "HEAD"],
    test: /^\/repo\/appstream2?\/[a-z0-9_-]{1,32}\/(?:appstream\.xml(?:\.gz)?)$/,
    ttl: 3600,
    mutable: true,
  },
];

const ORIGIN_DEFAULT = "https://dl.flathub.org";

function text(status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

function normPrefix(p?: string): string {
  if (!p) return "";
  let s = p.trim();
  if (!s || s === "/") return "";
  if (!s.startsWith("/")) s = "/" + s;
  return s.replace(/\/+$/, "").replace(/\/{2,}/g, "/");
}

function cacheControl(ttl: number): string {
  if (ttl <= 0) return "no-store";
  return ttl >= DAY ? "public, max-age=" + ttl + ", immutable" : "public, max-age=" + ttl;
}

/** /repo/config 里的 redirect-url=... 会被 flatpak 用来自动改写 remote url */
function rewriteConfig(body: string, base: string): string {
  const line = "redirect-url=" + base + "/repo/";
  if (/^redirect-url\s*=.*$/m.test(body)) return body.replace(/^redirect-url\s*=.*$/m, line);
  if (/^\[flatpak\]\s*$/m.test(body)) return body.replace(/^\[flatpak\]\s*$/m, "[flatpak]\n" + line);
  return body.replace(/\s*$/, "") + "\n[flatpak]\n" + line + "\n";
}

/** flathub.flatpakrepo 里的 Url= / RuntimeRepo= */
function rewriteFlatpakrepo(body: string, base: string): string {
  return body
    .replace(/^Url\s*=.*$/m, "Url=" + base + "/repo/")
    .replace(/^RuntimeRepo\s*=.*$/m, "RuntimeRepo=" + base + "/repo/flathub.flatpakrepo");
}

export default {
  async fetch(request: Request, env: Env = {}, ctx?: any): Promise<Response> {
    const url = new URL(request.url);
    const prefix = normPrefix(env.PATH_PREFIX);
    const publicOrigin = (env.PUBLIC_ORIGIN || url.origin).replace(/\/+$/, "");
    const base = publicOrigin + prefix;
    const origin = (env.ORIGIN || ORIGIN_DEFAULT).replace(/\/+$/, "");
    const method = request.method.toUpperCase();

    // 健康检查 / 首页
    if (url.pathname === "/" || url.pathname === "/__health") {
      const payload = {
        service: "flathub-mirror",
        origin: origin,
        path_prefix: prefix || "/",
        public_base: base,
        cache: env.CACHE !== "0",
        rewrite_urls: env.REWRITE_URLS !== "0",
        obj_mirror: (env.OBJ_MIRROR || "").replace(/\/+$/, "") || null,
        rules: RULES.map((r) => ({ id: r.id, methods: r.methods, ttl: r.ttl, mutable: r.mutable })),
        usage: base + "/repo",
      };
      return new Response(JSON.stringify(payload, null, 2), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // 剥离挂载前缀
    let path = url.pathname;
    if (prefix) {
      if (path === prefix) path = "/";
      else if (path.startsWith(prefix + "/")) path = path.slice(prefix.length);
      else return text(404, "not found: expected prefix " + prefix + "\n");
    }

    // 路径卫生：长度、重复斜杠、点段、编码点段、控制字符、反斜杠
    if (path.length > 256) return text(400, "bad request: path too long\n");
    if (path.includes("//") || path.includes("..") || path.includes("\\") || /%2e/i.test(path)) {
      return text(400, "bad request: suspicious path\n");
    }
    if (/[\u0000-\u001f\u007f]/.test(path)) return text(400, "bad request: control chars\n");

    // 主力对象分流：/repo/objects/* 直接 302 到国内镜像，字节不经过 Worker。
    // 只分流 GET/HEAD（objects/batch 是 POST，必须留在本 Worker 处理）。
    const objMirror = (env.OBJ_MIRROR || "").replace(/\/+$/, "");
    if (objMirror && (method === "GET" || method === "HEAD") && /^\/repo\/objects\/(?!batch$)/.test(path)) {
      // OBJ_MIRROR 是镜像根（如 https://mirrors.ustc.edu.cn/flathub），文件在 <镜像根>/objects/...
      const tail = path.replace(/^\/repo/, "");
      return new Response(null, {
        status: 302,
        headers: {
          location: objMirror + tail + url.search,
          "cache-control": "public, max-age=300",
          "x-flathub-rule": "objects.redirect",
          "x-flathub-upstream": objMirror + tail + url.search,
        },
      });
    }

    // 方法 + 路径同时匹配
    const pathRules = RULES.filter((r) => r.test.test(path));
    const rule = pathRules.find((r) => r.methods.includes(method));
    if (!rule) {
      if (pathRules.length > 0) {
        const allow = [...new Set(pathRules.flatMap((r) => r.methods))].join(", ");
        return text(405, "method " + method + " not allowed for " + path + "\n", { allow: allow });
      }
      return text(403, "blocked: " + path + " is not in the flathub allowlist\n", { "x-flathub-rule": "none" });
    }

    const target = origin + path + url.search;
    const cacheOn = env.CACHE !== "0" && rule.ttl > 0 && method === "GET";
    const hasRange = request.headers.has("range");
    const conditional = request.headers.has("if-none-match") || request.headers.has("if-modified-since");
    const useCache = cacheOn && !hasRange && !(rule.mutable && conditional);
    const cacheKey = publicOrigin + path;
    const debug: Record<string, string> = { "x-flathub-rule": rule.id, "x-flathub-upstream": target };

    if (useCache) {
      const hit = await caches.default.match(new Request(cacheKey));
      if (hit) {
        const headers = new Headers(hit.headers);
        headers.set("x-flathub-cache", "HIT");
        for (const k of Object.keys(debug)) headers.set(k, debug[k]);
        return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers: headers });
      }
    }

    // 组装上游请求：只转发与缓存/校验相关的头，强制 identity 编码
    const upHeaders = new Headers();
    const forward = ["accept", "accept-language", "content-type", "range", "if-range", "if-none-match", "if-modified-since", "user-agent"];
    for (const name of forward) {
      const v = request.headers.get(name);
      if (v) upHeaders.set(name, v);
    }
    upHeaders.set("accept-encoding", "identity");

    const init: any = { method: method, headers: upHeaders, redirect: "follow" };
    if (method === "POST") init.body = request.body;

    let upstream: Response;
    try {
      upstream = await fetch(target, init);
    } catch (err: any) {
      const msg = err && err.message ? err.message : String(err);
      return text(502, "upstream error: " + msg + "\n", debug);
    }

    const outHeaders = new Headers();
    upstream.headers.forEach((v, k) => {
      if (HOP_HEADERS.includes(k)) return;
      if (k === "cache-control" || k === "content-length" || k === "content-encoding") return;
      outHeaders.set(k, v);
    });
    outHeaders.set("cache-control", cacheControl(rule.ttl));
    for (const k of Object.keys(debug)) outHeaders.set(k, debug[k]);
    const upstreamLen = upstream.headers.get("content-length");
    if (upstreamLen) outHeaders.set("content-length", upstreamLen);

    // —— 文本改写（config / flatpakrepo）——
    if (rule.rewrite && method === "GET" && upstream.status === 200 && env.REWRITE_URLS !== "0") {
      const body = await upstream.text();
      const rewritten = rule.rewrite === "config" ? rewriteConfig(body, base) : rewriteFlatpakrepo(body, base);
      outHeaders.delete("content-length");
      outHeaders.delete("content-encoding");
      outHeaders.set("x-flathub-rewrite", rule.rewrite);
      if (useCache) outHeaders.set("x-flathub-cache", "MISS");
      const rewrittenResponse = new Response(rewritten, { status: 200, headers: outHeaders });
      if (useCache) {
        const storedRewrite = rewrittenResponse.clone();
        const putRewrite = caches.default.put(new Request(cacheKey), storedRewrite).catch(() => {});
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(putRewrite);
      }
      return rewrittenResponse;
    }

    // —— 304：无 body ——
    if (upstream.status === 304) {
      return new Response(null, { status: 304, headers: outHeaders });
    }

    if (useCache) outHeaders.set("x-flathub-cache", "MISS");
    const response = new Response(method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });

    // 只缓存干净的 200
    if (useCache && upstream.status === 200) {
      const stored = response.clone();
      const put = caches.default.put(new Request(cacheKey), stored).catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(put);
    }

    return response;
  },
};
