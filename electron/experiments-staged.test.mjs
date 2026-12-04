import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExperimentLab } from "./experiments/service.mjs";
import { applyRecordRequest, emptyRecord, initialStages, renderReproMarkdown, stageChecks, verifyResult } from "./experiments/stages.mjs";

const projectId = "33333333-3333-4333-8333-333333333333";

async function waitFor(check, timeout = 10_000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error("等待超时");
    await new Promise((done) => setTimeout(done, 40));
  }
}

const stageOf = (prompt) => /当前会话负责第 \d 阶段「([^」]+)」/.exec(prompt)?.[1] ?? "";

/** 按阶段脚本化的 agent：每个阶段一组回合，按顺序消费。 */
async function setup(script) {
  const root = await mkdtemp(join(tmpdir(), "autoresearch-staged-"));
  const pdfPath = join(root, "source.pdf");
  await writeFile(pdfPath, "%PDF-1.4 test");
  const calls = [];
  const used = new Map();
  const lab = new ExperimentLab({
    projectRoot: () => join(root, "project"),
    loadPaper: async () => ({ id: "paper_001", title: "ReflexTune：基于失败反馈的微调", pdfPath, chunks: [{ page: 7, text: "Table 2: pass@1 62.8" }] }),
    runAgent: async (prompt, options) => {
      const stage = stageOf(prompt);
      calls.push({ prompt, options, stage });
      const index = used.get(stage) ?? 0;
      used.set(stage, index + 1);
      const turn = script[stage]?.[index];
      return turn ? turn(options, prompt) : { finalResponse: `${stage} 回合完成` };
    },
    pollMs: 40,
  });
  const record = (options, ...args) => execFileSync(process.execPath, [join(options.workingDirectory, ".ar", "record.mjs"), ...args], {
    env: { ...process.env, AUTORESEARCH_CONVERSATION_ID: options.conversationId }, encoding: "utf8",
  });
  const run = (options, name, command) => execFileSync(process.execPath, [join(options.workingDirectory, ".ar", "run.mjs"), name, "--", command], {
    env: { ...process.env, AUTORESEARCH_CONVERSATION_ID: options.conversationId }, encoding: "utf8",
  });
  const get = () => lab.get(projectId, "exp_001");
  const stage = async (id) => (await get()).experiment.stages.items.find((item) => item.id === id);
  const idle = async (id) => {
    const state = await stage(id);
    const conversation = (await get()).experiment.conversations.find((item) => item.id === state.conversationId);
    return conversation && conversation.agent !== "working" && !lab.conversationRuntime(await lab.entry(projectId, "exp_001"), conversation).turn;
  };
  return { root, lab, calls, record, run, get, stage, idle };
}

const node = process.platform === "win32" ? `& '${process.execPath.replaceAll("'", "''")}'` : JSON.stringify(process.execPath);

test("分阶段复现：每个阶段一个会话，按完成条件推进，只在定目标、训练计划和比对归档停下", async () => {
  const ctx = await setup({
    定目标: [async (options) => {
      ctx.record(options, "target", "--id", "T1", "--name", "HumanEval", "--metric", "pass@1", "--paper", "62.8", "--where", "Table 2, p.7", "--tolerance", "0.5");
      ctx.record(options, "tier", "--value", "run", "--reason", "代码和权重都已发布");
      ctx.record(options, "stage", "done", "--summary", "复现 Table 2 的 HumanEval，单卡约 1 小时");
      return { finalResponse: "目标已登记" };
    }],
    读代码: [
      async (options) => {
        ctx.record(options, "stage", "done", "--summary", "还没登记代码");
        return { finalResponse: "提交完成" };
      },
      async (options, prompt) => {
        assert.match(prompt, /还不能完成，缺少：已登记代码仓库和版本/);
        ctx.record(options, "code", "--repo", "github.com/x/y", "--version", "v1.0");
        ctx.record(options, "map", "--target", "T1", "--script", "eval.py", "--metric-code", "eval.py:142");
        ctx.record(options, "stage", "done", "--summary", "用 v1.0 标签");
        return { finalResponse: "补齐了" };
      },
    ],
    搭环境: [async (options) => {
      ctx.record(options, "stage", "done", "--summary", "环境可用", "--check", `${node} -e "process.exit(0)"`);
      return { finalResponse: "检查已提交" };
    }],
    数据和权重: [async () => ({ finalResponse: "数据还在看" })],
    官方权重评测: [
      async (options) => {
        await writeFile(join(options.workingDirectory, "eval.cjs"), "require('fs').mkdirSync('runs',{recursive:true});require('fs').writeFileSync('runs/eval.json',JSON.stringify({acc:0.627}));");
        ctx.run(options, "eval", `${node} eval.cjs`);
        return { finalResponse: "评测已提交" };
      },
      async (options, prompt) => {
        const job = /后台任务 eval（(job_\d+)）/.exec(prompt)?.[1];
        assert.ok(job, "评测结果会交回同一个阶段会话");
        ctx.record(options, "result", "--target", "T1", "--value", "70.0", "--file", "runs/eval.json", "--job", job);
        ctx.record(options, "result", "--target", "T1", "--value", "62.7", "--file", "runs/eval.json", "--key", "acc", "--job", job);
        ctx.record(options, "stage", "done", "--summary", "官方权重 62.7，在误差内");
        return { finalResponse: "登记了" };
      },
    ],
    训练复现: [async (options) => {
      ctx.run(options, "smoke", `${node} -e "process.exit(0)"`);
      ctx.record(options, "stage", "plan", "--summary", "单卡 3 个种子，约 6 小时");
      return { finalResponse: "计划已提交" };
    }],
  });
  try {
    const created = await ctx.lab.create(projectId, { paperId: "paper_001", goal: "复现 Table 2" });
    assert.equal(created.experiment.conversations[0].title, "1 定目标");
    assert.equal(created.experiment.conversations[0].stageId, "target");
    const workspace = join(ctx.root, "project", "Experiments", "PaperReproductions", "exp_001", "workspace");
    assert.match(await readFile(join(workspace, "AGENTS.md"), "utf8"), /7 个固定阶段/);
    assert.ok(existsSync(join(workspace, ".ar", "record.mjs")));
    await waitFor(() => ctx.calls.length > 0);
    assert.match(ctx.calls[0].prompt, /\[复现阶段\][\s\S]*第 1 阶段「定目标」[\s\S]*本阶段目标/);

    // 1 定目标：满足条件后等研究者确认，不自动往下走。
    await waitFor(async () => (await ctx.stage("target")).status === "review");
    let snapshot = await ctx.get();
    assert.equal(snapshot.repro.targets[0].paper, 62.8);
    assert.equal(snapshot.repro.tier.value, "run");
    assert.match(snapshot.record, /\| T1 HumanEval（pass@1） \| 62\.8（Table 2, p\.7） ±0\.5 \| 未运行/);
    assert.equal((await ctx.stage("code")).status, "pending");
    await assert.rejects(ctx.lab.saveRecord(projectId, "exp_001", "随便改"), /由平台生成/);

    await ctx.lab.stageAction(projectId, "exp_001", "target", "confirm");
    assert.equal((await ctx.stage("target")).status, "done");

    // 2 读代码：缺条件时告诉 agent 缺什么并唤醒它，补齐后自动进入搭环境。
    await waitFor(async () => (await ctx.stage("code")).status === "done");
    const codeCall = ctx.calls.find((call) => call.stage === "读代码");
    assert.match(codeCall.prompt, /之前阶段的结论：\n- 1 定目标：复现 Table 2 的 HumanEval/);
    assert.notEqual(codeCall.options.conversationId, created.experiment.conversations[0].id, "每个阶段一个新会话");
    assert.equal(codeCall.options.threadId, null);

    // 3 搭环境：检查命令作为后台任务运行，成功后自动进入下一阶段。
    await waitFor(async () => (await ctx.stage("environment")).status === "done");
    assert.equal((await ctx.stage("environment")).check.status, "passed");
    assert.equal((await ctx.get()).jobs.find((job) => job.id === "job_001").name, "check-environment");

    // 4 数据和权重：研究者跳过，写明原因。
    await waitFor(() => ctx.idle("data"));
    await assert.rejects(ctx.lab.stageAction(projectId, "exp_001", "data", "skip"), /原因/);
    await ctx.lab.stageAction(projectId, "exp_001", "data", "skip", "数据已在共享盘校验过");

    // 5 官方权重评测：编造的数值核对不通过，真实数值核对通过后进入训练。
    await waitFor(async () => (await ctx.stage("official")).status === "done");
    snapshot = await ctx.get();
    const [fake, real] = snapshot.repro.results;
    assert.equal(fake.verified, false);
    assert.match(fake.problems.join(), /找不到数值 70\.0/);
    assert.equal(real.verified, true);
    assert.equal(real.stage, "official");
    assert.match(snapshot.record, /\| 62\.7 \| -0\.1 \| 在误差内 \| 官方权重评测 · job_002 · runs\/eval\.json \|/);
    assert.match(snapshot.record, /### 4 数据和权重（已跳过）\n\n跳过原因：数据已在共享盘校验过/);

    // 6 训练复现：计划确认前后台任务一律等确认；提交计划后停下。
    await waitFor(async () => (await ctx.stage("train")).status === "review");
    snapshot = await ctx.get();
    const smoke = snapshot.jobs.find((job) => job.name === "smoke");
    assert.equal(smoke.status, "pending");
    assert.ok(snapshot.events.some((event) => /训练计划还没有确认/.test(event.text ?? "")));
    assert.equal(snapshot.repro.plan.summary, "单卡 3 个种子，约 6 小时");
    await waitFor(() => ctx.idle("train"));
    const before = ctx.calls.length;
    await ctx.lab.stageAction(projectId, "exp_001", "train", "confirm", "先跑 1 个种子");
    const train = await ctx.stage("train");
    assert.equal(train.status, "active");
    assert.ok(train.planApprovedAt);
    await waitFor(() => ctx.calls.length > before);
    assert.match(ctx.calls.at(-1).prompt, /确认了训练计划[\s\S]*先跑 1 个种子/);
    assert.deepEqual((await ctx.lab.list(projectId))[0].stage, { id: "train", index: 6, title: "训练复现", status: "active" });
  } finally {
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("比对归档在其他阶段的任务结束并重新核对条件后才能验收", async () => {
  const ctx = await setup({});
  try {
    await ctx.lab.create(projectId, { paperId: "paper_001", goal: "核对表 2" });
    await waitFor(() => ctx.idle("target"));
    const entry = await ctx.lab.entry(projectId, "exp_001");
    const report = entry.experiment.stages.items.find((item) => item.id === "report");
    const primary = entry.experiment.conversations[0];
    const review = { ...structuredClone(primary), id: "conv_report", stageId: "report" };
    entry.experiment.conversations.push(review);
    report.conversationId = review.id;
    for (const item of entry.experiment.stages.items) item.status = item === report ? "review" : "done";
    entry.repro.targets.push({ id: "T1", name: "准确率", paper: 62.8 });
    entry.repro.deviations.push({ target: "T1", what: "权重缺失", why: "作者未发布", impact: "保留偏差" });
    entry.repro.conclusion = { text: "复算已完成。" };
    entry.repro.stages.report = { summary: "复核结束。" };
    const waitingJob = { id: "job_001", name: "训练评测", status: "pending", conversationId: primary.id };
    entry.jobs.set(waitingJob.id, waitingJob);
    const accept = () => ctx.lab.stageAction(projectId, "exp_001", "report", "confirm");
    await assert.rejects(accept(), /未结束的后台任务：job_001/);
    waitingJob.status = "running";
    await assert.rejects(accept(), /未结束的后台任务：job_001/);
    waitingJob.status = "rejected";
    await assert.rejects(accept(), /有一键重跑脚本/);
    assert.equal(report.status, "review");
    await writeFile(join(entry.workspace, "reproduce.ps1"), 'Write-Output "ok"\n');
    const result = { target: "T1", verified: true, value: 62.8, valueText: "62.8", file: "eval.json", key: "score", job: waitingJob.id };
    entry.repro.results.push(result);
    waitingJob.status = "done";
    await assert.rejects(accept(), /T1 的验收证据需要重新核对.*eval\.json/);
    await writeFile(join(entry.workspace, "eval.json"), '{"score":62.8}\n');
    await accept();
    assert.equal(report.status, "done");
  } finally {
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("重新打开已完成的阶段：后面的阶段回到未开始，原会话带着意见继续", async () => {
  const ctx = await setup({
    定目标: [
      async (options) => {
        ctx.record(options, "target", "--id", "T1", "--paper", "62.8", "--where", "Table 2, p.7");
        ctx.record(options, "tier", "--value", "retrain");
        ctx.record(options, "stage", "done", "--summary", "第一次");
        return { finalResponse: "好了" };
      },
      async (options, prompt) => {
        assert.match(prompt, /重新打开[\s\S]*还要加上 MBPP/);
        return { finalResponse: "收到" };
      },
    ],
  });
  try {
    await ctx.lab.create(projectId, { paperId: "paper_001", goal: "复现 Table 2" });
    await waitFor(async () => (await ctx.stage("target")).status === "review");
    await waitFor(() => ctx.idle("target"));
    await assert.rejects(ctx.lab.stageAction(projectId, "exp_001", "target", "revise"), /修改的地方/);
    await assert.rejects(ctx.lab.stageAction(projectId, "exp_001", "target", "skip", "不想做"), /不能跳过/);
    await ctx.lab.stageAction(projectId, "exp_001", "target", "confirm");
    await waitFor(() => ctx.idle("code"));
    await ctx.lab.stageAction(projectId, "exp_001", "target", "reopen", "还要加上 MBPP");
    const target = await ctx.stage("target");
    assert.equal(target.status, "active");
    assert.equal((await ctx.stage("code")).status, "pending");
    assert.ok(!target.checks.find((check) => check.label === "已提交阶段摘要").ok, "重新打开后要重新提交摘要");
    await waitFor(() => ctx.calls.filter((call) => call.stage === "定目标").length === 2);
    await ctx.lab.stageAction(projectId, "exp_001", "target", "note", "MBPP 用 sanitized 版本");
    assert.match((await ctx.get()).record, /> 研究者备注：MBPP 用 sanitized 版本/);
  } finally {
    await ctx.lab.stopAll();
    await rm(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("结果核对：任务必须成功，文件在任务运行期间写出，数值要在文件里", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "autoresearch-verify-"));
  try {
    await writeFile(join(workspace, "out.log"), "epoch 3 acc=0.6271 loss 1.2\n");
    const job = { status: "done", startedAt: new Date(Date.now() - 60_000).toISOString(), finishedAt: new Date().toISOString() };
    const record = emptyRecord();
    applyRecordRequest(record, { command: "target", args: { id: "T1", paper: "62.8", where: "p.7", tolerance: "0.5" } });
    const result = applyRecordRequest(record, { command: "result", args: { target: "T1", value: "62.71", file: "out.log", job: "job_001" } }, { stageId: "official" }).result;
    assert.deepEqual(await verifyResult(result, { workspace, job }), { verified: true, problems: [] });
    assert.match((await verifyResult(result, { workspace, job: { ...job, status: "failed" } })).problems.join(), /没有成功结束/);
    const old = new Date(Date.now() - 3_600_000);
    await utimes(join(workspace, "out.log"), old, old);
    assert.match((await verifyResult(result, { workspace, job })).problems.join(), /修改时间不在/);
    assert.match((await verifyResult({ ...result, file: "../secret" }, { workspace, job })).problems.join(), /不在实验目录内/);
    assert.match(applyRecordRequest(record, { command: "result", args: { target: "T1", value: "62.7", file: "out.log" } }).message, /后台任务/);
    assert.match(applyRecordRequest(record, { command: "result", args: { target: "T9", value: "1", file: "x", job: "job_001" } }).message, /T9/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("完成条件和生成的记录：超出误差必须有偏差说明，阶段顺序固定", () => {
  const record = emptyRecord();
  const stages = initialStages();
  applyRecordRequest(record, { command: "target", args: { id: "T1", name: "HumanEval", paper: "62.8", where: "Table 2, p.7", tolerance: "0.5" } });
  record.results.push({ id: "R1", target: "T1", value: 60.1, valueText: "60.1", file: "runs/a.json", key: "", job: "job_003", seeds: 3, std: 0.4, note: "", stage: "train", at: "", verified: true, problems: [] });
  record.stages.train = { summary: "训练完成" };
  const pending = stageChecks("train", record, { planApprovedAt: "x" });
  assert.equal(pending.find((check) => check.label === "超出误差的结果已登记偏差").ok, false);
  applyRecordRequest(record, { command: "deviation", args: { what: "批大小 32→8", why: "单卡显存", target: "T1" } }, { stageId: "train" });
  assert.ok(stageChecks("train", record, { planApprovedAt: "x" }).every((check) => check.ok));
  assert.equal(stageChecks("train", record, {}).find((check) => check.label === "训练计划已确认").ok, false);
  const markdown = renderReproMarkdown({ title: "示例" }, record, stages);
  assert.match(markdown, /\| 60\.1 ± 0\.4（3 个种子） \| -2\.7 \| 超出误差 \|/);
  assert.match(markdown, /- \[T1\] 批大小 32→8。原因：单卡显存（训练复现）/);
  const order = [...markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(order, ["目标与结果", "难度与代码", "与论文不同的地方", "各阶段"]);
});
