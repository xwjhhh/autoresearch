// 运行时契约测试：每个 AgentRuntime 实现都应该通过的同一组测试。
// 新写一个运行时时，在测试文件里调用 defineRuntimeContract，提供一个能在测试里跑的实例即可。
import assert from "node:assert/strict";
import { normalizeTurnRequest } from "./contract.mjs";

/**
 * @param {typeof import("node:test").test} test
 * @param {string} name
 * @param {(context: import("node:test").TestContext) => Promise<{
 *   runtime: import("./contract.mjs").AgentRuntime,
 *   workingDirectory: string,
 *   prompts: { simple: string, hang: string },
 *   expected: (prompt: string) => string,
 * }>} createFixture
 *   prompts.simple：会正常完成的一轮；prompts.hang：开始后一直不结束、只能被中断的一轮；expected：simple 的最终回复。
 */
export function defineRuntimeContract(test, name, createFixture) {
  const turn = (fixture, extra = {}, handlers = {}) => fixture.runtime.runTurn(normalizeTurnRequest({
    prompt: fixture.prompts.simple, workingDirectory: fixture.workingDirectory, permissions: { files: "workspace" }, ...extra,
  }), handlers);

  test(`${name}：完成一轮，返回最终回复和会话 ID，事件格式统一`, async (context) => {
    const fixture = await createFixture(context);
    const events = [];
    const threads = [];
    const result = await turn(fixture, { session: { key: "contract-a" } }, { onEvent: (event) => { events.push(event); }, onThread: (id) => { threads.push(id); } });
    assert.equal(result.finalResponse, fixture.expected(fixture.prompts.simple));
    assert.equal(typeof result.threadId, "string");
    assert.ok(result.threadId);
    assert.ok(threads.includes(result.threadId), "onThread 告知了会话 ID");
    assert.ok(events.every((event) => typeof event?.type === "string"), "每个事件都有 type");
    assert.ok(events.some((event) => event.type === "turn.started"), "有 turn.started");
    const messages = events.filter((event) => event.type === "item.completed" && event.item?.type === "agent_message");
    assert.equal(messages.at(-1)?.item.text, result.finalResponse, "最后一条 agent_message 就是最终回复");
    assert.equal(events.filter((event) => event.type === "turn.completed").length, 1, "turn.completed 一次");
  });

  test(`${name}：用上一轮的会话 ID 续接，会话 ID 不变`, async (context) => {
    const fixture = await createFixture(context);
    const first = await turn(fixture, { session: { key: "contract-b" } });
    const second = await turn(fixture, { session: { key: "contract-b", threadId: first.threadId } });
    assert.equal(second.threadId, first.threadId);
    assert.equal(second.finalResponse, fixture.expected(fixture.prompts.simple));
  });

  test(`${name}：中断后本轮失败，同一个会话还能继续用`, async (context) => {
    const fixture = await createFixture(context);
    const controller = new AbortController();
    let started = false;
    const running = turn(fixture, { prompt: fixture.prompts.hang, session: { key: "contract-c" }, signal: controller.signal }, {
      onEvent: (event) => { if (!started && event.type === "turn.started") { started = true; setTimeout(() => controller.abort(new Error("研究者停止了这一轮")), 20); } },
    });
    await assert.rejects(running);
    assert.ok(started, "中断前本轮已经开始");
    const after = await turn(fixture, { session: { key: "contract-c" } });
    assert.equal(after.finalResponse, fixture.expected(fixture.prompts.simple));
  });

  test(`${name}：已经中断的请求不会开始`, async (context) => {
    const fixture = await createFixture(context);
    const controller = new AbortController();
    controller.abort(new Error("已取消"));
    const events = [];
    await assert.rejects(turn(fixture, { session: { key: "contract-d" }, signal: controller.signal }, { onEvent: (event) => { events.push(event); } }), /已取消/);
    assert.deepEqual(events, []);
  });
}
