/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message, UserMessage } from '../protocol/transcript/message.js';
import {
  isReplayableUserMessage,
  isSyntheticPromptText,
  parseBashInputPromptText,
  parseCommandPromptText,
  parseLocalCommandStdoutText,
} from '../protocol/transcript/message-utils.js';
import { isCommandStyleUserPromptText } from '../utils/commandStyleText.js';

// 【補足】このファイルの役割: セッションのタイトル（一覧表示などに出る短い名前）を作る際の元になる
// 「ユーザーが実際に書いた本文」を、ユーザーメッセージから取り出す。
// - ユーザーメッセージには、システムが挟み込む内部タグ（<system-reminder> 等）や、本文を包む
//   XML 風のタグ（例: <task>...</task>）、スラッシュコマンドや bash 入力の記録などが混じる。
//   これらを除いた「人間のプロンプト本文」だけをタイトル生成に使う。
// - Markdown のコードブロック（``` や ~~~、4 文字インデント）やインラインコード（`...`）の中に
//   書かれたタグはタグとして扱わない（ユーザーが HTML を貼り付けた場合などに誤って消さないため）。
// - 主な呼び出し元: ./sessionTitleService.ts、./sessionTitleUtils.ts。
// - 履歴の表示や、モデルに送る本文には影響しない（タイトル専用の処理）。

// 【補足】ブロックごと丸ごと取り除く、システム内部用のタグ名。

const INTERNAL_TAGS = new Set([
  'system-reminder',
  'hook_context',
  'local-command-caveat',
  'loaded_context',
]);

// 【補足】字句解析（tokenize）で得るトークン。タグ（<x>, </x>, <x/>）、バッククォートの連続、~~~ のいずれか。
// start/end = 本文中の位置、name = タグ名（タグの時のみ）、lineStart/lineEnd = そのトークンがある行の範囲、
// indentedCode = インデントによるコードブロック内か、escaped = バックスラッシュでエスケープされたバッククォートか。
interface Token {
  start: number;
  end: number;
  value: string;
  name?: string;
  closing: boolean;
  selfClosing: boolean;
  lineStart: number;
  lineEnd: number;
  indentedCode: boolean;
  escaped: boolean;
}

// 【補足】対応する開始タグ・終了タグのトークン番号の組（自己終了タグなら open === close）。
interface Block {
  open: number;
  close: number;
}

/** 标题专用规则，不改变历史展示或模型执行正文。 */
// タイトル専用のルール。履歴の表示やモデルが実行する本文は変えない。
// 【補足】処理の流れ:
// 1. 内部タグのブロックを取り除く
// 2. 最上位のタグブロックを走査し、先頭側から「単独行に置かれた包み（wrapper）ブロック」を読み飛ばす
//    （ただしブロックの前に本文があればそこで止める）
// 3. 同様に末尾側からも包みブロックを読み飛ばす
// 4. 残った外側の本文があればそれをタイトル用テキストとする
// 5. 外側に本文が無ければ（全体がタグに包まれていれば）、対になったタグ記号だけを除いた中身を返す
// 例: "<context>…</context>\nバグを直して" → "バグを直して"、"<task>バグを直して</task>" → "バグを直して"
// 非 null アサーション `!`（tokens[i]!）は「undefined ではない」とコンパイラに伝える記法（実行時の検査は無い）。
export function extractSessionTitleText(text: string): string {
  const clean = removeInternalBlocks(text);
  const { tokens, blocks, markup } = scanTitleWrappers(clean);

  let start = 0;
  let end = clean.length;
  for (const block of blocks) {
    const open = tokens[block.open]!;
    const close = tokens[block.close]!;
    if (
      !isStandalone(clean, open, close) ||
      clean.slice(start, open.start).trim()
    )
      break;
    start = close.end;
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    const open = tokens[block.open]!;
    const close = tokens[block.close]!;
    if (
      open.start < start ||
      !isStandalone(clean, open, close) ||
      clean.slice(close.end, end).trim()
    )
      break;
    end = open.start;
  }
  const outside = clean.slice(start, end).trim();
  if (outside) return outside;
  // 没有外围正文时只去掉配对标记；代码区域和不完整标签不在 markup 中。
  // 外側に本文が無い場合は、対になったタグ記号だけを取り除く。コード領域や不完全なタグは markup に含まれない。
  return omitRanges(
    clean,
    tokens.filter((_, index) => markup.has(index)),
  ).trim();
}

// 【補足】1 つのメッセージから、タイトルに使えるユーザー本文を返す。使えなければ null。
// - 再生可能なユーザーメッセージで、かつ人間が入力したもの（origin が human または無し）だけが対象
// - テキストブロックのうち、合成プロンプトやコマンド記録など「プロンプトでないもの」を除外してから結合する
export function getSessionTitleUserText(message: Message): string | null {
  if (
    !isReplayableUserMessage(message) ||
    (message.origin && message.origin.kind !== 'human')
  )
    return null;
  const blocks = getRawUserTextBlocks(message).filter(
    (text) => !isNonPromptText(removeInternalBlocks(text).trim()),
  );
  const text = extractSessionTitleText(blocks.join('\n'));
  return text && !isNonPromptText(text) ? text : null;
}

function getRawUserTextBlocks(message: UserMessage): string[] {
  // 通用展示工具会 trim 每个 block，标题代码区识别必须先保留首行缩进。
  // 汎用の表示用ユーティリティは各ブロックを trim してしまうが、タイトル用のコード領域判定では
  // 先頭行のインデントを残しておく必要がある（4 文字インデントのコードブロック判定に使うため）。
  const content = message.message.content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    block.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
  );
}

// 【補足】タグの入れ子をスタックで追跡し、次の 3 つを返す:
// - tokens: 全トークン
// - blocks: 最上位（スタックが空になった時点）の対応タグ組。extractSessionTitleText が包みとして扱う
// - markup: 正しく対応が取れたタグのトークン番号集合（外側に本文が無い時に取り除く対象）
// コード領域内のトークンは codeEndIndex でまとめて読み飛ばす。
function scanTitleWrappers(text: string) {
  const tokens = tokenize(text);
  const nextTicks = nextBackticks(tokens);
  const stack: number[] = [];
  const blocks: Block[] = [];
  const markup = new Set<number>();

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const codeEnd = codeEndIndex(text, tokens, nextTicks, i);
    if (codeEnd !== undefined) {
      i = codeEnd;
    } else if (token.name) {
      if (token.selfClosing) {
        markup.add(i);
        if (!stack.length) blocks.push({ open: i, close: i });
      } else if (!token.closing) {
        stack.push(i);
      } else {
        const open = stack.pop();
        if (open === undefined || tokens[open]!.name !== token.name) {
          // 交错标签不是包装；保留整个异常区域的原文。
          // 交差したタグ（例: <a><b></a></b>）は包みではない。異常な領域全体を原文のまま残す。
          stack.length = 0;
          continue;
        }
        markup.add(open);
        markup.add(i);
        if (!stack.length) blocks.push({ open, close: i });
      }
    }
  }

  return { tokens, blocks, markup };
}

// 【補足】テキストが「人間のプロンプトではない」ものか判定する: 合成プロンプト、スラッシュコマンド風の入力、
// bash の出力記録、コマンド/bash 入力/ローカルコマンド出力を包んだ記録（実際に解析できるもののみ）。
function isNonPromptText(text: string): boolean {
  const commandEnvelope =
    /^<(?:command-name|command-message|bash-input|local-command-stdout)(?:\s|>)/.test(
      text,
    );
  return (
    isSyntheticPromptText(text) ||
    isCommandStyleUserPromptText(text) ||
    /^<bash-(?:stdout|stderr)(?:\s|>)/.test(text) ||
    (commandEnvelope &&
      (parseCommandPromptText(text) !== null ||
        parseBashInputPromptText(text) !== null ||
        parseLocalCommandStdoutText(text) !== null))
  );
}

// 【補足】INTERNAL_TAGS のブロック（開始タグから終了タグまで、中身ごと）を本文から取り除く。
// 1 周目でタグ名ごとのスタックで開始/終了を対応付け、2 周目でコード領域を避けながら削除範囲を集める。
function removeInternalBlocks(text: string): string {
  const tokens = tokenize(text);
  const nextTicks = nextBackticks(tokens);
  const opens = new Map<string, number[]>();
  const pairs = new Map<number, number>();
  // 内部块按标签配对，块内 Markdown 不参与结束位置判定。
  // 内部ブロックはタグ同士で対応付ける。ブロック内の Markdown は終了位置の判定に関与しない。
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.name || !INTERNAL_TAGS.has(token.name)) continue;
    const stack = opens.get(token.name) ?? [];
    opens.set(token.name, stack);
    if (token.selfClosing) pairs.set(i, i);
    else if (!token.closing) stack.push(i);
    else {
      const open = stack.pop();
      if (open !== undefined) pairs.set(open, i);
    }
  }
  const removed: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const codeEnd = codeEndIndex(text, tokens, nextTicks, i);
    if (codeEnd !== undefined) {
      i = codeEnd;
      continue;
    }
    const close = pairs.get(i);
    if (close !== undefined) {
      removed.push({ start: tokens[i]!.start, end: tokens[close]!.end });
      i = close;
    }
  }
  return omitRanges(text, removed);
}

// 【補足】正規表現で「終了タグ」「開始タグ（属性付き、自己終了含む）」「バッククォートの連続」「~~~ 以上」を
// 順に拾い、各トークンがどの行にあるか（lineStart/lineEnd）を合わせて記録する。
// matchAll は全マッチを反復するイテレータを返す（g フラグ必須）。
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const indentedLines = indentedCodeLines(text);
  const pattern =
    /<\/([A-Za-z][\w:.-]*)\s*>|<([A-Za-z][\w:.-]*)(?=[\s/>])(?:[^<>"'`]|"[^"]*"|'[^']*')*>|`+|~{3,}/g;
  let lineStart = 0;
  let lineEnd = text.indexOf('\n');
  if (lineEnd < 0) lineEnd = text.length;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    while (lineEnd < start) {
      lineStart = lineEnd + 1;
      lineEnd = text.indexOf('\n', lineStart);
      if (lineEnd < 0) lineEnd = text.length;
    }
    const startLine = lineStart;
    const end = start + match[0].length;
    while (lineEnd < end) {
      lineStart = lineEnd + 1;
      lineEnd = text.indexOf('\n', lineStart);
      if (lineEnd < 0) lineEnd = text.length;
    }
    tokens.push({
      start,
      end,
      value: match[0],
      name: match[1] ?? match[2],
      closing: match[0].startsWith('</'),
      selfClosing: match[0].endsWith('/>'),
      lineStart: startLine,
      lineEnd,
      indentedCode: indentedLines.has(startLine),
      escaped: match[0].startsWith('`') && isEscaped(text, start),
    });
  }
  return tokens;
}

// 【補足】Markdown の「インデントによるコードブロック」（4 スペース以上、タブは 4 桁境界まで進める）に
// 属する行の開始位置の集合を返す。空行の直後、または前の行もコードだった場合だけコードとみなす。
function indentedCodeLines(text: string): Set<number> {
  const lines = new Set<number>();
  let offset = 0;
  let previousBlank = true;
  let inCode = false;
  for (const line of text.split('\n')) {
    const blank = !line.trim();
    let indent = 0;
    for (const char of line) {
      if (char === ' ') indent++;
      else if (char === '\t') indent += 4 - (indent % 4);
      else break;
      if (indent >= 4) break;
    }
    if (!blank) inCode = indent >= 4 && (previousBlank || inCode);
    if (inCode) lines.add(offset);
    previousBlank = blank;
    offset += line.length + 1;
  }
  return lines;
}

// 【補足】直前のバックスラッシュが奇数個ならエスケープされている（\` は文字としてのバッククォート）。
function isEscaped(text: string, start: number): boolean {
  let slashes = 0;
  for (let i = start - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

// 【補足】各バッククォートトークンについて、「同じ長さの次のバッククォートトークン」の番号を前計算する
// （インラインコード `...` や ``...`` の閉じ位置を素早く引くため。末尾から走査して作る）。
function nextBackticks(tokens: readonly Token[]): Map<number, number> {
  const next = new Map<number, number>();
  const lengths = new Map<number, number>();
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (!token.value.startsWith('`')) continue;
    const match = lengths.get(token.value.length);
    if (match !== undefined) next.set(i, match);
    lengths.set(token.value.length, i);
  }
  return next;
}

// 【補足】index のトークンがコード領域の開始なら、その領域の終わりのトークン番号を返す（違えば undefined）。
// - インデントコード行内なら自分自身を返す（そのトークンだけ読み飛ばす）
// - 行頭（インデント 3 以下）の ``` / ~~~ ならフェンス付きコードブロック: 同じ記号で同じ長さ以上の
//   単独行の閉じフェンスを探す。見つからなければ末尾までコードとみなす
// - それ以外のバッククォートはインラインコード: 同じ長さの次のバッククォートまで
function codeEndIndex(
  text: string,
  tokens: readonly Token[],
  nextTicks: ReadonlyMap<number, number>,
  index: number,
): number | undefined {
  const token = tokens[index]!;
  if (token.indentedCode) return index;
  if (token.name || token.escaped) return undefined;
  if (
    token.value.length >= 3 &&
    token.start - token.lineStart <= 3 &&
    !text.slice(token.lineStart, token.start).trim() &&
    // 反引号围栏的 info 不能带反引号；同行闭合应按行内代码配对。
    // バッククォートのフェンスの info 文字列（```ts の ts 部分）にはバッククォートを含められない。
    // 同じ行で閉じているならインラインコードとして対応付けるべき。
    (token.value.startsWith('~') ||
      !text.slice(token.end, token.lineEnd).includes('`'))
  ) {
    for (let i = index + 1; i < tokens.length; i++) {
      const end = tokens[i]!;
      if (
        !end.name &&
        end.value[0] === token.value[0] &&
        end.value.length >= token.value.length &&
        end.start - end.lineStart <= 3 &&
        isStandalone(text, end, end)
      )
        return i;
    }
    return tokens.length - 1;
  }
  return token.value.startsWith('`') ? nextTicks.get(index) : undefined;
}

// 【補足】開始トークンの前と終了トークンの後に、同じ行で他の文字が無い（＝ブロックが単独行に置かれている）か。
function isStandalone(text: string, open: Token, close: Token): boolean {
  return (
    !text.slice(open.lineStart, open.start).trim() &&
    !text.slice(close.end, close.lineEnd).trim()
  );
}

// 【補足】指定範囲（位置の昇順が前提）を本文から取り除き、残りを空白 1 つでつなぐ
// （前後の単語がくっつかないように空白を挟む）。
function omitRanges(
  text: string,
  ranges: ReadonlyArray<{ start: number; end: number }>,
): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    parts.push(text.slice(cursor, range.start));
    cursor = range.end;
  }
  parts.push(text.slice(cursor));
  return parts.join(' ');
}
