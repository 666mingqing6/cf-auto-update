/**
 * 读取并校验 config/accounts.json 与 config/projects.json，产出"已归一化"的项目对象。
 *
 * 归一化后的字段（供 deploy / sync 使用）：
 *   type        "worker" | "pages"
 *   key         "worker:edgetunnel" 形式的唯一键
 *   accountKey  accounts.json 里的键名
 *   account     accounts.json 里的账户条目
 *   entryPath   Worker 入口文件绝对路径（pages 为 null）
 *   sourcePath  Pages 的 zip 或目录绝对路径（worker 为 null）
 *   paths       该项目在仓库中占用的路径（用于"改了哪些文件 → 部署哪些项目"的映射）
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CONFIG_DIR = resolve(ROOT, "config");

/** 仓库内相对路径，统一使用 POSIX 分隔符 */
export function repoPath(absPath) {
  const rel = relative(ROOT, absPath);
  return rel.split(sep).join("/");
}

function readJsonFile(file, label) {
  if (!existsSync(file)) {
    throw new Error(`缺少配置文件：${repoPath(file)}（${label}）`);
  }
  const text = readFileSync(file, "utf8").trim();
  if (!text) throw new Error(`配置文件为空：${repoPath(file)}`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`配置文件不是合法 JSON：${repoPath(file)}\n  ${error.message}`);
  }
}

const SCRIPT_NAME_RE = /^[a-zA-Z0-9_-]{1,63}$/;

/**
 * @param {{ requireFiles?: boolean }} options requireFiles=false 时只做结构校验（validate.mjs 用）
 */
export function loadConfig({ requireFiles = true } = {}) {
  const accountsRaw = readJsonFile(resolve(CONFIG_DIR, "accounts.json"), "账户定义");
  const projectsRaw = readJsonFile(resolve(CONFIG_DIR, "projects.json"), "项目清单");

  const errors = [];
  const warnings = [];

  // ---------- 账户 ----------
  const accounts = accountsRaw.accounts ?? accountsRaw;
  if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) {
    throw new Error("config/accounts.json 格式错误：需要一个 accounts 对象，形如 {\"accounts\":{\"main\":{...}}}");
  }
  const accountKeys = Object.keys(accounts);
  if (accountKeys.length === 0) throw new Error("config/accounts.json 里没有任何账户");

  for (const [key, account] of Object.entries(accounts)) {
    if (!/^[a-z0-9_-]+$/i.test(key)) {
      errors.push(`账户键名 "${key}" 只能包含字母、数字、下划线和短横线（会用于生成环境变量名）`);
    }
    if (!account || typeof account !== "object") {
      errors.push(`账户 "${key}" 必须是对象`);
      continue;
    }
    if (account.accountId && !/^[a-f0-9]{32}$/i.test(account.accountId)) {
      warnings.push(`账户 "${key}" 的 accountId 看起来不是标准的 32 位十六进制，请确认`);
    }
  }

  // ---------- 项目 ----------
  const workersRaw = Array.isArray(projectsRaw.workers) ? projectsRaw.workers : [];
  const pagesRaw = Array.isArray(projectsRaw.pages) ? projectsRaw.pages : [];
  if (workersRaw.length === 0 && pagesRaw.length === 0) {
    errors.push("config/projects.json 里 workers 和 pages 都为空，没有可部署的项目");
  }

  const workers = [];
  const pages = [];
  const seen = new Set();

  const pushProject = (raw, type, list) => {
    const where = `${type === "worker" ? "workers" : "pages"}[] 中第 ${list.length + 1} 项`;

    if (!raw || typeof raw !== "object") {
      errors.push(`${where} 必须是对象`);
      return;
    }
    if (!raw.name || typeof raw.name !== "string") {
      errors.push(`${where} 缺少 name`);
      return;
    }
    const name = raw.name.trim();
    const key = `${type}:${name}`;
    if (seen.has(key)) {
      errors.push(`项目名重复：${key}`);
      return;
    }
    seen.add(key);

    const accountKey = raw.account;
    if (!accountKey) {
      errors.push(`项目 "${name}" 缺少 account 字段（用于指定部署到哪个 Cloudflare 账户）`);
    } else if (!accounts[accountKey]) {
      errors.push(`项目 "${name}" 引用了不存在的账户 "${accountKey}"，可用账户：${accountKeys.join(", ")}`);
    }

    const project = {
      type,
      name,
      key,
      accountKey,
      account: accounts[accountKey] ?? {},
      enabled: raw.enabled !== false,
      upstream: raw.upstream ?? null,
      paths: [],
      raw,
    };

    if (type === "worker") {
      const entry = raw.entry || `workers/${name}/_worker.js`;
      const entryPath = resolve(ROOT, entry);
      project.entry = entry;
      project.entryPath = entryPath;
      project.scriptName = raw.scriptName || name;
      project.module = raw.module; // undefined = 自动判断
      project.compatibilityDate = raw.compatibilityDate || "2024-09-23";
      project.compatibilityFlags = raw.compatibilityFlags ?? [];
      project.vars = raw.vars ?? {};
      project.secrets = raw.secrets ?? {};
      project.kv = raw.kv ?? {};
      project.d1 = raw.d1 ?? {};
      project.r2 = raw.r2 ?? {};
      project.services = raw.services ?? {};
      project.ai = raw.ai ?? [];
      project.durableObjects = raw.durableObjects ?? [];
      project.bindings = raw.bindings ?? [];
      project.routes = raw.routes ?? [];
      project.crons = raw.crons ?? [];
      project.workersDev = raw.workersDev ?? false;
      project.observability = raw.observability ?? null;
      project.assets = raw.assets ?? null;

      if (!SCRIPT_NAME_RE.test(project.scriptName)) {
        errors.push(`项目 "${name}" 的 scriptName "${project.scriptName}" 不合法（仅允许字母、数字、- 和 _）`);
      }
      if (requireFiles && !existsSync(entryPath)) {
        errors.push(`项目 "${name}" 的入口文件不存在：${entry}`);
      }
      if (requireFiles && existsSync(entryPath)) {
        const stat = statSync(entryPath);
        if (stat.isDirectory()) {
          errors.push(`项目 "${name}" 的入口 "${entry}" 是目录；多文件 Worker 请先合并为单文件，或使用 upstream 目录同步（见文档）`);
        }
      }
      project.paths = unique([dirname(repoPath(entryPath)), repoPath(entryPath)]);
      if (project.upstream?.target) project.paths.push(project.upstream.target);
    } else {
      const source = raw.source || `pages/${name}/dist.zip`;
      const sourcePath = resolve(ROOT, source);
      project.source = source;
      project.sourcePath = sourcePath;
      project.projectName = raw.projectName || name;
      project.branch = raw.branch || raw.productionBranch || "main";
      project.productionBranch = raw.productionBranch || "main";
      project.createIfMissing = raw.createIfMissing !== false;

      if (requireFiles && !existsSync(sourcePath)) {
        errors.push(`项目 "${name}" 的源文件不存在：${source}（应为 dist.zip 或静态目录）`);
      }
      project.paths = unique([dirname(repoPath(sourcePath)), repoPath(sourcePath)]);
      if (project.upstream?.target) project.paths.push(project.upstream.target);
    }

    // ---------- upstream 通用校验 ----------
    if (project.upstream) {
      const up = project.upstream;
      if (up.type === "github") {
        if (!up.repo || !up.path) errors.push(`项目 "${name}" 的 upstream 需要 repo 与 path 字段`);
      } else if (up.type === "url") {
        if (!up.url) errors.push(`项目 "${name}" 的 upstream 需要 url 字段`);
      } else if (up.type) {
        errors.push(`项目 "${name}" 的 upstream.type 只能是 "github" 或 "url"`);
      }
      if (up.target && isAbsolute(up.target)) {
        errors.push(`项目 "${name}" 的 upstream.target 必须是仓库内相对路径`);
      }
    }

    if (type === "worker") {
      for (const route of project.routes) {
        if (!route?.zone || !route?.pattern) {
          errors.push(`项目 "${name}" 的 routes 每项都需要 zone 与 pattern`);
        }
      }
      for (const cron of project.crons) {
        if (typeof cron !== "string" || cron.trim().split(/\s+/).length !== 5) {
          errors.push(`项目 "${name}" 的 crons 含非法表达式："${cron}"（应为 5 段的 cron）`);
        }
      }
    }

    list.push(project);
  };

  workersRaw.forEach((raw) => pushProject(raw, "worker", workers));
  pagesRaw.forEach((raw) => pushProject(raw, "pages", pages));

  if (errors.length > 0) {
    const message = [
      "配置校验未通过：",
      ...errors.map((item) => `  ✖ ${item}`),
      ...(warnings.length ? ["", "警告：", ...warnings.map((item) => `  ! ${item}`)] : []),
    ].join("\n");
    const error = new Error(message);
    error.validationErrors = errors;
    throw error;
  }

  return {
    accounts,
    accountKeys,
    workers,
    pages,
    projects: [...workers, ...pages],
    warnings,
  };
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

/** 按 "all" / "worker:name" / "pages:name" / "name" 选择项目 */
export function selectProjects(config, selector) {
  const target = String(selector ?? "all").trim();
  if (!target || target === "all" || target === "*") return config.projects;

  const [maybeType, maybeName] = target.includes(":") ? target.split(":") : [null, target];
  const matched = config.projects.filter((project) =>
    maybeType ? project.type === maybeType && project.name === maybeName : project.name === target
  );

  if (matched.length === 0) {
    throw new Error(
      `找不到项目 "${target}"。可用项目：${config.projects.map((p) => p.key).join(", ")}`
    );
  }
  return matched;
}
