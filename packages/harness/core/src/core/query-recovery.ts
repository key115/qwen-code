/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル応答が「失敗に近い形」で終わったときに、ループを止めずに
// 立て直すための「次のループ状態（QueryRuntimeState）」を組み立てる純粋関数群。
// どの関数も状態を書き換えず、createContinuationState()（query-runtime-state.ts）で
// 新しい状態オブジェクトを作って返す（イミュータブル更新。Java の record をコピーして作り直す感覚）。
// 扱うリカバリーの種類:
//   1. 壊れた tool_use（JSON 不正など）→ 是正指示メッセージを足して 1 回だけ再試行
//   2. 出力トークン上限（max_tokens）到達 → まず上限を引き上げて再試行（escalation）、
//      それでもダメなら「続きから再開して」というメッセージを足して最大 2 回まで続行
//   3. プロンプトが長すぎる（prompt too long, PTL）→ 履歴の先頭を削って再試行
//   4. リアクティブ圧縮（エラーを受けてから行う圧縮）後の履歴で再試行
// 主な呼び出し元: event-bus/conversation/model-settled.ts（応答確定後の分岐）、
// event-bus/llm/llm-handler.ts（上限引き上げ判定）、event-bus/llm/request-preparation.ts（リアクティブ圧縮）。
import {
  MAX_PTL_RETRIES,
  truncateHeadForPtlRetry,
} from '../compression-v2/ptl-retry.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type { ModelAbandonedToolCall } from '../provider/event/modelCompleteEvent.js';
import type {
  AssistantMessage,
  Message,
} from '../protocol/transcript/message.js';
import { MALFORMED_TOOL_USE_RETRY_PROMPT } from './malformed-tool-use.js';

import {
  createContinuationState,
  type QueryRuntimeState,
} from './query-runtime-state.js';
// 【補足】max_tokens による「続きから再開」リカバリーを 1 クエリ内で何回まで許すか。
// 無限に続けると同じ失敗を繰り返してコストだけ増えるため上限を設ける。

export const MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 2;
// 【補足】モデルが壊れた tool_use（引数 JSON が不正など）を返したときの再試行状態を作る。
// 手順:
//   1. 「ツール呼び出しが不正だったので正しく出し直して」という是正メッセージ
//      （MALFORMED_TOOL_USE_RETRY_PROMPT）を isMeta（システム由来の合成メッセージ）として作る。
//   2. 履歴 = 既存履歴 + 壊れたアシスタント応答 + 是正メッセージ として次ターンへ進める。
//   3. malformedToolUseRetryCount を 1 にして、再試行は 1 回だけに制限する
//      （model-settled.ts 側で 1 のときに再度壊れていれば諦める）。
// 戻り値の correctiveMessage は、呼び出し側がトランスクリプトへ yield/保存するために返している。

export function buildMalformedToolUseRecoveryState(options: {
  state: QueryRuntimeState;
  assistantMessages: readonly AssistantMessage[];
  promptId: string;
  permissionMode?: string;
  nextTurnCount: number;
}): {
  state: QueryRuntimeState;
  correctiveMessage: ReturnType<typeof createUserMessage>;
} {
  const { state, assistantMessages, promptId, permissionMode, nextTurnCount } =
    options;
  const correctiveMessage = createUserMessage(MALFORMED_TOOL_USE_RETRY_PROMPT, {
    isMeta: true,
    permissionMode,
    origin: { kind: 'malformed-tool-use-retry' },
  });
  correctiveMessage.promptId = promptId;

  return {
    state: createContinuationState(
      state,
      {
        messages: [...state.messages, ...assistantMessages, correctiveMessage],
        pendingUserMessageUuid: correctiveMessage.uuid,
        turnCount: nextTurnCount,
        malformedToolUseRetryCount: 1,
      },
      { reason: 'malformed_tool_use_retry' },
    ),
    correctiveMessage,
  };
}

export function shouldRecoverFromMaxOutputTokens(stopReason: string | null) {
  // 【補足】停止理由（stopReason）が 'max_tokens'＝出力トークン上限で途中切れしたかを判定する。
  return stopReason === 'max_tokens';
}

export function buildMaxOutputTokensRecoveryState(options: {
  // 【補足】出力上限で切れた応答の「続きを書かせる」ための状態を作る。上限回数に達していれば null
  // （＝リカバリーしない。呼び出し側は通常の終了処理へ進む）。
  // abandonedToolCalls は出力上限で途中切れになり実行されなかったツール呼び出しで、
  // プロンプトに列挙して「必要なら小分けにして出し直して」とモデルに伝える。
  // 【補足】maxOutputTokensOverride を undefined に戻すのは、引き上げ（escalation）済みの上限を
  // 解除して既定値で再開するため。
  state: QueryRuntimeState;
  promptId: string;
  permissionMode?: string;
  abandonedToolCalls?: readonly ModelAbandonedToolCall[];
}): QueryRuntimeState | null {
  const { state, promptId, permissionMode, abandonedToolCalls } = options;
  if (state.maxOutputTokensRecoveryCount >= MAX_OUTPUT_TOKENS_RECOVERY_LIMIT) {
    return null;
  }

  const basePrompt = `Output token limit hit. Resume directly — no apology or recap.
Continue from the last verifiable point in the visible conversation and tool results.
Break the remaining work into smaller pieces.`;
  const abandonedLines = abandonedToolCalls
    ?.filter((call) => call.id || call.name)
    .map((call) => {
      if (call.id && call.name) return `- ${call.id} (${call.name})`;
      return `- ${call.name || call.id}`;
    });
  const prompt =
    abandonedLines && abandonedLines.length > 0
      ? `${basePrompt}

The following tool calls were cut off by the output limit and were not executed:
${abandonedLines.join('\n')}
Reissue them in smaller pieces if still needed.`
      : basePrompt;

  const recoveryMessage = createUserMessage(prompt, {
    isMeta: true,
    permissionMode,
    origin: { kind: 'human' },
  });
  recoveryMessage.promptId = promptId;

  return createContinuationState(
    state,
    {
      messages: [...state.messages, recoveryMessage],
      pendingUserMessageUuid: recoveryMessage.uuid,
      maxOutputTokensRecoveryCount: state.maxOutputTokensRecoveryCount + 1,
      maxOutputTokensOverride: undefined,
    },
    {
      reason: 'max_output_tokens_recovery',
      attempt: state.maxOutputTokensRecoveryCount + 1,
    },
  );
}

export function getEscalatedMaxOutputTokens(options: {
  currentOverride?: number;
  requestedMaxOutputTokens?: number;
  modelMaxOutputTokens?: number;
// 【補足】出力上限（max_tokens）で切れたとき、モデルの最大出力トークン数まで上限を引き上げて
// 同じ要求を再試行できるかを判定し、引き上げ後の値を返す（できなければ null）。
// null になる条件:
//   - 呼び出し側（ユーザー設定等）が明示的に上限を指定している（requestedMaxOutputTokens あり）
//     → 指定を尊重して勝手に増やさない
//   - モデルの最大出力値が不明/0 以下
//   - currentOverride が未設定（【推測】初回は上限を抑えた既定値で要求し、override が設定済みの
//     ときだけ引き上げ対象になる設計。設定箇所は呼び出し側の準備処理を参照）
//   - すでにモデル最大値以上になっている（これ以上増やせない）
// 呼び出し元: event-bus/llm/llm-handler.ts（結果を 'max_tokens_escalatable' 失敗として返す）。
}): number | null {
  const { currentOverride, requestedMaxOutputTokens, modelMaxOutputTokens } =
    options;

  if (requestedMaxOutputTokens !== undefined) {
    return null;
  }

  const current = currentOverride;
  if (!modelMaxOutputTokens || modelMaxOutputTokens <= 0) {
    return null;
  }
  if (current === undefined) {
    return null;
  }
  if (modelMaxOutputTokens <= current) {
    return null;
  }
  return modelMaxOutputTokens;
}

export function buildMaxOutputTokensEscalationState(options: {
  state: QueryRuntimeState;
  nextMaxOutputTokens: number;
// 【補足】上限引き上げ後の値（nextMaxOutputTokens）で同じ履歴のまま再要求するための状態を作る。
// 履歴にメッセージは足さない（切れた応答は破棄してやり直す）。
// 呼び出し元: event-bus/conversation/model-settled.ts の 'max_tokens_escalatable' 分岐。
}): QueryRuntimeState {
  return createContinuationState(
    options.state,
    {
      messages: options.state.messages,
      maxOutputTokensOverride: options.nextMaxOutputTokens,
    },
    {
      reason: 'max_output_tokens_escalate',
      nextMaxOutputTokens: options.nextMaxOutputTokens,
    },
  );
}

export function buildPromptTooLongRecoveryState(options: {
  state: QueryRuntimeState;
  // 【補足】「プロンプトが長すぎる」（prompt too long, PTL）エラーからのリカバリー状態を作る。
  // 手順:
  //   1. 試行回数が MAX_PTL_RETRIES に達していれば null（諦める）。
  //   2. truncateHeadForPtlRetry() で履歴の先頭（古い部分）を削る。削れなければ null。
  //   3. 削った履歴の最後が「処理待ちのユーザーメッセージ」と同じ UUID ならそれを保持、
  //      そうでなければ保留状態を解除する。
  //   4. 事前投影キャッシュ（preProjectedMessages）は履歴と食い違うので破棄し、
  //      compressionState の試行回数を +1 する。
  error: unknown;
}): QueryRuntimeState | null {
  const { state, error } = options;
  const currentCount = state.compressionState?.promptTooLongRetryCount ?? 0;
  if (currentCount >= MAX_PTL_RETRIES) {
    return null;
  }
  const truncated = truncateHeadForPtlRetry([...state.messages], error);
  if (!truncated) {
    return null;
  }

  const nextPendingUserMessage = truncated.at(-1);
  const pendingUserMessageUuid =
    nextPendingUserMessage?.type === 'user' &&
    nextPendingUserMessage.uuid === state.pendingUserMessageUuid
      ? nextPendingUserMessage.uuid
      : undefined;

  const nextAttempt = currentCount + 1;

  return createContinuationState(
    state,
    {
      messages: truncated,
      pendingUserMessageUuid,
      preProjectedMessages: undefined,
      preProjectedMessageCount: undefined,
      compressionState: {
        ...(state.compressionState ?? { promptTooLongRetryCount: 0 }),
        promptTooLongRetryCount: nextAttempt,
      },
    },
    {
      reason: 'prompt_too_long_recovery',
      attempt: nextAttempt,
    },
  );
}

/**
 * Build a QueryRuntimeState that replaces the current messages with the
 * reactively-compacted history, clears pre-projected caches, and marks
 * `hasAttemptedReactiveCompact` so the reactive path fires at most once
 * per query iteration.
 *
 * 日本語
 * 現在のメッセージを、リアクティブ圧縮（reactive compact: エラーを受けてから実行する圧縮）
 * 済みの履歴に置き換えた QueryRuntimeState を作る。事前投影キャッシュを消し、
 * `hasAttemptedReactiveCompact` を立てて、1 回のクエリ反復でリアクティブ経路が最大 1 回しか
 * 動かないようにする（無限に圧縮→失敗を繰り返さないため）。
 * 呼び出し元: event-bus/llm/request-preparation.ts。
 */
export function buildReactiveCompactRecoveryState(options: {
  state: QueryRuntimeState;
  newHistory: readonly Message[];
}): QueryRuntimeState {
  const { state, newHistory } = options;

  // Preserve the pending user message if it survived compaction.
  // 処理待ちのユーザーメッセージが圧縮後も残っていれば、その保留状態を維持する。
  const pendingUuid = state.pendingUserMessageUuid;
  const preservedPending =
    pendingUuid !== undefined &&
    newHistory.some(
      (m) => m.type === 'user' && (m as { uuid?: string }).uuid === pendingUuid,
    )
      ? pendingUuid
      : undefined;

  return createContinuationState(
    state,
    {
      messages: [...newHistory],
      hasAttemptedReactiveCompact: true,
      pendingUserMessageUuid: preservedPending,
      // Clear pre-projected caches so the next iteration re-projects from
      // the freshly compacted history.
      // 事前投影キャッシュを消し、次の反復では圧縮直後の履歴から投影し直させる。
      preProjectedMessages: undefined,
      preProjectedMessageCount: undefined,
    },
    { reason: 'reactive_compact_retry' },
  );
}
