# 常见问题排查

按"现象 → 原因 → 处理"组织。遇到报错先跑 `npm run doctor`，多数权限问题一眼可见。

---

## 部署根本没触发

**现象**：push 了文件，Actions 里没有新的 Deploy 运行。

**原因**：`deploy.yml` 只在 `main` 分支、且改动命中 `workers/**`、`pages/**`、`config/**`、`scripts/**` 时触发。

**处理**：
- 确认推送的是 `main` 分支（要改分支名就改 workflow 里的 `branches`）；
- 只改了 README 这类文件不会触发，这是有意为之；
- 手动跑：Actions → Deploy to Cloudflare → Run workflow → 填项目名或 `all`。

---

## 触发了，但提示"没有需要部署的项目"

**现象**：workflow 成功，日志里 `本次提交没有文件变更` 或项目列表为空。

**原因**：
1. 改动文件不在任何项目的监听路径下；
2. `fetch-depth: 0` 被去掉了，导致 `git diff` 拿不到基线，增量检测失效（此时工具会降级为全量，日志会说明）；
3. 项目被 `enabled: false` 停用了。

**处理**：先看日志里的 `增量部署：N 个文件变更 → M 个项目` 这一行；
需要强制全量就跑 `--all`。

---

## `HTTP 401` / `HTTP 403`

见 [api-token.md 的报错对照表](./api-token.md#7-报错对照)。

最常见的是：Token 建好了，但 **Account Resources 里没选中账户**，
或者忘了加 `Workers Scripts : Edit`。

---

## Worker 上传成功，但访问时 500 / 报语法错误

**现象**：日志显示部署成功，线上却报 `SyntaxError`、`Unexpected token 'export'`。

**原因**：模块形态判断错了。
ES Module（`export default { fetch }`）必须用 `main_module` 上传，
经典 Service Worker（`addEventListener('fetch')`）必须用 `body_part`。

**处理**：在项目配置里显式指定：

```json
"module": true
```

工具默认会自动判断（含 `export default` / `import` 视为 ESM），
但如果代码里有奇怪的注释或字符串干扰了判断，手动指定最稳。

---

## `找不到 KV namespace "xxx"`

**原因**：`kv` 里写的是命名空间**名称**，需要调 API 解析成 ID，而这需要 `Workers KV Storage:Read`；
或者名称拼错了。

**处理**：
- 补权限；或
- 直接把 32 位 ID 填进去，跳过解析：

```json
"kv": { "KV": "0123456789abcdef0123456789abcdef" }
```

---

## Pages 部署成功，但打开站点是 404

**原因**：
1. zip 里没有根目录的 `index.html`；
2. 多套了一层目录，且工具没能自动剥离（例如 zip 里既有 `dist/index.html` 又有其他根级文件）。

**处理**：重新打包，确保 `index.html` 在压缩包根目录：

```bash
# 正确：进入站点目录后打包内容，而不是打包目录本身
cd dist && zip -r ../dist.zip .
```

Windows：

```powershell
Compress-Archive -Path .\dist\* -DestinationPath .\dist.zip -Force
```

---

## Pages 报"项目不存在"且没有自动创建

**原因**：`createIfMissing: false`，或者 Token 缺 `Cloudflare Pages:Edit`。

**处理**：改成 `true`，或在控制台手动建一个同名项目。

---

## 压缩包里的 `_worker.js` 被忽略

这是**预期行为**。Pages Functions / 高级模式需要先打包成 Cloudflare 专用 bundle 格式，
本工具只做纯静态部署。需要 Functions 时请用 wrangler 或把逻辑拆成独立 Worker。

日志里会有明确警告，不会静默失败。

---

## 中文文件名乱码

**原因**：zip 的文件名编码不是 UTF-8（旧版 Windows 压缩工具常用 GBK）。

**处理**：用 7-Zip / 现代 Windows 资源管理器 / macOS 重新压缩，或把文件名改成英文。
部署到 Pages 的静态资源本来也建议用 ASCII 文件名。

---

## sync 工作流提交失败

**现象**：`git push 失败（可能是权限不足或分支受保护）`。

**原因**：
1. workflow 缺 `permissions: contents: write`（本仓库已配好，fork 后请保留）；
2. 分支保护规则禁止 GitHub Actions 直接推送。

**处理**：到 Settings → Actions → General 确认 Workflow permissions 是
**Read and write**；或把 `main` 的分支保护规则放宽给 `github-actions[bot]`。

> 注意：即使提交失败，**部署已经在提交之前完成了**，线上是新的。

---

## 定时任务没按时跑

GitHub 的 `schedule` 只在默认分支生效，且高峰期会延迟。
如果连续几天完全不跑，仓库 60 天无活动会被自动暂停定时任务——随便提交一次即可恢复。

---

## Worker 提示体积超限

免费版单脚本上限 10MB（压缩后），付费版 25MB。
本项目不做打包压缩，直接上传源文件。超过上限时请先本地 esbuild 打包成单文件再放进来。

---

## 想看更多日志

```bash
DEBUG=1 node scripts/deploy.mjs --all
```

会打印完整堆栈。CI 里临时加一行 `env: DEBUG: 1` 即可。
