/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /goal（エージェントに達成条件を与えて自律的に作業を繰り返させる機能）の
// 状態カードを描画する GoalStatusMessage.tsx のテスト。HistoryItemDisplay.tsx から呼ばれる。
// 入力は 2 形式あり、両方を検証する:
// - 旧形式（legacy）: kind / condition / iterations などの個別 props
// - 新形式（V2）: core が作る GoalSnapshotV2（goal の状態・ターン数・稼働時間・トークン使用量・予算）
// 主な検証内容: 状態ごとのアイコンとタイトル、判定理由（Judge/Reason）の表示、ターン/時間/トークンの
// 予算表示、制御文字の除去（端末インジェクション対策）、テーマ色の割り当て。
import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import type { GoalSnapshotV2 } from '@qwen-code/qwen-code-core';
import { GOAL_STATUS_KINDS, MessageType } from '../../types.js';
import { theme } from '../../semantic-colors.js';
import { GoalStatusMessage, goalCardThemeColor } from './GoalStatusMessage.js';

// 【補足】テスト用の GoalSnapshotV2 を作るファクトリ。既定では 4 ターン・稼働 12 秒・トークン 0。
// `NonNullable<GoalSnapshotV2['goal']>['status']` は「goal（null/undefined を除いた型）の status の型」を
// 取り出す型演算。lastReason は指定されたときだけスプレッド構文（...）でプロパティを追加する。
function snapshot(
  status: NonNullable<GoalSnapshotV2['goal']>['status'],
  activity: GoalSnapshotV2['activity'] = 'idle',
  lastReason?: string,
  overrides: Partial<NonNullable<GoalSnapshotV2['goal']>> = {},
): GoalSnapshotV2 {
  return {
    v: 2,
    activity,
    goal: {
      goalId: 'goal-1',
      revision: 2,
      objective: 'finish the refactor',
      status,
      evidenceCursor: { recordId: 'record-1' },
      turnCount: 4,
      activeTimeMs: 12_000,
      tokensUsed: 0,
      createdAt: 1_000,
      updatedAt: 13_000,
      ...(lastReason ? { lastReason } : {}),
      ...overrides,
    },
  };
}

describe('<GoalStatusMessage />', () => {
  // 【補足】React.memo でラップされていることを内部シンボル $$typeof で確認する。
  // 履歴（scrollback）内のカードが毎回再描画されると重くなるのを防ぐため。
  it('is wrapped in React.memo to avoid unnecessary scrollback rerenders', () => {
    expect(
      (GoalStatusMessage as unknown as { $$typeof?: symbol }).$$typeof,
    ).toBe(Symbol.for('react.memo'));
  });

  // 【補足】「checking」はゴール達成かどうかを判定役（judge。別の LLM 呼び出し）が確認中の状態。
  // judge が未達成と判断した理由を表示することで、ユーザーが進捗を理解できる。
  it('shows the goal and judge reason on checking cards', () => {
    const { lastFrame } = render(
      <GoalStatusMessage
        kind="checking"
        condition="finish the refactor"
        iterations={2}
        lastReason="tests are still failing"
      />,
    );

    const output = lastFrame();
    expect(output).toContain('Goal check');
    expect(output).toContain('turn 2');
    expect(output).toContain('Goal: finish the refactor');
    expect(output).toContain('Judge: tests are still failing');
  });

  it('shows impossible goals as failed terminal cards', () => {
    const { lastFrame } = render(
      <GoalStatusMessage
        kind="failed"
        condition="merge a nonexistent branch"
        iterations={2}
        durationMs={12_000}
        lastReason="the remote branch does not exist"
      />,
    );

    const output = lastFrame();
    expect(output).toContain('✖');
    expect(output).toContain('Goal could not be achieved');
    expect(output).toContain('2 turns');
    expect(output).toContain('Goal: merge a nonexistent branch');
    expect(output).toContain('Last check: the remote branch does not exist');
  });

  // 【補足】旧形式の kind の候補一覧が増減していないことを固定するテスト。保存済みセッションの
  // 履歴を再表示するときの互換性を守るため、勝手に値を追加・削除できないようにしている。
  it('keeps the legacy GoalStatusKind union closed', () => {
    expect(GOAL_STATUS_KINDS).toEqual([
      'set',
      'achieved',
      'cleared',
      'failed',
      'aborted',
      'paused',
      'checking',
    ]);
    expect(MessageType.GOAL_STATE).toBe('goal_state');
  });

  it('renders legacy pause as a non-terminal paused card', () => {
    const { lastFrame } = render(
      <GoalStatusMessage
        kind="paused"
        condition="finish the refactor"
        iterations={2}
        durationMs={12_000}
      />,
    );

    const output = lastFrame();
    expect(output).toContain('Goal paused');
    expect(output).not.toContain('Goal aborted');
  });

  // 【補足】V2 の各状態（status と activity の組み合わせ）が、それぞれ決まったアイコンとタイトルの
  // カードとして描画されることを表形式（it.each）でまとめて確認する。
  // 各行は [テスト名に入る状態名, スナップショット, 期待アイコン, 期待タイトル]。
  it.each([
    ['active', snapshot('active', 'running'), '◎', 'Goal running'],
    ['verifying', snapshot('active', 'verifying'), '○', 'Goal checking'],
    [
      'paused',
      snapshot('paused', 'idle', 'paused by the user'),
      '!',
      'Goal paused',
    ],
    [
      'blocked',
      snapshot('blocked', 'idle', 'approval is required'),
      '✖',
      'Goal blocked',
    ],
    [
      'usage limited',
      snapshot('usage_limited', 'idle', 'provider quota reached'),
      '!',
      'Goal usage limited',
    ],
    [
      'complete',
      snapshot('complete', 'idle', 'all acceptance checks passed'),
      '✓',
      'Goal complete',
    ],
  ])('renders v2 %s state as a lifecycle card', (_name, value, icon, title) => {
    const { lastFrame } = render(<GoalStatusMessage snapshot={value} />);

    const output = lastFrame();
    expect(output).toContain(icon);
    expect(output).toContain(title);
    expect(output).toContain('Goal: finish the refactor');
    expect(output).toContain('4 turns');
    expect(output).toContain('12s');
    if (value.goal?.lastReason) {
      expect(output).toContain(`Reason: ${value.goal.lastReason}`);
    }
  });

  // 【補足】予算（上限）が設定されていれば「使用量/上限」、無ければ使用量だけを表示する。
  // 各行は [ターン数, ターン予算, 稼働時間ms, 稼働時間予算ms, 期待文字列]。1 ターンなら単数形 'turn'。
  it.each([
    [3, 20, 723_000, 1_800_000, '3/20 turns · 12m 3s/30m'],
    [1, 20, 0, undefined, '1/20 turns'],
    [1, 1, 0, undefined, '1/1 turn'],
    [3, undefined, 723_000, undefined, '3 turns · 12m 3s'],
  ])(
    'shows turn and active-time budgets (%s/%s)',
    (turnCount, turnBudget, activeTimeMs, activeTimeBudgetMs, expected) => {
      const { lastFrame } = render(
        <GoalStatusMessage
          snapshot={snapshot('paused', 'idle', undefined, {
            turnCount,
            turnBudget,
            activeTimeMs,
            activeTimeBudgetMs,
          })}
        />,
      );
      expect(lastFrame()).toContain(expected);
    },
  );

  // 【補足】まだ 1 ターンも実行していない（使用量 0）なら、予算だけ表示しても意味がないので出さない。
  it('hides unused turn and active-time budgets', () => {
    const { lastFrame } = render(
      <GoalStatusMessage
        snapshot={snapshot('active', 'idle', undefined, {
          turnCount: 0,
          turnBudget: 20,
          activeTimeMs: 0,
          activeTimeBudgetMs: 1_800_000,
        })}
      />,
    );
    expect(lastFrame()).not.toContain('turns');
    expect(lastFrame()).not.toContain('/30m');
  });

  // 【補足】トークン使用量は k/m 単位に丸めて「使用量/予算 tokens」と表示する（1,234 → 1.2k）。
  it('reports spend against the budget on a lifecycle card', () => {
    const { lastFrame } = render(
      <GoalStatusMessage
        snapshot={snapshot('active', 'running', undefined, {
          tokensUsed: 1_234,
          tokenBudget: 30_000_000,
        })}
      />,
    );

    expect(lastFrame()).toContain('4 turns · 12s · 1.2k/30.0m tokens');
  });

  it('reports spend alone when the Goal has no budget', () => {
    const { lastFrame } = render(
      <GoalStatusMessage
        snapshot={snapshot('paused', 'idle', undefined, {
          tokensUsed: 1_234,
        })}
      />,
    );

    expect(lastFrame()).toContain('1.2k tokens');
    expect(lastFrame()).not.toContain('1.2k/');
  });

  it('says nothing about spend before a turn has billed', () => {
    const { lastFrame } = render(
      <GoalStatusMessage
        snapshot={snapshot('active', 'running', undefined, {
          tokenBudget: 30_000_000,
        })}
      />,
    );

    expect(lastFrame()).toContain('4 turns · 12s');
    expect(lastFrame()).not.toContain('tokens');
  });

  it('never writes control characters from a stop reason to the terminal', () => {
    // A pause reason can embed a raw provider error.
    // 一時停止の理由には、プロバイダー（LLM API）の生のエラー文が含まれることがある。
    // 【補足】'\u001b]52;...' は OSC 52（端末のクリップボード書き込み）シーケンス。
    // そのまま出力すると端末を操作されうるので、制御文字（\r や BEL）が除去されることを確認する。
    const { lastFrame } = render(
      <GoalStatusMessage
        snapshot={snapshot(
          'paused',
          'idle',
          'paused\r\u001b]52;c;ZXh0cmFjdGVk\u0007 by user',
        )}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Reason: paused');
    expect(frame).not.toContain('\r');
    expect(frame).not.toContain('\u0007');
  });

  it('says nothing about checkpoints on a healthy card', () => {
    const { lastFrame } = render(
      <GoalStatusMessage snapshot={snapshot('active', 'running')} />,
    );

    expect(lastFrame()).not.toContain('Checkpoint');
  });

  it('leaves the legacy card without spend it cannot know', () => {
    // The legacy props carry an iteration count and nothing else; there is no
    // record behind them to read a spend off.
    // 旧形式の props は反復回数しか持たず、使用量を読み取る元の記録が存在しない。
    // （だからトークン数を推測で表示してはいけない。）
    const { lastFrame } = render(
      <GoalStatusMessage kind="set" condition="finish the refactor" />,
    );

    expect(lastFrame()).not.toContain('tokens');
  });

  // 【補足】goal-card-view.ts が返す抽象的な色名（secondary/accent/...）を、実際のテーマ色に
  // 対応付ける goalCardThemeColor() のテスト。
  it('maps every palette slot of a card view to its theme colour', () => {
    expect({
      secondary: goalCardThemeColor('secondary'),
      accent: goalCardThemeColor('accent'),
      warning: goalCardThemeColor('warning'),
      error: goalCardThemeColor('error'),
      success: goalCardThemeColor('success'),
    }).toEqual({
      secondary: theme.text.secondary,
      accent: theme.text.accent,
      warning: theme.status.warning,
      error: theme.status.error,
      success: theme.status.success,
    });
    // Five slots, five colours: no two states may look alike.
    // 5 つの枠に 5 色: どの 2 つの状態も同じ見た目になってはいけない。
    expect(
      new Set([
        theme.text.secondary,
        theme.text.accent,
        theme.status.warning,
        theme.status.error,
        theme.status.success,
      ]).size,
    ).toBe(5);
  });
});
