import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const snapshotScript = `
$ErrorActionPreference = 'Stop'
$bootedAt = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')
$processes = @(Get-CimInstance Win32_Process | ForEach-Object {
  if ($_.CreationDate) {
    @{ pid = $_.ProcessId; parentPid = $_.ParentProcessId; name = $_.Name; createdAt = $_.CreationDate.ToUniversalTime().ToString('o') }
  }
})
@{ bootedAt = $bootedAt; processes = $processes } | ConvertTo-Json -Compress -Depth 3
`;

export async function windowsJobSnapshot() {
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", snapshotScript], {
    windowsHide: true, timeout: 7000, maxBuffer: 4 * 1024 * 1024,
  });
  const snapshot = JSON.parse(stdout);
  if (!Array.isArray(snapshot.processes) || !Number.isFinite(Date.parse(snapshot.bootedAt))) throw new Error("无法读取 Windows 进程列表。");
  return snapshot;
}

const validPid = (pid) => Number.isInteger(pid) && pid > 0;

export function findWindowsJobProcesses(snapshot, status, remembered = []) {
  const started = Date.parse(status.startedAt);
  if (!Number.isFinite(started) || started < Date.parse(snapshot.bootedAt)) return { runner: false, processes: [], roots: [] };
  const byPid = new Map(snapshot.processes.map((item) => [item.pid, item]));
  const children = new Map();
  for (const item of snapshot.processes) {
    if (!children.has(item.parentPid)) children.set(item.parentPid, []);
    children.get(item.parentPid).push(item);
  }
  const found = new Map();
  const queue = [];
  for (const pid of [status.runnerPid, status.pid].filter(validPid)) {
    const item = byPid.get(pid);
    const created = Date.parse(item?.createdAt);
    const isRunner = pid === status.runnerPid;
    if (item && created >= started - (isRunner ? 15_000 : 0) && created <= started + 15_000
      && (isRunner ? (!status.runnerName || item.name.toLowerCase() === status.runnerName.toLowerCase())
        : (item.parentPid === status.runnerPid && /^powershell\.exe$/i.test(item.name)))) {
      found.set(pid, item);
      queue.push({ pid, from: created, until: Infinity });
    } else {
      queue.push({ pid, from: started, until: item ? created : Infinity });
    }
  }
  for (const previous of remembered) {
    const item = byPid.get(previous.pid);
    if (!item || item.createdAt !== previous.createdAt || found.has(item.pid)) continue;
    found.set(item.pid, item);
    queue.push({ pid: item.pid, from: Date.parse(item.createdAt), until: Infinity });
  }
  for (const parent of queue) {
    for (const item of children.get(parent.pid) ?? []) {
      const created = Date.parse(item.createdAt);
      if (found.has(item.pid) || !(created >= parent.from && created < parent.until)) continue;
      found.set(item.pid, item);
      queue.push({ pid: item.pid, from: created, until: Infinity });
    }
  }
  const runner = found.has(status.runnerPid);
  const processes = [...found.values()].filter((item) => !/^conhost\.exe$/i.test(item.name) && item.pid !== status.runnerPid);
  const livePids = new Set(processes.map((item) => item.pid));
  const roots = processes.filter((item) => !livePids.has(item.parentPid));
  return { runner, processes: processes.map(({ pid, createdAt }) => ({ pid, createdAt })), roots };
}
