/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { isRecord } from './utils.js';

// 【補足】このファイルの役割:
// LLM への 1 回のリクエスト（実行 execution）の開始・終了を表す「実行ライフサイクル」イベントを
// セッション更新の `_meta.executionLifecycle` から取り出し、実行ごとの状態（実行中/成功/失敗…）を
// 集計する純粋関数（入力から新しい状態を返し、元の状態は書き換えない＝イミュータブル）を提供する。
// 主な利用元: packages/web-shell/client/trajectory/project-trajectory-lifecycle.ts
// （軌跡（trajectory）表示でリクエストの経過を表示する）。daemon/ui/index.ts から公開。

// 【補足】value[key] が有限の数値ならそれを返し、そうでなければ undefined（NaN や Infinity は除外）。
function numberField(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const entry = value[key];
  return typeof entry === 'number' && Number.isFinite(entry)
    ? entry
    : undefined;
}

// 【補足】実行ライフサイクルイベントの型。共通部分と、phase による分岐部分の交差型（&）。
// phase: 'started' なら開始通知のみ、'ended' なら終了時刻・所要時間・結果（outcome）が付く。
// subagentId はサブエージェント内のリクエストの場合に付く。
// reason: 'consumer_closed' は、結果を受け取る側が閉じたため中断された（interrupted）ことを示す。
export type DaemonExecutionLifecycle = {
  readonly v: 1;
  readonly kind: 'request';
  readonly executionId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly model: string;
  readonly startedAt: number;
  readonly subagentId?: string;
} & (
  | { readonly phase: 'started' }
  | {
      readonly phase: 'ended';
      readonly endedAt: number;
      readonly durationMs: number;
      readonly outcome: 'success' | 'error' | 'cancelled' | 'interrupted';
      readonly reason?: 'consumer_closed';
    }
);

// 【補足】unknown な値を検証して DaemonExecutionLifecycle にする。1 つでも不正なら undefined（＝無視）。
// 検査内容: 必須文字列が空でない、startedAt >= 0、endedAt >= startedAt、durationMs >= 0、
// outcome が既知の値、reason は outcome が 'interrupted' のときだけ許可。
// `strings['executionId']!` の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション
// （直前のループで必ず設定済みのため安全）。
function parseLifecycle(value: unknown): DaemonExecutionLifecycle | undefined {
  if (!isRecord(value) || value['v'] !== 1 || value['kind'] !== 'request') {
    return undefined;
  }
  const strings: Record<string, string> = {};
  for (const key of ['executionId', 'sessionId', 'promptId', 'model']) {
    const entry = value[key];
    if (typeof entry !== 'string' || !entry.trim()) return undefined;
    strings[key] = entry;
  }
  const startedAt = numberField(value, 'startedAt');
  if (startedAt === undefined || startedAt < 0) return undefined;
  const subagentId = value['subagentId'];
  if (
    subagentId !== undefined &&
    (typeof subagentId !== 'string' || !subagentId.trim())
  ) {
    return undefined;
  }
  const shared = {
    v: 1 as const,
    kind: 'request' as const,
    executionId: strings['executionId']!,
    sessionId: strings['sessionId']!,
    promptId: strings['promptId']!,
    model: strings['model']!,
    startedAt,
    ...(typeof subagentId === 'string' ? { subagentId } : {}),
  };
  if (value['phase'] === 'started') return { ...shared, phase: 'started' };
  if (value['phase'] !== 'ended') return undefined;
  const endedAt = numberField(value, 'endedAt');
  const durationMs = numberField(value, 'durationMs');
  const outcome = value['outcome'];
  if (
    endedAt === undefined ||
    endedAt < startedAt ||
    durationMs === undefined ||
    durationMs < 0 ||
    (outcome !== 'success' &&
      outcome !== 'error' &&
      outcome !== 'cancelled' &&
      outcome !== 'interrupted')
  ) {
    return undefined;
  }
  if (
    value['reason'] !== undefined &&
    (value['reason'] !== 'consumer_closed' || outcome !== 'interrupted')
  )
    return undefined;
  return {
    ...shared,
    phase: 'ended',
    endedAt,
    durationMs,
    outcome,
    ...(value['reason'] === 'consumer_closed'
      ? { reason: 'consumer_closed' as const }
      : {}),
  };
}

// 【補足】セッション更新（ACP の session_update の中身）から `_meta.executionLifecycle` を取り出して検証する。
export function extractExecutionLifecycle(
  update: unknown,
): DaemonExecutionLifecycle | undefined {
  if (!isRecord(update) || !isRecord(update['_meta'])) return undefined;
  return parseLifecycle(update['_meta']['executionLifecycle']);
}

// 【補足】実行 1 件分の集計結果。status の 'unknown' は「再生（replay）で開始だけ見えて終了が不明」な状態。
// conflicted は同じ実行 ID なのに内容の食い違うイベントを受け取ったことを示す。
export interface ExecutionLifecycleEntry {
  readonly event: DaemonExecutionLifecycle;
  readonly status:
    | 'running'
    | 'unknown'
    | 'success'
    | 'error'
    | 'cancelled'
    | 'interrupted';
  readonly conflicted: boolean;
}

// 【補足】集計状態。キーは [sessionId, subagentId, executionId] を JSON 化した文字列。
export interface ExecutionLifecycleState {
  readonly entries: ReadonlyMap<string, ExecutionLifecycleEntry>;
}

export function createExecutionLifecycleState(): ExecutionLifecycleState {
  return { entries: new Map() };
}

// 【補足】イベント 1 件を状態に反映するリデューサー。処理の流れ:
//   1. イベントでなければ state をそのまま返す
//   2. 同じキーの既存エントリ（prior）と比較し、内容の食い違い（conflicts）を判定
//   3. 保持するイベント（kept）を決める: 既に終了済み、または食い違いがあれば先に来た方を優先
//      （終了後に遅れて届いた started で「実行中」に戻らないようにするため）
//   4. status を決める: 終了済みなら outcome、ライブで開始を受けた（または既に running）なら 'running'、
//      再生で開始だけ見えた場合は 'unknown'（本当に今も実行中かは分からない）
//   5. 変化がなければ同じ state オブジェクトを返す（React などで再描画を避けられる）
//   6. 変化があれば新しい Map を作って更新し、上限（maxEntries、最大 256）を超えたら古い順に削除
//      （Map は挿入順を保持するので、keys().next() が最も古いエントリ）
/** Pass the source explicitly: a replayed start does not prove a live request. （イベントの出所（live/replay）を明示的に渡すこと: 再生された開始イベントは、ライブのリクエストが実行中である証拠にならない） */
export function reduceExecutionLifecycle(
  state: ExecutionLifecycleState,
  input: unknown,
  options: { source: 'live' | 'replay'; maxEntries?: number },
): ExecutionLifecycleState {
  const event = extractExecutionLifecycle(input);
  if (!event) return state;
  const key = JSON.stringify([
    event.sessionId,
    event.subagentId ?? null,
    event.executionId,
  ]);
  const prior = state.entries.get(key);
  const conflicts =
    prior !== undefined &&
    (prior.event.promptId !== event.promptId ||
      prior.event.model !== event.model ||
      prior.event.startedAt !== event.startedAt ||
      (prior.event.phase === 'ended' &&
        event.phase === 'ended' &&
        (prior.event.endedAt !== event.endedAt ||
          prior.event.durationMs !== event.durationMs ||
          prior.event.outcome !== event.outcome ||
          prior.event.reason !== event.reason)));
  const kept =
    prior?.event.phase === 'ended' || conflicts ? prior!.event : event;
  const status =
    kept.phase === 'ended'
      ? kept.outcome
      : prior?.status === 'running' || options.source === 'live'
        ? 'running'
        : 'unknown';
  const conflicted = (prior?.conflicted ?? false) || conflicts;
  const requestedLimit = options.maxEntries ?? 256;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(256, Math.floor(requestedLimit)))
    : 256;
  if (
    prior &&
    state.entries.size <= limit &&
    JSON.stringify(prior.event) === JSON.stringify(kept) &&
    prior.status === status &&
    prior.conflicted === conflicted
  )
    return state;
  const entries = new Map(state.entries);
  entries.set(key, { event: kept, status, conflicted });
  while (entries.size > limit) entries.delete(entries.keys().next().value!);
  return { entries };
}
