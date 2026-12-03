import { expect, test, type Page } from '@playwright/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell のサイドバーに表示される「ゴール（goal）マーカー」の
// Playwright E2E テスト。ゴールとは、セッションに設定された「達成するまでループを続ける目標」
// （/goal コマンド等で設定）で、セッション一覧（カタログ）の各行に状態別の色付きアイコンが出る。
// - 本物の qwen デーモンは起動せず、./utils/mockDaemon.ts の installMockDaemon() が
//   page.route() でデーモン API を横取りし、シナリオ（固定データ）から応答を返す。
// - 検証内容: 状態ごとの色・aria-label、クリックでセッションを開くこと、
//   ライブ状態ポーリング経由でマーカーが再描画/消去されること。
// - 実行設定は packages/web-shell/playwright.config.ts（Vite 開発サーバーを起動して叩く）。
// - テスト名の `@smoke` タグは CI のスモーク実行（grep /@smoke/）の対象にする印。

const WORKSPACE_CWD = '/tmp/qwen-web-shell-e2e';

// 【補足】モックデーモンが返すセッション一覧の 1 行（DaemonSessionSummary 相当）を作るヘルパー。
// goal を渡したときだけ `goal` プロパティを付ける。`...(cond ? {goal} : {})` は
// 条件付きでプロパティを追加する TypeScript/JS の定番の書き方（undefined のキーすら作らない）。
function session(
  sessionId: string,
  displayName: string,
  goal?: { status: string; objective: string; updatedAt: string },
) {
  return {
    sessionId,
    workspaceCwd: WORKSPACE_CWD,
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: '2026-11-17T00:00:00.000Z',
    displayName,
    clientCount: 0,
    hasActivePrompt: false,
    ...(goal ? { goal } : {}),
  };
}

// 【補足】テスト用セッション 4 件: active（実行中）/ paused（一時停止）/ complete（完了）/ ゴールなし。
// マーカーが出るのは active と paused の 2 件だけ、というのが以下のテストの前提になる。
// 'web-shell-e2e-session' はモックの既定セッション ID で、ライブ更新テストで書き換える対象。
const goalSessions = [
  session('web-shell-e2e-session', 'E2E Harness Session', {
    status: 'active',
    objective: 'keep the loop running',
    updatedAt: '2026-11-17T00:00:00.000Z',
  }),
  session('paused-goal-session', 'Paused Goal Session', {
    status: 'paused',
    objective: 'wait for the user',
    updatedAt: '2026-11-17T00:00:00.000Z',
  }),
  session('complete-goal-session', 'Complete Goal Session', {
    status: 'complete',
    objective: 'already done',
    updatedAt: '2026-11-17T00:00:00.000Z',
  }),
  session('plain-session', 'Plain Session'),
];

// 【補足】モックデーモンを仕込んでからページを開き、サイドバーにセッション行が描画されるまで待つ。
// 1. installMockDaemon() は page.goto() より前に呼ぶ必要がある（ルート横取りの登録のため）。
// 2. URL の language=en-US で表示言語を英語に固定し、aria-label の文字列比較を安定させる。
// 3. ワークスペース見出しボタンが折りたたまれていれば展開する。
// 4. 'Paused Goal Session' の行が見えたら準備完了。scenario を返し、テスト側で書き換えられるようにする。
// 引数 scenario の既定値は「呼び出しごとに評価される」点が Java の引数と違う（毎回新しいシナリオ）。
async function openSidebar(
  page: Page,
  baseURL: string,
  scenario = createWebShellDaemonScenario({ sessions: goalSessions }),
) {
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/?language=en-US&instanceId=host&instanceType=dsw');
  // Expand the workspace section if it is collapsed.
  // ワークスペースのセクションが折りたたまれていれば展開する。
  const workspaceButton = page
    .locator('button')
    .filter({ hasText: 'qwen-web-shell-e2e' })
    .first();
  await workspaceButton.waitFor({ timeout: 30000 });
  if ((await workspaceButton.getAttribute('aria-expanded')) !== 'true') {
    await workspaceButton.click();
  }
  await page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: 'Paused Goal Session' })
    .waitFor({ timeout: 30000 });
  return scenario;
}

// 【補足】セッション名でサイドバーの行を特定するロケーター。CSS Modules はクラス名に
// ハッシュが付くため、`[class*="sessionRow"]`（部分一致）で拾っている。
const row = (page: Page, name: string) =>
  page.locator('[class*="sessionRow"]').filter({ hasText: name });

// Both transition cases need this exact wiring. workspace_session_live_state
// is the switch: without it the client never refetches the catalog and both
// cases stop exercising the notification path. The repaint case then fails as
// a bare locator timeout with nothing naming the missing capability; the
// clearing case may still pass, because a slower catalog refresh can drop the
// marker inside its timeout. The interval only sets the cadence —
// resolveSessionLiveStatePollInterval rejects anything below 1_000 and falls
// back to 5_000, so the 250 this block used to advertise was silently ignored.
// File-local on purpose: the other specs inline different feature subsets.
//
// 日本語
// 下の 2 つの状態遷移テストは、この設定がそのまま必要。スイッチになるのは
// workspace_session_live_state 機能フラグで、これが無いとクライアントはカタログ
// （セッション一覧）を再取得せず、両テストとも「通知経路」を検証しなくなる。
// その場合、再描画テストは何の機能が欠けているかを示さない単なるロケーターのタイムアウトで落ち、
// 消去テストは（より遅いカタログ更新がタイムアウト内にマーカーを消すことがあるため）通ってしまう場合がある。
// 間隔（interval）は更新の頻度を決めるだけ。resolveSessionLiveStatePollInterval は
// 1_000 未満を拒否して 5_000 にフォールバックするので、以前ここで指定していた 250 は黙って無視されていた。
// このファイル専用なのは意図的: 他の spec はそれぞれ別の機能サブセットを直接書いている。
// 【補足】capabilities はデーモンが「自分は何に対応しているか」をクライアントへ広告する情報。
// Web Shell はこの features 配列を見て機能の ON/OFF を決める。
const liveGoalScenario = () =>
  createWebShellDaemonScenario({
    sessions: goalSessions,
    capabilities: {
      sessionLiveStatePollIntervalMs: 1_000,
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'session_btw_stream',
        'workspace_settings',
        'workspace_voice',
        'workspace_session_live_state',
      ],
    },
  });

// The child's journal hook persists the projection and bumps the catalog
// clock — the effect of the goal-changed notification. Mutate the scenario the
// mock routes read by reference; no manual refresh follows.
//
// 日本語
// 子プロセス（セッションを実行するエージェント）のジャーナルフックが投影（projection）を永続化し、
// カタログの時計（バージョン）を進める — これが goal-changed 通知の効果。ここでは、モックのルートが
// 参照で読んでいるシナリオオブジェクトを直接書き換える。手動の再読み込みは行わない。
// 【補足】手順: (1) 対象セッションの goal を差し替える（undefined ならゴール消去）、
// (2) sessionCatalogVersion.revision を +1 する。クライアントはライブ状態ポーリングで
// revision の変化を検知し、カタログを再取得して描画し直す。revision を上げ忘れると再取得されない。
// `!`（非 null アサーション）は「find の結果は必ず存在する」とコンパイラに伝える TS の構文。
function applyHarnessGoal(
  scenario: ReturnType<typeof createWebShellDaemonScenario>,
  goal: DaemonSessionSummary['goal'],
) {
  const target = scenario.sessions.find(
    (item) => item.sessionId === 'web-shell-e2e-session',
  )!;
  target.goal = goal;
  scenario.sessionCatalogVersion = {
    ...scenario.sessionCatalogVersion,
    revision: scenario.sessionCatalogVersion.revision + 1,
  };
}

test('sidebar shows lifecycle-tinted goal markers from the catalog @smoke', async ({
  page,
  baseURL,
}) => {
  await openSidebar(page, baseURL!);

  // Pin the fixture rows and the marker count so a missing row or marker
  // cannot make the colour lookups below vacuously pass.
  // フィクスチャの行数とマーカー数を先に固定確認する。行やマーカーが欠けていると、
  // 下の色比較が「何も比べずに通る（vacuous pass）」ことになるのを防ぐため。
  for (const name of [
    'E2E Harness Session',
    'Paused Goal Session',
    'Complete Goal Session',
    'Plain Session',
  ]) {
    await expect(row(page, name)).toHaveCount(1);
  }
  await expect(page.getByTestId('session-goal-marker')).toHaveCount(2);

  // 【補足】ゴール状態 → アイコンの data-status 対応: active → running、paused → attention。
  const activeMarker = row(page, 'E2E Harness Session').getByTestId(
    'session-goal-marker',
  );
  await expect(activeMarker.locator('svg')).toHaveAttribute(
    'data-status',
    'running',
  );
  const pausedMarker = row(page, 'Paused Goal Session').getByTestId(
    'session-goal-marker',
  );
  await expect(pausedMarker.locator('svg')).toHaveAttribute(
    'data-status',
    'attention',
  );

  // The tones are actually painted and distinct from each other and from
  // the untinted session title.
  // 色（tone）が実際に描画されていて、互いに異なり、色付けされないセッションタイトルとも異なること。
  // 【補足】page.evaluate() のコールバックはブラウザ内で実行される（Node 側の変数は使えない）。
  // getComputedStyle で CSS 適用後の実際の色を取り出し、Node 側に配列で返して比較する。
  const [activeColor, pausedColor, titleColor] = await page.evaluate(() => {
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    );
    const color = (rowText: string, sel: string) => {
      const r = rows.find((el) => el.textContent?.includes(rowText));
      const el = r?.querySelector<HTMLElement>(sel);
      return el ? getComputedStyle(el).color : null;
    };
    return [
      color('E2E Harness Session', '[data-testid="session-goal-marker"] svg'),
      color('Paused Goal Session', '[data-testid="session-goal-marker"] svg'),
      color('Plain Session', '[data-web-shell-session-title]'),
    ];
  });
  expect(activeColor).not.toBeNull();
  expect(pausedColor).not.toBeNull();
  expect(titleColor).not.toBeNull();
  expect(activeColor).not.toBe(pausedColor);
  expect(activeColor).not.toBe(titleColor);
  expect(pausedColor).not.toBe(titleColor);

  // Completed goals and goal-less sessions render no marker.
  // 完了したゴールとゴールなしのセッションにはマーカーを出さない。
  await expect(
    row(page, 'Complete Goal Session').getByTestId('session-goal-marker'),
  ).toHaveCount(0);
  await expect(
    row(page, 'Plain Session').getByTestId('session-goal-marker'),
  ).toHaveCount(0);

  // The marker carries the localized status and objective.
  // マーカーはローカライズされた状態名と目標（objective）を aria-label に持つ（スクリーンリーダー向け）。
  await expect(pausedMarker).toHaveAttribute(
    'aria-label',
    'Goal: Paused — wait for the user',
  );
});

test('clicking a goal marker opens its session @smoke', async ({
  page,
  baseURL,
}) => {
  await openSidebar(page, baseURL!);

  // 【補足】マーカーは行内のボタンの一部だが、クリックしても行の選択と同じく
  // そのセッションへ遷移する（URL が /session/<id> に変わる）ことを確認する。
  await row(page, 'Paused Goal Session')
    .getByTestId('session-goal-marker')
    .click();

  await page.waitForURL('**/session/paused-goal-session**', {
    timeout: 30000,
  });
});

test('a goal-changed catalog bump repaints the marker without a reload @smoke', async ({
  page,
  baseURL,
}) => {
  // Live-state polling drives the catalog clock: a goal transition writes
  // the sidecar in the child and bumps the catalog version, and the
  // polling client must refetch and repaint the marker on its own.
  // ライブ状態ポーリングがカタログの時計を動かす: ゴールの状態遷移は子プロセス側でサイドカー
  // ファイルを書き込みカタログのバージョンを上げる。ポーリング中のクライアントは自力で
  // 再取得し、マーカーを描き直さなければならない。
  // 【補足】ここでは active → paused に変え、data-status が running → attention に変わるのを待つ。
  const scenario = liveGoalScenario();
  await openSidebar(page, baseURL!, scenario);

  const activeMarker = row(page, 'E2E Harness Session').getByTestId(
    'session-goal-marker',
  );
  await expect(activeMarker.locator('svg')).toHaveAttribute(
    'data-status',
    'running',
    { timeout: 30000 },
  );

  applyHarnessGoal(scenario, {
    status: 'paused',
    objective: 'keep the loop running',
    updatedAt: '2026-11-17T00:01:00.000Z',
  });

  await expect(activeMarker.locator('svg')).toHaveAttribute(
    'data-status',
    'attention',
    { timeout: 30000 },
  );
  await expect(activeMarker).toHaveAttribute(
    'aria-label',
    'Goal: Paused — keep the loop running',
  );
});

test('a goal-changed catalog bump removes the marker when the goal is cleared @smoke', async ({
  page,
  baseURL,
}) => {
  // Clearing is the transition a maintainer most wants witnessed: the child
  // deletes the sidecar and bumps the clock, and the polling client must drop
  // the marker on its own. Driven like the repaint case above — by-reference
  // mutation plus a revision bump — because a reload would assert the load
  // path instead of the notification path this covers.
  // ゴールの消去はメンテナーが最も確認したい遷移: 子プロセスがサイドカーを削除して時計を進め、
  // ポーリング中のクライアントが自力でマーカーを外す必要がある。上の再描画テストと同じく
  // 「参照経由の書き換え + revision の繰り上げ」で駆動する。リロードすると、このテストが
  // 対象とする通知経路ではなく初回読み込み経路を検証してしまうため。
  const scenario = liveGoalScenario();
  await openSidebar(page, baseURL!, scenario);

  const activeMarker = row(page, 'E2E Harness Session').getByTestId(
    'session-goal-marker',
  );
  await expect(activeMarker.locator('svg')).toHaveAttribute(
    'data-status',
    'running',
    { timeout: 30000 },
  );
  await expect(page.getByTestId('session-goal-marker')).toHaveCount(2);

  applyHarnessGoal(scenario, undefined);

  await expect(activeMarker).toHaveCount(0, { timeout: 30000 });
  // activeMarker is a descendant of an ancestor-filtered row locator, so a
  // count of 0 is also satisfied when the row itself unmounts. Pin the
  // survivors: the session must stay listed, and the other goal-bearing row
  // must keep its marker (2 before the clear, 1 after).
  // activeMarker は祖先（行）で絞り込んだロケーターの子孫なので、件数 0 は行そのものが
  // アンマウントされた場合にも満たされてしまう。そこで残るべきものを固定確認する: セッションは
  // 一覧に残り、もう一方のゴール付きの行はマーカーを保つこと（消去前 2 件、消去後 1 件）。
  await expect(row(page, 'E2E Harness Session')).toHaveCount(1);
  await expect(page.getByTestId('session-goal-marker')).toHaveCount(1);
});
