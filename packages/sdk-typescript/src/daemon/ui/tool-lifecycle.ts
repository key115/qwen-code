/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ACP の tool_call / tool_call_update 通知に付いてくる
// `_meta.toolLifecycle`（ツール実行のライフサイクル情報: 開始/終了時刻、結果など）を
// 安全に解析（parse）し、実行単位ごとの最新状態を集約（reduce）する純粋関数群。
// - extractToolLifecycle(): 更新オブジェクトから toolLifecycle を取り出して検証する。
//   normalizer.ts（同ディレクトリ）がツール呼び出しの正規化時に呼ぶ。
// - reduceToolLifecycle(): Redux の reducer のように「前の状態 + 入力 → 新しい状態」を返す。
//   SDK 利用者（index.ts から公開）や test/tool-lifecycle.test.ts から使われる。
// 入力はネットワーク越しの信頼できない JSON なので、型が少しでもおかしければ
// undefined を返して「無かったこと」にする方針（例外は投げない）。
import { isRecord } from './utils.js';
// 【補足】有限の数値（NaN や Infinity ではない number）ならそのまま返し、それ以外は undefined。
function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}
// 【補足】ツール実行ライフサイクルのイベント型。
// `共通フィールド & (A | B | C)` は TypeScript の交差型（&）と判別可能ユニオン（|）の組み合わせ。
// Java でいえば「共通の親クラス + phase/executionStatus で分岐するサブクラス 3 種」に近い。
//   A. phase='started'  : 実行開始。executionStatus は必ず 'running'。
//   B. phase='ended' かつ executionStatus='not_started' : 実行されずに終わった
//      （例: ユーザーが許可しなかった、事前に取り消された）。開始時刻は無い。
//   C. phase='ended' かつ実行済み : 開始・終了時刻と実行時間（ms）を持つ。
// outcome は「ツール呼び出しとしての結末」、executionStatus は「実際に実行した結果」。
// subagentId はサブエージェント内のツール実行の場合だけ付く。
export type DaemonToolLifecycle = {
  readonly v: 1;
  readonly kind: 'tool';
  readonly executionId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly subagentId?: string;
} & (
  | {
      readonly phase: 'started';
      readonly executionStatus: 'running';
      readonly startedAt: number;
    }
  | {
      readonly phase: 'ended';
      readonly executionStatus: 'not_started';
      readonly endedAt: number;
      readonly outcome: 'success' | 'error' | 'cancelled';
    }
  | {
      readonly phase: 'ended';
      readonly executionStatus: 'success' | 'error' | 'cancelled';
      readonly startedAt: number;
      readonly endedAt: number;
      readonly executionDurationMs: number;
      readonly outcome: 'success' | 'error' | 'cancelled';
    }
);

// 【補足】未知の値を DaemonToolLifecycle として厳密に検証して組み立てる。
// 手順:
//   1. v=1・kind='tool' であること、ID 系 4 項目が空でない文字列であることを確認。
//   2. subagentId は「無い」か「空でない文字列」のどちらかのみ許す。
//   3. phase='started' なら終了系フィールド（endedAt 等）が無いことを確認して A 型を返す。
//   4. phase='ended' なら endedAt と outcome を確認し、
//      executionStatus='not_started' なら開始系フィールドが無いことを確認して B 型を返す。
//   5. それ以外は実行済みとして、開始 ≦ 終了・実行時間 ≧ 0 などを確認して C 型を返す。
// どこかで矛盾があれば undefined（不正なイベントとして無視される）。
function parseToolLifecycle(value: unknown): DaemonToolLifecycle | undefined {
  if (!isRecord(value) || value['v'] !== 1 || value['kind'] !== 'tool')
    return undefined;
  const strings: Record<string, string> = {};
  for (const key of ['executionId', 'sessionId', 'callId', 'toolName']) {
    const entry = value[key];
    if (typeof entry !== 'string' || !entry.trim()) return undefined;
    strings[key] = entry;
  }
  const subagentId = value['subagentId'];
  if (
    subagentId !== undefined &&
    (typeof subagentId !== 'string' || !subagentId.trim())
  )
    return undefined;
  const shared = {
    v: 1 as const,
    kind: 'tool' as const,
    executionId: strings['executionId']!,
    sessionId: strings['sessionId']!,
    callId: strings['callId']!,
    toolName: strings['toolName']!,
    ...(typeof subagentId === 'string' ? { subagentId } : {}),
  };
  const startedAt = finiteNumber(value['startedAt']);
  if (value['phase'] === 'started') {
    if (
      value['executionStatus'] !== 'running' ||
      startedAt === undefined ||
      startedAt < 0 ||
      value['endedAt'] !== undefined ||
      value['outcome'] !== undefined ||
      value['executionDurationMs'] !== undefined
    )
      return undefined;
    return {
      ...shared,
      phase: 'started',
      executionStatus: 'running',
      startedAt,
    };
  }
  if (value['phase'] !== 'ended') return undefined;
  const endedAt = finiteNumber(value['endedAt']);
  const outcome = value['outcome'];
  if (
    endedAt === undefined ||
    endedAt < 0 ||
    (outcome !== 'success' && outcome !== 'error' && outcome !== 'cancelled')
  )
    return undefined;
  const executionStatus = value['executionStatus'];
  if (executionStatus === 'not_started') {
    if (
      value['startedAt'] !== undefined ||
      value['executionDurationMs'] !== undefined
    )
      return undefined;
    return { ...shared, phase: 'ended', executionStatus, endedAt, outcome };
  }
  const executionDurationMs = finiteNumber(value['executionDurationMs']);
  if (
    (executionStatus !== 'success' &&
      executionStatus !== 'error' &&
      executionStatus !== 'cancelled') ||
    startedAt === undefined ||
    startedAt < 0 ||
    endedAt < startedAt ||
    executionDurationMs === undefined ||
    executionDurationMs < 0
  )
    return undefined;
  return {
    ...shared,
    phase: 'ended',
    executionStatus,
    startedAt,
    endedAt,
    executionDurationMs,
    outcome,
  };
}

// 【補足】ACP のセッション更新（tool_call / tool_call_update）から
// `update._meta.toolLifecycle` を取り出して検証する公開関数。
// normalizer.ts でツール名の補完やライフサイクル反映に使われる。
export function extractToolLifecycle(
  update: unknown,
): DaemonToolLifecycle | undefined {
  if (!isRecord(update) || !isRecord(update['_meta'])) return undefined;
  return parseToolLifecycle(update['_meta']['toolLifecycle']);
}
// 【補足】集約後の 1 実行分のエントリ。
// - event: 採用中のイベント（一度 ended になったら以後は上書きしない）。
// - status: 表示用の状態。'unknown' はリプレイ（過去履歴の再生）で started しか
//   見えず、今も実行中かどうか判断できない場合に使う。
// - conflicted: 同じ実行 ID なのに矛盾するイベント（ツール名違い等）を受け取ったら true。
export interface ToolLifecycleEntry {
  readonly event: DaemonToolLifecycle;
  readonly status:
    | 'running'
    | 'unknown'
    | 'not_started'
    | 'success'
    | 'error'
    | 'cancelled';
  readonly conflicted: boolean;
}
export interface ToolLifecycleState {
  readonly entries: ReadonlyMap<string, ToolLifecycleEntry>;
}
export function createToolLifecycleState(): ToolLifecycleState {
  return { entries: new Map() };
}
// 【補足】ライフサイクル状態の reducer（イミュータブル: 変化が無ければ同じ state を返し、
// 変化があれば新しい Map を作って返す。React の状態更新で再描画判定に使いやすい形）。
// 引数:
//   - input: ACP の更新オブジェクト（toolLifecycle を含まなければ state をそのまま返す）。
//   - options.source: 'live'（リアルタイム受信）か 'replay'（履歴再生）か。
//     リプレイで started しか無い場合は「実行中」と断定できないため status='unknown' にする。
//   - options.maxEntries: 保持する最大件数（1〜256 に丸める。既定 256）。
// 処理の流れ:
//   1. キーを [sessionId, subagentId, executionId] の JSON 文字列で作る（複合キーの代用）。
//   2. 既存エントリと比べて矛盾（callId/toolName/開始時刻の不一致、終了後の started 等）を検出。
//   3. 既に ended なら既存を保持（終了状態は確定扱い）、矛盾時も既存を保持する。
//   4. 何も変わらなければ同じ state を返す（不要な再描画を防ぐ）。
//   5. 変わったら新 Map に書き込み、上限超過分は挿入順で古いものから削除（簡易 LRU）。
export function reduceToolLifecycle(
  state: ToolLifecycleState,
  input: unknown,
  options: { source: 'live' | 'replay'; maxEntries?: number },
): ToolLifecycleState {
  const event = extractToolLifecycle(input);
  if (!event) return state;
  const key = JSON.stringify([
    event.sessionId,
    event.subagentId ?? null,
    event.executionId,
  ]);
  const prior = state.entries.get(key);
  // 【補足】イベントに startedAt があれば返す（B 型 not_started には無い）。
  // `'startedAt' in item` はユニオン型を絞り込む型ガード（in 演算子による narrowing）。
  const startOf = (item: DaemonToolLifecycle) =>
    'startedAt' in item ? item.startedAt : undefined;
  const conflicts =
    prior !== undefined &&
    (prior.event.callId !== event.callId ||
      prior.event.toolName !== event.toolName ||
      (startOf(prior.event) !== undefined &&
        startOf(event) !== undefined &&
        startOf(prior.event) !== startOf(event)) ||
      (prior.event.phase === 'ended' &&
        event.phase === 'ended' &&
        JSON.stringify(prior.event) !== JSON.stringify(event)) ||
      (prior.event.phase === 'ended' &&
        prior.event.executionStatus === 'not_started' &&
        event.phase === 'started') ||
      (prior.event.phase === 'started' &&
        event.phase === 'ended' &&
        event.executionStatus === 'not_started'));
  const kept =
    prior?.event.phase === 'ended' || conflicts ? prior!.event : event;
  const status =
    kept.phase === 'ended'
      ? kept.executionStatus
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
  // 【補足】JS の Map は挿入順を保持するので、先頭キー = 最も古く追加されたエントリ。
  while (entries.size > limit) entries.delete(entries.keys().next().value!);
  return { entries };
}
