import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「環境情報パネル（environment panel）」をフローティング表示しているときに、
// エージェントからの質問（ask_user_question ツールによる選択式の質問カード）が来ても、
// 両方が重ならずに操作できることを検証する E2E テスト。
// - 環境情報パネル: セッションの成果物（artifacts）などを一覧表示するパネル。幅が狭いとフローティング表示になる。
// - 質問カード（[data-web-shell-ask-panel]）: エージェントがユーザーに選択肢を提示する UI。
//   デーモンからは権限要求（permission request）イベントとして届き、回答は権限応答としてデーモンに返される。
// - utils/mockDaemon.ts のモックデーモンで SSE イベントの送信とリクエストの記録を行う。

// 【補足】検証の流れ:
// 1. 成果物 20 件を持つセッションを開き、環境パネルをフローティング表示する（元の高さを記録）。
// 2. 質問イベントを送り、画面の高さを 940px / 740px に変えても、パネルの下端が質問カードの上端より上にある
//    （＝重ならない）こと、パネル内がスクロール可能で最後の成果物にも到達できることを確認する。
// 3. 質問カードの折りたたみ/展開でパネルの高さが追従することを確認する。
// 4. 回答を選んで送信し、デーモンに正しい回答が届くこと、質問が解決したらパネルが元の高さに戻ることを確認する。
test('floating environment panel and pending question stay reachable @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1080, height: 940 });
  const timestamp = '2026-10-22T00:00:00Z';
  const lastArtifactName = 'artifact-20.md';
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Create Markdown artifacts.', { id: 1 }),
      assistantTextEvent('Artifacts ready.', { id: 2 }),
      turnCompleteEvent('prepare-artifacts', { id: 3 }),
    ],
    artifacts: Array.from({ length: 20 }, (_, index) => {
      const name = `artifact-${String(index + 1).padStart(2, '0')}.md`;
      return {
        id: name,
        title: name,
        kind: 'file',
        storage: 'workspace',
        source: 'tool',
        status: 'available',
        workspacePath: name,
        mimeType: 'text/markdown',
        retention: 'ephemeral',
        clientRetained: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
    }),
  });
  // 【補足】デーモンの機能一覧（capabilities）に 'session_artifacts' を追加し、成果物一覧 UI を有効にする。
  // これが無いとクライアントは成果物機能非対応のデーモンとみなし、パネルに成果物が表示されない。
  scenario.capabilities.features.push('session_artifacts');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(
    page.getByText('Artifacts ready.', { exact: true }),
  ).toBeVisible();

  const toggle = page.getByRole('button', {
    name: 'Toggle environment information',
  });
  const panel = page.getByTestId('environment-panel');
  const lastArtifact = panel.getByRole('button', {
    name: lastArtifactName,
    exact: true,
  });
  await toggle.click();
  await expect(panel).toHaveAttribute('data-floating', 'true');
  await expect(lastArtifact).toBeVisible();
  // 【補足】質問が無い状態（resting）でのパネルの位置と大きさを記録する。最後に元の高さへ戻ることの比較に使う。
  // 末尾の `!` は TypeScript の非 null アサーション（「null ではない」とコンパイラに伝えるだけで実行時チェックはしない）。
  const restingPanel = (await panel.boundingBox())!;

  // 【補足】ask_user_question ツールの呼び出しを権限要求イベントとして送る。
  // rawInput.questions に質問文と選択肢が入っており、クライアントはこれを質問カードとして描画する。

  await daemon.sendEvent(
    permissionRequestEvent('environment-question', {
      id: 4,
      sessionId: scenario.sessionId,
      toolCall: {
        toolCallId: 'environment-question',
        title: 'Ask user 1 question',
        kind: 'think',
        _meta: { toolName: 'ask_user_question' },
        rawInput: {
          questions: [
            {
              header: 'Next step',
              question: 'Which artifacts should I keep?',
              options: [
                { label: 'All', description: 'Keep all artifacts' },
                { label: 'Latest', description: 'Keep only the last artifact' },
              ],
            },
          ],
        },
      },
    }),
  );
  const question = page.locator('[data-web-shell-ask-panel]');
  await expect(question).toContainText('Which artifacts should I keep?');
  const option = question.getByRole('radio', { name: /Keep all artifacts/ });
  const submit = question.getByRole('button', { name: /^Submit/ });

  for (const height of [940, 740]) {
    await page.setViewportSize({ width: 1080, height });
    // This checks geometry rather than paint order: changing only z-index
    // simply transfers the occlusion from one surface to the other.
    //
    // 日本語
    // ここでは描画順（重ね順）ではなく位置関係（ジオメトリ）を検証する。z-index を変えるだけでは、
    // 一方が他方を覆い隠す状態が逆になるだけで、重なり自体は解消しないからである。
    // 【補足】「パネル下端の y 座標 − 質問カード上端の y 座標」が 1px 以下（＝重なっていない）になるまで
    // expect.poll() で繰り返し確認する。レイアウト変更は非同期に反映されるため、一度きりの判定では不安定になる。
    // さらに、パネルの高さが元より縮んでいること（質問カードに場所を譲っていること）も確認する。
    await expect
      .poll(async () => {
        const [panelBox, questionBox] = await Promise.all([
          panel.boundingBox(),
          question.boundingBox(),
        ]);
        return panelBox && questionBox
          ? panelBox.y + panelBox.height - questionBox.y
          : Infinity;
      })
      .toBeLessThanOrEqual(1);
    expect((await panel.boundingBox())!.height).toBeLessThan(
      restingPanel.height,
    );

    // 【補足】縮んだパネルが中身をスクロールできること（scrollHeight > clientHeight）、
    // そして最後の成果物ボタンや質問の選択肢がクリック可能な位置にあることを確認する。
    // click({ trial: true }) は実際にはクリックせず、「クリックできる状態か」（他の要素に隠れていないか等）だけを検査する。
    await expect
      .poll(() =>
        panel.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(0);
    await lastArtifact.click({ trial: true });
    await expect(lastArtifact).toBeInViewport();
    await option.click({ trial: true });
  }

  // Expand/collapse changes the card height without changing the viewport.
  // Keyboard activation keeps the floating panel open.
  //
  // 日本語
  // 展開/折りたたみはビューポートを変えずに質問カードの高さを変える。
  // キーボードで操作した場合はフローティングパネルは開いたままになる。
  // 【補足】質問カードを折りたたむとカードが低くなるので、パネルはその分だけ高くなれる。
  // 再展開するとパネルが元の（展開時の）高さに ±1px で戻ることを確認する。
  // マウスクリックだと「パネル外クリック」として閉じてしまうため、ここでは Space キーで操作している。
  const expandedPanelHeight = (await panel.boundingBox())!.height;
  await question.getByRole('button', { name: 'Collapse' }).press('Space');
  await expect
    .poll(async () => (await panel.boundingBox())!.height)
    .toBeGreaterThan(expandedPanelHeight);
  await question.getByRole('button', { name: 'Expand' }).press('Space');
  await expect
    .poll(async () =>
      Math.abs((await panel.boundingBox())!.height - expandedPanelHeight),
    )
    .toBeLessThanOrEqual(1);

  // Selecting an answer intentionally dismisses the floating panel, since
  // clicking outside it has always dismissed it; the request remains active.
  //
  // 日本語
  // 回答を選ぶとフローティングパネルは意図的に閉じる。パネル外のクリックで閉じるのは従来からの挙動だからである。
  // ただし質問（権限要求）自体は有効なまま残る。
  // 【補足】その後パネルを開き直してから Space キーで送信し、デーモンに届いた回答が
  // { answers: { '0': 'All' } }（0 番目の質問への回答が 'All'）であることを確認する。
  await option.click();
  await toggle.click();
  await expect(panel).toBeVisible();
  await submit.click({ trial: true });
  await submit.press('Space');
  await expect.poll(() => daemon.permissionRequests()).toHaveLength(1);
  expect(daemon.permissionRequests()[0].body).toMatchObject({
    answers: { '0': 'All' },
  });
  // 【補足】デーモン側で権限要求が解決されたことを示す 'permission_resolved' イベントを送る。
  // これを受けたクライアントは質問カードを消す。その後パネルは元の高さ（restingPanel）に戻るはず。
  await daemon.sendEvent({
    id: 5,
    v: 1,
    type: 'permission_resolved',
    data: {
      requestId: 'environment-question',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
  await expect(question).toHaveCount(0);

  await page.setViewportSize({ width: 1080, height: 940 });
  await expect(panel).toBeVisible();
  await expect
    .poll(async () =>
      Math.abs((await panel.boundingBox())!.height - restingPanel.height),
    )
    .toBeLessThanOrEqual(1);
});
