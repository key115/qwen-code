/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PTL（prompt-too-long、プロンプトがモデルのコンテキスト上限を超えた）エラーからの回復。
// 要約リクエスト自体が長すぎて失敗した場合に、古い API ラウンド（モデル応答 1 回分のまとまり）から順に
// 履歴の先頭を切り捨てて再試行する（最大 MAX_PTL_RETRIES 回）。
// 主な利用元:
// - fork-compact.ts: withPtlRetry で要約リクエストを包む。hasStructuredMediaTooLargeDetails でメディア過大を判定。
// - core/query-recovery.ts: 通常クエリの回復で truncateHeadForPtlRetry を直接使う。
// - event-bus/llm/llm-handler.ts、event-bus/conversation/model-settled.ts、core/query-terminal.ts: isPromptTooLongError で分類。
import type { Message } from './message-types.js';
import { estimateBlocksTokenCount, getContentBlocks } from './message-types.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { runLogger } from '../utils/runLogger.js';
import type { Config } from '../config/config.js';

import { isRecord } from '../protocol/provider/qoder-api-error.js';
import {
  observationMonotonicNow,
  observationElapsedMs,
} from '../model-request/observation.js';

// 【補足】PTL 再試行の最大回数と、先頭を切り捨てたことをモデルに示すためのマーカー文字列。
export const MAX_PTL_RETRIES = 3;
export const PTL_RETRY_MARKER =
  '[earlier conversation truncated for compaction retry]';

/**
 * Group messages by API round.  A new group starts when an `assistant` message
 * appears with a different `message.id` from the previous assistant — i.e. a
 * genuinely new API response, not a continuation of the same streaming turn.
 *
 * The sole boundary gate is the assistant response id.  Streaming chunks from
 * the same API response share an id, so boundaries only fire at the start of a
 * new round.
 *
 * 日本語
 * メッセージを API ラウンドごとにグループ化する。直前の assistant と異なる `message.id` を持つ
 * `assistant` メッセージが現れたら新しいグループを始める — つまり同じストリーミングターンの続きではなく、
 * 本当に新しい API 応答のときだけ区切る。
 *
 * 区切りの判定に使うのは assistant 応答の ID だけ。同じ API 応答のストリーミングチャンクは ID を共有するので、
 * 区切りは新しいラウンドの開始時にしか発生しない。
 * 【補足】user / tool_result などの非 assistant メッセージは直前のグループに追加される。
 * 例: [u1, a(id=1), u2(tool_result), a(id=2), u3] → [[u1, a1, u2], [a2, u3]]
 */
export function groupMessagesByApiRound(
  messages: readonly Message[],
): Message[][] {
  if (messages.length === 0) {
    return [];
  }

  const groups: Message[][] = [];
  let current: Message[] = [];
  let lastAssistantId: string | undefined;

  for (const msg of messages) {
    if (msg.type === 'assistant') {
      if (msg.message.id !== lastAssistantId && current.length > 0) {
        groups.push(current);
        current = [msg];
      } else {
        current.push(msg);
      }
      lastAssistantId = msg.message.id;
    } else {
      current.push(msg);
    }
  }

  if (current.length > 0) {
    groups.push(current);
  }

  return groups;
}

/**
 * Try to extract a token gap from a model API error message.
 * The provider may report errors like:
 *   "Request payload size exceeds the limit: 1048576 bytes"
 *   "Please reduce your prompt; it contains N tokens which exceeds the limit M"
 *   "Input tokens exceed the configured limit of M tokens. Your messages resulted in N tokens."
 * Returns the gap in tokens, or null if unparseable.
 *
 * 日本語
 * モデル API のエラーメッセージから「超過トークン数（gap）」の抽出を試みる。
 * プロバイダーは次のようなエラーを報告することがある:
 *   "Request payload size exceeds the limit: 1048576 bytes"
 *   "Please reduce your prompt; it contains N tokens which exceeds the limit M"
 *   "Input tokens exceed the configured limit of M tokens. Your messages resulted in N tokens."
 * 超過トークン数（N − M）を返し、解析できなければ null を返す。
 * 【補足】「使用数が先」と「上限が先」の 2 通りの語順を正規表現で試す。数値中のカンマ（1,048,576 など）は除去してから解釈する。
 * バイト数のみのメッセージ（1 つ目の例）はトークン数が取れないので null になる。
 */
export function parseTokenGapFromError(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error ?? '');

  const parseGap = (
    match: RegExpMatchArray | null,
    usedIndex: number,
    limitIndex: number,
  ): number | null => {
    const usedText = match?.[usedIndex];
    const limitText = match?.[limitIndex];
    if (!usedText || !limitText) return null;

    const used = parseInt(usedText.replace(/,/g, ''), 10);
    const limit = parseInt(limitText.replace(/,/g, ''), 10);
    if (!isNaN(used) && !isNaN(limit) && used > limit) {
      return used - limit;
    }
    return null;
  };

  // Used count first: "N tokens ... limit M" or "N tokens > maximum M".
  // 使用数が先に来る形: "N tokens ... limit M" や "N tokens > maximum M"。
  const usedFirstGap = parseGap(
    message.match(
      /(\d[\d,]*)\s*tokens?\b[\s\S]*?(?:limit(?:\s+(?:of|is))?|maximum|>)\s*[:=]?\s*(\d[\d,]*)/i,
    ),
    1,
    2,
  );
  if (usedFirstGap !== null) return usedFirstGap;

  // Limit count first: "limit of M tokens ... resulted in N tokens".
  // 上限が先に来る形: "limit of M tokens ... resulted in N tokens"（キャプチャ群の順序が逆なので 2, 1 で渡す）。
  const limitFirstGap = parseGap(
    message.match(
      /(?:configured\s+)?limit(?:\s+(?:of|is))?\s*[:=]?\s*(\d[\d,]*)\s*tokens?\b[\s\S]*?(?:result(?:ed)?\s+in|contains?|used)\s*(\d[\d,]*)\s*tokens?\b/i,
    ),
    2,
    1,
  );
  if (limitFirstGap !== null) return limitFirstGap;

  return null;
}

// 【補足】メディア（画像・PDF 等）が大きすぎることを示すエラーメッセージの断片（小文字で部分一致判定する）。
// `as const` で readonly なリテラル型のタプルにしている（Java の不変リストに近い）。
const MEDIA_TOO_LARGE_MESSAGE_FRAGMENTS = [
  'media_too_large',
  'request_too_large',
  'image_block',
  'document_block',
  'media_budget',
  'too much media',
  'image(s) exceed api size limit',
  'image was too large',
  'request too large (',
  'pdf too large',
  'too many images',
  'too many documents',
] as const;

// 【補足】プロバイダーのエラーオブジェクト内で、ネストしたエラー情報が入っていそうなキー。
const STRUCTURED_PROVIDER_ERROR_KEYS = [
  'message',
  'details',
  'body',
  'error',
  'cause',
] as const;

function isMediaTooLargeMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return MEDIA_TOO_LARGE_MESSAGE_FRAGMENTS.some((fragment) =>
    lower.includes(fragment),
  );
}

// 【補足】文字列が { か [ で始まる場合だけ JSON として解析を試みる（失敗時・非 JSON は undefined）。
// エラーメッセージ本文に JSON が埋め込まれているケースに対応するため。
function parseJsonValue(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

// 【補足】エラーオブジェクトを幅優先探索（キューを使う BFS）でたどり、どこかにメディア過大を示す文字列があれば true。
// - 文字列: 断片一致を確認し、JSON なら解析してさらに探索する
// - オブジェクト: cause / message / details / body / error を探索対象に追加する
// seenObjects / seenStrings で循環参照や同じ値の再訪による無限ループを防ぐ。
// 呼び出し元: fork-compact.ts（要約失敗時に、メディアを除去して再試行すべきかを判断する）。
export function hasStructuredMediaTooLargeDetails(error: unknown): boolean {
  const queue: unknown[] = [error];
  const seenObjects = new Set<object>();
  const seenStrings = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift();
    if (typeof current === 'string') {
      if (seenStrings.has(current)) continue;
      seenStrings.add(current);
      if (isMediaTooLargeMessage(current)) return true;
      const parsed = parseJsonValue(current);
      if (parsed !== undefined) queue.push(parsed);
      continue;
    }
    if (!isRecord(current) || seenObjects.has(current)) continue;
    seenObjects.add(current);

    if (current['cause'] !== undefined) queue.push(current['cause']);
    for (const key of STRUCTURED_PROVIDER_ERROR_KEYS) {
      if (current[key] !== undefined) queue.push(current[key]);
    }
  }

  return false;
}

/** Consume the Provider's normalized classification; wire parsing belongs there. （Provider 側で正規化された分類結果を使うだけ。通信上のエラー形式の解析は Provider の責務。） */
// 【補足】エラーオブジェクトの kind が 'prompt_too_long' なら PTL エラーとみなす。
export function isPromptTooLongError(error: unknown): boolean {
  return isRecord(error) && error['kind'] === 'prompt_too_long';
}

// 【補足】グループ内の全メッセージのブロックを平坦化してトークン数を推定する。
function estimateGroupTokens(group: readonly Message[]): number {
  return estimateBlocksTokenCount(
    group.flatMap((msg) => getContentBlocks(msg)),
  );
}

/**
 * Truncate the oldest API-round groups to reduce the prompt size.
 * Returns the truncated message array, or null if truncation is not possible.
 *
 * 日本語
 * プロンプトのサイズを減らすため、最も古い API ラウンドのグループを切り捨てる。
 * 切り捨て後のメッセージ配列を返し、切り捨てられない場合は null を返す。
 * 【補足】手順:
 * 1. 前回の再試行で付けたマーカー（PTL_RETRY_MARKER の meta user メッセージ）が先頭にあれば取り除く。
 * 2. API ラウンドでグループ化し、グループが 1 つしかなければ null。
 * 3. エラーから超過トークン数が分かれば、それを賄えるまで古いグループから数え、分からなければ 20% のグループを落とす。
 * 4. 少なくとも 1 グループは残す。
 * 5. 残りの先頭が assistant ならマーカーの user メッセージを先頭に挿入する（ロール交互の要件を満たすため）。
 */
export function truncateHeadForPtlRetry(
  messages: Message[],
  error: unknown,
): Message[] | null {
  // Strip any previous retry marker
  // 以前の再試行マーカーがあれば取り除く
  if (
    messages.length > 0 &&
    messages[0]?.type === 'user' &&
    messages[0]?.isMeta
  ) {
    const blocks = getContentBlocks(messages[0]);
    if (blocks[0]?.type === 'text' && blocks[0]?.text === PTL_RETRY_MARKER) {
      messages = messages.slice(1);
    }
  }

  const groups = groupMessagesByApiRound(messages);
  if (groups.length < 2) {
    return null; // Can't drop if only one group （グループが 1 つだけなら落とせない）
  }

  // Calculate how many groups to drop
  // 落とすグループ数を計算する
  const tokenGap = parseTokenGapFromError(error);
  let dropCount: number;

  if (tokenGap !== null) {
    // Drop groups until we cover the gap
    // 超過分を賄えるまでグループを落とす
    let accumulated = 0;
    dropCount = 0;
    for (const group of groups) {
      accumulated += estimateGroupTokens(group);
      dropCount++;
      if (accumulated >= tokenGap) break;
    }
  } else {
    // Fallback: drop 20% of groups
    // フォールバック: グループの 20% を落とす（最低 1 つ）
    dropCount = Math.max(1, Math.floor(groups.length * 0.2));
  }

  // Never drop all groups
  // 全グループを落とすことは決してしない
  dropCount = Math.min(dropCount, groups.length - 1);
  if (dropCount < 1) {
    return null;
  }

  const remaining = groups.slice(dropCount).flat();

  // If the first remaining message is an assistant message, prepend a synthetic
  // user message to satisfy API's role-alternation requirement.
  // 残りの先頭メッセージが assistant なら、API のロール交互（user/assistant が交互に並ぶ）要件を満たすため、
  // 合成した user メッセージを先頭に追加する。
  if (remaining.length > 0 && remaining[0]?.type === 'assistant') {
    remaining.unshift(
      createUserMessage([{ type: 'text' as const, text: PTL_RETRY_MARKER }], {
        isMeta: true,
      }),
    );
  }

  return remaining;
}

/**
 * Wrap an LLM call with prompt-too-long retry logic.
 *
 * If the call fails with a PTL error, truncate the oldest API-round groups
 * from the message history and retry, up to MAX_PTL_RETRIES times.
 *
 * @param generateFn  Function that takes messages and returns a response string.
 * @param messages    The initial message history to send.
 * @returns           The LLM response text.
 * @throws            The original error if retries are exhausted or truncation fails.
 *
 * 日本語
 * LLM 呼び出しを prompt-too-long 再試行ロジックで包む。
 *
 * 呼び出しが PTL エラーで失敗したら、メッセージ履歴から最も古い API ラウンドのグループを切り捨てて再試行する。
 * 最大 MAX_PTL_RETRIES 回まで。
 * （@param generateFn: メッセージを受け取り応答文字列を返す関数。@param messages: 最初に送るメッセージ履歴。
 *   @returns: LLM の応答テキスト。@throws: 再試行が尽きた／切り捨てに失敗した場合は元のエラー。）
 * 【注意: 実装との差異】この JSDoc は withPtlRetry 関数の説明だが、直後の PtlRetryOptions インターフェースの上に置かれている。
 * また PtlRetryOptions の config / beforeTokenCount は withPtlRetry 内では参照されていない（fork-compact.ts は beforeTokenCount を渡している）。
 */
export interface PtlRetryOptions {
  config?: Config;
  beforeTokenCount?: number;
  /** Observer failures must never change truncation or retry decisions. （監視者の失敗が、切り捨てや再試行の判断を変えてはならない。） */
  onRecovery?: (observation: PtlRecoveryObservation) => void;
}

// 【補足】回復の試行 1 回ごとに監視者（onRecovery）へ渡す観測データ（テレメトリ用）。
// outcome: 'ready' = 切り捨てて再試行する、'stopped' = 再試行せず元のエラーを投げる。
export interface PtlRecoveryObservation {
  error: unknown;
  outcome: 'ready' | 'stopped';
  stopReason?: 'non_ptl' | 'retry_exhausted' | 'cannot_truncate';
  attempt: number;
  beforeMessages: number;
  remainingMessages: number;
  droppedMessages: number;
  actionDurationMs?: number;
}

// 【補足】監視者を安全に呼ぶ。observation は遅延生成（関数で渡す）し、監視者が無ければ生成コストもかからない。
// 監視者が Promise を返した場合も、その reject を握りつぶして未処理の Promise 拒否（unhandled rejection）を防ぐ。
function observePtlRecovery(
  observer: PtlRetryOptions['onRecovery'],
  observation: () => PtlRecoveryObservation,
): void {
  try {
    const result = observer?.(observation()) as unknown;
    if (result instanceof Promise) void result.catch(() => {});
  } catch {
    // Passive observers must not alter the request or its error.
    // 受動的な監視者が、リクエストやそのエラーを変えてはならない。
  }
}

// 【補足】`for (;;)` の無限ループで「呼び出し → PTL なら切り捨てて再試行」を繰り返す。
// 成功すれば return、PTL 以外のエラー・回数超過・切り捨て不可なら元のエラーを再スローして抜ける。
export async function withPtlRetry(
  generateFn: (messages: Message[]) => Promise<string>,
  messages: Message[],
  options?: PtlRetryOptions,
): Promise<string> {
  let currentMessages = messages;
  let ptlAttempts = 0;
  let onRecovery: PtlRetryOptions['onRecovery'];
  try {
    onRecovery = options?.onRecovery;
  } catch {
    // Optional observer access cannot change retry behavior.
    // 任意の監視者プロパティへのアクセス（getter が例外を投げる場合など）が再試行の挙動を変えることはない。
  }

  for (;;) {
    try {
      return await generateFn(currentMessages);
    } catch (error) {
      const recoveryStartedAt = onRecovery
        ? observationMonotonicNow()
        : undefined;
      const observe = (
        outcome: PtlRecoveryObservation['outcome'],
        stopReason?: PtlRecoveryObservation['stopReason'],
        remainingMessages = currentMessages.length,
      ) =>
        observePtlRecovery(onRecovery, () => ({
          error,
          outcome,
          stopReason,
          attempt: ptlAttempts,
          beforeMessages: currentMessages.length,
          remainingMessages,
          droppedMessages: currentMessages.length - remainingMessages,
          actionDurationMs: observationElapsedMs(recoveryStartedAt),
        }));
      if (!isPromptTooLongError(error)) {
        observe('stopped', 'non_ptl');
        throw error;
      }

      ptlAttempts++;
      if (ptlAttempts > MAX_PTL_RETRIES) {
        observe('stopped', 'retry_exhausted');
        runLogger.debug(
          `[CompressionV2] PTL retry exhausted after ${ptlAttempts} attempts`,
        );
        throw error;
      }

      const truncated = truncateHeadForPtlRetry(currentMessages, error);
      if (!truncated) {
        observe('stopped', 'cannot_truncate');
        runLogger.debug('[CompressionV2] PTL retry: cannot truncate further');
        throw error;
      }

      runLogger.debug(
        `[CompressionV2] PTL retry attempt ${ptlAttempts}: ` +
          `${currentMessages.length} → ${truncated.length} messages`,
      );
      observe('ready', undefined, truncated.length);
      currentMessages = truncated;
    }
  }
}
