/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import { useEffect, useReducer } from 'react';
import type { ModelQueueProps } from '../types.js';
import { getTuiEnvironment } from '../utils/tuiEnvironment.js';

// 【補足】このファイルの役割: 開発者向けの「見た目確認用」フック。バックエンドのモデル待ち行列
// （model queue: 混雑時にリクエストが順番待ちになる状態）を擬似的に再現し、
// UI の待ち行列表示を手元で確認できるようにする。
// - packages/harness/cli/src/ui/AppContainer.tsx で呼ばれ、戻り値が null でなければ
//   本物の activeModelQueue より優先して表示される（devModelQueue ?? activeModelQueue）。
// - 通常利用では常に null を返すので本番動作には影響しない。
// 【補足】以下はシナリオ名・1 ステップの表示時間（2.5 秒）・順に表示する状態の一覧。
// 待ち時間が減り進捗が増えて最後に ready になる、という流れを 1 周ずつ繰り返す。
// `readonly ModelQueueProps[]` は Java の unmodifiableList に近い（コンパイル時のみの読み取り専用）。
const MODEL_QUEUE_SCENARIO = 'model-queue';
const SCENARIO_STEP_MS = 2_500;
const MODEL_QUEUE_STEPS: readonly ModelQueueProps[] = [
  {
    status: 'queued',
    requestSetId: 'dev-model-queue',
    waitTimeMs: 300_000,
    progress: 3,
  },
  {
    status: 'queued',
    requestSetId: 'dev-model-queue',
    waitTimeMs: 180_000,
    progress: 35,
  },
  {
    status: 'queued',
    requestSetId: 'dev-model-queue',
    waitTimeMs: 60_000,
    progress: 75,
  },
  {
    status: 'ready',
    requestSetId: 'dev-model-queue',
    progress: 100,
  },
];

/**
 * Deterministic visual fixture for a backend state that is otherwise hard to
 * reproduce locally. It is inert unless both DEV=true and the explicit
 * scenario name are present.
 */
// ローカル環境では再現しにくいバックエンド状態を、毎回同じ条件で表示するためのフィクスチャ。
// DEV=true と明示的なシナリオ名の両方を指定した場合だけ動作する。
export function useModelQueueDevScenario(): ModelQueueProps | null {
  const enabled =
    process.env['DEV'] === 'true' &&
    getTuiEnvironment().devScenario === MODEL_QUEUE_SCENARIO;
  // 【補足】useReducer を「呼ぶたびに step を 1 進め、末尾で 0 に戻る」カウンターとして使っている。
  // advance は引数なしで呼べるため、そのまま setInterval のコールバックに渡せる。
  const [step, advance] = useReducer(
    (current: number) => (current + 1) % MODEL_QUEUE_STEPS.length,
    0,
  );

  // 【補足】有効時だけ 2.5 秒ごとに step を進めるタイマーを張り、アンマウント時に止める。
  // 無効時に undefined を返すのは「クリーンアップ不要」の意味。
  useEffect(() => {
    if (!enabled) return undefined;
    const timer = setInterval(advance, SCENARIO_STEP_MS);
    return () => clearInterval(timer);
  }, [enabled]);

  return enabled ? MODEL_QUEUE_STEPS[step] : null;
}
