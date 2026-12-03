// 构建前写入 electron/build-info.json：版本、提交、是否含未提交改动、构建时间。
// 打包后的应用没有 Git，靠这个文件在设置页和诊断包里说明“正在运行的是哪份代码”。
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => {
  try { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim(); }
  catch { return ""; }
};
const commit = git("rev-parse", "HEAD") || null;
const info = {
  version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
  commit,
  dirty: commit ? Boolean(git("status", "--porcelain", "--", "electron", "src", "scripts", "package.json", "package-lock.json")) : false,
  builtAt: new Date().toISOString(),
};
writeFileSync(new URL("../electron/build-info.json", import.meta.url), `${JSON.stringify(info, null, 2)}\n`, "utf8");
console.log(`构建信息：${info.version} ${commit ? commit.slice(0, 8) : "无提交"}${info.dirty ? "（含未提交改动）" : ""}`);
