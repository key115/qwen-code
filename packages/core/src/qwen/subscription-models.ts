/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeSync, constants, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { Storage } from '../config/storage.js';
import { getQwenOAuthConfig } from './oauth-config.js';

// 【補足】このファイルの役割: Qwen Subscription で利用できるモデル一覧（カタログ）の検証スキーマと、
// キャッシュ済みカタログの読み込み、モデル選択のヘルパーを提供する。
// スキーマは zod（実行時に JSON を検証・型付けするライブラリ。Java の Bean Validation に近い）で定義する。
// 主な利用元: ./subscription-session.ts（サーバーから取得したモデル一覧の検証・保存）、
// packages/core/src/models/modelRegistry.ts（readCachedSubscriptionCatalog で起動時にモデル一覧を復元）、
// packages/cli/src/ui/auth/activate-subscription.ts（selectSubscriptionModel でモデル決定）。

// 【補足】モデル ID の検証: 前後空白除去後 1〜256 文字で、カンマ・制御文字・行/段落区切りを含まないこと。
// ../providers/model-discovery.ts の UNSAFE_MODEL_ID_CHARS と同じ方針（UI 表示やカンマ区切り連結の安全性のため）。
const subscriptionModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^,\p{C}\p{Zl}\p{Zp}]+$/u);
export const subscriptionModelIdsSchema = z
  .array(subscriptionModelIdSchema)
  .min(1);

// 【補足】コンテキストウィンドウ（トークン数）は正の安全な整数。入力モダリティは列挙値のみ許可。
const contextWindowSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const inputModalitySchema = z.enum(['text', 'image', 'video', 'audio', 'pdf']);

// 【補足】サーバーの `/models` 応答のスキーマ。data は 1 件以上必須だが、各モデルの
// input_modalities / context_window_tokens は `.optional().catch(undefined)` により、不正値でも
// 全体を失敗させず undefined に落とす（付加情報の不備でモデル一覧全体を失わないため）。
export const subscriptionModelsResponseSchema = z.object({
  data: z
    .array(
      z.object({
        id: subscriptionModelIdSchema,
        input_modalities: z
          .array(inputModalitySchema)
          .min(1)
          .optional()
          .catch(undefined),
        context_window_tokens: contextWindowSchema.optional().catch(undefined),
      }),
    )
    .min(1),
});

// 【補足】ローカルに保存するモデルのメタデータ（モダリティ、コンテキスト長）のスキーマ。
// こちらも付加情報は `.catch(undefined)` で寛容に扱う。
const modelMetadataSchema = z.object({
  id: subscriptionModelIdSchema,
  modalities: z
    .object({
      image: z.boolean().optional(),
      video: z.boolean().optional(),
      audio: z.boolean().optional(),
      pdf: z.boolean().optional(),
    })
    .optional()
    .catch(undefined),
  contextWindowSize: contextWindowSchema.optional().catch(undefined),
});
export const subscriptionModelMetadataSchema = z
  .array(modelMetadataSchema)
  .optional()
  .catch(undefined);
// 【補足】`z.infer<typeof schema>` はスキーマ定義から TypeScript の型を自動生成する（スキーマと型の二重定義を避ける）。
export type SubscriptionModelMetadata = z.infer<typeof modelMetadataSchema>;
export interface SubscriptionModelCatalog {
  models: string[];
  modelMetadata?: SubscriptionModelMetadata[];
}

// 【補足】モデル一覧の取得失敗時と、キャッシュ済み一覧で代用した時のユーザー向けメッセージ。
export const SUBSCRIPTION_MODELS_UNAVAILABLE =
  'Could not load Qwen Subscription models. Your account is still signed in. Please try again.';
export const SUBSCRIPTION_MODELS_CACHED =
  'Provider model list unavailable; using the last successfully loaded models.';

export function subscriptionModelUnavailable(model: string): string {
  return `The selected model, ${model}, is no longer available. Run /model to choose another model.`;
}

// 【補足】選択中のモデルがカタログから消えた場合に投げる専用エラー。
// 呼び出し側は instanceof で判別し、/model での再選択を促せる。
export class SubscriptionModelSelectionError extends Error {
  constructor(model: string) {
    super(subscriptionModelUnavailable(model));
  }
}

// 【補足】使用するモデルを決定する。selected 指定があればカタログに含まれるか検証して返し（無ければ例外）、
// 指定が無ければカタログ先頭のモデルを既定として返す。カタログが空なら例外。
// `models[0]!` の `!` は非 null アサーション（undefined でないことを開発者が保証する。直前の長さチェックで担保）。
export function selectSubscriptionModel(
  models: string[],
  selected?: string,
): string {
  if (selected) {
    if (!models.includes(selected))
      throw new SubscriptionModelSelectionError(selected);
    return selected;
  }
  if (!models.length) throw new Error(SUBSCRIPTION_MODELS_UNAVAILABLE);
  return models[0]!;
}

// 【補足】~/.qwen/subscription_credentials.json（./subscription-session.ts が保存する認証情報ファイル）から
// 前回取得したモデル一覧を同期的に読み込む。起動直後、ネットワーク取得前でもモデル一覧を表示できるようにするため。
// セキュリティ上の工夫:
//   - O_NOFOLLOW でシンボリックリンクを辿らない（リンク差し替えによる別ファイル読み込みを防ぐ。未対応 OS では 0 で無効）
//   - 保存時の baseUrl / clientId が現在の OAuth 設定と一致する場合のみ採用（別環境の認証情報を誤用しない）
// ファイルが無い・壊れている・スキーマ不一致などの場合は例外を握りつぶして空カタログを返す。
// finally で必ずファイルディスクリプタを閉じる（Java の try-with-resources 相当を手動で行っている）。
export function readCachedSubscriptionCatalog(): SubscriptionModelCatalog {
  let fd: number | undefined;
  try {
    fd = openSync(
      path.join(Storage.getGlobalQwenDir(), 'subscription_credentials.json'),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const value = z
      .object({
        baseUrl: z.string(),
        clientId: z.string(),
        tokens: z.object({ access_token: z.string().min(1) }),
        models: subscriptionModelIdsSchema,
        modelMetadata: subscriptionModelMetadataSchema,
      })
      .parse(JSON.parse(readFileSync(fd, 'utf8')));
    const config = getQwenOAuthConfig();
    return value.baseUrl === config.baseUrl &&
      value.clientId === config.clientId
      ? { models: value.models, modelMetadata: value.modelMetadata }
      : { models: [] };
  } catch {
    return { models: [] };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
