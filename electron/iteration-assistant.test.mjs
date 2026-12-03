import test from "node:test";
import assert from "node:assert/strict";
import { acceptsForward, assistantPrompt, mainThread, parseAssistantReply } from "./iteration-assistant.mjs";

test("答疑回复按转交标记拆成回答和给主 Agent 的要求", () => {
  assert.deepEqual(parseAssistantReply("只是解释一下。"), { answer: "只是解释一下。", forward: null });
  assert.deepEqual(parseAssistantReply("好的。\n[[转交主Agent]]\n把按钮改成绿色"), { answer: "好的。", forward: "把按钮改成绿色" });
  assert.deepEqual(parseAssistantReply("回答\n[[转交主Agent]]\n无"), { answer: "回答", forward: null });
  assert.equal(parseAssistantReply("[[转交主Agent]]\n补一条测试").answer, "已整理你的要求。");
});

test("主 Agent 的历史不含答疑往来；只有主 Agent 还会运行的状态接收转交", () => {
  const messages = [{ role: "user", text: "旧意见" }, { role: "user", text: "问", channel: "ask" }, { role: "helper", text: "答" }, { role: "agent", text: "总结" }];
  assert.deepEqual(mainThread(messages).map(({ text }) => text), ["旧意见", "总结"]);
  for (const status of ["draft", "spec", "implementing", "verifying", "review"]) assert.equal(acceptsForward({ status }), true);
  for (const status of ["approved", "merging", "merged", "abandoned", "anomaly"]) assert.equal(acceptsForward({ status }), false);
});

test("答疑提示词带上任务状态、改动范围和主 Agent 进度", () => {
  const task = { number: 6, title: "研究讨论", description: "改成 Codex Agent", criteria: "", status: "implementing", base: "a".repeat(40), sha: "b".repeat(40), summary: "改了 discussion-agent.mjs", events: [{ at: "t", text: "开始 · npm test" }], pendingFeedback: ["加一个停止按钮"], messages: [{ role: "user", text: "改了什么？", channel: "ask" }] };
  const prompt = assistantPrompt(task, { question: "改了什么？", stream: "正在修改 DiscussionView" });
  assert.match(prompt, new RegExp(`git diff --stat ${"a".repeat(40)} ${"b".repeat(40)}`));
  assert.match(prompt, /改了 discussion-agent\.mjs/);
  assert.match(prompt, /npm test/);
  assert.match(prompt, /正在修改 DiscussionView/);
  assert.match(prompt, /加一个停止按钮/);
  assert.match(prompt, /\[\[转交主Agent\]\]/);
  assert.match(assistantPrompt({ ...task, status: "merged", mergedSha: "c".repeat(40) }, { question: "?" }), /已经结束[\s\S]*新任务/);
});
