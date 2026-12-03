// 由 AutoResearch 放进分阶段复现实验工作目录的 .ar/record.mjs。
// agent 用它登记复现记录和阶段进度：这里只写一个请求文件，平台在本轮结束后核对并写进记录。
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const usage = `用法：
  node .ar/record.mjs target --id T1 --name 名字 --metric 指标 --paper 论文值 --where "Table 2, p.6" [--config 配置] [--tolerance 允许误差]
  node .ar/record.mjs tier --value run|retrain|reimplement --reason 依据
  node .ar/record.mjs code --repo 仓库 --version 标签或提交号 [--note 说明]
  node .ar/record.mjs map --target T1 [--script 脚本] [--config 配置] [--metric-code eval.py:142] [--note 说明]
  node .ar/record.mjs result --target T1 --value 79.1 --file runs/x/eval.json --job job_004 [--key metrics.acc] [--seeds 3 --std 0.2] [--note 说明]
  node .ar/record.mjs deviation --what 差异 [--why 原因] [--impact 影响] [--target T1]
  node .ar/record.mjs conclusion --text 结论
  node .ar/record.mjs stage done --summary 摘要 [--check "检查命令"]
  node .ar/record.mjs stage plan --summary 训练计划
  node .ar/record.mjs stage skip --reason 原因`;
const fail = (message) => {
  console.error(message);
  console.error(usage);
  process.exit(2);
};

const commands = new Set(["target", "tier", "code", "map", "result", "deviation", "conclusion", "stage"]);
const argv = process.argv.slice(2);
const command = argv.shift();
if (!commands.has(command)) fail(`不认识的命令：${command ?? "（空）"}`);
const args = {};
if (command === "stage") {
  args.action = argv.shift();
  if (!["done", "plan", "skip"].includes(args.action)) fail("stage 后面要写 done、plan 或 skip。");
}
for (let index = 0; index < argv.length; index += 1) {
  const flag = argv[index];
  if (!flag.startsWith("--")) fail(`参数要写成 --名字 值：${flag}`);
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) fail(`${flag} 后面缺少值。`);
  args[flag.slice(2)] = value;
  index += 1;
}
const required = {
  target: ["id", "paper", "where"], tier: ["value"], code: ["repo", "version"], map: ["target"],
  result: ["target", "value", "file", "job"], deviation: ["what"], conclusion: ["text"],
};
for (const name of required[command] ?? []) if (!args[name]) fail(`缺少 --${name}。`);
if (command === "stage" && args.action !== "skip" && !args.summary) fail("缺少 --summary。");
if (command === "stage" && args.action === "skip" && !args.reason) fail("缺少 --reason。");
for (const [name, value] of Object.entries(args)) if (String(value).length > 3000) fail(`--${name} 太长，请控制在 3000 字以内。`);

const here = dirname(fileURLToPath(import.meta.url));
const conversationId = process.env.AUTORESEARCH_CONVERSATION_ID;
if (conversationId && !/^conv_[A-Za-z0-9_-]{3,64}$/.test(conversationId)) fail("会话编号无效。");
const directory = conversationId ? join(here, "conversations", conversationId, "record") : join(here, "record-requests");
mkdirSync(directory, { recursive: true });
const file = join(directory, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
writeFileSync(`${file}.tmp`, `${JSON.stringify({ command, args, submittedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
renameSync(`${file}.tmp`, file);
console.log(command === "stage"
  ? "已提交阶段进度。平台会在本轮结束后核对完成条件；现在结束这一轮回复即可。"
  : "已提交。平台会在本轮结束后核对并写进复现记录（.ar/repro.json）。");
