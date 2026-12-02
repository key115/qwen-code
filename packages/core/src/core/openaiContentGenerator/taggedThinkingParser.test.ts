/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./taggedThinkingParser.ts のテスト。
// 一部のモデル（例: Qwen3 / DeepSeek-R1 系をセルフホストした場合）は、思考（reasoning）を専用フィールドではなく
// 本文中の <think>…</think> / <thinking>…</thinking> タグで返す。TaggedThinkingParser はストリーミングの
// テキストチャンクを受け取り、タグ内を thought: true の part、タグ外を通常 text の part に分ける。
// parse(text, final) の第 2 引数 final は「ストリームの最後のチャンクか」で、true のとき保留中のバッファを吐き出す。
// 本番での利用元: converter.ts（requestContext.taggedThinkingParser.parse() と、非ストリーミング時の
// parseTaggedThinkingText()）。有効化は responseParsingOptions.ts の taggedThinkingTags 設定による。
import { describe, it, expect } from 'vitest';
import {
  TaggedThinkingParser,
  parseTaggedThinkingText,
} from './taggedThinkingParser.js';

describe('TaggedThinkingParser', () => {
  // ── Basic parsing ─────────────────────────────────────
  // ── 基本的な解析 ──（タグなし、<think>、<thinking>、両者の混在）

  it('should leave plain text unchanged', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('hello world', true)).toEqual([
      { text: 'hello world' },
    ]);
  });

  it('should parse <think> content as thought part', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('<think>reasoning</think>answer', true)).toEqual([
      { text: 'reasoning', thought: true },
      { text: 'answer' },
    ]);
  });

  it('should parse <thinking> content as thought part', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('<thinking>r</thinking>a', true)).toEqual([
      { text: 'r', thought: true },
      { text: 'a' },
    ]);
  });

  it('should handle mixed usage of <think> and <thinking>', () => {
    const parser = new TaggedThinkingParser();
    expect(
      parser.parse('<think>a</think>b<thinking>c</thinking>d', true),
    ).toEqual([
      { text: 'a', thought: true },
      { text: 'b' },
      { text: 'c', thought: true },
      { text: 'd' },
    ]);
  });

  // ── Case insensitivity ────────────────────────────────
  // ── 大文字小文字を区別しない ──

  it('should handle uppercase <THINK> tags', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('<THINK>a</THINK>b', true)).toEqual([
      { text: 'a', thought: true },
      { text: 'b' },
    ]);
  });

  it('should handle uppercase <THINKING> tags', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('<THINKING>a</THINKING>b', true)).toEqual([
      { text: 'a', thought: true },
      { text: 'b' },
    ]);
  });

  it('should handle mixed-case tags', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('<Think>a</Think>b', true)).toEqual([
      { text: 'a', thought: true },
      { text: 'b' },
    ]);
  });

  // ── Empty tag content ─────────────────────────────────
  // ── 中身が空のタグ ──

  it('should handle empty <think></think> tags', () => {
    const parser = new TaggedThinkingParser();
    // Empty thought should not produce a part (appendPart skips empty text)
    // 空の思考は part を生成しない（appendPart は空テキストをスキップする）
    expect(parser.parse('before<think></think>after', true)).toEqual([
      { text: 'before' },
      { text: 'after' },
    ]);
  });

  it('should handle empty <thinking></thinking> tags', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('a<thinking></thinking>b', true)).toEqual([
      { text: 'a' },
      { text: 'b' },
    ]);
  });

  // ── Close tags in text mode (no preceding open tag) ───
  // ── テキストモード中の閉じタグ（先行する開きタグがない） ── → 通常テキストとして扱う

  it('should treat </think> as normal text in text mode (no opening tag)', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('some </think> text', true)).toEqual([
      { text: 'some </think> text' },
    ]);
  });

  it('should treat </thinking> as normal text in text mode (no opening tag)', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('x </thinking> y', true)).toEqual([
      { text: 'x </thinking> y' },
    ]);
  });

  // ── Pure partial-tag-prefix chunk (streaming core) ────
  // ── タグの途中までしかないチャンク（ストリーミング処理の核心） ──
  // 【補足】チャンク末尾が "<thi" のようにタグの先頭部分かもしれない場合、次のチャンクが来るまで
  // 出力を保留（バッファ）する。保留しないと、タグの断片がユーザーに見えるテキストとして漏れてしまう。

  it('should buffer partial tag prefix across chunks', () => {
    const parser = new TaggedThinkingParser();

    // "<thi" could be start of <think> or <thinking>
    // "<thi" は <think> または <thinking> の先頭かもしれない
    const r1 = parser.parse('pre <thi');
    expect(r1).toEqual([{ text: 'pre ' }]);

    // Complete the tag
    // タグを完成させる
    const r2 = parser.parse('nk>hidden</think>visible', true);
    expect(r2).toEqual([
      { text: 'hidden', thought: true },
      { text: 'visible' },
    ]);
  });

  it('should handle chunk that is only a partial tag prefix', () => {
    const parser = new TaggedThinkingParser();

    // Entire chunk is just a partial tag prefix
    // チャンク全体がタグの先頭部分だけ
    const r1 = parser.parse('<thi');
    expect(r1).toEqual([]);

    const r2 = parser.parse('nking>thought</thinking>out', true);
    expect(r2).toEqual([{ text: 'thought', thought: true }, { text: 'out' }]);
  });

  it('should handle close tag partial prefix (< + /th...) in thought mode', () => {
    const parser = new TaggedThinkingParser();

    // Enter thought mode; "</th" is a partial prefix of </think> → buffered
    // 思考モードに入る。"</th" は </think> の先頭部分なのでバッファされる
    expect(parser.parse('<think>content </th')).toEqual([
      { text: 'content ', thought: true },
    ]);

    // On final, buffered "</th" + new "ink> visible" → completes </think>
    // → exits thought mode. " visible" is normal text.
    // final 時、バッファ済みの "</th" と新しい "ink> visible" が合わさって </think> が完成し、
    // 思考モードを抜ける。" visible" は通常テキストになる。
    expect(parser.parse('ink> visible', true)).toEqual([{ text: ' visible' }]);
  });

  // ── Multi-chunk tag splitting ─────────────────────────
  // ── 複数チャンクにまたがるタグ分割 ──

  it('should handle tag split across 3+ chunks', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('a <th')).toEqual([{ text: 'a ' }]);
    expect(parser.parse('in')).toEqual([]);
    expect(parser.parse('k>hidden</think>b', true)).toEqual([
      { text: 'hidden', thought: true },
      { text: 'b' },
    ]);
  });

  it('should handle close tag split across chunks', () => {
    const parser = new TaggedThinkingParser();

    expect(parser.parse('<think>thought</')).toEqual([
      { text: 'thought', thought: true },
    ]);
    expect(parser.parse('think>visible', true)).toEqual([{ text: 'visible' }]);
  });

  // ── final flag: flush unclosed tags ───────────────────
  // ── final フラグ: 閉じていないタグを吐き出す ──
  // 【補足】開いたままの思考は thought として、未完成の開きタグは可視テキストとして出力する。

  it('should flush unclosed thinking content as thought on final', () => {
    const parser = new TaggedThinkingParser();
    // "<think>stuff" without closing tag → on final, thought is flushed
    // 閉じタグのない "<think>stuff" → final 時に思考として吐き出される
    expect(parser.parse('answer <think>reasoning', true)).toEqual([
      { text: 'answer ' },
      { text: 'reasoning', thought: true },
    ]);
  });

  it('should preserve incomplete open tag as text on final', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('text <thi', true)).toEqual([{ text: 'text <thi' }]);
  });

  it('should flush unclosed partial close tag in thought mode on final', () => {
    const parser = new TaggedThinkingParser();
    expect(parser.parse('<think>stuff</thi', true)).toEqual([
      { text: 'stuff</thi', thought: true },
    ]);
  });

  // ── Multiple alternating tag blocks ───────────────────
  // ── 複数の思考ブロックとテキストが交互に現れる ──

  it('should handle multiple alternating think blocks without final', () => {
    const parser = new TaggedThinkingParser();

    const r1 = parser.parse('<think>a</think>');
    expect(r1).toEqual([{ text: 'a', thought: true }]);

    const r2 = parser.parse('b<thinking>c</thinking>d', true);
    expect(r2).toEqual([
      { text: 'b' },
      { text: 'c', thought: true },
      { text: 'd' },
    ]);
  });

  // ── Static convenience method ─────────────────────────
  // ── 一括解析用の便利関数 ──（parseTaggedThinkingText は非ストリーミング応答用で、内部で final=true 相当の解析を行う）

  it('parseTaggedThinkingText should work as a one-shot parser', () => {
    expect(parseTaggedThinkingText('<think>x</think>y')).toEqual([
      { text: 'x', thought: true },
      { text: 'y' },
    ]);
  });

  it('parseTaggedThinkingText handles plain text', () => {
    expect(parseTaggedThinkingText('no tags here')).toEqual([
      { text: 'no tags here' },
    ]);
  });

  it('parseTaggedThinkingText preserves incomplete tags as visible text', () => {
    expect(parseTaggedThinkingText('final <thi')).toEqual([
      { text: 'final <thi' },
    ]);
  });

  // ── Cross-matching tags (binary mode toggle) ──────────
  // ── 種類の異なる開き・閉じタグの組み合わせ（2 状態のモード切り替え） ──
  // 【補足】パーサーはタグ名の対応を記憶せず「思考中か否か」の 2 状態だけを持つため、
  // <think> を </thinking> で閉じることもできる。

  it('should handle cross-matching: <think> content </thinking>', () => {
    const parser = new TaggedThinkingParser();
    // Binary mode toggle allows </thinking> to close <think>
    // 2 状態の切り替えなので </thinking> で <think> を閉じられる
    expect(parser.parse('<think>reasoning</thinking>visible', true)).toEqual([
      { text: 'reasoning', thought: true },
      { text: 'visible' },
    ]);
  });

  it('should handle cross-matching: <thinking> content </think>', () => {
    const parser = new TaggedThinkingParser();
    // Binary mode toggle allows </think> to close <thinking>
    // 2 状態の切り替えなので </think> で <thinking> を閉じられる
    expect(parser.parse('<thinking>reasoning</think>visible', true)).toEqual([
      { text: 'reasoning', thought: true },
      { text: 'visible' },
    ]);
  });

  // ── Unclosed thought flush on stream end ────────────────
  // ── ストリーム終了時の閉じていない思考の吐き出し ──

  it('should flush unclosed thought as thought part on final (stream truncated after <think>)', () => {
    const parser = new TaggedThinkingParser();
    // Simulate stream truncation: <think> opened, network drops, final flush
    // The content is flushed as thought (invisible to user), but the debugLogger.warn
    // makes this observable. This test verifies the flush behavior itself.
    //
    // 日本語
    // ストリームの切断を模擬する: <think> が開いた後にネットワークが落ち、final で吐き出す。
    // 内容は思考として（ユーザーには見えない形で）吐き出されるが、debugLogger.warn によって
    // 観測可能になっている。このテストは吐き出しの動作そのものを検証する。
    expect(parser.parse('<think>partial response', true)).toEqual([
      { text: 'partial response', thought: true },
    ]);
  });

  it('should flush unclosed thought as text when stream ends with visible prefix', () => {
    const parser = new TaggedThinkingParser();
    // <think> opens thought mode, </think> closes it, then another <think> opens
    // but stream ends before closing → final flush as thought
    // <think> で思考モードに入り、</think> で抜け、再度 <think> で入るが、閉じる前に
    // ストリームが終わる → final で思考として吐き出される
    // 【注意: 実装との差異】テスト名は "flush unclosed thought as text"（テキストとして吐き出す）だが、
    // 実際の期待値は 'unclosed' を thought: true（思考）として出力するものになっている。
    expect(
      parser.parse('<think>done</think>visible <think>unclosed', true),
    ).toEqual([
      { text: 'done', thought: true },
      { text: 'visible ' },
      { text: 'unclosed', thought: true },
    ]);
  });
});
