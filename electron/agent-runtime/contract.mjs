// Agent 运行时接口：上层研究流程（实验、讨论、论文 Codex、答疑）只通过这里描述的请求、事件和结果跟 agent 打交道，
// 不关心下面是哪种 harness。现在有两个实现：Codex App Server（常驻会话）和 Codex SDK（每轮启动 codex exec），
// 见 codex.mjs；测试和场景演示用 scripted.mjs。以后接别的 harness 或自己写的循环，只要实现 AgentRuntime。
//
// 一轮的生命周期：
//   runTurn(request, handlers)
//     → handlers.onThread(threadId)          会话 ID 确定或改变时（新建、续接失败后新建）
//     → handlers.onEvent(event) ...          过程事件，格式见 AgentEvent
//     → handlers.onNotice(text)              运行时的提示（配置被忽略、模型元数据缺失等），不影响本轮
//     → handlers.onRetry(info)               上游限流或断线，运行时正在等待或重连
//   ← { finalResponse, threadId, runtime }  本轮最终回复；失败时抛出错误
// 中断：request.signal 触发后，运行时应尽快停止本轮并抛出 signal.reason。
// 续接：request.session.threadId 是上一轮返回的 threadId；运行时找不到它时新建会话，并通过 onThread 告知新 ID。

/** 文件权限：只读；可写工作目录（及 extraDirectories）；完全访问。 */
export const FILE_ACCESS = Object.freeze(["read-only", "workspace", "full"]);
/** 网页搜索：关闭；用缓存结果；实时搜索。 */
export const WEB_SEARCH = Object.freeze(["off", "cached", "live"]);
export const REASONING_EFFORTS = Object.freeze(["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

/**
 * @typedef {object} AgentTurnRequest
 * @property {string} prompt 本轮发给 agent 的完整文本
 * @property {string[]} [images] 随本轮附带的本地图片路径
 * @property {string} workingDirectory agent 的工作目录
 * @property {string[]} [extraDirectories] 除工作目录外允许写入的目录
 * @property {{ key?: string, threadId?: string | null }} [session]
 *   key：同一个对话固定用同一个 key，支持常驻会话的运行时据此复用进程；不给则本轮用完即关。
 *   threadId：上一轮返回的会话 ID，用于续接；不给则新建会话。
 * @property {{ name?: string, reasoningEffort?: string, provider?: AgentProvider }} [model]
 *   name 不给时用运行时自己的默认配置；provider 是应用里选的模型服务商（见 AgentProvider）。
 * @property {{ files?: "read-only" | "workspace" | "full", network?: boolean, webSearch?: "off" | "cached" | "live" }} [permissions]
 *   默认只读、不联网、不搜索网页。agent 运行中不会向人请求批准：需要人决定的事用提问工具。
 * @property {{ mcpServers?: Record<string, object>, userMcpServers?: boolean }} [tools]
 *   mcpServers：本轮额外提供的 MCP 工具服务（如提问工具）；userMcpServers：是否保留研究者自己在 harness 里配置的 MCP 服务。
 * @property {{ env?: Record<string, string>, shell?: Record<string, string> }} [environment]
 *   env：agent 进程的环境变量（默认当前进程）；shell：额外设给 agent 执行的命令的变量。
 * @property {{ timeoutMs?: number, maxAttempts?: number, maxRecoveryAttempts?: number }} [limits]
 *   timeoutMs：本轮总时长上限；maxAttempts：整轮重试次数（有副作用的任务应为 1）；
 *   maxRecoveryAttempts：上游瞬时错误后在原会话里续接的次数。
 * @property {AbortSignal} [signal] 中断本轮
 * @property {string} [runtime] 指定运行时 ID；不给时按 AgentRuntimes 的偏好顺序选第一个可用的
 */

/**
 * 模型服务商：应用设置里选的 Agent 服务商。不同运行时读取自己认识的部分；
 * Codex 运行时用 configOverrides（--config）和 env（密钥变量）。
 * @typedef {object} AgentProvider
 * @property {string} [label]
 * @property {Record<string, unknown>} [configOverrides]
 * @property {Record<string, string>} [env]
 */

/**
 * 过程事件。各运行时统一转换成这一种格式（沿用 Codex SDK 的事件形状），上层只认这些：
 *   { type: "thread.started", thread_id }
 *   { type: "turn.started" }
 *   { type: "item.started" | "item.updated" | "item.completed", item }
 *   { type: "turn.completed", usage? } / { type: "turn.failed", error: { message } } / { type: "error", message }
 * item.type 取值：agent_message（text, phase?）、reasoning（text）、command_execution（command, aggregated_output, exit_code, status）、
 *   file_change（changes: [{ path, kind }], status）、web_search（query）、mcp_tool_call（server, tool, status）、todo_list（items）、error（message）。
 * @typedef {{ type: string, [key: string]: any }} AgentEvent
 */

/**
 * @typedef {object} AgentTurnHandlers
 * @property {(runtime: string) => void | Promise<void>} [onRuntime]
 * @property {(event: AgentEvent) => void | Promise<void>} [onEvent]
 * @property {(threadId: string | null) => void | Promise<void>} [onThread]
 * @property {(text: string) => void | Promise<void>} [onNotice]
 * @property {(info: { attempt: number, maxAttempts: number, delayMs: number, phase?: string, error?: Error }) => void | Promise<void>} [onRetry]
 */

/**
 * @typedef {object} AgentTurnResult
 * @property {string} finalResponse
 * @property {string | null} threadId
 * @property {string} runtime 实际运行这一轮的运行时 ID
 * @property {{ reused?: boolean, spawned?: boolean, resumed?: boolean, prepareMs?: number, firstResponseMs?: number | null, totalMs?: number }} [timing]
 */

/**
 * @typedef {object} AgentRuntime
 * @property {string} id 例如 "codex-app-server"
 * @property {string} label 给人看的名字
 * @property {{ persistentSessions: boolean, resume: boolean, images: boolean, mcp: boolean, fileAccess: string[], webSearch: boolean }} capabilities
 * @property {(env?: Record<string, string | undefined>) => Promise<boolean>} available 本机能不能用
 * @property {(request: AgentTurnRequest, handlers?: AgentTurnHandlers) => Promise<Omit<AgentTurnResult, "runtime"> & { runtime?: string }>} runTurn
 * @property {(key: string) => Promise<void>} [closeSession] 关闭某个常驻会话
 * @property {() => Promise<void>} [close] 应用退出或切换数据目录时关闭全部会话
 * @property {() => Record<string, unknown>} [status] 诊断用的运行状态
 */

/**
 * 检查请求并补上默认值。运行时拿到的都是规范化后的请求。
 * @param {AgentTurnRequest} request
 * @returns {Required<Pick<AgentTurnRequest, "prompt" | "workingDirectory">> & AgentTurnRequest}
 */
export function normalizeTurnRequest(request) {
  if (!request || typeof request !== "object") throw new Error("Agent 请求格式不对。");
  const { prompt, workingDirectory } = request;
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("研究任务不能为空。");
  if (typeof workingDirectory !== "string" || !workingDirectory.trim()) throw new Error("工作目录不能为空。");
  const permissions = { files: "read-only", network: false, webSearch: "off", ...request.permissions };
  if (!FILE_ACCESS.includes(permissions.files)) throw new Error(`文件权限设置无效：${permissions.files}`);
  if (!WEB_SEARCH.includes(permissions.webSearch)) throw new Error(`网页搜索设置无效：${permissions.webSearch}`);
  permissions.network = Boolean(permissions.network);
  const model = { ...request.model };
  if (model.reasoningEffort !== undefined && model.reasoningEffort !== null && model.reasoningEffort !== "" && !REASONING_EFFORTS.includes(model.reasoningEffort)) {
    throw new Error("思考强度设置无效。");
  }
  if (!model.reasoningEffort) delete model.reasoningEffort;
  const images = Array.isArray(request.images) ? request.images.filter((path) => typeof path === "string" && path) : [];
  return {
    ...request,
    images,
    extraDirectories: Array.isArray(request.extraDirectories) ? request.extraDirectories : [],
    session: { key: request.session?.key || undefined, threadId: request.session?.threadId || null },
    model,
    permissions,
    tools: { mcpServers: {}, userMcpServers: false, ...request.tools },
    environment: { env: request.environment?.env ?? process.env, shell: { ...request.environment?.shell } },
    limits: { timeoutMs: 45 * 60_000, maxAttempts: 1, maxRecoveryAttempts: 0, ...request.limits },
  };
}

/** 运行时在本机不可用（没装、版本不支持）。AgentRuntimes 遇到它会换下一个；运行中出的错不会换。 */
export class RuntimeUnavailableError extends Error {
  constructor(runtime, reason) {
    super(`${runtime} 不可用：${reason}`);
    this.name = "RuntimeUnavailableError";
    this.code = "RUNTIME_UNAVAILABLE";
  }
}
