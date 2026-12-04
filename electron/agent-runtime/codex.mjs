// Codex 的两个运行时实现：把统一的 AgentTurnRequest 翻译成 Codex 的参数，把 Codex 的输出整理成统一的结果。
// - codex-app-server：每个对话一个常驻的 codex app-server 进程（CodexSessionPool），后续消息不用重新启动 Codex。
// - codex-sdk：每轮用 @openai/codex-sdk 启动一次 codex exec，作为 App Server 不可用时的后备。
import { randomUUID } from "node:crypto";
import { findCodexCli, runCodexSdk } from "../codex-sdk.mjs";
import { resolveAppServer } from "../codex-app-server.mjs";
import { isCodexNotice } from "../codex-sessions.mjs";
import { FILE_ACCESS } from "./contract.mjs";

const sandboxModes = { "read-only": "read-only", workspace: "workspace-write", full: "danger-full-access" };
const webSearchModes = { off: "disabled", cached: "cached", live: "live" };
const valueOf = (value) => (typeof value === "function" ? value() : value);

/**
 * 统一请求 → Codex 参数（runCodexSdk 和 CodexSessionPool.run 共用这一套）。
 * @param {import("./contract.mjs").AgentTurnRequest} request 已经过 normalizeTurnRequest
 * @param {{ codexHome?: string }} context
 */
export function toCodexOptions(request, { codexHome } = {}) {
  const { model, permissions, tools, environment, limits } = request;
  const mcpServers = tools.mcpServers ?? {};
  return {
    env: environment.env,
    ...(codexHome ? { codexHome } : {}),
    workingDirectory: request.workingDirectory,
    imagePaths: request.images,
    ...(request.extraDirectories.length ? { additionalDirectories: request.extraDirectories } : {}),
    ...(request.session.threadId ? { threadId: request.session.threadId } : {}),
    sandboxMode: sandboxModes[permissions.files],
    // agent 运行中不向人请求批准；需要人决定的事走提问工具（MCP）。
    approvalPolicy: "never",
    networkAccessEnabled: permissions.network,
    webSearchMode: webSearchModes[permissions.webSearch],
    enableMcpServers: Boolean(tools.userMcpServers),
    ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
    shellEnvironment: environment.shell,
    ...(model.name ? { model: model.name } : {}),
    ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
    ...(model.provider?.configOverrides ? { configOverrides: model.provider.configOverrides } : {}),
    ...(model.provider?.env ? { extraEnv: model.provider.env } : {}),
    timeoutMs: limits.timeoutMs,
    maxAttempts: limits.maxAttempts,
    maxRecoveryAttempts: limits.maxRecoveryAttempts,
    ...(request.signal ? { signal: request.signal } : {}),
  };
}

const capabilities = (persistentSessions) => Object.freeze({ persistentSessions, resume: true, images: true, mcp: true, fileAccess: [...FILE_ACCESS], webSearch: true });

/**
 * Codex SDK：每轮启动一次 codex exec。
 * @param {{ codexHome?: string | (() => string), runSdk?: typeof runCodexSdk, findCli?: typeof findCodexCli }} [options]
 * @returns {import("./contract.mjs").AgentRuntime}
 */
export function createCodexSdkRuntime({ codexHome, runSdk = runCodexSdk, findCli = findCodexCli } = {}) {
  return {
    id: "codex-sdk",
    label: "Codex SDK（每轮启动 codex exec）",
    capabilities: capabilities(false),
    async available(env = process.env) { return Boolean(findCli(env)); },
    async runTurn(request, handlers = {}) {
      let threadId = request.session.threadId;
      const result = await runSdk(request.prompt, {
        ...toCodexOptions(request, { codexHome: valueOf(codexHome) }),
        onThread: async (id) => { threadId = id; await handlers.onThread?.(id); },
        onRetry: handlers.onRetry,
        onEvent: async (event) => {
          // codex exec 把配置提示当成 error 项输出；统一改走 onNotice，不当成失败。
          if (event?.type === "item.completed" && event.item?.type === "error" && isCodexNotice(event.item.message)) {
            await handlers.onNotice?.(String(event.item.message));
            return;
          }
          await handlers.onEvent?.(event);
        },
      });
      return { finalResponse: result.finalResponse, threadId: threadId ?? null };
    },
  };
}

/**
 * Codex App Server：每个会话 key 一个常驻进程。没有 key 的请求用一次性会话，本轮结束就关闭。
 * @param {{ pool: import("../codex-sessions.mjs").CodexSessionPool, codexHome?: string | (() => string), resolveExecutable?: typeof resolveAppServer }} options
 * @returns {import("./contract.mjs").AgentRuntime}
 */
export function createCodexAppServerRuntime({ pool, codexHome, resolveExecutable = resolveAppServer }) {
  let support = null;
  return {
    id: "codex-app-server",
    label: "Codex App Server（常驻会话）",
    capabilities: capabilities(true),
    // 检查一次（会运行 codex app-server --help），结果在本次运行中缓存。
    available(env = process.env) {
      support ??= resolveExecutable(env).then(() => true, () => false);
      return support;
    },
    async runTurn(request, handlers = {}) {
      const ephemeral = !request.session.key;
      const sessionKey = request.session.key ?? `ephemeral:${randomUUID()}`;
      try {
        const result = await pool.run(request.prompt, {
          ...toCodexOptions(request, { codexHome: valueOf(codexHome) }),
          sessionKey,
          onThread: handlers.onThread,
          onEvent: handlers.onEvent,
          onRetry: handlers.onRetry,
          onWarning: (text) => handlers.onNotice?.(text),
        });
        return { finalResponse: result.finalResponse, threadId: result.threadId ?? null, ...(result.timing ? { timing: result.timing } : {}) };
      } finally {
        if (ephemeral) await pool.release(sessionKey).catch(() => {});
      }
    },
    closeSession: (key) => pool.release(key),
    close: () => pool.closeAll(),
    status: () => ({ sessions: pool.size, checked: support !== null }),
  };
}
