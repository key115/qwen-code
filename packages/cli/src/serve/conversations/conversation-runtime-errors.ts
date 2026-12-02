/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Conversations ランタイムの所有権（どのデーモンプロセスが
// 会話ランタイムを専有しているか）に関するエラー型とファクトリ関数を定義する。
// 主に conversation-runtime-ownership.ts / conversation-runtime-manager.ts から投げられ、
// packages/cli/src/serve/server/error-response.ts で HTTP 503 応答（code / retryable 付き）に変換される。
// retryable=true は「一時的なので再試行で回復しうる」、false は「状態が検証不能で再試行しても無駄」を表す。

export type ConversationRuntimeOwnershipErrorCode =
  | 'conversation_runtime_in_use'
  | 'conversation_runtime_unavailable'
  | 'conversation_root_compromised'
  | 'conversation_runtime_ownership_compromised';

// 【補足】Record<K, V> はキー K すべてに値 V を持つオブジェクト型。ユニオン型の全コードを
// 網羅しないとコンパイルエラーになるため、コード追加時のメッセージ書き忘れを防げる。
const DEFAULT_MESSAGES: Record<ConversationRuntimeOwnershipErrorCode, string> =
  {
    conversation_runtime_in_use:
      'The Conversations runtime is owned by another daemon.',
    conversation_runtime_unavailable:
      'The Conversations runtime is temporarily unavailable.',
    conversation_root_compromised:
      'The Conversations root could not be verified.',
    conversation_runtime_ownership_compromised:
      'The Conversations runtime ownership state could not be verified.',
  };

// 【補足】コンストラクタ引数の `readonly code` はパラメータプロパティ（parameter property）で、
// 宣言と同時にフィールドへ代入される TypeScript 固有の省略記法。`options.cause` は
// ES2022 の Error cause（原因例外の連鎖。Java の Throwable(cause) に相当）。
export class ConversationRuntimeOwnershipError extends Error {
  readonly status = 503;

  constructor(
    readonly code: ConversationRuntimeOwnershipErrorCode,
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(DEFAULT_MESSAGES[code], options);
    this.name = 'ConversationRuntimeOwnershipError';
  }
}

// 【補足】以下はコードごとのファクトリ関数。in_use / unavailable は再試行可能、
// ownership_compromised / root_compromised（所有状態やルートディレクトリが検証できない）は再試行不可。
export function conversationRuntimeInUseError(): ConversationRuntimeOwnershipError {
  return new ConversationRuntimeOwnershipError(
    'conversation_runtime_in_use',
    true,
  );
}

export function conversationRuntimeUnavailableError(
  cause?: unknown,
): ConversationRuntimeOwnershipError {
  return new ConversationRuntimeOwnershipError(
    'conversation_runtime_unavailable',
    true,
    { cause },
  );
}

export function conversationRuntimeOwnershipCompromisedError(
  cause?: unknown,
): ConversationRuntimeOwnershipError {
  return new ConversationRuntimeOwnershipError(
    'conversation_runtime_ownership_compromised',
    false,
    { cause },
  );
}

export function conversationRootCompromisedError(
  cause?: unknown,
): ConversationRuntimeOwnershipError {
  return new ConversationRuntimeOwnershipError(
    'conversation_root_compromised',
    false,
    { cause },
  );
}
