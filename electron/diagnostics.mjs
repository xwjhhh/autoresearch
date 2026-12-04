// 诊断信息：版本和构建、已包含的改进、Codex 与模型配置概要、数据恢复记录、正在运行的工作、最近日志。
// 导出成一个纯文本文件，研究者可以直接发给开发者或交给应用迭代的 agent。不含 API 密钥和对话内容。
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { arch, cpus, freemem, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { redactText, sanitize } from "./app-log.mjs";

/**
 * 这一版包含的改进。每个补丁在这里加一项，诊断包和设置页会列出来，
 * 一眼就能看出正在运行的程序有没有包含某个补丁（例如改了源码却还在用旧安装包）。
 */
export const FEATURES = [
  { id: "detached-job-recovery", label: "重开应用后识别仍在运行的后台实验进程" },
  { id: "direct-windows-jobs", label: "Windows 后台任务由 PowerShell 直接运行，重装应用不中断、不丢退出码" },
  { id: "goal-loop", label: "目标模式：实验 agent 先问清楚目标，确认后循环执行，平台核对完成" },
  { id: "experiment-workspace", label: "已有和新建论文复现共用进展、Agent 循环、样本、结果和文件布局" },
  { id: "experiment-samples", label: "实验样本页可对比 CL-Bench 的运行轨迹和样本得分" },
  { id: "live-agent-notes", label: "实验 agent 一轮中途说的话实时显示" },
  { id: "shared-conda-environment", label: "多个课题可绑定同一个 Conda 环境" },
  { id: "staged-reproduction", label: "七阶段论文复现与结构化复现记录" },
  { id: "agent-runtime", label: "统一 Agent 运行时、常驻 Codex 与 SDK 回退" },
  { id: "agent-turn-logging", label: "记录研究 Agent 的每轮耗时与运行状态" },
  { id: "hidden-sdk-window", label: "Windows 上通过 Codex SDK 启动时隐藏命令行窗口" },
  { id: "data-store", label: "课题数据原子写入、自动备份恢复和数据版本保护" },
  { id: "diagnostics", label: "运行日志和诊断包导出" },
];

/** 构建信息：打包时由 scripts/write-build-info.mjs 写入 electron/build-info.json；源码运行时从 Git 读取。 */
export function buildInfo(electronDir, { git = defaultGit, preferGit = false } = {}) {
  if (preferGit) {
    const fromGit = gitInfo(electronDir, git);
    if (fromGit.commit) return fromGit;
  }
  try {
    const stored = JSON.parse(readFileSync(join(electronDir, "build-info.json"), "utf8"));
    if (stored && typeof stored === "object") return { ...stored, source: "build-info.json" };
  } catch { /* 源码运行，没有构建信息文件 */ }
  return gitInfo(electronDir, git);
}

function gitInfo(electronDir, git) {
  const root = join(electronDir, "..");
  const commit = git(root, ["rev-parse", "HEAD"]);
  const status = commit ? git(root, ["status", "--porcelain", "--", "electron", "src", "scripts", "package.json"]) : null;
  return { commit: commit || null, dirty: Boolean(status), builtAt: null, source: commit ? "git" : "unknown" };
}

function defaultGit(cwd, args) {
  // 只在源码运行时调用；打包后的应用读 build-info.json。
  try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000 }).trim(); }
  catch { return ""; }
}

/** 运行 `codex --version`，拿不到时返回空字符串。 */
export function codexVersion(cliPath, { timeoutMs = 8000 } = {}) {
  if (!cliPath) return Promise.resolve("");
  return new Promise((resolve) => {
    execFile(cliPath, ["--version"], { timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (error, stdout) => resolve(error ? "" : String(stdout).trim().split(/\r?\n/)[0]));
  });
}

const safeProviderKeys = ["name", "base_url", "wire_api", "env_key", "requires_openai_auth", "supports_websockets", "stream_idle_timeout_ms", "request_max_retries", "stream_max_retries"];
const safeTopKeys = ["model", "model_provider", "model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "model_context_window", "approval_policy", "sandbox_mode", "web_search", "service_tier", "disable_response_storage"];

function diagnosticBaseUrl(value) {
  if (!value) return undefined;
  try { return new URL(value).origin; }
  catch { return "地址格式无效"; }
}

/**
 * Codex config.toml 的安全概要：只留模型、服务商地址和协议、MCP 服务名等排查需要的项，不含密钥和请求头。
 * @param {string} text
 * @param {(text: string) => any} parseToml
 */
export function summarizeCodexConfig(text, parseToml) {
  if (!text) return { present: false };
  let config;
  try { config = parseToml(text); }
  catch { return { present: true, parseError: "TOML 格式无效" }; }
  const summary = { present: true };
  for (const key of safeTopKeys) if (config[key] !== undefined) summary[key] = config[key];
  const providers = config.model_providers && typeof config.model_providers === "object" ? config.model_providers : {};
  summary.model_providers = Object.fromEntries(Object.entries(providers).map(([id, provider]) => [id,
    Object.fromEntries(safeProviderKeys.filter((key) => provider?.[key] !== undefined).map((key) => [key, key === "base_url" ? diagnosticBaseUrl(provider[key]) : provider[key]]))]));
  if (config.mcp_servers && typeof config.mcp_servers === "object") summary.mcp_servers = Object.keys(config.mcp_servers);
  if (config.profile) summary.profile = config.profile;
  return summary;
}

const section = (title, body) => `## ${title}\n${body}\n`;
const lines = (object) => Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== "")
  .map(([key, value]) => `- ${key}：${typeof value === "object" ? JSON.stringify(sanitize(value)) : redactText(String(value))}`).join("\n") || "- （无）";

/**
 * 组装诊断报告文本。
 * @param {object} input
 */
export function diagnosticReport({ generatedAt = new Date(), app, build, features = FEATURES, codex = {}, agent = {}, settings = {}, activity = {}, recovered = [], problems = [], logText = "" }) {
  const memory = `${Math.round(freemem() / 2 ** 30 * 10) / 10} / ${Math.round(totalmem() / 2 ** 30 * 10) / 10} GB 可用`;
  return [
    `# AutoResearch 诊断信息\n生成时间：${generatedAt.toISOString()}\n这份文件不含 API 密钥和对话内容，可以直接发给开发者。\n`,
    section("版本与构建", lines({
      版本: app?.version, 提交: build?.commit ? `${build.commit}${build.dirty ? "（含未提交改动）" : ""}` : "未记录", 构建时间: build?.builtAt,
      构建信息来源: build?.source, 安装包运行: app?.packaged ? "是" : "否（源码运行）", Electron: process.versions.electron, Chrome: process.versions.chrome, Node: process.versions.node,
      系统: `${platform()} ${release()} ${arch()}`, CPU: `${cpus()[0]?.model ?? "未知"} × ${cpus().length}`, 内存: memory,
    })),
    section("已包含的改进", features.map((feature) => `- [${feature.id}] ${feature.label}`).join("\n")),
    section("路径", lines({ 研究数据目录: app?.dataRoot, 应用数据目录: app?.userData, 日志目录: app?.logDir, 程序位置: app?.exePath })),
    section("Codex", lines({
      可执行文件: codex.cliPath, 版本: codex.version || "未能读取", 运行方式: codex.runtime, App_Server_可用: codex.appServer,
      CODEX_HOME: codex.home, 常驻会话数: codex.sessions, 配置概要: codex.config,
    })),
    section("模型设置", lines({ Agent: agent.label, Agent_模型: agent.model, Agent_服务商地址: diagnosticBaseUrl(agent.baseUrl), 思考强度: settings.reasoningEffort || "沿用模型默认值", 导入后自动分析: settings.autoAnalyzeOnImport })),
    section("正在进行的工作", lines(activity)),
    section("本次运行中从备份恢复的数据文件", recovered.length ? recovered.map((item) => `- ${item.at} ${item.path}（损坏的文件保留为 ${item.corruptCopy}；原因：${item.error}）`).join("\n") : "- 无"),
    section("读取失败而被跳过的数据", problems.length ? problems.map((item) => `- ${item.at} ${item.path}：${redactText(item.message)}`).join("\n") : "- 无"),
    section("最近日志", `\`\`\`\n${logText.trim() || "（没有日志）"}\n\`\`\``),
  ].join("\n");
}
