import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { projectDirectoryName } from "../../electron/project-directories.mjs";
import { prepareIterationFixture } from "../../scripts/iteration-fixture.mjs";
import { captureFixture, expect, fixture, launchFixture, test } from "./electron-fixture.mjs";

test("已有论文复现保留会话和任务，并从轨迹文件对比样本", async ({}, info) => {
  const data = info.outputPath("layout-data");
  await prepareIterationFixture(data);
  const experiment = join(data, "Projects", projectDirectoryName(fixture.projectTitle, fixture.projectId), "Experiments", "PaperReproductions", fixture.experimentId);
  const recordedAt = "2026-01-01T00:00:00.000Z";
  const manifest = join(experiment, "experiment.json");
  const original = await readFile(manifest, "utf8");
  await writeFile(join(experiment, "events.jsonl"), `${JSON.stringify({ id: "legacy-message", at: recordedAt, conversationId: "conv_001", type: "agent", text: "原会话中的实验结果" })}\n`);
  await writeFile(join(experiment, "jobs", "job_003.json"), JSON.stringify({ id: "job_003", name: "等待确认的复现任务", status: "pending", command: "node --version", cwd: ".", requestedAt: recordedAt, conversationId: "conv_001" }));
  const artifactDirectory = join(experiment, "workspace", "repo", "results", "example");
  await mkdir(artifactDirectory, { recursive: true });
  const sampleId = "example:001";
  const outcome = (success) => ({ instance_id: sampleId, success, reward: Number(success) });
  const step = (text) => ({ step_number: 1, query: { instance_id: sampleId, prompt: "核对第一条记录" }, response: { action_type: "answer", action: text }, observation: { content: "记录已返回" } });
  const bundle = {
    summary: { task: { name: "example" } },
    run_traces: [{ run_index: 0, trace: { system: { params: { model: "fixture-model" } }, instance_outcomes: [outcome(true)], interactions: [step("设置 A 的回答")] } }],
    baseline_trace: { instance_outcomes: [outcome(false)], instance_traces: [{ instance_outcomes: [outcome(false)], interactions: [step("设置 B 的回答")] }] },
  };
  await writeFile(join(artifactDirectory, "viewer_artifact_example.json.gz"), gzipSync(JSON.stringify(bundle)));

  const desktop = await launchFixture(info, { data });
  try {
    const { page } = desktop;
    await page.getByRole("button", { name: fixture.projectTitle, exact: true }).click();
    await page.getByRole("navigation", { name: "实验", exact: true }).getByRole("button", { name: /^实验/ }).click();
    const views = page.getByRole("tablist", { name: "实验视图" });
    await expect(views.getByRole("tab")).toHaveText(["进展", "Agent 循环", "样本", "结果", "文件"]);
    await expect(page.getByText("原会话中的实验结果", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /需要你处理/ }).click();
    const inbox = page.getByRole("complementary", { name: "需要你处理和目标" });
    const waiting = inbox.getByRole("region", { name: "需要你处理", exact: true });
    await expect(waiting.getByText("等待确认的复现任务", { exact: true })).toBeVisible();
    await expect(waiting.getByRole("button", { name: "开始运行", exact: true })).toBeEnabled();
    await inbox.getByText("后台任务记录（3）", { exact: true }).click();
    await expect(inbox.getByText(fixture.failedJob, { exact: true })).toBeVisible();
    await inbox.getByRole("button", { name: "关闭待处理侧栏" }).click();

    await views.getByRole("tab", { name: "Agent 循环" }).click();
    await expect(page.getByRole("button", { name: "新建目标续做" })).toBeVisible();
    await views.getByRole("tab", { name: "结果" }).click();
    await expect(page.getByText("用于应用迭代验收。", { exact: true })).toBeVisible();
    await views.getByRole("tab", { name: "文件" }).click();
    await expect(page.getByText("REPRO.md", { exact: true }).first()).toBeVisible();
    await views.getByRole("tab", { name: "样本" }).click();
    await expect(page.getByRole("heading", { name: sampleId, exact: true })).toBeVisible();
    await expect(page.getByText("设置 A 的回答", { exact: true })).toBeVisible();
    await expect(page.getByText("设置 B 的回答", { exact: true })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "给当前会话发消息" })).toBeVisible();
    await expect(page.getByRole("button", { name: "A 通过 B 未通过 1", exact: true })).toBeVisible();
    await captureFixture(desktop.app, info.outputPath("experiment-samples.png"));
    await page.setViewportSize({ width: 1050, height: 780 });
    await page.getByRole("button", { name: /需要你处理/ }).click();
    await expect(inbox.getByRole("button", { name: "关闭待处理侧栏" })).toBeInViewport();
    await captureFixture(desktop.app, info.outputPath("experiment-inbox-narrow.png"));
    expect(await readFile(manifest, "utf8")).toBe(original);
  } finally {
    await desktop.app.close();
  }
});
