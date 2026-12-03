// 主进程日志：每行一个 JSON，写在用户数据目录的 logs/ 下，按大小滚动。
// 只记录启动、关键操作的失败、慢操作、agent 每一轮的概要和异常，不记录对话内容。
// 写入前去掉 API 密钥、令牌之类的敏感值。同步追加，崩溃前最后几行也能落盘。
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const secretPatterns = [
  [/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{6,}/g, "$1…"],
  [/\b(gh[pousr]_)[A-Za-z0-9]{10,}/g, "$1…"],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/g, "github_pat_…"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 …"],
  [/((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',;}]{4,}/gi, "$1…"],
];

/** 去掉字符串里的密钥和令牌。 */
export function redactText(text) {
  let value = String(text);
  for (const [pattern, replacement] of secretPatterns) value = value.replace(pattern, replacement);
  return value;
}

const secretKey = /^(?:api[_-]?key|apikey|token|access[_-]?token|secret|password|authorization|cookie)$/i;

/** 把要记录的数据变成可以安全写进日志的样子：错误展开、敏感字段遮住、长文本截断、深层对象压缩。 */
export function sanitize(value, depth = 0) {
  if (value instanceof Error) {
    return { name: value.name, message: redactText(value.message).slice(0, 2000), ...(value.code ? { code: value.code } : {}), stack: redactText(value.stack ?? "").split("\n").slice(0, 12).join("\n") };
  }
  if (typeof value === "string") return redactText(value.length > 4000 ? `${value.slice(0, 4000)}…（共 ${value.length} 字符）` : value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return Array.isArray(value) ? `[数组 ${value.length} 项]` : "[对象]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitize(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 80).map(([key, item]) => [key, secretKey.test(key) ? "…" : sanitize(item, depth + 1)]));
}

export class AppLog {
  /**
   * @param {object} options
   * @param {string} options.dir 日志目录
   * @param {string} [options.name] 文件名前缀
   * @param {number} [options.maxBytes] 单个文件上限，超过后滚动
   * @param {number} [options.keep] 保留的旧文件个数
   * @param {boolean} [options.mirror] 同时输出到控制台（开发时）
   */
  constructor({ dir, name = "main", maxBytes = 5 * 1024 * 1024, keep = 5, mirror = false }) {
    Object.assign(this, { dir, name, maxBytes, keep, mirror });
    this.file = join(dir, `${name}.log`);
    this.size = null;
    this.failed = false;
  }

  info(event, data) { this.write("info", event, data); }
  warn(event, data) { this.write("warn", event, data); }
  error(event, data) { this.write("error", event, data); }

  write(level, event, data) {
    const line = `${JSON.stringify({ t: new Date().toISOString(), level, event, ...(data === undefined ? {} : { data: sanitize(data) }) })}\n`;
    if (this.mirror) (level === "error" ? console.error : console.log)(line.trimEnd());
    try {
      if (this.size === null) {
        mkdirSync(this.dir, { recursive: true });
        try { this.size = statSync(this.file).size; } catch { this.size = 0; }
      }
      if (this.size + line.length > this.maxBytes) this.rotate();
      appendFileSync(this.file, line, "utf8");
      this.size += Buffer.byteLength(line);
      this.failed = false;
    } catch (error) {
      // 日志写不进去不能影响应用本身；只在第一次失败时提示到控制台。
      if (!this.failed) console.error("AutoResearch 日志写入失败：", error);
      this.failed = true;
    }
  }

  rotate() {
    rmSync(join(this.dir, `${this.name}.${this.keep}.log`), { force: true });
    for (let index = this.keep - 1; index >= 1; index -= 1) {
      try { renameSync(join(this.dir, `${this.name}.${index}.log`), join(this.dir, `${this.name}.${index + 1}.log`)); } catch { /* 不存在 */ }
    }
    try { renameSync(this.file, join(this.dir, `${this.name}.1.log`)); } catch { /* 不存在 */ }
    this.size = 0;
  }

  /** 最近的日志文本（从旧到新），最多 maxBytes 字节，用于诊断包。 */
  tail(maxBytes = 400 * 1024) {
    const files = [];
    try {
      for (const name of readdirSync(this.dir)) {
        const match = new RegExp(`^${this.name}(?:\\.(\\d+))?\\.log$`).exec(name);
        if (match) files.push({ name, order: match[1] ? Number(match[1]) : 0 });
      }
    } catch { return ""; }
    files.sort((a, b) => a.order - b.order);
    const parts = [];
    let left = maxBytes;
    for (const { name } of files) {
      if (left <= 0) break;
      let text;
      try { text = readFileSync(join(this.dir, name), "utf8"); } catch { continue; }
      if (text.length > left) text = text.slice(text.length - left).replace(/^[^\n]*\n/, "");
      parts.unshift(text);
      left -= text.length;
    }
    return parts.join("");
  }
}
