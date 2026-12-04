import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { CodexSessionPool, describeTiming, sdkItem } from "./codex-sessions.mjs";

// 假的 codex app-server，见 testing/mock-codex-app-server.cjs。
const mock = readFileSync(new URL("./testing/mock-codex-app-server.cjs", import.meta.url), "utf8");

async function setup(context, { scenario = "", idleMs, wait } = {}) {
  const root = await mkdtemp(join(tmpdir(), "codex-sessions-"));
  const logPath = join(root, "log.jsonl");
  const spawned = [];
  const pool = new CodexSessionPool({
    idleMs,
    wait,
    resolveExecutable: async () => process.execPath,
    spawnProcess: (_executable, _args, options) => {
      const child = spawn(process.execPath, ["-e", mock], { ...options, env: { ...options.env, MOCK_LOG: logPath, MOCK_SCENARIO: options.env.MOCK_SCENARIO ?? scenario } });
      spawned.push(child);
      return child;
    },
  });
  context.after(async () => {
    await pool.closeAll();
    await rm(root, { recursive: true, force: true });
  });
  const messages = async () => (await readFile(logPath, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const base = { sessionKey: "exp_001/conv_a", workingDirectory: root, env: { PATH: process.env.PATH ?? "" }, codexHome: join(root, ".codex"), mcpServers: { autoresearch_questions: { command: "node", args: ["q.mjs"] } } };
  return { pool, spawned, messages, base, root };
}

test("同一个会话的多轮复用常驻进程：第二轮不再启动进程、不再载入会话", async (context) => {
  const { pool, spawned, messages, base } = await setup(context);
  const events = [], warnings = [], threads = [];
  const options = { ...base, threadId: null, onEvent: (event) => events.push(event), onWarning: (text) => warnings.push(text), onThread: (id) => threads.push(id), shellEnvironment: { AUTORESEARCH_CONVERSATION_ID: "conv_a" }, networkAccessEnabled: true, webSearchMode: "live", reasoningEffort: "high", model: "gpt-x" };
  const first = await pool.run("hello", options);
  assert.equal(first.finalResponse, "Done: hello");
  assert.equal(first.threadId, "thread-new");
  assert.deepEqual(threads, ["thread-new"]);
  assert.equal(first.timing.reused, false);
  assert.equal(first.timing.spawned, true);
  assert.ok(first.timing.firstResponseMs >= 0);
  assert.match(describeTiming(first.timing), /^准备 \d+\.\d 秒（启动 Codex） · 模型首次响应 \d+\.\d 秒 · 共 \d+\.\d 秒$/);
  const second = await pool.run("again", { ...options, threadId: first.threadId });
  assert.equal(second.finalResponse, "Done: again");
  assert.equal(second.timing.reused, true);
  assert.match(describeTiming(second.timing), /复用常驻会话/);
  assert.equal(spawned.length, 1, "两轮只启动一次 codex app-server");
  const log = await messages();
  assert.deepEqual(log.filter((item) => item.method).map((item) => item.method), ["initialize", "initialized", "thread/start", "turn/start", "turn/start"]);
  const start = log.find((item) => item.method === "thread/start").params;
  assert.equal(start.sandbox, "workspace-write");
  assert.equal(start.approvalPolicy, "never");
  assert.equal(start.config.web_search, "live");
  assert.deepEqual(start.config.mcp_servers, base.mcpServers);
  assert.deepEqual(start.config.shell_environment_policy.set, { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", AUTORESEARCH_CONVERSATION_ID: "conv_a" });
  const turn = log.find((item) => item.method === "turn/start").params;
  assert.deepEqual(turn.sandboxPolicy, { type: "workspaceWrite", writableRoots: [], networkAccess: true });
  assert.equal(turn.effort, "high");
  assert.equal(turn.model, "gpt-x");
  // 事件转换成 SDK 格式：实验和讨论的事件处理不用改。
  // 统一的事件格式：turn.started、各项、turn.completed（见 agent-runtime/contract.mjs）。
  assert.deepEqual(events.slice(0, 6).map((event) => [event.type, event.item?.type ?? null]), [["turn.started", null], ["item.started", "command_execution"], ["item.completed", "command_execution"], ["item.completed", "file_change"], ["item.completed", "agent_message"], ["turn.completed", null]]);
  assert.equal(events[2].item.aggregated_output, "/work\n");
  assert.equal(events[2].item.exit_code, 0);
  assert.deepEqual(events[3].item.changes, [{ path: "a.txt", kind: "add" }]);
  // 配置警告和模型元数据提示：同一个常驻会话只给一次。
  assert.deepEqual(warnings, ["disable_response_storage is ignored", "Model metadata for gpt-x not found"]);
});

test("会话配置变了就换进程并续接原会话；空闲后关闭进程；找不到原会话时新建", async (context) => {
  const { pool, spawned, messages, base } = await setup(context, { idleMs: 200 });
  const threads = [];
  const first = await pool.run("one", { ...base, onThread: (id) => threads.push(id) });
  const second = await pool.run("two", { ...base, threadId: first.threadId, mcpServers: { other: { command: "node" } } });
  assert.equal(spawned.length, 2);
  assert.equal(second.timing.resumed, true);
  assert.match(describeTiming(second.timing), /启动 Codex 并续接会话/);
  const resume = (await messages()).find((item) => item.method === "thread/resume");
  assert.equal(resume.params.threadId, "thread-new");
  assert.equal(resume.params.excludeTurns, true);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(pool.size, 0, "空闲后关闭进程");
  assert.notEqual(spawned[1].exitCode ?? spawned[1].signalCode, null);
  const gone = await pool.run("three", { ...base, threadId: "thread-missing", env: { ...base.env, MOCK_SCENARIO: "gone" }, onThread: (id) => threads.push(id) });
  assert.equal(gone.threadId, "thread-new");
  assert.deepEqual(threads, ["thread-new", null, "thread-new"]);
});

test("停止回合：发送中断，进程保留给下一轮；进程崩溃后下一轮重新启动并续接", async (context) => {
  const { pool, spawned, messages, base } = await setup(context);
  const controller = new AbortController();
  const events = [];
  const running = pool.run("hang", { ...base, signal: controller.signal, onEvent: (event) => events.push(event) });
  await new Promise((resolve) => { const check = () => events.length ? resolve() : setTimeout(check, 10); check(); });
  controller.abort(new Error("已停止"));
  await assert.rejects(running, /已停止/);
  assert.ok((await messages()).some((item) => item.method === "turn/interrupt"));
  const next = await pool.run("after stop", { ...base, threadId: "thread-new" });
  assert.equal(next.timing.reused, true);
  assert.equal(spawned.length, 1);
  await assert.rejects(pool.run("crash", { ...base, threadId: "thread-new" }), /已退出/);
  assert.equal(pool.size, 0);
  const recovered = await pool.run("back", { ...base, threadId: "thread-new" });
  assert.equal(recovered.finalResponse, "Done: back");
  assert.equal(spawned.length, 2);
  assert.equal(recovered.timing.resumed, true);
});

test("中断没有回应时关掉会话；审批请求一律拒绝；事件处理出错时停止本轮", async (context) => {
  const { pool, spawned, messages, base } = await setup(context, { scenario: "stuck" });
  const controller = new AbortController();
  const running = pool.run("stuck", { ...base, signal: controller.signal, onEvent: () => controller.abort() });
  await assert.rejects(running);
  assert.equal(pool.size, 0, "中断 7.5 秒内没有收尾就关掉进程");
  assert.equal(spawned[0].killed || spawned[0].exitCode !== null || spawned[0].signalCode !== null, true);

  const second = await setup(context);
  const result = await second.pool.run("approval", { ...second.base });
  assert.equal(result.finalResponse, "Done: approval");
  const answer = (await second.messages()).find((item) => item.response === "ask-1");
  assert.deepEqual(answer.result, { decision: "decline" });
  await assert.rejects(second.pool.run("hang", { ...second.base, onEvent: () => { throw new Error("Windows 命令执行器初始化失败"); } }), /命令执行器初始化失败/);
  assert.ok((await second.messages()).some((item) => item.method === "turn/interrupt"));
});

test("上游临时错误：续接原会话发继续提示，不重放原任务", async (context) => {
  const waits = [];
  const { pool, messages, base } = await setup(context, { wait: async (ms) => { waits.push(ms); } });
  const retries = [];
  const result = await pool.run("flaky", { ...base, maxRecoveryAttempts: 3, onRetry: (info) => retries.push(info.phase) });
  assert.match(result.finalResponse, /^Done: \[平台连接恢复\]/);
  assert.deepEqual(retries, ["reconnecting", "waiting", "resuming"]);
  assert.equal(waits.length, 1);
  const turns = (await messages()).filter((item) => item.method === "turn/start");
  assert.equal(turns.length, 2);
  assert.equal(turns[0].params.input[0].text, "flaky");
  await assert.rejects(pool.run("flaky", { ...base, sessionKey: "other" }), /502/, "没有开启恢复时直接报错");
});

test("App Server 条目转换", () => {
  assert.deepEqual(sdkItem({ type: "webSearch", id: "w", query: "codex" }), { id: "w", type: "web_search", query: "codex" });
  assert.deepEqual(sdkItem({ type: "mcpToolCall", id: "m", server: "autoresearch_questions", tool: "request_user_input", status: "inProgress" }), { id: "m", type: "mcp_tool_call", server: "autoresearch_questions", tool: "request_user_input", status: "in_progress" });
  assert.equal(sdkItem({ type: "userMessage", id: "u" }), null);
});
