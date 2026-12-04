import { Fragment, useState } from "react";
import { Check, Circle, CircleDot, Hand, LoaderCircle, MessageSquarePlus, Play, Plus, RotateCcw, SkipForward } from "lucide-react";
import type { Experiment, ExperimentConversation, ExperimentJob, ReproRecord, ReproStageAction, ReproStageId, ReproStageState, ReproTarget } from "../../types";

/** 和 electron/experiments/stages.mjs 的阶段定义一致，界面只用标题和一句话目标。 */
export const reproStages: Array<{ id: ReproStageId; title: string; goal: string }> = [
  { id: "target", title: "定目标", goal: "确定要复现哪些结果、允许多大误差，判断作者放出了什么。完成后等你确认。" },
  { id: "code", title: "读代码", goal: "确定代码版本，把每个目标对应到脚本、配置和指标代码。" },
  { id: "environment", title: "搭环境", goal: "装好依赖、编译扩展，检查命令运行成功后完成。" },
  { id: "data", title: "数据和权重", goal: "下载并校验数据和官方权重，核对数据划分。" },
  { id: "official", title: "官方权重评测", goal: "不训练，先用作者的权重把评测数字对上。没有官方权重时跳过。" },
  { id: "train", title: "训练复现", goal: "先提交训练计划等你确认，再跑完整训练和评测。" },
  { id: "report", title: "比对归档", goal: "逐条比对、整理偏差、留下一键重跑脚本。完成后等你验收。" },
];
const stageMeta = new Map(reproStages.map((stage, index) => [stage.id, { ...stage, index: index + 1 }]));
const statusLabel: Record<ReproStageState["status"], string> = { pending: "未开始", active: "进行中", review: "等你确认", done: "已完成", skipped: "已跳过" };
const tierLabel = { run: "直接运行（代码、数据、权重都有）", retrain: "需要训练（缺权重）", reimplement: "需要重新实现（没有代码）" };

function StatusIcon({ status, working }: { status: ReproStageState["status"]; working: boolean }) {
  if (status === "done") return <Check size={12} aria-hidden="true" />;
  if (status === "skipped") return <SkipForward size={12} aria-hidden="true" />;
  if (status === "review") return <Hand size={12} aria-hidden="true" />;
  if (status === "active") return working ? <LoaderCircle className="spin" size={12} aria-hidden="true" /> : <CircleDot size={12} aria-hidden="true" />;
  return <Circle size={12} aria-hidden="true" />;
}

/** 顶部阶段条：七个阶段，加上不属于任何阶段的自由会话。 */
export function StageBar({ experiment, activeConversationId, onSelect, onCreateConversation, onStartNext, busy }: {
  experiment: Experiment;
  activeConversationId: string;
  onSelect: (conversationId: string) => void;
  onCreateConversation: () => void;
  onStartNext: (stageId: ReproStageId) => void;
  busy: string;
}) {
  const items = experiment.stages!.items;
  const conversations = new Map(experiment.conversations.map((item) => [item.id, item]));
  const free = experiment.conversations.filter((item) => !item.stageId);
  const running = items.some((item) => item.status === "active" || item.status === "review");
  const next = running ? null : items.find((item) => item.status === "pending");
  return <nav className="exp-stagebar" aria-label="复现阶段">
    <ol className="exp-stage-list">
      {items.map((item) => {
        const meta = stageMeta.get(item.id)!;
        const conversation = item.conversationId ? conversations.get(item.conversationId) : undefined;
        const working = conversation?.agent === "working";
        const selected = Boolean(conversation) && conversation!.id === activeConversationId;
        return <li key={item.id}>
          <button type="button" className={`exp-stage exp-stage--${item.status} ${selected ? "is-active" : ""}`} aria-current={selected ? "step" : undefined}
            disabled={!conversation} title={`${meta.index} ${meta.title} · ${statusLabel[item.status]}${conversation?.pendingQuestion ? " · 等你作答" : ""}`} onClick={() => conversation && onSelect(conversation.id)}>
            <StatusIcon status={item.status} working={working} />
            <span>{meta.index} {meta.title}</span>
            {(item.status === "review" || conversation?.pendingQuestion) && <small>等你</small>}
          </button>
        </li>;
      })}
    </ol>
    {next && <button type="button" className="button button--small" disabled={busy === "stage"} onClick={() => onStartNext(next.id)}><Play size={12} />开始「{stageMeta.get(next.id)!.title}」</button>}
    {free.length > 0 && <div className="exp-stage-free" role="tablist" aria-label="其他会话">
      {free.map((conversation) => <button key={conversation.id} type="button" role="tab" aria-selected={conversation.id === activeConversationId} className={conversation.id === activeConversationId ? "is-active" : ""} onClick={() => onSelect(conversation.id)}>
        {conversation.title}{conversation.agent === "working" && <small>运行中</small>}
      </button>)}
    </div>}
    <button type="button" className="button button--small exp-stagebar-new" disabled={busy === "conversation-create"} onClick={onCreateConversation} title="开一个不属于任何阶段的会话，用来讨论或提问"><Plus size={12} />自由会话</button>
  </nav>;
}

type FormMode = "revise" | "skip" | "reopen" | "note" | "confirm";
const formCopy: Record<FormMode, { label: string; placeholder: string; submit: string; required: boolean }> = {
  confirm: { label: "补充意见（可选）", placeholder: "例如：先跑 1 个种子看看", submit: "确认", required: false },
  revise: { label: "要修改的地方", placeholder: "写清楚哪里不对、希望怎么改", submit: "退回修改", required: true },
  skip: { label: "跳过的原因", placeholder: "会写进复现记录", submit: "跳过这个阶段", required: true },
  reopen: { label: "为什么要重新做", placeholder: "后面已完成的阶段会回到未开始", submit: "重新打开", required: true },
  note: { label: "备注", placeholder: "会写进这个阶段的记录，agent 也会看到", submit: "添加备注", required: true },
};

/** 当前会话所属阶段的说明、完成条件和操作。 */
export function StageHeader({ experiment, conversation, repro, jobs, busy, onAction, onShowJob }: {
  experiment: Experiment;
  conversation: ExperimentConversation;
  repro: ReproRecord | null | undefined;
  jobs: ExperimentJob[];
  busy: boolean;
  onAction: (stageId: ReproStageId, action: ReproStageAction, text?: string) => Promise<boolean>;
  onShowJob: (job: ExperimentJob) => void;
}) {
  const [mode, setMode] = useState<FormMode | null>(null);
  const [text, setText] = useState("");
  const item = experiment.stages!.items.find((stage) => stage.id === conversation.stageId);
  if (!item) return null;
  const meta = stageMeta.get(item.id)!;
  const planReview = item.id === "train" && item.status === "review" && !item.planApprovedAt;
  const canSkip = item.id !== "target" && item.id !== "report" && item.status !== "done" && item.status !== "skipped";
  const working = conversation.agent === "working";
  const reportReview = item.id === "report" && item.status === "review";
  const unfinishedJobs = reportReview ? jobs.filter((job) => job.status === "pending" || job.status === "running") : [];
  const reportBlocked = reportReview && (working || unfinishedJobs.length > 0 || item.checks.some((check) => !check.ok));
  const summary = repro?.stages[item.id]?.summary;
  const open = (next: FormMode) => { setMode(next); setText(""); };
  const submit = async () => {
    if (!mode || (mode === "confirm" && reportBlocked) || (formCopy[mode].required && !text.trim())) return;
    const action: ReproStageAction = mode;
    if (await onAction(item.id, action, text.trim())) setMode(null);
  };
  return <section className={`exp-stage-head exp-stage-head--${item.status}`} aria-label={`第 ${meta.index} 阶段 ${meta.title}`}>
    <div className="exp-stage-head-top">
      <strong>第 {meta.index} 阶段 · {meta.title}</strong>
      <span className={`exp-pill exp-pill--${item.status === "review" ? "amber" : item.status === "done" ? "green" : item.status === "active" ? "blue" : "gray"}`}>{planReview ? "训练计划等你确认" : reportBlocked ? "验收前待处理" : statusLabel[item.status]}</span>
      <span className="exp-stage-goal">{meta.goal}</span>
    </div>
    {item.checks.length > 0 && <ul className="exp-stage-checks" aria-label="完成条件">
      {item.checks.map((check) => <li key={check.label} className={check.ok ? "is-ok" : ""}>{check.ok ? <Check size={11} aria-hidden="true" /> : <Circle size={11} aria-hidden="true" />}{check.label}</li>)}
      {item.check && <li className={item.check.status === "passed" ? "is-ok" : item.check.status === "failed" ? "is-failed" : ""}>检查任务 {item.check.jobId}：{item.check.status === "passed" ? "通过" : item.check.status === "failed" ? "失败" : "运行中"}</li>}
    </ul>}
    {planReview && repro?.plan && <p className="exp-stage-text"><span>训练计划</span>{repro.plan.summary}</p>}
    {item.status === "review" && !planReview && summary && <p className="exp-stage-text"><span>阶段摘要</span>{summary}</p>}
    {unfinishedJobs.length > 0 && <div className="exp-stage-blockers">
      <strong>验收前需处理的后台任务</strong>
      <ul>{unfinishedJobs.map((job) => <li key={job.id}>
        <button type="button" className="exp-link" onClick={() => onShowJob(job)}>{job.id} · {job.name}</button>
        <span>{job.status === "pending" ? "待确认" : "运行中"}</span>
      </li>)}</ul>
    </div>}
    {item.status === "skipped" && <p className="exp-stage-text"><span>跳过原因</span>{repro?.stages[item.id]?.skipReason || item.reason}</p>}
    {mode ? <div className="exp-stage-form">
      <label>{formCopy[mode].label}
        <textarea rows={2} value={text} autoFocus placeholder={formCopy[mode].placeholder} onChange={(event) => setText(event.target.value)} />
      </label>
      <div className="exp-stage-actions">
        <button type="button" className="button button--small" onClick={() => setMode(null)}>取消</button>
        <button type="button" className={`button button--small ${mode === "confirm" ? "button--primary" : ""}`} disabled={busy || (mode === "confirm" && reportBlocked) || (formCopy[mode].required && !text.trim())} onClick={() => void submit()}>{busy && <LoaderCircle className="spin" size={12} />}{formCopy[mode].submit}</button>
      </div>
    </div> : <div className="exp-stage-actions">
      {item.status === "review" && <>
        <span className="exp-stage-hint">{planReview ? "确认后 agent 开始完整训练；确认前它提交的后台任务都要你逐个确认。" : reportReview ? "验收前核对结果证据和偏差。发现问题可以退回修改。" : "确认后自动进入下一阶段。"}</span>
        <button type="button" className="button button--small" disabled={busy || working} onClick={() => open("revise")}><RotateCcw size={12} />退回修改</button>
        <button type="button" className="button button--small button--primary" disabled={busy || reportBlocked} onClick={() => open("confirm")}><Check size={12} />{planReview ? "确认计划" : item.id === "report" ? "验收" : "确认完成"}</button>
      </>}
      {item.status !== "review" && <span className="exp-stage-hint">{item.status === "active" ? (working ? "agent 正在做这个阶段。" : "agent 做完后会提交完成，平台核对条件后推进。") : ""}</span>}
      <button type="button" className="button button--small" disabled={busy} onClick={() => open("note")}><MessageSquarePlus size={12} />备注</button>
      {canSkip && <button type="button" className="button button--small" disabled={busy || working} onClick={() => open("skip")}><SkipForward size={12} />跳过</button>}
      {(item.status === "done" || item.status === "skipped") && <button type="button" className="button button--small" disabled={busy} onClick={() => open("reopen")}><RotateCcw size={12} />重新打开</button>}
    </div>}
  </section>;
}

function formatGap(target: ReproTarget, value: number, valueText: string) {
  if (target.paper == null) return "";
  const digits = Math.min(6, Math.max((valueText.split(".")[1] ?? "").length, (target.paperText.split(".")[1] ?? "").length));
  const gap = value - target.paper;
  return `${gap >= 0 ? "+" : ""}${gap.toFixed(digits)}`;
}

/** 结构化复现记录：目标与结果、结论、难度与代码、偏差、各阶段，顺序固定。 */
export function ReproRecordView({ experiment, repro, onOpen }: { experiment: Experiment; repro: ReproRecord; onOpen: () => void }) {
  const items = experiment.stages?.items ?? [];
  return <div className="exp-repro">
    <section>
      <h3>目标与结果</h3>
      {!repro.targets.length ? <p className="exp-muted">还没有登记目标。第 1 阶段会登记。</p> : <table className="exp-repro-table">
        <thead><tr><th>目标</th><th>论文</th><th>复现</th><th>差距</th></tr></thead>
        <tbody>{repro.targets.flatMap((target) => {
          const results = repro.results.filter((item) => item.target === target.id);
          const head = <td rowSpan={Math.max(1, results.length)}><strong>{target.id}</strong> {target.name}{target.metric && <small>{target.metric}</small>}</td>;
          const paper = <td rowSpan={Math.max(1, results.length)}>{target.paperText}{target.tolerance != null && <small>±{target.tolerance}</small>}<small>{target.where}</small></td>;
          if (!results.length) return [<tr key={target.id}>{head}{paper}<td className="exp-muted">未运行</td><td /></tr>];
          return results.map((result, index) => {
            const within = target.tolerance == null || target.paper == null ? null : Math.abs(result.value - target.paper) <= target.tolerance + 1e-9;
            const tone = !result.verified ? "red" : within === false ? "amber" : "green";
            const label = !result.verified ? "未核实" : within === false ? "超出误差" : within ? "在误差内" : "已核实";
            return <tr key={result.id}>
              {index === 0 && head}{index === 0 && paper}
              <td title={result.problems.length ? result.problems.join("；") : `${result.job} · ${result.file}${result.key ? ` · ${result.key}` : ""}`}>
                {result.valueText}{result.std != null && ` ± ${result.std}`}
                <span className={`exp-pill exp-pill--${tone}`}>{label}</span>
                <small>{stageMeta.get(result.stage as ReproStageId)?.title ?? ""} · {result.job}{result.seeds ? ` · ${result.seeds} 个种子` : ""}</small>
              </td>
              <td>{formatGap(target, result.value, result.valueText)}</td>
            </tr>;
          });
        })}</tbody>
      </table>}
    </section>
    {repro.conclusion && <section><h3>结论</h3><p>{repro.conclusion.text}</p></section>}
    <section>
      <h3>难度与代码</h3>
      <dl className="exp-repro-facts">
        <dt>难度</dt><dd>{repro.tier ? `${tierLabel[repro.tier.value]}${repro.tier.reason ? `。${repro.tier.reason}` : ""}` : "未登记"}</dd>
        <dt>代码</dt><dd>{repro.code ? <><code>{repro.code.repo}</code> @ <code>{repro.code.version}</code>{repro.code.note && `。${repro.code.note}`}</> : "未登记"}</dd>
        {repro.mappings.map((mapping) => <Fragment key={mapping.target}><dt>{mapping.target}</dt><dd>{[mapping.script && `脚本 ${mapping.script}`, mapping.config && `配置 ${mapping.config}`, mapping.metricCode && `指标 ${mapping.metricCode}`].filter(Boolean).join("，")}</dd></Fragment>)}
      </dl>
    </section>
    <section>
      <h3>与论文不同的地方{repro.deviations.length > 0 && <small>{repro.deviations.length}</small>}</h3>
      {!repro.deviations.length ? <p className="exp-muted">暂无。</p> : <ul className="exp-repro-list">
        {repro.deviations.map((item) => <li key={item.id}>
          <span>{item.target && <strong>{item.target} </strong>}{item.what}</span>
          {(item.why || item.impact) && <small>{[item.why && `原因：${item.why}`, item.impact && `影响：${item.impact}`].filter(Boolean).join("　")}</small>}
          <small>{stageMeta.get(item.stage as ReproStageId)?.title ?? "其他"}</small>
        </li>)}
      </ul>}
    </section>
    <section>
      <h3>各阶段</h3>
      {items.map((item) => {
        const meta = stageMeta.get(item.id)!;
        const entry = repro.stages[item.id] ?? {};
        const body = entry.summary || (item.status === "skipped" ? entry.skipReason || item.reason : "") || (item.id === "train" ? repro.plan?.summary : "");
        return <details key={item.id} className="exp-repro-stage" open={item.status === "review"}>
          <summary><StatusIcon status={item.status} working={false} /><span>{meta.index} {meta.title}</span><small>{statusLabel[item.status]}</small></summary>
          {body ? <p>{item.status === "skipped" ? `跳过原因：${body}` : body}</p> : <p className="exp-muted">还没有摘要。</p>}
          {item.id === "train" && repro.plan && entry.summary && <p><strong>训练计划{item.planApprovedAt ? "（已确认）" : "（待确认）"}：</strong>{repro.plan.summary}</p>}
          {(entry.notes ?? []).map((note) => <blockquote key={note.at}>研究者备注：{note.text}</blockquote>)}
        </details>;
      })}
    </section>
    <div className="exp-panel-actions">
      <span><code>REPRO.md</code> 由平台根据这份记录生成，agent 通过 <code>.ar/record.mjs</code> 登记。</span>
      <button className="button" onClick={onOpen}>打开 REPRO.md</button>
    </div>
  </div>;
}
