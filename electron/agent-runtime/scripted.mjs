// 脚本运行时：不调用任何模型，按给定的脚本回复。用于测试上层研究流程，也可以在开发版里
// 用 AUTORESEARCH_AGENT_RUNTIME=scripted 启动，演示界面而不消耗额度。它也是实现 AgentRuntime 的最小例子。
import { randomUUID } from "node:crypto";
import { FILE_ACCESS } from "./contract.mjs";

const defaultReply = (request) => `（脚本 agent）收到：${request.prompt.trim().split("\n").at(-1).slice(0, 200)}`;

function abortable(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export class ScriptedRuntime {
  /**
   * @param {object} [options]
   * @param {string} [options.id]
   * @param {(request: object, context: { threadId: string, history: object[], emit: Function, notice: Function, signal?: AbortSignal }) => string | { finalResponse: string, events?: object[] } | Promise<string | { finalResponse: string, events?: object[] }>} [options.reply]
   * @param {boolean} [options.available]
   */
  constructor({ id = "scripted", label = "脚本 agent（测试用，不调用模型）", reply = defaultReply, available = true } = {}) {
    Object.assign(this, { id, label, reply, isAvailable: available });
    this.capabilities = Object.freeze({ persistentSessions: false, resume: true, images: true, mcp: false, fileAccess: [...FILE_ACCESS], webSearch: false });
    /** 每个会话收到过的请求，测试里可以检查。 */
    this.threads = new Map();
    this.calls = [];
  }

  async available() { return this.isAvailable; }

  async runTurn(request, handlers = {}) {
    request.signal?.throwIfAborted();
    this.calls.push(request);
    let threadId = request.session.threadId;
    if (!threadId || !this.threads.has(threadId)) {
      threadId = `scripted-${randomUUID()}`;
      this.threads.set(threadId, []);
      await handlers.onThread?.(threadId);
      await handlers.onEvent?.({ type: "thread.started", thread_id: threadId });
    }
    const history = this.threads.get(threadId);
    history.push(request);
    await handlers.onEvent?.({ type: "turn.started" });
    const emit = (event) => handlers.onEvent?.(event);
    const output = await abortable(Promise.resolve(this.reply(request, { threadId, history, emit, notice: (text) => handlers.onNotice?.(text), signal: request.signal })), request.signal);
    const { finalResponse, events = [] } = typeof output === "string" ? { finalResponse: output } : output;
    for (const event of events) await emit(event);
    await emit({ type: "item.completed", item: { id: `msg-${history.length}`, type: "agent_message", text: finalResponse } });
    await emit({ type: "turn.completed" });
    return { finalResponse, threadId };
  }
}
