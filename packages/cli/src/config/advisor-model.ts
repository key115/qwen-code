/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「アドバイザー（advisor）モデル」として指定されたモデルが使えるかを判定する。
// アドバイザーは実行役（executor）のモデルとは別に助言を返すモデルで、音声専用・画像専用などの
// 特殊モデルや、実行役と同じ 'inherit' は選べない。
// 主な呼び出し元:
// - packages/cli/src/config/config.ts の validateCliAdvisorModel()（起動時の CLI 引数検証）
// - packages/cli/src/ui/commands/advisor-command.ts（`/advisor` コマンド）
// - packages/cli/src/ui/components/ModelDialog.tsx、packages/cli/src/ui/opentui/dialog-data.ts（モデル選択 UI）
// モデル指定子の解析そのものは packages/core/src/utils/modelId.ts の resolveModelId() が行う。
import {
  buildModelIdContext,
  resolveModelId,
} from '@qwen-code/qwen-code-core/utils/modelId.js';
import type { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';

// 【補足】モデル指定子を解決するときの文脈。Config から取れない値（起動直後など）の代替値として渡す。
export interface AdvisorModelContext {
  fastModel?: string;
  currentModel?: string;
  currentAuthType?: AuthType;
}

// 【補足】判定対象のモデルが持つ用途制限フラグ。構造的型付け（structural typing）なので、
// Java のように implements を宣言しなくても、これらのプロパティを持つモデル定義オブジェクトをそのまま渡せる。
interface AdvisorModelCandidate {
  fastOnly?: boolean;
  voiceOnly?: boolean;
  visionOnly?: boolean;
  imageOnly?: boolean;
}

// 【補足】modelName（例: 設定済みの fastModel 名）を解決した結果が selector と同じモデル
// （モデル ID と認証種別の両方が一致）を指すかを判定する。
// - `split('\0')[0]` で、永続化された指定子に付く `\0<baseUrl>` のエンドポイント識別子を取り除く。
// - fastModel を undefined にして解決するのは、'fast' という別名を再び fastModel に展開させないため【推測】。
// - 解決に失敗（例外）したら「同じではない」とみなす。
// `ReturnType<typeof resolveModelId>` は関数の戻り値の型を取り出す TypeScript のユーティリティ型。
function resolvesToSameModel(
  modelName: string | undefined,
  selector: ReturnType<typeof resolveModelId> | undefined,
  context: AdvisorModelContext,
): boolean {
  if (!modelName || !selector) return false;
  try {
    const resolved = resolveModelId(modelName.split('\0')[0], {
      ...context,
      fastModel: undefined,
    });
    return (
      resolved?.modelId === selector.modelId &&
      resolved?.authType === selector.authType
    );
  } catch {
    return false;
  }
}

// 【補足】fastOnly（高速モデル専用）のモデルをアドバイザーに許すかを判定する。
// ユーザーが明示的に 'fast' を指定したか、指定したモデルが設定済みの fastModel と同じ場合だけ許す。
export function allowsFastOnlyAdvisorModel(
  modelName: string | undefined,
  selector: ReturnType<typeof resolveModelId> | undefined,
  context: AdvisorModelContext,
): boolean {
  return (
    modelName === 'fast' ||
    resolvesToSameModel(context.fastModel, selector, context)
  );
}

// 【補足】モデルがアドバイザーの候補になれるかを判定する。音声・視覚・画像生成専用のモデルは常に除外し、
// fastOnly のモデルは allowFastOnly が true のときだけ許す。
export function isAdvisorModelEligible(
  model: AdvisorModelCandidate,
  allowFastOnly = false,
): boolean {
  return (
    (allowFastOnly || !model.fastOnly) &&
    !model.voiceOnly &&
    !model.visionOnly &&
    !model.imageOnly
  );
}

// 【補足】指定されたアドバイザーモデルが利用可能かを判定し、エラー表示用に利用可能なモデル ID の一覧も返す。
// 処理の流れ:
// 1. Config から解決文脈を作り、欠けている値を fallbackContext で補う（`??` は null/undefined のときだけ右辺を使う）。
// 2. modelName を `\0` で「モデル指定子」と「レジストリの baseUrl」に分ける。
//    `\0` が無ければ registryBaseUrl は undefined（エンドポイントを問わない）、空なら null（baseUrl 無しの登録）。
// 3. 'inherit'（実行役と同じモデル）は許さないので、例外を投げて selector を undefined にする。
// 4. 設定済みモデルから、候補になれて、かつエンドポイントが一致するものを絞り込む。
// 5. 現在実行中のモデルが設定に登録されていない（実行時に直接指定された）場合も、利用可能として扱う。
export function checkAdvisorModelAvailability(
  config: Config,
  modelName: string,
  fallbackContext: AdvisorModelContext = {},
): { available: boolean; availableModelIds: string[] } {
  const runtimeContext = buildModelIdContext(config);
  const context = {
    ...runtimeContext,
    fastModel: runtimeContext.fastModel ?? fallbackContext.fastModel,
    currentModel: runtimeContext.currentModel ?? fallbackContext.currentModel,
    currentAuthType:
      runtimeContext.currentAuthType ?? fallbackContext.currentAuthType,
  };
  const endpointIndex = modelName.indexOf('\0');
  const modelSelector =
    endpointIndex < 0 ? modelName : modelName.slice(0, endpointIndex);
  const registryBaseUrl =
    endpointIndex < 0 ? undefined : modelName.slice(endpointIndex + 1) || null;
  // 【補足】ここでは例外を制御フローとして使い、'inherit' も解決失敗も同じ「selector なし」に落とす。
  let selector: ReturnType<typeof resolveModelId> | undefined;
  try {
    if (modelSelector.trim() === 'inherit') {
      throw new Error('Advisor cannot inherit the executor model.');
    }
    selector = resolveModelId(modelSelector, context);
  } catch {
    selector = undefined;
  }
  const allowFastOnly = allowsFastOnlyAdvisorModel(
    modelSelector,
    selector,
    context,
  );

  const configuredModels = config.getAllConfiguredModels(
    selector?.authType ? [selector.authType] : undefined,
  );
  const availableModels = configuredModels.filter(
    (model) =>
      isAdvisorModelEligible(model, allowFastOnly) &&
      (registryBaseUrl === undefined ||
        (!model.isRuntimeModel &&
          (model.registryBaseUrl ?? null) === registryBaseUrl)),
  );
  // 【補足】設定ファイルに無いが現在のセッションで使っているモデル（例: 起動時の --model 指定）を拾う。
  // エンドポイント指定がある場合は、レジストリ登録済みのモデルだけを対象にするので拾わない。
  const uncapturedRuntimeModelId =
    registryBaseUrl === undefined &&
    selector !== undefined &&
    selector.modelId === context.currentModel &&
    selector.authType === context.currentAuthType &&
    !configuredModels.some(
      (model) =>
        model.id === selector.modelId && model.authType === selector.authType,
    )
      ? selector.modelId
      : undefined;
  const availableModelIds = new Set(availableModels.map((model) => model.id));
  if (uncapturedRuntimeModelId) {
    availableModelIds.add(uncapturedRuntimeModelId);
  }

  return {
    available:
      selector !== undefined &&
      (uncapturedRuntimeModelId !== undefined ||
        availableModels.some((model) => model.id === selector.modelId)),
    availableModelIds: Array.from(availableModelIds),
  };
}
