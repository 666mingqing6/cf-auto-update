/**
 * 统一日志与结果汇总。
 *
 * 设计要点：
 * 1. 本地运行时带 ANSI 颜色；CI 中自动降级为纯文本，避免日志乱码。
 * 2. 结果同时写入 GitHub Actions 的 Step Summary（$GITHUB_STEP_SUMMARY），
 *    每次 Actions 跑完都能直接在页面上看到"部署结果表"，无需翻日志。
 */

import { appendFileSync } from "node:fs";

const SUPPORTS_COLOR =
  process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== "dumb";

function wrap(code) {
  return (input) => (SUPPORTS_COLOR ? `\u001b[${code}m${input}\u001b[0m` : String(input));
}

export const color = {
  bold: wrap(1),
  dim: wrap(2),
  red: wrap(31),
  green: wrap(32),
  yellow: wrap(33),
  blue: wrap(34),
  magenta: wrap(35),
  cyan: wrap(36),
  gray: wrap(90),
};

const PREFIX = {
  info: color.blue("·"),
  ok: color.green("✔"),
  warn: color.yellow("!"),
  error: color.red("✖"),
  step: color.magenta("▶"),
  detail: color.gray("→"),
};

export const log = {
  blank() {
    process.stdout.write("\n");
  },
  info(msg) {
    process.stdout.write(`${PREFIX.info} ${msg}\n`);
  },
  ok(msg) {
    process.stdout.write(`${PREFIX.ok} ${msg}\n`);
  },
  warn(msg) {
    process.stdout.write(`${PREFIX.warn} ${color.yellow(msg)}\n`);
  },
  error(msg) {
    process.stderr.write(`${PREFIX.error} ${color.red(msg)}\n`);
  },
  step(msg) {
    process.stdout.write(`\n${PREFIX.step} ${color.bold(msg)}\n`);
  },
  detail(msg) {
    process.stdout.write(`  ${PREFIX.detail} ${color.gray(msg)}\n`);
  },
  plain(msg) {
    process.stdout.write(`${msg}\n`);
  },
};

/** 按显示宽度补空格（中文按 2 列计），让控制台表格对齐 */
function padEndWidth(text, width) {
  const str = String(text);
  let w = 0;
  for (const ch of str) w += /[\u1100-\u115f\u2e80-\ua4cf\uf900-\ufaff\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return str + " ".repeat(Math.max(0, width - w));
}

function displayWidth(text) {
  let w = 0;
  for (const ch of String(text)) w += /[\u1100-\u115f\u2e80-\ua4cf\uf900-\ufaff\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return w;
}

/** 直接往 Actions Summary 追加一段 Markdown（用于"跳过执行"这类非表格信息） */
export function writeSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    appendFileSync(summaryPath, `${markdown}\n`);
  } catch {
    /* 忽略 */
  }
}

export class Reporter {
  constructor(title = "Cloudflare 部署结果") {
    this.title = title;
    this.rows = [];
    this.startedAt = Date.now();
  }

  add({ project, type, account, ok, detail }) {
    this.rows.push({ project, type, account, ok, detail });
  }

  get failed() {
    return this.rows.filter((row) => !row.ok);
  }

  get succeeded() {
    return this.rows.filter((row) => row.ok);
  }

  toMarkdown() {
    if (this.rows.length === 0) {
      return `## ${this.title}\n\n没有需要处理的项目。\n`;
    }
    const lines = [
      `## ${this.title}`,
      "",
      `共 **${this.rows.length}** 个项目 ｜ 成功 **${this.succeeded.length}** ｜ 失败 **${this.failed.length}** ｜ 耗时 ${(
        (Date.now() - this.startedAt) / 1000
      ).toFixed(1)}s`,
      "",
      "| 项目 | 类型 | 账户 | 结果 | 详情 |",
      "| --- | --- | --- | --- | --- |",
      ...this.rows.map((row) => {
        const status = row.ok ? "✅ 成功" : "❌ 失败";
        const detail = String(row.detail ?? "")
          .replace(/\|/g, "\\|")
          .replace(/\r?\n/g, " ");
        return `| ${row.project} | ${row.type} | ${row.account} | ${status} | ${detail} |`;
      }),
      "",
    ];
    return lines.join("\n");
  }

  /** 终端输出（紧凑表格）+ 写入 Actions Summary（Markdown） */
  flush() {
    log.blank();
    if (this.rows.length > 0) {
      const head = ["项目", "类型", "账户", "结果", "详情"];
      const body = this.rows.map((row) => [
        row.project,
        row.type,
        row.account,
        row.ok ? "成功" : "失败",
        String(row.detail ?? "").replace(/\r?\n/g, " "),
      ]);
      const widths = head.map((h, i) =>
        Math.max(displayWidth(h), ...body.map((line) => displayWidth(line[i])))
      );
      log.plain(
        color.bold(
          head.map((h, i) => padEndWidth(h, widths[i])).join("  ")
        )
      );
      log.plain(color.gray(widths.map((w) => "─".repeat(w)).join("  ")));
      for (const line of body) {
        const cells = line.map((cell, i) => padEndWidth(cell, widths[i]));
        const isOk = line[3] === "成功";
        cells[3] = isOk ? color.green(cells[3]) : color.red(cells[3]);
        log.plain(cells.join("  "));
      }
      log.plain("");
    }

    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      try {
        appendFileSync(summaryPath, `${this.toMarkdown()}\n`);
      } catch {
        /* Summary 写入失败不应影响部署主流程 */
      }
    }
  }
}
