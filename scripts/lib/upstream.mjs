/**
 * 上游地址解析与拉取。
 *
 * 单独成模块的原因：这段逻辑（URL 拼装、默认分支探测、把 HTML 误当源码的防护）
 * 是最容易在边界情况下出错的部分，抽出来才能被测试覆盖。
 */

export function defaultTarget(project) {
  return project.type === "worker" ? project.entry : project.source;
}

/** 拼 raw.githubusercontent.com 直链 */
export function githubRawUrl(repo, ref, path) {
  if (!repo) throw new Error("upstream.repo 不能为空");
  if (!ref) throw new Error("upstream.ref 不能为空");
  const cleanPath = String(path ?? "").replace(/^\/+/, "");
  if (!cleanPath) throw new Error("upstream.path 不能为空");
  return `https://raw.githubusercontent.com/${repo}/${ref}/${cleanPath}`;
}

/** 读取仓库默认分支；失败时回落到 main，避免因 API 限流导致同步中断 */
export async function resolveDefaultBranch(repo, { token = process.env.GITHUB_TOKEN, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}`, {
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

/**
 * 把项目配置解析成"要拉哪个 URL、写到哪个路径"。
 * @returns {Promise<{ url: string, target: string }>}
 */
export async function resolveUpstream(project, { resolveBranch = resolveDefaultBranch } = {}) {
  const upstream = project.upstream;
  if (!upstream) throw new Error(`项目 "${project.name}" 没有配置 upstream`);

  const target = upstream.target ?? defaultTarget(project);

  if (upstream.type === "url") {
    if (!upstream.url) throw new Error(`项目 "${project.name}" 的 upstream.url 为空`);
    return { url: upstream.url, target };
  }

  if (upstream.type === "github") {
    const ref = upstream.ref || (await resolveBranch(upstream.repo));
    return { url: githubRawUrl(upstream.repo, ref, upstream.path), target };
  }

  throw new Error(`项目 "${project.name}" 的 upstream.type 不支持：${upstream.type}`);
}

const CODE_EXTENSIONS = /\.(js|mjs|cjs|ts|zip)$/i;

/**
 * 拉取上游内容。
 * 关键防护：如果期望的是 .js/.zip，却拿到了 text/html，说明路径/分支写错了
 * （raw.githubusercontent 对错误路径会返回 404 页面），此时必须报错而不是把 HTML 写进仓库。
 */
export async function fetchUpstream(url, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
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

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/html") && CODE_EXTENSIONS.test(new URL(url).pathname)) {
    throw new Error(`上游返回了 HTML 页面而不是源码（仓库 / 分支 / 路径可能写错）：${url}`);
  }

  return { buffer, etag: response.headers.get("etag") ?? undefined };
}
