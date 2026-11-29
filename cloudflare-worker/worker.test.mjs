// 本地冒烟测试：node worker.test.mjs （Node >= 22.6，直接跑 TS 源文件）
// 用假的 fetch / caches 验证：白名单、方法、缓存分层、Range/条件请求绕过、URL 改写、前缀模式。
import assert from "node:assert/strict";
import worker from "./src/index.ts";

const calls = [];
const puts = [];
const matches = [];
let cacheHit = null;

globalThis.caches = {
  default: {
    match: async (req) => { matches.push(req.url); return cacheHit; },
    put: async (req, resp) => {
      puts.push({ url: req.url, cacheControl: resp.headers.get("cache-control"), rule: resp.headers.get("x-flathub-rule") });
      return undefined;
    },
  },
};

const CONFIG_BODY = "[core]\nrepo_version=1\nmode=archive-z2\ncollection-id=org.flathub.Stable\nindexed-deltas=true\n\n[flatpak]\nredirect-url=https://dl.flathub.org/repo/\ntitle=Flathub\nsummary-arches=x86_64;i386\n";

globalThis.fetch = async (url, init) => {
  const h = new Headers(init && init.headers ? init.headers : undefined);
  calls.push({ url: String(url), method: init.method, headers: Object.fromEntries(h.entries()) });
  if (h.get("if-none-match")) return new Response(null, { status: 304, headers: { etag: '"x"' } });
  if (String(url).endsWith("/repo/config")) {
    return new Response(CONFIG_BODY, { status: 200, headers: { "content-type": "text/plain", "content-length": String(CONFIG_BODY.length) } });
  }
  return new Response("payload:" + String(url), { status: 200, headers: { "content-type": "application/octet-stream", etag: '"x"' } });
};

const pending = [];
const ctx = { waitUntil: (p) => { pending.push(Promise.resolve(p)); } };
const flush = async () => { await Promise.all(pending.splice(0)); };

const req = (path, method = "GET", headers = {}) =>
  new Request("https://flathub.example.com" + path, { method, headers });

const env = {};

// 1) config：改写 redirect-url 指回自己
let res = await worker.fetch(req("/repo/config"), env, ctx);
let body = await res.text();
assert.equal(calls.at(-1).url, "https://dl.flathub.org/repo/config");
assert.equal(calls.at(-1).headers["accept-encoding"], "identity");
assert.match(body, /^redirect-url=https:\/\/flathub\.example\.com\/repo\/$/m);
assert.equal(res.headers.get("cache-control"), "public, max-age=300");
assert.equal(res.headers.get("content-length"), null, "改写后不能保留上游 content-length");
assert.equal(res.headers.get("x-flathub-rule"), "config");
await flush();
assert.equal(puts.length, 1);

// 2) 不可变对象 + Range：绕过缓存
res = await worker.fetch(req("/repo/objects/ab/" + "c".repeat(62) + ".filez", "GET", { range: "bytes=0-99" }), env, ctx);
assert.equal(calls.at(-1).headers["range"], "bytes=0-99");
assert.equal(res.headers.get("cache-control").includes("immutable"), true);
await flush();
assert.equal(puts.length, 1, "Range 请求不应写缓存");

// 3) 子 summary（内容寻址）：长缓存
res = await worker.fetch(req("/repo/summaries/" + "d".repeat(64) + ".gz"), env, ctx);
assert.equal(res.headers.get("cache-control"), "public, max-age=" + 90 * 86400 + ", immutable");
await flush();
assert.equal(puts.length, 2);
assert.ok(puts[1].url.endsWith("/repo/summaries/" + "d".repeat(64) + ".gz"));

// 4) HEAD 不写缓存
res = await worker.fetch(req("/repo/summary.idx", "HEAD"), env, ctx);
assert.equal(res.status, 200);
await flush();
assert.equal(puts.length, 2, "HEAD 不应写缓存");

// 5) 可变资源 + 条件请求：绕过缓存回源，透传 304
const before = matches.length;
res = await worker.fetch(req("/repo/summary.idx", "GET", { "if-none-match": '"x"' }), env, ctx);
assert.equal(res.status, 304);
assert.equal(matches.length, before, "条件请求不应查缓存");
assert.equal(calls.at(-1).headers["if-none-match"], '"x"');

// 6) POST objects/batch 放行（上游 404 也原样透传，不缓存）
res = await worker.fetch(req("/repo/objects/batch", "POST", { "content-type": "application/x-ostree-request" }), env, ctx);
assert.equal(res.status, 200);
assert.equal(res.headers.get("cache-control"), "no-store");
await flush();
assert.equal(puts.length, 2);

// 7) 方法不允许 -> 405 + Allow
res = await worker.fetch(req("/repo/config", "POST"), env, ctx);
assert.equal(res.status, 405);
assert.equal(res.headers.get("allow"), "GET, HEAD");

// 8) 白名单外 -> 403
for (const p of ["/media/x.png", "/repo/", "/api.github.com/x", "/repo/objects/zz/" + "c".repeat(62) + ".filez", "/repo/summary.json"]) {
  const r = await worker.fetch(req(p), env, ctx);
  assert.equal(r.status, 403, "应被挡住: " + p);
}

// 9) 路径穿越：URL 解析阶段就已规范化（../ 与 %2e 都会被吃掉），落到白名单外 -> 403
for (const p of ["/repo/../etc/passwd", "/repo/%2e%2e/etc/passwd", "/repo/config/../../etc/passwd"]) {
  const r = await worker.fetch(req(p), env, ctx);
  assert.equal(r.status, 403, "规范化后应 403: " + p);
}
// 重复斜杠不会被规范化，由路径卫生拦掉 -> 400
res = await worker.fetch(req("/repo//config"), env, ctx);
assert.equal(res.status, 400);

// 10) 前缀模式
res = await worker.fetch(req("/flathub/repo/config"), { PATH_PREFIX: "/flathub" }, ctx);
body = await res.text();
assert.equal(calls.at(-1).url, "https://dl.flathub.org/repo/config");
assert.match(body, /^redirect-url=https:\/\/flathub\.example\.com\/flathub\/repo\/$/m);
await flush();

// 11) 前缀不匹配 -> 404
res = await worker.fetch(req("/repo/config"), { PATH_PREFIX: "/flathub" }, ctx);
assert.equal(res.status, 404);

// 12) OBJ_MIRROR：objects 直接 302 到国内镜像（剥掉 /repo），batch 与元数据不受影响
const envObj = { OBJ_MIRROR: "https://mirrors.ustc.edu.cn/flathub/" };
res = await worker.fetch(req("/repo/objects/ab/" + "c".repeat(62) + ".filez"), envObj, ctx);
assert.equal(res.status, 302);
assert.equal(
  res.headers.get("location"),
  "https://mirrors.ustc.edu.cn/flathub/objects/ab/" + "c".repeat(62) + ".filez",
  "OBJ_MIRROR 前缀要剥掉 /repo",
);
assert.equal(res.headers.get("x-flathub-rule"), "objects.redirect");
res = await worker.fetch(req("/repo/objects/batch", "POST"), envObj, ctx);
assert.equal(res.status, 200, "objects/batch 不能被重定向");
res = await worker.fetch(req("/repo/summary"), envObj, ctx);
assert.equal(res.headers.get("location"), null, "元数据不能被重定向");
await flush();

// 13) 缓存命中直接返回
cacheHit = new Response("cached", { status: 200, headers: { "cache-control": "public, max-age=90" } });
const nCalls = calls.length;
res = await worker.fetch(req("/repo/summaries/" + "e".repeat(64) + ".gz"), env, ctx);
assert.equal(res.headers.get("x-flathub-cache"), "HIT");
assert.equal(await res.text(), "cached");
assert.equal(calls.length, nCalls, "命中缓存不应回源");
cacheHit = null;

// 13) 健康检查
res = await worker.fetch(req("/__health"), env, ctx);
const health = JSON.parse(await res.text());
assert.equal(health.origin, "https://dl.flathub.org");
assert.ok(health.rules.length >= 10);

console.log("ALL OK —", puts.length, "cache puts,", calls.length, "upstream calls,", matches.length, "cache lookups");
