# 上手指南（从零到可用）

按顺序做完这一篇，你就能：push 即部署、浏览器里管理项目、上游自动跟进。

全程大约 15 分钟，只需要两个平台：**Cloudflare** 和 **GitHub**。

---

## 0. 先搞清楚要准备什么

一共 **3 个凭据**，分别解决不同问题，不要混：

| 凭据                       | 干什么用           | 谁在用                | 有效期 |
| ------------------------ | -------------- | ------------------ | --- |
| **Cloudflare API Token** | 把代码部署到你的 CF 账户 | GitHub Actions     | 自己定 |
| **GitHub PAT**（个人访问令牌）   | 让管理界面能读写本仓库    | `admin-api` Worker | 自己定 |
| **管理员密码**                | 登录管理界面         | 你自己                | 永久  |

前两个都是"钥匙"，**只显示一次**，拿到就立刻存进密码管理器。

---

## 1. 拿 Cloudflare Account ID

登录 <https://dash.cloudflare.com> 后，看浏览器地址栏：

```
https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/...
                            └────────── 这一段就是 Account ID ──────────┘
```

也可以在 **Workers & Pages** 页面右侧栏找到。

> **可以跳过这步**：如果这个 Token 只能看到一个账户，本工具会自动探测。  
> 想手填就写进 `config/accounts.json` 的 `accountId`。

---

## 2. 创建 Cloudflare API Token

打开 <https://dash.cloudflare.com/profile/api-tokens> → **Create Token** → 最下面 **Create Custom Token**。

### 权限（Permissions）勾这几项

| 权限                             | 级别   | 作用              |
| ------------------------------ | ---- | --------------- |
| Account → **Workers Scripts**  | Edit | 部署 Worker       |
| Account → **Cloudflare Pages** | Edit | 部署 Pages        |
| Account → **Account Settings** | Read | 自动探测 Account ID |

### 如果还要用这些功能，再追加

| 权限                                      | 作用                  |
| --------------------------------------- | ------------------- |
| Account → **Workers KV Storage** : Edit | 配置里 KV 用「名称」而非 ID 时 |
| Account → **D1** : Edit                 | 配置里 D1 用「名称」时       |
| Zone → **Zone** : Read                  | 配置自定义域名 `routes` 时  |
| Zone → **Workers Routes** : Edit        | 配置自定义域名 `routes` 时  |

### 资源范围

- **Account Resources**：Include → 选中你的账户
- **Zone Resources**：只有勾了 Zone 相关权限时才需要，选对应域名

点 **Continue to summary** → **Create Token** → 复制那串字符（页面关掉就再也看不到）。

> 不要用 Global API Key（全局密钥）。它等于账号密码，权限过大。



---

## 3. 创建 GitHub PAT（给管理界面用）

打开 <https://github.com/settings/personal-access-tokens/new>

| 字段                | 填什么                                               |
| ----------------- | ------------------------------------------------- |
| Token name        | `cf-auto-update-admin`                            |
| Expiration        | 90 天或自定义                                          |
| Repository access | **Only select repositories** → 选 `cf-auto-update` |

**Permissions → Repository permissions**：

| 权限           | 级别                |
| ------------ | ----------------- |
| **Actions**  | Read and write    |
| **Contents** | Read and write    |
| **Metadata** | Read（选中上面两项后自动带上） |

**Generate token** → 复制 `github_pat_xxxxxxxx`。

> 如果你不打算用图形界面，这步可以跳过，只用命令行的 push 流程也能工作。

---

## 4. 配置 GitHub Secrets（关键一步）

打开 <https://github.com/666mingqing6/cf-auto-update/settings/secrets/actions>  
→ **New repository secret**，建 **两个**。

### 第一个：`CF_TOKENS_JSON`

部署时用，告诉工具"用哪个 Token 部署到哪个账户"。

```json
{
  "main": "第 2 步拿到的 Cloudflare API Token"
}
```

`main` 就是 `config/accounts.json` 里的账户键名，可以改成 `work`、`personal` 等。

### 第二个：`CF_SECRETS_JSON`

注入到 Worker 的密钥绑定，管理界面靠它工作。

```json
{
  "admin-api": {
    "ADMIN_PASSWORD": "你自己定的管理员密码",
    "GITHUB_TOKEN": "第 3 步拿到的 github_pat_xxx",
    "SESSION_SECRET": "随便一串 32 位以上随机字符"
  }
}
```

- `admin-api` 对应 `config/projects.json` 里的项目名，**不要改**
- `SESSION_SECRET` 可以省略（会用密码派生），但建议单独设置
- 以后给别的 Worker 配密钥，也在这一层加一个节点，例如  
  `"edgetunnel": { "UUID": "xxxx-xxxx" }`

> 两个 Secret 是**独立**的：前者给部署管道用，后者给 Worker 运行时用。  
> 少配第一个 → 部署跳过；少配第二个 → Worker 能上线但登录报 503。

---

## 5. 确认仓库里的配置

### `config/accounts.json`

```json
{
  "accounts": {
    "main": { "label": "主账号", "accountId": "", "tokenEnv": "CF_TOKEN_MAIN" }
  }
}
```

`accountId` 留空即可。有多个账户就再加一个键（`backup` 等），  
并在 `CF_TOKENS_JSON` 里补上同名 key。

### `config/projects.json`

仓库自带 4 个项目，按需保留：

| 项目           | 类型     | 默认状态   | 说明              |
| ------------ | ------ | ------ | --------------- |
| `admin-api`  | Worker | 启用     | 管理界面后端，**建议保留** |
| `admin-ui`   | Pages  | 启用     | 管理界面前端，**建议保留** |
| `demo-site`  | Pages  | 启用     | 演示站点，验证链路用，可删   |
| `edgetunnel` | Worker | **停用** | 上游同步示例，拉取上游后再启用 |

如果 `admin-ui` 或 `demo-site` 的名字在你的 Cloudflare 账户里已被占用，  
改对应的 `projectName` 即可（Pages 项目名全局唯一）。

---

## 6. 跑第一次部署

**推荐用方式 A**。注意：只改了 GitHub Secrets 而不改文件时，push 是**不会**触发部署的  
（workflow 配了路径过滤，空提交不命中），所以首次务必手动触发。

### 方式 A：手动触发（推荐首次使用）

打开 <https://github.com/666mingqing6/cf-auto-update/actions/workflows/deploy.yml>  
→ 右侧 **Run workflow** → `project` 填 `all` → **Run workflow**。

### 方式 B：改文件后 push

随便改动仓库里的一个文件（比如 README 加一行），提交并推送，`deploy.yml` 会自动运行。

### 看结果

进入这次运行 → 点 **部署** job。成功时日志末尾有一张结果表，形如：

```
项目         类型    账户  结果  详情
admin-api    Worker  main  成功  ESM 23.3KB ｜ 3 个绑定 ｜ 版本 a1b2c3d4 ｜ https://cf-admin-api.xxx.workers.dev
admin-ui     Pages   main  成功  5 个文件 ｜ 新上传 5 ｜ 生产环境 ｜ https://admin-ui.pages.dev
```

**这两个 URL 就是你要的地址**，日志里直接给出，不用去控制台翻。

> 如果日志显示「未检测到任何 Cloudflare API Token」→ 回第 4 步检查 `CF_TOKENS_JSON`。

---

## 7. 两个地址分别是什么

| 地址     | 长相                                        | 用途               |
| ------ | ----------------------------------------- | ---------------- |
| Worker | `https://cf-admin-api.<你的子域>.workers.dev` | **接口地址**，登录界面时填它 |
| Pages  | `https://admin-ui.pages.dev`              | **管理界面**，用浏览器打开它 |

验证 Worker 是否正常：浏览器直接打开 Worker 地址，应返回一段 JSON 接口清单。

验证 Pages：打开后应看到深色的登录页。

> 地址记不住也没关系：Cloudflare 控制台 → **Workers & Pages** → 点项目名 → 右侧就能看到访问地址。



---

## 8. 登录管理界面

1. 打开 Pages 地址
2. 点开 **「API 地址」**，填入 Worker 地址（`https://cf-admin-api.xxx.workers.dev`）
3. 输入 `ADMIN_PASSWORD`
4. 登录

地址会记在浏览器里，下次只输密码。

**想省掉每次填写**：把地址写进 `web/config.js` 的 `apiBase`，push 一次即可。

---

## 9. 日常使用的四件事

### ① 改 Worker 代码

界面 → 项目卡片 → **文件** → 点 `_worker.js` 的 **编辑** → 改完 **保存**。

保存即产生一次 commit，`deploy.yml` 自动接手部署。想立刻看结果就去 **运行记录**。

### ② 换 Pages 内容

界面 → 项目卡片 → **文件** → 把新的 `dist.zip` 拖进上传区（同名覆盖）。

> zip 里根目录必须有 `index.html`；多套一层目录会被自动剥离。

### ③ 新增项目

界面 → **新建项目** → 选类型、填名称、选账户 → 创建。

- Worker：自动生成 `workers/<名称>/_worker.js` 占位文件
- Pages：可选「目录」模式（生成占位页）或「zip」模式（随后上传压缩包）

### ④ 跟进上游项目

界面 → 项目卡片 → **编辑** → 拉到底部「上游同步」：

- 类型选 **GitHub 仓库文件**
- 填 `owner/repo`（如 `cmliu/edgetunnel`）、文件路径（`_worker.js`）、分支（`main`）
- 保存

之后有两种更新方式：

- **手动**：点 **检查更新**（比对哈希，告诉你上游有没有变）→ 点 **同步上游**
- **自动**：每天 03:17 UTC（北京时间 11:17）由 `sync-upstream.yml` 自动检查、拉取、部署、提交

---

## 10. 验证清单

全部打勾说明链路通了：

- [ ] Actions → **Doctor** 运行成功，没有"缺少核心权限"
- [ ] **Deploy** 运行成功，结果表里 `admin-api` 与 `admin-ui` 都是"成功"
- [ ] 浏览器打开 Worker 地址，看到接口清单 JSON
- [ ] 浏览器打开 Pages 地址，看到登录页
- [ ] 能登录，且"项目"页能看到 4 张卡片
- [ ] 点某张卡片的 **部署**，几十秒后"运行记录"出现新的成功运行
- [ ] 打开 `demo-site` 的地址，看到示例页面

---

## 11. 卡住时先看这里

| 现象                                | 原因                                   | 处理                                                |
| --------------------------------- | ------------------------------------ | ------------------------------------------------- |
| 部署日志「未检测到任何 Cloudflare API Token」 | `CF_TOKENS_JSON` 没配或名字拼错             | 回第 4 步，注意 JSON 是 `{"main":"..."}`                 |
| `HTTP 403` + `code 10000`         | Token 缺权限                            | 按第 2 步补齐，或跑 Doctor 看缺哪项                           |
| 登录提示「无法连接 API」                    | Worker 地址错 / 未部署成功                   | 浏览器直接打开 Worker 地址看是否返回 JSON                       |
| 登录提示「密码错误」但确认没输错                  | `ADMIN_PASSWORD` 没进到 Worker          | 打开 Worker 的 `/api/health`，看 `configured.password` |
| 登录提示 503                          | `CF_SECRETS_JSON` 里没有 `admin-api` 节点 | 回第 4 步补上，重新部署                                     |
| Pages 打开是 404                     | zip 根目录没有 `index.html`               | 重新打包：`cd dist && zip -r ../dist.zip .`            |
| 界面能登录但改配置报 403                    | GitHub PAT 权限不足                      | Contents 需要 **Read and write**                    |
| 定时同步没跑                            | 仓库 60 天无活动会被暂停                       | 随便提交一次即可恢复                                        |

更细的排查见 [troubleshooting.md](./troubleshooting.md)，权限细节见 [api-token.md](./api-token.md)。
