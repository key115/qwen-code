/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';
import type { ModelStopReason } from '../provider/event/modelStreamEvent.js';
import type { QueryEvent, Terminal } from '../core/query-event.js';

// 【補足】このファイルの役割:
// イベントバス（bus.ts の QueryEventBus）上を流れる全イベントの「種類名」と「ペイロード（data）の型」を定義する。
// 3 つのハンドラー（conversation / llm / tool）は直接メソッドを呼び合わず、ここで定義したイベントを
// publish / subscribe してやり取りする。おおまかな流れ:
//   1. query.submitted  … ユーザー入力受付（query/query-stream.ts が発行 → ConversationHandler）
//   2. llm.request      … モデルへの要求（Conversation → LlmHandler）
//   3. llm.tool_use     … ストリーム中にツール呼び出しを受信（Llm → ToolHandler、早期実行用）
//   4. llm.settled      … 応答の確定（Llm → Conversation）
//   5. tool.settled     … ツール実行の確定（Tool → Conversation）→ 必要なら 2 に戻る
//   6. query.output / query.finished … 利用者（SDK/CLI）への出力と終了
// Java でいえば「イベントクラス群 + イベント名 enum」を TypeScript の型だけで表現したもの。

/**
 * Why Conversation asks for another model request.
 *
 * 日本語
 * Conversation（会話制御ハンドラー）がモデルへ（再）要求を出す理由。
 *
 * 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。各値の意味:
 * - initial: ユーザー入力に対する最初の要求（conversation/submit.ts）
 * - tool_results: ツール結果を返して続きを依頼（conversation/tools-settled.ts）
 * - stop_hook: Stop フックが続行を指示した（conversation/model-settled.ts）
 * - escalation: 出力トークン上限を引き上げて再試行
 * - truncation: max_tokens で途中で切れたので「続きを書いて」と再要求
 * - malformed: ツール呼び出しの引数が壊れていたので修正依頼付きで再要求
 * - ptl: プロンプトが長すぎた（prompt too long）ため圧縮して再要求
 * - reactive_compact: 事後的なコンテキスト圧縮（reactive compaction）後の再要求
 * - stream_recovery: ストリーム途中の中断から回復するための再要求
 */
export type RequestReason =
  | 'initial'
  | 'tool_results'
  | 'stop_hook'
  | 'escalation'
  | 'truncation'
  | 'malformed'
  | 'ptl'
  | 'reactive_compact'
  | 'stream_recovery';

// 【補足】クエリ全体がキャンセルされた理由。abort=AbortSignal による中断、
// consumer_return / consumer_throw=利用側が AsyncGenerator の return()/throw() を呼んで読むのをやめた、
// conversation_failed=会話制御側の失敗。
export type QueryCancelReason =
  | 'abort'
  | 'consumer_return'
  | 'consumer_throw'
  | 'conversation_failed';

// 【補足】実行中ツールのキャンセル理由（tool.cancel イベントで ToolHandler に伝える）。
// refusal=モデルが拒否で終了、terminal_interruption=致命的なストリーム中断、request_failed=モデル要求の失敗。
export type ToolCancelReason =
  | 'refusal'
  | 'terminal_interruption'
  | 'request_failed';

// 【補足】1 回のモデル要求の結末。complete=正常完了、interrupted=ストリームが途中で切れた（一部受信済み）、
// failed=応答を得られず失敗（詳細は LlmFailureKind）。
export type LlmOutcome = 'complete' | 'interrupted' | 'failed';

// 【補足】失敗の種類。ConversationHandler（conversation/model-settled.ts）がこれを見て
// 回復リクエストを出すか終了するかを決める。
// ptl=プロンプト長超過、max_tokens_escalatable=出力上限超過だが上限を上げて再試行可、
// refusal_406=HTTP 406 による拒否、context_limit=コンテキスト上限、
// reactive_compact_failed=事後圧縮の失敗、transport=通信エラー。

export type LlmFailureKind =
  /** Cancelled before the request was sent. （リクエスト送信前にキャンセルされた） */
  | 'aborted_before_request'
  /** Cancelled while the request was in flight. （送信後、応答待ちの間にキャンセルされた） */
  | 'aborted'
  | 'ptl'
  | 'max_tokens_escalatable'
  | 'refusal_406'
  | 'context_limit'
  | 'reactive_compact_failed'
  | 'transport';

// 【補足】ハンドラーの識別名。購読登録や handler.failed の発生源（source）の表示に使う。
export type HandlerName = 'conversation' | 'llm' | 'tool' | 'query';

// 【補足】llm.settled（モデル応答の確定）のペイロード。LlmHandler（llm/llm-handler.ts）が作り、
// ConversationHandler が受け取って次の行動を決める。
// nextMaxOutputTokens は escalation 時の新しい出力上限、requestSent は実際に送信まで進んだか。

export interface LlmSettledData {
  outcome: LlmOutcome;
  failure?: LlmFailureKind;
  stopReason?: ModelStopReason;
  nextMaxOutputTokens?: number;
  /** Last assistant message of this response; tool results pair with it. （この応答の最後のアシスタントメッセージ。ツール結果はこれと対になる） */
  assistantMessageUuid?: string;
  /** Final tool calls of the response; for failures, the dispatched ones. （応答の最終的なツール呼び出し。失敗時は既に実行開始（dispatch）したもの） */
  toolUseIds: string[];
  dispatchedToolUseIds: string[];
  terminalInterruption: boolean;
  requestSent: boolean;
}

// 【補足】tool.settled（ツール実行の確定）のペイロード。ToolHandler（tool/tool-handler.ts）が作り、
// ConversationHandler（conversation/tools-settled.ts）が受け取る。
// permissionDenialCount=権限で拒否された数、hasUnknownOutcomes=結果が不明なツールがあるか、
// stopRequested=ツール側から停止要求があったか。
export interface ToolSettledData {
  toolUseIds: string[];
  permissionDenialCount: number;
  terminalReason?: string;
  hasUnknownOutcomes: boolean;
  stopRequested: boolean;
  /** Settled by stopExecution after a cancellation. （キャンセル後に stopExecution で強制的に確定させたもの） */
  bounded: boolean;
}

// 【補足】「イベント種別名 → ペイロード型」の対応表。TypeScript ではこの interface のキーを
// keyof で取り出して型安全な publish/subscribe を実現する（Java ならイベントごとにクラスを作るところ）。
// Record<string, never> は「プロパティを持たない空オブジェクト」を表す型。
export interface QueryBusEventMap {
  'query.submitted': Record<string, never>;
  'query.output': { event: QueryEvent };
  'query.cancelled': { reason: QueryCancelReason; signalReason?: unknown };
  'query.finished': { reason: Terminal['reason'] | 'thrown' };
  'llm.request': { reason: RequestReason; requestIndex: number };
  'llm.tool_use': {
    block: ModelToolUseBlock;
    responseId: string;
    assistantMessageUuid?: string;
  };
  'llm.settled': LlmSettledData;
  'tool.cancel': { reason: ToolCancelReason };
  'tool.settled': ToolSettledData;
  /**
   * The only event carrying a native Error; serialize it before crossing processes.
   *
   * 日本語
   * ネイティブの Error オブジェクトを運ぶ唯一のイベント。プロセス境界を越えて送る場合は先にシリアライズすること。
   *
   * 【補足】リスナーが例外を投げると bus.ts の reportFailure() がこのイベントを発行し、
   * ConversationHandler がクエリを失敗として終了させる。
   */
  'handler.failed': {
    source: HandlerName;
    eventType: QueryBusEventType;
    roundId?: string;
    error: unknown;
  };
}

// 【補足】'query.submitted' | 'query.output' | ... というイベント名のユニオン型になる。
export type QueryBusEventType = keyof QueryBusEventMap;

// 【補足】バスを流れるイベントの共通エンベロープ（封筒）。T を指定すると data の型が自動的に決まる
// （ジェネリクスで「type と data の組み合わせ」を型レベルで保証する）。

export interface BusEvent<T extends QueryBusEventType = QueryBusEventType> {
  /** Dedup key. （重複排除用のキー） */
  eventId: string;
  type: T;
  /** Attribution only; never a routing key. （どのセッションのものかの記録用。ルーティングには使わない） */
  sessionId: string;
  /** Routing key. （ルーティングキー。購読者はこの queryId で自分宛てのイベントを絞り込む） */
  queryId: string;
  parentQueryId?: string;
  roundId?: string;
  data: QueryBusEventMap[T];
}

// 【補足】全イベント種別の BusEvent のユニオン型を作る書き方（mapped type + インデックスアクセス）。
// 結果は BusEvent<'query.submitted'> | BusEvent<'query.output'> | ... となり、
// `event.type === 'llm.settled'` と判定すると event.data が LlmSettledData に絞り込まれる（判別可能ユニオン）。
export type AnyBusEvent = {
  [T in QueryBusEventType]: BusEvent<T>;
}[QueryBusEventType];
