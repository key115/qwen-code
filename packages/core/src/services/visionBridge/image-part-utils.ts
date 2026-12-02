/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Vision Bridge（テキスト専用モデルのために画像を別の
// 画像対応モデルで文字起こしする仕組み）が使う、Gemini 形式の Part 配列を扱う
// 純粋なユーティリティ関数群。画像 Part の判定・分割・テキストへの置換・サイズ検査・
// テキスト抽出を提供する。主な利用元は同ディレクトリの vision-bridge-service.ts
// （runVisionBridge）と tool-result-vision-bridge.ts（ツール結果中の画像の橋渡し）、
// および packages/cli/src/acp-integration/session/Session.ts（hasImageParts）。
// いずれの関数も入力配列を破壊的に変更しない（新しい配列を返す）。
import type { Part, PartListUnion } from '@google/genai';
import { VISION_BRIDGE_MAX_IMAGE_BASE64_BYTES } from '../../utils/vision-bridge-constants.js';

/**
 * Normalize a {@link PartListUnion} into a flat array of {@link Part} objects.
 *
 * A `PartListUnion` may be a bare string, a single `Part`, or an array mixing
 * strings and `Part`s. Strings are wrapped as `{ text }` parts so callers can
 * treat the result uniformly.
 *
 *
 * 日本語
 * {@link PartListUnion} を {@link Part} オブジェクトのフラットな配列に正規化する。
 *
 * `PartListUnion` は素の文字列、単一の `Part`、または文字列と `Part` が混在した配列の
 * いずれかである。文字列は `{ text }` 形式の Part に包むので、呼び出し側は結果を
 * 一様に扱える。
 * 【補足】TypeScript のユニオン型（A | B | C）は Java のオーバーロードの代わりに
 * 1 つの引数で複数の形を受ける仕組み。typeof / Array.isArray で実行時に形を判別する。
 *
 * @param input The part list union to normalize.（正規化対象の Part リスト）
 * @returns A flat array of `Part` objects (never mutated from the input).（`Part` のフラット配列。入力は変更しない）
 */
export function normalizeParts(input: PartListUnion): Part[] {
  if (typeof input === 'string') {
    return [{ text: input }];
  }
  if (Array.isArray(input)) {
    return input.map((part) =>
      typeof part === 'string' ? { text: part } : part,
    );
  }
  return [input];
}

/**
 * Determine whether a part is an inline image with usable data.
 *
 * Only `inlineData` parts whose MIME type begins with `image/` and that carry
 * non-empty base64 data qualify. This deliberately excludes audio, video, and
 * PDF `inlineData` parts, which also use the same wire shape but are not
 * something an image model can interpret. It also excludes `fileData` image
 * references because the bridge side-query path expects local inline bytes
 * produced by `@` file resolution.
 *
 *
 * 日本語
 * Part が「利用可能なデータを持つインライン画像」かどうかを判定する。
 *
 * MIME タイプが `image/` で始まり、空でない base64 データを持つ `inlineData` の Part
 * だけが該当する。音声・動画・PDF の `inlineData` Part も同じデータ形状を使うが、
 * 画像モデルが解釈できるものではないため意図的に除外している。また `fileData`
 * （URI 参照）形式の画像も除外する。Bridge のサイドクエリ経路は `@` ファイル参照の
 * 解決で生成されたローカルのインラインバイト列を前提としているためである。
 *
 * @param part The part to inspect.（検査する Part）
 * @returns `true` when the part is a usable inline image.（利用可能なインライン画像なら `true`）
 */
export function isImagePart(part: Part): boolean {
  const mimeType = part.inlineData?.mimeType;
  const data = part.inlineData?.data;
  return (
    typeof mimeType === 'string' &&
    mimeType.startsWith('image/') &&
    typeof data === 'string' &&
    data.length > 0
  );
}

/**
 * Report whether a part list contains at least one usable inline image.
 *
 * 日本語
 * Part リストに利用可能なインライン画像が 1 つ以上含まれるかを返す。
 * 【補足】呼び出し側（Session.ts など）は、これが false なら Vision Bridge 自体を起動しない。
 *
 * @param input The part list union to inspect.（検査する Part リスト）
 * @returns `true` when any part is a usable inline image.（いずれかが利用可能な画像なら `true`）
 */
export function hasImageParts(input: PartListUnion): boolean {
  return normalizeParts(input).some(isImagePart);
}

/** Result of splitting a part list into image and non-image parts. （Part リストを画像と非画像に分割した結果。） */
export interface SplitParts {
  /** Inline image parts, in their original order. （インライン画像 Part。元の順序を保持。） */
  imageParts: Part[];
  /** Everything that is not a usable inline image (text, tool data, etc.). （利用可能なインライン画像以外のすべて（テキスト、ツールデータ等）。） */
  nonImageParts: Part[];
}

/**
 * Split a part list into image parts and everything else, preserving order.
 *
 * 日本語
 * Part リストを、順序を保ったまま画像 Part とそれ以外に分割する。
 * 【補足】vision-bridge-service.ts の runVisionBridge() が最初に呼び、画像は Bridge
 * モデルへ、非画像（ユーザーの質問文など）は意図（intent）テキストの抽出に使う。
 *
 * @param input The part list union to split.（分割する Part リスト）
 * @returns The image parts and non-image parts as separate arrays.（画像 Part と非画像 Part の別々の配列）
 */
export function splitImageParts(input: PartListUnion): SplitParts {
  const imageParts: Part[] = [];
  const nonImageParts: Part[] = [];
  for (const part of normalizeParts(input)) {
    if (isImagePart(part)) {
      imageParts.push(part);
    } else {
      nonImageParts.push(part);
    }
  }
  return { imageParts, nonImageParts };
}

/**
 * Replace inline image parts with a single text part, preserving order.
 *
 * The first image's slot becomes `{ text }`; any further image parts are
 * dropped. Non-image parts keep their position. This keeps a transcribed
 * description adjacent to the "Content from <file>:" prefix that preceded the
 * image, so the primary model reads it as that file's content instead of seeing
 * an empty header and re-reading the file with a tool. If there is no image
 * part, the text is appended at the end.
 *
 *
 * 日本語
 * インライン画像 Part を、順序を保ったまま 1 つのテキスト Part に置き換える。
 *
 * 最初の画像の位置が `{ text }` になり、2 つ目以降の画像 Part は削除される。
 * 非画像 Part は位置を保つ。これにより、文字起こし結果が画像の直前にあった
 * "Content from <file>:" という前置きのすぐ後に並ぶ。その結果、主モデルはそれを
 * そのファイルの内容として読み、「中身が空の見出し」を見てツールでファイルを
 * 読み直そうとすることがなくなる。画像 Part が 1 つもなければ、テキストは末尾に追加する。
 * 【補足】例: [text "Content from a.png:", image, text "これは何?"] →
 * [text "Content from a.png:", text <文字起こし>, text "これは何?"]。
 *
 * @param input The original part list (text + inline images).（元の Part リスト（テキスト + インライン画像））
 * @param text The replacement text to drop into the first image's position.（最初の画像の位置に入れる置換テキスト）
 * @returns A new flat array of parts with images collapsed into `text`.（画像を `text` にまとめた新しいフラット配列）
 */
export function replaceImagesWithText(
  input: PartListUnion,
  text: string,
): Part[] {
  const result: Part[] = [];
  let replaced = false;
  for (const part of normalizeParts(input)) {
    if (isImagePart(part)) {
      if (!replaced) {
        result.push({ text });
        replaced = true;
      }
      // FRAGILE: only the FIRST image's slot receives the transcription; every
      // later image part is dropped here. When the original turn carried more
      // than one image, each was preceded by its own "Content from <file>:"
      // header (added by `@` file resolution). The headers for the 2nd+ images
      // stay in the part list with no image and no transcript following them —
      // orphaned. Nothing structural stops the primary model from calling
      // read_file to "recover" those files; the ONLY thing holding it back is
      // the explicit "do not call a tool to read the image file" instruction
      // baked into the interpretation/failure note text. Soften that wording
      // and this silent drop turns into spurious tool calls — keep them in sync.
      //
      // 日本語
      // 壊れやすい点: 文字起こしを受け取るのは「最初の」画像の位置だけで、それ以降の
      // 画像 Part はここで捨てられる。元のターンに複数の画像があった場合、各画像の前には
      // （`@` ファイル参照の解決で付けられた）"Content from <file>:" 見出しがそれぞれある。
      // 2 枚目以降の画像の見出しは、画像も文字起こしも後ろに続かないまま Part リストに
      // 残る ── つまり孤立する。主モデルが read_file を呼んでそれらのファイルを
      // 「取り戻そう」とするのを構造的に防ぐものは何もない。唯一の歯止めは、
      // 解釈結果／失敗通知の文面に埋め込まれた「画像ファイルを読むためにツールを
      // 呼ばないこと」という明示的な指示だけである。その文言を弱めると、この黙った削除が
      // 不要なツール呼び出しに化けるので、両者は必ず同期させること。
      continue; // drop additional images （2 枚目以降の画像は捨てる）
    }
    result.push(part);
  }
  if (!replaced) {
    result.push({ text });
  }
  return result;
}

/**
 * Report whether an image part is safe to send to the bridge model.
 *
 * Guards against empty/corrupt payloads and payloads that exceed the provider
 * size limit. Callers should drop parts that fail so they never attempt a side
 * call that is certain to fail.
 *
 *
 * 日本語
 * 画像 Part を Bridge モデルへ送っても安全かどうかを返す。
 *
 * 空・破損したペイロードや、プロバイダーのサイズ上限を超えるペイロードを弾く。
 * 呼び出し側は不合格の Part を捨て、確実に失敗するサイド呼び出しを行わないこと。
 * 【補足】上限は utils/vision-bridge-constants.ts の VISION_BRIDGE_MAX_IMAGE_BASE64_BYTES
 * （約 9.9MiB、base64 文字列長で計測）。デコード後のバイト数ではない点に注意。
 *
 * @param part The image part to check.（検査する画像 Part）
 * @returns `true` when the part carries non-empty, within-limit image data.（空でなく上限内の画像データなら `true`）
 */
export function isUsableImagePart(part: Part): boolean {
  const data = part.inlineData?.data;
  if (typeof data !== 'string' || data.length === 0) {
    return false;
  }
  return data.length <= VISION_BRIDGE_MAX_IMAGE_BASE64_BYTES;
}

/**
 * Concatenate the text of all non-image parts and trim it.
 *
 * Used both to derive the user's "intent" for the bridge prompt and to decide,
 * on failure, whether there is a real text question worth answering without the
 * image.
 *
 *
 * 日本語
 * 非画像 Part のテキストをすべて連結し、前後の空白を除去する。
 *
 * Bridge 用プロンプトに渡すユーザーの「意図（intent）」の導出と、失敗時に
 * 画像なしでも答える価値のある実際のテキスト質問があるかの判定の両方に使う。
 *
 * @param parts The parts to collect text from.（テキストを集める Part 群）
 * @returns The joined, trimmed text (empty string when there is none).（改行で連結しトリムしたテキスト。無ければ空文字列）
 */
export function collectText(parts: Part[]): string {
  return parts
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .filter((text) => text.length > 0)
    .join('\n')
    .trim();
}
