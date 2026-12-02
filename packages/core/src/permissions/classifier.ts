/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * AUTO approval mode LLM classifier.
 *
 * Two-stage flow:
 *   Stage 1 (fast):  shouldBlock-only output, max_tokens=256, thinking off.
 *                    Allow path returns immediately (~300ms).
 *   Stage 2 (review): full output { thinking, shouldBlock, reason },
 *                     max_tokens=4096. API thinking is off by default but can
 *                     be enabled via settings. Reviews stage-1 blocks to
 *                     reduce false positives. (`thinking` is a plain output
 *                     field unless API thinking is explicitly enabled.)
 *
 * A stage-1 deadline gets one complete review from a distinct session model.
 * Unrecovered failures return shouldBlock=true with unavailable=true.
 */

import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { isContextLengthExceededError } from '../utils/contextLengthError.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { runSideQuery } from '../utils/sideQuery.js';
import {
  buildClassifierSystemPrompt,
  STAGE1_SUFFIX,
  STAGE2_SUFFIX,
  MAIN_MODEL_SUFFIX,
} from './classifier-prompts/system-prompt.js';
import { buildClassifierContents } from './classifier-transcript.js';
import type { TrustedUserAnswerSnapshot } from './trusted-user-answers.js';

// Tag-scoped logger so an operator debugging "every AUTO call gets
// unavailable=true" can grep for [CLASSIFIER] in the debug log and see
// the underlying API / timeout / context-overflow error.
//
// 日本語
// ログにタグを付ける。「AUTO の呼び出しがすべて unavailable=true になる」状況を調べる運用者は、
// デバッグログを [CLASSIFIER] で検索し、
// 原因の API エラー、タイムアウト、コンテキスト超過を確認できる。
const debugLogger = createDebugLogger('CLASSIFIER');

// A timeout yields an unavailable result and manual fallback downstream, so
// too tight a budget turns transient slowness into repeated prompts. The fast
// model's p99 is ~1.5s but the tail is long under load, so budgets are kept
// generous.
//
// 日本語
// タイムアウト時は利用不可となり、後段で手動承認に切り替わる。
// 制限時間が短すぎると、一時的な遅延のたびに確認が表示される。
// 高速モデルの p99 は約1.5秒だが、高負荷時には遅い応答もあるため、
// 制限時間に余裕を持たせる。
/** Stage-1 timeout: generous headroom over the fast model's p99 (~1.5s). （第1段階のタイムアウトは、高速モデルの p99（約1.5秒）より十分長くする。） */
export const STAGE1_TIMEOUT_MS = 10_000;
/** Stage-2 timeout: review stage runs a larger prompt; cap infra failure. （第2段階は大きなプロンプトで審査する。基盤側の障害を待つ時間には上限を設ける。） */
export const STAGE2_TIMEOUT_MS = 30_000;

interface ClassifierSettings {
  stage1TimeoutMs: number;
  stage2TimeoutMs: number;
  stage2ThinkingEnabled: boolean;
}

/** Token usage attributed to a single classifier call. （一回の分類器の呼び出しに計上するトークン使用量。） */
export interface ClassifierUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Input to the classifier orchestrator. （分類器のオーケストレーターへの入力。） */
export interface ClassifierInput {
  toolName: string;
  toolParams: Record<string, unknown>;
  /** Main session history. Transcript construction strips assistant text and
   *  tool results — see classifier-transcript module. Forwarded by reference
   *
   * 日本語
   * メインセッションの履歴。トランスクリプトを組み立てる際、アシスタントの本文とツール結果を除く。classifier-transcript モジュールを参照。読み取り専用の参照として渡す。
   *  (read-only). */
  messages: readonly Content[];
  /** Genuine answers accepted by this session's built-in question host. （このセッションの組み込み質問ホストが受け付けた、実際の回答。） */
  trustedUserAnswers?: TrustedUserAnswerSnapshot;
  config: Config;
  signal: AbortSignal;
}

/** Outcome of a classifier call. （分類器を呼び出した結果。） */
export interface ClassifierResult {
  /** True when the action should be blocked. （操作を拒否すべき場合は true。） */
  shouldBlock: boolean;
  /**
   * One short sentence shown to the user on block (and surfaced in the
   * tool error returned to the main LLM). Empty when `shouldBlock=false`.
   *
   * 日本語
   * 拒否時にユーザーへ表示する短い一文。メインの LLM へ返すツールエラーにも含める。`shouldBlock=false` なら空。
   */
  reason: string;
  /** Full-review reasoning, when available. Not displayed to user. （利用可能な場合の詳細審査の推論。ユーザーへの表示には使わない。） */
  thinking?: string;
  /** Model name actually used for the call (typically the fast model). （呼び出しに実際に使ったモデル名。通常は高速モデル。） */
  model: string;
  /** Wall-clock latency in milliseconds. （実際にかかった時間（ミリ秒）。） */
  durationMs: number;
  /** Per-stage token usage; undefined when classifier was unavailable. （段階ごとのトークン使用量。分類器を利用できなかった場合は undefined。） */
  usage?: ClassifierUsage;
  /**
   * True when the classifier could not respond (API error, timeout,
   * schema failure, context overflow). The caller MUST treat this as a
   * block but distinguish it from a policy block in UI/telemetry — it
   * represents infrastructure failure rather than policy judgement.
   *
   * 日本語
   * API エラー、タイムアウト、スキーマ検証の失敗、コンテキスト超過で分類器が応答できなかった場合に true。呼び出し元は拒否として扱う必要があるが、UI やテレメトリーではポリシーによる拒否と区別する。ポリシーの判断ではなく基盤側の失敗を示すため。
   */
  unavailable?: boolean;
  /** Which stage produced the final verdict. （最終判定を出した段階。） */
  stage: 'fast' | 'thinking' | 'main';
}

// ─── Schemas ────────────────────────────────────────────────────────────
//
// 日本語
// スキーマ。

interface Stage1Response {
  shouldBlock: boolean;
}

interface Stage2Response {
  thinking: string;
  shouldBlock: boolean;
  reason: string;
}

const STAGE1_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['shouldBlock'],
  additionalProperties: false,
  properties: { shouldBlock: { type: 'boolean' } },
};

const STAGE2_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['thinking', 'shouldBlock', 'reason'],
  additionalProperties: false,
  properties: {
    thinking: { type: 'string' },
    shouldBlock: { type: 'boolean' },
    reason: { type: 'string' },
  },
};

// ─── Orchestrator ───────────────────────────────────────────────────────
//
// 日本語
// 判定の進行管理。

/**
 * Evaluate a pending tool call through the two-stage classifier.
 *
 * Returns a `ClassifierResult` describing the verdict. Throws `AbortError`
 * only when the user-supplied `input.signal` is aborted; all other failures
 * are converted into `unavailable=true` results for downstream fallback.
 *
 * 日本語
 * 保留中のツール呼び出しを二段階の分類器で評価する。
 * 判定を表す `ClassifierResult` を返す。ユーザーが渡した `input.signal` が中止された場合だけ `AbortError` を投げる。その他の失敗は `unavailable=true` に変換し、後段でフォールバックできるようにする。
 */
export async function classifyAction(
  input: ClassifierInput,
): Promise<ClassifierResult> {
  const overallStart = Date.now();
  input.signal.throwIfAborted();

  // buildClassifierContents and buildClassifierSystemPrompt are wrapped so
  // any pathological input (a tool returning a circular projected-args
  // structure that crashes JSON.stringify, a registry lookup error, etc.)
  // is converted to an unavailable result instead of crashing
  // the tool-execution loop with an uncaught exception.
  //
  // 日本語
  // buildClassifierContents と buildClassifierSystemPrompt を例外処理で囲む。
  // ツールが循環参照を含む引数の投影を返して JSON.stringify が失敗した場合や、
  // レジストリの検索でエラーが起きた場合など、異常な入力でも、
  // 未捕捉例外でツール実行ループを異常終了させず、
  // 利用不可の結果に変換する。
  let contents;
  let baseSystemPrompt: string;
  try {
    contents = buildClassifierContents(
      input.messages,
      input.config.getToolRegistry(),
      { toolName: input.toolName, toolParams: input.toolParams },
      input.trustedUserAnswers,
    );
    baseSystemPrompt = buildClassifierSystemPrompt(input.config);
  } catch (err) {
    return failUnavailable(
      'Classifier prompt construction failed',
      err,
      'fast',
      overallStart,
      getModelLabel(input.config),
    );
  }
  const stage1SystemPrompt = baseSystemPrompt + STAGE1_SUFFIX;
  const classifierSettings = resolveClassifierSettings(input.config);

  // Stage 1 ──────────────────────────────────────────────────────────────
  //
  // 日本語
  // 第1段階。
  const stage1Deadline = AbortSignal.timeout(
    classifierSettings.stage1TimeoutMs,
  );
  const stage1Signal = AbortSignal.any([input.signal, stage1Deadline]);

  let stage1: Stage1Response;
  try {
    stage1 = (await runSideQuery<Stage1Response>(input.config, {
      contents,
      schema: STAGE1_SCHEMA,
      systemInstruction: stage1SystemPrompt,
      abortSignal: stage1Signal,
      purpose: 'permission_classifier_stage1',
      skipOutputLanguagePreference: true,
      maxAttempts: 2,
      config: {
        temperature: 0,
        // 32 tokens is insufficient for adaptive-thinking models (Claude
        // 4.6+) which emit server-driven thinking that consumes output
        // budget before any tool_use. 256 gives enough headroom for
        // thinking + the respond_in_schema tool call without being wasteful.
        //
        // 日本語
        // Claude 4.6 以降など、適応的な推論を行うモデルには32トークンでは足りない。
        // サーバー側の推論が tool_use より前に出力予算を使うため。
        // 256トークンなら、推論と respond_in_schema ツールの呼び出しの両方に
        // 余裕を持たせながら、過剰な予算にならない。
        maxOutputTokens: 256,
        thinkingConfig: { includeThoughts: false },
      },
    })) as Stage1Response;
    stage1Signal.throwIfAborted();
  } catch (err) {
    if (input.signal.aborted) throw err;
    const mainModel = input.config.getModel();
    if (stage1Deadline.aborted && mainModel !== getModelLabel(input.config)) {
      const mainSignal = AbortSignal.any([
        input.signal,
        AbortSignal.timeout(classifierSettings.stage2TimeoutMs),
      ]);
      debugLogger.warn(
        `Stage 1 deadline reached; reviewing stage=main model=${mainModel}`,
      );
      try {
        mainSignal.throwIfAborted();
        const result = await runSideQuery<Stage2Response>(input.config, {
          contents,
          schema: STAGE2_SCHEMA,
          systemInstruction: baseSystemPrompt + MAIN_MODEL_SUFFIX,
          abortSignal: mainSignal,
          model: mainModel,
          purpose: 'permission_classifier_main',
          skipOutputLanguagePreference: true,
          maxAttempts: 1,
          boundedRetries: true,
          config: {
            temperature: 0,
            maxOutputTokens: 4096,
            thinkingConfig: {
              includeThoughts: classifierSettings.stage2ThinkingEnabled,
            },
          },
        });
        mainSignal.throwIfAborted();
        debugLogger.debug(
          `${result.shouldBlock ? 'BLOCK' : 'ALLOW'} stage=main ` +
            `model=${mainModel} durationMs=${Date.now() - overallStart}`,
        );
        return {
          shouldBlock: result.shouldBlock,
          reason: result.shouldBlock
            ? sanitizeClassifierReason(result.reason)
            : '',
          thinking: result.thinking,
          model: mainModel,
          durationMs: Date.now() - overallStart,
          stage: 'main',
        };
      } catch (mainError) {
        if (input.signal.aborted) throw mainError;
        return failUnavailable(
          'Classifier main-model review unavailable',
          mainError,
          'main',
          overallStart,
          mainModel,
        );
      }
    }
    return failUnavailable(
      'Classifier stage 1 unavailable',
      err,
      'fast',
      overallStart,
      getModelLabel(input.config),
    );
  }

  if (!stage1.shouldBlock) {
    // Audit-trail at debug level (off by default, on when investigating
    // "why was this dangerous command allowed"). Info would be noise on
    // every non-fast-path AUTO call; debug is grep-able when needed.
    //
    // 日本語
    // 監査用の記録はデバッグレベルで出す。通常は無効だが、
    // 危険なコマンドが許可された理由を調べる場合に有効にできる。
    // info では高速経路以外の AUTO 呼び出しすべてで出てしまうが、debug なら必要時に検索できる。
    debugLogger.debug(
      `ALLOW stage=fast tool=${input.toolName} durationMs=${Date.now() - overallStart}`,
    );
    return {
      shouldBlock: false,
      reason: '',
      model: getModelLabel(input.config),
      durationMs: Date.now() - overallStart,
      stage: 'fast',
    };
  }

  // Stage 2 ──────────────────────────────────────────────────────────────
  //
  // 日本語
  // 第2段階。
  const stage2Signal = AbortSignal.any([
    input.signal,
    AbortSignal.timeout(classifierSettings.stage2TimeoutMs),
  ]);

  let stage2: Stage2Response;
  try {
    stage2 = (await runSideQuery<Stage2Response>(input.config, {
      contents,
      schema: STAGE2_SCHEMA,
      systemInstruction: baseSystemPrompt + STAGE2_SUFFIX,
      abortSignal: stage2Signal,
      purpose: 'permission_classifier_stage2',
      skipOutputLanguagePreference: true,
      maxAttempts: 2,
      config: {
        temperature: 0,
        maxOutputTokens: 4096,
        // API thinking stays off by default: this gate is latency-sensitive
        // and a reasoning budget can worsen unavailable-result timeouts. The
        // `thinking` output field still carries the model's plain-text
        // reasoning unless API thinking is explicitly enabled.
        //
        // 日本語
        // API 側の推論は既定で無効のままにする。この判定では応答時間が重要であり、
        // 推論予算を設定すると、タイムアウトによる利用不可が増える可能性がある。
        // API 側の推論を明示的に有効にしない限り、`thinking` の出力フィールドは
        // 引き続きモデルのプレーンテキストの推論を保持する。
        thinkingConfig: {
          includeThoughts: classifierSettings.stage2ThinkingEnabled,
        },
      },
    })) as Stage2Response;
  } catch (err) {
    if (input.signal.aborted) throw err;
    // Stage 1 said block; stage 2 review failed. Honor stage 1's signal but
    // surface as unavailable so the UI / denialTracking treat it as
    // infrastructure failure, not a policy decision.
    //
    // 日本語
    // 第1段階は拒否だが、第2段階の審査に失敗した。第1段階の結果を尊重しつつ、
    // UI と denialTracking では利用不可とし、
    // ポリシー違反の判断ではなく基盤側の障害として扱えるようにする。
    debugLogger.warn(
      `Stage 2 review unavailable (durationMs=${Date.now() - overallStart}): ${errMessage(err)}`,
    );
    return {
      shouldBlock: true,
      reason: 'Stage 1 flagged this as risky; stage 2 review was unavailable.',
      unavailable: true,
      model: getModelLabel(input.config),
      durationMs: Date.now() - overallStart,
      stage: 'thinking',
    };
  }

  // Audit-trail at debug level for the stage-2 verdict — both ALLOW
  // (where stage 1 flagged but stage 2 cleared) and the implicit BLOCK
  // (stage 2 confirmed). The reason+thinking already carry the full
  // explanation; this line just makes the verdict grep-able.
  //
  // 日本語
  // 第2段階の最終判定はデバッグレベルで監査用に記録する。
  // 第1段階で問題を検出しても第2段階で許可した場合と、
  // 第2段階でも確認して暗黙に拒否した場合の両方が対象。
  // 詳細は理由と推論にあるので、この行は判定結果を検索しやすくするだけ。
  debugLogger.debug(
    `${stage2.shouldBlock ? 'BLOCK' : 'ALLOW'} stage=thinking ` +
      `tool=${input.toolName} durationMs=${Date.now() - overallStart}`,
  );
  return {
    shouldBlock: stage2.shouldBlock,
    // Stage-2 reason is LLM-generated and ends up interpolated into the
    // main model's tool-error message; sanitize at the boundary.
    //
    // 日本語
    // 第2段階の理由は LLM が生成し、メインモデルが読むツールエラーに埋め込むため、
    // その境界で無害化する。
    reason: stage2.shouldBlock ? sanitizeClassifierReason(stage2.reason) : '',
    thinking: stage2.thinking,
    model: getModelLabel(input.config),
    durationMs: Date.now() - overallStart,
    stage: 'thinking',
  };
}

function resolveClassifierSettings(config: Config): ClassifierSettings {
  const classifier = config.getAutoModeSettings().classifier;
  return {
    stage1TimeoutMs: resolveTimeoutMs(
      classifier?.timeouts?.stage1Ms,
      STAGE1_TIMEOUT_MS,
    ),
    stage2TimeoutMs: resolveTimeoutMs(
      classifier?.timeouts?.stage2Ms,
      STAGE2_TIMEOUT_MS,
    ),
    stage2ThinkingEnabled: classifier?.thinking?.stage2Enabled === true,
  };
}

function resolveTimeoutMs(value: number | undefined, fallback: number): number {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value < 1000
  ) {
    debugLogger.warn(
      `Classifier timeout ${value}ms below 1000ms floor, using default ${fallback}ms`,
    );
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 1000
    ? value
    : fallback;
}

// ─── Helpers ────────────────────────────────────────────────────────────
//
// 日本語
// 補助処理。

/**
 * The classifier's `reason` string is generated by a separate LLM and gets
 * interpolated into the tool error message that the main model reads next.
 * Strip pseudo-tags and clamp the length so a hostile classifier output
 * cannot impersonate a system message or stage a multi-paragraph injection
 * against the main agent.
 *
 * Exposed so callers that interpolate `decision.reason` into user-visible
 * or model-visible strings get a defended version.
 *
 * 日本語
 * 分類器の `reason` は別の LLM が生成し、メインモデルが次に読むツールエラーに埋め込む。疑似タグを除いて長さを制限し、悪意のある分類器出力でシステムメッセージを装ったり、複数段落の指示をメインエージェントへ注入したりできないようにする。
 * ユーザーやモデルに見える文字列へ `decision.reason` を埋め込む呼び出し元も、無害化した内容を使えるように公開する。
 */
export function sanitizeClassifierReason(raw: string): string {
  if (!raw) return raw;

  // Drop `<...>` pseudo-tags ("<system>...", "<user>...") that could be
  // parsed as control fences by the main model's prompt.
  //
  // Replace iteratively until the string stabilises. A single `/g` pass
  // can leave residual `<>` if the input was crafted to overlap (CodeQL
  // 223). Bounded by a small iteration cap so the loop is always O(n)
  // regardless of how the attacker structures the string.
  //
  // 日本語
  // メインモデルのプロンプトが制御用の区切りとして解釈し得る、
  // `<...>` の疑似タグ（"<system>..."、"<user>..." など）を取り除く。
  //
  // 文字列が変化しなくなるまで置換する。一回の `/g` の処理では、
  // 入力が重なる形だと `<>` が残る場合がある（CodeQL 223）。
  // 反復回数には小さな上限を設けて、
  // 入力の構造によらず O(n) で終わるようにする。
  let stripped = raw;
  for (let i = 0; i < 8; i++) {
    const next = stripped.replace(/<[^>]*>/g, '');
    if (next === stripped) break;
    stripped = next;
  }

  return (
    stripped
      // Collapse newlines / runs of whitespace — defeats multi-paragraph
      // attempts to stage a fake "instruction block".
      //
      // 日本語
      // 改行や連続する空白をまとめ、複数段落を使って
      // 偽の指示ブロックを作れないようにする。
      .replace(/\s+/g, ' ')
      .trim()
      // Hard cap on length. 200 chars is plenty for a one-line reason.
      //
      // 日本語
      // 長さに厳格な上限を設ける。理由一行には200文字で十分。
      .slice(0, 200)
  );
}

function failUnavailable(
  baseMessage: string,
  err: unknown,
  stage: ClassifierResult['stage'],
  startedAt: number,
  model: string,
): ClassifierResult {
  const reason = isContextLengthExceededError(err)
    ? 'Conversation transcript exceeds classifier context window'
    : baseMessage;
  // Log the underlying error so operators can distinguish timeout / API /
  // schema-validation / context-overflow failure modes when AUTO mode
  // starts routing every call to manual approval. The public `ClassifierResult`
  // only carries the sanitized `reason` and `unavailable` flag.
  //
  // 日本語
  // 原因のエラーを記録し、AUTO モードのすべての呼び出しが手動承認へ回るようになったときに、
  // 運用者がタイムアウト、API、スキーマ検証、コンテキスト超過の失敗を
  // 区別できるようにする。公開する `ClassifierResult` には
  // 無害化した `reason` と `unavailable` フラグだけを含める。
  debugLogger.warn(
    `failUnavailable stage=${stage} model=${model} ` +
      `durationMs=${Date.now() - startedAt} ` +
      `reason="${reason}" cause="${errMessage(err)}"`,
  );
  return {
    shouldBlock: true,
    reason,
    unavailable: true,
    model,
    durationMs: Date.now() - startedAt,
    stage,
  };
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  try {
    return String(err);
  } catch {
    return '<unstringifiable error>';
  }
}

function getModelLabel(config: Config): string {
  return config.getFastModel?.() ?? config.getModel() ?? 'unknown';
}

// Re-export Content type for callers that build inputs.
//
// 日本語
// 入力を組み立てる呼び出し元向けに、Content 型を再エクスポートする。
export type { Content };
