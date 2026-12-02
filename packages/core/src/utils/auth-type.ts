/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 認証方式（= 利用する LLM プロバイダー／接続方式）の識別子を列挙する。
// 設定ファイル（settings.json の security.auth.selectedType 等）や CLI の --auth-type に保存される
// 文字列値そのものなので、値を変えると既存ユーザー設定との互換性が壊れる。
// packages/core/src/core/contentGenerator.ts などで、この値に応じて ContentGenerator
// （OpenAI 互換 / Gemini / Vertex AI / Anthropic など）の実装や既定の接続先を切り替える。
// TypeScript の文字列 enum は Java の enum と違いメソッドを持たず、実行時は単なるオブジェクト
// （キー→文字列値）になる。
export enum AuthType {
  USE_OPENAI = 'openai',
  USE_OPENAI_RESPONSES = 'openai-responses',
  QWEN_OAUTH = 'qwen-oauth',
  QWEN_SUBSCRIPTION = 'qwen-subscription',
  USE_GEMINI = 'gemini',
  USE_VERTEX_AI = 'vertex-ai',
  USE_ANTHROPIC = 'anthropic',
}
