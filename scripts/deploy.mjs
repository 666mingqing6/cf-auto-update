#!/usr/bin/env node
/**
 * 部署入口。
 *
 * 用法：
 *   node scripts/deploy.mjs                     # 本地：部署全部项目
 *   node scripts/deploy.mjs --all               # 强制部署全部
 *   node scripts/deploy.mjs --project edgetunnel
 *   node scripts/deploy.mjs --project worker:edgetunnel --project pages:blog
 *   node scripts/deploy.mjs --dry-run           # 只做校验与绑定解析，不写入 Cloudflare
 *
 * CI 中（GitHub Actions）会自动进入"增量模式"：根据本次 push 改动的文件推断需要部署的项目。
 */

import { loadConfig, selectProjects, ROOT } from "./lib/config.mjs";
import { deployProjects } from "./lib/deploy.mjs";
import { hasAnyCredential, loadDotEnv } from "./lib/env.mjs";
import { changedPaths, projectsAffectedByPaths } from "./lib/git.mjs";
import { Reporter, color, log, writeSummary } from "./lib/log.mjs";

const HELP = `
${color.bold("cf-auto-update")} — Cloudflare 多账户 / 多项目自动部署

用法: node scripts/deploy.mjs [选项]

选项:
  --all                 部署全部项目（忽略变更检测）
  --project <名称>      只部署指定项目，可重复；支持 "worker:名称" / "pages:名称"
  --dry-run             只校验配置与绑定，不真正写入 Cloudflare
  --fail-fast           任一项目失败即中止
  --before <sha>        指定比较基线（默认取环境变量 BEFORE_SHA）
  --after <sha>         指定目标提交（默认取环境变量 GITHUB_SHA）
  -h, --help            显示帮助
`.trim();

function parseArgs(argv) {
  const args = { projects: [], all: false, dryRun: false, failFast: false, before: null, after: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    switch (token) {
      case "--all":
        args.all = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--fail-fast":
        args.failFast = true;
        break;
      case "--project":
      case "-p":
        args.projects.push(argv[++i]);
        break;
      case "--before":
        args.before = argv[++i];
        break;
      case "--after":
        args.after = argv[++i];
        break;
      case "-h":
      case "--help":
        log.plain(HELP);
        process.exit(0);
        break;
      default:
        if (token.startsWith("-")) {
          log.error(`未知参数：${token}`);
          log.plain(HELP);
          process.exit(2);
        }
        args.projects.push(token);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadDotEnv(ROOT);

  log.blank();
  log.plain(color.bold("cf-auto-update") + color.gray(`  ${new Date().toISOString()}`));
  log.plain(color.gray(`仓库根目录: ${ROOT}`));

  const config = loadConfig();
  log.info(`已加载配置：${config.accountKeys.length} 个账户，${config.workers.length} 个 Worker，${config.pages.length} 个 Pages`);

  let targets;
  let modeNote = "";

  if (args.all) {
    targets = config.projects;
    modeNote = "强制全量部署（--all）";
  } else if (args.projects.length > 0) {
    targets = args.projects.flatMap((selector) => selectProjects(config, selector));
    modeNote = `手动指定项目（${args.projects.join(", ")}）`;
  } else {
    const before = args.before ?? process.env.BEFORE_SHA ?? process.env.GITHUB_EVENT_BEFORE ?? "";
    const after = args.after ?? process.env.GITHUB_SHA ?? "";
    const isCiPush = process.env.GITHUB_EVENT_NAME === "push";

    if (isCiPush && before) {
      const { paths, reason } = changedPaths(before, after);
      if (paths === null) {
        targets = config.projects;
        modeNote = `全量部署（${reason}）`;
      } else if (paths.length === 0) {
        targets = [];
        modeNote = "本次提交没有文件变更";
      } else {
        const { projects, reason: configReason } = projectsAffectedByPaths(config, paths, before);
        targets = projects;
        modeNote = configReason
          ? configReason
          : `增量部署：${paths.length} 个文件变更 → ${projects.length} 个项目`;
      }
    } else {
      targets = config.projects;
      modeNote = "本地运行，默认全量部署（CI 中会启用增量检测）";
    }
  }

  // 去重（多个 --project 可能命中同一个）
  targets = [...new Map(targets.map((project) => [project.key, project])).values()];

  // 自动增量模式下额外做"缺失项目补建"：配置里启用了但 Cloudflare 上没有的，一并部署。
  // 显式 --all / --project 时严格按用户意图执行，不擅自扩大范围。
  const ensureMissing = !args.all && args.projects.length === 0;

  log.info(modeNote);

  if (targets.length === 0 && !ensureMissing) {
    log.ok("没有需要部署的项目，退出");
    new Reporter().flush();
    return;
  }

  // 新仓库首次 push 时还没有配置 Secrets，此时跳过而不是报错，避免一片红叉掩盖真实问题
  if (!hasAnyCredential(config)) {
    log.blank();
    log.warn("未检测到任何 Cloudflare API Token，本次跳过部署");
    log.info("配置方法：仓库 Settings → Secrets and variables → Actions → 新建 CF_TOKENS_JSON");
    log.info('内容形如 {"main":"你的Token"}，详见 docs/api-token.md');
    writeSummary(
      [
        "## 已跳过部署：未配置 Cloudflare 凭据",
        "",
        "请先在本仓库的 **Settings → Secrets and variables → Actions** 中添加 `CF_TOKENS_JSON`，",
        '内容形如 `{"main":"你的 API Token"}`。',
        "",
        "所需权限见 [docs/api-token.md](../blob/main/docs/api-token.md)。",
      ].join("\n")
    );
    return;
  }

  if (targets.length === 0) {
    log.info("没有文件变更，将检查是否有尚未创建的项目");
  } else {
    log.plain("");
    for (const project of targets) {
      log.plain(`  ${color.gray("◇")} ${project.name} ${color.gray(`(${project.type}, ${project.accountKey})`)}`);
    }
  }

  const reporter = await deployProjects(targets, {
    config,
    dryRun: args.dryRun,
    failFast: args.failFast,
    ensureMissing,
    commit: {
      hash: process.env.GITHUB_SHA || undefined,
      message: process.env.DEPLOY_COMMIT_MESSAGE || undefined,
    },
  });

  reporter.flush();

  if (reporter.failed.length > 0) {
    log.error(`${reporter.failed.length} 个项目部署失败`);
    process.exitCode = 1;
  } else {
    log.ok("全部项目部署成功");
  }
}

main().catch((error) => {
  log.blank();
  log.error(error.message);
  if (process.env.DEBUG) console.error(error);
  process.exit(1);
});
