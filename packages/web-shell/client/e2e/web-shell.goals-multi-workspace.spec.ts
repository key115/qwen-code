import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「Goals」ページ（全 Goal の一覧画面）が複数ワークスペースにまたがって動くことの E2E テスト。
// デーモンは 1 つでも複数のワークスペース（プロジェクトディレクトリ）を持てる。Goals ページは
// - プライマリ（主）ワークスペースの Goal を GET /goals で、
// - それ以外は GET /workspaces/:id/goals（ワークスペース修飾ルート）で取得し、1 つの一覧に集約する。
// 検証項目: 集約と新しい順の並び・ワークスペースバッジ、カードから所有セッションへの遷移（正しい cwd で load）、
// 状態色（tone）と予算バーの描画、作成先ワークスペースの選択、一時停止要求の宛先、
// 1 ワークスペースの失敗や未信頼（untrusted）ワークスペースの扱い、作成失敗後の再試行、古い選択値の補正。
// 色の検証が多いのは、CSS ルールを消しても aria 属性だけでは検出できない回帰を、実ブラウザの算出色で捕まえるため。
//
// 【補足】テスト用のワークスペース定義。trusted は「信頼済み（フォルダー信頼）」かどうか。
const PRIMARY = {
  id: 'ws-primary',
  cwd: '/e2e/primary',
  primary: true,
  trusted: true,
};
const SECONDARY = {
  id: 'ws-secondary',
  cwd: '/e2e/secondary',
  primary: false,
  trusted: true,
  displayName: 'Secondary Project',
};

// 【補足】デーモンが返す Goal スナップショットを組み立てる。setAt は作成/更新時刻で、一覧の並び順（新しい順）に使われる。
// `as const` でリテラル型に固定し、ユニオン型のフィールド（status 等）にそのまま代入できるようにしている。
function goalSnapshot(objective: string, setAt: number) {
  return {
    v: 2 as const,
    activity: 'idle' as const,
    goal: {
      goalId: `goal-${objective.replace(/\s+/g, '-')}`,
      revision: 1,
      objective,
      status: 'active' as const,
      evidenceCursor: { recordId: null },
      turnCount: 0,
      activeTimeMs: 0,
      createdAt: setAt,
      updatedAt: setAt,
    },
  };
}

// 【補足】createWebShellDaemonScenario の第 1 引数の型を取り出した別名（Parameters<> はユーティリティ型）。
type ScenarioOverrides = Parameters<typeof createWebShellDaemonScenario>[0];

// 【補足】モックデーモンを入れてトップを開き、サイドの「Goals」ボタンで Goals ページを表示する。instanceType=dsw 等はホスト埋め込み時のクエリ。
async function openGoals(
  page: Page,
  baseURL: string,
  overrides: ScenarioOverrides,
) {
  const daemon = await installMockDaemon(
    page,
    createWebShellDaemonScenario(overrides),
    { baseURL },
  );
  await page.goto('/?language=en-US&instanceId=host&instanceType=dsw');
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await expect(page.getByTestId('goals-page')).toBeVisible();
  return daemon;
}

// 【補足】プライマリ（primary goal）とセカンダリ（secondary goal、セッション sess-secondary）に 1 件ずつ Goal があるシナリオ。
const multiWorkspaceOverrides: ScenarioOverrides = {
  capabilities: { workspaces: [PRIMARY, SECONDARY] },
  goalSnapshot: goalSnapshot('primary goal', 1_000),
  goalsByWorkspace: {
    'ws-secondary': {
      sessionId: 'sess-secondary',
      displayName: 'secondary session',
      snapshot: goalSnapshot('secondary goal', 2_000),
    },
  },
};

// 【補足】両ワークスペースの Goal が一覧に出て、各カードにワークスペース名のバッジが付き、両方の取得 API が呼ばれることを検証する。
test('aggregates goals from every workspace and badges each card @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await openGoals(page, baseURL!, multiWorkspaceOverrides);

  await expect(page.getByText('primary goal')).toBeVisible();
  await expect(page.getByText('secondary goal')).toBeVisible();
  const badges = page.getByTestId('goal-workspace');
  await expect(badges).toHaveCount(2);
  // Newest first: the secondary goal (setAt 2000) sorts before the primary.
  // 新しい順: セカンダリの Goal（setAt 2000）がプライマリより前に並ぶ。
  await expect(badges.nth(0)).toContainText('Secondary Project');
  await expect(badges.nth(1)).toContainText('primary');

  const paths = daemon.requests.map((r) => `${r.method} ${r.path}`);
  expect(paths).toContain('GET /goals');
  expect(paths).toContain('GET /workspaces/ws-secondary/goals');
});

// 【補足】カードのヘッダー操作から、その Goal を所有するセッションの画面へ遷移し、
// セカンダリの cwd でセッションを読み込むこと、遷移先のステータスストリップの色がカードと一致することを検証する。
test('opening a goal from the card header loads its session @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await openGoals(page, baseURL!, multiWorkspaceOverrides);

  const secondaryCard = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'secondary goal' });
  const pillColor = await secondaryCard
    .getByTestId('goal-status')
    .evaluate((el) => getComputedStyle(el).color);
  // Untinted anchor: the plain --foreground the strip status falls back to
  // when its [data-status] rule is gone. Without it, deleting BOTH the pill
  // and strip rules would keep the equality assertion green.
  // 色の付いていない基準色: ストリップの状態表示が [data-status] ルールを失った時に戻る素の --foreground。
  // これが無いと、ピルとストリップの両方のルールを消した場合でも「両者の色が等しい」という検証が通ってしまう。
  const untintedFg = await secondaryCard
    .locator('[class*="cardTitle"]')
    .evaluate((el) => getComputedStyle(el).color);
  // The header action's colour cue must be painted: it reads the interactive
  // blue, distinct from the grey control icons beside it.
  // ヘッダー操作の色の手がかりは実際に描画されていなければならない: 隣の灰色の操作アイコンとは異なる、操作可能を示す青で表示される。
  const [headerColor, editColor] = await secondaryCard.evaluate((card) => {
    const header = card.querySelector(
      '[data-testid="goal-open-session"]',
    ) as HTMLElement;
    const edit = card.querySelector(
      'button[aria-label="Edit goal"]',
    ) as HTMLElement;
    return [getComputedStyle(header).color, getComputedStyle(edit).color];
  });
  expect(headerColor).not.toBe(editColor);
  expect(headerColor).not.toBe(untintedFg);
  await secondaryCard.getByTestId('goal-open-session').click();

  // The transcript IS the goal's history: the header action must land on the
  // owning session's route and leave the Goals page.
  // 会話記録（transcript）こそが Goal の履歴: ヘッダー操作は所有セッションのルートに遷移し、Goals ページを離れなければならない。
  await page.waitForURL('**/session/sess-secondary**');
  await expect(page.getByTestId('goals-page')).toHaveCount(0);

  // The session must load in the GOAL's workspace runtime, not the primary:
  // the load request carries the secondary cwd.
  // セッションはプライマリではなく Goal のワークスペースのランタイムで読み込まれなければならない: load 要求にはセカンダリの cwd が入る。
  const loadRequest = daemon.requests.find(
    (r) => r.method === 'POST' && r.path === '/session/sess-secondary/load',
  );
  expect((loadRequest?.body as { cwd?: string } | null)?.cwd).toBe(
    '/e2e/secondary',
  );

  // The strip's lifecycle tint must actually be painted and read the same
  // state as the card it came from: deleting the strip's [data-status]
  // colour rule falls back to plain foreground and goes red here.
  // ストリップのライフサイクル色は実際に描画され、遷移元のカードと同じ状態を示さなければならない:
  // ストリップの [data-status] 色ルールを消すと素の前景色に戻り、ここで失敗する。
  const strip = page.getByTestId('goal-status-strip');
  await expect(strip).toBeVisible();
  // Identify which goal the strip shows — the route alone could be satisfied
  // by an unrelated session's strip.
  // ストリップがどの Goal を表示しているかを特定する — ルート（URL）だけなら無関係なセッションのストリップでも満たせてしまう。
  await expect(strip).toContainText('secondary goal');
  const [stripStatusColor, stripActivityColor] = await strip.evaluate(
    (root) => {
      const status = root.querySelector('[data-status]') as HTMLElement;
      const activity = root.querySelector('[class*="activity"]') as HTMLElement;
      return [getComputedStyle(status).color, getComputedStyle(activity).color];
    },
  );
  expect(stripStatusColor).toBe(pillColor);
  expect(stripStatusColor).not.toBe(stripActivityColor);
  expect(stripStatusColor).not.toBe(untintedFg);

  // The strip's Goals-page jump is navigation too: it must wear the same
  // interactive blue as the card's header jump, not the grey control class
  // its edit/pause/clear siblings use. Deleting the .goalsAction rule (or
  // the class wiring) falls back to grey and goes red here.
  // ストリップの「Goals ページへ移動」も遷移操作である: 隣の編集/一時停止/クリアが使う灰色の操作クラスではなく、
  // カードのヘッダー移動と同じ操作可能の青で表示されなければならない。.goalsAction ルール
  // （またはクラスの付与）を消すと灰色に戻り、ここで失敗する。
  const [stripGoalsColor, stripEditColor] = await strip.evaluate((root) => {
    const goals = root.querySelector(
      '[data-testid="goal-open-goals"]',
    ) as HTMLElement;
    const edit = root.querySelector(
      'button[aria-label="Edit goal"]',
    ) as HTMLElement;
    return [getComputedStyle(goals).color, getComputedStyle(edit).color];
  });
  expect(stripGoalsColor).toBe(headerColor);
  expect(stripGoalsColor).not.toBe(stripEditColor);
  expect(stripGoalsColor).not.toBe(untintedFg);
});

// 【補足】一時停止（paused）した Goal が「要注意（attention）」の色調になり、ターン予算バー（3/20 ターン = 15%）が
// aria 値だけでなく実際の描画幅でも 15% になっていること、各色が期待どおり塗り分けられていることを検証する。
test('a stopped goal shows its lifecycle tone and budget progress @smoke', async ({
  page,
  baseURL,
}) => {
  const base = goalSnapshot('budgeted goal', 1_000);
  // Two workspaces → two cards, so the card-scoped reads below are exercised
  // against a real sibling, not a lone card.
  // 2 つのワークスペース → 2 枚のカード。下のカード単位の読み取りを、単独カードではなく実在する隣のカードがある状態で試す。
  await openGoals(page, baseURL!, {
    capabilities: { workspaces: [PRIMARY, SECONDARY] },
    goalSnapshot: {
      ...base,
      goal: {
        ...base.goal,
        status: 'paused' as const,
        turnCount: 3,
        turnBudget: 20,
      },
    },
    goalsByWorkspace: {
      'ws-secondary': {
        sessionId: 'sess-sibling',
        displayName: 'sibling session',
        snapshot: goalSnapshot('sibling goal', 2_000),
      },
    },
  });

  // Scope every read to the identified goal card so the sibling card can
  // never satisfy the assertions by accident.
  // すべての読み取りを特定した Goal カード内に限定し、隣のカードが偶然検証を満たすことが無いようにする。
  const card = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'budgeted goal' });
  await expect(page.locator('[role="listitem"]')).toHaveCount(2);
  await expect(card.getByTestId('goal-status')).toHaveAttribute(
    'data-status',
    'attention',
  );
  const turnsBar = card.getByTestId('goal-budget-turns');
  await expect(turnsBar).toHaveAttribute('aria-valuenow', '15');
  // Real-browser proof the fill actually renders at the ratio: aria alone
  // would stay green with an empty bar. The fill is 15% of its track.
  // 塗りが実際にその比率で描画されることの実ブラウザでの証明: aria だけだとバーが空でも通ってしまう。塗りはトラックの 15%。
  const widths = await turnsBar.evaluate((track) => {
    const fill = track.firstElementChild as HTMLElement;
    return {
      track: track.getBoundingClientRect().width,
      fill: fill.getBoundingClientRect().width,
    };
  });
  expect(widths.track).toBeGreaterThan(0);
  expect(Math.abs(widths.fill - widths.track * 0.15)).toBeLessThan(1);

  // The tint and the link cue must actually be painted: reverting the link
  // to the meta grey or deleting a [data-status] colour rule has to go red.
  // untintedFg is the card title's plain --foreground — the colour the pill
  // falls back to when its [data-status] rule is gone, so a tinted pill must
  // differ from it (an equality-only check would survive a double deletion).
  // 色付けとリンクの手がかりは実際に描画されていなければならない: リンクをメタ情報の灰色に戻したり、
  // [data-status] の色ルールを消したりしたら失敗する必要がある。untintedFg はカードタイトルの素の --foreground で、
  // ピルの [data-status] ルールが消えた時に戻る色。色付きのピルはこれと異なるはず
  // （等価性だけの検証では、両方のルールを消された場合に通ってしまう）。
  // 【補足】下の分割代入で、カード内の各要素の算出色を 1 回の evaluate でまとめて取り出す。
  const [
    fillBg,
    trackBg,
    linkColor,
    metaColor,
    pillColor,
    pillBg,
    untintedFg,
    headerColor,
  ] = await card.evaluate((cardEl) => {
    const track = cardEl.querySelector(
      '[data-testid="goal-budget-turns"]',
    ) as HTMLElement;
    const fill = track.firstElementChild as HTMLElement;
    const link = cardEl.querySelector(
      '[data-testid="goal-session-link"]',
    ) as HTMLElement;
    const meta = cardEl.querySelector(
      '[data-testid="goal-activity"]',
    ) as HTMLElement;
    const pill = cardEl.querySelector(
      '[data-testid="goal-status"]',
    ) as HTMLElement;
    const title = cardEl.querySelector('[class*="cardTitle"]') as HTMLElement;
    const header = cardEl.querySelector(
      '[data-testid="goal-open-session"]',
    ) as HTMLElement;
    return [
      getComputedStyle(fill).backgroundColor,
      getComputedStyle(track).backgroundColor,
      getComputedStyle(link).color,
      getComputedStyle(meta).color,
      getComputedStyle(pill).color,
      getComputedStyle(pill).backgroundColor,
      getComputedStyle(title).color,
      getComputedStyle(header).color,
    ];
  });
  expect(fillBg).not.toBe(trackBg);
  expect(fillBg).not.toBe('rgba(0, 0, 0, 0)');
  expect(linkColor).not.toBe(metaColor);
  // Positive witness for the link's blue: it reads the same interactive
  // token as the header action, so deleting the blue (not just recolouring
  // to something else) goes red.
  // リンクの青の肯定的な証拠: ヘッダー操作と同じ「操作可能」トークンの色を読むので、青を消すと（別の色に変えるだけでなく）失敗する。
  expect(linkColor).toBe(headerColor);
  expect(linkColor).not.toBe(untintedFg);
  // The paused fill reads the PILL's attention token; deleting the pill's
  // attention rule makes them diverge. (The strip's attention rule is pinned
  // by the paused-goal navigation case below.) The pill background must also
  // differ from the plain muted track, and the pill colour from the untinted
  // foreground anchor.
  // 一時停止中の塗りはピルの attention トークンの色を読む。ピルの attention ルールを消すと両者が食い違う
  // （ストリップの attention ルールは下の「一時停止 Goal からの遷移」ケースで固定している）。
  // ピルの背景は素の muted なトラックと異なり、ピルの文字色は色なしの前景色の基準とも異なっていなければならない。
  expect(fillBg).toBe(pillColor);
  expect(pillBg).not.toBe(trackBg);
  expect(pillColor).not.toBe(untintedFg);
});

test('a paused goal strip paints the attention tone @smoke', async ({
  page,
  baseURL,
}) => {
  // The running-tone case above never paints the strip in attention; this
  // one pins the strip's attention rule itself — deleting it falls back to
  // the plain foreground and goes red against both anchors.
  // 上の実行中トーンのケースではストリップが attention で描画されることは無い。こちらはストリップの
  // attention ルールそのものを固定する — 消すと素の前景色に戻り、両方の基準に対して失敗する。
  const base = goalSnapshot('paused strip goal', 1_000);
  await openGoals(page, baseURL!, {
    goalSnapshot: {
      ...base,
      goal: { ...base.goal, status: 'paused' as const },
    },
  });

  const card = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'paused strip goal' });
  const pillColor = await card
    .getByTestId('goal-status')
    .evaluate((el) => getComputedStyle(el).color);
  const untintedFg = await card
    .locator('[class*="cardTitle"]')
    .evaluate((el) => getComputedStyle(el).color);
  await card.getByTestId('goal-session-link').click();
  await page.waitForURL('**/session/**', { timeout: 15000 });

  const strip = page.getByTestId('goal-status-strip');
  await expect(strip).toBeVisible();
  await expect(strip).toContainText('paused strip goal');
  await expect(strip.locator('[data-status]')).toHaveAttribute(
    'data-status',
    'attention',
  );
  const stripColor = await strip
    .locator('[data-status]')
    .evaluate((el) => getComputedStyle(el).color);
  expect(stripColor).toBe(pillColor);
  expect(stripColor).not.toBe(untintedFg);
});

// 【補足】「New goal」フォームでワークスペースを選ぶと、その cwd でセッションが作られ、
// Goal がセカンダリの一覧にだけ載る（プライマリの一覧には載らない）ことを検証する。
// page.evaluate 内の fetch はブラウザから直接 API を叩いており、モックデーモンの状態を確認するために使っている。
test('the create form targets the picked workspace @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await openGoals(page, baseURL!, multiWorkspaceOverrides);

  await page.getByRole('button', { name: 'New goal' }).click();
  const picker = page.locator('select');
  await expect(picker).toBeVisible();
  await expect(picker.locator('option')).toHaveCount(2);
  await picker.selectOption('/e2e/secondary');
  await page.locator('textarea').fill('ship the secondary goal');
  await page.getByRole('button', { name: 'Set goal' }).click();

  await expect
    .poll(() =>
      daemon.requests.some(
        (r) =>
          r.method === 'POST' &&
          r.path === '/session' &&
          (r.body as { cwd?: string } | null)?.cwd === '/e2e/secondary',
      ),
    )
    .toBe(true);

  // The acceptance criterion is WHERE the goal landed, not just the
  // allocation body: the page must list it badged secondary, the secondary's
  // qualified listing must carry it, and the primary's must not.
  // 受け入れ基準は割り当て要求の body だけでなく、Goal が「どこに」入ったかである: ページ上でセカンダリの
  // バッジ付きで表示され、セカンダリの修飾付き一覧に含まれ、プライマリの一覧には含まれないこと。
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await expect(page.getByTestId('goals-page')).toBeVisible();
  const createdCard = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'ship the secondary goal' });
  await expect(createdCard).toBeVisible();
  await expect(createdCard.getByTestId('goal-workspace')).toContainText(
    'Secondary Project',
  );
  const secondaryListing = await page.evaluate(() =>
    fetch('/workspaces/ws-secondary/goals').then((r) => r.json()),
  );
  expect(
    secondaryListing.goals.map((g: { condition: string }) => g.condition),
  ).toContain('ship the secondary goal');
  const primaryListing = await page.evaluate(() =>
    fetch('/goals').then((r) => r.json()),
  );
  expect(
    primaryListing.goals.map((g: { condition: string }) => g.condition),
  ).not.toContain('ship the secondary goal');
});

// 【補足】セカンダリのカードで一時停止すると、そのセッションのルート（/session/sess-secondary/goal）に pause が送られ、セカンダリのカードだけが Paused になることを検証する。
test('pausing a secondary goal uses its own session route @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await openGoals(page, baseURL!, multiWorkspaceOverrides);

  const secondaryCard = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'secondary goal' });
  await secondaryCard.getByRole('button', { name: 'Pause goal' }).click();

  await expect
    .poll(() =>
      daemon.requests.some(
        (r) =>
          r.method === 'POST' &&
          r.path === '/session/sess-secondary/goal' &&
          (r.body as { action?: string } | null)?.action === 'pause',
      ),
    )
    .toBe(true);

  // The control must flip the SECONDARY card, not the primary's: the mock
  // resolves the target snapshot by session id like the real owner route.
  // 操作はプライマリではなくセカンダリのカードを切り替えなければならない: モックは本物の所有者ルートと同様に、セッション ID で対象スナップショットを解決する。
  await expect(
    secondaryCard.getByText('Paused', { exact: true }),
  ).toBeVisible();
  const primaryCard = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'primary goal' });
  await expect(
    primaryCard.getByText('In progress', { exact: true }),
  ).toBeVisible();
});

// 【補足】セカンダリの一覧取得が 500 エラーでも、プライマリの Goal は表示され続け、エラー内容も表示されることを検証する（部分的な失敗で全体を落とさない）。
test('one workspace failing keeps the others listed @smoke', async ({
  page,
  baseURL,
}) => {
  // Install the mock first, then the failure override: Playwright runs the
  // most recently registered matching route, so a pre-installed override
  // would be shadowed by the mock's catch-all.
  // 先にモックを入れ、その後で失敗させる上書きルートを登録する: Playwright は一致するルートのうち
  // 最後に登録されたものを実行するので、上書きを先に入れるとモックの全体ルート（catch-all）に隠されてしまう。
  await installMockDaemon(
    page,
    createWebShellDaemonScenario(multiWorkspaceOverrides),
    { baseURL: baseURL! },
  );
  await page.route('**/workspaces/ws-secondary/goals', async (route) => {
    await route.fulfill({
      status: 500,
      json: { error: 'secondary listing exploded' },
    });
  });
  await page.goto('/?language=en-US&instanceId=host&instanceType=dsw');
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await expect(page.getByTestId('goals-page')).toBeVisible();

  await expect(page.getByText('primary goal')).toBeVisible();
  await expect(page.getByText('secondary listing exploded')).toBeVisible();
});

// 【補足】未信頼のワークスペースには一切要求を送らず、一覧にも出さないが、「スキップした」ことは UI に表示することを検証する。
// 信頼していないフォルダーの内容を読まないためのセキュリティ上の境界。
test('an untrusted secondary is neither listed nor requested @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await openGoals(page, baseURL!, {
    ...multiWorkspaceOverrides,
    capabilities: {
      workspaces: [PRIMARY, { ...SECONDARY, trusted: false }],
    },
  });

  await expect(page.getByText('primary goal')).toBeVisible();
  expect(
    daemon.requests.filter((r) => r.path.includes('/workspaces/ws-secondary')),
  ).toHaveLength(0);
  // The skipped workspace is accounted for in the UI, not silently absent.
  // スキップしたワークスペースは黙って消すのではなく、UI 上でその旨を示す。
  await expect(page.getByTestId('goals-skipped')).toBeVisible();
  // The page never asks; the mock mirrors the route's trust gate. The
  // route-level rejection itself is pinned in routes/goals.test.ts and
  // workspace-qualified-rest.test.ts — this fetch only exercises the double.
  // ページ側は決して問い合わせない。モックはルートの信頼ゲートを模倣している（403 を返す）。
  // ルート単位の拒否そのものは routes/goals.test.ts と workspace-qualified-rest.test.ts で固定しており、
  // この fetch はテストダブル（モック）を試しているだけ。
  const status = await page.evaluate(() =>
    fetch('/workspaces/ws-secondary/goals').then((r) => r.status),
  );
  expect(status).toBe(403);
});

// 【補足】登録済みだが Goal が 1 件も無いワークスペースは、エラーではなく単に空として扱うことを検証する。
test('an advertised workspace with no goals lists empty, not an error @smoke', async ({
  page,
  baseURL,
}) => {
  // Registration, not goals-map membership, is the route's gate: a project
  // with no active goals is the natural empty case, not a load failure.
  // ルートのゲートは goals マップに載っているかではなく、ワークスペースが登録済みかどうか: 有効な Goal の無いプロジェクトは読み込み失敗ではなく自然な空の状態。
  await openGoals(page, baseURL!, {
    capabilities: { workspaces: [PRIMARY, SECONDARY] },
    goalSnapshot: goalSnapshot('primary goal', 1_000),
  });

  await expect(page.getByText('primary goal')).toBeVisible();
  await expect(page.getByText('Workspace mismatch')).toHaveCount(0);
  await expect(page.getByTestId('goals-skipped')).toHaveCount(0);
});

// 【補足】ワークスペースが 1 つだけなら、バッジもワークスペース選択も出さず、修飾付きルートも呼ばない従来どおりの表示になることを検証する。
test('a single workspace keeps the plain primary-only view @smoke', async ({
  page,
  baseURL,
}) => {
  // A genuine one-workspace daemon advertises exactly one entry — the
  // zero-workspace fallback is a different arm and must not stand in for it.
  // 本物の 1 ワークスペースのデーモンはちょうど 1 件を通知する — ワークスペース 0 件のフォールバックは別の分岐であり、その代用にしてはならない。
  const daemon = await openGoals(page, baseURL!, {
    capabilities: { workspaces: [PRIMARY] },
    goalSnapshot: goalSnapshot('primary goal', 1_000),
  });

  await expect(page.getByText('primary goal')).toBeVisible();
  await expect(page.getByTestId('goal-workspace')).toHaveCount(0);
  await page.getByRole('button', { name: 'New goal' }).click();
  await expect(page.locator('select')).toHaveCount(0);
  // Only the unqualified goals route — other /workspaces/<cwd>/* overview
  // requests (hooks, git) are unrelated to the Goals page.
  // 対象は修飾付きの goals ルートだけ — それ以外の /workspaces/<cwd>/* の概要要求（hooks、git）は Goals ページとは無関係。
  expect(
    daemon.requests.filter(
      (r) => r.path.startsWith('/workspaces/') && r.path.endsWith('/goals'),
    ),
  ).toHaveLength(0);
});

// 【補足】goalsByWorkspace にプライマリの ID のエントリがあっても無視され、/goals と /workspaces/ws-primary/goals の結果が食い違わないことを検証する。
test('both surfaces agree on the primary goal even if the map carries a primary key @smoke', async ({
  page,
  baseURL,
}) => {
  // The mock must keep ONE primary snapshot: a goalsByWorkspace entry keyed
  // by the primary id is ignored, so the two listings can never disagree.
  // モックはプライマリのスナップショットを 1 つだけ保持しなければならない: プライマリ ID をキーにした goalsByWorkspace のエントリは無視されるので、2 つの一覧が食い違うことはあり得ない。
  await openGoals(page, baseURL!, {
    ...multiWorkspaceOverrides,
    goalsByWorkspace: {
      ...multiWorkspaceOverrides.goalsByWorkspace,
      'ws-primary': {
        sessionId: 'sess-primary-divergent',
        displayName: 'divergent copy',
        snapshot: goalSnapshot('divergent primary copy', 9_000),
      },
    },
  });

  await expect(page.getByText('primary goal')).toBeVisible();
  await expect(page.getByText('divergent primary copy')).toHaveCount(0);
  const qualified = await page.evaluate(() =>
    fetch('/workspaces/ws-primary/goals').then((r) => r.json()),
  );
  expect(
    qualified.goals.map((g: { condition: string }) => g.condition),
  ).toEqual(['primary goal']);

  // Pausing from the primary card flips the card the user is looking at.
  // プライマリのカードから一時停止すると、ユーザーが見ているそのカードが切り替わる。
  const primaryCard = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'primary goal' });
  await primaryCard.getByRole('button', { name: 'Pause goal' }).click();
  await expect(primaryCard.getByText('Paused', { exact: true })).toBeVisible();
});

// 【補足】作成失敗後の再試行で、選び直したワークスペースに新しいセッションを作ること（失敗時に取り残された
// セカンダリのセッションを再利用しないこと）を検証する。手順:
// 1. Goal 操作の POST だけを 500 にする → セカンダリでセッション作成は成功するが Goal 作成は失敗。
// 2. ルートを戻し（unroute）、プライマリを選び直して再送 → プライマリで新しいセッションが作られる。
// 3. Goal はプライマリのバッジで表示され、セカンダリの一覧には載らない。
test('a retry after a failed creation targets the newly picked workspace @smoke', async ({
  page,
  baseURL,
}) => {
  // Fail the goal-control POST once so the first attempt strands a session
  // in the secondary workspace; switching the picker must allocate a fresh
  // session in the primary, not reuse the stranded one.
  // Goal 操作の POST を 1 回失敗させ、最初の試行でセカンダリのワークスペースにセッションを取り残させる。
  // 選択を切り替えたら、取り残されたセッションを再利用せず、プライマリに新しいセッションを割り当てなければならない。
  // 【補足】route.continue() は POST 以外の要求をそのまま（モックへ）通す。
  const daemon = await installMockDaemon(
    page,
    createWebShellDaemonScenario(multiWorkspaceOverrides),
    { baseURL: baseURL! },
  );
  await page.route('**/session/*/goal', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({
        status: 500,
        json: { error: 'injected goal failure' },
      });
    } else {
      await route.continue();
    }
  });
  await page.goto('/?language=en-US&instanceId=host&instanceType=dsw');
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await expect(page.getByTestId('goals-page')).toBeVisible();

  await page.getByRole('button', { name: 'New goal' }).click();
  await page.locator('select').selectOption('/e2e/secondary');
  await page.locator('textarea').fill('stranded retry goal');
  await page.getByRole('button', { name: 'Set goal' }).click();
  await expect(page.getByText('injected goal failure')).toBeVisible();
  // The stranding must be real: the session allocation succeeded before the
  // goal control failed, so a retry has a stranded session to (not) reuse.
  // 取り残しが実際に起きていること: Goal 操作が失敗する前にセッション割り当ては成功しているので、再試行には（再利用してはいけない）取り残されたセッションが存在する。
  expect(
    daemon.requests.some(
      (r) =>
        r.method === 'POST' &&
        r.path === '/session' &&
        (r.body as { cwd?: string } | null)?.cwd === '/e2e/secondary',
    ),
  ).toBe(true);

  await page.unroute('**/session/*/goal');
  await page.locator('select').selectOption('/e2e/primary');
  const requestsBeforeRetry = daemon.requests.length;
  await page.getByRole('button', { name: 'Set goal' }).click();

  // Scope to post-retry requests: an earlier page-load allocation must not
  // be able to satisfy this assertion.
  // 再試行後の要求だけに限定する: ページ読み込み時の以前の割り当てがこの検証を満たせないようにする。
  await expect
    .poll(() =>
      daemon.requests
        .slice(requestsBeforeRetry)
        .some(
          (r) =>
            r.method === 'POST' &&
            r.path === '/session' &&
            (r.body as { cwd?: string } | null)?.cwd === '/e2e/primary',
        ),
    )
    .toBe(true);

  // The retried goal must land in the PICKED workspace (primary), and the
  // stranded secondary session must stay goal-free — reuse would have put
  // the goal in the secondary instead.
  // 再試行した Goal は「選んだ」ワークスペース（プライマリ）に入り、取り残されたセカンダリのセッションには
  // Goal が無いままでなければならない — 再利用していたら Goal はセカンダリに入っていたはず。
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await expect(page.getByTestId('goals-page')).toBeVisible();
  const retriedCard = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'stranded retry goal' });
  await expect(retriedCard).toBeVisible();
  await expect(retriedCard.getByTestId('goal-workspace')).toContainText(
    'primary',
  );
  const secondaryListing = await page.evaluate(() =>
    fetch('/workspaces/ws-secondary/goals').then((r) => r.json()),
  );
  expect(
    secondaryListing.goals.map((g: { condition: string }) => g.condition),
  ).not.toContain('stranded retry goal');
});

// 【補足】選択肢に存在しない古いワークスペース（cwd）が選ばれていても、既定（プライマリ）に補正して作成し、拒否トーストを出さないことを検証する。
test('a stale picker selection reconciles to the default workspace @smoke', async ({
  page,
  baseURL,
}) => {
  // Simulate a stale selection: the form keeps a cwd that the capability
  // list does not carry. The dialog must reconcile BOTH the control and the
  // submit to the default (primary) instead of sending the vanished cwd to
  // the App guard — the goal lands in the primary, no refusal toast.
  // 古い選択を再現する: フォームが capability の一覧に無い cwd を保持している状態。ダイアログは消えた cwd を
  // App のガードに送るのではなく、選択コントロールと送信の「両方」を既定（プライマリ）に補正しなければならない —
  // Goal はプライマリに入り、拒否のトーストは出ない。
  // 【補足】page.evaluate で select 要素に存在しない選択肢 /e2e/gone を DOM 直接操作で足して選ばせている。
  const daemon = await openGoals(page, baseURL!, multiWorkspaceOverrides);

  await page.getByRole('button', { name: 'New goal' }).click();
  await page.evaluate(() => {
    const select = document.querySelector('select')!;
    const option = document.createElement('option');
    option.value = '/e2e/gone';
    option.textContent = 'gone';
    select.appendChild(option);
  });
  await page.locator('select').selectOption('/e2e/gone');
  await page.locator('textarea').fill('goal into the void');
  await page.getByRole('button', { name: 'Set goal' }).click();

  await expect
    .poll(() =>
      daemon.requests.some(
        (r) =>
          r.method === 'POST' &&
          r.path === '/session' &&
          (r.body as { cwd?: string } | null)?.cwd === '/e2e/primary',
      ),
    )
    .toBe(true);
  await expect(
    page.getByText('The selected workspace is unavailable or untrusted.'),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Goals', exact: true }).click();
  await expect(page.getByTestId('goals-page')).toBeVisible();
  const reconciledCard = page
    .locator('[role="listitem"]')
    .filter({ hasText: 'goal into the void' });
  await expect(reconciledCard).toBeVisible();
  await expect(reconciledCard.getByTestId('goal-workspace')).toContainText(
    'primary',
  );
});
