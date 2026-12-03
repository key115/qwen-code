/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  createExecutionLifecycleState,
  createToolLifecycleState,
  getSessionUpdatePayload,
  extractExecutionLifecycle,
  extractToolLifecycle,
  reduceExecutionLifecycle,
  reduceToolLifecycle,
  type DaemonEvent,
  type ExecutionLifecycleEntry,
  type ToolLifecycleEntry,
} from '@qwen-code/sdk/daemon';
import type { Trajectory } from './types';
import type { TrajectoryLiveSnapshot } from './trajectory-live-store';

// 【補足】このファイルの役割: 「実行ライフサイクル」（LLM リクエストやツールの開始/終了/状態）を、
// (a) 読み込み済みの過去イベント履歴 と (b) ライブストア（trajectory-live-store.ts）の両方から集めて統合し、
// トラジェクトリ表の行と対応付ける。
// - trajectory/useTrajectoryWindow.ts が projectHistoricalLifecycle() と projectTrajectoryLifecycle() を呼ぶ。
// - 結果は project-trajectory-executions.ts（「最近の実行」一覧）や
//   components/artifacts/TrajectoryExecutions.tsx / TrajectoryDetail.tsx、trajectory-status.ts で使われる。
// 【補足】リクエスト用とツール用のライフサイクルエントリのユニオン型（event.kind で区別）。

export type TrajectoryLifecycleEntry =
  | ExecutionLifecycleEntry
  | ToolLifecycleEntry;
// 【補足】統合結果:
// - byRowKey: トラジェクトリの行キー → ライフサイクル（表の行と紐づいたもの）。
// - byExecution: 実行の一意キー → ライフサイクル（全件）。
// - outsideWindow: ライブで観測したが、読み込み中のウィンドウ内に対応する行が無いもの。
// - status: ライブストアの状態（セッションが一致しなければ 'unavailable'）。
// - incomplete / truncated: 一部欠損・上限超過の印。
export interface TrajectoryLifecycleProjection {
  byRowKey: ReadonlyMap<string, TrajectoryLifecycleEntry>;
  byExecution: ReadonlyMap<string, TrajectoryLifecycleEntry>;
  outsideWindow: readonly TrajectoryLifecycleEntry[];
  status: TrajectoryLiveSnapshot['status'];
  incomplete: boolean;
  truncated: boolean;
}

// 【補足】過去のイベント列（トランスクリプトのページ）を 'replay' として reduce し、リクエストと
// ツールのライフサイクル状態を作る。1 件ごとに try/catch し、壊れたイベントがあっても全体を止めず
// incomplete を立てる。SDK 側は 256 件で古いエントリを追い出すため、満杯時に新規キーが来たら truncated とする。
export function projectHistoricalLifecycle(events: readonly DaemonEvent[]) {
  let requests = createExecutionLifecycleState();
  let tools = createToolLifecycleState();
  let truncated = false;
  let incomplete = false;
  for (const event of events) {
    try {
      if (event.type !== 'session_update') continue;
      const update = getSessionUpdatePayload(event.data);
      for (const [entry, state] of [
        [extractExecutionLifecycle(update), requests],
        [extractToolLifecycle(update), tools],
      ] as const) {
        if (
          entry &&
          state.entries.size === 256 &&
          !state.entries.has(
            JSON.stringify([
              entry.sessionId,
              entry.subagentId ?? null,
              entry.executionId,
            ]),
          )
        )
          truncated = true;
      }
      requests = reduceExecutionLifecycle(requests, update, {
        source: 'replay',
      });
      tools = reduceToolLifecycle(tools, update, { source: 'replay' });
    } catch {
      incomplete = true;
    }
  }
  return {
    requests,
    tools,
    truncated,
    incomplete,
  };
}

// 【補足】履歴とライブを統合する。手順:
//   1. 履歴のエントリを [種類, セッション, サブエージェント, 実行 ID] のキーで merged に入れる。
//   2. ライブのセッション/スコープが表示中と一致する場合のみ、ライブのエントリで上書きする。
//      ただし履歴側で既に終了（ended）しているものは上書きしない。ライブが 'live' でないのに
//      'running' のものは 'unknown' にする（本当に実行中か確かめられないため）。
//   3. トラジェクトリのリクエスト行（executionId を持つもの）と merged を突き合わせ、byRowKey を作る。
//   4. ライブで見えたが行に紐づかなかったものを outsideWindow とする。
// `ReturnType<typeof f>` は関数 f の戻り値の型を取り出すユーティリティ型。
// `Omit<T, K>` は型 T からプロパティ K を除いた型。
export function projectTrajectoryLifecycle(
  history: ReturnType<typeof projectHistoricalLifecycle>,
  trajectory: Trajectory | undefined,
  identity: { sessionId: string; scope?: string } | undefined,
  live: Omit<TrajectoryLiveSnapshot, 'hooks' | 'hookPromptIds'>,
): TrajectoryLifecycleProjection {
  const { requests, tools } = history;
  const matches =
    identity?.scope !== undefined &&
    live.sessionId === identity.sessionId &&
    live.scope === identity.scope;
  const merged = new Map<string, TrajectoryLifecycleEntry>();
  const keyOf = (entry: TrajectoryLifecycleEntry) =>
    JSON.stringify([
      entry.event.kind,
      entry.event.sessionId,
      entry.event.subagentId ?? null,
      entry.event.executionId,
    ]);
  for (const entry of [
    ...requests.entries.values(),
    ...tools.entries.values(),
  ]) {
    merged.set(keyOf(entry), entry);
  }
  const liveKeys = new Set<string>();
  if (matches) {
    for (const entry of [
      ...live.requests.entries.values(),
      ...live.tools.entries.values(),
    ]) {
      const key = keyOf(entry);
      liveKeys.add(key);
      const previous = merged.get(key);
      if (previous?.event.phase === 'ended') continue;
      merged.set(
        key,
        entry.status === 'running' && live.status !== 'live'
          ? { ...entry, status: 'unknown' }
          : entry,
      );
    }
  }
  const byRowKey = new Map<string, TrajectoryLifecycleEntry>();
  const claimed = new Set<string>();
  for (const row of trajectory?.rows ?? []) {
    if (row.kind !== 'request' || !row.executionId || !identity) continue;
    const key = JSON.stringify([
      row.kind,
      identity.sessionId,
      row.subagentId ?? null,
      row.executionId,
    ]);
    const entry = merged.get(key);
    if (entry) {
      byRowKey.set(row.key, entry);
      claimed.add(key);
    }
  }
  return {
    byExecution: merged,
    byRowKey,
    outsideWindow: matches
      ? [...merged]
          .filter(([key]) => liveKeys.has(key) && !claimed.has(key))
          .map(([, entry]) => entry)
      : [],
    status: matches ? live.status : 'unavailable',
    incomplete: history.incomplete || (matches ? live.incomplete : true),
    truncated: history.truncated || (matches && live.truncated),
  };
}
