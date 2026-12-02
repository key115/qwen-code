/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./streamingToolCallParser.ts（StreamingToolCallParser）のテスト。
// OpenAI 互換 API のストリーミングでは、ツール呼び出しの引数 JSON が断片（chunk）に分かれて届く。
// パーサーはそれを index ごとにバッファへ蓄積し、括弧の深さ・文字列内かどうか・エスケープ状態を
// 追跡して「JSON が完結したか」を判定する。本テストは主に次を検証する:
// - 深さ・文字列境界の追跡、壊れた JSON の修復（repair）
// - 同じ index に別 id の呼び出しが来たときの退避（衝突検出と再割り当て）
// - id を持たない継続チャンクの正しいスロットへの振り分け、プロバイダーの再送（replay）の無視
// - 引数なしツール、思考署名（thought signature）、途中で切れた呼び出しの検出
// 本番での利用元: converter.ts の convertOpenAIChunkToLlm()（requestContext.toolCallParser）、pipeline.ts。
import { describe, it, expect, beforeEach } from 'vitest';
import type { ToolCallParseResult } from './streamingToolCallParser.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';

// 【補足】ReturnType<T['method']> はメソッドの戻り値型を取り出す型演算。実装側の型変更に
// テストのヘルパー型が自動で追従する（Java には直接対応する仕組みがない）。
type ParserState = ReturnType<StreamingToolCallParser['getState']>;
type CompletedCalls = ReturnType<
  StreamingToolCallParser['getCompletedToolCalls']
>;

const EMPTY_STATE = { depth: 0, inString: false, escape: false };

/** A completed call as getCompletedToolCalls emits it. （getCompletedToolCalls が出力する形の完了済み呼び出しを作る） */
const toolCall = (
  id: string | undefined,
  name: string,
  args: Record<string, unknown>,
  index: number | undefined,
) => ({ id, name, args, index });

const argsOf = (completed: CompletedCalls, id: string) =>
  completed.find((tc) => tc.id === id)?.args;

describe('StreamingToolCallParser', () => {
  let parser: StreamingToolCallParser;

  beforeEach(() => {
    parser = new StreamingToolCallParser();
  });

  /** Adds `text` at index 0 as call_1 named `name`. （index 0 に id=call_1・名前 `name` で `text` を追加する） */
  const openCall1 = (text: string, name: string) =>
    parser.addChunk(0, text, 'call_1', name);

  /**
   * Streams one call at index 0: `openCall1` with the first chunk, then
   * id-less chunks. Asserts it stays incomplete until the last chunk and,
   * when given, that the state after the first chunk matches `midState`.
   *
   * 日本語
   * index 0 の 1 件の呼び出しをストリーミングする: 最初のチャンクは `openCall1` で、残りは id なしの
   * チャンクで追加する。最後のチャンクまで未完了のままであることを確認し、`midState` が
   * 渡された場合は最初のチャンク後の状態がそれに一致することも確認する。
   */
  const stream = (
    chunks: string[],
    name: string,
    midState?: Partial<ParserState>,
  ) => {
    const [head, ...tail] = chunks;
    let result = openCall1(head, name);
    if (midState) expect(parser.getState(0)).toMatchObject(midState);
    for (const chunk of tail) {
      expect(result.complete).toBe(false);
      result = parser.addChunk(0, chunk);
    }
    return result;
  };

  const expectComplete = (result: ToolCallParseResult, value: unknown) => {
    expect(result.complete).toBe(true);
    expect(result.value).toEqual(value);
  };

  const expectMeta = (index: number, id: string, name: string) =>
    expect(parser.getToolCallMeta(index)).toEqual({ id, name });

  const expectCalls = (...calls: Array<ReturnType<typeof toolCall>>) =>
    expect(parser.getCompletedToolCalls()).toEqual(calls);

  /** Asserts exactly one call completed, holding `args`. （完了済み呼び出しがちょうど 1 件で、引数が `args` であることを確認する） */
  const expectSingleCallArgs = (args: Record<string, unknown>) => {
    const completed = parser.getCompletedToolCalls();
    expect(completed).toHaveLength(1);
    expect(completed[0].args).toEqual(args);
  };

  // 【補足】基本動作: 初期状態、1 チャンクで完結する JSON、複数チャンクの蓄積、空チャンク。
  describe('Basic functionality', () => {
    it('should initialize with empty state', () => {
      expect(parser.getBuffer(0)).toBe('');
      expect(parser.getState(0)).toEqual(EMPTY_STATE);
      expect(parser.getToolCallMeta(0)).toEqual({});
    });

    it('should handle simple complete JSON in single chunk', () => {
      const result = openCall1('{"key": "value"}', 'test_function');
      expectComplete(result, { key: 'value' });
      expect(result.error).toBeUndefined();
      expect(result.repaired).toBeUndefined();
    });

    it('should accumulate chunks until complete JSON', () => {
      const result = stream(['{"key":', ' "val', 'ue"}'], 'test_function');
      expectComplete(result, { key: 'value' });
    });

    it('should handle empty chunks gracefully', () => {
      expect(openCall1('', 'test_function').complete).toBe(false);
      expect(parser.getBuffer(0)).toBe('');
    });
  });

  // 【補足】{ と [ の入れ子の深さ（depth）を正しく数えられるか。depth が 0 に戻った時点で完結判定する。
  describe('JSON depth tracking', () => {
    it('should track nested objects correctly', () => {
      const chunks = ['{"outer": {"inner":', ' "value"}}'];
      const result = stream(chunks, 'test_function', { depth: 2 });
      expectComplete(result, { outer: { inner: 'value' } });
    });

    it('should track nested arrays correctly', () => {
      // Depth: { (1) + [ (2) + [ (3) = 3
      // 深さ: {（1）+ [（2）+ [（3）= 3
      const chunks = ['{"arr": [1, [2,', ' 3]]}'];
      const result = stream(chunks, 'test_function', { depth: 3 });
      expectComplete(result, { arr: [1, [2, 3]] });
    });

    it('should handle mixed nested structures', () => {
      // Depth: { (1) + { (2) + [ (3) + { (4) = 4
      // 深さ: {（1）+ {（2）+ [（3）+ {（4）= 4
      const chunks = ['{"obj": {"arr": [{"nested":', ' true}]}}'];
      const result = stream(chunks, 'test_function', { depth: 4 });
      expectComplete(result, { obj: { arr: [{ nested: true }] } });
    });
  });

  // 【補足】文字列内の括弧を深さに数えないこと、エスケープされた引用符・バックスラッシュの扱い、
  // チャンク境界をまたぐ文字列（inString 状態の持ち越し）を検証する。
  describe('String handling', () => {
    it('should handle strings with special characters', () => {
      const chunk = '{"text": "Hello, \\"World\\"!"}';
      const result = openCall1(chunk, 'test_function');
      expectComplete(result, { text: 'Hello, "World"!' });
    });

    it('should handle strings with braces and brackets', () => {
      const chunk = '{"code": "if (x) { return [1, 2]; }"}';
      const result = openCall1(chunk, 'test_function');
      expectComplete(result, { code: 'if (x) { return [1, 2]; }' });
    });

    it('should track string boundaries correctly across chunks', () => {
      const chunks = ['{"text": "Hello', ' World"}'];
      const result = stream(chunks, 'test_function', { inString: true });
      expectComplete(result, { text: 'Hello World' });
    });

    it('should handle escaped quotes in strings', () => {
      const chunks = ['{"text": "Say \\"Hello', '\\" to me"}'];
      const result = stream(chunks, 'test_function', { inString: true });
      expectComplete(result, { text: 'Say "Hello" to me' });
    });

    it('should handle backslash escapes correctly', () => {
      const chunk = '{"path": "C:\\\\Users\\\\test"}';
      const result = openCall1(chunk, 'test_function');
      expectComplete(result, { path: 'C:\\Users\\test' });
    });
  });

  // 【補足】壊れた JSON の扱い。depth 0 で JSON.parse に失敗したら error を返し、閉じていない文字列は
  // getCompletedToolCalls() の段階で修復される。入れ子の途中では修復を試みない。
  describe('Error handling and repair', () => {
    it('should return error for malformed JSON at depth 0', () => {
      const result = openCall1('{"key": invalid}', 'test_function');
      expect(result.complete).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
    });

    it('should auto-repair unclosed strings', () => {
      // Tested via getCompletedToolCalls, where repair is used in practice.
      // 実際に修復が使われる getCompletedToolCalls 経由で検証する。
      openCall1('{"text": "unclosed', 'test_function');
      expectSingleCallArgs({ text: 'unclosed' });
    });

    it('should not attempt repair when still in nested structure', () => {
      const result = openCall1('{"obj": {"text": "unclosed', 'test_function');
      expect(result.complete).toBe(false);
      expect(result.repaired).toBeUndefined();
    });

    it('should handle repair failure gracefully', () => {
      // Malformed JSON at depth 0, where even repair fails.
      // depth 0 の壊れた JSON で、修復しても失敗するケース。
      const result = openCall1('invalid json', 'test_function');
      expect(result.complete).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
    });
  });

  // 【補足】並列ツール呼び出し（parallel tool calls）では index ごとに別の呼び出しが交互に届くため、
  // バッファ・深さ・メタデータが index ごとに独立していることを検証する。
  describe('Multiple tool calls', () => {
    it('should handle multiple tool calls with different indices', () => {
      const result1 = openCall1('{"param1": "value1"}', 'function1');
      const chunk2 = '{"param2": "value2"}';
      const result2 = parser.addChunk(1, chunk2, 'call_2', 'function2');
      expectComplete(result1, { param1: 'value1' });
      expectComplete(result2, { param2: 'value2' });
      expectMeta(0, 'call_1', 'function1');
      expectMeta(1, 'call_2', 'function2');
    });

    it('should handle interleaved chunks from multiple tool calls', () => {
      let result1 = parser.addChunk(0, '{"param1":', 'call_1', 'function1');
      let result2 = parser.addChunk(1, '{"param2":', 'call_2', 'function2');
      expect(result1.complete).toBe(false);
      expect(result2.complete).toBe(false);

      result1 = parser.addChunk(0, ' "value1"}');
      result2 = parser.addChunk(1, ' "value2"}');
      expectComplete(result1, { param1: 'value1' });
      expectComplete(result2, { param2: 'value2' });
    });

    it('should maintain separate state for each index', () => {
      parser.addChunk(0, '{"nested": {"deep":', 'call_1', 'function1');
      parser.addChunk(1, '{"simple":', 'call_2', 'function2');
      expect(parser.getState(0).depth).toBe(2);
      expect(parser.getState(1).depth).toBe(1);

      const result1 = parser.addChunk(0, ' "value"}}');
      const result2 = parser.addChunk(1, ' "value"}');
      expect(result1.complete).toBe(true);
      expect(result2.complete).toBe(true);
    });
  });

  // 【補足】id・name などのメタデータの扱い。名前の無い実在の呼び出しの検出（hasNamelessToolCall）、
  // 引数完了後に名前が届くケース、メタデータだけのチャンク、同じ index に別 id が来たときの退避。
  describe('Tool call metadata handling', () => {
    // 【補足】id も name も中身も無い「幻の」チャンクは名前なし扱いしないが、id だけのチャンクや
    // 引数だけ届いたチャンクは「名前の無い実在の呼び出し」として記録されることを確認する。
    it('tracks real nameless calls but ignores phantom chunks', () => {
      parser.addChunk(0, '');
      expect(parser.hasNamelessToolCall()).toBe(false);
      parser.addChunk(0, '', 'call_1');
      expect(parser.hasNamelessToolCall()).toBe(true);
      parser.resetIndex(0);
      parser.addChunk(0, '{"path":"a.ts"}');
      expect(parser.hasNamelessToolCall()).toBe(true);
    });

    it.each([
      { index: 1, id: undefined },
      { index: 2, id: 'call_2' },
    ])(
      'accepts and deduplicates a name after complete arguments at index $index',
      ({ index, id }) => {
        parser.addChunk(index, '{"path":"a.ts"}', id);
        parser.addChunk(index, '', id, 'read_file');
        parser.addChunk(index, '', id, 'read_file');

        expect(parser.hasNamelessToolCall()).toBe(false);
        expectCalls(toolCall(id, 'read_file', { path: 'a.ts' }, index));
      },
    );

    it('should store and retrieve tool call metadata', () => {
      parser.addChunk(0, '{"param": "value"}', 'call_123', 'my_function');
      const meta = parser.getToolCallMeta(0);
      expect(meta.id).toBe('call_123');
      expect(meta.name).toBe('my_function');
    });

    it('should handle metadata-only chunks', () => {
      const result = parser.addChunk(0, '', 'call_123', 'my_function');
      expect(result.complete).toBe(false);
      const meta = parser.getToolCallMeta(0);
      expect(meta.id).toBe('call_123');
      expect(meta.name).toBe('my_function');
    });

    it('should update metadata incrementally', () => {
      parser.addChunk(0, '', 'call_123');
      expect(parser.getToolCallMeta(0).id).toBe('call_123');
      expect(parser.getToolCallMeta(0).name).toBeUndefined();
      parser.addChunk(0, '{"param":', undefined, 'my_function');
      expect(parser.getToolCallMeta(0).id).toBe('call_123');
      expect(parser.getToolCallMeta(0).name).toBe('my_function');
    });

    it('should detect new tool call with same index and reassign to new index', () => {
      const result1 = openCall1('{"param1": "value1"}', 'function1');
      expect(result1.complete).toBe(true);
      // A different ID at the same index is reassigned to a new index (1);
      // index 0 keeps the first call.
      // 同じ index に別の ID が来たら新しい index（1）に再割り当てされ、
      // index 0 は最初の呼び出しを保持する。
      const result2 = parser.addChunk(0, '{"param2":', 'call_2', 'function2');
      expect(result2.complete).toBe(false);
      expect(parser.getBuffer(0)).toBe('{"param1": "value1"}');
      expectMeta(0, 'call_1', 'function1');
      expect(parser.getBuffer(1)).toBe('{"param2":');
      expectMeta(1, 'call_2', 'function2');
    });
  });

  // 【補足】ストリーム終了時に getCompletedToolCalls() が返す結果の検証。修復・jsonrepair によるフォールバック、
  // 名前の無い呼び出しの除外、引数なしツール（空バッファ → {}）、オブジェクト以外の引数の {} への丸め、
  // 引数なし呼び出しと衝突退避・継続チャンクの組み合わせを扱う。
  describe('Completed tool calls', () => {
    it('should return completed tool calls', () => {
      parser.addChunk(0, '{"param1": "value1"}', 'call_1', 'function1');
      parser.addChunk(1, '{"param2": "value2"}', 'call_2', 'function2');
      const completed = parser.getCompletedToolCalls();
      expect(completed).toHaveLength(2);
      expect(completed[0]).toEqual(
        toolCall('call_1', 'function1', { param1: 'value1' }, 0),
      );
      expect(completed[1]).toEqual(
        toolCall('call_2', 'function2', { param2: 'value2' }, 1),
      );
    });

    it('should handle completed tool calls with repair', () => {
      openCall1('{"text": "unclosed', 'function1');
      expectSingleCallArgs({ text: 'unclosed' });
    });

    it('should use safeJsonParse as fallback for malformed JSON', () => {
      // JSON.parse fails, but jsonrepair fixes it by setting invalid to null.
      // JSON.parse は失敗するが、jsonrepair が invalid を null にして修復する。
      openCall1('{"valid": "data", "invalid": }', 'function1');
      expectSingleCallArgs({ valid: 'data', invalid: null });
    });

    it('should not return tool calls without function name', () => {
      parser.addChunk(0, '{"param": "value"}', 'call_1'); // No function name （関数名なし）
      expect(parser.getCompletedToolCalls()).toHaveLength(0);
    });

    it('should return no-argument tool calls with empty args when buffer is empty', () => {
      // For tools without parameters, some providers stream `arguments: ""`
      // (or omit the field) and never send an argument fragment. The call
      // must survive with empty args, matching the non-streaming path.
      //
      // 日本語
      // 引数を持たないツールでは、一部のプロバイダーは `arguments: ""` をストリームする
      // （またはフィールド自体を省く）だけで、引数の断片を一切送らない。この呼び出しは
      // 非ストリーミング経路と同様に、空の引数で生き残らなければならない。
      openCall1('', 'function1');
      expectCalls(toolCall('call_1', 'function1', {}, 0));
    });

    it('should return empty args for whitespace-only argument buffers', () => {
      openCall1('   ', 'function1');
      expectSingleCallArgs({});
    });

    it('should not overwrite a completed no-argument tool call when a new call reuses its index', () => {
      // A no-argument call (the provider never sends a fragment), then a
      // different ID at the same index: both must survive, the second relocated.
      // 引数なしの呼び出し（プロバイダーは断片を送らない）の後に、同じ index で別の ID が来る場合:
      // 両方が生き残り、2 件目は別の index へ移される必要がある。
      parser.addChunk(0, '', 'call_1', 'no_arg_function');
      parser.addChunk(0, '{"param": "value"}', 'call_2', 'function2');
      expectCalls(
        toolCall('call_1', 'no_arg_function', {}, 0),
        toolCall('call_2', 'function2', { param: 'value' }, 1),
      );
    });

    it('should route ID-less argument fragments to a call whose opener streamed empty arguments', () => {
      // Canonical OpenAI-compatible streaming shape: the opener carries id +
      // name + `arguments: ""`, then ID-less fragments follow at the same
      // index. So mid-stream, an empty buffer with name metadata must stay
      // continuable at its own index — it is indistinguishable from a
      // completed no-argument call until stream end.
      //
      // 日本語
      // OpenAI 互換ストリーミングの標準的な形: 最初のチャンク（opener）が id + name + `arguments: ""` を
      // 運び、その後に ID なしの断片が同じ index で続く。したがってストリーム途中では、名前メタデータ付きの
      // 空バッファは自分の index で継続可能なままでなければならない。ストリーム終了までは、
      // 完了済みの引数なし呼び出しと区別できないからである。
      openCall1('', 'function1');
      parser.addChunk(0, '{"x":');
      parser.addChunk(0, '1}');
      expectCalls(toolCall('call_1', 'function1', { x: 1 }, 0));
    });

    it('should emit empty args for a no-argument call polluted by a stray fragment at its index', () => {
      // If a misbehaving provider reuses a completed no-argument call's index
      // for another call's ID-less fragment, the fragment cannot be re-routed
      // (see the canonical-shape test above). The damage stays bounded: the
      // polluted buffer repairs to a non-object value, collapsed to {} at emit.
      //
      // 日本語
      // 振る舞いのおかしいプロバイダーが、完了済みの引数なし呼び出しの index を別の呼び出しの
      // ID なし断片に再利用した場合、その断片は振り直せない（上の標準形テストを参照）。
      // ただし被害は限定的で、汚れたバッファはオブジェクト以外の値に修復され、出力時に {} へ丸められる。
      parser.addChunk(0, '{"key":', 'call_1', 'function1');
      parser.addChunk(1, '', 'call_2', 'no_arg_function');
      parser.addChunk(1, '"value"}');
      expect(argsOf(parser.getCompletedToolCalls(), 'call_2')).toEqual({});
    });

    it('should collapse null argument buffers to empty args', () => {
      openCall1('null', 'function1');
      expect(parser.getCompletedToolCalls()[0].args).toEqual({});
    });

    it('should collapse array argument buffers to empty args', () => {
      openCall1('[1,2,3]', 'function1');
      expect(parser.getCompletedToolCalls()[0].args).toEqual({});
    });

    it('should scan past occupied no-argument slots when relocating a colliding call', () => {
      parser.addChunk(0, '', 'call_a', 'no_arg_a');
      parser.addChunk(1, '', 'call_b', 'no_arg_b');
      // Collision at index 0 must relocate past both occupied no-arg slots
      // index 0 での衝突は、埋まっている 2 つの引数なしスロットを飛ばして退避先を探す必要がある
      parser.addChunk(0, '{"x": 1}', 'call_c', 'fn_c');
      expectCalls(
        toolCall('call_a', 'no_arg_a', {}, 0),
        toolCall('call_b', 'no_arg_b', {}, 1),
        toolCall('call_c', 'fn_c', { x: 1 }, 2),
      );
    });

    it('should not route continuation chunks to a completed no-argument tool call', () => {
      parser.addChunk(0, '{"key":', 'call_1', 'function1'); // incomplete （未完了のまま）
      parser.addChunk(1, '', 'call_2', 'no_arg_function'); // no-arg, complete （引数なし・完了）
      parser.addChunk(2, '{"x": 1}', 'call_3', 'function3'); // complete （完了済み）
      // An ID-less continuation arriving at a completed index must be routed
      // to the incomplete call_1, not to the no-argument call_2.
      // 完了済みの index に届いた ID なしの継続チャンクは、引数なしの call_2 ではなく、
      // 未完了の call_1 へ振り分けられなければならない。
      parser.addChunk(2, '"value"}');
      expectCalls(
        toolCall('call_1', 'function1', { key: 'value' }, 0),
        toolCall('call_2', 'no_arg_function', {}, 1),
        toolCall('call_3', 'function3', { x: 1 }, 2),
      );
    });
  });

  // 【補足】巨大な JSON、深い入れ子、Unicode、null/真偽値/数値、空白だけ・構造文字だけのチャンクなどの境界ケース。
  describe('Edge cases', () => {
    it('should handle very large JSON objects', () => {
      const largeObject = { data: 'x'.repeat(10000) };
      const result = openCall1(JSON.stringify(largeObject), 'function1');
      expectComplete(result, largeObject);
    });

    it('should handle deeply nested structures', () => {
      let nested: unknown = 'value';
      for (let i = 0; i < 100; i++) nested = { level: nested };
      const result = openCall1(JSON.stringify(nested), 'function1');
      expectComplete(result, nested);
    });

    it('should handle JSON with unicode characters', () => {
      const chunk = '{"emoji": "🚀", "chinese": "你好"}';
      const result = openCall1(chunk, 'function1');
      expectComplete(result, { emoji: '🚀', chinese: '你好' });
    });

    it('should handle JSON with null and boolean values', () => {
      const chunk = '{"null": null, "bool": true, "false": false}';
      const result = openCall1(chunk, 'function1');
      expectComplete(result, { null: null, bool: true, false: false });
    });

    it('should handle JSON with numbers', () => {
      const chunk = '{"int": 42, "float": 3.14, "negative": -1, "exp": 1e5}';
      const result = openCall1(chunk, 'function1');
      expectComplete(result, { int: 42, float: 3.14, negative: -1, exp: 1e5 });
    });

    it('should handle whitespace-only chunks', () => {
      const result = stream(['  \n\t  ', '{"key": "value"}'], 'function1');
      expectComplete(result, { key: 'value' });
    });

    it('should handle chunks with only structural characters', () => {
      const result = stream(['{', '}'], 'function1', { depth: 1 });
      expectComplete(result, {});
    });
  });

  // 【補足】実際のストリーミングに近いシナリオ（細切れの引数、並行する 2 件、途中で切れたストリーム）。
  describe('Real-world streaming scenarios', () => {
    it('should handle typical OpenAI streaming pattern', () => {
      // How OpenAI typically streams tool call arguments.
      // OpenAI がツール呼び出し引数をストリームする典型的な形。
      const result = stream(
        ['{"', 'query', '": "', 'What is', ' the weather', ' in Paris', '?"}'],
        'get_weather',
      );
      expectComplete(result, { query: 'What is the weather in Paris?' });
    });

    it('should handle multiple concurrent tool calls streaming', () => {
      parser.addChunk(0, '{"location":', 'call_1', 'get_weather');
      parser.addChunk(1, '{"query":', 'call_2', 'search_web');
      parser.addChunk(0, ' "New York"}');
      const result1 = parser.addChunk(1, ' "OpenAI GPT"}');
      expectComplete(result1, { query: 'OpenAI GPT' });

      const completed = parser.getCompletedToolCalls();
      expect(completed).toHaveLength(2);
      expect(completed.find((tc) => tc.name === 'get_weather')?.args).toEqual({
        location: 'New York',
      });
      expect(completed.find((tc) => tc.name === 'search_web')?.args).toEqual({
        query: 'OpenAI GPT',
      });
    });

    it('should handle malformed streaming that gets repaired', () => {
      // A stream cut off mid-string.
      // 文字列の途中で途切れたストリーム。
      openCall1('{"message": "Hello world', 'send_message');
      expectSingleCallArgs({ message: 'Hello world' });
    });
  });

  // 【補足】id を手がかりにした衝突検出とスロット対応付け。完了済み id の再送（replay）を無視する一方、
  // id 付きの引数断片は継続として受け入れる。名前の正規化・最初の名前の優先、不正な index の拒否、
  // 名前・id の食い違い検出（hasConflictingToolCallIdentity）も検証する。
  describe('Tool call ID collision detection and mapping', () => {
    it('should ignore replay chunks after a tool call ID completes', () => {
      const result1 = openCall1('{"param1": "value1"}', 'function1');
      expect(result1.complete).toBe(true);
      // Once the ID has complete JSON, later chunks with the same ID are
      // provider replay and must not mutate the surviving call.
      // ある ID の JSON が完結したら、同じ ID を持つ後続チャンクはプロバイダーによる再送であり、
      // 残っている呼び出しを変更してはならない。
      const result2 = openCall1('{"param2": "value2"}', 'function2');
      expect(result2.complete).toBe(false);
      expectMeta(0, 'call_1', 'function1');
      expect(parser.getBuffer(0)).toBe('{"param1": "value1"}');
    });

    it('should ignore replayed openers for a completed no-argument tool call', () => {
      parser.addChunk(0, '', 'call_1', 'list_sessions');
      // A replay of the same ID's opener with a different name must not
      // mutate the surviving call.
      // 同じ ID の opener が別の名前で再送されても、残っている呼び出しを変更してはならない。
      parser.addChunk(0, '', 'call_1', 'different_function');
      const completed = parser.getCompletedToolCalls();
      expect(completed).toHaveLength(1);
      expect(completed[0].name).toBe('list_sessions');
      expect(completed[0].args).toEqual({});
    });

    it('should append ID-bearing argument fragments after an empty opener', () => {
      // Some providers repeat the tool call ID on argument fragments. A
      // known-ID chunk carrying argument content is a continuation, not a
      // replay, and must not be swallowed by the replay guard.
      // 一部のプロバイダーは引数の断片ごとにツール呼び出し ID を繰り返し付ける。既知 ID のチャンクが
      // 引数の中身を運んでいる場合は再送ではなく継続であり、再送ガードに飲み込まれてはならない。
      parser.addChunk(0, '', 'call_1', 'function1');
      parser.addChunk(0, '{"text":"hello', 'call_1');
      parser.addChunk(0, ' ', 'call_1');
      const result = parser.addChunk(0, 'world"}', 'call_1');
      expect(result.complete).toBe(true);
      expectCalls(toolCall('call_1', 'function1', { text: 'hello world' }, 0));
    });

    it('should ignore metadata-only replay chunks after a tool call ID completes', () => {
      parser.addChunk(0, '{"file_path": "a.ts"}', 'call_1', 'read_file');
      const result = parser.addChunk(0, '', 'call_1', 'shell');
      expect(result.complete).toBe(false);
      expectMeta(0, 'call_1', 'read_file');
      expectCalls(toolCall('call_1', 'read_file', { file_path: 'a.ts' }, 0));
    });

    it('should normalize a tool call name before storing it', () => {
      parser.addChunk(0, '{}', 'call_1', ' read_file ');
      expectCalls(toolCall('call_1', 'read_file', {}, 0));
    });

    it('should preserve the first non-empty name for a tool call ID', () => {
      parser.addChunk(0, '{"file_path":', 'call_1', 'read_file');
      parser.addChunk(0, '"a.ts"}', 'call_1', 'shell');
      expect(parser.getCompletedToolCalls()[0]?.name).toBe('read_file');
      expect(parser.hasConflictingToolCallIdentity()).toBe(true);
    });

    it('should detect index collision and find new index', () => {
      parser.addChunk(0, '{"param1": "value1"}', 'call_1', 'function1');
      // A different ID at the same index is reassigned, then completed.
      // 同じ index に来た別の ID は再割り当てされ、その後完了する。
      const result = parser.addChunk(0, '{"param2":', 'call_2', 'function2');
      expect(result.complete).toBe(false);
      const result2 = parser.addChunk(0, ' "value2"}');
      expect(result2.complete).toBe(true);

      const completed = parser.getCompletedToolCalls();
      expect(completed).toHaveLength(2);
      const call1 = completed.find((tc) => tc.id === 'call_1');
      const call2 = completed.find((tc) => tc.id === 'call_2');
      expect(call1).toBeDefined();
      expect(call2).toBeDefined();
      expect(call1?.args).toEqual({ param1: 'value1' });
      expect(call2?.args).toEqual({ param2: 'value2' });
      expect(parser.hasConflictingToolCallIdentity()).toBe(false);
    });

    // 【補足】Number.MAX_SAFE_INTEGER を超える index は整数として安全に扱えないため、エラーとし
    // 不正 index フラグと id 食い違いフラグを立てる（pipeline 側でストリームを異常扱いするため）。
    it('should reject unsafe provider indices', () => {
      const result = parser.addChunk(Number.MAX_SAFE_INTEGER + 1, '   ');
      expect(result.error?.message).toContain('Invalid tool call index');
      expect(parser.hasInvalidToolCallIndex()).toBe(true);
      expect(parser.hasConflictingToolCallIdentity()).toBe(true);
    });

    it('should handle continuation chunks without ID correctly', () => {
      parser.addChunk(0, '{"param":', 'call_1', 'function1');
      const result = parser.addChunk(0, ' "value"}'); // no ID （ID なし）
      expectComplete(result, { param: 'value' });
      expectMeta(0, 'call_1', 'function1');
    });

    it('should find most recent incomplete tool call for continuation chunks', () => {
      parser.addChunk(0, '{"param1": "complete"}', 'call_1', 'function1');
      parser.addChunk(1, '{"param2":', 'call_2', 'function2');
      parser.addChunk(2, '{"param3":', 'call_3', 'function3');
      // An ID-less continuation at index 1 continues the incomplete call there.
      // index 1 に来た ID なしの継続チャンクは、そこにある未完了の呼び出しを継続する。
      const result = parser.addChunk(1, ' "continuation"}');
      expect(result.complete).toBe(true);
      const completed = parser.getCompletedToolCalls();
      expect(argsOf(completed, 'call_2')).toEqual({ param2: 'continuation' });
    });
  });

  // 【補足】index 単位のリセット（resetIndex）、退避先の空き index 探索、未完了 index の再利用。
  describe('Index management and reset functionality', () => {
    it('should reset individual index correctly', () => {
      parser.addChunk(0, '{"partial":', 'call_1', 'function1');
      expect(parser.getBuffer(0)).toBe('{"partial":');
      expect(parser.getState(0).depth).toBe(1);
      expectMeta(0, 'call_1', 'function1');

      parser.resetIndex(0);
      expect(parser.getBuffer(0)).toBe('');
      expect(parser.getState(0)).toEqual(EMPTY_STATE);
      expect(parser.getToolCallMeta(0)).toEqual({});
    });

    it('should find next available index when all lower indices are occupied', () => {
      parser.addChunk(0, '{"param0": "value0"}', 'call_0', 'function0');
      parser.addChunk(1, '{"param1": "value1"}', 'call_1', 'function1');
      parser.addChunk(2, '{"param2": "value2"}', 'call_2', 'function2');
      // With indices 0-2 holding complete calls, a new one gets index 3.
      // index 0〜2 が完了済み呼び出しで埋まっているので、新しい呼び出しは index 3 を得る。
      const chunk3 = '{"param3": "value3"}';
      const result = parser.addChunk(0, chunk3, 'call_3', 'function3');
      expect(result.complete).toBe(true);
      const completed = parser.getCompletedToolCalls();
      expect(completed).toHaveLength(4);
      const call3 = completed.find((tc) => tc.id === 'call_3');
      expect(call3).toBeDefined();
      expect(call3?.index).toBe(3);
    });

    it('should reuse incomplete index when available', () => {
      parser.addChunk(0, '{"incomplete":', 'call_1', 'function1');
      // A new ID reuses the incomplete index, updating its metadata.
      // 新しい ID は未完了の index を再利用し、そのメタデータを更新する。
      // 【補足】未完了スロットは「別の呼び出しが割り込んだ」のではなく同じ呼び出しの続きとみなされる。
      const result = parser.addChunk(0, ' "completed"}', 'call_2', 'function2');
      expect(result.complete).toBe(true);
      expectMeta(0, 'call_2', 'function2');
    });
  });

  // 【補足】修復処理と repaired フラグ。修復は addChunk ではなく getCompletedToolCalls で行われる。
  describe('Repair functionality and flags', () => {
    it('should test repair functionality in getCompletedToolCalls', () => {
      // Repair is used in getCompletedToolCalls, not addChunk: addChunk does
      // not complete because depth > 0 and inString = true.
      // 修復は addChunk ではなく getCompletedToolCalls で使われる。depth > 0 かつ inString = true の
      // ため、addChunk では完了にならない。
      openCall1('{"message": "unclosed string', 'function1');
      expect(parser.getState(0).depth).toBe(1);
      expect(parser.getState(0).inString).toBe(true);
      expectSingleCallArgs({ message: 'unclosed string' });
    });

    it('should not set repaired flag for normal parsing', () => {
      const result = openCall1('{"message": "normal"}', 'function1');
      expectComplete(result, { message: 'normal' });
      expect(result.repaired).toBeUndefined();
    });

    it('should not attempt repair when still in nested structure', () => {
      const result = openCall1('{"nested": {"unclosed": "string', 'function1');
      // No repair attempt, because depth > 0.
      // depth > 0 なので修復は試みない。
      expect(result.complete).toBe(false);
      expect(result.repaired).toBeUndefined();
      expect(parser.getState(0).depth).toBe(2);
    });

    it('should handle repair failure gracefully', () => {
      // Malformed JSON at depth 0 that cannot be repaired.
      // depth 0 で、修復できない壊れた JSON。
      const result = openCall1('{invalid: json}', 'function1');
      expect(result.complete).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
      expect(result.repaired).toBeUndefined();
    });
  });

  // 【補足】複雑な衝突シナリオ。プロバイダーが同じ index を複数の呼び出しに再利用したとき、
  // 「退避先スロットへの対応付け（pendingIndexRemaps）」を通じて、後続の ID なしチャンクが正しい
  // 呼び出しへ届くか、既存の呼び出しが壊されないかを検証する。
  describe('Complex collision scenarios', () => {
    // call_1 completes at index 0; an id-less function2 call then collides
    // there and completes in a remapped slot.
    // call_1 が index 0 で完了し、続いて ID なしの function2 呼び出しがそこへ衝突して、
    // 再割り当てされたスロットで完了する。
    const remapIdlessCall = () => {
      parser.addChunk(0, '{"first":true}', 'call_1', 'function1');
      return parser.addChunk(0, '{"second":true}', undefined, 'function2');
    };

    it('does not append continuation fragments to a completed remapped slot', () => {
      const remapped = remapIdlessCall();
      expect(remapped.actualIndex).toBe(1);
      expect(remapped.complete).toBe(true);

      const continuation = parser.addChunk(0, '{"third":true}');
      expect(continuation.actualIndex).not.toBe(remapped.actualIndex);
      expect(parser.getBuffer(remapped.actualIndex!)).toBe('{"second":true}');
    });

    it('associates a late stable ID with its completed remapped slot', () => {
      const remapped = remapIdlessCall();
      const identified = parser.addChunk(0, '', 'call_2');
      expect(identified.actualIndex).toBe(remapped.actualIndex);
      expect(parser.getCompletedToolCalls()).toContainEqual(
        toolCall('call_2', 'function2', { second: true }, remapped.actualIndex),
      );
    });

    it('routes id-less continuation chunks to a slot claimed by a colliding opener delta', () => {
      parser.addChunk(0, '{"a":1}', 'call_1', 'function1');
      // The provider reuses index 0 for a second tool call whose id and name
      // arrive together on an empty opener delta (the standard OpenAI streaming
      // shape: function: { name, arguments: '' }).
      // プロバイダーが 2 件目のツール呼び出しに index 0 を再利用し、その id と name が空の opener
      // デルタで一緒に届く（OpenAI の標準的なストリーミング形: function: { name, arguments: '' }）。
      const opener = parser.addChunk(0, '', 'call_2', 'function2');
      expect(opener.actualIndex).toBe(1);
      // The following id-less argument chunk must land on call_2's slot, not
      // on a fresh orphan slot that would drop the arguments and get the call
      // flagged as malformed.
      // 続く ID なしの引数チャンクは call_2 のスロットに届かなければならない。新しい孤立スロットに
      // 入ると、引数が失われ、呼び出しが不正形式としてフラグ付けされてしまう。
      const continuation = parser.addChunk(0, '{"b":2}');
      expect(continuation.actualIndex).toBe(1);
      expect(parser.getCompletedToolCalls()).toContainEqual(
        toolCall('call_2', 'function2', { b: 2 }, 1),
      );
      // call_1's arguments must survive the collision intact.
      // call_1 の引数は衝突後も無傷で残らなければならない。
      expect(parser.getCompletedToolCalls()).toContainEqual(
        toolCall('call_1', 'function1', { a: 1 }, 0),
      );
    });

    it('routes id-less continuations after a content-bearing colliding opener', () => {
      parser.addChunk(0, '{"a":1}', 'call_1', 'function1');
      // Same collision as above, but call_2's opener already carries a partial
      // arguments fragment alongside its id and name — the line-239 remap-record
      // path, as opposed to the empty-opener early return.
      // 上と同じ衝突だが、call_2 の opener は id・name と一緒に引数の断片をすでに運んでいる。
      // 空 opener の早期 return ではなく、239 行目の「退避先対応付けを記録する」経路を通るケース。
      // 【注意: 実装との差異】基準コミット時点の streamingToolCallParser.ts では、この経路の
      // `this.pendingIndexRemaps.set(index, actualIndex)` は 272 行目付近にあり、239 行目ではない
      // （行番号の参照が古い）。空 opener 側の記録は 242 行目付近。
      const opener = parser.addChunk(0, '{"b":', 'call_2', 'function2');
      expect(opener.actualIndex).toBe(1);
      const continuation = parser.addChunk(0, '2}');
      expect(continuation.actualIndex).toBe(1);
      expect(parser.getCompletedToolCalls()).toContainEqual(
        toolCall('call_2', 'function2', { b: 2 }, 1),
      );
    });

    it('does not let a brand-new tool-call id adopt a remap slot that already has an id', () => {
      // Exercises the added `!toolCallMeta.get(remap)?.id` guard on
      // pending-remap adoption: after call_2 claims the 0->1 remap (with its
      // own id), a third call reusing index 0 with a fresh id must NOT hijack
      // call_2's slot via that remap — it has to fall through to collision
      // handling and get its own slot.
      //
      // 日本語
      // 保留中の退避先対応付けを採用する際に追加された `!toolCallMeta.get(remap)?.id` ガードを検証する。
      // call_2 が（自分の id 付きで）0→1 の対応付けを確保した後、新しい id で index 0 を再利用する
      // 3 件目の呼び出しは、その対応付けを経由して call_2 のスロットを乗っ取ってはならない。
      // 衝突処理へ進み、自分専用のスロットを得る必要がある。
      parser.addChunk(0, '{"a":1}', 'call_1', 'function1');
      parser.addChunk(0, '', 'call_2', 'function2');
      parser.addChunk(0, '{"b":2}');
      const third = parser.addChunk(0, '{"c":3}', 'call_3', 'function3');
      expect(third.actualIndex).not.toBe(1);
      const completed = parser.getCompletedToolCalls();
      expect(argsOf(completed, 'call_2')).toEqual({ b: 2 });
      expect(argsOf(completed, 'call_3')).toEqual({ c: 3 });
    });

    it('routes an id-less continuation to the newest of three colliding openers', () => {
      // Three tool calls reuse provider index 0 in sequence, each opener
      // remapping to a fresh slot. An id-less continuation after the third
      // opener must land on the third call's slot. Guarding the remap
      // overwrite to keep the *first* mapping would pin the remap at call_2's
      // slot and misroute this chunk.
      //
      // 日本語
      // 3 件のツール呼び出しがプロバイダーの index 0 を順に再利用し、各 opener が新しいスロットへ
      // 退避される。3 件目の opener 後の ID なし継続チャンクは 3 件目のスロットに届かなければならない。
      // 対応付けの上書きを禁じて「最初の」対応を保持するようにすると、対応付けが call_2 のスロットに
      // 固定され、このチャンクが誤配送される。
      parser.addChunk(0, '{"a":1}', 'call_1', 'function1'); // slot 0 （スロット 0）
      parser.addChunk(0, '', 'call_2', 'function2'); // opener -> slot 1 （opener → スロット 1）
      parser.addChunk(0, '{"b":2}'); // call_2 args -> slot 1 （call_2 の引数 → スロット 1）
      const opener3 = parser.addChunk(0, '', 'call_3', 'function3'); // opener -> slot 2 （opener → スロット 2）
      expect(opener3.actualIndex).toBe(2);
      const continuation = parser.addChunk(0, '{"c":3}'); // id-less -> must be call_3's slot （ID なし → call_3 のスロットであるべき）
      expect(continuation.actualIndex).toBe(2);
      const completed = parser.getCompletedToolCalls();
      expect(argsOf(completed, 'call_3')).toEqual({ c: 3 });
      expect(argsOf(completed, 'call_2')).toEqual({ b: 2 });
    });

    it('should handle rapid tool call switching at same index', () => {
      parser.addChunk(0, '{"step1":', 'call_1', 'function1');
      parser.addChunk(0, ' "done"}', 'call_1', 'function1');
      // A new tool call immediately at the same index
      // 同じ index ですぐに新しいツール呼び出しが始まる
      parser.addChunk(0, '{"step2":', 'call_2', 'function2');
      parser.addChunk(0, ' "done"}', 'call_2', 'function2');
      const completed = parser.getCompletedToolCalls();
      expect(completed).toHaveLength(2);
      expect(argsOf(completed, 'call_1')).toEqual({ step1: 'done' });
      expect(argsOf(completed, 'call_2')).toEqual({ step2: 'done' });
    });

    it('should handle interleaved chunks from multiple tool calls with ID mapping', () => {
      // Different indices avoid a collision; each call continues at its own.
      // index が異なるので衝突は起きず、各呼び出しは自分の index で継続する。
      parser.addChunk(0, '{"param1":', 'call_1', 'function1');
      parser.addChunk(1, '{"param2":', 'call_2', 'function2');
      const result1 = parser.addChunk(0, ' "value1"}');
      expect(result1.complete).toBe(true);
      const result2 = parser.addChunk(1, ' "value2"}');
      expect(result2.complete).toBe(true);
      const completed = parser.getCompletedToolCalls();
      expect(completed).toHaveLength(2);
      expect(argsOf(completed, 'call_1')).toEqual({ param1: 'value1' });
      expect(argsOf(completed, 'call_2')).toEqual({ param2: 'value2' });
    });

    it('keeps both calls intact when an empty colliding opener has id-less continuations', () => {
      parser.addChunk(0, '{"path":"first.ts"}', 'call_read', 'read_file');
      // An empty opener cannot be recovered by searching for incomplete JSON.
      // 空の opener は「未完了の JSON を探す」方法では見つけ直せない。
      // 【補足】そのため退避先対応付け（pendingIndexRemaps）で継続チャンクを call_search へ届ける必要がある。
      parser.addChunk(0, '', 'call_search', 'grep_search');
      parser.addChunk(0, '{"pattern":"needle",');
      parser.addChunk(0, '"path":"src"}');
      expectCalls(
        toolCall('call_read', 'read_file', { path: 'first.ts' }, 0),
        toolCall(
          'call_search',
          'grep_search',
          { pattern: 'needle', path: 'src' },
          1,
        ),
      );
    });
  });

  // 【補足】思考署名（thought signature: Gemini 系モデルが返す、思考内容を中身を解釈せず次ターンへ
  // 引き継ぐための不透明な文字列）の保持。署名が呼び出しの前・後・再送時・退避後のどのタイミングで
  // 届いても、正しい呼び出しの thoughtSignature として出力されることを検証する。
  describe('thought signatures', () => {
    it('keeps a signature-only delta that arrives before the call', () => {
      parser.addChunk(0, '', undefined, undefined, 'sig-early');
      parser.addChunk(0, '{}', 'call_1', 'read_file');

      expect(parser.getCompletedToolCalls()).toEqual([
        {
          ...toolCall('call_1', 'read_file', {}, 0),
          thoughtSignature: 'sig-early',
        },
      ]);
    });

    it('keeps an id-less signature-only delta on a completed call', () => {
      openCall1('{}', 'read_file');
      parser.addChunk(0, '', undefined, undefined, 'sig-late');

      expect(parser.getCompletedToolCalls()).toEqual([
        {
          ...toolCall('call_1', 'read_file', {}, 0),
          thoughtSignature: 'sig-late',
        },
      ]);
    });

    it('captures a signature before returning a replayed complete call', () => {
      openCall1('{}', 'read_file');
      parser.addChunk(0, '{}', 'call_1', 'read_file', 'sig-replay');

      expect(parser.getCompletedToolCalls()).toEqual([
        {
          ...toolCall('call_1', 'read_file', {}, 0),
          thoughtSignature: 'sig-replay',
        },
      ]);
    });

    it('associates a late signature with a remapped call', () => {
      parser.addChunk(0, '{"first":true}', 'call_1', 'function1');
      parser.addChunk(0, '{"second":true}', undefined, 'function2');
      parser.addChunk(0, '', 'call_2', undefined, 'sig-second');

      expect(parser.getCompletedToolCalls()).toEqual([
        toolCall('call_1', 'function1', { first: true }, 0),
        {
          ...toolCall('call_2', 'function2', { second: true }, 1),
          thoughtSignature: 'sig-second',
        },
      ]);
    });
  });

  // 【補足】hasIncompleteToolCalls / getIncompleteToolCallName: 出力トークン上限などでストリームが
  // 途中で切れ、JSON が閉じないまま終わったツール呼び出しを検出する（pipeline 側で切り詰めエラーの判定に使う）。
  describe('hasIncompleteToolCalls', () => {
    it('should return false when no tool calls exist', () => {
      expect(parser.hasIncompleteToolCalls()).toBe(false);
    });

    it('should return false when all tool calls have complete JSON', () => {
      parser.addChunk(0, '{"key": "value"}', 'call_1', 'write_file');
      expect(parser.hasIncompleteToolCalls()).toBe(false);
    });

    it('should return true when a tool call has depth > 0 (unclosed braces)', () => {
      const chunk = '{"file_path": "/tmp/test.txt", "content": "partial';
      openCall1(chunk, 'write_file');
      expect(parser.hasIncompleteToolCalls()).toBe(true);
    });

    it('should return true when a tool call is inside a string literal', () => {
      // Simulate truncation mid-string: {"file_path": "/tmp/test.txt", "content": "some text
      // 文字列の途中での切り詰めを模擬する
      openCall1('{"file_path": "/tmp/test.txt"', 'write_file');
      parser.addChunk(0, ', "content": "some text');
      expect(parser.getState(0).inString).toBe(true);
      expect(parser.hasIncompleteToolCalls()).toBe(true);
    });

    it('should return false for tool calls without name metadata', () => {
      // Tool calls without a name should be ignored
      // 名前の無いツール呼び出しは無視されるべき
      parser.addChunk(0, '{"key": "incomplete', undefined, undefined);
      expect(parser.hasIncompleteToolCalls()).toBe(false);
    });

    it('names the first named tool call whose JSON is still incomplete', () => {
      parser.addChunk(0, '{"key": "value"}', 'call_1', 'func_a');
      expect(parser.getIncompleteToolCallName()).toBeUndefined();
      parser.addChunk(1, '{"docs": [', 'call_2', 'func_b');
      expect(parser.getIncompleteToolCallName()).toBe('func_b');
    });

    it('should detect incomplete among multiple tool calls', () => {
      parser.addChunk(0, '{"key": "value"}', 'call_1', 'func_a'); // complete （完了済み）
      parser.addChunk(1, '{"key": "val', 'call_2', 'func_b'); // incomplete （未完了のまま）
      expect(parser.hasIncompleteToolCalls()).toBe(true);
    });

    it('should return false after reset', () => {
      parser.addChunk(0, '{"key": "incomplete', 'call_1', 'write_file');
      expect(parser.hasIncompleteToolCalls()).toBe(true);
      parser.reset();
      expect(parser.hasIncompleteToolCalls()).toBe(false);
    });

    it('should detect real-world truncation: write_file with only file_path', () => {
      // Reproduces the actual bug: LLM output truncated mid-JSON, only the
      // file_path key received, content never arrived. The buffer
      // {"file_path": "/path/to/file.cpp" has depth 1: outer brace unclosed.
      //
      // 日本語
      // 実際に起きたバグを再現する: LLM の出力が JSON の途中で切れ、file_path キーだけが届き、
      // content は届かなかった。バッファ {"file_path": "/path/to/file.cpp" は外側の波括弧が
      // 閉じていないため depth 1 である。
      openCall1('{"file_path": "/path/to/file.cpp"', 'write_file');
      expect(parser.hasIncompleteToolCalls()).toBe(true);
      expect(parser.getState(0).depth).toBe(1);
    });
  });

  // 【補足】名前付き呼び出しの引数がオブジェクトとして解析できないかの判定。空文字は「引数なし」で正常、
  // 空白のみ・壊れた JSON・null・配列・数値は不正とみなす。
  describe('hasInvalidToolCallArguments', () => {
    it.each([
      ['', false],
      ['   ', true],
      ['{"path":"a.ts"}', false],
      ['{bad}', true],
      ['null', true],
      ['[]', true],
      ['42', true],
    ])('validates %s', (toolArguments, invalid) => {
      parser.addChunk(0, toolArguments, 'call_1', 'read_file');
      expect(parser.hasInvalidToolCallArguments()).toBe(invalid);
    });
  });
});
