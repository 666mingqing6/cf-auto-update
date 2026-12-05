# 需要哪些 Cloudflare API 权限

本文回答一个问题：**要让这套自动化跑起来，Cloudflare 那边到底要开哪些权限。**

结论先给：一个账户只需要 **1 个 API Token**，最少 2 项权限即可覆盖 Worker + Pages 部署；
如果需要自定义域名、KV、D1 等能力，再按需追加。

---

## 1. 创建哪种 Token

Cloudflare 控制台 → **My Profile（我的个人资料）→ API Tokens → Create Token**。

推荐使用 **Account API Token（账户级令牌）** 而不是 User API Token：

| 类型 | 特点 | 建议 |
| --- | --- | --- |
| Account API Token | 归属账户，不绑定个人，员工离职/改密不影响 | ✅ 推荐 |
| User API Token | 归属个人账号，随个人权限变化 | 仅个人自用 |

创建入口：`https://dash.cloudflare.com/?to=/:account/api-tokens` → **Create Token** → **Create Custom Token**。

> 不要用 Global API Key（全局密钥）。它等于账号密码，权限过大，一旦泄露后果严重。
> 本项目只支持 Bearer Token 方式。

---

## 2. 权限清单

下表里的"权限名称"就是控制台权限下拉框里显示的名字，逐条勾选即可。

### 必需

| 权限 | 作用 | 说明 |
| --- | --- | --- |
| **Workers Scripts : Edit** | 上传/更新 Worker 脚本、设置 workers.dev 子域、定时触发器、secret 绑定 | 部署 Worker 必需；Edit 已包含读权限 |
| **Cloudflare Pages : Edit** | 创建 Pages 项目、上传资产、发起部署 | 部署 Pages 必需 |

只部署 Worker 就只勾第一项，只部署 Pages 就只勾第二项。

### 按需追加

| 权限 | 何时需要 |
| --- | --- |
| **Account Settings : Read** | 想让工具自动探测 Account ID（不填 `accountId` 时）。填了就不需要 |
| **Workers KV Storage : Edit** | 配置里 `kv` 用**命名空间名称**（如 `edgetunnel-kv`）而不是 32 位 ID |
| **D1 : Edit** | 配置里 `d1` 用**数据库名称**而不是 UUID |
| **Workers R2 Storage : Edit** | 使用 `r2` 绑定 |
| **Zone : Read** | 配置了 `routes`，需要用域名解析 Zone ID |
| **Workers Routes : Edit** | 配置了 `routes`，需要创建/更新路由规则 |

> 说明：`Workers Routes` 属于 **Zone（区域）级**权限，创建 Token 时要在
> "Zone Resources" 里选中对应域名（或 All zones from an account）；
> 其余都是 **Account（账户）级**权限，在 "Account Resources" 里选中账户即可。

---

## 3. 三种常见组合（照抄即可）

### A. 只部署 Worker（最常见）

```
Account Resources: 你的账户
Permissions:
  - Account → Workers Scripts → Edit
  - Account → Account Settings → Read        (可选，用于自动探测 Account ID)
Zone Resources: 不需要
```

### B. Worker + Pages + 自定义域名

```
Account Resources: 你的账户
Permissions:
  - Account → Workers Scripts → Edit
  - Account → Cloudflare Pages → Edit
  - Account → Account Settings → Read
  - Account → Workers KV Storage → Edit       (用 KV 时)
  - Zone → Zone → Read
  - Zone → Workers Routes → Edit
Zone Resources: 你的域名（或 All zones from an account）
```

### C. 完整功能（含 D1 / R2）

在 B 的基础上追加：

```
  - Account → D1 → Edit
  - Account → Workers R2 Storage → Edit
```

---

## 4. 拿到 Account ID

两个途径：

1. **控制台**：任意域名的 Overview 页右侧栏 → **Account ID**；或 URL 里的那段 32 位十六进制。
2. **让工具自动探测**：`config/accounts.json` 里 `accountId` 留空，
   Token 有 `Account Settings:Read` 时会自动取（仅当 Token 只可见 1 个账户）。

```json
{
  "accounts": {
    "main": {
      "label": "主账号",
      "accountId": "",
      "tokenEnv": "CF_TOKEN_MAIN"
    }
  }
}
```

---

## 5. 把 Token 交给 GitHub Actions

Token 绝对不能提交到仓库。两种方式，任选其一。

### 方式一：单个 JSON Secret（推荐，多账户无需改 workflow）

在仓库 **Settings → Secrets and variables → Actions → New repository secret** 建一个：

- Name: `CF_TOKENS_JSON`
- Value:

```json
{
  "main": "你的主账号Token",
  "backup": "你的备用账号Token"
}
```

`config/accounts.json` 里的账户键名（`main`、`backup`）就是这里的 key。
以后新增账户只改这个 Secret，workflow 一行都不用动。

### 方式二：每个账户一个 Secret

按约定命名 `CF_TOKEN_<大写账户键>`：

| 账户键 | Secret 名 |
| --- | --- |
| `main` | `CF_TOKEN_MAIN` |
| `backup` | `CF_TOKEN_BACKUP` |
| `work` | `CF_TOKEN_WORK` |

deploy / sync / doctor 三个 workflow 已经预留了 `CF_TOKEN_MAIN`、`CF_TOKEN_BACKUP` 两个环境变量。
如果你用了第三种键名，需要在对应 workflow 的 `env:` 里加一行，或者直接用方式一。

### Worker 里的密钥（secret 绑定）

Worker 代码里 `env.UUID`、`env.TOKEN` 这类敏感值，单独放一个 Secret：

- Name: `CF_SECRETS_JSON`
- Value:

```json
{
  "edgetunnel": {
    "UUID": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    "TOKEN": "your-token"
  }
}
```

键名对应 `config/projects.json` 里的项目 `name`。也可以给单个 secret 指定环境变量名：

```json
"secrets": { "UUID": "MY_UUID_SECRET" }
```

此时优先读环境变量 `MY_UUID_SECRET`，读不到再回落到 `CF_SECRETS_JSON`。

---

## 6. 验证权限是否足够

不要靠猜。本地或 Actions 里跑一次体检：

```bash
npm run doctor
```

它会逐项调用 API，输出这样一张表：

```
检查项              所需权限                    状态     说明
────────────────────────────────────────────────────────────
Token 有效性        —（Token 自校验）           ✔ 可用
读取账户列表        Account Settings:Read       ✔ 可用
读取 Workers 脚本   Workers Scripts:Read        ✔ 可用
读取 Pages 项目     Cloudflare Pages:Read       ✔ 可用
读取 KV 命名空间    Workers KV Storage:Read     – 不可用   仅当用 KV 名称绑定时必需
```

最后会汇总"缺少以下核心权限"，照着补就行。

---

## 7. 报错对照

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `HTTP 401 Authentication error` | Token 错误/过期/被吊销 | 重新生成 Token |
| `HTTP 403` + `code 10000` | Token 有效但缺该项权限 | 按 `doctor` 输出补权限 |
| `HTTP 403` + `code 9109` | Token 无权访问该账户 | 检查 Account Resources 是否选中了目标账户 |
| `HTTP 404` + `code 7003` | 脚本/项目不存在 | Worker 首次部署会自动创建；Pages 需 `createIfMissing: true` |
| `看不到任何 Cloudflare 账户` | 缺 `Account Settings:Read` | 补权限，或在配置里写死 `accountId` |
| `可见多个 Cloudflare 账户` | Token 跨账户 | 在 `accounts.json` 里显式填 `accountId` |

---

## 8. 安全建议

1. Token 只放在 GitHub Secrets，不进仓库、不进日志（本项目不会打印 Token 内容）。
2. 一个账户一个 Token，便于单独吊销。
3. 定期轮换；`doctor` 会告诉你 Token 是否还有效。
4. 如果只用 Worker，就不要给 Pages 权限——最小权限原则。
