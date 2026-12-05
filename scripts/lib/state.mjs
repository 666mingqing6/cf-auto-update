/**
 * 同步状态存储（.state/upstream.json）。
 *
 * 这个文件由工具自动维护、随仓库一起提交，用来记录"上次同步到的上游内容哈希"。
 * 它与 config/projects.json 分离，好处是：配置文件保持人手可读、diff 干净。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ROOT, repoPath } from "./config.mjs";

export const STATE_FILE = resolve(ROOT, ".state/upstream.json");

export function loadState() {
  if (!existsSync(STATE_FILE)) return { version: 1, upstream: {} };
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return { version: 1, upstream: parsed?.upstream ?? {} };
  } catch (error) {
    throw new Error(`状态文件损坏：${repoPath(STATE_FILE)}\n  ${error.message}\n  可删除该文件后重试（会触发一次全量重新同步）`);
  }
}

export function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  const payload = {
    version: 1,
    _comment: "由 cf-auto-update 自动维护，请勿手动编辑",
    upstream: sortObject(state.upstream ?? {}),
  };
  writeFileSync(STATE_FILE, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

export function getUpstreamState(state, projectKey) {
  return state.upstream?.[projectKey] ?? null;
}

export function setUpstreamState(state, projectKey, patch) {
  state.upstream = state.upstream ?? {};
  state.upstream[projectKey] = { ...(state.upstream[projectKey] ?? {}), ...patch };
}

function sortObject(input) {
  return Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)));
}
