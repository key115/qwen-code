/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  parseHookLifecycle as parse,
  createHookLifecycleState as create,
  reduceHookLifecycle as reduce,
  summarizeHookExecutions as summarize,
} from '@qwen-code/qwen-code-core/telemetry/hook-lifecycle-contract.js';
import { isRecord } from './utils.js';

// 【補足】このファイルの役割:
// フック（hook = ツール実行前後などのイベントで、ユーザー設定のコマンド/HTTP/関数/プロンプトを実行する仕組み）の
// 実行ライフサイクル（開始・終了・非同期送出）イベントを扱う SDK 側の公開 API。
// 実際の処理はすべて core の `telemetry/hook-lifecycle-contract.ts` に委譲し、ここでは
// SDK 独自の型定義と、薄いラッパー関数だけを持つ（core の型を SDK の公開型として固定するため）。
// 型が core とずれていないかは daemon/types-sync.ts がコンパイル時に検査している。
// 公開窓口: daemon/ui/index.ts → daemon/index.ts。

// 【補足】フック実行の結果: 成功 / ブロック（フックが処理を止めた）/ エラー / タイムアウト / キャンセル。
export type HookLifecycleOutcome =
  | 'success'
  | 'blocked'
  | 'error'
  | 'timeout'
  | 'cancelled';
// 【補足】フック設定がどこで定義されたか（システム / ユーザー / プロジェクト / 拡張機能 / セッション）。
export type HookLifecycleSource =
  | 'system'
  | 'user'
  | 'project'
  | 'extensions'
  | 'session'
  | 'unknown';

// 【補足】すべてのフックライフサイクルイベントに共通する項目。eventName はフックが反応したイベント名、
// hookType はフックの実装種別。agentId は現状常に null（型として null 固定）。
export interface HookLifecycleBase {
  v: 1;
  kind: 'hook';
  executionId: string;
  runtimeId: string;
  sessionId: string;
  promptId: string;
  agentId: null;
  eventName: string;
  hookType: 'command' | 'http' | 'function' | 'prompt';
  source: HookLifecycleSource;
  name: string;
  startedAt: number;
}

// 【補足】phase で 3 種類に分かれる: started（開始）/ ended（終了、結果付き）/
// dispatched（非同期フックとしてバックグラウンドに送り出した。完了は待たない）。
export type HookLifecycleEvent = HookLifecycleBase &
  (
    | { phase: 'started' }
    | {
        phase: 'ended';
        endedAt: number;
        durationMs: number;
        outcome: HookLifecycleOutcome;
        exitCode?: number;
      }
    | { phase: 'dispatched'; dispatchedAt: number; dispatchDurationMs: number }
  );

// 【補足】フック実行 1 件分の集計結果（execution-lifecycle.ts の ExecutionLifecycleEntry と同じ考え方）。
export interface HookExecutionEntry {
  event: HookLifecycleEvent;
  status: 'running' | 'unknown' | 'dispatched' | HookLifecycleOutcome;
  conflicted: boolean;
}

export interface HookLifecycleState {
  entries: ReadonlyMap<string, HookExecutionEntry>;
}

// 【補足】フック実行群の集計: 件数、状態別の件数、合計所要時間、所要時間が全件分そろっているか。
export interface HookLifecycleSummary {
  totalExecutions: number;
  counts: Record<HookExecutionEntry['status'], number>;
  durationMs: number;
  durationComplete: boolean;
}

// 【補足】1 ターン（ユーザーの 1 回の入力に対する処理）分のフック実行を、ページ単位で返す応答の型。
// snapshot はページ間で一貫したデータを読むための識別子、start/nextStart はページ位置、
// coverage はそのターンのフック記録がどこまで残っているか（記録済み / 未記録 / 一部 / 非対応）。
export interface HookTurnPage {
  sessionId: string;
  promptId: string;
  snapshot: string;
  start: number;
  totalExecutions: number;
  executions: HookExecutionEntry[];
  summary: HookLifecycleSummary | null;
  nextStart?: number;
  coverage: 'recorded' | 'unrecorded' | 'partial' | 'unsupported';
}

// 【補足】以下は core の同名関数への薄いラッパー。
// parseHookLifecycle: unknown な値を検証してイベントにする（不正なら undefined）。
export function parseHookLifecycle(
  value: unknown,
): HookLifecycleEvent | undefined {
  return parse(value);
}
// 【補足】セッション更新の `_meta.hookLifecycle` からイベントを取り出す。
export function extractHookLifecycle(
  update: unknown,
): HookLifecycleEvent | undefined {
  return isRecord(update) && isRecord(update['_meta'])
    ? parse(update['_meta']['hookLifecycle'])
    : undefined;
}
export function createHookLifecycleState(): HookLifecycleState {
  return create();
}
// 【補足】update は単体でも配列でもよい。配列で渡すと、履歴の再生時に Map のコピーが最大 1 回で済む
// （1 件ずつ reduce すると毎回イミュータブルなコピーが作られて遅くなるため）。
/** Pass an array of updates to replay history with at most one Map copy. （更新の配列を渡すと、履歴の再生を Map のコピー 1 回以内で行える） */
export function reduceHookLifecycle(
  state: HookLifecycleState,
  update: unknown,
  options: { source: 'live' | 'replay' },
): HookLifecycleState {
  const events = (Array.isArray(update) ? update : [update])
    .map(extractHookLifecycle)
    .filter((event) => event !== undefined);
  return reduce(state, events, options);
}
// 【補足】集計済みエントリから件数・所要時間のサマリーを作る（UI のフック一覧の見出しなどに使う【推測】）。
export function summarizeHookExecutions(
  entries: Iterable<HookExecutionEntry>,
): HookLifecycleSummary {
  return summarize(entries);
}
