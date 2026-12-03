/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 会員アカウントで使えるモデルの一覧を扱う。
// - サーバーの `/models` が返したモデル ID 列を、表示順の調整・既定モデルの選択・
//   settings.providers へ書き込むエントリ・内部共通のモデル型 Model への変換に加工する。
// - buildQwenSubscriptionProviderEntry / selectQwenSubscriptionModel は session.ts のサインイン処理で、
//   orderSubscriptionModels / qwenSubscriptionModel は provider.ts のプロバイダー組み立てで使われる。

import {
  DEFAULT_CUSTOM_PROVIDER_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS,
} from '../../provider/custom/builtins.js';
import type { ProviderSettingsEntry } from '../../provider/presets/types.js';
import type { Model } from '../../provider/model/model.js';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_MODEL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
} from './oauth-config.js';

// 【補足】メタデータが確認済みのモデル 1 件分。contextWindow / vision が未指定なら保守的な既定値を使う。
interface SubscriptionModelSpec {
  readonly id: string;
  readonly displayName: string;
  readonly contextWindow?: number;
  readonly vision?: boolean;
}

/**
 * Gateway models with confirmed metadata. Other ids returned by `/models`
 * stay selectable with conservative text-only defaults.
 *
 * 日本語
 * メタデータが確認済みのゲートウェイモデル。`/models` が返すそれ以外の ID も、
 * 保守的なテキスト専用の既定値で選択可能なまま残す。
 */
const KNOWN_MODELS: readonly SubscriptionModelSpec[] = [
  {
    id: 'qwen3.8-max',
    displayName: 'Qwen 3.8 Max',
    contextWindow: 1_000_000,
    vision: true,
  },
  {
    id: 'qwen3.8-flash',
    displayName: 'Qwen 3.8 Flash',
    contextWindow: 1_000_000,
    vision: true,
  },
];

/** Membership models lead the catalog in the order the product presents them. （会員向けモデルを、製品が提示する順序でカタログの先頭に並べる） */
// 【補足】例: models=["foo","qwen3.8-flash","qwen3.8-max"] → ["qwen3.8-max","qwen3.8-flash","foo"]。
// KNOWN_MODELS の順に存在するものを先頭に、残りは元の順序で後ろに続ける。
export function orderSubscriptionModels(
  models: readonly string[],
): readonly string[] {
  const leading = KNOWN_MODELS.map((model) => model.id).filter((id) =>
    models.includes(id),
  );
  const rest = models.filter((id) => !leading.includes(id));
  return [...leading, ...rest];
}

/** Explicit sign-in picks the flagship model, otherwise the first returned. （明示的なサインインではフラッグシップモデルを選び、なければ返された先頭のモデルを選ぶ） */
export function selectQwenSubscriptionModel(
  models: readonly string[],
): string | undefined {
  if (models.length === 0) return undefined;
  return models.includes(QWEN_SUBSCRIPTION_MODEL)
    ? QWEN_SUBSCRIPTION_MODEL
    : models[0];
}

/**
 * One `settings.providers` entry for the membership account. The stored key is
 * a placeholder: requests read the rotating token from the credential file.
 *
 * 日本語
 * 会員アカウント用の `settings.providers` エントリ 1 件を作る。保存するキーはプレースホルダーで、
 * リクエスト時には資格情報ファイルからローテーションされるトークンを読む。
 * 【補足】`...(cond ? { a: 1 } : {})` はスプレッド構文で「条件が真のときだけプロパティを追加する」慣用句。
 * 既知モデルだけ displayName / contextWindow / vision 対応を書き込み、未知モデルは ID のみになる。
 */
export function buildQwenSubscriptionProviderEntry(
  models: readonly string[],
): ProviderSettingsEntry {
  const ordered = orderSubscriptionModels(models);
  return {
    providerId: QWEN_SUBSCRIPTION_PROVIDER_ID,
    value: {
      protocol: 'openai',
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      apiKey: QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
      displayName: 'Qwen Account',
      models: ordered.map((id) => {
        const known = KNOWN_MODELS.find((model) => model.id === id);
        return {
          model: id,
          ...(known?.displayName ? { displayName: known.displayName } : {}),
          ...(known?.contextWindow
            ? { contextWindow: known.contextWindow }
            : {}),
          ...(known?.vision ? { capabilities: { vision: true } } : {}),
        };
      }),
    },
  };
}

// 【補足】モデルキーは "qwen-subscription/<モデルID>" 形式。プロバイダー ID を前置して他プロバイダーと衝突しないようにする。
export function qwenSubscriptionModelKey(modelId: string): string {
  return `${QWEN_SUBSCRIPTION_PROVIDER_ID}/${modelId}`;
}

/** Project one account catalog id into the neutral model contract. （アカウントのカタログ ID 1 件を、プロバイダー非依存の共通モデル型 Model に変換する） */
// 【補足】ツール呼び出しは対応、推論努力度（reasoning effort）は非対応として宣言する。
// 未知モデルのコンテキスト長・出力上限はカスタムプロバイダー共通の既定値を使う。
export function qwenSubscriptionModel(modelId: string): Model {
  const known = KNOWN_MODELS.find((model) => model.id === modelId);
  const contextWindow =
    known?.contextWindow ?? DEFAULT_CUSTOM_PROVIDER_CONTEXT_WINDOW;
  return {
    source: QWEN_SUBSCRIPTION_PROVIDER_ID,
    key: qwenSubscriptionModelKey(modelId),
    displayName: known?.displayName ?? modelId,
    capabilities: {
      tools: true,
      vision: known?.vision ?? false,
      reasoning: { supported: false, supportedEfforts: [] },
      contextWindows: [{ tokens: contextWindow }],
    },
    limits: {
      maxContextTokens: contextWindow,
      maxOutputTokens: DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS,
    },
  };
}
