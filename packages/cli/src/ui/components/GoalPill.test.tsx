/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Config,
  GoalRuntime,
  GoalSnapshotV2,
  GoalStateCause,
} from '@qwen-code/qwen-code-core';
import { ConfigContext } from '../contexts/ConfigContext.js';
import {
  GoalPill,
  useFooterGoalState,
  type GoalPillProps,
} from './GoalPill.js';

// 【補足】このファイルの役割: GoalPill（/goal コマンドで設定した「ゴール」の状態を
// フッターに小さく表示するピル）と、その状態を Config から購読するフック
// useFooterGoalState の単体テスト。ゴールはエージェントに長期目標を与え、複数ターンにわたって
// 自律的に作業させる機能で、状態（active / paused / blocked 等）・経過時間・トークン消費量を表示する。
// 検証観点: 状態ごとの表示文言、経過時間とトークン消費量の書式、停止中は時計が止まること、
// セッション切り替え時の購読（subscribe）のやり直し。

// 【補足】テスト内の「現在時刻」（ミリ秒）。vi.setSystemTime(NOW) で Date.now() を固定する。
// 下の snapshot() は updatedAt=7_000・activeTimeMs=2_000 なので、
// active 中の経過時間は 2 秒 + (10 秒 − 7 秒) = 5 秒 となり、表示は「(5s)」になる。
const NOW = 10_000;

// 【補足】ゴール状態のスナップショット（GoalSnapshotV2）を作るテストデータビルダー。
// status はゴールのライフサイクル状態、activity はその瞬間の動作（idle / running / verifying）。
// NonNullable<GoalSnapshotV2['goal']>['status'] は「goal が null でないときの status の型」を
// 型から取り出す書き方（インデックスアクセス型）。
function snapshot(
  status: NonNullable<GoalSnapshotV2['goal']>['status'],
  activity: GoalSnapshotV2['activity'] = 'idle',
  overrides: Partial<NonNullable<GoalSnapshotV2['goal']>> = {},
): GoalSnapshotV2 {
  return {
    v: 2,
    activity,
    goal: {
      goalId: 'goal-1',
      revision: 1,
      objective: 'finish the refactor',
      status,
      evidenceCursor: { recordId: null },
      turnCount: 3,
      activeTimeMs: 2_000,
      tokensUsed: 0,
      createdAt: 1_000,
      updatedAt: 7_000,
      ...overrides,
    },
  };
}

const noGoalSnapshot: GoalSnapshotV2 = {
  v: 2,
  activity: 'idle',
  goal: null,
};

function renderPill(props: GoalPillProps) {
  return render(<GoalPill {...props} />);
}

// 【補足】GoalRuntime（ゴール状態を保持し、変更を購読者に通知する core 側のオブジェクト）の
// 簡易フェイク。getSnapshot で現在値を返し、subscribe で登録したリスナーに emit() で新しい値を
// 配信する（Observer パターン）。subscribe の戻り値は購読解除関数で、呼ばれたことを
// unsubscribe モックで記録する。structuredClone は深いコピーで、本物同様に毎回別オブジェクトを返す。
function createRuntime(initial: GoalSnapshotV2) {
  let current = initial;
  const listeners = new Set<
    (value: GoalSnapshotV2, cause?: GoalStateCause) => void
  >();
  const unsubscribe = vi.fn();
  const runtime = {
    getSnapshot: () => structuredClone(current),
    subscribe: (
      listener: (value: GoalSnapshotV2, cause?: GoalStateCause) => void,
    ) => {
      listeners.add(listener);
      return () => {
        unsubscribe();
        listeners.delete(listener);
      };
    },
  } as GoalRuntime;
  return {
    runtime,
    unsubscribe,
    emit(next: GoalSnapshotV2) {
      current = next;
      for (const listener of listeners) listener(structuredClone(next));
    },
  };
}

// 【補足】useFooterGoalState フックを実際に使う最小のテスト用コンポーネント。
// フックはコンポーネント内でしか呼べないため、このような「プローブ」を用意する。
const GoalProbe = () => {
  const goalState = useFooterGoalState();
  return goalState ? <GoalPill snapshot={goalState} /> : <Text />;
};

describe('GoalPill', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】状態ごとの表示文言の表形式テスト。ゴールなし・完了（complete）では何も表示しない。
  // 期待どおりの文言が出ること、かつピルが狭いフッターに収まるよう、ゴールの本文
  // （objective）やターン数は表示しないことも確認する。
  it.each([
    ['no goal', noGoalSnapshot, ''],
    ['active and idle', snapshot('active', 'idle'), '◎\uFE0E /goal active'],
    [
      'active and running',
      snapshot('active', 'running'),
      '◎\uFE0E /goal active',
    ],
    [
      'active and verifying',
      snapshot('active', 'verifying'),
      '○\uFE0E /goal checking',
    ],
    ['paused', snapshot('paused'), '! /goal paused'],
    ['blocked', snapshot('blocked'), '✖\uFE0E /goal blocked'],
    ['usage limited', snapshot('usage_limited'), '! /goal usage limited'],
    ['complete', snapshot('complete'), ''],
  ])('renders accessible lifecycle text for %s', (_name, value, expected) => {
    vi.setSystemTime(NOW);
    const { lastFrame, unmount } = renderPill({ snapshot: value });

    if (expected) {
      expect(lastFrame()).toContain(expected);
      expect(lastFrame()).not.toContain('finish the refactor');
      expect(lastFrame()).not.toContain('turn');
    } else {
      expect(lastFrame()).toBe('');
    }
    // Active snapshots start a real elapsed-time interval; unmount clears it.
    // active のスナップショットは経過時間を更新する実タイマー（setInterval）を開始するので、
    // unmount でそれを解除する（解除しないとテスト終了後もタイマーが残る）。
    unmount();
  });

  // 【補足】保存済みの稼働時間（2 秒）に、最終更新から現在までの稼働区間（3 秒）を足して
  // 5 秒と表示することを確認する。
  it('adds the current active span to persisted active time', () => {
    vi.setSystemTime(NOW);
    const { lastFrame, unmount } = renderPill({
      snapshot: snapshot('active', 'running'),
    });

    expect(lastFrame()).toContain('(5s)');
    unmount();
  });

  // 【補足】以下 2 件: トークン消費量の表示。予算（tokenBudget）があれば「消費/予算」
  // （1.2k/30.0m: k=千、m=百万）、なければ消費量だけを表示する。
  it('shows spend against the budget once a turn has billed', () => {
    vi.setSystemTime(NOW);
    const { lastFrame, unmount } = renderPill({
      snapshot: snapshot('active', 'running', {
        tokensUsed: 1_234,
        tokenBudget: 30_000_000,
      }),
    });

    expect(lastFrame()).toContain('(5s · 1.2k/30.0m)');
    unmount();
  });

  it('shows spend alone when the Goal has no budget', () => {
    vi.setSystemTime(NOW);
    const { lastFrame, unmount } = renderPill({
      snapshot: snapshot('active', 'running', { tokensUsed: 1_234 }),
    });

    expect(lastFrame()).toContain('(5s · 1.2k)');
    unmount();
  });

  it('shows no figures for a Goal that has not billed a turn', () => {
    // A fresh Goal reading `0/30.0m` says nothing the status has not, and
    // the pill sits in a footer with little room to say it.
    // 始まったばかりのゴールで `0/30.0m` と出しても状態表示以上の情報はなく、
    // しかもピルは余白の少ないフッターに置かれる。だから消費 0 の間は数値を出さない。
    vi.setSystemTime(NOW);
    const { lastFrame, unmount } = renderPill({
      snapshot: snapshot('active', 'running', { tokenBudget: 30_000_000 }),
    });

    expect(lastFrame()).toContain('(5s)');
    expect(lastFrame()).not.toContain('30.0m');
    unmount();
  });

  // 【補足】停止（paused）したゴールでも、消費量と予算の表示は残ることを確認する。
  it('keeps showing what a stopped Goal spent', () => {
    vi.setSystemTime(NOW);
    const { lastFrame, unmount } = renderPill({
      snapshot: snapshot('paused', 'idle', {
        tokensUsed: 2_500_000,
        tokenBudget: 30_000_000,
      }),
    });

    expect(lastFrame()).toContain('(2s · 2.5m/30.0m)');
    unmount();
  });

  // 【補足】paused 中は実時間（wall clock）が 60 秒進んでも経過時間が 2 秒のまま止まること。
  // 停止中も時計が進むと、ゴールにかかった時間を誤って多く見せてしまう。
  it('keeps paused elapsed time frozen while wall clock advances', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const paused = snapshot('paused');
    const { lastFrame, rerender } = renderPill({ snapshot: paused });
    expect(lastFrame()).toContain('(2s)');

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    rerender(<GoalPill snapshot={paused} />);

    expect(lastFrame()).toContain('(2s)');
    expect(lastFrame()).not.toContain('1m');
  });

  // 【補足】useFooterGoalState の購読ライフサイクルの検証。手順:
  //   1. session-1 の runtime を購読し、emit された変更（active → checking）が表示に反映される
  //   2. セッション ID と runtime を session-2 に切り替えて再描画すると、
  //      古い購読が 1 回だけ解除され、新しい runtime の状態（paused）が表示される
  //   3. 古い runtime から emit しても、もう表示は変わらない（購読漏れ・古い状態の混入がない）
  //   4. unmount で新しい購読も解除される（メモリリーク防止）
  // `as unknown as Config` は、必要なメソッドだけ持つオブジェクトを Config 型として扱う二段キャスト。
  it('subscribes once and re-subscribes when Config changes sessions', () => {
    const first = createRuntime(snapshot('active', 'running'));
    const second = createRuntime(snapshot('paused'));
    let sessionId = 'session-1';
    let runtime = first.runtime;
    const config = {
      getSessionId: () => sessionId,
      getGoalRuntime: () => runtime,
    } as unknown as Config;
    const tree = () => (
      <ConfigContext.Provider value={config}>
        <GoalProbe />
      </ConfigContext.Provider>
    );
    const { lastFrame, rerender, unmount } = render(tree());
    expect(lastFrame()).toContain('/goal active');
    act(() => first.emit(snapshot('active', 'verifying')));
    expect(lastFrame()).toContain('/goal checking');

    sessionId = 'session-2';
    runtime = second.runtime;
    rerender(tree());

    expect(first.unsubscribe).toHaveBeenCalledOnce();
    expect(lastFrame()).toContain('/goal paused');
    act(() => first.emit(snapshot('blocked')));
    expect(lastFrame()).toContain('/goal paused');

    unmount();
    expect(second.unsubscribe).toHaveBeenCalledOnce();
  });
});
