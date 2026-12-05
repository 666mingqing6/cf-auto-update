/**
 * 集成测试：用一个本地 mock 服务模拟 Cloudflare API v4，
 * 端到端验证 Workers 的 multipart 上传与 Pages 的"资产流水线 + manifest 部署"。
 *
 * 这部分逻辑最容易出错（字段名、part 命名、哈希算法），所以用测试锁住行为。
 * 运行：npm test
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

const ACCOUNT_ID = "a".repeat(32);
const requests = [];
let server;
let baseUrl;

function json(response, body, status = 200) {
  const payload = JSON.stringify({ success: status < 400, errors: [], messages: [], ...body });
  response.writeHead(status, { "content-type": "application/json" });
  response.end(payload);
}

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

async function startMock() {
  server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname.replace(/^\/client\/v4/, "");
    const method = request.method;
    const raw = await readBody(request);
    requests.push({ method, path, body: raw.toString("utf8") });

    // ---------- 账户 ----------
    if (method === "GET" && path === "/accounts") {
      return json(response, { result: [{ id: ACCOUNT_ID, name: "测试账户" }], result_info: { total_pages: 1 } });
    }

    // ---------- Workers ----------
    if (method === "PUT" && path === `/accounts/${ACCOUNT_ID}/workers/scripts/edgetunnel`) {
      return json(response, { result: { id: "version-12345678", etag: "abc" } });
    }
    if (method === "POST" && path.endsWith("/subdomain")) {
      return json(response, { result: { enabled: true } });
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT_ID}/workers/subdomain`) {
      return json(response, { result: { subdomain: "demo-account" } });
    }
    if (method === "PUT" && path.endsWith("/schedules")) {
      return json(response, { result: { schedules: [] } });
    }
    if (method === "GET" && path === "/zones") {
      return json(response, { result: [{ id: "z".repeat(32), name: "example.com" }], result_info: { total_pages: 1 } });
    }
    if (method === "GET" && path === `/zones/${"z".repeat(32)}/workers/routes`) {
      return json(response, { result: [] });
    }
    if (method === "POST" && path === `/zones/${"z".repeat(32)}/workers/routes`) {
      return json(response, { result: { id: "route-1" } });
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT_ID}/storage/kv/namespaces`) {
      return json(response, {
        result: [{ id: "b".repeat(32), title: "edgetunnel-kv" }],
        result_info: { total_pages: 1 },
      });
    }

    // ---------- Pages ----------
    if (method === "GET" && path === `/accounts/${ACCOUNT_ID}/pages/projects/demo-site`) {
      return json(response, { errors: [{ code: 8000007, message: "project not found" }] }, 404);
    }
    if (method === "POST" && path === `/accounts/${ACCOUNT_ID}/pages/projects`) {
      return json(response, { result: { name: "demo-site", production_branch: "main" } });
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT_ID}/pages/projects/demo-site/upload-token`) {
      return json(response, { result: { jwt: "test-jwt" } });
    }
    if (method === "POST" && path === "/pages/assets/check-missing") {
      const hashes = JSON.parse(raw.toString("utf8")).hashes;
      return json(response, { result: hashes });
    }
    if (method === "POST" && path === "/pages/assets/upload") {
      return json(response, { result: null });
    }
    if (method === "POST" && path === "/pages/assets/upsert-hashes") {
      return json(response, { result: null });
    }
    if (method === "POST" && path === `/accounts/${ACCOUNT_ID}/pages/projects/demo-site/deployments`) {
      return json(response, { result: { id: "dep-1", url: "demo-site.pages.dev" } });
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT_ID}/pages/projects/demo-site/deployments/dep-1`) {
      return json(response, { result: { id: "dep-1", url: "demo-site.pages.dev", latest_stage: { status: "success" } } });
    }

    return json(response, { errors: [{ code: 9999, message: `mock 未实现：${method} ${path}` }] }, 404);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/client/v4`;
}

// 必须在导入 lib 之前设置，cf.mjs 在模块加载时读取 API_BASE
process.env.CF_API_BASE = "http://127.0.0.1:0/client/v4";
await startMock();
process.env.CF_API_BASE = baseUrl;
process.env.CF_TOKEN_MAIN = "fake-token";
process.env.CF_SECRETS_JSON = JSON.stringify({ edgetunnel: { UUID: "secret-uuid-value" } });

const { loadConfig } = await import("../scripts/lib/config.mjs");
const { deployProjects } = await import("../scripts/lib/deploy.mjs");

test("端到端：Worker 与 Pages 都能按预期调用 Cloudflare API", async (t) => {
  t.after(() => server.close());

  const config = loadConfig();
  const worker = config.workers.find((item) => item.name === "edgetunnel");
  const pages = config.pages.find((item) => item.name === "demo-site");
  assert.ok(worker && pages, "测试依赖示例项目 edgetunnel 与 demo-site");

  // 让示例项目在测试中启用，并补上 routes / crons / secrets 以覆盖更多分支
  const workerProject = {
    ...worker,
    enabled: true,
    secrets: { UUID: "SECRET_ENV_NAME" },
    routes: [{ zone: "example.com", pattern: "example.com/*" }],
    crons: ["*/5 * * * *"],
  };
  const pagesProject = { ...pages, enabled: true };

  const reporter = await deployProjects([workerProject, pagesProject], { config });

  assert.equal(reporter.failed.length, 0, `部署失败：${JSON.stringify(reporter.failed, null, 2)}`);
  assert.equal(reporter.succeeded.length, 2);

  // 部署结果里要带上可直接访问的 workers.dev 地址，省去用户去控制台找
  const workerRow = reporter.rows.find((row) => row.project === "edgetunnel");
  assert.match(workerRow.detail, /https:\/\/edgetunnel\.demo-account\.workers\.dev/);

  // ---- Worker 上传：metadata 必须包含 main_module / bindings / 兼容日期 ----
  const upload = requests.find(
    (item) => item.method === "PUT" && item.path === `/accounts/${ACCOUNT_ID}/workers/scripts/edgetunnel`
  );
  assert.ok(upload, "没有发出 Worker 上传请求");
  assert.match(upload.body, /name="metadata"/);
  assert.match(upload.body, /"main_module":"worker\.js"/);
  assert.match(upload.body, /"compatibility_date":"2024-09-23"/);
  // KV 名称应被解析成 ID
  assert.match(upload.body, new RegExp(`"namespace_id":"${"b".repeat(32)}"`));
  // secret 应来自 CF_SECRETS_JSON
  assert.match(upload.body, /"type":"secret_text","name":"UUID","text":"secret-uuid-value"/);
  assert.match(upload.body, /name="worker\.js"/);

  // ---- 路由与定时任务 ----
  assert.ok(
    requests.some((item) => item.method === "POST" && item.path.endsWith("/workers/routes")),
    "没有创建路由"
  );
  assert.ok(
    requests.some((item) => item.method === "PUT" && item.path.endsWith("/schedules")),
    "没有设置定时触发器"
  );

  // ---- Pages：先探测项目（404）→ 创建 → 换 JWT → 查缺失 → 上传 → 部署 ----
  const order = requests.map((item) => `${item.method} ${item.path}`);
  assert.ok(order.indexOf(`POST /accounts/${ACCOUNT_ID}/pages/projects`) > -1, "没有自动创建 Pages 项目");

  const deployment = requests.find(
    (item) => item.method === "POST" && item.path.endsWith("/pages/projects/demo-site/deployments")
  );
  assert.ok(deployment, "没有发起 Pages 部署");
  assert.match(deployment.body, /name="manifest"/);
  assert.match(deployment.body, /"\/index\.html":"[0-9a-f]{32}"/);
  assert.match(deployment.body, /name="branch"/);
  // _headers 是 Pages 的配置文件：必须作为独立字段上传，且不能混进 manifest
  assert.match(deployment.body, /name="_headers"/, "_headers 应作为独立字段上传");
  assert.ok(!/"\/_headers":/.test(deployment.body), "_headers 不应出现在 manifest 中");

  const uploaded = requests.find((item) => item.path === "/pages/assets/upload");
  assert.ok(uploaded, "没有上传 Pages 资产");
  assert.match(uploaded.body, /"base64":true/);
  assert.match(uploaded.body, /"contentType":"text\/html; charset=utf-8"/);
});
