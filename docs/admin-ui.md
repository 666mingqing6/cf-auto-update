# 图形化管理界面

一套可直接用浏览器操作的 Web 控制台：登录后编辑项目配置、上传 `_worker.js` 与 `dist.zip`、
设置上游 URL、一键部署与同步。

---

## 1. 为什么不是一个纯静态页面

纯静态站点要操作仓库，就必须在浏览器里持有 GitHub 令牌——任何打开开发者工具的人都能拿到它。
所以这里拆成两个组件：

| 组件 | 类型 | 作用 |
| --- | --- | --- |
| `admin-ui` | Cloudflare Pages（静态） | 界面。只持有 12 小时有效的会话令牌 |
| `admin-api` | Cloudflare Worker | 后端。持有管理员密码与 GitHub PAT，代理所有写操作 |

```
浏览器 ──(密码)──> admin-api ──(PAT)──> GitHub API ──> 仓库 commit ──> GitHub Actions ──> Cloudflare
   │                    │
   └──(会话令牌)────────┘
```

会话令牌 = `base64url(payload) + "." + HMAC-SHA256(payload)`，服务端无状态校验，
不落库、不写 Cookie。Worker 重启或换密钥即全部失效。

---

## 2. 部署步骤

### 第 1 步：创建 GitHub 细粒度令牌（PAT）

GitHub → Settings → Developer settings → **Fine-grained tokens** → Generate new token。

- **Repository access**：Only select repositories → 选中本仓库
- **Permissions**：
  | 权限 | 级别 | 用途 |
  | --- | --- | --- |
  | Contents | Read and write | 读写配置文件与代码文件 |
  | Actions | Read and write | 触发部署 / 同步工作流、读取运行状态 |
  | Metadata | Read | 必需（GitHub 强制） |

> 用经典 Token（classic）也可以，勾选 `repo` + `workflow` 两个 scope。
> 细粒度令牌权限更小，优先选它。

### 第 2 步：配置 Worker 的三个密钥

这些值不进仓库，而是通过 `CF_SECRETS_JSON` 在部署时注入到 Worker 的绑定里。

GitHub 仓库 → Settings → Secrets and variables → Actions → 编辑 `CF_SECRETS_JSON`：

```json
{
  "admin-api": {
    "ADMIN_PASSWORD": "换成你自己的强密码",
    "GITHUB_TOKEN": "github_pat_xxxxxxxx",
    "SESSION_SECRET": "随便一串 32 位以上随机字符"
  }
}
```

- `ADMIN_PASSWORD`：登录管理界面的密码，**必填**；
- `GITHUB_TOKEN`：上一步的 PAT，**必填**；
- `SESSION_SECRET`：会话签名密钥，可省略（省略时用 `ADMIN_PASSWORD` 派生）。
  单独设置的好处是：改密码不会踢掉其他已登录设备。

### 第 3 步：触发部署

`admin-api` 与 `admin-ui` 已在 `config/projects.json` 里声明并默认启用。

注意：**只配置 Secrets 不会触发部署**（workflow 有路径过滤），需要手动运行一次：

打开 <https://github.com/666mingqing6/cf-auto-update/actions/workflows/deploy.yml>
→ **Run workflow** → `project` 填 `all` → **Run workflow**。

之后任何对 `web/`、`workers/`、`config/` 的改动都会自动触发。

部署完成后你会得到两个地址：

- **Worker**：`https://cf-admin-api.<你的子域>.workers.dev`
  直接访问它会返回接口清单，可用来确认是否部署成功。
- **Pages**：`https://admin-ui.pages.dev`（或在 Cloudflare 控制台看实际域名）

### 第 4 步：登录

打开 Pages 地址 → 展开「API 地址」→ 填入 Worker 地址 → 输入 `ADMIN_PASSWORD` → 登录。

地址会记在浏览器 `localStorage` 里，下次只需输密码。

---

## 3. 两种托管方式

### 方式 A：本仓库管道直传（默认，开箱即用）

`admin-ui` 项目把 `web/` 目录直接上传到 Pages，不需要构建命令。
优点：与仓库其他项目同一套部署逻辑，push 即更新。

### 方式 B：Cloudflare Pages 的 Git 集成

如果你更希望用 Cloudflare 原生的一键部署：

1. Cloudflare 控制台 → Workers & Pages → Create → Pages → Connect to Git → 选本仓库
2. **Framework preset**：None
3. **Build command**：留空
4. **Build output directory**：`web`
5. 部署后，把 `config/projects.json` 里 `admin-ui` 的 `enabled` 改为 `false`
   （否则本仓库的直传会覆盖 Git 集成的部署结果）

> 两种方式不要同时开启。直传与 Git 集成在同一个 Pages 项目上互斥，
> 若要并存请用不同的项目名。

---

## 4. 界面能做什么

### 项目

- 卡片列表：类型、账户、启用状态、上游来源一目了然
- **新建项目**：Worker（自动生成入口文件）或 Pages（目录模式 / zip 模式）
- **编辑配置**：表单模式覆盖常用字段，JSON 模式可直接改原始对象
  - Worker：入口、脚本名、兼容日期、兼容标志、明文变量、密钥绑定、KV、定时器、路由、workers.dev
  - Pages：来源、项目名、分支、生产分支、自动创建
  - 上游：GitHub 文件 / 任意直链、分支、写入路径、覆盖策略
- **文件管理**：列出项目目录、在线编辑文本文件、上传/替换/删除、拖拽上传
- **部署 / 同步上游 / 检查更新**：直接触发对应的 GitHub Actions 工作流

### 账户

展示 `config/accounts.json` 的账户清单，支持整份 JSON 编辑。
令牌本身不在界面里，只提示对应的环境变量名。

### 运行记录

最近 10 次 Actions 运行，带状态点（运行中会呼吸闪烁），点击跳转 GitHub 查看日志。

### 设置

连接信息、凭据配置状态（哪些 Secret 缺失一眼可见）、文档入口。

---

## 5. 安全边界

**已做的**：

1. 令牌只在 Worker Secret 中，永不下发浏览器；
2. 密码比较为常量时间（先 SHA-256 再逐字节异或累加）；
3. 会话令牌带 HMAC 签名与过期时间，服务端校验签名；
4. 文件路径白名单：仅允许 `workers/`、`pages/`、`config/`、`web/`、`.state/`，禁止 `..`；
5. 登录失败按 IP 限流（10 次 / 10 分钟）；
6. 写配置前做结构校验，避免把仓库写成 CI 必红的非法状态；
7. 所有响应 `cache-control: no-store`，错误信息不回显密钥。

**未做的、需要你自己权衡的**：

1. **登录限流是隔离实例内存级的**。Cloudflare 会在全球多个隔离实例上运行 Worker，
   攻击者若从大量 IP 分散请求，限流效果有限。
   生产环境建议再加一层 [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/)，
   用邮箱 OTP 或 SSO 挡在 Pages 前面——这是目前最省事且最可靠的加固方式。
2. **没有审计日志**。所有改动都以 commit 形式落在仓库里，用 `git log` 就是审计记录。
3. **`ALLOWED_ORIGIN` 默认 `*`**。因为用 Bearer 令牌而非 Cookie，通配来源不会导致
   会话被第三方站点复用；但仍建议部署后改成你的 Pages 域名：
   ```json
   "vars": { "ALLOWED_ORIGIN": "https://admin-ui.pages.dev" }
   ```
4. **密码强度由你决定**。这是唯一的口令，建议 16 位以上随机串，存进密码管理器。

---

## 6. 常见问题

**登录报「无法连接 API」**
地址填错，或 Worker 未部署成功。浏览器直接访问 Worker 根路径，应返回一段接口清单 JSON。

**登录报「密码错误」但确认没输错**
`ADMIN_PASSWORD` 没进到 Worker。到管理界面「设置」看凭据状态，或访问
`https://<worker>/api/health` 查看 `configured.password` 是否为 `true`。

**改完配置后没部署**
配置提交只产生一次 commit；部署由 `deploy.yml` 在 push 后异步执行。
到「运行记录」确认，或点项目卡片上的「部署」手动触发。

**上传 zip 后站点没变**
确认 `source` 指向的正是刚上传的 zip 路径；zip 内根目录需要有 `index.html`。

**想换密码**
改 `CF_SECRETS_JSON` 里的 `ADMIN_PASSWORD`，然后到 Actions **手动运行一次 Deploy**（改 Secret 本身不会触发部署）。
若设置了独立的 `SESSION_SECRET`，已有会话仍然有效，需要它一起换掉才能强制下线。
