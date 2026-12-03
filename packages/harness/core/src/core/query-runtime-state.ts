/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントループ 1 回分（1 つの query()）の「実行時状態」
// QueryRuntimeState の型と、その生成・参照・継続用ヘルパーを定義する。
// ループは「状態を受け取り → モデル要求 → 結果に応じて新しい状態を作る」を繰り返す。
// 状態は直接書き換えず createContinuationState() で新オブジェクトを作り、transition（遷移理由）を記録する。
// 主な利用箇所: event-bus/conversation/submit.ts（初期状態の生成）、
// event-bus/conversation/model-settled.ts・core/query-recovery.ts（継続状態の生成）、
// event-bus/llm/request-preparation-helpers.ts（要求に載せる履歴の切り出し）。
import type { ModelStreamMessage } from '../provider/modelStreamRequest.js';
import type { Message, UserMessage } from '../protocol/transcript/message.js';
import {
  createAutoCompactTrackingState,
  type AutoCompactTrackingState,
} from '../compression-v2/types.js';

// 【補足】次のループ反復へ進む理由（遷移理由）を表す判別共用体（discriminated union）。
// `reason` の文字列リテラルで種類を区別し、種類ごとに追加フィールド（attempt 等）を持つ。
// Java なら sealed interface + record 群に相当。ログ・診断や分岐判定に使われる。
//   next_turn: ツール実行後の通常の次ターン / after_hook_continuation: after フックが続行を要求
//   stop_hook_blocking: Stop フックが終了をブロック / max_output_tokens_*: 出力上限のリカバリー
//   prompt_too_long_recovery / reactive_compact_retry: 長すぎるプロンプトの立て直し
//   token_budget_continuation / goal_auto_continuation: 予算・ゴールによる自動継続
//   malformed_tool_use_retry: 壊れたツール呼び出しの再試行
export type QueryTransition =
  | { reason: 'next_turn' }
  | { reason: 'after_hook_continuation' }
  | { reason: 'stop_hook_blocking' }
  | { reason: 'max_output_tokens_escalate'; nextMaxOutputTokens: number }
  | { reason: 'max_output_tokens_recovery'; attempt: number }
  | { reason: 'prompt_too_long_recovery'; attempt: number }
  | { reason: 'reactive_compact_retry' }
  | { reason: 'token_budget_continuation' }
  | { reason: 'goal_auto_continuation' }
  | { reason: 'malformed_tool_use_retry' };

// 【補足】ループの実行時状態。主なフィールド:
//   messages: 実行時の会話履歴（要求のたびにここから API 用メッセージを投影する）
//   turnCount: 何ターン目か（maxTurns 判定に使う）
//   transition: この状態になった理由
//   stopHookActive: Stop フックによる継続中か（無限継続防止に使う）
//   maxOutputTokensRecoveryCount / malformedToolUseRetryCount: 各リカバリーの試行回数
//   maxOutputTokensOverride: 出力トークン上限を引き上げた値
//   hasAttemptedReactiveCompact: リアクティブ圧縮を既に試したか（1 回限り）
//   pendingUserMessageUuid: まだモデルに送れていないユーザーメッセージの UUID
//   preProjectedMessages(/Count): 投影済み API メッセージのキャッシュ
//   compressionState: プロンプト長超過リトライの回数
export interface QueryRuntimeState {
  messages: Message[];
  /** 压缩后覆盖初始记忆快照；undefined 时沿用 query 启动时的前缀。 （圧縮後に初期のメモリスナップショットを上書きする値。undefined なら query 開始時の先頭部分をそのまま使う） */
  startupMemoryContext?: Readonly<Record<string, string>>;
  turnCount: number;
  transition?: QueryTransition;
  stopHookActive: boolean;
  maxOutputTokensRecoveryCount: number;
  malformedToolUseRetryCount: 0 | 1;
  maxOutputTokensOverride?: number;
  hasAttemptedReactiveCompact: boolean;
  pendingToolUseSummary?: Promise<null>;
  pendingUserMessageUuid?: string;
  preProjectedMessages?: readonly ModelStreamMessage[];
  preProjectedMessageCount?: number;
  compressionState?: {
    promptTooLongRetryCount: number;
  };
  /** Auto-compact retry budget for this user query only. （このユーザークエリ限定の自動圧縮（auto-compact）リトライ予算） */
  autoCompactTracking: AutoCompactTrackingState;
}

// 【補足】新しいユーザー入力で query を始めるときの初期状態を作る。
// 履歴 + ユーザーメッセージ + その後ろの添付（messagesAfterUser）を並べ、
// ユーザーメッセージを「未送信（pending）」として記録する。カウンター類はすべて 0 から。
export function createInitialQueryRuntimeState(options: {
  history: readonly Message[] | undefined;
  userMessage: UserMessage;
  messagesAfterUser?: readonly Message[];
  maxOutputTokensOverride?: number;
  preProjectedMessages?: readonly ModelStreamMessage[];
  preProjectedMessageCount?: number;
  stopHookActive?: boolean;
}): QueryRuntimeState {
  const {
    history,
    userMessage,
    messagesAfterUser,
    maxOutputTokensOverride,
    preProjectedMessages,
    preProjectedMessageCount,
  } = options;

  return {
    messages: [...(history ?? []), userMessage, ...(messagesAfterUser ?? [])],
    turnCount: 0,
    stopHookActive: options.stopHookActive ?? false,
    maxOutputTokensRecoveryCount: 0,
    malformedToolUseRetryCount: 0,
    maxOutputTokensOverride,
    hasAttemptedReactiveCompact: false,
    pendingToolUseSummary: undefined,
    pendingUserMessageUuid: userMessage.uuid,
    preProjectedMessages,
    preProjectedMessageCount,
    compressionState: {
      promptTooLongRetryCount: 0,
    },
    autoCompactTracking: createAutoCompactTrackingState(),
  };
}

// 【補足】新しいユーザーメッセージを足さずに、既存履歴だけから始める初期状態を作る
// （継続・再開フロー、skipInitialUserMessage 時など）。pendingUserMessageUuid は無し。
// 呼び出し元: event-bus/conversation/submit.ts、event-bus/query/query-stream.ts。
export function createHistoryOnlyRuntimeState(options: {
  history: readonly Message[] | undefined;
  maxOutputTokensOverride?: number;
  preProjectedMessages?: readonly ModelStreamMessage[];
  preProjectedMessageCount?: number;
  stopHookActive?: boolean;
}): QueryRuntimeState {
  const {
    history,
    maxOutputTokensOverride,
    preProjectedMessages,
    preProjectedMessageCount,
  } = options;

  return {
    messages: [...(history ?? [])],
    turnCount: 0,
    stopHookActive: options.stopHookActive ?? false,
    maxOutputTokensRecoveryCount: 0,
    malformedToolUseRetryCount: 0,
    maxOutputTokensOverride,
    hasAttemptedReactiveCompact: false,
    pendingToolUseSummary: undefined,
    pendingUserMessageUuid: undefined,
    preProjectedMessages,
    preProjectedMessageCount,
    compressionState: {
      promptTooLongRetryCount: 0,
    },
    autoCompactTracking: createAutoCompactTrackingState(),
  };
}

// 【補足】未送信のユーザーターンの先頭（ユーザーメッセージ本体）を返す。
export function getPendingUserMessage(
  state: QueryRuntimeState,
): UserMessage | undefined {
  return getPendingTurnMessages(state)?.[0];
}

/**
 * Returns the unsent user turn as one ordered bundle.
 *
 * Input attachments are inserted immediately after the current user message,
 * so the pending user is not necessarily the final runtime message. Treating
 * the entire suffix as one bundle keeps the user and its attachments outside
 * compaction and lets callers restore them in their original order.
 *
 * 日本語
 * 未送信のユーザーターンを、順序付きの 1 つのまとまりとして返す。
 * 入力添付は現在のユーザーメッセージの直後に挿入されるので、保留中のユーザーメッセージが
 * 実行時履歴の最後とは限らない。末尾部分全体を 1 まとまりとして扱うことで、ユーザーメッセージと
 * その添付を圧縮対象から外し、呼び出し側が元の順序で復元できるようにする。
 * 【補足】戻り値型 `readonly [UserMessage, ...Message[]]` は「先頭が必ず UserMessage で、
 * その後に 0 個以上の Message が続く」読み取り専用タプル（TypeScript の可変長タプル型）。
 */
export function getPendingTurnMessages(
  state: QueryRuntimeState,
): readonly [UserMessage, ...Message[]] | undefined {
  if (!state.pendingUserMessageUuid) {
    return undefined;
  }

  // The pending turn is always the runtime-history suffix: the current user
  // message followed only by its input attachments. Scan back from the end so
  // this stays cheap on long histories instead of scanning from the front on
  // every request.
  // 保留中のターンは必ず実行時履歴の末尾にある: 現在のユーザーメッセージと、その入力添付だけが続く。
  // 毎回の要求で先頭から走査すると長い履歴で遅くなるので、末尾から逆向きに探す。
  let userIndex = state.messages.length - 1;
  while (userIndex >= 0 && state.messages[userIndex]?.type === 'attachment') {
    userIndex--;
  }

  const pendingUser = state.messages[userIndex];
  if (
    pendingUser?.type !== 'user' ||
    pendingUser.uuid !== state.pendingUserMessageUuid
  ) {
    return undefined;
  }

  return [pendingUser, ...state.messages.slice(userIndex + 1)];
}

// 【補足】要求の「土台となる履歴」を返す。未送信ターン（ユーザーメッセージ + 添付）を除いた部分で、
// さらに pendingRequestMessages（要求末尾に別途載せるメッセージ）と UUID が重なるものを除く。
// 末尾に載せるものと重複させないためで、呼び出し元は
// event-bus/llm/request-preparation-helpers.ts（末尾には getPendingTurnMessages 等を付け直す）。
export function getRequestBaseHistory(
  state: QueryRuntimeState,
  pendingRequestMessages: readonly Message[] = [],
): readonly Message[] {
  const pendingTurn = getPendingTurnMessages(state);
  const history = pendingTurn
    ? state.messages.slice(0, state.messages.length - pendingTurn.length)
    : state.messages;
  if (pendingRequestMessages.length === 0) return history;
  const pendingIds = new Set(
    pendingRequestMessages.map((message) => message.uuid),
  );
  return history.filter((message) => !pendingIds.has(message.uuid));
}

// 【補足】現在の状態に patch を上書きした新しい状態を作り、遷移理由を記録する。
// `Partial<T> & Pick<T, 'messages'>` は「全フィールド任意、ただし messages だけは必須」という型。
// スプレッド構文 `{ ...state, ...patch }` は後に書いた方が優先されるオブジェクトのコピー（浅いコピー）。
export function createContinuationState(
  state: QueryRuntimeState,
  patch: Partial<QueryRuntimeState> & Pick<QueryRuntimeState, 'messages'>,
  transition: QueryTransition,
): QueryRuntimeState {
  return {
    ...state,
    ...patch,
    transition,
  };
}
