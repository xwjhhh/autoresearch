import { spawn } from "node:child_process";
import { mkdir, open, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveVersion } from "./archive-version.mjs";
import { npmCommand } from "../electron/iteration-runtime.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const versionsDirectory = process.env.AUTORESEARCH_VERSIONS_ROOT || join(root, "versions");
if (dirname(versionsDirectory) !== await realpath(dirname(versionsDirectory)) || versionsDirectory !== join(dirname(versionsDirectory), "versions")) throw new Error("版本归档路径必须为源码仓库中的 versions 目录。");
const replaceExisting = process.argv.includes("--replace-existing");
const options = { root, versionsDirectory, replaceExisting };
const { stagingDirectory } = await archiveVersion({ ...options, checkOnly: true });
const buildDirectory = dirname(stagingDirectory);
await mkdir(buildDirectory, { recursive: true });
if (await realpath(buildDirectory) !== buildDirectory) throw new Error("Windows 构建目录不能是链接。");
const lockPath = join(buildDirectory, "archive.lock");
const lock = await open(lockPath, "wx").catch((error) => {
  if (error.code === "EEXIST") throw new Error(`已有 Windows 打包任务，请先等它结束。若上次打包异常退出，请检查 ${lockPath}`);
  throw error;
});

function run(file, args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(file, args, { cwd: root, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolveRun() : reject(new Error(`${file} 构建失败，退出代码 ${code ?? -1}。`)));
  });
}

try {
  await archiveVersion({ ...options, checkOnly: true });
  const existingStage = await realpath(stagingDirectory).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (existingStage && existingStage !== stagingDirectory) throw new Error("Windows 临时构建目录不能是链接。");
  await run(...npmCommand(["run", "build"]));
  // 打包前确认 Codex SDK 已打上隐藏命令行窗口的补丁；打不上就停止，不发出会闪黑窗的安装包。
  await run(process.execPath, [join(root, "electron", "patch-codex-sdk.mjs")]);
  const builder = createRequire(import.meta.url).resolve("electron-builder/cli.js");
  await run(process.execPath, [builder, "--win", "nsis", "--publish", "never", `--config.directories.output=${stagingDirectory}`]);
  const result = await archiveVersion({ ...options, lockHeld: true });
  process.stdout.write(`Archived AutoResearch ${result.version}: ${result.archiveDirectory}\n`);
} finally {
  await lock.close();
  await rm(lockPath, { force: true });
}
