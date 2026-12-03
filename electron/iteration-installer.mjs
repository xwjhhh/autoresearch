import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { npmCommand, seedDependencies } from "./iteration-runtime.mjs";

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha256 = /^[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const installerName = (version) => `AutoResearch-${version}-Windows-Setup.exe`;

export function compareInstallerVersions(left, right) {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  return leftParts[0] - rightParts[0] || leftParts[1] - rightParts[1] || leftParts[2] - rightParts[2];
}

export function nextInstallerVersion(installed, source, archived) {
  if (![installed, source].every((version) => stableVersion.test(version))) throw new Error("安装版和源码必须使用数字版本号（例如 0.8.6）。");
  const newest = [installed, source, ...archived.filter((version) => stableVersion.test(version))].sort(compareInstallerVersions).at(-1);
  const [major, minor, patch] = newest.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

export async function verifyArchivedInstaller(versions, { version, sha, checksum }) {
  if (!stableVersion.test(version) || !commitPattern.test(sha) || !sha256.test(checksum)) throw new Error("安装包记录无效，请重新构建。");
  const directory = join(versions, version);
  const name = installerName(version);
  const installer = join(directory, "windows", name);
  if (await realpath(installer) !== join(await realpath(dirname(versions)), "versions", version, "windows", name)) throw new Error("安装包不在指定的版本归档目录中。");
  const metadata = await readJson(join(directory, "version.json"));
  const file = await lstat(installer);
  if (metadata.version !== version || metadata.sourceCommit !== sha || metadata.installer?.filename !== name || metadata.installer.sha256 !== checksum || !file.isFile() || !file.size || metadata.installer.size !== file.size) throw new Error("安装包与归档记录不一致，请重新构建。");
  const hash = createHash("sha256");
  for await (const block of createReadStream(installer)) hash.update(block);
  if (hash.digest("hex") !== checksum) throw new Error("安装包 SHA-256 校验失败，未打开安装程序。");
  return installer;
}

export async function buildIterationInstaller({ binding, sha, installedVersion, git, run, onProgress }) {
  const versions = join(await realpath(binding.path), "versions");
  const root = await realpath(tmpdir());
  const workspace = await mkdtemp(join(root, "ar-release-"));
  let added = false;
  try {
    onProgress("准备已合并的主线 · 独立工作区");
    await git(binding.path, "worktree", "add", "--detach", workspace, sha);
    added = true;
    const manifest = await readJson(join(workspace, "package.json"));
    if (manifest.name !== "autoresearch-desktop" || manifest.build?.appId !== "io.autoresearch.desktop" || manifest.scripts?.["dist:win"] !== "node scripts/dist-win.mjs") throw new Error("远程主线尚未包含安装包构建流程。请先合并这套流程，再构建后续版本。");
    const archived = await readdir(versions).catch((error) => { if (error.code !== "ENOENT") throw error; return []; });
    const version = nextInstallerVersion(installedVersion, manifest.version, archived);
    const options = { cwd: workspace, timeout: 30 * 60_000 };
    const npm = (args, env) => {
      const [file, commandArgs] = npmCommand(args);
      return run(file, commandArgs, { ...options, env });
    };
    onProgress("准备安装包的构建依赖");
    const lock = createHash("sha256").update(await readFile(join(workspace, "package-lock.json"))).digest("hex");
    if (!await seedDependencies(workspace, binding.path, lock)) await npm(["ci", "--prefer-offline", "--no-audit", "--no-fund"]);
    await npm(["version", version, "--no-git-tag-version", "--ignore-scripts"]);
    onProgress(`构建并校验 Windows 安装包 ${version}`);
    await npm(["run", "dist:win"], { ...process.env, AUTORESEARCH_VERSIONS_ROOT: versions });
    const latest = await readJson(join(versions, "latest.json"));
    if (latest.version !== version || latest.installer !== `${version}/windows/${installerName(version)}`) throw new Error("安装包未按预期归档，未打开安装程序。");
    const receipt = { version, sha, checksum: latest.sha256 };
    await verifyArchivedInstaller(versions, receipt);
    return receipt;
  } finally {
    if (dirname(workspace) !== root || await realpath(workspace) !== workspace) throw new Error("安装构建工作区路径已变化，保留现场供检查。");
    if (added) await git(binding.path, "worktree", "remove", "--force", workspace);
    else await rmdir(workspace).catch(() => {});
  }
}
