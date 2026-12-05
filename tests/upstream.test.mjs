/**
 * 上游模块测试：URL 拼装、目标路径推断、拉取时的 HTML 防护。
 * 运行：npm test
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import {
  defaultTarget,
  fetchUpstream,
  githubRawUrl,
  resolveUpstream,
} from "../scripts/lib/upstream.mjs";

const workerProject = {
  type: "worker",
  name: "edgetunnel",
  entry: "workers/edgetunnel/_worker.js",
  upstream: { type: "github", repo: "cmliu/edgetunnel", path: "_worker.js", ref: "main" },
};

test("githubRawUrl：正确拼接并去掉多余前导斜杠", () => {
  assert.equal(
    githubRawUrl("cmliu/edgetunnel", "main", "_worker.js"),
    "https://raw.githubusercontent.com/cmliu/edgetunnel/main/_worker.js"
  );
  assert.equal(
    githubRawUrl("owner/repo", "v1.0.0", "/src/index.js"),
    "https://raw.githubusercontent.com/owner/repo/v1.0.0/src/index.js"
  );
  assert.throws(() => githubRawUrl("", "main", "a.js"), /repo/);
  assert.throws(() => githubRawUrl("owner/repo", "main", ""), /path/);
});

test("resolveUpstream：github 类型，target 默认取 entry", async () => {
  const resolved = await resolveUpstream(workerProject);
  assert.equal(resolved.url, "https://raw.githubusercontent.com/cmliu/edgetunnel/main/_worker.js");
  assert.equal(resolved.target, "workers/edgetunnel/_worker.js");
});

test("resolveUpstream：未写 ref 时探测默认分支", async () => {
  const project = {
    ...workerProject,
    upstream: { type: "github", repo: "cmliu/edgetunnel", path: "_worker.js" },
  };
  const resolved = await resolveUpstream(project, { resolveBranch: async () => "dev" });
  assert.match(resolved.url, /\/dev\/_worker\.js$/);
});

test("resolveUpstream：url 类型支持自定义 target", async () => {
  const project = {
    type: "pages",
    name: "blog",
    source: "pages/blog/dist.zip",
    upstream: { type: "url", url: "https://example.com/dist.zip", target: "pages/blog/upstream.zip" },
  };
  const resolved = await resolveUpstream(project);
  assert.equal(resolved.url, "https://example.com/dist.zip");
  assert.equal(resolved.target, "pages/blog/upstream.zip");
  assert.equal(defaultTarget(project), "pages/blog/dist.zip");
});

test("resolveUpstream：未知类型直接报错", async () => {
  await assert.rejects(
    () => resolveUpstream({ ...workerProject, upstream: { type: "ftp" } }),
    /不支持/
  );
});

test("fetchUpstream：正常返回内容与 etag", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/ok/_worker.js") {
      response.writeHead(200, { "content-type": "application/javascript", etag: 'W/"abc"' });
      response.end("export default { fetch() {} };");
      return;
    }
    if (request.url === "/broken/_worker.js") {
      // 模拟路径写错：raw 返回的是 HTML 错误页
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<html>404</html>");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const ok = await fetchUpstream(`http://127.0.0.1:${port}/ok/_worker.js`);
    assert.match(ok.buffer.toString("utf8"), /export default/);
    assert.equal(ok.etag, 'W/"abc"');

    await assert.rejects(
      () => fetchUpstream(`http://127.0.0.1:${port}/broken/_worker.js`),
      /HTML 页面而不是源码/
    );

    await assert.rejects(
      () => fetchUpstream(`http://127.0.0.1:${port}/missing/_worker.js`),
      /HTTP 404/
    );
  } finally {
    server.close();
  }
});
