import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExperimentLab } from "./experiments/service.mjs";
import { applyLoopRequest, auditGoal, initialLoop } from "./experiments/loop.mjs";
import { applyRecordRequest, emptyRecord } from "./experiments/stages.mjs";

const projectId = "44444444-4444-4444-8444-444444444444";
const node = process.platform === "win32" ? `& '${process.execPath.replaceAll("'", "''")}'` : JSON.stringify(process.execPath);

async function waitFor(check, timeout = 10_000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error("等待超时");
    await new Promise((done) => setTimeout(done, 40));
  }
}

/** 按顺序消费的脚本化 agent。 */
async function setup(turns) {
  const root = await mkdtemp(join(tmpdir(), "autoresearch-goal-"));
  const pdfPath = join(root, "source.pdf");
  await writeFile(pdfPath, "%PDF-1.4 test");
  const calls = [];
  const lab = new ExperimentLab({
    projectRoot: () => join(root, "project"),
    loadPaper: async () => ({ id: "paper_001", title: "AgentAbstain：会弃权的 agent", pdfPath, chunks: [{ page: 4, text: "Table 4: 59.5" }] }),
    runAgent: async (prompt, options) => {
      calls.push({ prompt, options });
      const turn = turns[calls.length - 1];
      return turn ? turn(options, prompt) : { finalResponse: "没有更多脚本" };
    },
    pollMs: 40,
  });
  const helper = (name) => (options, ...args) => execFileSync(process.execPath, [join(options.workingDirectory, ".ar", name), ...args], {
    env: { ...process.env, AUTORESEARCH_CONVERSATION_ID: options.conversationId }, encoding: "utf8",
  });
  const get = () => lab.get(projectId, "exp_001");
  const idle = async () => {
    const entry = await lab.entry(projectId, "exp_001");
    return !lab.conversationRuntime(entry, entry.experiment.conversations[0]).turn;
  };
  return { root, lab, calls, record: helper("record.mjs"), run: (options, name, command) => helper("run.mjs")(options, name, "--", command), get, idle };
}

test("目标续做引用旧实验，创建独立目标和会话", async () => {
  const ctx = await setup([]);
  try {
    const old = await ctx.lab.create(projectId, { paperId: "paper_001", goal: "核对表 8", mode: "free" });
    await waitFor(ctx.idle);
    const original = await ctx.get();
    const source = await ctx.lab.entry(projectId, old.experiment.id);
    const sourceExperimentPath = join(source.root, "experiment.json");
    const saved = await readFile(sourceExperimentPath, "utf8");
    await assert.rejects(ctx.lab.create(projectId, { paperId: "paper_002", goal: "续做", mode: "goal", sourceExperimentId: old.experiment.id }), /同一篇论文/);

    const next = await ctx.lab.create(projectId, { paperId: "paper_001", goal: "续做", mode: "goal", sourceExperimentId: old.experiment.id });
    assert.notEqual(next.experiment.id, old.experiment.id);
    assert.equal(next.experiment.mode, "goal");
    assert.deepEqual(next.experiment.continuedFrom, { id: old.experiment.id, title: old.experiment.title });
    assert.notEqual(next.experiment.conversations[0].id, old.experiment.conversations[0].id);
    assert.deepEqual(next.repro.targets, []);
    assert.deepEqual(next.jobs, []);
    await waitFor(() => ctx.calls.length === 2);
    assert.ok(ctx.calls[1].prompt.includes(source.workspace));
    assert.match(ctx.calls[1].prompt, /只读核查来源工作区/);
    assert.deepEqual((await ctx.get()).events, original.events);
    assert.equal(await readFile(sourceExperimentPath, "utf8"), saved);
  } finally {
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("目标模式：先问清楚目标，确认后一轮一轮做，等任务时不空转，平台核对通过才算完成", async () => {
  const ctx = await setup([
    // 第 1 轮：问清楚目标，登记目标数字和目标。
    async (options, prompt) => {
      assert.match(prompt, /\[目标循环\][\s\S]*问清楚目标/);
      await options.onThread("thread-1");
      ctx.record(options, "target", "--id", "T1", "--kind", "repro", "--method", "论文 1 · AgentAbstain", "--dataset", "配对评测集", "--name", "8 类宏平均", "--paper", "59.5", "--where", "Table 4, p.6", "--tolerance", "2");
      ctx.record(options, "goal", "--objective", "复现论文 1 在配对评测集上的 8 类宏平均", "--done", "数字核实且差距在 ±2 内", "--ask", "花钱超过 $20");
      return { finalResponse: "目标已写好，请确认。" };
    },
    // 第 2 轮：研究者确认后开始；换到“官方权重评测”，提交评测任务。
    async (options, prompt) => {
      assert.match(prompt, /研究者确认了目标/);
      assert.match(prompt, /<研究者写的目标>\n复现论文 1/);
      assert.equal(options.threadId, "thread-1");
      await options.onThread("thread-1");
      await options.onEvent({ type: "item.completed", item: { type: "agent_message", text: "先用官方权重跑一遍评测。" } });
      await options.onEvent({ type: "item.started", item: { type: "command_execution", command: "ls" } });
      await options.onEvent({ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0, status: "completed", aggregated_output: "eval.cjs" } });
      ctx.record(options, "focus", "--stage", "official");
      await writeFile(join(options.workingDirectory, "eval.cjs"), "require('fs').mkdirSync('runs',{recursive:true});require('fs').writeFileSync('runs/eval.json',JSON.stringify({acc:0.588}));");
      ctx.run(options, "eval", `${node} eval.cjs`);
      ctx.record(options, "round", "--did", "提交官方权重评测", "--next", "等评测结束");
      await options.onEvent({ type: "item.completed", item: { type: "agent_message", text: "评测已提交。" } });
      return { finalResponse: "评测已提交。" };
    },
    // 第 3 轮：任务结束被叫醒（换了新会话），登记结果并申请完成，但没写结论。
    async (options, prompt) => {
      assert.equal(options.threadId, null, "换到新的一部分时开新会话");
      assert.match(prompt, /开始新的一部分/);
      const job = /后台任务 eval（(job_\d+)）/.exec(prompt)?.[1];
      assert.ok(job);
      ctx.record(options, "result", "--target", "T1", "--value", "58.8", "--file", "runs/eval.json", "--key", "acc", "--job", job);
      ctx.record(options, "complete", "--summary", "数字对上了");
      return { finalResponse: "登记了结果，申请完成。" };
    },
    // 第 4 轮：平台核对没通过，自动开始下一轮；补上结论再申请。
    async (options, prompt) => {
      assert.match(prompt, /平台核对没通过：还差 写了结论/);
      ctx.record(options, "conclusion", "--text", "复现成功，差 0.7。");
      ctx.record(options, "summary", "--stage", "official", "--text", "官方权重 58.8，在误差内");
      ctx.record(options, "complete", "--summary", "结果和结论都登记了");
      return { finalResponse: "补上了结论。" };
    },
  ]);
  try {
    const created = await ctx.lab.create(projectId, { paperId: "paper_001", goal: "复现主要结果", mode: "goal" });
    assert.equal(created.experiment.mode, "goal");
    assert.equal(created.experiment.conversations.length, 1);
    assert.equal(created.experiment.conversations[0].title, "实验 agent");
    const workspace = join(ctx.root, "project", "Experiments", "PaperReproductions", "exp_001", "workspace");
    assert.match(await readFile(join(workspace, "AGENTS.md"), "utf8"), /七个参考阶段/);

    // 问清楚目标之后停下来等确认，不自动往下做。
    await waitFor(async () => (await ctx.get()).experiment.loop.draftedAt && await ctx.idle());
    await new Promise((done) => setTimeout(done, 150));
    let snapshot = await ctx.get();
    assert.equal(ctx.calls.length, 1);
    assert.equal(snapshot.experiment.loop.status, "clarifying");
    assert.equal(snapshot.experiment.loop.objective, "复现论文 1 在配对评测集上的 8 类宏平均");
    assert.equal(snapshot.repro.targets[0].kind, "repro");
    assert.equal(snapshot.repro.targets[0].dataset, "配对评测集");
    assert.ok(snapshot.events.some((event) => event.type === "system" && /写好了目标/.test(event.text)));
    const summary = (await ctx.lab.list(projectId))[0];
    assert.equal(summary.status, "needs_input");

    await ctx.lab.loopAction(projectId, "exp_001", "confirm");
    // 第 2 轮提交任务后，任务没结束前不开新的一轮；任务结束把结果交回去，第 3 轮申请完成被退回，第 4 轮补齐。
    await waitFor(async () => (await ctx.get()).experiment.loop.status === "complete" && await ctx.idle());
    await new Promise((done) => setTimeout(done, 150));
    snapshot = await ctx.get();
    assert.equal(ctx.calls.length, 4);
    const { loop } = snapshot.experiment;
    assert.deepEqual(loop.rounds.map((round) => round.trigger), ["开始", "你确认了目标", "任务结束", "继续"]);
    assert.equal(loop.rounds[1].did, "提交官方权重评测");
    assert.equal(loop.rounds[2].did, "登记了结果，申请完成。");
    assert.equal(loop.completion.ok, true);
    assert.equal(snapshot.repro.stages.official.summary, "官方权重 58.8，在误差内");
    assert.equal(snapshot.repro.results[0].stage, "official");
    // 中途说的话作为过程消息出现，最后一句仍是 agent 的答复。
    assert.ok(snapshot.events.some((event) => event.type === "note" && event.text === "先用官方权重跑一遍评测。"));
    assert.equal(snapshot.events.filter((event) => event.type === "agent" && event.text === "评测已提交。").length, 1);
    // 记录按 agent 正在做的部分分段。
    assert.equal(snapshot.events.find((event) => event.type === "job").stage, "official");
    assert.ok(snapshot.events.some((event) => /目标核对通过/.test(event.text ?? "")));
    assert.match(await readFile(join(workspace, "REPRO.md"), "utf8"), /论文 1 · AgentAbstain × 配对评测集/);
  } finally {
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("目标模式：连续两轮没有进展就停下找研究者；暂停后不开新的一轮，继续后接着做", async () => {
  let gateStarted = false;
  const ctx = await setup([
    async (options) => {
      ctx.record(options, "target", "--id", "T1", "--paper", "59.5", "--where", "Table 4", "--name", "宏平均");
      ctx.record(options, "goal", "--objective", "复现 T1", "--done", "T1 核实");
      return { finalResponse: "目标写好了" };
    },
    async () => ({ finalResponse: "想了想，没动手" }),
    async () => ({ finalResponse: "还是没动手" }),
    async (options) => {
      await options.onEvent({ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0, status: "completed", aggregated_output: "" } });
      return { finalResponse: "这次看了文件" };
    },
    async () => ({ finalResponse: "空转一" }),
    async () => ({ finalResponse: "空转二" }),
    async (options) => {
      gateStarted = true;
      await new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason)));
    },
  ]);
  try {
    await ctx.lab.create(projectId, { paperId: "paper_001", goal: "复现", mode: "goal" });
    await waitFor(async () => (await ctx.get()).experiment.loop.draftedAt && await ctx.idle());
    await ctx.lab.loopAction(projectId, "exp_001", "confirm");
    await waitFor(async () => (await ctx.get()).experiment.loop.status === "blocked" && await ctx.idle());
    let snapshot = await ctx.get();
    assert.equal(ctx.calls.length, 3);
    assert.match(snapshot.experiment.loop.reason, /连续 2 轮没有任何进展/);

    // 暂停状态下点继续：重新开始一轮。
    await ctx.lab.loopAction(projectId, "exp_001", "pause");
    assert.equal((await ctx.get()).experiment.loop.status, "paused");
    await ctx.lab.loopAction(projectId, "exp_001", "resume");
    // 这一轮有动作，平台接着开下一轮；后面两轮又没有动作，再次停下。
    await waitFor(async () => ctx.calls.length === 6 && (await ctx.get()).experiment.loop.status === "blocked" && await ctx.idle());
    snapshot = await ctx.get();
    assert.deepEqual(snapshot.experiment.loop.rounds.slice(-3).map((round) => [round.trigger, round.actions]), [["你点了继续", 1], ["继续", 0], ["继续", 0]]);

    // 停止 agent 等于暂停：之后不会自动开始新的一轮。
    await ctx.lab.loopAction(projectId, "exp_001", "resume");
    await waitFor(() => gateStarted);
    await ctx.lab.stop(projectId, "exp_001");
    await new Promise((done) => setTimeout(done, 200));
    snapshot = await ctx.get();
    assert.equal(snapshot.experiment.loop.status, "paused");
    assert.equal(ctx.calls.length, 7);
  } finally {
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("目标模式：平台通知等后台任务确认，上一轮出错时也不会自动唤醒", async () => {
  const ctx = await setup([
    async (options) => {
      ctx.record(options, "goal", "--objective", "复现实验", "--done", "核实指标");
      return { finalResponse: "目标写好了" };
    },
    async (options) => {
      ctx.run(options, "eval", "echo results");
      return { finalResponse: "等待批准" };
    },
    async (_options, prompt) => {
      assert.match(prompt, /研究者决定不运行后台任务/);
      await ctx.lab.notify(projectId, "exp_001", "后台任务触发的通知", true);
      throw new Error("模拟上游错误");
    },
  ]);
  try {
    await ctx.lab.create(projectId, { paperId: "paper_001", goal: "复现", mode: "goal", settings: { approveJobs: true } });
    await waitFor(async () => (await ctx.get()).experiment.loop.draftedAt && await ctx.idle());
    await ctx.lab.loopAction(projectId, "exp_001", "confirm");
    const pending = await waitFor(async () => await ctx.idle() && (await ctx.get()).jobs.find((item) => item.status === "pending"));
    await ctx.lab.notify(projectId, "exp_001", "等待任务确认期间收到的通知", true);
    assert.equal(ctx.calls.length, 2);

    await ctx.lab.jobAction(projectId, "exp_001", pending.id, "reject");
    const blocked = await waitFor(async () => {
      const snapshot = await ctx.get();
      return snapshot.experiment.loop.status === "blocked" && snapshot;
    });
    assert.match(blocked.experiment.loop.reason, /上一轮出错：模拟上游错误/);
    assert.equal(ctx.calls.length, 3);
  } finally {
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("目标循环命令：目标确认后 agent 不能改；平台核对只看核实过的结果", () => {
  const loop = initialLoop();
  const record = emptyRecord();
  assert.equal(applyLoopRequest(loop, record, { command: "goal", args: { objective: "复现" } }).message, "目标需要 --objective（要做成什么）和 --done（做到什么算完成）。");
  assert.deepEqual(applyLoopRequest(loop, record, { command: "goal", args: { objective: "复现", done: "T1 核实" } }), { drafted: true });
  loop.status = "active";
  assert.match(applyLoopRequest(loop, record, { command: "goal", args: { objective: "改", done: "改" } }).message, /不能再由你修改/);
  assert.match(applyLoopRequest(loop, record, { command: "focus", args: { stage: "nope" } }).message, /--stage 只能是/);

  assert.deepEqual(applyRecordRequest(record, { command: "target", args: { id: "T1", paper: "59.5", where: "Table 4", tolerance: "1" } }), {});
  assert.match(applyRecordRequest(record, { command: "target", args: { id: "T2", kind: "variant" } }).message, /--baseline/);
  assert.deepEqual(applyRecordRequest(record, { command: "target", args: { id: "T2", kind: "variant", baseline: "T1", method: "我的方法" } }), {});
  record.results.push({ target: "T1", value: 57.8, valueText: "57.8", verified: false });
  let audit = auditGoal(record);
  assert.equal(audit.ok, false);
  assert.equal(audit.missingNumbers, 2);
  record.results.push({ target: "T1", value: 57.8, valueText: "57.8", verified: true }, { target: "T2", value: 61, valueText: "61", verified: true });
  audit = auditGoal(record);
  assert.deepEqual(audit.missing, ["差距在误差内，或写了偏差原因", "写了结论"]);
  record.deviations.push({ target: "T1", what: "换了模型" });
  record.conclusion = { text: "完成" };
  assert.equal(auditGoal(record).ok, true);
});

test("目标模式：实验 agent 工作时发的消息排队，这一轮结束后马上交给它", async () => {
  let release;
  let started = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const ctx = await setup([
    async () => {
      started = true;
      await gate;
      return { finalResponse: "读完论文了" };
    },
    async (options, prompt) => {
      assert.match(prompt, /研究者在你工作时发来消息：\n只复现表 4/);
      return { finalResponse: "好的，只看表 4" };
    },
  ]);
  try {
    await ctx.lab.create(projectId, { paperId: "paper_001", goal: "复现", mode: "goal" });
    await waitFor(() => started);
    await ctx.lab.send(projectId, "exp_001", "只复现表 4");
    let snapshot = await ctx.get();
    assert.ok(snapshot.events.some((event) => event.type === "user" && event.text === "只复现表 4" && event.queued === true));
    assert.equal(ctx.calls.length, 1);
    release();
    await waitFor(async () => ctx.calls.length === 2 && await ctx.idle());
    snapshot = await ctx.get();
    assert.deepEqual(snapshot.experiment.loop.rounds.map((round) => round.trigger), ["开始", "你的消息"]);
  } finally {
    release();
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("文件管理器：按文件夹列出、预览、新建和改名，平台文件改不了", async () => {
  const ctx = await setup([async () => ({ finalResponse: "好" })]);
  try {
    await ctx.lab.create(projectId, { paperId: "paper_001", goal: "复现", mode: "goal" });
    await waitFor(() => ctx.idle());
    const root = await ctx.lab.listDirectory(projectId, "exp_001", "");
    assert.ok(root.entries.some((item) => item.name === "paper" && item.kind === "directory"));
    assert.ok(!root.entries.some((item) => item.name === ".ar"), "根目录不显示平台文件夹");
    assert.equal(root.entries[0].kind, "directory", "文件夹排在前面");
    await ctx.lab.makeDirectory(projectId, "exp_001", "", "runs");
    const workspace = join(ctx.root, "project", "Experiments", "PaperReproductions", "exp_001", "workspace");
    await writeFile(join(workspace, "runs", "summary.json"), JSON.stringify({ acc: 0.5 }));
    const runs = await ctx.lab.listDirectory(projectId, "exp_001", "runs");
    assert.deepEqual(runs.entries.map((item) => item.path), ["runs/summary.json"]);
    const preview = await ctx.lab.previewFile(projectId, "exp_001", "runs/summary.json");
    assert.equal(preview.kind, "json");
    assert.match(preview.text, /"acc": 0.5/);
    await ctx.lab.renamePath(projectId, "exp_001", "runs/summary.json", "eval.json");
    assert.deepEqual((await ctx.lab.listDirectory(projectId, "exp_001", "runs")).entries.map((item) => item.name), ["eval.json"]);
    await assert.rejects(ctx.lab.renamePath(projectId, "exp_001", ".ar/record.mjs", "x.mjs"), /平台文件/);
    await assert.rejects(ctx.lab.renamePath(projectId, "exp_001", "REPRO.md", "x.md"), /平台维护/);
    await assert.rejects(ctx.lab.editablePath(projectId, "exp_001", "runs/../agents.md"), /平台维护/);
    await assert.rejects(ctx.lab.editablePath(projectId, "exp_001", "./.AR/logs"), /平台文件/);
    await assert.rejects(ctx.lab.makeDirectory(projectId, "exp_001", "", "../outside"), /名字无效/);
    await assert.rejects(ctx.lab.listDirectory(projectId, "exp_001", "../.."), /只能打开实验工作目录/);
    assert.ok((await ctx.lab.listDirectory(projectId, "exp_001", ".ar/logs")).path === ".ar/logs", "日志文件夹可以直接打开");
  } finally {
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
