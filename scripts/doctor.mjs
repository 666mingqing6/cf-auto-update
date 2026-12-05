#!/usr/bin/env node
/**
 * 体检工具：验证 API Token 有效性、逐项探测权限、检查项目是否已存在。
 *
 * 这是排查"为什么部署失败"的第一站。它会明确告诉你缺哪一个权限，
 * 而不是让 Cloudflare 返回一句含糊的 "Authentication error"。
 *
 * 用法：node scripts/doctor.mjs
 */

import { loadConfig, ROOT } from "./lib/config.mjs";
import { CfClient } from "./lib/cf.mjs";
import { loadDotEnv, resolveAccountToken } from "./lib/env.mjs";
import { color, log } from "./lib/log.mjs";

/**
 * 每一项对应一个 API 调用，失败时能定位到具体缺少的 Token 权限。
 * permission 字段就是 Cloudflare 控制台里权限下拉框的英文名。
 */
const CHECKS = [
  {
    id: "token",
    label: "Token 有效性",
    permission: "—（Token 自校验）",
    run: (client) => client.request("GET", "/user/tokens/verify"),
    assert: (body) => body?.result?.status === "active",
    failHint: "Token 无效、已过期或被吊销，请到 Cloudflare 控制台重新生成",
  },
  {
    id: "accounts",
    label: "读取账户列表",
    permission: "Account Settings:Read",
    run: (client) => client.request("GET", "/accounts", { query: { per_page: 5 } }),
    failHint: "无法读取账户列表。若已在 accounts.json 里填了 accountId，此项不影响部署",
  },
  {
    id: "workers",
    label: "读取 Workers 脚本",
    permission: "Workers Scripts:Read",
    run: (client, accountId) =>
      client.request("GET", `/accounts/${accountId}/workers/scripts`, { query: { per_page: 1 } }),
    failHint: "部署 Worker 必需：Workers Scripts:Edit（读+写）",
  },
  {
    id: "pages",
    label: "读取 Pages 项目",
    permission: "Cloudflare Pages:Read",
    run: (client, accountId) =>
      client.request("GET", `/accounts/${accountId}/pages/projects`, { query: { per_page: 1 } }),
    failHint: "部署 Pages 必需：Cloudflare Pages:Edit（读+写）",
  },
  {
    id: "kv",
    label: "读取 KV 命名空间",
    permission: "Workers KV Storage:Read",
    run: (client, accountId) =>
      client.request("GET", `/accounts/${accountId}/storage/kv/namespaces`, { query: { per_page: 1 } }),
    failHint: "仅当用 KV 名称（而非 ID）做绑定时必需",
    optional: true,
  },
  {
    id: "d1",
    label: "读取 D1 数据库",
    permission: "D1:Read",
    run: (client, accountId) =>
      client.request("GET", `/accounts/${accountId}/d1/database`, { query: { per_page: 1 } }),
    failHint: "仅当用 D1 名称（而非 ID）做绑定时必需",
    optional: true,
  },
  {
    id: "r2",
    label: "读取 R2 存储桶",
    permission: "Workers R2 Storage:Read",
    run: (client, accountId) =>
      client.request("GET", `/accounts/${accountId}/r2/buckets`, { query: { per_page: 1 } }),
    failHint: "仅当使用 R2 绑定时必需",
    optional: true,
  },
  {
    id: "zones",
    label: "读取域名列表",
    permission: "Zone:Read",
    run: (client) => client.request("GET", "/zones", { query: { per_page: 1 } }),
    failHint: "仅当配置了自定义域名 routes 时必需",
    optional: true,
  },
];

function statusBadge(ok, optional) {
  if (ok) return color.green("✔ 可用");
  return optional ? color.yellow("– 不可用") : color.red("✖ 失败");
}

function pad(text, width) {
  const str = String(text);
  let w = 0;
  for (const ch of str) w += /[\u4e00-\u9fa5\uff00-\uff60]/.test(ch) ? 2 : 1;
  return str + " ".repeat(Math.max(0, width - w));
}

function widthOf(text) {
  let w = 0;
  for (const ch of String(text)) w += /[\u4e00-\u9fa5\uff00-\uff60]/.test(ch) ? 2 : 1;
  return w;
}

async function main() {
  loadDotEnv(ROOT);
  const config = loadConfig({ requireFiles: false });

  log.blank();
  log.plain(color.bold("cf-auto-update doctor") + color.gray("  Cloudflare 凭据与权限体检"));
  log.blank();

  const missingPermissions = new Set();
  const accountStatus = new Map();

  for (const accountKey of config.accountKeys) {
    const account = config.accounts[accountKey];
    log.plain(`${color.cyan("◆")} 账户 ${color.bold(accountKey)}${account.label ? color.gray(`（${account.label}）`) : ""}`);

    let tokenInfo;
    try {
      tokenInfo = resolveAccountToken(account, accountKey, config.accountKeys.length);
      log.detail(`Token 来源：${tokenInfo.source}`);
    } catch (error) {
      log.error(`  ${error.message}`);
      accountStatus.set(accountKey, { client: null, accountId: null });
      continue;
    }

    const client = new CfClient({ token: tokenInfo.token, label: accountKey });

    let accountId = account.accountId ?? null;
    if (!accountId) {
      try {
        accountId = await client.resolveAccountId(null);
        log.detail(`自动探测到 accountId：${accountId}`);
      } catch (error) {
        log.warn(`  无法自动探测 accountId：${error.message}`);
      }
    } else {
      log.detail(`accountId：${accountId}`);
    }

    accountStatus.set(accountKey, { client, accountId });

    const rows = [];
    for (const check of CHECKS) {
      if (check.id !== "token" && !accountId) {
        rows.push({ check, ok: null, note: "缺少 accountId，无法检测" });
        continue;
      }
      try {
        const body = await check.run(client, accountId);
        const ok = check.assert ? check.assert(body) : true;
        rows.push({ check, ok, note: ok ? "" : check.failHint });
        if (!ok && !check.optional) missingPermissions.add(check.permission);
      } catch (error) {
        const isAuthIssue = error.status === 401 || error.status === 403;
        rows.push({
          check,
          ok: false,
          note: isAuthIssue ? check.failHint : error.message,
        });
        if (!check.optional) missingPermissions.add(check.permission);
      }
    }

    log.blank();
    const headers = ["检查项", "所需权限", "状态", "说明"];
    const body = rows.map((row) => [
      row.check.label,
      row.check.permission,
      row.ok === null ? color.gray("? 跳过") : statusBadge(row.ok, row.check.optional),
      row.note ?? "",
    ]);
    const widths = headers.map((h, i) =>
      Math.max(widthOf(h), ...body.map((line) => widthOf(stripAnsi(line[i]))))
    );
    log.plain("  " + headers.map((h, i) => pad(h, widths[i])).join("  "));
    log.plain("  " + color.gray(widths.map((w) => "─".repeat(w)).join("  ")));
    for (const line of body) {
      log.plain(
        "  " + line.map((cell, i) => pad(cell, widths[i] + (widthOf(cell) - widthOf(stripAnsi(cell))))).join("  ")
      );
    }
    log.blank();
  }

  // ---------- 项目状态 ----------
  log.plain(color.cyan("◆") + ` 项目状态（${config.projects.length} 个）`);
  log.blank();

  for (const project of config.projects) {
    const status = accountStatus.get(project.accountKey);
    if (!status?.client || !status.accountId) {
      log.plain(`  ${pad(project.name, 24)} ${color.gray("无法检查（账户不可用）")}`);
      continue;
    }
    const { client, accountId } = status;
    try {
      if (project.type === "worker") {
        const script = await client.result(
          "GET",
          `/accounts/${accountId}/workers/scripts/${encodeURIComponent(project.scriptName)}`
        ).catch((error) => {
          if (error.status === 404) return null;
          throw error;
        });
        log.plain(
          `  ${pad(project.name, 24)} ${script ? color.green("已存在") : color.yellow("尚未创建")} ${color.gray(`worker / ${project.scriptName}`)}`
        );
      } else {
        const pagesProject = await client
          .result("GET", `/accounts/${accountId}/pages/projects/${encodeURIComponent(project.projectName)}`)
          .catch((error) => {
            if (error.status === 404) return null;
            throw error;
          });
        log.plain(
          `  ${pad(project.name, 24)} ${pagesProject ? color.green("已存在") : color.yellow("尚未创建")} ${color.gray(`pages / ${project.projectName}`)}`
        );
      }
    } catch (error) {
      log.plain(`  ${pad(project.name, 24)} ${color.red("检查失败")} ${color.gray(error.message)}`);
    }
  }

  // ---------- 结论 ----------
  log.blank();
  if (missingPermissions.size === 0) {
    log.ok("核心权限齐全，可以开始部署");
  } else {
    log.error("缺少以下核心权限，请到 Cloudflare 控制台补充：");
    for (const permission of missingPermissions) log.plain(`    - ${permission}`);
    log.plain("");
    log.info("路径：Cloudflare 控制台 → 我的个人资料 → API 令牌 → 编辑该令牌 → 添加权限");
  }

  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    const { appendFileSync } = await import("node:fs");
    const lines = [
      "## Cloudflare 凭据体检",
      "",
      missingPermissions.size === 0
        ? "✅ 核心权限齐全"
        : `❌ 缺少权限：${[...missingPermissions].join("、")}`,
      "",
    ];
    appendFileSync(summary, `${lines.join("\n")}\n`);
  }
}

function stripAnsi(text) {
  return String(text).replace(/\u001b\[[0-9;]*m/g, "");
}

main().catch((error) => {
  log.error(error.message);
  if (process.env.DEBUG) console.error(error);
  process.exit(1);
});
