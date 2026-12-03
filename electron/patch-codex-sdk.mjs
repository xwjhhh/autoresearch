import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// 让 Codex SDK 在 Windows 上启动 codex 时不弹出命令行窗口。
// npm install / npm ci 之后自动运行（postinstall，--lenient：失败只提示，不让安装失败）；
// 打包前由 scripts/dist-win.mjs 严格运行一次，补丁打不上就停止打包。
const lenient = process.argv.includes("--lenient");
try {
  const sdkPackageUrl = new URL("../node_modules/@openai/codex-sdk/", import.meta.url);
  const sdkPackage = JSON.parse(readFileSync(new URL("package.json", sdkPackageUrl), "utf8"));
  const entry = sdkPackage.exports?.["."]?.import ?? sdkPackage.module ?? sdkPackage.main;
  if (typeof entry !== "string") throw new Error("Could not locate the Codex SDK JavaScript entry point.");
  const sdkEntry = fileURLToPath(new URL(entry, sdkPackageUrl));
  const source = readFileSync(sdkEntry, "utf8");
  const patchedSpawnCall = /const child = spawn\(this\.executablePath, commandArgs, \{\s*env,\s*signal: args\.signal,\s*windowsHide: process\.platform === "win32"\s*\}\);/;
  const spawnCall = /const child = spawn\(this\.executablePath, commandArgs, \{\s*env,\s*signal: args\.signal\s*\}\);/;

  if (patchedSpawnCall.test(source)) {
    process.stdout.write("Codex SDK child window is already hidden.\n");
  } else if (spawnCall.test(source)) {
    const patched = source.replace(spawnCall, `const child = spawn(this.executablePath, commandArgs, {
        env,
        signal: args.signal,
        windowsHide: process.platform === "win32"
      });`);
    writeFileSync(sdkEntry, patched, "utf8");
    process.stdout.write("Patched Codex SDK to hide its Windows CLI window.\n");
  } else {
    throw new Error("Could not safely patch the Codex SDK spawn call; inspect the installed SDK before continuing.");
  }
} catch (error) {
  if (!lenient) throw error;
  process.stderr.write(`[AutoResearch] 没有给 Codex SDK 打上隐藏窗口的补丁：${error.message}\n打包前会再检查一次；如果 SDK 已经自带这个改动，可以忽略。\n`);
}
