#!/usr/bin/env node
/**
 * 离线校验：不访问 Cloudflare，只检查配置结构、文件是否存在、Token 环境变量是否就位。
 * 适合在提交前跑一遍，避免把错误配置推到 main 分支才发现。
 *
 * 用法：node scripts/validate.mjs
 */

import { existsSync, statSync } from "node:fs";
import { loadConfig, repoPath, ROOT } from "./lib/config.mjs";
import { loadDotEnv, resolveAccountToken } from "./lib/env.mjs";
import { color, log } from "./lib/log.mjs";

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)}MB`;
}

function main() {
  loadDotEnv(ROOT);

  log.blank();
  log.plain(color.bold("cf-auto-update validate"));
  log.blank();

  let config;
  try {
    config = loadConfig({ requireFiles: true });
  } catch (error) {
    log.error(error.message);
    process.exit(1);
  }

  log.ok(`配置结构合法：${config.accountKeys.length} 个账户，${config.workers.length} 个 Worker，${config.pages.length} 个 Pages`);
  for (const warning of config.warnings ?? []) log.warn(warning);

  log.blank();
  for (const project of config.projects) {
    const target = project.type === "worker" ? project.entryPath : project.sourcePath;
    const stat = existsSync(target) ? statSync(target) : null;
    const size = !stat ? "缺失" : stat.isDirectory() ? "目录" : humanSize(stat.size);
    const upstream = project.upstream
      ? project.upstream.type === "github"
        ? `${project.upstream.repo}${project.upstream.path ? `/${project.upstream.path}` : ""}`
        : project.upstream.url
      : "—";

    log.plain(
      `  ${project.type === "worker" ? "◇" : "◆"} ${project.name.padEnd(22)} ${String(project.accountKey).padEnd(10)} ${String(size).padEnd(9)} ${color.gray(repoPath(target))}`
    );
    log.plain(`    ${color.gray(`上游: ${upstream}`)}`);
  }

  log.blank();
  let missingToken = 0;
  for (const accountKey of config.accountKeys) {
    try {
      const { source } = resolveAccountToken(config.accounts[accountKey], accountKey, config.accountKeys.length);
      log.ok(`账户 ${accountKey} 的 Token 已就位（来源 ${source}）`);
    } catch (error) {
      missingToken += 1;
      log.warn(error.message);
    }
  }

  if (missingToken > 0) {
    log.blank();
    log.info("本地调试可把 Token 写进 .env.local（已在 .gitignore 中，不会被提交）；CI 中请配置 GitHub Secrets");
  }

  log.blank();
  log.ok("校验完成");
}

main();
