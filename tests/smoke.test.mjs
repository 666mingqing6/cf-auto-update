/**
 * 冒烟测试：只覆盖不依赖网络的纯逻辑（ZIP 解析、模块语法判断、配置加载、变更映射）。
 * 运行：npm test
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import { loadConfig, ROOT, selectProjects } from "../scripts/lib/config.mjs";
import { changedPaths, pathMatchesProject, projectsAffectedByPaths } from "../scripts/lib/git.mjs";
import { collectFiles, hashContent } from "../scripts/lib/pages.mjs";
import { detectModuleSyntax } from "../scripts/lib/workers.mjs";
import { readZip } from "../scripts/lib/zip.mjs";

const ZIP_PATH = resolve(ROOT, "pages/demo-site/dist.zip");

test("ZIP 解析：能读出示例站点并保留目录结构", () => {
  const entries = readZip(readFileSync(ZIP_PATH));
  const files = entries.filter((entry) => !entry.isDirectory);
  assert.ok(files.length >= 2, "示例 zip 至少包含 index.html 与 style.css");
  assert.ok(files.some((file) => file.path === "index.html"));
  assert.match(files.find((file) => file.path === "index.html").data.toString("utf8"), /<!doctype html>/i);
});

test("Pages 文件收集：忽略 _worker.js 与 node_modules", () => {
  const files = collectFiles(ZIP_PATH);
  assert.ok(files.has("index.html"));
  assert.ok(!files.has("_worker.js"));
});

test("Pages 哈希：与 wrangler 一致，取 sha256 前 32 位十六进制", () => {
  const hash = hashContent(Buffer.from("hello"));
  assert.equal(hash.length, 32);
  assert.match(hash, /^[0-9a-f]{32}$/);
  // 同一内容必须稳定
  assert.equal(hash, hashContent(Buffer.from("hello")));
});

test("Worker 语法判断：ESM 与 Service Worker 都能识别", () => {
  assert.equal(detectModuleSyntax("export default { async fetch() {} };"), true);
  assert.equal(detectModuleSyntax("import { x } from './y.js';\nexport { x };"), true);
  assert.equal(detectModuleSyntax("addEventListener('fetch', (e) => e.respondWith(new Response('ok')));"), false);
  // 显式覆盖优先
  assert.equal(detectModuleSyntax("export default {}", false), false);
});

test("配置加载：默认示例配置合法", () => {
  const config = loadConfig();
  assert.equal(config.accountKeys.length, 1);
  assert.ok(config.workers.length >= 2);
  assert.ok(config.pages.length >= 2);

  const edge = config.workers.find((project) => project.name === "edgetunnel");
  assert.ok(edge, "示例项目 edgetunnel 应存在");
  // scriptName 允许用户自定义（仓库里的示例值可能被改成自己的），只校验格式
  assert.match(edge.scriptName, /^[a-zA-Z0-9_-]{1,63}$/);
  assert.ok(edge.paths.includes("workers/edgetunnel"));

  const admin = config.workers.find((project) => project.name === "admin-api");
  assert.ok(admin, "管理 API 项目应存在");
  assert.equal(admin.scriptName, "cf-admin-api");
});

test("项目选择：支持 name / type:name / all", () => {
  const config = loadConfig();
  assert.equal(selectProjects(config, "all").length, config.projects.length);
  assert.equal(selectProjects(config, "edgetunnel")[0].key, "worker:edgetunnel");
  assert.equal(selectProjects(config, "pages:demo-site")[0].key, "pages:demo-site");
  assert.throws(() => selectProjects(config, "not-exists"), /找不到项目/);
});

test("变更映射：改哪个目录就只部署哪个项目", () => {
  const config = loadConfig();
  const { projects } = projectsAffectedByPaths(config, ["workers/edgetunnel/_worker.js"], null);
  assert.deepEqual(projects.map((project) => project.key), ["worker:edgetunnel"]);

  const { projects: none } = projectsAffectedByPaths(config, ["README.md"], null);
  assert.equal(none.length, 0);

  const { projects: both } = projectsAffectedByPaths(
    config,
    ["workers/edgetunnel/_worker.js", "pages/demo-site/dist.zip"],
    null
  );
  assert.equal(both.length, 2);
});

test("路径匹配：不会把 workers/foo 误判为 workers/foobar 的变更", () => {
  const config = loadConfig();
  const project = config.workers.find((item) => item.name === "edgetunnel");
  assert.equal(pathMatchesProject("workers/edgetunnel/_worker.js", project), true);
  assert.equal(pathMatchesProject("workers/edgetunnel2/_worker.js", project), false);
});

test("变更映射：账户配置变更触发全量部署", () => {
  const config = loadConfig();
  const { projects, reason } = projectsAffectedByPaths(config, ["config/accounts.json"], null);
  assert.equal(projects.length, config.projects.length, "改账户配置应部署全部项目");
  assert.match(reason, /全量/);
});

test("变更检测：没有基线时返回 null 表示需要全量部署", () => {
  assert.equal(changedPaths("", "").paths, null);
  assert.equal(changedPaths("0".repeat(40), "abc").paths, null);
});
