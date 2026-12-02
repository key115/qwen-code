/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック（hooks/ のユーザー定義フック: command / http / function / prompt）の
// 実行ライフサイクル（開始 → 終了 / 非同期ディスパッチ）を表すイベントの「契約（contract）」＝データ形式と、
// その検証・集約ロジックを定義する。依存を持たない純粋なモジュールなので、core 以外からも使える。
// - 生成側: telemetry/hook-lifecycle.ts の startHookLifecycle()（hooks/hookEventHandler.ts から呼ばれる）が
//   イベントを作り、チャット記録（chatRecordingService）に UI テレメトリとして保存する。
// - 読み取り側: services/session-transcript-reader.ts（readTurnHooksPage でターンごとのフック一覧）、
//   services/session-turn-state.ts、cli の acp-integration/session/Session.ts、
//   SDK の sdk-typescript/src/daemon/ui/hook-lifecycle.ts が parseHookLifecycle() / reduceHookLifecycle() /
//   summarizeHookExecutions() を使って、ディスク上・通信経由の値を検証し状態に畳み込む。
// 【補足】フックの最終結果。success 以外に、フックが処理をブロックした（blocked）、エラー、タイムアウト、キャンセル。
export type HookLifecycleOutcome =
  | 'success'
  | 'blocked'
  | 'error'
  | 'timeout'
  | 'cancelled';
// 【補足】フック定義がどこから来たか（システム設定 / ユーザー設定 / プロジェクト設定 / 拡張機能 /
// セッション中に登録されたもの / 不明）。
export type HookLifecycleSource =
  | 'system'
  | 'user'
  | 'project'
  | 'extensions'
  | 'session'
  | 'unknown';

// 【補足】全フェーズ共通のフィールド。
// - v: 形式のバージョン（現在 1）。kind: 'hook' 固定（他種のライフサイクルイベントと区別するため）。
// - executionId: 1 回のフック実行ごとの UUID。sessionId と組み合わせて実行を一意に識別する。
// - runtimeId / sessionId / promptId: どのランタイム・セッション・ユーザープロンプト（ターン）で実行されたか。
// - agentId: 現状はメインエージェントのみ記録するため常に null（サブエージェントのフックは記録しない）。
// - name: 表示用のフック名（制御文字を除去し最大 80 文字）。startedAt: 開始時刻（epoch ミリ秒）。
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

// 【補足】ライフサイクルイベント本体。共通部分と phase ごとの部分の交差型（&）で、phase をタグにした
// 判別可能なユニオン型（discriminated union）になっている。`if (e.phase === 'ended')` と分岐すれば
// TypeScript が endedAt / outcome 等の存在を認識する（Java の sealed interface + switch パターンに近い）。
// - started: 実行開始。
// - ended: 同期的に完了（所要時間・結果・終了コード付き）。
// - dispatched: 非同期フックとしてバックグラウンドに送り出した（完了は待たない）。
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

// 【補足】1 回のフック実行の集約結果。event は採用された最新のイベント、status は表示用の状態
// （'running' は実行中を観測中、'unknown' は記録の再生（replay）で started しか見つからず結末不明）。
// conflicted は同じ実行 ID に矛盾するイベントが届いたことを示す。
export interface HookExecutionEntry {
  event: HookLifecycleEvent;
  status: 'running' | 'unknown' | 'dispatched' | HookLifecycleOutcome;
  conflicted: boolean;
}

// 【補足】集約状態。キーは JSON.stringify([sessionId, executionId])。ReadonlyMap で不変として扱い、
// 更新時は reduceHookLifecycle() が新しい Map を作る（React 等の状態管理と相性のよいイミュータブル更新）。
export interface HookLifecycleState {
  entries: ReadonlyMap<string, HookExecutionEntry>;
}

// 【補足】ターン内のフック実行の集計。counts は status ごとの件数。
// durationMs は完了済みかつ矛盾なしの実行の所要時間の合計で、そうでない実行が 1 つでもあれば
// durationComplete が false（合計値は不完全）になる。
// `HookExecutionEntry['status']` はインデックスアクセス型で、そのプロパティの型（ユニオン）を取り出す。
export interface HookLifecycleSummary {
  totalExecutions: number;
  counts: Record<HookExecutionEntry['status'], number>;
  durationMs: number;
  durationComplete: boolean;
}

// 【補足】ターン（promptId）単位のフック実行一覧をページングして返す形式。
// session-transcript-reader.ts の readTurnHooksPage() が作る。snapshot はページ間の一貫性を保つための識別子、
// start / nextStart はページ位置。coverage はそのターンのフック記録がどこまで残っているか
// （recorded: 完全 / unrecorded: 記録なし / partial: 一部のみ / unsupported: 記録非対応の形式）。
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

// 【補足】チャット記録（chatRecordingService の UI テレメトリイベント）として保存されるときの形。
// 'event.name' で他の UI テレメトリイベントと区別する。
export type HookLifecycleRecord = HookLifecycleEvent & {
  'event.name': 'hook_lifecycle';
};

// 【補足】型ガード: プレーンなオブジェクトか。
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
// 【補足】型ガード: 有限かつ 0 以上の数値か（時刻や所要時間の検証に使う）。
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// 【補足】信頼できない値（ディスク上の記録、ACP / デーモン経由で受け取ったメッセージ）を厳密に検証し、
// 正しい HookLifecycleEvent を新たに組み立てて返す。不正なら undefined。
// - 余計なフィールドはコピーしない（必要なフィールドだけで新しいオブジェクトを作る）。
// - 時刻の前後関係（dispatchedAt / endedAt が startedAt 以降）も検査する。
// - name は制御文字（\p{Cc}）を除去して 80 文字に切り詰め、空になれば hookType を使う
//   （端末表示を壊すエスケープシーケンス等の混入を防ぐため【推測】）。
export function parseHookLifecycle(
  value: unknown,
): HookLifecycleEvent | undefined {
  if (
    !object(value) ||
    value['v'] !== 1 ||
    value['kind'] !== 'hook' ||
    value['agentId'] !== null
  )
    return undefined;
  const strings: Record<string, string> = {};
  for (const key of [
    'executionId',
    'runtimeId',
    'sessionId',
    'promptId',
    'eventName',
    'name',
  ]) {
    const field = value[key];
    if (typeof field !== 'string' || !field.trim()) return undefined;
    strings[key] = field;
  }
  const hookType = value['hookType'];
  const source = value['source'];
  if (
    hookType !== 'command' &&
    hookType !== 'http' &&
    hookType !== 'function' &&
    hookType !== 'prompt'
  )
    return undefined;
  if (
    source !== 'system' &&
    source !== 'user' &&
    source !== 'project' &&
    source !== 'extensions' &&
    source !== 'session' &&
    source !== 'unknown'
  )
    return undefined;
  const startedAt = value['startedAt'];
  if (!finite(startedAt)) return undefined;
  const base: HookLifecycleBase = {
    v: 1,
    kind: 'hook',
    executionId: strings['executionId']!,
    runtimeId: strings['runtimeId']!,
    sessionId: strings['sessionId']!,
    promptId: strings['promptId']!,
    agentId: null,
    eventName: strings['eventName']!,
    hookType,
    source,
    name: strings['name']!.replace(/\p{Cc}/gu, '').slice(0, 80) || hookType,
    startedAt,
  };
  if (value['phase'] === 'started') return { ...base, phase: 'started' };
  if (value['phase'] === 'dispatched') {
    if (
      !finite(value['dispatchedAt']) ||
      value['dispatchedAt'] < startedAt ||
      !finite(value['dispatchDurationMs'])
    )
      return undefined;
    return {
      ...base,
      phase: 'dispatched',
      dispatchedAt: value['dispatchedAt'],
      dispatchDurationMs: value['dispatchDurationMs'],
    };
  }
  const outcome = value['outcome'];
  if (
    value['phase'] !== 'ended' ||
    !finite(value['endedAt']) ||
    value['endedAt'] < startedAt ||
    !finite(value['durationMs'])
  )
    return undefined;
  if (
    outcome !== 'success' &&
    outcome !== 'blocked' &&
    outcome !== 'error' &&
    outcome !== 'timeout' &&
    outcome !== 'cancelled'
  )
    return undefined;
  const exitCode = value['exitCode'];
  if (
    exitCode !== undefined &&
    (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode))
  )
    return undefined;
  return {
    ...base,
    phase: 'ended',
    endedAt: value['endedAt'],
    durationMs: value['durationMs'],
    outcome,
    ...(typeof exitCode === 'number' ? { exitCode } : {}),
  };
}

// 【補足】空の集約状態を作る。
export function createHookLifecycleState(): HookLifecycleState {
  return { entries: new Map() };
}

// 【補足】同じ実行（sessionId + executionId）の既存エントリ prior に新しいイベントを合流させる。
// 規則:
//   1. identity（実行 ID 以外の不変な属性: runtimeId, promptId, eventName, name, startedAt 等）が
//      食い違う、または終了系イベント同士で内容が異なれば「矛盾（conflict）」とする。
//   2. 採用するイベント: 矛盾時、または既に started 以外（終了系）を持っているなら既存を保持する
//      （先に届いた結果を優先し、後から来たもので上書きしない）。それ以外は新しいイベントを採用。
//   3. status: ended なら outcome、dispatched なら 'dispatched'。started のままなら、
//      ライブ受信中か以前 running だったなら 'running'、記録の再生（replay）だけなら 'unknown'。
//   4. 何も変わらなければ prior と同一オブジェクトを返す（呼び出し側が参照比較で「変更なし」を検出できる）。
export function mergeHookExecution(
  prior: HookExecutionEntry | undefined,
  event: HookLifecycleEvent,
  source: 'live' | 'replay',
): HookExecutionEntry {
  const identity = (entry: HookLifecycleEvent) =>
    JSON.stringify([
      entry.runtimeId,
      entry.promptId,
      entry.agentId,
      entry.eventName,
      entry.hookType,
      entry.source,
      entry.name,
      entry.startedAt,
    ]);
  const conflict =
    prior !== undefined &&
    (identity(prior.event) !== identity(event) ||
      (prior.event.phase !== 'started' &&
        event.phase !== 'started' &&
        JSON.stringify(prior.event) !== JSON.stringify(event)));
  const kept =
    prior && (conflict || prior.event.phase !== 'started')
      ? prior.event
      : event;
  const status =
    kept.phase === 'ended'
      ? kept.outcome
      : kept.phase === 'dispatched'
        ? 'dispatched'
        : prior?.status === 'running' || source === 'live'
          ? 'running'
          : 'unknown';
  const conflicted = conflict || prior?.conflicted === true;
  if (
    prior &&
    JSON.stringify(prior.event) === JSON.stringify(kept) &&
    prior.status === status &&
    prior.conflicted === conflicted
  )
    return prior;
  return { event: kept, status, conflicted };
}

// 【補足】イベント（単体または配列）を集約状態に畳み込むリデューサー（reducer）。
// - `'phase' in event` で単体か配列かを判別する（in 演算子による型の絞り込み）。
// - 変更があった時点で初めて Map をコピーする（copy-on-write）。1 件も変わらなければ元の state を
//   そのまま返すので、UI 側は参照比較で再描画の要否を判断できる。
// - `entries ??= ...` は「entries が null/undefined のときだけ代入する」演算子。
export function reduceHookLifecycle(
  state: HookLifecycleState,
  event: HookLifecycleEvent | readonly HookLifecycleEvent[],
  options: { source: 'live' | 'replay' },
): HookLifecycleState {
  let entries: Map<string, HookExecutionEntry> | undefined;
  for (const next of 'phase' in event ? [event] : event) {
    const key = JSON.stringify([next.sessionId, next.executionId]);
    const prior = (entries ?? state.entries).get(key);
    const entry = mergeHookExecution(prior, next, options.source);
    if (entry === prior) continue;
    entries ??= new Map(state.entries);
    entries.set(key, entry);
  }
  return entries ? { entries } : state;
}

// 【補足】実行エントリ群から HookLifecycleSummary を集計する（件数・status 別件数・合計所要時間）。
export function summarizeHookExecutions(
  entries: Iterable<HookExecutionEntry>,
): HookLifecycleSummary {
  const summary: HookLifecycleSummary = {
    totalExecutions: 0,
    counts: {
      running: 0,
      unknown: 0,
      dispatched: 0,
      success: 0,
      blocked: 0,
      error: 0,
      timeout: 0,
      cancelled: 0,
    },
    durationMs: 0,
    durationComplete: true,
  };
  for (const entry of entries) {
    summary.totalExecutions++;
    summary.counts[entry.status]++;
    if (entry.event.phase === 'ended' && !entry.conflicted)
      summary.durationMs += entry.event.durationMs;
    else summary.durationComplete = false;
  }
  return summary;
}
