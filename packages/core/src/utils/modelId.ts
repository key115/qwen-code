/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント定義やフォークエージェント等で指定される
// 「モデル指定子（selector）」文字列を、実際に使うモデル ID と認証種別（AuthType）に解決する。
// 指定子の例: 省略 / 'inherit'（親と同じ）、'fast'（設定の fastModel）、'qwen3-coder-plus'、
// 'openai:gpt-4o'（認証種別:モデル ID）。
// 主な呼び出し元: packages/core/src/subagents/subagent-manager.ts、subagents/validation.ts、
// agents/forkedAgent.ts、config/config.ts（fastModel の解決）。

import type { Config } from '../config/config.js';
import { AuthType } from './auth-type.js';

// 【補足】解決結果。authType が無い場合は「呼び出し側の現在の認証種別で使う」意味になる。
export interface ResolvedModelId {
  authType?: AuthType;
  modelId: string;
}

// 【補足】解決に必要な実行時情報。テストや Config 非依存の呼び出しのため、全項目を任意にしている。
// getAvailableModels は「指定した認証種別（省略時は全種別）で設定済みのモデル一覧」を返す関数。
export interface ModelIdResolutionContext {
  currentModel?: string;
  currentAuthType?: AuthType;
  fastModel?: string;
  getAvailableModels?: (
    authTypes?: AuthType[],
  ) => readonly ModelIdAvailableModel[];
}

export interface ModelIdAvailableModel {
  id: string;
  authType: AuthType;
}

// 【補足】判別可能なユニオン型（discriminated union）。`kind` の値で分岐すると TypeScript が
// 各分岐でどのプロパティが存在するかを絞り込む。Java の sealed interface + record に近い。
type ModelIdSelector =
  | {
      kind: 'inherit';
    }
  | {
      kind: 'fast';
    }
  | {
      kind: 'model';
      authType?: AuthType;
      modelId: string;
    };

// 【補足】既知の AuthType 文字列の集合。'xxx:yyy' の 'xxx' が認証種別かどうかの判定に使う。
const AUTH_TYPES = new Set<AuthType>(Object.values(AuthType));

// 【補足】ランタイムスナップショット ID 関連のユーティリティを、利便性のためここから再エクスポートしている。
export {
  RUNTIME_SNAPSHOT_PREFIX,
  buildRuntimeSnapshotId,
  stripRuntimeSnapshotPrefix,
} from './runtimeModelPrefix.js';

/**
 * Resolve a model selector to the concrete model ID a caller should use.
 *
 * Supported forms:
 * - omitted / inherit -> use parent conversation model
 * - fast -> use the configured fastModel
 * - modelId -> use current authType when available, otherwise the first
 *   configured authType that contains the model
 * - authType:modelId -> use explicit authType and modelId
 *
 * 日本語
 * モデル指定子を、呼び出し側が使うべき具体的なモデル ID に解決する。
 *
 * 対応する形式:
 * - 省略 / inherit -> 親の会話のモデルを使う
 * - fast -> 設定された fastModel を使う
 * - modelId -> 現在の authType で利用可能ならそれを使い、そうでなければ
 *   そのモデルを含む最初の設定済み authType を使う
 * - authType:modelId -> 明示された authType と modelId を使う
 * 【補足】解決できない場合（inherit なのに currentModel が無い、fast なのに fastModel 未設定）は
 * undefined を返す。'authType:' のようにモデル ID が空なら例外を投げる。
 */
export function resolveModelId(
  model: string | undefined,
  context: ModelIdResolutionContext = {},
): ResolvedModelId | undefined {
  return resolveModelIdSelector(parseModelIdSelector(model), context);
}

/**
 * Build a {@link ModelIdResolutionContext} from a {@link Config}, wiring the
 * standard adapter calls (current model, current auth type, configured fast
 * model, configured models per auth type) used by every runtime caller.
 *
 * 日本語
 * {@link Config} から {@link ModelIdResolutionContext} を組み立てる。実行時の全呼び出し元が使う
 * 標準のアダプター呼び出し（現在のモデル、現在の認証種別、設定済み fastModel、
 * 認証種別ごとの設定済みモデル）をつなぎ込む。
 * 【補足】`config.getModel?.()` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し。
 * テスト用のモック Config が一部メソッドを欠いていても落ちないようにしている。
 */
export function buildModelIdContext(config: Config): ModelIdResolutionContext {
  return {
    currentModel: config.getModel?.(),
    currentAuthType: config.getContentGeneratorConfig?.()?.authType,
    fastModel: config.getFastModel?.(),
    getAvailableModels: (authTypes) =>
      config.getAllConfiguredModels?.(authTypes) ?? [],
  };
}

// 【補足】指定子文字列を構文解析して ModelIdSelector にする（この段階では存在確認はしない）。
function parseModelIdSelector(model: string | undefined): ModelIdSelector {
  const raw = model?.trim();
  // Persisted selectors may carry a `\0<baseUrl>` endpoint disambiguator
  // (written by the model picker for same-id endpoints, #12760). It is
  // routing metadata for the registry, not part of the model id.
  // 永続化された指定子には `\0<baseUrl>` というエンドポイント識別子が付いていることがある
  // （同じ ID の別エンドポイントを区別するためにモデルピッカーが書き込む。#12760）。
  // これはレジストリ用のルーティング情報で、モデル ID の一部ではない。
  const trimmed = raw?.split('\0', 1)[0];
  if (!trimmed || trimmed === 'inherit') {
    return { kind: 'inherit' };
  }
  if (trimmed === 'fast') {
    return { kind: 'fast' };
  }

  const colonIndex = trimmed.indexOf(':');
  if (colonIndex === -1) {
    return { kind: 'model', modelId: trimmed };
  }

  const maybeAuthType = trimmed.slice(0, colonIndex).trim();
  const modelId = trimmed.slice(colonIndex + 1).trim();

  // If the prefix isn't a known AuthType, treat the whole string as a bare
  // model ID. Model IDs can legitimately contain colons (e.g. gpt-4o:online).
  // 接頭辞が既知の AuthType でなければ、文字列全体を素のモデル ID として扱う。
  // モデル ID 自体がコロンを含むことは正当にありうる（例: gpt-4o:online）。
  if (!AUTH_TYPES.has(maybeAuthType as AuthType)) {
    return { kind: 'model', modelId: trimmed };
  }

  if (!modelId) {
    throw new Error(
      'Model selector must include a model ID after the authType',
    );
  }

  return {
    kind: 'model',
    authType: maybeAuthType as AuthType,
    modelId,
  };
}

// 【補足】authType 無しのモデル ID に対して認証種別を決める。優先順位:
//   1. 現在の認証種別にそのモデルが設定されていれば現在の認証種別
//   2. 全設定済みモデルの中で最初に見つかったものの認証種別
//   3. どこにも無ければ現在の認証種別（無ければ undefined）
function resolveAuthTypeForBareModel(
  modelId: string,
  context: ModelIdResolutionContext,
): AuthType | undefined {
  if (context.currentAuthType && context.getAvailableModels) {
    const currentModels = context.getAvailableModels([context.currentAuthType]);
    if (currentModels.some((model) => model.id === modelId)) {
      return context.currentAuthType;
    }
  }

  const configuredModel = context.getAvailableModels
    ? context.getAvailableModels().find((model) => model.id === modelId)
    : undefined;
  return configuredModel?.authType ?? context.currentAuthType;
}

// 【補足】解析済み指定子を実際のモデル ID に解決する。'fast' の場合は fastModel 文字列を再度解析して
// 再帰的に解決する。fastModel が 'fast' 自身を指す場合や、再帰時に fastModel を undefined にすることで
// 無限再帰を防いでいる。
function resolveModelIdSelector(
  selector: ModelIdSelector,
  context: ModelIdResolutionContext,
): ResolvedModelId | undefined {
  if (selector.kind === 'model') {
    const authType =
      selector.authType ??
      resolveAuthTypeForBareModel(selector.modelId, context);
    // 【補足】スプレッド構文で、authType がある時だけプロパティを含める（undefined のキーを作らない）。
    return {
      ...(authType ? { authType } : {}),
      modelId: selector.modelId,
    };
  }

  if (selector.kind === 'inherit') {
    return context.currentModel
      ? {
          ...(context.currentAuthType
            ? { authType: context.currentAuthType }
            : {}),
          modelId: context.currentModel,
        }
      : undefined;
  }

  if (!context.fastModel) {
    return undefined;
  }

  const fastSelector = parseModelIdSelector(context.fastModel);
  if (fastSelector.kind === 'fast') {
    return undefined;
  }

  return resolveModelIdSelector(fastSelector, {
    ...context,
    fastModel: undefined,
  });
}
