/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 種別 `prompt` のフックを実行するランナー。フック設定の
// プロンプト（$ARGUMENTS にフック入力 JSON を埋め込む）を LLM に送り、LLM が返す
// {"ok": boolean, "reason"?, "additionalContext"?} という JSON で許可/ブロックを判定する。
// 呼び出し元: hookRunner.ts の HookRunner（Config があるときだけ生成し、executeHook() の
// プロンプト型分岐から execute() を呼ぶ）。
// LLM 通信は Config.getContentGenerator()（メインモデル）または
// getBaseLlmClient().resolveForModel()（フックで別モデル指定時）経由で行う。
// 【補足】LLM 応答の解析失敗・検証失敗は「許可」扱い（fail-open）にする一方、
// LLM 呼び出し自体の失敗は非ブロッキングエラーとして返す。

import { z } from 'zod';
import { createChildAbortController } from '../utils/abortController.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { HookAbortError, HookTimeoutError } from './hook-errors.js';
import { DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS } from './hook-timeout.js';
import type {
  PromptHookConfig,
  LLMHookResponse,
  HookInput,
  HookOutput,
  HookExecutionResult,
} from './types.js';
import { HookEventName } from './types.js';
import type { Config } from '../config/config.js';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';
import type { Content, GenerateContentResponse } from '@google/genai';

const debugLogger = createDebugLogger('PROMPT_HOOK_RUNNER');

/**
 * System prompt for LLM hook evaluation
 * （LLM によるフック評価用のシステムプロンプト）
 * 【補足】JSON だけを返すよう強く指示している。文字列自体はモデルへ送る実行時の値なので変更不可。
 */
const LLM_HOOK_SYSTEM_PROMPT = `You are evaluating a hook in Qwen Code.
Your task is to analyze the provided context and make a decision.

You MUST respond with valid JSON in one of these formats:
- {"ok": true} - Allow the operation to proceed
- {"ok": true, "additionalContext": "..."} - Allow and provide context
- {"ok": false, "reason": "..."} - Block the operation with a reason
- {"ok": false, "reason": "...", "additionalContext": "..."} - Block with reason and context

The "reason" field is required when blocking and will be shown to the user.
The "additionalContext" field is optional and can provide useful information to the main conversation.

Do NOT output anything other than the JSON response. No explanations, no markdown formatting.`;

/**
 * Zod schema for validating LLM hook response
 * （LLM フック応答を検証するための Zod スキーマ）
 * 【補足】Zod は実行時に値の形を検証するライブラリ。TypeScript の型はコンパイル時にしか
 * 存在しないため、外部（LLM）から来た JSON の形を実行時に確かめるのに使う
 * （Java の Bean Validation に近い役割）。
 */
const LLMHookResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().optional(),
  additionalContext: z.string().optional(),
});

/**
 * Prompt Hook Runner - executes prompt hooks using LLM evaluation
 * （プロンプトフックランナー — LLM の評価を使ってプロンプトフックを実行する）
 */
export class PromptHookRunner {
  private config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  /**
   * Execute a prompt hook
   * @param hookConfig Prompt hook configuration
   * @param eventName Event name
   * @param input Hook input
   * @param signal Optional AbortSignal for cancellation
   *
   * 日本語
   * プロンプトフックを実行する。
   * 引数: hookConfig = プロンプトフック設定、eventName = イベント名、input = フック入力、
   * signal = キャンセル用の任意の中断シグナル（AbortSignal）。
   * 【補足】処理の流れ: 中断確認 → 入力 JSON 化 → $ARGUMENTS 置換 → モデル決定 →
   * タイムアウト付き LLM 呼び出し → 結果を HookExecutionResult へ変換。
   * 例外は catch でタイムアウト / キャンセル / 非ブロッキングエラーに分類する。
   */
  async execute(
    hookConfig: PromptHookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
  ): Promise<HookExecutionResult> {
    const startTime = Date.now();
    const hookName = hookConfig.name || 'prompt-hook';

    // Check if already aborted
    // 既に中断されているか確認する
    if (signal?.aborted) {
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'cancelled',
        error: new Error(
          `Prompt hook execution cancelled (aborted): ${hookName}`,
        ),
        duration: 0,
      };
    }

    // 【補足】timeout は秒単位の設定。`??` は null/undefined のときだけ既定値を使う（0 は有効値として残る）。
    const timeoutMs =
      (hookConfig.timeout ?? DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS) * 1000;

    try {
      debugLogger.debug(`Executing prompt hook: ${hookName}`);

      // Prepare input JSON
      // 入力 JSON を用意する（インデント 2 で整形し、LLM が読みやすくする）
      const jsonInput = JSON.stringify(input, null, 2);

      // Replace $ARGUMENTS placeholder with JSON input
      // $ARGUMENTS プレースホルダーを JSON 入力で置き換える
      const processedPrompt = this.replaceArgumentsPlaceholder(
        hookConfig.prompt,
        jsonInput,
      );
      debugLogger.debug(`Prompt hook full prompt:\n${processedPrompt}`);

      // Get model to use (user's current model)
      // 使用するモデルを決める（フック設定に model があればそれ、無ければユーザーの現在のモデル）
      const model = hookConfig.model ?? this.getModel();
      debugLogger.debug(`Prompt hook using model: ${model}`);

      // Execute with timeout
      // タイムアウト付きで実行する
      const result = await this.executeWithTimeout(
        processedPrompt,
        model,
        timeoutMs,
        signal,
      );

      const duration = Date.now() - startTime;
      debugLogger.debug(
        `Prompt hook ${hookName} completed in ${duration}ms with result: ${result.ok}`,
      );

      // Process result
      // 結果を処理する
      debugLogger.debug(
        `Prompt hook result: ok=${result.ok}, reason=${result.reason}`,
      );
      return this.processResult(hookConfig, eventName, result, duration);
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      // Timeout first, then a caller abort. Every abort rejection, ours or the
      // provider's own abort error, happens only once the caller's signal has
      // fired, so the signal decides. Anything else is a failure, even if its
      // message mentions an abort.
      //
      // 日本語
      // まずタイムアウト、次に呼び出し元による中断を判定する。中断による reject は、こちらのものでも
      // プロバイダー自身の中断エラーでも、必ず呼び出し元のシグナルが発火した後にしか起きないので、
      // シグナルの状態で判断する。それ以外はたとえメッセージに abort とあっても失敗として扱う。
      if (error instanceof HookTimeoutError) {
        debugLogger.warn(`Prompt hook ${hookName} timed out: ${errorMessage}`);
        return {
          hookConfig,
          eventName,
          success: false,
          outcome: 'timeout',
          error,
          duration,
        };
      }
      if (signal?.aborted) {
        debugLogger.warn(`Prompt hook ${hookName} cancelled: ${errorMessage}`);
        return {
          hookConfig,
          eventName,
          success: false,
          outcome: 'cancelled',
          error: error instanceof Error ? error : new Error(errorMessage),
          duration,
        };
      }

      // Non-blocking error: Prompt hook failure should not block operations
      // 非ブロッキングエラー: プロンプトフックの失敗で操作をブロックすべきではない
      debugLogger.warn(
        `Prompt hook ${hookName} failed (non-blocking): ${errorMessage}`,
      );

      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        error: error instanceof Error ? error : new Error(errorMessage),
        duration,
        output: { continue: true }, // Non-blocking, allow continuation （非ブロッキングなので継続を許可）
      };
    }
  }

  /**
   * Get model to use for prompt hook evaluation
   * Priority: 1. User configured model in hook, 2. Main model from config
   * Uses the user's current model by default to ensure API compatibility
   *
   * 日本語
   * プロンプトフックの評価に使うモデルを取得する。
   * 優先順位: 1. フックでユーザーが設定したモデル、2. Config のメインモデル。
   * API 互換性を確保するため、既定ではユーザーの現在のモデルを使う。
   * 【注意: 実装との差異】このメソッド自体はメインモデルを返すだけで、優先順位 1（フック設定の
   * model）は呼び出し側 execute() の `hookConfig.model ?? this.getModel()` で処理している。
   */
  private getModel(): string {
    // Use user's current model (most reliable - user is already authenticated with this model)
    // ユーザーの現在のモデルを使う（最も確実 — ユーザーはこのモデルで既に認証済みのため）
    const mainModel = this.config.getModel();
    debugLogger.debug(`getModel() returned: ${mainModel}`);
    return mainModel;
  }

  /**
   * Replace $ARGUMENTS placeholder in prompt with JSON input
   * （プロンプト中の $ARGUMENTS プレースホルダーを JSON 入力で置き換える）
   * 【補足】置換値を文字列でなく関数 `() => jsonInput` で渡しているのは、文字列で渡すと
   * 入力 JSON 中の `$&` や `$1` などが置換パターンとして解釈されてしまうため。
   */
  private replaceArgumentsPlaceholder(
    prompt: string,
    jsonInput: string,
  ): string {
    return prompt.replace(/\$ARGUMENTS/g, () => jsonInput);
  }

  /**
   * Check whether the current prompt hook model should be treated as a
   * reasoning model for request-shaping compatibility.
   *
   * 日本語
   * リクエストの組み立て方の互換性のために、現在のプロンプトフック用モデルを推論（reasoning）モデルとして
   * 扱うべきかどうかを判定する。
   * 【補足】推論モデル（o1/o3 系、名前に reasoner を含むもの、または reasoning 設定が有効なもの）は
   * temperature の指定を受け付けないことがあるため、その場合 temperature: 0 を送らない。
   */
  private isReasoningModel(
    model: string,
    reasoningConfig: ContentGeneratorConfig['reasoning'],
  ): boolean {
    if (reasoningConfig !== undefined && reasoningConfig !== false) {
      return true;
    }

    const normalizedModel = model.toLowerCase();
    return (
      normalizedModel.startsWith('o1') ||
      normalizedModel.startsWith('o3') ||
      normalizedModel.includes('reasoner')
    );
  }

  /**
   * Execute LLM query with timeout support
   * （タイムアウト対応で LLM への問い合わせを実行する）
   * 【補足】並行制御の仕組み:
   *   - internalAbortController: 親 signal に連動する子コントローラー。タイムアウト時や終了時に
   *     abort して実際の HTTP リクエストを止める。
   *   - timeoutPromise / abortPromise: 決して resolve しない（reject 専用の）Promise。
   *     Promise.race() で LLM 呼び出しと競わせ、先に reject した方が勝つ。
   *   - finally でタイマー解除・リスナー削除・子コントローラーの abort を必ず行い、リークを防ぐ。
   */
  private async executeWithTimeout(
    prompt: string,
    model: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<LLMHookResponse> {
    // Build contents array
    // contents 配列（会話メッセージ）を組み立てる。ユーザー発話 1 件だけの単発問い合わせ。
    const contents: Content[] = [
      {
        role: 'user',
        parts: [{ text: prompt }],
      },
    ];

    // Internal AbortController to abort the request on timeout. Use
    // createChildAbortController so parent-signal propagation gets `{once:true}`
    // + reverse cleanup automatically — the old manual addEventListener path
    // had no `{once:true}` and never removed the listener, leaking one
    // listener per prompt-hook invocation on the long-lived parent.
    //
    // 日本語
    // タイムアウト時にリクエストを中断するための内部 AbortController。createChildAbortController を
    // 使うことで、親シグナルからの伝播に `{once:true}` と逆方向のクリーンアップが自動で付く —
    // 以前の手動 addEventListener 方式には `{once:true}` が無く、リスナーも削除されなかったため、
    // 長寿命の親シグナルにプロンプトフック呼び出し 1 回ごとにリスナーが 1 つずつ漏れていた。
    const internalAbortController = createChildAbortController(signal);
    const internalSignal = internalAbortController.signal;

    // Create timeout promise that also aborts the request
    // リクエストの中断も行うタイムアウト用 Promise を作る
    // 【補足】`ReturnType<typeof setTimeout>` は setTimeout の戻り値型を取り出すジェネリクス。
    // Node と ブラウザで戻り値の型が違うため、具体的な型名を書かずに済ませている。
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    const timeoutError = new HookTimeoutError(
      `Prompt hook timed out after ${timeoutMs}ms`,
    );
    let timedOut = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        internalAbortController.abort();
        reject(timeoutError);
      }, timeoutMs);
    });
    const abortPromise = new Promise<never>((_, reject) => {
      if (!signal) return;
      if (signal.aborted) {
        reject(new HookAbortError('Prompt hook execution aborted'));
        return;
      }
      abortHandler = () =>
        reject(new HookAbortError('Prompt hook execution aborted'));
      signal.addEventListener('abort', abortHandler, { once: true });
    });

    try {
      let generator = this.config.getContentGenerator();
      let requestModel = model;
      let reasoningConfig = this.config.getContentGeneratorConfig().reasoning;
      if (!generator) {
        const error = new Error(
          'ContentGenerator not available - make sure you are authenticated',
        );
        debugLogger.error(
          'Prompt hook failed: ContentGenerator not available',
          error,
        );
        throw error;
      }
      // 【補足】フック設定でメインと異なるモデルが指定された場合は、そのモデル用の
      // ContentGenerator を解決する。failClosed: true は、そのモデル用のジェネレーターを
      // 作れないときにメインのジェネレーターへ黙ってフォールバックせず例外を投げる指定
      // （core/baseLlmClient.ts の resolveForModel() 参照）。
      // ここでも timeout/abort と競わせる。`...(signal ? [abortPromise] : [])` は
      // signal がある時だけ配列要素を追加する条件付きスプレッド。
      if (model !== this.getModel()) {
        const resolved = await Promise.race([
          this.config
            .getBaseLlmClient()
            .resolveForModel(model, { failClosed: true }),
          timeoutPromise,
          ...(signal ? [abortPromise] : []),
        ]);
        generator = resolved.contentGenerator;
        requestModel = resolved.model;
        reasoningConfig = resolved.contentGeneratorConfig.reasoning;
      }

      const isReasoningModel = this.isReasoningModel(
        requestModel,
        reasoningConfig,
      );
      const requestConfig = {
        abortSignal: internalSignal,
        systemInstruction: {
          parts: [{ text: LLM_HOOK_SYSTEM_PROMPT }],
        },
        ...(isReasoningModel
          ? {}
          : {
              // Deterministic allow/block decisions — same input must
              // produce the same gating outcome to keep security checks
              // reliable.
              // 許可/ブロックの判断を決定的にする — セキュリティチェックの信頼性を保つため、
              // 同じ入力からは同じゲート判定が得られなければならない。
              temperature: 0,
            }),
        // Responses are tiny JSON objects; cap output to avoid
        // runaway generations on misbehaving models.
        // 応答は小さな JSON オブジェクトなので、挙動のおかしいモデルが暴走生成しないよう出力を制限する。
        maxOutputTokens: 500,
        // Explicitly disable inherited reasoning so providers do not spend
        // output budget on hidden thoughts for hook evaluation.
        // 継承された推論設定を明示的に無効化し、フック評価でプロバイダーが隠れた思考に
        // 出力トークン予算を使わないようにする。
        reasoning: false,
        // Thoughts are filtered out post-hoc anyway; skip generating
        // them so we don't pay to generate reasoning tokens we discard.
        // 思考（thought）は後から除外するのでいずれにせよ使わない。捨てる推論トークンの生成に
        // コストを払わないよう、生成そのものをしない。
        thinkingConfig: { includeThoughts: false },
      };

      // 【補足】第 2 引数 'prompt_hook' は ContentGenerator.generateContent() の userPromptId。
      // ユーザー入力由来ではないため、用途を示す固定文字列を渡している（ログ・テレメトリの紐づけ用）【推測】。
      internalSignal.throwIfAborted();
      const response = await Promise.race([
        generator.generateContent(
          {
            model: requestModel,
            contents,
            config: requestConfig,
          },
          'prompt_hook',
        ),
        timeoutPromise,
        ...(signal ? [abortPromise] : []),
      ]);

      // 【補足】出力上限で打ち切られた応答は JSON が途中で切れている可能性が高いので、信頼できないとして失敗扱いにする。
      const finishReason = (response as GenerateContentResponse).candidates?.[0]
        ?.finishReason;
      if (finishReason === 'MAX_TOKENS') {
        debugLogger.warn(
          'LLM response truncated at maxOutputTokens — treating as unreliable',
        );
        throw new Error('Response truncated due to token limit');
      }

      // Extract text from response
      // レスポンスからテキストを取り出す（thought フラグ付きのパート = 推論過程は除外して連結）
      const text = (
        response as GenerateContentResponse
      ).candidates?.[0]?.content?.parts
        ?.filter((p) => !(p as Record<string, unknown>)['thought'])
        .map((p) => p.text ?? '')
        .join('')
        .trim();

      if (!text) {
        throw new Error('Empty response from LLM');
      }

      // Parse response
      // レスポンスを解析する
      return this.parseResponse(text);
    } catch (error) {
      // Aborting the request on timeout can make the provider reject before
      // the timeout promise does; the timeout is still what happened.
      // タイムアウト時にリクエストを中断すると、タイムアウト用 Promise より先にプロバイダーが
      // reject することがある。それでも実際に起きたのはタイムアウトなので、タイムアウトエラーを投げる。
      if (timedOut) {
        throw timeoutError;
      }
      throw error;
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
      // Trigger reverse-cleanup of the parent-signal listener on the
      // success path; no-op if already aborted via parent/timeout.
      // 成功経路で親シグナルのリスナーの逆方向クリーンアップを起動する。親やタイムアウトで
      // 既に中断済みなら何もしない。
      internalAbortController.abort();
    }
  }

  /**
   * Parse LLM response text into structured LLMHookResponse
   * （LLM の応答テキストを構造化された LLMHookResponse に解析する）
   */
  private parseResponse(text: string): LLMHookResponse {
    // Try to extract JSON (handle markdown code blocks)
    // JSON の抽出を試みる（Markdown のコードブロックにも対応する）
    let jsonStr = text.trim();

    // Remove possible markdown code block wrapper
    // Markdown のコードブロック（```json ... ```）で囲まれていれば中身だけを取り出す
    const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (jsonMatch) {
      jsonStr = jsonMatch[1].trim();
    }

    // Try to parse as JSON
    // JSON として解析を試みる
    // 【補足】safeParse は例外を投げずに { success, data | error } を返す Zod の API。
    try {
      const parsed = JSON.parse(jsonStr);
      const validated = LLMHookResponseSchema.safeParse(parsed);

      if (!validated.success) {
        debugLogger.warn(
          `LLM response validation failed: ${validated.error.message}`,
        );
        // Validation failed, default to allow (fail-open)
        // 検証に失敗したので、既定で許可する（フェイルオープン / fail-open）
        // 【補足】セキュリティ用途では fail-closed（拒否）の方が安全だが、LLM の出力揺れで
        // 作業が止まるのを避ける設計を選んでいる。
        return {
          ok: true,
          reason: 'Response validation failed, defaulting to allow',
        };
      }

      return validated.data;
    } catch {
      debugLogger.warn(`Failed to parse LLM response as JSON: ${text}`);
      // Parse failed, default to allow (fail-open)
      // 解析に失敗したので、既定で許可する（フェイルオープン）
      return {
        ok: true,
        reason: 'Failed to parse LLM response, defaulting to allow',
      };
    }
  }

  /**
   * Process LLM response into HookExecutionResult
   * （LLM の応答を HookExecutionResult に変換する）
   * 【補足】ok=false → continue:false / decision:'block' / outcome:'blocking'（success は false）。
   * ok=true → continue:true / decision:'allow'。HookOutput の形は hookAggregator.ts で他のフック結果と
   * マージされる。
   */
  private processResult(
    hookConfig: PromptHookConfig,
    eventName: HookEventName,
    response: LLMHookResponse,
    duration: number,
  ): HookExecutionResult {
    const hookName = hookConfig.name || 'prompt-hook';

    if (!response.ok) {
      // Blocking decision
      // ブロックの判断
      const reason = response.reason || 'Blocked by prompt hook';
      debugLogger.info(`Prompt hook ${hookName} blocked: ${reason}`);

      const output: HookOutput = {
        continue: false,
        stopReason: reason,
        decision: 'block',
        reason,
        hookSpecificOutput: response.additionalContext
          ? { additionalContext: response.additionalContext }
          : undefined,
      };

      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'blocking',
        output,
        duration,
      };
    }

    // Success - allow operation. On Stop events `ok: true` lets the agent
    // stop, so its context must not turn into a continuation.
    // 成功 — 操作を許可する。Stop イベントでは `ok: true` はエージェントの停止を許すことを意味するので、
    // そのコンテキストが（モデルへの追加入力となって）継続に変わってはならない。
    // 【補足】そのため Stop / SubagentStop では additionalContext を出力に含めない。
    const isStopEvent =
      eventName === HookEventName.Stop ||
      eventName === HookEventName.SubagentStop;
    const output: HookOutput = {
      continue: true,
      decision: 'allow',
      reason: response.reason,
      hookSpecificOutput:
        response.additionalContext && !isStopEvent
          ? { additionalContext: response.additionalContext }
          : undefined,
    };

    return {
      hookConfig,
      eventName,
      success: true,
      outcome: 'success',
      output,
      duration,
    };
  }
}

/**
 * Factory function to create PromptHookRunner
 * （PromptHookRunner を生成するファクトリー関数）
 * 【補足】基準コミット時点で本番コードからの呼び出しは見当たらない（hookRunner.ts は new で直接生成）。
 */
export function createPromptHookRunner(config: Config): PromptHookRunner {
  return new PromptHookRunner(config);
}
