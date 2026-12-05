# 上游源码自动同步

## 解决的问题

很多优质 Worker 项目（例如 [cmliu/edgetunnel](https://github.com/cmliu/edgetunnel)）只需要"照抄部署"，
不做任何二次修改。但上游一更新，就得手动打开控制台、复制、粘贴、保存——重复且容易忘。

开启上游同步后，流程变成：

```
上游仓库更新
      ↓  (每天定时检查 / 也可手动触发)
拉取 _worker.js → 算 sha256 → 与上次记录比对
      ↓  有变化
写入本仓库 workers/<项目>/_worker.js
      ↓
立即部署到你自己的 Cloudflare 账户
      ↓
把改动提交回本仓库（commit message 记录哈希）
```

你的仓库因此还多了一份价值：**git 历史就是上游的变更日志**，哪天线上出问题，
可以直接看出是哪次上游更新引入的。

---

## 配置

在项目上加 `upstream` 字段即可：

```json
{
  "name": "edgetunnel",
  "account": "main",
  "entry": "workers/edgetunnel/_worker.js",
  "upstream": {
    "type": "github",
    "repo": "cmliu/edgetunnel",
    "path": "_worker.js",
    "ref": "main"
  }
}
```

| 字段 | 说明 |
| --- | --- |
| `type` | `github` = GitHub 仓库文件；`url` = 任意直链 |
| `repo` | `type=github` 必填，格式 `owner/repo` |
| `path` | `type=github` 必填，仓库内文件路径 |
| `ref` | 分支 / tag / commit，留空自动读取仓库默认分支 |
| `url` | `type=url` 必填 |
| `target` | 写入本仓库的路径，默认等于 `entry`（Worker）或 `source`（Pages） |
| `strategy` | `overwrite`（默认，永远覆盖）或 `keep-local`（本地改过就跳过） |

Pages 也可以同步——把上游的 zip 直链配进去：

```json
{
  "name": "my-blog",
  "account": "main",
  "source": "pages/my-blog/dist.zip",
  "upstream": {
    "type": "url",
    "url": "https://github.com/someone/blog/releases/latest/download/dist.zip"
  }
}
```

---

## 两种策略怎么选

### `overwrite`（默认，适合"完全照抄"）

上游永远是唯一事实来源，本地文件只是镜像。
适合：你确实一行都不改，只要跟上上游。

### `keep-local`（适合"改了但还想跟进上游"）

工具会在 `.state/upstream.json` 里记录上次写入内容的哈希。
每次同步前先算本地文件哈希：

- 与上次同步时一致 → 说明你没改过 → 用上游覆盖；
- 不一致 → 说明你手动改过 → **跳过本次覆盖并警告**，你的改动不会被冲掉。

需要强制覆盖时加 `--force`。

> 如果你要长期维护自己的改动，更推荐的做法是 **fork 上游仓库**，
> 把 `upstream.repo` 指向你自己的 fork。这样同步的是你的 fork，
> 改动与上游更新都能在 GitHub 上正常合并。

---

## 状态文件

`.state/upstream.json` 由工具自动维护，请随仓库一起提交（不要加进 `.gitignore`）：

```json
{
  "version": 1,
  "upstream": {
    "worker:edgetunnel": {
      "sha256": "3f2a...（上游内容哈希）",
      "localSha256": "3f2a...（写入时的本地哈希，用于 keep-local 判断）",
      "target": "workers/edgetunnel/_worker.js",
      "url": "https://raw.githubusercontent.com/cmliu/edgetunnel/main/_worker.js",
      "etag": "W/\"...\"",
      "syncedAt": "2026-12-05T14:22:31.000Z"
    }
  }
}
```

删掉它等于"重置记忆"，下次同步会把所有上游项目重新拉一遍。

---

## 触发方式

### 定时（默认每天一次）

`.github/workflows/sync-upstream.yml` 里：

```yaml
schedule:
  - cron: "17 3 * * *"   # UTC 03:17 = 北京时间 11:17
```

GitHub 的定时任务只会在**默认分支**上运行，且高峰期可能延迟几分钟到十几分钟，这是平台特性。

### 手动

Actions → **Sync upstream** → Run workflow，可选：

- `force`：忽略本地改动强制覆盖
- `dry_run`：只检查有没有更新，不写文件不部署
- `only`：只处理某个项目

### 本地

```bash
npm run sync:dry     # 只看有没有更新
npm run sync         # 更新文件 + 部署
node scripts/sync.mjs --commit   # 再提交回仓库
```

---

## 为什么同步任务自己部署，而不是提交后等 push 触发

GitHub 有个坑：**用默认 `GITHUB_TOKEN` 推送的提交，不会触发其他 workflow**（防止递归触发）。

所以如果 sync 只提交、指望 `deploy.yml` 接手，结果会是"文件更新了但线上没变"。

本项目的处理是：**先部署，成功后再提交**。

```
同步 → 部署 → 部署成功 → commit + push
              ↘ 部署失败 → 不提交，退出码 1
```

好处是仓库里不会留下"提交了但没生效"的版本，下次运行会自动重试。

---

## 限制

1. **只同步单文件**。上游是多文件项目（`src/` + 构建产物）时，本工具不会帮你构建。
   这类项目建议用 Cloudflare Workers Builds 或 wrangler 的 CI，而不是"照抄单文件"模式。
2. **不做代码改写**。同步是逐字节覆盖，不会合并、不会 patch。
3. **上游可能改变 Worker 需要的绑定**。比如上游新增了 KV 变量名，
   你的 `config/projects.json` 不会自动跟着变——部署仍会成功，但运行时可能报错。
   建议上游大版本更新后看一眼 release notes。
4. **私有仓库上游**需要额外配置 Token（`raw.githubusercontent.com` 对私有仓库需要鉴权），
   当前实现只支持公开上游。私有上游请改用 `type: url` + 带签名的直链。
