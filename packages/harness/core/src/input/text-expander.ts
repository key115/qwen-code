/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Text-placeholder expansion and orphan-image filtering utilities.
 *
 * Handles two kinds of TUI paste placeholders:
 *
 * - Text placeholders: `[Pasted text #N: M lines]`
 *   → Eagerly expanded to full text before submission via `expandPastedTextRefs()`.
 *
 * - Image placeholders: `[Image #N]`
 *   → Kept in the prompt string; real base64 data flows through `PastedContent`.
 *   → Orphan cleanup via `filterOrphanedImages()`.
 *
 * 日本語
 * テキストプレースホルダーの展開と、孤立画像（orphan image）の除外を行うユーティリティ。
 *
 * TUI の貼り付けプレースホルダー 2 種類を扱う:
 *
 * - テキスト用: `[Pasted text #N: M lines]`
 *   → 送信前に `expandPastedTextRefs()` で全文に先行展開される。
 *
 * - 画像用: `[Image #N]`
 *   → プロンプト文字列にはそのまま残し、実際の base64 データは `PastedContent` 経由で流れる。
 *   → 孤立したものは `filterOrphanedImages()` で除去する。
 */

// 【補足】このファイルの役割: TUI の入力欄では大きな貼り付けを短いプレースホルダーに置き換えて表示している。
// 送信時にそれを元に戻したり、画像の並び順を取り出したりするための純粋関数（副作用なし）をまとめている。
// 主な呼び出し元: packages/harness/cli/src/ui/session/sessionInput.ts、
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts（parseImagePlaceholderIds）、
// および同ディレクトリの processor.ts。

import type { PastedContent } from './types.js';

// ---------------------------------------------------------------------------
// Regex patterns
// （正規表現パターン）
// ---------------------------------------------------------------------------

/**
 * Matches text paste placeholders inserted by the TUI buffer.
 *
 * Formats:
 *   [Pasted text #1: 6 lines]
 *   [Pasted text #2: 501 chars]
 *
 * The `id` capture group is the numeric identifier.
 *
 * 日本語
 * TUI の入力バッファが挿入したテキスト貼り付けプレースホルダーにマッチする。
 * 形式は上記の 2 通り（行数表示か文字数表示）。キャプチャグループ 1 が数値 ID。
 * 【補足】末尾の `g`（global）フラグ付き正規表現は `lastIndex` という内部状態を持つ。
 * `exec()` をループで使う関数では、前回の呼び出しの状態が残らないよう先に `lastIndex = 0` に戻している。
 */
const TEXT_PLACEHOLDER_REGEX =
  /\[Pasted text #(\d+)(?:: \d+ (?:lines|chars))?\]/g;

/**
 * Matches image paste placeholders inserted by `onImagePaste()`.
 *
 * Format: `[Image #N]`
 *
 * 日本語
 * `onImagePaste()` が挿入した画像貼り付けプレースホルダーにマッチする。形式は `[Image #N]`。
 */
const IMAGE_PLACEHOLDER_REGEX = /\[Image #(\d+)\]/g;

// ---------------------------------------------------------------------------
// expandPastedTextRefs
// （テキストプレースホルダーの展開）
// ---------------------------------------------------------------------------

/**
 * Replace all `[Pasted text #N: M lines]` placeholders with their full text.
 *
 * Image placeholders (`[Image #N]`) are left untouched — they are resolved
 * later in the image pipeline stage of `processUserInput()`.
 *
 *
 * 日本語
 * `[Pasted text #N: M lines]` プレースホルダーをすべて全文に置き換える。
 * 画像プレースホルダー（`[Image #N]`）は触らない。それらは後で `processUserInput()` の
 * 画像パイプライン段階で処理される。
 *
 * @param input The raw input string (possibly containing placeholders).（プレースホルダーを含みうる生の入力文字列）
 * @param pastedContents The full paste registry from the TUI buffer.（TUI バッファが持つ貼り付け内容の全一覧）
 * @returns The input with all text placeholders expanded.（テキストプレースホルダーをすべて展開した入力）
 */
export function expandPastedTextRefs(
  input: string,
  pastedContents: Record<number, PastedContent>,
): string {
  return input.replace(TEXT_PLACEHOLDER_REGEX, (_match, idStr: string) => {
    const id = parseInt(idStr, 10);
    const entry = pastedContents[id];
    // Only expand text entries; image entries stay as [Image #N]
    // テキストのエントリだけを展開する。画像のエントリは [Image #N] のまま残す。
    if (entry && entry.type === 'text') {
      return entry.content;
    }
    // Unknown placeholder → leave as-is (defensive)
    // 対応するエントリがないプレースホルダーはそのまま残す（防御的処理）。
    // 【補足】ユーザーが偶然同じ形式の文字列を手入力した場合でも、文字が消えないようにするため。
    return _match;
  });
}

// ---------------------------------------------------------------------------
// filterOrphanedImages
// （孤立画像の除外）
// ---------------------------------------------------------------------------

/**
 * Remove image `PastedContent` entries whose placeholder no longer appears
 * in the submitted input.
 *
 * An "orphan" arises when the user deleted `[Image #N]` from the buffer
 * before submitting. We detect this by scanning `input` for `[Image #N]`
 * references and keeping only those IDs.
 *
 * Text entries (`type: 'text'`) are always preserved — their content has
 * already been inlined by `expandPastedTextRefs()` and the entry is only
 * kept for reference in the returned map.
 *
 *
 * 日本語
 * プレースホルダーが送信された入力に残っていない画像の `PastedContent` エントリを取り除く。
 *
 * 「孤立（orphan）」は、ユーザーが送信前に入力欄から `[Image #N]` を消したときに発生する。
 * `input` 中の `[Image #N]` 参照を走査し、参照されている ID だけを残すことで検出する。
 *
 * テキストのエントリ（`type: 'text'`）は常に残す。中身は `expandPastedTextRefs()` で
 * すでに本文に埋め込まれており、戻り値のマップには参照用として保持されるだけ。
 *
 * 【補足】これがないと、ユーザーが削除したつもりの画像までモデルに送られてしまう。
 * 元のオブジェクトは変更せず、新しいオブジェクトを返す（イミュータブルな扱い）。
 *
 * @param pastedContents Full paste registry.（貼り付け内容の全一覧）
 * @param input The final input string after text expansion.（テキスト展開後の最終的な入力文字列）
 * @returns A filtered copy with orphaned image entries removed.（孤立画像を除いたコピー）
 */
export function filterOrphanedImages(
  pastedContents: Record<number, PastedContent>,
  input: string,
): Record<number, PastedContent> {
  // Collect all image IDs still referenced in the input
  // 入力内でまだ参照されている画像 ID をすべて集める
  const referencedIds = new Set<number>();
  let match: RegExpExecArray | null;
  // Reset lastIndex before iteration
  // ループ前に lastIndex をリセットする（g フラグ付き正規表現は前回の検索位置を覚えているため）
  IMAGE_PLACEHOLDER_REGEX.lastIndex = 0;
  while ((match = IMAGE_PLACEHOLDER_REGEX.exec(input)) !== null) {
    referencedIds.add(parseInt(match[1], 10));
  }

  const result: Record<number, PastedContent> = {};
  // 【補足】Object.entries() はオブジェクトのキーを常に文字列で返すので、parseInt で数値に戻している。
  for (const [idStr, entry] of Object.entries(pastedContents)) {
    const id = parseInt(idStr, 10);
    if (entry.type === 'text' || referencedIds.has(id)) {
      result[id] = entry;
    }
    // else: orphaned image → drop
    // それ以外（孤立画像）は捨てる
  }
  return result;
}

// ---------------------------------------------------------------------------
// parseImagePlaceholderIds
// （画像プレースホルダー ID の抽出）
// ---------------------------------------------------------------------------

/**
 * Extract all `[Image #N]` IDs from an input string in order of appearance.
 *
 * Used by the image pipeline to determine the sequence in which images
 * should be injected into the API message.
 *
 * 日本語
 * 入力文字列から `[Image #N]` の ID を出現順にすべて取り出す。
 * 画像パイプラインが、API メッセージに画像を差し込む順番を決めるのに使う。
 */
export function parseImagePlaceholderIds(input: string): number[] {
  const ids: number[] = [];
  let match: RegExpExecArray | null;
  IMAGE_PLACEHOLDER_REGEX.lastIndex = 0;
  while ((match = IMAGE_PLACEHOLDER_REGEX.exec(input)) !== null) {
    ids.push(parseInt(match[1], 10));
  }
  return ids;
}

// ---------------------------------------------------------------------------
// restoreImagePlaceholderText
// （画像プレースホルダーをテキストへ戻す）
// ---------------------------------------------------------------------------

/**
 * Replace `[Image #N]` placeholders with plain text for the given IDs.
 *
 * Used when a pasted path turns out not to be a readable image: the paste is
 * dropped from the image registry and its placeholder falls back to the text the
 * user actually pasted, so the turn is submitted instead of rejected.
 *
 * Placeholders whose ID is absent from `replacements` are left untouched.
 *
 *
 * 日本語
 * 指定した ID の `[Image #N]` プレースホルダーを普通のテキストに置き換える。
 *
 * 貼り付けたパスが読み取り可能な画像でなかったときに使う。その貼り付けは画像一覧から外され、
 * プレースホルダーはユーザーが実際に貼り付けたテキストに戻る。こうしてターンを拒否せずに送信できる。
 *
 * `replacements` に ID がないプレースホルダーはそのまま残す。
 *
 * @param input The input string containing image placeholders.（画像プレースホルダーを含む入力文字列）
 * @param replacements Map from paste ID → literal text to insert.（貼り付け ID → 挿入する文字列 のマップ）
 */
export function restoreImagePlaceholderText(
  input: string,
  replacements: ReadonlyMap<number, string>,
): string {
  if (replacements.size === 0) return input;
  return input.replace(IMAGE_PLACEHOLDER_REGEX, (match, idStr: string) => {
    const replacement = replacements.get(parseInt(idStr, 10));
    return replacement ?? match;
  });
}
