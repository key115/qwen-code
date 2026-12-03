/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelInfo } from '@agentclientprotocol/sdk';
import { knownTokenLimit } from '@qwen-code/qwen-code-core';
import { DAEMON_APPROVAL_MODES } from '@qwen-code/sdk/daemon';
import type { ApprovalModeValue } from '../types/approvalModeValueTypes.js';

// 【補足】このファイルの役割:
// - ACP の `session/new`（新規セッション作成）の応答から、モデル一覧・現在のモデル・承認モードの状態を
//   取り出して正規化するパーサー群。
// - 応答の形が ACP のドラフト仕様と旧実装とで異なるため、複数の形を受け付けて同じ形（ModelInfo など）に揃える。
// - 呼び出し元: packages/vscode-ide-companion/src/services/qwenAgentManager.ts、qwenConnectionHandler.ts
//   （セッション作成直後に、モデル選択 UI やトークン上限表示のための情報を得る）。
// - 入力は外部プロセス由来で信頼できないため、引数は unknown で受けて typeof チェックで一つずつ検証している。

type AcpMeta = Record<string, unknown>;

// 【補足】値を _meta オブジェクトとして解釈する。null はそのまま null（「明示的に空」）、
// オブジェクトでなければ undefined（「無し」）。null と undefined を区別するのがこのファイルの特徴。
const asMeta = (value: unknown): AcpMeta | null | undefined => {
  if (value === null) {
    return null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as AcpMeta;
  }
  return undefined;
};

const getContextLimitFromMeta = (
  meta: AcpMeta | null | undefined,
): number | null | undefined => {
  const metaLimit = meta?.['contextLimit'];
  return typeof metaLimit === 'number' || metaLimit === null
    ? metaLimit
    : undefined;
};

// 【補足】モデル情報 1 件を検証・正規化して ModelInfo を返す（不正なら null）。
// 1. name は必須。modelId が無ければ name で代用する
// 2. コンテキスト上限（contextLimit。モデルが一度に扱えるトークン数）を決め、_meta.contextLimit に入れる
// 3. description / _meta は値がある場合だけプロパティを付ける
const normalizeModelInfo = (value: unknown): ModelInfo | null => {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const obj = value as Record<string, unknown>;
  const nameRaw = obj['name'];
  const modelIdRaw = obj['modelId'];
  const descriptionRaw = obj['description'];

  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  const modelId =
    typeof modelIdRaw === 'string' && modelIdRaw.trim().length > 0
      ? modelIdRaw.trim()
      : name;

  if (!modelId || modelId.trim().length === 0 || !name) {
    return null;
  }

  const description =
    typeof descriptionRaw === 'string' || descriptionRaw === null
      ? descriptionRaw
      : undefined;

  const metaFromWire = asMeta(obj['_meta']);

  // Back-compat: older implementations used `contextLimit` at the top-level.
  // 後方互換: 古い実装は `contextLimit` をトップレベルに置いていた。
  // 【補足】knownTokenLimit() は core が持つ既知モデルのトークン上限表から推定する。
  const legacyContextLimit = obj['contextLimit'];
  const legacyLimit =
    typeof legacyContextLimit === 'number' || legacyContextLimit === null
      ? legacyContextLimit
      : undefined;
  const metaLimit = getContextLimitFromMeta(metaFromWire);
  const derivedLimit = knownTokenLimit(modelId || name);

  // Priority: legacy numeric > meta numeric > derived from known model > explicit null > undefined.
  // An explicit `null` from the server means "limit intentionally unknown"; `undefined` means "not provided".
  // 日本語
  // 優先順位: 旧形式の数値 > _meta の数値 > 既知モデルから推定した値 > 明示的な null > undefined。
  // サーバーからの明示的な `null` は「上限は意図的に不明」、`undefined` は「提供されていない」を意味する。
  // 【補足】ネストした三項演算子（a ? b : c ? d : ...）は if-else if の連鎖と同じ意味。
  const contextLimit =
    typeof legacyLimit === 'number'
      ? legacyLimit
      : typeof metaLimit === 'number'
        ? metaLimit
        : typeof derivedLimit === 'number'
          ? derivedLimit
          : legacyLimit === null || metaLimit === null
            ? null
            : undefined;

  // 【補足】決まった contextLimit を _meta にマージする（元の _meta が null / 無しなら新規作成）。
  let mergedMeta: AcpMeta | null | undefined = metaFromWire;
  if (typeof contextLimit !== 'undefined') {
    if (mergedMeta === null) {
      mergedMeta = { contextLimit };
    } else if (typeof mergedMeta === 'undefined') {
      mergedMeta = { contextLimit };
    } else {
      mergedMeta = { ...mergedMeta, contextLimit };
    }
  }

  return {
    modelId,
    name,
    ...(typeof description !== 'undefined' ? { description } : {}),
    ...(typeof mergedMeta !== 'undefined' ? { _meta: mergedMeta } : {}),
  };
};

/**
 * SessionModelState as returned from ACP session/new.
 *
 * 日本語
 * ACP の session/new が返す SessionModelState（利用可能なモデル一覧と現在のモデル ID）。
 */
export interface SessionModelState {
  availableModels: ModelInfo[];
  currentModelId: string;
}

// 【補足】session/new が返す承認モードの状態（現在のモードと選択可能なモード一覧）。
export interface SessionModeState {
  currentModeId?: ApprovalModeValue;
  availableModes?: Array<{
    id: ApprovalModeValue;
    name: string;
    description: string;
  }>;
}

// 【補足】型ガード: SDK が定義する承認モード名のどれかであれば true。未知のモード名は捨てるために使う。
const isApprovalModeValue = (value: unknown): value is ApprovalModeValue =>
  typeof value === 'string' &&
  DAEMON_APPROVAL_MODES.includes(value as ApprovalModeValue);

/**
 * Extract complete model state from ACP `session/new` result.
 *
 * Returns both the list of available models and the current model ID.
 *
 * 日本語
 * ACP の `session/new` の結果から、モデルの状態をまとめて取り出す。
 * 利用可能なモデル一覧と現在のモデル ID の両方を返す。
 * 【補足】currentModelId が無い場合は一覧の先頭を現在のモデルとみなす。取り出せなければ null。
 */
export const extractSessionModelState = (
  result: unknown,
): SessionModelState | null => {
  if (!result || typeof result !== 'object') {
    return null;
  }

  const obj = result as Record<string, unknown>;
  const models = obj['models'];

  // ACP draft: NewSessionResponse.models is a SessionModelState object.
  // ACP ドラフト仕様: NewSessionResponse.models は SessionModelState オブジェクト。
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    const state = models as Record<string, unknown>;
    const availableModels = state['availableModels'];
    const currentModelId = state['currentModelId'];

    if (Array.isArray(availableModels)) {
      // 【補足】`.filter((m): m is ModelInfo => Boolean(m))` は null を除外しつつ、
      // 結果の配列の型を (ModelInfo | null)[] から ModelInfo[] に絞り込む定番の書き方。
      const normalizedModels = availableModels
        .map(normalizeModelInfo)
        .filter((m): m is ModelInfo => Boolean(m));

      const modelId =
        typeof currentModelId === 'string' && currentModelId.length > 0
          ? currentModelId
          : normalizedModels[0]?.modelId || '';

      return {
        availableModels: normalizedModels,
        currentModelId: modelId,
      };
    }
  }

  // Legacy: some implementations returned `models` as a raw array.
  // 旧形式: 一部の実装は `models` を生の配列で返していた。
  if (Array.isArray(models)) {
    const normalizedModels = models
      .map(normalizeModelInfo)
      .filter((m): m is ModelInfo => Boolean(m));

    if (normalizedModels.length > 0) {
      return {
        availableModels: normalizedModels,
        currentModelId: normalizedModels[0].modelId,
      };
    }
  }

  return null;
};

// 【補足】`session/new` の結果の `modes` から承認モードの状態を取り出す。
// 未知のモード ID を持つ項目は除外し、name / description が欠けていれば ID / 空文字で補う。
// 現在のモードも選択肢も得られなければ null。
export const extractSessionModeState = (
  result: unknown,
): SessionModeState | null => {
  if (!result || typeof result !== 'object') {
    return null;
  }

  const obj = result as Record<string, unknown>;
  const modes = obj['modes'];
  if (!modes || typeof modes !== 'object' || Array.isArray(modes)) {
    return null;
  }

  const state = modes as Record<string, unknown>;
  const currentModeRaw = state['currentModeId'];
  const availableModesRaw = state['availableModes'];

  const currentModeId = isApprovalModeValue(currentModeRaw)
    ? currentModeRaw
    : undefined;

  let availableModes:
    | Array<{
        id: ApprovalModeValue;
        name: string;
        description: string;
      }>
    | undefined;
  if (Array.isArray(availableModesRaw)) {
    availableModes = availableModesRaw
      .map((entry) => {
        if (!entry || typeof entry !== 'object') {
          return null;
        }
        const item = entry as Record<string, unknown>;
        const idRaw = item['id'];
        if (!isApprovalModeValue(idRaw)) {
          return null;
        }
        return {
          id: idRaw,
          name: typeof item['name'] === 'string' ? item['name'] : idRaw,
          description:
            typeof item['description'] === 'string' ? item['description'] : '',
        };
      })
      .filter(
        (
          item,
        ): item is {
          id: ApprovalModeValue;
          name: string;
          description: string;
        } => Boolean(item),
      );
  }

  if (!currentModeId && (!availableModes || availableModes.length === 0)) {
    return null;
  }

  return {
    ...(currentModeId ? { currentModeId } : {}),
    ...(availableModes ? { availableModes } : {}),
  };
};

/**
 * Extract model info from ACP `session/new` result.
 *
 * Per Agent Client Protocol draft schema, NewSessionResponse includes `models`.
 * We also accept legacy shapes for compatibility.
 *
 * 日本語
 * ACP の `session/new` の結果から（現在の）モデル情報を 1 件取り出す。
 * Agent Client Protocol のドラフトスキーマでは、NewSessionResponse は `models` を含む。
 * 互換性のため旧形式も受け付ける。
 * 【補足】探す順番:
 * 1. models.availableModels から currentModelId に一致するもの（無ければ先頭）
 * 2. models が配列なら、最初に正規化できたもの
 * 3. 単体の `model` オブジェクト
 * 4. 旧来の `modelInfo`（initialize 時のもの）
 */
export const extractModelInfoFromNewSessionResult = (
  result: unknown,
): ModelInfo | null => {
  if (!result || typeof result !== 'object') {
    return null;
  }

  const obj = result as Record<string, unknown>;

  const models = obj['models'];

  // ACP draft: NewSessionResponse.models is a SessionModelState object.
  // ACP ドラフト仕様: NewSessionResponse.models は SessionModelState オブジェクト。
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    const state = models as Record<string, unknown>;
    const availableModels = state['availableModels'];
    const currentModelId = state['currentModelId'];
    if (Array.isArray(availableModels)) {
      const normalizedModels = availableModels
        .map(normalizeModelInfo)
        .filter((m): m is ModelInfo => Boolean(m));
      if (normalizedModels.length > 0) {
        if (typeof currentModelId === 'string' && currentModelId.length > 0) {
          const selected = normalizedModels.find(
            (m) => m.modelId === currentModelId,
          );
          if (selected) {
            return selected;
          }
        }
        return normalizedModels[0];
      }
    }
  }

  // Legacy: some implementations returned `models` as a raw array.
  // 旧形式: 一部の実装は `models` を生の配列で返していた。
  if (Array.isArray(models)) {
    for (const entry of models) {
      const normalized = normalizeModelInfo(entry);
      if (normalized) {
        return normalized;
      }
    }
  }

  // Some implementations may return a single model object.
  // 実装によってはモデルオブジェクトを 1 つだけ返すこともある。
  const model = normalizeModelInfo(obj['model']);
  if (model) {
    return model;
  }

  // Legacy: modelInfo on initialize; allow as a fallback.
  // 旧形式: initialize の応答にあった modelInfo。フォールバックとして受け付ける。
  const legacy = normalizeModelInfo(obj['modelInfo']);
  if (legacy) {
    return legacy;
  }

  return null;
};
