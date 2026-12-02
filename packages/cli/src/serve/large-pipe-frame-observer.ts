/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンと ACP 子プロセス（`qwen --acp`）の間の NDJSON パイプを流れる
// 「巨大な 1 フレーム（JSON-RPC メッセージ 1 件）」を検知し、その中身を要約してログとテレメトリに出す観測器。
// - run-qwen-serve.ts で createLargePipeFrameObserver() が作られ、ndJsonStream の pipeHooks.onMessageObserved
//   から受信・送信の全メッセージごとに呼ばれる（閾値未満は即 return）。
// - 目的は「どのツール出力/セッション更新/履歴リプレイがパイプを肥大化させたか」を事後診断できるようにすること。
// - 本体のメッセージそのものはログに出さず、種類・サイズ・ツール名などのメタ情報だけを記録する（機密保護と
//   ログ肥大化の防止）。観測処理がトランスポートの動作に影響しないよう、例外はすべて握りつぶす。
import { LOAD_REPLAY_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import type { DaemonLogger } from './daemon-logger.js';

// 【補足】公開定数: 「巨大」とみなす閾値（256 KiB）、1 ウィンドウ（60 秒）あたりのログ出力上限（50 件）、
// テレメトリのイベント名。
export const LARGE_PIPE_FRAME_THRESHOLD_BYTES = 256 * 1024;
export const LARGE_PIPE_FRAME_LOG_LIMIT = 50;
export const LARGE_PIPE_FRAME_LOG_WINDOW_MS = 60_000;
export const LARGE_PIPE_FRAME_EVENT_NAME = 'qwen-code.daemon.pipe.large_frame';

// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// SourceClass はフレームの出所の分類: session/update 通知、session/load の一括リプレイ応答、
// 更新履歴取得の応答、その他のリクエスト/レスポンス、不明。
type PipeDirection = 'inbound' | 'outbound';
type MessageKind = 'request' | 'notification' | 'response' | 'unknown';
type SourceClass =
  | 'session_update_notification'
  | 'load_session_bulk_replay_response'
  | 'load_updates_response'
  | 'jsonrpc_request'
  | 'jsonrpc_response'
  | 'unknown';
type LogValue = string | number | boolean;

// 【補足】内部の上限値: ログ属性の文字列長、再帰の深さ（巨大/循環構造で暴走しないため）、
// rawOutput の概算サイズ計算の打ち切り予算、要約対象とする updates の最大件数（先頭半分＋末尾半分）。
const MAX_ATTR_STRING_LENGTH = 128;
const MAX_CONTENT_DEPTH = 32;
const MAX_JSON_APPROX_DEPTH = 32;
const MAX_RAW_OUTPUT_APPROX_BYTES = LARGE_PIPE_FRAME_THRESHOLD_BYTES;
const MAX_SUMMARIZED_UPDATES = 500;
const SUMMARIZED_UPDATE_PREFIX_COUNT = Math.ceil(MAX_SUMMARIZED_UPDATES / 2);
const SUMMARIZED_UPDATE_SUFFIX_COUNT =
  MAX_SUMMARIZED_UPDATES - SUMMARIZED_UPDATE_PREFIX_COUNT;

export type LargePipeFrameContext = Record<string, LogValue>;

// 【補足】観測 1 件分の入力。message はパース済みの JSON（型不明なので unknown）。
export interface LargePipeFrameObservation {
  direction: PipeDirection;
  bytes: number;
  message: unknown;
}

// 【補足】観測器の設定。daemonLog は warn だけを使う（`Pick<T, K>` は T から K のプロパティだけ取り出す型）。
// now / thresholdBytes / windowMs / logLimit はテストで差し替えるための注入ポイント。
export interface LargePipeFrameObserverOptions {
  daemonLog: Pick<DaemonLogger, 'warn'>;
  emitTelemetryLog?: (
    body: string,
    attributes: Record<string, LogValue>,
    options?: { eventName?: string },
  ) => void;
  logLimit?: number;
  now?: () => number;
  thresholdBytes?: number;
  windowMs?: number;
}

// 【補足】セッション更新（update）1 件、または複数件をマージした要約。各 max* は「観測された最大値」。
interface UpdateSummary {
  maxObservedUpdateBytes?: number;
  maxContentTextBytes?: number;
  maxRawOutputApproxBytes?: number;
  maxRawOutputApproxBytesCapped?: boolean;
  maxRawOutputObservedBytes?: number;
  maxRawOutputTextBytes?: number;
  mixedSessionUpdate?: boolean;
  rawOutputKind?: string;
  sessionUpdate?: string;
  toolName?: string;
  toolProvenance?: string;
}

interface SourceClassification {
  sourceClass: SourceClass;
  replay?: Record<string, unknown>;
  result?: Record<string, unknown>;
  update?: Record<string, unknown>;
}

interface JsonByteLengthApproximation {
  bytes: number;
  capped: boolean;
}

// 【補足】JSON シリアライズ後のバイト数を「実際に JSON.stringify せずに」概算するための状態。
// budget を超えたら capped=true にして打ち切る。seen は循環参照検出用の WeakSet（GC を妨げない集合）。
interface JsonByteLengthState {
  budget: number;
  bytes: number;
  capped: boolean;
  seen: WeakSet<object>;
}

// 【補足】観測関数を作るファクトリ。クロージャ内の変数でレート制限の状態を保持する:
// - windowStartedAt / emittedInWindow: 現在の時間ウィンドウの開始時刻と、そのウィンドウで出したログ件数。
// - suppressedCount / suppressedWindowStartMs: 上限超過で抑制した件数と、抑制が始まったウィンドウの開始時刻。
//   次にログを出すときに context に添えて「何件捨てたか」を伝える。
export function createLargePipeFrameObserver(
  options: LargePipeFrameObserverOptions,
): (observation: LargePipeFrameObservation) => void {
  const thresholdBytes =
    options.thresholdBytes ?? LARGE_PIPE_FRAME_THRESHOLD_BYTES;
  const windowMs = options.windowMs ?? LARGE_PIPE_FRAME_LOG_WINDOW_MS;
  const logLimit = options.logLimit ?? LARGE_PIPE_FRAME_LOG_LIMIT;
  const now = options.now ?? Date.now;
  let windowStartedAt = now();
  let emittedInWindow = 0;
  let suppressedCount = 0;
  let suppressedWindowStartMs: number | undefined;

  return (observation) => {
    try {
      if (observation.bytes < thresholdBytes) return;

      const currentTime = now();
      if (currentTime - windowStartedAt >= windowMs) {
        windowStartedAt = currentTime;
        emittedInWindow = 0;
      }

      // 【補足】ウィンドウ内の上限に達したら、分類処理（コストがかかる）すら行わずに件数だけ数えて捨てる。
      // `??=` は左辺が null/undefined のときだけ代入する演算子。
      if (emittedInWindow >= logLimit) {
        suppressedCount += 1;
        suppressedWindowStartMs ??= windowStartedAt;
        return;
      }

      const context = classifyLargePipeFrame(observation, thresholdBytes);
      if (!context) return;
      if (suppressedCount > 0) {
        context['suppressedCount'] = suppressedCount;
        if (suppressedWindowStartMs !== undefined) {
          context['suppressedWindowStartMs'] = suppressedWindowStartMs;
        }
        suppressedCount = 0;
        suppressedWindowStartMs = undefined;
      }
      emittedInWindow += 1;

      try {
        options.daemonLog.warn('large ACP pipe frame observed', context);
      } catch {
        // Observability must not affect transport behavior.
        // 可観測性（ログ/テレメトリ）の処理がトランスポートの動作に影響してはならない。
      }
      try {
        options.emitTelemetryLog?.('Large ACP pipe frame observed.', context, {
          eventName: LARGE_PIPE_FRAME_EVENT_NAME,
        });
      } catch {
        // Observability must not affect transport behavior.
        // 可観測性（ログ/テレメトリ）の処理がトランスポートの動作に影響してはならない。
      }
    } catch {
      // Observability must not affect transport behavior.
      // 可観測性（ログ/テレメトリ）の処理がトランスポートの動作に影響してはならない。
    }
  };
}

// 【補足】巨大フレームを分類し、ログ属性（context）を組み立てる。閾値未満なら undefined。
// 出所に応じて要約の取り方を変える:
// - session/update 通知: 1 件の update を要約
// - session/load の一括リプレイ応答: result._meta[LOAD_REPLAY_META_KEY].updates を要約
// - 更新履歴取得の応答: result.updates を要約
export function classifyLargePipeFrame(
  observation: LargePipeFrameObservation,
  thresholdBytes = LARGE_PIPE_FRAME_THRESHOLD_BYTES,
): LargePipeFrameContext | undefined {
  if (observation.bytes < thresholdBytes) return undefined;

  const message = asRecord(observation.message);
  const messageKind = message ? getMessageKind(message) : 'unknown';
  const method = message ? stringValue(message['method']) : undefined;
  const classification = classifySource(message, messageKind, method);
  const context: LargePipeFrameContext = {
    direction: observation.direction,
    bytes: observation.bytes,
    thresholdBytes,
    messageKind,
    sourceClass: classification.sourceClass,
  };
  addString(context, 'method', method);

  if (classification.sourceClass === 'session_update_notification') {
    addUpdateSummary(context, summarizeUpdate(classification.update));
  } else if (
    classification.sourceClass === 'load_session_bulk_replay_response'
  ) {
    addUpdatesSummary(context, classification.replay?.['updates']);
  } else if (classification.sourceClass === 'load_updates_response') {
    addUpdatesSummary(context, classification.result?.['updates']);
  }

  return context;
}

// 【補足】JSON-RPC メッセージの形からフレームの出所（SourceClass）を判定する。
function classifySource(
  message: Record<string, unknown> | undefined,
  messageKind: MessageKind,
  method: string | undefined,
): SourceClassification {
  if (!message) return { sourceClass: 'unknown' };
  const params = asRecord(message['params']);
  const update = asRecord(params?.['update']);
  if (messageKind === 'notification' && method === 'session/update' && update) {
    return { sourceClass: 'session_update_notification', update };
  }
  if (messageKind === 'response') {
    const replay = getBulkReplay(message);
    if (replay) {
      return { sourceClass: 'load_session_bulk_replay_response', replay };
    }
    const result = asRecord(message['result']);
    if (isLoadUpdatesResult(result)) {
      return { sourceClass: 'load_updates_response', result };
    }
    return { sourceClass: 'jsonrpc_response' };
  }
  if (method) return { sourceClass: 'jsonrpc_request' };
  return { sourceClass: 'unknown' };
}

// 【補足】JSON-RPC 2.0 の規則で種別を判定する: method あり＋id あり＝リクエスト、method あり＋id なし＝通知、
// method なし＋id あり＋result/error あり＝レスポンス。`Object.hasOwn` はプロトタイプを辿らない自前プロパティ判定。
function getMessageKind(message: Record<string, unknown>): MessageKind {
  const method = stringValue(message['method']);
  const hasId = Object.hasOwn(message, 'id');
  if (method) return hasId ? 'request' : 'notification';
  if (
    hasId &&
    (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))
  ) {
    return 'response';
  }
  return 'unknown';
}

function getBulkReplay(
  message: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const result = asRecord(message?.['result']);
  const meta = asRecord(result?.['_meta']);
  return asRecord(meta?.[LOAD_REPLAY_META_KEY]);
}

// 【補足】updates 配列に加え、履歴取得応答特有のフィールドのいずれかがあれば「更新履歴取得の応答」とみなす
// （単に updates を持つだけの別応答と区別するためのヒューリスティック）。
function isLoadUpdatesResult(
  result: Record<string, unknown> | undefined,
): boolean {
  if (!Array.isArray(result?.['updates'])) return false;
  return (
    typeof result['startTime'] === 'string' ||
    typeof result['lastUpdated'] === 'string' ||
    typeof result['replayError'] === 'string' ||
    typeof result['partial'] === 'boolean'
  );
}

function addUpdatesSummary(
  context: LargePipeFrameContext,
  updates: unknown,
): void {
  if (!Array.isArray(updates)) return;
  context['updateCount'] = updates.length;
  const sampledIndexes = sampleUpdateIndexes(updates.length);
  if (sampledIndexes.length < updates.length) {
    context['summarizedUpdateCount'] = sampledIndexes.length;
    context['summarizedUpdateStrategy'] = 'prefix_and_suffix';
  }
  const summary: UpdateSummary = {};
  for (const index of sampledIndexes) {
    mergeUpdateSummary(summary, summarizeUpdate(asRecord(updates[index])));
  }
  addUpdateSummary(context, summary);
}

// 【補足】updates が多すぎる場合は全件を走査せず、先頭 250 件と末尾 250 件だけを要約対象にする
// （巨大配列の要約で CPU を浪費しないため）。例: 1000 件なら 0..249 と 750..999。
function sampleUpdateIndexes(updateCount: number): number[] {
  if (updateCount <= MAX_SUMMARIZED_UPDATES) {
    return Array.from({ length: updateCount }, (_, index) => index);
  }

  const indexes: number[] = [];
  for (let i = 0; i < SUMMARIZED_UPDATE_PREFIX_COUNT; i += 1) {
    indexes.push(i);
  }
  for (
    let i = updateCount - SUMMARIZED_UPDATE_SUFFIX_COUNT;
    i < updateCount;
    i += 1
  ) {
    indexes.push(i);
  }
  return indexes;
}

// 【補足】update 1 件の要約を作る。content のテキスト量と rawOutput（ツールの生出力）のサイズを測り、
// 大きい方を maxObservedUpdateBytes とする。rawOutput が文字列なら正確な UTF-8 バイト数、
// オブジェクト等なら approximateJsonByteLength() による概算（上限付き）を使う。
function summarizeUpdate(
  update: Record<string, unknown> | undefined,
): UpdateSummary {
  if (!update) return {};
  const meta = asRecord(update['_meta']);
  const summary: UpdateSummary = {};
  summary.sessionUpdate = stringValue(update['sessionUpdate']);
  summary.toolName = stringValue(meta?.['toolName']);
  summary.toolProvenance = stringValue(meta?.['provenance']);

  const contentBytes = contentTextBytes(update['content']);
  if (contentBytes > 0) {
    summary.maxContentTextBytes = contentBytes;
  }
  summary.maxObservedUpdateBytes = contentBytes;

  if (Object.hasOwn(update, 'rawOutput')) {
    const rawOutput = update['rawOutput'];
    summary.rawOutputKind = rawOutputKind(rawOutput);
    if (typeof rawOutput === 'string') {
      const rawOutputTextBytes = Buffer.byteLength(rawOutput, 'utf8');
      summary.maxRawOutputTextBytes = rawOutputTextBytes;
      summary.maxRawOutputObservedBytes = rawOutputTextBytes;
      summary.maxObservedUpdateBytes = Math.max(
        summary.maxObservedUpdateBytes,
        rawOutputTextBytes,
      );
    } else {
      const rawOutputApprox = approximateJsonByteLength(rawOutput);
      if (rawOutputApprox !== undefined) {
        summary.maxRawOutputApproxBytes = rawOutputApprox.bytes;
        if (rawOutputApprox.capped) {
          summary.maxRawOutputApproxBytesCapped = true;
        }
        summary.maxRawOutputObservedBytes = rawOutputApprox.bytes;
        summary.maxObservedUpdateBytes = Math.max(
          summary.maxObservedUpdateBytes,
          rawOutputApprox.bytes,
        );
      }
    }
  }

  return summary;
}

// 【補足】複数 update の要約を 1 つにまとめる。各 max* は最大値を採用し、最大の update に付随する
// sessionUpdate / toolName などのラベルもその update のものに揃える（どの更新が最大だったか追えるように）。
// 種類の異なる sessionUpdate が混在していれば mixedSessionUpdate を立てる。
function mergeUpdateSummary(target: UpdateSummary, next: UpdateSummary): void {
  if (
    next.sessionUpdate &&
    target.sessionUpdate &&
    next.sessionUpdate !== target.sessionUpdate
  ) {
    target.mixedSessionUpdate = true;
  }
  if (next.mixedSessionUpdate) {
    target.mixedSessionUpdate = true;
  }
  if (
    next.maxObservedUpdateBytes !== undefined &&
    (target.maxObservedUpdateBytes === undefined ||
      next.maxObservedUpdateBytes > target.maxObservedUpdateBytes)
  ) {
    target.maxObservedUpdateBytes = next.maxObservedUpdateBytes;
    target.sessionUpdate = next.sessionUpdate ?? target.sessionUpdate;
    target.toolName = next.toolName ?? target.toolName;
    target.toolProvenance = next.toolProvenance ?? target.toolProvenance;
  }
  if (
    next.maxContentTextBytes !== undefined &&
    (target.maxContentTextBytes === undefined ||
      next.maxContentTextBytes > target.maxContentTextBytes)
  ) {
    target.maxContentTextBytes = next.maxContentTextBytes;
  }
  if (
    next.maxRawOutputTextBytes !== undefined &&
    (target.maxRawOutputTextBytes === undefined ||
      next.maxRawOutputTextBytes > target.maxRawOutputTextBytes)
  ) {
    target.maxRawOutputTextBytes = next.maxRawOutputTextBytes;
  }
  if (
    next.maxRawOutputApproxBytes !== undefined &&
    (target.maxRawOutputApproxBytes === undefined ||
      next.maxRawOutputApproxBytes > target.maxRawOutputApproxBytes)
  ) {
    target.maxRawOutputApproxBytes = next.maxRawOutputApproxBytes;
  }
  if (next.maxRawOutputApproxBytesCapped) {
    target.maxRawOutputApproxBytesCapped = true;
  }
  if (
    next.maxRawOutputObservedBytes !== undefined &&
    (target.maxRawOutputObservedBytes === undefined ||
      next.maxRawOutputObservedBytes > target.maxRawOutputObservedBytes)
  ) {
    target.maxRawOutputObservedBytes = next.maxRawOutputObservedBytes;
    target.rawOutputKind = next.rawOutputKind;
  }
}

function addUpdateSummary(
  context: LargePipeFrameContext,
  summary: UpdateSummary,
): void {
  addString(context, 'sessionUpdate', summary.sessionUpdate);
  addString(context, 'toolName', summary.toolName);
  addString(context, 'toolProvenance', summary.toolProvenance);
  if (summary.mixedSessionUpdate) context['mixedSessionUpdate'] = true;
  addNumber(context, 'maxContentTextBytes', summary.maxContentTextBytes);
  addNumber(context, 'maxRawOutputTextBytes', summary.maxRawOutputTextBytes);
  addNumber(
    context,
    'maxRawOutputApproxBytes',
    summary.maxRawOutputApproxBytes,
  );
  if (summary.maxRawOutputApproxBytesCapped) {
    context['maxRawOutputApproxBytesCapped'] = true;
  }
  addString(context, 'rawOutputKind', summary.rawOutputKind);
}

// 【補足】content（文字列・配列・{ text, content } のネスト構造）に含まれるテキストの合計バイト数を再帰的に数える。
function contentTextBytes(value: unknown, depth = 0): number {
  if (depth > MAX_CONTENT_DEPTH) return 0;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (Array.isArray(value)) {
    return value.reduce(
      (sum, item) => sum + contentTextBytes(item, depth + 1),
      0,
    );
  }
  const record = asRecord(value);
  if (!record) return 0;
  let total = 0;
  const text = stringValue(record['text']);
  if (text) total += Buffer.byteLength(text, 'utf8');
  if (Object.hasOwn(record, 'content')) {
    total += contentTextBytes(record['content'], depth + 1);
  }
  return total;
}

// 【補足】JSON.stringify と同等のサイズを、文字列を生成せずに概算する。巨大な出力を丸ごと文字列化すると
// メモリと CPU を消費するため、予算（256 KiB）に達した時点で打ち切る。シリアライズできない値
// （関数・symbol・undefined のみ等）なら undefined を返す。
// 【補足】エスケープ文字（\" や \n）の増分は数えないので、あくまで近似値。
function approximateJsonByteLength(
  value: unknown,
): JsonByteLengthApproximation | undefined {
  const state: JsonByteLengthState = {
    budget: MAX_RAW_OUTPUT_APPROX_BYTES,
    bytes: 0,
    capped: false,
    seen: new WeakSet<object>(),
  };
  if (!addJsonValueBytes(value, state, 0)) return undefined;
  return { bytes: state.bytes, capped: state.capped };
}

// 【補足】値 1 つ分のバイト数を加算する。数値は文字列化した長さ（NaN/Infinity は JSON で null になるので 4）、
// true/false/null はそれぞれ 4/5/4 バイト。深さの上限に達したら打ち切り扱い。false を返すのは
// JSON に現れない型（undefined / function / symbol / bigint）で、呼び出し側が null（4 バイト）として数える。
function addJsonValueBytes(
  value: unknown,
  state: JsonByteLengthState,
  depth: number,
): boolean {
  if (state.capped) return true;
  switch (typeof value) {
    case 'string':
      addJsonStringBytes(value, state);
      return true;
    case 'number':
      addJsonBytes(state, Number.isFinite(value) ? String(value).length : 4);
      return true;
    case 'boolean':
      addJsonBytes(state, value ? 4 : 5);
      return true;
    case 'object':
      if (value === null) {
        addJsonBytes(state, 4);
        return true;
      }
      if (depth >= MAX_JSON_APPROX_DEPTH) {
        capJsonBytes(state);
        return true;
      }
      if (Array.isArray(value)) {
        addJsonArrayBytes(value, state, depth);
      } else {
        addJsonObjectBytes(value, state, depth);
      }
      return true;
    default:
      return false;
  }
}

// 【補足】配列: `[` `]` と区切りの `,` を数える。seen で循環参照を検出したら打ち切る。走査後に seen から
// 外すのは、同じオブジェクトが別の枝に（循環ではなく）複数回現れるケースを誤検出しないため。
function addJsonArrayBytes(
  value: unknown[],
  state: JsonByteLengthState,
  depth: number,
): void {
  if (state.seen.has(value)) {
    capJsonBytes(state);
    return;
  }
  state.seen.add(value);
  addJsonBytes(state, 1);
  for (let i = 0; i < value.length && !state.capped; i += 1) {
    if (i > 0) addJsonBytes(state, 1);
    if (!addJsonValueBytes(value[i], state, depth + 1)) {
      addJsonBytes(state, 4);
    }
  }
  addJsonBytes(state, 1);
  state.seen.delete(value);
}

// 【補足】オブジェクト: `{` `}`、キー文字列、`:`、`,` を数える。JSON.stringify と同様に、値が
// undefined / function / symbol のプロパティは出力されないので飛ばす。
function addJsonObjectBytes(
  value: object,
  state: JsonByteLengthState,
  depth: number,
): void {
  if (state.seen.has(value)) {
    capJsonBytes(state);
    return;
  }
  state.seen.add(value);
  addJsonBytes(state, 1);

  const record = value as Record<string, unknown>;
  let propertyCount = 0;
  for (const key in record) {
    if (state.capped) break;
    if (!Object.hasOwn(record, key)) continue;
    const item = record[key];
    if (isOmittedJsonObjectValue(item)) continue;
    if (propertyCount > 0) addJsonBytes(state, 1);
    addJsonStringBytes(key, state);
    addJsonBytes(state, 1);
    if (!addJsonValueBytes(item, state, depth + 1)) {
      addJsonBytes(state, 4);
    }
    propertyCount += 1;
  }

  addJsonBytes(state, 1);
  state.seen.delete(value);
}

// 【補足】文字列: 両端の `"` と中身。予算の残りを超える部分は切り取ってから測り、超えたら打ち切る
// （巨大文字列全体の Buffer.byteLength を避けるため）。
function addJsonStringBytes(value: string, state: JsonByteLengthState): void {
  addJsonBytes(state, 1);
  if (state.capped) return;

  const remainingForContent = Math.max(0, state.budget - state.bytes - 1);
  const sampleLength = Math.min(value.length, remainingForContent);
  const sample =
    sampleLength < value.length ? value.slice(0, sampleLength) : value;
  addJsonBytes(state, Buffer.byteLength(sample, 'utf8'));
  if (sampleLength < value.length) {
    capJsonBytes(state);
    return;
  }

  addJsonBytes(state, 1);
}

function addJsonBytes(state: JsonByteLengthState, bytes: number): void {
  if (state.capped || bytes <= 0) return;
  const nextBytes = state.bytes + bytes;
  if (nextBytes >= state.budget) {
    capJsonBytes(state);
    return;
  }
  state.bytes = nextBytes;
}

function capJsonBytes(state: JsonByteLengthState): void {
  state.bytes = state.budget;
  state.capped = true;
}

function isOmittedJsonObjectValue(value: unknown): boolean {
  return (
    typeof value === 'undefined' ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  );
}

function rawOutputKind(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

// 【補足】ログ属性に文字列を追加する。長すぎる値は 128 文字で切る（ログの肥大化と漏えい量の抑制）。
function addString(
  context: LargePipeFrameContext,
  key: string,
  value: string | undefined,
): void {
  if (value === undefined) return;
  context[key] =
    value.length > MAX_ATTR_STRING_LENGTH
      ? value.slice(0, MAX_ATTR_STRING_LENGTH)
      : value;
}

function addNumber(
  context: LargePipeFrameContext,
  key: string,
  value: number | undefined,
): void {
  if (value !== undefined) context[key] = value;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// 【補足】値が「配列でない普通のオブジェクト」なら Record として返す型の絞り込みヘルパー。
// JSON 由来の unknown を安全に辿るために多用している。
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
