/**
 * Cloudflare Pages 部署实现（直传模式，不依赖 wrangler）。
 *
 * 完整流程与 wrangler 内部一致，共 5 步：
 *   1. GET  /accounts/{aid}/pages/projects/{name}                    确认项目存在
 *   2. GET  /accounts/{aid}/pages/projects/{name}/upload-token       换取一次性 JWT
 *   3. POST /pages/assets/check-missing                             询问哪些文件云端还没有
 *   4. POST /pages/assets/upload                                    只上传缺失文件（base64 JSON）
 *      POST /pages/assets/upsert-hashes                             登记哈希，加速下次部署
 *   5. POST /accounts/{aid}/pages/projects/{name}/deployments       multipart：manifest + 元信息
 *
 * 文件哈希算法与 wrangler 保持一致：sha256(内容) 的十六进制前 32 位。
 * 这样本工具与 wrangler 交替部署时，文件缓存依然能命中。
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, posix } from "node:path";
import { readZip } from "./zip.mjs";

// 注意：_headers / _redirects / _routes.json 不能当作静态资源上传，
// 它们是 Pages 的配置文件，要作为独立表单字段提交，因此不放进 IGNORE 列表，
// 而是在生成 manifest 时排除。
const IGNORE_EXACT = new Set(["_worker.js", ".DS_Store"]);
const IGNORE_DIRS = new Set(["functions", "node_modules", ".git", ".wrangler", ".cf-tmp"]);
const MAX_FILE_SIZE = 25 * 1024 * 1024;
const MAX_FILES = 20_000;
const SPECIAL_FILES = ["_headers", "_redirects", "_routes.json"];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".zip": "application/zip",
  ".map": "application/json",
  ".csv": "text/csv; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

export function contentTypeFor(path) {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export function hashContent(buffer) {
  return createHash("sha256").update(buffer).digest("hex").slice(0, 32);
}

/** 收集要部署的文件：zip 或目录，统一成 Map<相对路径, Buffer> */
export function collectFiles(sourcePath, { warn = () => {} } = {}) {
  const stat = statSync(sourcePath);
  const files = new Map();

  if (stat.isDirectory()) {
    walkDir(sourcePath, "", files, warn);
  } else if (/\.zip$/i.test(sourcePath)) {
    const entries = readZip(readFileSync(sourcePath));
    const prefix = detectCommonPrefix(entries);
    if (prefix) warn(`压缩包内所有文件都在 "${prefix}" 目录下，已自动剥离该层前缀`);
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      let path = entry.path;
      if (prefix && path.startsWith(`${prefix}/`)) path = path.slice(prefix.length + 1);
      if (!path) continue;
      if (isIgnored(path)) continue;
      files.set(path, entry.data);
    }
  } else {
    throw new Error(`Pages 源必须是 .zip 文件或目录：${sourcePath}`);
  }

  if (files.size === 0) throw new Error(`没有收集到任何文件（${sourcePath}），请检查压缩包内容`);
  if (files.size > MAX_FILES) {
    throw new Error(`文件数量 ${files.size} 超过 Pages 单次部署上限 ${MAX_FILES}`);
  }
  for (const [path, data] of files) {
    if (data.length > MAX_FILE_SIZE) {
      throw new Error(`文件 ${path} 大小 ${(data.length / 1024 / 1024).toFixed(1)}MB 超过 Pages 单文件 25MB 上限`);
    }
  }
  return files;
}

function walkDir(root, prefix, files, warn) {
  for (const name of readdirSync(join(root, prefix))) {
    const relPath = prefix ? posix.join(prefix, name) : name;
    const abs = join(root, relPath);
    const stat = statSync(abs);
    if (stat.isDirectory()) {
      if (IGNORE_DIRS.has(name)) continue;
      walkDir(root, relPath, files, warn);
    } else {
      if (isIgnored(relPath)) continue;
      files.set(relPath, readFileSync(abs));
    }
  }
}

function isIgnored(path) {
  const segments = path.split("/");
  if (segments.some((seg) => IGNORE_DIRS.has(seg))) return true;
  const base = segments[segments.length - 1];
  return IGNORE_EXACT.has(base);
}

/** 若所有条目都在同一个顶层目录内，返回该目录名（用于剥离 dist/ 这类包装层） */
function detectCommonPrefix(entries) {
  const paths = entries.filter((e) => !e.isDirectory).map((e) => e.path);
  if (paths.length === 0) return null;
  if (paths.some((p) => !p.includes("/"))) return null;
  const first = paths[0].split("/")[0];
  return paths.every((p) => p.startsWith(`${first}/`)) ? first : null;
}

async function ensureProject(client, accountId, project, warn) {
  try {
    const existing = await client.result(
      "GET",
      `/accounts/${accountId}/pages/projects/${encodeURIComponent(project.projectName)}`
    );
    return existing;
  } catch (error) {
    if (error.status !== 404) throw error;
    if (!project.createIfMissing) {
      throw new Error(
        `Pages 项目 "${project.projectName}" 不存在，且配置中 createIfMissing=false。请先在 Cloudflare 创建该项目`
      );
    }
    warn(`Pages 项目 "${project.projectName}" 不存在，正在自动创建`);
    return client.result("POST", `/accounts/${accountId}/pages/projects`, {
      json: { name: project.projectName, production_branch: project.productionBranch },
    });
  }
}

/** 把缺失文件分批上传（单批控制在 ~40MB，避免请求体过大） */
async function uploadAssets(client, jwt, items) {
  const BATCH_BYTES = 40 * 1024 * 1024;
  let batch = [];
  let batchBytes = 0;

  const flush = async () => {
    if (batch.length === 0) return;
    await client.result("POST", "/pages/assets/upload", {
      headers: { Authorization: `Bearer ${jwt}` },
      json: batch,
    });
    batch = [];
    batchBytes = 0;
  };

  for (const item of items) {
    const payload = {
      key: item.hash,
      value: item.data.toString("base64"),
      metadata: { contentType: item.contentType },
      base64: true,
    };
    if (batchBytes + item.data.length > BATCH_BYTES) await flush();
    batch.push(payload);
    batchBytes += item.data.length;
  }
  await flush();
}

/**
 * 部署单个 Pages 项目。
 * @returns {Promise<{detail: string}>}
 */
export async function deployPages(project, ctx) {
  const { client, accountId, dryRun, warn = () => {}, commit = {} } = ctx;

  const files = collectFiles(project.sourcePath, { warn });

  if (files.has("_worker.js")) {
    warn(
      "压缩包内含 _worker.js（Pages Functions / 高级模式），本工具目前只做纯静态部署，该文件会被忽略。" +
        "如需 Pages Functions，请改用 wrangler 或把逻辑迁移到 Workers。"
    );
  }

  const items = [...files.entries()]
    .filter(([path]) => !SPECIAL_FILES.includes(path))
    .map(([path, data]) => ({
      path,
      data,
      contentType: contentTypeFor(path),
      hash: hashContent(data),
    }));

  const manifest = {};
  for (const item of items) manifest[`/${item.path}`] = item.hash;

  if (dryRun) {
    const bytes = items.reduce((sum, item) => sum + item.data.length, 0);
    return {
      detail: `[dry-run] ${items.length} 个文件，${(bytes / 1024 / 1024).toFixed(2)}MB`,
    };
  }

  await ensureProject(client, accountId, project, warn);

  const { jwt } = await client.result(
    "GET",
    `/accounts/${accountId}/pages/projects/${encodeURIComponent(project.projectName)}/upload-token`
  );

  // 询问云端已有哪些哈希，只上传缺失的
  let missingHashes = [];
  try {
    missingHashes = await client.result("POST", "/pages/assets/check-missing", {
      headers: { Authorization: `Bearer ${jwt}` },
      json: { hashes: items.map((item) => item.hash) },
    });
  } catch (error) {
    warn(`check-missing 失败，将全量上传：${error.message}`);
    missingHashes = items.map((item) => item.hash);
  }

  const missingSet = new Set(missingHashes ?? []);
  const toUpload = items.filter((item) => missingSet.has(item.hash));
  if (toUpload.length > 0) await uploadAssets(client, jwt, toUpload);

  try {
    await client.result("POST", "/pages/assets/upsert-hashes", {
      headers: { Authorization: `Bearer ${jwt}` },
      json: { hashes: items.map((item) => item.hash) },
    });
  } catch {
    /* 只影响下次部署速度，忽略 */
  }

  const form = new FormData();
  form.set("manifest", JSON.stringify(manifest));
  form.set("branch", project.branch);
  if (commit.message) form.set("commit_message", String(commit.message).slice(0, 300));
  if (commit.hash) form.set("commit_hash", commit.hash);
  form.set("commit_dirty", "false");

  // _headers / _redirects / _routes.json 需要作为独立字段上传，而不是放进 manifest
  for (const name of SPECIAL_FILES) {
    const data = files.get(name);
    if (!data) continue;
    form.set(name, new Blob([data], { type: "application/octet-stream" }), name);
  }

  const deployment = await client.result(
    "POST",
    `/accounts/${accountId}/pages/projects/${encodeURIComponent(project.projectName)}/deployments`,
    { form }
  );

  const finalDeployment = await waitForDeployment(client, accountId, project.projectName, deployment, warn);
  const url = finalDeployment?.url ?? deployment?.url ?? "";
  const isProduction = project.branch === project.productionBranch;

  return {
    detail: [
      `${items.length} 个文件`,
      `新上传 ${toUpload.length}`,
      isProduction ? "生产环境" : `预览分支 ${project.branch}`,
      url ? `https://${url.replace(/^https?:\/\//, "")}` : "",
    ]
      .filter(Boolean)
      .join(" ｜ "),
  };
}

/** 轮询部署状态；直传通常几秒内完成，超时不算失败 */
async function waitForDeployment(client, accountId, projectName, deployment, warn) {
  if (!deployment?.id) return deployment;
  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline) {
    let current;
    try {
      current = await client.result(
        "GET",
        `/accounts/${accountId}/pages/projects/${encodeURIComponent(projectName)}/deployments/${deployment.id}`
      );
    } catch {
      return deployment;
    }

    const status = current?.latest_stage?.status;
    if (status === "success") return current;
    if (status === "failure" || status === "canceled") {
      warn(`Pages 部署状态为 ${status}，请到 Cloudflare 控制台查看构建日志`);
      return current;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  warn("等待 Pages 部署完成超时（60s），部署可能仍在进行中，可稍后在控制台确认");
  return deployment;
}
