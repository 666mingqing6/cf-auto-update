/**
 * 部署编排：按账户复用 API 客户端，逐个部署，单个失败不影响其余项目。
 */

import { CfClient } from "./cf.mjs";
import { resolveAccountToken } from "./env.mjs";
import { Reporter, color, log } from "./log.mjs";
import { deployPages } from "./pages.mjs";
import { deployWorker } from "./workers.mjs";

export function createContext(config) {
  const clients = new Map();
  const accountIds = new Map();

  const getClient = (accountKey) => {
    if (clients.has(accountKey)) return clients.get(accountKey);
    const account = config.accounts[accountKey];
    const { token, source } = resolveAccountToken(account, accountKey, config.accountKeys.length);
    const client = new CfClient({ token, label: accountKey });
    client.credentialSource = source;
    clients.set(accountKey, client);
    return client;
  };

  return { config, getClient, accountIds };
}

export async function deployProjects(projects, options = {}) {
  const {
    config,
    dryRun = false,
    failFast = false,
    ensureMissing = false,
    reporter = new Reporter(dryRun ? "Cloudflare 部署预演（dry-run）" : "Cloudflare 部署结果"),
    commit = {},
  } = options;

  const ctx = createContext(config);
  let runnable = projects.filter((project) => project.enabled !== false);

  for (const project of projects) {
    if (project.enabled === false) {
      log.warn(`项目 ${project.key} 已禁用（enabled: false），跳过`);
    }
  }

  // 增量部署只按"文件/配置变化"选项目，会漏掉两类情况：
  //   1. 项目在配置里声明了，但 Cloudflare 上从未创建过（首次部署时没凭据、或上次失败）；
  //   2. 账户配置变更导致目标账户换了。
  // 因此这里做一次存在性检查，把"声明了但线上没有"的项目补进来。
  if (ensureMissing) {
    const missing = await findMissingProjects(config, ctx);
    const known = new Set(runnable.map((project) => project.key));
    const extra = missing.filter((project) => !known.has(project.key));
    if (extra.length > 0) {
      log.info(`检测到 ${extra.length} 个项目在 Cloudflare 上尚不存在，自动补建：${extra.map((p) => p.name).join("、")}`);
      runnable = [...runnable, ...extra];
    }
  }

  if (runnable.length === 0) {
    log.info("没有需要部署的项目");
    return reporter;
  }

  log.step(`开始部署 ${runnable.length} 个项目${dryRun ? "（dry-run，不会真正写入 Cloudflare）" : ""}`);

  for (const project of runnable) {
    const label = `${project.type === "worker" ? "Worker" : "Pages"} ${color.bold(project.name)} ${color.gray(`@${project.accountKey}`)}`;
    log.plain("");
    log.plain(`${color.cyan("◆")} ${label}`);

    const startedAt = Date.now();
    try {
      const client = ctx.getClient(project.accountKey);
      const accountId = await client.resolveAccountId(project.account.accountId);

      const workerCtx = {
        client,
        accountId,
        dryRun,
        warn: (msg) => log.warn(`  ${msg}`),
        commit,
      };

      const result =
        project.type === "worker"
          ? await deployWorker(project, workerCtx)
          : await deployPages(project, workerCtx);

      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      log.ok(`  ${result.detail} ${color.gray(`(${elapsed}s)`)}`);
      reporter.add({
        project: project.name,
        type: project.type === "worker" ? "Worker" : "Pages",
        account: project.accountKey,
        ok: true,
        detail: `${result.detail}（${elapsed}s）`,
      });
    } catch (error) {
      const description = typeof error.describe === "function" ? error.describe() : error.message;
      log.error(`  部署失败：${description.split("\n")[0]}`);
      for (const line of description.split("\n").slice(1)) log.error(line);

      reporter.add({
        project: project.name,
        type: project.type === "worker" ? "Worker" : "Pages",
        account: project.accountKey,
        ok: false,
        detail: description.replace(/\n/g, " ").slice(0, 400),
      });

      if (failFast) {
        log.error("已启用 --fail-fast，中止后续部署");
        break;
      }
    }
  }

  return reporter;
}

/**
 * 找出"配置里声明了、但 Cloudflare 上还不存在"的项目。
 *
 * 这是增量部署的安全网：只靠文件/配置差异判断会漏掉"首次部署时没有凭据"、
 * "上次部署失败"这类情况——项目在配置里启用了，却从未真正创建。
 * 每个账户两次列表调用，失败时降级为不补建并给出警告。
 */
async function findMissingProjects(config, ctx) {
  const byAccount = new Map();
  for (const project of config.projects) {
    if (project.enabled === false) continue;
    const list = byAccount.get(project.accountKey) ?? [];
    list.push(project);
    byAccount.set(project.accountKey, list);
  }

  const missing = [];
  for (const [accountKey, list] of byAccount) {
    try {
      const client = ctx.getClient(accountKey);
      const accountId = await client.resolveAccountId(config.accounts[accountKey]?.accountId);
      const [scripts, pages] = await Promise.all([
        client.paginate(`/accounts/${accountId}/workers/scripts`, { perPage: 100 }),
        // Pages 列表接口的 per_page 上限是 10，传大了会返回 400
        client.paginate(`/accounts/${accountId}/pages/projects`, { perPage: 10 }),
      ]);

      const scriptIds = new Set((scripts ?? []).map((item) => item.id));
      const pageNames = new Set((pages ?? []).map((item) => item.name));

      for (const project of list) {
        const exists =
          project.type === "worker" ? scriptIds.has(project.scriptName) : pageNames.has(project.projectName);
        if (!exists) missing.push(project);
      }
    } catch (error) {
      log.warn(`无法检查账户 ${accountKey} 下已存在的项目（${error.message}），本次跳过补建检查`);
    }
  }
  return missing;
}
