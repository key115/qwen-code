/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Transformation,
  PASTED_TEXT_PLACEHOLDER_REGEX,
} from '../components/shared/text-buffer.js';
import { LRUCache } from 'mnemonist';
import { cpLen, cpSlice } from './textUtils.js';
import { LRU_BUFFER_PERF_CACHE_LIMIT } from '../constants.js';
import { AT_MENTION_HIGHLIGHT_REGEX_SOURCE } from './atMentionUtils.js';
import { MID_INPUT_SLASH_SEPARATORS } from './inlineCommandGhost.js';

// 【補足】このファイルの役割: 入力欄（components/InputPrompt.tsx）に打ち込んだテキストを、
// 色分け表示用のトークン列に分解する。/help などのスラッシュコマンド（'command'）、@ファイル参照
// （'file'）、大きな貼り付けのプレースホルダー（'paste'）、それ以外（'default'）に分ける。
// 入力欄はキー入力のたびに再描画されるので、結果を LRU キャッシュに入れて同じ行の再計算を避ける。

export type HighlightToken = {
  text: string;
  type: 'default' | 'command' | 'file' | 'paste';
};

// Command-name characters, matching the set the command loaders produce —
// namespaced plugin and skill commands use `:` and `.`.
// コマンドの読み込み処理が作る名前に使える文字。
// 名前空間付きのプラグインやスキルのコマンドはコロンとピリオドも使う。
const COMMAND_NAME_CHARS = 'a-zA-Z0-9._:-';
// A mid-line command has to follow whitespace or CJK punctuation. Imported
// rather than restated so highlighting can never disagree with what the inline
// ghost triggers on.
// 行の途中のコマンドは空白または日中韓の句読記号の後に置く。
// 行内補完と強調表示の判定を一致させるため、同じ定数をインポートする。
const COMMAND_SEPARATORS = MID_INPUT_SLASH_SEPARATORS;

// Matches slash commands (e.g., /help), @ references (files or MCP resource URIs),
// and large paste placeholders (e.g., [Pasted Text: 6 lines]).
//
// A slash command is matched either at the start of the line — where the whole
// line is a command invocation — or mid-line after a separator. Mid-line
// matches are only *highlighted* when they resolve against the command
// catalog, so ordinary paths like `ls /usr/bin` stay plain.
//
// The @ pattern uses the same source as the command processor to ensure consistency.
// It matches any character except strict delimiters (ASCII whitespace, comma, etc.).
// This supports URIs like `@file:///example.txt` and filenames with Unicode spaces (like NNBSP).
// /help などのコマンド、ファイルや MCP リソース URI の @ 参照、大きな貼り付けのプレースホルダーに一致する。
// 行頭の / なら行全体をコマンドとし、行の途中では区切りの後を候補にする。
// 途中の候補は実在するコマンドに解決できるときだけ強調するので、ls /usr/bin のような一般のパスは通常表示のまま。
// @ はコマンド処理と同じパターンを使い、ASCII 空白やコンマなどの厳密な区切り以外を許す。
// ファイル URI や、幅の狭い改行禁止空白を含む Unicode ファイル名にも対応する。
const HIGHLIGHT_REGEX = new RegExp(
  `(^/[${COMMAND_NAME_CHARS}]+|(?<=[${COMMAND_SEPARATORS}])/[${COMMAND_NAME_CHARS}]+|(?<!\\\\)@${AT_MENTION_HIGHLIGHT_REGEX_SOURCE}|${PASTED_TEXT_PLACEHOLDER_REGEX.source})`,
  'g',
);

// Trailing punctuation a user would write in prose right after a command
// ("use /plan." / "用 /plan：") but which is not part of the name.
// 「use /plan.」や「用 /plan：」のように、文中でコマンドの直後に付くが、名前には含まれない句読点。
const TRAILING_PUNCTUATION_REGEX = /[.:-]+$/;

// 【補足】LRU（Least Recently Used）キャッシュ: 上限を超えたら最も長く使われていない項目から捨てる。
// キーは「最初の行か・カーソル位置（変換範囲内のときだけ）・コマンドカタログの ID・行テキスト」。
const highlightCache = new LRUCache<string, readonly HighlightToken[]>(
  LRU_BUFFER_PERF_CACHE_LIMIT,
);

// Command catalogs are memoized upstream, so identity is stable per catalog.
// Give each one an id so cached tokens can't leak across catalog changes.
// コマンドカタログは上流でメモ化され同じカタログの参照が安定している。
// カタログ変更後に古いトークンを流用しないよう個別の ID を付ける。
const commandSetIds = new WeakMap<ReadonlySet<string>, number>();
let nextCommandSetId = 0;

// 【補足】WeakMap はキーのオブジェクトが不要になれば自動的に GC される Map（Java の WeakHashMap に近い）。
// カタログ（Set）ごとに連番 ID を振り、キャッシュキーに含める。カタログが無ければ 'NK'。
function commandSetCacheKey(
  knownCommands: ReadonlySet<string> | undefined,
): string {
  if (!knownCommands || knownCommands.size === 0) {
    return 'NK';
  }
  let id = commandSetIds.get(knownCommands);
  if (id === undefined) {
    id = nextCommandSetId++;
    commandSetIds.set(knownCommands, id);
  }
  return `K${id}`;
}

/**
 * Resolves a mid-line `/token` against the command catalog.
 *
 * @returns The matched command name including its leading `/`, or null when
 *   the token is not a command (an ordinary path, say).
 */
// 行内の /token をコマンドカタログで調べ、見つかれば先頭の / を含むコマンド名を、通常のパスなどコマンドでなければ null を返す。
function resolveMidLineCommand(
  fullMatch: string,
  knownCommands: ReadonlySet<string> | undefined,
): string | null {
  if (!knownCommands || knownCommands.size === 0) {
    return null;
  }
  const name = fullMatch.slice(1);
  if (knownCommands.has(name)) {
    return fullMatch;
  }
  // The name pattern is greedy, so prose punctuation gets swallowed. Retry
  // without it before giving up.
  // 名前のパターンは最長一致で文章の句読記号まで取り込むため、該当なしと決める前に句読記号を除いて再試行する。
  const trimmed = name.replace(TRAILING_PUNCTUATION_REGEX, '');
  if (trimmed !== name && trimmed && knownCommands.has(trimmed)) {
    return `/${trimmed}`;
  }
  return null;
}

// 【補足】入力欄の 1 行（論理行）をトークン列に分解する。
// - index: 何行目か（0 = 最初の行）。行頭の /command をコマンド扱いするのは最初の行だけ。
// - transformations: 貼り付けや画像のプレースホルダーなど、表示上は折りたたまれる範囲（text-buffer.ts の Transformation）。
// - cursorCol: カーソル位置。カーソルが変換範囲の中にあると、折りたたみ表示（collapsedText）ではなく
//   元のテキスト（logicalText）を見せて編集できるようにする。
// - knownCommands: 行の途中に出てくる /xxx がコマンドかどうかを判定するためのコマンド名の集合。
// 処理の流れ: 変換範囲を開始位置順に並べ、その間の通常テキストは正規表現で分解し、変換範囲自体は 'file' トークンにする。
export function parseInputForHighlighting(
  text: string,
  index: number,
  transformations: Transformation[] = [],
  cursorCol?: number,
  knownCommands?: ReadonlySet<string>,
): readonly HighlightToken[] {
  let isCursorInsideTransform = false;
  if (cursorCol !== undefined) {
    for (const transform of transformations) {
      if (cursorCol >= transform.logStart && cursorCol <= transform.logEnd) {
        isCursorInsideTransform = true;
        break;
      }
    }
  }

  const cacheKey = `${index === 0 ? 'F' : 'N'}:${isCursorInsideTransform ? cursorCol : 'NC'}:${commandSetCacheKey(knownCommands)}:${text}`;
  const cached = highlightCache.get(cacheKey);
  if (cached !== undefined) return cached;

  // 【補足】'g' フラグ付きの正規表現は lastIndex（前回の検索終了位置）を内部に持つ状態付きオブジェクトなので、
  // 使い回す前に必ず 0 に戻す。戻さないと前回の続きから検索して一致を取りこぼす。
  HIGHLIGHT_REGEX.lastIndex = 0;

  if (!text) {
    return [{ text: '', type: 'default' }];
  }

  const parseUntransformedInput = (text: string): HighlightToken[] => {
    const tokens: HighlightToken[] = [];
    if (!text) return tokens;

    HIGHLIGHT_REGEX.lastIndex = 0;
    let last = 0;
    let match: RegExpExecArray | null;

    while ((match = HIGHLIGHT_REGEX.exec(text)) !== null) {
      const [fullMatch] = match;
      const matchIndex = match.index;

      let matchText = fullMatch;
      if (fullMatch.startsWith('/') && matchIndex > 0) {
        // Mid-line: only a resolvable command earns the accent. Anything else
        // stays part of the surrounding run rather than becoming its own
        // default token, so plain prose tokenizes exactly as it did before.
        // 行の途中で強調色を付けるのは解決できたコマンドだけ。
        // それ以外は周囲のテキストの一部に残し、個別の既定色トークンにしない。
        // これで通常の文章は従来と同じトークン列になる。
        const resolved = resolveMidLineCommand(fullMatch, knownCommands);
        if (resolved === null) {
          continue;
        }
        matchText = resolved;
      }

      if (matchIndex > last) {
        tokens.push({ text: text.slice(last, matchIndex), type: 'default' });
      }

      const type = matchText.startsWith('/')
        ? 'command'
        : matchText.startsWith('@')
          ? 'file'
          : 'paste';
      // A line-leading `/` only invokes a command on the first line; elsewhere
      // it is ordinary text. Mid-line matches already resolved above, so they
      // are commands on any line.
      // 行頭の / がコマンドを起動するのは最初の行に限り、それ以降は通常のテキストになる。
      // 行途中の名前はすでに上で解決済みなので、どの行でもコマンドとなる。
      if (type === 'command' && matchIndex === 0 && index !== 0) {
        tokens.push({ text: matchText, type: 'default' });
      } else {
        tokens.push({ text: matchText, type });
      }

      last = matchIndex + matchText.length;
    }

    if (last < text.length) {
      tokens.push({ text: text.slice(last), type: 'default' });
    }

    return tokens;
  };

  const tokens: HighlightToken[] = [];

  let column = 0;
  const sortedTransformations = (transformations ?? [])
    .slice()
    .sort((a, b) => a.logStart - b.logStart);

  for (const transformation of sortedTransformations) {
    const textBeforeTransformation = cpSlice(
      text,
      column,
      transformation.logStart,
    );
    tokens.push(...parseUntransformedInput(textBeforeTransformation));

    const isCursorInside =
      cursorCol !== undefined &&
      cursorCol >= transformation.logStart &&
      cursorCol <= transformation.logEnd;
    const transformationText = isCursorInside
      ? transformation.logicalText
      : transformation.collapsedText;
    tokens.push({ text: transformationText, type: 'file' });

    column = transformation.logEnd;
  }

  const textAfterFinalTransformation = cpSlice(text, column);
  tokens.push(...parseUntransformedInput(textAfterFinalTransformation));

  highlightCache.set(cacheKey, tokens);

  return tokens;
}

// 【補足】トークン列から、表示する範囲 [sliceStart, sliceEnd)（コードポイント単位）だけを切り出す。
// 長い行を端末幅で折り返したり横スクロールしたりするときに、見えている部分の色分けを得るため。
// 位置は文字列の length（UTF-16 単位）ではなく cpLen/cpSlice（Unicode コードポイント単位）で数え、
// 絵文字などのサロゲートペアを途中で割らないようにしている。同じ種類のトークンが続けば 1 つに結合する。
export function parseSegmentsFromTokens(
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
