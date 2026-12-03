import test from "node:test";
import assert from "node:assert/strict";
import { WorkspaceGit } from "./experiments/git.mjs";

const spawnDenied = () => Object.assign(new Error("spawn EPERM"), { code: "EPERM", syscall: "spawn" });

test("Windows 上 Git 启动遇到 EPERM 时重试原命令", async () => {
  const calls = [];
  const git = new WorkspaceGit({ platform: "win32", execFile(file, args, options, callback) {
    calls.push({ file, args, options });
    if (calls.length === 1) throw spawnDenied();
    callback(null, "1\t0\tcheck.py\n");
  } });

  assert.equal(await git.run(process.cwd(), ["diff", "--numstat"]), "1\t0\tcheck.py\n");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
});

test("Windows 上 Git 启动再次遇到 EPERM 时保留错误，不再重试", async () => {
  const denied = spawnDenied();
  let attempts = 0;
  const git = new WorkspaceGit({ platform: "win32", execFile() {
    attempts += 1;
    throw denied;
  } });

  await assert.rejects(git.run(process.cwd(), ["status"]), (error) => error === denied);
  assert.equal(attempts, 2);
});

test("Git 退出失败或其他平台的 EPERM 不会触发重试", async () => {
  let attempts = 0;
  const commandFailure = Object.assign(new Error("git diff failed"), { code: 128 });
  const windowsGit = new WorkspaceGit({ platform: "win32", execFile(file, args, options, callback) {
    attempts += 1;
    callback(commandFailure, "", "fatal: bad revision");
  } });
  await assert.rejects(windowsGit.run(process.cwd(), ["diff"]), { code: 128, message: /fatal: bad revision/ });
  assert.equal(attempts, 1);

  const linuxGit = new WorkspaceGit({ platform: "linux", execFile() {
    attempts += 1;
    throw spawnDenied();
  } });
  await assert.rejects(linuxGit.run(process.cwd(), ["status"]), { code: "EPERM", syscall: "spawn" });
  assert.equal(attempts, 2);
});
