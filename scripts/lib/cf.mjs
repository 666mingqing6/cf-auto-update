/**
 * 极简 Cloudflare API v4 客户端（零依赖，基于 Node 内置 fetch）。
 *
 * 只做三件事：
 *   1. 统一的鉴权、超时、重试、错误信息格式化；
 *   2. 自动翻页；
 *   3. 缓存 accountId / zoneId / KV namespace id / D1 database id 这类"名字 → ID"的查询结果，
 *      避免一次部署里重复请求。
 */

const API_BASE = process.env.CF_API_BASE || "https://api.cloudflare.com/client/v4";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 3;

export class CloudflareError extends Error {
  constructor(message, { status, errors, method, path, body } = {}) {
    super(message);
    this.name = "CloudflareError";
    this.status = status;
    this.errors = errors ?? [];
    this.method = method;
    this.path = path;
    this.body = body;
  }

  /** 拼出便于用户排查的多行错误描述 */
  describe() {
    const parts = [this.message];
    if (this.method && this.path) parts.push(`  ${this.method} ${this.path}`);
    if (this.status) parts.push(`  HTTP ${this.status}`);
    for (const err of this.errors) {
      const code = err?.code != null ? `[${err.code}] ` : "";
      const msg = err?.message ?? JSON.stringify(err);
      parts.push(`  ${code}${msg}`);
    }
    if (this.status === 401 || this.status === 403) {
      parts.push("  提示：通常是 API Token 无效或缺少对应权限，可运行 `npm run doctor` 检查。");
    }
    return parts.join("\n");
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildUrl(path, query) {
  const url = new URL(`${API_BASE}${path.startsWith("/") ? path : `/${path}`}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export class CfClient {
  constructor({ token, label = "account" }) {
    if (!token) throw new Error("CfClient 需要 token");
    this.token = token;
    this.label = label;
    this._cache = new Map();
  }

  async #fetchWithRetry(method, path, { json, form, query, headers, raw = false, timeout = DEFAULT_TIMEOUT_MS } = {}) {
    let lastError;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const init = {
        method,
        headers: { Authorization: `Bearer ${this.token}`, ...(headers ?? {}) },
        signal: AbortSignal.timeout(timeout),
      };

      if (json !== undefined) {
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(json);
      } else if (form !== undefined) {
        // 注意：绝对不要手动设置 Content-Type，FormData 需要自动带 boundary
        init.body = form;
      }

      let response;
      try {
        response = await fetch(buildUrl(path, query), init);
      } catch (error) {
        lastError = new CloudflareError(`请求失败（网络层）：${error.message}`, { method, path });
        if (attempt < MAX_ATTEMPTS) {
          await sleep(2 ** (attempt - 1) * 1000);
          continue;
        }
        throw lastError;
      }

      // 429 / 5xx 自动退避重试
      if ((response.status === 429 || response.status >= 500) && attempt < MAX_ATTEMPTS) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2 ** (attempt - 1) * 1000;
        await sleep(waitMs);
        continue;
      }

      if (raw) {
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new CloudflareError(`请求失败`, {
            status: response.status,
            method,
            path,
            body: text.slice(0, 500),
          });
        }
        return response;
      }

      const text = await response.text();
      let body;
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        throw new CloudflareError(`返回内容不是合法 JSON（HTTP ${response.status}）`, {
          status: response.status,
          method,
          path,
          body: text.slice(0, 500),
        });
      }

      if (!response.ok || body?.success === false) {
        const errors = Array.isArray(body?.errors) ? body.errors : [];
        const summary = errors.map((e) => e?.message).filter(Boolean).join("; ");
        throw new CloudflareError(summary || `Cloudflare API 返回失败（HTTP ${response.status}）`, {
          status: response.status,
          errors,
          method,
          path,
          body: text.slice(0, 500),
        });
      }

      return body;
    }

    throw lastError ?? new CloudflareError("未知请求失败", { method, path });
  }

  /** 返回完整响应体 { result, result_info, success, errors } */
  async request(method, path, options) {
    return this.#fetchWithRetry(method, path, options);
  }

  /** 只返回 result */
  async result(method, path, options) {
    const body = await this.#fetchWithRetry(method, path, options);
    return body.result;
  }

  /** 返回原始 Response（用于下载脚本内容等二进制场景） */
  async raw(method, path, options = {}) {
    return this.#fetchWithRetry(method, path, { ...options, raw: true });
  }

  /** 自动翻页拉取列表 */
  async paginate(path, { query = {}, perPage = 50, maxPages = 50 } = {}) {
    const items = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const body = await this.#fetchWithRetry("GET", path, {
        query: { ...query, page, per_page: perPage },
      });
      const list = Array.isArray(body.result) ? body.result : [];
      items.push(...list);
      const totalPages = body.result_info?.total_pages ?? 1;
      if (page >= totalPages || list.length === 0) break;
    }
    return items;
  }

  async #cached(key, factory) {
    if (this._cache.has(key)) return this._cache.get(key);
    const value = await factory();
    this._cache.set(key, value);
    return value;
  }

  /** 解析账户 ID：配置里写了就用配置的，否则从 token 可见账户里探测 */
  async resolveAccountId(preferred) {
    if (preferred) return preferred;
    return this.#cached("accountId", async () => {
      const accounts = await this.paginate("/accounts", { perPage: 50 });
      if (accounts.length === 0) {
        throw new Error(`账户 "${this.label}" 的 Token 看不到任何 Cloudflare 账户（可能缺少 Account Settings:Read 权限）`);
      }
      if (accounts.length > 1) {
        const names = accounts.map((a) => `${a.name}(${a.id})`).join(", ");
        throw new Error(
          `账户 "${this.label}" 的 Token 可见多个 Cloudflare 账户，请在 config/accounts.json 里显式填写 accountId。候选：${names}`
        );
      }
      return accounts[0].id;
    });
  }

  /** zone 名称 → zone id */
  async resolveZoneId(zoneName) {
    return this.#cached(`zone:${zoneName}`, async () => {
      const body = await this.request("GET", "/zones", { query: { name: zoneName, per_page: 5 } });
      const zone = (body.result ?? []).find((item) => item.name === zoneName);
      if (!zone) {
        throw new Error(
          `找不到域名 "${zoneName}"。请确认：① 该域名在当前账户下；② Token 具备 Zone:Read 权限（或 Zone:Workers Routes:Edit）`
        );
      }
      return zone.id;
    });
  }

  /** KV namespace 名称 → id（如果传入的本身就是 32 位 id 则直接返回） */
  async resolveKvNamespaceId(accountId, nameOrId) {
    if (/^[a-f0-9]{32}$/i.test(nameOrId)) return nameOrId;
    return this.#cached(`kv:${accountId}:${nameOrId}`, async () => {
      const list = await this.paginate(`/accounts/${accountId}/storage/kv/namespaces`, { perPage: 100 });
      const hit = list.find((item) => item.title === nameOrId);
      if (!hit) throw new Error(`找不到 KV namespace "${nameOrId}"（账户 ${accountId}）`);
      return hit.id;
    });
  }

  /** D1 数据库名称 → id */
  async resolveD1DatabaseId(accountId, nameOrId) {
    if (/^[a-f0-9-]{32,36}$/i.test(nameOrId)) return nameOrId;
    return this.#cached(`d1:${accountId}:${nameOrId}`, async () => {
      const body = await this.request("GET", `/accounts/${accountId}/d1/database`, {
        query: { per_page: 100 },
      });
      const list = body.result ?? [];
      const hit = list.find((item) => item.name === nameOrId);
      if (!hit) throw new Error(`找不到 D1 数据库 "${nameOrId}"（账户 ${accountId}）`);
      return hit.uuid ?? hit.id;
    });
  }
}
