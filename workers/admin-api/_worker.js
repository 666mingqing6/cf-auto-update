/**
 * cf-admin-api —— 图形化管理界面的后端（单文件 Worker，零依赖）。
 *
 * 为什么必须有它：
 *   浏览器里不能放 GitHub PAT。纯静态页面若直连 GitHub API，令牌必然暴露给任何打开
 *   开发者工具的人。所以这里做一个极薄的代理层：密码与 PAT 只存在 Worker Secret 中，
 *   浏览器只拿到一枚 12 小时有效的 HMAC 会话令牌。
 *
 * 安全边界：
 *   1. 密码以常量时间比较（先各自 SHA-256 再逐字节 XOR 累加）；
 *   2. 会话令牌 = base64url(payload) + "." + HMAC-SHA256(payload)，服务端无状态校验；
 *   3. 文件路径白名单，禁止 .. 穿越，只能操作仓库内指定目录；
 *   4. 登录失败按 IP 限流（隔离实例内存，够挡住脚本爆破）；
 *   5. 不记录、不回显任何密钥内容，health 只返回"是否已配置"。
 *
 * 环境变量：
 *   REPO            owner/name（必填）
 *   BRANCH          默认 main
 *   ALLOWED_ORIGIN  逗号分隔的允许来源，默认 *（Bearer 鉴权，不依赖 Cookie）
 *   SESSION_TTL_HOURS  会话有效期，默认 12
 * 密钥：
 *   ADMIN_PASSWORD  管理员密码（必填）
 *   GITHUB_TOKEN    细粒度 PAT：Contents 读写 + Actions 读写 + Metadata 读（必填）
 *   SESSION_SECRET  可选；缺省时用 ADMIN_PASSWORD 派生
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const VERSION = "1.0.0";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const ALLOWED_PREFIXES = ["workers/", "pages/", "config/", "web/", ".state/"];
const MAX_FILE_BYTES = 20 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/* ------------------------------------------------------------------ 编码工具 */

function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 看起来像文本就按 UTF-8 解，否则视为二进制（用于决定回传 text 还是 base64） */
function looksLikeText(bytes) {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096));
  for (const byte of sample) if (byte === 0) return false;
  try {
    dec.decode(sample, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ 鉴权 */

function sessionSecret(env) {
  const secret = env.SESSION_SECRET || env.ADMIN_PASSWORD;
  if (!secret) throw new HttpError(503, "服务端未配置 ADMIN_PASSWORD，无法登录");
  return secret;
}

async function hmacSign(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return b64url(new Uint8Array(signature));
}

/** 常量时间字符串比较，避免通过响应时间差推测签名/密码 */
function timingSafeEqual(a, b) {
  const left = enc.encode(a);
  const right = enc.encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

async function passwordMatches(input, expected) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(input)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return timingSafeEqual(toHex(new Uint8Array(ha)), toHex(new Uint8Array(hb)));
}

async function issueToken(env) {
  const ttlHours = Number(env.SESSION_TTL_HOURS ?? 12) || 12;
  const payload = JSON.stringify({ sub: "admin", iat: Date.now(), exp: Date.now() + ttlHours * 3600_000 });
  const body = b64url(enc.encode(payload));
  const signature = await hmacSign(sessionSecret(env), body);
  return { token: `${body}.${signature}`, expiresIn: ttlHours * 3600 };
}

async function verifyToken(env, token) {
  if (!token || typeof token !== "string") return null;
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const expected = await hmacSign(sessionSecret(env), body);
  if (!timingSafeEqual(expected, signature)) return null;
  try {
    const payload = JSON.parse(dec.decode(b64urlDecode(body)));
    if (typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

async function requireAuth(request, env) {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const payload = await verifyToken(env, token);
  if (!payload) throw new HttpError(401, "未登录或会话已过期，请重新登录");
  return payload;
}

/* ------------------------------------------------------------------ 登录限流 */

const loginAttempts = new Map();
const MAX_ATTEMPTS = 10;
const WINDOW_MS = 10 * 60 * 1000;

function rateLimit(ip) {
  const now = Date.now();
  const record = loginAttempts.get(ip);
  if (!record || now > record.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return;
  }
  record.count += 1;
  if (record.count > MAX_ATTEMPTS) {
    const waitMinutes = Math.ceil((record.resetAt - now) / 60000);
    throw new HttpError(429, `尝试次数过多，请 ${waitMinutes} 分钟后再试`);
  }
}

function clearRateLimit(ip) {
  loginAttempts.delete(ip);
}

/* ------------------------------------------------------------------ CORS */

function corsHeaders(env, request) {
  const origin = request.headers.get("origin") ?? "";
  const allowed = String(env.ALLOWED_ORIGIN ?? "*")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  let allowOrigin = "*";
  if (!allowed.includes("*")) {
    allowOrigin = allowed.includes(origin) ? origin : allowed[0] ?? "";
  }

  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
    "access-control-allow-headers": "authorization,content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

/* ------------------------------------------------------------------ GitHub */

function repoConfig(env) {
  const repo = String(env.REPO ?? "").trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new HttpError(500, "服务端未正确配置 REPO（格式应为 owner/name）");
  }
  return { repo, branch: String(env.BRANCH ?? "main").trim() || "main" };
}

/** 逐段编码，避免文件名含空格 / 特殊字符时 URL 失效 */
function encodePath(path) {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function github(env, path, { method = "GET", body, allow404 = false } = {}) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "服务端未配置 GITHUB_TOKEN");

  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "cf-admin-api",
  };
  if (body !== undefined) headers["content-type"] = "application/json";

  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (allow404 && response.status === 404) return null;

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!response.ok) {
    const detail = data?.message ?? text.slice(0, 200);
    if (response.status === 401) throw new HttpError(502, "GitHub Token 无效或已过期，请更新 GITHUB_TOKEN");
    if (response.status === 403 && /rate limit/i.test(detail)) {
      throw new HttpError(429, "GitHub API 触发限流，请稍后再试");
    }
    if (response.status === 403) throw new HttpError(403, `GitHub 拒绝访问：${detail}（检查 PAT 权限）`);
    if (response.status === 409) throw new HttpError(409, "配置已被其他人修改，请刷新后重试");
    throw new HttpError(response.status === 404 ? 404 : 502, `GitHub API 错误：${detail}`);
  }

  return data;
}

async function readRepoFile(env, path) {
  const { repo, branch } = repoConfig(env);
  const data = await github(env, `/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, {
    allow404: true,
  });
  if (!data || Array.isArray(data)) return null;

  let base64 = (data.content ?? "").replace(/\s/g, "");
  // 超过 1MB 时 Contents API 不返回内容，改用 Blob API
  if (!base64 && data.sha && data.size > 0) {
    const blob = await github(env, `/repos/${repo}/git/blobs/${data.sha}`);
    base64 = (blob?.content ?? "").replace(/\s/g, "");
  }
  return { sha: data.sha, size: data.size ?? 0, base64 };
}

async function writeRepoFile(env, path, base64, message, sha) {
  const { repo, branch } = repoConfig(env);
  const body = { message, content: base64, branch };
  if (sha) body.sha = sha;
  const result = await github(env, `/repos/${repo}/contents/${encodePath(path)}`, { method: "PUT", body });
  return result?.content?.sha ?? null;
}

async function deleteRepoFile(env, path, message, sha) {
  const { repo, branch } = repoConfig(env);
  await github(env, `/repos/${repo}/contents/${encodePath(path)}`, {
    method: "DELETE",
    body: { message, sha, branch },
  });
}

/* ------------------------------------------------------------------ 路径守卫 */

function assertSafePath(input) {
  if (!input || typeof input !== "string") throw new HttpError(400, "path 不能为空");
  const path = input.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (path.split("/").some((segment) => segment === ".." || segment === ".")) {
    throw new HttpError(400, "path 不允许包含 . 或 ..");
  }
  if (!ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    throw new HttpError(400, `path 必须位于以下目录内：${ALLOWED_PREFIXES.join("、")}`);
  }
  if (path.length > 400) throw new HttpError(400, "path 过长");
  return path;
}

/* ------------------------------------------------------------------ 响应 */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

/* ------------------------------------------------------------------ 路由 */

async function route(request, env, url) {
  const { pathname } = url;
  const method = request.method;

  if (method === "GET" && (pathname === "/" || pathname === "/api")) {
    return json({
      ok: true,
      service: "cf-admin-api",
      version: VERSION,
      endpoints: [
        "GET  /api/health",
        "POST /api/login            { password }",
        "GET  /api/session",
        "GET  /api/config",
        "PUT  /api/config/projects  { data, sha }",
        "PUT  /api/config/accounts  { data, sha }",
        "GET  /api/files?dir=",
        "GET  /api/file?path=",
        "PUT  /api/file             { path, text|base64, message, sha? }",
        "DELETE /api/file           { path, message, sha }",
        "GET  /api/upstream?url=",
        "POST /api/deploy           { project, dryRun? }",
        "POST /api/sync             { only?, force?, dryRun? }",
        "GET  /api/runs?limit=",
      ],
    });
  }

  if (method === "GET" && pathname === "/api/health") {
    let repo = "";
    try {
      repo = repoConfig(env).repo;
    } catch {
      repo = "";
    }
    return json({
      ok: true,
      service: "cf-admin-api",
      version: VERSION,
      repo,
      branch: String(env.BRANCH ?? "main"),
      configured: {
        password: Boolean(env.ADMIN_PASSWORD),
        github: Boolean(env.GITHUB_TOKEN),
        sessionSecret: Boolean(env.SESSION_SECRET),
      },
      ready: Boolean(env.ADMIN_PASSWORD && env.GITHUB_TOKEN && repo),
    });
  }

  if (method === "POST" && pathname === "/api/login") {
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    rateLimit(ip);

    if (!env.ADMIN_PASSWORD) throw new HttpError(503, "服务端未配置 ADMIN_PASSWORD");

    const body = await readJson(request);
    const password = String(body.password ?? "");
    if (!password) throw new HttpError(400, "请输入管理员密码");

    if (!(await passwordMatches(password, env.ADMIN_PASSWORD))) {
      throw new HttpError(401, "密码错误");
    }

    clearRateLimit(ip);
    const { token, expiresIn } = await issueToken(env);
    return json({ ok: true, token, expiresIn });
  }

  if (method === "GET" && pathname === "/api/session") {
    const payload = await requireAuth(request, env);
    return json({ ok: true, expiresAt: payload.exp });
  }

  if (method === "GET" && pathname === "/api/config") {
    await requireAuth(request, env);
    const [projects, accounts] = await Promise.all([
      readRepoFile(env, "config/projects.json"),
      readRepoFile(env, "config/accounts.json"),
    ]);
    if (!projects || !accounts) throw new HttpError(404, "仓库中缺少 config/projects.json 或 config/accounts.json");
    return json({
      ok: true,
      projects: { data: parseJsonFile(projects, "config/projects.json"), sha: projects.sha },
      accounts: { data: parseJsonFile(accounts, "config/accounts.json"), sha: accounts.sha },
    });
  }

  if (method === "PUT" && pathname.startsWith("/api/config/")) {
    await requireAuth(request, env);
    const name = pathname.slice("/api/config/".length);
    const target = { projects: "config/projects.json", accounts: "config/accounts.json" }[name];
    if (!target) throw new HttpError(404, "未知配置项");

    const body = await readJson(request);
    if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
      throw new HttpError(400, "data 必须是一个 JSON 对象");
    }
    validateConfigShape(name, body.data);

    const text = `${JSON.stringify(body.data, null, 2)}\n`;
    const sha = await writeRepoFile(
      env,
      target,
      bytesToBase64(enc.encode(text)),
      body.message || `chore(config): 通过管理界面更新 ${name}`,
      body.sha
    );
    return json({ ok: true, sha });
  }

  if (method === "GET" && pathname === "/api/files") {
    await requireAuth(request, env);
    const dir = assertSafePath(url.searchParams.get("dir"));
    const { repo, branch } = repoConfig(env);
    const entries = await github(env, `/repos/${repo}/contents/${encodePath(dir)}?ref=${encodeURIComponent(branch)}`, {
      allow404: true,
    });
    if (!entries) return json({ ok: true, entries: [] });
    const list = (Array.isArray(entries) ? entries : [entries])
      .filter((item) => item.type === "file")
      .map((item) => ({ name: item.name, path: item.path, size: item.size, sha: item.sha }));
    return json({ ok: true, entries: list });
  }

  if (method === "GET" && pathname === "/api/file") {
    await requireAuth(request, env);
    const path = assertSafePath(url.searchParams.get("path"));
    const file = await readRepoFile(env, path);
    if (!file) throw new HttpError(404, `文件不存在：${path}`);
    const bytes = base64ToBytes(file.base64);
    const isText = looksLikeText(bytes);
    return json({
      ok: true,
      path,
      sha: file.sha,
      size: bytes.length,
      text: isText ? dec.decode(bytes) : null,
      base64: isText ? null : file.base64,
    });
  }

  if (method === "PUT" && pathname === "/api/file") {
    await requireAuth(request, env);
    const body = await readJson(request);
    const path = assertSafePath(body.path);

    let base64;
    if (typeof body.base64 === "string" && body.base64) {
      base64 = body.base64.replace(/\s/g, "");
    } else if (typeof body.text === "string") {
      base64 = bytesToBase64(enc.encode(body.text));
    } else {
      throw new HttpError(400, "需要提供 text 或 base64");
    }

    const size = Math.floor((base64.length * 3) / 4);
    if (size > MAX_FILE_BYTES) {
      throw new HttpError(413, `文件超过 ${MAX_FILE_BYTES / 1024 / 1024}MB，请拆分或改用 Git 推送`);
    }

    let sha = body.sha ?? null;
    if (!sha) {
      // 未指定 sha 时先探测是否已存在，避免"文件已存在"报错
      const existing = await readRepoFile(env, path);
      sha = existing?.sha ?? null;
    }

    const newSha = await writeRepoFile(
      env,
      path,
      base64,
      body.message || `chore: 通过管理界面更新 ${path}`,
      sha
    );
    return json({ ok: true, path, sha: newSha, size });
  }

  if (method === "DELETE" && pathname === "/api/file") {
    await requireAuth(request, env);
    const body = await readJson(request);
    const path = assertSafePath(body.path);
    const file = await readRepoFile(env, path);
    if (!file) throw new HttpError(404, `文件不存在：${path}`);
    await deleteRepoFile(env, path, body.message || `chore: 通过管理界面删除 ${path}`, body.sha || file.sha);
    return json({ ok: true });
  }

  if (method === "GET" && pathname === "/api/upstream") {
    await requireAuth(request, env);
    const target = url.searchParams.get("url");
    if (!target) throw new HttpError(400, "缺少 url 参数");

    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      throw new HttpError(400, "url 格式不正确");
    }
    if (!/^https?:$/.test(parsed.protocol)) throw new HttpError(400, "只允许 http/https 地址");

    const response = await fetch(parsed.toString(), {
      headers: { "User-Agent": "cf-admin-api", "Cache-Control": "no-cache" },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new HttpError(502, `上游返回 HTTP ${response.status}`);

    const buffer = await response.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return json({
      ok: true,
      status: response.status,
      size: buffer.byteLength,
      sha256: toHex(new Uint8Array(digest)),
      contentType: response.headers.get("content-type") ?? "",
      etag: response.headers.get("etag") ?? "",
    });
  }

  if (method === "POST" && pathname === "/api/deploy") {
    await requireAuth(request, env);
    const body = await readJson(request);
    const project = String(body.project ?? "all").trim() || "all";
    await dispatchWorkflow(env, "deploy.yml", {
      project,
      dry_run: body.dryRun ? "true" : "false",
    });
    return json({ ok: true, workflow: "deploy.yml", project });
  }

  if (method === "POST" && pathname === "/api/sync") {
    await requireAuth(request, env);
    const body = await readJson(request);
    await dispatchWorkflow(env, "sync-upstream.yml", {
      only: String(body.only ?? ""),
      force: body.force ? "true" : "false",
      dry_run: body.dryRun ? "true" : "false",
    });
    return json({ ok: true, workflow: "sync-upstream.yml" });
  }

  if (method === "GET" && pathname === "/api/runs") {
    await requireAuth(request, env);
    const { repo } = repoConfig(env);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 8) || 8, 1), 30);
    const data = await github(env, `/repos/${repo}/actions/runs?per_page=${limit}`);
    const runs = (data?.workflow_runs ?? []).map((run) => ({
      id: run.id,
      name: run.name,
      workflow: run.path?.split("/").pop() ?? "",
      status: run.status,
      conclusion: run.conclusion,
      event: run.event,
      branch: run.head_branch,
      createdAt: run.created_at,
      url: run.html_url,
      title: run.display_title ?? run.head_commit?.message?.split("\n")[0] ?? "",
    }));
    return json({ ok: true, runs });
  }

  throw new HttpError(404, `未知接口：${method} ${pathname}`);
}

async function dispatchWorkflow(env, workflowFile, inputs) {
  const { repo, branch } = repoConfig(env);
  const clean = {};
  for (const [key, value] of Object.entries(inputs)) clean[key] = String(value ?? "");
  await github(env, `/repos/${repo}/actions/workflows/${workflowFile}/dispatches`, {
    method: "POST",
    body: { ref: branch, inputs: clean },
  });
}

async function readJson(request) {
  const text = await request.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON");
  }
}

function parseJsonFile(file, label) {
  try {
    return JSON.parse(dec.decode(base64ToBytes(file.base64)));
  } catch (error) {
    throw new HttpError(500, `${label} 不是合法 JSON：${error.message}`);
  }
}

/** 写回配置前做最小结构校验，避免把仓库写坏导致 CI 全红 */
function validateConfigShape(name, data) {
  if (name === "projects") {
    if (!Array.isArray(data.workers) && !Array.isArray(data.pages)) {
      throw new HttpError(400, "projects 至少需要 workers 或 pages 数组");
    }
    for (const key of ["workers", "pages"]) {
      if (data[key] !== undefined && !Array.isArray(data[key])) {
        throw new HttpError(400, `${key} 必须是数组`);
      }
      for (const item of data[key] ?? []) {
        if (!item?.name) throw new HttpError(400, `${key} 中存在缺少 name 的项目`);
        if (!item?.account) throw new HttpError(400, `项目 ${item.name} 缺少 account`);
      }
    }
  }
  if (name === "accounts") {
    const accounts = data.accounts ?? data;
    if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) {
      throw new HttpError(400, "accounts 必须是一个对象");
    }
    if (Object.keys(accounts).length === 0) throw new HttpError(400, "至少需要一个账户");
  }
}

/* ------------------------------------------------------------------ 入口 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(env, request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      const response = await route(request, env, url);
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) headers.set(key, value);
      headers.set("cache-control", "no-store");
      headers.set("x-content-type-options", "nosniff");
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const payload = { ok: false, error: error.message };
      if (error.extra) payload.detail = error.extra;
      if (status >= 500 && !(error instanceof HttpError)) {
        payload.error = "服务端内部错误";
        payload.detail = String(error?.stack ?? error);
      }
      const headers = new Headers({ ...JSON_HEADERS, ...cors, "cache-control": "no-store" });
      return new Response(JSON.stringify(payload), { status, headers });
    }
  },
};
