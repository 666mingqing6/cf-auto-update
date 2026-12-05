/**
 * 环境变量与凭据解析。
 *
 * 凭据来源优先级（高 → 低）：
 *   1. config/accounts.json 中显式写的 tokenEnv 对应的环境变量
 *   2. 约定命名 CF_TOKEN_<账户KEY>
 *   3. CF_TOKENS_JSON —— 一个 JSON，形如 {"main":"xxx","backup":"yyy"}
 *   4. CLOUDFLARE_API_TOKEN —— 仅当仓库里只有一个账户时作为兜底
 *
 * 之所以支持 CF_TOKENS_JSON：GitHub Secrets 无法在 workflow 里动态遍历，
 * 用单个 JSON Secret 就能做到"新增账户不用改 workflow"。
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** 读取本地 .env.local / .env（已存在的变量不覆盖，CI 中通常不存在这两个文件） */
export function loadDotEnv(cwd = process.cwd()) {
  for (const name of [".env.local", ".env"]) {
    const file = resolve(cwd, name);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      const key = match[1];
      if (process.env[key] !== undefined) continue;
      let value = match[2].trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
  }
}

export function envNameForAccount(accountKey) {
  return `CF_TOKEN_${accountKey.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

function parseTokensJson() {
  const raw = process.env.CF_TOKENS_JSON;
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("CF_TOKENS_JSON 必须是 JSON 对象，例如 {\"main\":\"token\"}");
    }
    return parsed;
  } catch (error) {
    throw new Error(`无法解析 CF_TOKENS_JSON：${error.message}`);
  }
}

/**
 * 解析某个账户的 API Token。
 * @param {object} account config/accounts.json 中的账户条目
 * @param {string} accountKey 账户键名，如 "main"
 * @param {number} accountCount 仓库内账户总数（用于判断能否用 CLOUDFLARE_API_TOKEN 兜底）
 */
export function resolveAccountToken(account, accountKey, accountCount) {
  const candidates = [];

  if (account?.tokenEnv) {
    candidates.push({ name: account.tokenEnv, value: process.env[account.tokenEnv], kind: "tokenEnv" });
  }
  const convention = envNameForAccount(accountKey);
  candidates.push({ name: convention, value: process.env[convention], kind: "env" });

  const fromJson = parseTokensJson()[accountKey];
  candidates.push({ name: `CF_TOKENS_JSON.${accountKey}`, value: fromJson, kind: "json" });

  if (accountCount === 1) {
    candidates.push({
      name: "CLOUDFLARE_API_TOKEN",
      value: process.env.CLOUDFLARE_API_TOKEN,
      kind: "fallback",
    });
  }

  const hit = candidates.find((item) => typeof item.value === "string" && item.value.trim() !== "");
  if (!hit) {
    const names = [...new Set(candidates.map((item) => item.name))].join(" / ");
    throw new Error(
      `账户 "${accountKey}" 缺少 API Token。请设置以下任一环境变量或 GitHub Secret：${names}`
    );
  }
  return { token: hit.value.trim(), source: hit.name };
}

/**
 * 检查仓库里是否至少配置了一个可用的 Token。
 * 新 fork 的仓库首次 push 时通常一个都没有，此时应给出指引并跳过部署，
 * 而不是让 workflow 直接失败。
 */
export function hasAnyCredential(config) {
  return config.accountKeys.some((key) => {
    try {
      resolveAccountToken(config.accounts[key], key, config.accountKeys.length);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * 解析 Worker 的 secret 绑定值。
 * 来源优先级：配置里显式指定的环境变量 > CF_SECRETS_JSON[项目名][KEY]
 */
export function resolveSecretValue(projectName, key, envName) {
  if (envName && typeof envName === "string") {
    const value = process.env[envName];
    if (value !== undefined && value !== "") return { value, source: envName };
  }

  const raw = process.env.CF_SECRETS_JSON;
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      const value = parsed?.[projectName]?.[key];
      if (value !== undefined && value !== null && String(value) !== "") {
        return { value: String(value), source: `CF_SECRETS_JSON.${projectName}.${key}` };
      }
    } catch (error) {
      throw new Error(`无法解析 CF_SECRETS_JSON：${error.message}`);
    }
  }
  return null;
}
