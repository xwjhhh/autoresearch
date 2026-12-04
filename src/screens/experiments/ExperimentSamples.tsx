import { useEffect, useMemo, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import type { DesktopBridge, ExperimentSample, ExperimentSampleArtifact, ExperimentSampleRun, ExperimentSampleTrace } from "../../types";

type Source = { api: DesktopBridge; projectId: string; experimentId: string };
type Filter = "all" | "a" | "b" | "neither";
const filters: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "全部" }, { id: "a", label: "A 通过 B 未通过" },
  { id: "b", label: "A 未通过 B 通过" }, { id: "neither", label: "都未通过" },
];
const formatNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 8 });
const errorText = (error: unknown) => String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

export function ExperimentSamples({ api, projectId, experimentId }: Source) {
  const [artifacts, setArtifacts] = useState<ExperimentSampleArtifact[] | null>(null);
  const [selected, setSelected] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setError("");
    api.listExperimentSampleArtifacts(projectId, experimentId).then((items) => {
      if (!active) return;
      setArtifacts(items);
      setSelected((path) => items.some((item) => item.path === path) ? path : items[0]?.path ?? "");
    }).catch((reason) => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, [api, experimentId, projectId, refresh]);

  const artifact = artifacts?.find((item) => item.path === selected);
  return <div className="exp-samples">
    <div className="exp-samples-toolbar">
      {!!artifacts?.length && <label>轨迹文件 <select value={selected} onChange={(event) => setSelected(event.target.value)}>
        {artifacts.map((item) => <option key={item.path} value={item.path}>{item.dataset} · {item.label}</option>)}
      </select></label>}
      <button type="button" className="button button--small" onClick={() => setRefresh((revision) => revision + 1)}><RefreshCw size={12} />刷新</button>
    </div>
    {error ? <p className="exp-samples-message" role="alert">{error}</p>
      : artifact ? <SampleComparison key={`${artifact.path}:${refresh}`} api={api} projectId={projectId} experimentId={experimentId} artifact={artifact} />
      : <p className="exp-samples-message" role="status">{artifacts ? "这个实验还没有可读取的 CL-Bench 样本轨迹。结果和文件仍可在对应标签页查看。" : "正在查找样本轨迹…"}</p>}
  </div>;
}

function SampleComparison({ api, projectId, experimentId, artifact }: Source & { artifact: ExperimentSampleArtifact }) {
  const [runs, setRuns] = useState<ExperimentSampleRun[] | null>(null);
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sampleId, setSampleId] = useState("");
  const [traces, setTraces] = useState<ExperimentSampleTrace[] | null>(null);
  const [error, setError] = useState("");
  const [traceError, setTraceError] = useState("");

  useEffect(() => {
    let active = true;
    api.readExperimentSampleArtifact(projectId, experimentId, artifact.path).then(({ runs: items }) => {
      if (!active) return;
      setRuns(items);
      setFirst(items[0]?.id ?? "");
      setSecond(items.length > 1 ? (items.find((item) => item.id === "baseline" && item.id !== items[0].id) ?? items[1]).id : "");
    }).catch((reason) => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, [api, artifact.path, experimentId, projectId]);

  const runA = runs?.find((run) => run.id === first);
  const runB = runs?.find((run) => run.id === second);
  const samplesA = useMemo(() => new Map(runA?.samples.map((sample) => [sample.id, sample])), [runA]);
  const samplesB = useMemo(() => new Map(runB?.samples.map((sample) => [sample.id, sample])), [runB]);
  const allIds = [...new Set([...samplesA.keys(), ...samplesB.keys()])];
  const counts = { all: allIds.length, a: 0, b: 0, neither: 0 };
  const shown = allIds.filter((id) => {
    const left = samplesA.get(id)?.success;
    const right = samplesB.get(id)?.success;
    const group = left === true && right === false ? "a" : left === false && right === true ? "b" : left === false && right === false ? "neither" : null;
    if (group) counts[group] += 1;
    return (filter === "all" || filter === group) && id.toLowerCase().includes(query.trim().toLowerCase());
  });
  const currentId = shown.includes(sampleId) ? sampleId : shown[0];

  useEffect(() => {
    setTraces(null);
    setTraceError("");
    if (!currentId || !first) return;
    let active = true;
    api.readExperimentSampleArtifact(projectId, experimentId, artifact.path, { sampleId: currentId, runIds: [first, second].filter(Boolean) })
      .then(({ traces: items }) => { if (active) setTraces(items); })
      .catch((reason) => { if (active) setTraceError(errorText(reason)); });
    return () => { active = false; };
  }, [api, artifact.path, currentId, experimentId, first, projectId, second]);

  if (error) return <p className="exp-samples-message" role="alert">{error}</p>;
  if (!runs) return <p className="exp-samples-message" role="status">正在读取样本…</p>;
  if (!runA) return <p className="exp-samples-message">该轨迹文件还没有已记录的运行。</p>;
  return <>
    <div className="exp-samples-toolbar">
      <label>A <select value={first} onChange={(event) => { setFirst(event.target.value); setFilter("all"); if (event.target.value === second) setSecond(first); }}>
        {runs.map((run) => <option key={run.id} value={run.id}>{run.label}{run.model && ` · ${run.model}`}</option>)}
      </select></label>
      {runs.length > 1 && <label>B <select value={second} onChange={(event) => { setSecond(event.target.value); setFilter("all"); }}>
        <option value="">选择对照</option>
        {runs.filter((run) => run.id !== first).map((run) => <option key={run.id} value={run.id}>{run.label}{run.model && ` · ${run.model}`}</option>)}
      </select></label>}
    </div>
    <div className="exp-samples-body">
      <div className="exp-samples-list" aria-label="样本列表">
        <div className="exp-samples-search">
          <label className="goal-search"><Search size={13} /><input aria-label="搜索样本编号" placeholder="搜索样本编号" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          {runB && <div className="exp-samples-filters">{filters.map(({ id, label }) => <button key={id} type="button" className="button button--small" aria-pressed={filter === id} onClick={() => setFilter(id)}>{label} {counts[id]}</button>)}</div>}
          <small>显示 {shown.length} / {allIds.length} 个样本</small>
        </div>
        {shown.map((id) => <button type="button" className="exp-sample-choice" key={id} aria-current={id === currentId || undefined} onClick={() => setSampleId(id)}>
          <strong>{id}</strong><small>A {sampleMark(samplesA.get(id))}{runB && ` · B ${sampleMark(samplesB.get(id))}`}</small>
        </button>)}
      </div>
      <section className="exp-sample-detail" aria-label="样本详情">
        {!currentId ? <p className="exp-muted">没有符合条件的样本。</p> : <>
          <h3>{currentId}</h3>
          {traceError ? <p role="alert">{traceError}</p> : !traces ? <p className="exp-muted" role="status">正在读取执行轨迹…</p> : <>
            <TraceCard side="A" run={runA} sample={samplesA.get(currentId)} trace={traces.find((item) => item.runId === first)} />
            {runB && <TraceCard side="B" run={runB} sample={samplesB.get(currentId)} trace={traces.find((item) => item.runId === second)} />}
          </>}
        </>}
      </section>
    </div>
  </>;
}

function sampleMark(sample?: ExperimentSample) {
  return sample?.success === true ? "通过" : sample?.success === false ? "未通过" : sample ? "未判定" : "无记录";
}

function TraceCard({ side, run, sample, trace }: { side: string; run: ExperimentSampleRun; sample?: ExperimentSample; trace?: ExperimentSampleTrace }) {
  return <article className="exp-sample-trace" aria-label={`${side} ${run.label}`}>
    <header><strong>{side}</strong> {run.label}{run.model && ` · ${run.model}`}<span>{sampleMark(sample)}{sample?.reward != null && ` · 得分 ${formatNumber.format(sample.reward)}`}</span></header>
    {trace?.steps.length ? trace.steps.map((step, index) => <details key={index} open={index === 0}>
      <summary>第 {step.number ?? index + 1} 步{step.actionType && ` · ${step.actionType}`}</summary>
      {step.input && <div><small>输入</small><pre>{step.input}</pre></div>}
      {step.action && <div><small>模型动作</small><pre>{step.action}</pre></div>}
      {step.observation && <div><small>返回</small><pre>{step.observation}</pre></div>}
    </details>) : <p className="exp-muted">该运行没有此样本的执行步骤。</p>}
    {Boolean(trace?.totalSteps || sample?.seconds != null) && <footer>{trace?.totalSteps ? `显示 ${trace.steps.length} / ${trace.totalSteps} 步` : ""}{sample?.seconds != null && ` · ${formatNumber.format(sample.seconds)} 秒`}</footer>}
  </article>;
}
