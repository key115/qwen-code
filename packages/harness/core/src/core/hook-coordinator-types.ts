/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック（hook。ユーザーが設定する外部コマンドで、プロンプト送信前や
// 応答完了後などに割り込んで処理を追加・停止できる仕組み）をエージェントループから呼ぶための
// インターフェース HookCoordinatorAdapter と、その戻り値型を定義する。
// 実装は packages/harness/core/src/hooks/coordinators.ts 側にある。
// エージェントループ（query）はこの型だけに依存するため、フック機能の実装詳細と切り離されている。
import type { HookAttachment } from '../attachments/types.js';
import type { StopFailureErrorType, StopFailureOptions } from '../hooks/types.js';
import type { BusinessInfo } from '../qoder/business-info.js';

// ---------------------------------------------------------------------------
// Hook Result Types
// フックの結果の型
// ---------------------------------------------------------------------------

// 【補足】HookBeforeResult: プロンプト送信前（SessionStart / UserPromptSubmit）のフック結果。
// stopped は処理を止める、blocked はプロンプトを拒否する、additionalContext はモデルに追加で渡す文脈。

export interface HookBeforeResult {
  stopped?: boolean;
  /** Shown to user, not sent to model. （ユーザーには表示するが、モデルには送らない） */
  stopReason?: string;
  blocked?: boolean;
  /** From JSON hook additionalContext field. （フックが出力した JSON の additionalContext フィールド由来） */
  additionalContext?: string;
  /** SessionStart/UserPromptSubmit only. （SessionStart / UserPromptSubmit フックでのみ使う） */
  stdoutForModel?: string;
  /** UserPromptSubmit only. （UserPromptSubmit フックでのみ使う） */
  sessionTitle?: string;
  systemMessage?: string;
  suppressOutput?: boolean;
  pendingAttachments?: HookAttachment[];
}

// 【補足】HookAfterResult: 応答完了後（Stop フック）の結果。inject があると、その文字列を
// 新しいユーザーメッセージとして会話を続行させる（query-hook-continuation.ts が処理する）。
export interface HookAfterResult {
  stopped?: boolean;
  blocked?: boolean;
  /** Text to inject as a continuation prompt. （継続用のプロンプトとして注入するテキスト） */
  inject?: string;
  clearContext?: boolean;
  /** Triggered from the Stop hook retry path. （Stop フックの再試行経路から発生したことを示す） */
  retryAsStopHook?: boolean;
  systemMessage?: string;
  additionalContext?: string;
  suppressOutput?: boolean;
  pendingAttachments?: HookAttachment[];
}

// ---------------------------------------------------------------------------
// Adapter Interface
// アダプターのインターフェース
// ---------------------------------------------------------------------------

export interface HookCoordinatorAdapter {
  /**
   * Fires at most once per promptId (deduped). Subsequent calls with the
   * same promptId return null.
   *
   * 日本語
   * promptId ごとに最大 1 回だけ発火する（重複排除される）。同じ promptId での 2 回目以降の呼び出しは null を返す。
   * 【補足】attribution の型を `import('../hooks/types.js').HookRequestAttribution` と書いているのは
   * インライン型 import で、ファイル先頭に import 文を書かずに型だけ参照する書き方。
   */
  fireBefore(
    promptId: string,
    prompt: string,
    imageUrls?: readonly string[],
    requestSetId?: string,
    signal?: AbortSignal,
    attribution?: import('../hooks/types.js').HookRequestAttribution,
  ): Promise<HookBeforeResult | null>;

  /**
   * Only fires when the agent loop has completed (no pending tool calls)
   * and this is the outermost call (not inside a recursive hook continuation).
   *
   * 日本語
   * エージェントループが完了し（未処理のツール呼び出しがない）、かつ最も外側の呼び出し
   * （再帰的なフック継続の内側ではない）ときにだけ発火する。
   */
  fireAfter(
    promptId: string,
    prompt: string,
    response: string,
    options?: {
      requestId?: string;
      stopHookActive?: boolean;
      parentRequestSetId?: string;
      parentBusinessInfo?: Readonly<BusinessInfo>;
      customContext?: Readonly<Record<string, string>>;
      /** Model used for the assistant response that caused this event. （このイベントの原因となったアシスタント応答で使われたモデル） */
      model?: string;
    },
  ): Promise<HookAfterResult | null>;

  /** Drain context from background async hooks completed since last call. （前回の呼び出し以降に完了したバックグラウンド非同期フックの文脈を取り出して空にする） */
  drainPendingAsyncContext(): string | undefined;

  // 【補足】エラーで停止したとき（API エラーなど）に StopFailure フックを発火する。
  fireStopFailure(
    error: StopFailureErrorType,
    options?: StopFailureOptions,
    signal?: AbortSignal,
    model?: string,
  ): Promise<void>;

  dispose(): void;
}
