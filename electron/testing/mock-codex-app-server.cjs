// 测试用的假 codex app-server：按 JSON-RPC 协议应答，把收到的请求写进 MOCK_LOG，行为由 MOCK_SCENARIO 和本轮输入控制。
// 输入 "crash" 退出进程；"hang"/"stuck" 开始一条命令后一直不结束（MOCK_SCENARIO=stuck 时中断也不响应，
// MOCK_SCENARIO=gone 时续接会话失败）；"approval" 发起审批请求；"flaky" 第一轮以 502 失败。其他输入：执行一条命令、改一个文件，回复 "Done: <输入>"。
const fs = require("node:fs");
const readline = require("node:readline").createInterface({ input: process.stdin });
const log = (value) => fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify({ pid: process.pid, ...value }) + "\n");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const scenario = process.env.MOCK_SCENARIO || "";
let threadId = null, turns = 0;
const notify = (method, params) => send({ method, params: { threadId, ...params } });
readline.on("line", (line) => {
  const { id, method, params, result, error } = JSON.parse(line);
  if (method) log({ method, params });
  else log({ response: id, result, error });
  switch (method) {
    case "initialize":
      send({ id, result: {} });
      send({ method: "configWarning", params: { summary: "disable_response_storage is ignored" } });
      break;
    case "thread/start": threadId = "thread-new"; send({ id, result: { thread: { id: threadId } } }); break;
    case "thread/resume":
      if (scenario === "gone") { send({ id, error: { code: -1, message: "no rollout found for thread id " + params.threadId } }); break; }
      threadId = params.threadId; send({ id, result: { thread: { id: threadId } } }); break;
    case "turn/start": {
      turns += 1;
      const turnId = "turn-" + turns;
      send({ id, result: { turn: { id: turnId } } });
      notify("turn/started", { turn: { id: turnId } });
      notify("warning", { message: "Model metadata for gpt-x not found" });
      const text = params.input[0].text;
      if (text === "crash") process.exit(5);
      if (text === "hang" || text === "stuck") { notify("item/started", { turnId, item: { type: "commandExecution", id: "c1", command: "sleep", status: "inProgress" } }); break; }
      if (text === "approval") { send({ id: "ask-1", method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "c1", command: "rm -rf /" } }); }
      if (text === "flaky" && turns === 1) {
        notify("error", { turnId, willRetry: true, error: { message: "Reconnecting... 1/5" } });
        notify("item/completed", { turnId, item: { type: "agentMessage", id: "m0", text: "working", phase: "commentary" } });
        notify("turn/completed", { turn: { id: turnId, status: "failed", error: { message: "unexpected status 502 Bad Gateway" } } });
        break;
      }
      notify("item/started", { turnId, item: { type: "commandExecution", id: "c1", command: "pwd", status: "inProgress" } });
      notify("item/commandExecution/outputDelta", { turnId, itemId: "c1", delta: "/w" });
      notify("item/completed", { turnId, item: { type: "commandExecution", id: "c1", command: "pwd", status: "completed", aggregatedOutput: "/work\n", exitCode: 0 } });
      notify("item/completed", { turnId, item: { type: "fileChange", id: "f1", status: "completed", changes: [{ path: "a.txt", kind: { type: "add" } }] } });
      notify("item/agentMessage/delta", { turnId, itemId: "m1", delta: "Do" });
      notify("item/completed", { turnId, item: { type: "agentMessage", id: "m1", text: "Done: " + text, phase: "final_answer" } });
      notify("turn/completed", { turn: { id: turnId, status: "completed" } });
      break;
    }
    case "turn/interrupt":
      send({ id, result: {} });
      if (scenario !== "stuck") notify("turn/completed", { turn: { id: params.turnId, status: "interrupted" } });
      break;
  }
});
