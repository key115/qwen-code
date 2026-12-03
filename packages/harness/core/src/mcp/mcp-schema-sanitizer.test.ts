/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】このファイルの役割: ./mcp-schema-sanitizer.ts を検証する。MCP サーバーが公開する
// ツールの入力スキーマ（JSON Schema）のプロパティ名には、LLM API が受け付けない文字
// （':' '/' 空白など。許可は /^[a-zA-Z0-9_.-]{1,64}$/）が含まれることがある。
// - sanitizeMcpInputSchema(): 不正なキーを安全な名前へ書き換え、「新キー → 元キー」の keyMap を返す。
//   required に存在しないプロパティ名（ゴースト）が入っていれば取り除く。
// - restoreOriginalArgKeys(): LLM が新キーで返した引数を、MCP サーバーへ送る前に元キーへ戻す。
// 呼び出し元: tools/mcp-tool.ts（ツール登録時にスキーマを変換、実行時に引数を復元）。
// これが無いと、API がツール定義を拒否してツールが使えなくなる、または引数名が合わずサーバーが失敗する。

// 【補足】警告ログの出力回数を検証するため runLogger をモック化する。
vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  MCP_PROPERTY_KEY_PATTERN,
  restoreOriginalArgKeys,
  sanitizeMcpInputSchema,
} from './mcp-schema-sanitizer.js';
import { runLogger } from '../utils/runLogger.js';

describe('sanitizeMcpInputSchema', () => {
  // 【補足】runLogger.warn の呼び出し回数をテストごとにリセットする。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】高速経路: 全キーが正しければ同じオブジェクト（toBe＝参照一致）を返し、keyMap は null。
  it('returns the input unchanged when every property key is valid', () => {
    const schema = {
      type: 'object',
      properties: { url: { type: 'string' }, depth: { type: 'integer' } },
      required: ['url'],
    };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(schema);
    expect(out).toBe(schema);
    expect(keyMap).toBeNull();
  });

  // 【補足】required に properties に無い名前（サーバー側の書き忘れのような '//TODO: ...'）があると、
  // API がスキーマを拒否しうるので取り除き、警告を 1 回出す。
  it('drops ghost required entries not defined in properties (fast path)', () => {
    const schema = {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url', '//TODO: Add Field Name 0'],
    };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(
      schema,
      'server/tool',
    );
    // A new object is produced because a ghost entry was pruned.
    // ゴーストを取り除いたので新しいオブジェクトが作られる。
    expect(out).not.toBe(schema);
    expect((out as { required: string[] }).required).toEqual(['url']);
    // Properties remain untouched, no key rewriting happened.
    // properties は手付かずで、キーの書き換えは起きていない。
    expect((out as { properties: unknown }).properties).toBe(schema.properties);
    expect(keyMap).toBeNull();
    expect(runLogger.warn).toHaveBeenCalledOnce();
  });

  it('keeps the original reference when every required entry is defined', () => {
    const schema = {
      type: 'object',
      properties: { url: { type: 'string' }, depth: { type: 'integer' } },
      required: ['url', 'depth'],
    };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(schema);
    expect(out).toBe(schema);
    expect(keyMap).toBeNull();
    expect(runLogger.warn).not.toHaveBeenCalled();
  });

  // 【補足】キー書き換えとゴースト除去が同時に起きるケース。警告はそれぞれ 1 回ずつ（計 2 回）。
  it('drops ghost required entries while rewriting invalid keys', () => {
    const schema = {
      type: 'object',
      properties: {
        'a:b': { type: 'string' },
        url: { type: 'string' },
      },
      required: ['a:b', 'url', '//TODO: Add Field Name 0'],
    };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(schema, 'server/tool');
    const required = (out as { required: string[] }).required;
    // Ghost entry is gone; renamed key is mapped, valid key stays.
    // ゴーストは消え、書き換えたキーは新しい名前に対応付けられ、正しいキーはそのまま残る。
    expect(required).toContain('url');
    expect(required).toContain('a_b');
    expect(required).not.toContain('//TODO: Add Field Name 0');
    expect(required).toHaveLength(2);
    expect(keyMap).not.toBeNull();
    expect(runLogger.warn).toHaveBeenCalledTimes(2);
  });

  it('rewrites keys violating the API pattern and returns a keyMap', () => {
    const schema = {
      type: 'object',
      properties: {
        '8:BizyAir_NanoBanana2.prompt': { type: 'string' },
        '8:BizyAir_NanoBanana2.seed': { type: 'number' },
      },
      required: ['8:BizyAir_NanoBanana2.prompt'],
    };

    const { schema: out, keyMap } = sanitizeMcpInputSchema(
      schema,
      'nanobanana/generate',
    );

    expect(keyMap).not.toBeNull();
    const sanitizedProps = (out as { properties: Record<string, unknown> })
      .properties;
    const keys = Object.keys(sanitizedProps);

    // Every rewritten key conforms to the API pattern.
    // 書き換え後のキーはすべて API のパターンに一致する。
    for (const k of keys) {
      expect(k).toMatch(MCP_PROPERTY_KEY_PATTERN);
    }

    // Reverse-map entries exist for the two rewritten keys.
    // 書き換えた 2 つのキーについて、逆引き（新キー → 元キー）の対応がある。
    // 【補足】`keyMap!` の `!` は非 null アサーション（null でないと型チェッカーに伝える）。
    // `?.[0]` は見つからなければ undefined を返すオプショナルチェーン。
    expect(keyMap!.size).toBe(2);
    const sanitizedPrompt = [...keyMap!.entries()].find(
      ([, orig]) => orig === '8:BizyAir_NanoBanana2.prompt',
    )?.[0];
    expect(sanitizedPrompt).toBeDefined();

    // `required` is rewritten in lockstep.
    // `required` も同時に（同じ対応で）書き換えられる。
    expect((out as { required: string[] }).required).toEqual([sanitizedPrompt]);

    expect(runLogger.warn).toHaveBeenCalledOnce();
  });

  it('resolves collisions by suffixing _1, _2', () => {
    const schema = {
      type: 'object',
      properties: {
        'a:b': { type: 'string' },
        'a/b': { type: 'string' },
        'a b': { type: 'string' },
      },
    };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(schema);
    const keys = Object.keys(
      (out as { properties: Record<string, unknown> }).properties,
    );
    // All three collide to "a_b"; first wins, the others get numeric suffixes.
    // 3 つとも "a_b" に衝突する。最初のものが勝ち、残りには数字の接尾辞が付く。
    expect(keys.sort()).toEqual(['a_b', 'a_b_1', 'a_b_2']);
    expect(keyMap!.size).toBe(3);
  });

  // 【補足】書き換え後の名前が、もともと正しい兄弟キー（foo_bar）と同じにならないこと。
  it('does not collide a sanitized key with an already-valid sibling', () => {
    const schema = {
      type: 'object',
      properties: {
        foo_bar: { type: 'string' },
        'foo:bar': { type: 'string' },
      },
    };
    const { schema: out } = sanitizeMcpInputSchema(schema);
    const keys = Object.keys(
      (out as { properties: Record<string, unknown> }).properties,
    );
    expect(keys).toContain('foo_bar');
    expect(keys).toContain('foo_bar_1');
  });

  it('returns input unchanged when schema has no properties object', () => {
    const schema = { type: 'string' };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(schema);
    expect(out).toBe(schema);
    expect(keyMap).toBeNull();
  });

  // 【補足】properties が無い object スキーマでもゴーストは除去する。元の schema は変更しない（非破壊）。
  it('drops ghost required entries from an object schema without properties', () => {
    const schema = {
      type: 'object',
      required: ['//TODO: Add Field Name 0'],
    };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(
      schema,
      'server/tool',
    );
    expect(out).not.toBe(schema);
    expect((out as { required: string[] }).required).toEqual([]);
    expect(schema.required).toEqual(['//TODO: Add Field Name 0']);
    expect(keyMap).toBeNull();
    expect(runLogger.warn).toHaveBeenCalledOnce();
  });

  it('handles null / non-object inputs defensively', () => {
    expect(sanitizeMcpInputSchema(null)).toEqual({
      schema: null,
      keyMap: null,
    });
    expect(sanitizeMcpInputSchema(undefined)).toEqual({
      schema: undefined,
      keyMap: null,
    });
  });

  // 【補足】API の上限 64 文字を超えるキーは切り詰め、keyMap で元の長い名前へ戻せること。
  it('truncates keys longer than 64 characters', () => {
    const longKey = 'a:' + 'x'.repeat(200);
    const schema = {
      type: 'object',
      properties: { [longKey]: { type: 'string' } },
    };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(schema);
    const keys = Object.keys(
      (out as { properties: Record<string, unknown> }).properties,
    );
    expect(keys[0].length).toBeLessThanOrEqual(64);
    expect(keyMap!.get(keys[0])).toBe(longKey);
  });

  it('preserves an already-valid key even when an earlier invalid sibling sanitizes to the same name', () => {
    // `foo:bar` is iterated first and would otherwise claim `foo_bar`,
    // overwriting the legitimate `foo_bar` that follows.
    // `foo:bar` が先に走査されるので、何もしなければ `foo_bar` を先取りし、
    // 後に続く正当な `foo_bar` を上書きしてしまう。
    const schema = {
      type: 'object',
      properties: {
        'foo:bar': { type: 'string', description: 'invalid' },
        foo_bar: { type: 'integer', description: 'valid' },
      },
    };
    const { schema: out, keyMap } = sanitizeMcpInputSchema(schema);
    const props = (
      out as { properties: Record<string, Record<string, unknown>> }
    ).properties;
    // The valid sibling keeps its slot intact.
    // 正しい兄弟キーは自分の枠をそのまま保つ。
    expect(props['foo_bar']).toEqual({
      type: 'integer',
      description: 'valid',
    });
    // The invalid one is suffixed.
    // 不正だった方に接尾辞が付く。
    expect(props['foo_bar_1']).toEqual({
      type: 'string',
      description: 'invalid',
    });
    expect(keyMap!.get('foo_bar_1')).toBe('foo:bar');
    expect(keyMap!.has('foo_bar')).toBe(false);
  });

  it('keeps suffixed keys within the 64-char limit at extreme collision counts', () => {
    // 200 invalid keys all sanitize to the same long base, forcing
    // suffixes from `_1` up through `_199`.
    // 200 個の不正キーがすべて同じ長い基底名に変換され、`_1` から `_199` までの接尾辞が必要になる。
    // 【補足】接尾辞を足しても 64 文字以内に収まるよう、基底名側を削る必要があることの検証。
    const longBase = 'a' + ':'.repeat(80);
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) {
      properties[`${longBase}#${i}`] = { type: 'string' };
    }
    const { schema: out } = sanitizeMcpInputSchema({
      type: 'object',
      properties,
    });
    const keys = Object.keys(
      (out as { properties: Record<string, unknown> }).properties,
    );
    expect(keys).toHaveLength(200);
    for (const k of keys) {
      expect(k.length).toBeLessThanOrEqual(64);
      expect(k).toMatch(MCP_PROPERTY_KEY_PATTERN);
    }
    // All keys are unique.
    // すべてのキーが一意である。
    expect(new Set(keys).size).toBe(200);
  });
});

// 【補足】ツール実行時、LLM が書き換え後のキー名で渡した引数を元のキー名へ戻す処理の検証。
describe('restoreOriginalArgKeys', () => {
  // 【補足】書き換えが無かったツールでは、コピーせず同じ参照を返す（余計な処理をしない）。
  it('returns args unchanged when keyMap is null or empty', () => {
    const args = { foo: 1 };
    expect(restoreOriginalArgKeys(args, null)).toBe(args);
    expect(restoreOriginalArgKeys(args, new Map())).toBe(args);
  });

  it('reverses sanitized keys back to the original names', () => {
    const keyMap = new Map([
      ['_8_BizyAir_NanoBanana2.prompt', '8:BizyAir_NanoBanana2.prompt'],
      ['_8_BizyAir_NanoBanana2.seed', '8:BizyAir_NanoBanana2.seed'],
    ]);
    const args = {
      '_8_BizyAir_NanoBanana2.prompt': 'hello',
      '_8_BizyAir_NanoBanana2.seed': 42,
    };
    const out = restoreOriginalArgKeys(args, keyMap);
    expect(out).toEqual({
      '8:BizyAir_NanoBanana2.prompt': 'hello',
      '8:BizyAir_NanoBanana2.seed': 42,
    });
  });

  // 【補足】keyMap に無いキー（other）はそのまま残す。
  it('leaves unmapped keys untouched while mapping the known ones', () => {
    const keyMap = new Map([['a_b', 'a:b']]);
    const out = restoreOriginalArgKeys({ a_b: 1, other: 2 }, keyMap);
    expect(out).toEqual({ 'a:b': 1, other: 2 });
  });

  it('returns same reference when no sanitized key appears in args', () => {
    const keyMap = new Map([['a_b', 'a:b']]);
    const args = { other: 1 };
    expect(restoreOriginalArgKeys(args, keyMap)).toBe(args);
  });
});
