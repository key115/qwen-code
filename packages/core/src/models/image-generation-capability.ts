/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルが画像生成に対応しているかを判定する小さなヘルパー。
// supportsImageGeneration（テキストと画像の両方を扱うモデル）または imageOnly（画像専用モデル）の
// どちらかが true なら対応とみなす。`=== true` で比較しているので、undefined は非対応扱い。
// 引数の型はインライン（構造的型付け）で、この 2 プロパティを持つ任意のオブジェクトを渡せる
// （Java のように特定クラスの実装を要求しない）。
// 呼び出し元: packages/cli/src/ui/commands/modelCommand.ts、packages/cli/src/ui/components/ModelDialog.tsx、
// packages/cli/src/serve/model-configuration.ts（画像生成モデルの候補絞り込み）。
export function isImageGenerationCapable(model: {
  supportsImageGeneration?: boolean;
  imageOnly?: boolean;
}): boolean {
  return model.supportsImageGeneration === true || model.imageOnly === true;
}
