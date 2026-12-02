/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 本文（content）中に `<think>…</think>` / `<thinking>…</thinking>` の
// タグ形式で埋め込まれた思考テキストを、Gemini 形式の Part 配列（思考パートは `thought: true`）に分離する。
// - TaggedThinkingParser: ストリーミング用。チャンク境界でタグが分断されても正しく扱えるよう、
//   タグの途中かもしれない末尾をバッファに保留する。
// - parseTaggedThinkingText: 非ストリーミング用の一括解析。
// 呼び出し元: core/openaiContentGenerator/converter.ts の convertOpenAITextToParts() など
// （MiniMax など taggedThinkingTags を有効にしたプロバイダーで使われる）。
import type { Part } from '@google/genai';
import { createDebugLogger } from '../../utils/debugLogger.js';

const debugLogger = createDebugLogger('TAGGED_THINKING_PARSER');

// Parser uses a binary mode toggle rather than a tag stack, so
// <think>content</thinking> is valid and cross-matching is intentional.
// MiniMax only uses one tag type per response in practice.
//
// 日本語
// パーサはタグのスタックではなく 2 値のモード切り替えを使うため、<think>content</thinking> も
// 有効であり、開きタグと閉じタグの種類が食い違っても一致させるのは意図的である。
// 実際の MiniMax は 1 つのレスポンスで 1 種類のタグしか使わない。
// 【補足】`as const` は配列を読み取り専用のリテラル型タプルとして扱わせる指定（Java の不変リストに近い）。
const OPEN_TAGS = ['<think>', '<thinking>'] as const;
const CLOSE_TAGS = ['</think>', '</thinking>'] as const;

/** Longest tag length across all open/close variants ('</thinking>' = 11). （開き・閉じタグ全種類の中で最長のタグ長。'</thinking>' = 11） */
const MAX_TAG_LENGTH = Math.max(
  ...OPEN_TAGS.map((t) => t.length),
  ...CLOSE_TAGS.map((t) => t.length),
);

// 【補足】ユニオン型（文字列リテラルの列挙）。Java の enum に近いが、実体は単なる文字列。
// 'text' = 通常本文を読んでいる状態、'thought' = 思考タグの内側を読んでいる状態。
type ParserMode = 'text' | 'thought';

// 【補足】空文字列でなければ、現在のモードに応じて通常パートまたは思考パート（thought: true）を追加する。
function appendPart(parts: Part[], text: string, mode: ParserMode): void {
  if (!text) return;
  parts.push(mode === 'thought' ? { text, thought: true } : { text });
}

/**
 * Check whether the suffix starting at `offset` in the pre-computed
 * lowercase buffer is a prefix of any tag. The caller MUST pass a
 * fully-lowercased buffer to avoid repeated `toLowerCase()` allocations.
 *
 * 日本語
 * 事前に小文字化したバッファの `offset` から末尾までの部分が、いずれかのタグの接頭辞（prefix）に
 * なっているかを調べる。`toLowerCase()` の繰り返しによるメモリ確保を避けるため、呼び出し側は
 * 必ず全体を小文字化したバッファを渡すこと。
 * 【補足】true の場合は「次のチャンクでタグが完成するかもしれない」ので、parse() はそこで
 * 出力を止めて残りをバッファに保留する。例: 末尾が "<thi" なら保留。
 */
function isPrefixOfAnyTag(
  lower: string,
  offset: number,
  tags: readonly string[],
): boolean {
  const remainingLen = lower.length - offset;
  if (remainingLen <= 0) return false;
  // If the remaining text is longer than the longest tag it cannot be a
  // prefix of any tag, so we can bail early without slicing.
  // 残りのテキストが最長タグより長ければ、どのタグの接頭辞にもなり得ないので、
  // slice せずに早期に打ち切れる。
  if (remainingLen > MAX_TAG_LENGTH) return false;
  // Slice is bounded to MAX_TAG_LENGTH (≤ 11 chars) → O(1).
  // slice の長さは MAX_TAG_LENGTH（11 文字以下）に制限されるので O(1)。
  return tags.some((tag) =>
    tag.startsWith(lower.slice(offset, offset + remainingLen)),
  );
}

/**
 * Find a tag that matches the text at `offset` in the pre-computed
 * lowercase buffer. Returns the matched tag string or undefined.
 *
 * 日本語
 * 事前に小文字化したバッファの `offset` 位置にあるテキストと一致するタグを探す。
 * 一致したタグ文字列、または undefined を返す。
 */
function findMatchingTag(
  lower: string,
  offset: number,
  tags: readonly string[],
): string | undefined {
  return tags.find((tag) => lower.startsWith(tag, offset));
}

// 【補足】ストリーミング用のステートフルなパーサ。1 つのレスポンス（ストリーム）ごとに 1 インスタンスを使う。
// mode: 現在タグの内側か外側か。buffer: まだ出力していない（タグの途中かもしれない）テキスト。
export class TaggedThinkingParser {
  private mode: ParserMode = 'text';
  private buffer = '';

  // 【補足】思考タグが開いたまま閉じていないかを返す（ストリーム終了時の判定などに使われる）。
  hasUnclosedThought(): boolean {
    return this.mode === 'thought';
  }

  // 【補足】チャンクを受け取り、確定した部分を Part 配列として返す。
  // final=true（ストリームの最後）の場合は保留せずバッファを全部吐き出す。
  // 処理の流れ:
  //   1. バッファにチャンクを連結し、1 文字ずつ走査する。
  //   2. 現在のモードで探すべきタグ（text なら開きタグ、thought なら閉じタグ）に一致したら、
  //      それまでの segment を現在モードのパートとして出力し、モードを反転してタグを読み飛ばす。
  //   3. 最終チャンクでなく、残りがタグの接頭辞になりうるなら、そこで走査を中断して残りを保留する。
  //   4. それ以外は文字を segment に追加する。
  parse(chunk: string, final = false): Part[] {
    this.buffer += chunk;

    // Pre-compute a lowercase copy once per call to avoid repeated
    // O(N) slice+toLowerCase allocations inside the character loop.
    // 文字ループ内で O(N) の slice + toLowerCase による確保を繰り返さないよう、
    // 呼び出しごとに 1 回だけ小文字化したコピーを作っておく。
    const lower = this.buffer.toLowerCase();

    const parts: Part[] = [];
    let segment = '';
    let index = 0;

    while (index < this.buffer.length) {
      const activeTags = this.mode === 'text' ? OPEN_TAGS : CLOSE_TAGS;
      const matchedTag = findMatchingTag(lower, index, activeTags);

      if (matchedTag) {
        debugLogger.debug(
          `taggedThinking: detected tag "${matchedTag}" at offset ${index}`,
        );
        appendPart(parts, segment, this.mode);
        segment = '';
        this.mode = this.mode === 'text' ? 'thought' : 'text';
        index += matchedTag.length;
        continue;
      }

      if (!final && isPrefixOfAnyTag(lower, index, activeTags)) {
        break;
      }

      segment += this.buffer[index];
      index += 1;
    }

    // 【補足】走査が途中で止まった（＝タグの途中かもしれない末尾を保留する）場合。
    // ここまでの segment を出力し、未処理部分だけをバッファに残す。
    if (index < this.buffer.length) {
      appendPart(parts, segment, this.mode);
      this.buffer = this.buffer.slice(index);
      debugLogger.debug(
        `taggedThinking: emitted ${parts.length} part(s), buffered ${this.buffer.length} char(s)`,
      );
      return parts;
    }

    this.buffer = '';
    // Safety net: log when flushing an unclosed thought buffer
    // to make this silent data-loss scenario observable.
    // 安全策: 閉じられていない思考バッファを吐き出すときはログに残し、
    // 気付かれずにデータが失われるケースを観測できるようにする。
    if (this.mode === 'thought' && segment) {
      debugLogger.warn(
        `taggedThinking: flushing ${segment.length} chars of unclosed thought on stream end`,
      );
    }
    appendPart(parts, segment, this.mode);
    debugLogger.debug(
      `taggedThinking: emitted ${parts.length} part(s), flush complete`,
    );
    return parts;
  }
}

// 【補足】非ストリーミング応答用。新しいパーサで全文を final=true として一度に解析する。
export function parseTaggedThinkingText(text: string): Part[] {
  return new TaggedThinkingParser().parse(text, true);
}
