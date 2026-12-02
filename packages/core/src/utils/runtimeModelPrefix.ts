/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Single source of truth for the RuntimeModelSnapshot ID prefix.
 *
 * Kept dependency-free (no imports) so it can be consumed from any layer —
 * including `modelsConfig.ts`, which sits in an import cycle with `modelId.ts`
 * via `contentGenerator.ts` and would crash on init if it imported the prefix
 * from there.
 *
 * 日本語
 * RuntimeModelSnapshot の ID 接頭辞についての唯一の定義元（single source of truth）。
 *
 * どの層からでも利用できるよう依存を持たない（import が無い）ようにしている — `modelsConfig.ts` も
 * 含めてである。`modelsConfig.ts` は `contentGenerator.ts` を経由して `modelId.ts` と循環 import の関係に
 * あり、接頭辞をそちらから import すると初期化時にクラッシュしてしまう。
 *
 * 【補足】このファイルの役割: 実行時に登録されたモデル（RuntimeModelSnapshot）を識別する ID
 * `$runtime|<authType>|<modelId>` の組み立てと分解を行う。主な利用元: packages/core/src/models/modelsConfig.ts、
 * packages/core/src/models/model-preferences.ts、packages/core/src/utils/modelId.ts、
 * packages/core/src/services/chatRecordingService.ts。
 */

/** Runtime model snapshot ID prefix; format `$runtime|${authType}|${modelId}`. （実行時モデルのスナップショット ID の接頭辞。形式は `$runtime|${authType}|${modelId}`） */
export const RUNTIME_SNAPSHOT_PREFIX = '$runtime|';

/** Canonical RuntimeModelSnapshot id: `$runtime|{authType}|{modelId}`. （正規の RuntimeModelSnapshot ID: `$runtime|{authType}|{modelId}` を組み立てる） */
export function buildRuntimeSnapshotId(
  authType: string,
  modelId: string,
): string {
  return `${RUNTIME_SNAPSHOT_PREFIX}${authType}|${modelId}`;
}

/**
 * Recover the bare model ID from a (possibly runtime-prefixed) model string.
 * Strips every layer so nested prefixes self-heal; bare IDs pass through.
 *
 * 日本語
 * （実行時の接頭辞が付いているかもしれない）モデル文字列から、素のモデル ID を取り出す。
 * 接頭辞をすべての層について剥がすので、入れ子になった接頭辞も自然に修復される。素の ID はそのまま返す。
 * 【補足】例: '$runtime|openai|$runtime|openai|qwen3' → 'qwen3'。モデル ID 自体に '|' を含んでも、
 * 先頭 2 要素だけを捨てるので残りはそのまま保たれる。
 */
export function stripRuntimeSnapshotPrefix(modelId: string): string {
  let id = modelId;
  while (id.startsWith(RUNTIME_SNAPSHOT_PREFIX)) {
    const stripped = id.split('|').slice(2).join('|');
    if (!stripped) break; // malformed prefix — don't destroy the value （不正な形式の接頭辞 — 値を壊さないようそこで止める）
    id = stripped;
  }
  return id;
}
