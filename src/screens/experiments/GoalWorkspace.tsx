import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, CircleAlert, Copy, CornerLeftUp, FileText, Folder, FolderOpen, FolderPlus, LoaderCircle, Pause, Pencil, Play, Plus, RefreshCw, Search, Terminal, Trash2, X } from "lucide-react";
import type { DesktopBridge, Experiment, ExperimentConversation, ExperimentDirectory, ExperimentFilePreview, ExperimentJob, ExperimentSnapshot, GoalLoop, GoalLoopAction, ReproRecord, ReproResult, ReproStageId, ReproTarget } from "../../types";
import { Markdown } from "../../components/markdown.jsx";
import "./goal.css";

export type GoalTab = "progress" | "loop" | "samples" | "results" | "files";

export const goalStages: Array<{ id: ReproStageId; title: string }> = [
  { id: "target", title: "定目标" },
  { id: "code", title: "读代码" },
  { id: "environment", title: "搭环境" },
  { id: "data", title: "数据和权重" },
  { id: "official", title: "官方权重评测" },
  { id: "train", title: "训练复现" },
  { id: "report", title: "比对归档" },
];
const stageIndex = new Map(goalStages.map((stage, index) => [stage.id, index + 1]));
export const stageName = (id?: ReproStageId | null) => id && stageIndex.has(id) ? `第 ${stageIndex.get(id)} 阶段 · ${goalStages[stageIndex.get(id)! - 1].title}` : "";

export const isGoalExperiment = (experiment?: Pick<Experiment, "mode" | "kind"> | null) => experiment?.mode === "goal" && experiment.kind !== "designed";

const loopStatus: Record<GoalLoop["status"], { label: string; tone: string }> = {
  clarifying: { label: "问清楚目标", tone: "amber" },
  active: { label: "自动执行中", tone: "blue" },
  paused: { label: "已暂停", tone: "amber" },
  blocked: { label: "等你处理", tone: "red" },
  complete: { label: "已完成", tone: "green" },
};
export const loopStatusLabel = (loop?: GoalLoop | null) => loop ? loopStatus[loop.status] : null;

function clock(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return date.toDateString() === new Date().toDateString() ? time : `${date.getMonth() + 1}-${date.getDate()} ${time}`;
}

function bytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
}

const latestVerified = (repro: ReproRecord | null | undefined, targetId: string): ReproResult | null =>
  [...(repro?.results ?? [])].reverse().find((item) => item.target === targetId && item.verified) ?? null;

/** 和平台核对一致的完成情况（electron/experiments/loop.mjs 的 auditGoal）。 */
export function goalAudit(repro?: ReproRecord | null) {
  const targets = repro?.targets ?? [];
  const repros = targets.filter((item) => item.kind !== "variant");
  const variants = targets.filter((item) => item.kind === "variant");
  const done = repros.filter((item) => latestVerified(repro, item.id));
  const explained = done.filter((target) => {
    const result = latestVerified(repro, target.id)!;
    const within = target.tolerance == null || target.paper == null ? null : Math.abs(result.value - target.paper) <= target.tolerance + 1e-9;
    return within !== false || (repro?.deviations ?? []).some((item) => item.target === target.id);
  });
  const variantsDone = variants.filter((item) => latestVerified(repro, item.id));
  const items = [
    { label: "登记了要做的数字", ok: targets.length > 0, count: `${targets.length} 个` },
    { label: "复现数字都有核实的结果", ok: targets.length > 0 && done.length === repros.length, count: `${done.length} / ${repros.length}` },
    { label: "差距在误差内，或写了偏差原因", ok: explained.length === done.length, count: `${explained.length} / ${done.length}` },
    ...(variants.length ? [{ label: "变体都有核实的结果", ok: variantsDone.length === variants.length, count: `${variantsDone.length} / ${variants.length}` }] : []),
    { label: "写了结论", ok: Boolean(repro?.conclusion?.text), count: "" },
  ];
  return { ok: items.every((item) => item.ok), items, missingNumbers: (repros.length - done.length) + (variants.length - variantsDone.length) };
}

// ---------- 结果：一行一个目标数字 ----------

export interface ResultRow {
  target: ReproTarget;
  kind: "复现" | "变体";
  subject: string;
  ref: string;
  ours: string;
  gap: string;
  status: { label: string; tone: string };
  result: ReproResult | null;
}

function digitsOf(text: string) { return (text.split(".")[1] ?? "").replace(/[^0-9].*$/, "").length; }

export function resultRows(repro?: ReproRecord | null): ResultRow[] {
  return (repro?.targets ?? []).map((target) => {
    const result = latestVerified(repro, target.id);
    const pending = [...(repro?.results ?? [])].reverse().find((item) => item.target === target.id) ?? null;
    const variant = target.kind === "variant";
    const baseline = variant && target.baseline ? latestVerified(repro, target.baseline) : null;
    const refValue = variant ? baseline?.value ?? null : target.paper;
    const refText = variant ? baseline?.valueText ?? "" : target.paperText;
    let gap = "";
    if (result && refValue != null) {
      const value = result.value - refValue;
      gap = `${value >= 0 ? "+" : ""}${value.toFixed(Math.min(6, Math.max(digitsOf(result.valueText), digitsOf(refText))))}`;
    }
    const within = !variant && result && target.tolerance != null && target.paper != null ? Math.abs(result.value - target.paper) <= target.tolerance + 1e-9 : null;
    const explained = (repro?.deviations ?? []).some((item) => item.target === target.id);
    const status = !result
      ? pending ? { label: pending.verified ? "已核实" : "核对没通过", tone: "red" } : { label: "未运行", tone: "gray" }
      : variant ? (baseline ? (result.value >= baseline.value ? { label: "高于对照", tone: "green" } : { label: "低于对照", tone: "amber" }) : { label: "等对照", tone: "gray" })
      : within === false ? (explained ? { label: "超出误差 · 已说明", tone: "amber" } : { label: "超出误差", tone: "red" })
      : within ? { label: "在误差内", tone: "green" } : { label: "已核实", tone: "green" };
    return {
      target, kind: variant ? "变体" : "复现",
      subject: [target.method, target.dataset].filter(Boolean).join(" × ") || target.name,
      ref: variant ? `${refText || "—"}（对照 ${target.baseline ?? ""}）` : `${target.paperText}${target.tolerance != null ? ` ±${target.tolerance}` : ""}`,
      ours: result ? `${result.valueText}${result.std != null ? ` ± ${result.std}` : ""}` : "—",
      gap, status, result,
    };
  });
}

// ---------- 标签页 ----------

export function GoalTabs({ tab, onTab }: { tab: GoalTab; onTab: (tab: GoalTab) => void }) {
  const tabs: Array<[GoalTab, string]> = [["progress", "进展"], ["loop", "Agent 循环"], ["samples", "样本"], ["results", "结果"], ["files", "文件"]];
  return <nav className="goal-tabs" role="tablist" aria-label="实验视图">
    {tabs.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "is-active" : ""} onClick={() => onTab(id)}>{label}</button>)}
  </nav>;
}

// ---------- 进展：左边参考阶段和对话，右边是实验 agent 的连续记录 ----------

export function GoalProgress({ snapshot, activeConversationId, onSelectConversation, onCreateConversation, busy, stream, onJumpStage }: {
  snapshot: ExperimentSnapshot;
  activeConversationId: string;
  onSelectConversation: (id: string) => void;
  onCreateConversation: () => void;
  busy: boolean;
  stream: ReactNode;
  onJumpStage: (stage: ReproStageId) => void;
}) {
  const { experiment, repro, events } = snapshot;
  const loop = experiment.loop;
  const primary = experiment.conversations[0];
  const [picked, setPicked] = useState<ReproStageId | null>(null);
  const started = useMemo(() => new Set(events.map((event) => event.stage).filter(Boolean)), [events]);
  const pickedSummary = picked ? repro?.stages?.[picked]?.summary : "";
  return <div className="goal-progress">
    <nav className="goal-stage-column" aria-label="参考阶段">
      <ol>
        {goalStages.map((stage, index) => {
          const current = loop?.focus === stage.id && loop.status !== "complete";
          const done = Boolean(repro?.stages?.[stage.id]?.summary);
          const results = (repro?.results ?? []).filter((item) => item.stage === stage.id && item.verified).length;
          const state = current ? "is-current" : done ? "is-done" : started.has(stage.id) ? "is-started" : "";
          return <li key={stage.id}><button type="button" className={`${state} ${picked === stage.id ? "is-picked" : ""}`} disabled={!started.has(stage.id) && !done && !current}
            onClick={() => { setPicked(stage.id); onSelectConversation(primary.id); onJumpStage(stage.id); }}>
            <span className="goal-stage-mark" aria-hidden="true">{done && !current ? <Check size={11} /> : index + 1}</span>
            <span className="goal-stage-title">{stage.title}</span>
            {current ? <small className="is-current">进行中</small> : results ? <small>{results} 个结果</small> : null}
          </button></li>;
        })}
      </ol>
      <p className="goal-stage-note">阶段只用来归档，agent 自己决定先做什么。</p>
      <div className="goal-conversations">
        {experiment.conversations.map((conversation, index) => <button key={conversation.id} type="button" className={conversation.id === activeConversationId ? "is-active" : ""} onClick={() => { setPicked(null); onSelectConversation(conversation.id); }}>
          <span>{index === 0 ? "实验 agent" : conversation.title}</span>
          {conversation.pendingQuestion ? <small className="is-amber">等你作答</small> : conversation.agent === "working" ? <small>工作中</small> : null}
        </button>)}
        <button type="button" className="goal-new-conversation" disabled={busy} onClick={onCreateConversation}>{busy ? <LoaderCircle className="spin" size={12} /> : <Plus size={12} />}新对话</button>
        <small className="goal-stage-note">新对话用来旁路讨论，不打扰实验 agent 的主线。</small>
      </div>
    </nav>
    <div className="goal-progress-main">
      {picked && pickedSummary && activeConversationId === primary.id && <div className="goal-stage-summary">
        <strong>{stageName(picked)}</strong><p>{pickedSummary}</p>
        <button type="button" className="text-button" onClick={() => setPicked(null)}>收起</button>
      </div>}
      {stream}
    </div>
  </div>;
}

// ---------- Agent 循环：目标、三步循环、每一轮 ----------

export function GoalLoopView({ experiment, repro, busy, onAction }: {
  experiment: Experiment;
  repro?: ReproRecord | null;
  busy: boolean;
  onAction: (action: GoalLoopAction, input?: { objective: string; doneWhen: string; askWhen: string }) => Promise<boolean>;
}) {
  const loop = experiment.loop!;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ objective: loop.objective, doneWhen: loop.doneWhen, askWhen: loop.askWhen });
  useEffect(() => { if (!editing) setDraft({ objective: loop.objective, doneWhen: loop.doneWhen, askWhen: loop.askWhen }); }, [editing, loop.objective, loop.doneWhen, loop.askWhen]);
  const audit = goalAudit(repro);
  const primary = experiment.conversations[0];
  const working = primary?.agent === "working";
  const clarified = loop.status !== "clarifying";
  const steps = [
    { title: "问清楚目标", desc: "你说一句目标，agent 读完材料，把拿不准的地方问你，写成上面的目标，你确认。", state: clarified ? "已确认" : loop.draftedAt ? "等你确认" : working ? "agent 正在读材料" : "还没有目标", tone: clarified ? "done" : "current" },
    { title: "做一步，看结果", desc: "agent 自己决定下一步、去做、看结果；没完成就再来一轮。等后台任务时不开新一轮，任务结束再接着做。", state: !clarified ? "" : loop.status === "complete" ? `共 ${loop.round} 轮` : loop.status === "paused" ? "已暂停" : loop.status === "blocked" ? "停下了" : `第 ${loop.round} 轮`, tone: !clarified ? "todo" : loop.status === "complete" ? "done" : loop.status === "active" ? "current" : "paused" },
    { title: "核对完成", desc: "agent 认为做完了，平台按“算完成”和登记的结果逐条核对；不满足就回到上一步。", state: loop.status === "complete" ? "已通过" : !clarified ? "" : audit.missingNumbers ? `还差 ${audit.missingNumbers} 个数字` : audit.ok ? "可以申请完成" : "还差结论或偏差说明", tone: loop.status === "complete" ? "done" : "todo" },
  ];
  const now = loop.status === "clarifying" ? (loop.draftedAt ? "目标写好了，确认后开始自动执行" : "正在问清楚目标")
    : loop.status === "active" ? (working ? "agent 正在做这一轮" : "在等后台任务或你的确认，结束后自动继续")
    : loop.status === "paused" ? `已暂停${loop.reason ? `：${loop.reason}` : ""}。后台任务照常跑完`
    : loop.status === "blocked" ? `停下了：${loop.reason}`
    : `已完成 · ${clock(loop.completedAt)}`;
  const rounds = [...loop.rounds].reverse();
  return <div className="goal-loop">
    <section aria-label="目标">
      <div className="goal-section-head">
        <span>目标</span>
        {!editing && <button type="button" className="text-button" onClick={() => setEditing(true)}><Pencil size={11} />修改</button>}
      </div>
      {editing ? <form className="goal-edit" onSubmit={async (event) => {
        event.preventDefault();
        if (await onAction("edit", draft)) setEditing(false);
      }}>
        <label>要做成什么<textarea rows={2} value={draft.objective} maxLength={1500} onChange={(event) => setDraft({ ...draft, objective: event.target.value })} /></label>
        <label>算完成<textarea rows={2} value={draft.doneWhen} maxLength={1500} onChange={(event) => setDraft({ ...draft, doneWhen: event.target.value })} /></label>
        <label>找我（遇到这些情况先问我）<textarea rows={2} value={draft.askWhen} maxLength={1000} onChange={(event) => setDraft({ ...draft, askWhen: event.target.value })} /></label>
        <div className="goal-edit-actions">
          <button type="button" className="button button--small" onClick={() => setEditing(false)}>取消</button>
          <button type="submit" className="button button--small button--primary" disabled={busy || !draft.objective.trim() || !draft.doneWhen.trim()}>保存</button>
        </div>
      </form> : loop.objective ? <>
        <p className="goal-objective">{loop.objective}</p>
        <dl className="goal-facts">
          <dt>算完成</dt><dd>{loop.doneWhen}</dd>
          {loop.askWhen && <><dt>找我</dt><dd>{loop.askWhen}</dd></>}
        </dl>
      </> : <p className="exp-muted goal-objective-empty">{working ? "实验 agent 正在读论文和代码，会把拿不准的地方问你，然后写出目标。" : "还没有目标。可以等实验 agent 起草，也可以点“修改”自己写。"}<br /><small>你的原话：{experiment.goal}</small></p>}
      {loop.status === "clarifying" && loop.objective && !editing && <div className="goal-confirm">
        <span>确认后，实验 agent 会自己一轮一轮做，直到平台核对通过。</span>
        <button type="button" className="button button--small button--primary" disabled={busy} onClick={() => void onAction("confirm")}><Check size={12} />确认目标，开始执行</button>
      </div>}
    </section>

    <section aria-label="循环">
      <div className="goal-section-head"><span>循环</span></div>
      <ol className="goal-flow">
        {steps.map((step, index) => <li key={step.title} className={`is-${step.tone}`}>
          <span className="goal-flow-dot" aria-hidden="true">{step.tone === "done" ? <Check size={11} /> : index + 1}</span>
          <div><strong>{step.title}</strong>{step.state && <em>{step.state}</em>}<p>{step.desc}</p></div>
        </li>)}
      </ol>
    </section>

    <section aria-label="每一轮">
      <div className="goal-section-head">
        <span>每一轮</span>
        <small>{now}</small>
        {loop.status === "active" && <button type="button" className="text-button" disabled={busy} onClick={() => void onAction("pause")}><Pause size={11} />暂停</button>}
        {(loop.status === "paused" || loop.status === "blocked") && <button type="button" className="text-button" disabled={busy} onClick={() => void onAction("resume")}><Play size={11} />继续</button>}
      </div>
      {!rounds.length ? <p className="exp-muted">还没有开始。</p> : <ol className="goal-rounds">
        {rounds.map((round) => <li key={`${round.n}-${round.at}`}>
          <span className="goal-round-time">#{round.n} {clock(round.at)}</span>
          <span className="goal-round-body">
            {round.trigger && <small className="goal-round-trigger">{round.trigger}</small>}
            {round.did}{round.result && <span className="goal-round-result">，{round.result}</span>}
            {round.next && <span className="goal-round-next"> → {round.next}</span>}
          </span>
        </li>)}
      </ol>}
    </section>
  </div>;
}

// ---------- 结果：表格加说明 ----------

export function GoalResults({ snapshot, onOpenRecord }: { snapshot: ExperimentSnapshot; onOpenRecord: () => void }) {
  const repro = snapshot.repro;
  const rows = resultRows(repro);
  const metric = [...new Set((repro?.targets ?? []).map((target) => target.name).filter(Boolean))];
  return <div className="goal-results">
    <div className="goal-section-head goal-section-head--page">
      <strong>主要结果</strong>
      <small>只列平台核实过的数字；说明由实验 agent 写进结论</small>
      <button type="button" className="button button--small" onClick={onOpenRecord}><FileText size={12} />打开 REPRO.md</button>
    </div>
    {!rows.length ? <p className="exp-muted">还没有登记目标数字。实验 agent 问清楚目标后会登记。</p> : <div className="goal-table-wrap"><table className="goal-table">
      <caption>表 1　复现与变体的主要结果{metric.length === 1 ? `（${metric[0]}）` : ""}</caption>
      <thead><tr><th>类型</th><th>方法 × 数据集</th><th>指标</th><th>论文 / 对照</th><th>我们</th><th>差距</th><th>状态</th></tr></thead>
      <tbody>{rows.map((row) => <tr key={row.target.id} title={row.result ? `${row.result.job} · ${row.result.file}` : ""}>
        <td className="exp-muted">{row.kind}</td>
        <td><strong>{row.target.id}</strong> {row.subject}</td>
        <td>{row.target.name}{row.target.where && <small>{row.target.where}</small>}</td>
        <td>{row.ref}</td>
        <td className="goal-ours">{row.ours}</td>
        <td>{row.gap}</td>
        <td><span className={`exp-pill exp-pill--${row.status.tone}`}>{row.status.label}</span></td>
      </tr>)}</tbody>
    </table></div>}
    <section>
      <h3>说明</h3>
      {repro?.conclusion?.text ? <div className="exp-markdown"><Markdown source={repro.conclusion.text} /></div> : <p className="exp-muted">实验 agent 写结论后会出现在这里。</p>}
    </section>
    {!!repro?.deviations.length && <section>
      <h3>和论文不同的地方</h3>
      <ul className="goal-deviations">{repro.deviations.map((item) => <li key={item.id}>
        {item.target && <strong>{item.target} </strong>}{item.what}
        {item.why && <span>原因：{item.why}</span>}{item.impact && <span>影响：{item.impact}</span>}
      </li>)}</ul>
    </section>}
  </div>;
}

// ---------- 文件：文件管理器 ----------

const quickLimit = 3;

export function GoalFiles({ api, projectId, snapshot, onError, onShowJob }: {
  api: DesktopBridge;
  projectId: string;
  snapshot: ExperimentSnapshot;
  onError: (message: string) => void;
  onShowJob: (jobId: string) => void;
}) {
  const experimentId = snapshot.experiment.id;
  const [cwd, setCwd] = useState("");
  const [listing, setListing] = useState<ExperimentDirectory | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<ExperimentFilePreview | null>(null);
  const [filter, setFilter] = useState("");
  const [version, setVersion] = useState(0);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const fail = (reason: unknown) => onError(String(reason instanceof Error ? reason.message : reason).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""));

  useEffect(() => {
    let alive = true;
    setListing(null);
    api.listExperimentDirectory(projectId, experimentId, cwd).then((value) => { if (alive) setListing(value); }).catch((reason) => { if (alive) { setListing({ path: cwd, entries: [], truncated: false }); fail(reason); } });
    return () => { alive = false; };
  }, [api, projectId, experimentId, cwd, version]);

  useEffect(() => {
    if (!selected) { setPreview(null); return; }
    let alive = true;
    api.previewExperimentFile(projectId, experimentId, selected).then((value) => { if (alive) setPreview(value); }).catch(() => { if (alive) setPreview(null); });
    return () => { alive = false; };
  }, [api, projectId, experimentId, selected, version]);

  // 来源：结果文件、任务日志由平台知道是谁产生的。
  const resultByFile = useMemo(() => {
    const map = new Map<string, ReproResult[]>();
    for (const result of snapshot.repro?.results ?? []) map.set(result.file.replace(/^\.\//, ""), [...(map.get(result.file.replace(/^\.\//, "")) ?? []), result]);
    return map;
  }, [snapshot.repro]);
  const jobByLog = useMemo(() => new Map(snapshot.jobs.filter((job) => !job.outputDeleted).map((job) => [job.log, job])), [snapshot.jobs]);
  const source = (path: string) => {
    const results = resultByFile.get(path);
    if (results?.length) return `${results[results.length - 1].job} 生成`;
    const job = jobByLog.get(path);
    if (job) return `${job.id} · ${job.name}`;
    if (path === "REPRO.md" || path === "AGENTS.md") return "平台生成";
    if (path.startsWith("paper/")) return "论文";
    return "";
  };
  const tag = (path: string) => {
    const results = resultByFile.get(path);
    if (results?.length) return results.some((item) => item.verified) ? { label: "结果", tone: "green" } : { label: "未核实", tone: "red" };
    const job = jobByLog.get(path);
    if (job?.status === "running") return { label: "运行中", tone: "blue" };
    if (job?.status === "failed" || job?.status === "lost") return { label: "失败", tone: "red" };
    return null;
  };

  const quick = useMemo(() => {
    const results = [...new Set([...(snapshot.repro?.results ?? [])].reverse().map((item) => item.file.replace(/^\.\//, "")))];
    const logs = [...snapshot.jobs].filter((job) => !job.outputDeleted && job.status !== "pending" && job.status !== "rejected").reverse().map((job) => job.log);
    const folderOf = (paths: string[]) => {
      const folders = [...new Set(paths.map((path) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""))];
      return folders.length === 1 ? folders[0] : "";
    };
    return [
      { label: "结果", paths: results, folder: folderOf(results) },
      { label: "日志", paths: logs, folder: ".ar/logs" },
      { label: "记录", paths: ["REPRO.md", "AGENTS.md"], folder: "" },
    ];
  }, [snapshot.repro, snapshot.jobs]);

  const go = (path: string, select: string | null = null) => { setCwd(path); setSelected(select); setFilter(""); };
  const parts = cwd ? cwd.split("/") : [];
  const entries = (listing?.entries ?? []).filter((item) => !filter.trim() || item.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const selectedEntry = listing?.entries.find((item) => item.path === selected) ?? null;
  const usedBy = selected ? resultByFile.get(selected) : undefined;
  const target = selected ?? cwd;
  const run = async (action: () => Promise<unknown>) => {
    try { await action(); setVersion((value) => value + 1); } catch (reason) { fail(reason); }
  };

  return <div className="goal-files">
    <nav className="goal-quick" aria-label="快速访问">
      <div className="goal-quick-title">快速访问</div>
      {quick.map((group) => {
        const expanded = open[group.label] !== false;
        return <div key={group.label} className="goal-quick-group">
          <button type="button" className="goal-quick-head" aria-expanded={expanded} onClick={() => setOpen({ ...open, [group.label]: !expanded })}>
            <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>{group.label}<small>{group.paths.length}</small>
          </button>
          {expanded && group.paths.slice(0, quickLimit).map((path) => <button key={path} type="button" className={`goal-quick-item ${selected === path ? "is-active" : ""}`} title={path}
            onClick={() => go(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", path)}>
            <span>{path}</span>
            {(() => { const value = tag(path); return value ? <em className={`exp-pill exp-pill--${value.tone}`}>{value.label}</em> : null; })()}
          </button>)}
          {expanded && group.paths.length > quickLimit && <button type="button" className="goal-quick-more" onClick={() => go(group.folder)}>
            还有 {group.paths.length - quickLimit} 个 · 在 {group.folder || "工作目录"} 中查看全部 ›
          </button>}
          {expanded && !group.paths.length && <small className="goal-quick-empty">还没有</small>}
        </div>;
      })}
      <p className="goal-stage-note">每组只列最近 3 个。平台文件夹 .ar 在根目录里隐藏，日志从这里打开。</p>
    </nav>

    <section className="goal-manager" aria-label="文件管理器">
      <div className="goal-manager-bar">
        <button type="button" className="icon-button" title="上一级" aria-label="上一级" disabled={!cwd} onClick={() => go(parts.slice(0, -1).join("/"))}><CornerLeftUp size={14} /></button>
        <nav className="goal-crumbs" aria-label="当前位置">
          <button type="button" onClick={() => go("")}>工作目录</button>
          {parts.map((name, index) => <span key={`${index}-${name}`}><i aria-hidden="true">›</i><button type="button" onClick={() => go(parts.slice(0, index + 1).join("/"))}>{name}</button></span>)}
        </nav>
        <label className="goal-search"><Search size={12} aria-hidden="true" /><input value={filter} placeholder="在这个文件夹里找" aria-label="在当前文件夹里搜索" onChange={(event) => setFilter(event.target.value)} /></label>
        <button type="button" className="icon-button" title="刷新" aria-label="刷新" onClick={() => setVersion((value) => value + 1)}><RefreshCw size={13} /></button>
      </div>
      <div className="goal-manager-tools">
        <button type="button" className="button button--small" onClick={() => {
          const name = window.prompt("新文件夹的名字");
          if (name?.trim()) void run(() => api.makeExperimentDirectory(projectId, experimentId, cwd, name.trim()));
        }}><FolderPlus size={12} />新建文件夹</button>
        <button type="button" className="button button--small" disabled={!selected} onClick={() => {
          const current = selected!.split("/").pop() ?? "";
          const name = window.prompt("新名字", current);
          if (name?.trim() && name.trim() !== current) void run(async () => { await api.renameExperimentPath(projectId, experimentId, selected!, name.trim()); setSelected(null); });
        }}><Pencil size={12} />重命名</button>
        <button type="button" className="button button--small" onClick={() => void navigator.clipboard?.writeText(target || ".").catch(() => {})}><Copy size={12} />复制路径</button>
        <button type="button" className="button button--small exp-danger" disabled={!selected} onClick={() => {
          if (selected && window.confirm(`把 ${selected} 移到回收站？`)) void run(async () => { await api.trashExperimentPath(projectId, experimentId, selected); setSelected(null); });
        }}><Trash2 size={12} />删除</button>
        <span className="goal-tools-spacer" />
        <button type="button" className="button button--small" onClick={() => void api.openExperimentPath(projectId, experimentId, target).catch(fail)}><FolderOpen size={12} />{selected ? "打开" : "在资源管理器中打开"}</button>
        <button type="button" className="button button--small" onClick={() => void api.openExperimentTerminal(projectId, experimentId, cwd || ".").catch(fail)}><Terminal size={12} />在 PowerShell 打开</button>
      </div>
      <div className="goal-manager-body">
        <div className="goal-file-table-wrap">
          {!listing ? <div className="exp-loading exp-loading--small"><LoaderCircle className="spin" size={13} />读取文件</div>
            : !entries.length ? <p className="exp-muted goal-files-empty">{filter ? "没有匹配的文件。" : "这个文件夹是空的。"}</p>
            : <table className="goal-file-table">
              <thead><tr><th>名称</th><th>来源</th><th>修改时间</th><th>大小</th></tr></thead>
              <tbody>{entries.map((item) => {
                const value = tag(item.path);
                return <tr key={item.path} className={selected === item.path ? "is-selected" : ""}
                  onClick={() => item.kind === "directory" ? go(item.path) : setSelected(item.path)}
                  onDoubleClick={() => item.kind === "file" && void api.openExperimentPath(projectId, experimentId, item.path).catch(fail)}>
                  <td><span className="goal-file-name">{item.kind === "directory" ? <Folder size={13} aria-hidden="true" /> : <FileText size={13} aria-hidden="true" />}{item.name}{item.kind === "directory" ? "/" : ""}</span>{value && <em className={`exp-pill exp-pill--${value.tone}`}>{value.label}</em>}</td>
                  <td className="exp-muted">{source(item.path)}</td>
                  <td className="exp-muted">{clock(item.modifiedAt)}</td>
                  <td className="exp-muted">{item.kind === "file" ? bytes(item.size) : ""}</td>
                </tr>;
              })}</tbody>
            </table>}
          {listing?.truncated && <p className="exp-muted goal-files-empty">文件太多，只列出前 2000 个。</p>}
        </div>
        <aside className="goal-preview" aria-label="预览">
          {!selected ? <p className="exp-muted">{cwd || "工作目录"} · {listing?.entries.length ?? 0} 项。点一个文件在这里预览，点文件夹进入，双击用系统程序打开。</p>
            : <>
              <div className="goal-preview-head"><strong title={selected}>{selected}</strong><small>{[source(selected), preview ? bytes(preview.size) : selectedEntry ? bytes(selectedEntry.size) : "", clock(preview?.modifiedAt)].filter(Boolean).join(" · ")}</small></div>
              {usedBy?.map((result) => <div key={result.id} className={`goal-used ${result.verified ? "" : "is-bad"}`}>
                {result.verified ? "已登记为" : "登记了但没通过核对："} {result.target} = {result.valueText}{result.key ? `（${result.key}）` : ""}{!result.verified && result.problems.length ? `。${result.problems.join("；")}` : ""}
              </div>)}
              {(() => {
                const job = jobByLog.get(selected);
                return job ? <button type="button" className="button button--small" onClick={() => onShowJob(job.id)}><Terminal size={12} />在终端里看实时输出</button> : null;
              })()}
              {!preview ? <div className="exp-loading exp-loading--small"><LoaderCircle className="spin" size={13} />读取</div>
                : preview.kind === "binary" ? <p className="exp-muted">二进制文件，不能预览。可以点“打开”用系统程序查看。</p>
                : <pre className="goal-preview-text">{preview.text}{preview.truncated ? "\n…（只显示开头 64 KB）" : ""}</pre>}
            </>}
        </aside>
      </div>
    </section>
  </div>;
}

// ---------- 右侧：需要你处理、目标、运行中的任务 ----------

export interface InboxItem { id: string; kind: string; title: string; detail?: string; actions: Array<{ label: string; primary?: boolean; run: () => void }> }

export function goalInbox({ experiment, jobs, onLoop, onAnswer, onJob, onOpenLoop }: {
  experiment: Experiment;
  jobs: ExperimentJob[];
  onLoop: (action: GoalLoopAction) => void;
  onAnswer: (conversation: ExperimentConversation) => void;
  onJob: (job: ExperimentJob, action: "approve" | "reject") => void;
  onOpenLoop: () => void;
}): InboxItem[] {
  const loop = experiment.loop;
  const items: InboxItem[] = [];
  for (const conversation of experiment.conversations) {
    if (!conversation.pendingQuestion) continue;
    const first = conversation.pendingQuestion.questions[0];
    items.push({ id: `q:${conversation.id}`, kind: "agent 提问", title: first?.question ?? "实验 agent 有问题要你决定", detail: conversation.pendingQuestion.questions.length > 1 ? `共 ${conversation.pendingQuestion.questions.length} 个问题` : undefined, actions: [{ label: "回答", primary: true, run: () => onAnswer(conversation) }] });
  }
  if (loop?.status === "clarifying" && loop.draftedAt && loop.objective) items.push({ id: "goal", kind: "确认目标", title: loop.objective, detail: `算完成：${loop.doneWhen}`, actions: [{ label: "确认目标", primary: true, run: () => onLoop("confirm") }, { label: "看看再说", run: onOpenLoop }] });
  if (loop?.status === "blocked") items.push({ id: "blocked", kind: "停下了", title: loop.reason || "实验 agent 停下来了", detail: "处理后点继续，agent 会从当前状态接着做。", actions: [{ label: "继续", primary: true, run: () => onLoop("resume") }] });
  if (loop?.status === "paused" && /预算/.test(loop.reason)) items.push({ id: "budget", kind: "预算", title: loop.reason, detail: "可以在设置里调高预算后继续。", actions: [{ label: "继续", run: () => onLoop("resume") }] });
  for (const job of jobs) {
    if (job.status !== "pending") continue;
    items.push({ id: `job:${job.id}`, kind: "任务确认", title: `${job.name}${job.note ? ` · ${job.note}` : ""}`, detail: job.command, actions: [{ label: "开始运行", primary: true, run: () => onJob(job, "approve") }, { label: "不运行", run: () => onJob(job, "reject") }] });
  }
  return items;
}

export function GoalAside({ snapshot, inbox, onShowJob, onClose, jobHistory }: { snapshot: ExperimentSnapshot; inbox: InboxItem[]; onShowJob: (jobId: string) => void; onClose: () => void; jobHistory: ReactNode }) {
  const rows = resultRows(snapshot.repro);
  const running = snapshot.jobs.filter((job) => job.status === "running");
  const groups: Array<["复现" | "变体", ResultRow[]]> = [["复现", rows.filter((row) => row.kind === "复现")], ["变体", rows.filter((row) => row.kind === "变体")]];
  return <aside id="experiment-inbox" className="exp-panel goal-aside" aria-label="需要你处理和目标">
    <div className="goal-aside-body">
      <section aria-label="需要你处理">
        <div className="exp-repro-inbox-head">
          <h3>需要你处理{inbox.length > 0 && <span className="goal-count">{inbox.length}</span>}</h3>
          <button type="button" className="button button--small" aria-label="关闭待处理侧栏" onClick={onClose}><X size={13} /></button>
        </div>
        {!inbox.length ? <p className="exp-muted">没有需要你处理的事。</p> : <ul className="goal-inbox">
          {inbox.map((item) => <li key={item.id}>
            <small>{item.kind}</small>
            <strong>{item.title}</strong>
            {item.detail && <code>{item.detail}</code>}
            <div>{item.actions.map((action) => <button key={action.label} type="button" className={`button button--small ${action.primary ? "button--primary" : ""}`} onClick={action.run}>{action.label}</button>)}</div>
          </li>)}
        </ul>}
      </section>
      <section aria-label="目标">
        <h3>目标</h3>
        {!rows.length ? <p className="exp-muted">{snapshot.experiment.goal || "还没有登记目标数字。"}</p> : groups.filter(([, items]) => items.length).map(([kind, items]) => <div key={kind} className="goal-targets">
          <small>{kind}</small>
          {items.map((row) => <div key={row.target.id} className="goal-target" title={row.target.where}>
            <span><strong>{row.target.id}</strong> {row.subject}<em>{row.target.name}</em></span>
            <span className={`exp-pill exp-pill--${row.result ? row.status.tone : "gray"}`}>{row.result ? row.ours : row.status.label}</span>
          </div>)}
        </div>)}
      </section>
      <section aria-label="运行中的任务">
        <h3>运行中的任务</h3>
        {!running.length ? <p className="exp-muted">没有运行中的任务。</p> : running.map((job) => <button key={job.id} type="button" className="goal-running" onClick={() => onShowJob(job.id)}>
          <span><strong>{job.name}</strong><small>{job.id}{job.startedAt ? ` · ${clock(job.startedAt)} 开始` : ""}</small></span>
          {job.lastLine && <code>{job.lastLine}</code>}
          {job.monitorState && <small className="is-amber"><CircleAlert size={11} />正在核对执行进程</small>}
        </button>)}
      </section>
      <details className="exp-job-history"><summary>后台任务记录（{snapshot.jobs.length}）</summary>{jobHistory}</details>
    </div>
  </aside>;
}
