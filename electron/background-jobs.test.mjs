import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExperimentLab } from "./experiments/service.mjs";
import { windowsJobBatch, windowsJobFile, windowsJobLaunch, windowsJobScript } from "./experiments/windows-job.mjs";

const projectId = "33333333-3333-4333-8333-333333333333";

async function waitFor(check, timeout = 8000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error("等待超时");
    await new Promise((done) => setTimeout(done, 40));
  }
}

async function lab(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "autoresearch-jobs-"));
  const pdfPath = join(root, "source.pdf");
  await writeFile(pdfPath, "%PDF-1.4 test");
  const instance = new ExperimentLab({
    projectRoot: () => join(root, "project"),
    loadPaper: async () => ({ id: "paper_001", title: "测试论文", pdfPath, analysisScript: "讲解稿", chunks: [{ page: 1, text: "Table 1" }] }),
    runAgent: async () => ({ finalResponse: "好的" }),
    pollMs: 40,
    ...options,
  });
  await instance.create(projectId, { paperId: "paper_001", goal: "复现" });
  await waitFor(async () => (await instance.get(projectId, "exp_001")).experiment.agent === "idle");
  return { instance, root };
}

const job = async (instance, id) => (await instance.get(projectId, "exp_001")).jobs.find((item) => item.id === id);

test("Windows 后台任务脚本：路径正确转义，结束时自己写状态文件，用 -File 运行", () => {
  const script = windowsJobScript({ commandPath: "C:\\Users\\O'Neil\\command.ps1", statusPath: "C:\\Users\\O'Neil\\job.status.json", startedAt: "2026-12-03T00:00:00.000Z", cwd: "C:\\Users\\O'Neil" });
  assert.match(script, /\$__arStatus = 'C:\\Users\\O''Neil\\job\.status\.json'/);
  assert.match(script, /& 'C:\\Users\\O''Neil\\command\.ps1'/);
  assert.match(script, /state = 'finished'/);
  assert.match(script, /Move-Item -LiteralPath \$__arTemporary -Destination \$destination/);
  assert.match(script, /exit \$__arCode$/);
  const file = windowsJobFile(script);
  assert.ok(file.startsWith("\ufeff"), "带 BOM，Windows PowerShell 5 才能正确读中文");
  assert.ok(!/[^\r]\n/.test(file), "统一用 CRLF");
  const launch = windowsJobLaunch("C:\\jobs\\job_001.cmd", "C:\\jobs\\job_001.ps1", "C:\\jobs\\job_001.log", "C:\\jobs\\job_001.status.json");
  assert.equal(launch.env.AUTORESEARCH_JOB_SCRIPT, "C:\\jobs\\job_001.ps1");
  assert.match(windowsJobBatch, /-File "%AUTORESEARCH_JOB_SCRIPT%"/);
});

test("Windows 启动任务的进程退出后，PowerShell 仍然写命令日志和显式退出码", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "autoresearch-job 空格&%PATH%'!"));
  try {
    const batchPath = join(root, "job.cmd");
    const scriptPath = join(root, "job.ps1");
    const commandPath = join(root, "command.ps1");
    const statusPath = join(root, "job.json");
    const logPath = join(root, "job.log");
    await writeFile(commandPath, windowsJobFile("Start-Sleep -Milliseconds 500; [IO.File]::WriteAllText('cwd.txt', (Get-Location).ProviderPath); Write-Output '正常输出'; [Console]::Error.WriteLine('错误输出'); exit 3"));
    await writeFile(scriptPath, windowsJobFile(windowsJobScript({ commandPath, statusPath, startedAt: new Date().toISOString(), cwd: root })));
    await writeFile(batchPath, windowsJobBatch, "ascii");
    const launch = windowsJobLaunch(batchPath, scriptPath, logPath, statusPath);
    const parent = spawn(process.execPath, ["-e", `
      const { spawn } = require('node:child_process');
      const launch = ${JSON.stringify(launch)};
      const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: { ...process.env, ...launch.env },
        detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
      child.unref();
    `], { stdio: "ignore", windowsHide: true });
    assert.deepEqual(await once(parent, "exit"), [0, null]);
    const finished = await waitFor(async () => {
      const status = await readFile(statusPath, "utf8").then(JSON.parse).catch(() => null);
      return status?.state === "finished" && status;
    });
    assert.equal(finished.exitCode, 3);
    const closedLog = join(root, "closed.log");
    await rename(logPath, closedLog);
    const output = await readFile(closedLog, "utf8");
    assert.match(output, /正常输出/);
    assert.match(output, /错误输出/);
    assert.match(await readFile(join(root, 'cwd.txt'), 'utf8'), /autoresearch-job 空格/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("Windows 上后台任务通过分离启动的 PowerShell 执行，重装不用等它", async () => {
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
  const spawned = [];
  const children = [];
  const fakeSpawn = (file, args, options) => {
    spawned.push({ file, args, options });
    const child = new EventEmitter();
    child.pid = sleeper.pid;
    child.unref = () => {};
    children.push(child);
    return child;
  };
  const { instance, root } = await lab({ platform: "win32", spawn: fakeSpawn, jobProcessSnapshot: async () => ({ bootedAt: new Date(0).toISOString(), processes: [] }) });
  try {
    const started = await instance.runCommand(projectId, "exp_001", { command: "python train.py" });
    assert.equal(spawned.length, 1);
    assert.match(spawned[0].file, /[\\/]cmd\.exe$/i);
    assert.equal(spawned[0].options.detached, true);
    assert.equal(spawned[0].options.env.ELECTRON_RUN_AS_NODE, undefined);
    const scriptPath = spawned[0].options.env.AUTORESEARCH_JOB_SCRIPT.replace(/\.ps1$/, ".command.ps1");
    const script = await readFile(scriptPath, "utf8");
    assert.match(script, /python train\.py/);
    const running = await job(instance, started.id);
    assert.equal(running.runner, "direct");
    assert.equal(running.status, "running");
    assert.equal(running.runnerPid, sleeper.pid);
    assert.deepEqual((await instance.restartBlockers()).jobs, [], "直接运行的任务不挡重装");

    // 应用开着时进程退出、但脚本没写状态（命令里自己 exit 了）：按进程退出码补上。
    children[0].emit("exit", 3);
    const finished = await waitFor(async () => { const item = await job(instance, started.id); return item.status !== "running" && item; });
    assert.equal(finished.status, "failed");
    assert.equal(finished.exitCode, 3);

    // 脚本自己写了状态（应用关着时就是这样）：照常读到退出码。
    const second = await instance.runCommand(projectId, "exp_001", { command: "python eval.py" });
    const entry = await instance.entry(projectId, "exp_001");
    await writeFile(instance.statusPath(entry, entry.jobs.get(second.id)), JSON.stringify({ state: "finished", exitCode: 0, runnerPid: sleeper.pid, finishedAt: new Date().toISOString() }));
    const done = await waitFor(async () => { const item = await job(instance, second.id); return item.status !== "running" && item; });
    assert.equal(done.status, "done");
    children[1].emit("exit", 0);
  } finally {
    sleeper.kill();
    await instance.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows 上旧方式（应用进程看守）启动的任务仍然挡住重装", async () => {
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
  const fakeSpawn = () => Object.assign(new EventEmitter(), { pid: sleeper.pid, unref() {} });
  const { instance, root } = await lab({ platform: "win32", spawn: fakeSpawn, directJobs: false, jobProcessSnapshot: async () => ({ bootedAt: new Date(0).toISOString(), processes: [] }) });
  try {
    const started = await instance.runCommand(projectId, "exp_001", { command: "python train.py" });
    assert.equal((await job(instance, started.id)).runner, "node");
    const blockers = await instance.restartBlockers();
    assert.deepEqual(blockers.jobs.map((item) => item.id), [started.id]);
    assert.equal(blockers.turns, false);
  } finally {
    sleeper.kill();
    await instance.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("直接运行的任务在进程列表里按 powershell.exe 认出看守进程，应用重开后照常接上", async () => {
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  const created = new Date(Date.parse(startedAt) + 300).toISOString();
  const shell = { pid: 7001, parentPid: 1, name: "powershell.exe", createdAt: created };
  const python = { pid: 7002, parentPid: 7001, name: "python.exe", createdAt: new Date(Date.parse(created) + 500).toISOString() };
  const snapshot = { bootedAt: new Date(Date.parse(startedAt) - 60_000).toISOString(), processes: [shell, python] };
  const { instance, root } = await lab({ platform: "win32", nodePath: "C:\\Program Files\\AutoResearch\\AutoResearch.exe", jobProcessSnapshot: async () => snapshot });
  try {
    const status = { state: "running", pid: 7001, runnerPid: 7001, runner: "direct", startedAt };
    const live = instance.jobProcesses(snapshot, status, { runner: "direct" });
    assert.equal(live.runner, true, "看守进程是 powershell.exe");
    assert.deepEqual(live.processes.map((item) => item.pid), [7002]);
    // 旧方式的任务仍按应用自己的可执行文件名认看守进程。
    assert.equal(instance.jobProcesses(snapshot, { ...status, runner: undefined }, { runner: "node" }).runner, false);
  } finally {
    await instance.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});

test("看守进程已不在、靠进程列表核对的任务按 monitorPollMs 降低核对频率", async () => {
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
  let snapshots = 0;
  let startedAt = null;
  const fakeSpawn = () => Object.assign(new EventEmitter(), { pid: sleeper.pid, unref() {} });
  // 看守进程不在列表里、它启动的 python 还在：任务保持“监控已中断”，需要反复核对。
  const snapshot = async () => {
    snapshots += 1;
    const child = { pid: 9100, parentPid: sleeper.pid, name: "python.exe", createdAt: new Date(Date.parse(startedAt) + 200).toISOString() };
    return { bootedAt: new Date(0).toISOString(), processes: [child] };
  };
  const { instance, root } = await lab({ platform: "win32", spawn: fakeSpawn, monitorPollMs: 60_000, jobProcessSnapshot: snapshot });
  try {
    const started = await instance.runCommand(projectId, "exp_001", { command: "python train.py" });
    const entry = await instance.entry(projectId, "exp_001");
    const current = entry.jobs.get(started.id);
    startedAt = current.startedAt = new Date(Date.now() - 60_000).toISOString();
    await writeFile(instance.statusPath(entry, current), JSON.stringify({ state: "running", runner: "direct", runnerPid: sleeper.pid, startedAt }));
    current.monitorState = "detached";
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(current.status, "running");
    assert.equal(current.monitorState, "detached", "仍在靠进程列表核对");
    assert.equal(snapshots, 1, "60 秒内只核对一次（每 40 毫秒轮询一次时）");
  } finally {
    sleeper.kill();
    await instance.stopAll();
    await rm(root, { recursive: true, force: true });
  }
});
