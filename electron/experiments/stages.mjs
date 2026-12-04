// 论文复现的固定阶段和结构化复现记录。
// 每个阶段一个独立会话；agent 用 .ar/record.mjs 登记目标、结果、偏差和阶段完成，平台核对后推进。
// 复现记录的唯一来源是实验目录里的 repro.json（agent 写不到）；REPRO.md 由平台从它生成。
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * gate：
 * - auto：完成条件满足后自动进入下一阶段
 * - confirm：完成条件满足后等研究者确认
 * - plan：先提交计划等研究者确认，确认后执行，完成条件满足后自动进入下一阶段
 */
export const stageDefinitions = [
  {
    id: "target", title: "定目标", gate: "confirm",
    goal: "读论文，确定要复现哪些结果、做到什么程度算成功，并判断作者放出了什么。",
    work: [
      "读 paper/paper.md 里的实验部分，挑出研究者目标对应的表格和数字。优先选能支撑论文核心结论、代价最小的配置。",
      "每个要复现的数字登记成一个目标：node .ar/record.mjs target --id T1 --name \"简短名字\" --metric 指标 --paper 论文值 --where \"Table 2, p.6\" --config \"数据集、模型规模、关键超参数\" --tolerance 允许误差",
      "检查作者放出了什么（代码、数据、权重），登记难度档：node .ar/record.mjs tier --value run|retrain|reimplement --reason \"依据\"。run：代码、数据、权重都有；retrain：缺权重要训练；reimplement：没有代码。",
      "估算算力和时间，写进阶段摘要。",
    ],
    done: "目标和难度档登记好后，运行 node .ar/record.mjs stage done --summary \"一段话说明选了哪些目标、为什么、预计算力\"，然后结束本轮，等研究者确认。",
  },
  {
    id: "code", title: "读代码", gate: "auto",
    goal: "确定要用的代码版本，把论文里的每个目标对应到具体的脚本、配置和指标代码。",
    work: [
      "获取官方代码；有和论文对应的标签或发布版本就用它。登记：node .ar/record.mjs code --repo 仓库地址 --version 标签或提交号 --note \"说明\"",
      "每个目标登记一条对应关系：node .ar/record.mjs map --target T1 --script 运行脚本 --config 配置文件 --metric-code \"指标代码位置，如 eval.py:142\"",
      "看仓库的 Issues 和 README 里与复现有关的说明（已知 bug、补充超参数、无法复现的讨论）。",
      "论文写的和代码实际做的不一致时，登记偏差：node .ar/record.mjs deviation --what 差异 --why 原因 --impact 可能的影响 [--target T1]",
    ],
    done: "运行 node .ar/record.mjs stage done --summary \"代码版本、对应关系和发现的差异\"。",
  },
  {
    id: "environment", title: "搭环境", gate: "auto", requiresCheck: true,
    goal: "在课题共享环境里装好代码需要的依赖，编译需要的扩展。",
    work: [
      "按仓库要求确定 Python、CUDA 和框架版本；requirements 没写死版本时，按论文发表时间选版本。缺少的包用 node .ar/environment.mjs 申请。",
      "版本和仓库要求不同时登记偏差。",
    ],
    done: "写一条能证明环境可用的检查命令（导入关键包、打印版本，能在一两分钟内跑完），运行 node .ar/record.mjs stage done --summary \"环境情况\" --check \"检查命令\"。平台会把检查命令作为后台任务运行，成功后才算完成。",
  },
  {
    id: "data", title: "数据和权重", gate: "auto", requiresCheck: true,
    goal: "下载并校验数据集和官方权重，确认预处理和数据划分与论文一致。",
    work: [
      "大文件下载提交为后台任务。",
      "核对样本数、文件大小或哈希值，以及训练/验证/测试划分。数据版本或划分和论文不同时登记偏差。",
      "写一个校验脚本，输出样本数和校验结果。",
    ],
    done: "运行 node .ar/record.mjs stage done --summary \"数据和权重情况\" --check \"运行校验脚本的命令\"。校验任务成功后才算完成。",
  },
  {
    id: "official", title: "官方权重评测", gate: "auto", agentSkippable: true,
    goal: "不训练，直接用作者发布的权重跑评测，验证环境、数据和评测流程。",
    work: [
      "评测提交为后台任务，结果文件写在 runs/ 下。",
      "任务成功后登记结果：node .ar/record.mjs result --target T1 --value 复现值 --file 结果文件 [--key JSON 里的字段路径] --job job_NNN。平台会核对这个任务确实成功、文件由它产生、文件里有这个数值。",
      "和论文差距超过允许误差时，先在这一阶段查清原因（评测口径、数据、版本），登记偏差。",
    ],
    done: "运行 node .ar/record.mjs stage done --summary \"评测结果和差异分析\"。作者没有发布权重时，运行 node .ar/record.mjs stage skip --reason \"原因\"。",
  },
  {
    id: "train", title: "训练复现", gate: "plan",
    goal: "按论文配置训练并评测。先提交训练计划，研究者确认后再跑完整训练。",
    work: [
      "先用短命令做小规模检查（几十步、确认 loss 下降和显存够用），不要提交完整训练。",
      "写训练计划：配置、随机种子数、硬件、预计时长，以及因硬件不同要做的调整（批大小、梯度累积、学习率）。运行 node .ar/record.mjs stage plan --summary \"训练计划\"，然后结束本轮。研究者确认前，这个阶段的后台任务都要研究者逐个确认。",
      "确认后提交完整训练和评测。多个随机种子时登记均值，并用 --seeds 和 --std 写明种子数和标准差。",
      "每处与论文不同的设置都登记偏差。",
    ],
    done: "结果登记好后运行 node .ar/record.mjs stage done --summary \"训练和评测结果\"。",
  },
  {
    id: "report", title: "比对归档", gate: "confirm",
    goal: "逐条比对结果和论文，整理偏差，留下一键重跑的脚本。",
    work: [
      "每个目标都要有核实过的结果，或者一条说明为什么没有结果的偏差。",
      "写一键重跑脚本 reproduce.sh（Windows 可以是 reproduce.ps1），从数据准备到评测。",
      "登记最终结论：node .ar/record.mjs conclusion --text \"哪些结果复现了、哪些没有、主要原因\"",
    ],
    done: "运行 node .ar/record.mjs stage done --summary \"复现结论\"，然后结束本轮，等研究者验收。",
  },
];

export const stageById = new Map(stageDefinitions.map((stage, index) => [stage.id, { ...stage, index: index + 1 }]));
export const stageLabel = (id) => {
  const stage = stageById.get(id);
  return stage ? `第 ${stage.index} 阶段「${stage.title}」` : id;
};

export function initialStages() {
  return { version: 1, items: stageDefinitions.map((stage) => ({ id: stage.id, status: "pending", conversationId: null, startedAt: null, finishedAt: null, check: null, planApprovedAt: null, reason: "", checks: [] })) };
}

export function emptyRecord() {
  return { version: 1, tier: null, code: null, targets: [], mappings: [], results: [], deviations: [], stages: {}, plan: null, conclusion: null };
}

const text = (value, max = 2000) => typeof value === "string" ? value.trim().slice(0, max) : "";
const decimals = (raw) => (String(raw).split(".")[1] ?? "").replace(/[^0-9].*$/, "").length;
const parseNumber = (raw) => {
  const value = Number(String(raw ?? "").trim().replace(/%$/, ""));
  return Number.isFinite(value) ? value : null;
};
const tierLabels = { run: "直接运行（代码、数据、权重都有）", retrain: "需要训练（缺权重）", reimplement: "需要重新实现（没有代码）" };
const now = () => new Date().toISOString();

export function inTolerance(target, value) {
  if (!target || target.tolerance == null || value == null) return null;
  return Math.abs(value - target.paper) <= target.tolerance + 1e-9;
}

/**
 * 把 agent 用 record.mjs 提交的一条请求写进记录。
 * 返回 { message } 表示要告诉 agent 的问题；stage 请求原样返回给服务处理。
 */
export function applyRecordRequest(record, request, { stageId, at = now() } = {}) {
  const args = request?.args && typeof request.args === "object" ? request.args : {};
  switch (request?.command) {
    case "target": {
      const id = text(args.id, 16);
      if (!/^T\d{1,3}$/.test(id)) return { message: "目标编号要写成 T1、T2 这样的形式。" };
      // kind：repro 复现论文里的数字；variant 研究者自己的方法，和某个复现目标比。
      const kind = args.kind === "variant" ? "variant" : "repro";
      if (args.kind != null && args.kind !== "" && !["repro", "variant"].includes(args.kind)) return { message: `目标 ${id} 的 --kind 只能是 repro 或 variant。` };
      const baseline = text(args.baseline, 16);
      const hasPaper = args.paper != null && String(args.paper).trim() !== "";
      const paper = hasPaper ? parseNumber(args.paper) : null;
      if (hasPaper && paper == null) return { message: `目标 ${id} 的论文值 --paper 不是数字。` };
      const where = text(args.where, 200);
      if (kind === "repro") {
        if (paper == null) return { message: `目标 ${id} 缺少论文值 --paper。` };
        if (!where) return { message: `目标 ${id} 缺少 --where（表号和页码）。` };
      } else if (!baseline || !record.targets.some((item) => item.id === baseline && item.kind !== "variant")) {
        return { message: `变体 ${id} 要用 --baseline 指向一个已登记的复现目标（如 T1）。` };
      }
      const tolerance = args.tolerance == null || args.tolerance === "" ? null : parseNumber(args.tolerance);
      if (args.tolerance != null && args.tolerance !== "" && (tolerance == null || tolerance < 0)) return { message: `目标 ${id} 的允许误差 --tolerance 不是非负数。` };
      const target = {
        id, kind, name: text(args.name, 120) || id, metric: text(args.metric, 80), method: text(args.method, 160), dataset: text(args.dataset, 160),
        baseline: kind === "variant" ? baseline : null, paper, paperText: hasPaper ? String(args.paper).trim() : "", where, config: text(args.config, 600), tolerance, at,
      };
      const index = record.targets.findIndex((item) => item.id === id);
      if (index >= 0) record.targets[index] = target; else record.targets.push(target);
      return {};
    }
    case "tier": {
      if (!tierLabels[args.value]) return { message: "难度档 --value 只能是 run、retrain 或 reimplement。" };
      record.tier = { value: args.value, reason: text(args.reason, 600), at };
      return {};
    }
    case "code": {
      const repo = text(args.repo, 500);
      const version = text(args.version, 120);
      if (!repo || !version) return { message: "登记代码需要 --repo 和 --version。" };
      record.code = { repo, version, note: text(args.note, 800), at };
      return {};
    }
    case "map": {
      const target = text(args.target, 16);
      if (!record.targets.some((item) => item.id === target)) return { message: `对应关系里的目标 ${target || "（空）"} 还没有登记。` };
      const mapping = { target, script: text(args.script, 300), config: text(args.config, 300), metricCode: text(args["metric-code"], 300), note: text(args.note, 500), at };
      if (!mapping.script && !mapping.metricCode) return { message: "对应关系至少要写 --script 或 --metric-code。" };
      record.mappings = [...record.mappings.filter((item) => item.target !== target), mapping];
      return {};
    }
    case "result": {
      const target = record.targets.find((item) => item.id === text(args.target, 16));
      if (!target) return { message: `结果对应的目标 ${text(args.target, 16) || "（空）"} 还没有登记。` };
      const value = parseNumber(args.value);
      if (value == null) return { message: "结果的 --value 不是数字。" };
      const file = text(args.file, 500);
      const job = text(args.job, 16);
      if (!file || !/^job_\d{3,}$/.test(job)) return { message: "结果必须写明 --file（结果文件）和 --job（产生它的后台任务，如 job_004）。没有经过后台任务产生的数值不能登记。" };
      const seeds = args.seeds == null || args.seeds === "" ? null : Math.max(1, Math.round(Number(args.seeds)) || 1);
      const std = args.std == null || args.std === "" ? null : parseNumber(args.std);
      const result = {
        id: `R${record.results.length + 1}`, target: target.id, value, valueText: String(args.value).trim(), file, key: text(args.key, 200), job,
        seeds, std, note: text(args.note, 600), stage: stageId, at, verified: false, problems: ["等待平台核对"],
      };
      record.results.push(result);
      return { result };
    }
    case "deviation": {
      const what = text(args.what, 400);
      if (!what) return { message: "偏差需要 --what。" };
      const target = text(args.target, 16);
      if (target && !record.targets.some((item) => item.id === target)) return { message: `偏差里的目标 ${target} 还没有登记。` };
      record.deviations.push({ id: `D${record.deviations.length + 1}`, what, why: text(args.why, 600), impact: text(args.impact, 600), target: target || null, stage: stageId, at });
      return {};
    }
    case "conclusion": {
      const value = text(args.text, 3000);
      if (!value) return { message: "结论需要 --text。" };
      record.conclusion = { text: value, at };
      return {};
    }
    case "stage":
      if (!["done", "plan", "skip"].includes(args.action)) return { message: "stage 只支持 done、plan、skip。" };
      return { stage: { action: args.action, summary: text(args.summary, 3000), check: text(args.check, 2000), reason: text(args.reason, 600) } };
    default:
      return { message: `不认识的记录命令：${request?.command ?? "（空）"}。` };
  }
}

function readPath(value, path) {
  return path.split(".").filter(Boolean).reduce((current, key) => current == null ? undefined : current[/^\d+$/.test(key) && Array.isArray(current) ? Number(key) : key], value);
}

function numberMatches(found, result) {
  const tolerance = 0.5 * 10 ** -decimals(result.valueText) + 1e-9;
  return Math.abs(found - result.value) <= tolerance || Math.abs(found * 100 - result.value) <= tolerance;
}

/** 核对一条结果：任务成功结束、文件由它写出、文件里有这个数值。 */
export async function verifyResult(result, { workspace, job }) {
  const problems = [];
  if (!job) problems.push(`找不到后台任务 ${result.job}`);
  else if (job.status !== "done") problems.push(`后台任务 ${result.job} 没有成功结束（${job.status}）`);
  const path = resolve(workspace, result.file);
  const rel = relative(workspace, path);
  if (rel.startsWith("..") || isAbsolute(rel)) return { verified: false, problems: [...problems, "结果文件不在实验目录内"] };
  let info;
  try { info = await stat(path); } catch { return { verified: false, problems: [...problems, `结果文件 ${result.file} 不存在`] }; }
  if (!info.isFile()) return { verified: false, problems: [...problems, `${result.file} 不是文件`] };
  if (job?.startedAt) {
    const from = Date.parse(job.startedAt) - 5_000;
    const to = job.finishedAt ? Date.parse(job.finishedAt) + 120_000 : Date.now();
    if (info.mtimeMs < from || info.mtimeMs > to) problems.push(`结果文件的修改时间不在 ${result.job} 的运行时间内`);
  }
  if (info.size > 20 * 1024 * 1024) problems.push("结果文件超过 20MB，无法核对数值");
  else {
    const content = await readFile(path, "utf8");
    let found = false;
    if (result.key) {
      try {
        const value = Number(readPath(JSON.parse(content), result.key));
        found = Number.isFinite(value) && numberMatches(value, result);
        if (!found) problems.push(`结果文件里 ${result.key} 的值和登记的 ${result.valueText} 不一致`);
      } catch { problems.push(`结果文件不是 JSON，读不到 ${result.key}`); }
    } else {
      found = (content.match(/-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g) ?? []).some((raw) => numberMatches(Number(raw), result));
      if (!found) problems.push(`结果文件里找不到数值 ${result.valueText}`);
    }
  }
  return { verified: problems.length === 0, problems };
}

/** 每个阶段的完成条件：[{ label, ok }]。 */
export function stageChecks(stageId, record, state = {}) {
  const summary = Boolean(record.stages?.[stageId]?.summary);
  const verifiedIn = (stage) => record.results.filter((item) => item.verified && (!stage || item.stage === stage));
  const explained = (results) => results.every((item) => inTolerance(record.targets.find((target) => target.id === item.target), item.value) !== false
    || record.deviations.some((deviation) => deviation.target === item.target));
  const checkPassed = { label: "检查命令运行成功", ok: state.check?.status === "passed" };
  const summaryCheck = { label: "已提交阶段摘要", ok: summary };
  switch (stageId) {
    case "target": return [
      { label: "至少登记一个目标", ok: record.targets.length > 0 },
      { label: "每个目标都有论文值和出处", ok: record.targets.length > 0 && record.targets.every((item) => item.where) },
      { label: "已登记难度档", ok: Boolean(record.tier) },
      summaryCheck,
    ];
    case "code": return [
      { label: "已登记代码仓库和版本", ok: Boolean(record.code?.repo && record.code?.version) },
      { label: "每个目标都对应到脚本或指标代码", ok: record.targets.length > 0 && record.targets.every((target) => record.mappings.some((item) => item.target === target.id)) },
      summaryCheck,
    ];
    case "environment":
    case "data": return [checkPassed, summaryCheck];
    case "official": {
      const results = verifiedIn("official");
      return [
        { label: "至少一个结果已核实", ok: results.length > 0 },
        { label: "超出误差的结果已登记偏差", ok: explained(results) },
        summaryCheck,
      ];
    }
    case "train": {
      const results = verifiedIn("train");
      return [
        { label: "训练计划已确认", ok: Boolean(state.planApprovedAt) },
        { label: "至少一个结果已核实", ok: results.length > 0 },
        { label: "超出误差的结果已登记偏差", ok: explained(results) },
        summaryCheck,
      ];
    }
    case "report": return [
      { label: "每个目标都有核实的结果或偏差说明", ok: record.targets.length > 0 && record.targets.every((target) => verifiedIn().some((item) => item.target === target.id) || record.deviations.some((item) => item.target === target.id)) },
      { label: "已登记结论", ok: Boolean(record.conclusion?.text) },
      { label: "有一键重跑脚本", ok: state.reproduceScript === true },
      summaryCheck,
    ];
    default: return [summaryCheck];
  }
}

const list = (items) => items.map((item) => `- ${item}`).join("\n");

function previousSummaries(record, stages, before) {
  const lines = [];
  for (const item of stages.items) {
    if (item.id === before) break;
    const stage = stageById.get(item.id);
    const summary = record.stages?.[item.id]?.summary;
    if (item.status === "skipped") lines.push(`- ${stage.index} ${stage.title}：已跳过。${record.stages?.[item.id]?.skipReason ?? item.reason ?? ""}`);
    else if (summary) lines.push(`- ${stage.index} ${stage.title}：${summary}`);
    for (const note of record.stages?.[item.id]?.notes ?? []) lines.push(`  - 研究者备注：${note.text}`);
  }
  return lines.join("\n");
}

/** 一个阶段开始时的提示词。之前阶段的结论通过摘要和 .ar/repro.json 传递，不靠聊天记录。 */
export function stagePrompt(stageId, { experiment, record, stages, feedback = "" }) {
  const stage = stageById.get(stageId);
  const previous = previousSummaries(record, stages, stageId);
  return [
    `这是论文复现的第 ${stage.index} 阶段（共 ${stageDefinitions.length} 个）：「${stage.title}」。这个会话只做这个阶段的事。`,
    `论文：${experiment.paperTitle}（${experiment.paperId}）。全文在 paper/paper.md，原 PDF 在 paper/original.pdf。`,
    `代码：${experiment.code || "研究者没有提供，按论文里的链接找。"}`,
    "研究者的目标：",
    experiment.goal,
    previous ? `\n之前阶段的结论：\n${previous}` : "",
    "\n当前复现记录在 .ar/repro.json（只读），REPRO.md 由平台生成，不要编辑这两个文件；所有登记都通过 node .ar/record.mjs。",
    `\n本阶段目标：${stage.goal}`,
    `要做的事：\n${list(stage.work)}`,
    `完成：${stage.done}`,
    feedback ? `\n研究者的意见：\n${feedback}` : "",
    "\n请先阅读 AGENTS.md，用几句话说明这个阶段的计划，然后开始做。",
  ].filter(Boolean).join("\n");
}

/** 每轮附在提示词前面，提醒 agent 当前在哪个阶段、还差什么。 */
export function stageTurnContext(stageId, state) {
  const stage = stageById.get(stageId);
  if (!stage) return "";
  const missing = (state.checks ?? []).filter((item) => !item.ok).map((item) => item.label);
  const status = { pending: "未开始", active: "进行中", review: "等研究者确认", done: "已完成", skipped: "已跳过" }[state.status] ?? state.status;
  return [
    "[复现阶段]",
    `当前会话负责第 ${stage.index} 阶段「${stage.title}」（${status}）。只做这个阶段的事，登记都用 node .ar/record.mjs。`,
    missing.length ? `尚未满足的完成条件：${missing.join("；")}。` : "",
    stage.gate === "plan" && !state.planApprovedAt ? "训练计划还没有被研究者确认：不要提交完整训练。" : "",
    `完成方式：${stage.done}`,
  ].filter(Boolean).join("\n");
}

const statusText = { pending: "未开始", active: "进行中", review: "等你确认", done: "已完成", skipped: "已跳过" };
const cell = (value) => String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
const formatGap = (target, result) => {
  if (!target || target.paper == null) return "";
  const gap = result.value - target.paper;
  const digits = Math.max(decimals(result.valueText), decimals(target.paperText));
  return `${gap >= 0 ? "+" : ""}${gap.toFixed(Math.min(digits, 6))}`;
};

/** 从结构化记录生成 REPRO.md，顺序固定：目标与结果、难度与代码、偏差、各阶段摘要。 */
export function renderReproMarkdown(experiment, record, stages) {
  const lines = [`# ${experiment.title} 复现记录`, "", "> 由 AutoResearch 根据复现记录自动生成，请不要直接修改。备注请在对应阶段里添加。", ""];
  lines.push("## 目标与结果", "");
  if (!record.targets.length) lines.push("还没有登记目标。", "");
  else {
    lines.push("| 目标 | 论文 | 复现 | 差距 | 状态 | 来源 |", "| --- | --- | --- | --- | --- | --- |");
    for (const target of record.targets) {
      const results = record.results.filter((item) => item.target === target.id);
      const head = `${target.id} ${[target.method, target.dataset].filter(Boolean).join(" × ")}${target.method || target.dataset ? " · " : ""}${target.name}${target.metric ? `（${target.metric}）` : ""}`;
      const baseline = target.kind === "variant" ? [...record.results].reverse().find((item) => item.target === target.baseline && item.verified) : null;
      const paper = target.kind === "variant"
        ? `对照 ${target.baseline}${baseline ? ` = ${baseline.valueText}` : "（还没有结果）"}`
        : `${target.paperText}（${target.where}）${target.tolerance != null ? ` ±${target.tolerance}` : ""}`;
      if (!results.length) lines.push(`| ${cell(head)} | ${cell(paper)} | 未运行 |  |  |  |`);
      for (const result of results) {
        const within = inTolerance(target, result.value);
        const status = !result.verified ? "未核实" : target.kind === "variant" ? (baseline ? (result.value >= baseline.value ? "高于对照" : "低于对照") : "已核实") : within === true ? "在误差内" : within === false ? "超出误差" : "已核实";
        const value = `${result.valueText}${result.std != null ? ` ± ${result.std}` : ""}${result.seeds ? `（${result.seeds} 个种子）` : ""}`;
        lines.push(`| ${cell(head)} | ${cell(paper)} | ${cell(value)} | ${target.kind === "variant" ? (baseline ? formatGap({ paper: baseline.value, paperText: baseline.valueText }, result) : "") : formatGap(target, result)} | ${status} | ${cell(`${stageById.get(result.stage)?.title ?? ""} · ${result.job} · ${result.file}`)} |`);
      }
    }
    lines.push("");
  }
  if (record.conclusion?.text) lines.push("## 结论", "", record.conclusion.text, "");
  lines.push("## 难度与代码", "");
  lines.push(`- 难度：${record.tier ? `${tierLabels[record.tier.value]}${record.tier.reason ? `。${record.tier.reason}` : ""}` : "未登记"}`);
  lines.push(`- 代码：${record.code ? `${record.code.repo} @ ${record.code.version}${record.code.note ? `。${record.code.note}` : ""}` : "未登记"}`);
  for (const mapping of record.mappings) lines.push(`- ${mapping.target}：${[mapping.script && `脚本 ${mapping.script}`, mapping.config && `配置 ${mapping.config}`, mapping.metricCode && `指标 ${mapping.metricCode}`].filter(Boolean).join("，")}${mapping.note ? `。${mapping.note}` : ""}`);
  lines.push("", "## 与论文不同的地方", "");
  if (!record.deviations.length) lines.push("暂无。");
  for (const item of record.deviations) lines.push(`- ${item.target ? `[${item.target}] ` : ""}${item.what}${item.why ? `。原因：${item.why}` : ""}${item.impact ? `。影响：${item.impact}` : ""}（${stageById.get(item.stage)?.title ?? "其他"}）`);
  lines.push("", "## 各阶段", "");
  for (const item of stages.items) {
    const stage = stageById.get(item.id);
    const entry = record.stages?.[item.id] ?? {};
    lines.push(`### ${stage.index} ${stage.title}（${statusText[item.status] ?? item.status}）`, "");
    if (item.status === "skipped") lines.push(`跳过原因：${entry.skipReason || item.reason || "未说明"}`, "");
    if (entry.summary) lines.push(entry.summary, "");
    if (item.id === "train" && record.plan?.summary) lines.push(`训练计划${item.planApprovedAt ? "（已确认）" : "（待确认）"}：${record.plan.summary}`, "");
    for (const note of entry.notes ?? []) lines.push(`> 研究者备注：${note.text}`, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
