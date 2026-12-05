# 配置参考

两个文件决定一切：

```
config/
├── accounts.json    # 部署到哪些 Cloudflare 账户
└── projects.json    # 有哪些项目、怎么部署、上游是谁
```

两个文件都带 `$schema` 引用，用 VS Code / Cursor 打开会有字段补全和校验提示。

---

## config/accounts.json

```json
{
  "$schema": "../schema/accounts.schema.json",
  "accounts": {
    "main": {
      "label": "主账号",
      "accountId": "",
      "tokenEnv": "CF_TOKEN_MAIN"
    },
    "backup": {
      "label": "备用账号",
      "accountId": "0123456789abcdef0123456789abcdef",
      "tokenEnv": "CF_TOKEN_BACKUP"
    }
  }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| 键名（`main`） | 是 | 账户别名，`projects.json` 里通过 `account` 引用。只能含字母、数字、`_`、`-` |
| `label` | 否 | 仅用于日志展示 |
| `accountId` | 否 | 32 位十六进制。留空则自动探测（要求 Token 只可见 1 个账户，且有 `Account Settings:Read`） |
| `tokenEnv` | 否 | 存放 Token 的环境变量名，默认 `CF_TOKEN_<大写键名>` |

---

## config/projects.json

顶层只有两个数组：

```json
{
  "workers": [ ... ],
  "pages": [ ... ]
}
```

### Worker 项目

```json
{
  "name": "edgetunnel",
  "account": "main",
  "entry": "workers/edgetunnel/_worker.js",
  "scriptName": "edgetunnel",
  "compatibilityDate": "2024-09-23",
  "compatibilityFlags": ["nodejs_compat"],
  "kv": { "KV": "edgetunnel-kv" },
  "vars": { "MODE": "production" },
  "secrets": { "UUID": "MY_UUID_SECRET" },
  "routes": [{ "zone": "example.com", "pattern": "example.com/*" }],
  "crons": ["*/5 * * * *"],
  "workersDev": true,
  "upstream": {
    "type": "github",
    "repo": "cmliu/edgetunnel",
    "path": "_worker.js",
    "ref": "main"
  }
}
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `name` | — | 项目名，在 `workers` 内唯一 |
| `account` | — | 对应 `accounts.json` 的键名 |
| `enabled` | `true` | `false` 则跳过该项目（保留配置但不部署） |
| `entry` | `workers/<name>/_worker.js` | 入口文件路径 |
| `scriptName` | 同 `name` | Cloudflare 上的 Worker 脚本名 |
| `module` | 自动 | `true`=ES Module，`false`=Service Worker。留空自动判断（含 `export default` 视为 ESM） |
| `compatibilityDate` | `2024-09-23` | Workers 兼容日期 |
| `compatibilityFlags` | `[]` | 兼容标志，如 `nodejs_compat` |
| `vars` | `{}` | 明文变量，**不要放密钥** |
| `secrets` | `{}` | 密钥绑定，值为环境变量名（见下） |
| `kv` / `d1` / `r2` | `{}` | 资源绑定，值为**名称或 ID** |
| `services` | `{}` | Service Binding，`{ "API": "worker名" }` |
| `ai` | `[]` | Workers AI 绑定名，如 `["AI"]` |
| `durableObjects` | `[]` | `[{ "name": "DO", "className": "MyDurable" }]` |
| `bindings` | `[]` | 逃生通道：直接写 Cloudflare 原始 binding 对象 |
| `routes` | `[]` | 自定义域名路由，需要 `Zone:Read` + `Workers Routes:Edit` |
| `crons` | `[]` | 定时触发器（5 段 cron，UTC） |
| `workersDev` | `false` | 是否开启 `<脚本名>.<子域>.workers.dev` |
| `observability` | — | 日志观测，如 `{ "enabled": true }` |
| `upstream` | — | 上游同步配置，见 [upstream-sync.md](./upstream-sync.md) |

#### 绑定写法

```json
{
  "kv":     { "KV": "edgetunnel-kv" },
  "d1":     { "DB": "my-database" },
  "r2":     { "BUCKET": "my-bucket" },
  "services": { "API": "backend-worker" },
  "ai":     ["AI"],
  "durableObjects": [{ "name": "ROOM", "className": "Room" }],
  "vars":   { "MODE": "prod", "RETRIES": 3 },
  "secrets": { "UUID": "MY_UUID_SECRET" }
}
```

- `kv` / `d1` 的值写**名称**时，工具会调 API 解析成 ID（需要对应 Read 权限）；写 32 位 ID 则直接使用，省一次请求。
- `secrets` 的值是**环境变量名**。取值顺序：该环境变量 → `CF_SECRETS_JSON[项目名][KEY]`。
  找不到时会在日志里警告并跳过该绑定，不会让整个部署失败。
- 本工具未封装的绑定类型，用 `bindings` 直接写原始对象，例如 Hyperdrive：

```json
"bindings": [
  { "type": "hyperdrive", "name": "HYPERDRIVE", "id": "xxxx" }
]
```

### Pages 项目

```json
{
  "name": "demo-site",
  "account": "main",
  "source": "pages/demo-site/dist.zip",
  "projectName": "demo-site",
  "branch": "main",
  "productionBranch": "main",
  "createIfMissing": true
}
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `name` | — | 项目名，在 `pages` 内唯一 |
| `account` | — | 对应 `accounts.json` 的键名 |
| `source` | `pages/<name>/dist.zip` | 静态文件来源：`.zip` 或目录 |
| `projectName` | 同 `name` | Cloudflare Pages 项目名 |
| `branch` | `main` | 本次部署的分支；等于生产分支则发布到生产环境 |
| `productionBranch` | `main` | 项目的生产分支，自动创建项目时使用 |
| `createIfMissing` | `true` | 项目不存在时自动创建 |
| `upstream` | — | 可选：从上游直链同步 zip |

#### zip 的目录要求

- 根目录下应当有 `index.html`。如果打包时多套了一层（如 `dist/index.html` 且所有文件都在 `dist/` 下），工具会**自动剥离**这层前缀并提示。
- `_headers`、`_redirects`、`_routes.json` 会被识别为 Pages 的配置文件，单独上传。
- `node_modules/`、`.git/`、`functions/` 会被忽略。
- 单个文件上限 25MB，单次部署文件数上限 20000。
- 暂不支持 Pages Functions（`_worker.js` 会被忽略并给出警告）。

---

## 环境变量

| 变量 | 用途 | 必需 |
| --- | --- | --- |
| `CF_TOKENS_JSON` | 多账户 Token 的 JSON，`{"main":"..."}` | 二选一 |
| `CF_TOKEN_<大写账户键>` | 单账户 Token | 二选一 |
| `CF_SECRETS_JSON` | Worker 密钥绑定值的 JSON | 需要 secret 时 |
| `CF_API_BASE` | 覆盖 API 域名（调试用） | 否 |
| `GITHUB_TOKEN` | 查询上游默认分支、push 提交 | Actions 自动提供 |

本地开发时把这些写进 `.env.local`（已在 `.gitignore` 中）：

```bash
CF_TOKENS_JSON={"main":"your-token-here"}
CF_SECRETS_JSON={"edgetunnel":{"UUID":"xxxx"}}
```

---

## 项目与路径的对应关系

增量部署靠这个映射：改了哪个目录，就只部署对应项目。

| 项目 | 监听的路径 |
| --- | --- |
| Worker `edgetunnel` | `workers/edgetunnel/**`（即 `entry` 所在目录） |
| Pages `demo-site` | `pages/demo-site/**`（即 `source` 所在目录） |
| 任意项目的 `upstream.target` | 该文件本身 |

改动 `config/projects.json` 时，工具会解析旧版本、逐项目对比 JSON，
**只重新部署配置真正变了的项目**，不会因为改一个字段就把所有项目全量重发。

但这带来一个隐患：如果某个项目在配置里启用了、却从未在 Cloudflare 上创建成功
（首次部署时还没配 Token、或上次部署失败），它不会因为"配置没变"而被重试。
因此自动增量模式还会做一次**存在性检查**：

- 列出每个账户下已有的 Worker 脚本与 Pages 项目；
- 配置里启用、但线上不存在的项目，自动加入本次部署；
- 改动 `config/accounts.json`（账户映射变化会影响所有项目）则直接全量部署。

显式 `--all` 或 `--project` 时严格按指定范围执行，不做额外补建。

> 想让某个项目额外监听别的目录？把 `entry` 指到那个目录即可，路径映射跟着 `entry` 走。
