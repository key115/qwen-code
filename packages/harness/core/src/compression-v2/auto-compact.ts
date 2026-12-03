/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮パイプラインの「要約圧縮ステージ」本体（runAutoCompactStage）。
// 名前は auto-compact だが、自動・手動（/compact）・リアクティブ（prompt-too-long 後）の全経路で共通に使われる。
// しきい値判定 → サーキットブレーカー確認 → 進捗イベント → 圧縮モデル選択 → PreCompact フック →
// フォーク要約（fork-compact.ts の runForkCompact）の順に進む。
// 呼び出し元: pipeline.ts の CompressionPipeline.compress()（createNoopResult も pipeline.ts から使われる）。
import {
  CompressionStatus,
  type ChatCompressionInfo,
} from '../core/turn-events.js';
import { getCompressionConfig } from './config.js';
import { runForkCompact } from './fork-compact.js';
import { getAutoCompactModelThresholdCap } from './config/autoCompactModelThresholdCaps.js';
import { getAutoCompactThreshold } from './thresholds.js';
import { runLogger } from '../utils/runLogger.js';
import { shouldExposeTokenUsage } from '../protocol/token-usage-visibility.js';
import { coreEvents } from '../utils/events.js';
import {
  toPreCompactTrigger,
  type CompressionPipelineResult,
  type CompressionStageContext,
} from './types.js';
import { ensureCompactModelSelected } from './compact-model.js';

// 【補足】ログ用に「しきい値に対する使用率」を粗い区間（バケット）に丸める。
// 生のトークン数を /feedback で送られるログに出さないための工夫（下の countDetail のコメント参照）。
function formatUsageBucket(tokenCount: number, threshold: number): string {
  if (threshold <= 0) {
    return 'threshold-floor';
  }

  const percent = (tokenCount / threshold) * 100;
  if (percent < 50) return 'lt_50%';
  if (percent < 75) return '50_75%';
  if (percent < 90) return '75_90%';
  if (percent < 100) return '90_100%';
  if (percent < 110) return '100_110%';
  return 'gte_110%';
}

// 【補足】ログ用に圧縮による削減率を区間に丸める（生の数値は出さない）。
function formatReductionBucket(
  originalTokenCount: number,
  newTokenCount: number,
): string {
  if (originalTokenCount <= 0) {
    return 'unknown';
  }

  const reductionRatio =
    (originalTokenCount - newTokenCount) / originalTokenCount;
  if (reductionRatio <= 0) return 'none';
  if (reductionRatio < 0.25) return 'lt_25%';
  if (reductionRatio < 0.5) return '25_50%';
  if (reductionRatio < 0.75) return '50_75%';
  return 'gte_75%';
}

// 【補足】数値 enum の逆引き（CompressionStatus[値] で名前文字列が得られる。TypeScript の数値 enum 特有の機能）。
function formatCompressionStatus(status: CompressionStatus): string {
  return CompressionStatus[status].toLowerCase();
}

// 【補足】結果ステータスに応じてログレベルを変える（成功=log、NOOP=debug、それ以外=warn）。
function logCompactionResult(
  tag: string,
  label: string,
  result: CompressionPipelineResult,
): void {
  const status = formatCompressionStatus(result.info.compressionStatus);
  const reduction = formatReductionBucket(
    result.info.originalTokenCount,
    result.info.newTokenCount,
  );
  const msg = `${tag} ${label}: status=${status}, reduction=${reduction}`;
  if (result.info.compressionStatus === CompressionStatus.COMPRESSED) {
    runLogger.log(msg);
  } else if (result.info.compressionStatus === CompressionStatus.NOOP) {
    runLogger.debug(msg);
  } else {
    runLogger.warn(msg);
  }
}

// 【補足】「圧縮しなかった」結果を作る。newHistory は null（履歴を差し替えない）、トークン数は前後同じ。
// `...(条件 && { blockReason })` は条件が真のときだけプロパティを追加するスプレッドの慣用句（false のスプレッドは何も追加しない）。
export function createNoopResult(
  compressionStatus: ChatCompressionInfo['compressionStatus'],
  tokenCount: number,
  blockReason?: string,
): CompressionPipelineResult {
  return {
    newHistory: null,
    info: {
      originalTokenCount: tokenCount,
      newTokenCount: tokenCount,
      compressionStatus,
      ...(blockReason !== undefined && { blockReason }),
    },
  };
}

/**
 * 执行摘要压缩阶段，供自动、手动和 reactive 触发路径共用。
 * 按下方 1–9 步检查条件、选择摘要策略、执行 Hook 并返回阶段结果。
 *
 * 日本語
 * 要約圧縮ステージを実行する。自動・手動・リアクティブの各起動経路で共用する。
 * 以下の手順 1〜9 に従って条件を確認し、要約方式を選び、フックを実行してステージの結果を返す。
 * 【補足】input（CompressionPipelineInput）の customInstructions・modelResolution などを書き換える副作用がある。
 */
export async function runAutoCompactStage(
  context: CompressionStageContext,
): Promise<CompressionPipelineResult> {
  const { input } = context;
  const config = getCompressionConfig(input.config);
  /**
   * 步骤 1：取得本次 Token 数并计算阈值。
   * 使用流水线统一计算的 promptTokenCount；
   * 通知阈值观察回调，回调异常不影响压缩决策。
   *
   * 日本語
   * 手順 1: 今回のトークン数を取得し、しきい値を計算する。
   * パイプラインが一元的に計算した promptTokenCount を使う。
   * しきい値の監視コールバックに通知するが、コールバックの例外は圧縮の判断に影響させない。
   * 【補足】しきい値 = min(thresholds.ts の通常しきい値, リモート設定のモデル別上限)。上限は自動チェック時のみ適用。
   */
  const tokenCount = input.promptTokenCount;
  const modelEntry = input.modelResolution.model;
  const baseThreshold = getAutoCompactThreshold(
    modelEntry,
    input.modelResolution.config.context?.contextWindow,
  );
  // Only non-forced auto compaction is driven by this threshold. Manual and
  // reactive callers force compaction; forced auto calls also bypass the check.
  // このしきい値で駆動されるのは強制でない自動圧縮だけ。手動・リアクティブの呼び出しは圧縮を強制し、
  // 強制された自動呼び出しもこのチェックを迂回する。
  const isAutomaticCheck = input.trigger === 'auto' && !input.force;
  // Reuse the model already supplied to this threshold check. Do not resolve
  // another model, alter the compact router, or lower the real context window.
  // このしきい値判定に既に渡されているモデルを再利用する。別のモデルを解決したり、
  // 圧縮ルーターを変えたり、実際のコンテキストウィンドウを下げたりしない（しきい値だけを下げる）。
  const qcsCap = isAutomaticCheck
    ? getAutoCompactModelThresholdCap(input.modelResolution.model.key)
    : undefined;
  const threshold = Math.min(baseThreshold, qcsCap ?? baseThreshold);
  try {
    input.onAutoCompactThresholdResolved?.(threshold);
    if (isAutomaticCheck) {
      input.onAutoCompactPolicyResolved?.(
        {
          model: input.modelResolution.model.key,
          base_threshold_tokens: baseThreshold,
          qcs_cap_tokens: qcsCap ?? null,
          evaluated_tokens: tokenCount,
        },
        threshold,
      );
    }
  } catch {
    // Observers must never affect the compression decision.
    // 監視者（observer）が圧縮の判断に影響してはならない（例外は握りつぶす）。
  }
  const sessionTag = `[auto-compact][session:${input.sessionScopeId}]`;
  const tag = input.agentId
    ? `${sessionTag}[subagent:${input.agentId}]`
    : `${sessionTag}[${input.target}]`;
  const usageBucket = formatUsageBucket(tokenCount, threshold);
  const thresholdState = tokenCount >= threshold ? 'at_or_above' : 'below';

  // A >2x-low threshold count once went unnoticed for four days because this
  // line printed only `usage=lt_50%`. `anchor` and `window_source` say WHICH
  // side is wrong without needing a repro, and neither is user token usage:
  //   anchor=staged-estimate  -> the count came from local estimation, not usage
  //   window_source=global-fallback -> the gate resolved its own window and may
  //                                    disagree with the status line / wall
  // Concrete counts stay behind ENV_EXPOSE_TOKEN_USAGE: these logs ship in
  // /feedback bundles, and the no-raw-counts contract is asserted by
  // auto-compact-observability.test.ts.
  //
  // 日本語
  // しきい値の算出が 2 倍以上低くなっていた不具合が、この行が `usage=lt_50%` しか出力していなかったせいで
  // 4 日間気付かれなかったことがある。`anchor` と `window_source` は、再現手順なしで「どちら側」が誤っているかを示し、
  // どちらもユーザーのトークン使用量そのものではない:
  //   anchor=staged-estimate         -> 数値は実際の usage ではなくローカル推定から来ている
  //   window_source=global-fallback  -> 判定側が自前でウィンドウを解決しており、ステータスラインや上限と食い違う可能性がある
  // 具体的な数値は ENV_EXPOSE_TOKEN_USAGE の背後に隠す: これらのログは /feedback のバンドルに含まれて送られ、
  // 「生の数値を出さない」という約束は auto-compact-observability.test.ts で検証されている。
  const countDetail = shouldExposeTokenUsage()
    ? `, tokens=${tokenCount}, threshold=${threshold}`
    : '';
  runLogger.log(
    `${tag} threshold check: state=${thresholdState}, usage=${usageBucket}${countDetail}, ` +
      `window=${input.modelResolution.config.context?.contextWindow ?? 'unset'}, ` +
      `window_source=${input.modelResolution.config.context?.contextWindow !== undefined ? 'caller' : 'global-fallback'}, ` +
      `anchor=${input.promptTokenSource ?? 'unknown'}, ` +
      `model=${input.modelResolution.model.key}, force=${input.force ?? false}, cap_source=${qcsCap === undefined ? 'default' : 'qcs'}`,
  );

  /** 步骤 2：未强制压缩时检查阈值；低于阈值直接返回 NOOP。 （手順 2: 強制圧縮でなければしきい値を確認し、下回っていれば直ちに NOOP を返す。） */
  if (!input.force) {
    if (tokenCount < threshold) {
      if (runLogger.isDebugEnabled) {
        runLogger.debug(
          `${tag} skipped: below auto-compact threshold, usage=${usageBucket}`,
        );
      }
      return createNoopResult(CompressionStatus.NOOP, tokenCount);
    }
  }

  /**
   * 步骤 3：设置自动压缩的阻断状态，两种情况都会阻断继续自动压缩
   * 1. blockedReason !== undefined。只有自动压缩遇到额度耗尽、认证错误、本地错误或 Token 计数错误，才会设置它。普通网络失败不会立即阻断。
   * 2. 当前用户请求内，自动压缩累计连续失败达到最大值，settigns.json 可以设置，默认 3 次。成功会清零；新用户请求会重新计数。
   *
   * 日本語
   * 手順 3: 自動圧縮のブロック状態を確認する。次のどちらの場合も、以降の自動圧縮を止める。
   * 1. blockedReason !== undefined。これは自動圧縮がクォータ枯渇・認証エラー・ローカルエラー・トークン計数エラーに
   *    遭遇したときだけ設定される。通常のネットワーク失敗では即座にはブロックしない。
   * 2. 現在のユーザーリクエスト内で、自動圧縮の連続失敗回数が上限に達した。上限は settings.json で設定でき、既定は 3 回。
   *    成功すると 0 に戻り、新しいユーザーリクエストでは数え直す。
   * 【補足】blockedReason / consecutiveFailures を更新するのは cleanup.ts の runCompressionCleanup。
   * 注意: (1) の blockedReason は trigger に関係なくブロックするが、(2) の回数上限は trigger === 'auto' のときだけ効く。
   */
  const isConditionBlocked =
    input.autoCompactTracking.blockedReason !== undefined;
  const isAutoCircuitOpen =
    input.trigger === 'auto' &&
    input.autoCompactTracking.consecutiveFailures >=
      config.autoCompact.maxConsecutiveFailures;
  if (isConditionBlocked || isAutoCircuitOpen) {
    const breakerReason = input.autoCompactTracking.blockedReason
      ? `blocked_reason=${input.autoCompactTracking.blockedReason}`
      : `consecutive_failures=${input.autoCompactTracking.consecutiveFailures}, max_failures=${config.autoCompact.maxConsecutiveFailures}`;
    const lastFailure = input.autoCompactTracking.lastFailureReason
      ? `, last_failure=${input.autoCompactTracking.lastFailureReason}`
      : '';
    runLogger.warn(
      `${tag} skipped: circuit breaker open, scope=current_query, ${breakerReason}${lastFailure}`,
    );
    return createNoopResult(CompressionStatus.NOOP, tokenCount);
  }

  /** 步骤 4：条件通过后发送 starting 进度事件，表示准备执行实际压缩。 （手順 4: 条件を通過したら starting 進捗イベントを送り、実際の圧縮を始めることを知らせる。） */
  // Emit only after all threshold and breaker checks have passed. Emitting
  // earlier makes every non-empty request look like an active compaction.
  // しきい値とブレーカーのチェックをすべて通過した後でのみ送る。早く送ると、
  // 空でないすべてのリクエストが圧縮中に見えてしまう。
  // 【補足】coreEvents はプロセス内のイベントバス。UI（圧縮中表示）などが購読している。
  coreEvents.emitCompressionProgress({
    stage: 'starting',
    trigger: input.trigger,
    sessionId: input.rootSessionId,
    sessionScopeId: input.sessionScopeId,
    target: input.target,
    agentId: input.agentId,
    tokensBeforeCompact: tokenCount,
  });

  runLogger.log(
    `${tag} triggering compaction: reason=${input.force ? 'forced' : 'threshold_exceeded'}, usage=${usageBucket}`,
  );

  /** 步骤 5：解析压缩模型，后续 Hook 和摘要请求复用同一配置。 （手順 5: 圧縮用モデルを解決する。以降のフックと要約リクエストは同じ設定を再利用する。） */
  await ensureCompactModelSelected(input);
  const hookModel = input.modelResolution.model.key;

  /**
   * 步骤 6：执行 PreCompact Hook。
   * Hook 返回 stop 或 block 时，以 PRECOMPACT_BLOCKED 状态结束本阶段。
   *
   * 日本語
   * 手順 6: PreCompact フックを実行する。
   * フックが stop または block を返したら、PRECOMPACT_BLOCKED 状態でこのステージを終える。
   */
  // Fire PreCompact only when compression is actually about to happen.
  // PreCompact は実際に圧縮が行われる直前にだけ発火する。
  // 【補足】`getHookSystem?.()?.firePreCompactEvent(...)` はオプショナルチェーンの連鎖で、
  // フックシステムが無い環境（サブエージェントやテスト）では undefined になり、以降の判定はすべてスキップされる。
  const trigger = toPreCompactTrigger(input.trigger);
  const preCompactResult = await input.config
    .getHookSystem?.()
    ?.firePreCompactEvent(
      trigger,
      input.customInstructions ?? '',
      undefined,
      hookModel,
    );

  if (preCompactResult?.finalOutput?.shouldStopExecution?.()) {
    runLogger.warn(`${tag} blocked by PreCompact hook: decision=stop`);
    return createNoopResult(
      CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED,
      tokenCount,
      preCompactResult.finalOutput.getEffectiveReason(),
    );
  }

  if (preCompactResult?.finalOutput?.isBlockingDecision?.()) {
    runLogger.warn(`${tag} blocked by PreCompact hook: decision=block`);
    return createNoopResult(
      CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED,
      tokenCount,
      preCompactResult.finalOutput.getEffectiveReason(),
    );
  }

  /**
   * 步骤 7：提取 Hook 的 additionalContext（缺省时取 stdout），
   * 追加到或设置为 customInstructions，供后续 Fork 摘要请求使用。
   *
   * 日本語
   * 手順 7: フックの additionalContext（無ければ stdout）を取り出し、customInstructions に追記するか設定して、
   * 後続のフォーク要約リクエストで使えるようにする。
   */
  // Consume additionalContext from PreCompact hook — append to custom instructions
  // PreCompact フックの additionalContext を取り込む — カスタム指示に追記する
  const preCompactAdditionalContext =
    preCompactResult?.finalOutput?.getAdditionalContext?.() ??
    preCompactResult?.finalOutput?.getStdoutContent?.();
  if (preCompactAdditionalContext && input.customInstructions !== undefined) {
    input.customInstructions = `${input.customInstructions}\n${preCompactAdditionalContext}`;
  } else if (preCompactAdditionalContext) {
    input.customInstructions = preCompactAdditionalContext;
  }
  if (preCompactAdditionalContext && runLogger.isDebugEnabled) {
    runLogger.debug(`${tag} PreCompact hook supplied additional context`);
  }

  /** 步骤 8：执行 Fork 摘要，内部负责请求恢复和摘要校验。 （手順 8: フォーク要約を実行する。リクエストの回復と要約の検証は内部で行う。） */
  const forkResult = await runForkCompact(context);
  /**
   * 步骤 9：为 Fork 结果补充 Hook 使用的模型，记录结果日志并返回。
   * 流水线外层继续处理状态清理、结果上报和压缩后的 Hook。
   *
   * 日本語
   * 手順 9: フォーク結果にフックで使ったモデルを補い、結果をログに記録して返す。
   * 状態のクリーンアップ、結果の報告、圧縮後のフックはパイプラインの外側（pipeline.ts）が引き続き処理する。
   */
  forkResult.hookModel = input.modelResolution.model.key;
  logCompactionResult(tag, 'snapshot compactor finished', forkResult);
  return forkResult;
}
