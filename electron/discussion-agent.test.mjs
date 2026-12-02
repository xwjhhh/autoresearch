import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscussionWorkspace, activityFromEvent, buildDiscussionPrompt, extractCodeLinks, recordActivity } from "./discussion-agent.mjs";
import { WorkspaceGit } from "./experiments/git.mjs";

const exists = (path) => lstat(path).then(() => true, () => false);
const hasGit = (() => { try { execFileSync("git", ["--version"]); return true; } catch { return false; } })();

test("从论文片段里找出代码链接：接回被截断的网址、去掉 .git 和标点、去重", () => {
  const links = extractCodeLinks([
    { paperId: "paper_001", page: 1, text: "Code is available at https://github.com/ acme/tool-gate.git." },
    { paperId: "paper_001", page: 9, text: "见 github.com/acme/tool-gate；数据集 https://huggingface.co/datasets/acme，另见 https://www.gitlab.com/lab/proj)" },
    { paperId: "paper_002", page: 3, text: "没有链接" },
  ]);
  assert.deepEqual(links.map((link) => link.url), [
    "https://github.com/acme/tool-gate",
    "https://huggingface.co/datasets/acme",
    "https://gitlab.com/lab/proj",
  ]);
  assert.deepEqual([links[0].paperId, links[0].page], ["paper_001", 1]);
});

test("Codex 事件变成界面上的步骤：同一步开始和结束合并，失败的命令带退出码", () => {
  let list = [];
  list = recordActivity(list, activityFromEvent({ type: "item.started", item: { id: "a", type: "web_search", query: "ToolGate github" } }));
  list = recordActivity(list, activityFromEvent({ type: "item.started", item: { id: "b", type: "command_execution", command: "git clone --depth 1 https://github.com/acme/tool-gate", status: "in_progress" } }));
  list = recordActivity(list, activityFromEvent({ type: "item.completed", item: { id: "b", type: "command_execution", command: "git clone --depth 1 https://github.com/acme/tool-gate", exit_code: 128, status: "failed" } }));
  list = recordActivity(list, activityFromEvent({ type: "item.completed", item: { id: "c", type: "agent_message", text: "答案" } }));
  list = recordActivity(list, activityFromEvent({ type: "item.started", item: { id: "d", type: "mcp_tool_call", server: "autoresearch_questions", tool: "request_user_input" } }));
  assert.deepEqual(list.map((item) => item.text), ["搜索网页：ToolGate github", "运行：git clone --depth 1 https://github.com/acme/tool-gate（退出码 128）", "向你提问"]);
  assert.equal(list[1].done, true);
  assert.equal(list[1].failed, true);
  assert.equal(activityFromEvent({ type: "turn.completed" }), null);
  for (let index = 0; index < 60; index += 1) list = recordActivity(list, { id: `x${index}`, kind: "command", text: "运行" });
  assert.equal(list.length, 40);
});

test("提示里写明唯一可写的工作区、论文文件位置、代码链接和提问规则", () => {
  const prompt = buildDiscussionPrompt({
    project: { title: "工具路由", direction: "复现 ToolGate" },
    projectRoot: "/data/课题",
    workspace: "/data/课题/Discussions/disc_001/workspace",
    papers: [{ id: "paper_001", title: "ToolGate" }],
    contextFiles: { analyses: { paper_001: "/ctx/analysis-paper_001.md" }, notes: "/ctx/notes.md" },
    sources: [{ paperId: "paper_001", page: 31, excerpt: "The second is a structural gate" }],
    codeLinks: [{ url: "https://github.com/acme/tool-gate", paperId: "paper_001", page: 1 }],
    history: [{ role: "user", content: "上一个问题" }, { role: "assistant", content: "上一个回答" }],
    question: "复现需要什么 Python 版本？",
  });
  assert.match(prompt, /唯一可写的位置是 \/data\/课题\/Discussions\/disc_001\/workspace/);
  assert.match(prompt, /paper_001[\\/]parsed[\\/]chunks\.jsonl/);
  assert.match(prompt, /分析稿：\/ctx\/analysis-paper_001\.md/);
  assert.match(prompt, /https:\/\/github\.com\/acme\/tool-gate（paper_001 p\.1）/);
  assert.match(prompt, /request_user_input/);
  assert.match(prompt, /git clone --depth 1/);
  assert.match(prompt, /恢复此前对话[\s\S]*上一个回答/);
  assert.match(prompt, /复现需要什么 Python 版本？$/);
  assert.match(buildDiscussionPrompt({ project: { title: "t" }, projectRoot: "/p", workspace: "/w", papers: [], resumed: true, history: [{ role: "user", content: "旧" }], question: "q" }), /继续本讨论的既有 Codex 会话/);
});

test("工作区记录每轮改动，可以恢复到某一轮之前或初始状态；.ar 保留", { skip: !hasGit && "没有 Git" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "autoresearch-discussion-ws-"));
  try {
    const workspace = new DiscussionWorkspace({ root });
    await workspace.prepare();
    assert.equal(await workspace.prepare(), workspace.directory);
    assert.equal((await workspace.status()).changed, 0);
    await writeFile(join(workspace.agentDirectory, "keep.json"), "{}");

    const first = await workspace.head();
    await writeFile(join(workspace.directory, "check.py"), "print(1)\n");
    const turn1 = await workspace.checkpoint("第 1 轮", first);
    assert.deepEqual(turn1.files.map((file) => file.path), ["check.py"]);

    // 第二轮：克隆了一个仓库（自带提交）、一个克隆到一半的仓库（没有提交）、建了虚拟环境（被忽略）、改了脚本。
    const clone = join(workspace.directory, "repos", "tool-gate");
    await mkdir(clone, { recursive: true });
    await writeFile(join(clone, "requirements.txt"), "torch==2.1\n");
    const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd });
    git(clone, "init", "-q"); git(clone, "add", "-A"); git(clone, "commit", "-q", "-m", "init");
    await mkdir(join(workspace.directory, "half-clone"), { recursive: true });
    git(join(workspace.directory, "half-clone"), "init", "-q");
    await mkdir(join(workspace.directory, ".venv"), { recursive: true });
    await writeFile(join(workspace.directory, ".venv", "pyvenv.cfg"), "version = 3.10\n");
    await writeFile(join(workspace.directory, "check.py"), "print(2)\n");
    const turn2 = await workspace.checkpoint("第 2 轮", turn1.after);
    assert.ok(turn2.files.some((file) => file.path === "check.py"));
    assert.equal((await workspace.status()).changed >= 1, true);

    await workspace.restore(turn2.before);
    assert.equal(await readFile(join(workspace.directory, "check.py"), "utf8"), "print(1)\n");
    assert.equal(await exists(join(workspace.directory, "repos")), false);
    assert.equal(await exists(join(workspace.directory, "half-clone")), false);
    assert.equal(await exists(join(workspace.directory, ".venv")), false);
    assert.equal(await exists(join(workspace.agentDirectory, "keep.json")), true);

    const status = await workspace.restore("baseline");
    assert.equal(status.changed, 0);
    assert.equal(await exists(join(workspace.directory, "check.py")), false);
    assert.equal(await exists(join(workspace.directory, "README.md")), true);
    await assert.rejects(workspace.restore("HEAD; rm -rf /"), /恢复位置无效/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("没有 Git 时照常使用工作区，恢复改为清空（保留 .ar）", async () => {
  const root = await mkdtemp(join(tmpdir(), "autoresearch-discussion-nogit-"));
  try {
    const workspace = new DiscussionWorkspace({ root, git: new WorkspaceGit({ gitPath: join(root, "no-such-git") }) });
    await workspace.prepare();
    assert.equal(await workspace.head(), null);
    await writeFile(join(workspace.directory, "notes.txt"), "x");
    assert.equal(await workspace.checkpoint("第 1 轮", null), null);
    assert.deepEqual(await workspace.status(), { directory: workspace.directory, exists: true, tracked: false, changed: 1, files: [] });
    await workspace.restore("baseline");
    assert.equal(await exists(join(workspace.directory, "notes.txt")), false);
    assert.equal(await exists(workspace.agentDirectory), true);
    await workspace.remove();
    assert.equal(await exists(root), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
