// @vitest-environment jsdom
// 【補足】このファイルの役割: GoalStatusStrip.tsx（セッションの「Goal（目標）」の状態を入力欄上に 1 行で表示する
// ストリップ。ComposerStatusStack.tsx から使われる）と、共有ヘルパー getGoalActiveTimeMs / goalStatusTone /
// hasVisibleGoal のテスト。状態ごとのボタン（編集・一時停止・再開・クリア）の出し分け、トークン・時間・ターン数の
// 予算消費表示、Goals ページへのジャンプボタン、状態ごとの色分け（tone）を検証する。
// 【補足】Goal は「エージェントに長時間・複数ターンで自律的に取り組ませる目標」で、状態はデーモン（サーバー側）が
// 管理し、GoalSnapshotV2 としてクライアントへ送られてくる。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import {
  GoalStatusStrip,
  getGoalActiveTimeMs,
  goalStatusTone,
  hasVisibleGoal,
} from './GoalStatusStrip';

// 【補足】テスト用の GoalSnapshotV2 を作るファクトリ関数。status と、上書きしたいフィールド（overrides）を受け取る。
// active のときだけ activity を 'running' にする。既定値: 経過 4000ms、更新時刻 5000、ターン数 3 など。
// 型 `NonNullable<GoalSnapshotV2['goal']>['status']` は「goal フィールド（null を除く）の status プロパティの型」を
// 取り出すインデックスアクセス型。`Partial<T>` は T の全プロパティを省略可能にした型。
function snapshot(
  status: NonNullable<GoalSnapshotV2['goal']>['status'],
  overrides: Partial<NonNullable<GoalSnapshotV2['goal']>> = {},
): GoalSnapshotV2 {
  return {
    v: 2,
    activity: status === 'active' ? 'running' : 'idle',
    goal: {
      goalId: 'goal-1',
      revision: 2,
      objective: 'ship every surface',
      status,
      evidenceCursor: { recordId: null },
      turnCount: 3,
      activeTimeMs: 4000,
      createdAt: 1000,
      updatedAt: 5000,
      ...overrides,
    },
  };
}

describe('GoalStatusStrip', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】4 つの操作コールバックを vi.fn() のモックで用意して描画し、呼び出し検証のためにそれらを返すヘルパー。
  function render(
    status: NonNullable<GoalSnapshotV2['goal']>['status'],
    overrides: Partial<NonNullable<GoalSnapshotV2['goal']>> = {},
  ) {
    const handlers = {
      onEdit: vi.fn(),
      onPause: vi.fn(),
      onResume: vi.fn(),
      onClear: vi.fn(),
    };
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot(status, overrides)}
            {...handlers}
          />
        </I18nProvider>,
      );
    });
    return handlers;
  }

  it('keeps the goal-status attribute on the outermost element for the stack CSS', () => {
    render('active');
    // 【補足】ストリップの最も外側の要素に data-web-shell-goal-status 属性が付いていることを確認する（以下の英語コメント参照）。
    // ComposerStatusStack.module.css selects `.root > [data-web-shell-goal-status]`
    // and the adjacent-sibling divider, so the attribute must ride on the strip's
    // outermost element. I18nProvider renders no DOM node, so the container's
    // first element child is the strip itself; querySelector would match at any
    // depth and miss an extra wrapper that breaks the direct-child contract.
    // 日本語
    // ComposerStatusStack.module.css は `.root > [data-web-shell-goal-status]` と隣接兄弟セレクタによる区切り線で
    // この属性を選択するので、属性はストリップの最も外側の要素に付いている必要がある。I18nProvider は DOM ノードを
    // 描画しないので、container の最初の子要素がストリップそのものになる。querySelector だと任意の深さで一致してしまい、
    // 直接の子という前提を壊す余分なラッパーが挟まっても検出できない。
    const strip = container.firstElementChild as HTMLElement | null;
    expect(strip?.getAttribute('data-testid')).toBe('goal-status-strip');
    expect(strip?.hasAttribute('data-web-shell-goal-status')).toBe(true);
  });

  // 【補足】active な Goal では状態文言と目的文が表示され、編集・一時停止・クリアの各ボタンが対応するコールバックを呼ぶこと、
  // 再開ボタンは出ないことを確認する。
  it('shows pause for an active Goal and wires actions', () => {
    const handlers = render('active');
    expect(container.textContent).toContain('In progress');
    expect(container.textContent).toContain('ship every surface');

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Edit goal"]')!
        .click();
      container
        .querySelector<HTMLButtonElement>('[aria-label="Pause goal"]')!
        .click();
      container
        .querySelector<HTMLButtonElement>('[aria-label="Clear goal"]')!
        .click();
    });

    expect(handlers.onEdit).toHaveBeenCalledOnce();
    expect(handlers.onPause).toHaveBeenCalledOnce();
    expect(handlers.onClear).toHaveBeenCalledOnce();
    expect(container.querySelector('[aria-label="Resume goal"]')).toBeNull();
  });

  // 【補足】blocked（ブロックされて停止）のような再開可能な停止状態では再開ボタンを出し一時停止ボタンを出さないこと、
  // complete（完了）になったらストリップ自体を表示しないことを確認する。
  it('shows resume for recoverable stopped states and hides completed Goals', () => {
    render('blocked');
    expect(
      container.querySelector('[aria-label="Resume goal"]'),
    ).not.toBeNull();
    expect(container.querySelector('[aria-label="Pause goal"]')).toBeNull();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot('complete')}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="goal-status-strip"]'),
    ).toBeNull();
  });

  // 【補足】limitKind が 'evidence_catalog'（エビデンス目録の上限超過）で usage_limited になった Goal でも再開ボタンを出すことを確認する。
  it('offers resume for an evidence-limited Goal', () => {
    const limited = snapshot('usage_limited');
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={{
              ...limited,
              goal: { ...limited.goal!, limitKind: 'evidence_catalog' },
            }}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[aria-label="Resume goal"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="goal-status-strip"]'),
    ).not.toBeNull();
  });

  it('offers resume for a Goal evidence-limited before `limitKind` existed', () => {
    // The sentinel prose shipped before the `limitKind` field did, so a Goal
    // persisted in that window restores as `usage_limited` with no `limitKind`
    // at all. The strip does not parse the prose -- resumability is decided by
    // status alone -- so one representative sentinel is enough here.
    // 日本語
    // 定型の理由文（sentinel prose）は `limitKind` フィールドより先にリリースされたため、その期間に永続化された Goal は
    // `limitKind` を一切持たない `usage_limited` として復元される。ストリップは理由文を解析しない
    // （再開可否は status だけで決まる）ので、代表的な定型文 1 つで十分である。
    const limited = snapshot('usage_limited');
    const lastReason =
      'The current Goal revision exceeded the bounded evidence catalog. Automatic retries cannot recover. Edit or replace the Goal before resuming it.';
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={{ ...limited, goal: { ...limited.goal!, lastReason } }}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[aria-label="Resume goal"]'),
    ).not.toBeNull();
  });

  it('still offers resume for an ordinary usage-limited stop', () => {
    // Reverse control for the test above: operational stops carry prose in
    // `lastReason` too and the reducer resumes them, so the fallback must not
    // widen into "any usage_limited Goal with a reason".
    // 日本語
    // 上のテストに対する逆向きの対照テスト: 運用上の停止（例: レート制限）も `lastReason` に文章を持ち、
    // リデューサーはそれを再開する。したがってフォールバックが「理由付きの usage_limited Goal なら何でも」へと
    // 広がってはならない。
    const limited = snapshot('usage_limited');
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={{
              ...limited,
              goal: {
                ...limited.goal!,
                lastReason: 'The provider rate-limited this account.',
              },
            }}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[aria-label="Resume goal"]'),
    ).not.toBeNull();
  });

  // 【補足】active のときだけ「保存済み経過時間 + (現在時刻 − 最終更新時刻)」を加算することを確認する。
  // 例: 4000 + (8000 − 5000) = 7000。paused なら保存済みの 4000 のまま。
  it('adds current active time only while active', () => {
    expect(getGoalActiveTimeMs(snapshot('active'), 8000)).toBe(7000);
    expect(getGoalActiveTimeMs(snapshot('paused'), 8000)).toBe(4000);
  });

  // 【補足】以下 5 テストはトークン消費の表示。予算ありなら「使用量 / 予算 tokens」（k / M 単位で短縮）、
  // 予算なしなら使用量のみ、まだ 1 ターンも課金されていない（0）なら非表示、
  // 古いデーモン（フィールド自体を送らない）なら非表示、停止中の Goal でも消費量は表示し続けることを確認する。
  it('shows spend against the budget once a turn has billed', () => {
    render('active', { tokensUsed: 1_234, tokenBudget: 30_000_000 });

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]')
        ?.textContent,
    ).toBe('1.2k / 30.0M tokens');
  });

  it('shows spend alone when the Goal has no budget', () => {
    render('active', { tokensUsed: 1_234 });

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]')
        ?.textContent,
    ).toBe('1.2k tokens');
  });

  it('shows nothing for a Goal that has not billed a turn', () => {
    render('active', { tokensUsed: 0, tokenBudget: 30_000_000 });

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]'),
    ).toBeNull();
  });

  it('shows nothing for a daemon that does not report spend', () => {
    // An older daemon's snapshot carries neither field. （古いデーモンのスナップショットにはどちらのフィールドも無い。）
    render('active');

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]'),
    ).toBeNull();
  });

  it('keeps showing what a stopped Goal spent', () => {
    render('paused', { tokensUsed: 2_500_000, tokenBudget: 30_000_000 });

    expect(
      container.querySelector('[data-testid="goal-active-tokens"]')
        ?.textContent,
    ).toBe('2.5M / 30.0M tokens');
  });

  // 【補足】アクティブ時間の表示。上限（activeTimeBudgetMs）があれば「経過 / 上限」、無ければ経過時間のみ。
  // 723_000ms = 12 分 3 秒、1_800_000ms = 30 分。数値中の `_` は読みやすさのための区切り（Java と同じ）。
  it('shows active time against its ceiling when the Goal has one', () => {
    render('paused', { activeTimeMs: 723_000, activeTimeBudgetMs: 1_800_000 });

    expect(
      container.querySelector('[data-testid="goal-active-elapsed"]')
        ?.textContent,
    ).toBe('12m 3s / 30m 0s');
  });

  it('shows active time alone when the Goal has no time ceiling', () => {
    render('paused', { activeTimeMs: 723_000 });

    expect(
      container.querySelector('[data-testid="goal-active-elapsed"]')
        ?.textContent,
    ).toBe('12m 3s');
  });

  // 【補足】ターン数の表示。上限（turnBudget）があり、かつ 1 ターン以上終わっている場合だけ「完了数 / 上限 turns」を出す。
  it('shows finished turns against the turn ceiling', () => {
    render('active', { turnCount: 3, turnBudget: 20 });

    expect(
      container.querySelector('[data-testid="goal-active-turns"]')?.textContent,
    ).toBe('3 / 20 turns');
  });

  it('shows no turn figure without a turn ceiling, or before a turn finishes', () => {
    render('active', { turnCount: 3 });
    expect(
      container.querySelector('[data-testid="goal-active-turns"]'),
    ).toBeNull();

    render('active', { turnCount: 0, turnBudget: 20 });
    expect(
      container.querySelector('[data-testid="goal-active-turns"]'),
    ).toBeNull();
  });

  // 【補足】チェックポイント失敗の連続回数は、古いデーモンが値を入れて送ってきても表示しない（表示仕様から外れた項目）ことを確認する。
  it('shows no checkpoint streak, even for a snapshot an older daemon filled in', () => {
    render('active', {
      checkpointStalls: 2,
      lastCheckpointFailure: 'Error: provider failed',
    });

    expect(
      container.querySelector('[data-testid="goal-checkpoint-stalls"]'),
    ).toBeNull();
  });

  // 【補足】onOpenGoals を渡すと Goals ページを開くボタンが出て、クリックでコールバックが呼ばれることを確認する。
  it('opens the goals page when the affordance is wired', () => {
    const onOpenGoals = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot('active')}
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
            onOpenGoals={onOpenGoals}
          />
        </I18nProvider>,
      );
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-open-goals"]',
    );
    expect(button).not.toBeNull();
    // Navigation wears the link cue, not the grey control class: the blue
    // tint itself is painted-proofed in the goals E2E; here pin the class
    // wiring so dropping it reds a unit case too.
    // 日本語
    // ナビゲーションはグレーの操作ボタン用クラスではなくリンク風の見た目を使う。青い色味そのものは
    // Goals の E2E テストで実際の描画として検証済みなので、ここではクラスの付与だけを固定し、
    // それが外れたら単体テストでも失敗（赤）になるようにしている。
    expect(button!.className).toContain('goalsAction');
    act(() => button!.click());
    expect(onOpenGoals).toHaveBeenCalledOnce();
  });

  // 【補足】onOpenGoals が無い（ページが使えない）場合はジャンプボタンを出さないことを確認する。
  it('hides the goals-page affordance when the page is unavailable', () => {
    render('active');

    expect(
      container.querySelector('[data-testid="goal-open-goals"]'),
    ).toBeNull();
  });

  it('keeps the Goals jump enabled while a control is in flight', () => {
    // Navigation is not a control: the busy gate that locks edit/pause/
    // clear must never lock the jump to the Goals page.
    // 日本語
    // ナビゲーションは操作（コントロール）ではない: 編集・一時停止・クリアをロックする busy 状態のゲートが、
    // Goals ページへのジャンプまでロックしてはならない。
    // 【補足】busy は「操作リクエストをサーバーへ送信中」を表し、二重送信を防ぐために操作ボタンを無効化する。
    const onOpenGoals = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GoalStatusStrip
            snapshot={snapshot('active')}
            busy
            onEdit={vi.fn()}
            onPause={vi.fn()}
            onResume={vi.fn()}
            onClear={vi.fn()}
            onOpenGoals={onOpenGoals}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Edit goal"]')
        ?.disabled,
    ).toBe(true);
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="goal-open-goals"]',
    );
    expect(button?.disabled).toBe(false);
    act(() => button!.click());
    expect(onOpenGoals).toHaveBeenCalledOnce();
  });

  // 【補足】状態テキストに data-status（running / attention など）が付き、CSS で色分けされることを確認する。
  it('tones the status text by lifecycle state', () => {
    render('active');
    expect(container.querySelector('[data-status="running"]')).not.toBeNull();

    render('paused');
    expect(container.querySelector('[data-status="attention"]')).not.toBeNull();
  });

  // 【補足】Goal の全状態が共通の状態色（running / attention / done）のどれかに対応付けられることを確認する。
  it('maps every lifecycle state onto the shared status tones', () => {
    expect(goalStatusTone('active')).toBe('running');
    expect(goalStatusTone('paused')).toBe('attention');
    expect(goalStatusTone('blocked')).toBe('attention');
    expect(goalStatusTone('usage_limited')).toBe('attention');
    expect(goalStatusTone('complete')).toBe('done');
  });

  it('hides only absent and completed goals from the list-facing surfaces', () => {
    // The strip, the sidebar reservation and the marker guard all read this
    // one predicate, so every non-complete state must stay visible.
    // 日本語
    // ストリップ、サイドバーの表示枠確保、マーカーのガードはすべてこの 1 つの判定関数を参照するので、
    // complete 以外の状態はすべて表示対象のままでなければならない。
    for (const status of [
      'active',
      'paused',
      'blocked',
      'usage_limited',
    ] as const) {
      expect(hasVisibleGoal({ status })).toBe(true);
    }
    expect(hasVisibleGoal({ status: 'complete' })).toBe(false);
    expect(hasVisibleGoal(null)).toBe(false);
    expect(hasVisibleGoal(undefined)).toBe(false);
  });
});
