import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { collectValidationScreenshots } from "./iteration-runtime.mjs";

test("只归档场景测试明确标记的截图，不收录图片附件", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "ar-qa-shots-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const current = join("3", "acceptance-iter-8-conda", "qa-shots", "conda-save-path.png");
  const regression = join("3", "e2e-chat", "qa-shots", "chat.png");
  const files = [current, regression, join("3", "e2e-chat", "main-profile", "chat-attachments", "incoming.png"), join("3", "e2e-chat", "unmarked.png")];
  for (const file of files) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "fixture");
  }
  assert.deepEqual(await collectValidationScreenshots(root), [current, regression]);
  assert.deepEqual(await collectValidationScreenshots(join(root, "not-created")), []);
});
