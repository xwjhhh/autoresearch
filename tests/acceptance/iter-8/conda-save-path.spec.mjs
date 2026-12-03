import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { captureFixture, expect, fixture, test } from "../../e2e/electron-fixture.mjs";

test("创建课题 Conda 环境时预填默认保存位置，并可提交自定义路径", async ({ desktop }, info) => {
  const { app, page } = desktop;
  const customDirectory = info.outputPath("custom envs");
  await mkdir(customDirectory, { recursive: true });
  const customPrefix = join(customDirectory, "conda");

  await page.getByRole("button", { name: fixture.projectTitle, exact: true }).click();
  await page.getByRole("navigation", { name: "实验", exact: true })
    .getByRole("button", { name: "运行环境", exact: true }).click();
  await page.getByRole("button", { name: "创建 Conda 环境", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "创建课题 Conda 环境", exact: true });
  await expect(dialog).toBeVisible();

  const snapshot = await page.evaluate((projectId) => window.autoresearch.getProjectEnvironment(projectId), fixture.projectId);
  await app.evaluate(({ ipcMain }, environmentSnapshot) => {
    const channel = "project-environment:create";
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, request) => {
      globalThis.submittedEnvironment = request;
      return environmentSnapshot;
    });
  }, snapshot);
  await dialog.getByRole("textbox", { name: /^Conda 程序/ }).fill(info.outputPath("conda.exe"));
  const submit = dialog.getByRole("button", { name: "创建并绑定", exact: true });
  await expect(submit).toBeEnabled();

  const savePath = dialog.getByRole("textbox", { name: "环境保存位置", exact: true });
  try {
    await expect(savePath).toBeEditable();
    await expect(savePath).toHaveValue(snapshot.prefix);
    await savePath.fill(customPrefix);
    await expect(savePath).toHaveValue(customPrefix);
  } finally {
    await captureFixture(app, info.outputPath("conda-save-path.png"), dialog);
  }

  await submit.click();
  await expect.poll(() => app.evaluate(() => globalThis.submittedEnvironment)).toMatchObject({
    projectId: fixture.projectId,
    input: { prefix: customPrefix },
  });
});
