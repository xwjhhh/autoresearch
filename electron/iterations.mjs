import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { IterationGitHub, gitHubEnvironment, githubRepository, runCommand } from "./iteration-github.mjs";
import { acceptanceFiles, collectValidationScreenshots, launchCandidate, stopProcess, validateCandidate, withIterationEnvironment } from "./iteration-runtime.mjs";
import { applyLocalUpdate, prepareUpdateHelper, restoreLocalUpdate, startUpdateHelper } from "./iteration-update.mjs";
import { buildIterationInstaller, compareInstallerVersions, verifyArchivedInstaller } from "./iteration-installer.mjs";
import { attachmentMetadata, localAttachmentPrompt } from "./chat-attachments.mjs";
import { acceptsForward, assistantPrompt, mainThread, parseAssistantReply } from "./iteration-assistant.mjs";

const terminal = new Set(["merged", "abandoned", "anomaly"]);
const labelFor = { draft: "iter:draft", spec: "iter:spec", implementing: "iter:implementing", verifying: "iter:implementing", review: "iter:review", approved: "iter:approved", merging: "iter:approved", abandoned: "iter:abandoned", anomaly: "iter:anomaly" };
const freezeSupport = ["tests/e2e/electron-fixture.mjs", "scripts/iteration-fixture.mjs", "playwright.config.mjs"];
const now = () => new Date().toISOString();
const message = (text, max = 6000) => typeof text === "string" ? text.trim().slice(0, max) : "";
const commitPattern = /^[a-f0-9]{40}$/;
const within = (parent, child) => {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(path);
};

// 只有这些操作需要所有任务都停下：它们会改绑定仓库或重启应用。
const exclusiveActions = new Set(["bind", "update", "restore", "packageUpdate", "openInstaller"]);
export const parallelLimit = { min: 1, max: 4, fallback: 2 };

/** 先来先得的信号量：同时运行的 Agent 数量和验证都用它排队，等待中可以被停止。 */
export class Gate {
  constructor(limit) { this.limit = limit; this.active = 0; this.waiting = []; }
  async acquire(signal, onWait) {
    if (signal?.aborted) throw new Error("操作已停止。");
    if (this.active < this.limit() && !this.waiting.length) this.active += 1;
    else {
      await onWait?.();
      await new Promise((resolve, reject) => {
        const entry = { resolve: () => { signal?.removeEventListener("abort", abort); resolve(); } };
        const abort = () => {
          const index = this.waiting.indexOf(entry);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(new Error("操作已停止。"));
        };
        signal?.addEventListener("abort", abort, { once: true });
        this.waiting.push(entry);
        this.pump();
      });
    }
    let released = false;
    return () => { if (released) return; released = true; this.active -= 1; this.pump(); };
  }
  pump() {
    while (this.waiting.length && this.active < this.limit()) {
      this.active += 1;
      this.waiting.shift().resolve();
    }
  }
}

export class AppIterations {
  constructor({ profile, agent, assistant = null, getDataRoot, appRoot, restart, installer, buildInstaller = buildIterationInstaller, resolveAttachments = async () => [], run = runCommand, verify = validateCandidate, launch = launchCandidate, github = (repository) => new IterationGitHub(repository, run) }) {
    this.profile = profile;
    this.root = join(profile, "iterations");
    this.agent = agent;
    this.assistant = assistant;
    this.asking = new Map();
    this.resolveAttachments = resolveAttachments;
    this.getDataRoot = getDataRoot;
    this.appRoot = appRoot;
    this.restart = restart;
    this.installer = installer;
    this.buildInstaller = buildInstaller;
    this.installerProgress = null;
    this.run = run;
    this.verify = verify;
    this.launch = launch;
    this.github = github;
    this.state = { binding: null, tasks: [], retryLimit: 5 };
    this.writes = Promise.resolve();
    this.ready = this.load();
    // 每个任务同一时间只有一个操作；不同任务可以并行。
    this.running = new Map();
    // 绑定仓库、本地更新和恢复：独占，运行时其他任务不能开始新操作。
    this.global = null;
    this.preview = null;
    this.approvals = new Map();
    this.streams = new Map();
    this.agentGate = new Gate(() => this.parallel());
    this.verifyGate = new Gate(() => 1);
    this.repoQueue = Promise.resolve();
  }

  parallel() { return this.state.parallel ?? parallelLimit.fallback; }

  /** 源码仓库共享的 ref 和 worktree 元数据：fetch、建删 worktree 和分支在这里排队，避免两个任务同时抢锁。 */
  serialRepo(operation) {
    const run = this.repoQueue.then(operation);
    this.repoQueue = run.catch(() => {});
    return run;
  }

  operation(task) { return this.running.get(task.id) ?? null; }
  signal(task) { return this.operation(task)?.controller.signal ?? new AbortController().signal; }

  async load() {
    try { this.state = JSON.parse(await readFile(join(this.root, "state.json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    for (const task of this.state.tasks) {
      if (!["verifying", "merging"].includes(task.status)) continue;
      task.status = "review";
      task.approval = null;
      task.error = "上次操作已中断，可以检查远程状态并继续。";
      const record = task.verifications.at(-1);
      if (record?.result === "pending") {
        record.queued = false;
        record.result = "interrupted";
        record.finishedAt = now();
        this.queue(task, "status", { sha: record.sha, state: "error", description: "本地验证已中断" });
        this.audit(task, `验证 #${record.id} · ${record.sha} · 中断`);
      }
      this.labels(task);
    }
    await this.save();
  }

  save() {
    const contents = JSON.stringify(this.state, null, 2);
    const write = this.writes.then(async () => {
      await mkdir(this.root, { recursive: true });
      const temporary = join(this.root, `state-${randomUUID()}.tmp`);
      await writeFile(temporary, contents);
      await rename(temporary, join(this.root, "state.json"));
    });
    this.writes = write.catch(() => {});
    return write;
  }

  git(cwd, ...args) {
    return this.run("git", ["-c", "core.longpaths=true", "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args], { cwd, env: { ...gitHubEnvironment(), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" }, timeout: 180_000 }).then((result) => result.trimEnd());
  }

  task(id) {
    const task = this.state.tasks.find((item) => item.id === id);
    if (!task) throw new Error("找不到迭代任务。");
    return task;
  }

  directory(task) { return join(this.root, String(task.number || task.id)); }
  workspace(task) { return join(this.directory(task), "worktree"); }
  acceptance(task) { return `tests/acceptance/iter-${task.number}`; }
  hub(task) { return this.github(task.repository); }
  head(task) { return this.git(this.workspace(task), "rev-parse", "HEAD"); }
  frozenPaths(task) { return [this.acceptance(task), ...freezeSupport]; }
  async tree(task, sha) {
    const files = await this.git(this.workspace(task), "ls-tree", "-r", "-z", sha, "--", ...this.frozenPaths(task));
    return createHash("sha256").update(files).digest("hex");
  }

  async localUpdateMode(binding) {
    if (!this.appRoot || !this.restart) return "packaged";
    return await realpath(binding.path) === await realpath(this.appRoot) ? "source" : "other";
  }

  async snapshot() {
    await this.ready;
    if (!this.global) await this.collectUpdate();
    const { binding } = this.state;
    let repository = null;
    if (binding) {
      try {
        const [head, changes, mainHead, commits] = await Promise.all([
          this.git(binding.path, "rev-parse", "HEAD"), this.git(binding.path, "status", "--porcelain"),
          this.git(binding.path, "rev-parse", `refs/remotes/${binding.remote}/${binding.main}`).catch(() => null),
          this.git(binding.path, "log", "--all", "-20", "--format=%H%x09%s"),
        ]);
        repository = { ...binding, head, dirty: Boolean(changes), mainHead, updateMode: await this.localUpdateMode(binding), commits: commits.split("\n").filter(Boolean).map((line) => ({ sha: line.slice(0, 40), title: line.slice(41) })) };
      } catch (error) { repository = { ...binding, error: error.message }; }
    }
    return { repository, localUpdate: this.state.localUpdate, updatePending: Boolean(this.state.updatePending), installerVersion: this.installer?.version, installerProgress: this.installerProgress, updateError: this.state.updateError, retryLimit: this.state.retryLimit, runtime: this.state.runtime ?? "app-server", access: this.state.access ?? "full", approvals: [...this.approvals.values()].map(({ card }) => card), streams: Object.fromEntries(this.streams), parallel: this.parallel(), tasks: this.state.tasks.map(({ outbox, ...task }) => ({ ...task, pendingSync: outbox.length, trialItems: this.trialItems(task) })), active: this.global?.name ?? null, running: Object.fromEntries([...this.running].map(([id, op]) => [id, op.name])), waiting: Object.fromEntries([...this.running].filter(([, op]) => op.waiting).map(([id, op]) => [id, op.waiting])), asking: [...this.asking.keys()], preview: this.preview ? { id: this.preview.id, sha: this.preview.sha } : null };
  }

  async perform(action, input = {}) {
    await this.ready;
    if (action === "stop") {
      // 不带任务时停止所有任务的当前操作；本地更新和恢复不能中途停止。
      for (const [id, op] of this.running) if (!input.id || id === input.id) op.controller.abort();
      return;
    }
    if (action === "stopPreview") { await this.stopPreview(); return; }
    if (action === "feedback") return this.addFeedback(input.id, input.text, input.attachmentIds);
    if (action === "ask") return this.ask(input.id, input.text, input.attachmentIds);
    if (action === "forward") return this.forward(input.id, input.messageId);
    if (action === "stopAsk") { this.asking.get(input.id)?.controller.abort(); return; }
    if (action === "decideAgentApproval") return this.decideAgentApproval(input);
    const controller = new AbortController();
    const op = { name: action, controller, waiting: null };
    const handlers = {
      bind: () => this.bind(input.path), settings: () => this.updateSettings(input),
      create: () => this.create(input, undefined, op), sync: () => this.refresh(task), draft: () => this.draft(task, input.text, input.attachmentIds),
      confirm: () => this.confirm(task, input.sha), implement: () => this.implement(task, input.text, input.attachmentIds),
      validate: () => this.validateOnly(task), approve: () => this.approve(task, input.sha),
      merge: () => this.merge(task), abandon: () => this.abandon(task, input.text), preview: () => this.startPreview(task, input),
      trial: () => this.recordTrial(task, input),
      revert: () => this.revert(task, op), update: () => this.update(task), restore: () => this.restore(),
      packageUpdate: () => this.packageUpdate(task), openInstaller: () => this.openInstaller(task),
    };
    if (!Object.hasOwn(handlers, action)) throw new Error("未知的迭代操作。");
    if (this.global || this.state.updatePending) throw new Error("本地更新或仓库绑定正在进行，请稍后。");
    const exclusive = exclusiveActions.has(action);
    if (exclusive && this.running.size) throw new Error("请等所有任务的当前操作结束后再进行。");
    if (exclusive && this.preview && action !== "bind") throw new Error("请先停止候选预览。");
    const taskless = ["bind", "settings", "create", "restore"].includes(action);
    const task = !taskless && input.id ? this.task(input.id) : null;
    if (!task && !taskless) throw new Error("请先选择一个迭代任务。");
    if (task && this.running.has(task.id)) throw new Error("这个任务已有操作正在运行，请等它结束或先停止。");
    if (task && this.preview?.id === task.id && ["draft", "implement", "validate", "merge", "update"].includes(action)) throw new Error("请先停止候选预览。");
    if (exclusive || action === "settings") this.global = op;
    else if (task) this.running.set(task.id, op);
    const job = Promise.resolve().then(async () => {
      if (task) task.error = null;
      try { await handlers[action](); }
      catch (error) {
        if (task) task.error = controller.signal.aborted ? "操作已停止，可以继续。" : error.message;
        throw error;
      } finally { await this.save(); }
    });
    op.promise = job;
    try { await job; } finally {
      if (this.global === op) this.global = null;
      for (const [id, entry] of this.running) if (entry === op) this.running.delete(id);
    }
  }

  async shutdown() {
    for (const entry of this.asking.values()) entry.controller.abort();
    await Promise.all([...this.asking.values()].map((entry) => entry.promise.catch(() => {})));
    const operations = [...new Set([...this.running.values(), ...(this.global ? [this.global] : [])])];
    for (const op of operations) op.controller.abort();
    await Promise.all(operations.map((op) => op.promise?.catch(() => {})));
    await this.stopPreview();
  }

  /** 定时检查所有有 PR 的进行中任务：远程或冻结文件有变化时同步。一个任务出错不影响其他任务。 */
  async checkDrift() {
    await this.ready;
    const idle = (task) => !this.global && !this.state.updatePending && !this.running.has(task.id) && this.preview?.id !== task.id;
    for (const task of this.state.tasks.filter((item) => item.pr && !terminal.has(item.status))) {
      if (!idle(task)) continue;
      try {
        const prior = task.sha;
        const cwd = this.workspace(task);
        const remote = await this.hub(task).api("/pulls/" + task.pr);
        const [local, changes] = remote.state === "open" && !remote.merged ? await Promise.all([
          this.head(task), task.freeze && this.git(cwd, "status", "--porcelain", "--", ...this.frozenPaths(task)),
        ]) : [null, null];
        if (!idle(task) || task.sha !== prior || terminal.has(task.status)) continue;
        if (changes || local !== prior || remote.head?.sha !== prior || remote.state !== "open" || remote.merged) await this.perform("sync", { id: task.id });
      } catch { /* 下次定时检查再试 */ }
    }
  }

  async bind(path) {
    if (this.state.tasks.some((task) => !terminal.has(task.status) || task.outbox.length)) throw new Error("请先完成当前任务及其 GitHub 同步。");
    const location = await realpath(message(path, 2000));
    const root = await realpath(await this.git(location, "rev-parse", "--show-toplevel"));
    const remoteNames = (await this.git(root, "remote")).split(/\r?\n/).filter(Boolean).sort((left, right) => Number(right === "origin") - Number(left === "origin"));
    for (const remote of remoteNames) {
      const url = await this.git(root, "remote", "get-url", remote);
      const repository = githubRepository(url);
      if (!repository) continue;
      const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      if (pkg.name !== "autoresearch-desktop") throw new Error("请选择包含 AutoResearch 桌面应用的仓库根目录。");
      const main = await this.github(repository).connect();
      const binding = { path: root, repository, remote, main, https: url.startsWith("https:") };
      await this.fetch(binding);
      this.state.binding = binding;
      return;
    }
    throw new Error("仓库未配置 github.com 远程地址。");
  }

  updateSettings({ limit = this.state.retryLimit, runtime = this.state.runtime ?? "app-server", access = this.state.access ?? "full", parallel = this.parallel() }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20 || !["app-server", "sdk"].includes(runtime) || !["full", "restricted"].includes(access)) throw new Error("验证失败上限须为 1 到 20 次，并选择有效的运行时和 Agent 权限。");
    if (!Number.isInteger(parallel) || parallel < parallelLimit.min || parallel > parallelLimit.max) throw new Error(`同时运行的 Agent 数须为 ${parallelLimit.min} 到 ${parallelLimit.max}。`);
    this.state.parallel = parallel;
    this.agentGate.pump();
    this.state.retryLimit = limit;
    this.state.runtime = runtime;
    this.state.access = access;
  }

  credentials(binding) {
    return binding.https ? ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"] : [];
  }

  async fetch(binding, branch = binding.main) {
    const ref = `refs/remotes/${binding.remote}/${branch}`;
    return this.serialRepo(async () => {
      await this.git(binding.path, ...this.credentials(binding), "fetch", "--no-tags", binding.remote, `+refs/heads/${branch}:${ref}`);
      return this.git(binding.path, "rev-parse", ref);
    });
  }

  async create(input, revertTarget, op) {
    const binding = this.state.binding;
    if (!binding) throw new Error("请先绑定源码仓库。");
    const attachments = attachmentMetadata(await this.resolveAttachments(input.attachmentIds));
    const title = message(input.title, 180), description = message(input.description) || (attachments.length ? "请参考需求附件。" : ""), criteria = message(input.criteria);
    if (!title || !description) throw new Error("请填写标题和需求描述。");
    const dirty = await this.git(binding.path, "status", "--porcelain");
    if (dirty && !input.base) throw new Error("源码仓库有未提交改动，请明确选择一个基线提交。");
    const base = input.base === "remote" || !input.base ? null : input.base;
    if (base !== null && !commitPattern.test(base)) throw new Error("基线必须是有效的提交号。");
    if (base) await this.git(binding.path, "cat-file", "-e", `${base}^{commit}`);
    const task = { ...binding, id: randomUUID(), title, description, criteria, base, sha: base, status: "draft", createdAt: now(), messages: [], verifications: [], outbox: [], failures: 0, ...(revertTarget ? { revertTarget } : {}) };
    if (attachments.length) task.attachments = attachments;
    this.state.tasks.unshift(task);
    // 新任务建 Issue 和 worktree 期间，它自己的其他操作要等这一步结束。
    if (op) this.running.set(task.id, op);
    await this.save();
    try { await this.setup(task); } catch (error) { task.error = error.message; throw error; }
  }

  async setup(task) {
    if (!task.base) {
      task.base = await this.fetch(task);
      task.sha = task.base;
      await this.save();
    }
    if (!task.number) {
      await this.git(task.path, "cat-file", "-e", `${task.base}:playwright.config.mjs`).catch(() => { throw new Error("这个基线没有 V1 场景测试底座。请先将应用迭代底座提交到 Git，再选择包含它的基线。可以放弃此草稿后重新选择。"); });
      const marker = `<!-- autoresearch-task:${task.id} -->`;
      const conditions = task.criteria.split(/\r?\n/).filter(Boolean).map((line) => `- [ ] ${line}`).join("\n") || "待整理";
      const issue = await this.hub(task).issue(task.title, `## 需求\n${task.description}\n\n## 验收条件\n${conditions}\n\n## 基线\n${task.base}\n\n由 AutoResearch 应用迭代创建\n${marker}`, marker);
      task.number = issue.number;
      task.issueUrl = issue.html_url;
      const slug = task.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 45) || "app-change";
      task.branch = `iterate/${task.number}-${slug}`;
      await this.save();
    }
    if (!task.worktreeReady) {
      const target = this.workspace(task);
      await mkdir(this.directory(task), { recursive: true });
      const checkedOut = await this.git(target, "branch", "--show-current").catch(() => null);
      if (checkedOut !== task.branch) await this.serialRepo(() => this.git(task.path, "worktree", "add", "-b", task.branch, target, task.base));
      task.worktreeReady = true;
      await this.save();
    }
  }

  async revert(task, op) {
    this.require(task, "merged", "anomaly");
    const binding = this.state.binding;
    if (!binding || binding.path !== task.path || binding.repository !== task.repository || !commitPattern.test(task.mergedSha ?? "")) throw new Error("当前绑定仓库没有可回退的合并。 ");
    const base = await this.fetch(binding);
    await this.git(binding.path, "merge-base", "--is-ancestor", task.mergedSha, base);
    await this.create({ base, title: `回退 #${task.number}：${task.title}`.slice(0, 180), description: `回退合并提交 ${task.mergedSha}（${task.prUrl}）。不改变远程主线，直到这次回退通过验证并获批准。`, criteria: "验证被回退的行为已恢复，保留之后的无关改动。" }, task.mergedSha, op);
  }

  async applyRevert(task) {
    if (!task.revertTarget || task.revertApplied) return;
    const cwd = this.workspace(task);
    const parents = (await this.git(cwd, "rev-list", "--parents", "-n", "1", task.revertTarget)).split(" ");
    try { await this.git(cwd, "revert", "--no-edit", ...(parents.length > 2 ? ["-m", "1"] : []), task.revertTarget); }
    catch (error) {
      await this.git(cwd, "revert", "--abort").catch(() => {});
      throw new Error(`无法自动回退，请先处理冲突或检查是否已回退：${error.message}`);
    }
    task.revertApplied = await this.head(task);
    await this.save();
  }

  queue(task, type, payload) { task.outbox.push({ id: randomUUID(), type, ...payload }); }
  audit(task, text) { if (task.pr) this.queue(task, "comment", { number: task.pr, text }); }
  labels(task) {
    for (const number of [task.number, task.pr].filter(Boolean)) this.queue(task, "label", { number, value: labelFor[task.status] ?? null });
  }

  async flush(task) {
    await this.save();
    const hub = this.hub(task);
    while (task.outbox.length) {
      const event = task.outbox[0];
      if (event.type === "comment") await hub.comment(event.number, event.text, `<!-- autoresearch-event:${event.id} -->`);
      if (event.type === "label") await hub.label(event.number, event.value);
      if (event.type === "status") await hub.status(event.sha, event.state, event.description);
      if (event.type === "body") await hub.api(`/pulls/${task.pr}`, { method: "PATCH", body: { body: event.body } });
      if (event.type === "close") await hub.api(event.path, { method: "PATCH", body: { state: "closed", ...(event.reason ? { state_reason: event.reason } : {}) } });
      task.outbox.shift();
      await this.save();
    }
  }

  async push(task, sha) {
    await this.git(this.workspace(task), ...this.credentials(task), "push", task.remote, `${sha}:refs/heads/${task.branch}`);
  }

  prBody(task) {
    const latest = task.verifications.at(-1);
    const trial = task.trial?.sha === task.sha ? this.trialSummary(task.trial) : "等待人工试用当前候选提交";
    return `Closes #${task.number}\n\n## 改了什么\n${task.summary || task.description}\n\n## 验收测试\n${this.acceptance(task)} · ${task.freeze ? `${task.freeze.hash}（确认于 ${task.freeze.at}）` : "待确认"}\n\n## 最近一次验证\n${latest ? this.verificationSummary(task, latest) : "等待验证"}\n\n## 人工试用\n${trial}`;
  }

  trialItems(task) {
    const items = (task.criteria ?? "").split(/\r?\n/).map((line) => line.replace(/^\s*(?:[-*]\s*(?:\[[ xX]\]\s*)?|\d+[.)、]\s*)/, "").trim()).filter(Boolean);
    return items.length ? items : [`需求已实现：${task.title}`];
  }

  trialSummary(trial) {
    const lines = trial.items.map(({ criterion, result, note }) => `- ${result === "pass" ? "✓" : "✗"} ${criterion}${note ? `\n  ${note}` : ""}`).join("\n");
    const summary = `${trial.passed ? "通过" : "未通过"} · ${trial.sha} · ${trial.at}\n预览：${trial.preview.realData ? "正式数据临时快照" : "示例数据"}，打开于 ${trial.preview.startedAt}\n${lines}${trial.note ? `\n\n备注：${trial.note}` : ""}`;
    return summary.length <= 24_000 ? summary : `${summary.slice(0, 24_000)}\n\n试用说明过长，完整记录可在本地任务中查看。`;
  }

  setCandidateSha(task, sha) {
    task.sha = sha;
    if (!task.trial || task.trial.sha === sha) return;
    this.audit(task, `人工试用已失效 · ${task.trial.sha} → ${sha}，请在预览中重新试用。`);
    task.trial = null;
    if (task.pr) this.queue(task, "body", { body: this.prBody(task) });
  }

  async recordTrial(task, { sha, results, note }) {
    await this.sync(task);
    this.require(task, "review");
    if (sha !== task.sha) throw new Error("候选提交已变化，请刷新后在预览中重新试用。");
    if (task.verifications.findLast((item) => item.sha === sha)?.result !== "success") throw new Error("请先让当前提交通过自动验证，再进行人工试用。");
    const session = (task.previews ?? []).findLast((item) => item.sha === sha);
    if (!session) throw new Error("请先打开预览，实际试用当前候选提交后再提交结果。只计入自动验证通过后打开的预览。");
    const criteria = this.trialItems(task);
    if (!Array.isArray(results) || results.length !== criteria.length) throw new Error("请为每一条验收条件填写试用结果。");
    const items = criteria.map((criterion, index) => {
      const entry = results[index] ?? {};
      const result = entry.result;
      const detail = message(entry.note, 1000);
      if (!["pass", "fail"].includes(result)) throw new Error(`请填写第 ${index + 1} 条的试用结果。`);
      if (result === "fail" && !detail) throw new Error(`第 ${index + 1} 条未通过，请写明实际看到的问题。`);
      return { criterion, result, note: detail };
    });
    const passed = items.every((item) => item.result === "pass");
    const trial = { sha, at: now(), passed, items, note: message(note, 2000), preview: { startedAt: session.startedAt, realData: session.realData } };
    task.trial = trial;
    task.trials = [...(task.trials ?? []).slice(-19), trial];
    this.audit(task, `人工试用${passed ? "通过" : "未通过"}\n\n${this.trialSummary(trial)}`);
    if (!passed) {
      const problems = items.filter((item) => item.result === "fail").map((item) => `- 条件：${item.criterion}\n  实际：${item.note}`).join("\n");
      const feedback = `人工试用未通过（提交 ${sha.slice(0, 10)}）。请修复以下问题，修复后仍需重新试用：\n${problems}${trial.note ? `\n备注：${trial.note}` : ""}`;
      this.addMessage(task, "user", feedback);
      task.pendingFeedback = [...(task.pendingFeedback ?? []), feedback];
    }
    this.queue(task, "body", { body: this.prBody(task) });
    await this.flush(task);
  }

  async publish(task) {
    await this.push(task, task.sha);
    if (!task.pr) {
      const pr = await this.hub(task).pull(task, this.prBody(task));
      task.pr = pr.number;
      task.prUrl = pr.html_url;
      await this.save();
    }
    this.queue(task, "body", { body: this.prBody(task) });
    this.labels(task);
    await this.flush(task);
  }

  require(task, ...states) {
    if (!states.includes(task.status)) throw new Error("当前任务状态不支持此操作，请刷新后重试。");
  }

  addMessage(task, role, text, attachments = [], extra = {}) {
    const entry = { id: randomUUID(), role, text, at: now(), ...(attachments.length ? { attachments } : {}), ...extra };
    task.messages.push(entry);
    return entry;
  }

  async activity(task, kind, text) {
    if (!text) return;
    task.events = [...(task.events ?? []).slice(-119), { kind, text: message(text, 800), at: now() }];
    await this.save();
  }

  requestAgentApproval(task, card, signal) {
    if (signal.aborted) return false;
    return new Promise((resolve) => {
      const key = card.id;
      const abort = () => finish(false);
      const timer = setTimeout(abort, 5 * 60_000);
      const finish = (approve) => {
        if (!this.approvals.delete(key)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        resolve(approve);
      };
      this.approvals.set(key, { card: { ...card, taskId: task.id }, finish });
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  async decideAgentApproval({ id, approvalId, approve }) {
    const entry = this.approvals.get(approvalId);
    if (!entry || entry.card.taskId !== id || typeof approve !== "boolean") throw new Error("此审批已结束或不属于当前任务。");
    entry.finish(approve);
    const operation = { command: "命令", patch: "文件补丁", permissions: "本回合附加权限" }[entry.card.kind];
    await this.activity(this.task(id), "agent", `${approve ? "用户批准" : "用户拒绝"} · ${operation}`);
  }

  async addFeedback(id, text, attachmentIds) {
    const task = this.task(id);
    const acceptsFeedback = () => !this.state.updatePending && ["draft", "spec", "implementing", "verifying", "review"].includes(task.status)
      && (!this.operation(task) || ["draft", "implement"].includes(this.operation(task).name));
    if (!acceptsFeedback()) throw new Error("当前任务状态无法添加意见。");
    const attachments = attachmentMetadata(await this.resolveAttachments(attachmentIds));
    if (!acceptsFeedback()) throw new Error("任务状态已变化，请刷新后再添加意见。");
    const feedback = message(text) || (attachments.length ? "请参考我补充的附件。" : "");
    if (!feedback) throw new Error("请填写补充要求。");
    this.addMessage(task, "user", feedback, attachments);
    task.pendingFeedback = [...(task.pendingFeedback ?? []), feedback];
    await this.save();
  }

  async ask(id, text, attachmentIds) {
    const task = this.task(id);
    if (this.state.updatePending) throw new Error("本地更新正在进行，请稍后再提问。");
    if (this.asking.has(task.id)) throw new Error("答疑 Agent 还在回答上一个问题，请稍候。");
    const attachments = attachmentMetadata(await this.resolveAttachments(attachmentIds));
    const question = message(text) || (attachments.length ? "请看我补充的附件。" : "");
    if (!question) throw new Error("请填写问题或补充要求。");
    if (this.asking.has(task.id)) throw new Error("答疑 Agent 还在回答上一个问题，请稍候。");
    const entry = this.addMessage(task, "user", question, attachments, { channel: "ask" });
    const controller = new AbortController();
    const job = { controller };
    this.asking.set(task.id, job);
    const saved = this.save();
    job.promise = saved.then(() => this.answer(task, entry, controller.signal)).finally(() => { if (this.asking.get(task.id) === job) this.asking.delete(task.id); });
    void job.promise.catch(() => {});
    await saved;
  }

  async answer(task, entry, signal) {
    const reply = (text, extra) => this.addMessage(task, "helper", text, [], { replyTo: entry.id, ...extra });
    try {
      if (!this.assistant) throw new Error("当前环境没有可用的答疑 Agent。");
      const files = entry.attachments?.length ? await this.resolveAttachments(entry.attachments.map(({ id }) => id)) : [];
      const latest = task.verifications.at(-1);
      const stream = this.streams.get(task.id) ?? "";
      const prompt = assistantPrompt(task, { question: entry.text, stream, verification: latest ? this.verificationSummary(task, latest) : "" }) + localAttachmentPrompt(files);
      const cwd = task.worktreeReady && await realpath(this.workspace(task)).catch(() => null) ? this.workspace(task) : task.path;
      const result = await withIterationEnvironment((env) => this.assistant(prompt, { env, workingDirectory: cwd, signal, imagePaths: files.filter((file) => file.mediaType).map((file) => file.path) }));
      if (signal.aborted) throw new Error("已停止回答。");
      const { answer, forward } = parseAssistantReply(result?.finalResponse ?? result);
      if (!answer) throw new Error("答疑 Agent 没有返回回答。");
      if (forward && acceptsForward(task)) {
        this.queueForward(task, entry, forward);
        reply(answer, { forwarded: true });
      } else reply(answer, forward ? { suggestion: forward } : {});
    } catch (error) {
      const reason = signal.aborted ? "已停止回答。" : error.message;
      // 答疑失败时不丢掉用户的要求：任务未结束就按原文排队给主 Agent，与以前的行为一致。
      if (!signal.aborted && acceptsForward(task)) {
        this.queueForward(task, entry, entry.text);
        reply(`答疑 Agent 没能回答：${reason}\n原消息已转交主 Agent，会在下一轮处理。`, { failed: true, forwarded: true });
      } else reply(`答疑 Agent 没能回答：${reason}`, { failed: true });
    } finally { await this.save(); }
  }

  queueForward(task, entry, text) {
    task.pendingFeedback = [...(task.pendingFeedback ?? []), `用户在对话中提出（由答疑 Agent 整理）：\n${text}`];
    entry.forwarded = now();
  }

  async forward(id, messageId) {
    const task = this.task(id);
    const entry = task.messages.find((item) => item.id === messageId && item.role === "user" && item.channel === "ask");
    if (!entry) throw new Error("找不到这条消息。");
    if (!acceptsForward(task)) throw new Error("主 Agent 不会再运行这个任务，有新要求请新建迭代任务。");
    if (entry.forwarded) throw new Error("这条消息已经转交过。");
    this.queueForward(task, entry, entry.text);
    await this.save();
  }

  consumeFeedback(task, text) {
    const feedback = [text, ...(task.pendingFeedback ?? [])].filter(Boolean).join("\n\n");
    if (task.pendingFeedback?.length) for (const entry of task.messages) if (entry.forwarded && !entry.delivered) entry.delivered = now();
    task.pendingFeedback = [];
    return feedback;
  }

  prompt(task, phase, { history = "", feedback = "", access = "full" } = {}) {
    const dir = this.acceptance(task);
    const check = `node scripts/iteration-check.mjs ${dir}`;
    const head = `你在 AutoResearch 应用迭代任务 #${task.number} 的 worktree 中。先读仓库根目录的 AGENTS.md（项目结构、测试约定、以往经验），需要时使用 .agents/skills 里的技能。不要执行 git commit、push 或 GitHub 操作，这些由平台完成。\n标题：${task.title}\n需求：${task.description}\n验收条件：${task.criteria || "请根据需求明确"}\n`;
    const spec = `本阶段只将验收条件写成测试，只能改 ${dir}/ 下的文件（不要改 AGENTS.md 或其他代码）。按技能 write-acceptance-test 写：单元测试以 .test.mjs 结尾，Playwright 场景以 .spec.mjs 或 .spec.ts 结尾，复用 tests/e2e 的示例数据和启动辅助工具。` +
      (access === "full" ? `写完后运行 \`${check} --expect-fail\`，确认测试在功能实现前会失败，且失败原因是断言不成立，而不是语法、导入或选择器写错。如果测试已经通过，说明它没测到新需求，要改测试。` : "");
    const implement = `实现改动并修复验证问题。不要修改这些已冻结的路径：${this.frozenPaths(task).join("、")}。` +
      (access === "full" ? `结束前运行 \`${check}\`，直到通过；改了界面就按技能 check-ui-change 查看截图。平台之后还会做完整验证（单元测试、构建、全部场景测试含历次验收），验证失败时按技能 fix-validation-failure 处理。如果这轮踩到了以后值得记住的坑，在 AGENTS.md「经验记录」末尾按格式追加一条。` : "");
    return head + (phase === "spec" ? spec : implement) + `\n近期讨论：\n${history}\n本轮补充：\n${feedback || "无"}\n完成后简要说明文件改动、你运行过的检查和结果。`;
  }

  async agentTurn(task, phase, feedback) {
    const op = this.operation(task);
    const signal = this.signal(task);
    const release = await this.agentGate.acquire(signal, async () => {
      if (op) op.waiting = "agent";
      await this.activity(task, "agent", `排队：已有 ${this.parallel()} 个任务的 Agent 在运行，前面的结束后开始`);
    });
    if (op) op.waiting = null;
    try { await this.runAgentTurn(task, phase, feedback, signal); }
    finally { release(); this.streams.delete(task.id); }
  }

  async runAgentTurn(task, phase, feedback, signal) {
    const runtime = this.state.runtime ?? "app-server";
    const thread = mainThread(task.messages).slice(-8);
    const history = thread.map((item) => `${item.role}：${item.text}`).join("\n");
    const access = this.state.access ?? "full";
    const forwarded = task.messages.slice(-12).filter((entry) => entry.channel === "ask" && entry.forwarded);
    const groups = [task.attachments, ...thread.map((entry) => entry.attachments), ...forwarded.map((entry) => entry.attachments)].filter((group) => group?.length);
    const files = new Map();
    for (const group of groups) {
      for (const file of await this.resolveAttachments(group.map(({ id }) => id))) files.set(file.id, file);
    }
    const attachments = [...files.values()];
    const prompt = this.prompt(task, phase, { history, feedback, access }) + localAttachmentPrompt(attachments);
    await this.activity(task, "agent", `开始 ${runtime === "app-server" ? "App Server" : "旧 SDK"} 回合`);
    const result = await withIterationEnvironment((env) => this.agent(prompt, { runtime, access, env, workingDirectory: this.workspace(task), signal, threadId: runtime === "app-server" ? task.appServerThreadId : task.threadId,
      imagePaths: attachments.filter((file) => file.mediaType).map((file) => file.path),
      onThread: async (threadId) => { task[runtime === "app-server" ? "appServerThreadId" : "threadId"] = threadId; await this.save(); },
      onApproval: (card, signal) => this.requestAgentApproval(task, card, signal),
      dismissApproval: (id) => this.approvals.get(id)?.finish(false),
      onDelta: (text) => { if (text) this.streams.set(task.id, text); else this.streams.delete(task.id); },
      onEvent: async ({ type, item }) => {
        if (item?.type === "command_execution" && ["item.started", "item.completed"].includes(type)) await this.activity(task, "agent", `${type === "item.started" ? "开始" : `结束（${item.exit_code ?? "—"}）`} · ${item.command}`);
        if (item?.type === "file_change" && type === "item.completed") await this.activity(task, "agent", item.changes.map(({ kind, path }) => `${kind} ${path}`).join("\n"));
      },
    }));
    if (signal.aborted) throw new Error("操作已停止。");
    const summary = message(result?.finalResponse ?? result, 4000) || "已完成本轮改动。";
    this.addMessage(task, "agent", summary);
    task.summary = summary;
  }

  async mergeInProgress(task) {
    return Boolean(await this.git(this.workspace(task), "rev-parse", "-q", "--verify", "MERGE_HEAD").catch(() => ""));
  }

  /**
   * 实现阶段每轮开始前把最新主线合进任务分支。
   * 返回 null（已包含主线）、{ merged }（合并成功）、{ conflict, mainHead }（有冲突，交给 Agent 解决）或 { skipped }。
   */
  async integrateMain(task) {
    const cwd = this.workspace(task);
    if (task.mergeConflict && await this.mergeInProgress(task)) return { conflict: task.mergeConflict.files, mainHead: task.mergeConflict.mainHead };
    task.mergeConflict = null;
    let mainHead;
    try { mainHead = await this.fetch(task); }
    catch (error) { return { skipped: `无法获取最新主线（${error.message.split("\n")[0]}），这一轮先不合入。` }; }
    try { await this.git(cwd, "merge-base", "--is-ancestor", mainHead, "HEAD"); task.mainChanged = null; return null; } catch { /* 主线有新提交 */ }
    if (await this.git(cwd, "status", "--porcelain")) return { skipped: "工作目录有未提交改动，这一轮先不合入主线。" };
    try { await this.git(cwd, "merge", "--no-edit", mainHead); }
    catch (error) {
      const files = (await this.git(cwd, "diff", "--name-only", "--diff-filter=U")).split(/\r?\n/).filter(Boolean);
      if (!files.length) { await this.git(cwd, "merge", "--abort").catch(() => {}); throw error; }
      task.mergeConflict = { mainHead, files, at: now() };
      task.mainChanged = null;
      await this.activity(task, "agent", `合入主线 ${mainHead.slice(0, 10)} 有冲突：${files.join("、")}。交给 Agent 解决。`);
      this.audit(task, `合入主线 ${mainHead} 有冲突，交给 Agent 解决：\n${files.map((file) => `- ${file}`).join("\n")}`);
      await this.save();
      return { conflict: files, mainHead };
    }
    this.setCandidateSha(task, await this.head(task));
    task.mainChanged = null;
    await this.activity(task, "agent", `已合入主线 ${mainHead.slice(0, 10)}`);
    this.audit(task, `已合入主线 ${mainHead}`);
    await this.save();
    return { merged: mainHead };
  }

  integrationInstruction(integration) {
    if (integration?.conflict) return `平台把最新主线 ${integration.mainHead} 合进本任务分支时有冲突（主线上有其他任务合并的改动），冲突文件：\n${integration.conflict.map((file) => `- ${file}`).join("\n")}\n请先解决这些冲突：保留主线和本任务双方的改动意图，删掉所有冲突标记（<<<<<<<、=======、>>>>>>>）。不要执行 git commit 或 git merge --abort，平台会完成合并提交。解决后再做本轮的其他工作。`;
    if (integration?.merged) return `平台已把最新主线 ${integration.merged} 合进本任务分支（包含其他任务合并的改动）。请确认本任务的改动和这些改动一起仍然正确。`;
    return "";
  }

  async commit(task, phase) {
    const cwd = this.workspace(task);
    await this.git(cwd, "add", "-A");
    if (await this.mergeInProgress(task)) {
      const check = await this.git(cwd, "diff", "--cached", "--check").then(() => "", (error) => error.message);
      const leftovers = check.split(/\r?\n/).filter((line) => /conflict marker/i.test(line));
      if (leftovers.length) {
        // 不要 git reset：它会清掉 MERGE_HEAD，把带冲突标记的文件变成普通提交。
        throw new Error(`合入主线的冲突还没有解决干净，请让 Agent 继续处理：\n${leftovers.slice(0, 20).join("\n")}`);
      }
    }
    const changes = (await this.git(cwd, "diff", "--cached", "--name-only", "--no-renames", "-z")).split("\0").filter(Boolean);
    if (phase === "spec" && changes.some((file) => !file.startsWith(`${this.acceptance(task)}/`))) {
      await this.git(cwd, "restore", "--staged", "--", ".");
      throw new Error("验收阶段只能提交验收测试目录。请让 Agent 整理越界改动后重试。");
    }
    const merging = await this.mergeInProgress(task);
    if (changes.length || merging) {
      const summary = task.summary.split(/\r?\n/).find((line) => line.trim())?.slice(0, 80) || task.title;
      await this.git(cwd, "commit", "-m", `iter #${task.number}: ${merging ? `合入主线并解决冲突；${summary}` : summary}`);
    }
    if (merging) {
      this.audit(task, `已解决与主线 ${task.mergeConflict?.mainHead ?? ""} 的冲突`);
      task.mergeConflict = null;
    }
    this.setCandidateSha(task, await this.head(task));
    await this.save();
  }

  async draft(task, text, attachmentIds) {
    this.require(task, "draft", "spec");
    await this.sync(task);
    this.require(task, "draft", "spec");
    const attachments = attachmentMetadata(await this.resolveAttachments(attachmentIds));
    const userText = message(text) || (attachments.length ? "请参考我补充的附件。" : "");
    if (userText) this.addMessage(task, "user", userText, attachments);
    const feedback = this.consumeFeedback(task, userText);
    const before = await this.head(task);
    await this.save();
    await this.agentTurn(task, "spec", feedback);
    const directChanges = await this.git(this.workspace(task), "diff", "--name-only", "--no-renames", "-z", before, "HEAD");
    if (directChanges.split("\0").filter(Boolean).some((file) => !file.startsWith(`${this.acceptance(task)}/`))) throw new Error("验收阶段检测到测试目录外的提交。请整理这些改动后继续。");
    if (!(await acceptanceFiles(join(this.workspace(task), this.acceptance(task)))).length) throw new Error("Agent 尚未生成验收测试。");
    await this.commit(task, "spec");
    if (task.sha === task.base) throw new Error("验收测试需要提交到任务分支。");
    task.freeze = null;
    task.status = "spec";
    if (feedback) this.audit(task, `验收测试修改意见\n\n${feedback}`);
    await this.publish(task);
  }

  async synchronizeHead(task) {
    if (!(await this.checkRemote(task))) return false;
    const sha = await this.head(task);
    if (sha !== task.approval?.sha && task.approval) {
      this.audit(task, `批准已失效 · ${task.approval.sha} → ${sha}`);
      task.approval = null;
      task.status = "review";
      this.labels(task);
    }
    this.setCandidateSha(task, sha);
    if (task.freeze && (await this.tree(task, sha)) !== task.freeze.hash) {
      const changed = await this.git(this.workspace(task), "diff", "--name-status", task.freeze.sha, sha, "--", ...this.frozenPaths(task));
      this.audit(task, `验收冻结已失效 · ${task.freeze.sha} → ${sha}\n\n${changed}`);
      task.freeze = null;
      task.approval = null;
      task.status = "spec";
      this.queue(task, "body", { body: this.prBody(task) });
      this.labels(task);
    }
    if (task.freeze) {
      const cwd = this.workspace(task);
      const changed = await this.git(cwd, "status", "--porcelain", "--", ...this.frozenPaths(task));
      if (changed) {
        this.audit(task, `验收冻结已失效 · worktree 中的验收文件已变化\n\n${changed}`);
        if (task.approval) this.audit(task, "批准已失效 · 冻结验收文件已变化。");
        task.freeze = null;
        task.approval = null;
        task.status = "spec";
        this.queue(task, "body", { body: this.prBody(task) });
        this.labels(task);
      }
    }
    return true;
  }

  async checkRemote(task, pull) {
    if (!task.pr) return true;
    const pr = pull ?? await this.hub(task).api(`/pulls/${task.pr}`);
    if (pr.merged) {
      if (task.mergeReceipt && task.mergeReceipt.head === pr.head?.sha && task.mergeReceipt.sha === pr.merge_commit_sha) await this.finishMerged(task, pr.merge_commit_sha);
      else {
        task.status = "anomaly";
        task.mergedSha = pr.merge_commit_sha;
        task.approval = null;
        task.error = "远程 PR 已合并，但没有与该提交匹配的平台批准和合并回执。请人工检查。";
        this.audit(task, task.error);
        this.labels(task);
      }
      return false;
    }
    if (pr.state !== "open") {
      task.status = "abandoned";
      task.approval = null;
      this.labels(task);
      return false;
    }
    const local = await this.head(task);
    if (pr.head.sha === local) return true;
    const remote = await this.fetch(task, task.branch);
    const cwd = this.workspace(task);
    try { await this.git(cwd, "merge-base", "--is-ancestor", remote, local); return true; }
    catch {
      if (task.approval) {
        this.audit(task, `批准已失效 · 远程分支更新至 ${remote}`);
        task.approval = null;
        task.status = "review";
        this.labels(task);
      }
      if (await this.git(cwd, "status", "--porcelain")) throw new Error("远程分支已更新，且任务 worktree 有未提交改动。请保留并处理本地改动后同步。");
      await this.git(cwd, "merge", "--ff-only", remote).catch(() => { throw new Error("本地和远程任务分支已分叉，请处理分叉后同步。"); });
      return true;
    }
  }

  async sync(task) {
    if (!terminal.has(task.status)) {
      await this.setup(task);
      try { await this.synchronizeHead(task); } finally { await this.flush(task); }
      if (!terminal.has(task.status) && task.sha !== task.base && !task.pr) await this.publish(task);
    }
    if (task.status === "abandoned" && task.pr) await this.checkClosedMerge(task);
    await this.flush(task);
    if (["merged", "abandoned"].includes(task.status)) await this.cleanup(task);
  }

  async refresh(task) {
    const prior = task.sha;
    await this.sync(task);
    if (task.sha !== prior && ["review", "implementing"].includes(task.status) && task.freeze && !this.preview && !await this.git(this.workspace(task), "status", "--porcelain")) {
      await this.push(task, task.sha);
      await this.validate(task);
    }
  }

  async confirm(task, sha) {
    await this.sync(task);
    this.require(task, "spec");
    if (!task.pr || sha !== task.sha || await this.git(this.workspace(task), "status", "--porcelain")) throw new Error("候选测试已变化，请刷新并重新审阅。");
    const hash = await this.tree(task, sha);
    if (!hash || !(await acceptanceFiles(join(this.workspace(task), this.acceptance(task)))).length) throw new Error("此提交没有可确认的验收测试。");
    await this.push(task, sha);
    task.freeze = { sha, hash, at: now() };
    task.status = "implementing";
    task.failures = 0;
    this.audit(task, `确认验收 · ${sha} · 冻结哈希 ${hash}`);
    this.queue(task, "body", { body: this.prBody(task) });
    this.labels(task);
    await this.flush(task);
  }

  async implement(task, text, attachmentIds) {
    await this.sync(task);
    this.require(task, "implementing", "review");
    if (!task.freeze) throw new Error("请先确认验收测试。");
    if (task.revertTarget && !task.revertApplied) {
      if (await this.git(this.workspace(task), "status", "--porcelain")) throw new Error("回退要求干净的候选工作目录。");
      await this.applyRevert(task);
      this.setCandidateSha(task, await this.head(task));
      await this.publish(task);
      if (await this.synchronizeHead(task) && task.status !== "spec") await this.validate(task);
      else await this.flush(task);
      return;
    }
    const attachments = attachmentMetadata(await this.resolveAttachments(attachmentIds));
    const userText = message(text) || (attachments.length ? "请参考我补充的附件。" : "");
    if (userText) this.addMessage(task, "user", userText, attachments);
    const behind = Boolean(task.mainChanged || task.mergeConflict);
    const feedback = this.consumeFeedback(task, userText);
    if (task.status === "review" && !feedback && !behind) throw new Error("请输入返工意见。");
    if (feedback) this.audit(task, `修改意见\n\n${feedback}`);
    task.status = "implementing";
    task.failures = 0;
    this.labels(task);
    await this.flush(task);
    let instruction = feedback;
    while (task.failures < this.state.retryLimit) {
      const integration = await this.integrateMain(task);
      if (integration?.skipped) await this.activity(task, "agent", integration.skipped);
      instruction = [instruction, this.integrationInstruction(integration)].filter(Boolean).join("\n\n");
      await this.agentTurn(task, "implement", instruction);
      await this.commit(task, "implement");
      await this.publish(task);
      if (!(await this.synchronizeHead(task)) || task.status === "spec") { await this.flush(task); return; }
      const result = await this.validate(task);
      if (result.result === "interrupted" || task.failures >= this.state.retryLimit) return;
      if (result.result === "success" && !task.pendingFeedback?.length) return;
      const log = result.steps.at(-1)?.logFile;
      const snippet = log && result.result === "failure" ? (await readFile(join(this.directory(task), "verify", result.folder, log), "utf8")).slice(-14_000) : result.error;
      const feedback = this.consumeFeedback(task);
      if (feedback) this.audit(task, `修改意见\n\n${feedback}`);
      task.status = "implementing";
      this.labels(task);
      await this.flush(task);
      const failed = result.steps.at(-1);
      const failure = result.result === "failure" ? `平台验证失败 #${result.id}，提交 ${result.sha}，失败步骤：${failed?.name ?? "未知"}（${failed?.command ?? ""}）。请修复。\n完整日志和截图目录：${join(this.directory(task), "verify", result.folder)}\n日志末尾：\n${snippet ?? ""}` : "";
      instruction = [feedback, failure].filter(Boolean).join("\n\n");
    }
  }

  verificationSummary(task, record) {
    const resultName = { success: "通过", failure: "失败", pending: "进行中", interrupted: "中断" }[record.result];
    return `验证 #${record.id} · ${record.sha} · ${resultName}\n${record.steps.map((step) => `${step.name} ${step.exitCode === 0 ? "✓" : `失败 (${step.exitCode})`} · ${(step.durationMs / 1000).toFixed(1)}s`).join("\n")}\n${record.error || ""}\n完整日志与截图：userData/iterations/${task.number}/verify/${record.folder}/`;
  }

  async validate(task) {
    if (task.sha !== await this.head(task)) throw new Error("候选提交已变化，请先同步。");
    if (!task.freeze || await this.tree(task, task.sha) !== task.freeze.hash) throw new Error("验收冻结已失效，请重新确认。");
    if (await this.git(this.workspace(task), "status", "--porcelain")) throw new Error("验证要求候选 worktree 没有未提交改动。");
    const id = task.verifications.length + 1;
    const record = { id, sha: task.sha, folder: String(id).padStart(3, "0"), result: "pending", steps: [], screenshots: [], startedAt: now() };
    const output = join(this.directory(task), "verify", record.folder);
    await mkdir(output, { recursive: true });
    task.status = "verifying";
    task.verifications.push(record);
    this.queue(task, "status", { sha: record.sha, state: "pending", description: `AutoResearch 验证 #${id}` });
    const op = this.operation(task);
    const signal = this.signal(task);
    let release = null;
    try {
      await this.flush(task);
      // 验证要安装依赖、构建并启动 Electron，同一时间只跑一个，其余排队。
      release = await this.verifyGate.acquire(signal, async () => {
        if (op) op.waiting = "verify";
        record.queued = true;
        await this.activity(task, "verify", "排队：等待其他任务的验证结束");
      });
      if (op) op.waiting = null;
      record.queued = false;
    } catch (error) {
      if (op) op.waiting = null;
      record.queued = false;
      record.result = "interrupted";
      record.finishedAt = now();
      task.status = "review";
      this.queue(task, "status", { sha: record.sha, state: "error", description: "验证未启动，可重试" });
      this.audit(task, this.verificationSummary(task, record));
      this.labels(task);
      throw error;
    }
    try {
      record.result = await this.verify({ workspace: this.workspace(task), source: task.path, acceptance: this.acceptance(task), output, signal, onProgress: (step) => this.activity(task, "verify", step), onStep: async (step) => { record.steps.push(step); await this.save(); } });
      if (record.sha !== await this.head(task) || await this.git(this.workspace(task), "status", "--porcelain")) throw new Error("验证期间候选代码发生变化，结果无效。");
    } catch (error) {
      record.result = signal.aborted ? "interrupted" : "failure";
      record.error = error.message;
    } finally { release(); }
    record.finishedAt = now();
    try { record.screenshots = await collectValidationScreenshots(join(output, "screenshots")); }
    catch (error) { record.error = [record.error, `无法读取验证截图：${error.message}`].filter(Boolean).join("\n"); }
    task.failures = record.result === "failure" ? task.failures + 1 : 0;
    task.status = "review";
    this.queue(task, "status", { sha: record.sha, state: record.result === "interrupted" ? "error" : record.result, description: `AutoResearch 验证 #${id}` });
    this.audit(task, this.verificationSummary(task, record));
    this.queue(task, "body", { body: this.prBody(task) });
    this.labels(task);
    await this.flush(task);
    return record;
  }

  async validateOnly(task) {
    await this.sync(task);
    this.require(task, "implementing", "review");
    await this.push(task, task.sha);
    await this.validate(task);
  }

  async approve(task, sha) {
    await this.sync(task);
    this.require(task, "review");
    const record = task.verifications.findLast((item) => item.sha === task.sha);
    const remote = await this.hub(task).api(`/pulls/${task.pr}`);
    if (remote.merged) { await this.checkRemote(task, remote); await this.flush(task); return; }
    if (!task.freeze || remote.state !== "open" || sha !== task.sha || remote.head.sha !== sha || record?.result !== "success" || !(await this.hub(task).verified(sha)) || await this.git(this.workspace(task), "status", "--porcelain")) throw new Error("当前 PR 提交必须通过验证，且与已确认的验收测试一致。");
    if (task.trial?.sha !== sha || !task.trial.passed) throw new Error("请先在预览中试用当前提交，并提交全部通过的人工试用结果。");
    task.approval = { sha, record: record.id, trial: task.trial.at, at: now() };
    task.status = "approved";
    this.audit(task, `批准合并 ${sha}，验证记录 #${record.id}，人工试用 ${task.trial.at}`);
    this.labels(task);
    await this.flush(task);
  }

  async merge(task) {
    await this.sync(task);
    this.require(task, "approved");
    if (this.preview?.id === task.id) throw new Error("请先停止预览版。");
    const cwd = this.workspace(task);
    if (await this.git(cwd, "status", "--porcelain")) throw new Error("候选 worktree 存在未提交改动。");
    task.status = "merging";
    await this.save();
    try {
      const approval = task.approval;
      const record = task.verifications.findLast((entry) => entry.sha === approval.sha);
      if (record?.id !== approval.record || record.result !== "success") throw new Error("找不到获批准的成功验证记录。");
      if (task.trial?.sha !== approval.sha || !task.trial.passed || task.trial.at !== approval.trial) throw new Error("找不到与批准提交匹配的人工试用记录。请重新试用后批准。");
      const mainHead = await this.fetch(task);
      try { await this.git(cwd, "merge", "--no-edit", mainHead); }
      catch (error) {
        const files = await this.git(cwd, "diff", "--name-only", "--diff-filter=U");
        if (files) await this.git(cwd, "merge", "--abort");
        if (files) task.mainChanged = { sha: mainHead, at: now(), conflict: true };
        throw new Error(files ? `更新主线时发生冲突：\n${files}\n点「要求再改」，Agent 会在下一轮合入主线并解决冲突，然后重新验证。` : error.message);
      }
      const sha = await this.head(task);
      if (sha !== approval.sha) {
        this.setCandidateSha(task, sha);
        this.audit(task, `批准已失效 · 更新主线后提交变为 ${sha}，验证通过后请重新试用并批准。`);
        task.approval = null;
        task.status = "review";
        await this.publish(task);
        if (!(await this.synchronizeHead(task)) || task.status === "spec") { await this.flush(task); return; }
        await this.validate(task);
        return;
      }
      if (mainHead !== await this.fetch(task)) throw new Error("主线已更新，请重新审阅后再合并。");
      const hub = this.hub(task);
      const pr = await hub.api(`/pulls/${task.pr}`);
      if (pr.merged) { await this.checkRemote(task, pr); await this.flush(task); return; }
      if (pr.state !== "open" || pr.head.sha !== approval.sha || await this.head(task) !== approval.sha || await this.tree(task, approval.sha) !== task.freeze.hash || await this.git(cwd, "status", "--porcelain") || !(await hub.verified(approval.sha))) throw new Error("合并前提交、验收冻结或验证状态已变化。");
      if (this.signal(task).aborted) throw new Error("操作已停止。");
      const merged = await hub.merge(task.pr, approval.sha);
      if (!merged?.merged || !commitPattern.test(merged.sha)) throw new Error("GitHub 尚未确认合并，请同步任务检查状态。");
      task.mergeReceipt = { head: approval.sha, sha: merged.sha, approval };
      await this.save();
      await this.finishMerged(task, merged.sha);
      if (this.installer && !this.global && this.running.size <= 1 && !this.preview) {
        const packaging = { name: "packageUpdate", controller: new AbortController() };
        this.global = packaging;
        try { await this.packageUpdate(task); }
        catch (error) { task.error = `已合并 · 安装包流程未完成：${error.message}`; }
        finally { if (this.global === packaging) this.global = null; }
      }
    } catch (error) {
      if (!terminal.has(task.status) && task.status !== "spec" && !task.mergeReceipt) {
        if (task.approval) this.audit(task, `批准已失效 · 合并中止 · ${error.message}`);
        task.status = "review";
        task.approval = null;
        this.labels(task);
        await this.save();
        await this.flush(task).catch(() => {});
      }
      throw error;
    }
  }

  async finishMerged(task, sha) {
    task.status = "merged";
    task.mergedSha = sha;
    this.audit(task, `已合并 · ${sha}`);
    // 其他进行中的任务基于旧主线：下一轮开始前合入新主线，合并前也会再合一次并重新验证。
    for (const other of this.state.tasks) {
      if (other === task || terminal.has(other.status) || !other.worktreeReady) continue;
      other.mainChanged = { number: task.number, title: task.title, sha, at: now() };
      await this.activity(other, "agent", `主线已合入 #${task.number}「${task.title}」。下一轮开始前会把新主线合并进来。`);
    }
    this.queue(task, "close", { path: `/issues/${task.number}`, reason: "completed" });
    this.labels(task);
    await this.flush(task);
    await this.cleanup(task);
  }

  async cleanup(task) {
    if (this.preview?.id === task.id) await this.stopPreview();
    if (task.number) {
      const folders = await readdir(this.directory(task)).catch((error) => { if (error.code !== "ENOENT") throw error; return []; });
      for (const folder of folders.filter((name) => /^(?:preview|preview-[a-f0-9-]{36})$/.test(name))) await this.removePreview(task, folder);
    }
    if (!task.branch) return;
    if (!/^iterate\/\d+-[a-z0-9-]+$/.test(task.branch)) throw new Error("任务分支名称无效，已保留供检查。");
    const cwd = this.workspace(task);
    if (await realpath(cwd).catch(() => null)) {
      const root = await this.checkedDirectory(task);
      const target = await realpath(cwd);
      if (target !== join(root, "worktree")) throw new Error("任务工作目录越界，已保留供检查。");
      await this.serialRepo(() => this.git(task.path, "worktree", "remove", cwd));
    }
    task.worktreeReady = false;
    const ref = `refs/heads/${task.branch}`;
    const expected = task.mergeReceipt?.head ?? task.sha;
    if (task.pr && !task.remoteBranchCleaned) {
      const refs = await this.git(task.path, ...this.credentials(task), "ls-remote", "--heads", task.remote, ref);
      if (refs) {
        if (refs.split(/\s/)[0] !== expected) throw new Error("远程任务分支已变化，已保留供检查。");
        await this.git(task.path, ...this.credentials(task), "push", `--force-with-lease=${ref}:${expected}`, task.remote, `:${ref}`);
      }
      task.remoteBranchCleaned = true;
      await this.save();
    }
    const local = await this.git(task.path, "rev-parse", "--verify", ref).catch(() => null);
    if (local && local !== expected) throw new Error("本地任务分支已变化，已保留供检查。");
    if (local) await this.serialRepo(() => this.git(task.path, "branch", "-D", "--", task.branch));
    await this.save();
  }

  async abandon(task, text) {
    if (terminal.has(task.status)) throw new Error("任务已结束。");
    const reason = message(text);
    if (!reason) throw new Error("请填写放弃理由。");
    if (this.preview?.id === task.id) await this.stopPreview();
    await this.checkClosedMerge(task);
    if (task.status === "anomaly" || task.status === "merged") { await this.flush(task); return; }
    task.status = "abandoned";
    task.approval = null;
    if (task.number) this.queue(task, "comment", { number: task.number, text: `已放弃\n\n${reason}` });
    this.audit(task, `已放弃\n\n${reason}`);
    this.labels(task);
    if (task.pr) this.queue(task, "close", { path: `/pulls/${task.pr}` });
    if (task.number) this.queue(task, "close", { path: `/issues/${task.number}`, reason: "not_planned" });
    await this.flush(task);
    await this.checkClosedMerge(task);
    await this.flush(task);
    if (task.status === "abandoned") await this.cleanup(task);
  }

  async checkClosedMerge(task) {
    if (!task.pr) return;
    const pr = await this.hub(task).api(`/pulls/${task.pr}`);
    if (pr.merged) await this.checkRemote(task, pr);
  }

  installerBinding(task) {
    this.require(task, "merged");
    const binding = this.state.binding;
    if (!this.installer || !binding || binding.path !== task.path || binding.repository !== task.repository) throw new Error("请在 AutoResearch Windows 安装版中绑定此任务的源码仓库。");
    if (!commitPattern.test(task.mergedSha ?? "")) throw new Error("没有可用于打包的合并提交。");
    return binding;
  }

  async packageUpdate(task) {
    const binding = this.installerBinding(task);
    this.installerProgress = "确认已合并的 GitHub 主线";
    try {
      const sha = await this.fetch(binding);
      if (!commitPattern.test(sha)) throw new Error("无法确认 GitHub 主线提交。");
      await this.git(binding.path, "merge-base", "--is-ancestor", task.mergedSha, sha);
      task.installer = await this.buildInstaller({ binding, sha, installedVersion: this.installer.version, git: this.git.bind(this), run: this.run, onProgress: (text) => { this.installerProgress = text; } });
      this.audit(task, `已归档 Windows 安装包 ${task.installer.version} · ${sha}`);
      await this.save();
    } finally { this.installerProgress = null; }
    await this.openInstaller(task);
  }

  async openInstaller(task) {
    const binding = this.installerBinding(task);
    const receipt = task.installer;
    if (!receipt || compareInstallerVersions(receipt.version, this.installer.version) <= 0) throw new Error("当前没有可打开的新版本安装包。");
    this.installerProgress = "校验归档安装包";
    try {
      const path = await verifyArchivedInstaller(join(binding.path, "versions"), receipt);
      this.installerProgress = "等待确认安装";
      await this.installer.prompt({ ...receipt, path });
    } finally { this.installerProgress = null; }
  }

  async update(task) {
    this.require(task, "merged");
    const binding = this.state.binding;
    if (!binding || binding.path !== task.path || binding.repository !== task.repository || await this.localUpdateMode(binding) !== "source") throw new Error("仅可更新当前运行的源码仓库；安装版需要另行构建安装包。");
    const remote = await this.fetch(binding);
    if (!commitPattern.test(task.mergedSha ?? "")) throw new Error("没有可更新的合并提交。");
    await this.git(binding.path, "merge-base", "--is-ancestor", task.mergedSha, remote);
    const restart = await this.restart("check");
    this.state.updateError = null;
    if (process.platform === "win32" && restart && await this.git(binding.path, "diff", "--name-only", "HEAD", task.mergedSha, "--", "package-lock.json")) {
      await this.scheduleUpdate({ binding, target: task.mergedSha, restart });
      return;
    }
    this.state.localUpdate = await applyLocalUpdate({ binding, target: task.mergedSha, git: this.git.bind(this), run: this.run });
    await this.save();
    await this.restart("relaunch");
  }

  async restore() {
    const binding = this.state.binding;
    if (!binding || await this.localUpdateMode(binding) !== "source" || this.state.localUpdate?.path !== binding.path) throw new Error("当前源码仓库没有可恢复的本地构建。");
    const restart = await this.restart("check");
    this.state.updateError = null;
    if (process.platform === "win32" && restart && this.state.localUpdate.install) {
      await this.scheduleUpdate({ binding, update: this.state.localUpdate, restart });
      return;
    }
    await restoreLocalUpdate({ update: this.state.localUpdate, binding, git: this.git.bind(this) });
    this.state.localUpdate = null;
    await this.save();
    await this.restart("relaunch");
  }

  async scheduleUpdate(input) {
    const folder = await prepareUpdateHelper({ ...input, git: this.git.bind(this) });
    this.state.updatePending = folder;
    await this.save();
    try { await startUpdateHelper(folder); }
    catch (error) { this.state.updatePending = null; throw error; }
    await this.restart("close");
  }

  async collectUpdate() {
    const folder = this.state.updatePending;
    if (!folder) return;
    const result = await readFile(join(folder, "result.json"), "utf8").then(JSON.parse).catch((error) => { if (error.code !== "ENOENT") throw error; return null; });
    if (!result || this.state.updatePending !== folder) return;
    if (result.ok) this.state.localUpdate = result.localUpdate;
    else this.state.updateError = result.error;
    this.state.updatePending = null;
    await this.save();
  }

  async diff(id) {
    await this.ready;
    const task = this.task(id);
    if ((!task.worktreeReady && !task.mergedSha) || !task.sha || !task.base || task.sha === task.base) return { sha: task.sha, files: [] };
    const cwd = task.worktreeReady ? this.workspace(task) : task.path;
    const names = (await this.git(cwd, "diff", "--no-renames", "--name-only", "-z", task.base, task.sha)).split("\0").filter(Boolean);
    const weight = (file) => /^(tests\/|package(?:-lock)?\.json$|playwright\.config\.mjs$|electron\/(?:iteration|launch-profile)|scripts\/iteration|src\/screens\/app-iteration)/.test(file) ? 0 : 1;
    return { sha: task.sha, files: names.sort((left, right) => weight(left) - weight(right) || left.localeCompare(right)) };
  }

  async patch(id, file) {
    const { files } = await this.diff(id);
    if (!files.includes(file)) throw new Error("此文件不在候选差异中。");
    const task = this.task(id);
    const patch = await this.git(task.worktreeReady ? this.workspace(task) : task.path, "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", task.base, task.sha, "--", file);
    return { text: patch.slice(0, 400_000), truncated: patch.length > 400_000 };
  }

  async artifact(id, verifyId, kind, file) {
    await this.ready;
    const task = this.task(id);
    const record = task.verifications.find((item) => item.id === verifyId);
    const valid = kind === "screenshot" ? record?.screenshots.includes(file) : record?.steps.some((step) => step.logFile === file);
    if (!valid) throw new Error("找不到验证产物。");
    const directory = await realpath(join(this.directory(task), "verify", record.folder));
    const path = await realpath(join(directory, kind === "screenshot" ? "screenshots" : "", file));
    if (!within(directory, path)) throw new Error("验证产物目录越界。");
    const bytes = await readFile(path);
    return kind === "screenshot" ? `data:image/png;base64,${bytes.toString("base64")}` : bytes.toString("utf8").slice(-90_000);
  }

  async startPreview(task, { realData, confirmed, sha }) {
    await this.sync(task);
    this.require(task, "review", "approved");
    if (this.preview) throw new Error("请先停止正在运行的预览版。");
    const record = task.verifications.findLast((item) => item.sha === task.sha);
    if (sha !== task.sha || !record?.steps.some((step) => step.name === "构建" && step.exitCode === 0) || await this.git(this.workspace(task), "status", "--porcelain")) throw new Error("请先构建并验证当前候选提交。");
    if (realData && !confirmed) throw new Error("请确认使用正式数据的临时副本。");
    const folder = `preview-${randomUUID()}`;
    const root = await this.checkedDirectory(task);
    const preview = { id: task.id, sha };
    this.preview = preview;
    const controller = new AbortController();
    let session = null;
    const exited = async () => {
      controller.abort();
      if (session) { session.endedAt = now(); await this.save().catch(() => {}); }
      try { await this.removePreview(task, folder); }
      catch (error) { task.error = error.message; await this.save(); }
      finally { if (this.preview === preview) this.preview = null; }
    };
    try {
      let started;
      const ready = new Promise((resolve, reject) => { started = { resolve, reject }; });
      preview.done = withIterationEnvironment(async (env) => {
        try {
          preview.child = await this.launch({ workspace: this.workspace(task), directory: join(root, folder), env, data: realData ? this.getDataRoot() : null, onExit: () => controller.abort() });
          if (controller.signal.aborted) throw new Error("候选预览启动后立即退出。");
          if (record.result === "success") {
            session = { sha, startedAt: now(), realData: Boolean(realData) };
            task.previews = [...(task.previews ?? []).slice(-19), session];
            await this.save();
          }
          started.resolve();
          if (!controller.signal.aborted) await new Promise((resolve) => controller.signal.addEventListener("abort", resolve, { once: true }));
        } catch (error) { started.reject(error); }
        finally { await exited(); }
      });
      void preview.done.catch((error) => { task.error = error.message; });
      await Promise.race([ready, preview.done]);
    } catch (error) { await preview.done?.catch(() => {}); if (this.preview === preview) this.preview = null; throw error; }
  }

  async stopPreview() {
    const preview = this.preview;
    if (!preview?.child) return;
    stopProcess(preview.child);
    await preview.done;
  }

  async checkedDirectory(task) {
    const root = await realpath(this.root);
    if (root !== join(await realpath(this.profile), "iterations")) throw new Error("迭代根目录越界。 ");
    const directory = await realpath(this.directory(task));
    if (!within(root, directory) || directory !== join(root, String(task.number || task.id))) throw new Error("任务目录越界，已保留供检查。");
    return directory;
  }

  async removePreview(task, folder) {
    if (!/^(?:preview|preview-[a-f0-9-]{36})$/.test(folder)) throw new Error("无效的预览目录。");
    const requested = join(this.directory(task), folder);
    const info = await lstat(requested).catch((error) => { if (error.code !== "ENOENT") throw error; return null; });
    if (!info) return;
    const root = await this.checkedDirectory(task);
    const target = await realpath(requested);
    if (!info.isDirectory() || target !== join(root, folder)) throw new Error("预览目录越界，已保留供检查。");
    await rm(target, { recursive: true, force: true });
  }
}
