import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  thoughtTextEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: 会話履歴からメッセージを削除する機能（メッセージ削除、session_message_deletion）の
// Playwright E2E テスト。メッセージの「More message actions」メニュー → 「Delete messages」で選択モードに入り、
// チェックボックスで「メッセージグループ」（1 回のプロンプトに属するユーザー発言・思考・ツール呼び出し・回答のまとまり）を
// 選んで「Delete selected」→「Delete permanently」で削除する。主な検証内容:
// - グループ単位の連動選択、離れたグループの同時削除、リロード後も削除が保たれること
// - サーバーエラー（未対応・競合・ビジー・コミット後失敗・通信失敗）ごとの説明文と選択状態の扱い
// - 他クライアント（peer）による削除・ストリーミング開始時の整合、ローカルコマンド（/tools 等）の行の保持
// - メニューのホバー/クリック/キーボード/タッチ操作
// デーモンは utils/mockDaemon.ts のモックで、/message-groups（削除可能なグループ一覧）と
// /messages/delete（削除実行）は setup() 内の page.route() で実装している。

// 【補足】SSE イベントの update._meta に promptId（どのプロンプトに属するか）と
// qwen.session.recordId（保存済み記録の ID）を付けた新しいイベントを返す（元のイベントは変更しない）。
// Web Shell はこの 2 つを使って画面上の行と削除対象のグループ・記録を対応付ける。
function stamp(
  event: DaemonEvent,
  promptId: string,
  recordId: string,
): DaemonEvent {
  const data = event.data as { update: Record<string, unknown> };
  return {
    ...event,
    data: {
      ...data,
      update: {
        ...data.update,
        _meta: { promptId, 'qwen.session.recordId': recordId },
      },
    },
  };
}

// 【補足】削除可能グループ一覧（/message-groups）の取得失敗の種類ごとに、正しい説明文を出すことを検証する。
// - transport（通信自体の失敗）: 「再読み込みして再試行して」
// - unsupported_operation（400）/ session_message_deletion_unsupported（422）: 「このセッションでは削除非対応」
// どの場合も選択用チェックボックスは表示しない。
for (const code of [
  'transport',
  'unsupported_operation',
  'session_message_deletion_unsupported',
]) {
  test(`listing failure explains ${code} accurately @smoke`, async ({
    page,
  }, info) => {
    await setup(page, String(info.project.use.baseURL));
    await page.route('**/session/*/message-groups', (route) =>
      code === 'transport'
        ? route.abort('failed')
        : route.fulfill({
            status: code === 'unsupported_operation' ? 400 : 422,
            json: { error: 'Unsupported storage', code },
          }),
    );
    await startDeletion(
      page,
      page
        .getByRole('button', { name: 'More message actions', exact: true })
        .last(),
    );
    await expect(
      page.locator('[data-web-shell-message-deletion] [role="alert"]'),
    ).toHaveText(
      code === 'transport'
        ? 'Unable to delete messages. Please reload and try again.'
        : 'Deleting saved messages is not supported for this session.',
    );
    await expect(
      page.getByRole('checkbox', { name: 'Select message group' }),
    ).toHaveCount(0);
  });
}

// 【補足】削除実行（/messages/delete）が「非対応」で失敗した場合は、再読み込みを促す（＝読み込み直しても同じ結果で
// ループになる）のではなく非対応である旨を説明し、メッセージは消さずに残すことを検証する。
for (const code of [
  'unsupported_operation',
  'session_message_deletion_unsupported',
]) {
  test(`unsupported deletion explains ${code} without a reload loop @smoke`, async ({
    page,
  }, info) => {
    await setup(page, String(info.project.use.baseURL));
    await page.route('**/session/*/messages/delete', (route) =>
      route.fulfill({
        status: code === 'unsupported_operation' ? 400 : 422,
        json: { error: 'Unsupported storage', code },
      }),
    );
    await startDeletion(
      page,
      page
        .getByRole('button', { name: 'More message actions', exact: true })
        .last(),
    );
    await page
      .getByRole('button', { name: 'Delete selected', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Delete permanently', exact: true })
      .click();
    await expect(
      page.locator('[data-web-shell-message-deletion] [role="alert"]'),
    ).toHaveText('Deleting saved messages is not supported for this session.');
    await expect(page.getByText('Question 3', { exact: true })).toBeVisible();
  });
}

// 【補足】保存済み履歴と画面上のメッセージを対応付けられない（サーバーが空のグループ一覧を返す）場合は、
// 「安全に対応付けできない」という専用の説明を出すことを検証する。誤ったメッセージを消す事故を防ぐための安全策。
test('unmatched saved history keeps its specific listing explanation @smoke', async ({
  page,
}, info) => {
  await setup(page, String(info.project.use.baseURL));
  await page.route('**/session/*/message-groups', (route) =>
    route.fulfill({ json: { snapshot: 'empty', groups: [] } }),
  );
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .last(),
  );
  await expect(
    page.locator('[data-web-shell-message-deletion] [role="alert"]'),
  ).toContainText('cannot be safely matched');
});

// 【補足】サイドバー幅を CSS 変数で変えた中間的な画面幅でも、削除用ツールバーが会話の行と同じ位置・幅に揃い、
// チェックボックスが吹き出しの縦中央に並ぶこと（expectSelectionLayout）を検証する。
test('deletion toolbar follows the responsive transcript width @smoke', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1116, height: 743 });
  await setup(page, String(info.project.use.baseURL));
  await page
    .getByRole('complementary', { name: 'Workspace sidebar' })
    .evaluate((element) => {
      element.style.setProperty('--web-shell-sidebar-width', '276px');
    });
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .last(),
  );
  const row = page
    .locator('[data-web-shell-message-row]')
    .filter({ has: page.locator('[data-web-shell-user-bubble]') })
    .first();
  await expect
    .poll(async () => (await row.boundingBox())?.width ?? 0)
    .toBeCloseTo(712, 0);
  await expectSelectionLayout(page);
});

// 【補足】削除の確認ダイアログを開いた後で、他のクライアント（peer）の操作によりエージェントの出力が流れ始めたら、
// 「Delete permanently」を無効化し、削除リクエストを送らないことを検証する（実行中のターンと削除の競合を防ぐ）。
test('confirmation disables if a peer starts streaming after it opens @smoke', async ({
  page,
}, info) => {
  const { daemon, deletions } = await setup(
    page,
    String(info.project.use.baseURL),
  );
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .last(),
  );
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  const confirm = page.getByRole('button', {
    name: 'Delete permanently',
    exact: true,
  });
  await expect(confirm).toBeEnabled();
  await daemon.sendEvent(
    stamp(
      assistantTextEvent('Concurrent peer output', { id: 99 }),
      'peer-running',
      'peer-answer',
    ),
  );
  await expect(confirm).toBeDisabled();
  expect(deletions).toEqual([]);
});

// 【補足】自分が選択・確認中に、他クライアントが別のメッセージ（Question 3 のグループ）を削除した場合、
// session_messages_deleted イベントを受けて該当メッセージが消え、確認ダイアログと選択状態が破棄され、
// 「もう一度選択して」と説明することを検証する。モック側の scenario.events と groups も実際の削除後の状態に合わせて更新している。
test('peer deletion clears an active selection and its confirmation @smoke', async ({
  page,
}, info) => {
  const { daemon, scenario, groups } = await setup(
    page,
    String(info.project.use.baseURL),
  );
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .last(),
  );
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  scenario.events = scenario.events.filter((event) => {
    const data = event.data as {
      update?: { _meta?: { promptId?: string } };
      promptId?: string;
    };
    return (data.update?._meta?.promptId ?? data.promptId) !== 'p2';
  });
  groups.splice(2, 1);
  await daemon.sendEvent({
    v: 1,
    type: 'session_messages_deleted',
    originatorClientId: 'peer',
    data: {
      sessionId: scenario.sessionId,
      deletedGroupIds: ['u2'],
      deletedPromptIds: ['p2'],
    },
  });
  await expect(page.getByText('Question 3', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(
    page.getByRole('checkbox', { name: 'Select message group' }),
  ).toHaveCount(0);
  await expect(
    page.locator('[data-web-shell-message-deletion] [role="alert"]'),
  ).toContainText('Select the messages again');
});

// 【補足】共通準備処理。count 個のプロンプト（Question n / Answer n）を持つセッションを作り、削除 API をモックしてページを開く。
// 引数: count=プロンプト数、withSteps=最後のプロンプトに思考とツール呼び出しを含めるか、language=表示言語
// ID の規則: プロンプト p<i>、ユーザー発言の記録 u<i>（＝グループ ID）、回答の記録 a<i>
// /messages/delete のモックの振る舞い（戻り値のセッターで切り替え）:
// - busy: 409 session_busy（ターン処理中） / fail: 409 message_groups_conflict（履歴が変わった）
// - 正常: scenario.events から該当プロンプトのイベントを取り除く（＝リロード後も消えたまま）
// - committedFailure: 削除は保存されたが 503 を返し、さらに session_messages_deleted イベントを送る
// 戻り値の deletions には送られた削除リクエストの本体（snapshot と groupIds）が順に記録される。
// import('@playwright/test').Page は「インポート型」構文で、import 文を書かずに型だけ参照する書き方。
async function setup(
  page: import('@playwright/test').Page,
  baseURL: string,
  count = 3,
  withSteps = false,
  language = 'en',
) {
  const events = Array.from({ length: count }, (_, index) => [
    stamp(
      userTextEvent(`Question ${index + 1}`, { id: index * 5 + 1 }),
      `p${index}`,
      `u${index}`,
    ),
    ...(withSteps && index === count - 1
      ? [
          stamp(
            thoughtTextEvent('Synthetic thinking', { id: index * 5 + 2 }),
            `p${index}`,
            `thinking${index}`,
          ),
          stamp(
            toolCallEvent(
              'selection-tool',
              'grep_search',
              { pattern: 'fixture' },
              {
                id: index * 5 + 3,
                rawOutput: { output: 'Synthetic tool result' },
              },
            ),
            `p${index}`,
            `tool${index}`,
          ),
        ]
      : []),
    stamp(
      assistantTextEvent(`Answer ${index + 1}`, { id: index * 5 + 4 }),
      `p${index}`,
      `a${index}`,
    ),
    turnCompleteEvent(`p${index}`, { id: index * 5 + 5 }),
  ]).flat();
  const scenario = createWebShellDaemonScenario({ events });
  scenario.capabilities.features.push('session_message_deletion');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const groups = Array.from({ length: count }, (_, index) => ({
    id: `u${index}`,
    promptId: `p${index}`,
    recordIds: [
      `u${index}`,
      ...(withSteps && index === count - 1
        ? [`thinking${index}`, `tool${index}`]
        : []),
      `a${index}`,
    ],
  }));
  const deletions: unknown[] = [];
  let fail = false;
  let committedFailure = false;
  let busy = false;
  let snapshot = 'snapshot-1';
  await page.route('**/session/*/message-groups', (route) =>
    route.fulfill({ json: { snapshot, groups } }),
  );
  await page.route('**/session/*/messages/delete', async (route) => {
    const body = route.request().postDataJSON() as { groupIds: string[] };
    deletions.push(body);
    if (busy) {
      await route.fulfill({
        status: 409,
        json: { error: 'Session is busy', code: 'session_busy' },
      });
      return;
    }
    if (fail) {
      await route.fulfill({
        status: 409,
        json: {
          error: 'History changed; reload before deleting.',
          code: 'message_groups_conflict',
        },
      });
      return;
    }
    // 【補足】グループ ID（u<i>）をプロンプト ID（p<i>）に変換して削除対象の集合を作る。
    const removed = new Set(body.groupIds.map((id) => `p${id.slice(1)}`));
    scenario.events = scenario.events.filter((event) => {
      const data = event.data as {
        update?: { _meta?: { promptId?: string } };
        promptId?: string;
      };
      return !removed.has(data.update?._meta?.promptId ?? data.promptId ?? '');
    });
    await route.fulfill({
      status: committedFailure ? 503 : 200,
      json: {
        deletedGroupIds: body.groupIds,
        deletedPromptIds: [...removed],
        ...(committedFailure
          ? {
              error: 'Reopen this session',
              code: 'message_deletion_context_unavailable',
              persisted: true,
            }
          : {}),
      },
    });
    if (committedFailure)
      await daemon.sendEvent({
        v: 1,
        type: 'session_messages_deleted',
        originatorClientId: route.request().headers()['x-qwen-client-id'],
        data: {
          sessionId: scenario.sessionId,
          deletedGroupIds: body.groupIds,
          deletedPromptIds: [...removed],
        },
      });
  });
  await page.goto(`/session/${scenario.sessionId}?lang=${language}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: events.length,
    }),
  );
  const entries = page
    .locator('[data-web-shell-message-row]')
    .getByRole('button', {
      name: language === 'zh-CN' ? '更多操作' : 'More message actions',
      exact: true,
    });
  // 【補足】件数が多いと仮想リスト（画面外の行を描画しない）になるため、全件数ではなく最後の行の表示で準備完了とみなす。
  if (count > 100) await expect(entries.last()).toBeVisible();
  else await expect(entries).toHaveCount(count);
  return {
    deletions,
    daemon,
    scenario,
    groups,
    setFail: (value: boolean) => {
      fail = value;
    },
    setSnapshot: (value: string) => {
      snapshot = value;
    },
    setCommittedFailure: () => {
      committedFailure = true;
    },
    setBusy: (value: boolean) => {
      busy = value;
    },
  };
}

// 【補足】指定のメニューボタンにホバーしてメニューを開き、「Delete messages」で選択モードに入る。
// 選択モード開始時は、メニューを開いたメッセージのグループが選択済みになる。
async function startDeletion(page: Page, trigger: Locator) {
  await trigger.hover();
  await page
    .getByRole('menuitem', { name: 'Delete messages', exact: true })
    .click();
}

// 【補足】選択モードのレイアウト検証: 削除ツールバーが最初のユーザー行と x 座標・幅で 2px 以内に揃い、
// チェックボックスの縦中心がユーザーの吹き出しの縦中心と 3px 以内で揃うこと。
async function expectSelectionLayout(page: import('@playwright/test').Page) {
  const row = page
    .locator('[data-web-shell-message-row]')
    .filter({ has: page.locator('[data-web-shell-user-bubble]') })
    .first();
  await expect
    .poll(async () => {
      const rowBox = await row.boundingBox();
      const toolbar = await page
        .locator('[data-web-shell-message-deletion]')
        .boundingBox();
      if (!rowBox || !toolbar) return Infinity;
      return Math.max(
        Math.abs(rowBox.x - toolbar.x),
        Math.abs(rowBox.width - toolbar.width),
      );
    })
    .toBeLessThanOrEqual(2);
  const bubble = await row
    .locator('[data-web-shell-user-bubble]')
    .boundingBox();
  const checkbox = await row.getByRole('checkbox').boundingBox();
  expect(bubble).not.toBeNull();
  expect(checkbox).not.toBeNull();
  expect(
    Math.abs(
      checkbox!.y + checkbox!.height / 2 - bubble!.y - bubble!.height / 2,
    ),
  ).toBeLessThanOrEqual(3);
}

// 【補足】グループ単位の連動選択と、離れたグループの同時削除を検証する。チェックボックスは各行（ユーザー行・回答行）に
// 1 つずつあり、3 プロンプトで 6 個。同じグループの 2 つは連動する:
// 1. 最後のグループ（4,5 番目）が選択済みで開始 → 5 番目を外すと 4 番目も外れ、選択 0 件で Delete selected は無効
// 2. 4 番目を戻し、1 番目（最初の回答）を選ぶと 0 番目も選ばれる。間の 2 番目は未選択のまま
// 3. 確認ダイアログには「既存の要約（summary）」への影響の注意が出る。削除後は Question 1・3 が消えて 2 が残る
// 4. 削除リクエストは snapshot（一覧取得時の版）と groupIds [u0, u2]。リロード後も削除は保たれる
test('linked group selection, earlier non-contiguous deletion and reload @smoke', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  const { deletions } = await setup(page, String(info.project.use.baseURL));
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .last(),
  );
  const checks = page.getByRole('checkbox', { name: 'Select message group' });
  await expect(checks).toHaveCount(6);
  await expect(checks.nth(4)).toBeChecked();
  await expect(checks.nth(5)).toBeChecked();
  await checks.nth(5).click();
  await expect(checks.nth(4)).not.toBeChecked();
  await expect(
    page.getByRole('button', { name: 'Delete selected', exact: true }),
  ).toBeDisabled();
  await checks.nth(4).click();
  await checks.nth(1).click();
  await expect(checks.nth(0)).toBeChecked();
  await expect(checks.nth(2)).not.toBeChecked();
  await expectSelectionLayout(page);
  await page.screenshot({
    path: info.outputPath('selection-mock-daemon.png'),
    fullPage: true,
  });
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await expect(page.getByRole('alertdialog')).toContainText(
    'Existing summaries',
  );
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Question 3', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Question 2', { exact: true })).toBeVisible();
  expect(deletions).toEqual([
    { snapshot: 'snapshot-1', groupIds: ['u0', 'u2'] },
  ]);
  await page.reload();
  await expect(page.getByText('Question 2', { exact: true })).toBeVisible();
  await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
  await page.screenshot({
    path: info.outputPath('deleted-mock-daemon.png'),
    fullPage: true,
  });
});

// 【補足】スマホ幅で、唯一のグループ（全メッセージ）を削除してもセッション画面のまま（URL もコンポーザーも残る）であることを検証する。
// 選択モードでは「処理済みステップ」のラベル（processedLabel）は表示しない。
test('only group can be deleted at mobile width, leaving the session open @smoke', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await setup(page, String(info.project.use.baseURL), 1);
  await startDeletion(
    page,
    page.getByRole('button', { name: 'More message actions', exact: true }),
  );
  await expect(
    page.getByRole('checkbox', { name: 'Select message group' }),
  ).toHaveCount(2);
  await expect(page.locator('[class*="processedLabel"]')).toHaveCount(0);
  await expect(
    page
      .locator('[data-web-shell-message-row]')
      .filter({ has: page.getByText('Answer 1', { exact: true }) })
      .getByRole('checkbox'),
  ).toBeChecked();
  await expectSelectionLayout(page);
  await page.screenshot({
    path: info.outputPath('mobile-selection-mock-daemon.png'),
    fullPage: true,
  });
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(/\/session\//);
  await expect(page.locator('[data-web-shell-composer-editor]')).toBeVisible();
});

// 【補足】1. 中間のメッセージから始めても全グループが選択可能 → cancel では削除リクエストを送らず履歴もそのまま
// 2. 履歴の競合（409 message_groups_conflict）では「履歴が変わった」と説明し、選択を破棄する
// 3. 新しい snapshot で選び直すと削除が成功する。リクエストには毎回、そのとき取得した snapshot が入る
// snapshot は楽観的排他制御（optimistic locking）のバージョン番号のようなもので、一覧取得後に履歴が変わっていたら
// サーバーが削除を拒否できるようにする。
test('all groups remain selectable, cancel preserves history, conflict allows fresh selection @smoke', async ({
  page,
}, info) => {
  const { deletions, setFail, setSnapshot } = await setup(
    page,
    String(info.project.use.baseURL),
  );
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .nth(1),
  );
  await expect(
    page.getByRole('checkbox', { name: 'Select message group' }).nth(4),
  ).toBeEnabled();
  await page
    .locator('[data-web-shell-message-deletion]')
    .getByRole('button', { name: 'cancel', exact: true })
    .click();
  expect(deletions).toEqual([]);
  await expect(page.getByText('Question 2', { exact: true })).toBeVisible();
  setFail(true);
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .nth(1),
  );
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(
    page.locator('[data-web-shell-message-deletion] [role=alert]'),
  ).toContainText('Session history changed');
  await expect(
    page.getByRole('checkbox', { name: 'Select message group' }),
  ).toHaveCount(0);
  await expect(page.getByText('Question 2', { exact: true })).toBeVisible();
  expect(deletions).toHaveLength(1);
  setFail(false);
  setSnapshot('snapshot-2');
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .nth(1),
  );
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(page.getByText('Question 2', { exact: true })).toHaveCount(0);
  expect(deletions).toEqual([
    { snapshot: 'snapshot-1', groupIds: ['u1'] },
    { snapshot: 'snapshot-2', groupIds: ['u1'] },
  ]);
});

// 【補足】中間のメッセージ（2 番目のグループ）から選択を始めると、それより前にも後にも選択を広げられることを検証する。
// 選択モード中もメニューの「Delete messages」は表示されるが無効（disabled）で、dispatchEvent('click') で無理に
// クリックしても選択状態は変わらない。ステータスには「2 groups selected」と表示され、削除後は Question 1 だけ残る。
test('middle entry allows both directions and keeps the deletion menu visible but disabled @smoke', async ({
  page,
}, info) => {
  const { deletions } = await setup(page, String(info.project.use.baseURL));
  const triggers = page.getByRole('button', {
    name: 'More message actions',
    exact: true,
  });
  await startDeletion(page, triggers.nth(1));
  const checks = page.getByRole('checkbox', { name: 'Select message group' });
  await expect(checks).toHaveCount(6);
  for (let index = 0; index < 6; index++) {
    await expect(checks.nth(index)).toBeEnabled();
    if (index === 2 || index === 3)
      await expect(checks.nth(index)).toBeChecked();
    else await expect(checks.nth(index)).not.toBeChecked();
  }
  await checks.nth(5).click();
  await expect(checks.nth(4)).toBeChecked();
  await checks.nth(1).click();
  await expect(checks.nth(0)).toBeChecked();
  await checks.nth(1).click();
  await expect(checks.nth(0)).not.toBeChecked();
  await triggers.nth(1).hover();
  const entry = page.getByRole('menuitem', {
    name: 'Delete messages',
    exact: true,
  });
  await expect(entry).toBeVisible();
  await expect(entry).toBeDisabled();
  await entry.dispatchEvent('click');
  await expect(checks.nth(2)).toBeChecked();
  await expect(checks.nth(4)).toBeChecked();
  await expect(
    page.locator('[data-web-shell-message-deletion] [role=status]'),
  ).toHaveText('2 groups selected');
  expect(deletions).toEqual([]);
  await page.screenshot({
    path: info.outputPath('all-groups-disabled-menu-mock-daemon.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await page.locator('[data-web-shell-composer-editor]').hover();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(page.getByText('Question 1', { exact: true })).toBeVisible();
  await expect(page.getByText('Question 2', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Question 3', { exact: true })).toHaveCount(0);
  expect(deletions).toEqual([
    { snapshot: 'snapshot-1', groupIds: ['u1', 'u2'] },
  ]);
});

// 【補足】削除は保存されたがサーバーが 503（message_deletion_context_unavailable、persisted: true）を返した場合、
// 操作した本人の画面でも削除結果を反映し（メッセージを消し、選択モードを終える）、「セッションを開き直して」と説明することを検証する。
test('committed 503 reconciles the originator and explains reopening @smoke', async ({
  page,
}, info) => {
  const { setCommittedFailure } = await setup(
    page,
    String(info.project.use.baseURL),
  );
  setCommittedFailure();
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .last(),
  );
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(page.getByText('Question 3', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(
    page.locator('[data-web-shell-message-deletion] [role=alert]'),
  ).toContainText('Reopen this session');
});

// 【補足】サーバーがターン処理中（409 session_busy）で削除できなかった場合は、選択を保ったまま理由を表示し、
// ユーザーが明示的に再実行できる（2 回目で成功する）ことを検証する。
test('server busy preserves selection for an explicit retry @smoke', async ({
  page,
}, info) => {
  const { setBusy, deletions } = await setup(
    page,
    String(info.project.use.baseURL),
  );
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .last(),
  );
  setBusy(true);
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(
    page.locator('[data-web-shell-message-deletion] [role=alert]'),
  ).toContainText('processing a turn');
  await expect(
    page.getByRole('checkbox', { name: 'Select message group' }).last(),
  ).toBeChecked();
  expect(deletions).toHaveLength(1);
  setBusy(false);
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(page.getByText('Question 3', { exact: true })).toHaveCount(0);
});

// 【補足】/tools のようなフロントエンドだけで処理するコマンドは、エコー（入力したコマンドの行）と結果の行が
// ブラウザ内だけに存在する。これらを選んで削除すると、2 行が連動して消え、サーバーの履歴削除リクエストは送られない
// （deletions が空）ことを検証する。Escape はコマンド補完メニューを閉じるために押している。
test('frontend command echo and result delete together without a history mutation @smoke', async ({
  page,
}, info) => {
  const { deletions } = await setup(page, String(info.project.use.baseURL));
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('/tools');
  await editor.press('Escape');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const command = page
    .locator('[data-web-shell-message-row]')
    .filter({ has: page.getByText('/tools', { exact: true }) });
  await startDeletion(
    page,
    command.getByRole('button', { name: 'More message actions', exact: true }),
  );
  const checks = page.getByRole('checkbox', { name: 'Select message group' });
  await expect(checks).toHaveCount(8);
  await expect(checks.nth(6)).toBeChecked();
  await expect(checks.nth(7)).toBeChecked();
  await checks.nth(7).click();
  await expect(checks.nth(6)).not.toBeChecked();
  await checks.nth(6).click();
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(page.getByText('/tools', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Question 3', { exact: true })).toBeVisible();
  expect(deletions).toEqual([]);
});

// 【補足】他クライアントが全グループを削除して履歴が空になっても、自分のローカルコマンドの記録（/tools）は残ることを検証する。
test('peer invalidation clears an empty transcript and preserves local command records @smoke', async ({
  page,
}, info) => {
  const { daemon, scenario } = await setup(
    page,
    String(info.project.use.baseURL),
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('/tools');
  await editor.press('Escape');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('/tools', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'More message actions', exact: true }),
  ).toHaveCount(5);
  scenario.events = [];
  await daemon.sendEvent({
    v: 1,
    type: 'session_messages_deleted',
    data: {
      sessionId: scenario.sessionId,
      deletedGroupIds: ['u0', 'u1', 'u2'],
      deletedPromptIds: ['p0', 'p1', 'p2'],
    },
  });
  await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
  await expect(page.getByText('/tools', { exact: true })).toBeVisible();
});

// 【補足】/stats のようなフロントエンドコマンドの実行中（/stats API の応答を保留）は、メニューに「Delete messages」を
// 出さないことを検証する。結果が届くと各行のメニューボタン（5 個）が揃う。
test('an executing frontend command disables deletion until its result arrives @smoke', async ({
  page,
}, info) => {
  await setup(page, String(info.project.use.baseURL));
  let release!: () => void;
  const response = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/session/*/stats', async (route) => {
    await response;
    await route.fallback();
  });
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('/stats');
  await editor.press('Escape');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  try {
    await expect(page.getByText('/stats', { exact: true })).toBeVisible();
    await page
      .getByRole('button', { name: 'More message actions', exact: true })
      .first()
      .hover();
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(
      page.getByRole('menuitem', { name: 'Delete messages', exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
  } finally {
    release();
  }
  await expect(
    page.getByRole('button', { name: 'More message actions', exact: true }),
  ).toHaveCount(5);
});

// 【補足】履歴 0 件から送信した直後のプロンプト（楽観的に表示されたユーザー発言 → 回答）も、ページを再読み込みせずに
// 削除対象として選べることを検証する。サーバーのグループ一覧（live-user / live-answer）と画面の行が対応付けられる。
test('newly admitted optimistic user prompt can be deleted without refreshing @smoke', async ({
  page,
}, info) => {
  const { daemon, scenario } = await setup(
    page,
    String(info.project.use.baseURL),
    0,
  );
  await page.route('**/session/*/message-groups', (route) =>
    route.fulfill({
      json: {
        snapshot: 'live-snapshot',
        groups: [
          {
            id: 'live-user',
            promptId: 'prompt-e2e',
            recordIds: ['live-user', 'live-answer'],
          },
        ],
      },
    }),
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('Fresh live question');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await daemon.sendEvent(
    stamp(
      assistantTextEvent('Fresh live answer', { id: 1 }),
      'prompt-e2e',
      'live-answer',
    ),
  );
  await daemon.sendEvent(
    turnCompleteEvent('prompt-e2e', { id: 2, sessionId: scenario.sessionId }),
  );
  await expect(
    page.getByRole('button', { name: 'More message actions', exact: true }),
  ).toHaveCount(1);
  await startDeletion(
    page,
    page.getByRole('button', { name: 'More message actions', exact: true }),
  );
  const checks = page.getByRole('checkbox', { name: 'Select message group' });
  await expect(checks).toHaveCount(2);
  await expect(checks.nth(0)).toBeChecked();
  await expect(checks.nth(1)).toBeChecked();
});

// 【補足】思考・ツール呼び出しを含む回答は「処理済みステップ（Processed）」の見出し行に折りたたまれる。
// 選択モードでは回答のチェックボックスがこの見出し行に付き、ステップを展開・折りたたみしても位置と選択状態が保たれることを、
// 通常のリスト（1 件）と仮想リスト（105 件）で検証する。チェックボックスをクリックしても展開状態は変わらない。
for (const count of [1, 105]) {
  test(`reply checkbox stays on Processed through expansion (${count === 1 ? 'ordinary' : 'virtual'} list) @smoke`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await setup(page, String(info.project.use.baseURL), count, true);
    const userRow = page.locator('[data-web-shell-message-row]').filter({
      has: page.getByText(`Question ${count}`, { exact: true }),
    });
    const answerRow = page.locator('[data-web-shell-message-row]').filter({
      has: page.getByText(`Answer ${count}`, { exact: true }),
    });
    await startDeletion(
      page,
      userRow.getByRole('button', {
        name: 'More message actions',
        exact: true,
      }),
    );
    const header = page.getByRole('button', {
      name: /^(Expand|Collapse) steps$/,
      exact: true,
    });
    const headerRow = page
      .locator('[data-web-shell-message-row]')
      .filter({ has: header });
    const replyCheck = headerRow.getByRole('checkbox');
    const selected = page.getByRole('checkbox', {
      name: 'Select message group',
      checked: true,
    });
    for (const expanded of [false, true, false]) {
      await expect(header).toHaveAttribute('aria-expanded', String(expanded));
      await expect(replyCheck).toBeChecked();
      await expect(selected).toHaveCount(2);
      await expect(answerRow.getByRole('checkbox')).toHaveCount(0);
      // Read both positions in one frame while the virtual list may scroll.
      // 日本語訳: 仮想リストがスクロールしうるので、両方の位置を 1 フレーム内で（1 回の evaluate で）読み取る。
      const { horizontalGap, verticalOffset } = await headerRow.evaluate(
        (row) => {
          const label = row
            .querySelector('[class*="processedLabel"]')!
            .getBoundingClientRect();
          const checkbox = row
            .querySelector('[role="checkbox"]')!
            .getBoundingClientRect();
          return {
            horizontalGap: label.left - checkbox.right,
            verticalOffset: Math.abs(
              (checkbox.top + checkbox.bottom - label.top - label.bottom) / 2,
            ),
          };
        },
      );
      expect(horizontalGap).toBeGreaterThan(0);
      expect(verticalOffset).toBeLessThanOrEqual(3);
      await replyCheck.click();
      await expect(userRow.getByRole('checkbox')).not.toBeChecked();
      await expect(header).toHaveAttribute('aria-expanded', String(expanded));
      await replyCheck.click();
      await expect(userRow.getByRole('checkbox')).toBeChecked();
      await expect(header).toHaveAttribute('aria-expanded', String(expanded));
      await header.click();
    }
  });
}

// 【補足】メッセージ操作メニューの操作性を検証する:
// 1. ホバーで Copy とメニューボタンが出る。Copy は clipboard.writeText を差し替えて書き込まれたテキストを確認
// 2. ホバーでメニューが開いてもコンポーザーのフォーカスは奪わない（下書き入力中の邪魔をしない）
// 3. ボタンとメニューの間の隙間をポインターが通過してもメニューは閉じない。メニュー項目上でハイライト・フォーカスされる
// 4. 外へ出ると 120ms 後に閉じる。クリックで開いたメニューはホバーが外れても閉じず、Escape で閉じる
// 5. Enter で開くと先頭項目にフォーカスし、↓ と Enter で「Edit message」を実行できる
// page.clock は Playwright の時計の差し替え機能で、install → pauseAt → runFor でタイマーの経過時間を正確に制御する。
test('message actions use a hoverable menu that also supports click and keyboard @smoke', async ({
  page,
}, info) => {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await setup(page, String(info.project.use.baseURL), 1);
  const row = page.locator('[data-web-shell-message-row]').filter({
    has: page.getByText('Question 1', { exact: true }),
  });
  await row.hover();
  await expect(row.getByRole('button')).toHaveCount(2);
  await expect(
    row.getByRole('button', { name: 'Copy', exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async (text: string) => {
        document.documentElement.dataset['copiedMessage'] = text;
      },
    });
  });
  await row.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute(
    'data-copied-message',
    'Question 1',
  );
  const composer = page.locator('[data-web-shell-composer-editor] .cm-content');
  await composer.fill('Unsent draft');
  const trigger = row.getByRole('button', {
    name: 'More message actions',
    exact: true,
  });
  const menu = page.getByRole('menu');
  await expect(menu).toHaveCount(0);
  await trigger.hover();
  await expect(menu).toBeVisible();
  await expect(composer).toBeFocused();
  await expect(menu.getByRole('menuitem')).toHaveText([
    'View tool calls',
    'Edit message',
    'Delete messages',
  ]);
  await menu.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations().map((animation) => animation.finished),
    );
  });
  await page.clock.pauseAt(new Date('2026-01-01T01:00:00Z'));
  const triggerBox = await trigger.boundingBox();
  const menuBox = await menu.boundingBox();
  expect(triggerBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  const gapY =
    menuBox!.y >= triggerBox!.y + triggerBox!.height
      ? (triggerBox!.y + triggerBox!.height + menuBox!.y) / 2
      : (menuBox!.y + menuBox!.height + triggerBox!.y) / 2;
  await page.mouse.move(triggerBox!.x + triggerBox!.width / 2, gapY);
  await page.clock.runFor(60);
  await expect(menu).toBeVisible();
  const hoveredItem = menu.getByRole('menuitem', {
    name: 'Edit message',
    exact: true,
  });
  // Cross into the menu with raw pointer moves. `hoveredItem.hover()` spends
  // its actionability budget (visible, stable for two frames, receives
  // events) while the pointer is still parked in the gap, so on a busy pool
  // host the menu's 120 ms close delay expires before the pointer arrives.
  // 日本語訳: 生のポインター移動でメニューへ入る。`hoveredItem.hover()` は、ポインターがまだ隙間に止まっている間に
  // 操作可能性チェック（表示されている・2 フレーム安定している・イベントを受け取れる）の時間を使ってしまうため、
  // 負荷の高い CI ホストでは、ポインターが届く前にメニューの 120ms の閉じる遅延が切れてしまう。
  const hoveredItemBox = (await hoveredItem.boundingBox())!;
  await page.mouse.move(
    hoveredItemBox.x + hoveredItemBox.width / 2,
    hoveredItemBox.y + hoveredItemBox.height / 2,
    { steps: 5 },
  );
  await page.clock.runFor(180);
  await expect(menu).toBeVisible();
  await expect(hoveredItem).toBeFocused();
  await expect(hoveredItem).toHaveAttribute('data-highlighted', '');
  await page.screenshot({
    path: info.outputPath('actions-hover-mock-daemon.png'),
    fullPage: true,
  });
  await page.locator('[data-web-shell-composer-editor]').hover();
  await page.clock.runFor(121);
  await expect(menu).toHaveCount(0);
  await page.clock.resume();
  await composer.focus();
  await trigger.hover();
  await expect(menu).toHaveAttribute('data-state', 'open');
  await expect(composer).toBeFocused();
  await page.locator('[data-web-shell-composer-editor]').hover();
  await expect(menu).toHaveCount(0);
  await expect(composer).toBeFocused();
  await trigger.click();
  await expect(menu).toHaveAttribute('data-state', 'open');
  await page.waitForTimeout(250);
  await expect(menu).toHaveAttribute('data-state', 'open');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await trigger.focus();
  await trigger.press('Enter');
  await expect(menu).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: 'View tool calls', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(
    page.getByRole('menuitem', { name: 'Edit message', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    row.getByRole('textbox', { name: 'Edit message' }),
  ).toBeVisible();
  await expect(
    row.getByRole('textbox', { name: 'Edit message' }),
  ).toBeFocused();
});

// 【補足】タッチ端末（ホバー不可）でも、メニューボタンのタップでメニューを開き、「Delete messages」のタップで選択モードに入れることを検証する。
// browser.newContext() でタッチ用コンテキストを作り、finally で必ず閉じる。
test('touch users can tap the message action menu and delete entry @smoke', async ({
  browser,
}, info) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 850 },
    hasTouch: true,
    isMobile: true,
    baseURL: String(info.project.use.baseURL),
  });
  const page = await context.newPage();
  try {
    await setup(page, String(info.project.use.baseURL), 1);
    await page
      .getByRole('button', { name: 'More message actions', exact: true })
      .tap();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.screenshot({
      path: info.outputPath('actions-touch-mock-daemon.png'),
      fullPage: true,
    });
    await page
      .getByRole('menuitem', { name: 'Delete messages', exact: true })
      .tap();
    await expect(
      page.getByRole('checkbox', { name: 'Select message group' }),
    ).toHaveCount(2);
  } finally {
    await context.close();
  }
});

// 【補足】中国語（zh-CN）表示でも履歴競合時の説明がローカライズされ、選択が破棄されることを検証する。
// ボタン名も中国語（更多操作=その他の操作、删除消息=メッセージ削除、删除所选=選択を削除、确认删除=削除を確定）。
test('a Chinese snapshot conflict clears selection with a localized explanation @smoke', async ({
  page,
}, info) => {
  const { setFail, deletions } = await setup(
    page,
    String(info.project.use.baseURL),
    1,
    false,
    'zh-CN',
  );
  setFail(true);
  await page
    .locator('[data-web-shell-message-row]')
    .getByRole('button', { name: '更多操作', exact: true })
    .hover();
  await page.getByRole('menuitem', { name: '删除消息', exact: true }).click();
  await page.getByRole('button', { name: '删除所选', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(
    page.locator('[data-web-shell-message-deletion] [role=alert]'),
  ).toHaveText('会话历史已变化，请重新选择要删除的消息。');
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  expect(deletions).toHaveLength(1);
});

// 【補足】ローカルコマンド（/tools）の後にライブでプロンプトが 2 つ追加された状態で最後のグループを削除しても、
// 選ばれていない /tools の行が元の位置（Question 2 より前）に残り、行のキー（data-message-row-key）も変わらない
// ＝ React が別要素として作り直していないことを検証する。groups と scenario.events にも追加分を反映している。
test('unselected local commands retain position and identity across deletion reload @smoke', async ({
  page,
}, info) => {
  const { daemon, scenario, groups } = await setup(
    page,
    String(info.project.use.baseURL),
    1,
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('/tools');
  await editor.press('Escape');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const command = page
    .locator('[data-web-shell-message-row]')
    .filter({ has: page.getByText('/tools', { exact: true }) });
  await expect(command).toBeVisible();
  const key = await command
    .locator('xpath=ancestor-or-self::*[@data-message-row-key][1]')
    .getAttribute('data-message-row-key');
  for (const index of [1, 2]) {
    groups.push({
      id: `u${index}`,
      promptId: `p${index}`,
      recordIds: [`u${index}`, `a${index}`],
    });
    const events = [
      stamp(
        userTextEvent(`Question ${index + 1}`, { id: index * 5 + 1 }),
        `p${index}`,
        `u${index}`,
      ),
      stamp(
        assistantTextEvent(`Answer ${index + 1}`, { id: index * 5 + 4 }),
        `p${index}`,
        `a${index}`,
      ),
      turnCompleteEvent(`p${index}`, { id: index * 5 + 5 }),
    ];
    scenario.events.push(...events);
    for (const event of events) await daemon.sendEvent(event);
  }
  await expect(page.getByText('Answer 3', { exact: true })).toBeVisible();
  const third = page
    .locator('[data-web-shell-message-row]')
    .filter({ has: page.getByText('Question 3', { exact: true }) });
  await startDeletion(
    page,
    third.getByRole('button', { name: 'More message actions', exact: true }),
  );
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(page.getByText('Question 3', { exact: true })).toHaveCount(0);
  await expect(command).toBeVisible();
  const rows = await page
    .locator('[data-web-shell-message-row]')
    .allTextContents();
  expect(rows.findIndex((text) => text.includes('/tools'))).toBeLessThan(
    rows.findIndex((text) => text.includes('Question 2')),
  );
  expect(
    await command
      .locator('xpath=ancestor-or-self::*[@data-message-row-key][1]')
      .getAttribute('data-message-row-key'),
  ).toBe(key);
});

// 【補足】削除自体は成功したが、その後の履歴の再読み込み（load / resume / transcript）が 503 で失敗した場合:
// - 削除したメッセージは消え、残りは表示されたまま、「Messages were deleted」の注意を出す
// - 選ばれていないローカルコマンドのエコーと結果は残る
// その後、他クライアントの削除通知で回復処理が走っても、それらが残り続けることを検証する。
test('unselected local echo and result survive failed reload and later peer recovery @smoke', async ({
  page,
}, info) => {
  const { daemon, scenario } = await setup(
    page,
    String(info.project.use.baseURL),
    2,
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('/tools');
  await editor.press('Escape');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'More message actions', exact: true }),
  ).toHaveCount(4);
  const result = (
    await page.locator('[data-web-shell-message-row]').allTextContents()
  ).at(-1)!;
  let failReload = false;
  await page.route(
    /\/session\/[^/]+\/(load|resume|transcript)(?:\?|$)/,
    async (route) => {
      if (failReload)
        await route.fulfill({
          status: 503,
          json: { error: 'Reload unavailable' },
        });
      else await route.fallback();
    },
  );
  await page.route('**/session/*/messages/delete', async (route) => {
    failReload = true;
    await route.fallback();
  });
  await startDeletion(
    page,
    page
      .getByRole('button', { name: 'More message actions', exact: true })
      .first(),
  );
  await page
    .getByRole('button', { name: 'Delete selected', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete permanently', exact: true })
    .click();
  await expect(
    page.locator('[data-web-shell-message-deletion] [role=alert]'),
  ).toBeVisible();
  await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Question 2', { exact: true })).toBeVisible();
  await expect(
    page.locator('[data-web-shell-message-deletion] [role=alert]'),
  ).toContainText('Messages were deleted');
  await page.screenshot({
    path: info.outputPath('deleted-reload-failed-mock-daemon.png'),
    fullPage: true,
  });
  await expect(page.getByText('/tools', { exact: true })).toBeVisible();
  expect(
    await page.locator('[data-web-shell-message-row]').allTextContents(),
  ).toContain(result);
  failReload = false;
  await daemon.sendEvent({
    v: 1,
    type: 'session_messages_deleted',
    originatorClientId: 'peer',
    data: {
      sessionId: scenario.sessionId,
      deletedGroupIds: ['u0'],
      deletedPromptIds: ['p0'],
    },
  });
  await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
  await expect(page.getByText('/tools', { exact: true })).toBeVisible();
  expect(
    await page.locator('[data-web-shell-message-row]').allTextContents(),
  ).toContain(result);
});

// 【補足】他クライアントの削除通知を受けたが、履歴の再読み込みが使えない（503）場合でも、削除されたメッセージだけを消して
// 残りの行は表示し続け、再読み込みを試みる（load / resume へのリクエストが発生する）ことを検証する。
test('peer deletion preserves surviving rows if history reload is unavailable @smoke', async ({
  page,
}, info) => {
  const { daemon, scenario } = await setup(
    page,
    String(info.project.use.baseURL),
    2,
  );
  await page.route(
    /\/session\/[^/]+\/(load|resume|transcript)(?:\?|$)/,
    (route) =>
      route.fulfill({ status: 503, json: { error: 'Reload unavailable' } }),
  );
  await daemon.sendEvent({
    v: 1,
    type: 'session_messages_deleted',
    originatorClientId: 'peer',
    data: {
      sessionId: scenario.sessionId,
      deletedGroupIds: ['u0'],
      deletedPromptIds: ['p0'],
    },
  });
  await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Question 2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      daemon.requests.some((request) => /\/(load|resume)$/.test(request.path)),
    )
    .toBe(true);
  await expect(page.getByText('Question 2', { exact: true })).toBeVisible();
});
