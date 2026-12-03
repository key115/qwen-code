/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK のホスト（CLI を組み込んで使うアプリ）に「このリクエストでは
// どのモデルを使うか」を問い合わせる仕組み（モデルポリシー）の型と変換処理。
// 流れ: CLI が LLM リクエスト前に get_model_policy の control_request を SDK に送る → ホストの
// modelPolicyProvider コールバックがモデルを決める → 結果を ModelSelectionPolicy 形式に変換して
// モデル選択（selector）に渡す。
// 主な利用元: config/config.ts（createModelSelectionPolicy でポリシーを登録）、
// event-bus/query/query-stream.ts（queryModelSelectContext で用途を決定）。
import type { QoderModelPurpose } from '../protocol/wire/index.js';
import type { ReasoningEffortLevel } from '../provider/model/model.js';
import type {
  ModelPurpose,
  ModelPolicyInput,
  ModelSelectContext,
} from '../provider/model/modelSelectContext.js';

import type { ModelPolicyLabels } from '../provider/model/modelSelection.js';
import type { ModelSelectionPolicy } from '../provider/model/modelSelector.js';
export type {
  ModelPolicyInput,
  RequestModelOverride,
} from '../provider/model/modelSelectContext.js';
export type { ModelPolicyLabels } from '../provider/model/modelSelection.js';

/** SDK 用途保持产品原有分类，不扩散到通用 Provider 契约。 （SDK 向けの用途は製品既存の分類のまま保ち、汎用の Provider 契約には広げない）
 * 【補足】`extends ModelSelectContext` で汎用の選択文脈を継承し、SDK 固有の policyPurpose などを追加している。 */
export interface ModelPolicySelectContext extends ModelSelectContext {
  readonly policyPurpose?: QoderModelPurpose;
  readonly querySource?: 'side_question';
  readonly workdirs?: readonly string[];
}

export interface ModelPolicyParameters {
  contextWindow?: number;
  reasoningEffort?: ReasoningEffortLevel;
  /** 外部模型渠道，用于加载对应渠道的模型能力元数据。 （外部のモデル提供チャネル。そのチャネルのモデル能力メタデータを読み込むために使う） */
  outerProvider?: string;
}

/**
 * Result returned by the `getModelPolicy` callback.
 *
 * 日本語
 * `getModelPolicy` コールバックが返す結果。
 */
export interface GetModelPolicyResult {
  /** Optional model override for this request. Omitted means keep the base resolution. （このリクエスト用の任意のモデル上書き。省略時は元の選択結果のまま） */
  model?: string;
  /** Optional model policy parameters. （任意のモデルポリシーのパラメーター） */
  parameters?: ModelPolicyParameters;
  /** Optional request-scoped routing/billing labels. （このリクエスト限りの、ルーティング／課金用の任意ラベル） */
  labels?: ModelPolicyLabels;
}

/**
 * Additional context passed to the getModelPolicy callback beyond the
 * positional parameters.
 *
 * 日本語
 * getModelPolicy コールバックに、位置引数とは別に渡す追加の文脈情報。
 * 【補足】現在の readModelPolicy() が設定するのは resolvedModel・agentType・estimatedInputTokens・retry のみで、
 * contextUsage と estimatedOutputTokens はこのファイル内では設定されていない。
 */
export interface GetModelPolicyExtras {
  /** Stable subagent type, if this request belongs to a subagent. （このリクエストがサブエージェントのものである場合の、固定のサブエージェント種別） */
  agentType?: string;
  /** Model already selected by the CLI before consulting the SDK host. （SDK ホストに問い合わせる前に CLI が既に選んでいたモデル） */
  resolvedModel?: string;
  /** Context window usage ratio (0~1). （コンテキストウィンドウの使用率（0〜1）） */
  contextUsage?: number;
  /** Estimated input token count for this request. （このリクエストの推定入力トークン数） */
  estimatedInputTokens?: number;
  /** Estimated output token count for this request. （このリクエストの推定出力トークン数） */
  estimatedOutputTokens?: number;
  /** Retry information when retrying after a failure. （失敗後に再試行する場合の再試行情報） */
  retry?: {
    attempt: number;
    lastError: string;
    lastModelId: string;
  };
}

/**
 * Callback that queries the SDK host for the model to use before each LLM
 * request. The CLI sends a `get_model_policy` control_request to the SDK,
 * which invokes the host's `modelPolicyProvider` callback and returns the
 * chosen model.
 *
 * 成功返回 undefined 表示宿主明确不覆盖；拒绝、超时或非法响应表示解析失败，
 * 调用方必须停止该次模型请求，不能改用默认模型，以免直连请求意外消耗平台积分。
 *
 * 日本語
 * 各 LLM リクエストの前に、使うモデルを SDK ホストに問い合わせるコールバック。CLI は SDK に
 * `get_model_policy` の control_request を送り、SDK はホストの `modelPolicyProvider` コールバックを呼んで、
 * 選ばれたモデルを返す。
 *
 * 正常に undefined が返った場合は「ホストが明示的に上書きしない」という意味。拒否・タイムアウト・不正な応答は
 * 解決失敗を意味し、呼び出し側はそのモデルリクエストを止めなければならない。既定モデルに切り替えてはならない。
 * 直接接続のリクエストが意図せずプラットフォームのクレジットを消費するのを防ぐためである。
 */
export type GetModelPolicyCallback = (
  purpose: QoderModelPurpose,
  sessionId: string,
  turnIndex: number,
  agentId?: string,
  signal?: AbortSignal,
  extras?: GetModelPolicyExtras,
) => Promise<GetModelPolicyResult | undefined>;

/** query 业务场景到旧 SDK 用途的边界映射，不把协议分类交给 query。 （query の業務場面を旧 SDK の用途に変換する境界の対応表。プロトコル上の分類を query 側に持ち込まない）
 * 【補足】例: purpose 未指定 → サブエージェントなら 'task'、それ以外は 'main'。
 * 'fork' はサブエージェントかどうかで 'task' / 'main' に読み替え、
 * side_question / auto_permission / insights / summary はまとめて 'utility' にする。
 * Pick<T, 'a' | 'b'> は T から指定プロパティだけを抜き出した型を作るユーティリティ型。 */
export function queryModelSelectContext(input: {
  purpose?: ModelPurpose;
  isSubagent?: boolean;
}): Pick<ModelPolicySelectContext, 'purpose' | 'policyPurpose'> {
  const purpose = input.purpose ?? (input.isSubagent ? 'task' : 'main');
  const policyPurpose =
    purpose === 'fork' ? (input.isSubagent ? 'task' : 'main') : purpose;
  return {
    purpose,
    policyPurpose:
      policyPurpose === 'side_question' ||
      policyPurpose === 'auto_permission' ||
      policyPurpose === 'insights' ||
      policyPurpose === 'summary'
        ? 'utility'
        : policyPurpose,
  };
}

/** 只转换已有宿主协议；选模顺序和恢复由 selector 决定。 （既存のホスト向けプロトコルへの変換だけを行う。選択の優先順位と復旧は selector が決める）
 * 【補足】policyPurpose が未設定なら purpose から SDK 用途を推定する（入れ子の三項演算子）:
 * side_question → utility / fork → agentId があれば task、なければ main / task → subagent /
 * compact → compression / plan → main / auto_permission・insights・summary → utility / その他はそのまま。 */
export function createModelSelectionPolicy(
  getModelPolicy: GetModelPolicyCallback,
): ModelSelectionPolicy {
  return (context: ModelPolicySelectContext, baseSelection) =>
    readModelPolicy(
      {
        policyPurpose:
          context.policyPurpose ??
          (context.purpose === 'side_question'
            ? 'utility'
            : context.purpose === 'fork'
              ? context.request?.agentId
                ? 'task'
                : 'main'
              : context.purpose === 'task'
                ? 'subagent'
                : context.purpose === 'compact'
                  ? 'compression'
                  : context.purpose === 'plan'
                    ? 'main'
                    : context.purpose === 'auto_permission' ||
                        context.purpose === 'insights' ||
                        context.purpose === 'summary'
                      ? 'utility'
                      : context.purpose),
        policy: context.request!,
        signal: context.signal,
      },
      getModelPolicy,
      baseSelection?.model.key,
    );
}

// 【補足】ホストのコールバックを実際に呼び、結果を ModelSelectionPolicy の戻り値形式
// （key = モデル名、config = 推論努力やコンテキストウィンドウの上書き、labels）に変換する。
// policy が undefined（上書きなし）なら undefined を返す。空文字のモデル名も undefined 扱い。
// Awaited<ReturnType<F>> は「関数 F の戻り値 Promise を解いた中身の型」を表す。
async function readModelPolicy(
  options: {
    policyPurpose: QoderModelPurpose;
    policy: ModelPolicyInput;
    signal?: AbortSignal;
  },
  getModelPolicy: GetModelPolicyCallback,
  resolvedModel?: string,
): Promise<Awaited<ReturnType<ModelSelectionPolicy>>> {
  const input = options.policy;
  const extras: GetModelPolicyExtras = {};
  if (resolvedModel !== undefined) extras.resolvedModel = resolvedModel;
  if (input.agentType) extras.agentType = input.agentType;
  if (input.cumulativeUsage?.input_tokens)
    extras.estimatedInputTokens = input.cumulativeUsage.input_tokens;
  if (input.retry) extras.retry = input.retry;
  const policy = await getModelPolicy(
    options.policyPurpose,
    input.sessionId,
    input.turnIndex,
    input.agentId,
    options.signal,
    extras,
  );
  if (!policy) return undefined;
  const effort = policy.parameters?.reasoningEffort;
  const contextWindow = policy.parameters?.contextWindow;
  return {
    key: policy.model || undefined,
    config:
      effort !== undefined || contextWindow !== undefined
        ? {
            ...(effort !== undefined ? { reasoning: { effort } } : {}),
            ...(contextWindow !== undefined
              ? { context: { contextWindow } }
              : {}),
          }
        : undefined,
    labels: policy.labels,
  };
}
