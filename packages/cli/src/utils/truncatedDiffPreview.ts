/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 保存済みセッション履歴の中で、ファイル編集ツールの差分（diff）表示が
// 省略・切り詰められている場合に、代わりに表示する説明文を作る。
// display はツール結果の表示用データ（fileName、fileDiffLength、fileDiffTruncated などを含み得る）で、
// 型が保証されないため Record<string, unknown> として受け取り、typeof で実行時に型を確認してから使う。
// - fileDiffTruncated が true: 「完全な差分は省略された（元の長さ N 文字）」
// - それ以外: 「プレビューのみで、元/新ファイルの全内容は利用できない」
// 主な呼び出し元: packages/cli/src/ui/utils/export/normalize.ts（セッションのエクスポート時の正規化）。
export function buildTruncatedDiffPreviewText(
  display: Record<string, unknown>,
): string {
  const fileName =
    typeof display['fileName'] === 'string'
      ? display['fileName']
      : 'the edited file';
  const fileDiffLength =
    typeof display['fileDiffLength'] === 'number'
      ? ` Original fileDiff length: ${display['fileDiffLength']} chars.`
      : '';

  if (display['fileDiffTruncated'] === true) {
    return `Full diff omitted from saved session history for ${fileName}.${fileDiffLength}`;
  }

  return `Saved session preview only for ${fileName}; full original and new file contents are unavailable.`;
}
