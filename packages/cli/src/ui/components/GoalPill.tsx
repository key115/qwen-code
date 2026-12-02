/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useState } from 'react';
import { Text } from 'ink';
import { elapsedActiveTime } from '@qwen-code/qwen-code-core/goals/goal-reducer.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { GoalSnapshotV2 } from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import type { GoalRuntime } from '@qwen-code/qwen-code-core/goals/goal-runtime.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { formatTokenCount } from '../statusLinePresets.js';

// 【補足】このファイルの役割: /goal（ゴールを与えて、達成まで AI に自律的にターンを続けさせる機能）の
// 現在状態をフッター右側に「◎ /goal active (3m · 12.3k/50k)」のようなピルで表示する。
// - useFooterGoalState(): core の GoalRuntime（packages/core/src/goals/goal-runtime.ts）を購読し、最新スナップショットを返すフック
// - isLiveGoalSnapshot(): 表示すべき（完了以外の状態の）ゴールがあるか
// - GoalPill: 状態ごとのアイコン・色・経過時間・トークン消費を描画
// 主な呼び出し元: components/Footer.tsx。

// 【補足】active の間、経過時間表示を更新する間隔（1 秒）。
const ELAPSED_REFRESH_MS = 1000;

/**
 * The Goal's spend against the window it is allowed, or nothing.
 *
 * A Goal that has not billed a turn yet shows no figures rather than a
 * reassuring `0/30.0m`: the pill sits in a footer with little room, and a
 * zero says nothing the status has not already said. A Goal with no budget
 * shows what it has spent, since that is the whole of what is known.
 *
 * 日本語
 * ゴールが許された枠（予算）に対する消費量。表示するものが無ければ空文字。
 *
 * まだ 1 ターンも課金されていないゴールは、安心させるような `0/30.0m` ではなく何も数字を出さない:
 * ピルは余白の少ないフッターにあり、ゼロは状態表示がすでに伝えている以上のことを何も言わないから。
 * 予算の無いゴールは消費量だけを表示する。分かっていることはそれで全部だから。
 * 【補足】例: tokensUsed=12300, tokenBudget=50000 → "12.3k/50k" のような表記（formatTokenCount による）。
 */
function formatSpend(goal: NonNullable<GoalSnapshotV2['goal']>): string {
  if (goal.tokensUsed <= 0) return '';
  const used = formatTokenCount(goal.tokensUsed);
  return goal.tokenBudget === undefined
    ? used
    : `${used}/${formatTokenCount(goal.tokenBudget)}`;
}

// 【補足】経過ミリ秒を "45s" / "12m" / "1h 5m" に整形する。1 秒未満は空文字（表示しない）。
function formatElapsed(ms: number): string {
  if (ms < 1000) return '';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

// 【補足】Config から GoalRuntime を安全に取り出す。メソッドが無い（テスト用モック等）場合や、
// 取得時に例外が出る場合（ランタイム未準備など【推測】）でもフッター描画を落とさないよう null を返す。
function getRuntime(config: Config): GoalRuntime | null {
  if (typeof config.getGoalRuntime !== 'function') return null;
  try {
    return config.getGoalRuntime();
  } catch {
    return null;
  }
}

// 【補足】GoalRuntime の状態を React の state として購読するフック。処理の流れ:
//   1. 初回は useState の遅延初期化で現在のスナップショットを取得
//   2. useEffect で runtime.subscribe() し、状態が変わるたびに setObserved で再描画を起こす
//      （subscribe の戻り値＝購読解除関数をそのまま返すので、アンマウント/依存変化時に自動で解除される）
//   3. セッション切り替え等で runtime 自体が別インスタンスに替わった直後（エフェクト実行前の描画）は、
//      observed が古い runtime のものなので、新しい runtime から直接スナップショットを読む
// 依存配列に sessionId を含めるのは、セッションが変わったら同じ runtime でも購読し直すため【推測】。
export function useFooterGoalState(): GoalSnapshotV2 | undefined {
  const config = useConfig();
  const sessionId = config.getSessionId();
  const runtime = getRuntime(config);
  const [observed, setObserved] = useState<{
    runtime: GoalRuntime | null;
    snapshot?: GoalSnapshotV2;
  }>(() => ({
    runtime,
    snapshot: runtime?.getSnapshot(),
  }));

  useEffect(() => {
    if (!runtime) {
      setObserved({ runtime });
      return;
    }

    setObserved({ runtime, snapshot: runtime.getSnapshot() });
    return runtime.subscribe((snapshot) => {
      setObserved({ runtime, snapshot });
    });
  }, [runtime, sessionId]);

  return observed.runtime === runtime
    ? observed.snapshot
    : runtime?.getSnapshot();
}

// 【補足】ゴールが存在し、かつ完了（complete）していなければ「表示中」とみなす。
export function isLiveGoalSnapshot(
  snapshot: GoalSnapshotV2 | undefined,
): boolean {
  const status = snapshot?.goal?.status;
  return status !== undefined && status !== 'complete';
}

// 【補足】ゴールの状態 → 表示（アイコン・ラベル・色）への対応。
// active でも検証中（activity === 'verifying': ゴール達成をベリファイアが確認している段階）なら 'checking' と表示する。
// default 節の `const exhaustive: never = goal.status;` は網羅性チェック（exhaustiveness check）の定番テクニック。
// 将来 status に新しい値が追加され、switch で扱い忘れると、never 型に代入できずコンパイルエラーになる。
// `void exhaustive;` は「未使用変数」の lint/コンパイルエラーを避けるためのもの。
function presentation(snapshot: GoalSnapshotV2): {
  icon: string;
  label: string;
  color: string;
} | null {
  const goal = snapshot.goal;
  if (!goal || goal.status === 'complete') return null;

  if (goal.status === 'active') {
    if (snapshot.activity === 'verifying') {
      return {
        icon: ICON.CIRCLE_EMPTY,
        label: 'checking',
        color: theme.text.secondary,
      };
    }
    return { icon: ICON.BULLSEYE, label: 'active', color: theme.text.accent };
  }
  switch (goal.status) {
    case 'paused':
      return { icon: '!', label: 'paused', color: theme.status.warning };
    case 'blocked':
      return { icon: ICON.CROSS, label: 'blocked', color: theme.status.error };
    case 'usage_limited':
      return {
        icon: '!',
        label: 'usage limited',
        color: theme.status.warning,
      };
    default: {
      const exhaustive: never = goal.status;
      void exhaustive;
      return null;
    }
  }
}

export interface GoalPillProps {
  snapshot: GoalSnapshotV2 | undefined;
}

export const GoalPill: React.FC<GoalPillProps> = ({ snapshot }) => {
  // 【補足】tick の値自体は使わず、setTick で 1 秒ごとに再描画を起こすためだけの state（`[, setTick]` で値を捨てている）。
  // active のときだけタイマーを動かす。% 1_000_000 は値が際限なく大きくならないようにするため。
  // `1_000_000` の `_` は数値リテラルの桁区切り（Java と同じ）。
  const [, setTick] = useState(0);
  const refreshElapsed = snapshot?.goal?.status === 'active';
  useEffect(() => {
    if (!refreshElapsed) return;
    const interval = setInterval(() => {
      setTick((tick) => (tick + 1) % 1_000_000);
    }, ELAPSED_REFRESH_MS);
    return () => clearInterval(interval);
  }, [refreshElapsed]);

  if (!snapshot) return null;
  const goal = snapshot.goal;
  if (!goal) return null;
  const visible = presentation(snapshot);
  if (!visible) return null;

  // 【補足】elapsedActiveTime は「active だった時間」の合計（一時停止中の時間は含まない）。
  const elapsed = formatElapsed(elapsedActiveTime(goal, Date.now()));
  const spend = formatSpend(goal);
  const detail = [elapsed, spend].filter(Boolean).join(' · ');
  const suffix = detail ? ` (${detail})` : '';
  return (
    <Text color={visible.color}>
      {visible.icon} /goal {visible.label}
      {suffix}
    </Text>
  );
};
