/**
 * 占位文件 —— 真正的代码由 `Sync upstream` 工作流从上游仓库拉取后覆盖。
 *
 * 上游：https://github.com/cmliu/edgetunnel/blob/main/_worker.js
 *
 * 这个占位脚本存在的意义：让 config/projects.json 里的路径在校验阶段是合法的，
 * 同时万一被误部署，也只会返回一句提示，不会覆盖掉你正在使用的线上 Worker。
 * 因此示例项目默认 enabled: false，确认上游已同步后再开启。
 */

export default {
  async fetch() {
    return new Response(
      [
        "cf-auto-update: 这个 Worker 还是占位文件，尚未同步上游源码。",
        "",
        "请执行以下任一操作：",
        "  1. 在 GitHub 上运行 Actions → Sync upstream → Run workflow；",
        "  2. 或本地执行 `npm run sync`；",
        "然后到 config/projects.json 把该项目的 enabled 改为 true。",
      ].join("\n"),
      {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }
    );
  },
};
