// 运行时登记处：应用启动时登记可用的运行时，上层只调用 runTurn，由这里按偏好选择、统一检查请求、记日志。
import { RuntimeUnavailableError, normalizeTurnRequest } from "./contract.mjs";

const aliases = { sdk: "codex-sdk", "app-server": "codex-app-server", appserver: "codex-app-server" };

/** 环境变量 AUTORESEARCH_AGENT_RUNTIME 的写法：运行时 ID，或旧写法 sdk / app-server。 */
export const runtimeId = (value) => {
  const text = String(value ?? "").trim().toLowerCase();
  return aliases[text] ?? text;
};

export class AgentRuntimes {
  /**
   * @param {object} [options]
   * @param {string} [options.preference] 优先使用的运行时 ID（不可用时按登记顺序找下一个）
   * @param {{ onStart?: Function, onEnd?: Function, onError?: Function }} [options.hooks] 每轮开始、结束、失败时调用，用于日志
   */
  constructor({ preference, hooks = {} } = {}) {
    this.preference = runtimeId(preference) || null;
    this.hooks = hooks;
    /** @type {Map<string, import("./contract.mjs").AgentRuntime>} */
    this.runtimes = new Map();
  }

  /** @param {import("./contract.mjs").AgentRuntime} runtime */
  register(runtime) {
    for (const key of ["id", "label"]) if (typeof runtime?.[key] !== "string" || !runtime[key]) throw new Error(`运行时缺少 ${key}。`);
    for (const key of ["available", "runTurn"]) if (typeof runtime[key] !== "function") throw new Error(`运行时 ${runtime.id} 缺少 ${key}()。`);
    if (this.runtimes.has(runtime.id)) throw new Error(`运行时 ${runtime.id} 已经登记过。`);
    this.runtimes.set(runtime.id, runtime);
    return this;
  }

  get(id) { return this.runtimes.get(runtimeId(id)); }

  /** 候选顺序：请求里指定的 → 偏好 → 登记顺序。指定了就只用它，不自动换。 */
  candidates(request) {
    if (request?.runtime) {
      const pinned = this.get(request.runtime);
      if (!pinned) throw new RuntimeUnavailableError(request.runtime, "没有登记这个运行时");
      return [pinned];
    }
    const ordered = [...this.runtimes.values()];
    const preferred = this.preference ? this.runtimes.get(this.preference) : null;
    return preferred ? [preferred, ...ordered.filter((runtime) => runtime !== preferred)] : ordered;
  }

  /** 选出本轮用的运行时：第一个在本机可用的。 */
  async select(request, env = request?.environment?.env ?? process.env) {
    const tried = [];
    for (const runtime of this.candidates(request)) {
      let ok = false;
      try { ok = await runtime.available(env); } catch { ok = false; }
      if (ok) return runtime;
      tried.push(runtime.label);
    }
    throw new RuntimeUnavailableError("Agent", tried.length ? `这些运行时都不可用：${tried.join("、")}。请确认已安装 Codex CLI。` : "还没有登记任何运行时");
  }

  /**
   * 跑一轮。请求先规范化，再交给选中的运行时；返回值里带上实际使用的运行时 ID。
   * @param {import("./contract.mjs").AgentTurnRequest} request
   * @param {import("./contract.mjs").AgentTurnHandlers} [handlers]
   * @returns {Promise<import("./contract.mjs").AgentTurnResult>}
   */
  async runTurn(request, handlers = {}) {
    const normalized = normalizeTurnRequest(request);
    normalized.signal?.throwIfAborted();
    const runtime = await this.select(normalized);
    const summary = {
      runtime: runtime.id, session: normalized.session.key ?? null, resumed: Boolean(normalized.session.threadId),
      model: normalized.model.name ?? "默认", effort: normalized.model.reasoningEffort ?? "默认",
      files: normalized.permissions.files, network: normalized.permissions.network,
    };
    this.call("onStart", summary);
    const started = Date.now();
    try {
      await handlers.onRuntime?.(runtime.id);
      const result = await runtime.runTurn(normalized, handlers);
      if (typeof result?.finalResponse !== "string") throw new Error(`运行时 ${runtime.id} 没有返回最终回复。`);
      const output = { ...result, threadId: result.threadId ?? null, runtime: runtime.id };
      this.call("onEnd", summary, output, Date.now() - started);
      return output;
    } catch (error) {
      this.call("onError", summary, error, Date.now() - started, Boolean(normalized.signal?.aborted));
      throw error;
    }
  }

  call(name, ...args) {
    try { this.hooks[name]?.(...args); } catch { /* 日志出错不影响本轮 */ }
  }

  /** 关闭某个对话在所有运行时里的常驻会话（例如删除讨论、切换数据目录时）。 */
  async closeSession(key) {
    await Promise.all([...this.runtimes.values()].map((runtime) => runtime.closeSession?.(key)?.catch?.(() => {})));
  }

  async closeAll() {
    await Promise.all([...this.runtimes.values()].map((runtime) => Promise.resolve(runtime.close?.()).catch(() => {})));
  }

  /** 诊断用：每个运行时是否可用、运行状态，以及当前偏好。 */
  async status(env = process.env) {
    return Promise.all([...this.runtimes.values()].map(async (runtime) => {
      let available = false;
      try { available = await runtime.available(env); } catch { available = false; }
      return { id: runtime.id, label: runtime.label, preferred: runtime.id === this.preference, available, ...(runtime.status?.() ?? {}) };
    }));
  }
}
