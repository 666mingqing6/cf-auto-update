/**
 * 管理控制台前端（零依赖、零构建）。
 *
 * 职责边界：只做界面与 GitHub 仓库文件的编辑动作，所有写操作都经由 admin-api Worker。
 * 浏览器内不保存 GitHub 令牌，只保存会话令牌（sessionStorage，关标签页即失效）。
 */

(() => {
  "use strict";

  /* ------------------------------------------------------------------ 工具 */

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  const escapeHtml = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

  const formatSize = (bytes) => {
    if (!Number.isFinite(bytes)) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  };

  const formatTime = (iso) => {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const diff = (Date.now() - date.getTime()) / 1000;
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  };

  const dirname = (path) => {
    const index = path.lastIndexOf("/");
    return index === -1 ? "" : path.slice(0, index);
  };

  /* ------------------------------------------------------------------ 状态 */

  const store = {
    get apiBase() {
      return localStorage.getItem("cfau.apiBase") || window.CF_ADMIN_CONFIG?.apiBase || "";
    },
    set apiBase(value) {
      localStorage.setItem("cfau.apiBase", value);
    },
    get token() {
      return sessionStorage.getItem("cfau.token") || "";
    },
    set token(value) {
      if (value) sessionStorage.setItem("cfau.token", value);
      else sessionStorage.removeItem("cfau.token");
    },
  };

  const state = {
    apiBase: "",
    token: "",
    health: null,
    config: null,
    tab: "projects",
    runsTimer: null,
    upstreamState: null,
  };

  /* ------------------------------------------------------------------ API */

  async function api(path, { method = "GET", body } = {}) {
    const base = state.apiBase.replace(/\/+$/, "");
    if (!base) throw new Error("请先填写 API 地址");

    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (state.token) headers.authorization = `Bearer ${state.token}`;

    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error("无法连接 API。请检查地址是否正确、Worker 是否已部署、CORS 是否允许本站点");
    }

    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text.slice(0, 200) };
    }

    if (!response.ok) {
      if (response.status === 401 && state.token) {
        state.token = "";
        showLogin("会话已过期，请重新登录");
      }
      throw new Error(data.error || `请求失败（HTTP ${response.status}）`);
    }
    return data;
  }

  /* ------------------------------------------------------------------ 提示 */

  function toast(message, kind = "ok") {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = message;
    $("#toast-root").append(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity .25s";
      setTimeout(() => el.remove(), 260);
    }, kind === "err" ? 5200 : 3200);
  }

  /* ------------------------------------------------------------------ 模态框 */

  function openModal({ title, body, footer = "", wide = false, onMount }) {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal ${wide ? "wide" : ""}" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h3>${escapeHtml(title)}</h3>
          <button class="modal-close" aria-label="关闭">✕</button>
        </div>
        <div class="modal-body"></div>
        <div class="modal-foot">${footer}</div>
      </div>`;

    const bodyEl = $(".modal-body", backdrop);
    const footEl = $(".modal-foot", backdrop);
    if (typeof body === "string") bodyEl.innerHTML = body;
    else bodyEl.append(body);

    const close = () => {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
    };
    const onKey = (event) => {
      if (event.key === "Escape") close();
    };

    $(".modal-close", backdrop).addEventListener("click", close);
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) close();
    });
    document.addEventListener("keydown", onKey);

    $("#modal-root").append(backdrop);
    if (onMount) onMount({ bodyEl, footEl, close });
    return { el: backdrop, bodyEl, footEl, close };
  }

  function confirmModal({ title, message, confirmText = "确认", danger = false }) {
    return new Promise((resolve) => {
      const { close } = openModal({
        title,
        body: `<p class="muted">${escapeHtml(message)}</p>`,
        footer: `<button class="btn ghost" data-act="cancel">取消</button>
                 <button class="btn ${danger ? "danger" : "primary"}" data-act="ok">${escapeHtml(confirmText)}</button>`,
        onMount: ({ footEl }) => {
          $('[data-act="cancel"]', footEl).addEventListener("click", () => {
            close();
            resolve(false);
          });
          $('[data-act="ok"]', footEl).addEventListener("click", () => {
            close();
            resolve(true);
          });
        },
      });
    });
  }

  /* ------------------------------------------------------------------ 登录 */

  function showLogin(message) {
    state.token = "";
    $("#app-view").hidden = true;
    $("#login-view").hidden = false;
    const errorEl = $("#login-error");
    if (message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      errorEl.hidden = true;
    }
    $("#api-base").value = state.apiBase;
    if (!state.apiBase) $(".advanced").open = true;
    setTimeout(() => $("#password").focus(), 60);
  }

  async function handleLogin(event) {
    event.preventDefault();
    const button = $("#login-submit");
    const errorEl = $("#login-error");
    errorEl.hidden = true;

    const apiBase = $("#api-base").value.trim() || state.apiBase;
    if (!apiBase) {
      errorEl.textContent = "请填写 API 地址（admin-api Worker 的域名）";
      errorEl.hidden = false;
      $(".advanced").open = true;
      return;
    }

    button.classList.add("loading");
    button.textContent = "验证中…";
    try {
      state.apiBase = apiBase.replace(/\/+$/, "");
      store.apiBase = state.apiBase;
      const result = await api("/api/login", {
        method: "POST",
        body: { password: $("#password").value },
      });
      state.token = result.token;
      store.token = result.token;
      $("#password").value = "";
      await enterApp();
    } catch (error) {
      errorEl.textContent = error.message;
      errorEl.hidden = false;
    } finally {
      button.classList.remove("loading");
      button.textContent = "登录";
    }
  }

  function logout(message) {
    state.token = "";
    store.token = "";
    state.config = null;
    stopRunsPolling();
    showLogin(message);
  }

  /* ------------------------------------------------------------------ 启动 */

  async function enterApp() {
    try {
      state.health = await api("/api/health");
      await loadConfig();
      $("#login-view").hidden = true;
      $("#app-view").hidden = false;
      renderAll();
    } catch (error) {
      if (/401|未登录|过期/.test(error.message)) {
        showLogin("会话已过期，请重新登录");
      } else {
        showLogin(error.message);
      }
    }
  }

  async function loadConfig() {
    const data = await api("/api/config");
    state.config = data;
    state.upstreamState = null;
  }

  function renderAll() {
    renderRepoLink();
    renderProjects();
    renderAccounts();
    renderSettings();
  }

  /* ------------------------------------------------------------------ 项目列表 */

  const allProjects = () => {
    if (!state.config) return [];
    const data = state.config.projects.data;
    return [
      ...(data.workers ?? []).map((raw) => ({ raw, type: "worker" })),
      ...(data.pages ?? []).map((raw) => ({ raw, type: "pages" })),
    ];
  };

  function upstreamLabel(upstream) {
    if (!upstream) return null;
    if (upstream.type === "github") return `${upstream.repo}/${upstream.path ?? ""}${upstream.ref ? `@${upstream.ref}` : ""}`;
    if (upstream.type === "url") return upstream.url;
    return upstream.type;
  }

  function renderProjects() {
    const grid = $("#projects-grid");
    const projects = allProjects();

    $("#projects-summary").textContent = projects.length
      ? `共 ${projects.length} 个项目 ｜ Worker ${projects.filter((p) => p.type === "worker").length} ｜ Pages ${projects.filter((p) => p.type === "pages").length}`
      : "还没有项目";
    $("#projects-empty").hidden = projects.length > 0;

    grid.innerHTML = projects
      .map(({ raw, type }) => {
        const enabled = raw.enabled !== false;
        const upstream = upstreamLabel(raw.upstream);
        const source = type === "worker" ? raw.entry || `workers/${raw.name}/_worker.js` : raw.source || `pages/${raw.name}/dist.zip`;
        const target = type === "worker" ? raw.scriptName || raw.name : raw.projectName || raw.name;

        return `
        <article class="card project ${enabled ? "" : "disabled"}" data-name="${escapeHtml(raw.name)}" data-type="${type}">
          <div class="project-head">
            <div style="min-width:0">
              <div class="project-name">${escapeHtml(raw.name)}</div>
              <div class="badges">
                <span class="badge ${type}">${type === "worker" ? "Worker" : "Pages"}</span>
                <span class="badge">${escapeHtml(raw.account ?? "未指定")}</span>
                <span class="badge ${enabled ? "on" : "off"}">${enabled ? "已启用" : "已停用"}</span>
                ${upstream ? '<span class="badge upstream">上游同步</span>' : ""}
              </div>
            </div>
          </div>

          <div class="project-meta">
            <div class="row"><span>${type === "worker" ? "入口" : "来源"}</span><code title="${escapeHtml(source)}">${escapeHtml(source)}</code></div>
            <div class="row"><span>${type === "worker" ? "脚本名" : "项目名"}</span><code>${escapeHtml(target)}</code></div>
            ${upstream ? `<div class="row"><span>上游</span><code title="${escapeHtml(upstream)}">${escapeHtml(upstream)}</code></div>` : ""}
          </div>

          <div class="project-foot">
            <button class="btn ghost small" data-act="edit">编辑</button>
            <button class="btn ghost small" data-act="files">文件</button>
            <button class="btn small" data-act="deploy">部署</button>
            ${upstream ? '<button class="btn ghost small" data-act="sync">同步上游</button><button class="btn ghost small" data-act="check">检查更新</button>' : ""}
          </div>
        </article>`;
      })
      .join("");
  }

  function renderRepoLink() {
    const repo = state.health?.repo;
    const link = $("#repo-link");
    if (repo) {
      link.textContent = repo;
      link.href = `https://github.com/${repo}`;
    } else {
      link.textContent = "";
      link.removeAttribute("href");
    }
  }

  function findProject(name, type) {
    return allProjects().find((item) => item.raw.name === name && item.type === type);
  }

  /* ------------------------------------------------------------------ 项目操作 */

  async function saveProjects(message) {
    const result = await api("/api/config/projects", {
      method: "PUT",
      body: { data: state.config.projects.data, sha: state.config.projects.sha, message },
    });
    state.config.projects.sha = result.sha;
    renderProjects();
  }

  async function deployProject(name) {
    try {
      await api("/api/deploy", { method: "POST", body: { project: name } });
      toast(`已触发 ${name} 的部署，稍后可在「运行记录」查看`);
    } catch (error) {
      toast(error.message, "err");
    }
  }

  async function syncProject(name) {
    try {
      await api("/api/sync", { method: "POST", body: { only: name } });
      toast(`已触发 ${name} 的上游同步`);
    } catch (error) {
      toast(error.message, "err");
    }
  }

  function upstreamUrl(raw) {
    const upstream = raw.upstream;
    if (!upstream) return null;
    if (upstream.type === "url") return upstream.url;
    if (upstream.type === "github") {
      const ref = upstream.ref || "main";
      const path = String(upstream.path ?? "").replace(/^\/+/, "");
      return `https://raw.githubusercontent.com/${upstream.repo}/${ref}/${path}`;
    }
    return null;
  }

  async function loadUpstreamState() {
    if (state.upstreamState) return state.upstreamState;
    try {
      const file = await api(`/api/file?path=${encodeURIComponent(".state/upstream.json")}`);
      state.upstreamState = file.text ? JSON.parse(file.text) : null;
    } catch {
      state.upstreamState = null;
    }
    return state.upstreamState;
  }

  async function checkUpstream(name, type, raw) {
    const url = upstreamUrl(raw);
    if (!url) {
      toast("该项目未配置上游地址", "err");
      return;
    }
    const button = $(`article[data-name="${CSS.escape(name)}"][data-type="${type}"] [data-act="check"]`);
    if (button) button.classList.add("loading");
    try {
      const info = await api(`/api/upstream?url=${encodeURIComponent(url)}`);
      const file = await loadUpstreamState();
      const previous = file?.upstream?.[`${type}:${name}`]?.sha256;

      if (!previous) {
        toast(`上游可访问（${formatSize(info.size)}），尚未同步过`, "ok");
      } else if (previous === info.sha256) {
        toast(`已是最新（${previous.slice(0, 8)}）`);
      } else {
        toast(`上游有更新：${previous.slice(0, 8)} → ${info.sha256.slice(0, 8)}`, "ok");
      }
    } catch (error) {
      toast(error.message, "err");
    } finally {
      if (button) button.classList.remove("loading");
    }
  }

  /* ------------------------------------------------------------------ 项目编辑器 */

  function linesToObject(text) {
    const result = {};
    for (const rawLine of String(text ?? "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const index = line.indexOf("=");
      if (index === -1) {
        result[line] = "";
        continue;
      }
      result[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
    return result;
  }

  function objectToLines(object) {
    return Object.entries(object ?? {})
      .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : value}`)
      .join("\n");
  }

  function splitList(text) {
    return String(text ?? "")
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  function openProjectEditor(project) {
    const { raw, type } = project;
    const draft = structuredClone(raw);
    const accounts = Object.keys(state.config.accounts.data.accounts ?? {});
    let mode = "form";

    const bodyHtml = `
      <div class="seg" id="editor-mode">
        <button data-mode="form" class="active">表单</button>
        <button data-mode="json">JSON</button>
      </div>
      <div id="editor-form"></div>
      <div id="editor-json" hidden>
        <textarea id="json-area" spellcheck="false" style="min-height:340px"></textarea>
        <p class="hint">直接编辑该项目的原始配置对象。保存前会做 JSON 解析校验。</p>
      </div>`;

    const { bodyEl, footEl, close } = openModal({
      title: `编辑项目 · ${raw.name}`,
      body: bodyHtml,
      wide: true,
      footer: `<button class="btn ghost" data-act="cancel">取消</button>
               <button class="btn primary" data-act="save">保存配置</button>`,
    });

    const formEl = $("#editor-form", bodyEl);
    const jsonEl = $("#editor-json", bodyEl);

    function renderForm() {
      const accountOptions = accounts
        .map((key) => `<option value="${escapeHtml(key)}" ${draft.account === key ? "selected" : ""}>${escapeHtml(key)}</option>`)
        .join("");

      const workerFields = `
        <label class="field"><span>入口文件</span>
          <input name="entry" value="${escapeHtml(draft.entry ?? `workers/${draft.name}/_worker.js`)}" spellcheck="false"></label>
        <label class="field"><span>脚本名（Cloudflare 上的名称）</span>
          <input name="scriptName" value="${escapeHtml(draft.scriptName ?? draft.name)}" spellcheck="false"></label>
        <label class="field"><span>兼容日期</span>
          <input name="compatibilityDate" value="${escapeHtml(draft.compatibilityDate ?? "2024-09-23")}" spellcheck="false"></label>
        <label class="field"><span>兼容标志（逗号分隔）</span>
          <input name="compatibilityFlags" value="${escapeHtml((draft.compatibilityFlags ?? []).join(", "))}" placeholder="nodejs_compat"></label>
        <label class="field full"><span>明文变量（每行 KEY=VALUE）</span>
          <textarea name="vars" spellcheck="false">${escapeHtml(objectToLines(draft.vars))}</textarea></label>
        <label class="field full"><span>密钥绑定（每行 KEY=环境变量名）</span>
          <textarea name="secrets" spellcheck="false">${escapeHtml(objectToLines(draft.secrets))}</textarea></label>
        <label class="field"><span>KV 绑定（每行 KEY=命名空间名称或ID）</span>
          <textarea name="kv" spellcheck="false">${escapeHtml(objectToLines(draft.kv))}</textarea></label>
        <label class="field"><span>定时触发器（每行一个 cron）</span>
          <textarea name="crons" spellcheck="false">${escapeHtml((draft.crons ?? []).join("\n"))}</textarea></label>
        <label class="field full"><span>路由（JSON 数组，可留空）</span>
          <textarea name="routes" spellcheck="false" placeholder='[{"zone":"example.com","pattern":"example.com/*"}]'>${escapeHtml(
            JSON.stringify(draft.routes ?? [], null, 2)
          )}</textarea></label>
        <label class="checkbox full"><input type="checkbox" name="workersDev" ${draft.workersDev ? "checked" : ""}> 开启 workers.dev 子域访问</label>`;

      const pagesFields = `
        <label class="field full"><span>来源（zip 文件或目录）</span>
          <input name="source" value="${escapeHtml(draft.source ?? `pages/${draft.name}/dist.zip`)}" spellcheck="false"></label>
        <label class="field"><span>Pages 项目名</span>
          <input name="projectName" value="${escapeHtml(draft.projectName ?? draft.name)}" spellcheck="false"></label>
        <label class="field"><span>部署分支</span>
          <input name="branch" value="${escapeHtml(draft.branch ?? "main")}" spellcheck="false"></label>
        <label class="field"><span>生产分支</span>
          <input name="productionBranch" value="${escapeHtml(draft.productionBranch ?? "main")}" spellcheck="false"></label>
        <label class="checkbox"><input type="checkbox" name="createIfMissing" ${draft.createIfMissing !== false ? "checked" : ""}> 项目不存在时自动创建</label>`;

      const upstream = draft.upstream ?? null;
      const upstreamType = upstream?.type ?? "none";

      formEl.innerHTML = `
        <div class="form-grid">
          <label class="field"><span>名称（仓库内唯一）</span>
            <input value="${escapeHtml(draft.name)}" disabled></label>
          <label class="field"><span>部署到账户</span>
            <select name="account">${accountOptions}</select></label>
          <label class="checkbox full"><input type="checkbox" name="enabled" ${draft.enabled !== false ? "checked" : ""}> 启用该项目（关闭后 push 不会触发部署）</label>

          <div class="section-title full">${type === "worker" ? "Worker 设置" : "Pages 设置"}</div>
          ${type === "worker" ? workerFields : pagesFields}

          <div class="section-title full">上游同步</div>
          <label class="field"><span>类型</span>
            <select name="upstreamType">
              <option value="none" ${upstreamType === "none" ? "selected" : ""}>不启用</option>
              <option value="github" ${upstreamType === "github" ? "selected" : ""}>GitHub 仓库文件</option>
              <option value="url" ${upstreamType === "url" ? "selected" : ""}>任意直链</option>
            </select></label>
          <label class="field"><span>覆盖策略</span>
            <select name="upstreamStrategy">
              <option value="overwrite" ${(upstream?.strategy ?? "overwrite") === "overwrite" ? "selected" : ""}>overwrite（总是覆盖）</option>
              <option value="keep-local" ${upstream?.strategy === "keep-local" ? "selected" : ""}>keep-local（本地改过则跳过）</option>
            </select></label>

          <div class="full" id="upstream-github" ${upstreamType === "github" ? "" : "hidden"}>
            <div class="form-grid">
              <label class="field"><span>仓库 owner/repo</span>
                <input name="upstreamRepo" value="${escapeHtml(upstream?.repo ?? "")}" placeholder="cmliu/edgetunnel" spellcheck="false"></label>
              <label class="field"><span>文件路径</span>
                <input name="upstreamPath" value="${escapeHtml(upstream?.path ?? "")}" placeholder="_worker.js" spellcheck="false"></label>
              <label class="field"><span>分支 / tag（留空自动探测）</span>
                <input name="upstreamRef" value="${escapeHtml(upstream?.ref ?? "")}" placeholder="main" spellcheck="false"></label>
              <label class="field"><span>写入路径（留空用默认）</span>
                <input name="upstreamTarget" value="${escapeHtml(upstream?.target ?? "")}" placeholder="${escapeHtml(
                  type === "worker" ? `workers/${draft.name}/_worker.js` : `pages/${draft.name}/dist.zip`
                )}" spellcheck="false"></label>
            </div>
          </div>

          <div class="full" id="upstream-url" ${upstreamType === "url" ? "" : "hidden"}>
            <div class="form-grid">
              <label class="field full"><span>上游直链</span>
                <input name="upstreamUrl" value="${escapeHtml(upstream?.url ?? "")}" placeholder="https://example.com/dist.zip" spellcheck="false"></label>
              <label class="field full"><span>写入路径（留空用默认）</span>
                <input name="upstreamTargetUrl" value="${escapeHtml(upstream?.target ?? "")}" spellcheck="false"></label>
            </div>
          </div>
        </div>`;

      $('[name="upstreamType"]', formEl).addEventListener("change", (event) => {
        $("#upstream-github", formEl).hidden = event.target.value !== "github";
        $("#upstream-url", formEl).hidden = event.target.value !== "url";
      });
    }

    function collectForm() {
      const get = (name) => $(`[name="${name}"]`, formEl);
      draft.account = get("account").value;
      draft.enabled = get("enabled").checked;

      if (type === "worker") {
        draft.entry = get("entry").value.trim();
        draft.scriptName = get("scriptName").value.trim();
        draft.compatibilityDate = get("compatibilityDate").value.trim();
        const flags = splitList(get("compatibilityFlags").value);
        if (flags.length) draft.compatibilityFlags = flags;
        else delete draft.compatibilityFlags;
        draft.vars = linesToObject(get("vars").value);
        draft.secrets = linesToObject(get("secrets").value);
        draft.kv = linesToObject(get("kv").value);
        const crons = splitList(get("crons").value);
        if (crons.length) draft.crons = crons;
        else delete draft.crons;
        draft.workersDev = get("workersDev").checked;
        const routesText = get("routes").value.trim();
        if (routesText) {
          try {
            draft.routes = JSON.parse(routesText);
          } catch {
            throw new Error("路由必须是合法的 JSON 数组");
          }
        } else {
          delete draft.routes;
        }
      } else {
        draft.source = get("source").value.trim();
        draft.projectName = get("projectName").value.trim();
        draft.branch = get("branch").value.trim() || "main";
        draft.productionBranch = get("productionBranch").value.trim() || "main";
        draft.createIfMissing = get("createIfMissing").checked;
      }

      const upstreamType = get("upstreamType").value;
      if (upstreamType === "none") {
        delete draft.upstream;
      } else if (upstreamType === "github") {
        const target = get("upstreamTarget").value.trim();
        draft.upstream = {
          type: "github",
          repo: get("upstreamRepo").value.trim(),
          path: get("upstreamPath").value.trim(),
          ...(get("upstreamRef").value.trim() ? { ref: get("upstreamRef").value.trim() } : {}),
          strategy: get("upstreamStrategy").value,
          ...(target ? { target } : {}),
        };
      } else {
        const target = get("upstreamTargetUrl").value.trim();
        draft.upstream = {
          type: "url",
          url: get("upstreamUrl").value.trim(),
          strategy: get("upstreamStrategy").value,
          ...(target ? { target } : {}),
        };
      }

      // 清理空值，保持配置文件干净
      for (const key of ["vars", "secrets", "kv"]) {
        if (draft[key] && Object.keys(draft[key]).length === 0) delete draft[key];
      }
    }

    function syncJsonFromDraft() {
      $("#json-area", bodyEl).value = JSON.stringify(draft, null, 2);
    }

    $$("#editor-mode button", bodyEl).forEach((button) => {
      button.addEventListener("click", () => {
        const next = button.dataset.mode;
        if (next === mode) return;
        try {
          if (mode === "form") collectForm();
          else Object.assign(draft, JSON.parse($("#json-area", bodyEl).value));
        } catch (error) {
          toast(error.message, "err");
          return;
        }
        mode = next;
        $$("#editor-mode button", bodyEl).forEach((item) => item.classList.toggle("active", item === button));
        formEl.hidden = next !== "form";
        jsonEl.hidden = next !== "json";
        if (next === "json") syncJsonFromDraft();
        else renderForm();
      });
    });

    $('[data-act="cancel"]', footEl).addEventListener("click", close);
    $('[data-act="save"]', footEl).addEventListener("click", async () => {
      const saveButton = $('[data-act="save"]', footEl);
      saveButton.classList.add("loading");
      try {
        if (mode === "form") collectForm();
        else Object.assign(draft, JSON.parse($("#json-area", bodyEl).value));

        const list = type === "worker" ? state.config.projects.data.workers : state.config.projects.data.pages;
        const index = list.findIndex((item) => item.name === raw.name);
        if (index === -1) throw new Error("原项目已不存在，请刷新");
        list[index] = draft;

        await saveProjects(`chore(config): 更新项目 ${draft.name}`);
        close();
        toast("配置已保存，push 后会自动部署");
      } catch (error) {
        toast(error.message, "err");
      } finally {
        saveButton.classList.remove("loading");
      }
    });

    renderForm();
  }

  /* ------------------------------------------------------------------ 新建项目 */

  function openNewProject() {
    const accounts = Object.keys(state.config.accounts.data.accounts ?? {});
    if (accounts.length === 0) {
      toast("请先在「账户」中添加 Cloudflare 账户", "err");
      return;
    }

    const { bodyEl, footEl, close } = openModal({
      title: "新建项目",
      body: `
        <div class="form-grid">
          <label class="field"><span>类型</span>
            <select name="type">
              <option value="worker">Worker（单个 JS 文件）</option>
              <option value="pages">Pages（静态站点）</option>
            </select></label>
          <label class="field"><span>名称</span>
            <input name="name" placeholder="my-worker" spellcheck="false" autocomplete="off"></label>
          <label class="field"><span>部署到账户</span>
            <select name="account">${accounts.map((key) => `<option value="${escapeHtml(key)}">${escapeHtml(key)}</option>`).join("")}</select></label>
          <label class="field" id="pages-mode-wrap" hidden><span>站点来源</span>
            <select name="sourceMode">
              <option value="dir">目录（逐个上传文件）</option>
              <option value="zip">zip 压缩包</option>
            </select></label>
        </div>
        <p class="hint">创建后会生成占位文件并写入配置；push 触发首次部署。</p>`,
      footer: `<button class="btn ghost" data-act="cancel">取消</button>
               <button class="btn primary" data-act="create">创建</button>`,
    });

    const typeSelect = $('[name="type"]', bodyEl);
    typeSelect.addEventListener("change", () => {
      $("#pages-mode-wrap", bodyEl).hidden = typeSelect.value !== "pages";
    });

    $('[data-act="cancel"]', footEl).addEventListener("click", close);
    $('[data-act="create"]', footEl).addEventListener("click", async () => {
      const button = $('[data-act="create"]', footEl);
      const name = $('[name="name"]', bodyEl).value.trim();
      const type = typeSelect.value;
      const account = $('[name="account"]', bodyEl).value;
      const sourceMode = $('[name="sourceMode"]', bodyEl).value;

      if (!/^[a-z0-9][a-z0-9-]{1,40}$/i.test(name)) {
        toast("名称只能包含字母、数字和短横线（2-41 位）", "err");
        return;
      }
      if (allProjects().some((item) => item.raw.name === name && item.type === type)) {
        toast("同名项目已存在", "err");
        return;
      }

      button.classList.add("loading");
      try {
        if (type === "worker") {
          await api("/api/file", {
            method: "PUT",
            body: {
              path: `workers/${name}/_worker.js`,
              text: WORKER_STUB(name),
              message: `feat: 新建 Worker 项目 ${name}`,
            },
          });
          state.config.projects.data.workers = state.config.projects.data.workers ?? [];
          state.config.projects.data.workers.push({
            name,
            account,
            entry: `workers/${name}/_worker.js`,
            compatibilityDate: "2024-09-23",
            workersDev: true,
          });
        } else {
          state.config.projects.data.pages = state.config.projects.data.pages ?? [];
          if (sourceMode === "zip") {
            state.config.projects.data.pages.push({
              name,
              account,
              source: `pages/${name}/dist.zip`,
              branch: "main",
              productionBranch: "main",
              createIfMissing: true,
            });
          } else {
            await api("/api/file", {
              method: "PUT",
              body: {
                path: `pages/${name}/index.html`,
                text: PAGES_STUB(name),
                message: `feat: 新建 Pages 项目 ${name}`,
              },
            });
            state.config.projects.data.pages.push({
              name,
              account,
              source: `pages/${name}`,
              branch: "main",
              productionBranch: "main",
              createIfMissing: true,
            });
          }
        }

        await saveProjects(`feat: 新增项目 ${name}`);
        close();

        if (type === "pages" && sourceMode === "zip") {
          toast("已创建，请上传 dist.zip");
          openFileManager(name, "pages");
        } else {
          toast("项目已创建");
        }
      } catch (error) {
        toast(error.message, "err");
      } finally {
        button.classList.remove("loading");
      }
    });
  }

  const WORKER_STUB = (name) => `/**
 * ${name}
 * 由管理控制台创建。修改后 push 即可自动部署到 Cloudflare。
 */

export default {
  async fetch(request) {
    return new Response("Hello from ${name}", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};
`;

  const PAGES_STUB = (name) => `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${name}</title>
  </head>
  <body style="font-family:system-ui;padding:3rem;line-height:1.7">
    <h1>${name}</h1>
    <p>站点已创建。上传 <code>index.html</code> 覆盖本页即可。</p>
  </body>
</html>
`;

  /* ------------------------------------------------------------------ 文件管理 */

  function projectDir(raw, type) {
    if (type === "worker") return dirname(raw.entry ?? `workers/${raw.name}/_worker.js`);
    const source = raw.source ?? `pages/${raw.name}/dist.zip`;
    return /\.zip$/i.test(source) ? dirname(source) : source;
  }

  async function openFileManager(name, type) {
    const project = findProject(name, type);
    if (!project) return;
    const dir = projectDir(project.raw, type);

    const { bodyEl } = openModal({
      title: `文件 · ${dir}`,
      wide: true,
      body: `
        <div class="file-list" id="file-list"><div class="file-row"><span class="name muted">加载中…</span></div></div>
        <div class="upload-zone" id="upload-zone">
          <span>点击选择文件，或拖拽到此处上传</span>
          <input type="file" id="file-input" hidden ${type === "pages" ? 'accept=".zip,image/*,text/*,.html,.css,.js,.json"' : 'accept=".js,.mjs,.ts,.txt,.json"'}>
        </div>
        <p class="hint">${
          type === "worker"
            ? "上传同名文件会覆盖仓库中的对应文件；部署由 push 自动触发。"
            : "zip 会整体替换站点内容；也可逐个上传文件到该目录。"
        }</p>`,
    });

    const listEl = $("#file-list", bodyEl);

    async function refresh() {
      try {
        const data = await api(`/api/files?dir=${encodeURIComponent(dir)}`);
        if (!data.entries.length) {
          listEl.innerHTML = `<div class="file-row"><span class="name muted">目录为空</span></div>`;
          return;
        }
        listEl.innerHTML = data.entries
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(
            (entry) => `
            <div class="file-row" data-path="${escapeHtml(entry.path)}">
              <span class="name" title="${escapeHtml(entry.path)}">${escapeHtml(entry.name)}</span>
              <span class="size">${formatSize(entry.size)}</span>
              <button class="btn ghost small" data-act="open">编辑</button>
              <button class="btn danger small" data-act="delete">删除</button>
            </div>`
          )
          .join("");
      } catch (error) {
        listEl.innerHTML = `<div class="file-row"><span class="name" style="color:var(--red)">${escapeHtml(error.message)}</span></div>`;
      }
    }

    listEl.addEventListener("click", async (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const row = button.closest(".file-row");
      const path = row.dataset.path;

      if (button.dataset.act === "open") {
        openTextEditor(path, refresh);
      } else if (button.dataset.act === "delete") {
        const ok = await confirmModal({
          title: "删除文件",
          message: `确认删除 ${path}？该操作会提交到仓库，可通过 git 历史恢复。`,
          confirmText: "删除",
          danger: true,
        });
        if (!ok) return;
        try {
          await api("/api/file", { method: "DELETE", body: { path } });
          toast("已删除");
          await refresh();
        } catch (error) {
          toast(error.message, "err");
        }
      }
    });

    async function uploadFiles(files) {
      for (const file of files) {
        try {
          const base64 = await readFileAsBase64(file);
          await api("/api/file", {
            method: "PUT",
            body: {
              path: `${dir}/${file.name}`.replace(/\/+/g, "/"),
              base64,
              message: `chore: 上传 ${file.name}`,
            },
          });
          toast(`已上传 ${file.name}`);
        } catch (error) {
          toast(`${file.name}: ${error.message}`, "err");
        }
      }
      await refresh();
      await loadConfig();
      renderProjects();
    }

    const zone = $("#upload-zone", bodyEl);
    const input = $("#file-input", bodyEl);
    zone.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      if (input.files?.length) uploadFiles([...input.files]);
      input.value = "";
    });
    zone.addEventListener("dragover", (event) => {
      event.preventDefault();
      zone.classList.add("drag");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("drag"));
    zone.addEventListener("drop", (event) => {
      event.preventDefault();
      zone.classList.remove("drag");
      if (event.dataTransfer?.files?.length) uploadFiles([...event.dataTransfer.files]);
    });

    await refresh();
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
      reader.onerror = () => reject(new Error("读取文件失败"));
      reader.readAsDataURL(file);
    });
  }

  async function openTextEditor(path, onSaved) {
    const { bodyEl, footEl, close } = openModal({
      title: path,
      wide: true,
      body: `<textarea id="text-area" spellcheck="false" style="min-height:420px">加载中…</textarea>`,
      footer: `<button class="btn ghost" data-act="cancel">关闭</button>
               <button class="btn primary" data-act="save">保存</button>`,
    });

    const area = $("#text-area", bodyEl);
    let sha = null;
    try {
      const file = await api(`/api/file?path=${encodeURIComponent(path)}`);
      if (!file.text) throw new Error("该文件是二进制内容，无法在线编辑");
      sha = file.sha;
      area.value = file.text;
    } catch (error) {
      area.value = "";
      toast(error.message, "err");
    }

    $('[data-act="cancel"]', footEl).addEventListener("click", close);
    $('[data-act="save"]', footEl).addEventListener("click", async () => {
      try {
        await api("/api/file", { method: "PUT", body: { path, text: area.value, sha, message: `chore: 更新 ${path}` } });
        toast("已保存");
        close();
        if (onSaved) onSaved();
      } catch (error) {
        toast(error.message, "err");
      }
    });
  }

  /* ------------------------------------------------------------------ 账户 */

  function renderAccounts() {
    const grid = $("#accounts-grid");
    const accounts = state.config.accounts.data.accounts ?? {};
    grid.innerHTML = Object.entries(accounts)
      .map(
        ([key, account]) => `
        <article class="card">
          <div class="account-row">
            <span class="account-key">${escapeHtml(key)}</span>
            <span class="badge">${escapeHtml(account.label ?? "未命名")}</span>
          </div>
          <div class="account-id" title="${escapeHtml(account.accountId ?? "")}">
            ${escapeHtml(account.accountId || "accountId 未填写（由 Token 自动探测）")}
          </div>
          <div class="muted" style="font-size:.78rem">Token 环境变量：<code>${escapeHtml(account.tokenEnv ?? `CF_TOKEN_${key.toUpperCase()}`)}</code></div>
        </article>`
      )
      .join("");
  }

  function openAccountsEditor() {
    const current = state.config.accounts.data;
    const { bodyEl, footEl, close } = openModal({
      title: "编辑 config/accounts.json",
      wide: true,
      body: `<textarea id="accounts-area" spellcheck="false" style="min-height:380px">${escapeHtml(
        JSON.stringify(current, null, 2)
      )}</textarea>
      <p class="hint">API Token 不写在这里。这里只声明账户别名与 accountId，令牌通过 GitHub Secrets 注入。</p>`,
      footer: `<button class="btn ghost" data-act="cancel">取消</button>
               <button class="btn primary" data-act="save">保存</button>`,
    });

    $('[data-act="cancel"]', footEl).addEventListener("click", close);
    $('[data-act="save"]', footEl).addEventListener("click", async () => {
      try {
        const data = JSON.parse($("#accounts-area", bodyEl).value);
        const result = await api("/api/config/accounts", {
          method: "PUT",
          body: { data, sha: state.config.accounts.sha, message: "chore(config): 更新账户配置" },
        });
        state.config.accounts.sha = result.sha;
        state.config.accounts.data = data;
        renderAccounts();
        renderProjects();
        close();
        toast("账户配置已保存");
      } catch (error) {
        toast(error.message, "err");
      }
    });
  }

  /* ------------------------------------------------------------------ 运行记录 */

  function renderRuns(runs) {
    const list = $("#runs-list");
    if (!runs.length) {
      list.innerHTML = `<div class="empty">暂无运行记录</div>`;
      return;
    }
    list.innerHTML = runs
      .map((run) => {
        const status = run.status === "completed" ? run.conclusion : run.status;
        const label = {
          success: "成功",
          failure: "失败",
          cancelled: "已取消",
          in_progress: "运行中",
          queued: "排队中",
        }[status] ?? status;
        return `
        <a class="run" href="${escapeHtml(run.url)}" target="_blank" rel="noopener noreferrer">
          <span class="dot ${escapeHtml(status)}"></span>
          <span class="run-title">${escapeHtml(run.title || run.name)}</span>
          <span class="badge">${escapeHtml(run.workflow)}</span>
          <span class="run-meta">${escapeHtml(label)} · ${escapeHtml(formatTime(run.createdAt))}</span>
        </a>`;
      })
      .join("");
  }

  async function refreshRuns() {
    try {
      const data = await api("/api/runs?limit=10");
      renderRuns(data.runs);
    } catch (error) {
      $("#runs-list").innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
    }
  }

  function startRunsPolling() {
    stopRunsPolling();
    state.runsTimer = setInterval(() => {
      if (state.tab === "runs") refreshRuns();
    }, 15000);
  }

  function stopRunsPolling() {
    if (state.runsTimer) clearInterval(state.runsTimer);
    state.runsTimer = null;
  }

  /* ------------------------------------------------------------------ 设置 */

  function renderSettings() {
    $("#setting-api").textContent = state.apiBase;
    $("#setting-repo").textContent = state.health?.repo || "—";
    $("#setting-branch").textContent = state.health?.branch || "—";

    const configured = state.health?.configured ?? {};
    const items = [
      ["ADMIN_PASSWORD", configured.password, "管理员密码", false],
      ["GITHUB_TOKEN", configured.github, "GitHub 访问令牌", false],
      ["SESSION_SECRET", configured.sessionSecret, "会话签名密钥", true],
      ["REPO", Boolean(state.health?.repo), "仓库地址", false],
    ];
    $("#setting-credentials").innerHTML = items
      .map(([key, ok, label, optional]) => {
        const status = ok ? "ok" : optional ? "warn" : "bad";
        const mark = ok ? "✔" : optional ? "–" : "✖";
        const note = optional && !ok ? "（可省略）" : "";
        return `
        <div class="cred ${status}">
          <span class="mark">${mark}</span>
          <code>${escapeHtml(key)}</code>
          <span class="muted" style="margin-left:auto">${escapeHtml(label)}${note}</span>
        </div>`;
      })
      .join("");

    const repo = state.health?.repo;
    if (repo) {
      $("#setting-credentials").insertAdjacentHTML(
        "beforeend",
        `<a class="btn ghost small" style="margin-top:6px" target="_blank" rel="noopener noreferrer"
            href="https://github.com/${repo}/settings/secrets/actions">配置 GitHub Secrets</a>`
      );
    }

    $$("#panel-settings a[data-doc]").forEach((link) => {
      link.href = repo ? `https://github.com/${repo}/blob/main/${link.dataset.doc}` : "#";
    });
  }

  /* ------------------------------------------------------------------ 事件绑定 */

  function switchTab(tab) {
    state.tab = tab;
    $$(".tab").forEach((button) => button.classList.toggle("active", button.dataset.tab === tab));
    $$(".panel").forEach((panel) => panel.classList.toggle("active", panel.id === `panel-${tab}`));
    if (tab === "runs") refreshRuns();
  }

  function bindEvents() {
    $("#login-form").addEventListener("submit", handleLogin);
    $("#logout").addEventListener("click", () => logout("已退出登录"));

    $$(".tab").forEach((button) => button.addEventListener("click", () => switchTab(button.dataset.tab)));

    $("#projects-grid").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-act]");
      if (!button) return;
      const card = button.closest("article");
      const name = card.dataset.name;
      const type = card.dataset.type;
      const project = findProject(name, type);
      if (!project) return;

      if (button.dataset.act === "edit") openProjectEditor(project);
      else if (button.dataset.act === "files") openFileManager(name, type);
      else if (button.dataset.act === "deploy") deployProject(name);
      else if (button.dataset.act === "sync") syncProject(name);
      else if (button.dataset.act === "check") checkUpstream(name, type, project.raw);
    });

    $("#btn-refresh-projects").addEventListener("click", async () => {
      try {
        await loadConfig();
        renderAll();
        toast("已刷新");
      } catch (error) {
        toast(error.message, "err");
      }
    });

    $("#btn-new-project").addEventListener("click", openNewProject);

    $("#btn-deploy-all").addEventListener("click", async () => {
      const ok = await confirmModal({
        title: "全部部署",
        message: "将对所有已启用项目触发一次部署。确定继续？",
        confirmText: "开始部署",
      });
      if (ok) deployProject("all");
    });

    $("#btn-accounts-json").addEventListener("click", openAccountsEditor);
    $("#btn-refresh-runs").addEventListener("click", refreshRuns);

    $("#btn-change-api").addEventListener("click", async () => {
      const next = window.prompt("输入新的 API 地址", state.apiBase);
      if (!next) return;
      state.apiBase = next.trim().replace(/\/+$/, "");
      store.apiBase = state.apiBase;
      logout("API 地址已更新，请重新登录");
    });

    // 快捷键：Cmd/Ctrl + K 聚焦搜索（预留）
    document.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
      }
    });
  }

  /* ------------------------------------------------------------------ 引导 */

  async function boot() {
    state.apiBase = store.apiBase;
    state.token = store.token;
    bindEvents();

    if (!state.apiBase) {
      showLogin();
      return;
    }

    if (!state.token) {
      showLogin();
      return;
    }

    try {
      await enterApp();
      startRunsPolling();
    } catch {
      showLogin();
    }
  }

  boot();
})();
