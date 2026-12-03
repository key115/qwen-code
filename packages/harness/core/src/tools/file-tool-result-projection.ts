/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isFileEditResult,
  isFileWriteResult,
  type StructuredPatchHunk,
} from './tools.js';

// 【補足】このファイルの役割: Edit / Write ツールの結果（変更前後のファイル全文を含む大きなオブジェクト）を、
// 外部向けにサイズを抑えた「コンパクトな形（diff と追加/削除行数だけ）」へ変換（projection）する。
// - projectFileToolResultForExternalUse: services/transcript/session-writer.ts（会話記録の保存）と
//   engine/headless-projection.ts（ヘッドレス/SDK 向け出力）から呼ばれる。
// - isCompactFileToolResult: CLI 側（cli/src/ui/utils/toolDisplayProjection.ts、cli/src/acp/toolProjection.ts、
//   cli/src/session/artifacts/artifactRegistry.ts）が、変換済みの結果かどうかを判定するのに使う。
// これがないと巨大ファイルの全文がトランスクリプトや SDK 通信にそのまま流れ、容量や転送量が膨らむ。

/**
 * File tool results are retained in full inside the running process so the
 * interactive UI can render exact diffs. External transports and transcripts
 * receive this bounded projection instead of complete file contents.
 *
 * 日本語
 * ファイルツールの結果は、対話 UI が正確な diff を描画できるよう、実行中のプロセス内では全文のまま保持される。
 * 外部への通信路（transport）やトランスクリプトには、ファイル全文の代わりにサイズ上限付きのこの変換結果を渡す。
 * 【補足】上限は diff 文字列の UTF-8 バイト数で 128 KiB。
 */
export const MAX_EXTERNAL_FILE_TOOL_DIFF_BYTES = 128 * 1024;

const DIFF_TRUNCATION_MARKER = '\n... [diff truncated]';

export interface CompactFileEditResult {
  success: true;
  file_path: string;
  diff?: string;
  diff_truncated?: true;
  additions: number;
  deletions: number;
}

export interface CompactFileWriteResult extends CompactFileEditResult {
  bytesWritten: number;
}

// 【補足】ユニオン型（`A | B`）: どちらかの形を取る型。Java なら共通インターフェースで表すところ。
export type CompactFileToolResult =
  | CompactFileEditResult
  | CompactFileWriteResult;

// 【補足】型ガード関数。戻り値型 `value is CompactFileToolResult` により、true を返した分岐では
// TypeScript が value をその型として扱える（Java の instanceof + キャストを 1 回で済ませるイメージ）。
// JSON から復元した値（トランスクリプト読み込み時など）は unknown なので、各フィールドの型を実際に検査する。
export function isCompactFileToolResult(
  value: unknown,
): value is CompactFileToolResult {
  if (value === null || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return (
    result['success'] === true &&
    typeof result['file_path'] === 'string' &&
    typeof result['additions'] === 'number' &&
    typeof result['deletions'] === 'number' &&
    (result['diff'] === undefined || typeof result['diff'] === 'string') &&
    (result['diff_truncated'] === undefined ||
      result['diff_truncated'] === true)
  );
}

/**
 * Removes the full before/after file bodies from successful Edit and Write
 * results while preserving a useful, byte-bounded diff for SDK hosts and
 * resumed transcript display.
 *
 * 日本語
 * 成功した Edit / Write の結果から変更前後のファイル本文を取り除きつつ、SDK のホスト側や
 * 再開（resume）したトランスクリプトの表示に役立つ、バイト数上限付きの diff は残す。
 * 【補足】Edit/Write 以外の値はそのまま返す。`satisfies` は「この値が指定の型に合っているか
 * コンパイル時に検査するが、推論された型自体は変えない」TS 4.9+ の演算子。
 */
export function projectFileToolResultForExternalUse(
  value: unknown,
): unknown {
  if (isFileEditResult(value)) {
    const patch = renderBoundedStructuredPatch(value.structuredPatch);
    return {
      success: true,
      file_path: value.filePath,
      ...(patch.diff ? { diff: patch.diff } : {}),
      ...(patch.truncated ? { diff_truncated: true as const } : {}),
      additions: patch.additions,
      deletions: patch.deletions,
    } satisfies CompactFileEditResult;
  }

  if (isFileWriteResult(value)) {
    const patch = renderBoundedStructuredPatch(value.structuredPatch);
    return {
      success: true,
      file_path: value.filePath,
      bytesWritten: Buffer.byteLength(value.content, 'utf8'),
      ...(patch.diff ? { diff: patch.diff } : {}),
      ...(patch.truncated ? { diff_truncated: true as const } : {}),
      additions: patch.additions,
      deletions: patch.deletions,
    } satisfies CompactFileWriteResult;
  }

  return value;
}

interface RenderedPatch {
  diff: string;
  truncated: boolean;
  additions: number;
  deletions: number;
}

// 【補足】構造化パッチ（hunk の配列）を unified diff 形式の文字列に組み立てる。
// 1. 上限から切り詰めマーカー分のバイト数を差し引いた contentLimit を計算する
// 2. 各 hunk のヘッダー（`@@ -旧開始,旧行数 +新開始,新行数 @@`）と各行を append で追記する
// 3. 上限を超える時点で、収まる分だけ文字単位で切り詰めて truncated = true にし、以降は追記しない
// 4. 追加行（'+'）/削除行（'-'）の数は切り詰め後も最後まで数える（統計は常に正確）
function renderBoundedStructuredPatch(
  hunks: readonly StructuredPatchHunk[],
): RenderedPatch {
  const contentLimit =
    MAX_EXTERNAL_FILE_TOOL_DIFF_BYTES -
    Buffer.byteLength(DIFF_TRUNCATION_MARKER, 'utf8');
  let diff = '';
  let diffBytes = 0;
  let truncated = false;
  let additions = 0;
  let deletions = 0;

  const append = (text: string): void => {
    if (truncated) return;
    const textBytes = Buffer.byteLength(text, 'utf8');
    if (diffBytes + textBytes <= contentLimit) {
      diff += text;
      diffBytes += textBytes;
      return;
    }

    diff += truncateUtf8(text, contentLimit - diffBytes);
    truncated = true;
  };

  for (const hunk of hunks) {
    append(
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n`,
    );
    for (const line of hunk.lines) {
      if (line.startsWith('+')) additions += 1;
      if (line.startsWith('-')) deletions += 1;
      append(`${line}\n`);
    }
  }

  if (truncated) diff += DIFF_TRUNCATION_MARKER;
  return { diff, truncated, additions, deletions };
}

// 【補足】文字列を UTF-8 で maxBytes バイト以内に収まるよう先頭から切り詰める。
// `for...of` は文字列をコードポイント単位で回すので、マルチバイト文字（日本語や絵文字）の途中で
// 切れて文字化けすることがない（単純な slice だとサロゲートペアやバイト境界を壊し得る）。
function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';

  let result = '';
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}
