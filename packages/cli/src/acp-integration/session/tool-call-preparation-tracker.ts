/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM のストリーミング応答中、ツール呼び出し（function call）の引数がまだ
// 完全に届いていない段階で、ACP クライアントへ「準備中（phase: 'preparing'）」のツールカードを先行表示するための
// 追跡クラス ToolCallPreparationTracker を提供する。
// - 呼び出し元: session/Session.ts。モデルへのストリーム要求 1 回ごとに new し、チャンク受信ごとに observe()、
//   完全な関数呼び出しを解析したら resolve()、ツール実行へ渡すときに takePending()、
//   リトライ・フォールバック・キャンセル時に discard() を呼ぶ。
// - 送信は ToolCallEmitter（emitters/tool-call-emitter.ts）経由。
// 目的: 大きな引数（長いファイル内容など）を生成している間もユーザーに「ツールを準備中」と見せ、
// かつ最終的に実行されなかった準備中カードを確実に「破棄」状態で閉じること。
import type { FunctionCall, GenerateContentResponse } from '@google/genai';
import {
  getToolCallPreparations,
  type ToolCallPreparation,
} from '@qwen-code/qwen-code-core';
import type { ToolCallEmitter } from './emitters/tool-call-emitter.js';

/**
 * Tracks preparations exposed to ACP before their complete function calls are
 * parsed. Each model stream gets its own instance so retries, fallbacks, and
 * cancellation cannot leak pending calls into a later attempt.
 *
 * 日本語
 * 完全な関数呼び出しが解析される前に ACP へ公開した「準備中」状態を追跡する。モデルのストリームごとに
 * 専用のインスタンスを持つため、リトライ・フォールバック・キャンセルによって保留中の呼び出しが
 * 後続の試行に漏れ出すことはない。
 */
export class ToolCallPreparationTracker {
  /** Contains only calls whose start frame was emitted successfully. （開始フレームの送信に成功した呼び出しだけを保持する。callId → ツール名） */
  private readonly pending = new Map<string, string>();
  /** Contains calls whose start frame was intentionally suppressed. （開始フレームを意図的に抑止した呼び出しを保持する。emitStart が false を返した＝表示対象外のツール等） */
  private readonly suppressed = new Set<string>();
  /** Calls parsed completely but not yet handed to tool execution. （完全に解析済みだが、まだツール実行に引き渡していない呼び出し） */
  private readonly resolved = new Set<string>();
  // 【補足】この応答（試行）でツール呼び出しを一度でも見たか。Session.ts 側で「応答がツール呼び出しを含むか」の判定に使う。
  private sawToolCall = false;

  // 【補足】コンストラクタ引数に `private readonly` を付けると、同名のフィールド宣言と代入を同時に行う
  // （TypeScript のパラメータプロパティ。Java でフィールド宣言＋コンストラクタ内代入を書くのと同じ）。
  constructor(private readonly emitter: ToolCallEmitter) {}

  /** Whether this response has started or produced any tool call. （この応答がツール呼び出しを開始した、または生成したか） */
  get hasToolCall(): boolean {
    return this.sawToolCall;
  }

  /**
   * Emits at most one preparing frame per call ID before the full call arrives.
   *
   * 日本語
   * 完全な呼び出しが届く前に、呼び出し ID ごとに最大 1 回だけ「準備中」フレームを送る。
   * 【補足】ストリームのチャンク（GenerateContentResponse）を受け取るたびに呼ばれる。
   */
  async observe(response: GenerateContentResponse): Promise<void> {
    const preparations = getToolCallPreparations(response);
    // Set before the first await, so no reader sees the response without a
    // tool call while its frame is being emitted.
    // 日本語: 最初の await より前にフラグを立てる。フレーム送信の待機中に他の処理がこの応答を参照しても、
    // 「ツール呼び出しなし」と誤認しないようにするため。
    if (preparations.length > 0 || (response.functionCalls?.length ?? 0) > 0) {
      this.sawToolCall = true;
    }
    for (const preparation of preparations) {
      await this.prepare(preparation);
    }
  }

  /** Emits the preparing frame of one streamed call, at most once per call ID. （ストリーム中の 1 件の呼び出しについて「準備中」フレームを送る。呼び出し ID ごとに最大 1 回） */
  async prepare(preparation: ToolCallPreparation): Promise<void> {
    this.sawToolCall = true;
    if (
      this.pending.has(preparation.callId) ||
      this.suppressed.has(preparation.callId)
    ) {
      return;
    }

    // 【補足】引数はまだ揃っていないので空オブジェクトで開始フレームを送る。
    // emitStart が false を返した場合（表示しないツール等）は suppressed に記録し、以後このIDは無視する。
    const emitted = await this.emitter.emitStart({
      callId: preparation.callId,
      toolName: preparation.toolName,
      args: {},
      status: 'pending',
      phase: 'preparing',
    });
    if (emitted) {
      this.pending.set(preparation.callId, preparation.toolName);
    } else {
      this.suppressed.add(preparation.callId);
    }
  }

  /** Resolves preparations once their complete function calls arrive. （完全な関数呼び出しが届いた準備中呼び出しを「解決済み」にする。解決済みは discard() の通常呼び出しで破棄されない） */
  resolve(functionCalls: readonly FunctionCall[]): void {
    for (const functionCall of functionCalls) {
      if (functionCall.id && this.pending.has(functionCall.id)) {
        this.resolved.add(functionCall.id);
      }
    }
  }

  /** Takes every call still shown as preparing, for its owner to settle. （準備中として表示中の呼び出しをすべて取り出し、所有者（ツール実行側）が決着させられるよう引き渡す。内部状態はクリアされる） */
  takePending(): Array<{ callId: string; toolName: string }> {
    const pending = [...this.pending].map(([callId, toolName]) => ({
      callId,
      toolName,
    }));
    this.pending.clear();
    this.resolved.clear();
    return pending;
  }

  /**
   * Terminates unresolved preparations. The map is cleared first so repeated
   * cleanup, including re-entry after an emission failure, cannot emit twice.
   *
   * 日本語
   * 未解決の準備中呼び出しを終了させる。先に Map をクリアするので、送信失敗後の再入を含め、
   * 後片付けが繰り返されても二重に送信することはない。
   *
   * @param includeResolved 【補足】true なら解決済みの呼び出しも破棄する（試行全体を放棄する場合）。
   *   false（既定）なら解決済みはツール実行に引き継がれるので残す。
   */
  async discard(includeResolved = false): Promise<void> {
    // Discarding resolved calls abandons the whole attempt, tool calls and all.
    // 日本語: 解決済みの呼び出しまで破棄するのは、ツール呼び出しを含めて試行全体を放棄することを意味する
    // （そのため sawToolCall もリセットする）。
    if (includeResolved) this.sawToolCall = false;
    const pending = [...this.pending.entries()];
    this.pending.clear();
    const resolved = new Set(this.resolved);
    this.resolved.clear();
    let firstError: unknown;
    let hasError = false;

    for (const [callId, toolName] of pending) {
      if (!includeResolved && resolved.has(callId)) continue;

      try {
        await this.emitter.emitPreparationDiscarded(callId, toolName);
      } catch (error) {
        // One failed ACP update must not prevent the remaining calls from being
        // finalized. Preserve the first failure and throw it after all attempts.
        // 日本語: ACP 更新が 1 件失敗しても、残りの呼び出しの終了処理を妨げてはならない。
        // 最初の失敗を保持しておき、すべて試し終えてから投げる。
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }

    if (hasError) {
      throw firstError;
    }
  }
}
