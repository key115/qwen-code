/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄に巨大なテキストが貼り付けられたとき、エディタに直接入れずに
// 「添付ファイルのカード」（pasted-text の .txt ファイル）に折りたたむ処理。
// 巨大テキストをエディタに入れると描画が重くなり、デーモンの文字数上限も超えうるため。
// 呼び出し元: hooks/useComposerCore.ts の貼り付けハンドラー（shouldFoldPastedText で判定し、
// createPastedTextFile でカードを作る）。
import type { PromptFile } from '../adapters/promptTypes';
import {
  dedupeAttachmentName,
  MAX_FILE_ATTACHMENT_DATA_BYTES,
  sanitizeAttachmentName,
} from './imageIngestion';

/**
 * The stem of a folded paste's attachment name when the paste carries nothing
 * to derive one from. A name is otherwise the card's title, so the sent message
 * and the card show the same string.
 *
 * 日本語
 * 折りたたんだ貼り付けの添付ファイル名を、貼り付け内容から作れないときに使う名前の幹（stem）。
 * それ以外のときは名前はカードのタイトルと同じなので、送信したメッセージとカードに同じ文字列が出る。
 */
const FOLDED_PASTE_NAME_STEM = 'pasted-text';

/**
 * A paste at or above either threshold is folded into an attachment card
 * instead of being inserted into the editor.
 *
 * The line count keeps the rule legible to a user; the character count keeps it
 * honest, because one minified line can carry megabytes. A fragment left inline
 * stays under the daemon's 16,384-character mid-turn insertion limit — that
 * limit bounds one queued message, so a draft assembled from several sub-
 * threshold pastes or from typing can still exceed it.
 *
 * These thresholds are deliberately larger than the terminal UI's
 * `isLargePaste` thresholds (10 lines / 1,000 characters): the terminal folds
 * into a placeholder inside a single-line prompt, while this folds into an
 * attachment card. Neither consumer can import the other's module, so the two
 * are separate policies by intent, not by oversight.
 *
 * 日本語
 * どちらかのしきい値以上の貼り付けは、エディタに挿入せず添付カードに折りたたむ。
 *
 * 行数はユーザーにとって分かりやすい規則にするため、文字数は実態に即させるため（minify された
 * 1 行が数 MB になりうる）にある。インラインに残す断片は、デーモンのターン途中挿入の上限
 * 16,384 文字を下回る。ただしこの上限は 1 件のキュー済みメッセージに対するものなので、しきい値未満の
 * 貼り付けを何度も行ったり手で入力したりして組み立てた下書きは、上限を超えることもありうる。
 *
 * これらのしきい値は、ターミナル UI の `isLargePaste` のしきい値（10 行 / 1,000 文字）より意図的に大きい。
 * ターミナルは 1 行のプロンプト内のプレースホルダーに折りたたむのに対し、こちらは添付カードに
 * 折りたたむためである。どちらも相手のモジュールを import できないので、2 つは見落としではなく
 * 意図的に別のポリシーになっている。
 */
export const PASTE_FOLD_MIN_LINES = 200;
export const PASTE_FOLD_MIN_CHARS = 8_000;

/** How much of the paste the card shows as its title. （貼り付け内容のうち、カードのタイトルとして表示する文字数） */
export const PASTE_TITLE_MAX_CHARS = 24;

/** Input window per title character, so collapsed whitespace still fills it. （タイトル 1 文字あたりに読む入力の幅。空白を詰めてもタイトルが埋まるよう余裕を持たせる） */
const TITLE_SCAN_FACTOR = 4;

/**
 * The characters the attachment-name sanitizer would rewrite or strip, plus the
 * two path separators its leading-path rule would cut at. A folded paste's name
 * is its title, so the title has to already be usable as one.
 *
 * 日本語
 * 添付ファイル名のサニタイザーが書き換えたり取り除いたりする文字と、その「先頭のパスを切り捨てる」
 * 規則が区切りとして使う 2 つのパス区切り文字。折りたたんだ貼り付けの名前はタイトルそのものなので、
 * タイトルの時点でファイル名として使える状態にしておく必要がある。
 * 【補足】\p{Cc} = 制御文字、\p{Cf} = 書式文字（ゼロ幅文字など）、\p{Cs} = 孤立サロゲート。
 */
const TITLE_UNSAFE_RE = /[<>:"|?*\\/]|\p{Cc}|\p{Cf}|\p{Cs}/gu;

// 【補足】UTF-8 でのバイト数（JS の string.length は UTF-16 の単位数で、バイト数とは異なる）。
function pastedTextByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Titles a folded card with the beginning of the paste itself, and doubles as
 * the attachment's name: line breaks and runs of whitespace collapse to single
 * spaces, and characters a file name cannot carry become spaces too, so a paste
 * whose first line is one word still yields a title that reads and a name the
 * sanitizer will not rewrite. Falls back to the stem when there is no content.
 *
 * 日本語
 * 折りたたんだカードのタイトルを貼り付け内容の冒頭から作り、それを添付ファイル名としても使う。
 * 改行や連続する空白は 1 つの空白にまとめ、ファイル名に使えない文字も空白にする。そのため、
 * 1 行目が 1 単語だけの貼り付けでも、読めるタイトルと、サニタイザーに書き換えられない名前が得られる。
 * 内容がなければ（空白のみなら）幹の名前にフォールバックする。
 * 【補足】例: "function foo() {\n  return 1;\n}" → "function foo() { return…"（24 文字で切って … を付ける）。
 */
export function pastedTextTitle(text: string, fallbackName: string): string {
  // The window is capped, so a paste that is one multi-megabyte line is sliced
  // rather than copied whole; the leading scan is a single pass to the first
  // non-whitespace character.
  // 読む範囲（window）には上限があるので、数 MB の 1 行だけの貼り付けでも全体をコピーせず
  // 一部だけを切り出す。先頭の走査は、最初の非空白文字までの 1 回だけ。
  const start = text.search(/\S/);
  if (start === -1) return fallbackName;
  const window = text.slice(
    start,
    start + PASTE_TITLE_MAX_CHARS * TITLE_SCAN_FACTOR,
  );
  const flat = window
    .replace(TITLE_UNSAFE_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (flat.length <= PASTE_TITLE_MAX_CHARS) {
    // The window is capped, so a whitespace gap wider than it can end before
    // the content resumes. Mark that instead of passing a shortened title off
    // as the whole beginning.
    // 読む範囲には上限があるので、範囲より広い空白の隙間があると、内容が再開する前に範囲が終わることがある。
    // その場合は、短くなったタイトルを冒頭全体であるかのように見せず、… を付けて省略を示す。
    return window.length < text.length - start ? `${flat}…` : flat;
  }
  const clipped = flat.slice(0, PASTE_TITLE_MAX_CHARS);
  const safe = /[\uD800-\uDBFF]$/.test(clipped)
    ? clipped.slice(0, -1)
    : clipped;
  // The clip can land on a space, which reads as a gap before the ellipsis and
  // would sit inside the file name this title becomes.
  // 切った位置が空白になることがあり、そのままだと … の前に隙間ができ、このタイトルから作る
  // ファイル名の中にも空白が残ってしまう（そのため trimEnd する）。
  // 【補足】上の safe の計算は、切った末尾がサロゲートペア（絵文字など）の前半だけになった場合に
  // 1 文字落として、壊れた文字を作らないためのもの。
  return `${safe.trimEnd()}…`;
}

// 【補足】行数を数える。split('\n') と違い巨大文字列でも配列を作らないので、メモリを節約できる。
export function countTextLines(text: string): number {
  let lines = 1;
  for (
    let index = text.indexOf('\n');
    index !== -1;
    index = text.indexOf('\n', index + 1)
  ) {
    lines += 1;
  }
  return lines;
}

export function shouldFoldPastedText(text: string): boolean {
  const overThreshold =
    text.length >= PASTE_FOLD_MIN_CHARS ||
    countTextLines(text) >= PASTE_FOLD_MIN_LINES;
  if (!overThreshold) return false;
  // An attachment this large cannot be uploaded, so the paste keeps today's
  // inline behavior rather than becoming a card that can never be sent.
  // ここまで大きい添付はアップロードできないので、決して送信できないカードにするのではなく、
  // 従来どおりインラインに貼り付ける動作のままにする。
  return pastedTextByteLength(text) <= MAX_FILE_ATTACHMENT_DATA_BYTES;
}

/**
 * Builds the card for a folded paste. The name is the card's title with a
 * `.txt` suffix, so the sent message shows what the card showed; the suffix is
 * load-bearing, not cosmetic — the daemon derives a stored attachment's type
 * from its stored name, so a name without it resolves the content as an opaque
 * blob instead of text.
 *
 * 日本語
 * 折りたたんだ貼り付けのカードを作る。名前はカードのタイトルに `.txt` を付けたもので、送信した
 * メッセージにもカードと同じ表示が出る。この拡張子は見た目のためではなく機能上必須である。デーモンは
 * 保存された添付ファイルの種類を保存名から判断するので、拡張子がないと内容をテキストではなく
 * 中身不明のバイナリ（blob）として扱ってしまう。
 * 【補足】taken は既に使われている添付名の集合で、同名があれば dedupeAttachmentName が
 * 番号を付けて重複を避ける。
 */
export function createPastedTextFile(
  text: string,
  taken: ReadonlySet<string>,
): PromptFile {
  const title = pastedTextTitle(text, FOLDED_PASTE_NAME_STEM);
  return {
    name: dedupeAttachmentName(sanitizeAttachmentName(`${title}.txt`), taken),
    media_type: 'text/plain',
    text,
    size: pastedTextByteLength(text),
  };
}
