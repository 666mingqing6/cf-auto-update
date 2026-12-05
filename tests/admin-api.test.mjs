/**
 * admin-api Worker 测试。
 *
 * 直接调用 Worker 的 fetch 入口，并用本地 mock 替换 globalThis.fetch 来模拟 GitHub API，
 * 因此不需要网络、不需要真实凭据。重点验证：认证、令牌签名、路径白名单、写入格式。
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

const worker = (await import("../workers/admin-api/_worker.js")).default;

const ENV = {
  REPO: "owner/repo",
  BRANCH: "main",
  ADMIN_PASSWORD: "s3cret-pass",
  GITHUB_TOKEN: "ghp_fake",
  ALLOWED_ORIGIN: "*",
};

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const PROJECTS = {
  workers: [{ name: "demo", account: "main", entry: "workers/demo/_worker.js" }],
  pages: [],
};
const ACCOUNTS = { accounts: { main: { label: "主账号", tokenEnv: "CF_TOKEN_MAIN" } } };

let calls = [];

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const method = (init.method ?? "GET").toUpperCase();
  calls.push({ url, method, body: init.body });

  const respond = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  if (url.includes("/contents/config/projects.json")) {
    return respond({ type: "file", sha: "sha-projects", size: 120, content: b64(JSON.stringify(PROJECTS)) });
  }
  if (url.includes("/contents/config/accounts.json")) {
    return respond({ type: "file", sha: "sha-accounts", size: 80, content: b64(JSON.stringify(ACCOUNTS)) });
  }
  if (url.includes("/contents/.state/upstream.json")) {
    return respond({ message: "Not Found" }, 404);
  }
  if (url.includes("/contents/workers/demo") && method === "GET") {
    return respond([
      { type: "file", name: "_worker.js", path: "workers/demo/_worker.js", size: 42, sha: "sha-w" },
    ]);
  }
  if (url.includes("/contents/") && method === "PUT") {
    return respond({ content: { sha: "sha-new" } });
  }
  if (url.includes("/contents/") && method === "DELETE") {
    return respond({ commit: { sha: "sha-del" } });
  }
  if (url.includes("/actions/workflows/")) {
    return new Response("", { status: 204 });
  }
  if (url.includes("/actions/runs")) {
    return respond({ workflow_runs: [] });
  }
  return respond({ message: `unmocked ${method} ${url}` }, 404);
};

function request(path, { method = "GET", body, token, ip = "1.1.1.1" } = {}) {
  const headers = { "cf-connecting-ip": ip };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  return new Request(`https://admin.example.com${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function login(ip = "1.1.1.1") {
  const response = await worker.fetch(request("/api/login", { method: "POST", body: { password: ENV.ADMIN_PASSWORD }, ip }), ENV);
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data.token;
}

test("health：未配置时明确标记 ready=false", async () => {
  const response = await worker.fetch(request("/api/health"), {});
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.ready, false);
  assert.equal(data.configured.password, false);
});

test("login：密码错误返回 401，正确返回令牌", async () => {
  const wrong = await worker.fetch(
    request("/api/login", { method: "POST", body: { password: "nope" }, ip: "2.2.2.2" }),
    ENV
  );
  assert.equal(wrong.status, 401);

  const token = await login("2.2.2.2");
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
});

test("受保护接口：无令牌 / 伪造令牌一律 401", async () => {
  const noToken = await worker.fetch(request("/api/config"), ENV);
  assert.equal(noToken.status, 401);

  const forged = await worker.fetch(request("/api/config", { token: "abc.def" }), ENV);
  assert.equal(forged.status, 401);
});

test("令牌：签名正确但已过期，仍然拒绝", async () => {
  const payload = Buffer.from(JSON.stringify({ sub: "admin", iat: Date.now() - 10_000, exp: Date.now() - 1 })).toString(
    "base64url"
  );
  const signature = createHmac("sha256", ENV.ADMIN_PASSWORD).update(payload).digest("base64url");
  const response = await worker.fetch(request("/api/config", { token: `${payload}.${signature}` }), ENV);
  assert.equal(response.status, 401);
});

test("config：读取并解析仓库中的两个配置文件", async () => {
  const token = await login("3.3.3.3");
  const response = await worker.fetch(request("/api/config", { token }), ENV);
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.projects.sha, "sha-projects");
  assert.equal(data.projects.data.workers[0].name, "demo");
  assert.equal(data.accounts.data.accounts.main.tokenEnv, "CF_TOKEN_MAIN");
});

test("路径守卫：拒绝越权目录与 .. 穿越", async () => {
  const token = await login("4.4.4.4");

  const traversal = await worker.fetch(
    request(`/api/file?path=${encodeURIComponent("workers/../../etc/passwd")}`, { token }),
    ENV
  );
  assert.equal(traversal.status, 400);

  const outside = await worker.fetch(request(`/api/file?path=${encodeURIComponent("README.md")}`, { token }), ENV);
  assert.equal(outside.status, 400);
});

test("写文件：按 base64 提交，并带上 sha 做乐观并发控制", async () => {
  const token = await login("5.5.5.5");
  calls = [];
  const response = await worker.fetch(
    request("/api/file", {
      method: "PUT",
      token,
      body: { path: "workers/demo/_worker.js", text: "export default { fetch() {} };", sha: "sha-w" },
    }),
    ENV
  );
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.sha, "sha-new");

  const put = calls.find((call) => call.method === "PUT");
  assert.ok(put, "没有发出 PUT 请求");
  const body = JSON.parse(put.body);
  assert.equal(Buffer.from(body.content, "base64").toString("utf8"), "export default { fetch() {} };");
  assert.equal(body.sha, "sha-w");
  assert.equal(body.branch, "main");
});

test("写配置：结构不合法时拒绝，避免把仓库写坏", async () => {
  const token = await login("6.6.6.6");
  const response = await worker.fetch(
    request("/api/config/projects", {
      method: "PUT",
      token,
      body: { data: { workers: [{ name: "x" }] }, sha: "sha-projects" },
    }),
    ENV
  );
  const data = await response.json();
  assert.equal(response.status, 400);
  assert.match(data.error, /account/);
});

test("部署与同步：转发为 workflow_dispatch", async () => {
  const token = await login("7.7.7.7");
  calls = [];

  await worker.fetch(request("/api/deploy", { method: "POST", token, body: { project: "demo" } }), ENV);
  await worker.fetch(request("/api/sync", { method: "POST", token, body: { only: "demo" } }), ENV);

  const dispatches = calls.filter((call) => call.url.includes("/dispatches"));
  assert.equal(dispatches.length, 2);
  assert.match(dispatches[0].url, /deploy\.yml/);
  assert.equal(JSON.parse(dispatches[0].body).inputs.project, "demo");
  assert.match(dispatches[1].url, /sync-upstream\.yml/);
  assert.equal(JSON.parse(dispatches[1].body).inputs.only, "demo");
});

test("登录限流：同一 IP 连续失败超过阈值后返回 429", async () => {
  const ip = "9.9.9.9";
  for (let i = 0; i < 10; i += 1) {
    await worker.fetch(request("/api/login", { method: "POST", body: { password: "wrong" }, ip }), ENV);
  }
  const blocked = await worker.fetch(request("/api/login", { method: "POST", body: { password: ENV.ADMIN_PASSWORD }, ip }), ENV);
  assert.equal(blocked.status, 429);
});

test("CORS：预检请求返回允许的来源与头部", async () => {
  const response = await worker.fetch(
    new Request("https://admin.example.com/api/config", {
      method: "OPTIONS",
      headers: { origin: "https://ui.example.com" },
    }),
    ENV
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.match(response.headers.get("access-control-allow-headers"), /authorization/);
});
