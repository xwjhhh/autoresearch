import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppLog, redactText, sanitize } from "./app-log.mjs";
import { FEATURES, buildInfo, diagnosticReport, summarizeCodexConfig } from "./diagnostics.mjs";

async function withDir(run) {
  const dir = await mkdtemp(join(tmpdir(), "ar-log-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("日志去掉密钥、令牌和敏感字段，错误展开成可读的结构", () => {
  assert.equal(redactText("key=sk-abcdef1234567890XYZ"), "key=sk-abcdef…");
  assert.equal(redactText("Authorization: Bearer abc.def.ghi-123456"), "Authorization: Bearer …");
  assert.equal(redactText("token ghp_ABCDEFGHIJKLMNOPQRST"), "token ghp_…");
  assert.match(redactText('{"api_key": "plain-secret-value"}'), /"api_key": "…/);
  const value = sanitize({ apiKey: "x", nested: { password: "y", ok: "z" }, error: Object.assign(new Error("失败 sk-1234567890abcdefgh"), { code: "E1" }) });
  assert.equal(value.apiKey, "…");
  assert.equal(value.nested.password, "…");
  assert.equal(value.nested.ok, "z");
  assert.equal(value.error.code, "E1");
  assert.match(value.error.message, /失败 sk-123456…/);
  assert.match(sanitize("长".repeat(5000)), /共 5000 字符/);
});

test("日志按大小滚动，tail 按时间顺序返回最近的内容", () => withDir(async (dir) => {
  const log = new AppLog({ dir, maxBytes: 400, keep: 2 });
  for (let index = 0; index < 20; index += 1) log.info("event", { index });
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ["main.1.log", "main.2.log", "main.log"]);
  const lines = log.tail().trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.at(-1).data.index, 19);
  assert.ok(lines.every((line, index) => index === 0 || line.data.index > lines[index - 1].data.index), "从旧到新");
  const short = log.tail(150).trim().split("\n");
  assert.ok(short.length >= 1 && short.every((line) => JSON.parse(line).event === "event"), "截断时不留半行");
}));

test("日志目录写不进去时不影响调用方", () => withDir(async (dir) => {
  const blocked = join(dir, "file");
  await writeFile(blocked, "x");
  const log = new AppLog({ dir: join(blocked, "logs") });
  const original = console.error;
  let warned = 0;
  console.error = () => { warned += 1; };
  try {
    log.error("a");
    log.error("b");
  } finally { console.error = original; }
  assert.equal(warned, 1, "只提示一次");
}));

test("Codex 配置概要只保留排查需要的项，不含密钥和请求头", () => {
  const parse = (text) => JSON.parse(text);
  const summary = summarizeCodexConfig(JSON.stringify({
    model: "gpt-6.2-sol", model_provider: "relay", model_reasoning_effort: "high", disable_response_storage: true,
    model_providers: { relay: { name: "中转", base_url: "https://user:secret@relay.example/v1?key=secret", wire_api: "responses", env_key: "RELAY_KEY", experimental_bearer_token: "sk-secret", http_headers: { Authorization: "Bearer x" } } },
    mcp_servers: { github: { command: "x", env: { TOKEN: "y" } } },
  }), parse);
  assert.equal(summary.model, "gpt-6.2-sol");
  assert.equal(summary.disable_response_storage, true);
  assert.deepEqual(summary.model_providers.relay, { name: "中转", base_url: "https://relay.example", wire_api: "responses", env_key: "RELAY_KEY" });
  assert.deepEqual(summary.mcp_servers, ["github"]);
  assert.equal(JSON.stringify(summary).includes("secret"), false);
  assert.deepEqual(summarizeCodexConfig("", parse), { present: false });
  assert.equal(summarizeCodexConfig("{", parse).present, true);
});

test("构建信息：安装包读 build-info.json，源码运行读 Git", () => withDir(async (dir) => {
  const git = (_cwd, args) => args[0] === "rev-parse" ? "abc123" : " M electron/main.mjs";
  assert.deepEqual(buildInfo(dir, { git }), { commit: "abc123", dirty: true, builtAt: null, source: "git" });
  await writeFile(join(dir, "build-info.json"), JSON.stringify({ version: "1.0.0", commit: "def456", dirty: false, builtAt: "2026-12-03T12:00:00Z" }));
  assert.equal(buildInfo(dir, { git }).commit, "def456");
  assert.equal(buildInfo(dir, { git, preferGit: true }).commit, "abc123", "源码运行时以 Git 为准");
  assert.equal(buildInfo(dir, { git: () => "", preferGit: true }).commit, "def456");
}));

test("诊断报告列出版本、改进、Codex 概要、恢复记录和最近日志，且不含密钥", () => {
  const report = diagnosticReport({
    app: { version: "1.0.0", packaged: true, dataRoot: "D:\\研究", userData: "C:\\u", logDir: "C:\\u\\logs", exePath: "C:\\a.exe" },
    build: { commit: "abc123", dirty: true, builtAt: "2026-12-03", source: "build-info.json" },
    codex: { cliPath: "C:\\codex.exe", version: "codex-cli 0.163.0", runtime: "App Server", appServer: true, config: { model: "m" } },
    agent: { label: "跟随 Codex 配置" },
    settings: { reasoningEffort: "high" },
    activity: { 研究讨论: 1 },
    recovered: [{ at: "t", path: "p.json", corruptCopy: "p.json.corrupt", error: "bad" }],
    logText: '{"event":"x","data":"Bearer abcdefghijkl"}\n',
  });
  assert.match(report, /版本：1\.0\.0/);
  assert.match(report, /abc123（含未提交改动）/);
  for (const feature of FEATURES) assert.ok(report.includes(feature.label));
  assert.match(report, /codex-cli 0\.163\.0/);
  assert.match(report, /p\.json（损坏的文件保留为 p\.json\.corrupt/);
  assert.match(report, /思考强度：high/);
  assert.match(report, /"event":"x"/);
});
