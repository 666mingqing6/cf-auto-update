/**
 * Cloudflare Workers 部署实现。
 *
 * 核心 API：PUT /accounts/{account_id}/workers/scripts/{script_name}
 *   multipart/form-data，包含两个部分：
 *     - metadata：JSON，描述入口模块、绑定、兼容性设置
 *     - worker.js：脚本正文
 *
 * 单文件 Worker 有两种形态，必须区分，否则上传成功但运行时报错：
 *   - ES Module（`export default { fetch }`）→ metadata 用 main_module
 *   - Service Worker（`addEventListener('fetch')`）→ metadata 用 body_part
 * 这里通过静态特征自动判断，也可以在配置里用 "module": true/false 强制指定。
 */

import { readFileSync, statSync } from "node:fs";
import { resolveSecretValue } from "./env.mjs";

const MODULE_PART_NAME = "worker.js";

/** 判断是否为 ES Module 形式的 Worker */
export function detectModuleSyntax(code, override) {
  if (typeof override === "boolean") return override;
  return /(^|\n)\s*export\s+(default|\{|const|function|class|async)/.test(code) ||
    /(^|\n)\s*import\s+[^(]/.test(code);
}

/** 构建 multipart metadata 里的 bindings 数组 */
async function buildBindings(project, client, accountId, warn) {
  const bindings = [];

  for (const [name, value] of Object.entries(project.vars ?? {})) {
    bindings.push({ type: "plain_text", name, text: String(value) });
  }

  for (const [name, envName] of Object.entries(project.secrets ?? {})) {
    const resolved = resolveSecretValue(project.name, name, envName);
    if (!resolved) {
      warn(`secret "${name}" 未找到取值（环境变量 ${envName} 为空，CF_SECRETS_JSON 中也没有）→ 本次跳过`);
      continue;
    }
    bindings.push({ type: "secret_text", name, text: resolved.value });
  }

  for (const [name, spec] of Object.entries(project.kv ?? {})) {
    const ref = typeof spec === "string" ? spec : spec?.id ?? spec?.name;
    if (!ref) throw new Error(`项目 "${project.name}" 的 kv.${name} 配置无效`);
    const namespaceId = await client.resolveKvNamespaceId(accountId, String(ref));
    bindings.push({ type: "kv_namespace", name, namespace_id: namespaceId });
  }

  for (const [name, spec] of Object.entries(project.d1 ?? {})) {
    const ref = typeof spec === "string" ? spec : spec?.id ?? spec?.name;
    if (!ref) throw new Error(`项目 "${project.name}" 的 d1.${name} 配置无效`);
    const id = await client.resolveD1DatabaseId(accountId, String(ref));
    bindings.push({ type: "d1", name, id });
  }

  for (const [name, spec] of Object.entries(project.r2 ?? {})) {
    const bucket = typeof spec === "string" ? spec : spec?.bucket ?? spec?.bucket_name;
    if (!bucket) throw new Error(`项目 "${project.name}" 的 r2.${name} 配置无效`);
    bindings.push({ type: "r2_bucket", name, bucket_name: String(bucket) });
  }

  for (const [name, spec] of Object.entries(project.services ?? {})) {
    const service = typeof spec === "string" ? spec : spec?.service;
    if (!service) throw new Error(`项目 "${project.name}" 的 services.${name} 配置无效`);
    const binding = { type: "service", name, service: String(service) };
    if (typeof spec === "object" && spec?.environment) binding.environment = spec.environment;
    bindings.push(binding);
  }

  for (const name of project.ai ?? []) {
    bindings.push({ type: "ai", name });
  }

  for (const item of project.durableObjects ?? []) {
    if (!item?.name || !item?.className) {
      throw new Error(`项目 "${project.name}" 的 durableObjects 每项需要 name 与 className`);
    }
    bindings.push({ type: "durable_object_namespace", name: item.name, class_name: item.className });
  }

  // 逃生通道：任何本工具还没封装的绑定类型，都可以用原始 metadata 片段直接写进来
  for (const item of project.bindings ?? []) {
    if (item && typeof item === "object") bindings.push(item);
  }

  return bindings;
}

/**
 * 部署单个 Worker 项目。
 * @returns {Promise<{detail: string}>}
 */
export async function deployWorker(project, ctx) {
  const { client, accountId, dryRun, warn = () => {} } = ctx;
  const code = readFileSync(project.entryPath, "utf8");
  const size = statSync(project.entryPath).size;
  const isModule = detectModuleSyntax(code, project.module);

  if (size > 10 * 1024 * 1024) {
    throw new Error(`脚本体积 ${(size / 1024 / 1024).toFixed(1)}MB 超过 Workers 免费版 10MB 上限（付费版 25MB）`);
  }

  const bindings = await buildBindings(project, client, accountId, warn);

  const metadata = {
    bindings,
    compatibility_date: project.compatibilityDate,
  };
  if (project.compatibilityFlags?.length) metadata.compatibility_flags = project.compatibilityFlags;
  if (isModule) metadata.main_module = MODULE_PART_NAME;
  else metadata.body_part = MODULE_PART_NAME;
  if (project.observability) metadata.observability = project.observability;

  if (dryRun) {
    return {
      detail: `[dry-run] ${isModule ? "ESM" : "SW"} ${(size / 1024).toFixed(1)}KB，${bindings.length} 个绑定`,
    };
  }

  const form = new FormData();
  // 与 wrangler 保持一致：metadata 部分不带 filename，仅靠 part 名区分
  form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.set(
    MODULE_PART_NAME,
    new Blob([code], { type: isModule ? "application/javascript+module" : "application/javascript" }),
    MODULE_PART_NAME
  );

  const upload = await client.result(
    "PUT",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(project.scriptName)}`,
    { form }
  );

  const extras = [];
  let workersDevUrl = null;

  // workers.dev 子域开关
  if (project.workersDev) {
    try {
      await client.result(
        "POST",
        `/accounts/${accountId}/workers/scripts/${encodeURIComponent(project.scriptName)}/subdomain`,
        { json: { enabled: true, previews_enabled: true } }
      );
      // 顺手取回账户子域，拼出可直接访问的地址，省得用户去控制台找
      const info = await client.result("GET", `/accounts/${accountId}/workers/subdomain`);
      if (info?.subdomain) {
        workersDevUrl = `https://${project.scriptName}.${info.subdomain}.workers.dev`;
        extras.push(workersDevUrl);
      } else {
        extras.push("workers.dev 已开启");
      }
    } catch (error) {
      warn(`开启 workers.dev 子域失败（需要 Workers Scripts:Edit）：${error.message}`);
    }
  }

  // 自定义域名路由
  if (project.routes?.length) {
    const routeResults = await applyRoutes(project, client, warn);
    extras.push(...routeResults);
  }

  // 定时触发器
  if (project.crons?.length) {
    await client.result(
      "PUT",
      `/accounts/${accountId}/workers/scripts/${encodeURIComponent(project.scriptName)}/schedules`,
      { json: { schedules: project.crons.map((cron) => ({ cron })) } }
    );
    extras.push(`${project.crons.length} 个定时触发器`);
  }

  const versionId = upload?.id ? `版本 ${String(upload.id).slice(0, 8)}` : "已上传";
  return {
    detail: [
      `${isModule ? "ESM" : "SW"} ${(size / 1024).toFixed(1)}KB`,
      `${bindings.length} 个绑定`,
      versionId,
      ...extras,
    ].join(" ｜ "),
  };
}

/** 幂等地把 routes 配置写入 zone：已存在同 pattern 就更新，不存在就创建 */
async function applyRoutes(project, client, warn) {
  const results = [];
  for (const route of project.routes) {
    try {
      const zoneId = await client.resolveZoneId(route.zone);
      const existing = await client.result("GET", `/zones/${zoneId}/workers/routes`);
      const hit = (existing ?? []).find((item) => item.pattern === route.pattern);

      if (hit) {
        if (hit.script === project.scriptName) {
          results.push(`路由 ${route.pattern} 已是最新`);
          continue;
        }
        await client.result("PUT", `/zones/${zoneId}/workers/routes/${hit.id}`, {
          json: { pattern: route.pattern, script: project.scriptName },
        });
        results.push(`路由 ${route.pattern} 已更新`);
      } else {
        await client.result("POST", `/zones/${zoneId}/workers/routes`, {
          json: { pattern: route.pattern, script: project.scriptName },
        });
        results.push(`路由 ${route.pattern} 已创建`);
      }
    } catch (error) {
      // 路由失败不应让整个脚本部署回滚（脚本本身已经生效），但要明确告知
      warn(`路由 ${route.pattern} 配置失败：${error.message}`);
      results.push(`路由 ${route.pattern} 失败`);
    }
  }
  return results;
}
