/**
 * 集成测试：用一个本地 mock 服务模拟 Cloudflare API v4，
 * 端到端验证 Workers 的 multipart 上传与 Pages 的"资产流水线 + manifest 部署"。
 *
 * 这部分逻辑最容易出错（字段名、part 命名、哈希算法），所以用测试锁住行为。
 * 运行：npm test
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";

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
    const rawPath = url.pathname.replace(/^\/client\/v4/, "");
    // 仓库里的 accounts.json 可能已被填入真实 accountId，这里统一归一化，
    // 让测试既不依赖具体值，也不会把真实账户 ID 写进测试断言。
    const path = rawPath.replace(/^\/accounts\/[^/]+/, `/accounts/${ACCOUNT_ID}`);
    const method = request.method;
    const raw = await readBody(request);
    requests.push({ method, path, body: raw.toString("utf8") });

    // ---------- 账户 ----------
    if (method === "GET" && path === "/accounts") {
      return json(response, { result: [{ id: ACCOUNT_ID, name: "测试账户" }], result_info: { total_pages: 1 } });
    }

    // ---------- Workers ----------
    if (method === "PUT" && /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+$/.test(path)) {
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
        result: [
          { id: "b".repeat(32), title: "edgetunnel-kv" },
          // 仓库里的示例配置可能被改成真实命名空间名，这里一并提供
          { id: "c".repeat(32), title: "gkgg" },
        ],
        result_info: { total_pages: 1 },
      });
    }

    // ---------- Pages ----------
    if (method === "GET" && path === `/accounts/${ACCOUNT_ID}/pages/projects`) {
      return json(response, { result: [], result_info: { total_pages: 1 } });
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT_ID}/workers/scripts`) {
      return json(response, { result: [], result_info: { total_pages: 1 } });
    }
    if (method === "GET" && /^\/accounts\/[^/]+\/pages\/projects\/[^/]+$/.test(path)) {
      return json(response, { errors: [{ code: 8000007, message: "project not found" }] }, 404);
    }
    if (method === "POST" && path === `/accounts/${ACCOUNT_ID}/pages/projects`) {
      return json(response, { result: { name: "demo-site", production_branch: "main" } });
    }
    if (method === "GET" && /\/pages\/projects\/[^/]+\/upload-token$/.test(path)) {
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
    if (method === "POST" && /\/pages\/projects\/[^/]+\/deployments$/.test(path)) {
      const name = path.split("/").slice(-2)[0];
      return json(response, { result: { id: "dep-1", url: `${name}.pages.dev` } });
    }
    if (method === "GET" && /\/pages\/projects\/[^/]+\/deployments\/dep-1$/.test(path)) {
      const name = path.split("/").slice(-3)[0];
      return json(response, {
        result: { id: "dep-1", url: `${name}.pages.dev`, latest_stage: { status: "success" } },
      });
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

after(() => server.close());

test("端到端：Worker 与 Pages 都能按预期调用 Cloudflare API", async () => {
  const config = loadConfig();
  const worker = config.workers.find((item) => item.name === "edgetunnel");
  const pages = config.pages.find((item) => item.name === "demo-site");
  assert.ok(worker && pages, "测试依赖示例项目 edgetunnel 与 demo-site");

  // 固定 scriptName / kv，避免用户改动仓库里的示例配置导致测试脆弱；
  // 同时补上 routes / crons / secrets 以覆盖更多分支
  const workerProject = {
    ...worker,
    enabled: true,
    scriptName: "edgetunnel",
    kv: { KV: "edgetunnel-kv" },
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

test("ensureMissing：配置没变但线上不存在的项目会被自动补建", async () => {
  const config = loadConfig();

  // 传空数组模拟"这次 push 没有任何项目相关的文件变更"，
  // 靠存在性检查把从未创建过的项目捞出来
  const reporter = await deployProjects([], { config, ensureMissing: true });

  assert.equal(reporter.failed.length, 0, `部署失败：${JSON.stringify(reporter.failed, null, 2)}`);
  const deployed = reporter.rows.map((row) => row.project);
  assert.ok(deployed.includes("admin-api"), `admin-api 应被补建，实际：${deployed.join(", ")}`);
  assert.ok(deployed.includes("admin-ui"), `admin-ui 应被补建，实际：${deployed.join(", ")}`);
});

test("ensureMissing 关闭时，空目标列表不会部署任何东西", async () => {
  const config = loadConfig();
  const reporter = await deployProjects([], { config, ensureMissing: false });
  assert.equal(reporter.rows.length, 0);
});
