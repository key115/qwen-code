/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand } from '../commands/types.js';
import { findSlashCommandTokens } from './commandUtils.js';
import { cpLen, cpSlice } from './textUtils.js';

// 【補足】このファイルの役割: 入力欄（InputPrompt）で、スラッシュコマンド（/help 等）と
// @ 参照（@path/to/file や @https://...）を色付け表示するためのトークン分割を行う。
// 呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx（各表示行の描画時）。
// 1. parseInputForHighlighting(): 論理行のテキストを default / command / file のトークン列に分割
// 2. buildSegmentsForVisualSlice(): 折り返し後の表示行（visual line）に当たる範囲だけを切り出す

// 【補足】ハイライト用トークン。type はリテラル型のユニオンで、描画側が色を選ぶのに使う。
export type HighlightToken = {
  text: string;
  type: 'default' | 'command' | 'file';
};

// The @-ref alternatives must stay in sync with parseAllAtCommands in
// hooks/atCommandProcessor.ts, or the input box paints a different span than
// the parser will actually consume. A URL ref (`@https://…`) runs through the
// full RFC 3986 charset — `%`, `?`, `&`, `=` are structural in a presigned
// URL — while a filesystem ref keeps the narrower path charset. The `\\ `
// alternative and the `\` in the class mirror the parser's backslash-escape
// branch, which runs for URL refs too — an escaped span must stay painted
// rather than split the token.
//
// 日本語
// @ 参照の選択肢は hooks/atCommandProcessor.ts の parseAllAtCommands と同期させ続けなければならない。
// さもないと、入力欄で色付けされる範囲と、パーサーが実際に読み取る範囲が食い違う。
// URL 参照（`@https://…`）は RFC 3986 の全文字集合を通す（署名付き URL では `%` `?` `&` `=` が
// 構造上の意味を持つため）一方、ファイルシステム参照はより狭いパス用の文字集合のままにする。
// `\\ ` の選択肢と文字クラス中の `\` は、パーサーのバックスラッシュエスケープ分岐（URL 参照でも
// 実行される）を写したもので、エスケープされた範囲はトークンを分割せず色付けされたままにする必要がある。
// 【補足】キャプチャグループの意味:
// (1) 行頭のスラッシュコマンド (2) 空白直後のスラッシュコマンド（後読み `(?<=\s)`）
// (3) @URL 参照 (4) @ファイル参照。`g` フラグ付きなので exec() を繰り返すと lastIndex から順に検索する。
const HIGHLIGHT_REGEX =
  /(^\/[a-zA-Z][a-zA-Z0-9:_-]*)|((?<=\s)\/[a-zA-Z][a-zA-Z0-9:_-]*)|(@[hH][tT][tT][pP][sS]?:\/\/(?:\\ |[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%\\])+)|(@(?:\\ |[a-zA-Z0-9_.:/-])+)/g;

// Mirrors the parser's trailing-punctuation trim: '.'/','/';'/':'/'!'/'?' at
// the very end of a URL are prose, not part of the ref.
//
// 日本語
// パーサーの末尾句読点の除去を写したもの: URL の最末尾にある '.' ',' ';' ':' '!' '?' は
// 文章の一部であって参照の一部ではない。
const TRAILING_URL_PUNCTUATION = /[.,;:!?]+$/;

// 【補足】1 論理行のテキストをハイライト用トークン列に分割する。
// - text: 論理行（改行で区切られた 1 行）の文字列
// - index: 論理行の番号（0 が先頭行。slashCommands が無い場合、行頭スラッシュコマンドは先頭行でのみ有効）
// - slashCommands: 登録済みコマンド一覧。渡された場合は実在する（valid な）コマンドだけを command にする
// 戻り値は readonly 配列（呼び出し側での変更を型で禁止）。
export function parseInputForHighlighting(
  text: string,
  index: number,
  slashCommands?: readonly SlashCommand[],
): readonly HighlightToken[] {
  if (!text) {
    return [{ text: '', type: 'default' }];
  }

  const tokens: HighlightToken[] = [];
  const validSlashTokenStarts = new Set(
    slashCommands
      ? findSlashCommandTokens(text, slashCommands)
          .filter((token) => token.valid)
          .map((token) => token.start)
      : undefined,
  );
  let lastIndex = 0;
  let match;

  // 【補足】HIGHLIGHT_REGEX はモジュール共有の g 付き正規表現で lastIndex を状態として持つため、
  // 前回の呼び出しの途中状態が残らないよう毎回 0 に戻してから走査する。
  HIGHLIGHT_REGEX.lastIndex = 0;
  while ((match = HIGHLIGHT_REGEX.exec(text)) !== null) {
    let [fullMatch] = match;
    const matchIndex = match.index;

    if (match[3] !== undefined) {
      // URL ref: trailing sentence punctuation is prose (parser trims it the
      // same way), so paint it default rather than file-colored.
      // URL 参照: 末尾の文の句読点は文章の一部（パーサーも同様に除去する）なので、
      // ファイル色ではなく既定色で表示する。
      const trimmed = fullMatch.replace(TRAILING_URL_PUNCTUATION, '');
      if (trimmed.length > 1) {
        fullMatch = trimmed;
        // Rewind so the trimmed tail is re-scanned as default text.
        // 除去した末尾部分が既定テキストとして再走査されるよう、検索位置を巻き戻す。
        HIGHLIGHT_REGEX.lastIndex = matchIndex + trimmed.length;
      }
    }

    // Add the text before the match as a default token
    // マッチより前のテキストを既定（default）トークンとして追加する
    if (matchIndex > lastIndex) {
      tokens.push({
        text: text.slice(lastIndex, matchIndex),
        type: 'default',
      });
    }

    // Add the matched token
    // マッチしたトークンを追加する
    let type: HighlightToken['type'];
    if (match[1] !== undefined || match[2] !== undefined) {
      if (slashCommands) {
        type = validSlashTokenStarts.has(matchIndex) ? 'command' : 'default';
      } else if (match[1] !== undefined) {
        // Group 1: line-start slash command — only highlight on logical line 0
        // グループ 1: 行頭のスラッシュコマンド — 論理行 0（先頭行）の場合のみハイライトする
        type = index === 0 ? 'command' : 'default';
      } else {
        // Backwards-compatible fallback when no command metadata is provided.
        // コマンドのメタデータが渡されない場合の、後方互換のためのフォールバック。
        type = 'command';
      }
    } else {
      // Group 3: @file pattern
      // グループ 3: @file パターン
      // 【注意: 実装との差異】現在の HIGHLIGHT_REGEX ではグループ 3 は @URL、@ファイルはグループ 4。
      // 実際にはその両方がこの else 分岐に来て、どちらも 'file' 色になる（コメントは URL グループ追加前の名残と思われる）。
      type = 'file';
    }
    tokens.push({ text: fullMatch, type });

    lastIndex = matchIndex + fullMatch.length;
  }

  // Add any remaining text after the last match
  // 最後のマッチより後に残ったテキストを追加する
  if (lastIndex < text.length) {
    tokens.push({
      text: text.slice(lastIndex),
      type: 'default',
    });
  }

  return tokens;
}

// 【補足】論理行のトークン列から、表示行（折り返し後の 1 行）に当たる [sliceStart, sliceEnd) の
// 範囲だけを切り出したセグメント列を返す。位置はコードポイント単位（cpLen/cpSlice）で数えるので、
// 絵文字などサロゲートペアの文字も 1 文字として扱われる（JS の string.length は UTF-16 単位なので異なる）。
// 同じ type が連続する場合は 1 つのセグメントに結合する。
export function buildSegmentsForVisualSlice(
  tokens: readonly HighlightToken[],
  sliceStart: number,
  sliceEnd: number,
): readonly HighlightToken[] {
  if (sliceStart >= sliceEnd) return [];

  const segments: HighlightToken[] = [];
  let tokenCpStart = 0;

  for (const token of tokens) {
    const tokenLen = cpLen(token.text);
    const tokenStart = tokenCpStart;
    const tokenEnd = tokenStart + tokenLen;

    const overlapStart = Math.max(tokenStart, sliceStart);
    const overlapEnd = Math.min(tokenEnd, sliceEnd);
    if (overlapStart < overlapEnd) {
      const sliceStartInToken = overlapStart - tokenStart;
      const sliceEndInToken = overlapEnd - tokenStart;
      const rawSlice = cpSlice(token.text, sliceStartInToken, sliceEndInToken);

      const last = segments[segments.length - 1];
      if (last && last.type === token.type) {
        last.text += rawSlice;
      } else {
        segments.push({ type: token.type, text: rawSlice });
      }
    }

    tokenCpStart += tokenLen;
  }

  return segments;
}
