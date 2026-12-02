/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Shared enum identity keeps Settings assignable to Core's authentication APIs.
// 列挙型を共有し、Settings の値を Core の認証 API に渡せるようにする。
export enum AuthType {
  QODER_BROWSER = 'qoder-browser',
  QODER_PAT = 'qoder-pat',
  QODER_OAUTH = 'qoder-oauth',
  /** Provider-backed auth types: endpoints and keys come from settings.providers. */
  // プロバイダー経由の認証種別。エンドポイントとキーは settings.providers から取得する。
  USE_OPENAI = 'openai',
  USE_OPENAI_RESPONSES = 'openai-responses',
  USE_ANTHROPIC = 'anthropic',
  USE_GEMINI = 'gemini',
  /** Qwen membership account: provider entry plus subscription credentials. */
  // Qwen メンバーシップのアカウント。プロバイダーのエントリーとサブスクリプションの認証情報を使う。
  QWEN_SUBSCRIPTION = 'qwen-subscription',
}

export enum AuthProviderType {
  DYNAMIC_DISCOVERY = 'dynamic_discovery',
}
