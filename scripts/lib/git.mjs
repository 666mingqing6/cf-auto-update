/**
 * 变更检测：把"这次 push 改了哪些文件"翻译成"需要部署哪些项目"。
 *
 * 这是整个工具能做到"你只管往仓库里丢文件，剩下的自动完成"的关键。
 * 在 GitHub Actions 里通过 GITHUB_EVENT_BEFORE / GITHUB_SHA 拿到本次推送的区间；
 * 本地手动运行时默认部署全部。
 */

import { execFileSync } from "node:child_process";

export function git(args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
  } catch (error) {
    if (allowFailure) return null;
    const detail = error.stderr?.toString?.().trim() || error.message;
    throw new Error(`git ${args.join(" ")} 执行失败：${detail}`);
  }
}

export function isGitRepo() {
  return git(["rev-parse", "--is-inside-work-tree"], { allowFailure: true }) === "true";
}

const ZERO_SHA = /^0+$/;

/**
 * 返回本次变更涉及的仓库相对路径列表。
 * @param {string} before 上一次的 commit（GITHUB_EVENT_BEFORE）
 * @param {string} after  当前 commit（GITHUB_SHA）
 */
export function changedPaths(before, after) {
  if (!before || ZERO_SHA.test(before) || !after) {
    return { paths: null, reason: "没有可比较的基线（首次推送 / 强推 / 手动触发）" };
  }
  if (!isGitRepo()) {
    return { paths: null, reason: "当前目录不是 git 仓库" };
  }

  const output = git(
    ["diff", "--name-only", "--diff-filter=ACMR", before, after, "--"],
    { allowFailure: true }
  );
  if (output === null) {
    return { paths: null, reason: `无法比较 ${before.slice(0, 7)}..${after.slice(0, 7)}（可能是浅克隆，建议 fetch-depth: 0）` };
  }
  return { paths: output.split("\n").map((line) => line.trim()).filter(Boolean), reason: null };
}

/** 路径是否落在某个项目的目录范围内 */
export function pathMatchesProject(path, project) {
  return project.paths.some((base) => path === base || path.startsWith(`${base}/`));
}

/**
 * 从变更路径推导受影响的项目。
 * 若 config/projects.json 本身变了，则进一步做"逐项目 JSON 对比"，只重部署真正变化的项目，
 * 避免改一个项目导致全量重部署。
 */
export function projectsAffectedByPaths(config, paths, before) {
  if (paths === null) return { projects: config.projects, reason: null };

  const affected = new Map();
  for (const project of config.projects) {
    if (paths.some((path) => pathMatchesProject(path, project))) {
      affected.set(project.key, project);
    }
  }

  const configTouched = paths.some(
    (path) => path === "config/projects.json" || path === "config/accounts.json"
  );

  if (configTouched) {
    // 账户配置（别名、accountId）会影响所有项目解析出的部署目标，无法逐项隔离，直接全量
    if (paths.includes("config/accounts.json")) {
      return { projects: config.projects, reason: "账户配置已变更，执行全量部署" };
    }

    const diffed = diffProjectsFromConfig(config, before);
    if (diffed === null) {
      return { projects: config.projects, reason: "项目配置已变更且无法逐项比对，执行全量部署" };
    }
    for (const project of diffed) affected.set(project.key, project);
  }

  return { projects: [...affected.values()], reason: null };
}

/** 对比旧版本 config/projects.json，返回配置内容发生变化的项目；无法解析时返回 null */
export function diffProjectsFromConfig(config, before) {
  if (!before || ZERO_SHA.test(before)) return null;
  const oldText = git(["show", `${before}:config/projects.json`], { allowFailure: true });
  if (!oldText) return null;

  let oldConfig;
  try {
    oldConfig = JSON.parse(oldText);
  } catch {
    return null;
  }

  const index = new Map();
  for (const [type, list] of [
    ["worker", oldConfig.workers ?? []],
    ["pages", oldConfig.pages ?? []],
  ]) {
    for (const raw of list) {
      if (raw?.name) index.set(`${type}:${raw.name}`, JSON.stringify(raw));
    }
  }

  return config.projects.filter((project) => {
    const oldJson = index.get(project.key);
    if (oldJson === undefined) return true; // 新增项目
    return oldJson !== JSON.stringify(project.raw);
  });
}
