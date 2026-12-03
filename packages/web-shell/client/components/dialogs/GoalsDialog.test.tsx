// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// 【補足】このファイルの役割: GoalsDialog.tsx（Goals ページ本体。全セッションの Goal をカード一覧で表示し、
// 新規作成・編集・一時停止/再開・クリア・セッションを開く操作を提供する）のテスト。App.tsx のフルページ表示から描画される。
// デーモン API（useWorkspaceActions の listGoals/clearGoal/controlGoal）をモックし、主に次を検証する:
//   - 空状態・一部セッションに到達できなかった旨（droppedCount）の表示
//   - ターン/トークン/稼働時間の使用量と予算（budget）の表示、プログレスバー、アクセシブルネーム
//   - 状態ごとのボタン（一時停止/再開/クリア/編集）、ポーリング、マルチワークスペースでの集約と作成先の選択
// GoalsDialog 側の実装（ポーリング間隔や予算表示の抑制ロジック）と合わせて読むと理解しやすい。

// 【補足】act() 前提の環境であることを React に伝える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】デーモンの listGoals が返す Goal 1 件分の形をテスト用に定義したもの。snapshot.goal が v2 の Goal 状態
// （status はユニオン型で active/paused/blocked/usage_limited/complete のいずれか）。
// ? 付きのフィールドは省略可能（turnBudget 等の予算は設定されたときだけ存在する）。
interface MockGoal {
  sessionId: string;
  displayName: string | null;
  condition: string;
  iterations: number;
  setAt: number;
  lastReason?: string;
  hasActivePrompt: boolean;
  snapshot: {
    v: 2;
    activity: 'idle' | 'running' | 'verifying';
    goal: {
      goalId: string;
      revision: number;
      objective: string;
      status: 'active' | 'paused' | 'blocked' | 'usage_limited' | 'complete';
      evidenceCursor: { recordId: string | null };
      turnCount: number;
      activeTimeMs: number;
      turnBudget?: number;
      activeTimeBudgetMs?: number;
      tokensUsed?: number;
      tokenBudget?: number;
      createdAt: number;
      updatedAt: number;
      checkpointStalls?: number;
      lastCheckpointFailure?: string;
      lastReason?: string;
      limitKind?: 'evidence_catalog' | 'checkpoint_request';
    };
  };
}

// 【補足】vi.hoisted で作った値は vi.mock のファクトリ（ファイル先頭に巻き上げられる）からも参照できる。
// actions は useWorkspaceActions() が返すデーモン操作のモック群で、各テストが戻り値を差し替える。
const { actions } = vi.hoisted(() => ({
  actions: {
    listGoals: vi.fn(),
    clearGoal: vi.fn(),
    controlGoal: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => actions,
}));

// 【補足】モック適用後に読み込むため、静的 import ではなくトップレベル await の動的 import を使う。
const { GoalsDialog } = await import('./GoalsDialog');
const { I18nProvider } = await import('../../i18n');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】マイクロタスク（Promise の then）を 2 回分進め、モック API の解決と state 更新を act 内で反映させるヘルパー。
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// 【補足】要素にバブリングするクリックイベントを送る（要素が無ければ例外で即失敗させる）。
function click(el: Element | null | undefined) {
  if (!el) throw new Error('click target not found');
  act(() => {
    el.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
  });
}

// 【補足】表示テキストが完全一致するボタンを document 全体から探す（ポータル内のボタンも対象）。
function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  );
}

/** Compose a budget progressbar's accessible name the way the browser does:
 * aria-labelledby concatenates the referenced nodes' text with spaces. The
 * name must be the rendered label + figure themselves, not a duplicated
 * aria-label string.
 *
 * 日本語
 * 予算プログレスバーのアクセシブルネーム（読み上げ名）を、ブラウザと同じ方法で組み立てる:
 * aria-labelledby は参照先ノードのテキストを空白で連結する。名前は重複させた aria-label 文字列ではなく、
 * 画面に描画されたラベルと数値そのものでなければならない。 */
function barName(testid: string): string {
  const bar = document.querySelector(`[data-testid="${testid}"]`);
  if (!bar) throw new Error(`bar not found: ${testid}`);
  // The name must come from the referenced visible nodes, not a duplicated
  // aria-label — a regression back to aria-label has to red this helper.
  // 名前は参照先の可視ノードから得るべきで、重複した aria-label からではない。
  // aria-label に戻す退行（regression）が起きたら、このヘルパー自体が失敗しなければならない。
  // 【補足】参照 ID はラベル用と数値用の 2 つである前提（toHaveLength(2)）。
  expect(bar.hasAttribute('aria-label')).toBe(false);
  const ids = (bar.getAttribute('aria-labelledby') ?? '')
    .split(/\s+/)
    .filter(Boolean);
  expect(ids).toHaveLength(2);
  return ids
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
}

/** Set the condition textarea the way React's onChange expects. （条件入力のテキストエリアに、React の onChange が検知できる方法で値を設定する。プロトタイプ本来のセッター経由で書き込み input イベントを送る） */
function setTextarea(value: string) {
  const textarea = document.querySelector('textarea');
  if (!textarea) throw new Error('textarea not found');
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// 【補足】GoalsDialog を描画し、初回の listGoals 読み込みが終わるまで待つヘルパー。
// listGoals モックは優先順に (1) listGoalsImpl（完全な差し替え）、(2) listGoalsByWorkspace（ワークスペース ID ごとの応答）、
// (3) goals 引数をそのまま返す、のいずれかで設定する。clearGoal/controlGoal は成功応答を既定とする。
// workspaces / lockedWorkspace / defaultWorkspaceCwd は指定されたときだけ props に渡す（条件付きスプレッド）。
async function mount(
  goals: MockGoal[],
  opts: {
    onCreateGoal?: (
      condition: string,
      workspaceCwd?: string,
    ) => boolean | void | Promise<boolean | void>;
    onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
    onError?: (error: unknown, message: string) => void;
    droppedCount?: number;
    workspaces?: Array<{
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      displayName?: string;
      ssh?: { host: string; port?: number; directory: string };
    }>;
    lockedWorkspace?: {
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      displayName?: string;
    };
    defaultWorkspaceCwd?: string;
    /** Per-workspace listGoals responses, keyed by the action id the dialog
     * passes (undefined → '' for the primary's unqualified route).
     * ワークスペースごとの listGoals 応答。キーはダイアログが渡すアクション ID
     * （プライマリ向けの ID なしルートでは undefined なので '' をキーにする）。 */
    listGoalsByWorkspace?: Record<
      string,
      { goals: MockGoal[]; droppedCount: number }
    >;
    /** Full control of the listGoals mock (e.g. rejections on the mount
     * load); takes precedence over the other two shapes.
     * listGoals モックを完全に制御する（例: マウント時の読み込みを reject させる）。
     * 他の 2 つの指定方法より優先される。 */
    listGoalsImpl?: (workspaceId?: string) => Promise<{
      goals: MockGoal[];
      droppedCount: number;
    }>;
  } = {},
) {
  if (opts.listGoalsImpl) {
    actions.listGoals.mockImplementation(opts.listGoalsImpl);
  } else if (opts.listGoalsByWorkspace) {
    const byWorkspace = opts.listGoalsByWorkspace;
    actions.listGoals.mockImplementation(async (workspaceId?: string) =>
      Promise.resolve(
        byWorkspace[workspaceId ?? ''] ?? {
          goals: [],
          droppedCount: 0,
        },
      ),
    );
  } else {
    actions.listGoals.mockResolvedValue({
      goals,
      droppedCount: opts.droppedCount ?? 0,
    });
  }
  actions.clearGoal.mockResolvedValue({ cleared: true });
  actions.controlGoal.mockResolvedValue({
    snapshot: { v: 2, activity: 'idle', goal: null },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <GoalsDialog
          onCreateGoal={opts.onCreateGoal ?? vi.fn()}
          onOpenSession={opts.onOpenSession ?? vi.fn()}
          onError={opts.onError ?? vi.fn()}
          {...(opts.workspaces ? { workspaces: opts.workspaces } : {})}
          {...(opts.lockedWorkspace
            ? { lockedWorkspace: opts.lockedWorkspace }
            : {})}
          {...(opts.defaultWorkspaceCwd !== undefined
            ? { defaultWorkspaceCwd: opts.defaultWorkspaceCwd }
            : {})}
        />
      </I18nProvider>,
    );
  });
  await flush();
}

// 【補足】既定値の Goal（sess-1 / fix-ci / 'all tests pass' / active）を作るファクトリ。over で一部を上書きでき、
// snapshot を指定しなければ condition・iterations・hasActivePrompt などから整合した snapshot を組み立てる。
const baseGoal = (over: Partial<MockGoal> = {}): MockGoal => {
  const setAt = over.setAt ?? Date.now() - 5000;
  const condition = over.condition ?? 'all tests pass';
  const iterations = over.iterations ?? 0;
  const lastReason = over.lastReason;
  const hasActivePrompt = over.hasActivePrompt ?? false;
  return {
    sessionId: 'sess-1',
    displayName: 'fix-ci',
    condition,
    iterations,
    setAt,
    hasActivePrompt,
    ...over,
    snapshot: over.snapshot ?? {
      v: 2,
      activity: hasActivePrompt ? 'running' : 'idle',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: condition,
        status: 'active',
        evidenceCursor: { recordId: 'cursor-1' },
        turnCount: iterations,
        activeTimeMs: 0,
        createdAt: setAt,
        updatedAt: setAt,
        ...(lastReason ? { lastReason } : {}),
      },
    },
  };
};

// 【補足】window.confirm をスパイして既定で「OK」を返すようにする。jsdom では confirm が未実装のため。
// クリアが確認を求めないこと（confirm が呼ばれないこと）の検証にもこのスパイを使う。
beforeEach(() => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  // Unconditionally, not just at the end of each fake-timer test: a failing
  // assertion skips the inline restore, and fake timers would then leak into
  // every test after it as unrelated-looking hangs.
  // （偽タイマーを使うテストの最後だけでなく）無条件に実時間タイマーへ戻す。アサーションが失敗すると
  // テスト内の後始末がスキップされ、偽タイマーが後続の全テストに漏れて、無関係に見えるハングを引き起こすため。
  vi.useRealTimers();
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('GoalsDialog', () => {
  // 【補足】Goal が 1 件も無いときに空状態メッセージが出ることを検証する。
  it('shows the empty state when no goal is active', async () => {
    await mount([]);
    expect(document.body.textContent).toContain('No active goals');
  });

  it('warns that the list is incomplete when sessions could not be probed', async () => {
    // Otherwise a brownout is indistinguishable from an empty workspace, and
    // the user re-creates goals that are already running.
    // （この警告が無いと）一部セッションの応答不能（brownout）と空のワークスペースが見分けられず、
    // ユーザーが既に動いている Goal を作り直してしまう。
    // 【補足】droppedCount はデーモンが状態を取得できなかったセッション数。
    await mount([], { droppedCount: 2 });

    expect(
      document.querySelector('[data-testid="goals-dropped"]'),
    ).not.toBeNull();
    expect(document.body.textContent).toContain(
      '2 sessions could not be reached',
    );
  });

  // 【補足】全セッションを取得できた（droppedCount=0）ときは警告を出さないことを検証する。
  it('shows no degradation notice when every session was probed', async () => {
    await mount([baseGoal()]);
    expect(document.querySelector('[data-testid="goals-dropped"]')).toBeNull();
  });

  // 【補足】baseGoal の snapshot.goal に使用量・予算などのフィールドを上書きした Goal を作るヘルパー。
  // MockGoal['snapshot']['goal'] はインデックスアクセス型で、ネストしたプロパティの型を取り出している。
  const withSpend = (over: Partial<MockGoal['snapshot']['goal']>): MockGoal => {
    const base = baseGoal();
    return {
      ...base,
      snapshot: {
        ...base.snapshot,
        goal: { ...base.snapshot.goal, ...over },
      },
    };
  };

  // 【補足】停止中（paused）の Goal でもターン数と稼働時間の予算バーが表示され、フッターの重複表示が消えることを検証する。
  it('shows turn and active-time budgets on stopped Goals', async () => {
    await mount([
      withSpend({
        status: 'paused',
        turnCount: 3,
        turnBudget: 20,
        activeTimeMs: 723_000,
        activeTimeBudgetMs: 1_800_000,
      }),
    ]);
    // Armed budgets state their figures once, in the progress row; the
    // matching footer cells are suppressed so the card never repeats them.
    // 予算が設定（armed）されている項目は、数値を進捗行で 1 回だけ示す。対応するフッターのセルは表示を抑制し、
    // カード上で同じ数値が繰り返されないようにする。
    // 【補足】723_000ms = 12 分 3 秒、1_800_000ms = 30 分。数値リテラル中の _ は桁区切り（Java と同じ）。
    expect(barName('goal-budget-turns')).toBe('Turns 3 / 20 turns');
    expect(barName('goal-budget-time')).toBe('Active time 12m 3s / 30m 0s');
    expect(document.querySelector('[data-testid="goal-turns"]')).toBeNull();
    expect(document.querySelector('[data-testid="goal-elapsed"]')).toBeNull();
  });

  // 【補足】予算が無い場合は、従来どおりフッターに使用量（ターン数・経過時間）だけを表示することを検証する。
  it('keeps usage without budgets unchanged', async () => {
    await mount([
      withSpend({ status: 'paused', turnCount: 1, activeTimeMs: 723_000 }),
    ]);
    expect(
      document.querySelector('[data-testid="goal-turns"]')?.textContent,
    ).toBe('1 turn');
    expect(
      document.querySelector('[data-testid="goal-elapsed"]')?.textContent,
    ).toBe('12m 3s');
  });

  // 【補足】予算はあるがまだ消費ゼロのとき、バーを省略せず 0%（aria-valuenow=0、幅 0%）で描画することを検証する。
  it('renders zero-progress rows for armed budgets before any spend', async () => {
    await mount([
      withSpend({
        status: 'paused',
        turnCount: 0,
        turnBudget: 20,
        activeTimeMs: 0,
        activeTimeBudgetMs: 1_800_000,
      }),
    ]);
    expect(
      document
        .querySelector('[data-testid="goal-budget-turns"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('0');
    expect(
      document
        .querySelector('[data-testid="goal-budget-time"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('0');
    expect(
      document.querySelector<HTMLElement>(
        '[data-testid="goal-budget-turns"] > div',
      )?.style.width,
    ).toBe('0%');
    expect(
      document.querySelector<HTMLElement>(
        '[data-testid="goal-budget-time"] > div',
      )?.style.width,
    ).toBe('0%');
    expect(document.querySelector('[data-testid="goal-turns"]')).toBeNull();
    expect(document.querySelector('[data-testid="goal-elapsed"]')).toBeNull();
  });

  // 【補足】トークン使用量と予算がある場合、「Tokens 1.2k / 30.0M tokens」のように予算比で表示し、フッターには出さないことを検証する。
  it('shows spend against the budget once a turn has billed', async () => {
    await mount([withSpend({ tokensUsed: 1_234, tokenBudget: 30_000_000 })]);

    expect(barName('goal-budget-tokens')).toBe('Tokens 1.2k / 30.0M tokens');
    expect(document.querySelector('[data-testid="goal-tokens"]')).toBeNull();
  });

  // 【補足】トークン予算が無いときは使用量だけをフッターに表示することを検証する。
  it('shows spend alone when the Goal has no budget', async () => {
    await mount([withSpend({ tokensUsed: 1_234 })]);

    expect(
      document.querySelector('[data-testid="goal-tokens"]')?.textContent,
    ).toBe('1.2k tokens');
  });

  // 【補足】トークン予算があり使用量が 0（未課金）の場合、0% のバーを表示することを検証する。
  it('renders a zero token row when a budget is armed but nothing billed', async () => {
    await mount([withSpend({ tokensUsed: 0, tokenBudget: 30_000_000 })]);

    expect(
      document
        .querySelector('[data-testid="goal-budget-tokens"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('0');
    expect(document.querySelector('[data-testid="goal-tokens"]')).toBeNull();
  });

  it('shows nothing for a daemon that does not report spend', async () => {
    // An older daemon's snapshot carries neither field.
    // 古いデーモンの snapshot にはどちらのフィールド（tokensUsed/tokenBudget）も無い。
    // 【補足】その場合はトークン表示自体を出さない（0 tokens と誤表示しない）ことを検証する。
    await mount([baseGoal()]);

    expect(document.querySelector('[data-testid="goal-tokens"]')).toBeNull();
  });

  // 【補足】予算プログレスバー（role="progressbar"）の描画・値・アクセシブルネーム・色分け・時間経過を検証するテスト群。
  describe('budget progress bars', () => {
    // 【補足】3 種類の予算すべてにバーが出て、aria-valuenow（%）・アクセシブルネーム・インライン幅が一致することを検証する。
    // 3/20=15%、5M/20M=25%、10 分/30 分≒33%。
    it('renders a bar for each armed budget', async () => {
      await mount([
        withSpend({
          status: 'paused',
          turnCount: 3,
          turnBudget: 20,
          tokensUsed: 5_000_000,
          tokenBudget: 20_000_000,
          activeTimeMs: 600_000,
          activeTimeBudgetMs: 1_800_000,
        }),
      ]);

      const turns = document.querySelector('[data-testid="goal-budget-turns"]');
      const tokens = document.querySelector(
        '[data-testid="goal-budget-tokens"]',
      );
      const time = document.querySelector('[data-testid="goal-budget-time"]');
      expect(turns?.getAttribute('role')).toBe('progressbar');
      expect(turns?.getAttribute('aria-valuemin')).toBe('0');
      expect(turns?.getAttribute('aria-valuemax')).toBe('100');
      expect(turns?.getAttribute('aria-valuenow')).toBe('15');
      expect(tokens?.getAttribute('aria-valuenow')).toBe('25');
      expect(time?.getAttribute('aria-valuenow')).toBe('33');
      expect(barName('goal-budget-turns')).toBe('Turns 3 / 20 turns');
      expect(barName('goal-budget-tokens')).toBe('Tokens 5.0M / 20.0M tokens');
      expect(barName('goal-budget-time')).toBe('Active time 10m 0s / 30m 0s');
      // The inline width is the visual readout; aria alone would stay green
      // with every bar rendered empty or full. jsdom does no layout, so pin
      // the inline style, not a computed pixel width.
      // インラインの width が視覚的な表示である。aria 属性だけを検証していると、すべてのバーが空や満杯で描画されても
      // テストは通ってしまう。jsdom はレイアウト計算をしないので、計算後のピクセル幅ではなくインラインスタイルを固定で検証する。
      expect(
        document.querySelector<HTMLElement>(
          '[data-testid="goal-budget-turns"] > div',
        )?.style.width,
      ).toBe('15%');
      expect(
        document.querySelector<HTMLElement>(
          '[data-testid="goal-budget-tokens"] > div',
        )?.style.width,
      ).toBe('25%');
      expect(
        document.querySelector<HTMLElement>(
          '[data-testid="goal-budget-time"] > div',
        )?.style.width,
      ).toBe('33%');
    });

    it("states an armed budget's figures exactly once on the card", async () => {
      // Removing the footer suppression must turn this red: the row and the
      // footer would both print the same localised figure. The footer-absence
      // assertion already catches "row deleted, footer took over"; the row
      // existence + row-carries-figure assertions additionally catch the
      // figure relocating outside the row (e.g. into the card header) or the
      // row rendering empty while the figure moves elsewhere.
      // フッター側の表示抑制を外したら、このテストは失敗しなければならない: 進捗行とフッターの両方が同じローカライズ済みの
      // 数値を表示してしまうため。「行が削除されてフッターが代わりに表示する」ケースはフッター不在のアサーションで捕まえられる。
      // さらに行の存在と「行がその数値を持つ」アサーションで、数値が行の外（例: カードのヘッダー）へ移るケースや、
      // 数値が別の場所に移って行が空で描画されるケースも捕まえる。
      // 【補足】カード全体のテキストを '3 / 20 turns' で split し、出現回数がちょうど 1 回であることを数えている。
      await mount([withSpend({ turnCount: 3, turnBudget: 20 })]);

      const card = document.querySelector('[role="listitem"]')!;
      const row = card.querySelector('[data-testid="goal-budget-turns"]');
      expect(row).not.toBeNull();
      const rowText = row!.closest('[class*="budgetRow"]')?.textContent ?? '';
      expect(rowText).toContain('3 / 20 turns');
      const occurrences =
        (card.textContent ?? '').split('3 / 20 turns').length - 1;
      expect(occurrences).toBe(1);
      expect(document.querySelector('[data-testid="goal-turns"]')).toBeNull();
    });

    it('suppresses only the armed budgets footer cells, not the rest', async () => {
      // The extremes (all armed / none armed) cannot witness a suppression
      // predicate wired to the wrong budget: a mixed goal must hide exactly
      // the turns cell and keep the unarmed tokens and time figures.
      // 両極端（全予算あり / 予算なし）では、抑制判定が間違った予算に結び付いていても検出できない。
      // 予算が混在する Goal では、ターン数のセルだけを隠し、予算のないトークン数と時間の数値は残さなければならない。
      await mount([
        withSpend({
          status: 'paused',
          turnCount: 3,
          turnBudget: 20,
          tokensUsed: 1_234,
          activeTimeMs: 723_000,
        }),
      ]);

      expect(
        document.querySelector('[data-testid="goal-budget-turns"]'),
      ).not.toBeNull();
      expect(document.querySelector('[data-testid="goal-turns"]')).toBeNull();
      expect(
        document.querySelector('[data-testid="goal-budget-tokens"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-testid="goal-tokens"]')?.textContent,
      ).toBe('1.2k tokens');
      expect(
        document.querySelector('[data-testid="goal-budget-time"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-testid="goal-elapsed"]')?.textContent,
      ).toBe('12m 3s');
    });

    // 【補足】予算が 1 つも設定されていなければバーを 1 本も描画しないことを検証する。
    it('renders no bars when no budget is armed', async () => {
      await mount([baseGoal()]);

      expect(
        document.querySelector('[data-testid="goal-budget-turns"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-testid="goal-budget-tokens"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-testid="goal-budget-time"]'),
      ).toBeNull();
    });

    it('skips the token bar when the daemon reports no spend', async () => {
      // A budget without a usage figure cannot attest zero spend.
      // 使用量の数値が無い予算では「消費ゼロ」とは断言できない（だからトークンのバーは出さない）。
      await mount([withSpend({ tokenBudget: 20_000_000 })]);

      expect(
        document.querySelector('[data-testid="goal-budget-tokens"]'),
      ).toBeNull();
    });

    // 【補足】予算超過（25/20 ターン）でも値は 100 に頭打ち（clamp）され、バーがはみ出さないことを検証する。
    it('clamps a spent budget to a full bar', async () => {
      await mount([
        withSpend({ status: 'usage_limited', turnCount: 25, turnBudget: 20 }),
      ]);

      expect(
        document
          .querySelector('[data-testid="goal-budget-turns"]')
          ?.getAttribute('aria-valuenow'),
      ).toBe('100');
      expect(
        document.querySelector<HTMLElement>(
          '[data-testid="goal-budget-turns"] > div',
        )?.style.width,
      ).toBe('100%');
    });

    // 【補足】バーの塗り色（data-status）が Goal の状態で変わることを検証する。paused は 'attention'（注意色）。
    it('tones the fill by lifecycle state', async () => {
      await mount([
        withSpend({ status: 'paused', turnCount: 3, turnBudget: 20 }),
      ]);

      expect(
        document
          .querySelector('[data-testid="goal-budget-turns"] > div')
          ?.getAttribute('data-status'),
      ).toBe('attention');
    });

    // 【補足】active の Goal ではバーの塗りが 'running' になることを検証する。
    it('tones the fill running for an active goal', async () => {
      await mount([
        withSpend({ status: 'active', turnCount: 3, turnBudget: 20 }),
      ]);

      expect(
        document
          .querySelector('[data-testid="goal-budget-turns"] > div')
          ?.getAttribute('data-status'),
      ).toBe('running');
    });

    // 【補足】実行中の Goal では、画面側のタイマー（tick）で稼働時間バーと横の数値が進むことを検証する。
    // vi.useFakeTimers() で時間を偽装し、advanceTimersByTimeAsync で 2 分進めて 1m 0s → 3m 0s になることを確認する。
    // 【補足】デーモンの snapshot（updatedAt 時点の activeTimeMs）に経過時間を足して表示している【推測】。
    it('advances the active-time bar on the tick', async () => {
      vi.useFakeTimers();
      const goal = baseGoal({ hasActivePrompt: true });
      goal.snapshot.goal.activeTimeMs = 60_000;
      goal.snapshot.goal.activeTimeBudgetMs = 1_800_000;
      goal.snapshot.goal.updatedAt = Date.now();
      await mount([goal]);

      const valueNow = () =>
        Number(
          document
            .querySelector('[data-testid="goal-budget-time"]')
            ?.getAttribute('aria-valuenow'),
        );
      const figure = () =>
        document.getElementById('sess-1-budget-time-value')?.textContent;
      const before = valueNow();
      expect(figure()).toBe('1m 0s / 30m 0s');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(valueNow()).toBeGreaterThan(before);
      // The figure beside the bar must advance with it: a tick that moved
      // only the fill would leave the row's two readouts disagreeing.
      // バー横の数値もバーと一緒に進まなければならない: 塗りだけを動かす tick だと、行内の 2 つの表示が食い違ってしまう。
      expect(figure()).toBe('3m 0s / 30m 0s');
      vi.useRealTimers();
    });

    it('ticks the active-time bar while the session is between turns', async () => {
      // The timer gates on the goal's STATUS, not the session's activity:
      // an active goal whose session is idle between turns still accrues
      // active time. A gate rewritten to `activity !== 'idle'` survives the
      // running-activity case above and dies here.
      // タイマーを動かすかどうかは、セッションの activity ではなく Goal の STATUS で決まる:
      // active な Goal は、セッションがターンの合間で idle でも稼働時間が積み上がる。
      // 判定を `activity !== 'idle'` に書き換えてしまうと、上の running のケースは通るがこのテストで失敗する。
      vi.useFakeTimers();
      const goal = baseGoal({ hasActivePrompt: false });
      goal.snapshot.goal.activeTimeMs = 60_000;
      goal.snapshot.goal.activeTimeBudgetMs = 1_800_000;
      goal.snapshot.goal.updatedAt = Date.now();
      await mount([goal]);

      const valueNow = () =>
        Number(
          document
            .querySelector('[data-testid="goal-budget-time"]')
            ?.getAttribute('aria-valuenow'),
        );
      const before = valueNow();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(valueNow()).toBeGreaterThan(before);
      vi.useRealTimers();
    });

    it('rounds the bar to the nearest percent while the figure stays exact', async () => {
      // 1_794_000 / 1_800_000 = 99.67%: the bar rounds to full (a floor
      // mutant reads 99) while the figure keeps attesting the remaining
      // headroom — the two readouts serve different purposes.
      // 1_794_000 / 1_800_000 = 99.67%: バーは四捨五入で満杯（100）になる（切り捨てに変えた変異体なら 99 になる）一方、
      // 数値は残りの余裕を正確に示し続ける。2 つの表示は目的が異なる。
      await mount([
        withSpend({
          status: 'paused',
          activeTimeMs: 1_794_000,
          activeTimeBudgetMs: 1_800_000,
        }),
      ]);

      expect(
        document
          .querySelector('[data-testid="goal-budget-time"]')
          ?.getAttribute('aria-valuenow'),
      ).toBe('100');
      expect(
        document.querySelector<HTMLElement>(
          '[data-testid="goal-budget-time"] > div',
        )?.style.width,
      ).toBe('100%');
      expect(barName('goal-budget-time')).toBe('Active time 29m 54s / 30m 0s');
    });

    // 【補足】複数カードがあるとき、aria-labelledby が参照する ID が全体で重複せず（Set のサイズで確認）、
    // 参照先がそのバーと同じカード内にあることを検証する。ID が重複すると別カードのラベルを読み上げてしまうため。
    it('keeps budget label ids unique across cards and scoped to each card', async () => {
      const first = baseGoal();
      first.snapshot.goal.turnCount = 1;
      first.snapshot.goal.turnBudget = 20;
      const second = baseGoal({ sessionId: 'sess-2', displayName: 'two' });
      second.snapshot.goal.goalId = 'goal-2';
      second.snapshot.goal.turnCount = 2;
      second.snapshot.goal.turnBudget = 30;
      await mount([first, second]);

      const bars = Array.from(
        document.querySelectorAll('[role="progressbar"]'),
      );
      expect(bars).toHaveLength(2);
      const ids = bars.flatMap((bar) =>
        (bar.getAttribute('aria-labelledby') ?? '').split(/\s+/),
      );
      expect(new Set(ids).size).toBe(ids.length);
      for (const bar of bars) {
        const card = bar.closest('[role="listitem"]')!;
        for (const id of (bar.getAttribute('aria-labelledby') ?? '').split(
          /\s+/,
        )) {
          expect(card.contains(document.getElementById(id))).toBe(true);
        }
      }
    });
  });

  // 【補足】status を 'usage_limited'（使用上限で停止）にした Goal を作るヘルパー。over で追加の上書きができる。
  const stopped = (
    over: Partial<MockGoal['snapshot']['goal']> = {},
  ): MockGoal => {
    const base = baseGoal();
    return {
      ...base,
      snapshot: {
        ...base.snapshot,
        goal: { ...base.snapshot.goal, status: 'usage_limited', ...over },
      },
    };
  };

  const resumeButton = () =>
    document.querySelector('[aria-label="Resume goal"]');

  it('offers resume for an ordinary usage-limited stop', async () => {
    // Reverse control for the two tests below: operational stops carry prose
    // in `lastReason` too and the reducer resumes them, so the evidence gate
    // must not widen into "any usage_limited Goal with a reason".
    // 下の 2 つのテストに対する逆方向の対照: 運用上の停止（レート制限など）も `lastReason` に文章を持ち、
    // reducer はそれらを再開する。したがって証拠（evidence）関連の判定を「理由付きの usage_limited Goal すべて」に広げてはいけない。
    // 【補足】3 つのテストはいずれも「Resume ボタンが表示される」ことを確認している。
    await mount([stopped({ lastReason: 'The provider rate-limited us.' })]);
    expect(resumeButton()).not.toBeNull();
  });

  // 【補足】limitKind='evidence_catalog'（証拠カタログ上限で停止）の Goal にも Resume が出ることを検証する。
  it('offers resume for an evidence-limited Goal', async () => {
    await mount([stopped({ limitKind: 'evidence_catalog' })]);
    expect(resumeButton()).not.toBeNull();
  });

  it('offers resume for a Goal evidence-limited before `limitKind` existed', async () => {
    // The sentinel prose shipped before the `limitKind` field did: a Goal
    // persisted in that window restores as `usage_limited` with no
    // `limitKind`. The dialog does not parse the prose -- resumability is
    // decided by status alone -- so one representative sentinel is enough.
    // 目印となる文章（sentinel）は `limitKind` フィールドより先にリリースされていた。その期間に永続化された Goal は、
    // `limitKind` なしの `usage_limited` として復元される。ダイアログは文章を解析しない（再開可能かどうかは status だけで決まる）ので、
    // 代表的な sentinel 1 つで十分である。
    await mount([
      stopped({
        lastReason:
          'The current Goal revision exceeded the bounded evidence catalog. Automatic retries cannot recover. Edit or replace the Goal before resuming it.',
      }),
    ]);
    expect(resumeButton()).not.toBeNull();
  });

  // 【補足】チェックポイント状態の行（goal-checkpoint）のテキストを取得する。以下のテストはいずれも、
  // この行が表示されない（undefined）ことを確認している。
  const checkpointLine = () =>
    document.querySelector('[data-testid="goal-checkpoint"]')?.textContent;

  // 【補足】停滞（stall）を伴わない失敗記録は、Goal が別の理由で停止した後は表示しないことを検証する。
  it('hides a stall-free failure once the Goal stopped for another reason', async () => {
    await mount([stopped({ lastCheckpointFailure: 'Error: provider failed' })]);

    expect(checkpointLine()).toBeUndefined();
  });

  it('reads a diagnostic made only of control characters as no failure, as core does', async () => {
    // Sanitizing escapes a lone control character rather than removing it, so
    // the gate has to read the raw value.
    // サニタイズ処理は単独の制御文字を削除せずエスケープするので、判定は生の値を読まなければならない。
    // 【補足】'\r' だけの診断文字列は core 側と同様に「失敗なし」と扱うことを検証する。
    await mount([withSpend({ lastCheckpointFailure: '\r' })]);

    expect(checkpointLine()).toBeUndefined();
  });

  // 【補足】完了（complete）した Goal には、チェックポイント関連フィールドが残っていても表示しないことを検証する。
  it('hides checkpoint health on a completed Goal that still carries it', async () => {
    await mount([
      withSpend({
        status: 'complete',
        checkpointStalls: 3,
        lastCheckpointFailure: 'Error: provider failed',
      }),
    ]);

    expect(checkpointLine()).toBeUndefined();
  });

  it('shows no checkpoint line, even for a snapshot an older daemon filled in', async () => {
    // Goals no longer run evidence checkpoints; a daemon that predates that
    // can still send the two fields, and they are not drawn.
    // Goal はもう証拠チェックポイントを実行しない。それ以前のデーモンは 2 つのフィールドを送ってくることがあるが、描画はしない。
    await mount([
      withSpend({
        checkpointStalls: 2,
        lastCheckpointFailure: 'Error: provider failed',
      }),
    ]);

    expect(checkpointLine()).toBeUndefined();
    expect(document.body.textContent).not.toContain('provider failed');
  });

  // 【補足】カードに条件文・ターン数・判定（judge）の最終理由・セッション名が表示されることを検証する。
  it('renders a goal with its condition, turn count and judge verdict', async () => {
    await mount([
      baseGoal({ iterations: 3, lastReason: 'two tests still fail' }),
    ]);

    const text = document.body.textContent ?? '';
    expect(text).toContain('all tests pass');
    expect(text).toContain('3 turns');
    expect(text).toContain('two tests still fail');
    expect(text).toContain('fix-ci');
  });

  // 【補足】最初の判定前（iterations=0）は「not yet evaluated」と表示することを検証する。
  it('says "not yet evaluated" before the first judge turn', async () => {
    await mount([baseGoal({ iterations: 0 })]);
    expect(document.body.textContent).toContain('not yet evaluated');
  });

  // 【補足】プロンプト実行中なら「Working」、待機中なら「Waiting」と表示し分けることを検証する（途中で一度アンマウントして描画し直す）。
  it('distinguishes a working goal from a waiting one', async () => {
    await mount([baseGoal({ hasActivePrompt: true })]);
    expect(document.body.textContent).toContain('Working');

    act(() => root?.unmount());
    container?.remove();
    await mount([baseGoal({ hasActivePrompt: false })]);
    expect(document.body.textContent).toContain('Waiting');
  });

  // 【補足】セッションに表示名が無い（displayName=null）ときはセッション ID をラベルに使うことを検証する。
  it('falls back to the session id when the session has no name', async () => {
    await mount([baseGoal({ displayName: null, sessionId: 'abc-123' })]);
    expect(findButton('abc-123')).toBeDefined();
  });

  // 【補足】セッション名のラベルをクリックすると onOpenSession(sessionId, workspaceCwd) が呼ばれることを検証する。
  // 単一ワークスペースでは workspaceCwd は undefined（既定のワークスペースを使う）。
  it('opens the goal session when its label is clicked', async () => {
    const onOpenSession = vi.fn();
    await mount([baseGoal()], { onOpenSession });

    click(findButton('fix-ci'));

    expect(onOpenSession).toHaveBeenCalledWith('sess-1', undefined);
  });

  // 【補足】カードヘッダーの「セッションを開く」アイコンボタンからも同じく開けることを検証する。
  it('opens the goal session from the header action', async () => {
    const onOpenSession = vi.fn();
    await mount([baseGoal()], { onOpenSession });

    click(document.querySelector('[data-testid="goal-open-session"]'));

    expect(onOpenSession).toHaveBeenCalledWith('sess-1', undefined);
  });

  it('renders the session link as a labeled navigation affordance', async () => {
    await mount([baseGoal()]);

    const link = document.querySelector('[data-testid="goal-session-link"]');
    expect(link).not.toBeNull();
    expect(link!.textContent).toContain('fix-ci');
    // Message icon + arrow icon frame the name so it reads as a jump, not a
    // label; the grey text-only shape was indistinguishable from the meta.
    // メッセージアイコンと矢印アイコンで名前を挟むことで、単なるラベルではなく「移動できる」ものとして読める。
    // 以前の灰色テキストだけの形では、メタ情報と見分けがつかなかった。
    expect(link!.querySelectorAll('svg')).toHaveLength(2);
  });

  it('names both jump affordances with the action and the session', async () => {
    // The header action is icon-only, so its accessible name is the only
    // thing a screen reader gets; the footer link must carry the same.
    // ヘッダーのアクションはアイコンのみなので、アクセシブルネームがスクリーンリーダーに伝わる唯一の情報である。
    // フッターのリンクも同じ名前を持たなければならない。
    await mount([baseGoal()]);

    const expected = "Open this goal's session: fix-ci";
    expect(
      document
        .querySelector('[data-testid="goal-open-session"]')
        ?.getAttribute('aria-label'),
    ).toBe(expected);
    expect(
      document
        .querySelector('[data-testid="goal-session-link"]')
        ?.getAttribute('aria-label'),
    ).toBe(expected);
  });

  it('keeps the header session action enabled while a control is in flight', async () => {
    // Navigation is not a control: the busy gate that locks edit/pause/clear
    // must never lock the jump to the session. Gating it would strand the
    // user on the Goals page for the whole duration of a slow control.
    // ナビゲーションは制御操作ではない: 編集/一時停止/クリアをロックする「処理中」の判定で、セッションへの移動を
    // ロックしてはいけない。ロックすると、遅い制御操作が終わるまでユーザーが Goals ページに足止めされてしまう。
    // 【補足】controlGoal を手動で解決する Promise に差し替え（release を呼ぶまで保留）、処理中の状態を作り出している。
    const onOpenSession = vi.fn();
    await mount([baseGoal()], { onOpenSession });
    let release: (() => void) | undefined;
    actions.controlGoal.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ snapshot: { v: 2, activity: 'idle', goal: null } });
        }),
    );

    click(document.querySelector('button[aria-label="Clear goal"]'));
    await flush();
    expect(
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear goal"]',
      )?.disabled,
    ).toBe(true);

    const jump = document.querySelector<HTMLButtonElement>(
      '[data-testid="goal-open-session"]',
    );
    expect(jump?.disabled).toBe(false);
    click(jump);
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', undefined);

    await act(async () => {
      release?.();
      await Promise.resolve();
    });
    await flush();
  });

  it('opens the goal session in its tagged workspace from the header action', async () => {
    const onOpenSession = vi.fn();
    await mount([], {
      workspaces: [
        { id: 'ws-1', cwd: '/w-primary', primary: true, trusted: true },
        { id: 'ws-2', cwd: '/w-secondary', primary: false, trusted: true },
      ],
      // The goal lives in the SECONDARY workspace: a primary-tagged goal
      // cannot witness per-goal routing, since the primary cwd is also the
      // default the handler would fall back to.
      // Goal はセカンダリ（SECONDARY）ワークスペースにある: プライマリ所属の Goal では、Goal ごとのルーティングを
      // 確認できない。プライマリの cwd は、ハンドラーが（情報が無いときに）使う既定値と同じだからである。
      // 【補足】クリック時に onOpenSession へセカンダリの cwd（'/w-secondary'）が渡ることを検証する。
      listGoalsByWorkspace: {
        '': { goals: [], droppedCount: 0 },
        'ws-2': { goals: [baseGoal()], droppedCount: 0 },
      },
      onOpenSession,
    });

    click(document.querySelector('[data-testid="goal-open-session"]'));

    expect(onOpenSession).toHaveBeenCalledWith('sess-1', '/w-secondary');
  });

  it('keeps the footer session link enabled while a control is in flight', async () => {
    // Same navigation exemption as the header action, pinned on the footer
    // entry too: a busy gate added to only one of the two would otherwise
    // ship undetected.
    // ヘッダーのアクションと同じナビゲーションの例外を、フッターの入口でも固定で検証する。
    // そうしないと、2 つのうち片方だけに「処理中」ロックが追加されても気付かずにリリースされてしまう。
    const onOpenSession = vi.fn();
    await mount([baseGoal()], { onOpenSession });
    let release: (() => void) | undefined;
    actions.controlGoal.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ snapshot: { v: 2, activity: 'idle', goal: null } });
        }),
    );

    click(document.querySelector('button[aria-label="Clear goal"]'));
    await flush();
    expect(
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear goal"]',
      )?.disabled,
    ).toBe(true);

    const link = document.querySelector<HTMLButtonElement>(
      '[data-testid="goal-session-link"]',
    );
    expect(link?.disabled).toBe(false);
    click(link);
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', undefined);

    await act(async () => {
      release?.();
      await Promise.resolve();
    });
    await flush();
  });

  it('opens the session of a completed goal from both jump affordances', async () => {
    // The listings filter completed goals today, but the card itself must
    // still navigate if one is present: completion ends the controls, not
    // the ability to read the goal's transcript.
    // 現在の一覧 API は完了済みの Goal を除外するが、もし含まれていればカード自体はセッションへ移動できなければならない:
    // 完了で終わるのは制御操作であって、Goal の会話記録（transcript）を読む手段ではない。
    const onOpenSession = vi.fn();
    const completed = baseGoal();
    completed.snapshot.goal.status = 'complete';
    await mount([completed], { onOpenSession });

    click(document.querySelector('[data-testid="goal-open-session"]'));
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', undefined);
    click(document.querySelector('[data-testid="goal-session-link"]'));
    expect(onOpenSession).toHaveBeenCalledTimes(2);
  });

  it('scopes the header and footer jumps to the card they sit on', async () => {
    // Clicking only the list's first card cannot witness per-item scoping:
    // a handler wired to a fixed row (or the wrong closure variable) would
    // still pass. Click the SECOND card's affordances instead.
    // 一覧の最初のカードだけをクリックしても、項目ごとのスコープは確認できない: 固定の行（あるいは間違ったクロージャ変数）に
    // 結び付いたハンドラーでも通ってしまう。そこで 2 番目のカードのボタン/リンクをクリックする。
    const onOpenSession = vi.fn();
    const first = baseGoal();
    const second = baseGoal({
      sessionId: 'sess-2',
      displayName: 'second-goal',
      setAt: Date.now() - 10_000,
    });
    second.snapshot.goal.goalId = 'goal-2';
    await mount([first, second], { onOpenSession });

    const cards = document.querySelectorAll('[role="listitem"]');
    expect(cards).toHaveLength(2);
    const secondCard = cards[1];
    click(secondCard.querySelector('[data-testid="goal-open-session"]'));
    expect(onOpenSession).toHaveBeenLastCalledWith('sess-2', undefined);
    click(secondCard.querySelector('[data-testid="goal-session-link"]'));
    expect(onOpenSession).toHaveBeenLastCalledWith('sess-2', undefined);
    expect(onOpenSession).toHaveBeenCalledTimes(2);
  });

  it('tones the status pill by lifecycle state', async () => {
    const statuses = [
      'active',
      'paused',
      'blocked',
      'usage_limited',
      'complete',
    ] as const;
    const tones = ['running', 'attention', 'attention', 'attention', 'done'];
    // Distinct descending setAt values keep the merged list in this order.
    // setAt を互いに異なる降順の値にすることで、統合後の一覧がこの順序のまま並ぶ（一覧は新しい順にソートされるため）。
    // 【補足】状態ピルの色: active → running、paused/blocked/usage_limited → attention、complete → done。
    // `as const` は配列をリテラル型の読み取り専用タプルにし、status に代入できる型にするための指定。
    await mount(
      statuses.map((status, index) => {
        const goal = baseGoal({
          sessionId: `sess-${index}`,
          setAt: 1000 - index,
        });
        return {
          ...goal,
          snapshot: {
            ...goal.snapshot,
            goal: { ...goal.snapshot.goal, status },
          },
        };
      }),
    );

    const pills = document.querySelectorAll('[data-testid="goal-status"]');
    expect(pills).toHaveLength(statuses.length);
    statuses.forEach((_, index) => {
      expect(pills[index].getAttribute('data-status')).toBe(tones[index]);
    });
  });

  // 【補足】Clear ボタンで確認なしに即座に controlGoal('clear') が呼ばれ、一覧が再取得されて空になることを検証する。
  // expectedGoalId/expectedRevision は楽観的ロックで、別の Goal に置き換わっていたら誤ってクリアしないための条件。
  it('clears a goal immediately and reloads the list', async () => {
    await mount([baseGoal()]);
    actions.listGoals.mockResolvedValue({ goals: [], droppedCount: 0 });

    click(document.querySelector('button[aria-label="Clear goal"]'));
    await flush();

    expect(window.confirm).not.toHaveBeenCalled();
    expect(actions.controlGoal).toHaveBeenCalledWith('sess-1', {
      action: 'clear',
      expectedGoalId: 'goal-1',
      expectedRevision: 1,
    });
    expect(document.body.textContent).toContain('No active goals');
  });

  // 【補足】confirm が「キャンセル」を返す設定でもクリアが実行される＝確認ダイアログを使っていないことを検証する。
  it('does not require confirmation to clear', async () => {
    vi.mocked(window.confirm).mockReturnValue(false);
    await mount([baseGoal()]);

    click(document.querySelector('button[aria-label="Clear goal"]'));
    await flush();

    expect(actions.controlGoal).toHaveBeenCalled();
  });

  // 【補足】クリア API が失敗（reject）したら、握りつぶさず onError（App.tsx 側でトースト表示）に渡すことを検証する。
  it('surfaces a clear failure through onError', async () => {
    const onError = vi.fn();
    await mount([baseGoal()], { onError });
    actions.controlGoal.mockRejectedValue(new Error('session is gone'));

    click(document.querySelector('button[aria-label="Clear goal"]'));
    await flush();

    expect(onError).toHaveBeenCalled();
  });

  it('reloads the list when Refresh is clicked', async () => {
    // The poll is on a 10s lane, so Refresh is the only way to see a goal you
    // just set from another window without waiting.
    // ポーリングは 10 秒間隔なので、別ウィンドウで設定したばかりの Goal を待たずに見る手段は Refresh しかない。
    await mount([]);
    expect(actions.listGoals).toHaveBeenCalledTimes(1);

    actions.listGoals.mockResolvedValue({
      goals: [baseGoal({ condition: 'freshly appeared' })],
      droppedCount: 0,
    });
    click(findButton('Refresh'));
    await flush();

    expect(actions.listGoals).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('freshly appeared');
  });

  it("disables a goal's clear button while its clear is in flight", async () => {
    // Without this, a double-click fires two concurrent clears at the same
    // session — the second racing a goal that is already gone.
    // これが無いと、ダブルクリックで同じセッションに 2 つのクリアが同時に送られ、2 つ目は既に消えた Goal と競合する。
    await mount([baseGoal()]);
    // After mount: the helper itself stubs clearGoal with a resolved value.
    // マウント後に差し替える: mount ヘルパー自身が clearGoal（および controlGoal）を解決済みの値でスタブしてしまうため。
    // 【補足】ここでは controlGoal を「release を呼ぶまで解決しない Promise」にして、処理中の状態を保つ。
    let release: (() => void) | undefined;
    actions.controlGoal.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ cleared: true });
        }),
    );

    const clearButton = () =>
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear goal"]',
      );
    expect(clearButton()?.disabled).toBe(false);

    click(clearButton());
    await flush();

    expect(actions.controlGoal).toHaveBeenCalledTimes(1);
    expect(clearButton()?.disabled).toBe(true);

    // A second click while the first is still in flight must do nothing.
    // 1 回目が処理中の間の 2 回目のクリックは何もしてはいけない。
    click(clearButton());
    await flush();
    expect(actions.controlGoal).toHaveBeenCalledTimes(1);

    await act(async () => {
      release?.();
      await Promise.resolve();
    });
    await flush();
  });

  // 【補足】「処理中」状態はセッションごとに独立していることを検証する。2 つのカードで同時にクリアし、
  // sess-1 の Promise だけを解決すると、sess-1 のボタンだけが再び有効になり、sess-2 は処理中のままになる。
  // releases は sessionId → 解決関数 の Map で、各 Promise を個別に解決するために使う。
  it('keeps independent sessions busy until their own controls settle', async () => {
    const first = baseGoal({ sessionId: 'sess-1', displayName: 'one' });
    const second = baseGoal({
      sessionId: 'sess-2',
      displayName: 'two',
      snapshot: {
        ...baseGoal().snapshot,
        goal: {
          ...baseGoal().snapshot.goal,
          goalId: 'goal-2',
        },
      },
    });
    await mount([first, second]);
    const releases = new Map<string, () => void>();
    actions.controlGoal.mockImplementation(
      (sessionId: string) =>
        new Promise((resolve) => {
          releases.set(sessionId, () =>
            resolve({ snapshot: { v: 2, activity: 'idle', goal: null } }),
          );
        }),
    );
    const cards = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="listitem"]'));
    const clear = (index: number) =>
      cards()[index]?.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear goal"]',
      );

    click(clear(0));
    click(clear(1));
    await flush();
    expect(actions.controlGoal).toHaveBeenCalledTimes(2);
    expect(clear(0)?.disabled).toBe(true);
    expect(clear(1)?.disabled).toBe(true);

    await act(async () => {
      releases.get('sess-1')?.();
      await Promise.resolve();
    });
    expect(clear(0)?.disabled).toBe(false);
    expect(clear(1)?.disabled).toBe(true);

    await act(async () => {
      releases.get('sess-2')?.();
      await Promise.resolve();
    });
  });

  // 【補足】ここから新規作成フォームのテスト。空の条件では onCreateGoal を呼ばず、エラーを表示することを検証する。
  it('rejects an empty condition instead of submitting it', async () => {
    const onCreateGoal = vi.fn();
    await mount([], { onCreateGoal });

    click(findButton('New goal'));
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Enter a condition');
    // Announced, not just painted: a screen-reader user gets no other signal
    // that the submit was rejected, and would believe the goal was created.
    // 描画するだけでなく読み上げる（role="alert"）: スクリーンリーダー利用者には送信が拒否されたことを知る手段が他に無く、
    // Goal が作成されたと思い込んでしまうため。
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Enter a condition');
  });

  it('accepts a condition far longer than the old 4,000-char cap', async () => {
    // `/goal` takes a condition of any length (#6665). Rejecting one here that
    // the daemon would accept splits the two surfaces, and the textarea used to
    // silently truncate at `maxLength` before the user could even submit it.
    // `/goal` コマンドは任意の長さの条件を受け付ける（#6665）。デーモンが受け付ける条件をここで拒否すると 2 つの入口の挙動が
    // 食い違う。また以前はテキストエリアが `maxLength` で黙って切り詰め、ユーザーが送信する前に内容が欠けていた。
    // 【補足】1 万文字の条件がそのまま onCreateGoal に渡ることを検証する。
    const onCreateGoal = vi.fn();
    await mount([], { onCreateGoal });

    click(findButton('New goal'));
    const condition = 'x'.repeat(10_000);
    setTextarea(condition);
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).toHaveBeenCalledWith(condition, undefined);
  });

  // 【補足】作成フォームでは「Clear」という語もサブコマンド（/goal clear）扱いせず、文字どおりの目標文として受け付ける
  // （前後の空白は trim される）ことを検証する。
  it('accepts a clear word as a literal objective in the create form', async () => {
    const onCreateGoal = vi.fn();
    await mount([], { onCreateGoal });

    click(findButton('New goal'));
    setTextarea('  Clear  ');
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).toHaveBeenCalledWith('Clear', undefined);
  });

  it('discards the typed condition when the form is cancelled', async () => {
    // Cancel is the only way out of the form without submitting; if its wiring
    // breaks there is no escape but a page reload.
    // Cancel は送信せずにフォームを抜ける唯一の方法である。その配線が壊れると、ページの再読み込み以外に抜け出す手段が無い。
    const onCreateGoal = vi.fn();
    await mount([], { onCreateGoal });

    click(findButton('New goal'));
    setTextarea('ship it');
    click(findButton('Cancel'));
    await flush();

    expect(onCreateGoal).not.toHaveBeenCalled();
    expect(document.querySelector('textarea')).toBeNull();

    // Re-opening must not resurrect the abandoned condition.
    // 開き直したときに、破棄した条件文が復活してはいけない。
    click(findButton('New goal'));
    expect(document.querySelector('textarea')?.value).toBe('');
  });

  // 【補足】前後の空白を除いた条件で onCreateGoal が呼ばれ、成功後にフォーム（textarea）が閉じることを検証する。
  it('submits a trimmed condition and closes the form', async () => {
    const onCreateGoal = vi.fn();
    await mount([], { onCreateGoal });

    click(findButton('New goal'));
    setTextarea('  ship it  ');
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).toHaveBeenCalledWith('ship it', undefined);
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('cannot be dismissed while a submit is in flight', async () => {
    // The submit outlives the form it was started from: its success arm calls
    // resetForm() and its failure arm renders an error, both against whatever
    // form is open when it settles. Closing mid-flight would hand those to the
    // next goal's form and lose the objective typed into it.
    // 送信処理は、それを始めたフォームより長生きする: 成功時は resetForm() を呼び、失敗時はエラーを描画するが、
    // どちらも完了した時点で開いているフォームに対して作用する。途中で閉じられると、それらが次の Goal のフォームに渡り、
    // そこに入力された目標文が失われてしまう。
    // 【補足】onCreateGoal を保留中の Promise にし、その間は Close ボタンが無く Escape でも閉じないこと、
    // 解決（true）後にフォームが閉じることを検証する。
    let settleCreate: ((created: boolean) => void) | undefined;
    const onCreateGoal = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settleCreate = resolve;
        }),
    );
    await mount([], { onCreateGoal });

    click(findButton('New goal'));
    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    expect(document.querySelector('button[aria-label="Close"]')).toBeNull();
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flush();
    expect(document.querySelector('textarea')?.value).toBe('ship it');

    await act(async () => {
      settleCreate?.(true);
      await flush();
    });
    expect(document.querySelector('textarea')).toBeNull();
  });

  // 【補足】編集中に再取得で revision が 1 → 2 に進んだ場合、保存時は最新の revision（2）を expectedRevision として送ることを検証する。
  // 古い revision を送るとデーモン側の楽観的ロックで競合エラーになるため。
  it('submits an edit with the latest polled goal revision', async () => {
    await mount([baseGoal()]);

    click(document.querySelector('button[aria-label="Edit goal"]'));
    setTextarea('updated objective');
    actions.listGoals.mockResolvedValue({
      goals: [
        baseGoal({
          snapshot: {
            ...baseGoal().snapshot,
            goal: { ...baseGoal().snapshot.goal, revision: 2 },
          },
        }),
      ],
      droppedCount: 0,
    });
    click(findButton('Refresh'));
    await flush();

    click(findButton('Save'));
    await flush();

    expect(actions.controlGoal).toHaveBeenCalledWith('sess-1', {
      action: 'edit',
      objective: 'updated objective',
      expectedGoalId: 'goal-1',
      expectedRevision: 2,
    });
  });

  it('offers no Edit control for a completed goal', async () => {
    // The reducer rejects `edit` on a completed Goal and completion does not
    // bump the revision, so the version check passes and the edit dead-ends in
    // an error toast — the affordance has to disappear with the capability.
    // reducer は完了した Goal への `edit` を拒否し、しかも完了しても revision は上がらない。そのためバージョン確認は通ってしまい、
    // 編集はエラートーストで行き止まりになる。機能が無くなるならボタンも消さなければならない。
    await mount([
      baseGoal({
        snapshot: {
          v: 2,
          activity: 'idle',
          goal: {
            goalId: 'goal-1',
            revision: 4,
            objective: 'all tests pass',
            status: 'complete',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 2,
            activeTimeMs: 0,
            createdAt: 1,
            updatedAt: 2,
          },
        },
      }),
    ]);

    expect(document.querySelector('button[aria-label="Edit goal"]')).toBeNull();
  });

  it('reports an edit for a vanished session as unavailable', async () => {
    // Falling back to the stale snapshot would compare it against itself and
    // send a stale expectedRevision, surfacing the daemon's raw conflict error
    // instead of the friendly copy this path was written for.
    // 古い snapshot にフォールバックすると、それを自分自身と比較して古い expectedRevision を送ることになり、
    // この経路のために用意した分かりやすい文言ではなく、デーモンの生の競合エラーが表示されてしまう。
    // 【補足】再取得でセッションが消えたら controlGoal を呼ばず、「no longer available」を role=alert で表示することを検証する。
    await mount([baseGoal()]);

    click(document.querySelector('button[aria-label="Edit goal"]'));
    setTextarea('updated objective');
    actions.listGoals.mockResolvedValue({ goals: [], droppedCount: 0 });
    click(findButton('Refresh'));
    await flush();

    click(findButton('Save'));
    await flush();

    expect(actions.controlGoal).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'no longer available',
    );
  });

  // 【補足】編集中に同じセッションの Goal が別の Goal（goalId が変化）に置き換わった場合、旧 Goal 向けの文章を
  // 新しい Goal に保存しないよう、送信を拒否して「no longer available」を表示することを検証する。
  it('rejects an edit when polling finds a replacement goal', async () => {
    await mount([baseGoal()]);

    click(document.querySelector('button[aria-label="Edit goal"]'));
    setTextarea('text meant for the old goal');
    actions.listGoals.mockResolvedValue({
      goals: [
        baseGoal({
          snapshot: {
            ...baseGoal().snapshot,
            goal: {
              ...baseGoal().snapshot.goal,
              goalId: 'goal-2',
              revision: 1,
            },
          },
        }),
      ],
      droppedCount: 0,
    });
    click(findButton('Refresh'));
    await flush();

    click(findButton('Save'));
    await flush();

    expect(actions.controlGoal).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'no longer available',
    );
  });

  it('never lets a slow /goals poll overlap itself', async () => {
    // `GET /goals` fans out one probe per live session and a wedged child can
    // hold it for the bridge's ext-method timeout, which is the same order as
    // the poll interval. A fixed setInterval would stack fan-outs, and the
    // action timeout rejects the wait without aborting the request.
    // `GET /goals` は稼働中のセッションごとに 1 つの問い合わせを並行して送り（fan-out）、応答しない子プロセスがあると
    // ブリッジの拡張メソッドのタイムアウトまで保持される。その長さはポーリング間隔と同程度である。固定の setInterval だと
    // fan-out が積み重なってしまい、しかもアクションのタイムアウトは待機を reject するだけでリクエスト自体は中断しない。
    // 【補足】そのため GoalsDialog は「前回の取得が終わってから次回を予約する」方式（setTimeout の連鎖）を取っている。
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    actions.listGoals.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ goals: [], droppedCount: 0 });
        }),
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <GoalsDialog
            onCreateGoal={vi.fn()}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    // The mount load is in flight and never settles.
    // マウント時の読み込みが処理中のまま、解決しない。
    expect(actions.listGoals).toHaveBeenCalledTimes(1);

    // Well past several intervals: still exactly one request.
    // 間隔を何回分も過ぎても、リクエストはちょうど 1 件のまま。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(actions.listGoals).toHaveBeenCalledTimes(1);

    // Once it settles, the next poll is scheduled one interval later.
    // 解決すると、次のポーリングは 1 間隔（10 秒）後に予約される（解決直後にはまだ呼ばれない）。
    await act(async () => {
      release?.();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(actions.listGoals).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(actions.listGoals).toHaveBeenCalledTimes(2);

    vi.useRealTimers();
  });

  // 【補足】アンマウント後はポーリングのタイマーが解除され、60 秒進めても listGoals が追加で呼ばれないことを検証する
  // （useEffect のクリーンアップで clearTimeout されているか。漏れるとページを閉じた後も API を叩き続ける）。
  it('stops polling once unmounted', async () => {
    vi.useFakeTimers();
    actions.listGoals.mockResolvedValue({ goals: [], droppedCount: 0 });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <GoalsDialog
            onCreateGoal={vi.fn()}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const afterMount = actions.listGoals.mock.calls.length;

    act(() => root?.unmount());
    root = null;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(actions.listGoals).toHaveBeenCalledTimes(afterMount);

    vi.useRealTimers();
  });

  it('routes a creation failure to a toast when the page closed mid-flight', async () => {
    const onError = vi.fn();
    let reject: ((e: Error) => void) | undefined;
    const onCreateGoal = vi.fn(
      () =>
        new Promise<void>((_resolve, rj) => {
          reject = rj;
        }),
    );
    await mount([], { onCreateGoal, onError });

    click(findButton('New goal'));
    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    // Navigating away unmounts the page while the prompt is still in flight;
    // an inline form error would never be seen.
    // プロンプト送信が処理中のまま別画面へ移動するとページがアンマウントされる。フォーム内のエラー表示では誰の目にも触れない。
    // 【補足】そのため失敗は onError（App.tsx 側のトースト）へ回されることを検証する。
    act(() => root?.unmount());
    root = null;

    await act(async () => {
      reject?.(new Error('daemon says no'));
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalled();
  });

  // 【補足】一覧の読み込み失敗時に、エラーメッセージを表示しつつページ自体は使える状態を保つことを検証する。
  it('renders the load error and keeps the list usable', async () => {
    actions.listGoals.mockRejectedValue(new Error('daemon unreachable'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <GoalsDialog
            onCreateGoal={vi.fn()}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(document.body.textContent).toContain('daemon unreachable');
    // The list goes stale on a poll that fails after the page is already up;
    // nothing else on screen changes, so this has to announce itself.
    // ページ表示後のポーリングが失敗すると一覧は古いままになり、画面上は他に何も変化しないので、
    // このエラーは自ら読み上げられる（role="alert"）必要がある。
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'daemon unreachable',
    );
  });

  it('drops a stale dropped-session count when the next load fails outright', async () => {
    // The banner describes a partial probe. A hard `GET /goals` failure is a
    // different state, and pinning the old count reports a partial probe that
    // did not happen on this load.
    // バナーは「一部のセッションに問い合わせできなかった」状態を表す。`GET /goals` そのものの失敗は別の状態であり、
    // 古い件数を残したままにすると、今回の読み込みでは起きていない部分的な問い合わせ失敗を報告することになる。
    vi.useFakeTimers();
    actions.listGoals.mockResolvedValue({ goals: [], droppedCount: 2 });
    actions.clearGoal.mockResolvedValue({ cleared: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <GoalsDialog
            onCreateGoal={vi.fn()}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      document.querySelector('[data-testid="goals-dropped"]'),
    ).not.toBeNull();

    // The next poll reaches nothing at all.
    // 次のポーリングはどこにも到達できない（全体が失敗する）。
    actions.listGoals.mockRejectedValue(new Error('daemon unreachable'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(document.querySelector('[data-testid="goals-dropped"]')).toBeNull();
    expect(document.body.textContent).toContain('daemon unreachable');
    vi.useRealTimers();
  });

  it('keeps the form open with the condition when creation reports failure', async () => {
    // `onCreateGoal` returning false means no goal was started and the caller
    // already surfaced why. Resetting would close the form and silently throw
    // away what the user typed.
    // `onCreateGoal` が false を返すのは、Goal が開始されず、その理由は呼び出し側が既に表示済みであることを意味する。
    // ここでリセットするとフォームが閉じ、ユーザーの入力内容を黙って捨ててしまう。
    const onCreateGoal = vi.fn().mockResolvedValue(false);
    await mount([], { onCreateGoal });

    click(findButton('New goal'));
    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).toHaveBeenCalledWith('ship it', undefined);
    const textarea = document.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe('ship it');
  });

  it('closes the form when creation resolves with no explicit result', async () => {
    // The common case: a void-returning callback still means success.
    // よくあるケース: 何も返さない（void の）コールバックでも成功とみなす。
    const onCreateGoal = vi.fn().mockResolvedValue(undefined);
    await mount([], { onCreateGoal });

    click(findButton('New goal'));
    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    expect(document.querySelector('textarea')).toBeNull();
  });
});

/** Set the workspace select the way React's onChange expects. （ワークスペース選択の select 要素に、React の onChange が検知できる方法で値を設定する。select では change イベントを送る） */
function setSelect(value: string) {
  const select = document.querySelector('select');
  if (!select) throw new Error('select not found');
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype,
      'value',
    )!.set!;
    setter.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

// 【補足】マルチワークスペース対応のデーモンでの挙動を検証するテスト群。GoalsDialog は操作可能な各ワークスペースへ
// listGoals を並行して送り（プライマリは ID なし=undefined、他はワークスペース ID）、結果を新しい順に統合して表示する。
// 信頼されていない（untrusted）セカンダリや SSH ワークスペースは問い合わせ対象から外し、その旨を通知する。
// 作成フォームでは作成先ワークスペースを選ぶピッカー（select）を表示する。
describe('GoalsDialog multi-workspace', () => {
  // 【補足】テスト用のワークスペース定義: 信頼済みプライマリ、表示名付きの信頼済みセカンダリ、未信頼のセカンダリ。
  const primaryWs = {
    id: 'ws-primary',
    cwd: '/w-primary',
    primary: true,
    trusted: true,
  };
  const secondaryWs = {
    id: 'ws-2',
    cwd: '/w-secondary',
    primary: false,
    trusted: true,
    displayName: 'Secondary',
  };
  const untrustedWs = {
    id: 'ws-untrusted',
    cwd: '/w-untrusted',
    primary: false,
    trusted: false,
  };

  // 【補足】両ワークスペースへ listGoals が送られ、両方の Goal が表示され、各カードに所属ワークスペースのバッジ
  // （表示名があればそれ、無ければ cwd のベース名）が付くことを検証する。
  it('aggregates goals from every operable workspace and badges each card', async () => {
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      listGoalsByWorkspace: {
        '': {
          goals: [baseGoal({ sessionId: 'p1', condition: 'primary goal' })],
          droppedCount: 0,
        },
        'ws-2': {
          goals: [
            baseGoal({
              sessionId: 's1',
              condition: 'secondary goal',
              displayName: 'sec-session',
            }),
          ],
          droppedCount: 0,
        },
      },
    });

    expect(actions.listGoals).toHaveBeenCalledWith(undefined);
    expect(actions.listGoals).toHaveBeenCalledWith('ws-2');
    expect(document.body.textContent).toContain('primary goal');
    expect(document.body.textContent).toContain('secondary goal');
    const badges = document.querySelectorAll('[data-testid="goal-workspace"]');
    expect(badges).toHaveLength(2);
    expect(badges[0]!.textContent).toContain('w-primary');
    expect(badges[1]!.textContent).toContain('Secondary');
  });

  // 【補足】ワークスペースをまたいで統合した一覧が setAt の新しい順に並ぶことを検証する。
  it('sorts the merged list newest-first across workspaces', async () => {
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      listGoalsByWorkspace: {
        '': {
          goals: [
            baseGoal({ sessionId: 'p1', condition: 'older', setAt: 1000 }),
          ],
          droppedCount: 0,
        },
        'ws-2': {
          goals: [
            baseGoal({ sessionId: 's1', condition: 'newer', setAt: 2000 }),
          ],
          droppedCount: 0,
        },
      },
    });

    const titles = Array.from(
      document.querySelectorAll('[role="listitem"]'),
    ).map((card) => card.textContent);
    expect(titles[0]).toContain('newer');
    expect(titles[1]).toContain('older');
  });

  // 【補足】未信頼のセカンダリには listGoals を送らないことを検証する（信頼していないワークスペースのデータに触れないため）。
  it('excludes an untrusted secondary without requesting its goals', async () => {
    await mount([], {
      workspaces: [primaryWs, secondaryWs, untrustedWs],
      listGoalsByWorkspace: {
        '': { goals: [], droppedCount: 0 },
        'ws-2': { goals: [], droppedCount: 0 },
      },
    });

    expect(actions.listGoals).toHaveBeenCalledWith(undefined);
    expect(actions.listGoals).toHaveBeenCalledWith('ws-2');
    expect(actions.listGoals).not.toHaveBeenCalledWith('ws-untrusted');
  });

  it('keeps the other workspaces goals when one listing fails on first load', async () => {
    // The failure must hit the MOUNT load: if the per-workspace catch were
    // removed, Promise.all would reject and the first paint would render no
    // goals at all (the outer catch only retains a previously loaded list).
    // 失敗はマウント時の読み込みで起こさなければならない: ワークスペースごとの catch が削除されると Promise.all が reject し、
    // 最初の描画で Goal が 1 件も表示されなくなる（外側の catch は以前に読み込んだ一覧を保持するだけなので、初回には効かない）。
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      listGoalsImpl: async (workspaceId?: string) => {
        if (workspaceId === 'ws-2') throw new Error('secondary unreachable');
        return {
          goals: [baseGoal({ sessionId: 'p1', condition: 'primary goal' })],
          droppedCount: 0,
        };
      },
    });

    expect(document.body.textContent).toContain('primary goal');
    // The error names the workspace so the user knows which project is missing.
    // エラーにはワークスペース名が含まれるので、どのプロジェクトが欠けているかユーザーに分かる。
    expect(document.body.textContent).toContain(
      'Secondary: secondary unreachable',
    );
  });

  it('keeps the previous list when every workspace listing fails', async () => {
    // A total outage must not erase the page for multi-workspace users only —
    // the single/locked views retain the previous list via the outer catch.
    // 全面的な障害で、マルチワークスペース利用者だけページが消えてしまってはいけない。
    // 単一/ロック表示では外側の catch によって以前の一覧が保持されるので、それと同じ挙動にする。
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      listGoalsByWorkspace: {
        '': {
          goals: [baseGoal({ sessionId: 'p1', condition: 'primary goal' })],
          droppedCount: 0,
        },
        'ws-2': { goals: [], droppedCount: 0 },
      },
    });
    expect(document.body.textContent).toContain('primary goal');

    actions.listGoals.mockRejectedValue(new Error('daemon restarting'));
    click(findButton('Refresh'));
    await flush();

    expect(document.body.textContent).toContain('primary goal');
    expect(document.body.textContent).toContain('daemon restarting');
  });

  it('shows an untrusted primary listing failure instead of dropping it silently', async () => {
    // Narrowing the operable filter to `ws.trusted` would drop the untrusted
    // primary from the fan-out and hide its goals with no error at all.
    // 操作可能かどうかのフィルターを `ws.trusted` に狭めてしまうと、未信頼のプライマリが問い合わせ対象から外れ、
    // その Goal がエラー表示も無いまま隠れてしまう。
    // 【補足】プライマリは未信頼でも問い合わせ、失敗したらそのエラーを表示することを検証する。
    const untrustedPrimary = { ...primaryWs, trusted: false };
    await mount([], {
      workspaces: [untrustedPrimary, secondaryWs],
      listGoalsImpl: async (workspaceId?: string) => {
        if (workspaceId === undefined) throw new Error('primary untrusted');
        return { goals: [], droppedCount: 0 };
      },
    });

    expect(actions.listGoals).toHaveBeenCalledWith(undefined);
    expect(document.body.textContent).toContain('primary untrusted');
  });

  // 【補足】未信頼のセカンダリをスキップした場合、単なる「Goal なし」ではなく、スキップ件数の通知（goals-skipped）を出すことを検証する。
  it('accounts for skipped untrusted secondaries instead of a bare empty state', async () => {
    await mount([], {
      workspaces: [primaryWs, untrustedWs],
      listGoalsByWorkspace: { '': { goals: [], droppedCount: 0 } },
    });

    const skipped = document.querySelector('[data-testid="goals-skipped"]');
    expect(skipped).not.toBeNull();
    expect(skipped!.textContent).toContain('1');
    expect(document.body.textContent).not.toContain('No active goals');
  });

  it('keeps the empty state in a locked view even when the list carries untrusted secondaries', async () => {
    // The notice only renders in the aggregated view; the empty-state
    // suppression must use the same predicate, or a locked deployment with
    // an untrusted secondary in its capability list renders neither.
    // スキップ通知は集約表示でのみ描画される。空状態を抑制する判定も同じ条件を使わなければならない。
    // さもないと、capability 一覧に未信頼のセカンダリを含むロック表示の環境では、通知も空状態もどちらも描画されなくなる。
    // 【補足】ロック表示（lockedWorkspace 指定）は特定ワークスペースだけを表示するモードで、そこでは「No active goals」を出す。
    await mount([], {
      workspaces: [primaryWs, untrustedWs],
      lockedWorkspace: primaryWs,
      listGoalsByWorkspace: { '': { goals: [], droppedCount: 0 } },
    });

    expect(document.querySelector('[data-testid="goals-skipped"]')).toBeNull();
    expect(document.body.textContent).toContain('No active goals');
  });

  it('excludes SSH workspaces from the fan-out and the picker, with a notice', async () => {
    // The SSH boundary rejects the qualified goals route with 501, so an SSH
    // workspace can never load; it must be skipped, not polled into a
    // permanent load error.
    // SSH 境界はワークスペース指定付きの goals ルートを 501 で拒否するため、SSH ワークスペースは決して読み込めない。
    // ポーリングし続けて恒久的な読み込みエラーにするのではなく、スキップしなければならない。
    // 【補足】問い合わせ対象からも作成先ピッカーからも外し、スキップ件数の通知を出すことを検証する。
    const sshWs = {
      id: 'ws-ssh',
      cwd: '/remote/checkout',
      primary: false,
      trusted: true,
      ssh: { host: 'remote.example', directory: '/remote/checkout' },
    };
    await mount([], {
      workspaces: [primaryWs, sshWs],
      listGoalsByWorkspace: { '': { goals: [], droppedCount: 0 } },
    });

    expect(actions.listGoals).toHaveBeenCalledWith(undefined);
    expect(actions.listGoals).not.toHaveBeenCalledWith('ws-ssh');
    const skipped = document.querySelector('[data-testid="goals-skipped"]');
    expect(skipped).not.toBeNull();
    expect(skipped!.textContent).toContain('1');

    click(findButton('New goal'));
    const options = Array.from(document.querySelector('select')!.options).map(
      (o) => o.value,
    );
    expect(options).toEqual(['/w-primary']);
  });

  // 【補足】複数のワークスペースで取得に失敗した場合、エラー表示に全ワークスペース分のエラーが含まれることを検証する。
  it('names every failing workspace in the load error', async () => {
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      listGoalsImpl: async (workspaceId?: string) => {
        if (workspaceId === undefined) throw new Error('primary down');
        throw new Error('secondary down');
      },
    });

    const alert = document.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('primary down');
    expect(alert!.textContent).toContain('secondary down');
  });

  // 【補足】ディレクトリ名（ベース名）が同じ 2 つのワークスペース（別の場所にある qwen-code のチェックアウト）でも、
  // ピッカーのラベルが区別できる表記になることを検証する。
  it('disambiguates picker labels when two workspaces share a basename', async () => {
    const checkoutA = {
      id: 'ws-a',
      cwd: '/home/me/work/qwen-code',
      primary: true,
      trusted: true,
    };
    const checkoutB = {
      id: 'ws-b',
      cwd: '/home/me/oss/qwen-code',
      primary: false,
      trusted: true,
    };
    await mount([], {
      workspaces: [checkoutA, checkoutB],
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    const labels = Array.from(document.querySelector('select')!.options).map(
      (o) => o.textContent,
    );
    expect(labels[0]).not.toBe(labels[1]);
    expect(labels[0]).toContain('qwen-code');
    expect(labels[1]).toContain('qwen-code');
  });

  // 【補足】各ワークスペースの droppedCount（1 + 2）を合計して警告に表示することを検証する。
  it('sums dropped counts across workspaces', async () => {
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      listGoalsByWorkspace: {
        '': { goals: [], droppedCount: 1 },
        'ws-2': { goals: [], droppedCount: 2 },
      },
    });

    const degraded = document.querySelector('[data-testid="goals-dropped"]');
    expect(degraded).not.toBeNull();
    expect(degraded!.textContent).toContain('3');
  });

  // 【補足】作成フォームのワークスペースピッカーが defaultWorkspaceCwd（App.tsx で選択中のワークスペース）を初期値とし、
  // 別のワークスペースに切り替えて送信すると、その cwd が onCreateGoal の第 2 引数に渡ることを検証する。
  it('offers a workspace picker defaulting to the selected workspace', async () => {
    const onCreateGoal = vi.fn().mockResolvedValue(undefined);
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      defaultWorkspaceCwd: '/w-secondary',
      onCreateGoal,
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    const select = document.querySelector('select');
    expect(select).not.toBeNull();
    expect(select!.value).toBe('/w-secondary');
    expect(Array.from(select!.options).map((o) => o.value)).toEqual([
      '/w-primary',
      '/w-secondary',
    ]);

    setSelect('/w-primary');
    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).toHaveBeenCalledWith('ship it', '/w-primary');
  });

  it('falls back to the primary when the default workspace is not operable', async () => {
    // The untrusted workspace must be IN the list so the trust filter in
    // defaultCreateWorkspaceCwd is actually consulted (a cwd absent from the
    // list would fall back under a raw workspaceList.some() too).
    // 未信頼のワークスペースを一覧に「含めておく」ことで、defaultCreateWorkspaceCwd の信頼フィルターが実際に参照される
    // （一覧に無い cwd なら、単純な workspaceList.some() でもフォールバックしてしまい、フィルターの検証にならない）。
    // 【補足】既定のワークスペースが操作不可（未信頼）なら、ピッカーの初期値はプライマリになることを検証する。
    await mount([], {
      workspaces: [primaryWs, secondaryWs, untrustedWs],
      defaultWorkspaceCwd: '/w-untrusted',
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    expect(document.querySelector('select')!.value).toBe('/w-primary');
  });

  it('never offers an untrusted primary as a create target', async () => {
    // The fan-out keeps the untrusted primary so its listing failure stays
    // loud, but the create path refuses it — the picker must not default to
    // a target every submit would reject. Removing the creatable filter reds
    // this case (options and default would include the untrusted primary).
    // 一覧取得の対象には未信頼のプライマリを残す（取得失敗をはっきり表示するため）が、作成経路はそれを拒否する。
    // したがってピッカーが、送信のたびに拒否される作成先を初期値にしてはいけない。作成可能フィルターを外すと
    // このケースは失敗する（選択肢と初期値に未信頼のプライマリが含まれてしまう）。
    const onCreateGoal = vi.fn().mockResolvedValue(undefined);
    await mount([], {
      workspaces: [{ ...primaryWs, trusted: false }, secondaryWs],
      onCreateGoal,
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    const select = document.querySelector('select');
    expect(Array.from(select!.options).map((o) => o.value)).toEqual([
      '/w-secondary',
    ]);
    expect(select!.value).toBe('/w-secondary');

    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).toHaveBeenCalledWith('ship it', '/w-secondary');
  });

  it('refuses the submit with a visible error when no workspace is creatable', async () => {
    // Every registered workspace is untrusted: the form must not submit
    // undefined into the App's silent no-target path — the user gets the
    // declared refusal instead of a dead button. Removing the guard reds
    // this case (onCreateGoal would be called with undefined).
    // 登録済みワークスペースがすべて未信頼: フォームは undefined を送信して App 側の「作成先なし」の無言の経路に
    // 入ってはいけない。ユーザーには反応しないボタンではなく、明示的な拒否メッセージを見せる。
    // ガードを外すとこのケースは失敗する（onCreateGoal が undefined 付きで呼ばれてしまう）。
    const onCreateGoal = vi.fn().mockResolvedValue(undefined);
    await mount([], {
      workspaces: [{ ...primaryWs, trusted: false }, untrustedWs],
      onCreateGoal,
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'unavailable or untrusted',
    );
  });

  it('refuses the submit when the single advertised workspace is untrusted', async () => {
    // No picker renders in the single-workspace view, but the refusal must
    // still fire: submitting undefined would reach the App's silent
    // no-target path. Narrowing the guard back to isMultiWorkspace reds
    // this case.
    // 単一ワークスペース表示ではピッカーは描画されないが、拒否は同様に発動しなければならない: undefined を送信すると
    // App 側の「作成先なし」の無言の経路に到達してしまう。ガードの条件を isMultiWorkspace に戻して狭めると、このケースは失敗する。
    const onCreateGoal = vi.fn().mockResolvedValue(undefined);
    await mount([], {
      workspaces: [{ ...primaryWs, trusted: false }],
      onCreateGoal,
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    expect(document.querySelector('select')).toBeNull();
    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'unavailable or untrusted',
    );
  });

  it('retires the no-creatable refusal once a creatable target reappears', async () => {
    // The refusal must not outlive its condition: a capabilities refresh
    // that grants trust re-enables the picker, and the stale alert must
    // clear without another submit. Removing the retirement effect reds
    // this case.
    // 拒否メッセージはその条件より長く残ってはいけない: capability の再取得で信頼が付与されるとピッカーが再び有効になり、
    // 古いアラートはもう一度送信しなくても消えなければならない。その解除用の effect を削除すると、このケースは失敗する。
    // 【補足】途中で同じ root に workspaces を変えて再 render し、capability の更新を再現している。
    const onCreateGoal = vi.fn().mockResolvedValue(undefined);
    await mount([], {
      workspaces: [{ ...primaryWs, trusted: false }, untrustedWs],
      onCreateGoal,
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'unavailable or untrusted',
    );

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <GoalsDialog
            onCreateGoal={onCreateGoal}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
            workspaces={[{ ...primaryWs, trusted: false }, secondaryWs]}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector('select')!.value).toBe('/w-secondary');
  });

  it('explains the empty picker inline when nothing is creatable', async () => {
    // The disabled empty picker must carry the reason before any submit,
    // not only after a dead-button click.
    // 無効化された空のピッカーは、反応しないボタンを押した後だけでなく、送信前から理由を示していなければならない。
    await mount([], {
      workspaces: [{ ...primaryWs, trusted: false }, untrustedWs],
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    const hint = document.querySelector('[data-testid="goals-no-creatable"]');
    expect(hint).not.toBeNull();
    expect(hint!.textContent).toContain('unavailable or untrusted');
    expect(document.querySelector('select')!.disabled).toBe(true);
  });

  it('reconciles a vanished selection with the creatable set for control and submit', async () => {
    // A capabilities refresh can drop the selected workspace while the form
    // stays open. Both the rendered select and the submitted cwd must fall
    // back to the default; submitting the vanished cwd reds this case.
    // capability の再取得で、フォームを開いたまま選択中のワークスペースが消えることがある。描画される select と送信される cwd の
    // 両方が既定値にフォールバックしなければならない。消えた cwd を送信すると、このケースは失敗する。
    const thirdWs = {
      id: 'ws-3',
      cwd: '/w-third',
      primary: false,
      trusted: true,
    };
    const onCreateGoal = vi.fn().mockResolvedValue(undefined);
    await mount([], {
      workspaces: [primaryWs, secondaryWs, thirdWs],
      defaultWorkspaceCwd: '/w-secondary',
      onCreateGoal,
      listGoalsByWorkspace: {},
    });

    click(findButton('New goal'));
    expect(document.querySelector('select')!.value).toBe('/w-secondary');

    // The refresh removes the selected workspace; two remain, so the view
    // stays multi-workspace and the form keeps its state.
    // 再取得で選択中のワークスペースが消える。2 つ残るので表示はマルチワークスペースのままで、フォームも状態を保つ。
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <GoalsDialog
            onCreateGoal={onCreateGoal}
            onOpenSession={vi.fn()}
            onError={vi.fn()}
            workspaces={[primaryWs, thirdWs]}
            defaultWorkspaceCwd="/w-secondary"
          />
        </I18nProvider>,
      );
    });
    await flush();

    const select = document.querySelector('select');
    expect(select!.value).toBe('/w-primary');
    expect(Array.from(select!.options).map((o) => o.value)).toEqual([
      '/w-primary',
      '/w-third',
    ]);

    setTextarea('ship it');
    click(findButton('Set goal'));
    await flush();

    expect(onCreateGoal).toHaveBeenCalledWith('ship it', '/w-primary');
  });

  // 【補足】ワークスペースが 1 つだけなら、listGoals は引数なしで 1 回だけ呼ばれ、バッジもピッカーも出ないことを検証する。
  it('shows no picker or badges for a single workspace', async () => {
    const onOpenSession = vi.fn();
    await mount([baseGoal()], { workspaces: [primaryWs], onOpenSession });

    expect(actions.listGoals).toHaveBeenCalledWith();
    expect(actions.listGoals).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="goal-workspace"]')).toBeNull();

    click(findButton('New goal'));
    expect(document.querySelector('select')).toBeNull();
    click(findButton('Cancel'));

    // Untagged badge, but the sole workspace's context still travels with the
    // session open, matching the scheduled-tasks single-project branch.
    // バッジは付かないが、唯一のワークスペースの情報（cwd）はセッションを開くときに引き継がれる。
    // これはスケジュールタスク画面の単一プロジェクト時の分岐と同じ挙動である。
    click(findButton('fix-ci'));
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', '/w-primary');
  });

  // 【補足】ロック表示ではロックされたワークスペース（ws-2）だけに問い合わせ、バッジもピッカーも出さないことを検証する。
  it('lists only the locked workspace, without picker or badges', async () => {
    const onOpenSession = vi.fn();
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      lockedWorkspace: secondaryWs,
      onOpenSession,
      listGoalsByWorkspace: {
        'ws-2': {
          goals: [
            baseGoal({
              sessionId: 's1',
              condition: 'locked goal',
              displayName: null,
            }),
          ],
          droppedCount: 0,
        },
      },
    });

    expect(actions.listGoals).toHaveBeenCalledWith('ws-2');
    expect(actions.listGoals).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('locked goal');
    expect(document.querySelector('[data-testid="goal-workspace"]')).toBeNull();

    click(findButton('New goal'));
    expect(document.querySelector('select')).toBeNull();
    click(findButton('Cancel'));

    // No badge, but the session still opens in the locked workspace's context.
    // バッジは無いが、セッションはロックされたワークスペースのコンテキスト（cwd）で開かれる。
    click(findButton('s1'));
    expect(onOpenSession).toHaveBeenCalledWith('s1', '/w-secondary');
  });

  // 【補足】セカンダリにある Goal のセッション名をクリックすると、そのワークスペースの cwd 付きで開かれることを検証する。
  it('opens a goal session in its own workspace', async () => {
    const onOpenSession = vi.fn();
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      onOpenSession,
      listGoalsByWorkspace: {
        '': { goals: [], droppedCount: 0 },
        'ws-2': {
          goals: [
            baseGoal({
              sessionId: 's1',
              condition: 'secondary goal',
              displayName: 'sec-session',
            }),
          ],
          droppedCount: 0,
        },
      },
    });

    click(findButton('sec-session'));

    expect(onOpenSession).toHaveBeenCalledWith('s1', '/w-secondary');
  });

  // 【補足】既存 Goal の編集時は作成先を選ぶ必要が無いので、ワークスペースピッカーを出さないことを検証する。
  it('shows no workspace picker when editing an existing goal', async () => {
    await mount([], {
      workspaces: [primaryWs, secondaryWs],
      listGoalsByWorkspace: {
        '': { goals: [], droppedCount: 0 },
        'ws-2': {
          goals: [baseGoal({ sessionId: 's1', condition: 'secondary goal' })],
          droppedCount: 0,
        },
      },
    });

    click(document.querySelector('button[aria-label="Edit goal"]'));
    expect(document.querySelector('textarea')).not.toBeNull();
    expect(document.querySelector('select')).toBeNull();
  });
});
