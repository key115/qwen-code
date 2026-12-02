/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画像入力（ビジョン入力）で扱う MIME タイプの一覧と判定関数を定義する。
// - SUPPORTED_IMAGE_MIME_TYPES: 添付・サムネイル経路で「受け付ける」形式（広い集合）
// - PIPELINE_IMAGE_MIME_TYPES: 実際にモデルの API へ転送してよい形式（狭い集合）
// 主な利用元: packages/core/src/utils/fileUtils.ts（読み取り時の転送可否ゲート）、
// packages/cli/src/ui/hooks/use-llm-stream.ts（isSupportedImageMimeType / 警告文）。packages/core/src/index.ts から再エクスポート。
// packages/vscode-ide-companion/src/utils/imageSupport.ts は import せず、同じ一覧を手動で揃えて保持している。
// ディレクトリ名は request-tokenizer だが、トークン推定ロジック自体はここには無い（下記コメント参照）。
/**
 * Image MIME types accepted for vision input (attachment/thumbnail paths).
 * This is an acceptance list for inputs, not a decode-capability list:
 * token accounting uses the flat DEFAULT_IMAGE_TOKEN_ESTIMATE in
 * compactionInputSlimming.ts — the former request-tokenizer estimator
 * cluster, including ImageTokenizer and its dimension parsing, was removed
 * as orphaned in PR #9676. The file-read path forwards only the narrower
 * PIPELINE_IMAGE_MIME_TYPES subset to model endpoints (see
 * PROVIDER_SAFE_IMAGE_MIME_TYPES in fileUtils.ts and #9291); anything else
 * is omitted from requests with an in-band notice.
 *
 * 日本語
 * ビジョン入力（添付ファイル／サムネイル経路）で受け付ける画像 MIME タイプ。
 * これは「入力として受け付ける」一覧であり、「デコードできる」一覧ではない:
 * トークン計上は compactionInputSlimming.ts の固定値 DEFAULT_IMAGE_TOKEN_ESTIMATE を使う。
 * かつての request-tokenizer 推定器群（ImageTokenizer と画像サイズ解析を含む）は
 * 使われなくなったため PR #9676 で削除された。ファイル読み取り経路はさらに狭い
 * PIPELINE_IMAGE_MIME_TYPES のサブセットだけをモデルのエンドポイントへ転送し
 * （fileUtils.ts の PROVIDER_SAFE_IMAGE_MIME_TYPES と #9291 を参照）、それ以外は
 * リクエストから省き、代わりにその旨の通知（in-band notice）を本文中に入れる。
 * 【補足】`as const` を付けると配列が readonly のタプル型になり、各要素が string ではなく
 * 'image/bmp' のようなリテラル型として扱われる（Java の enum 定数に近い使い方ができる）。
 */
export const SUPPORTED_IMAGE_MIME_TYPES = [
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/jpg', // Alternative MIME type for JPEG （JPEG の別表記の MIME タイプ）
  'image/png',
  'image/tiff',
  'image/webp',
  'image/heic',
] as const;

/**
 * Image MIME types the pipeline forwards to model endpoints end-to-end.
 * Mirrors the read-path omission gate in fileUtils.ts (#9291): anything
 * outside this set is omitted from requests with an in-band notice instead
 * of being forwarded, because provider request-validation 400s on unknown
 * media abort the whole session.
 *
 * 日本語
 * パイプラインがモデルのエンドポイントまで最後まで転送する画像 MIME タイプ。
 * fileUtils.ts にある読み取り経路の省略ゲート（#9291）と対応している: この集合に
 * 含まれない形式は転送せず、リクエストから省いて通知を入れる。理由は、未知のメディア形式に
 * 対してプロバイダー側のリクエスト検証が 400 エラーを返すと、セッション全体が中断してしまうため。
 */
export const PIPELINE_IMAGE_MIME_TYPES = [
  'image/gif',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
] as const;

/**
 * Type for supported image MIME types （サポート対象の画像 MIME タイプの型）
 * 【補足】`(typeof X)[number]` は「配列 X の要素型」を取り出す TypeScript の型演算。
 * SUPPORTED_IMAGE_MIME_TYPES が as const なので、結果は 'image/bmp' | 'image/gif' | ... のユニオン型になる。
 */
export type SupportedImageMimeType =
  (typeof SUPPORTED_IMAGE_MIME_TYPES)[number];

/**
 * Check if a MIME type is supported for vision processing
 *
 * 日本語
 * MIME タイプがビジョン処理でサポートされているかを判定する。
 * 【補足】戻り値型 `mimeType is SupportedImageMimeType` は型ガード（type guard）。
 * true を返した分岐では、呼び出し側で mimeType が SupportedImageMimeType 型に絞り込まれる。
 * @param mimeType The MIME type to check （判定対象の MIME タイプ）
 * @returns True if the MIME type is supported （サポートされていれば true）
 */
export function isSupportedImageMimeType(
  mimeType: string,
): mimeType is SupportedImageMimeType {
  return SUPPORTED_IMAGE_MIME_TYPES.includes(
    mimeType as SupportedImageMimeType,
  );
}

/**
 * Get a human-readable list of image formats the pipeline forwards to the
 * model (the narrower pipeline subset, not the full acceptance list above).
 *
 * 日本語
 * パイプラインがモデルへ転送する画像形式を、人が読める一覧文字列で返す
 * （上の受け付け一覧全体ではなく、より狭いパイプライン用サブセット）。
 * 例: "GIF, JPEG, JPG, PNG, WEBP"
 * @returns Comma-separated string of forwarded formats （転送対象形式のカンマ区切り文字列）
 */
export function getSupportedImageFormatsString(): string {
  return PIPELINE_IMAGE_MIME_TYPES.map((type) =>
    type.replace('image/', '').toUpperCase(),
  ).join(', ');
}

/**
 * Get warning message for unsupported image formats （非対応の画像形式に対する警告メッセージを返す）
 * @returns Warning message string （警告メッセージ文字列）
 */
export function getUnsupportedImageFormatWarning(): string {
  return `Only the following image formats are supported: ${getSupportedImageFormatsString()}. Other formats may not work as expected.`;
}
