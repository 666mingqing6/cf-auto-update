# cf-auto-update

**把 Cloudflare Workers / Pages 的部署变成一次 `git push`。**

多账户、多项目、上游源码自动跟进——不用再打开 Cloudflare 控制台复制粘贴代码。

[![Deploy](https://github.com/666mingqing6/cf-auto-update/actions/workflows/deploy.yml/badge.svg)](https://github.com/666mingqing6/cf-auto-update/actions/workflows/deploy.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-3c873a)](https://nodejs.org)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](package.json)
[![License](https://img.shields.io/badge/license-MIT-black)](LICENSE)

---

## 它解决什么

三个具体场景，如果你也遇到过，这个仓库就是为你写的：

**1. 改个 Worker 要开控制台**
线上 Worker 出问题，得登录 Cloudflare → Workers → 选脚本 → Quick Edit → 粘贴 → Save。
没有版本管理，改错了只能凭记忆回滚。

**2. 照抄的上游项目更新了**
你用着 [cmliu/edgetunnel](https://github.com/cmliu/edgetunnel) 这类项目，一行代码都不改。
但上游一更新，你就得手动同步一次——忘了同步就可能一直跑着有 bug 的旧版本。

**3. 多个账户、多个项目来回切**
公司一个账户、自己一个账户，每个账户下好几个 Worker 和 Pages。
控制台切来切去，很容易改错环境。

现在这些操作变成：

```
往 workers/ 丢一个 .js 文件 → push → 自动部署
往 pages/ 丢一个 dist.zip  → push → 自动部署
上游更新 → 定时任务自动拉取 → 自动部署 → 自动提交
```

---

## 功能

| 能力 | 说明 |
| --- | --- |
| 🚀 **push 即部署** | 改动 `workers/foo/_worker.js` 只部署 `foo`，不碰其他项目 |
| 🔁 **上游自动同步** | 声明 `upstream` 后每天检查上游，有更新自动拉取、部署、提交 |
| 📦 **Pages zip 直传** | 丢一个 `dist.zip` 就完成部署，自动解压、哈希去重、增量上传 |
| 👥 **多账户** | 一个仓库管理任意多个 Cloudflare 账户，按项目指定归属 |
| 🧩 **完整绑定支持** | KV / D1 / R2 / Service / AI / Durable Objects / 变量 / 密钥 / 路由 / 定时器 |
| 🔍 **权限体检** | `npm run doctor` 逐项告诉你缺哪个 API 权限，而不是丢一句 401 |
| 🖥️ **图形化控制台** | 浏览器登录后管理项目、上传文件、配置上游、触发部署（[docs/admin-ui.md](docs/admin-ui.md)） |
| 📊 **结果看板** | 每次运行自动生成部署结果表，写进 Actions Summary |
| 📦 **零依赖** | 不装任何 npm 包，不用 wrangler，Node 20+ 直接跑 |
| 🧪 **带测试** | 内置 mock Cloudflare API 的端到端测试，锁住请求格式 |

---

## 工作原理

```mermaid
flowchart LR
    subgraph repo["你的仓库"]
        W["workers/&lt;项目&gt;/_worker.js"]
        P["pages/&lt;项目&gt;/dist.zip"]
        C["config/*.json"]
    end

    subgraph gh["GitHub Actions"]
        D["deploy.yml<br/>增量检测 → 部署"]
        S["sync-upstream.yml<br/>拉取上游 → 部署 → 提交"]
    end

    subgraph cf["Cloudflare"]
        A1["账户 A"]
        A2["账户 B"]
    end

    W -->|push| D
    P -->|push| D
    C -->|push| D
    U["上游仓库<br/>cmliu/edgetunnel"] -->|每天检查| S
    S -->|写回文件| W
    D -->|Workers API| A1
    D -->|Pages API| A2
    S -->|Workers API| A1
```

部署时的增量判断：

```
git diff 前后两个 commit
        ↓
workers/edgetunnel/_worker.js 变了  →  只部署 edgetunnel
pages/blog/dist.zip 变了            →  只部署 blog
config/projects.json 变了           →  逐项目比对 JSON，只部署配置真正变了的
其他文件变了                        →  什么都不做
```

---

## 快速开始

> 需要一份逐步骤、带截图位置说明的完整教程？看 **[docs/getting-started.md](docs/getting-started.md)**。
> 下面是压缩版。

### 1. Fork 或克隆本仓库

```bash
git clone https://github.com/666mingqing6/cf-auto-update.git
cd cf-auto-update
```

### 2. 创建 Cloudflare API Token

控制台 → 我的个人资料 → API Tokens → Create Token → **Create Custom Token**，
勾选这两项就够跑起来：

| 权限 | 用途 |
| --- | --- |
| `Workers Scripts : Edit` | 部署 Worker |
| `Cloudflare Pages : Edit` | 部署 Pages |

完整清单（KV、D1、自定义域名等）见 **[docs/api-token.md](docs/api-token.md)**。

### 3. 把 Token 存进 GitHub Secrets

仓库 Settings → Secrets and variables → Actions → New repository secret：

- **Name**：`CF_TOKENS_JSON`
- **Value**：

```json
{ "main": "你的Token" }
```

用单个 JSON 的好处是：以后加账户不用改任何 workflow 文件。

> 也可以按账户分别建 `CF_TOKEN_MAIN`、`CF_TOKEN_BACKUP`，见文档。

### 4. 配置账户与项目

`config/accounts.json`：

```json
{
  "accounts": {
    "main": { "label": "主账号", "accountId": "", "tokenEnv": "CF_TOKEN_MAIN" }
  }
}
```

`config/projects.json`：

```json
{
  "workers": [
    {
      "name": "edgetunnel",
      "account": "main",
      "entry": "workers/edgetunnel/_worker.js",
      "compatibilityDate": "2024-09-23",
      "kv": { "KV": "edgetunnel-kv" },
      "upstream": {
        "type": "github",
        "repo": "cmliu/edgetunnel",
        "path": "_worker.js",
        "ref": "main"
      }
    }
  ],
  "pages": [
    {
      "name": "demo-site",
      "account": "main",
      "source": "pages/demo-site/dist.zip"
    }
  ]
}
```

### 5. 推送，收工

```bash
git add -A && git commit -m "chore: 初始化配置" && git push
```

之后：

- 改 `workers/xxx/_worker.js` → 自动部署那个 Worker
- 换 `pages/xxx/dist.zip` → 自动部署那个 Pages
- 什么都不做 → 每天自动跟进上游

第一次用建议先跑一次体检：

```bash
npm run doctor
```

---

## 图形化管理界面

不想每次都改 JSON？仓库自带一套 Web 控制台：

- 打开页面先验证管理员密码，通过后可管理全部项目
- 项目卡片列表，支持新建、编辑、启用/停用
- 直接上传 `_worker.js`、`dist.zip`，或在线上编辑文本文件
- 图形化配置上游地址、KV、定时器、路由等字段
- 一键「部署」「同步上游」「检查更新」，并查看运行记录

它由两个项目组成：`admin-ui`（Pages 静态站）+ `admin-api`（Worker 后端）。
密码与 GitHub 令牌只存在 Worker Secret 里，浏览器仅持有 12 小时有效的会话令牌。

三步启用：

1. 建一个 GitHub 细粒度 PAT：`Contents` 读写 + `Actions` 读写 + `Metadata` 读
2. 在 `CF_SECRETS_JSON` 里加 `admin-api` 节点：`ADMIN_PASSWORD`、`GITHUB_TOKEN`、`SESSION_SECRET`
3. 到 Actions 手动运行一次 **Deploy to Cloudflare**（只改 Secrets 不会触发 push），部署完成后打开 Pages 地址登录

```json
{
  "admin-api": {
    "ADMIN_PASSWORD": "你的强密码",
    "GITHUB_TOKEN": "github_pat_xxx",
    "SESSION_SECRET": "32 位以上随机串"
  }
}
```

详见 **[docs/admin-ui.md](docs/admin-ui.md)**。

---

## 目录结构

```
.
├── config/
│   ├── accounts.json          # 账户（Token 走 Secrets，不落盘）
│   └── projects.json          # 项目清单
├── schema/                    # JSON Schema，编辑器自动补全
├── workers/
│   ├── admin-api/             # 图形控制台的后端（自带）
│   │   └── _worker.js
│   └── <项目>/
│       └── _worker.js         # 入口文件
├── pages/
│   └── <项目>/
│       └── dist.zip           # 静态站点压缩包
├── web/                       # 图形控制台前端（零构建静态站）
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── scripts/
│   ├── deploy.mjs             # 部署入口（增量 / 全量 / 指定项目）
│   ├── sync.mjs               # 上游同步入口
│   ├── doctor.mjs             # 权限体检
│   ├── validate.mjs           # 离线配置校验
│   └── lib/                   # CF 客户端、ZIP 解析、Pages/Workers 部署实现
├── tests/                     # 冒烟测试 + mock API 端到端测试
├── docs/
│   ├── api-token.md           # ★ 需要哪些 Cloudflare 权限
│   ├── configuration.md       # 配置字段全解
│   ├── upstream-sync.md       # 上游同步机制
│   └── troubleshooting.md     # 排查手册
└── .github/workflows/
    ├── deploy.yml             # push 触发，增量部署
    ├── sync-upstream.yml      # 每天检查上游
    ├── doctor.yml             # 手动体检
    └── validate.yml           # PR 阶段离线校验
```

---

## 三个工作流

| 工作流 | 触发 | 做什么 |
| --- | --- | --- |
| **Deploy to Cloudflare** | push 到 `main` / 手动 | 增量检测 → 校验配置 → 部署受影响项目 |
| **Sync upstream** | 每天 03:17 UTC / 手动 | 拉取上游 → 有更新则部署 → 提交回仓库 |
| **Doctor** | 手动 | 检查 Token、权限、项目是否存在 |
| **Validate config** | Pull Request | 只做离线校验，不需要任何 Secret，fork 的 PR 也能跑 |

手动部署指定项目：Actions → Deploy → Run workflow → `project` 填 `edgetunnel`、`worker:edgetunnel`、`pages:blog` 或 `all`。

---

## 本地使用

不需要装任何依赖：

```bash
npm run validate     # 校验配置结构、文件是否存在
npm run doctor       # 检查 Token 与权限
npm run deploy:all   # 部署全部
npm run sync:dry     # 只看上游有没有更新
npm test             # 跑测试
```

本地调试把 Token 写进 `.env.local`（已在 `.gitignore`）：

```bash
CF_TOKENS_JSON={"main":"your-token"}
```

---

## 设计取舍

几个刻意的选择，说明理由，方便你判断是否适合自己：

**为什么不用 wrangler？**
wrangler 每次要在 CI 里 `npm install`（几十秒），且对 Pages 直传的封装较重。
本项目直接调用 REST API，零依赖、启动快，并且把"文件哈希 → 增量上传"这套逻辑显式实现出来，
出问题时能看到每一步请求，而不是黑盒。

**为什么不支持 Pages Functions？**
Pages 的 `_worker.js` 需要先打包成 Cloudflare 私有 bundle 格式。
硬实现容易在边界情况下出错，不如明确不支持并给出警告。
需要 Functions 时把逻辑拆成独立 Worker，或用 wrangler——本项目可以和 wrangler 共存。

**为什么配置用 JSON 而不是 YAML？**
JSON 零解析成本、可挂 JSON Schema 拿到编辑器补全与即时校验。
代价是不能写注释，所以字段说明放在 `docs/configuration.md` 和 schema 的 `description` 里。

**为什么同步是先部署再提交？**
因为 `GITHUB_TOKEN` 推送的提交不会触发其他 workflow。
先部署保证了"文件更新"与"线上生效"不会脱节，部署失败就不提交，下次自动重试。

---

## 限制

- 单文件 Worker 模型：不做打包、不做 tree-shaking，超过 10MB（免费版）需自行压缩；
- 只同步单文件上游，不处理多文件项目构建；
- 不支持私有上游仓库（`type: url` 可用带签名的直链绕过）；
- Pages 不支持 Functions / 高级模式；
- ZIP 不支持 ZIP64 与加密压缩包。

---

## 文档

- [上手指南：从零到可用](docs/getting-started.md) ← **第一次用看这个**
- [需要哪些 Cloudflare API 权限](docs/api-token.md)
- [图形化管理界面](docs/admin-ui.md)
- [配置字段全解](docs/configuration.md)
- [上游同步机制](docs/upstream-sync.md)
- [排查手册](docs/troubleshooting.md)

---

## Roadmap

- [x] 图形化控制台：项目配置、文件上传、上游管理、部署触发（`admin-ui` + `admin-api`）
- [ ] 多文件 Worker 支持（内置 esbuild 打包）
- [ ] Pages Functions / `_worker.js` 支持
- [ ] 部署失败时自动回滚到上一个版本
- [ ] 私有上游仓库（GitHub App 鉴权）

---

## License

[MIT](LICENSE)

> 本项目只做"部署管道"，不包含任何上游项目的代码。
> 同步上游前请自行确认其许可证与使用条款。
