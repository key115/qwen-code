/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  HookCoordinatorAdapter,
  HookBeforeResult,
  HookAfterResult,
} from '../core/hook-coordinator-types.js';
import type { Config } from '../config/config.js';
import type { HookSystem } from './hookSystem.js';
import {
  HookEventName,
  UserPromptSubmitHookOutput,
  type StopFailureErrorType,
  type StopFailureOptions,
} from './types.js';

import { executeAutoDream } from '../services/autoDream/index.js';

// 【補足】このファイルの役割:
// - core/hook-coordinator-types.ts で定義された HookCoordinatorAdapter の実装クラス群。
//   エージェントループ（query）は「プロンプト送信前（fireBefore）」「応答完了後（fireAfter）」
//   「エラー停止時（fireStopFailure）」にこのアダプター経由でフックを発火する。
// - 3 種類の実装:
//   1. NoopHookCoordinator: フック無効時に使う「何もしない」実装（Null Object パターン）。
//   2. DefaultHookCoordinator: メインエージェント用。UserPromptSubmit / Stop フックを発火する。
//      packages/harness/cli/src/thread-manager/thread-session/threadSession.ts や
//      packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts で生成される。
//   3. SubagentHookCoordinator: サブエージェント用。完了時に SubagentStop フックを発火する
//      （agents/run-agent.ts で生成）。
// - 実際のフック実行は HookSystem（hookSystem.ts）に委譲し、ここでは結果を
//   HookBeforeResult / HookAfterResult に変換する役割を担う。

// 【補足】フックが無効な場合の実装。すべて「結果なし」を返すので、呼び出し側は null チェックだけで済む。
export class NoopHookCoordinator implements HookCoordinatorAdapter {
  async fireBefore(): Promise<HookBeforeResult | null> {
    return null;
  }

  async fireAfter(): Promise<HookAfterResult | null> {
    return null;
  }

  drainPendingAsyncContext(): string | undefined {
    return undefined;
  }

  async fireStopFailure(): Promise<void> {}

  dispose(): void {}
}

// 【補足】Stop / SubagentStop フックの集約済み出力（DefaultHookOutput 系クラス）のうち、
// processAfterHookOutput() が使うメソッド・プロパティだけを抜き出した構造的な型。
// TypeScript は構造的型付け（structural typing）なので、implements を宣言しなくても
// この形を満たすオブジェクトなら渡せる（Java の名前的型付けとの違い）。
interface HookOutputLike {
  shouldStopExecution(): boolean;
  shouldClearContext(): boolean;
  isBlockingDecision(): boolean;
  getEffectiveReason(): string;
  getAdditionalContext(): string | undefined;
  systemMessage?: string;
  modelInjection?: string;
  suppressOutput?: boolean;
}

// 【補足】Stop / SubagentStop フックの出力を HookAfterResult に変換する共通処理。
// 判定の優先順位:
//   1. shouldStopExecution()（continue: false）→ stopped: true。会話をそこで終了させる。
//   2. isBlockingDecision()（decision が deny。フック JSON の "block" も deny に正規化される）→ blocked: true + inject。
//      「まだ止まるな」という意味で、inject の文字列を次のプロンプトとしてモデルに渡し、会話を継続させる。
//   3. それ以外 → systemMessage などの付随情報だけ返す。何もなければ null（＝フックの影響なし）。
// pendingAttachments はフックが添付した追加情報（hookAttachmentHelpers.ts 参照）で、空配列は undefined に揃える。
function processAfterHookOutput(
  hookOutput: HookOutputLike,
  pendingAttachments?: Array<import('../attachments/types.js').HookAttachment>,
): HookAfterResult | null {
  if (hookOutput.shouldStopExecution()) {
    return {
      stopped: true,
      clearContext: hookOutput.shouldClearContext(),
      systemMessage: hookOutput.systemMessage,
      additionalContext: hookOutput.getAdditionalContext(),
      suppressOutput: hookOutput.suppressOutput || undefined,
      pendingAttachments: pendingAttachments?.length
        ? pendingAttachments
        : undefined,
    };
  }
  if (hookOutput.isBlockingDecision()) {
    // Use modelInjection (explicitly for LLM) over reason (human-readable text).
    // Do NOT use systemMessage here — it is UI-only for JSON hooks.
    // モデルに渡す文字列は、人間向けテキストの reason より、LLM 専用に明示された modelInjection を優先する。
    // ここで systemMessage は使わないこと（JSON フックにおいては UI 表示専用のため）。
    const inject = hookOutput.modelInjection || hookOutput.getEffectiveReason();

    return {
      blocked: true,
      inject,
      clearContext: hookOutput.shouldClearContext(),
      retryAsStopHook: true,
      systemMessage: hookOutput.systemMessage,
      additionalContext: hookOutput.getAdditionalContext(),
      suppressOutput: hookOutput.suppressOutput || undefined,
      pendingAttachments: pendingAttachments?.length
        ? pendingAttachments
        : undefined,
    };
  }

  const result: HookAfterResult = {};
  const sysMsg = hookOutput.systemMessage;
  const addCtx = hookOutput.getAdditionalContext();
  if (sysMsg) result.systemMessage = sysMsg;
  if (addCtx) result.additionalContext = addCtx;
  if (hookOutput.suppressOutput) result.suppressOutput = true;
  if (pendingAttachments?.length)
    result.pendingAttachments = pendingAttachments;

  if (sysMsg || addCtx || result.suppressOutput || result.pendingAttachments) {
    return result;
  }

  return null;
}

// 【補足】API エラー等でターンが失敗終了したときに StopFailure フックを発火する共通処理。
// 即時実行の async アロー関数で包んでいるが、実質的には fireStopFailureEvent を await しているだけ。
async function fireStopFailureImpl(
  hookSystem: HookSystem,
  error: StopFailureErrorType,
  options?: StopFailureOptions,
  signal?: AbortSignal,
  model?: string,
): Promise<void> {
  await (async () => {
    await hookSystem.fireStopFailureEvent(error, options, signal, model);
  })();
}

// 【補足】promptId（ユーザー 1 回の入力に対応する ID）ごとの状態。
// - hasFiredBefore: UserPromptSubmit フックを発火済みか（同じプロンプトで二重発火させないため）。
// - cumulativeResponse: Stop フックがブロックして会話が継続した場合など、同一 promptId の応答を
//   改行で連結して蓄積し、Stop フックに「これまでの応答全体」を渡すためのもの。
interface PromptHookState {
  hasFiredBefore: boolean;
  cumulativeResponse: string;
}

// 【補足】メインエージェント用のフックコーディネーター。
// fireBefore → UserPromptSubmit フック、fireAfter → Stop フック（＋ autoDream のバックグラウンド起動）。
export class DefaultHookCoordinator implements HookCoordinatorAdapter {
  private readonly stateMap = new Map<string, PromptHookState>();
  private readonly config: Config | undefined;

  // 【補足】`private readonly hookSystem` はコンストラクタ引数をそのままフィールドにする TypeScript の
  // 省略記法（parameter property）。getConfig はテスト用モックなどで存在しない可能性があるため、
  // 型を広げてオプショナル呼び出し `?.()` で安全に取得している。
  constructor(private readonly hookSystem: HookSystem) {
    this.config = (
      hookSystem as HookSystem & {
        getConfig?: () => Config;
      }
    ).getConfig?.();
  }

  async fireBefore(
    promptId: string,
    prompt: string,
    imageUrls?: readonly string[],
    requestSetId?: string,
    signal?: AbortSignal,
    attribution?: import('./types.js').HookRequestAttribution,
  ): Promise<HookBeforeResult | null> {
    // 【補足】UserPromptSubmit フックを発火し、その結果をエージェントループ向けに変換する。
    // 手順:
    //   1. promptId の状態を取得（なければ作成）し、発火済みなら null を返して二重発火を防ぐ。
    //   2. HookSystem.fireUserPromptSubmitEvent() で全フックを実行・集約する。
    //   3. continue: false → stopped（プロンプト処理を中止。stopReason はユーザー表示用）。
    //      decision が deny（"block"）→ blocked（プロンプトをモデルに送らない）。
    //   4. それ以外は additionalContext / stdout / セッションタイトル等を詰めて返す。何もなければ null。
    return (async () => {
      let state = this.stateMap.get(promptId);
      if (!state) {
        state = { hasFiredBefore: false, cumulativeResponse: '' };
        this.stateMap.set(promptId, state);
      }

      if (state.hasFiredBefore) {
        return null;
      }
      state.hasFiredBefore = true;

      const aggregated = await this.hookSystem.fireUserPromptSubmitEvent(
        prompt,
        signal,
        imageUrls,
        requestSetId,
        attribution,
      );

      const hookOutput = aggregated?.finalOutput;
      const pendingAtts = aggregated?.pendingAttachments;

      if (!hookOutput) {
        return pendingAtts?.length ? { pendingAttachments: pendingAtts } : null;
      }

      if (hookOutput.shouldStopExecution()) {
        const stopResult: HookBeforeResult = {
          stopped: true,
          stopReason: hookOutput.stopReason,
          ...(pendingAtts?.length ? { pendingAttachments: pendingAtts } : {}),
        };

        return stopResult;
      }
      if (hookOutput.isBlockingDecision()) {
        const blockedResult: HookBeforeResult = {
          blocked: true,
          ...(pendingAtts?.length ? { pendingAttachments: pendingAtts } : {}),
        };

        return blockedResult;
      }

      const result: HookBeforeResult = {};

      const additionalContext = hookOutput.getAdditionalContext();
      if (additionalContext) {
        result.additionalContext = additionalContext;
      }

      const stdoutForModel = hookOutput.getStdoutForModel(
        HookEventName.UserPromptSubmit,
      );
      if (stdoutForModel) {
        result.stdoutForModel = stdoutForModel;
      }

      // 【補足】セッションタイトルの設定は UserPromptSubmit 専用の出力クラスだけが持つ機能なので、
      // instanceof で型を絞り込んで（型ガード）から呼んでいる。
      if (hookOutput instanceof UserPromptSubmitHookOutput) {
        const sessionTitle = hookOutput.getSessionTitle();
        if (sessionTitle) {
          result.sessionTitle = sessionTitle;
        }
      }

      if (hookOutput.systemMessage) {
        result.systemMessage = hookOutput.systemMessage;
      }
      if (hookOutput.suppressOutput) {
        result.suppressOutput = hookOutput.suppressOutput;
      }
      if (pendingAtts?.length) {
        result.pendingAttachments = pendingAtts;
      }

      if (
        !result.additionalContext &&
        !result.stdoutForModel &&
        !result.sessionTitle &&
        !result.systemMessage &&
        !result.suppressOutput &&
        !result.pendingAttachments
      ) {
        return null;
      }

      return result;
    })();
  }

  async fireAfter(
    promptId: string,
    prompt: string,
    response: string,
    options?: {
      requestId?: string;
      stopHookActive?: boolean;
      parentRequestSetId?: string;
      parentBusinessInfo?: Readonly<
        import('../qoder/business-info.js').BusinessInfo
      >;
      customContext?: Readonly<Record<string, string>>;
      model?: string;
    },
  ): Promise<HookAfterResult | null> {
    // 【補足】Stop フックを発火する。手順:
    //   1. customContext を浅いコピー＋ Object.freeze で不変化（後で呼び出し元が変更しても影響しないように）。
    //   2. 同一 promptId の応答を cumulativeResponse に連結し、全体を Stop フックに渡す。
    //   3. fireStopEvent() でフックを実行。完了後 promptId の状態を削除する。
    //   4. Config があれば executeAutoDream()（会話から記憶を整理するバックグラウンド処理）を起動する。
    //      `void` を付けて Promise を待たずに投げっぱなし（fire-and-forget）にしている。
    //   5. 結果を processAfterHookOutput() で HookAfterResult に変換して返す。
    const customContext =
      options?.customContext === undefined
        ? undefined
        : Object.freeze({ ...options.customContext });
    return (async () => {
      const state = this.stateMap.get(promptId);
      if (state) {
        state.cumulativeResponse = state.cumulativeResponse
          ? `${state.cumulativeResponse}\n${response}`
          : response;
      }

      const finalResponse = state?.cumulativeResponse || response;

      const aggregated = await this.hookSystem.fireStopEvent(
        prompt,
        finalResponse,
        options?.stopHookActive ?? false,
        {
          requestId: options?.requestId,
          parentRequestSetId: options?.parentRequestSetId,
          parentBusinessInfo: options?.parentBusinessInfo,
          customContext,
        },
        undefined,
        options?.model,
      );

      this.stateMap.delete(promptId);
      if (this.config) {
        void executeAutoDream(this.config, {
          prompt,
          response: finalResponse,
          messages: [...this.config.getConversationMessages()],
          systemPrompt: this.config.getCacheSafeQuerySnapshot?.()?.systemPrompt,
          parentRequestSetId: options?.parentRequestSetId,
          parentBusinessInfo: options?.parentBusinessInfo,
          customContext,
        });
      }

      const hookOutput = aggregated?.finalOutput;
      const pendingAtts = aggregated?.pendingAttachments;
      if (!hookOutput) {
        return pendingAtts?.length ? { pendingAttachments: pendingAtts } : null;
      }
      return processAfterHookOutput(hookOutput, pendingAtts);
    })();
  }

  // 【補足】バックグラウンドで完了した非同期フック（async: true のフック）の出力を取り出して空にする。
  // エージェントループが次のターンの前に呼び、モデルへの追加文脈として差し込む。
  drainPendingAsyncContext(): string | undefined {
    return this.hookSystem.drainPendingAsyncContext();
  }

  async fireStopFailure(
    error: StopFailureErrorType,
    options?: StopFailureOptions,
    signal?: AbortSignal,
    model?: string,
  ): Promise<void> {
    await fireStopFailureImpl(this.hookSystem, error, options, signal, model);
  }

  dispose(): void {
    this.stateMap.clear();
  }
}

// 【補足】サブエージェント（Task ツール等で起動される子エージェント）用のコーディネーター。
// サブエージェントでは UserPromptSubmit は発火しない（fireBefore は常に null）。
// 完了時は Stop ではなく SubagentStop フックを、エージェント ID・種別・トランスクリプトのパス付きで発火する。
// agents/run-agent.ts で生成される。
export class SubagentHookCoordinator implements HookCoordinatorAdapter {
  constructor(
    private readonly hookSystem: HookSystem,
    private readonly agentId: string,
    private readonly agentType: string,
    private readonly getTranscriptPath?: () => string | undefined,
    private readonly model?: string,
  ) {}

  async fireBefore(): Promise<HookBeforeResult | null> {
    return null;
  }

  async fireAfter(
    promptId: string,
    _prompt: string,
    response: string,
    options?: {
      requestId?: string;
      stopHookActive?: boolean;
      parentRequestSetId?: string;
      parentBusinessInfo?: Readonly<
        import('../qoder/business-info.js').BusinessInfo
      >;
      model?: string;
    },
  ): Promise<HookAfterResult | null> {
    return (async () => {
      const aggregated = await this.hookSystem.fireSubagentStopEvent(
        this.agentId,
        this.agentType,
        options?.stopHookActive ?? false,
        this.getTranscriptPath?.(),
        response,
        undefined,
        options?.model ?? this.model,
      );

      const hookOutput = aggregated?.finalOutput;
      const pendingAtts = aggregated?.pendingAttachments;
      if (!hookOutput) {
        return pendingAtts?.length ? { pendingAttachments: pendingAtts } : null;
      }
      return processAfterHookOutput(hookOutput, pendingAtts);
    })();
  }

  drainPendingAsyncContext(): string | undefined {
    return this.hookSystem.drainPendingAsyncContext();
  }

  async fireStopFailure(
    error: StopFailureErrorType,
    options?: StopFailureOptions,
    signal?: AbortSignal,
    model?: string,
  ): Promise<void> {
    await fireStopFailureImpl(this.hookSystem, error, options, signal, model);
  }

  dispose(): void {}
}
