import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { BookOpen, Check, ChevronDown, CircleHelp, FileText, FlaskConical, FolderOpen, Globe, Info, Lightbulb, LoaderCircle, MessageSquareText, Pencil, Plus, RotateCcw, Search, Sparkles, Square, StickyNote, Terminal, Trash2, CircleAlert, Wrench, X } from "lucide-react";
import type { AgentActivityStep, DesktopBridge, Discussion, DiscussionAgentState, DiscussionWorkspaceStatus, EvidenceSource, Message, Paper, Project } from "../../types";
import { formatDate } from "../../uiText";
import { Markdown } from "../../components/markdown.jsx";
import { AgentQuestionDialog } from "../../components/AgentQuestionDialog";
import "./screen.css";

// 研究讨论由 Codex Agent 回答：读勾选论文的全文和分析稿、实时搜索网页、克隆代码仓库，
// 并在这个讨论自己的工作区里运行验证。工作区每轮结束后记一次，可以恢复到初始状态或某一轮之前。
const legacyScopeLabel: Record<string, string> = { snippets: "只看原文", analysis: "原文 + 分析稿和笔记", all: "原文 + 分析稿和笔记" };

const activityIcon = (kind: AgentActivityStep["kind"]) => {
  const size = 11;
  if (kind === "search") return <Search size={size} />;
  if (kind === "command") return <Terminal size={size} />;
  if (kind === "file") return <FileText size={size} />;
  if (kind === "question") return <CircleHelp size={size} />;
  if (kind === "error") return <CircleAlert size={size} />;
  if (kind === "notice") return <Info size={size} />;
  return <Wrench size={size} />;
};

function ActivityList({ steps, live = false }: { steps: AgentActivityStep[]; live?: boolean }) {
  return <ol className="ds-activity">{steps.map((step) => <li key={step.id} className={step.failed ? "is-failed" : ""}>
    {live && !step.done ? <LoaderCircle className="spin" size={11} /> : activityIcon(step.kind)}
    <span>{step.text}</span>
  </li>)}</ol>;
}

const timeOf = (value: string) => {
  const date = new Date(value);
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return date.toDateString() === new Date().toDateString() ? time : `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
};

export interface DiscussionSendInput {
  attachmentIds?: string[];
  discussionId: string | null;
  content: string;
  paperIds: string[];
}

export function DiscussionView({ project, activeId, onSelect, question, setQuestion, pending, sending, onSend, onRename, onDelete, onOpenPaper, onSaveNote, onSaveIdea, onBuildExperiment, api = window.autoresearch }: {
  project: Project;
  /** 当前讨论；null 表示一个还没发送过消息的新讨论 */
  activeId: string | null;
  onSelect: (discussionId: string | null) => void;
  question: string;
  setQuestion: (value: string) => void;
  /** 当前讨论里正在等回答的问题 */
  pending: string | null;
  sending: boolean;
  onSend: (input: DiscussionSendInput) => Promise<Discussion | null>;
  onRename: (discussionId: string, title: string) => Promise<boolean>;
  onDelete: (discussionId: string) => Promise<boolean>;
  onOpenPaper: (paper: Paper, page?: number, quote?: string) => void;
  onSaveNote: (text: string, options: { fromMessageId?: string }) => Promise<unknown>;
  onSaveIdea: (answer: Message, question: Message | undefined) => void;
  /** 据此建实验：实验必须绑定论文，默认用回答里引用最多的那篇 */
  onBuildExperiment: (input: { paperId?: string; goal: string }) => void;
  api?: DesktopBridge;
}) {
  const summaries = useMemo(() => [...(project.discussions ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [project.discussions]);
  const summary = summaries.find((item) => item.id === activeId) ?? null;
  const parsedPapers = useMemo(() => project.papers.filter((paper) => paper.status === "parsed"), [project.papers]);
  const [discussion, setDiscussion] = useState<Discussion | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [paperIds, setPaperIds] = useState<string[]>(() => parsedPapers.map((paper) => paper.id));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [agent, setAgent] = useState<DiscussionAgentState | null>(null);
  const [workspace, setWorkspace] = useState<DiscussionWorkspaceStatus | null>(null);
  const [answering, setAnswering] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const running = Boolean(agent?.running && agent.discussionId === activeId);
  const working = sending || running;

  // Codex 是否仍在跑、做到哪一步、有没有等你回答的问题；离开页面再回来也能接上。
  useEffect(() => {
    setAgent(null);
    if (!activeId) return;
    let alive = true;
    api.getDiscussionAgentState({ projectId: project.id, discussionId: activeId }).then((state) => { if (alive) setAgent(state); }).catch(() => {});
    const stop = api.onDiscussionAgentUpdate((state) => { if (state.projectId === project.id && state.discussionId === activeId) setAgent(state); });
    return () => { alive = false; stop(); };
  }, [api, project.id, activeId]);

  // 读取当前讨论；别处更新了它、这一轮开始或结束时也重新读取（问题和结局都由后端记进讨论）。
  useEffect(() => {
    setError("");
    if (!activeId) { setDiscussion(null); return; }
    let alive = true;
    setLoading(true);
    api.getDiscussion({ projectId: project.id, discussionId: activeId })
      .then((next) => { if (alive) setDiscussion(next); })
      .catch((reason) => { if (alive) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [api, project.id, activeId, summary?.updatedAt, working]);

  const refreshWorkspace = useCallback(() => {
    if (!activeId) { setWorkspace(null); return; }
    api.getDiscussionWorkspace({ projectId: project.id, discussionId: activeId }).then(setWorkspace).catch(() => setWorkspace(null));
  }, [api, project.id, activeId]);
  useEffect(() => { if (!working) refreshWorkspace(); }, [refreshWorkspace, working]);

  // 每个讨论记住自己的引用范围；新讨论默认勾选全部已解析的论文。
  useEffect(() => {
    const parsed = new Set(parsedPapers.map((paper) => paper.id));
    // 刚建好、还没有消息的讨论里 paperIds 是空数组，不算"选过"。
    const saved = discussion?.id === activeId && discussion.messages?.length ? discussion.paperIds : null;
    setPaperIds(saved ? saved.filter((id) => parsed.has(id)) : [...parsed]);
  }, [activeId, discussion?.id]);

  const messages = discussion?.id === activeId ? discussion?.messages ?? [] : [];
  // 问题在这一轮开始时就记进了讨论；读到之后不再单独显示待发送的那条。
  const pendingShown = pending && !(agent?.startedAt && messages.some((message) => message.role === "user" && message.createdAt === agent.startedAt)) ? pending : null;
  useEffect(() => {
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages.length, pending, activeId, agent?.activity.length]);

  useEffect(() => {
    if (!pickerOpen) return;
    const close = (event: MouseEvent) => { if (!(event.target as Element | null)?.closest?.(".ds-picker, .ds-picker-trigger")) setPickerOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setPickerOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", escape); };
  }, [pickerOpen]);

  const savedMessageIds = new Set((project.notes ?? []).map((note) => note.fromMessageId).filter((id): id is string => Boolean(id)));
  const papersById = new Map(project.papers.map((paper) => [paper.id, paper]));
  const title = summary?.title ?? (activeId ? "讨论" : "新讨论");

  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  useEffect(() => setAttachments([]), [project.id, activeId]);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const content = question.trim();
    if ((!content && !attachments.length) || working) return;
    setError("");
    const files = attachments;
    setAttachments([]);
    const saved = await onSend({ discussionId: activeId, content, paperIds, attachmentIds: files.map(({ id }) => id) });
    if (saved) setDiscussion(saved);
  };

  const reason = (value: unknown) => value instanceof Error ? value.message : String(value);

  const answer = async (answers: Record<string, string>) => {
    const question = agent?.pendingQuestion;
    if (!question || !activeId) return false;
    setAnswering(true);
    setError("");
    try {
      const result = await api.answerDiscussionQuestion({ projectId: project.id, discussionId: activeId, requestId: question.requestId, answers });
      setDiscussion(result.discussion);
      setAgent(result.state);
      return true;
    } catch (value) { setError(reason(value)); return false; }
    finally { setAnswering(false); }
  };

  const stop = async () => {
    if (!activeId) return;
    setStopping(true);
    try { setAgent(await api.stopDiscussionAgent({ projectId: project.id, discussionId: activeId })); }
    catch (value) { setError(reason(value)); }
    finally { setStopping(false); }
  };

  const restore = async (messageId?: string) => {
    if (!activeId) return;
    const prompt = messageId
      ? "把工作区恢复到这一轮开始之前？这一轮和之后各轮在工作区里的改动、克隆的仓库和下载的文件都会删除，对话记录保留。"
      : "把工作区恢复到初始状态？工作区里的所有改动、克隆的仓库和下载的文件都会删除，对话记录保留。";
    if (!window.confirm(prompt)) return;
    setRestoring(true);
    setError("");
    try { setWorkspace(await api.restoreDiscussionWorkspace({ projectId: project.id, discussionId: activeId, ...(messageId ? { messageId } : {}) })); }
    catch (value) { setError(reason(value)); }
    finally { setRestoring(false); }
  };

  const cite = (sources: EvidenceSource[]) => (paperId: string | null, page: number, raw: string) => {
    const source = sources.find((item) => (!paperId || item.paperId === paperId) && item.page === page);
    const paper = papersById.get(paperId ?? source?.paperId ?? "");
    const label = paper ? `${paper.title.split(/[:：]/)[0].slice(0, 18)} p.${page}` : raw.slice(1, -1);
    return <button type="button" className="ds-cite" disabled={!paper} title={paper ? `在 PDF 中打开第 ${page} 页` : "找不到这篇论文"} onClick={() => paper && onOpenPaper(paper, page, source?.excerpt)}><BookOpen size={10} />{label}</button>;
  };

  const buildExperiment = (answer: Message, asked: Message | undefined) => {
    const counts = new Map<string, number>();
    for (const source of answer.sources ?? []) if (papersById.get(source.paperId)?.status === "parsed") counts.set(source.paperId, (counts.get(source.paperId) ?? 0) + 1);
    const paperId = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const excerpt = answer.content.replace(/\s+\n/g, "\n").trim().slice(0, 700);
    onBuildExperiment({ paperId, goal: `来自研究讨论「${title}」${asked ? `\n问题：${asked.content.trim().slice(0, 200)}` : ""}\n\n讨论结论：\n${excerpt}` });
  };

  return <div className="ds-page">
    <aside className="ds-threads" aria-label="讨论列表">
      <div className="ds-threads-head">
        <strong>研究讨论</strong>
        <button type="button" className="button button--small" onClick={() => onSelect(null)}><Plus size={13} />新讨论</button>
      </div>
      <div className="ds-thread-list">
        {activeId === null && <button type="button" className="ds-thread is-active" aria-current="true"><strong>新讨论</strong><small>还没有发送消息</small></button>}
        {summaries.map((item) => <button type="button" key={item.id} className={`ds-thread ${item.id === activeId ? "is-active" : ""}`} aria-current={item.id === activeId ? "true" : undefined} onClick={() => onSelect(item.id)}>
          <strong>{item.title}</strong>
          <small>{item.messageCount} 条 · {formatDate(item.updatedAt)}</small>
        </button>)}
        {!summaries.length && activeId !== null && <p className="ds-muted ds-thread-empty">还没有讨论。</p>}
      </div>
    </aside>

    <section className="ds-main">
      <header className="ds-head">
        {renaming !== null && activeId ? <form className="ds-rename" onSubmit={async (event) => { event.preventDefault(); if (await onRename(activeId, renaming)) setRenaming(null); }}>
          <input aria-label="讨论标题" value={renaming} autoFocus maxLength={60} onChange={(event) => setRenaming(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") setRenaming(null); }} />
          <button className="button button--small button--primary" disabled={!renaming.trim()}><Check size={12} />保存</button>
          <button type="button" className="button button--small" onClick={() => setRenaming(null)}>取消</button>
        </form> : <>
          <h1 title={title}>{title}</h1>
          {activeId && <button type="button" className="ds-icon-button" aria-label="重命名讨论" title="重命名" onClick={() => setRenaming(summary?.title ?? "")}><Pencil size={13} /></button>}
          <span className="ds-head-meta">{messages.length ? `${messages.length} 条 · ` : ""}引用 {paperIds.length} 篇 · Codex 可联网</span>
          {activeId && <button type="button" className="ds-icon-button ds-icon-button--danger" aria-label="删除讨论" title={working ? "这一轮结束或停止后才能删除" : "删除讨论（连同工作区）"} disabled={working} onClick={async () => { if (window.confirm(`删除讨论「${title}」？对话和它的工作区都会删除，不能恢复。`)) await onDelete(activeId); }}><Trash2 size={13} /></button>}
        </>}
      </header>

      <div className="ds-stream" ref={scroller}>
        <div className="ds-stream-inner">
          {loading && !messages.length && <div className="ds-muted ds-loading"><LoaderCircle className="spin" size={14} />正在读取讨论</div>}
          {!loading && !messages.length && !pending && <div className="ds-intro">
            <span className="ds-intro-icon"><MessageSquareText size={18} /></span>
            <h2>问一个研究问题</h2>
            <p>研究助手是一个 Codex Agent：会读勾选论文的全文、分析稿和你的笔记，需要时搜索网页、找到并克隆论文的代码仓库，在这个讨论自己的工作区里运行验证。论文引用会标出页码，点一下就能打开原文；工作区随时可以恢复。</p>
          </div>}
          {messages.map((message, index) => message.role === "user"
            ? <article className="ds-msg ds-msg--user" key={message.id}>
              <header><strong>你</strong><time>{timeOf(message.createdAt)}</time></header>
              <div className="ds-bubble"><ChatAttachments files={message.attachments} api={api} />{message.content}</div>
            </article>
            : <article className="ds-msg ds-msg--assistant" key={message.id}>
              <header><span className="ds-avatar" aria-hidden="true"><Sparkles size={11} /></span><strong>研究助手</strong><time>{timeOf(message.createdAt)}</time>{message.scope && legacyScopeLabel[message.scope] && <span className="ds-scope-tag">{legacyScopeLabel[message.scope]}</span>}{message.failed && <span className="ds-scope-tag ds-scope-tag--failed">未完成</span>}{message.timing && <small className="ds-timing" title="本轮耗时">{message.timing}</small>}</header>
              <div className={`ds-answer ds-markdown ${message.failed ? "is-failed" : ""}`}><Markdown source={message.content} renderCitation={cite(message.sources ?? [])} links /></div>
              {(message.activity?.length || message.workspace?.total) ? <div className="ds-trace">
                {message.activity?.length ? <details><summary><Globe size={11} />过程 {message.activity.length} 步</summary><ActivityList steps={message.activity} /></details> : null}
                {message.workspace?.total ? <details>
                  <summary><FileText size={11} />工作区改动 {message.workspace.total} 个文件</summary>
                  <ul className="ds-files">{message.workspace.files.map((file) => <li key={file.path}><code>{file.path}</code>{file.added !== null && <small>+{file.added} −{file.removed}</small>}</li>)}{message.workspace.total > message.workspace.files.length && <li className="ds-muted">还有 {message.workspace.total - message.workspace.files.length} 个文件</li>}</ul>
                  <button type="button" className="ds-action" disabled={working || restoring} onClick={() => void restore(message.id)}><RotateCcw size={12} />恢复到这一轮之前</button>
                </details> : null}
              </div> : null}
              <div className="ds-actions">
                <button type="button" className="ds-action" disabled={savedMessageIds.has(message.id)} onClick={() => void onSaveNote(message.content, { fromMessageId: message.id })}>{savedMessageIds.has(message.id) ? <><Check size={12} />已存为笔记</> : <><StickyNote size={12} />存为笔记</>}</button>
                <button type="button" className="ds-action" onClick={() => onSaveIdea(message, messages[index - 1]?.role === "user" ? messages[index - 1] : undefined)}><Lightbulb size={12} />存为 Idea</button>
                <button type="button" className="ds-action" disabled={!parsedPapers.length} title={parsedPapers.length ? "带着这条结论去新建实验；实验需要绑定一篇论文" : "先导入并解析论文"} onClick={() => buildExperiment(message, messages[index - 1]?.role === "user" ? messages[index - 1] : undefined)}><FlaskConical size={12} />据此建实验</button>
                {message.sources?.length ? <details className="ds-sources">
                  <summary>关键词匹配到 {message.sources.length} 个片段</summary>
                  <ul>{message.sources.map((source) => {
                    const paper = papersById.get(source.paperId);
                    return <li key={source.chunkId}>
                      <button type="button" disabled={!paper} onClick={() => paper && onOpenPaper(paper, source.page, source.excerpt)}><BookOpen size={11} />{source.title.split(/[:：]/)[0].slice(0, 30)} · p.{source.page}</button>
                      <p>{source.excerpt.slice(0, 220)}{source.excerpt.length > 220 ? "…" : ""}</p>
                    </li>;
                  })}</ul>
                </details> : null}
              </div>
            </article>)}
          {pendingShown && <article className="ds-msg ds-msg--user"><header><strong>你</strong></header><div className="ds-bubble">{pendingShown}</div></article>}
          {working && <div className="ds-working" aria-live="polite">
            <div className="ds-thinking">
              <LoaderCircle className="spin" size={13} />
              {agent?.pendingQuestion ? "Codex 在等你回答问题" : agent?.activity.length ? "Codex 正在处理" : "Codex 正在启动"}
              <button type="button" className="ds-link ds-link--danger" disabled={stopping || !running} onClick={() => void stop()}><Square size={10} />停止</button>
            </div>
            {agent?.activity.length ? <ActivityList steps={agent.activity.slice(-8)} live /> : null}
          </div>}
          {error && <p className="ds-error" role="alert">{error}</p>}
        </div>
      </div>

      <form className="ds-composer" onSubmit={submit}>
        <div className="ds-composer-tools">
          <button type="button" className="button button--small ds-picker-trigger" aria-expanded={pickerOpen} aria-haspopup="dialog" onClick={() => setPickerOpen((value) => !value)}><BookOpen size={12} />引用 {paperIds.length}/{parsedPapers.length} 篇<ChevronDown size={12} /></button>
          <div className="ds-workspace" role="group" aria-label="讨论工作区">
            <span className="ds-muted" title={workspace?.directory}>{!activeId || !workspace?.exists ? "工作区：第一次发送时创建" : workspace.tracked ? (workspace.changed ? `工作区：${workspace.changed} 处改动` : "工作区：初始状态") : "工作区：没有 Git，不记录改动"}</span>
            {activeId && <button type="button" className="ds-link" onClick={() => void api.openDiscussionWorkspace({ projectId: project.id, discussionId: activeId }).catch((value) => setError(reason(value)))}><FolderOpen size={11} />打开</button>}
            {activeId && workspace?.exists && <button type="button" className="ds-link" disabled={working || restoring || (workspace.tracked && !workspace.changed)} title={working ? "这一轮结束或停止后才能恢复" : "删除工作区里的所有改动，对话记录保留"} onClick={() => void restore()}><RotateCcw size={11} />恢复初始状态</button>}
          </div>
          <span className="ds-muted ds-scope-help">{paperIds.length ? "Codex 可以读勾选论文的全文、搜索网页、克隆代码，只能写这个讨论的工作区。" : "没有勾选论文：Codex 仍可搜索网页和代码，但不会引用论文原文。"}</span>
          {pickerOpen && <div className="ds-picker" role="dialog" aria-label="引用范围">
            <div className="ds-picker-head"><strong>引用范围</strong><span><button type="button" className="ds-link" onClick={() => setPaperIds(parsedPapers.map((paper) => paper.id))}>全选</button><button type="button" className="ds-link" onClick={() => setPaperIds([])}>清空</button><button type="button" className="ds-icon-button" aria-label="关闭" onClick={() => setPickerOpen(false)}><X size={13} /></button></span></div>
            <div className="ds-picker-list">
              {project.papers.length ? project.papers.map((paper) => {
                const usable = paper.status === "parsed";
                return <label key={paper.id} className={usable ? "" : "is-disabled"}>
                  <input type="checkbox" disabled={!usable} checked={usable && paperIds.includes(paper.id)} onChange={() => setPaperIds((ids) => ids.includes(paper.id) ? ids.filter((id) => id !== paper.id) : [...ids, paper.id])} />
                  <span><strong>{paper.title}</strong><small>{usable ? `${paper.pageCount || "--"} 页${paper.analysisScript?.trim() ? " · 有分析稿" : " · 没有分析稿"}` : "没有可检索的文本，不能引用"}</small></span>
                </label>;
              }) : <p className="ds-muted">还没有导入论文。</p>}
            </div>
            <p className="ds-muted">Codex 只读勾选的论文。这个讨论会记住你的选择。</p>
          </div>}
        </div>
        <ChatComposer label="研究问题" placeholder="讨论文献、比较方法，或提出研究方向" value={question} onChange={setQuestion} files={attachments} setFiles={setAttachments} disabled={running} busy={working} onSubmit={() => void submit()} status={working ? "Codex 正在处理…" : undefined} api={api} />
        <p className="ds-muted ds-hint">Enter 发送 · Shift + Enter 换行 · 出处会标出论文页码、代码文件或网址，推断会注明是推断</p>
      </form>
    </section>
    {agent?.pendingQuestion && running && <AgentQuestionDialog
      key={agent.pendingQuestion.requestId}
      question={agent.pendingQuestion}
      busy={answering || stopping}
      title="研究助手需要你决定"
      description="Codex 已暂停。回答后会在同一轮继续；停止本轮则不再执行这次请求。"
      onSubmit={answer}
      onStop={() => void stop()}
    />}
  </div>;
}
import { ChatAttachments, ChatComposer } from "../../components/ChatComposer";
import type { ChatAttachment } from "../../types";
