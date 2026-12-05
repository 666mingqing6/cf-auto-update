#!/usr/bin/env node
/**
 * 上游源码自动同步。
 *
 * 解决的核心痛点：你完全照抄了别人的 Worker（比如 cmliu/edgetunnel 的 _worker.js），
 * 不想做任何二次修改，但上游一更新，你就得手动复制粘贴到 Cloudflare 控制台。
 *
 * 这个脚本做的事情：
 *   1. 按 config/projects.json 里声明的 upstream 拉取上游文件；
 *   2. 用内容 sha256 与 .state/upstream.json 里的记录比对，判断是否真的有更新；
 *   3. 有更新就覆盖本地文件（可选保护本地改动），随后立即部署到 Cloudflare；
 *   4. 最后把改动提交回仓库（--commit），让 git 历史成为一份完整的"上游变更日志"。
 *
 * 用法：
 *   node scripts/sync.mjs                 # 同步 + 部署 + 不提交
 *   node scripts/sync.mjs --commit        # 同步 + 部署 + 提交（CI 用）
 *   node scripts/sync.mjs --dry-run       # 只检查上游有没有更新
 *   node scripts/sync.mjs --no-deploy     # 只更新文件，不部署
 *   node scripts/sync.mjs --force         # 忽略本地改动，强制覆盖
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ROOT, loadConfig, repoPath } from "./lib/config.mjs";
import { deployProjects } from "./lib/deploy.mjs";
import { loadDotEnv } from "./lib/env.mjs";
import { git, isGitRepo } from "./lib/git.mjs";
import { Reporter, color, log } from "./lib/log.mjs";
import { getUpstreamState, loadState, saveState, setUpstreamState } from "./lib/state.mjs";

const HELP = `
${color.bold("cf-auto-update sync")} — 同步上游源码并部署

用法: node scripts/sync.mjs [选项]

选项:
  --commit        同步完成后把改动提交并推送到仓库
  --no-deploy     只更新文件，不部署
  --dry-run       只检查上游是否有更新，不写文件、不部署
  --force         忽略本地改动检测，强制用上游内容覆盖
  --only <名称>   只处理指定项目（可重复）
  -h, --help      显示帮助
`.trim();

function parseArgs(argv) {
  const args = { commit: false, deploy: true, dryRun: false, force: false, only: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--commit") args.commit = true;
    else if (token === "--no-deploy") args.deploy = false;
    else if (token === "--dry-run") args.dryRun = true;
    else if (token === "--force") args.force = true;
    else if (token === "--only") args.only.push(argv[++i]);
    else if (token === "-h" || token === "--help") {
      log.plain(HELP);
      process.exit(0);
    } else if (token.startsWith("-")) {
      log.error(`未知参数：${token}`);
      process.exit(2);
    } else {
      args.only.push(token);
    }
  }
  return args;
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** 解析上游默认分支（仅 github 类型且未写 ref 时） */
async function resolveDefaultBranch(repo) {
  const token = process.env.GITHUB_TOKEN;
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "cf-auto-update",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return "main";
    const data = await response.json();
    return data.default_branch || "main";
  } catch {
    return "main";
  }
}

async function resolveUpstream(project) {
  const upstream = project.upstream;
  if (upstream.type === "url") {
    return { url: upstream.url, target: upstream.target ?? defaultTarget(project) };
  }
  if (upstream.type === "github") {
    const ref = upstream.ref || (await resolveDefaultBranch(upstream.repo));
    const url = `https://raw.githubusercontent.com/${upstream.repo}/${ref}/${String(upstream.path).replace(/^\/+/, "")}`;
    return { url, target: upstream.target ?? defaultTarget(project) };
  }
  throw new Error(`项目 "${project.name}" 的 upstream.type 不支持：${upstream.type}`);
}

function defaultTarget(project) {
  return project.type === "worker" ? project.entry : project.source;
}

async function fetchUpstream(url) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "cf-auto-update",
      "Cache-Control": "no-cache",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`拉取上游失败（HTTP ${response.status}）：${url}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) throw new Error(`上游文件为空：${url}`);
  // 防止把 404 页面当成代码写进仓库
  if (/^text\/html/.test(response.headers.get("content-type") ?? "") && project_isCode(url)) {
    throw new Error(`上游返回了 HTML 页面而不是源码（可能是仓库/分支/路径写错）：${url}`);
  }
  return { buffer, etag: response.headers.get("etag") };
}

// 简单判断：上游期望是代码/zip，却拿到 HTML，几乎一定是路径错误
function project_isCode(url) {
  return /\.(js|mjs|ts|zip)$/i.test(new URL(url).pathname);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadDotEnv(ROOT);

  log.blank();
  log.plain(color.bold("cf-auto-update sync") + color.gray(`  ${new Date().toISOString()}`));

  const config = loadConfig({ requireFiles: false });
  const state = loadState();

  let targets = config.projects.filter((project) => project.upstream);
  if (args.only.length > 0) {
    targets = targets.filter((project) => args.only.includes(project.name) || args.only.includes(project.key));
  }

  if (targets.length === 0) {
    log.info("没有任何项目声明了 upstream，无需同步");
    return;
  }

  log.info(`检查 ${targets.length} 个项目的上游更新`);

  const changed = [];

  for (const project of targets) {
    const label = `${color.bold(project.name)} ${color.gray(`(${project.upstream.type})`)}`;
    log.plain("");
    log.plain(`${color.cyan("◆")} ${label}`);

    try {
      const { url, target } = await resolveUpstream(project);
      log.detail(url);

      const { buffer, etag } = await fetchUpstream(url);
      const remoteHash = sha256(buffer);
      const previous = getUpstreamState(state, project.key);

      if (!args.force && previous?.sha256 === remoteHash) {
        log.ok("  上游无变化");
        continue;
      }

      const targetPath = resolve(ROOT, target);
      const exists = existsSync(targetPath);
      const localHash = exists ? sha256(readFileSync(targetPath)) : null;

      // 本地被改过（与上次同步内容不一致），且未加 --force → 默认不覆盖，保护用户改动
      const strategy = project.upstream.strategy ?? "overwrite";
      const localModified =
        exists && previous?.localSha256 && previous.localSha256 !== localHash;

      if (localModified && strategy === "keep-local" && !args.force) {
        log.warn(`  本地文件已被修改且策略为 keep-local，跳过覆盖：${target}`);
        continue;
      }
      if (localModified && !args.force) {
        log.warn(`  检测到本地改动，将按 overwrite 策略覆盖：${target}`);
      }

      const before = previous?.sha256 ? previous.sha256.slice(0, 8) : "首次同步";
      log.ok(`  上游已更新（${before} → ${remoteHash.slice(0, 8)}，${(buffer.length / 1024).toFixed(1)}KB）`);

      if (args.dryRun) {
        log.info("  dry-run：不写入文件");
        continue;
      }

      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, buffer);
      log.ok(`  已写入 ${target}`);

      setUpstreamState(state, project.key, {
        sha256: remoteHash,
        localSha256: remoteHash,
        target,
        url,
        etag: etag ?? undefined,
        syncedAt: new Date().toISOString(),
      });

      changed.push(project);
    } catch (error) {
      log.error(`  同步失败：${error.message}`);
      process.exitCode = 1;
    }
  }

  if (args.dryRun || changed.length === 0) {
    if (changed.length === 0 && !args.dryRun) log.info("\n所有项目均为最新，无需部署");
    return;
  }

  saveState(state);

  // 先部署，再提交：部署失败就不提交，下次运行会自动重试，避免仓库里留下"未生效"的版本
  if (args.deploy) {
    const reporter = await deployProjects(changed, {
      config,
      commit: {
        hash: process.env.GITHUB_SHA || undefined,
        message: `sync upstream: ${changed.map((p) => p.name).join(", ")}`,
      },
    });
    reporter.flush();

    if (reporter.failed.length > 0) {
      log.error("存在部署失败的项目，本次不提交，修复后重跑即可");
      process.exitCode = 1;
      return;
    }
  }

  if (args.commit) {
    commitChanges(changed);
  } else {
    log.info("已更新本地文件（未提交，如需提交请加 --commit）");
  }
}

function commitChanges(changed) {
  if (!isGitRepo()) {
    log.warn("当前目录不是 git 仓库，跳过提交");
    return;
  }

  if (!git(["config", "user.name"], { allowFailure: true })) {
    git(["config", "user.name", "github-actions[bot]"]);
  }
  if (!git(["config", "user.email"], { allowFailure: true })) {
    git(["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
  }

  const paths = [
    ...changed.map((project) => repoPath(resolve(ROOT, project.upstream.target ?? defaultTarget(project)))),
    ".state/upstream.json",
  ];

  git(["add", "--", ...paths]);
  const staged = git(["diff", "--cached", "--name-only"], { allowFailure: true }) ?? "";
  if (!staged.trim()) {
    log.info("没有需要提交的改动");
    return;
  }

  const message = `chore(sync): 同步上游更新 ${changed.map((p) => p.name).join(", ")}`;
  git(["commit", "-m", message]);
  log.ok(`已提交：${message}`);

  const pushed = git(["push"], { allowFailure: true });
  if (pushed === null) {
    log.warn("git push 失败（可能是权限不足或分支受保护），改动已保留在本地提交中");
  } else {
    log.ok("已推送到远端仓库");
  }
}

main().catch((error) => {
  log.blank();
  log.error(error.message);
  if (process.env.DEBUG) console.error(error);
  process.exit(1);
});
