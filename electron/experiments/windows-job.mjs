// Windows 上的后台任务由独立的 PowerShell 运行，开始和结束时自行写状态文件。
// 以前用 AutoResearch.exe（以 Node 方式）做看守进程：安装新版时安装程序会结束所有同名进程，
// 看守进程一死，平台就拿不到退出码，把还在跑的训练当成「进程已经不在了」。
// 现在任务只依赖系统自带的 PowerShell，不占用应用安装目录和 node_modules 里的任何文件，
// 关闭、更新、重装应用都不影响它；重新打开应用时按状态文件和进程号接上。
import { win32 } from "node:path";

/** PowerShell 单引号字符串：只需要把 ' 写成 ''。 */
const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

/**
 * 在单独的脚本作用域执行用户命令，使显式 exit 和外部命令的退出码都能写入状态文件。
 */
export function windowsJobScript({ commandPath, statusPath, startedAt, cwd }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "$OutputEncoding = [Console]::OutputEncoding",
    `$__arStatus = ${quote(statusPath)}`,
    `$__arStarted = ${quote(startedAt)}`,
    "function Write-JobStatus($status, $destination) {",
    "  $__arTemporary = $destination + '.' + $PID + '.tmp'",
    "  $__arJson = ConvertTo-Json -InputObject $status -Compress",
    "  [IO.File]::WriteAllText($__arTemporary, $__arJson, (New-Object System.Text.UTF8Encoding($false)))",
    "  Move-Item -LiteralPath $__arTemporary -Destination $destination -Force",
    "}",
    "Write-JobStatus @{ state = 'running'; pid = $PID; runnerPid = $PID; runner = 'direct'; startedAt = $__arStarted } $__arStatus",
    "$__arOriginalDirectory = [Environment]::CurrentDirectory",
    "$global:LASTEXITCODE = 0",
    "try {",
    `  Set-Location -LiteralPath ${quote(cwd)}`,
    "  [Environment]::CurrentDirectory = (Get-Location).ProviderPath",
    `  & ${quote(commandPath)}`,
    "  $__arCode = $LASTEXITCODE",
    "} catch { [Console]::Error.WriteLine($_.ToString()); $__arCode = 1 }",
    "finally { [Environment]::CurrentDirectory = $__arOriginalDirectory }",
    "$__arEnd = (Get-Date).ToUniversalTime().ToString('o')",
    "[Console]::Out.WriteLine('')",
    "[Console]::Out.WriteLine(\"[AutoResearch $__arEnd] 结束：退出码 $__arCode\")",
    "Write-JobStatus @{ state = 'finished'; exitCode = $__arCode; runnerPid = $PID; runner = 'direct'; startedAt = $__arStarted; finishedAt = $__arEnd } ($__arStatus + '.finished')",
    "exit $__arCode",
  ].join("\n");
}

/** 脚本写成带 BOM 的 UTF-8 文件（Windows PowerShell 5 才能正确读中文），用 -File 运行，不受命令行长度限制。 */
export const windowsJobFile = (script) => `\ufeff${script.replace(/\r?\n/g, "\r\n")}\r\n`;

export const windowsJobBatch = [
  "@echo off",
  '"%AUTORESEARCH_JOB_POWERSHELL%" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -File "%AUTORESEARCH_JOB_SCRIPT%" >> "%AUTORESEARCH_JOB_LOG%" 2>&1',
  'if not exist "%AUTORESEARCH_JOB_STATUS%.finished" exit /b 1',
  'move /y "%AUTORESEARCH_JOB_STATUS%.finished" "%AUTORESEARCH_JOB_STATUS%" >nul',
  "",
].join("\r\n");

export function windowsJobLaunch(batchPath, scriptPath, logPath, statusPath) {
  const system32 = win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const file = win32.join(system32, "cmd.exe");
  return {
    file,
    cwd: system32,
    args: ["/d", "/s", "/v:off", "/c", '""%AUTORESEARCH_JOB_CMD%" /d /s /v:off /c %AUTORESEARCH_JOB_COMMAND%"'],
    env: {
      AUTORESEARCH_JOB_CMD: file,
      AUTORESEARCH_JOB_POWERSHELL: win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
      AUTORESEARCH_JOB_COMMAND: '""%AUTORESEARCH_JOB_BATCH%""',
      AUTORESEARCH_JOB_BATCH: batchPath,
      AUTORESEARCH_JOB_SCRIPT: scriptPath,
      AUTORESEARCH_JOB_LOG: logPath,
      AUTORESEARCH_JOB_STATUS: statusPath,
    },
  };
}
