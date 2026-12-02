/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';

import type { RetryErrorClassification } from '../utils/retryErrorClassification.js';

// 【補足】このファイルの役割: ストリーミング中の通信エラーのうち「再試行（リプレイ／継続）してよいもの」の
// 判定と、ツール呼び出しの「保留解放（park の flush）」に印を付ける仕組みを提供する内部モジュール。
// 主な利用箇所: packages/core/src/core/llm-chat.ts（送信ループの再試行・継続判断）、
// anthropicContentGenerator/anthropicContentGenerator.ts（保留したツール呼び出しの解放判断）、
// openaiContentGenerator/pipeline.ts（エラー時の flush で markFlushedToolCallPark を呼ぶ）。

// Internal stream retry allow-list. Keep this outside llm-chat.ts because
// that file is re-exported from the package barrel, and this retry policy is
// not part of the public API.
// ストリーム再試行の内部許可リスト（allow-list）。llm-chat.ts はパッケージのバレル（index での
// まとめ再エクスポート）から再公開されており、この再試行ポリシーは公開 API の一部ではないため、
// llm-chat.ts の外に置いている。
// 【補足】列挙しているのはソケット／undici（Node の HTTP クライアント）レベルの切断・タイムアウトのコード。
export const RETRYABLE_STREAM_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

// 【補足】エラー分類（utils/retryErrorClassification.ts の結果）が「通信層のエラー」で、
// かつそのコードが上の許可リストに含まれるなら true。stream-guards.ts のタイムアウト例外も
// code: 'ETIMEDOUT' を持つためここで再試行対象になる。
export function isRetryableStreamTransportError(
  classification: RetryErrorClassification,
): boolean {
  return (
    classification.kind === 'transport' &&
    classification.transportCode !== undefined &&
    RETRYABLE_STREAM_TRANSPORT_CODES.has(classification.transportCode)
  );
}

/**
 * True when the provider traced a failure with its own request id but no HTTP
 * status survived — a gateway error frame pushed into an already-200 SSE
 * stream, which the OpenAI SDK surfaces with neither a status nor a socket
 * code. This needs its own predicate instead of a wider
 * `RETRYABLE_STREAM_TRANSPORT_CODES`: that set is socket-only by contract.
 * LlmChat's replay/continuation boundary admits this class alongside socket
 * cuts, and the Anthropic generator's deferred tool-call release gate reads
 * both predicates so a closed batch reaches LlmChat on the same footing on
 * either provider.
 *
 * 日本語
 * プロバイダーが自前のリクエスト ID で失敗を追跡しているのに HTTP ステータスが残っていない場合に true。
 * これは、すでに 200 を返した SSE ストリームにゲートウェイのエラーフレームが押し込まれたケースで、
 * OpenAI SDK はステータスもソケットのコードも無いエラーとして表面化させる。
 * `RETRYABLE_STREAM_TRANSPORT_CODES` を広げるのではなく専用の判定関数が必要なのは、
 * あの集合は契約上ソケット由来のコード専用だからである。LlmChat のリプレイ／継続の境界は、
 * ソケット切断と並んでこの種類のエラーも受け入れる。また Anthropic 生成器の「保留したツール呼び出しの
 * 解放ゲート」も両方の判定関数を読むので、どちらのプロバイダーでも閉じたバッチが同じ条件で
 * LlmChat に届く。
 */
export function isRetryableStatuslessUpstreamError(
  classification: RetryErrorClassification,
): boolean {
  return classification.reason === 'upstream-error-without-status';
}

// 【補足】「エラー経路の flush で解放された保留ツール呼び出し」の印を保持する WeakMap。
// WeakMap はキーのオブジェクトが他から参照されなくなると、エントリごと GC で回収される
// （Java の WeakHashMap に相当）。応答オブジェクトに印を付けてもメモリリークしない。
const flushedToolCallParks = new WeakMap<GenerateContentResponse, true>();

/**
 * Tag a parked tool-call finish that the pipeline's error-path flush released.
 *
 * The flush decides whether to release from the pipeline's own view of what it
 * yielded, and that view counts chunks LlmChat's protocol-tag suppression can
 * still withhold — a first chunk of leading JSON, for one. When the two
 * disagree the release hands LlmChat a `functionCall` it delivered nothing for,
 * and receiving one flips the very delivered-flags that shut replay and
 * continuation, so a cut the replay arm could still have recovered instead
 * kills the turn on its first attempt. The tag lets the send loop — the only
 * place that knows what actually reached the caller — decline to count a
 * release that has no delivered content behind it.
 *
 * A WeakMap rather than a field on the response: these objects cross a package
 * boundary and their type is not this repo's to extend. The same channel shape
 * is already used for tool-call preparations, whose keys survive from the
 * converter to `processStreamResponse` unchanged.
 *
 * 日本語
 * パイプラインのエラー経路の flush によって解放された、保留（park）中のツール呼び出し完了に印を付ける。
 *
 * flush は「自分が何を yield したか」というパイプライン自身の見方で解放するかどうかを決めるが、
 * その見方には、LlmChat のプロトコルタグ抑制がまだ差し止め得るチャンク（例えば先頭の JSON から
 * 始まる最初のチャンク）も数えられている。両者の見方が食い違うと、解放によって LlmChat には
 * 何も配信されていないのに `functionCall` が渡される。そしてそれを受け取ると、リプレイと継続を
 * 閉ざす「配信済み」フラグそのものが立ってしまうため、リプレイ側で本来回復できた切断が、
 * 最初の試行でターンを終わらせてしまう。この印により、実際に何が呼び出し側へ届いたかを知る唯一の
 * 場所である送信ループが、配信済みの中身を伴わない解放をカウントしないようにできる。
 *
 * 応答オブジェクトにフィールドを足すのではなく WeakMap を使うのは、これらのオブジェクトが
 * パッケージ境界を越え、その型はこのリポジトリが拡張してよいものではないから。同じ形の経路は
 * すでにツール呼び出しの準備情報（tool-call preparation）にも使われており、そのキーは変換器から
 * `processStreamResponse` まで変わらずに保たれる。
 *
 * 【補足】呼び出し元: openaiContentGenerator/pipeline.ts（エラー時の flush）。
 * 印の確認は llm-chat.ts の送信ループで isFlushedToolCallPark() を使って行う。
 */
export function markFlushedToolCallPark(
  response: GenerateContentResponse,
): void {
  flushedToolCallParks.set(response, true);
}

// 【補足】応答に markFlushedToolCallPark() の印が付いているかを返す。
export function isFlushedToolCallPark(
  response: GenerateContentResponse,
): boolean {
  return flushedToolCallParks.get(response) === true;
}
