import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodexSessionPool } from "./codex-sessions.mjs";
import {
  AgentRuntimes, RuntimeUnavailableError, ScriptedRuntime, createCodexAppServerRuntime, createCodexSdkRuntime, normalizeTurnRequest, runtimeId, toCodexOptions,
} from "./agent-runtime/index.mjs";
import { defineRuntimeContract } from "./agent-runtime/contract-suite.mjs";

const mockServer = fileURLToPath(new URL("./testing/mock-codex-app-server.cjs", import.meta.url));

async function tempDir(context) {
  const dir = await mkdtemp(join(tmpdir(), "agent-runtime-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// ---- 每个运行时都要通过的契约 ----

defineRuntimeContract(test, "脚本运行时", async (context) => ({
  runtime: new ScriptedRuntime({ reply: (request, { signal }) => request.prompt === "hang" ? new Promise(() => {}) : `回复：${request.prompt}` }),
  workingDirectory: await tempDir(context),
  prompts: { simple: "你好", hang: "hang" },
  expected: (prompt) => `回复：${prompt}`,
}));

defineRuntimeContract(test, "Codex App Server 运行时（模拟服务）", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-runtime-"));
  const pool = new CodexSessionPool({
    resolveExecutable: async () => process.execPath,
    spawnProcess: (_executable, _args, options) => spawn(process.execPath, [mockServer], { ...options, env: { ...options.env, MOCK_LOG: join(dir, "log.jsonl") } }),
  });
  context.after(async () => {
    await pool.closeAll();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    runtime: createCodexAppServerRuntime({ pool, codexHome: join(dir, "codex-home"), resolveExecutable: async () => process.execPath }),
    workingDirectory: dir,
    prompts: { simple: "hello", hang: "hang" },
    expected: (prompt) => `Done: ${prompt}`,
  };
});

// ---- 请求规范化 ----

test("请求规范化：默认只读、不联网、不搜索；检查必填项和取值", () => {
  const request = normalizeTurnRequest({ prompt: "做点事", workingDirectory: "/w", model: { reasoningEffort: "" }, images: ["a.png", 3] });
  assert.deepEqual(request.permissions, { files: "read-only", network: false, webSearch: "off" });
  assert.deepEqual(request.session, { key: undefined, threadId: null });
  assert.deepEqual(request.tools, { mcpServers: {}, userMcpServers: false });
  assert.deepEqual(request.limits, { timeoutMs: 45 * 60_000, maxAttempts: 1, maxRecoveryAttempts: 0 });
  assert.deepEqual(request.images, ["a.png"]);
  assert.equal("reasoningEffort" in request.model, false);
  assert.throws(() => normalizeTurnRequest({ prompt: " ", workingDirectory: "/w" }), /研究任务不能为空/);
  assert.throws(() => normalizeTurnRequest({ prompt: "x" }), /工作目录不能为空/);
  assert.throws(() => normalizeTurnRequest({ prompt: "x", workingDirectory: "/w", permissions: { files: "root" } }), /文件权限设置无效/);
  assert.throws(() => normalizeTurnRequest({ prompt: "x", workingDirectory: "/w", permissions: { webSearch: "always" } }), /网页搜索设置无效/);
  assert.throws(() => normalizeTurnRequest({ prompt: "x", workingDirectory: "/w", model: { reasoningEffort: "extreme" } }), /思考强度设置无效/);
});

test("统一请求翻译成 Codex 参数", () => {
  const signal = new AbortController().signal;
  const options = toCodexOptions(normalizeTurnRequest({
    prompt: "x", workingDirectory: "/w", images: ["a.png"], extraDirectories: ["/extra"],
    session: { key: "k", threadId: "t1" },
    model: { name: "gpt-x", reasoningEffort: "high", provider: { label: "中转", configOverrides: { model_provider: "autoresearch" }, env: { KEY: "v" } } },
    permissions: { files: "workspace", network: true, webSearch: "live" },
    tools: { mcpServers: { q: { command: "node" } }, userMcpServers: true },
    environment: { env: { PATH: "/bin" }, shell: { AUTORESEARCH_CONVERSATION_ID: "conv_abc" } },
    limits: { timeoutMs: 1000, maxAttempts: 1, maxRecoveryAttempts: 5 },
    signal,
  }), { codexHome: "/home/.codex" });
  assert.deepEqual(options, {
    env: { PATH: "/bin" }, codexHome: "/home/.codex", workingDirectory: "/w", imagePaths: ["a.png"], additionalDirectories: ["/extra"], threadId: "t1",
    sandboxMode: "workspace-write", approvalPolicy: "never", networkAccessEnabled: true, webSearchMode: "live",
    enableMcpServers: true, mcpServers: { q: { command: "node" } }, shellEnvironment: { AUTORESEARCH_CONVERSATION_ID: "conv_abc" },
    model: "gpt-x", reasoningEffort: "high", configOverrides: { model_provider: "autoresearch" }, extraEnv: { KEY: "v" },
    timeoutMs: 1000, maxAttempts: 1, maxRecoveryAttempts: 5, signal,
  });
  const minimal = toCodexOptions(normalizeTurnRequest({ prompt: "x", workingDirectory: "/w", permissions: { files: "full" } }));
  assert.equal(minimal.sandboxMode, "danger-full-access");
  assert.equal(minimal.webSearchMode, "disabled");
  assert.equal("threadId" in minimal || "model" in minimal || "mcpServers" in minimal || "codexHome" in minimal, false);
});

// ---- Codex SDK 运行时 ----

test("Codex SDK 运行时：会话 ID 从 onThread 取得，配置提示改走 onNotice", async () => {
  let received;
  const runtime = createCodexSdkRuntime({
    codexHome: () => "/home/.codex",
    findCli: () => "/bin/codex",
    runSdk: async (prompt, options) => {
      received = { prompt, options };
      await options.onThread("thread-9");
      await options.onEvent({ type: "turn.started" });
      await options.onEvent({ type: "item.completed", item: { type: "error", message: "Codex is ignoring 1 unrecognized configuration setting. `disable_response_storage` is ignored." } });
      await options.onEvent({ type: "item.completed", item: { type: "error", message: "真正的错误" } });
      await options.onEvent({ type: "item.completed", item: { type: "agent_message", text: "好了" } });
      return { finalResponse: "好了" };
    },
  });
  assert.equal(await runtime.available(), true);
  const events = [];
  const notices = [];
  const threads = [];
  const result = await runtime.runTurn(normalizeTurnRequest({ prompt: "做", workingDirectory: "/w" }), {
    onEvent: (event) => { events.push(event); }, onNotice: (text) => notices.push(text), onThread: (id) => { threads.push(id); },
  });
  assert.deepEqual(result, { finalResponse: "好了", threadId: "thread-9" });
  assert.equal(received.options.codexHome, "/home/.codex");
  assert.equal(received.options.sandboxMode, "read-only");
  assert.equal(notices.length, 1);
  assert.match(notices[0], /disable_response_storage/);
  assert.deepEqual(events.map((event) => event.item?.message ?? event.item?.text ?? event.type), ["turn.started", "真正的错误", "好了"]);
  assert.deepEqual(threads, ["thread-9"]);
  assert.equal(await createCodexSdkRuntime({ findCli: () => undefined }).available(), false);
});

test("Codex App Server 运行时：没有会话 key 的请求用完就关闭进程", async (context) => {
  const dir = await tempDir(context);
  const pool = new CodexSessionPool({
    resolveExecutable: async () => process.execPath,
    spawnProcess: (_executable, _args, options) => spawn(process.execPath, [mockServer], { ...options, env: { ...options.env, MOCK_LOG: join(dir, "log.jsonl") } }),
  });
  context.after(() => pool.closeAll());
  const runtime = createCodexAppServerRuntime({ pool, resolveExecutable: async () => process.execPath });
  const notices = [];
  const result = await runtime.runTurn(normalizeTurnRequest({ prompt: "once", workingDirectory: dir }), { onNotice: (text) => notices.push(text) });
  assert.equal(result.finalResponse, "Done: once");
  assert.ok(result.timing, "带上耗时");
  assert.equal(pool.size, 0, "一次性会话已关闭");
  assert.ok(notices.some((text) => /disable_response_storage/.test(text)), "配置提示走 onNotice");
  await runtime.runTurn(normalizeTurnRequest({ prompt: "keep", workingDirectory: dir, session: { key: "k1" } }));
  assert.equal(pool.size, 1, "有 key 的会话保留");
  await runtime.closeSession("k1");
  assert.equal(pool.size, 0);
});

// ---- 登记处 ----

test("登记处：按偏好选择，偏好不可用时换下一个；指定了运行时就只用它", async () => {
  const unavailable = new ScriptedRuntime({ id: "codex-app-server", available: false });
  const fallback = new ScriptedRuntime({ id: "codex-sdk", reply: () => "SDK 回复" });
  const runtimes = new AgentRuntimes({ preference: "app-server" }).register(unavailable).register(fallback);
  assert.equal(runtimes.preference, "codex-app-server");
  const result = await runtimes.runTurn({ prompt: "x", workingDirectory: "/w" });
  assert.equal(result.runtime, "codex-sdk");
  assert.equal(result.finalResponse, "SDK 回复");
  await assert.rejects(runtimes.runTurn({ prompt: "x", workingDirectory: "/w", runtime: "codex-app-server" }), RuntimeUnavailableError);
  await assert.rejects(runtimes.runTurn({ prompt: "x", workingDirectory: "/w", runtime: "nope" }), /没有登记这个运行时/);
  await assert.rejects(new AgentRuntimes().runTurn({ prompt: "x", workingDirectory: "/w" }), /还没有登记任何运行时/);
  assert.deepEqual((await runtimes.status()).map((item) => [item.id, item.available, item.preferred]), [["codex-app-server", false, true], ["codex-sdk", true, false]]);
  assert.equal(runtimeId("SDK"), "codex-sdk");
  assert.equal(runtimeId(undefined), "");
});

test("登记处：检查运行时形状，请求先规范化，每轮调用日志钩子", async () => {
  const log = [];
  const runtimes = new AgentRuntimes({ hooks: {
    onStart: (summary) => log.push(["start", summary.runtime, summary.files, summary.resumed]),
    onEnd: (summary, result) => log.push(["end", result.runtime, result.threadId !== null]),
    onError: (summary, error, _ms, stopped) => log.push(["error", error.message, stopped]),
  } });
  assert.throws(() => runtimes.register({ id: "x" }), /缺少 label/);
  assert.throws(() => runtimes.register({ id: "x", label: "X", available() {} }), /缺少 runTurn/);
  const scripted = new ScriptedRuntime({ reply: (request) => { if (request.prompt === "boom") throw new Error("坏了"); return "ok"; } });
  runtimes.register(scripted);
  assert.throws(() => runtimes.register(new ScriptedRuntime()), /已经登记过/);
  await runtimes.runTurn({ prompt: "x", workingDirectory: "/w", permissions: { files: "workspace" } });
  assert.equal(scripted.calls[0].permissions.files, "workspace");
  assert.equal(scripted.calls[0].limits.maxAttempts, 1, "运行时拿到的是规范化后的请求");
  const selected = [];
  await assert.rejects(runtimes.runTurn({ prompt: "boom", workingDirectory: "/w" }, { onRuntime: (id) => { selected.push(id); } }), /坏了/);
  assert.deepEqual(selected, ["scripted"]);
  await assert.rejects(runtimes.runTurn({ prompt: "", workingDirectory: "/w" }), /研究任务不能为空/);
  assert.deepEqual(log, [["start", "scripted", "workspace", false], ["end", "scripted", true], ["start", "scripted", "read-only", false], ["error", "坏了", false]]);
});

test("登记处：关闭时通知所有运行时，单个出错不影响其他", async () => {
  const closed = [];
  const runtimes = new AgentRuntimes()
    .register({ ...new ScriptedRuntime({ id: "a" }), available: async () => true, runTurn: async () => ({ finalResponse: "" }), close: async () => { closed.push("a"); throw new Error("x"); }, closeSession: async (key) => { closed.push(`a:${key}`); } })
    .register({ id: "b", label: "B", available: async () => true, runTurn: async () => ({ finalResponse: "" }), close: async () => { closed.push("b"); } });
  await runtimes.closeSession("k");
  await runtimes.closeAll();
  assert.deepEqual(closed, ["a:k", "a", "b"]);
});
