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
    reporter = new Reporter(dryRun ? "Cloudflare 部署预演（dry-run）" : "Cloudflare 部署结果"),
    commit = {},
  } = options;

  const ctx = createContext(config);
  const runnable = projects.filter((project) => project.enabled !== false);

  for (const project of projects) {
    if (project.enabled === false) {
      log.warn(`项目 ${project.key} 已禁用（enabled: false），跳过`);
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
