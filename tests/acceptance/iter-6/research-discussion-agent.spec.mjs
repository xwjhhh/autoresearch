import { captureFixture, expect, fixture, test } from '../../e2e/electron-fixture.mjs';

async function openDiscussion(page) {
  await page.getByRole('button', { name: fixture.projectTitle, exact: true }).click();
  await page.getByRole('navigation', { name: '研究', exact: true })
    .getByRole('button', { name: '研究讨论', exact: true }).click();
}

test('研究讨论不再提供原文/分析稿切换，并显示 Codex Agent 工作区', async ({ desktop }, info) => {
  const { page } = desktop;
  await openDiscussion(page);
  await captureFixture(desktop.app, info.outputPath('research-discussion-agent.png'));

  await expect(page.getByRole('heading', { name: '问一个研究问题', exact: true })).toBeVisible();
  await expect(page.getByText('只看原文', { exact: true })).toHaveCount(0);
  await expect(page.getByText('原文 + 分析稿和笔记', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('group', { name: '讨论工作区', exact: true })).toContainText('第一次发送时创建');
});

test('顶栏将论文分析与 Agent 分开，研究讨论使用 Agent 模型', async ({ desktop }, info) => {
  const { page } = desktop;
  await openDiscussion(page);
  await page.getByRole('button', { name: /Codex|跟随 Codex 配置/ }).click();

  const dialog = page.getByRole('dialog', { name: '切换模型', exact: true });
  await expect(dialog).toBeVisible();
  await captureFixture(desktop.app, info.outputPath('research-discussion-agent-model.png'));
  await expect(dialog.getByRole('tab', { name: /分析与讨论/ })).toHaveCount(0);
  await expect(dialog.getByRole('tab', { name: /论文分析/ })).toBeVisible();
  await dialog.getByRole('tab', { name: /Agent/ }).click();
  await expect(dialog).toContainText('研究讨论、论文 Codex、实验复现使用');
});

test('每个讨论都有独立工作区，未发送的新讨论显示空闲状态', async ({ desktop }, info) => {
  await openDiscussion(desktop.page);
  await captureFixture(desktop.app, info.outputPath('research-discussion-workspace.png'));

  const result = await desktop.page.evaluate(async (projectId) => {
    const api = window.autoresearch;
    const requiredMethods = ['createDiscussion', 'getDiscussionWorkspace', 'getDiscussionAgentState', 'restoreDiscussionWorkspace'];
    const missingMethods = requiredMethods.filter((method) => typeof api[method] !== 'function');
    if (missingMethods.length) return { missingMethods };

    const first = (await api.createDiscussion({ projectId })).discussion;
    const second = (await api.createDiscussion({ projectId })).discussion;
    const [firstWorkspace, secondWorkspace, state] = await Promise.all([
      api.getDiscussionWorkspace({ projectId, discussionId: first.id }),
      api.getDiscussionWorkspace({ projectId, discussionId: second.id }),
      api.getDiscussionAgentState({ projectId, discussionId: first.id }),
    ]);
    return { missingMethods, first, second, firstWorkspace, secondWorkspace, state };
  }, fixture.projectId);

  expect(result.missingMethods).toEqual([]);
  expect(result.first.id).not.toBe(result.second.id);
  expect(result.firstWorkspace.exists).toBe(false);
  expect(result.secondWorkspace.exists).toBe(false);
  expect(result.firstWorkspace.directory.replaceAll('\\', '/')).toMatch(/Discussions\/disc_\d{3}\/workspace$/);
  expect(result.secondWorkspace.directory).not.toBe(result.firstWorkspace.directory);
  expect(result.state).toMatchObject({ running: false, pendingQuestion: null, activity: [] });
});
