// 应用迭代的答疑 Agent：主 Agent 运行时也能马上回答用户的问题（只读），
// 并把消息里值得主 Agent 处理的要求整理出来，排队到主 Agent 的下一轮。

export const forwardMarker = "[[转交主Agent]]";

const stateNames = { draft: "草稿", spec: "验收测试待确认", implementing: "实现中", verifying: "验证中", review: "待审阅", approved: "已批准", merging: "合并中", merged: "已合并", abandoned: "已放弃", anomaly: "异常" };
// 只有主 Agent 之后还会运行的状态才接收转交；已批准、合并中和已结束的任务改为给出新任务建议。
const forwardable = new Set(["draft", "spec", "implementing", "verifying", "review"]);
const clip = (text, max) => {
  const value = typeof text === "string" ? text.trim() : "";
  return value.length > max ? `${value.slice(0, max)}…` : value;
};

export const acceptsForward = (task) => forwardable.has(task.status);

// 主 Agent 的提示词只看「需求讨论」：答疑往来不进主 Agent 的历史，转交内容通过 pendingFeedback 送达。
export const mainThread = (messages) => messages.filter((entry) => entry.role !== "helper" && entry.channel !== "ask");

export function assistantPrompt(task, { question, stream = "", verification = "" } = {}) {
  const merged = task.status === "merged" && task.mergedSha;
  const diff = merged
    ? `这个任务已合并，候选分支和工作目录已清理。看改动用 \`git show --stat ${task.mergedSha}\`、\`git show ${task.mergedSha} -- <文件>\`。`
    : task.base && task.sha && task.base !== task.sha
      ? `看改动用 \`git diff --stat ${task.base} ${task.sha}\`、\`git diff ${task.base} ${task.sha} -- <文件>\`；工作目录里可能还有主 Agent 未提交的改动，用 \`git status\`、\`git diff\` 查看。`
      : "候选还没有提交，用 `git status`、`git diff` 查看工作目录里主 Agent 正在做的改动。";
  const events = (task.events ?? []).slice(-15).map((entry) => `- ${entry.at} ${clip(entry.text, 300)}`).join("\n");
  const talk = task.messages.slice(-12).filter((entry) => entry.text !== question)
    .map((entry) => `${{ user: "用户", agent: "主 Agent", helper: "答疑 Agent" }[entry.role] ?? entry.role}：${clip(entry.text, 1200)}`).join("\n");
  const queued = (task.pendingFeedback ?? []).map((text) => `- ${clip(text, 600)}`).join("\n");
  const forwarding = acceptsForward(task)
    ? `3. 判断这条消息里有没有需要主 Agent 去做的事：新需求、修改意见、发现的问题、对验收条件的补充。纯提问、问进度、请你解释的内容不转交；已经在「等待主 Agent 处理」里的不要重复转交。
4. 需要转交时，在回答末尾单独一行写 ${forwardMarker}，下一行起写给主 Agent 的话：把用户的要求整理成清楚、可执行的指令，附上你查到的相关文件位置。不需要转交就不要写这一行。`
    : `3. 这个任务${["approved", "merging"].includes(task.status) ? "已批准合并" : "已经结束"}，主 Agent 不会再运行。如果用户提出了新的需求或发现了问题，在回答里说明需要新建迭代任务，并在回答末尾单独一行写 ${forwardMarker}，下一行起写这个新任务的需求描述（可直接作为新任务的需求）。否则不要写这一行。`;
  return `你是 AutoResearch 应用迭代任务 #${task.number ?? "—"} 的答疑 Agent。另有一个主 Agent 负责改代码，它可能正在运行。你只负责回答用户，不要修改任何文件，也不要运行构建、测试、安装依赖等会写文件或耗时的命令；读文件、搜索、git log/diff/show 都可以。
仓库根目录的 AGENTS.md 有项目结构说明。

## 任务
标题：${task.title}
需求：${clip(task.description, 3000)}
验收条件：${clip(task.criteria, 2000) || "未填写"}
状态：${stateNames[task.status] ?? task.status}
基线：${task.base ?? "未确定"}　候选：${task.sha ?? "未提交"}${task.mergedSha ? `　已合并：${task.mergedSha}` : ""}
${diff}

## 主 Agent 最近一次总结
${clip(task.summary, 3000) || "暂无"}

## 最近一次验证
${clip(verification, 1500) || "暂无"}

## 主 Agent 最近的操作
${events || "暂无"}
${stream ? `\n## 主 Agent 正在输出\n${clip(stream.slice(-1500), 1500)}\n` : ""}
## 等待主 Agent 下一轮处理的意见
${queued || "无"}

## 近期对话
${talk || "无"}

## 用户这次的消息
${question}

## 回答要求
1. 用中文直接回答。涉及改动时具体到文件和行为上的差异（改之前怎样、改之后怎样）；先读代码核实，不要凭印象猜。
2. 回答写给用户看，简洁，不要复述上面的任务信息。
${forwarding}`;
}

export function parseAssistantReply(text) {
  const value = typeof text === "string" ? text.trim() : "";
  const index = value.lastIndexOf(forwardMarker);
  if (index < 0) return { answer: value, forward: null };
  const answer = value.slice(0, index).trim();
  const forward = value.slice(index + forwardMarker.length).trim();
  return { answer: answer || "已整理你的要求。", forward: forward && !/^(无|没有|none)[。.]?$/i.test(forward) ? forward.slice(0, 6000) : null };
}
