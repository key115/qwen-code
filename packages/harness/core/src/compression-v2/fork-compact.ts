/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮の要約を実際に LLM へ依頼する部分（フォーク要約）。
// 要約リクエストの実行・エラー分類・メディア除去／PTL 再試行・圧縮後履歴の組み立てを行う。詳細は下の @fileoverview を参照。
import { CustomProviderAccessError } from '../config/custom-provider-access.js';
import { collectErrorChain } from '../utils/errors.js';

/**
 * @fileoverview Fork 摘要压缩：准备请求、处理请求异常、提取摘要并构造候选历史。
 *
 * 阅读顺序：runForkCompact → buildCompactionExecutor →
 * runCompactionRequest → 历史组装与 Token 校验。
 * 本文件不判断自动压缩阈值，不更新自动失败次数，也不执行压缩前后 Hook；
 * 这些职责分别由 auto-compact.ts、cleanup.ts 和 pipeline.ts 承担。
 *
 * 日本語
 * フォーク要約による圧縮: リクエストを準備し、リクエストの例外を処理し、要約を取り出して候補となる履歴を組み立てる。
 *
 * 読む順序: runForkCompact → buildCompactionExecutor → runCompactionRequest → 履歴の組み立てとトークン数の検証。
 * このファイルは自動圧縮のしきい値判定、自動失敗回数の更新、圧縮前後のフック実行を行わない。
 * それらの責務はそれぞれ auto-compact.ts、cleanup.ts、pipeline.ts が担う。
 * 【補足】「フォーク」とは、親セッションと同じシステムプロンプト・ツール定義・履歴プレフィックスを
 * 持つ使い捨てのサブエージェント（core/forkedAgent.ts の runForkedAgent）を 1 ターンだけ走らせ、要約テキストを得る仕組み。
 * 親と同じプレフィックスを使うことで、プロバイダーのプロンプトキャッシュを再利用し、コストと遅延を抑える。
 * 呼び出し元: auto-compact.ts（runForkCompact）、pipeline.ts（部分圧縮の runPartialForkCompact）。
 */
import {
  CompressionStatus,
  type ChatCompressionInfo,
} from '../core/turn-events.js';
import {
  type Message,
  estimateBlocksTokenCount,
  getContentBlocks,
} from './message-types.js';
import { runLogger } from '../utils/runLogger.js';
import type {
  CompactionFailureReason,
  CompressionPipelineResult,
  CompressionStageContext,
  PartialCompactOptions,
  SummaryParseReason,
} from './types.js';
import { toCompactMetadataTrigger } from './types.js';
import {
  extractAndFormatSummary,
  getOriginalTokenCount,
  buildPostCompactHistory,
  buildPartialCompactHistory,
  buildCompactDirective,
  setBoundaryPostTokens,
  sliceHistoryForPartialCompact,
} from './compact-utils.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import { ensureCompactModelSelected } from './compact-model.js';
import { retainCompactionPrefix } from './compaction-prefix.js';
import {
  canPreserveResponseGroup,
  splitForCompaction,
} from './response-groups.js';
import { buildForkContextMessagesFromPrefix } from '../utils/forkContextUtils.js';
import { buildModelProjectionOptions } from '../utils/modelProjectionOptions.js';
import { wrapWithParentToolSchemas } from '../agents/fork-subagent.js';
import {
  hasStructuredMediaTooLargeDetails,
  isPromptTooLongError,
  withPtlRetry,
  type PtlRetryOptions,
} from './ptl-retry.js';
import { coreEvents } from '../utils/events.js';
import { getForkCompletionBilling } from '../model-request/credit-usage.js';
import { getRequestCredits } from '../services/session-state-usage.js';
import {
  isRecord,
  readString,
  readFiniteNumber,
} from '../protocol/provider/qoder-api-error.js';
import {
  getResultErrorCode,
  isTerminalQuotaResultErrorCode,
  RESULT_ERROR_CODES,
} from '../utils/resultErrorCode.js';
import {
  collectErrorCodes,
  collectErrorMessages,
  isAbortErrorDeep,
  isCancellationError,
} from '../utils/errors.js';
import { getApiErrorDisplayMetadata } from '../utils/errorParsing.js';
import { FETCH_FAILED_MESSAGE } from '../utils/retry.js';
import { stripInlineDataForCompaction } from './strip-inline-data.js';
import { findEmptyAssistantCompletionError } from '../model-request/empty-assistant-completion.js';
import { findModelInferenceError } from '../provider/modelInferenceError.js';
import { QODER_PROVIDER_ID } from '../provider/modelProvider.js';

/** Node/undici socket-level codes that indicate a network failure. （ネットワーク障害を示す Node/undici のソケットレベルのエラーコード。） */
const NETWORK_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

// 【補足】失敗結果として ChatCompressionInfo に埋め込む項目だけを Pick で取り出した型。
type CompactionRequestFailureInfo = Pick<
  ChatCompressionInfo,
  | 'failureReason'
  | 'providerStatus'
  | 'errorCode'
  | 'displayErrorCode'
  | 'errorFallbackMessage'
  | 'providerSource'
>;

/**
 * 将摘要请求异常归一化为失败原因及展示元数据，不在此处重试或设置阻断状态。
 * 按取消、媒体、超窗、额度、认证、排队、限流、服务端、网络、本地错误的顺序匹配。
 * cleanup.ts 后续使用 failureReason 决定自动压缩计数或硬阻断。
 * @param error 请求执行阶段抛出的异常。
 * @returns 失败分类、可用的 HTTP 状态和错误码，以及用户展示信息。
 *
 * 日本語
 * 要約リクエストの例外を、失敗理由と表示用メタデータに正規化する。ここでは再試行もブロック状態の設定も行わない。
 * キャンセル → メディア → ウィンドウ超過 → クォータ → 認証 → キュー待ち → レート制限 → サーバー → ネットワーク → ローカルエラー
 * の順に照合する。
 * cleanup.ts は後でこの failureReason を使って、自動圧縮の失敗回数を数えるか即ブロックするかを決める。
 * （@param error: リクエスト実行段階で投げられた例外。
 *   @returns: 失敗の分類、利用可能な HTTP ステータスとエラーコード、ユーザー向け表示情報。）
 * 【補足】実際のコード上の判定順は: キャンセル → 空応答（empty_summary / reasoning_only） → カスタムプロバイダーへのアクセス失敗
 * （provider_access） → メディア過大 → PTL → … → ローカルエラー。どれにも当たらなければ 'provider_error'。
 * providerSource が Qoder 以外の推論エラーでは、Qoder 固有の結果コードを解釈しない（第三者の業務コードと衝突しうるため）。
 */
function classifyCompactionRequestError(
  error: unknown,
  providerSource: string,
): CompactionRequestFailureInfo {
  const errorRecord = isRecord(error) ? error : {};
  const inferenceError = findModelInferenceError(error);
  const providerStatus =
    inferenceError?.status ??
    readFiniteNumber(errorRecord['httpStatus']) ??
    readFiniteNumber(errorRecord['status']);
  const resultErrorCode = getResultErrorCode(error);
  // A third-party business code can collide with a Qoder result code.
  // 第三者プロバイダーの業務エラーコードが Qoder の結果コードと衝突しうる（だから Qoder 由来のときだけ解釈する）。
  const canInterpretQoderCodes =
    !inferenceError || providerSource === QODER_PROVIDER_ID;
  const qoderResultCode = canInterpretQoderCodes ? resultErrorCode : undefined;
  const transportCode = canInterpretQoderCodes
    ? readString(errorRecord['code'])
    : undefined;
  const displayMetadata = getApiErrorDisplayMetadata(error);
  const displayErrorCode = inferenceError
    ? inferenceError.code
    : (displayMetadata?.displayErrorCode ??
      (resultErrorCode === RESULT_ERROR_CODES.sensitiveContent
        ? RESULT_ERROR_CODES.sensitiveContent
        : undefined));
  const errorFallbackMessage =
    !inferenceError && displayErrorCode !== undefined
      ? displayMetadata?.fallbackMessage.trim() ||
        (error instanceof Error ? error.message.trim() : '')
      : '';
  const errorCode = inferenceError
    ? inferenceError.code
    : ((resultErrorCode !== undefined ? String(resultErrorCode) : undefined) ??
      transportCode ??
      (displayErrorCode !== undefined ? String(displayErrorCode) : undefined));

  const emptyCompletion = findEmptyAssistantCompletionError(error);
  let failureReason: CompactionFailureReason = 'provider_error';
  if (isAbortErrorDeep(error)) {
    failureReason = 'cancelled';
  } else if (emptyCompletion) {
    failureReason =
      emptyCompletion.reason === 'reasoning_only'
        ? 'reasoning_only'
        : 'empty_summary';
  } else if (
    collectErrorChain(error).some(
      (cause) => cause instanceof CustomProviderAccessError,
    )
  ) {
    failureReason = 'provider_access';
  } else if (hasStructuredMediaTooLargeDetails(error)) {
    failureReason = 'media_too_large';
  } else if (
    inferenceError?.kind === 'prompt_too_long' ||
    isPromptTooLongError(error) ||
    qoderResultCode === RESULT_ERROR_CODES.inputContentTooLong
  ) {
    failureReason = 'prompt_too_long';
  } else if (
    inferenceError?.kind === 'quota_exhausted' ||
    isTerminalQuotaResultErrorCode(qoderResultCode) ||
    transportCode === 'quota_exhausted'
  ) {
    failureReason = 'quota_exhausted';
  } else if (
    inferenceError?.kind === 'auth' ||
    qoderResultCode === RESULT_ERROR_CODES.loginExpired ||
    qoderResultCode === RESULT_ERROR_CODES.customModelAuth ||
    providerStatus === 401 ||
    transportCode === 'auth_error'
  ) {
    failureReason = 'auth_error';
  } else if (
    qoderResultCode === RESULT_ERROR_CODES.modelQueued ||
    qoderResultCode === String(RESULT_ERROR_CODES.modelQueued) ||
    transportCode === 'model_queued'
  ) {
    failureReason = 'model_queued';
  } else if (
    inferenceError?.kind === 'rate_limited' ||
    qoderResultCode === RESULT_ERROR_CODES.usageLimitExceeded ||
    providerStatus === 429 ||
    transportCode === 'rate_limit' ||
    transportCode === 'rate_limited'
  ) {
    failureReason = 'rate_limited';
  } else if (
    inferenceError?.kind === 'server' ||
    qoderResultCode === RESULT_ERROR_CODES.serverInternalError ||
    qoderResultCode === RESULT_ERROR_CODES.customModelService ||
    (providerStatus !== undefined && providerStatus >= 500)
  ) {
    failureReason = 'server_error';
  } else if (
    inferenceError?.kind === 'network' ||
    qoderResultCode === RESULT_ERROR_CODES.requestTimeout ||
    qoderResultCode === RESULT_ERROR_CODES.requestError ||
    providerStatus === 408 ||
    collectErrorCodes(error).some((code) =>
      NETWORK_ERROR_CODES.has(code.toUpperCase()),
    ) ||
    collectErrorMessages(error)
      .join(' ')
      .toLowerCase()
      .includes(FETCH_FAILED_MESSAGE)
  ) {
    failureReason = 'network_error';
  } else if (
    providerStatus === undefined &&
    resultErrorCode === undefined &&
    (error instanceof TypeError ||
      error instanceof ReferenceError ||
      error instanceof SyntaxError ||
      error instanceof RangeError)
  ) {
    // Do not hide local programming/configuration defects behind the generic
    // provider-error bucket: retrying the model request cannot repair them.
    // ローカルのプログラミング／設定の欠陥を、汎用の provider-error の分類に隠さない:
    // モデルリクエストを再試行しても直らないから（cleanup.ts で 'local_error' としてブロックされる）。
    failureReason = 'local_error';
  }

  return {
    failureReason,
    ...(providerStatus !== undefined && { providerStatus }),
    ...(errorCode !== undefined && { errorCode }),
    ...(displayErrorCode !== undefined && { displayErrorCode }),
    providerSource,
    ...(errorFallbackMessage && { errorFallbackMessage }),
  };
}

/**
 * 将请求失败包装为流水线结果：无候选历史，Token 数保持原值。
 * 不代表已经消费或保存结果；外层流水线还会合并预算替换、cleanup 和上报。
 *
 * 日本語
 * リクエスト失敗をパイプラインの結果に包む: 候補履歴は無く、トークン数は元の値のまま。
 * 結果がすでに消費・保存されたことを意味するものではない。外側のパイプラインがさらに
 * 予算による置換（tool-result budget）、cleanup、報告を合わせて処理する。
 */
function createModelRequestFailureResult(
  originalTokenCount: number,
  failure: CompactionRequestFailureInfo,
): CompressionPipelineResult {
  return {
    newHistory: null,
    info: {
      originalTokenCount,
      newTokenCount: originalTokenCount,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
      ...failure,
    },
  };
}

/** Classify this request's failure without observing unrelated UI notifications. （無関係な UI 通知を観測せずに、このリクエスト自身の失敗を分類する。） */
// 【補足】execute（buildCompactionExecutor が作った関数）を実行し、
// 成功なら { snapshot, summaryParseReason }、失敗なら CompressionPipelineResult を返す（ユニオン型の戻り値）。
// 呼び出し側は `'snapshot' in callResult` でどちらかを判別する。
// 親の AbortSignal が無い場合は、決して中断されないダミーの signal（new AbortController().signal）を使う。
async function runCompactionRequest(
  input: CompressionStageContext['input'],
  originalTokenCount: number,
  execute: (signal: AbortSignal) => Promise<string | null>,
  logPrefix: string,
): Promise<
  | { snapshot: string; summaryParseReason: SummaryParseReason }
  | CompressionPipelineResult
> {
  const parentSignal = input.abortSignal;
  const signal = parentSignal ?? new AbortController().signal;
  let rawResult: string | null = null;
  try {
    rawResult = await execute(signal);
  } catch (error) {
    /** 保护步骤 2：保留取消语义；其他最终异常分类后返回 MODEL_REQUEST 失败。 （保護手順 2: キャンセルの意味は保持して再スローし、それ以外の最終的な例外は分類して MODEL_REQUEST 失敗を返す。） */
    if (isCancellationError(error, parentSignal)) {
      throw error;
    }

    const failure = classifyCompactionRequestError(
      error,
      input.modelResolution.model.source,
    );
    if (failure.failureReason === 'cancelled') {
      runLogger.debug(`[${logPrefix}] fork cancelled`);
    } else {
      runLogger.error(`[${logPrefix}] fork threw:`, error);
    }
    return createModelRequestFailureResult(originalTokenCount, failure);
  }

  /** 保护步骤 4：校验原始文本非空，再格式化摘要；不对清洗后的正文二次判空。 （保護手順 4: 生テキストが空でないことを確認してから要約を整形する。整形後の本文が空かどうかは再判定しない。） */
  const parsed = extractAndFormatSummary(rawResult);

  if (parsed.summary === null) {
    runLogger.debug(
      `[${logPrefix}] FAILED: no summary text in response, preview:`,
      rawResult?.slice(0, 3000) ?? '(null)',
    );
    return {
      newHistory: null,
      info: {
        originalTokenCount,
        newTokenCount: originalTokenCount,
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
        failureReason: 'empty_summary',
      },
    };
  }

  return {
    snapshot: parsed.summary,
    summaryParseReason: `summary_parse_${parsed.mode}`,
  };
}

/**
 * 构建可取消的摘要执行器；构建时不发送模型请求。
 * 执行器保留父提示词和工具 schema，限制工具执行，调用单轮 Fork 生成摘要。
 * 媒体降级和摘要请求 PTL 重试都在该执行器内，独立于宿主主请求的 reactive 恢复。
 * @param input 模型、提示词、工具、身份及宿主回调等阶段入参。
 * @param originalTokenCount PTL 重试使用的原始 Token 基数。
 * @param messages 本次需要总结的历史；局部压缩仅传入待总结切片。
 * @param forkLabel 摘要 Fork 的用途标签。
 * @returns 接收 AbortSignal、返回模型原始文本的异步函数。
 *
 * 日本語
 * キャンセル可能な要約実行関数（executor）を組み立てる。組み立て時点ではモデルリクエストを送らない。
 * 実行関数は親のプロンプトとツールスキーマを保持しつつツール実行を禁止し、1 ターンのフォークを呼んで要約を生成する。
 * メディアの格下げ（除去）と要約リクエストの PTL 再試行はこの実行関数内で行い、ホストのメインリクエストの
 * リアクティブ回復とは独立している。
 * （@param input: モデル、プロンプト、ツール、識別情報、ホストのコールバックなどのステージ入力。
 *   @param originalTokenCount: PTL 再試行で使う元のトークン数。
 *   @param messages: 今回要約する履歴。部分圧縮では要約対象のスライスだけを渡す。
 *   @param forkLabel: 要約フォークの用途ラベル（'compact' / 'partial-compact'）。
 *   @returns: AbortSignal を受け取り、モデルの生テキストを返す非同期関数。）
 * 【補足】関数を返す関数（クロージャー）。外側で一度だけ準備（ツールスキーマのラップ、インライン画像の有無の検出）を行い、
 * 返した関数が呼ばれるたびに実際のリクエストを送る。
 */
function buildCompactionExecutor(
  input: CompressionStageContext['input'],
  originalTokenCount: number,
  messages: readonly Message[],
  forkLabel: string,
): (signal: AbortSignal) => Promise<string | null> {
  /** 请求步骤 1：准备摘要指令、父工具 schema、原始历史副本并检测内联媒体。 （リクエスト手順 1: 要約指示・親のツールスキーマ・元履歴のコピーを準備し、インラインメディアの有無を検出する。） */
  // 【補足】stripInlineDataForCompaction は画像を含まないメッセージは同じ参照を返すので、
  // 参照が変わった要素があれば「インライン画像あり」と判定できる。
  const parentToolSchemas =
    input.tools ?? input.config.getParentToolSchemas?.();
  const toolRegistry = wrapWithParentToolSchemas(
    parentToolSchemas,
    input.config,
  );
  const originalMessages = [...messages];
  const initialForkContext = buildForkContextMessagesFromPrefix(
    originalMessages,
    input.requestPrefixMessages,
  );
  const initialContextWithoutInlineData =
    stripInlineDataForCompaction(initialForkContext);
  const hasInlineData = initialContextWithoutInlineData.some(
    (message, index) => message !== initialForkContext[index],
  );

  return async (signal) => {
    const ptlOptions: PtlRetryOptions = {
      config: input.config,
      beforeTokenCount: originalTokenCount,
    };
    /**
     * 请求步骤 2：每次尝试复用已解析的模型配置，组装请求前缀并运行单轮 Fork。
     * skipCacheWrite 禁止本次写缓存；保留父前缀仍可尝试读取已有缓存。
     *
     * 日本語
     * リクエスト手順 2: 試行のたびに解決済みのモデル設定を再利用し、リクエストのプレフィックスを組み立てて 1 ターンのフォークを実行する。
     * skipCacheWrite により今回はキャッシュへの書き込みを禁止する。親のプレフィックスを保つことで既存キャッシュの読み取りは試みられる。
     * 【補足】executionDisabled: true と toolChoice: 'none' で、ツール呼び出しを実行させない二重の安全策を取っている。
     */
    const generateSummary = async (
      messagesToSummarize: Message[],
      stripInlineData: boolean,
    ) => {
      const resolution = await ensureCompactModelSelected(input);
      const directive = buildCompactDirective(
        input.config,
        input.customInstructions,
        resolution.model,
      );
      const { model } = resolution;
      const forkContext = buildForkContextMessagesFromPrefix(
        messagesToSummarize,
        input.requestPrefixMessages,
        buildModelProjectionOptions(input.config, model.key, resolution),
      );
      const forkContextMessages = stripInlineData
        ? stripInlineDataForCompaction(forkContext)
        : forkContext;
      const result = await runForkedAgent({
        config: input.config,
        compactSelection: resolution,
        policyLabels: input.policyLabels,
        prompt: directive,
        model: model.key,
        promptId: input.promptId,
        systemPrompt: input.systemPrompt,
        forkContextMessages,
        forkLabel,
        maxTurns: 1,
        signal,
        skipCacheWrite: true,
        ...(input.customContext !== undefined
          ? { customContext: input.customContext }
          : {}),
        toolRegistry,
        toolExecutor: input.config.getToolExecutor(),
        executionDisabled: true,
        toolChoice: 'none',
        parentRequestSetId: input.parentRequestSetId,
        parentBusinessInfo: input.parentBusinessInfo,
        workdirs: input.config.getWorkspaceContext?.().getDirectories() ?? [],
        sessionId: input.rootSessionId,
        sessionScopeId: input.sessionScopeId,
        onCompleted: (completion) => {
          input.onCompactRequestCompleted?.({
            ...completion,
            model: model.key,
          });
          // Provider-neutral usage omits billing. Read the wire metering by
          // request ID, including failed requests, without session-total deltas.
          // プロバイダー中立の usage には課金情報が含まれない。セッション合計の差分を使わず、
          // （失敗したリクエストも含め）リクエスト ID ごとに通信上の計量値（credits）を読む。
          const charges = [...new Set(completion.modelRequestIds)]
            .map((id) => getRequestCredits(input.rootSessionId, id))
            .filter((value): value is number => value !== undefined);
          const credits =
            charges.length > 0
              ? charges.reduce((total, value) => total + value, 0)
              : getForkCompletionBilling(completion).credits;
          // Request-level metadata cannot describe a multi-request fork.
          // リクエスト単位のメタデータでは、複数リクエストにまたがるフォークを表せない（なので取り除く）。
          // 【補足】分割代入の残余（`...usage`）で credits 等 4 項目を除いた残りを得ている。`_` 接頭辞は未使用変数の印。
          const {
            credits: _credits,
            original_credits: _originalCredits,
            billable: _billable,
            request_id: _requestId,
            ...usage
          } = completion.totalUsage;
          input.onCompactUsage?.({
            sessionId: input.rootSessionId,
            ...(input.agentId ? { agentId: input.agentId } : {}),
            modelRequestIds: completion.modelRequestIds,
            usage: { ...usage, ...(credits !== undefined ? { credits } : {}) },
          });
        },
      });
      return result.textContent || '';
    };

    /**
     * 请求步骤 3：有内联媒体时先原样请求，以保留父前缀。
     * 只有媒体过大或超窗才进入去媒体路径，其他异常直接交给外层分类。
     *
     * 日本語
     * リクエスト手順 3: インラインメディアがある場合は、親のプレフィックスを保つため最初はそのままリクエストする。
     * メディア過大またはウィンドウ超過のときだけメディア除去の経路に進み、それ以外の例外はそのまま外側の分類に任せる。
     */
    if (hasInlineData) {
      try {
        // Preserve the unmodified prefix on the first attempt so the compact
        // fork can still share the parent prompt cache.
        // 最初の試行では変更していないプレフィックスを保ち、圧縮フォークが親のプロンプトキャッシュを共有できるようにする。
        return await generateSummary(originalMessages, false);
      } catch (error) {
        const failure = classifyCompactionRequestError(
          error,
          input.modelResolution.model.source,
        );
        const failureReason = failure.failureReason;
        if (
          failureReason !== 'media_too_large' &&
          failureReason !== 'prompt_too_long'
        ) {
          throw error;
        }
        runLogger.debug(
          `[CompressionV2] Compact request failed with ${failureReason}; retrying without inline media`,
        );
      }
    }

    /**
     * 请求步骤 4：进入摘要请求的 PTL 包装；有媒体时使用去媒体后的请求。
     * PTL 可裁旧轮次后最多重试 3 次；不可再裁或次数耗尽时抛给额度保护层。
     *
     * 日本語
     * リクエスト手順 4: 要約リクエストの PTL ラッパーに入る。メディアがある場合はメディア除去後のリクエストを使う。
     * PTL なら古いラウンドを切り捨てて最大 3 回再試行する。これ以上切れない、または回数が尽きたら、
     * 外側の保護層（runCompactionRequest）へ例外を投げる。
     */
    return withPtlRetry(
      (messagesToSummarize) =>
        generateSummary(messagesToSummarize, hasInlineData),
      originalMessages,
      ptlOptions,
    );
  };
}

/**
 * 对工作历史执行完整 Fork 摘要压缩，底层复用主 Agent 的 query 执行机制。
 * @param context 当前可压缩历史、阶段入参和流水线状态。
 * @returns 成功时返回 newHistory、前后 Token 数和 compactSummary；失败时返回状态。
 * 候选历史由宿主消费；本函数不持久化历史，也不调用 PostCompact / SessionStart。
 *
 * 日本語
 * 作業履歴に対して完全なフォーク要約圧縮を実行する。内部ではメイン Agent の query 実行機構を再利用する。
 * （@param context: 現在の圧縮可能な履歴、ステージ入力、パイプライン状態。
 *   @returns: 成功時は newHistory、前後のトークン数、compactSummary を返し、失敗時はステータスを返す。）
 * 候補履歴はホストが消費する。この関数は履歴を永続化せず、PostCompact / SessionStart も呼ばない。
 */
export async function runForkCompact(
  context: CompressionStageContext,
): Promise<CompressionPipelineResult> {
  const { input } = context;

  /** 完整压缩步骤 1：取得压缩前 Token 数，发送 summarizing 进度事件。 （完全圧縮 手順 1: 圧縮前のトークン数を取得し、summarizing 進捗イベントを送る。） */
  const originalTokenCount = getOriginalTokenCount(context);

  coreEvents.emitCompressionProgress({
    stage: 'summarizing',
    trigger: input.trigger,
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: originalTokenCount,
  });

  /** 完整压缩步骤 2：在额度保护下执行摘要请求；请求或空摘要失败直接返回。 （完全圧縮 手順 2: 保護の下で要約リクエストを実行する。リクエスト失敗や空要約なら直ちに返す。） */
  // 【補足】ここで「分割圧縮（segmented）」にするかを決める。古い応答があり、かつ最新の応答グループを
  // 孤立した tool_use 無しで残せるなら、古い部分だけを要約し最新グループは原文のまま残す。
  // そうでなければ作業履歴全体を要約する（full-summary recovery）。
  const split = splitForCompaction(context.workingHistory);
  // With no older response to summarize, retain the existing full-summary
  // recovery path rather than making a long opening turn impossible to compact.
  // 要約すべき古い応答が無い場合は、既存の全体要約による回復経路を維持する
  // （そうしないと、長い最初のターンを圧縮できなくなってしまう）。
  const segmented =
    split.summaryHistory.length > 0 &&
    canPreserveResponseGroup(
      split.preservedMessages,
      new Set(context.state.seenFunctionResponseIds),
    );
  const summaryHistory = segmented
    ? split.summaryHistory
    : context.workingHistory;
  const callResult = await runCompactionRequest(
    input,
    originalTokenCount,
    buildCompactionExecutor(
      input,
      originalTokenCount,
      summaryHistory,
      'compact',
    ),
    'fork-compact',
  );
  if (!('snapshot' in callResult)) return callResult;
  const { snapshot, summaryParseReason } = callResult;

  /** 完整压缩步骤 3：摘要有效后发送 post_processing，组装边界、摘要和必要尾部。 （完全圧縮 手順 3: 要約が有効なら post_processing を送り、境界・要約・必要な末尾を組み立てる。） */
  // Emit 'post_processing' — LLM returned a valid summary; now assembling
  // the new compressed history.
  // 'post_processing' を送る — LLM が有効な要約を返したので、これから圧縮後の新しい履歴を組み立てる。
  // 【補足】分割圧縮時は buildPostCompactHistory に空配列を渡して末尾 tool_use の保持を行わず、
  // 代わりに retainCompactionPrefix でセッション告知を再配置した後、保持区間を丸ごと末尾に追加する。
  coreEvents.emitCompressionProgress({
    stage: 'post_processing',
    trigger: input.trigger,
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: originalTokenCount,
  });

  const newHistory = buildPostCompactHistory(
    snapshot,
    segmented ? [] : context.workingHistory,
    new Set(context.state.seenFunctionResponseIds),
    {
      trigger: toCompactMetadataTrigger(input.trigger),
      preTokens: originalTokenCount,
      messagesSummarized: summaryHistory.length,
    },
    {
      transcriptPath: input.transcriptPath,
      isAutoCompact: input.trigger === 'auto',
      hasPreservedMessages: segmented && split.preservedMessages.length > 0,
    },
  );

  if (segmented) {
    retainCompactionPrefix(
      context.fullHistory,
      newHistory,
      split.preservedMessages,
    );
    newHistory.push(...split.preservedMessages);
  }

  /** 完整压缩步骤 4：估算新历史；未减少 Token 就返回膨胀失败，不在此重生成摘要。 （完全圧縮 手順 4: 新しい履歴のトークン数を推定し、減っていなければ膨張（INFLATED）失敗を返す。ここで要約を作り直すことはしない。） */
  try {
    const newTokenCount = estimateBlocksTokenCount(
      newHistory.flatMap((msg) => getContentBlocks(msg)),
    );

    if (newTokenCount >= originalTokenCount) {
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        },
      };
    }

    /** 完整压缩步骤 5：补齐边界 Token 元数据，返回 COMPRESSED 候选结果。 （完全圧縮 手順 5: 境界のトークン数メタデータを補い、COMPRESSED の候補結果を返す。） */
    setBoundaryPostTokens(newHistory, newTokenCount);

    return {
      newHistory,
      info: {
        originalTokenCount,
        newTokenCount,
        compressionStatus: CompressionStatus.COMPRESSED,
      },
      compactSummary: snapshot,
      summaryParseReason,
    };
  } catch {
    /** 完整压缩步骤 6：上述后处理抛错时返回 TOKEN_COUNT_ERROR，交给外层收尾。 （完全圧縮 手順 6: 上記の後処理で例外が出たら TOKEN_COUNT_ERROR を返し、後始末は外側に任せる。） */
    return {
      newHistory: null,
      info: {
        originalTokenCount,
        newTokenCount: originalTokenCount,
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Partial compact — summarize only a slice of the working history
// 部分圧縮 — 作業履歴の一部のスライスだけを要約する
// ---------------------------------------------------------------------------

/**
 * 局部压缩实现：只总结 toSummarize 切片，再与原样保留的 toKeep 拼接。
 * 由 pipeline 的 partialOptions 分支调用；当前未发现标准生产入口传入该选项，
 * 不能据此认定 CLI 已支持带方向和锚点参数的 /compact 命令。
 * @param context 标准阶段上下文。
 * @param partialOptions 控制切片方向和分界位置。
 * @returns 空切片返回 NOOP；否则返回候选历史或失败状态。
 *
 * 日本語
 * 部分圧縮の実装: toSummarize スライスだけを要約し、そのまま保持する toKeep と連結する。
 * pipeline の partialOptions 分岐から呼ばれる。現時点では標準の本番入口からこのオプションを渡す箇所は見つかっておらず、
 * これを根拠に CLI が方向とアンカー引数付きの /compact コマンドをサポートしていると判断してはならない。
 * （@param context: 標準のステージコンテキスト。
 *   @param partialOptions: スライスの方向と分割位置を制御する。
 *   @returns: 空スライスなら NOOP、それ以外は候補履歴または失敗ステータス。）
 */
export async function runPartialForkCompact(
  context: CompressionStageContext,
  partialOptions: PartialCompactOptions,
): Promise<CompressionPipelineResult> {
  const { input } = context;

  const originalTokenCount = getOriginalTokenCount(context);

  /** 局部步骤 1：按方向和锚点切分历史；待总结部分为空时直接 NOOP。 （部分 手順 1: 方向とアンカーで履歴を分割する。要約対象が空なら直ちに NOOP。） */
  const { toSummarize, toKeep } = sliceHistoryForPartialCompact(
    context.workingHistory,
    partialOptions,
  );

  if (toSummarize.length === 0) {
    runLogger.debug(
      '[partial-fork-compact] nothing to summarize at the given pivot — NOOP',
    );
    return {
      newHistory: null,
      info: {
        originalTokenCount,
        newTokenCount: originalTokenCount,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
  }

  /** 局部步骤 2：复用同一请求执行器与额度保护，仅向模型提供待总结切片。 （部分 手順 2: 同じリクエスト実行関数と保護を再利用し、要約対象のスライスだけをモデルに渡す。） */
  coreEvents.emitCompressionProgress({
    stage: 'summarizing',
    trigger: 'manual',
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: originalTokenCount,
  });

  const callResult = await runCompactionRequest(
    input,
    originalTokenCount,
    buildCompactionExecutor(
      input,
      originalTokenCount,
      toSummarize,
      'partial-compact',
    ),
    'partial-fork-compact',
  );
  if (!('snapshot' in callResult)) return callResult;
  const { snapshot, summaryParseReason } = callResult;

  coreEvents.emitCompressionProgress({
    stage: 'post_processing',
    trigger: 'manual',
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: originalTokenCount,
  });

  /** 局部步骤 3：根据方向把摘要与保留原文拼接，生成带压缩边界的新历史。 （部分 手順 3: 方向に応じて要約と保持する原文を連結し、圧縮境界付きの新しい履歴を作る。） */
  const newHistory = buildPartialCompactHistory(
    snapshot,
    partialOptions.direction,
    toKeep,
    {
      trigger: 'manual',
      preTokens: originalTokenCount,
      messagesSummarized: toSummarize.length,
    },
    { transcriptPath: input.transcriptPath },
  );

  try {
    const newTokenCount = estimateBlocksTokenCount(
      newHistory.flatMap((msg) => getContentBlocks(msg)),
    );

    setBoundaryPostTokens(newHistory, newTokenCount);

    /**
     * 局部步骤 4：返回新 Token 数和压缩后的候选历史。
     * 与完整压缩不同，此分支没有 newTokenCount >= originalTokenCount 的拒绝判断。
     *
     * 日本語
     * 部分 手順 4: 新しいトークン数と圧縮後の候補履歴を返す。
     * 完全圧縮と異なり、この分岐には newTokenCount >= originalTokenCount による拒否判定が無い。
     */
    return {
      newHistory,
      info: {
        originalTokenCount,
        newTokenCount,
        compressionStatus: CompressionStatus.COMPRESSED,
      },
      compactSummary: snapshot,
      summaryParseReason,
    };
  } catch {
    /** 局部步骤 5：该 try 块后处理异常返回 TOKEN_COUNT_ERROR，交给外层收尾。 （部分 手順 5: この try ブロックの後処理で例外が出たら TOKEN_COUNT_ERROR を返し、後始末は外側に任せる。） */
    return {
      newHistory: null,
      info: {
        originalTokenCount,
        newTokenCount: originalTokenCount,
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
      },
    };
  }
}
