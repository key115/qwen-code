/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentParameters } from '@google/genai';

// 【補足】このファイルの役割: @google/genai SDK のリクエストオブジェクト（GenerateContentParameters）を、
// Gemini の REST API にそのまま送れる JSON 形式へ変換する。デバッグ出力やリクエストのエクスポート用。
// 【補足】調査時点では、このリポジトリ内に convertToRestPayload の呼び出し元は見当たらない（公開ユーティリティとして残っている）。

/**
 * Transforms a standard SDK GenerateContentParameters object into the
 * equivalent REST API payload format. This is primarily used for debugging
 * and exporting requests.
 *
 * 日本語
 * SDK 標準の GenerateContentParameters オブジェクトを、等価な REST API ペイロード形式へ変換する。
 * 主にデバッグやリクエストのエクスポートに使う。
 * 【補足】SDK では systemInstruction や tools も config の中に入れるが、REST API ではそれらは
 * リクエストのトップレベルに置き、残りのハイパーパラメータだけを generationConfig に入れる。この構造差を吸収する。
 */
export function convertToRestPayload(
  req: GenerateContentParameters,
): Record<string, unknown> {
  // Extract top-level REST fields from the SDK config object.
  // 'pureGenerationConfig' will capture any remaining hyperparameters (e.g., temperature, topP).
  //
  // 日本語
  // SDK の config オブジェクトから、REST でトップレベルに置くフィールドを取り出す。
  // 'pureGenerationConfig' には残りのハイパーパラメータ（例: temperature, topP）がすべて入る。
  // 【補足】`{ a: b, ...rest } = obj` は分割代入（destructuring）。a を変数 b に取り出し、
  // 取り出さなかった残りのプロパティを rest にまとめる（Java には無い構文）。
  const {
    systemInstruction: sdkSystemInstruction,
    tools: sdkTools,
    toolConfig: sdkToolConfig,
    safetySettings: sdkSafetySettings,
    cachedContent: sdkCachedContent,
    abortSignal: _sdkAbortSignal, // Exclude JS-specific abort controller （JS 固有の中断コントローラーは除外する）
    ...pureGenerationConfig
  } = req.config || {};

  // Normalize systemInstruction to the expected REST Content format.
  // （日本語）systemInstruction を REST で期待される Content 形式（{ parts: [{ text }] }）に正規化する。
  let restSystemInstruction;
  if (typeof sdkSystemInstruction === 'string') {
    restSystemInstruction = {
      parts: [{ text: sdkSystemInstruction }],
    };
  } else if (sdkSystemInstruction !== undefined) {
    restSystemInstruction = sdkSystemInstruction;
  }

  const restPayload: Record<string, unknown> = {
    contents: req.contents,
  };

  // Only include generationConfig if actual hyperparameters exist.
  // （日本語）実際のハイパーパラメータがある場合だけ generationConfig を含める。
  if (Object.keys(pureGenerationConfig).length > 0) {
    restPayload['generationConfig'] = pureGenerationConfig;
  }

  // Assign extracted capabilities to the root level.
  // （日本語）取り出した機能系フィールド（指示・ツール・安全設定・キャッシュ）をルート階層に割り当てる。
  if (restSystemInstruction)
    restPayload['systemInstruction'] = restSystemInstruction;
  if (sdkTools) restPayload['tools'] = sdkTools;
  if (sdkToolConfig) restPayload['toolConfig'] = sdkToolConfig;
  if (sdkSafetySettings) restPayload['safetySettings'] = sdkSafetySettings;
  if (sdkCachedContent) restPayload['cachedContent'] = sdkCachedContent;

  return restPayload;
}
