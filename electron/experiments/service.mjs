// 实验工作区：一个实验 = 一个工作目录 + 一个持续的 Codex 会话。
// 平台只做四件事：准备工作目录（论文全文、AGENTS.md、REPRO.md），转发对话，运行 agent 提交的后台任务，
// 任务结束后把结果交回 agent。具体怎么复现由 agent 按每个仓库的实际情况决定。
import { execFile, spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, copyFile, cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { safeError } from "../retry.mjs";
import { describeTiming, isCodexNotice } from "../codex-sessions.mjs";
import { environmentPrompt, environmentVariables } from "../environments/runtime.mjs";
import { agentBrief, designedBrief, designedFirstTurnPrompt, executionPolicy, firstTurnPrompt, formatDuration, ideaMarkdown, initialDesignRecord, initialRecord, stagedBrief, userTurnPrompt, wakePrompt } from "./brief.mjs";
import { applyRecordRequest, emptyRecord, initialStages, renderReproMarkdown, stageById, stageChecks, stageLabel, stagePrompt, stageTurnContext, verifyResult } from "./stages.mjs";
import { applyLoopRequest, auditGoal, clarifyPrompt, continuationPrompt, goalBrief, goalStageView, initialLoop, loopCommands, loopContext, normalizeLoop, pushRound } from "./loop.mjs";
import { WorkspaceGit } from "./git.mjs";
import { findWindowsJobProcesses, windowsJobSnapshot } from "./job-processes.mjs";
import { listSampleArtifacts, readSampleArtifact } from "./samples.mjs";
import { windowsJobBatch, windowsJobFile, windowsJobLaunch, windowsJobScript } from "./windows-job.mjs";
import { closeSync, openSync, writeSync } from "node:fs";

const experimentPattern = /^exp_\d{3,}$/;
const jobPattern = /^job_\d{3,}$/;
const jobNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const paperPattern = /^paper_\d{3,}$/;
const questionRequestPattern = /^[0-9a-f-]{36}\.json$/i;
const heavyDirectories = new Set([".git", ".venv", "venv", "env", "node_modules", "__pycache__", ".mypy_cache", ".pytest_cache", ".cache", "wandb"]);

const now = () => new Date().toISOString();
const clone = (value) => structuredClone(value);
const str = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
const tail = (value, max) => {
  const text = String(value ?? "");
  return text.length > max ? `…${text.slice(-max)}` : text;
};

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}

async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

function normalizeQuestionRequest(value, expectedId) {
  if (!value || value.requestId !== expectedId || !Array.isArray(value.questions) || value.questions.length < 1 || value.questions.length > 3) return null;
  const ids = new Set();
  const questions = [];
  for (const item of value.questions) {
    const id = str(item?.id, 64);
    const question = str(item?.question, 2000);
    const options = (Array.isArray(item?.options) ? item.options : []).slice(0, 6).map((option) => ({
      label: str(option?.label, 200), description: str(option?.description, 500),
    })).filter((option) => option.label);
    const isOther = item?.isOther === true;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || ids.has(id) || !question || (!options.length && !isOther)) return null;
    ids.add(id);
    questions.push({ id, header: str(item?.header, 40) || `问题 ${questions.length + 1}`, question, options, isOther });
  }
  return { requestId: expectedId, createdAt: str(value.createdAt, 40) || now(), questions };
}

function formatQuestionAnswers(question, answers) {
  const answerById = new Map(answers.map((item) => [item.id, item.answer]));
  return ["对 agent 提出的决定问题的回答：", ...question.questions.map((item) => `${item.header}：${item.question}\n研究者选择：${answerById.get(item.id)}`)].join("\n\n");
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function shortTitle(title) {
  return String(title ?? "").split(/[：:]/)[0].trim().slice(0, 40) || "新实验";
}

const scriptSource = (name) => readFile(new URL(`./${name}`, import.meta.url), "utf8");

const ideaPattern = /^idea_\d{3,}$/;
const verdictLabels = { supported: "支持假设", refuted: "不支持假设", inconclusive: "不确定" };
const conversationIdPattern = /^conv_[A-Za-z0-9_-]{3,64}$/;

function newConversation(title = "主会话", source = {}) {
  const createdAt = now();
  return {
    id: str(source.id, 80) && conversationIdPattern.test(source.id) ? source.id : `conv_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    title: str(source.title, 80) || title,
    threadId: source.threadId ?? null,
    agent: source.agent === "working" || source.agent === "waiting" ? source.agent : "idle",
    activity: str(source.activity, 500), error: source.error ?? null,
    pendingQuestion: source.pendingQuestion ?? null, pendingContinuation: source.pendingContinuation ?? null,
    notices: Array.isArray(source.notices) ? source.notices : [],
    inFlightNotices: Array.isArray(source.inFlightNotices) ? source.inFlightNotices : [],
    turns: Number(source.turns) || 0, autoWakes: Number(source.autoWakes) || 0, autoWakeStalls: Number(source.autoWakeStalls) || 0,
    createdAt: source.createdAt || createdAt, updatedAt: source.updatedAt || createdAt,
  };
}

function ensureConversations(experiment) {
  if (!Array.isArray(experiment.conversations) || !experiment.conversations.length) {
    experiment.conversations = [newConversation("主会话", experiment)];
  } else {
    experiment.conversations = experiment.conversations.map((item, index) => {
      const normalized = newConversation(index ? `会话 ${index + 1}` : "主会话", item);
      Object.assign(item, normalized);
      return item;
    });
  }
  return experiment.conversations;
}

function syncPrimary(experiment) {
  const primary = ensureConversations(experiment)[0];
  experiment.threadId = primary.threadId;
  experiment.agent = primary.agent;
  experiment.activity = primary.activity;
  experiment.error = primary.error;
  experiment.pendingQuestion = primary.pendingQuestion;
  experiment.pendingContinuation = primary.pendingContinuation;
  experiment.notices = primary.notices;
  experiment.turns = primary.turns;
  experiment.autoWakes = primary.autoWakes;
  experiment.autoWakeStalls = primary.autoWakeStalls;
}

/** 预算：后台任务个数和总运行小时数，都可以不设。 */
export function normalizeBudget(value) {
  const jobs = Number(value?.maxJobs);
  const hours = Number(value?.maxHours);
  return {
    maxJobs: Number.isInteger(jobs) && jobs > 0 ? Math.min(jobs, 500) : null,
    maxHours: Number.isFinite(hours) && hours > 0 ? Math.min(Math.round(hours * 10) / 10, 10_000) : null,
  };
}

// 从基线复制代码时跳过的目录和根目录文件：环境、缓存、运行产物和平台文件都不复制。
const copySkipDirectories = new Set([...heavyDirectories, ".ar", "runs", "outputs", "checkpoints"]);
const copySkipRootFiles = new Set(["AGENTS.md", "REPRO.md", "EXPERIMENT.md", "BASELINE.md", "idea.md"]);

/** 把基线工作目录里的代码复制到新实验；单个文件超过 50MB 或累计超过 1GB 的不复制，记下来供 agent 只读引用。 */
export async function copyBaseline(source, target, { maxFileBytes = 50 * 1024 * 1024, maxTotalBytes = 1024 * 1024 * 1024 } = {}) {
  const skipped = [];
  let bytes = 0;
  await cp(source, target, {
    recursive: true,
    force: false,
    errorOnExist: false,
    verbatimSymlinks: true,
    filter: async (path) => {
      const rel = relative(source, path);
      if (!rel) return true;
      const parts = rel.split(/[\\/]/);
      if (parts.some((part) => copySkipDirectories.has(part))) return false;
      if (parts.length === 1 && copySkipRootFiles.has(parts[0])) return false;
      const info = await lstat(path);
      const display = parts.join("/");
      if (info.isSymbolicLink()) { skipped.push({ path: display, reason: "符号链接" }); return false; }
      if (info.isFile()) {
        if (info.size > maxFileBytes || bytes + info.size > maxTotalBytes) {
          skipped.push({ path: display, size: info.size, reason: info.size > maxFileBytes ? "单个文件超过 50MB" : "复制总量超过 1GB" });
          return false;
        }
        bytes += info.size;
      }
      return true;
    },
  });
  return { skipped, bytes };
}

/** 把本地解析的论文片段拼成一份带页码标记的 Markdown，供 agent 阅读和检索。 */
export function paperMarkdown(title, chunks) {
  const pages = new Map();
  for (const chunk of Array.isArray(chunks) ? chunks : []) {
    const text = String(chunk?.text ?? "").trim();
    if (!text) continue;
    const page = Number.isFinite(chunk?.page) ? chunk.page : 0;
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page).push(text);
  }
  const lines = [
    `# ${title}`,
    "",
    "> AutoResearch 在本地从 PDF 解析出的全文，用 `## p.N` 标出页码。表格和公式可能被拍平或错位，数字有疑问时请对照 paper/original.pdf。",
    "",
  ];
  for (const [page, texts] of [...pages].sort((a, b) => a[0] - b[0])) lines.push(`## p.${page || "?"}`, "", texts.join("\n\n"), "");
  return lines.join("\n");
}

const allowedEnv = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "OS", "USERNAME", "USER", "LOGNAME",
  "SHELL", "LANG", "LANGUAGE", "TERM", "TZ", "LD_LIBRARY_PATH",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL", "PIP_TRUSTED_HOST", "UV_INDEX_URL",
  "HF_HOME", "HF_ENDPOINT", "HF_HUB_CACHE", "TRANSFORMERS_CACHE", "TORCH_HOME", "XDG_CACHE_HOME",
]);
const allowedPrefixes = ["CUDA", "CUDNN", "NVIDIA_", "CONDA", "LC_", "OMP_", "MKL_"];

/**
 * 后台任务在沙箱外运行，只给白名单内的环境变量。
 * 研究者可以用 AUTORESEARCH_JOB_ENV（逗号分隔的变量名）额外放行，例如 HF_TOKEN。
 */
export function buildJobEnv(source = process.env) {
  const extra = new Set(String(source.AUTORESEARCH_JOB_ENV ?? "").split(",").map((name) => name.trim().toUpperCase()).filter(Boolean));
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (allowedEnv.has(upper) || extra.has(upper) || allowedPrefixes.some((prefix) => upper.startsWith(prefix))) env[key] = value;
  }
  env.PYTHONUNBUFFERED = "1";
  return environmentVariables(env, null);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

async function defaultKillTree({ runnerPid, childPid, recovered = [] }, platform) {
  if (platform === "win32") {
    for (const pid of [runnerPid, childPid, ...recovered]) {
      if (!pid) continue;
      await new Promise((done) => execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => done()));
    }
    return;
  }
  for (const pid of [childPid ? -childPid : 0, childPid, runnerPid]) {
    if (!pid) continue;
    try { process.kill(pid, "SIGTERM"); } catch { /* 进程已经结束。 */ }
  }
}

const ansiPattern = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** 日志里最后一行有内容的文字：去掉颜色码，进度条（\r 覆盖）只取最后一次刷新。 */
export function lastLogLine(text) {
  const lines = String(text ?? "").replace(ansiPattern, "").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const segments = lines[index].split("\r").map((part) => part.trim()).filter(Boolean);
    const line = segments.at(-1);
    if (line && !/^\[AutoResearch [^\]]*\] 结束：/.test(line)) return line.slice(0, 300);
  }
  return "";
}

const logChunkLimit = 1024 * 1024;
const logFirstWindow = 512 * 1024;

function nextNumber(names, pattern) {
  return names.reduce((max, name) => {
    const match = pattern.exec(name);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0) + 1;
}

export class ExperimentLab {
  /**
   * @param {object} deps
   * @param {(projectId: string) => string} deps.projectRoot 课题目录
   * @param {(projectId: string, paperId: string) => Promise<{id:string,title:string,chunks:object[],pdfPath?:string,analysisScript?:string}>} deps.loadPaper
   * @param {(prompt: string, options: object) => Promise<{finalResponse?: string}>} deps.runAgent 运行一轮 agent（Codex SDK）
   * @param {(update: object) => void} [deps.emit] 推送给界面
   */
  constructor({
    projectRoot, loadPaper, runAgent, emit = () => {},
    spawn = spawnProcess, nodePath = process.execPath, platform = process.platform, env = process.env,
    killTree = defaultKillTree, pollMs = 3000, autoWakeLimit = 8, environments = null,
    jobProcessSnapshot = windowsJobSnapshot, onJobMonitor = () => {},
    loadIdea = null, linkIdea = null, git = new WorkspaceGit({ env }),
    directJobs = true, monitorPollMs = pollMs * 10,
  }) {
    // directJobs：Windows 上新的后台任务直接由 powershell.exe 运行，结束时自己写退出码，不依赖应用进程（见 windows-job.mjs）。
    // monitorPollMs：看守进程已经不在、靠进程列表核对的任务，多久核对一次（每次要启动 PowerShell 查询全部进程）。
    Object.assign(this, { projectRoot, loadPaper, runAgent, emit, spawn, nodePath, platform, env, killTree, pollMs, autoWakeLimit, environments, jobProcessSnapshot, onJobMonitor, loadIdea, linkIdea, git, directJobs, monitorPollMs });
    this.monitorChecks = new Map();
    this.entries = new Map();
    this.timer = null;
    this.polling = null;
    this.stopping = false;
  }

  base(projectId) { return join(this.projectRoot(projectId), "Experiments", "PaperReproductions"); }

  legacyBase(projectId) { return join(this.projectRoot(projectId), "Experiments"); }

  designedBase(projectId) { return join(this.legacyBase(projectId), "DesignedExperiments"); }

  async experimentNames(projectId) {
    const paperRoot = this.base(projectId);
    const legacyRoot = this.legacyBase(projectId);
    await Promise.all([
      mkdir(paperRoot, { recursive: true }),
      mkdir(this.designedBase(projectId), { recursive: true }),
    ]);
    const names = new Set();
    for (const directory of [paperRoot, this.designedBase(projectId), legacyRoot]) {
      const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const entry of entries) {
        if (entry.isDirectory() && experimentPattern.test(entry.name)) names.add(entry.name);
      }
    }
    return [...names];
  }

  async resolveRoot(projectId, id) {
    const current = this.root(projectId, id);
    if (await readJson(join(current, "experiment.json"), null)) return current;
    const designed = join(this.designedBase(projectId), id);
    if (await readJson(join(designed, "experiment.json"), null)) return designed;
    const legacy = join(this.legacyBase(projectId), id);
    if (await readJson(join(legacy, "experiment.json"), null)) return legacy;
    return current;
  }

  root(projectId, id) {
    if (typeof id !== "string" || !experimentPattern.test(id)) throw new Error("实验编号无效。");
    return join(this.base(projectId), id);
  }

  async entry(projectId, id) {
    const key = this.root(projectId, id);
    if (!this.entries.has(key)) {
      const loading = (async () => {
        const root = await this.resolveRoot(projectId, id);
        const experiment = await readJson(join(root, "experiment.json"), null);
        if (!experiment) throw new Error("实验不存在。");
        const jobs = new Map();
        for (const file of await readdir(join(root, "jobs")).catch(() => [])) {
          if (!/^job_\d{3,}\.json$/.test(file)) continue;
          const job = await readJson(join(root, "jobs", file), null);
          if (job && jobPattern.test(job.id)) jobs.set(job.id, job);
        }
        const hadConversations = Array.isArray(experiment.conversations) && experiment.conversations.length > 0;
        const schemaVersion = Number(experiment.conversationSchemaVersion) || 0;
        ensureConversations(experiment);
        if (!hadConversations || schemaVersion < 1) {
          const primary = experiment.conversations[0];
          if (!hadConversations) {
            primary.threadId = experiment.threadId ?? null;
            primary.agent = experiment.agent ?? "idle";
            primary.activity = experiment.activity ?? "";
            primary.error = experiment.error ?? null;
            primary.pendingQuestion = experiment.pendingQuestion ?? null;
            primary.pendingContinuation = experiment.pendingContinuation ?? null;
            primary.notices = Array.isArray(experiment.notices) ? experiment.notices : [];
            primary.turns = Number(experiment.turns) || 0;
            primary.autoWakes = Number(experiment.autoWakes) || 0;
            primary.autoWakeStalls = Number(experiment.autoWakeStalls) || 0;
          } else {
            if (experiment.threadId !== primary.threadId) primary.threadId = experiment.threadId ?? null;
            if (experiment.agent !== primary.agent) primary.agent = experiment.agent ?? "idle";
            if (experiment.activity !== primary.activity) primary.activity = experiment.activity ?? "";
            if (experiment.error !== primary.error) primary.error = experiment.error ?? null;
            if (experiment.pendingQuestion !== primary.pendingQuestion) primary.pendingQuestion = experiment.pendingQuestion ?? null;
            if (experiment.pendingContinuation !== primary.pendingContinuation) primary.pendingContinuation = experiment.pendingContinuation ?? null;
            if (experiment.notices !== primary.notices && Array.isArray(experiment.notices)) primary.notices = experiment.notices;
            if (experiment.turns !== primary.turns) primary.turns = Number(experiment.turns) || 0;
            if (experiment.autoWakes !== primary.autoWakes) primary.autoWakes = Number(experiment.autoWakes) || 0;
            if (experiment.autoWakeStalls !== primary.autoWakeStalls) primary.autoWakeStalls = Number(experiment.autoWakeStalls) || 0;
          }
          experiment.conversationSchemaVersion = 1;
          syncPrimary(experiment);
        }
        if (experiment.mode === "goal") experiment.loop = normalizeLoop(experiment.loop);
        const repro = experiment.stages || experiment.mode === "goal" ? { ...emptyRecord(), ...(await readJson(join(root, "repro.json"), null) ?? {}) } : null;
        const entry = { root, projectId, workspace: join(root, "workspace"), experiment, jobs, repro, conversations: new Map(), writes: Promise.resolve(), lock: Promise.resolve(), suppressWake: false, wakeLimitNoted: false, live: null, liveTimer: null, questionTimer: null, questionPoll: null };
        if (!hadConversations || schemaVersion < 1) await atomicJson(join(root, "experiment.json"), experiment);
        for (const job of jobs.values()) if (!job.conversationId) job.conversationId = experiment.conversations[0].id;
        return entry;
      })();
      this.entries.set(key, loading);
      loading.catch(() => this.entries.delete(key));
    }
    return this.entries.get(key);
  }

  async ensureEnvironmentHelper(workspace) {
    const helper = join(workspace, ".ar", "environment.mjs");
    await mkdir(dirname(helper), { recursive: true });
    const source = await readFile(new URL("../environments/request-helper.mjs", import.meta.url), "utf8");
    const current = await readFile(helper, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (current !== source) await writeFile(helper, source, "utf8");
  }

  async ensureRunHelper(workspace) {
    const helper = join(workspace, ".ar", "run.mjs");
    await mkdir(dirname(helper), { recursive: true });
    const source = await scriptSource("run-helper.mjs");
    const current = await readFile(helper, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (current !== source) await writeFile(helper, source, "utf8");
  }

  async ensureRecordHelper(workspace) {
    const helper = join(workspace, ".ar", "record.mjs");
    await mkdir(dirname(helper), { recursive: true });
    const source = await scriptSource("record-helper.mjs");
    const current = await readFile(helper, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (current !== source) await writeFile(helper, source, "utf8");
  }

  async ensureConclusionHelper(workspace) {
    const helper = join(workspace, ".ar", "conclude.mjs");
    await mkdir(dirname(helper), { recursive: true });
    const source = await scriptSource("conclude-helper.mjs");
    const current = await readFile(helper, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (current !== source) await writeFile(helper, source, "utf8");
  }

  async ensureQuestionHelper(workspace) {
    const platformRoot = join(workspace, ".ar");
    const helper = join(platformRoot, "question-server.mjs");
    await Promise.all([
      mkdir(join(platformRoot, "questions"), { recursive: true }),
      mkdir(join(platformRoot, "question-answers"), { recursive: true }),
    ]);
    try { await lstat(helper); return; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const source = await scriptSource("question-server.mjs");
    try { await writeFile(helper, source, { encoding: "utf8", flag: "wx" }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }

  questionRoots(entry, conversation) {
    const root = join(entry.workspace, ".ar", "conversations", conversation.id);
    const primary = conversation.id === this.conversation(entry).id;
    return {
      requests: join(root, "questions"), answers: join(root, "question-answers"),
      legacyRequests: primary ? join(entry.workspace, ".ar", "questions") : null,
      legacyAnswers: primary ? join(entry.workspace, ".ar", "question-answers") : null,
    };
  }

  // 串行化会改动任务和设置的操作，避免双击批准时启动两次。
  serial(entry, action) {
    const result = entry.lock.then(action);
    entry.lock = result.catch(() => {});
    return result;
  }

  conversation(entry, id) {
    const conversations = ensureConversations(entry.experiment);
    if (id == null || id === "") return conversations[0];
    const found = conversations.find((item) => item.id === id);
    if (!found) throw new Error("实验会话不存在，请重新选择会话。");
    return found;
  }

  conversationRuntime(entry, conversation) {
    if (!entry.conversations.has(conversation.id)) entry.conversations.set(conversation.id, { controller: null, turn: null, live: null, liveTimer: null, questionTimer: null, questionPoll: null, suppressWake: false, wakeLimitNoted: false });
    return entry.conversations.get(conversation.id);
  }

  /** 设计实验：新实验在 experiment.json 里写明类型；旧数据按所在目录判断。 */
  isDesigned(entry) {
    return entry.experiment.kind === "designed" || (entry.experiment.kind !== "reproduction" && entry.root.split(/[\\/]/).includes("DesignedExperiments"));
  }

  recordFile(entry) { return this.isDesigned(entry) ? "EXPERIMENT.md" : "REPRO.md"; }

  /** 提示词里指代记录的说法：分阶段复现通过 record.mjs 登记，不直接改 REPRO.md。 */
  recordPrompt(entry) { return this.hasRecord(entry) ? ".ar/repro.json（用 node .ar/record.mjs 登记）" : this.recordFile(entry); }

  /** 目标模式：一个实验 agent 负责整个实验，按研究者确认的目标循环执行，阶段只用于归档。 */
  isGoal(entry) { return entry.experiment.mode === "goal" && !this.isDesigned(entry); }

  /** 有结构化复现记录（repro.json）的实验：分阶段复现和目标模式。 */
  hasRecord(entry) { return this.isStaged(entry) || this.isGoal(entry); }

  budgetUsage(entry) {
    const jobs = [...entry.jobs.values()].filter((job) => job.origin !== "user" && job.startedAt);
    const hours = jobs.reduce((sum, job) => sum + Math.max(0, (job.finishedAt ? Date.parse(job.finishedAt) : Date.now()) - Date.parse(job.startedAt)) / 3_600_000, 0);
    return { jobs: jobs.length, hours };
  }

  /** 预算用完时返回原因；没有预算或没用完返回空字符串。手动命令不计入。 */
  budgetExceeded(entry) {
    const budget = entry.experiment.settings?.budget;
    if (!budget) return "";
    const usage = this.budgetUsage(entry);
    if (budget.maxJobs && usage.jobs >= budget.maxJobs) return `已运行 ${usage.jobs} 个后台任务，达到预算上限 ${budget.maxJobs} 个`;
    if (budget.maxHours && usage.hours >= budget.maxHours) return `后台任务累计运行 ${usage.hours.toFixed(1)} 小时，达到预算上限 ${budget.maxHours} 小时`;
    return "";
  }

  summary(entry) {
    const { experiment } = entry;
    const designed = this.isDesigned(entry);
    const jobs = [...entry.jobs.values()];
    const runningJobs = jobs.filter((job) => job.status === "running").length;
    const pendingJobs = jobs.filter((job) => job.status === "pending").length;
    const conversations = ensureConversations(experiment);
    const working = conversations.filter((item) => item.agent === "working").length;
    const waiting = conversations.filter((item) => item.pendingQuestion || item.agent === "waiting").length;
    return {
      id: experiment.id, title: experiment.title, paperId: experiment.paperId, paperTitle: experiment.paperTitle,
      agent: working ? "working" : waiting ? "waiting" : "idle", activity: conversations.find((item) => item.agent === "working")?.activity ?? "", error: conversations.find((item) => item.error)?.error ?? null,
      conversations: clone(conversations), conversationCount: conversations.length, activeConversations: working,
      type: designed ? "designed" : "reproduction",
      kind: designed ? "设计实验" : "论文复现",
      ideaId: experiment.ideaId ?? null,
      ideaTitle: experiment.ideaTitle ?? null,
      baselineId: experiment.baselineId ?? null,
      outcome: experiment.outcome?.verdict ?? null,
      ...(experiment.stages ? { stage: this.currentStageInfo(entry) } : {}),
      ...(this.isGoal(entry) ? { mode: "goal", goal: { status: experiment.loop.status, round: experiment.loop.round, focus: experiment.loop.focus } } : {}),
      status: waiting || (this.isGoal(entry) && !working && (
        experiment.loop.status === "blocked" || (experiment.loop.status === "clarifying" && experiment.loop.draftedAt)
        || (experiment.loop.status === "paused" && this.budgetExceeded(entry))
      )) ? "needs_input" : working || runningJobs ? "running" : pendingJobs ? "waiting" : "idle",
      pendingJobs,
      runningJobs,
      updatedAt: experiment.updatedAt,
    };
  }

  publish(entry, update) {
    this.emit({ projectId: entry.projectId, experimentId: entry.experiment.id, summary: this.summary(entry), ...update });
  }

  async saveExperiment(entry, publish = true) {
    syncPrimary(entry.experiment);
    entry.experiment.updatedAt = now();
    const snapshot = clone(entry.experiment);
    const write = entry.writes.then(() => atomicJson(join(entry.root, "experiment.json"), snapshot));
    entry.writes = write.catch(() => {});
    await write;
    if (publish) this.publish(entry, { experiment: snapshot });
  }

  async append(entry, event, { publish = true } = {}) {
    const conversationId = event.conversationId || (event.jobId ? entry.jobs.get(event.jobId)?.conversationId : null) || this.conversation(entry).id;
    const record = { id: randomUUID(), at: now(), ...(this.isGoal(entry) ? { stage: entry.experiment.loop.focus } : {}), ...event, conversationId };
    const write = entry.writes.then(() => appendFile(join(entry.root, "events.jsonl"), `${JSON.stringify(record)}\n`, "utf8"));
    entry.writes = write.catch(() => {});
    await write;
    if (publish) this.publish(entry, { events: [record] });
    return record;
  }

  async pollQuestionRequests(entry) {
    if (entry.questionPoll) return entry.questionPoll;
    const polling = this.serial(entry, async () => {
      for (const conversation of ensureConversations(entry.experiment)) {
        const runtime = this.conversationRuntime(entry, conversation);
        if (conversation.pendingQuestion) continue;
        const roots = this.questionRoots(entry, conversation);
        const requestRoots = [roots.requests, ...(roots.legacyRequests ? [roots.legacyRequests] : [])];
        for (const requestsRoot of requestRoots) {
          await mkdir(requestsRoot, { recursive: true });
          await mkdir(roots.answers, { recursive: true });
          if (roots.legacyAnswers) await mkdir(roots.legacyAnswers, { recursive: true });
          const files = (await readdir(requestsRoot).catch(() => [])).filter((file) => questionRequestPattern.test(file)).sort();
          for (const file of files) {
        const requestId = file.slice(0, -5);
        const answerRoots = requestsRoot === roots.legacyRequests ? [roots.legacyAnswers] : [roots.answers];
        if ((await Promise.all(answerRoots.map((root) => readJson(join(root, `${requestId}.json`), null)))).some(Boolean)) continue;
        const request = normalizeQuestionRequest(await readJson(join(requestsRoot, file), null), requestId);
        if (!request) {
          const answerRoot = requestsRoot === roots.legacyRequests ? roots.legacyAnswers : roots.answers;
          await atomicJson(join(answerRoot, `${requestId}.json`), { requestId, error: "问题格式无效，请重新提交。", answers: [] });
          continue;
        }
        conversation.pendingQuestion = request;
        conversation.agent = "waiting";
        conversation.activity = "等待你作答";
        await this.append(entry, { type: "system", conversationId: conversation.id, text: "agent 提交了需要你决定的问题。" });
        await this.saveExperiment(entry);
        return;
          }
        }
      }
    });
    entry.questionPoll = polling;
    try { await polling; }
    finally { if (entry.questionPoll === polling) entry.questionPoll = null; }
  }

  startQuestionPolling(entry) {
    if (entry.questionTimer) return;
    const poll = () => { void this.pollQuestionRequests(entry).catch(() => {}); };
    poll();
    entry.questionTimer = setInterval(poll, 200);
    entry.questionTimer.unref?.();
  }

  stopQuestionPolling(entry) {
    if (entry.questionTimer) clearInterval(entry.questionTimer);
    entry.questionTimer = null;
  }

  async saveJob(entry, job) {
    entry.jobs.set(job.id, job);
    const snapshot = clone(job);
    const write = entry.writes.then(() => atomicJson(join(entry.root, "jobs", `${job.id}.json`), snapshot));
    entry.writes = write.catch(() => {});
    await write;
    this.publish(entry, { jobs: [snapshot] });
  }

  async events(entry, limit = 1500) {
    const text = await readFile(join(entry.root, "events.jsonl"), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
    return text.split(/\r?\n/).filter(Boolean).slice(-limit).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }

  jobList(entry) { return [...entry.jobs.values()].sort((a, b) => a.id.localeCompare(b.id)).map(clone); }

  async record(entry) { return (await readFile(join(entry.workspace, this.recordFile(entry)), "utf8").catch(() => "")).slice(0, 200_000); }

  // ---------- 读取 ----------

  async list(projectId) {
    const names = await this.experimentNames(projectId);
    const summaries = [];
    for (const name of names) {
      if (!experimentPattern.test(name)) continue;
      try { summaries.push(this.summary(await this.entry(projectId, name))); }
      catch { /* 损坏或不完整的实验目录不影响其他实验。 */ }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(projectId, id) {
    const entry = await this.entry(projectId, id);
    await entry.writes;
    syncPrimary(entry.experiment);
    const legacyId = this.conversation(entry).id;
    const jobs = this.jobList(entry);
    const events = await this.events(entry);
    const normalized = events.map((event) => event.conversationId ? event : { ...event, conversationId: legacyId });
    const live = [...entry.conversations.entries()].find(([, runtime]) => runtime.live);
    return { experiment: clone(entry.experiment), events: normalized, jobs, record: await this.record(entry), repro: entry.repro ? clone(entry.repro) : null, live: live ? clone(live[1].live) : null, liveConversationId: live?.[0] ?? null };
  }

  // ---------- 新建 ----------

  async create(projectId, input = {}) {
    if (input.kind === "designed") return this.createDesigned(projectId, input);
    const paperId = str(input.paperId, 40);
    if (!paperPattern.test(paperId)) throw new Error("请选择一篇论文。");
    const goal = str(input.goal, 4000);
    if (!goal) throw new Error("请写下这个实验要做什么。");
    const goalMode = input.mode === "goal";
    const sourceRoot = input.sourceExperimentId ? await this.resolveRoot(projectId, input.sourceExperimentId) : null;
    const sourceExperiment = sourceRoot ? await readJson(join(sourceRoot, "experiment.json"), null) : null;
    if (sourceRoot && !sourceExperiment) throw new Error("找不到续做来源实验。");
    const source = sourceExperiment ? { experiment: sourceExperiment, root: sourceRoot, workspace: join(sourceRoot, "workspace") } : null;
    if (source && (!goalMode || this.isDesigned(source) || this.isGoal(source) || source.experiment.paperId !== paperId)) {
      throw new Error("请选择同一篇论文的旧复现实验作为续做来源。");
    }
    const paper = await this.loadPaper(projectId, paperId);
    const base = this.base(projectId);
    const names = await this.experimentNames(projectId);
    const id = `exp_${String(nextNumber(names, /^exp_(\d{3,})$/)).padStart(3, "0")}`;
    const root = join(base, id);
    await mkdir(root);
    const workspace = join(root, "workspace");
    await Promise.all([
      mkdir(join(workspace, "paper"), { recursive: true }),
      mkdir(join(workspace, ".ar", "requests"), { recursive: true }),
      mkdir(join(workspace, ".ar", "environment-requests"), { recursive: true }),
      mkdir(join(workspace, ".ar", "logs"), { recursive: true }),
      mkdir(join(root, "jobs"), { recursive: true }),
    ]);
    const title = str(input.title, 80) || `${shortTitle(paper.title)} ${source ? "目标续做" : "复现"}`;
    await writeFile(join(workspace, "paper", "paper.md"), paperMarkdown(paper.title, paper.chunks), "utf8");
    if (paper.pdfPath) await copyFile(paper.pdfPath, join(workspace, "paper", "original.pdf")).catch(() => {});
    if (str(paper.analysisScript, 10)) await writeFile(join(workspace, "paper", "analysis.md"), paper.analysisScript, "utf8");
    const staged = !goalMode && input.mode !== "free";
    await writeFile(join(workspace, "AGENTS.md"), goalMode ? goalBrief({ platform: this.platform }) : staged ? stagedBrief({ platform: this.platform }) : agentBrief({ platform: this.platform }), "utf8");
    if (!staged && !goalMode) await writeFile(join(workspace, "REPRO.md"), initialRecord({ title, goal }), "utf8");
    await writeFile(join(workspace, ".ar", "run.mjs"), await scriptSource("run-helper.mjs"), "utf8");
    await Promise.all([this.ensureEnvironmentHelper(workspace), this.ensureQuestionHelper(workspace), ...(staged || goalMode ? [this.ensureRecordHelper(workspace)] : [])]);
    const createdAt = now();
    const initialConversation = goalMode ? newConversation("实验 agent") : staged ? Object.assign(newConversation(`1 ${stageById.get("target").title}`), { stageId: "target" }) : newConversation();
    const stages = staged ? initialStages() : null;
    if (stages) Object.assign(stages.items[0], { status: "active", conversationId: initialConversation.id, startedAt: createdAt });
    const experiment = {
      id, projectId, kind: "reproduction", title, paperId: paper.id, paperTitle: paper.title, goal, code: str(input.code, 1000),
      ...(source ? { continuedFrom: { id: source.experiment.id, title: source.experiment.title } } : {}),
      ...(stages ? { stages } : {}),
      ...(goalMode ? { mode: "goal", loop: initialLoop() } : {}),
      settings: { network: input.settings?.network !== false, approveJobs: input.settings?.approveJobs === true, continuous: input.settings?.continuous !== false },
      conversations: [initialConversation], conversationSchemaVersion: 1, threadId: null, agent: "idle", activity: "", error: null, notices: [], pendingQuestion: null, pendingContinuation: null, turns: 0, autoWakes: 0, autoWakeStalls: 0, createdAt, updatedAt: createdAt,
    };
    await atomicJson(join(root, "experiment.json"), experiment);
    if (staged || goalMode) await atomicJson(join(root, "repro.json"), emptyRecord());
    const entry = await this.entry(projectId, id);
    await this.append(entry, { type: "user", conversationId: initialConversation.id, text: goal });
    if (goalMode) {
      await this.saveRepro(entry, false);
      const opening = source ? `接续 ${source.experiment.title}（${source.experiment.id}）。实验 agent 先核对已有证据，再和你确认目标。` : "实验 agent 先读论文和代码，把目标问清楚。";
      await this.append(entry, { type: "system", conversationId: initialConversation.id, text: opening });
      this.startTurn(entry, this.conversation(entry), clarifyPrompt(entry.experiment, source?.workspace), [], { trigger: source ? "接续旧实验" : "开始" });
    } else if (staged) {
      await this.saveRepro(entry, false);
      this.refreshChecks(entry);
      await this.append(entry, { type: "system", conversationId: initialConversation.id, text: `开始${stageLabel("target")}。` });
      this.startTurn(entry, this.conversation(entry), stagePrompt("target", { experiment: entry.experiment, record: entry.repro, stages: entry.experiment.stages }));
    } else this.startTurn(entry, this.conversation(entry), firstTurnPrompt(entry.experiment));
    return this.get(projectId, id);
  }


  /**
   * 设计实验：来自一个设想（Idea），最好以一个论文复现实验为基线。
   * 平台复制基线代码、写好设想和基线记录、建本地 Git 仓库并提交基线；第一轮 agent 只出方案，研究者确认后才动手。
   */
  async createDesigned(projectId, input = {}) {
    const ideaId = str(input.ideaId, 40);
    if (!ideaPattern.test(ideaId)) throw new Error("请选择一个设想。");
    if (!this.loadIdea) throw new Error("当前版本没有接入设想数据，不能新建设计实验。");
    const idea = await this.loadIdea(projectId, ideaId);
    const baselineId = str(input.baselineId, 40);
    let baseline = null;
    if (baselineId) {
      baseline = await this.entry(projectId, baselineId);
      if (this.isDesigned(baseline)) throw new Error("基线必须是论文复现实验。");
    }
    const paperIds = [...new Set((Array.isArray(input.paperIds) ? input.paperIds : []).map((value) => str(value, 40)).filter((value) => paperPattern.test(value)))].slice(0, 8);
    if (!baseline && !paperIds.length) throw new Error("没有基线时，请至少关联一篇论文作为依据。");

    const names = await this.experimentNames(projectId);
    const id = `exp_${String(nextNumber(names, /^exp_(\d{3,})$/)).padStart(3, "0")}`;
    const root = join(this.designedBase(projectId), id);
    await mkdir(root);
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    const copy = baseline ? await copyBaseline(baseline.workspace, workspace) : { skipped: [], bytes: 0 };
    await Promise.all([
      mkdir(join(workspace, ".ar", "requests"), { recursive: true }),
      mkdir(join(workspace, ".ar", "environment-requests"), { recursive: true }),
      mkdir(join(workspace, ".ar", "conclusions"), { recursive: true }),
      mkdir(join(workspace, ".ar", "logs"), { recursive: true }),
      mkdir(join(root, "jobs"), { recursive: true }),
    ]);

    // 关联论文：基线论文已经在复制过来的 paper/ 里，其余的放进 papers/<编号>/。
    const papers = [];
    for (const paperId of paperIds) {
      if (baseline && paperId === baseline.experiment.paperId) continue;
      const paper = await this.loadPaper(projectId, paperId);
      const directory = join(workspace, "papers", paper.id);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "paper.md"), paperMarkdown(paper.title, paper.chunks), "utf8");
      if (paper.pdfPath) await copyFile(paper.pdfPath, join(directory, "original.pdf")).catch(() => {});
      papers.push({ id: paper.id, title: paper.title });
    }

    await writeFile(join(workspace, "idea.md"), ideaMarkdown(idea), "utf8");
    if (baseline) {
      const record = await this.record(baseline);
      await writeFile(join(workspace, "BASELINE.md"), `> 基线实验 ${baseline.experiment.id}「${baseline.experiment.title}」的复现记录，只读参考。\n> 基线完整目录（数据、检查点、日志，只读）：${baseline.workspace}\n\n${record || "（基线还没有复现记录。）"}\n`, "utf8");
      await atomicJson(join(workspace, ".ar", "baseline.json"), {
        experimentId: baseline.experiment.id,
        title: baseline.experiment.title,
        paperId: baseline.experiment.paperId,
        paperTitle: baseline.experiment.paperTitle,
        workspace: baseline.workspace,
        copiedAt: now(),
        copiedBytes: copy.bytes,
        notCopied: copy.skipped.slice(0, 200),
      });
    }
    const title = str(input.title, 80) || `${shortTitle(idea.title)} 实验`;
    await writeFile(join(workspace, "AGENTS.md"), designedBrief({ platform: this.platform, hasBaseline: Boolean(baseline) }), "utf8");
    await writeFile(join(workspace, "EXPERIMENT.md"), initialDesignRecord({ title, hypothesis: idea.experiment }), "utf8");
    await writeFile(join(workspace, ".ar", "run.mjs"), await scriptSource("run-helper.mjs"), "utf8");
    await writeFile(join(workspace, ".ar", "conclude.mjs"), await scriptSource("conclude-helper.mjs"), "utf8");
    await Promise.all([this.ensureEnvironmentHelper(workspace), this.ensureQuestionHelper(workspace)]);
    const baselineCommit = await this.git.init(workspace).catch(() => null);

    const createdAt = now();
    const initialConversation = newConversation();
    const experiment = {
      id, projectId, kind: "designed", title,
      ideaId: idea.id, ideaTitle: idea.title,
      baselineId: baseline?.experiment.id ?? null, baselineTitle: baseline?.experiment.title ?? null,
      paperId: baseline?.experiment.paperId ?? papers[0]?.id ?? paperIds[0],
      paperTitle: baseline?.experiment.paperTitle ?? papers[0]?.title ?? "",
      paperIds: [...new Set([...(baseline ? [baseline.experiment.paperId] : []), ...paperIds])],
      goal: str(input.goal, 4000), code: "",
      settings: {
        network: input.settings?.network !== false,
        approveJobs: input.settings?.approveJobs === true,
        continuous: input.settings?.continuous !== false,
        budget: normalizeBudget(input.settings?.budget),
      },
      git: Boolean(baselineCommit), baselineCommit: baselineCommit ?? null, outcome: null,
      conversations: [initialConversation], conversationSchemaVersion: 1, threadId: null, agent: "idle", activity: "", error: null, notices: [], pendingQuestion: null, pendingContinuation: null, turns: 0, autoWakes: 0, autoWakeStalls: 0, createdAt, updatedAt: createdAt,
    };
    await atomicJson(join(root, "experiment.json"), experiment);
    await this.linkIdea?.(projectId, idea.id, id).catch(() => {});
    const entry = await this.entry(projectId, id);
    await this.append(entry, { type: "user", conversationId: initialConversation.id, text: `按设想「${idea.title}」开始设计实验${baseline ? `，基线是 ${baseline.experiment.id}「${baseline.experiment.title}」` : ""}。${experiment.goal ? `\n\n${experiment.goal}` : ""}` });
    if (copy.skipped.length) await this.append(entry, { type: "system", conversationId: initialConversation.id, text: `从基线复制代码时跳过了 ${copy.skipped.length} 个文件（太大或是符号链接），agent 可以从基线目录只读访问它们，清单见 .ar/baseline.json。` });
    if (!baselineCommit) await this.append(entry, { type: "system", conversationId: initialConversation.id, text: "这台机器上找不到 Git，不会记录代码版本，也看不到相对基线的改动。实验仍可正常运行。" });
    this.startTurn(entry, this.conversation(entry), designedFirstTurnPrompt(entry.experiment));
    return this.get(projectId, id);
  }

  /** 设计实验当前代码相对基线的改动。 */
  async diff(projectId, id) {
    const entry = await this.entry(projectId, id);
    if (!this.isDesigned(entry)) throw new Error("只有设计实验记录相对基线的改动。");
    if (!entry.experiment.git) return { available: false, reason: "创建这个实验时机器上没有可用的 Git，没有记录代码版本。" };
    const result = await this.git.diff(entry.workspace);
    return result ? { available: true, ...result } : { available: false, reason: "找不到实验的代码版本库。" };
  }

  /** agent 用 .ar/conclude.mjs 提交的结论：记到实验上，列表和概览都能看到。 */
  async collectConclusions(entry, conversation = this.conversation(entry)) {
    const roots = [join(entry.workspace, ".ar", "conversations", conversation.id, "conclusions")];
    if (conversation.id === this.conversation(entry).id) roots.push(join(entry.workspace, ".ar", "conclusions"));
    for (const directory of roots) {
      const files = (await readdir(directory).catch(() => [])).filter((name) => name.endsWith(".json")).sort();
      for (const file of files) {
        const path = join(directory, file);
        const value = await readJson(path, null).catch(() => null);
        await rm(path, { force: true });
        const summary = str(value?.summary, 1000);
        if (!value || !verdictLabels[value.verdict] || !summary) {
          await this.append(entry, { type: "system", conversationId: conversation.id, text: "忽略了一条格式不对的实验结论。" });
          continue;
        }
        entry.experiment.outcome = { verdict: value.verdict, summary, at: now() };
        await this.append(entry, { type: "system", conversationId: conversation.id, text: `实验结论：${verdictLabels[value.verdict]}。${summary}` });
        await this.saveExperiment(entry);
      }
    }
  }

  // ---------- 对话 ----------

  async createConversation(projectId, id, title = "") {
    const entry = await this.entry(projectId, id);
    return this.serial(entry, async () => {
      const conversations = ensureConversations(entry.experiment);
      const conversation = newConversation(title || `会话 ${conversations.length + 1}`);
      conversations.push(conversation);
      await this.saveExperiment(entry);
      return clone(conversation);
    });
  }

  async renameConversation(projectId, id, conversationId, title) {
    const entry = await this.entry(projectId, id);
    return this.serial(entry, async () => {
      const conversation = this.conversation(entry, conversationId);
      conversation.title = str(title, 80) || conversation.title;
      conversation.updatedAt = now();
      await this.saveExperiment(entry);
      return clone(conversation);
    });
  }

  async send(projectId, id, text, conversationId = null, attachments = []) {
    const message = str(text, 8000) || (attachments.length ? "请查看我附上的资料。" : "");
    if (!message) throw new Error("消息不能为空。");
    const entry = await this.entry(projectId, id);
    return this.serial(entry, async () => {
      const conversation = this.conversation(entry, conversationId);
      const runtime = this.conversationRuntime(entry, conversation);
      if (conversation.pendingQuestion) throw new Error("请先回答弹窗里的问题，再继续对话。");
      // 目标模式的实验 agent 一直在工作：消息排队，这一轮结束后马上交给它。
      if (runtime.turn && this.isGoal(entry) && conversation.id === this.conversation(entry).id) {
        conversation.notices.push({ text: `研究者在你工作时发来消息：\n${message}${localAttachmentPrompt(attachments)}`, wake: true, fromUser: true, images: attachments.filter((file) => file.mediaType).map((file) => file.path) });
        await this.append(entry, { type: "user", conversationId: conversation.id, text: message, queued: true, ...(attachments.length ? { attachments: attachmentMetadata(attachments) } : {}) });
        await this.saveExperiment(entry);
        return clone(entry.experiment);
      }
      if (runtime.turn) throw new Error("当前会话的 agent 正在工作。可以切换到其他会话继续提问。");
      const { experiment } = entry;
      const notices = conversation.notices.splice(0);
      conversation.autoWakes = 0;
      conversation.autoWakeStalls = 0;
      runtime.suppressWake = false;
      runtime.wakeLimitNoted = false;
      await this.append(entry, { type: "user", conversationId: conversation.id, text: message, ...(attachments.length ? { attachments: attachmentMetadata(attachments) } : {}) });
      const prompt = userTurnPrompt({ text: message, notices, newThread: !conversation.threadId && conversation.turns > 0, record: this.recordPrompt(entry) });
      this.startTurn(entry, conversation, prompt + localAttachmentPrompt(attachments), notices, { imagePaths: attachments.filter((file) => file.mediaType).map((file) => file.path), trigger: "你的消息" });
      return clone(experiment);
    });
  }

  async notify(projectId, id, text, wake = false, conversationId = null) {
    const message = str(text, 8000);
    if (!message) return;
    const entry = await this.entry(projectId, id);
    const conversation = ensureConversations(entry.experiment).find((item) => item.id === conversationId) ?? this.conversation(entry);
    await this.serial(entry, async () => {
      conversation.notices.push({ text: message, wake: wake === true });
      await this.append(entry, { type: "system", conversationId: conversation.id, text: message });
      await this.saveExperiment(entry);
    });
    if (wake) this.maybeWake(entry, conversation);
  }

  async stop(projectId, id, conversationId = null) {
    const entry = await this.entry(projectId, id);
    const conversation = this.conversation(entry, conversationId);
    const runtime = this.conversationRuntime(entry, conversation);
    runtime.suppressWake = true;
    conversation.pendingContinuation = null;
    if (this.isGoal(entry) && conversation.id === this.conversation(entry).id && entry.experiment.loop.status === "active") {
      Object.assign(entry.experiment.loop, { status: "paused", reason: "你停止了 agent" });
      await this.saveExperiment(entry);
    }
    if (conversation.pendingQuestion) {
      const { requestId } = conversation.pendingQuestion;
      conversation.pendingQuestion = null;
      conversation.activity = "";
      if (!runtime.turn) conversation.agent = "idle";
      const roots = this.questionRoots(entry, conversation);
      await Promise.all([
        rm(join(roots.requests, `${requestId}.json`), { force: true }),
        rm(join(roots.answers, `${requestId}.json`), { force: true }),
      ]);
      await this.append(entry, { type: "system", conversationId: conversation.id, text: "已取消待回答的问题。" });
      await this.saveExperiment(entry);
    }
    runtime.controller?.abort(new Error("已停止"));
    await runtime.turn?.catch(() => {});
    if (conversation.agent === "working") {
      conversation.agent = conversation.pendingQuestion ? "waiting" : "idle";
      conversation.activity = conversation.pendingQuestion ? "等待你作答" : "";
      await this.saveExperiment(entry);
    }
    return clone(entry.experiment);
  }

  async answerQuestion(projectId, id, conversationId, requestId, rawAnswers) {
    if (rawAnswers === undefined) {
      rawAnswers = requestId;
      requestId = conversationId;
      conversationId = null;
    }
    const entry = await this.entry(projectId, id);
    return this.serial(entry, async () => {
      const conversation = this.conversation(entry, conversationId);
      const runtime = this.conversationRuntime(entry, conversation);
      const question = conversation.pendingQuestion;
      if (!question || question.requestId !== requestId) throw new Error("这个问题已失效，请查看当前实验状态。");
      if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) throw new Error("请为每个问题提供答案。");
      const answers = question.questions.map((item) => {
        const answer = str(rawAnswers[item.id], 2000);
        const matchesOption = item.options.some((option) => option.label === answer);
        if (!answer || (!matchesOption && !item.isOther)) throw new Error(`请回答“${item.header}”。`);
        return { id: item.id, answer };
      });
      const responseText = formatQuestionAnswers(question, answers);
      const roots = this.questionRoots(entry, conversation);
      const legacyRequestExists = roots.legacyRequests && await readJson(join(roots.legacyRequests, `${requestId}.json`), null);
      const answerRoot = legacyRequestExists ? roots.legacyAnswers : roots.answers;
      const requestRoot = legacyRequestExists ? roots.legacyRequests : roots.requests;
      const responsePath = join(answerRoot, `${requestId}.json`);
      const requestPath = join(requestRoot, `${requestId}.json`);
      const activeTurn = Boolean(runtime.turn);

      conversation.pendingQuestion = null;
      conversation.pendingContinuation = responseText;
      conversation.activity = activeTurn ? "正在继续" : "";
      if (!activeTurn) conversation.agent = "idle";
      else {
        conversation.agent = "working";
        conversation.inFlightNotices = [
          ...(conversation.inFlightNotices ?? []),
          { text: responseText, wake: true },
        ];
      }
      await this.append(entry, { type: "user", conversationId: conversation.id, text: responseText });
      await this.saveExperiment(entry);

      if (activeTurn) {
        await atomicJson(responsePath, { requestId, answers });
      } else {
        await Promise.all([rm(requestPath, { force: true }), rm(responsePath, { force: true })]);
        const notice = { text: responseText, wake: true };
        this.startTurn(entry, conversation, userTurnPrompt({
          text: responseText,
          notices: [],
          // A question answered after the previous turn ended resumes an old
          // Codex thread by default. On Windows, an already persisted thread
          // can restore with its old read-only sandbox even when the caller
          // requests workspace-write. Start a fresh writable thread here and
          // recover the context from AGENTS.md/EXPERIMENT.md instead.
          newThread: true,
          record: this.recordPrompt(entry),
        }), [notice], { forceNewThread: true, trigger: "你回答了问题" });
      }
      return clone(entry.experiment);
    });
  }

  startTurn(entry, conversation, prompt, notices = [], { forceNewThread = false, imagePaths = [], trigger = "" } = {}) {
    if (this.stopping || entry.closed) throw new Error("实验服务已停止，请重新打开实验。");
    const { experiment } = entry;
    const runtime = this.conversationRuntime(entry, conversation);
    const controller = new AbortController();
    runtime.controller = controller;
    // 目标模式：实验 agent（主会话）的每一轮都记一笔：因为什么开始、做了什么、结果、接下来。
    const goalTurn = this.isGoal(entry) && conversation.id === this.conversation(entry).id;
    if (goalTurn) {
      experiment.loop.round += 1;
      runtime.turnTrigger = trigger || "你的消息";
      runtime.turnActions = 0;
      runtime.loopOutcome = null;
    }
    const handoff = goalTurn && conversation.handoff === true;
    if (handoff) conversation.handoff = false;
    conversation.agent = "working";
    conversation.activity = "正在思考";
    conversation.error = null;
    conversation.turns = (conversation.turns ?? 0) + 1;
    conversation.inFlightNotices = notices;
    let finalMessage = "";
    // agent 中途说的话：下一步开始时才知道它不是最后一句，这时作为过程消息显示。
    let pendingNote = "";
    const flushNote = async () => {
      if (!pendingNote) return;
      const text = pendingNote;
      pendingNote = "";
      await this.append(entry, { type: "note", conversationId: conversation.id, text });
    };
    let environmentLease;
    let turnPromise;
    const run = async () => {
      await this.saveExperiment(entry);
      try {
        environmentLease = await this.environments?.acquire(experiment.projectId, true);
        await this.ensureRunHelper(entry.workspace);
        await this.ensureEnvironmentHelper(entry.workspace);
        await this.ensureQuestionHelper(entry.workspace);
        if (experiment.kind === "designed") await this.ensureConclusionHelper(entry.workspace);
        if (this.hasRecord(entry)) await this.ensureRecordHelper(entry.workspace);
        await this.environments?.writeWorkspaceInfo(entry.workspace, environmentLease?.environment ?? null);
        await this.serial(entry, () => this.launchPendingJobs(entry));
        const stageContext = conversation.stageId && this.isStaged(entry) ? `${stageTurnContext(conversation.stageId, this.stageItem(entry, conversation.stageId) ?? {})}\n\n`
          : goalTurn ? `${loopContext({ loop: experiment.loop, record: entry.repro, runningJobs: [...entry.jobs.values()].filter((job) => job.status === "running") })}\n\n${handoff ? "（开始新的一部分，平台为你开了新会话以保持上下文精简。先读 AGENTS.md 和 .ar/repro.json 了解进度。）\n\n" : ""}` : "";
        const result = await this.runAgent(`${environmentPrompt(environmentLease?.environment ?? null)}\n\n${executionPolicy(experiment.settings, { platform: this.platform })}\n\n${stageContext}${prompt}`, {
          workingDirectory: entry.workspace,
          imagePaths,
          threadId: forceNewThread ? null : conversation.threadId,
          conversationId: conversation.id,
          shellEnvironment: { AUTORESEARCH_CONVERSATION_ID: conversation.id },
          network: experiment.settings.network,
          env: environmentLease?.env ?? this.env,
          signal: controller.signal,
          onRetry: async ({ attempt, maxAttempts, delayMs, phase }) => {
            controller.signal.throwIfAborted();
            finalMessage = "";
            pendingNote = "";
            if (runtime.live || runtime.liveTimer) this.setLive(entry, runtime, null);
            const waiting = phase === "waiting";
            const reconnecting = phase === "reconnecting";
            const text = reconnecting
              ? `上游连接正在重试（${attempt}/${maxAttempts}），保留当前执行进度。`
              : waiting
              ? `上游限流或连接中断，${Math.ceil(delayMs / 1000)} 秒后自动恢复（${attempt}/${maxAttempts}）；保留原会话和已完成操作。`
              : "正在恢复原会话";
            conversation.activity = conversation.pendingQuestion ? "等待你作答" : text;
            await this.saveExperiment(entry);
            if (waiting || reconnecting) await this.append(entry, { type: "system", conversationId: conversation.id, text });
          },
          onWarning: (text) => this.codexNotice(entry, conversation, runtime, text),
          onThread: async (threadId) => {
            if ((threadId ?? null) === conversation.threadId) return;
            conversation.threadId = threadId ?? null;
            await this.saveExperiment(entry, false);
          },
          onEvent: async (event) => {
            if (event?.type === "item.completed" && event.item?.type === "agent_message") {
              const text = str(event.item.text, 100_000);
              if (text && text !== pendingNote) await flushNote();
              if (text) pendingNote = text;
              finalMessage = text || finalMessage;
              return;
            }
            if (pendingNote && event?.item && event.item.type !== "reasoning" && (event.type === "item.started" || event.type === "item.completed")) await flushNote();
            await this.handleAgentEvent(entry, event, conversation, runtime);
          },
        });
        finalMessage = str(result?.finalResponse, 100_000) || finalMessage;
        if (result?.timing) await this.append(entry, { type: "system", conversationId: conversation.id, text: `本轮耗时：${describeTiming(result.timing)}` });
        conversation.inFlightNotices = [];
        conversation.pendingContinuation = null;
      } catch (error) {
        finalMessage = "";
        conversation.notices.unshift(...(conversation.inFlightNotices ?? []));
        conversation.inFlightNotices = [];
        if (controller.signal.aborted) await this.append(entry, { type: "system", conversationId: conversation.id, text: "已停止 agent 这一轮。" });
        else {
          conversation.error = safeError(error);
          await this.append(entry, { type: "error", conversationId: conversation.id, text: `agent 出错：${conversation.error}` });
        }
      } finally {
        environmentLease?.release();
        environmentLease = null;
        if (runtime.live || runtime.liveTimer) this.setLive(entry, runtime, null);
        runtime.controller = null;
      }
      if (!this.stopping) {
        await this.collectRequests(entry, conversation);
        await this.environments?.collect(experiment.projectId, experiment, entry.workspace);
        if (goalTurn) await this.finishRound(entry, conversation, runtime, finalMessage);
      }
      conversation.agent = conversation.pendingQuestion ? "waiting" : "idle";
      conversation.activity = conversation.pendingQuestion ? "等待你作答" : "";
      await this.saveExperiment(entry, false);
      const responseEvent = finalMessage ? await this.append(entry, { type: "agent", conversationId: conversation.id, text: finalMessage }, { publish: false }) : null;
      const record = await this.record(entry);
      if (runtime.turn === turnPromise) runtime.turn = null;
      this.publish(entry, { experiment: clone(experiment), ...(responseEvent ? { events: [responseEvent] } : {}), record });
      return;
    };
    turnPromise = run().catch(async (error) => {
      conversation.agent = "idle";
      conversation.activity = "";
      conversation.error = safeError(error);
      await this.saveExperiment(entry, false).catch(() => {});
      const errorEvent = await this.append(entry, { type: "error", conversationId: conversation.id, text: `agent 出错：${conversation.error}` }, { publish: false }).catch(() => null);
      const record = await this.record(entry).catch(() => "");
      if (runtime.turn === turnPromise) runtime.turn = null;
      this.publish(entry, { experiment: clone(experiment), ...(errorEvent ? { events: [errorEvent] } : {}), record });
    }).finally(() => {
      if (runtime.turn === turnPromise) runtime.turn = null;
      if (conversation.agent === "working" && !controller.signal.aborted) {
        conversation.agent = conversation.pendingQuestion ? "waiting" : "idle";
        conversation.activity = conversation.pendingQuestion ? "等待你作答" : "";
        void this.saveExperiment(entry).catch(() => {});
        this.publish(entry, { experiment: clone(experiment) });
      }
      if (![...entry.conversations.values()].some((item) => item.turn)) this.stopQuestionPolling(entry);
      queueMicrotask(() => {
        try {
          this.maybeWake(entry, conversation);
          this.maybeContinue(entry, conversation);
        } catch (error) { conversation.error = safeError(error); void this.saveExperiment(entry).catch(() => {}); }
      });
    });
    runtime.turn = turnPromise;
    this.startQuestionPolling(entry);
  }

  relativePath(entry, path) {
    const value = String(path ?? "");
    if (!value) return "";
    const target = isAbsolute(value) ? value : resolve(entry.workspace, value);
    return inside(entry.workspace, target) ? relative(entry.workspace, target).replaceAll("\\", "/") : value;
  }

  /** 把 Codex 的非最终消息事件转成对话记录；最终答复由 startTurn 在整轮完成后统一提交。 */
  /** agent 正在执行的短命令：开始、输出更新时推给界面（最多每 400 毫秒一次），结束时清空。 */
  setLive(entry, runtime, live, conversationId = null) {
    runtime.live = live;
    if (!live) {
      clearTimeout(runtime.liveTimer);
      runtime.liveTimer = null;
      this.publish(entry, { live: null, liveConversationId: conversationId });
      return;
    }
    if (runtime.liveTimer) return;
    const publish = () => {
      runtime.liveTimer = null;
      if (runtime.live) {
        runtime.livePublishedAt = Date.now();
        this.publish(entry, { live: clone(runtime.live), liveConversationId: conversationId });
      }
    };
    const delay = Math.max(0, 400 - (Date.now() - (runtime.livePublishedAt ?? 0)));
    if (delay) {
      runtime.liveTimer = setTimeout(publish, delay);
      runtime.liveTimer.unref?.();
    } else publish();
  }

  async handleAgentEvent(entry, event, conversation = this.conversation(entry), runtime = this.conversationRuntime(entry, conversation)) {
    const item = event?.item;
    if (!item) return false;
    if (item.type === "command_execution" && (event.type === "item.started" || event.type === "item.updated")) {
      this.setLive(entry, runtime, {
        id: str(item.id, 80) || runtime.live?.id || randomUUID(), command: str(item.command, 4000),
        startedAt: runtime.live?.command === str(item.command, 4000) ? runtime.live.startedAt : now(),
        output: tail(item.aggregated_output, 20_000),
      }, conversation.id);
    }
    if (event.type === "item.started") {
      const activity = item.type === "command_execution" ? `正在执行：${tail(item.command, 160)}`
        : item.type === "file_change" ? "正在修改文件"
        : item.type === "web_search" ? "正在搜索网页"
        : item.type === "reasoning" ? "正在思考" : "";
      if (activity && activity !== conversation.activity) {
        conversation.activity = activity;
        if (conversation.id === this.conversation(entry).id) entry.experiment.activity = activity;
        this.publish(entry, { experiment: clone(entry.experiment) });
      }
      return false;
    }
    if (event.type !== "item.completed") return false;
    if (item.type === "agent_message") {
      return true;
    }
    if (["command_execution", "file_change", "web_search", "mcp_tool_call"].includes(item.type)) runtime.turnActions = (runtime.turnActions ?? 0) + 1;
    if (item.type === "command_execution") {
      if (runtime.live) this.setLive(entry, runtime, null, conversation.id);
      await this.append(entry, {
        conversationId: conversation.id,
        type: "command", command: str(item.command, 4000),
        exitCode: Number.isInteger(item.exit_code) ? item.exit_code : null,
        status: str(item.status, 20), output: tail(item.aggregated_output, 3000),
      });
      if (item.exit_code === -1 && /Failed to create unified exec process:[\s\S]*(?:helper_|sandbox|setup refresh)/i.test(item.aggregated_output ?? "")) {
        throw new Error(`Windows 命令执行器初始化失败，命令尚未运行。请检查所用 Codex CLI 与 Windows 沙箱配置后再继续。原始错误：${tail(item.aggregated_output, 1500)}`);
      }
    } else if (item.type === "file_change") {
      const changes = (Array.isArray(item.changes) ? item.changes : []).slice(0, 50)
        .map((change) => ({ path: this.relativePath(entry, change?.path), kind: str(change?.kind, 20) }));
      await this.append(entry, { type: "file", conversationId: conversation.id, changes, status: str(item.status, 20) });
      if (changes.some((change) => change.path === this.recordFile(entry))) this.publish(entry, { record: await this.record(entry) });
    } else if (item.type === "web_search") {
      await this.append(entry, { type: "tool", conversationId: conversation.id, text: `搜索网页：${str(item.query, 300)}` });
    } else if (item.type === "mcp_tool_call") {
      await this.append(entry, { type: "tool", conversationId: conversation.id, text: `调用工具：${str(item.server, 60)}.${str(item.tool, 80)}` });
    } else if (item.type === "error") {
      if (isCodexNotice(item.message)) await this.codexNotice(entry, conversation, runtime, item.message);
      else await this.append(entry, { type: "error", conversationId: conversation.id, text: str(item.message, 2000) });
    }
    return false;
  }

  async codexNotice(entry, conversation, runtime, message) {
    const text = str(message, 600);
    runtime.codexNotices ??= new Set();
    if (!text || runtime.codexNotices.has(text)) return;
    runtime.codexNotices.add(text);
    await this.append(entry, { type: "system", conversationId: conversation.id, text: `Codex 提示（不影响运行）：${text}` });
  }

  maybeWake(entry, conversation = this.conversation(entry)) {
    const runtime = this.conversationRuntime(entry, conversation);
    if (runtime.turn || conversation.pendingQuestion || this.stopping || entry.closed || runtime.suppressWake) return;
    // 目标模式里暂停、卡住或已完成时，结果留到研究者下一条消息再交给 agent。
    const fromUser = conversation.notices.some((notice) => notice.wake && notice.fromUser);
    const goal = this.isGoal(entry) && conversation.id === this.conversation(entry).id ? entry.experiment.loop : null;
    if (!fromUser && goal && ["paused", "blocked", "complete"].includes(goal.status)) return;
    if (goal?.status === "active" && !this.canContinueGoal(entry, conversation, { fromUser })) return;
    // 研究者排队的消息不算自动接续，重置计数。
    if (fromUser) {
      conversation.autoWakes = 0;
      conversation.autoWakeStalls = 0;
      runtime.wakeLimitNoted = false;
    }
    if ([...entry.jobs.values()].some((job) => job.status === "running" && job.monitorState && job.conversationId === conversation.id)) return;
    const { experiment } = entry;
    if (!conversation.notices.some((notice) => notice.wake)) return;
    const continuous = experiment.settings.continuous === true;
    const progress = conversation.notices.some((notice) => notice.wake && notice.progress === true);
    const wakeCount = continuous ? (progress ? 0 : conversation.autoWakeStalls ?? 0) : conversation.autoWakes ?? 0;
    if (goal?.status !== "active" && wakeCount >= this.autoWakeLimit) {
      if (!runtime.wakeLimitNoted) {
        runtime.wakeLimitNoted = true;
        const text = continuous
          ? `已经连续 ${this.autoWakeLimit} 次接续没有成功的后台任务结果，先暂停以避免重复失败。查看日志后发一条消息让它继续。`
          : `已经连续自动唤醒 agent ${this.autoWakeLimit} 次，先停在这里。发一条消息让它继续。`;
        void this.append(entry, { type: "system", conversationId: conversation.id, text }).catch(() => {});
      }
      return;
    }
    conversation.autoWakes = (conversation.autoWakes ?? 0) + 1;
    conversation.autoWakeStalls = progress ? 0 : (conversation.autoWakeStalls ?? 0) + 1;
    runtime.wakeLimitNoted = false;
    // 成功结果只重置一次失败计数，不能因 agent 报错后重复投递而无限重置。
    const notices = conversation.notices.splice(0).map((notice) => ({ ...notice, progress: false }));
    void this.append(entry, { type: "system", conversationId: conversation.id, text: "已把结果交给 agent，它会接着做。" }).catch(() => {});
    const trigger = notices.some((notice) => notice.fromUser) ? "你的消息" : notices.some((notice) => /后台任务|手动运行的命令/.test(notice.text ?? "")) ? "任务结束" : "平台通知";
    const imagePaths = notices.flatMap((notice) => Array.isArray(notice.images) ? notice.images : []);
    this.startTurn(entry, conversation, wakePrompt({ notices, newThread: !conversation.threadId && conversation.turns > 0, record: this.recordPrompt(entry) }), notices, { trigger, imagePaths });
  }

  // ---------- 目标循环 ----------

  /** 实验 agent 一轮结束：记下这一轮，处理目标、完成申请和卡住的情况。 */
  async finishRound(entry, conversation, runtime, finalMessage) {
    const loop = entry.experiment.loop;
    const outcome = runtime.loopOutcome ?? {};
    runtime.loopOutcome = null;
    const firstLine = str(String(finalMessage ?? "").split(/\r?\n/).map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean) ?? "", 160);
    const did = outcome.round?.did || firstLine || (conversation.error ? `出错：${str(conversation.error, 120)}` : "没有留下说明");
    const actions = runtime.turnActions ?? 0;
    pushRound(loop, { n: loop.round, at: now(), trigger: runtime.turnTrigger ?? "", did, result: outcome.round?.result ?? "", next: outcome.round?.next ?? "", focus: loop.focus, actions });
    if (actions > 0) loop.noProgress = 0;
    else if (loop.status === "active") loop.noProgress += 1;
    if (outcome.drafted) await this.append(entry, { type: "system", conversationId: conversation.id, text: "实验 agent 写好了目标，等你确认后开始执行。" });
    // 换到新的一部分时开新会话：上一部分的结论已经在记录里，避免一个会话越拉越长、频繁压缩。
    if (outcome.focusChanged && conversation.turns > 1) {
      conversation.threadId = null;
      conversation.handoff = true;
    }
    if (outcome.blocked && ["active", "clarifying"].includes(loop.status)) {
      Object.assign(loop, { status: "blocked", reason: `${outcome.blocked.reason}${outcome.blocked.need ? `。需要：${outcome.blocked.need}` : ""}` });
      await this.append(entry, { type: "system", conversationId: conversation.id, text: `实验 agent 卡住了：${loop.reason}` });
    }
    if (outcome.complete && !conversation.error) {
      if (loop.status !== "active") await this.append(entry, { type: "system", conversationId: conversation.id, text: "目标还没有确认，不能申请完成。" });
      else {
        const audit = auditGoal(entry.repro);
        loop.completion = { summary: outcome.complete, at: now(), ok: audit.ok, missing: audit.missing };
        if (audit.ok) {
          Object.assign(loop, { status: "complete", completedAt: now(), reason: "" });
          await this.append(entry, { type: "system", conversationId: conversation.id, text: `目标核对通过，实验完成。${outcome.complete}` });
        } else {
          await this.append(entry, { type: "system", conversationId: conversation.id, text: `实验 agent 申请完成，平台核对没通过：还差 ${audit.missing.join("；")}。会接着做。` });
        }
      }
    }
    if (outcome.focusChanged || outcome.recordChanged) await this.saveRepro(entry, false);
    await this.saveExperiment(entry, false);
  }

  canContinueGoal(entry, conversation, { fromUser = false } = {}) {
    const loop = entry.experiment.loop;
    const stop = (status, reason) => {
      Object.assign(loop, { status, reason });
      const text = status === "paused" ? `已暂停自动执行：${reason}。` : `自动执行停下了：${reason}。处理后点“继续”。`;
      void this.append(entry, { type: "system", conversationId: conversation.id, text }).catch(() => {});
      void this.saveExperiment(entry).catch(() => {});
      return false;
    };
    const budget = this.budgetExceeded(entry);
    if (budget) return stop("paused", `预算用完（${budget}）`);
    if (conversation.error) return stop("blocked", `上一轮出错：${str(conversation.error, 300)}`);
    if (loop.failedJobs >= this.autoWakeLimit) return stop("blocked", `连续 ${this.autoWakeLimit} 次后台任务失败`);
    if (loop.noProgress >= 2) return stop("blocked", "连续 2 轮没有任何进展（没有新结果、改动或后台任务）");
    return fromUser || ![...entry.jobs.values()].some((job) => job.conversationId === conversation.id && (job.status === "running" || job.status === "pending"));
  }

  /** 目标还没达成、实验 agent 空闲、没有在等任务或研究者时，自动开始下一轮。 */
  maybeContinue(entry, conversation = this.conversation(entry), { trigger = "继续", reason = "" } = {}) {
    if (!this.isGoal(entry) || conversation.id !== this.conversation(entry).id) return;
    const loop = entry.experiment.loop;
    const runtime = this.conversationRuntime(entry, conversation);
    if (loop.status !== "active" || runtime.turn || conversation.pendingQuestion || runtime.suppressWake || this.stopping || entry.closed) return;
    // 有结果要交给 agent 时由 maybeWake 处理；有任务在跑或等确认时，等它们。
    if (conversation.notices.some((notice) => notice.wake)) return;
    if (!this.canContinueGoal(entry, conversation)) return;
    const audit = auditGoal(entry.repro);
    const rejected = loop.completion && !loop.completion.ok && !loop.completion.reported;
    if (rejected) loop.completion.reported = true;
    const why = reason || (rejected ? `你上次申请完成，平台核对没通过：还差 ${loop.completion.missing.join("；")}。` : "");
    this.startTurn(entry, conversation, continuationPrompt({ reason: why, audit }), conversation.notices.splice(0), { trigger });
  }

  /** 研究者对目标循环的操作：confirm 确认目标；edit 修改目标；pause 暂停；resume 继续。 */
  async loopAction(projectId, id, action, input = {}) {
    const entry = await this.entry(projectId, id);
    if (!this.isGoal(entry)) throw new Error("这个实验不是目标模式。");
    return this.serial(entry, async () => {
      const loop = entry.experiment.loop;
      const conversation = this.conversation(entry);
      const runtime = this.conversationRuntime(entry, conversation);
      if (action === "edit") {
        const objective = str(input?.objective, 1500);
        const doneWhen = str(input?.doneWhen, 1500);
        const askWhen = str(input?.askWhen, 1000);
        if (!objective || !doneWhen) throw new Error("目标和“算完成”都要写。");
        Object.assign(loop, { objective, doneWhen, askWhen });
        if (loop.status === "clarifying") loop.draftedAt ??= now();
        if (loop.status === "complete") Object.assign(loop, { status: "paused", reason: "你修改了目标", completedAt: null, completion: null });
        conversation.notices.push({ text: `研究者修改了目标。目标：${objective}；算完成：${doneWhen}${askWhen ? `；先问研究者：${askWhen}` : ""}。以新的目标为准。`, wake: false });
        await this.append(entry, { type: "user", conversationId: conversation.id, text: `修改了目标：${objective}\n算完成：${doneWhen}${askWhen ? `\n先问我：${askWhen}` : ""}` });
      } else if (action === "confirm") {
        if (loop.status !== "clarifying") throw new Error("目标已经确认过了。");
        if (!loop.objective || !loop.doneWhen) throw new Error("还没有写好的目标。可以等实验 agent 起草，也可以点“修改”自己填写。");
        Object.assign(loop, { status: "active", confirmedAt: now(), reason: "", noProgress: 0 });
        runtime.suppressWake = false;
        await this.append(entry, { type: "user", conversationId: conversation.id, text: "确认目标，开始执行。" });
        await this.saveExperiment(entry);
        if (!runtime.turn) this.maybeContinue(entry, conversation, { trigger: "你确认了目标", reason: "研究者确认了目标，开始执行。" });
        return clone(entry.experiment);
      } else if (action === "pause") {
        if (!["active", "blocked"].includes(loop.status)) throw new Error("现在没有在自动执行。");
        Object.assign(loop, { status: "paused", reason: "你暂停了自动执行" });
        await this.append(entry, { type: "system", conversationId: conversation.id, text: "已暂停自动执行。正在进行的这一轮和后台任务会做完，之后不会开始新的一轮。" });
      } else if (action === "resume") {
        if (!["paused", "blocked"].includes(loop.status)) throw new Error("现在不需要继续。");
        Object.assign(loop, { status: "active", reason: "", noProgress: 0, failedJobs: 0 });
        conversation.error = null;
        conversation.autoWakes = 0;
        conversation.autoWakeStalls = 0;
        runtime.suppressWake = false;
        runtime.wakeLimitNoted = false;
        await this.append(entry, { type: "user", conversationId: conversation.id, text: "继续自动执行。" });
        await this.saveExperiment(entry);
        this.maybeWake(entry, conversation);
        this.maybeContinue(entry, conversation, { trigger: "你点了继续", reason: "研究者让你继续。" });
        return clone(entry.experiment);
      } else throw new Error("不支持的操作。");
      await this.saveExperiment(entry);
      return clone(entry.experiment);
    });
  }

  // ---------- 分阶段复现 ----------

  isStaged(entry) { return Boolean(entry.experiment.stages) && !this.isDesigned(entry); }

  stageItem(entry, stageId) { return entry.experiment.stages?.items.find((item) => item.id === stageId) ?? null; }

  currentStageInfo(entry) {
    const items = entry.experiment.stages?.items ?? [];
    const current = items.find((item) => item.status === "review") ?? items.find((item) => item.status === "active") ?? items.find((item) => item.status === "pending");
    if (!current) return { id: null, index: items.length, title: "全部完成", status: "done" };
    const stage = stageById.get(current.id);
    return { id: current.id, index: stage.index, title: stage.title, status: current.status };
  }

  stageConversation(entry, stageId) {
    const item = this.stageItem(entry, stageId);
    return item?.conversationId ? ensureConversations(entry.experiment).find((conversation) => conversation.id === item.conversationId) ?? null : null;
  }

  /** 训练阶段在计划确认前，agent 提交的后台任务一律等研究者确认。 */
  holdsJobs(entry, conversation) {
    if (!this.isStaged(entry) || conversation.stageId !== "train") return false;
    return !this.stageItem(entry, "train")?.planApprovedAt;
  }

  refreshChecks(entry) {
    for (const item of entry.experiment.stages?.items ?? []) item.checks = stageChecks(item.id, entry.repro, item);
  }

  /** 保存复现记录：实验目录里的 repro.json 是唯一来源，工作目录里的 .ar/repro.json 和 REPRO.md 由它生成。 */
  async saveRepro(entry, publish = true) {
    const snapshot = clone(entry.repro);
    const markdown = renderReproMarkdown(entry.experiment, snapshot, this.isGoal(entry) ? goalStageView(snapshot, entry.experiment.loop) : entry.experiment.stages);
    const write = entry.writes.then(async () => {
      await atomicJson(join(entry.root, "repro.json"), snapshot);
      await atomicJson(join(entry.workspace, ".ar", "repro.json"), snapshot);
      await writeFile(join(entry.workspace, "REPRO.md"), markdown, "utf8");
    });
    entry.writes = write.catch(() => {});
    await write;
    if (publish) this.publish(entry, { repro: snapshot, record: markdown, experiment: clone(entry.experiment) });
  }

  /** 读取 agent 本轮用 .ar/record.mjs 提交的登记；返回本轮最后一条阶段请求。 */
  async collectRecordRequests(entry, conversation) {
    const roots = [join(entry.workspace, ".ar", "conversations", conversation.id, "record")];
    if (conversation.id === this.conversation(entry).id) roots.push(join(entry.workspace, ".ar", "record-requests"));
    const problems = [];
    let stageRequest = null;
    let changed = false;
    const goal = this.isGoal(entry);
    const runtime = this.conversationRuntime(entry, conversation);
    for (const directory of roots) {
      const files = (await readdir(directory).catch(() => [])).filter((name) => name.endsWith(".json")).sort();
      for (const file of files) {
        const path = join(directory, file);
        const request = await readJson(path, null).catch(() => null);
        await rm(path, { force: true });
        if (loopCommands.has(request?.command)) {
          if (!goal) { problems.push(`${request.command} 只在目标模式的实验里可用。`); continue; }
          const loopOutcome = applyLoopRequest(entry.experiment.loop, entry.repro, request);
          if (loopOutcome.message) { problems.push(loopOutcome.message); continue; }
          runtime.loopOutcome = { ...(runtime.loopOutcome ?? {}), ...loopOutcome, focusChanged: Boolean(runtime.loopOutcome?.focusChanged || loopOutcome.focusChanged) };
          if (loopOutcome.recordChanged) changed = true;
          if (loopOutcome.recordChanged || loopOutcome.focusChanged || loopOutcome.drafted) runtime.turnActions = (runtime.turnActions ?? 0) + 1;
          continue;
        }
        if (goal && request?.command === "stage") { problems.push("目标模式没有阶段关卡：用 focus、summary 归档，目标达成时用 complete。"); continue; }
        const outcome = applyRecordRequest(entry.repro, request, { stageId: conversation.stageId ?? (goal ? entry.experiment.loop.focus : null) });
        if (outcome.message) { problems.push(outcome.message); continue; }
        if (outcome.stage) { stageRequest = outcome.stage; continue; }
        changed = true;
        runtime.turnActions = (runtime.turnActions ?? 0) + 1;
        if (outcome.result) {
          const check = await verifyResult(outcome.result, { workspace: entry.workspace, job: entry.jobs.get(outcome.result.job) });
          Object.assign(outcome.result, check);
          if (!check.verified) problems.push(`结果 ${outcome.result.id}（${outcome.result.target} = ${outcome.result.valueText}）没有通过核对：${check.problems.join("；")}。`);
        }
      }
    }
    if (changed) {
      this.refreshChecks(entry);
      await this.saveRepro(entry);
      await this.saveExperiment(entry, false);
    }
    if (problems.length) {
      conversation.notices.push({ text: `复现记录有 ${problems.length} 条登记没有生效：\n${problems.map((item) => `- ${item}`).join("\n")}\n请修正后重新登记。`, wake: true });
      await this.append(entry, { type: "system", conversationId: conversation.id, text: `复现记录有 ${problems.length} 条登记没有生效：${problems.join(" ")}` });
      await this.saveExperiment(entry);
    }
    return stageRequest;
  }

  async stageNotice(entry, conversation, text, wake = true) {
    conversation.notices.push({ text, wake });
    await this.append(entry, { type: "system", conversationId: conversation.id, text });
    await this.saveExperiment(entry);
  }

  async handleStageRequest(entry, conversation, request) {
    const stageId = conversation.stageId;
    const item = stageId ? this.stageItem(entry, stageId) : null;
    if (!item) return this.stageNotice(entry, conversation, "这个会话不属于任何复现阶段，阶段进度没有记录。");
    const stage = stageById.get(stageId);
    if (item.status !== "active") return this.stageNotice(entry, conversation, `${stageLabel(stageId)}现在的状态不能提交进度（${item.status === "review" ? "正在等研究者确认" : item.status}）。`, false);
    const record = entry.repro;
    record.stages[stageId] ??= {};
    if (request.action === "skip") {
      if (!stage.agentSkippable) return this.stageNotice(entry, conversation, `${stageLabel(stageId)}不能由你跳过。如果确实做不了，说明原因，由研究者决定是否跳过。`);
      record.stages[stageId].skipReason = request.reason;
      Object.assign(item, { status: "skipped", reason: request.reason, finishedAt: now() });
      await this.saveRepro(entry);
      await this.append(entry, { type: "system", conversationId: conversation.id, text: `agent 跳过了${stageLabel(stageId)}：${request.reason}` });
      await this.saveExperiment(entry);
      setImmediate(() => void this.startNextStage(entry).catch((error) => this.stageError(entry, error)));
      return;
    }
    if (request.action === "plan") {
      if (stage.gate !== "plan") return this.stageNotice(entry, conversation, `${stageLabel(stageId)}不需要提交计划，完成后用 stage done。`);
      record.plan = { summary: request.summary, at: now() };
      Object.assign(item, { status: "review", planApprovedAt: null });
      this.refreshChecks(entry);
      await this.saveRepro(entry);
      await this.append(entry, { type: "system", conversationId: conversation.id, text: "agent 提交了训练计划，等你确认后再跑完整训练。" });
      await this.saveExperiment(entry);
      return;
    }
    record.stages[stageId].summary = request.summary;
    record.stages[stageId].at = now();
    if (stage.requiresCheck) {
      if (!request.check) {
        this.refreshChecks(entry);
        await this.saveRepro(entry);
        return this.stageNotice(entry, conversation, `${stageLabel(stageId)}完成时要带上 --check "检查命令"，平台运行成功后才算完成。`);
      }
      this.refreshChecks(entry);
      await this.saveRepro(entry);
      const job = await this.serial(entry, () => this.createJob(entry, { name: `check-${stageId}`, command: request.check, cwd: ".", note: `${stage.title}的完成检查`, requestedAt: now() }, { conversation }));
      item.check = { jobId: job.id, command: request.check, status: job.status === "failed" ? "failed" : "running" };
      this.refreshChecks(entry);
      await this.saveExperiment(entry);
      if (item.check.status === "failed") await this.stageNotice(entry, conversation, `${stageLabel(stageId)}的检查命令没能启动，请修正后重新提交 stage done。`);
      return;
    }
    await this.evaluateStage(entry, stageId, { notify: true });
  }

  /** 检查任务结束：记下结果，返回它所属的阶段。 */
  markStageCheck(entry, job, status) {
    if (!this.isStaged(entry)) return null;
    const item = entry.experiment.stages.items.find((stage) => stage.check?.jobId === job.id);
    if (!item) return null;
    item.check.status = status;
    this.refreshChecks(entry);
    return item;
  }

  /** agent 提交完成（或检查任务通过）后核对完成条件，满足就推进或等研究者确认。 */
  async hasReproduceScript(entry) {
    const exists = async (name) => (await stat(join(entry.workspace, name)).catch(() => null))?.isFile() ?? false;
    return await exists("reproduce.sh") || await exists("reproduce.ps1");
  }

  async evaluateStage(entry, stageId, { notify = false } = {}) {
    const item = this.stageItem(entry, stageId);
    if (!item || item.status !== "active") return false;
    const stage = stageById.get(stageId);
    if (stageId === "report") item.reproduceScript = await this.hasReproduceScript(entry);
    this.refreshChecks(entry);
    const missing = item.checks.filter((check) => !check.ok).map((check) => check.label);
    const conversation = this.stageConversation(entry, stageId) ?? this.conversation(entry);
    if (missing.length) {
      await this.saveRepro(entry);
      if (notify) await this.stageNotice(entry, conversation, `${stageLabel(stageId)}还不能完成，缺少：${missing.join("；")}。补齐后重新运行 node .ar/record.mjs stage done。`);
      return false;
    }
    if (stage.gate === "confirm") {
      item.status = "review";
      await this.saveRepro(entry);
      await this.append(entry, { type: "system", conversationId: conversation.id, text: `${stageLabel(stageId)}已满足完成条件，等你确认。` });
      await this.saveExperiment(entry);
      return true;
    }
    await this.completeStage(entry, stageId);
    return true;
  }

  async completeStage(entry, stageId) {
    const item = this.stageItem(entry, stageId);
    Object.assign(item, { status: "done", finishedAt: now() });
    this.refreshChecks(entry);
    await this.saveRepro(entry);
    const conversation = this.stageConversation(entry, stageId) ?? this.conversation(entry);
    await this.append(entry, { type: "system", conversationId: conversation.id, text: `${stageLabel(stageId)}完成。` });
    await this.saveExperiment(entry);
    await this.startNextStage(entry);
  }

  async startNextStage(entry, { announce = true } = {}) {
    if (this.stopping || entry.closed) return;
    const items = entry.experiment.stages.items;
    if (items.some((item) => item.status === "active" || item.status === "review")) return;
    const next = items.find((item) => item.status === "pending");
    if (!next) {
      if (!announce) return;
      await this.append(entry, { type: "system", conversationId: this.conversation(entry).id, text: "所有复现阶段都已结束。" });
      return;
    }
    await this.startStage(entry, next.id);
  }

  async startStage(entry, stageId, feedback = "") {
    const item = this.stageItem(entry, stageId);
    const stage = stageById.get(stageId);
    let conversation = this.stageConversation(entry, stageId);
    if (!conversation) {
      conversation = Object.assign(newConversation(`${stage.index} ${stage.title}`), { stageId });
      ensureConversations(entry.experiment).push(conversation);
      item.conversationId = conversation.id;
    }
    if (this.conversationRuntime(entry, conversation).turn) throw new Error(`${stageLabel(stageId)}的 agent 还在工作，请先停止。`);
    Object.assign(item, { status: "active", startedAt: item.startedAt ?? now(), finishedAt: null, check: null });
    if (entry.repro.stages[stageId]) entry.repro.stages[stageId].summary = "";
    this.refreshChecks(entry);
    await this.saveRepro(entry, false);
    await this.saveExperiment(entry);
    await this.append(entry, { type: "system", conversationId: conversation.id, text: `开始${stageLabel(stageId)}。` });
    const fresh = !conversation.turns;
    this.startTurn(entry, conversation, fresh || !feedback
      ? stagePrompt(stageId, { experiment: entry.experiment, record: entry.repro, stages: entry.experiment.stages, feedback })
      : userTurnPrompt({ text: `${stageLabel(stageId)}重新打开。研究者的意见：\n${feedback}`, notices: conversation.notices.splice(0), newThread: !conversation.threadId && conversation.turns > 0 }));
  }

  async stageError(entry, error) {
    await this.append(entry, { type: "error", conversationId: this.conversation(entry).id, text: `推进复现阶段出错：${safeError(error)}` }).catch(() => {});
  }

  /**
   * 研究者对阶段的操作：
   * confirm 确认（定目标、训练计划、比对归档）；revise 退回修改（带意见）；reopen 重新打开已结束的阶段；
   * skip 跳过（带原因）；start 手动开始下一个未开始的阶段；note 添加备注。
   */
  async stageAction(projectId, id, stageId, action, rawText = "") {
    const entry = await this.entry(projectId, id);
    if (!this.isStaged(entry)) throw new Error("这个实验没有分阶段。");
    const stage = stageById.get(stageId);
    const item = stage ? this.stageItem(entry, stageId) : null;
    if (!item) throw new Error("阶段不存在。");
    const text = str(rawText, 3000);
    return this.serial(entry, async () => {
      const conversation = this.stageConversation(entry, stageId);
      const runtime = conversation ? this.conversationRuntime(entry, conversation) : null;
      const record = entry.repro;
      record.stages[stageId] ??= {};
      if (action === "note") {
        if (!text) throw new Error("备注不能为空。");
        record.stages[stageId].notes = [...(record.stages[stageId].notes ?? []), { text, at: now() }];
        if (conversation) conversation.notices.push({ text: `研究者在${stageLabel(stageId)}添加了备注：${text}`, wake: false });
        await this.saveRepro(entry);
        await this.saveExperiment(entry);
      } else if (action === "confirm") {
        if (item.status !== "review") throw new Error("这个阶段没有在等你确认。");
        if (stageId === "report") {
          if (runtime?.turn) throw new Error("归档 agent 还在工作，请等这一轮结束。");
          const unfinished = [...entry.jobs.values()].filter((job) => job.status === "pending" || job.status === "running");
          if (unfinished.length) throw new Error(`验收前请处理未结束的后台任务：${unfinished.map((job) => job.id).join("、")}。`);
          item.reproduceScript = await this.hasReproduceScript(entry);
          const missing = stageChecks(stageId, record, item).filter((check) => !check.ok).map((check) => check.label);
          if (missing.length) throw new Error(`验收条件尚未满足：${missing.join("；")}。`);
          for (const target of record.targets) {
            const result = record.results.findLast((candidate) => candidate.target === target.id && candidate.verified);
            if (!result) continue;
            const check = await verifyResult(result, { workspace: entry.workspace, job: entry.jobs.get(result.job) });
            if (!check.verified) throw new Error(`${target.id} 的验收证据需要重新核对：${check.problems.join("；")}。`);
          }
        }
        if (stage.gate === "plan" && !item.planApprovedAt) {
          Object.assign(item, { status: "active", planApprovedAt: now() });
          this.refreshChecks(entry);
          await this.saveRepro(entry);
          await this.append(entry, { type: "user", conversationId: conversation.id, text: `确认训练计划。${text}`.trim() });
          await this.saveExperiment(entry);
          if (runtime?.turn) conversation.notices.push({ text: `研究者确认了训练计划。${text}`, wake: true });
          else this.startTurn(entry, conversation, userTurnPrompt({ text: `研究者确认了训练计划，可以提交完整训练。${text ? `\n补充意见：${text}` : ""}`, notices: conversation.notices.splice(0), newThread: !conversation.threadId && conversation.turns > 0 }));
        } else {
          if (text) record.stages[stageId].notes = [...(record.stages[stageId].notes ?? []), { text, at: now() }];
          await this.append(entry, { type: "user", conversationId: conversation.id, text: `确认${stageLabel(stageId)}完成。${text}`.trim() });
          await this.completeStage(entry, stageId);
        }
      } else if (action === "revise") {
        if (item.status !== "review") throw new Error("这个阶段没有在等你确认。");
        if (!text) throw new Error("请写下要修改的地方。");
        if (runtime?.turn) throw new Error("这个阶段的 agent 正在工作，请稍后。");
        Object.assign(item, { status: "active" });
        if (stage.gate === "plan" && !item.planApprovedAt) record.plan = null;
        this.refreshChecks(entry);
        await this.saveRepro(entry);
        await this.append(entry, { type: "user", conversationId: conversation.id, text });
        await this.saveExperiment(entry);
        this.startTurn(entry, conversation, userTurnPrompt({ text: `研究者要求修改${stage.gate === "plan" && !item.planApprovedAt ? "训练计划" : "这个阶段的结果"}：\n${text}\n改好后重新提交。`, notices: conversation.notices.splice(0), newThread: !conversation.threadId && conversation.turns > 0 }));
      } else if (action === "reopen") {
        if (!["done", "skipped", "review"].includes(item.status)) throw new Error("只能重新打开已结束或等待确认的阶段。");
        if (!text) throw new Error("请写下为什么要重新做这个阶段。");
        const index = entry.experiment.stages.items.indexOf(item);
        for (const later of entry.experiment.stages.items.slice(index + 1)) {
          const laterConversation = this.stageConversation(entry, later.id);
          if (laterConversation && this.conversationRuntime(entry, laterConversation).turn) throw new Error(`${stageLabel(later.id)}的 agent 正在工作，请先停止。`);
        }
        for (const later of entry.experiment.stages.items.slice(index + 1)) {
          if (later.status !== "pending") Object.assign(later, { status: "pending", finishedAt: null, check: null });
        }
        if (stage.gate === "plan") { item.planApprovedAt = null; record.plan = null; }
        await this.append(entry, { type: "user", conversationId: conversation?.id, text: `重新打开${stageLabel(stageId)}：${text}` });
        await this.startStage(entry, stageId, text);
      } else if (action === "skip") {
        if (stageId === "target" || stageId === "report") throw new Error("定目标和比对归档不能跳过。");
        if (!["pending", "active", "review"].includes(item.status)) throw new Error("这个阶段已经结束。");
        if (!text) throw new Error("请写下跳过的原因。");
        if (runtime?.turn) throw new Error("这个阶段的 agent 正在工作，请先停止。");
        record.stages[stageId].skipReason = text;
        Object.assign(item, { status: "skipped", reason: text, finishedAt: now() });
        this.refreshChecks(entry);
        await this.saveRepro(entry);
        await this.append(entry, { type: "system", conversationId: conversation?.id ?? this.conversation(entry).id, text: `已跳过${stageLabel(stageId)}：${text}` });
        await this.saveExperiment(entry);
        await this.startNextStage(entry);
      } else if (action === "start") {
        if (item.status !== "pending") throw new Error("这个阶段已经开始过。");
        const index = entry.experiment.stages.items.indexOf(item);
        if (entry.experiment.stages.items.slice(0, index).some((earlier) => !["done", "skipped"].includes(earlier.status))) throw new Error("前面的阶段还没有结束。");
        await this.startStage(entry, stageId);
      } else throw new Error("不支持的阶段操作。");
      return clone(entry.experiment);
    });
  }

  // ---------- 设置与记录 ----------

  async updateSettings(projectId, id, settings = {}) {
    const entry = await this.entry(projectId, id);
    return this.serial(entry, async () => {
      const current = entry.experiment.settings;
      const previouslyApproved = current.approveJobs;
      if (typeof settings.network === "boolean") current.network = settings.network;
      if (typeof settings.approveJobs === "boolean") current.approveJobs = settings.approveJobs;
      if (typeof settings.continuous === "boolean") {
        current.continuous = settings.continuous;
        for (const runtime of entry.conversations.values()) runtime.wakeLimitNoted = false;
      }
      if (settings.budget && typeof settings.budget === "object") current.budget = normalizeBudget(settings.budget);
      const budget = current.budget && (current.budget.maxJobs || current.budget.maxHours)
        ? `；预算：${[current.budget.maxJobs ? `${current.budget.maxJobs} 个后台任务` : "", current.budget.maxHours ? `${current.budget.maxHours} 小时` : ""].filter(Boolean).join("、")}`
        : "";
      const text = `允许联网：${current.network ? "开" : "关"}；后台任务自动运行：${current.approveJobs ? "关" : "开"}；持续接续：${current.continuous === true ? "开" : "关"}${budget}`;
      for (const conversation of ensureConversations(entry.experiment)) conversation.notices.push({ text: `研究者修改了设置。${text}。`, wake: false });
      await this.append(entry, { type: "system", conversationId: this.conversation(entry).id, text: `设置已更新。${text}。联网设置从 agent 的下一轮开始生效。` });
      await this.saveExperiment(entry);
      if ((previouslyApproved || settings.budget) && current.approveJobs === false) await this.launchPendingJobs(entry);
      for (const conversation of ensureConversations(entry.experiment)) this.maybeWake(entry, conversation);
      return clone(entry.experiment);
    });
  }

  async saveRecord(projectId, id, text) {
    const entry = await this.entry(projectId, id);
    if (this.hasRecord(entry)) throw new Error("复现记录由平台生成，请在对话里告诉实验 agent 要改什么。");
    const value = typeof text === "string" ? text.slice(0, 200_000) : "";
    const file = this.recordFile(entry);
    await writeFile(join(entry.workspace, file), value, "utf8");
    for (const conversation of ensureConversations(entry.experiment)) conversation.notices.push({ text: `研究者手动修改了 ${file}，请以文件里的最新内容为准。`, wake: false });
    await this.saveExperiment(entry);
    this.publish(entry, { record: value });
    return value;
  }

  // ---------- 后台任务 ----------

  async validateRequest(entry, request) {
    if (!request || typeof request !== "object") return "请求格式无效";
    if (typeof request.name !== "string" || !jobNamePattern.test(request.name)) return "任务名字无效";
    if (typeof request.command !== "string" || !request.command.trim() || request.command.length > 8000) return "命令为空或太长";
    const cwd = typeof request.cwd === "string" && request.cwd.trim() ? request.cwd.trim() : ".";
    if (isAbsolute(cwd) || /^[a-z]:/i.test(cwd) || !inside(entry.workspace, resolve(entry.workspace, cwd))) return "工作目录不在实验目录内";
    try {
      const target = await this.resolvePath(entry.projectId, entry.experiment.id, cwd);
      if (!(await stat(target)).isDirectory()) return "工作目录不是文件夹";
    } catch { return "工作目录不存在或不在实验目录内"; }
    return "";
  }

  async collectRequests(entry, conversation = this.conversation(entry)) {
    await this.collectConclusions(entry, conversation);
    let stageRequest = null;
    if (this.hasRecord(entry)) stageRequest = await this.collectRecordRequests(entry, conversation);
    const roots = [join(entry.workspace, ".ar", "conversations", conversation.id, "requests")];
    if (conversation.id === this.conversation(entry).id) roots.push(join(entry.workspace, ".ar", "requests"));
    for (const directory of roots) {
      const files = (await readdir(directory).catch(() => [])).filter((name) => name.endsWith(".json")).sort();
      for (const file of files) {
        const path = join(directory, file);
        let request = null;
        let problem = "";
        try { request = JSON.parse(await readFile(path, "utf8")); }
        catch { problem = "请求文件不是有效的 JSON"; }
        await rm(path, { force: true });
        if (!problem) problem = await this.validateRequest(entry, request);
        if (problem) {
          conversation.notices.push({ text: `你提交的后台任务请求被忽略了：${problem}。请修正后重新提交。`, wake: true });
          await this.append(entry, { type: "system", conversationId: conversation.id, text: `忽略了一个后台任务请求：${problem}。` });
          await this.saveExperiment(entry);
          continue;
        }
        await this.serial(entry, () => this.createJob(entry, request, { conversation }));
      }
    }
    if (stageRequest) await this.handleStageRequest(entry, conversation, stageRequest);
  }

  async createJob(entry, request, { origin, notify, conversation: requestedConversation } = {}) {
    const id = `job_${String(nextNumber([...entry.jobs.keys()], /^job_(\d{3,})$/)).padStart(3, "0")}`;
    const conversation = requestedConversation ? this.conversation(entry, requestedConversation.id) : this.conversation(entry);
    const job = {
      id, name: request.name, command: request.command.trim(), cwd: str(request.cwd, 500) || ".", note: str(request.note, 500),
      status: "pending", requestedAt: str(request.requestedAt, 40) || now(), log: `.ar/logs/${id}-${request.name}.log`, exitCode: null,
      // 手动来源只由界面 IPC 的 runCommand 传入，不能信任 agent 写入请求文件的字段。
      ...(origin === "user" ? { origin: "user", notify: notify === true } : {}),
      conversationId: conversation.id,
    };
    const conflict = this.jobConflict(entry, job);
    if (conflict && origin === "user") throw new Error(this.jobConflictMessage(conflict));
    await this.saveJob(entry, job);
    await this.append(entry, { type: "job", conversationId: conversation.id, jobId: id });
    const runtime = this.conversationRuntime(entry, conversation);
    if (job.origin !== "user") runtime.turnActions = (runtime.turnActions ?? 0) + 1;
    const stageHeld = job.origin !== "user" && this.holdsJobs(entry, conversation);
    const held = stageHeld || !!conflict;
    if (held) { job.needsApproval = true; await this.saveJob(entry, job); }
    const autoRun = !held && !entry.experiment.settings.approveJobs && !conversation.pendingQuestion && !runtime.suppressWake;
    if (conflict) await this.append(entry, { type: "system", conversationId: conversation.id, text: this.jobConflictMessage(conflict), jobId: id });
    else if (stageHeld) await this.append(entry, { type: "system", conversationId: conversation.id, text: `训练计划还没有确认，后台任务 ${job.name} 需要你确认后才会运行。`, jobId: id });
    const overBudget = job.origin !== "user" && autoRun ? this.budgetExceeded(entry) : "";
    if (overBudget) {
      conversation.notices.push({ text: `预算已用完（${overBudget}），平台没有自动运行 ${job.name}（${id}）。研究者确认前不要再提交新的后台任务。`, wake: false });
      await this.append(entry, { type: "system", conversationId: conversation.id, text: `预算已用完：${overBudget}。后台任务 ${job.name} 需要你确认后才会运行，也可以在设置里调高预算。`, jobId: id });
      await this.saveExperiment(entry);
    } else if (job.origin === "user" || autoRun) await this.launchJob(entry, job);
    return job;
  }

  /** 研究者在终端面板里手动运行的命令：不需要再确认，同样走后台执行器、写日志。 */
  async runCommand(projectId, id, input = {}) {
    const entry = await this.entry(projectId, id);
    const conversation = this.conversation(entry, input.conversationId);
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (!command || command.length > 8000) throw new Error("命令为空或太长。");
    const request = { name: "manual", command, cwd: str(input.cwd, 500) || ".", note: "研究者手动运行", requestedAt: now() };
    const problem = await this.validateRequest(entry, request);
    if (problem) throw new Error(`无法运行：${problem}。`);
    return this.serial(entry, async () => clone(await this.createJob(entry, request, { origin: "user", notify: input.notify === true, conversation })));
  }

  statusPath(entry, job) { return join(entry.root, "jobs", `${job.id}.status.json`); }

  jobProcesses(snapshot, status, job) {
    const runnerName = job.runner === "direct" || status.runner === "direct" ? "powershell.exe" : basename(this.nodePath);
    return findWindowsJobProcesses(snapshot, { ...status, runnerPid: status.runnerPid ?? job.runnerPid, runnerName }, job.recoveredProcesses);
  }

  jobConflict(entry, job) {
    return [...entry.jobs.values()].find((other) => other.id !== job.id && other.status === "running"
      && ((other.monitorState && other.conversationId === job.conversationId)
        || (other.command === job.command && resolve(entry.workspace, other.cwd ?? ".") === resolve(entry.workspace, job.cwd))));
  }

  jobConflictMessage(job) { return `后台任务 ${job.name}（${job.id}）仍在运行或正在核对进程。请等它结束后再启动可能重复的任务。`; }

  async launchPendingJobs(entry) {
    for (const job of entry.jobs.values()) {
      const conversation = ensureConversations(entry.experiment).find((item) => item.id === job.conversationId) ?? this.conversation(entry);
      const runtime = this.conversationRuntime(entry, conversation);
      if (entry.experiment.settings.approveJobs !== false || conversation.pendingQuestion || runtime.suppressWake || this.stopping || entry.closed || this.budgetExceeded(entry)) continue;
      // 训练计划确认前提交的任务只能由研究者手动开始。
      if (job.status === "pending" && !job.needsApproval && !this.jobConflict(entry, job)) await this.launchJob(entry, job);
    }
  }

  async launchJob(entry, job) {
    const conflict = this.jobConflict(entry, job);
    if (conflict) throw new Error(this.jobConflictMessage(conflict));
    const problem = await this.validateRequest(entry, job);
    if (problem) throw new Error(`无法运行后台任务：${problem}。`);
    const environmentLease = await this.environments?.acquire(entry.experiment.projectId, true);
    let spec;
    let child;
    try {
      const runner = join(entry.root, "job-runner.mjs");
      await writeFile(runner, await scriptSource("job-runner.mjs"), "utf8");
      spec = {
        command: job.command,
        cwd: resolve(entry.workspace, job.cwd),
        log: join(entry.workspace, ...job.log.split("/")),
        status: this.statusPath(entry, job),
      };
      await this.environments?.writeWorkspaceInfo(entry.workspace, environmentLease?.environment ?? null);
      if (this.isDesigned(entry) && entry.experiment.git && job.origin !== "user") {
        job.codeVersion = await this.git.snapshot(entry.workspace, `${job.id} ${job.name}：运行前的代码`).catch(() => null);
      }
      await mkdir(dirname(spec.log), { recursive: true });
      await rm(spec.status, { force: true });
      const specPath = join(entry.root, "jobs", `${job.id}.spec.json`);
      await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
      job.status = "running";
      job.startedAt = now();
      job.exitCode = null;
      if (this.platform === "win32" && this.directJobs) {
        const batchPath = join(entry.root, "jobs", `${job.id}.cmd`);
        const scriptPath = join(entry.root, "jobs", `${job.id}.ps1`);
        const commandPath = join(entry.root, "jobs", `${job.id}.command.ps1`);
        await writeFile(batchPath, windowsJobBatch, "ascii");
        await writeFile(commandPath, windowsJobFile(spec.command), "utf8");
        await writeFile(scriptPath, windowsJobFile(windowsJobScript({ commandPath, statusPath: spec.status, startedAt: job.startedAt, cwd: spec.cwd })), "utf8");
        const launch = windowsJobLaunch(batchPath, scriptPath, spec.log, spec.status);
        child = this.spawnDirectJob(entry, spec, job, launch, environmentLease?.env ?? buildJobEnv(this.env));
        job.runner = "direct";
      } else {
        child = this.spawn(this.nodePath, [runner, specPath], {
          cwd: entry.workspace,
          env: { ...(environmentLease?.env ?? buildJobEnv(this.env)), ELECTRON_RUN_AS_NODE: "1" },
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        job.runner = "node";
      }
    } catch (error) {
      environmentLease?.release();
      Object.assign(job, { status: "failed", finishedAt: now(), exitCode: -1 });
      await this.saveJob(entry, job);
      await this.finishJob(entry, job, { state: "finished", exitCode: -1, error: safeError(error) });
      return;
    }
    if (environmentLease) {
      entry.environmentLeases ??= new Map();
      entry.environmentLeases.set(job.id, environmentLease);
    }
    child.on?.("error", (error) => {
      void this.serial(entry, () => this.finishJob(entry, job, { state: "finished", exitCode: -1, error: error.message })).catch(() => {});
    });
    child.unref?.();
    job.runnerPid = child.pid ?? null;
    await this.saveJob(entry, job);
    await this.append(entry, { type: "system", conversationId: job.conversationId, text: job.origin === "user" ? `你手动运行的命令开始执行（${job.id}）。` : `后台任务 ${job.name} 开始运行。`, jobId: job.id });
    this.ensurePolling();
  }

  /**
   * Windows：分离启动的 cmd 创建供 PowerShell 使用的控制台，内层 cmd 将标准输出和错误一起追加到日志。
   * PowerShell 记录退出码。cmd 释放日志后发布完成状态，应用关闭后也能读到结果。
   */
  spawnDirectJob(entry, spec, job, launch, env) {
    const log = openSync(spec.log, "a");
    try {
      writeSync(log, `[AutoResearch ${job.startedAt}] 开始：${spec.command}\n[AutoResearch] 工作目录：${spec.cwd}\n\n`);
    } finally { closeSync(log); }
    const { ELECTRON_RUN_AS_NODE: _unused, ...childEnv } = env;
    const child = this.spawn(launch.file, launch.args, {
      cwd: launch.cwd, detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true,
      env: { ...childEnv, ...launch.env },
    });
    child.on?.("exit", (code) => {
      if (entry.closed || job.status !== "running") return;
      void this.serial(entry, async () => {
        if (entry.closed || job.status !== "running") return;
        const status = await readJson(spec.status, null).catch(() => null);
        if (entry.closed || status?.state === "finished") return;
        await atomicJson(spec.status, { state: "finished", exitCode: Number.isInteger(code) && code !== 0 ? code : -1, signal: null, error: "", runnerPid: child.pid ?? null, runner: "direct", startedAt: job.startedAt, finishedAt: now() });
      }).catch(() => {});
    });
    return child;
  }

  /**
   * 重启或重装应用会打断的工作：正在进行的 agent 回合，以及由应用进程看守的后台任务（Windows 上旧方式启动的、其他系统上的）。
   * Windows 上直接由 PowerShell 运行的任务不受影响，不需要等。
   */
  async restartBlockers() {
    const entries = await Promise.all([...this.entries.values()].map((loading) => loading.catch(() => null)));
    return {
      turns: entries.some((entry) => [...(entry?.conversations.values() ?? [])].some((runtime) => runtime.turn)),
      jobs: entries.flatMap((entry) => [...(entry?.jobs.values() ?? [])].filter((job) => job.status === "running" && !(this.platform === "win32" && job.runner === "direct" && !job.monitorState))),
    };
  }

  async jobAction(projectId, id, jobId, action) {
    if (typeof jobId !== "string" || !jobPattern.test(jobId)) throw new Error("任务编号无效。");
    const entry = await this.entry(projectId, id);
    return this.serial(entry, async () => {
      const job = entry.jobs.get(jobId);
      if (!job) throw new Error("任务不存在。");
      const conversation = ensureConversations(entry.experiment).find((item) => item.id === job.conversationId) ?? this.conversation(entry);
      const goal = this.isGoal(entry) && conversation.id === this.conversation(entry).id;
      if (action === "approve") {
        if (job.status !== "pending") throw new Error("这个任务不在等待确认。");
        await this.launchJob(entry, job);
      } else if (action === "reject") {
        if (job.status !== "pending") throw new Error("这个任务不在等待确认。");
        Object.assign(job, { status: "rejected", finishedAt: now() });
        this.markStageCheck(entry, job, "failed");
        await this.saveJob(entry, job);
        conversation.notices.push({ text: `研究者决定不运行后台任务 ${job.name}（${job.id}）。`, wake: goal });
        await this.append(entry, { type: "system", conversationId: conversation.id, text: `没有运行后台任务 ${job.name}。${goal ? "" : "agent 会在你下一条消息里看到这个决定。"}`, jobId: job.id });
        await this.saveExperiment(entry);
      } else if (action === "stop") {
        if (job.status !== "running") throw new Error("这个任务没有在运行。");
        const status = await readJson(this.statusPath(entry, job), null).catch(() => null);
        if (status?.state === "finished") {
          await this.finishJob(entry, job, status);
          return clone(job);
        }
        let processes = { runnerPid: status?.runnerPid ?? job.runnerPid, childPid: status?.pid };
        if (this.platform === "win32" && status?.state === "running") {
          const snapshot = await this.jobProcessSnapshot();
          const live = this.jobProcesses(snapshot, status, job);
          processes = { runnerPid: live.runner ? processes.runnerPid : undefined, recovered: live.roots.map((item) => item.pid) };
          await this.killTree(processes, this.platform);
          const remaining = this.jobProcesses(await this.jobProcessSnapshot(), status, { ...job, recoveredProcesses: live.processes });
          if (remaining.processes.length || remaining.runner) throw new Error("后台任务仍有进程在运行，请稍后再停止。");
        } else {
          await this.killTree(processes, this.platform).catch(() => {});
        }
        Object.assign(job, { status: "stopped", finishedAt: now() });
        delete job.monitorState;
        delete job.recoveredProcesses;
        this.markStageCheck(entry, job, "failed");
        await this.saveJob(entry, job);
        entry.environmentLeases?.get(job.id)?.release();
        entry.environmentLeases?.delete(job.id);
        conversation.notices.push({ text: `研究者停止了后台任务 ${job.name}（${job.id}），它没有正常结束。日志：${job.log}。`, wake: goal });
        await this.append(entry, { type: "system", conversationId: conversation.id, text: `已停止后台任务 ${job.name}。`, jobId: job.id });
        await this.saveExperiment(entry);
      } else throw new Error("不支持的操作。");
      if (goal && action !== "approve") setImmediate(() => this.maybeWake(entry, conversation));
      return clone(job);
    });
  }

  async clearJobLogs(projectId, id, jobIds) {
    if (!Array.isArray(jobIds) || jobIds.length > 1000 || jobIds.some((jobId) => typeof jobId !== "string" || !jobPattern.test(jobId))) {
      throw new Error("任务编号无效。");
    }
    const entry = await this.entry(projectId, id);
    return this.serial(entry, async () => {
      const jobs = [...new Set(jobIds)].map((jobId) => entry.jobs.get(jobId));
      if (jobs.some((job) => !job)) throw new Error("任务不存在。");
      if (jobs.some((job) => !["done", "failed", "stopped", "lost"].includes(job.status))) {
        throw new Error("只能清理已经结束的任务日志。");
      }

      const workspace = await realpath(entry.workspace);
      for (const job of jobs) {
        if (job.outputDeleted) continue;
        if (!jobNamePattern.test(job.name) || job.log !== `.ar/logs/${job.id}-${job.name}.log`) {
          throw new Error("任务日志路径无效。");
        }
      }

      let logsDirectoryExists = true;
      const platformDirectory = join(workspace, ".ar");
      const logDirectory = join(platformDirectory, "logs");
      for (const directory of [platformDirectory, logDirectory]) {
        let info;
        try { info = await lstat(directory); }
        catch (error) {
          if (error.code === "ENOENT") { logsDirectoryExists = false; break; }
          throw error;
        }
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("任务日志目录无效。");
      }

      const files = new Map();
      for (const job of jobs) {
        if (job.outputDeleted) continue;
        const logPath = join(logDirectory, `${job.id}-${job.name}.log`);
        if (!inside(workspace, logPath)) throw new Error("任务日志不能离开实验工作目录。");
        if (!logsDirectoryExists) { files.set(job.id, { path: logPath, exists: false }); continue; }
        const info = await lstat(logPath).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (info && (info.isSymbolicLink() || !info.isFile())) throw new Error("任务日志文件无效。");
        files.set(job.id, { path: logPath, exists: Boolean(info) });
      }

      const updated = [];
      for (const job of jobs) {
        if (job.outputDeleted) { updated.push(clone(job)); continue; }
        const file = files.get(job.id);
        if (file.exists) await unlink(file.path);
        job.outputDeleted = true;
        await this.saveJob(entry, job);
        updated.push(clone(job));
      }
      return updated;
    });
  }

  ensurePolling() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.pollAll(); }, this.pollMs);
    this.timer.unref?.();
  }

  async pollAll() {
    if (this.stopping) return;
    if (this.polling) return this.polling;
    const polling = (async () => {
      let running = 0;
      let processSnapshot;
      const snapshot = () => processSnapshot ??= this.jobProcessSnapshot();
      for (const loading of [...this.entries.values()]) {
        if (this.stopping) break;
        const entry = await loading.catch(() => null);
        if (!entry) continue;
        for (const job of [...entry.jobs.values()]) {
          if (job.status !== "running") continue;
          running += 1;
          // 已经靠进程列表核对的任务不用每次都查：每次核对要启动 PowerShell 读取全部进程。
          if (job.monitorState) {
            const key = `${entry.root}:${job.id}`;
            if (Date.now() - (this.monitorChecks.get(key) ?? 0) < this.monitorPollMs) continue;
            this.monitorChecks.set(key, Date.now());
          }
          await this.serial(entry, () => this.checkJob(entry, job, { snapshot })).catch(() => {});
        }
      }
      if (!running && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    })();
    this.polling = polling;
    try { await polling; }
    finally { if (this.polling === polling) this.polling = null; }
  }

  async checkJob(entry, job, { recovering = false, snapshot = this.jobProcessSnapshot } = {}) {
    const legacyLost = recovering && this.platform === "win32" && job.status === "lost";
    if (job.status !== "running" && !legacyLost) return;
    const path = this.statusPath(entry, job);
    const status = await readJson(path, null).catch(() => null);
    if (legacyLost && status?.state !== "running") return;
    if (status?.state === "finished") return this.finishJob(entry, job, status);
    await this.refreshLastLine(entry, job, true);
    const pid = status?.runnerPid ?? job.runnerPid;
    const age = Date.now() - Date.parse(job.startedAt ?? 0);
    if (age <= 15_000) return;
    const runnerAlive = Number.isInteger(pid) && pid > 0 && alive(pid);
    if (runnerAlive && !job.monitorState && !recovering) return;
    if (this.platform === "win32" && status?.state === "running") {
      const processes = await snapshot().catch(() => null);
      const live = processes && this.jobProcesses(processes, status, job);
      if (!live) {
        if (!legacyLost) await this.setJobMonitor(entry, job, "unknown", job.recoveredProcesses);
        return;
      }
      if (live.runner || live.processes.length) {
        await this.setJobMonitor(entry, job, live.runner ? undefined : "detached", live.runner ? undefined : live.processes);
        return;
      }
    } else if (runnerAlive || (Number.isInteger(status?.pid) && status.pid > 0 && alive(status.pid))) {
      if (!runnerAlive) await this.setJobMonitor(entry, job, "detached");
      return;
    }
    const again = await readJson(path, null).catch(() => null);
    if (!legacyLost) return this.finishJob(entry, job, again?.state === "finished" ? again : { state: "lost" });
  }

  async setJobMonitor(entry, job, monitorState, recoveredProcesses) {
    if (job.status === "running" && job.monitorState === monitorState
      && JSON.stringify(job.recoveredProcesses) === JSON.stringify(recoveredProcesses)) return;
    const restored = job.status === "lost";
    if (restored || job.monitorState !== monitorState) this.onJobMonitor({ projectId: entry.projectId, experimentId: entry.experiment.id, jobId: job.id, state: monitorState ?? "running" });
    Object.assign(job, { status: "running", exitCode: null, monitorState, recoveredProcesses });
    if (restored) {
      delete job.finishedAt;
      this.markStageCheck(entry, job, "running");
      const conversation = this.conversation(entry, job.conversationId);
      const keepNotice = (notice) => !notice.text?.includes(`（${job.id}）的进程已经不在了`);
      conversation.notices = (conversation.notices ?? []).filter(keepNotice);
      conversation.inFlightNotices = (conversation.inFlightNotices ?? []).filter(keepNotice);
      await this.saveExperiment(entry);
      await this.append(entry, { type: "system", conversationId: job.conversationId, jobId: job.id, text: `已接回后台任务 ${job.name}（${job.id}）。应用会继续检查进程并读取日志。` });
    }
    await this.saveJob(entry, job);
    this.ensurePolling();
  }

  async finishJob(entry, job, status) {
    if (job.status !== "running") return;
    entry.environmentLeases?.get(job.id)?.release();
    entry.environmentLeases?.delete(job.id);
    const lost = status.state === "lost";
    if (lost) this.onJobMonitor({ projectId: entry.projectId, experimentId: entry.experiment.id, jobId: job.id, state: "missing-exit-code" });
    const exitCode = lost ? null : Number.isInteger(status.exitCode) ? status.exitCode : -1;
    const finishedAt = status.finishedAt ?? now();
    const duration = job.startedAt ? formatDuration(Date.parse(finishedAt) - Date.parse(job.startedAt)) : "未知";
    const outcome = lost ? "的执行进程已结束，未收到退出码。请核对日志和结果文件后决定是否重跑" : `结束：退出码 ${exitCode}，用时 ${duration}`;
    const label = job.origin === "user" ? `你手动运行的命令（${job.id}）` : `后台任务 ${job.name}`;
    await this.append(entry, { type: "system", conversationId: job.conversationId, text: `${label}${outcome}。`, jobId: job.id });
    Object.assign(job, { exitCode, finishedAt, status: lost ? "lost" : exitCode === 0 ? "done" : "failed" });
    delete job.monitorState;
    delete job.recoveredProcesses;
    this.monitorChecks.delete(`${entry.root}:${job.id}`);
    await this.refreshLastLine(entry, job, false);
    await this.saveJob(entry, job);
    const log = await this.logTail(entry, job, 3000).catch(() => "");
    const who = job.origin === "user" ? `研究者手动运行的命令（${job.id}）` : `后台任务 ${job.name}（${job.id}）`;
    const conversation = ensureConversations(entry.experiment).find((item) => item.id === job.conversationId) ?? this.conversation(entry);
    const loop = this.isGoal(entry) && conversation.id === this.conversation(entry).id ? entry.experiment.loop : null;
    if (loop && loop.failedJobs < this.autoWakeLimit) {
      if (job.status === "failed") loop.failedJobs += 1;
      if (job.status === "done") loop.failedJobs = 0;
    }
    const checkStage = this.markStageCheck(entry, job, job.status === "done" ? "passed" : "failed");
    conversation.notices.push({
      // 阶段检查通过时由阶段推进接管，不再为这个结果唤醒 agent。
      wake: !lost && (job.origin !== "user" || job.notify === true) && !(checkStage && job.status === "done"),
      progress: job.status === "done",
      text: `${who}${outcome}。命令：${job.command}。完整日志：${job.log}。日志末尾：\n\`\`\`\n${log.trim() || "（日志为空）"}\n\`\`\``,
    });
    await this.saveExperiment(entry);
    if (checkStage && job.status === "done") setImmediate(() => void this.evaluateStage(entry, checkStage.id, { notify: true }).catch(() => {}));
    setImmediate(() => {
      this.maybeWake(entry, conversation);
      this.maybeContinue(entry, conversation);
    });
  }

  async logTail(entry, job, maxBytes = 3000) {
    const path = join(entry.workspace, ...job.log.split("/"));
    let handle;
    try {
      handle = await open(path, "r");
      const { size } = await handle.stat();
      const length = Math.min(size, maxBytes);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      return buffer.toString("utf8").replace(/^\uFFFD+/, "");
    } catch (error) {
      if (error.code === "ENOENT") return "";
      throw error;
    } finally {
      await handle?.close();
    }
  }

  /** 运行中的任务：把日志最后一行放进任务信息，供任务卡和终端面板的折叠栏显示。只在内存里更新，结束时随任务保存。 */
  async refreshLastLine(entry, job, publish) {
    const line = lastLogLine(await this.logTail(entry, job, 4096).catch(() => ""));
    if (line === (job.lastLine ?? "")) return;
    job.lastLine = line;
    if (publish) this.publish(entry, { jobs: [clone(job)] });
  }

  /**
   * 按字节偏移增量读日志。首次从最后 512KB 开始读；日志被截断时从头重读。
   * 返回原始字节，由界面按 UTF-8 流式解码，避免一个字被切在两次读取之间。
   */
  async readJobLogChunk(projectId, id, jobId, from) {
    if (typeof jobId !== "string" || !jobPattern.test(jobId)) throw new Error("任务编号无效。");
    const entry = await this.entry(projectId, id);
    const job = entry.jobs.get(jobId);
    if (!job) throw new Error("任务不存在。");
    const path = join(entry.workspace, ...job.log.split("/"));
    let handle;
    try {
      handle = await open(path, "r");
      const { size } = await handle.stat();
      const fresh = !Number.isSafeInteger(from) || from < 0 || from > size;
      const reset = Number.isSafeInteger(from) && from > size;
      const start = reset ? 0 : fresh ? Math.max(0, size - logFirstWindow) : from;
      const length = Math.min(size - start, logChunkLimit);
      const bytes = new Uint8Array(length);
      const bytesRead = length ? (await handle.read(bytes, 0, length, start)).bytesRead : 0;
      return { bytes: bytes.subarray(0, bytesRead), from: start, next: start + bytesRead, size, skipped: fresh ? start : 0, reset, status: job.status };
    } catch (error) {
      if (error.code === "ENOENT") return { bytes: new Uint8Array(0), from: 0, next: 0, size: 0, skipped: 0, reset: Number.isSafeInteger(from) && from > 0, status: job.status };
      throw error;
    } finally {
      await handle?.close();
    }
  }

  /** 在实验工作目录（或其中的子目录）打开一个系统终端窗口，研究者可以在里面随意敲命令，与平台互不影响。 */
  async openTerminal(projectId, id, path = ".") {
    const cwd = await this.resolvePath(projectId, id, path || ".");
    if (!(await stat(cwd)).isDirectory()) throw new Error("只能在文件夹里打开终端。");
    const environmentLease = await this.environments?.acquire(projectId, true);
    const [file, args] = this.platform === "win32" ? ["powershell.exe", ["-NoExit", "-NoLogo"]]
      : this.platform === "darwin" ? ["open", ["-a", "Terminal", cwd]]
      : ["x-terminal-emulator", []];
    try {
      await new Promise((done, fail) => {
        let child;
        try { child = this.spawn(file, args, { cwd, detached: true, stdio: "ignore", windowsHide: false, env: environmentLease?.env ?? this.env }); }
        catch (error) { fail(error); return; }
        child.once?.("spawn", () => done(child));
        child.once?.("error", (error) => fail(new Error(`打不开终端：${error.message}`)));
        child.unref?.();
        if (!child.once) done(child);
      }).then(async (child) => {
        await this.environments?.trackTerminal(projectId, child.pid);
      });
    } finally { environmentLease?.release(); }
    return true;
  }

  async readJobLog(projectId, id, jobId) {
    if (typeof jobId !== "string" || !jobPattern.test(jobId)) throw new Error("任务编号无效。");
    const entry = await this.entry(projectId, id);
    const job = entry.jobs.get(jobId);
    if (!job) throw new Error("任务不存在。");
    return this.logTail(entry, job, 20_000);
  }

  async sampleArtifacts(projectId, id) {
    const entry = await this.entry(projectId, id);
    return listSampleArtifacts(entry.workspace);
  }

  async sampleArtifact(projectId, id, path, selection) {
    const target = await this.resolvePath(projectId, id, path);
    return readSampleArtifact(target, selection);
  }

  // ---------- 文件 ----------

  /** 只列两层，跳过虚拟环境、缓存等大目录，避免把几十万个文件送到界面。 */
  async listFiles(projectId, id) {
    const entry = await this.entry(projectId, id);
    let count = 0;
    const walk = async (directory, prefix, depth) => {
      const items = (await readdir(directory, { withFileTypes: true }).catch(() => []))
        .filter((item) => !item.isSymbolicLink())
        .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name, "zh-CN", { numeric: true }) : a.isDirectory() ? -1 : 1));
      const nodes = [];
      for (const item of items) {
        if (count >= 400) break;
        count += 1;
        const path = prefix ? `${prefix}/${item.name}` : item.name;
        if (item.isDirectory()) {
          const open = depth < 1 && !heavyDirectories.has(item.name) && path !== ".ar/requests";
          nodes.push({ name: item.name, path, kind: "directory", size: 0, children: open ? await walk(join(directory, item.name), path, depth + 1) : [], collapsed: !open });
        } else if (item.isFile()) {
          const info = await stat(join(directory, item.name)).catch(() => null);
          nodes.push({ name: item.name, path, kind: "file", size: info?.size ?? 0 });
        }
      }
      return nodes;
    };
    return walk(entry.workspace, "", 0);
  }

  /** 文件管理器：列出一个文件夹（一层）。根目录不显示平台文件夹 .ar，日志从“快速访问”打开。 */
  async listDirectory(projectId, id, path = "") {
    const entry = await this.entry(projectId, id);
    const root = await realpath(entry.workspace);
    const directory = path ? await this.resolvePath(projectId, id, path) : root;
    if (!(await stat(directory)).isDirectory()) throw new Error("这不是文件夹。");
    const base = relative(root, directory).replaceAll("\\", "/");
    const items = (await readdir(directory, { withFileTypes: true })).filter((item) => !item.isSymbolicLink() && (base || item.name !== ".ar"));
    const entries = [];
    for (const item of items.slice(0, 2000)) {
      const info = await stat(join(directory, item.name)).catch(() => null);
      if (!info) continue;
      entries.push({ name: item.name, path: base ? `${base}/${item.name}` : item.name, kind: info.isDirectory() ? "directory" : "file", size: info.isDirectory() ? 0 : info.size, modifiedAt: info.mtime.toISOString() });
    }
    entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name, "zh-CN", { numeric: true }) : a.kind === "directory" ? -1 : 1);
    return { path: base, entries, truncated: items.length > 2000 };
  }

  /** 文件管理器：预览一个文件的开头（文本、JSON），二进制文件只给大小。 */
  async previewFile(projectId, id, path) {
    const target = await this.resolvePath(projectId, id, path);
    const info = await stat(target);
    if (!info.isFile()) throw new Error("这不是文件。");
    const limit = 64 * 1024;
    const handle = await open(target, "r");
    let buffer;
    try {
      buffer = Buffer.alloc(Math.min(info.size, limit));
      await handle.read(buffer, 0, buffer.length, 0);
    } finally { await handle.close(); }
    const meta = { path: String(path).replaceAll("\\", "/"), size: info.size, modifiedAt: info.mtime.toISOString(), truncated: info.size > limit };
    if (buffer.includes(0)) return { ...meta, kind: "binary", text: "" };
    const text = buffer.toString("utf8");
    if (/\.json$/i.test(target) && !meta.truncated) {
      try { return { ...meta, kind: "json", text: JSON.stringify(JSON.parse(text), null, 2) }; } catch { /* 不是合法 JSON，按文本显示 */ }
    }
    return { ...meta, kind: "text", text };
  }

  /** 文件管理器里能改的范围：实验工作目录内、平台文件夹 .ar 和论文以外。 */
  async editablePath(projectId, id, path) {
    const value = String(path ?? "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    const entry = await this.entry(projectId, id);
    const guard = (path) => {
      const relativePath = path.replaceAll("\\", "/").toLowerCase();
      if (!relativePath || relativePath === ".ar" || relativePath.startsWith(".ar/")) throw new Error("平台文件不能在这里修改。");
      if (["agents.md", "repro.md"].includes(relativePath)) throw new Error("这个文件由平台维护，不能在这里改名或删除。");
    };
    guard(relative(entry.workspace, resolve(entry.workspace, value)));
    const [target, workspace] = await Promise.all([this.resolvePath(projectId, id, value), realpath(entry.workspace)]);
    guard(relative(workspace, target));
    return target;
  }

  async makeDirectory(projectId, id, parent, name) {
    const folder = str(name, 120);
    if (!folder || /[\\/:*?"<>|]/.test(folder) || folder === "." || folder === "..") throw new Error("文件夹名字无效。");
    const base = parent ? await this.resolvePath(projectId, id, parent) : await realpath((await this.entry(projectId, id)).workspace);
    if (!(await stat(base)).isDirectory()) throw new Error("只能在文件夹里新建。");
    if (relative(await realpath((await this.entry(projectId, id)).workspace), base).replaceAll("\\", "/").split("/")[0] === ".ar") throw new Error("平台文件夹里不能新建。");
    await mkdir(join(base, folder));
    return true;
  }

  async renamePath(projectId, id, path, name) {
    const next = str(name, 200);
    if (!next || /[\\/:*?"<>|]/.test(next) || next === "." || next === "..") throw new Error("名字无效。");
    const target = await this.editablePath(projectId, id, path);
    const destination = join(dirname(target), next);
    if (await lstat(destination).catch(() => null)) throw new Error("已经有同名的文件或文件夹。");
    await rename(target, destination);
    return true;
  }

  async resolvePath(projectId, id, path = "") {
    const entry = await this.entry(projectId, id);
    const value = typeof path === "string" ? path : "";
    if (value.includes("\0") || isAbsolute(value) || /^[a-z]:/i.test(value)) throw new Error("路径无效。");
    const target = resolve(entry.workspace, ...value.split(/[\\/]/).filter(Boolean));
    const info = await lstat(target).catch(() => null);
    if (!info) throw new Error("文件不存在。");
    const [root, real] = await Promise.all([realpath(entry.workspace), realpath(target)]);
    if (!inside(root, real)) throw new Error("只能打开实验工作目录里的文件。");
    return real;
  }

  // ---------- 生命周期 ----------

  async recover(projectIds) {
    let processSnapshot;
    const snapshot = () => processSnapshot ??= this.jobProcessSnapshot();
    for (const projectId of projectIds) {
      const names = await this.experimentNames(projectId);
      for (const name of names) {
        if (!experimentPattern.test(name)) continue;
        let entry;
        try { entry = await this.entry(projectId, name); } catch { continue; }
        await this.ensureEnvironmentHelper(entry.workspace).catch(async (error) => {
          await this.append(entry, { type: "error", conversationId: this.conversation(entry).id, text: `无法准备依赖申请入口：${safeError(error)}` }).catch(() => {});
        });
        await this.ensureQuestionHelper(entry.workspace).catch(async (error) => {
          await this.append(entry, { type: "error", conversationId: this.conversation(entry).id, text: `无法准备研究者提问入口：${safeError(error)}` }).catch(() => {});
        });
        await this.serial(entry, async () => {
          const experiment = entry.experiment;
          for (const job of entry.jobs.values()) await this.checkJob(entry, job, { recovering: true, snapshot });
          for (const conversation of ensureConversations(experiment)) {
            const runtime = this.conversationRuntime(entry, conversation);
            if (conversation.agent === "working" && !runtime.turn) {
              conversation.agent = conversation.pendingQuestion ? "waiting" : "idle";
              conversation.activity = conversation.pendingQuestion ? "等待你作答" : "";
              conversation.notices.unshift(...(conversation.inFlightNotices ?? []));
              conversation.inFlightNotices = [];
              await this.append(entry, { type: "system", conversationId: conversation.id, text: "应用关闭时 agent 这一轮被中断了。" });
              await this.saveExperiment(entry);
            }
            if (!runtime.turn && conversation.pendingContinuation && !conversation.pendingQuestion) {
              const continuation = conversation.pendingContinuation;
              conversation.notices = (conversation.notices ?? []).filter((notice) => notice.text !== continuation);
              conversation.inFlightNotices = [];
              const notice = { text: continuation, wake: true };
              this.startTurn(entry, conversation, userTurnPrompt({
                text: continuation,
                notices: [],
                newThread: !conversation.threadId && conversation.turns > 0,
                record: this.recordPrompt(entry),
              }), [notice]);
            }
          }
        });
        await this.pollQuestionRequests(entry).catch(() => {});
        for (const conversation of ensureConversations(entry.experiment)) await this.collectRequests(entry, conversation).catch(() => {});
        await this.environments?.collect(projectId, entry.experiment, entry.workspace).catch(() => {});
        if ([...entry.jobs.values()].some((job) => job.status === "running")) this.ensurePolling();
        for (const conversation of ensureConversations(entry.experiment)) this.maybeWake(entry, conversation);
        // 目标模式：关闭前在自动执行的，重新打开后接着做（后台任务还在跑的会等它结束）。
        this.maybeContinue(entry, this.conversation(entry), { trigger: "应用重新打开" });
        // 上次关闭时一个阶段刚结束、下一个还没开始：接着开始。
        if (this.isStaged(entry)) await this.startNextStage(entry, { announce: false }).catch((error) => this.stageError(entry, error));
      }
    }
    await this.pollAll();
  }

  /** 停止所有 agent 回合（切换数据目录或退出应用时）。后台任务是独立进程，不受影响。 */
  async stopAll() {
    this.stopping = true;
    try {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      await this.polling;
      const entries = await Promise.all([...this.entries.values()].map((loading) => loading.catch(() => null)));
      for (const entry of entries) if (entry) entry.closed = true;
      for (const entry of entries) if (entry) this.stopQuestionPolling(entry);
      for (const entry of entries) if (entry?.environmentLeases) {
        for (const lease of entry.environmentLeases.values()) lease.release();
        entry.environmentLeases.clear();
      }
      for (const entry of entries) for (const runtime of entry?.conversations.values() ?? []) runtime.controller?.abort(new Error("应用正在关闭"));
      await Promise.all(entries.flatMap((entry) => [...(entry?.conversations.values() ?? [])].map((runtime) => runtime.turn?.catch(() => {}))));
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.entries.clear();
    } finally {
      this.stopping = false;
    }
  }
}
import { attachmentMetadata, localAttachmentPrompt } from "../chat-attachments.mjs";
