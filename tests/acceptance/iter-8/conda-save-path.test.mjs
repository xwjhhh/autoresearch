import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ProjectEnvironmentService } from "../../../electron/environments/service.mjs";
import { fixture } from "../../../scripts/iteration-fixture.mjs";

test("在自定义路径创建 Conda 环境后，重新读取仍使用该绑定路径", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ar-env-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const customDirectory = join(root, "custom envs");
  const customPrefix = join(customDirectory, "conda");
  const condaRoot = join(root, "miniconda");
  const condaExecutable = join(condaRoot, process.platform === "win32" ? "conda.exe" : "conda");
  await mkdir(customDirectory);
  await mkdir(condaRoot);
  await writeFile(condaExecutable, "test stub");

  const createdPrefixes = [];
  const options = {
    dataRoot: () => data,
    project: async () => ({ title: fixture.projectTitle }),
    env: {},
    run: async (file, args) => {
      switch (args[0]) {
        case "info": return JSON.stringify({ root_prefix: condaRoot });
        case "env": return JSON.stringify({ envs: createdPrefixes });
        case "create": {
          assert.ok(args.includes("--prefix"), "创建命令需要传入环境目录");
          const prefix = args[args.indexOf("--prefix") + 1];
          const metadata = join(prefix, "conda-meta");
          await mkdir(metadata, { recursive: true });
          await writeFile(join(metadata, "history"), "test environment");
          createdPrefixes.push(prefix);
          return "{}";
        }
        case "-I": {
          const prefix = process.platform === "win32" ? dirname(file) : dirname(dirname(file));
          return JSON.stringify({ prefix, version: "3.11.18", architecture: "64bit" });
        }
        case "list": return "[]";
        default: throw new Error(`意外的环境命令：${args.join(" ")}`);
      }
    },
  };

  const service = new ProjectEnvironmentService(options);
  const created = await service.create(fixture.projectId, {
    name: "自定义环境",
    pythonVersion: "3.11",
    condaExecutable,
    prefix: customPrefix,
  });
  assert.deepEqual(createdPrefixes, [customPrefix], "Conda 应在用户填写的位置创建环境");
  assert.equal(created.environment?.prefix, customPrefix);

  const reopened = await new ProjectEnvironmentService(options).get(fixture.projectId);
  assert.equal(reopened.environment?.prefix, customPrefix);
});
