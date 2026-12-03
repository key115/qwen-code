/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `get_model_policy`：每次模型调用前向宿主拉取本轮的模型、参数与直连决定。
 *
 * 本模块只产产品级 payload 并做响应归一化；control_request 信封、request_id 与
 * wire 字段映射归宿主。宿主声明了 `modelPolicyProvider` 才启用；策略拿不到时
 * 原样抛出，不能静默回落到平台模型。
 *
 * 日本語
 * `get_model_policy`: モデルを呼び出す前に毎回、今回使うモデル・パラメーター・直結（direct connect）の判断を
 * ホストから取得（pull）する。
 *
 * このモジュールはプロダクトレベルの payload を作り、応答を正規化するだけ。control_request のエンベロープ、
 * request_id、wire フィールドの対応付けはホストの責務。ホストが `modelPolicyProvider` を宣言したときだけ有効になる。
 * ポリシーが取得できない場合は例外をそのまま投げ、プラットフォーム既定のモデルに黙ってフォールバックしてはならない。
 */

// 【補足】このファイルの役割:
// - LLM 呼び出しのたびに「どのモデルを、どのパラメーター（コンテキスト長・推論強度・外部プロバイダー）で使うか」を
//   ホスト（SDK 利用側のアプリ）に問い合わせるコールバックを作る。課金経路の制御に関わるため失敗時は必ず例外にする。
// - 呼び出し元: thread-session/threadSession.ts の assembleQueryRunner() が createModelPolicyCallback() を呼び、
//   config.setModelPolicyCallbacks() と SessionQueryRunner の設定の両方に渡す。
// - core 側では harness/core の core/model-policy.ts の GetModelPolicyCallback 型として、モデル解決時に呼ばれる。

import {
  FatalCancellationError,
  isCancellationError,
  isRecord,
  parseReasoningEffortLevel,
  runLogger,
  type GetModelPolicyCallback,
  type GetModelPolicyResult,
  type ModelPolicyLabels,
  type ModelPolicyParameters,
} from '@qwen-code/core';
import type { ThreadHostRequests } from '../contract/hostContext.js';

/** catalog-ready 声明的最短超时。 （catalog-ready 宣言における最短のタイムアウト） */
const MODEL_POLICY_TIMEOUT_MS = 10_000;

// 【補足】応答の model が文字列でなければ JSON 文字列化する（オブジェクト形式のモデル指定にも対応するため【推測】）。
function stringifyModelPolicyModel(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  const jsonValue = JSON.stringify(value);
  return jsonValue ?? String(value);
}

// 策略参数在 wire 上是 camelCase（contextWindow / reasoningEffort / outerProvider），
// 而 `custom_model` / `api_key` 以及 CLI→后端的 `parameters` 载荷是 snake_case；
// ポリシーのパラメーターは wire 上 camelCase（contextWindow / reasoningEffort / outerProvider）だが、
// `custom_model` / `api_key` や CLI→バックエンドの `parameters` ペイロードは snake_case である。
// 【注意: 実装との差異】元のコメントは「；」で文が途切れており、続き（だから何をするか）が書かれていない。
// 実装は camelCase のキーだけを読み、正の整数の contextWindow、解釈可能な reasoningEffort、文字列の
// outerProvider だけを採用する。1 つも無ければ undefined を返す。
function normalizeModelPolicyParameters(
  value: Record<string, unknown> | undefined,
): ModelPolicyParameters | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parameters: ModelPolicyParameters = {};
  const contextWindow = value['contextWindow'];
  if (
    typeof contextWindow === 'number' &&
    Number.isInteger(contextWindow) &&
    contextWindow > 0
  ) {
    parameters.contextWindow = contextWindow;
  }

  const reasoningEffort = parseReasoningEffortLevel(value['reasoningEffort']);
  if (reasoningEffort !== undefined) {
    parameters.reasoningEffort = reasoningEffort;
  }

  const outerProvider = value['outerProvider'];
  if (typeof outerProvider === 'string') {
    parameters.outerProvider = outerProvider;
  }

  return Object.keys(parameters).length > 0 ? parameters : undefined;
}

/** 仅接受 trim 后非空的字符串标签（task_id / sub_task），其余一律忽略。 （trim 後に空でない文字列のラベル（task_id / sub_task）だけを受け付け、それ以外はすべて無視する） */
function normalizePolicyLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 收拢 wire 上的请求级标签；全部缺失时返回 undefined。 （wire 上のリクエスト単位のラベルをまとめる。すべて欠けていれば undefined を返す） */
function normalizePolicyLabels(
  value: Record<string, unknown>,
): ModelPolicyLabels | undefined {
  const taskId = normalizePolicyLabel(value['task_id']);
  const subTask = normalizePolicyLabel(value['sub_task']);
  if (taskId === undefined && subTask === undefined) {
    return undefined;
  }
  return {
    ...(taskId !== undefined ? { taskId } : {}),
    ...(subTask !== undefined ? { subTask } : {}),
  };
}

/**
 * 三态返回：`undefined` = Host 明确不覆盖，`null` = 响应非法，其余 = 归一化后的策略。
 * 非法与不覆盖必须分开——前者要抛错（见文件头「策略失败为什么必须抛」），后者正常回落。
 *
 * 日本語
 * 3 状態の戻り値: `undefined` = ホストが明示的に上書きしない、`null` = 応答が不正、それ以外 = 正規化済みのポリシー。
 * 不正と「上書きしない」は区別しなければならない——前者は例外にし（ファイル冒頭の「ポリシー失敗時はなぜ例外に
 * すべきか」を参照）、後者は通常どおりフォールバックする。
 * 【補足】ファイル冒頭に「策略失败为什么必须抛」という見出しは実在せず、該当するのは冒頭末尾の
 * 「ポリシーが取得できない場合は例外をそのまま投げる」という一文。
 * 【補足】戻り値型 `GetModelPolicyResult | undefined | null` は TS のユニオン型。Java と違い undefined と null は
 * 別の値として区別でき、ここではその違いに意味を持たせている。
 */
function normalizeGetModelPolicyResponse(
  value: unknown,
): GetModelPolicyResult | undefined | null {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    return null;
  }
  const model = value['model'];
  const hasModel = model !== undefined && model !== null && model !== '';
  const parameters = value['parameters'];
  if (parameters !== undefined && !isRecord(parameters)) {
    return null;
  }
  const outerProvider = parameters?.['outerProvider'];
  if (
    outerProvider !== undefined &&
    (typeof outerProvider !== 'string' || outerProvider.length === 0)
  ) {
    return null;
  }
  const modelPolicyParameters = normalizeModelPolicyParameters(parameters);
  const customModelValue = value['custom_model'];
  if (customModelValue !== undefined && customModelValue !== null) {
    // 内联直连凭据没有对应的 Provider 模型；拒绝，避免回落到平台模型消耗平台积分。
    // インラインの直結用認証情報には対応する Provider モデルが無い。拒否して、プラットフォームのモデルに
    // フォールバックしてプラットフォームのクレジットを消費してしまうのを防ぐ。
    throw new Error('get_model_policy custom_model is not supported');
  }
  const labels = normalizePolicyLabels(value);
  if (
    !hasModel &&
    modelPolicyParameters === undefined &&
    labels === undefined
  ) {
    return undefined;
  }
  return {
    ...(hasModel ? { model: stringifyModelPolicyModel(model) } : {}),
    ...(modelPolicyParameters !== undefined
      ? { parameters: modelPolicyParameters }
      : {}),
    ...(labels !== undefined ? { labels } : {}),
  };
}

// 【補足】キャンセル由来のエラーかを判定する。キャンセルはポリシー失敗とは扱わず、エラーログを出さずに再送出する。
function isModelPolicyCancellationError(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  return (
    error instanceof FatalCancellationError ||
    isCancellationError(error, signal)
  );
}

export interface ModelPolicyProviderParams {
  readonly sessionId: string;
  /** 宿主的拉取式策略反向请求；信封与 request_id 关联归宿主。 （ホストへのプル型ポリシー取得の逆方向リクエスト。エンベロープと request_id の対応付けはホストの責務） */
  readonly getModelPolicy: ThreadHostRequests['getModelPolicy'];
  /** `initialize` 声明的 `modelPolicyProvider`；装配时还没定，必须用 getter 读。 （`initialize` で宣言される `modelPolicyProvider`。組み立て時点ではまだ決まっていないので、getter で読む必要がある） */
  readonly isEnabled: () => boolean;
}

export function createModelPolicyCallback(
  params: ModelPolicyProviderParams,
): GetModelPolicyCallback {
  const { sessionId, getModelPolicy, isEnabled } = params;

  // 回调形状绑在 core 的 GetModelPolicyCallback 上，参数类型由它上下文推出
  // （purpose 的 QoderModelPurpose 来自 core 的 model-policy，不在这里
  // 显式 import SDK 协议包）。
  // コールバックの形は core の GetModelPolicyCallback に結び付いており、引数の型はその文脈から推論される
  // （purpose の QoderModelPurpose は core の model-policy 由来で、ここで SDK プロトコルのパッケージを明示的に
  // import する必要はない）。
  // 【補足】これは TS の「文脈的型付け（contextual typing）」: 戻り値型が決まっているので、アロー関数の引数に
  // 型注釈を書かなくても型が付く。
  return async (
    purpose,
    policySessionId,
    turnIndex,
    agentId,
    signal,
    extras,
  ) => {
    // 【補足】SDK が modelPolicyProvider を宣言していなければ問い合わせず、undefined（上書きなし）を返す。
    if (!isEnabled()) {
      return undefined;
    }
    try {
      // 【補足】Promise.race でホストへの問い合わせとタイムアウト（10 秒）を競争させ、先に決着した方を採用する。
      // 問い合わせが先に終われば finally でタイマーを解除する。タイムアウトが先なら reject される。
      // なお、タイムアウトしてもホストへの要求自体はここでは中断しない（渡す signal は呼び出し元のもの）。
      let timer: ReturnType<typeof setTimeout>;
      const rawResponse = await Promise.race([
        getModelPolicy(
          {
            purpose,
            sessionId: policySessionId,
            turnIndex,
            agentId,
            agentType: extras?.agentType,
            resolvedModel: extras?.resolvedModel,
            contextUsage: extras?.contextUsage,
            estimatedInputTokens: extras?.estimatedInputTokens,
            estimatedOutputTokens: extras?.estimatedOutputTokens,
            retry: extras?.retry,
          },
          { signal },
        ).finally(() => clearTimeout(timer)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('get_model_policy timeout')),
            MODEL_POLICY_TIMEOUT_MS,
          );
        }),
      ]);
      const policyResult = normalizeGetModelPolicyResponse(rawResponse);
      if (policyResult !== null) {
        // resolveModel 的原始回包标签，默认级别。与 [business-info] 那条配对读：
        // 本条记宿主**回了什么**，那条记请求**最终带了什么**；两者不一致即说明
        // 中间某一环（querySource 常量覆盖、子代理默认合并）改写了标签。
        // sub_task 只存在于 resolveModel 回包与请求体里；
        // 值截断 64 字符：标签是宿主可控字符串。
        // resolveModel の生の応答に含まれるラベル。デフォルトのログレベル。[business-info] のログと対にして読む:
        // こちらはホストが**何を返したか**、あちらはリクエストが**最終的に何を載せたか**を記録する。両者が一致
        // しなければ、途中のどこか（querySource の定数による上書き、サブエージェントのデフォルトのマージ）が
        // ラベルを書き換えたことを意味する。sub_task は resolveModel の応答とリクエスト本文にしか存在しない。
        // 値は 64 文字に切り詰める: ラベルはホストが自由に決められる文字列だから。
        runLogger.log('[model-policy] resolveModel 回包标签', {
          sessionId,
          purpose,
          // 三态里 undefined＝宿主明确不覆盖：标签按未设置记，不能解引用崩掉。
          // 3 状態のうち undefined = ホストが明示的に上書きしない: ラベルは「未設定」として記録し、参照外しで落ちてはならない。
          sub_task: policyResult?.labels?.subTask?.slice(0, 64) ?? '(未设置)',
          task_id: policyResult?.labels?.taskId?.slice(0, 64) ?? '(未设置)',
        });
        return policyResult;
      }
      throw new Error(
        `get_model_policy returned invalid response for ${purpose}`,
      );
    } catch (error) {
      if (isModelPolicyCancellationError(error, signal)) {
        throw error;
      }
      runLogger.error(
        `[thread-session] get_model_policy failed for ${purpose}`,
        {
          sessionId,
          error,
        },
      );
      // 策略失败不能视作无覆盖，否则宿主直连请求会沿启动模型进入平台计费路径。
      // ポリシーの失敗を「上書きなし」とみなしてはならない。そうすると、ホストの直結リクエストが起動時のモデルの
      // ままプラットフォームの課金経路に入ってしまう。
      throw error;
    }
  };
}
