// 常驻 Codex 会话池：实验和研究讨论的每个会话对应一个长期运行的 codex app-server。
// 第一条消息启动进程、载入会话和提问工具；之后的消息直接开始新回合，不再每轮启动 codex exec、
// 重新读入会话记录、重新连接 MCP 服务。会话配置变化（模型服务商、运行环境、提问工具）时重启该会话；
// 空闲一段时间后自动关闭，下次再用时按 threadId 续接。
// 事件转换成 Codex SDK 的格式，调用方（实验、讨论）不需要区分两种运行方式。
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { AppServerConnection, resolveAppServer } from "./codex-app-server.mjs";
import { addAdjacentCodexPath } from "./codex-sdk.mjs";
import { CODEX_CONTINUATION_PROMPT, codexRecoveryDelay, isTransientCodexFailure } from "./codex-recovery.mjs";
import { approvalMethods, iterationApprovalResult } from "./iteration-policy.mjs";
import { waitForRetry } from "./retry.mjs";

const text = (value) => typeof value === "string" ? value : "";
const THREAD_GONE = /thread-store conflict|active writer|no rollout found|thread not found|not found for thread/i;

/** Codex 的非致命提示（配置项已废弃、模型元数据缺失）：旧 SDK 方式把它们当成 error 条目发出来。 */
export function isCodexNotice(message) {
  return /ignoring \d+ unrecognized configuration|unrecognized configuration setting|is ignored\.?$|Model metadata for .+ not found|fallback metadata|deprecat/i.test(String(message ?? ""));
}

/** App Server 的条目转换成 SDK 事件里的条目（snake_case）。不需要展示的条目返回 null。 */
export function sdkItem(item) {
  if (!item?.type) return null;
  const id = text(item.id);
  switch (item.type) {
    case "agentMessage": return { id, type: "agent_message", text: text(item.text), phase: item.phase ?? null };
    case "reasoning": return { id, type: "reasoning", text: [...(item.summary ?? []), ...(item.content ?? [])].join("\n") };
    case "commandExecution": return {
      id, type: "command_execution", command: text(item.command), aggregated_output: text(item.aggregatedOutput),
      exit_code: Number.isInteger(item.exitCode) ? item.exitCode : null,
      status: item.status === "inProgress" ? "in_progress" : text(item.status),
    };
    case "fileChange": return {
      id, type: "file_change", status: item.status === "inProgress" ? "in_progress" : text(item.status),
      changes: (item.changes ?? []).map((change) => ({ path: change.path, kind: change.kind?.type ?? change.kind })),
    };
    case "webSearch": return { id, type: "web_search", query: text(item.query) };
    case "mcpToolCall": return { id, type: "mcp_tool_call", server: text(item.server), tool: text(item.tool), status: item.status === "inProgress" ? "in_progress" : text(item.status) };
    default: return null;
  }
}

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const seconds = (ms) => ms == null ? null : (ms / 1000).toFixed(1);

/** 一轮的耗时说明，例如「准备 0.1 秒（复用常驻会话）· 模型首次响应 3.2 秒 · 共 41.0 秒」。 */
export function describeTiming(timing) {
  if (!timing) return "";
  const parts = [
    `准备 ${seconds(timing.prepareMs)} 秒（${timing.reused ? "复用常驻会话" : timing.spawned ? (timing.resumed ? "启动 Codex 并续接会话" : "启动 Codex") : timing.resumed ? "载入会话" : "新建会话"}）`,
    timing.firstResponseMs != null ? `模型首次响应 ${seconds(timing.firstResponseMs)} 秒` : "",
    `共 ${seconds(timing.totalMs)} 秒`,
  ];
  return parts.filter(Boolean).join(" · ");
}

class Session {
  constructor({ key, signature, rpc, executable }) {
    this.key = key;
    this.signature = signature;
    this.rpc = rpc;
    this.executable = executable;
    this.threadId = null;
    this.busy = false;
    this.listener = null;
    this.idleTimer = null;
    this.warnings = new Set();
    // 启动时 Codex 就会发配置警告，那时还没有回合在听：先存着，下一轮开始时交出去。
    this.pendingWarnings = [];
    this.lastUsed = Date.now();
  }

  dispatch(message) {
    if (message.id !== undefined) {
      // 实验和讨论用 approvalPolicy=never，不应该收到审批；收到了一律拒绝，不让回合卡住。
      if (this.listener?.request) return this.listener.request(message);
      const { id, method, params } = message;
      this.rpc.send(approvalMethods.has(method) ? { id, result: iterationApprovalResult(method, params, false, false) } : { id, error: { code: -32601, message: "AutoResearch does not grant this request" } });
      return;
    }
    if (["configWarning", "deprecationNotice", "warning"].includes(message.method)) {
      // 配置警告和模型元数据提示：同一个常驻会话只提示一次。
      const value = text(message.params?.summary || message.params?.message);
      if (!value || this.warnings.has(value)) return;
      this.warnings.add(value);
      const full = value + (message.params?.details ? `\n${message.params.details}` : "");
      if (this.listener?.warning) this.listener.warning(full); else this.pendingWarnings.push(full);
      return;
    }
    this.listener?.notify?.(message);
  }
}

export class CodexSessionPool {
  /**
   * @param {object} [options]
   * @param {number} [options.idleMs] 空闲多久关闭一个会话进程
   * @param {number} [options.maxSessions] 同时保留的会话进程上限，超出时关闭最久没用的空闲会话
   */
  constructor({ idleMs = 15 * 60_000, maxSessions = 8, resolveExecutable = resolveAppServer, spawnProcess, wait = waitForRetry } = {}) {
    this.idleMs = idleMs;
    this.maxSessions = maxSessions;
    this.resolveExecutable = resolveExecutable;
    this.spawnProcess = spawnProcess;
    this.wait = wait;
    this.sessions = new Map();
    this.closing = false;
  }

  get size() { return this.sessions.size; }

  async closeSession(session) {
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    clearTimeout(session.idleTimer);
    await session.rpc.close().catch(() => {});
  }

  /** 关闭指定 key 的会话（例如一次性的请求用完后）。如果这一轮还在运行，会随进程关闭而失败。 */
  async release(key) {
    const session = this.sessions.get(key);
    if (session) await this.closeSession(session);
  }

  async closeAll() {
    this.closing = true;
    try { await Promise.all([...this.sessions.values()].map((session) => this.closeSession(session))); }
    finally { this.closing = false; }
  }

  scheduleIdle(session) {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => { if (!session.busy) void this.closeSession(session); }, this.idleMs);
    session.idleTimer.unref?.();
  }

  async evict() {
    const idle = [...this.sessions.values()].filter((session) => !session.busy).sort((a, b) => a.lastUsed - b.lastUsed);
    while (this.sessions.size >= this.maxSessions && idle.length) await this.closeSession(idle.shift());
  }

  /**
   * 在常驻会话里跑一轮。参数和返回值与 runCodexSdk 相同，另外：
   * - sessionKey：会话的固定标识（同一个实验会话、同一个讨论用同一个 key）
   * - onWarning(text)：Codex 的配置或模型提示，每个会话进程只给一次
   * 返回 { finalResponse, threadId, timing }。
   */
  async run(prompt, options) {
    const {
      sessionKey, env = process.env, codexHome, workingDirectory, imagePaths = [], threadId: requestedThread = null,
      sandboxMode = "workspace-write", approvalPolicy = "never", networkAccessEnabled = false, webSearchMode,
      mcpServers, shellEnvironment = {}, model, configOverrides, extraEnv, reasoningEffort,
      signal, onThread, onEvent, onRetry, onWarning, onDelta, maxRecoveryAttempts = 0, timeoutMs = 45 * 60_000,
    } = options;
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("研究任务不能为空。");
    if (!sessionKey) throw new Error("常驻会话缺少标识。");
    if (this.closing) throw new Error("应用正在关闭。");
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const cwd = resolve(workingDirectory);
    const processEnv = Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === "string"));
    if (codexHome) processEnv.CODEX_HOME = codexHome;
    for (const [name, value] of Object.entries(extraEnv ?? {})) if (typeof value === "string") processEnv[name] = value;
    const config = {
      ...configOverrides,
      mcp_servers: mcpServers && Object.keys(mcpServers).length ? mcpServers : {},
      ...(webSearchMode ? { web_search: webSearchMode } : {}),
      // 与 SDK 方式一致：只补充这几项，保留用户自己的 shell 环境继承规则。
      shell_environment_policy: { set: { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", ...shellEnvironment } },
    };
    const threadParams = {
      cwd, approvalPolicy, approvalsReviewer: "user", sandbox: sandboxMode, config,
      ...(model ? { model } : {}),
      ...(configOverrides?.model_provider ? { modelProvider: configOverrides.model_provider } : {}),
    };
    // 这些变了就得换进程或重新载入会话：进程环境、Codex、会话级配置。网络开关、思考强度、模型在每轮里设置。
    const signature = hash({ processEnv, cwd, config, approvalPolicy, sandboxMode, modelProvider: threadParams.modelProvider ?? null });

    let session = this.sessions.get(sessionKey);
    if (session?.busy) throw new Error("这个会话正在运行上一轮。");
    if (session && (session.signature !== signature || session.rpc.error)) { await this.closeSession(session); session = null; }
    const reused = Boolean(session?.threadId && requestedThread && session.threadId === requestedThread);
    let resumed = false;
    const spawned = !session;
    if (!session) {
      await this.evict();
      // 只在启动新进程时查找 Codex（要运行一次 codex app-server --help），复用会话时不再查找。
      const executable = await this.resolveExecutable(env);
      signal?.throwIfAborted();
      addAdjacentCodexPath(executable, processEnv);
      const rpc = new AppServerConnection(executable, { env: processEnv, cwd, spawnProcess: this.spawnProcess, args: [], onMessage: (message) => session?.dispatch(message) });
      session = new Session({ key: sessionKey, signature, rpc, executable });
      this.sessions.set(sessionKey, session);
      try { await Promise.race([rpc.initialize(), rpc.failure]); }
      catch (error) { await this.closeSession(session); throw error; }
    }
    session.busy = true;
    session.lastUsed = Date.now();
    clearTimeout(session.idleTimer);
    try {
      if (!reused) {
        let thread = null;
        if (requestedThread) {
          try {
            thread = (await session.rpc.request("thread/resume", { ...threadParams, threadId: requestedThread, excludeTurns: true }, 60_000))?.thread?.id;
            resumed = Boolean(thread);
          } catch (error) {
            if (!THREAD_GONE.test(error.message)) throw error;
            await onThread?.(null);
          }
        }
        if (!thread) thread = (await session.rpc.request("thread/start", threadParams, 60_000))?.thread?.id;
        if (!thread) throw new Error("App Server 未返回 thread ID。");
        session.threadId = thread;
        await onThread?.(thread);
      }
      const prepareMs = Date.now() - startedAt;
      const input = [{ type: "text", text: prompt, text_elements: [] }, ...imagePaths.map((path) => ({ type: "localImage", path }))];
      const turnParams = {
        cwd, approvalPolicy, approvalsReviewer: "user",
        sandboxPolicy: sandboxMode === "danger-full-access" ? { type: "dangerFullAccess" } : sandboxMode === "read-only" ? { type: "readOnly", networkAccess: networkAccessEnabled } : { type: "workspaceWrite", writableRoots: [], networkAccess: networkAccessEnabled },
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
      };
      const recoveries = Math.max(0, Math.min(5, Math.floor(maxRecoveryAttempts) || 0));
      const deadline = startedAt + timeoutMs;
      let attemptInput = input;
      let firstResponseMs = null;
      for (let recovery = 0; ; recovery += 1) {
        const outcome = await this.turn(session, attemptInput, turnParams, {
          signal, deadline, onEvent, onDelta, onRetry,
          onWarning,
          onFirst: () => { if (firstResponseMs == null) firstResponseMs = Date.now() - startedAt - prepareMs; },
        });
        if (outcome.finalResponse != null) {
          session.lastUsed = Date.now();
          return { finalResponse: outcome.finalResponse, threadId: session.threadId, timing: { reused, spawned, resumed, prepareMs, firstResponseMs, totalMs: Date.now() - startedAt } };
        }
        const error = outcome.error;
        // 有工具还没跑完时不重试，避免重复执行命令；只对已知的上游临时错误续接原会话。
        if (!recoveries || outcome.pendingTools || !isTransientCodexFailure(error)) throw error;
        const delayMs = codexRecoveryDelay(recovery + 1);
        if (recovery >= recoveries || Date.now() + delayMs >= deadline) {
          throw new Error(`上游并发限额或连接异常，自动恢复未成功；会话及已完成操作已保留，请稍后继续。原始错误：${error.message}`, { cause: error });
        }
        await onRetry?.({ attempt: recovery + 1, maxAttempts: recoveries, delayMs, error, recovery: true, phase: "waiting" });
        await this.wait(delayMs, signal);
        signal?.throwIfAborted();
        await onRetry?.({ attempt: recovery + 1, maxAttempts: recoveries, delayMs: 0, error, recovery: true, phase: "resuming" });
        attemptInput = outcome.accepted ? [{ type: "text", text: CODEX_CONTINUATION_PROMPT, text_elements: [] }] : input;
      }
    } catch (error) {
      // 进程坏了或回合没能正常收尾：关掉这个会话，下一轮重新启动并按 threadId 续接。
      if (session.rpc.error || error?.closeSession) await this.closeSession(session);
      if (signal?.aborted) throw signal.reason ?? new Error("操作已停止。");
      throw error;
    } finally {
      session.busy = false;
      session.listener = null;
      if (this.sessions.get(sessionKey) === session) this.scheduleIdle(session);
    }
  }

  /** 一个回合：返回 { finalResponse } 或 { error, accepted, pendingTools }。 */
  async turn(session, input, turnParams, { signal, deadline, onEvent, onDelta, onRetry, onWarning, onFirst }) {
    const { rpc } = session;
    const thread = session.threadId;
    const pendingTools = new Set();
    let turn = null, finalResponse = "", streamError = null, latestDelta = "", accepted = false;
    let queued = Promise.resolve();
    let settle;
    const completed = new Promise((resolve) => { settle = resolve; });
    let interruptTimer = null, stopReason = null, interruptSent = false, callbackError = null;
    const sendInterrupt = () => {
      if (!turn || interruptSent) return;
      interruptSent = true;
      void rpc.request("turn/interrupt", { threadId: thread, turnId: turn }, 5000).catch(() => {});
      // 中断没有及时收尾时关掉整个会话进程，避免卡住。
      interruptTimer = setTimeout(() => settle({ status: "stuck" }), 7500);
    };
    const interrupt = (reason) => { stopReason ??= reason; sendInterrupt(); };
    // 和 SDK 方式一样给出 turn.started / turn.completed，上层按统一的事件格式处理（见 agent-runtime/contract.mjs）。
    let announced = false;
    const announceStart = () => { if (!announced) { announced = true; serialize(() => onEvent?.({ type: "turn.started" })); } };
    // 调用方处理事件时出错（例如命令执行器初始化失败）：停止本轮，把这个错误交给调用方。
    const serialize = (task) => { queued = queued.then(task).catch((error) => { if (!callbackError) { callbackError = error; interrupt(error); } }); };
    session.listener = {
      warning: (value) => { void Promise.resolve(onWarning?.(value)).catch(() => {}); },
      notify: ({ method, params }) => {
        if (params?.threadId !== thread) return;
        if (method === "turn/started") {
          if (!turn) turn = params.turn?.id ?? null;
          else if (params.turn?.id !== turn) return;
          announceStart();
          if (stopReason) sendInterrupt();
          return;
        }
        if (!turn || (params.turnId ?? params.turn?.id) !== turn) return;
        if (method === "error") {
          const error = new Error(text(params.error?.message) || "Codex 回合出错。");
          if (params.willRetry) serialize(() => onRetry?.({ attempt: 1, maxAttempts: 1, delayMs: 0, error, recovery: true, phase: "reconnecting" }));
          else streamError = error;
          return;
        }
        if (method === "item/agentMessage/delta") {
          onFirst();
          latestDelta = (latestDelta + text(params.delta)).slice(-2500);
          onDelta?.(latestDelta);
          return;
        }
        if (method === "item/commandExecution/outputDelta") return;
        if (method === "item/started" || method === "item/completed") {
          onFirst();
          accepted = true;
          const item = sdkItem(params.item);
          if (!item) return;
          if (["command_execution", "file_change", "mcp_tool_call"].includes(item.type)) {
            if (method === "item/completed") pendingTools.delete(item.id); else pendingTools.add(item.id);
          }
          if (method === "item/completed" && item.type === "agent_message" && item.phase !== "commentary") finalResponse = item.text;
          serialize(() => onEvent?.({ type: method === "item/started" ? "item.started" : "item.completed", item }));
          return;
        }
        if (method === "turn/completed") {
          const result = params.turn ?? { status: "completed" };
          if (result.status === "completed") serialize(() => onEvent?.({ type: "turn.completed", ...(params.turn?.usage ? { usage: params.turn.usage } : {}) }));
          settle(result);
        }
      },
    };
    for (const warning of session.pendingWarnings.splice(0)) session.listener.warning(warning);
    const onAbort = () => interrupt(new Error("操作已停止。"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const remaining = deadline - Date.now();
    const timer = setTimeout(() => interrupt(new Error("Codex 本轮等待已达到时间上限，会话已保留，请稍后继续。")), Math.max(1, remaining));
    try {
      if (signal?.aborted) throw signal.reason ?? new Error("操作已停止。");
      if (remaining <= 0) throw new Error("Codex 本轮等待已达到时间上限，会话已保留，请稍后继续。");
      const started = await Promise.race([rpc.request("turn/start", { threadId: thread, input, ...turnParams }, 60_000), rpc.failure]);
      if (!started?.turn?.id || (turn && turn !== started.turn.id)) throw new Error("App Server 返回的 turn ID 不匹配。");
      turn = started.turn.id;
      announceStart();
      if (stopReason) sendInterrupt();
      const result = await Promise.race([completed, rpc.failure]);
      await queued;
      if (result.status === "stuck") throw Object.assign(callbackError ?? stopReason ?? new Error("Codex 回合没有正常结束。"), { closeSession: true });
      if (callbackError) throw callbackError;
      if (stopReason) throw stopReason;
      if (result.status === "completed") {
        if (!finalResponse.trim()) throw new Error("Codex CLI 没有返回最终回复。");
        return { finalResponse };
      }
      if (result.status === "interrupted") throw new Error("操作已停止。");
      return { error: new Error(text(result.error?.message) || streamError?.message || "Codex 回合失败。"), accepted, pendingTools: pendingTools.size > 0 };
    } finally {
      clearTimeout(timer);
      clearTimeout(interruptTimer);
      signal?.removeEventListener("abort", onAbort);
      onDelta?.("");
    }
  }
}
