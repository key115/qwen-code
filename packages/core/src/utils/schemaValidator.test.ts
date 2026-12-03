/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: schemaValidator.ts（ライブラリ Ajv を包んだ JSON Schema 検証クラス SchemaValidator）の単体テスト。
// SchemaValidator.validate は、LLM が生成したツール呼び出しの引数をツール実行前に検証する
// （packages/core/src/tools/tools.ts の BaseDeclarativeTool など）。LLM は真偽値を "true" という文字列で送るなど
// 型を間違えやすいので、検証失敗時にはスキーマに従って値を「矯正（coercion）」してから再検証する。
// このテストの主な観点:
// - 文字列 → 真偽値 / 数値 / JSON 配列・オブジェクトへの矯正と、矯正してはいけない文字列フィールドの保護
// - 壊れた JSON を受け取ったときに、モデルが自分で直せるような分かりやすいエラーメッセージを返すこと
// - draft-07 / draft-2020-12 など JSON Schema のバージョン対応、compileStrict（ユーザー指定スキーマの厳格検査）
// - コンパイル結果のキャッシュや処理時間の上限（性能の回帰防止）
// 【補足】validate はパラメータオブジェクトを「その場で書き換えて」矯正する（非破壊ではない）点に注意。
import { describe, expect, it, vi } from 'vitest';
import { SchemaValidator } from './schemaValidator.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

// 【補足】debugLogger をモックして、デバッグログの出力を抑えつつ呼び出しを検証できるようにする（vi.hoisted で vi.mock より先に生成）。
const debugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('./debugLogger.js', () => ({
  createDebugLogger: () => debugLogger,
}));

// The compile cache lives as long as the module. A test that builds its
// schemas from names of its own on every attempt, a retry included, meets the
// cache as its first attempt did.
//
// 日本語
// コンパイル結果のキャッシュはモジュールが生きている間ずっと残る。試行のたびに（再試行も含めて）自分専用の名前で
// スキーマを組み立てるテストは、初回の試行と同じ状態でキャッシュに出会う。
// 【補足】probe('x') は呼ぶたびに 'x0', 'x1', … と一意な文字列を返す。description 等に使ってスキーマを一意にし、
// 他のテストや再試行でキャッシュ済みの結果が使われないようにする。
let probes = 0;
const probe = (name: string) => `${name}${probes++}`;

// 【補足】draft-2020-12 のメタスキーマ URI。MCP サーバー（rmcp 製など）がこのバージョンを使うことがある。
const DRAFT_2020 = 'https://json-schema.org/draft/2020-12/schema';

// Schema builders. Each call returns fresh objects: the validator memoizes by
// schema object identity, so fixtures must not share sub-schemas.
// `{ type: 'object', properties }`, plus `required` only when names are given.
//
// 日本語
// スキーマを組み立てるヘルパー。呼ぶたびに新しいオブジェクトを返す: バリデーターはスキーマオブジェクトの
// 同一性（参照）でメモ化するので、テスト用のデータ同士でサブスキーマを共有してはならない。
// `{ type: 'object', properties }` を作り、名前が渡されたときだけ `required` を付ける。
// 【補足】`...(cond && { required })` は、cond が false なら何も展開しない（false のスプレッドは無視される）条件付きプロパティの書き方。
const obj = (properties: Record<string, unknown>, ...required: string[]) => ({
  type: 'object',
  properties,
  ...(required.length > 0 && { required }),
});
// 【補足】arrayOf: items を要素型に持つ配列スキーマ、strings: 文字列配列、anyOf: 型のいずれか、orNull: スキーマ または null。
const arrayOf = (items: unknown) => ({ type: 'array', items });
const strings = () => arrayOf({ type: 'string' });
const anyOf = (...types: string[]) => ({
  anyOf: types.map((type) => ({ type })),
});
const orNull = (schema: unknown) => ({ anyOf: [schema, { type: 'null' }] });

// Validation must pass; returns the params, which it coerces in place.
// （訳）検証が通らなければならない。その場で矯正された params を返す。
// 【補足】`<T>` はジェネリクス（Java の <T> と同じ）。戻り値の型を引数 params の型に合わせる。
const valid = <T>(schema: unknown, params: T): T => {
  expect(SchemaValidator.validate(schema, params)).toBeNull();
  return params;
};
// Validation must fail; returns the params.
// （訳）検証が失敗しなければならない。params を返す。
const invalid = <T>(schema: unknown, params: T): T => {
  expect(SchemaValidator.validate(schema, params)).not.toBeNull();
  return params;
};
// Runs validation (and so the coercion passes) without asserting its result.
// （訳）結果をアサートせずに検証を実行する（そのため矯正の各段階も走る）。
const coerced = <T>(schema: unknown, params: T): T => {
  SchemaValidator.validate(schema, params);
  return params;
};

describe('SchemaValidator', () => {
  // 【補足】validateStrict は矯正を一切行わない厳格な検証。ツール引数ではなくアプリケーションのデータ
  // （設定など）に使うため、'3' を 3 に書き換えてはいけない。値が変更されていないことも確認する。
  it('strictly validates without coercing application data', () => {
    const schema = {
      ...obj({ count: { type: 'integer' } }, 'count'),
      additionalProperties: false,
    };
    const value = { count: '3' };

    expect(SchemaValidator.validateStrict(schema, value)).not.toBeNull();
    expect(value).toEqual({ count: '3' });
    expect(SchemaValidator.validateStrict(schema, { count: 3 })).toBeNull();
  });

  // 【補足】スキーマが無いツールでは、どんな引数も許可する。
  it('should allow any params if schema is undefined', () => {
    expect(SchemaValidator.validate(undefined, { foo: 'bar' })).toBeNull();
  });

  // 【補足】params 自体が null や文字列ならオブジェクトでないとしてエラーにする。
  it.each([
    ['rejects null params', null],
    ['rejects params that are not objects', 'not an object'],
  ])('%s', (_title, params) => {
    expect(
      SchemaValidator.validate(obj({ foo: { type: 'string' } }), params),
    ).toBe('Value of params must be an object');
  });

  // 【補足】JSON Schema 仕様に無い独自キーワード（enum-descriptions）があっても検証エラーにしない。
  // MCP サーバーが提供するスキーマには独自キーワードが含まれることがあるため。
  it('allows schema with extra properties', () => {
    const schema = obj({
      example_enum: {
        type: 'string',
        enum: ['FOO', 'BAR'],
        // enum-descriptions is not part of the JSON schema spec. This test
        // verifies that the validator allows extra keywords like this one.
        // （訳）enum-descriptions は JSON Schema 仕様の一部ではない。このテストは、バリデーターがこのような
        // 追加のキーワードを許容することを確認する。
        'enum-descriptions': ['a foo', 'a bar'],
      },
    });
    valid(schema, { example_enum: 'BAR' });
  });

  // 【補足】未知の format（google-duration など独自形式）があっても、エラーにも console.warn にもならないこと。
  // Ajv は既定で未知の format に警告を出すので、それが抑制されていることを確認する。
  it('allows custom format values', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const schema = {
      description: probe('customFormats'),
      ...obj({
        // See: https://cloud.google.com/docs/discovery/type-format
        // （訳）型と format の一覧はこちらを参照: https://cloud.google.com/docs/discovery/type-format
        duration: { type: 'string', format: 'google-duration' },
        mask: { type: 'string', format: 'google-fieldmask' },
        foo: { type: 'string', format: 'something-totally-custom' },
      }),
    };
    const params = {
      duration: '10s',
      mask: 'foo.bar,biz.baz',
      foo: 'some value',
    };
    try {
      expect(SchemaValidator.validate(schema, params)).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // 【補足】既知の format（date など、ajv-formats が提供）は実際に値を検査する。
  it('allows valid values for known formats', () => {
    valid(obj({ today: { type: 'string', format: 'date' } }), {
      today: '2025-04-08',
    });
  });

  it('rejects invalid values for known formats', () => {
    invalid(obj({ today: { type: 'string', format: 'date' } }), {
      today: 'this is not a date',
    });
  });

  // 【補足】文字列の "true" / "false"（大文字小文字は問わない）を、スキーマで boolean とされた場所でだけ真偽値に矯正する。
  describe('boolean string coercion', () => {
    const booleanSchema = obj(
      { is_background: { type: 'boolean' } },
      'is_background',
    );

    it.each([
      ['should coerce string "true" to boolean true', 'true', true],
      ['should coerce string "True" to boolean true', 'True', true],
      ['should coerce string "TRUE" to boolean true', 'TRUE', true],
      ['should coerce string "false" to boolean false', 'false', false],
      ['should coerce string "False" to boolean false', 'False', false],
      ['should coerce string "FALSE" to boolean false', 'FALSE', false],
      ['should pass through actual boolean values unchanged', true, true],
    ])('%s', (_title, input, expected) => {
      expect(valid(booleanSchema, { is_background: input }).is_background).toBe(
        expected,
      );
    });

    // 【補足】入れ子のオブジェクト内の boolean は矯正されるが、string 型のフィールド（name, old_string など）や
    // boolean と string の両方を許す anyOf のフィールド（value）は、文字列のまま残ること。
    // 例えば編集ツールの old_string: 'true' が真偽値に化けると、ファイル編集が壊れてしまう。
    it('coerces nested booleans while preserving accepted string fields', () => {
      const schema = obj({
        options: obj({ enabled: { type: 'boolean' } }),
        name: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        value: anyOf('boolean', 'string'),
        is_active: { type: 'boolean' },
      });
      expect(
        valid(schema, {
          options: { enabled: 'true' },
          name: 'trueman',
          old_string: 'true',
          new_string: 'false',
          value: 'false',
          is_active: 'false',
        }),
      ).toEqual({
        options: { enabled: true },
        name: 'trueman',
        old_string: 'true',
        new_string: 'false',
        value: 'false',
        is_active: false,
      });
    });

    it('should coerce string booleans inside arrays of booleans', () => {
      const schema = obj({ flags: arrayOf({ type: 'boolean' }) }, 'flags');
      const params = valid(schema, { flags: ['true', 'false', 'true'] });
      expect(params.flags).toEqual([true, false, true]);
    });
  });

  // 【補足】LLM が配列やオブジェクトを JSON 文字列として送ってくる（例: urls: '["https://…"]'）場合に、
  // スキーマが配列/オブジェクトを要求している場所でだけ JSON.parse して矯正する。
  describe('stringified JSON value coercion', () => {
    // 【補足】data は string も許す anyOf なので文字列のまま（矯正しない）。それ以外は配列・オブジェクトに変換される。
    it('parses accepted array/object forms and preserves accepted strings', () => {
      const schema = obj({
        urls: { ...orNull(strings()), default: null },
        config: orNull(obj({ key: { type: 'string' } })),
        items: { oneOf: [arrayOf({ type: 'integer' }), { type: 'null' }] },
        data: { anyOf: [{ type: 'string' }, strings()] },
        plain: strings(),
      });
      expect(
        valid(schema, {
          urls: '["https://example.com"]',
          config: '{"key":"value"}',
          items: '[1, 2, 3]',
          data: '["hello"]',
          plain: '["https://example.com"]',
        }),
      ).toEqual({
        urls: ['https://example.com'],
        config: { key: 'value' },
        items: [1, 2, 3],
        data: '["hello"]',
        plain: ['https://example.com'],
      });
    });

    // 【補足】JSON として解析できない文字列は矯正せず、元の値のまま検証エラーにする。
    it.each(['[not valid json', 'hello world'])(
      'rejects invalid JSON input unchanged: %s',
      (urls) => {
        expect(
          invalid(obj({ urls: orNull(strings()) }, 'urls'), { urls }),
        ).toEqual({ urls });
      },
    );

    // 【補足】壊れた JSON 文字列を受け取ったとき、エラーメッセージで「どのパスの値が、何文字目で JSON として不正か」
    // を伝え、「JSON の構文を直して配列として送れ」と指示する。モデルが次の試行で自己修正できるようにするため。
    // 一方、入力の中身（raw_value など）はメッセージに含めない（巨大な入力や機密情報をそのまま反復しないため）。
    it('points at the syntax error when a string holds broken JSON', () => {
      // An array of objects with one bracket too many, passed on as a string.
      // （訳）括弧が 1 つ多いオブジェクトの配列を、文字列として渡したもの。
      const docs =
        '\n[{"pages": [1], "fields": {"a": {"raw_value": "x"}]}, "issues": []}]\n';
      const error = SchemaValidator.validate(
        obj({ docs: arrayOf(obj({ pages: arrayOf({ type: 'integer' }) })) }),
        { docs },
      );
      expect(error).toContain(
        'params/docs arrived as a string whose text is not valid JSON at position 50',
      );
      expect(error).not.toContain('raw_value');
      expect(error).toContain(
        'Fix the JSON syntax and send it as a JSON array',
      );
    });

    // 【補足】JSON.parse のエラーメッセージは入力の一部を含むことがある。入力自体に "position 5" のような
    // 文字列が含まれていても、それを誤って位置情報として拾わず、位置を報告しないこと。
    it.each(['[oops at position 5]', '[oops\n at position 999]'])(
      'does not take the error position from echoed input: %s',
      (docs) => {
        const error = SchemaValidator.validate(obj({ docs: strings() }), {
          docs,
        });
        expect(error).toContain(
          'arrived as a string whose text is not valid JSON',
        );
        expect(error).not.toContain('oops');
        expect(error).not.toContain('position');
        expect(error).toContain(
          'Fix the JSON syntax and send it as a JSON array',
        );
      },
    );

    // 【補足】入れ子のパス（params/outer/config）で、anyOf の中であっても、同じ説明を 1 回だけ出すこと（重複しない）。
    it('names a nested path once, even under anyOf', () => {
      const error = SchemaValidator.validate(
        obj({ outer: obj({ config: orNull(obj({ key: {} })) }) }),
        { outer: { config: '{"key": 1,}' } },
      );
      expect(error).toContain(
        'params/outer/config arrived as a string whose text is not valid JSON',
      );
      expect(error?.split('arrived as a string')).toHaveLength(2);
      expect(error).toContain('send it as a JSON object, not as a string');
    });

    // 【補足】anyOf の選択肢が配列とオブジェクトで分かれている場合、最初の選択肢の型（配列）を決め打ちせず、
    // 「JSON 配列またはオブジェクトとして送れ」と両方を案内する。
    it('does not pick the first JSON type from a failed anyOf', () => {
      const schema = {
        anyOf: [
          obj({ docs: strings(), mode: { const: 'list' } }, 'docs', 'mode'),
          obj(
            { docs: obj({ field: {} }), mode: { const: 'record' } },
            'docs',
            'mode',
          ),
        ],
      };
      const error = SchemaValidator.validate(schema, {
        docs: '{"field": 1,}',
        mode: 'record',
      });
      expect(error?.split('arrived as a string')).toHaveLength(2);
      expect(error).toContain('send it as a JSON array or object');
    });

    // 【補足】type: ['object', 'array'] のように type キーワード自体が両方を許す場合も、両方の型を案内する。
    it('reports both JSON types when the type keyword allows either', () => {
      const error = SchemaValidator.validate(
        obj({ docs: { type: ['object', 'array'] } }),
        { docs: '{"field": 1,}' },
      );
      expect(error).toContain('send it as a JSON array or object');
    });

    // 【補足】別の選択肢（mode: 'text'）なら文字列のままで受理される場合は、「構造化された値を要求する選択肢が
    // 該当するなら」という条件付きの案内にする。実際に mode: 'text' を付ければ検証は通る。
    it('makes the hint conditional when another alternative accepts the string', () => {
      const schema = {
        definitions: { list: obj({ docs: strings() }, 'docs') },
        anyOf: [
          obj(
            { docs: { type: 'string' }, mode: { const: 'text' } },
            'docs',
            'mode',
          ),
          { $ref: '#/definitions/list' },
        ],
      };
      const docs = '[raw text]';
      const error = SchemaValidator.validate(schema, { docs });
      expect(error).toContain("must have required property 'mode'");
      expect(error).toContain(
        'If the schema alternative requiring a structured value applies, fix the JSON syntax',
      );
      expect(
        SchemaValidator.validate(schema, { docs, mode: 'text' }),
      ).toBeNull();
    });

    // 【補足】プロパティ名に / や ~ を含む場合、パスは JSON Pointer の規則でエスケープされる（/ → ~1, ~ → ~0）。
    it('finds broken JSON at an escaped property path', () => {
      expect(
        SchemaValidator.validate(obj({ 'a/b~c': strings() }), {
          'a/b~c': '[1,',
        }),
      ).toContain('params/a~1b~0c arrived as a string');
    });

    // 【補足】配列ではなくオブジェクトのフィールドでも、位置と「JSON オブジェクトとして送れ」という案内を出す。
    it('points at the syntax error for a plain object field', () => {
      const error = SchemaValidator.validate(obj({ config: obj({}) }), {
        config: '{"key": 1,}',
      });
      expect(error).toContain(
        'params/config arrived as a string whose text is not valid JSON at position 10',
      );
      expect(error).toContain('send it as a JSON object');
    });

    // 【補足】位置は UTF-16 のコードユニット単位（JS の文字列インデックス）で報告する。😀 は 2 単位なので位置 6。
    it('reports the UTF-16 offset after an astral character', () => {
      const docs = '["😀" 1]';
      const error = SchemaValidator.validate(obj({ docs: strings() }), {
        docs,
      });
      expect(error).toContain(
        'at position 6 in the trimmed text (zero-based UTF-16 offset)',
      );
      expect(error).not.toContain('😀');
    });

    // 【補足】[ や { で始まらない文字列（JSON らしくない）には追加の説明を付けず、通常のエラーだけを返す。
    it('adds nothing for strings that do not start like JSON', () => {
      expect(
        SchemaValidator.validate(obj({ urls: strings() }), {
          urls: 'hello world',
        }),
      ).toBe('params/urls must be array');
    });
  });

  // 【補足】数値の文字列（'3', '5.5', '-10'）を、スキーマで integer / number とされた場所でだけ数値に矯正する。
  describe('numeric string coercion', () => {
    // 【補足】string も許す anyOf（value）や string 型（name）は文字列のまま。'3.0' は integer として 3 に矯正される。
    it('coerces numeric fields, nested objects and arrays without changing strings', () => {
      const schema = obj({
        depth: { type: 'integer' },
        timeout: { type: 'number' },
        offset: { type: 'integer' },
        value: anyOf('string', 'integer'),
        options: obj({ retries: { type: 'integer' } }),
        actual: { type: 'integer' },
        name: { type: 'string' },
        count: { type: 'integer' },
        decimal: anyOf('integer', 'number'),
        whole: { type: 'integer' },
        ports: arrayOf({ type: 'integer' }),
      });
      expect(
        valid(schema, {
          depth: '3',
          timeout: '5.5',
          offset: '-10',
          value: '42',
          options: { retries: '3' },
          actual: 3,
          name: '42',
          count: '7',
          decimal: '5.5',
          whole: '3.0',
          ports: ['8080', '3000'],
        }),
      ).toEqual({
        depth: 3,
        timeout: 5.5,
        offset: -10,
        value: '42',
        options: { retries: 3 },
        actual: 3,
        name: '42',
        count: 7,
        decimal: 5.5,
        whole: 3,
        ports: [8080, 3000],
      });
    });

    // 【補足】draft-2020-12 のスキーマ（MCP サーバーが使う）でも数値の矯正が働くこと。
    it('should work with draft-2020-12 schema (MCP servers)', () => {
      expect(
        valid(
          { $schema: DRAFT_2020, ...obj({ time: { type: 'number' } }) },
          { time: '5' },
        ),
      ).toEqual({ time: 5 });
    });

    // 【補足】数値でない文字列や、integer 型に対する小数の文字列は矯正せず、元のまま検証エラーにする。
    it.each(['abc', '5.5'])(
      'rejects non-integer input unchanged: %s',
      (count) => {
        expect(
          invalid(obj({ count: { type: 'integer' } }, 'count'), { count }),
        ).toEqual({ count });
      },
    );
  });

  // 【補足】$schema で指定された JSON Schema のバージョンに応じて、適切な Ajv インスタンスで検証すること。
  describe('JSON Schema version support', () => {
    it('validates draft-2020-12 properties, nested objects and nullable unions', () => {
      const schema = {
        $schema: DRAFT_2020,
        ...obj(
          {
            url: { type: 'string' },
            count: { type: 'integer' },
            config: obj({ enabled: { type: 'boolean' } }),
            urls: { ...orNull(strings()), default: null },
          },
          'url',
          'count',
        ),
      };
      valid(schema, {
        url: 'https://example.com',
        count: 42,
        config: { enabled: true },
        urls: ['https://example.com'],
      });
      valid(schema, { url: 'https://example.com', count: 42, urls: null });
      valid(schema, { url: 'https://example.com', count: 42 });
      invalid(schema, { url: 'https://example.com', count: 'not a number' });
    });

    it('should support JSON Schema draft-07 (default)', () => {
      const schema = {
        $schema: 'http://json-schema.org/draft-07/schema#',
        ...obj({ name: { type: 'string' } }, 'name'),
      };
      valid(schema, { name: 'test' });
    });

    // 【補足】prefixItems（配列の位置ごとの型指定）は 2020-12 にしか無いキーワード。
    it('should support 2020-12 specific keywords like prefixItems', () => {
      const schema = {
        $schema: DRAFT_2020,
        type: 'array',
        prefixItems: [{ type: 'string' }, { type: 'integer' }],
      };
      valid(schema, ['hello', 42]);
    });

    it('should gracefully handle unsupported schema versions', () => {
      // draft-2019-09 is not supported by Ajv by default: validation is skipped
      // and returns null (graceful degradation).
      // （訳）draft-2019-09 は Ajv の既定ではサポートされていない: 検証はスキップされ null を返す（緩やかな劣化）。
      // 【補足】未対応のスキーマでツールが一切使えなくなるより、検証を諦めて実行させる方を選んでいる。
      const schema = {
        $schema: 'https://json-schema.org/draft/2019-09/schema',
        ...obj({ value: { type: 'string' } }),
      };
      valid(schema, { value: 'test' });
    });
  });

  // 【補足】compileStrict: ユーザーが指定したスキーマ（CLI の --json-schema など。packages/cli/src/config/config.ts）を
  // 厳格モードでコンパイルし、問題があればエラー文字列、無ければ null を返す。
  // ツール引数用の validate は寛容だが、こちらはユーザーのタイプミスを早期に知らせるために厳しくする。
  describe('compileStrict', () => {
    const expectCompiles = (schema: unknown) =>
      expect(SchemaValidator.compileStrict(schema)).toBeNull();

    it('returns null for a simple valid schema', () => {
      expectCompiles(obj({ foo: { type: 'string' } }));
    });

    it('returns null for draft-2020-12 schemas', () => {
      expectCompiles({ $schema: DRAFT_2020, type: 'object' });
    });

    it('returns null for empty object schema', () => {
      expectCompiles({});
    });

    it('returns an error string when type keyword has an illegal value', () => {
      const err = SchemaValidator.compileStrict({ type: 42 });
      expect(err).not.toBeNull();
      expect(typeof err).toBe('string');
    });

    it('returns a descriptive error when schema is not an object', () => {
      expect(SchemaValidator.compileStrict(null)).toMatch(/JSON object/);
      expect(SchemaValidator.compileStrict(undefined)).toMatch(/JSON object/);
      expect(SchemaValidator.compileStrict('a string')).toMatch(/JSON object/);
    });

    it('rejects arrays even though typeof === "object"', () => {
      // Arrays satisfy `typeof === 'object'` but are not valid JSON Schema
      // root values; the prior guard accepted them and let the misleading
      // error surface from Ajv much later.
      // （訳）配列は `typeof === 'object'` を満たすが、JSON Schema のルートの値としては不正である。以前のガードは
      // 配列を受け入れてしまい、紛らわしいエラーがずっと後で Ajv から出てきていた。
      expect(SchemaValidator.compileStrict([])).toMatch(/JSON object/);
      expect(SchemaValidator.compileStrict([{ type: 'string' }])).toMatch(
        /JSON object/,
      );
    });

    it('flags unknown keywords (typos) under strict mode', () => {
      // The shared SchemaValidator.validate is intentionally lenient
      // (`strictSchema: false`) so MCP-style custom keywords don't break
      // runtime validation. compileStrict is the explicit user-supplied
      // surface and should NOT swallow typos like `propertees`.
      //
      // 日本語
      // 共有の SchemaValidator.validate は、MCP 風の独自キーワードで実行時の検証が壊れないよう、意図的に寛容
      // （`strictSchema: false`）にしている。compileStrict はユーザーが明示的に指定する面なので、
      // `propertees` のようなタイプミスを握りつぶしてはならない。
      const err = SchemaValidator.compileStrict({
        type: 'object',
        propertees: { foo: { type: 'string' } },
      });
      expect(err).not.toBeNull();
      expect(err).toMatch(/propert/i);
    });

    it('accepts type-union arrays under allowUnionTypes', () => {
      // Strict mode rejects `type: ["a","b"]` by default; we opt in via
      // allowUnionTypes because spec-valid type unions are common in
      // real-world schemas (e.g. nullable fields). Without this, a
      // schema like `{type:["object","null"]}` would have failed at
      // CLI parse time even though it's valid JSON Schema.
      //
      // 日本語
      // 厳格モードは既定で `type: ["a","b"]` を拒否する。仕様上有効な型の和集合は実際のスキーマでよく使われる
      // （例: null 許容のフィールド）ので、allowUnionTypes で受け入れるようにしている。これが無いと、
      // `{type:["object","null"]}` のようなスキーマが、有効な JSON Schema なのに CLI の解析時点で失敗してしまう。
      expectCompiles(obj({ x: { type: ['string', 'number'] } }));
      expectCompiles({ type: ['object', 'null'] });
    });

    it('accepts spec-valid schemas that Ajv `strict: true` would reject', () => {
      // The previous `strict: true` setting enabled lint rules beyond
      // JSON-Schema validity (strictRequired / strictTypes /
      // validateFormats), which rejected real-world spec-valid schemas
      // and broke `--json-schema` for legitimate users.
      //
      // 日本語
      // 以前の `strict: true` 設定は、JSON Schema としての妥当性を超えたリントルール（strictRequired / strictTypes /
      // validateFormats）を有効にしており、実際に使われる仕様上有効なスキーマを拒否して、正当な利用者の
      // `--json-schema` を壊していた。

      // strictRequired: required without listing in properties.
      // （訳）strictRequired: properties に列挙されていない required。
      expectCompiles({ type: 'object', required: ['answer'] });
      // strictTypes: nested const/enum without explicit type.
      // （訳）strictTypes: 明示的な type が無い入れ子の const / enum。
      expectCompiles(obj({ mode: { enum: ['a', 'b'] } }));
      // validateFormats: unknown custom format string.
      // （訳）validateFormats: 未知の独自 format 文字列。
      expectCompiles(obj({ id: { type: 'string', format: 'snowflake-id' } }));
    });

    it('accepts the draft-2020-12 URI with a trailing `#` fragment', () => {
      // Both `…/schema` and `…/schema#` reference the same meta-schema;
      // exact-equality on the canonical URI rejected the trailing-`#`
      // form, falling back to the draft-07 Ajv and surfacing as
      // `no schema with key or ref ...`. Real schemas in the wild
      // include the `#` because spec examples often do.
      //
      // 日本語
      // `…/schema` と `…/schema#` はどちらも同じメタスキーマを指す。正規の URI との完全一致で判定していたため
      // 末尾 `#` 付きの形が拒否され、draft-07 用の Ajv にフォールバックして `no schema with key or ref ...` として
      // 表に出ていた。仕様の例がしばしば `#` を付けているため、実際のスキーマにも `#` が含まれる。
      expectCompiles({
        $schema: `${DRAFT_2020}#`,
        ...obj({ foo: { type: 'string' } }),
      });
    });
  });

  // 【補足】compileStrict のオプション allowMatchingProperties: properties と patternProperties が同じキー
  // （foo と ^f）に一致する重複は、Ajv の厳格モードでは既定でエラーになる。オプションで許可できることを確認する。
  describe('compileStrict allowMatchingProperties', () => {
    const overlapping = {
      type: 'object',
      properties: { foo: { type: 'string' } },
      patternProperties: { '^f': { minLength: 1 } },
    };

    it('keeps refusing the overlap by default', () => {
      expect(SchemaValidator.compileStrict(overlapping)).toContain(
        'allowMatchingProperties',
      );
    });

    // 【補足】重複は許可しても、他の厳格チェック（未知キーワード propertees の検出）は有効なまま。
    it('accepts the overlap when asked, keeping the other strict checks', () => {
      expect(
        SchemaValidator.compileStrict(overlapping, {
          allowMatchingProperties: true,
        }),
      ).toBeNull();
      expect(
        SchemaValidator.compileStrict(
          { ...overlapping, propertees: {} },
          { allowMatchingProperties: true },
        ),
      ).toContain('propertees');
    });
  });

  // 【補足】compileIsolated: 共有の Ajv インスタンスとは別の、独立したインスタンスでスキーマをコンパイルする。
  // workflow-schema.ts（packages/core/src/agents/runtime/）から使われ、コンパイルできないスキーマを黙って
  // スキップせず { error } として報告し、成功時は validate 関数を返す。
  describe('compileIsolated', () => {
    // 【補足】validate() はコンパイルできないスキーマ（type: 42）を検証スキップ（null）にするが、
    // compileIsolated はエラーとして報告する。
    it('reports a schema that does not compile instead of skipping it', () => {
      expect(SchemaValidator.validate({ type: 42 }, {})).toBeNull();
      expect(SchemaValidator.compileIsolated({ type: 42 })).toEqual({
        error: expect.stringContaining('type'),
      });
    });

    it.each([null, [], 'object'])(
      'refuses the non-object schema %j',
      (schema) => {
        expect(SchemaValidator.compileIsolated(schema)).toEqual({
          error: 'schema must be a JSON object',
        });
      },
    );

    // 【補足】$async（非同期検証）スキーマは同期で結果を返せないので拒否する。
    it('refuses an asynchronous schema', () => {
      expect(
        SchemaValidator.compileIsolated({ $async: true, type: 'object' }),
      ).toEqual({ error: 'asynchronous schemas ($async) are not supported' });
    });

    // 【補足】独立コンパイルした validate も、共有の validate() と全く同じ矯正（'true' → true、'2' → 2）と
    // エラーメッセージになることを確認する。
    it('validates with the same coercion and messages as validate()', () => {
      const schema = {
        type: 'object',
        properties: {
          flag: { type: 'boolean' },
          count: { type: 'integer' },
        },
        required: ['count'],
      };
      const compiled = SchemaValidator.compileIsolated(schema);
      if (compiled.error !== undefined) throw new Error(compiled.error);
      const isolatedData: Record<string, unknown> = {
        flag: 'true',
        count: '2',
      };
      const sharedData: Record<string, unknown> = { flag: 'true', count: '2' };
      expect(compiled.validate(isolatedData)).toBeNull();
      expect(SchemaValidator.validate(schema, sharedData)).toBeNull();
      expect(isolatedData).toEqual(sharedData);
      expect(compiled.validate({})).toBe(SchemaValidator.validate(schema, {}));
      expect(compiled.validate(null)).toBe('Value of params must be an object');
    });

    // 【補足】共有の Ajv インスタンスがすでに同じ $id のスキーマを登録済みでも、独立インスタンス側では
    // 新しいスキーマ（required: ['b']）の内容で検証されること（古い登録内容を誤って使わない）。
    it('enforces a schema whose $id the shared validator already holds', () => {
      const id = 'https://example.com/schemas/isolated-taken-id.json';
      expect(
        SchemaValidator.validate(
          { $id: id, type: 'object', required: ['a'] },
          {},
        ),
      ).toContain("'a'");
      const compiled = SchemaValidator.compileIsolated({
        $id: id,
        type: 'object',
        required: ['b'],
      });
      if (compiled.error !== undefined) throw new Error(compiled.error);
      expect(compiled.validate({})).toContain("'b'");
    });

    // 【補足】$schema が 2020-12 なら 2020-12 用のコンパイラを選ぶ（prefixItems が効く）。
    it('selects the draft-2020-12 compiler from $schema', () => {
      const compiled = SchemaValidator.compileIsolated({
        $schema: 'https://json-schema.org/draft/2020-12/schema#',
        type: 'object',
        properties: {
          pair: { type: 'array', prefixItems: [{ type: 'string' }] },
        },
      });
      if (compiled.error !== undefined) throw new Error(compiled.error);
      expect(compiled.validate({ pair: ['a'] })).toBeNull();
      expect(compiled.validate({ pair: [{}] })).toContain('pair');
    });
  });

  // 【補足】string 型のフィールドに数値・真偽値・BigInt が来た場合、文字列に変換する矯正。
  // integer 型など文字列以外のフィールドや、入れ子オブジェクトの boolean はそのまま。
  describe('non-string to string coercion', () => {
    it('converts scalar string fields and preserves strings and numeric siblings', () => {
      const schema = obj({
        integer: { type: 'string' },
        float: { type: 'string' },
        yes: { type: 'string' },
        no: { type: 'string' },
        text: { type: 'string' },
        big: { type: 'string' },
        count: { type: 'integer' },
        options: obj({
          label: { type: 'string' },
          enabled: { type: 'boolean' },
        }),
      });
      expect(
        valid(schema, {
          integer: 123,
          float: 3.14,
          yes: true,
          no: false,
          text: 'original',
          big: BigInt(9007199254740991),
          count: 42,
          options: { label: 42, enabled: true },
        }),
      ).toEqual({
        integer: '123',
        float: '3.14',
        yes: 'true',
        no: 'false',
        text: 'original',
        big: '9007199254740991',
        count: 42,
        options: { label: '42', enabled: true },
      });
    });

    // 【補足】オブジェクト・配列・null・NaN・Infinity は文字列にしても意味が無い（'[object Object]' 等になる）ので
    // 矯正せず、元の値のまま検証エラーにする。structuredClone で元の値を複製して渡し、変更が無いことを比較する。
    it.each([
      ['object', { x: 1 }],
      ['array', [1, 2, 3]],
      ['null', null],
      ['NaN', NaN],
      ['Infinity', Infinity],
    ])('rejects %s string-field input unchanged', (_label, value) => {
      expect(
        invalid(obj({ value: { type: 'string' } }), {
          value: structuredClone(value),
        }),
      ).toEqual({ value });
    });

    // 【補足】文字列配列の要素が数値・真偽値なら文字列に矯正する。bad_field が数値でないため検証全体は失敗するが、
    // 矯正自体は適用されていることを確認する（validate はその場で書き換える）。
    it('should coerce primitives in string arrays', () => {
      const arraySchema = obj(
        { tags: strings(), bad_field: { type: 'number' } },
        'tags',
        'bad_field',
      );
      expect(
        invalid(arraySchema, {
          tags: [1, 2.5, true],
          bad_field: 'not_a_number',
        }),
      ).toEqual({ tags: ['1', '2.5', 'true'], bad_field: 'not_a_number' });
    });
  });

  // 【補足】enum・const・文字列配列・中身の型指定が無いオブジェクトの値は、"true" のような文字列でも真偽値に矯正しない。
  // スキーマが boolean を要求していない場所を勝手に書き換えないことが重要。
  describe('schema-aware boolean coercion', () => {
    it('preserves enum, const, string arrays and unconstrained object values', () => {
      const schema = obj(
        {
          status: { enum: ['active', 'true', 'false'] },
          answer: { const: 'true' },
          tags: strings(),
          config: { type: 'object' },
          count: { type: 'number' },
        },
        'count',
      );
      const params = {
        status: 'true',
        answer: 'true',
        tags: ['active', 'True', 'false'],
        config: { name: 'True', mode: 'false' },
      };
      expect(invalid(schema, params)).toEqual({
        status: 'true',
        answer: 'true',
        tags: ['active', 'True', 'false'],
        config: { name: 'True', mode: 'false' },
      });
    });
  });

  // 【補足】入れ子のオブジェクト内でも、JSON 文字列の配列を矯正する。
  describe('nested stringified JSON coercion', () => {
    it('should coerce stringified array in nested objects', () => {
      const schema = obj({ outer: obj({ inner: orNull(strings()) }) });
      expect(
        valid(schema, { outer: { inner: '["url"]' } }).outer.inner,
      ).toEqual(['url']);
    });
  });

  // 【補足】allOf / anyOf / oneOf などの合成キーワード（composition）の中を辿って型を判断し、矯正すること。
  // 例: allOf: [anyOf('string', 'integer')] の accepted は integer も許すので 42 のまま、nested は string だけなので '42'。
  describe('composition keyword recursion', () => {
    it('resolves composed scalar types, nested objects and object arrays', () => {
      const schema = obj({
        name: { allOf: [{ type: 'string' }] },
        flag: { allOf: [{ type: 'boolean' }] },
        accepted: { allOf: [anyOf('string', 'integer')] },
        nested: { allOf: [anyOf('string')] },
        config: { allOf: [obj({ enabled: { type: 'boolean' } })] },
        nullable: orNull(obj({ label: { type: 'string' } })),
        items: arrayOf({ allOf: [obj({ enabled: { type: 'boolean' } })] }),
        data: { allOf: [obj({ tags: orNull(strings()) })] },
        json: { allOf: [strings()] },
      });
      expect(
        valid(schema, {
          name: 42,
          flag: 'true',
          accepted: 42,
          nested: 42,
          config: { enabled: 'true' },
          nullable: { label: 42 },
          items: [{ enabled: 'true' }, { enabled: 'false' }],
          data: { tags: '["a","b"]' },
          json: '["x","y"]',
        }),
      ).toEqual({
        name: '42',
        flag: true,
        accepted: 42,
        nested: '42',
        config: { enabled: true },
        nullable: { label: '42' },
        items: [{ enabled: true }, { enabled: false }],
        data: { tags: ['a', 'b'] },
        json: ['x', 'y'],
      });
    });
  });

  // 【補足】integer と string の両方を許すフィールドに数値が来たら、文字列に矯正しない（どの矯正段階でも保持）。
  describe('accepted numeric union values', () => {
    it('preserves integer and number subtypes through all coercion passes', () => {
      const schema = obj(
        {
          integer: anyOf('integer', 'string'),
          number: anyOf('number', 'string'),
          one: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
          vals: arrayOf(anyOf('number', 'string')),
          bad_field: { type: 'number' },
        },
        'bad_field',
      );
      expect(
        invalid(schema, {
          integer: 42,
          number: 42,
          one: 42,
          vals: [1, 2, 3],
          bad_field: 'not_a_number',
        }),
      ).toEqual({
        integer: 42,
        number: 42,
        one: 42,
        vals: [1, 2, 3],
        bad_field: 'not_a_number',
      });
    });
  });

  // 【補足】fixBooleanValues（真偽値の矯正段階）が配列の中まで処理すること。
  // bad_field で検証を必ず失敗させ、矯正処理が走るようにしている（初回の検証が通ると矯正は行われない）。
  describe('fixBooleanValues with arrays', () => {
    it('should coerce primitives in boolean arrays', () => {
      const schema = obj(
        { flags: arrayOf({ type: 'boolean' }), bad_field: { type: 'number' } },
        'bad_field',
      );
      const params = coerced(schema, {
        flags: ['true', 'false', 'True'],
        bad_field: 'not_a_number',
      });
      expect(params.flags).toEqual([true, false, true]);
    });

    it('should coerce booleans in arrays of objects', () => {
      const schema = obj(
        {
          items: arrayOf(obj({ enabled: { type: 'boolean' } })),
          bad_field: { type: 'number' },
        },
        'bad_field',
      );
      const params = coerced(schema, {
        items: [{ enabled: 'true' }, { enabled: 'false' }],
        bad_field: 'not_a_number',
      });
      expect(params.items).toEqual([{ enabled: true }, { enabled: false }]);
    });

    it('should preserve string "true"/"false" in arrays whose items also accept string', () => {
      // items schema accepts boolean AND string → a string element of
      // "true"/"false" is legitimate and must not be coerced to a boolean.
      // Mirrors the scalar-field guard; covers the uniform-items path.
      //
      // 日本語
      // items のスキーマは boolean と string の両方を受け付ける → "true"/"false" という文字列の要素は正当であり、
      // 真偽値に矯正してはならない。スカラーのフィールドに対するガードと対になり、要素が一様な items の経路をカバーする。
      const schema = obj(
        {
          values: arrayOf(anyOf('boolean', 'string')),
          flags: arrayOf({ type: 'boolean' }),
        },
        'values',
        'flags',
      );
      const params = valid(schema, {
        values: ['true', 'false'],
        flags: ['true', 'false'],
      });
      // values accept string → strings preserved.
      // （訳）values は string を受け付ける → 文字列のまま保持される。
      expect(params.values).toEqual(['true', 'false']);
      // flags are boolean-only → still coerced.
      // （訳）flags は boolean だけ → 引き続き矯正される。
      expect(params.flags).toEqual([true, false]);
    });

    it('should preserve string "true"/"false" in tuple elements that also accept string', () => {
      // prefixItems tuple where position 0 accepts boolean AND string → a
      // string element of "true"/"false" there must not be coerced, while
      // position 1 (boolean-only) is still coerced. Covers the per-element
      // (prefixItems) path. bad_field forces initial validation to fail so the
      // coercion pass runs and walks prefixItems.
      //
      // 日本語
      // 位置 0 が boolean と string の両方を受け付ける prefixItems のタプル → そこにある "true"/"false" の文字列要素は
      // 矯正してはならず、位置 1（boolean のみ）は引き続き矯正される。要素ごとの（prefixItems の）経路をカバーする。
      // bad_field で初回の検証を失敗させ、矯正処理が走って prefixItems を辿るようにする。
      const schema = obj(
        {
          pair: {
            type: 'array',
            prefixItems: [anyOf('boolean', 'string'), { type: 'boolean' }],
          },
          bad_field: { type: 'integer' },
        },
        'pair',
        'bad_field',
      );
      const params = coerced(schema, {
        pair: ['false', 'false'],
        bad_field: 'not_a_number',
      });
      // Position 0 accepts string → preserved; position 1 is boolean-only → coerced.
      // （訳）位置 0 は string を受け付ける → 保持。位置 1 は boolean のみ → 矯正。
      expect(params.pair).toEqual(['false', false]);
    });
  });

  // 【補足】fixStringifiedJsonValues（JSON 文字列の矯正段階）がオブジェクトの配列の中まで処理すること。
  describe('fixStringifiedJsonValues with arrays', () => {
    it('should coerce stringified JSON in arrays of objects', () => {
      const schema = obj({ items: arrayOf(obj({ tags: orNull(strings()) })) });
      const params = valid(schema, {
        items: [{ tags: '["a","b"]' }, { tags: '["c"]' }],
      });
      expect(params.items).toEqual([{ tags: ['a', 'b'] }, { tags: ['c'] }]);
    });
  });

  // 【補足】$ref（#/definitions/… や #/$defs/… への参照）を解決してから型を判断し、矯正すること。
  // 参照が 2 段・3 段と連鎖していても最終的な型まで辿る。
  describe('$ref resolution', () => {
    it('coerces scalar and nested values through definitions, $defs and ref chains', () => {
      const schema = {
        ...obj({
          name: { $ref: '#/definitions/NameProp' },
          flag: { $ref: '#/$defs/FlagProp' },
          urls: { $ref: '#/definitions/UrlsProp' },
          config: { $ref: '#/$defs/Config' },
          settings: { $ref: '#/definitions/Settings' },
          data: { $ref: '#/$defs/Data' },
          twoHops: { $ref: '#/$defs/A' },
          threeHops: { $ref: '#/$defs/B' },
        }),
        definitions: {
          NameProp: { type: 'string' },
          UrlsProp: orNull(strings()),
          Settings: obj({ label: { type: 'string' } }),
        },
        $defs: {
          FlagProp: { type: 'boolean' },
          Config: obj({ enabled: { type: 'boolean' } }),
          Data: obj({ tags: orNull(strings()) }),
          A: { $ref: '#/definitions/NameProp' },
          B: { $ref: '#/$defs/C' },
          C: { $ref: '#/$defs/FlagProp' },
        },
      };
      expect(
        valid(schema, {
          name: 42,
          flag: 'true',
          urls: '["https://example.com"]',
          config: { enabled: 'true' },
          settings: { label: 42 },
          data: { tags: '["a","b"]' },
          twoHops: 42,
          threeHops: 'true',
        }),
      ).toEqual({
        name: '42',
        flag: true,
        urls: ['https://example.com'],
        config: { enabled: true },
        settings: { label: '42' },
        data: { tags: ['a', 'b'] },
        twoHops: '42',
        threeHops: true,
      });
    });

    it('should handle unresolvable $ref gracefully', () => {
      const schema = obj({ val: { $ref: '#/definitions/MissingDef' } });
      // Unresolvable $ref — coercion should be skipped, not crash
      // （訳）解決できない $ref —— 矯正はスキップされるべきで、クラッシュしてはならない。
      expect(() =>
        SchemaValidator.validate(schema, { val: 'true' }),
      ).not.toThrow();
    });
  });

  // 【補足】fixStringValues（文字列への矯正段階）がオブジェクトの配列の中まで処理すること。
  describe('fixStringValues array-of-objects recursion', () => {
    it('should coerce string fields in arrays of objects', () => {
      const schema = obj({
        items: arrayOf(
          obj({ name: { type: 'string' }, count: { type: 'integer' } }),
        ),
      });
      const params = valid(schema, {
        items: [
          { name: 42, count: 5 },
          { name: true, count: 0 },
        ],
      });
      expect(params.items).toEqual([
        { name: '42', count: 5 },
        { name: 'true', count: 0 },
      ]);
    });
  });

  // 【補足】properties が無く additionalProperties（任意のキーに適用するスキーマ）だけがある場合も、その型に従って矯正する。
  describe('additionalProperties fallback', () => {
    it('should coerce values in additionalProperties schemas', () => {
      const schema = {
        type: 'object',
        additionalProperties: { type: 'string' },
      };
      const params = valid(schema, {
        key1: 42,
        key2: true,
        key3: 'already_string',
      });
      expect(params.key1).toBe('42');
      expect(params.key2).toBe('true');
      expect(params.key3).toBe('already_string');
    });

    it('should coerce boolean strings in additionalProperties', () => {
      const schema = {
        type: 'object',
        additionalProperties: { type: 'boolean' },
      };
      const params = valid(schema, { flag1: 'true', flag2: 'false' });
      expect(params.flag1).toBe(true);
      expect(params.flag2).toBe(false);
    });
  });

  // 【補足】自分自身を参照する $ref（木構造など）や極端に深い入れ子で、無限再帰・スタックオーバーフローを起こさないこと。
  // ツールのスキーマは外部の MCP サーバーから来るので、悪意ある/壊れたスキーマでもエージェントが落ちてはいけない。
  describe('circular $ref protection', () => {
    it('should not crash on circular $ref', () => {
      // Finding #2: circular $ref should not cause stack overflow
      // （訳）指摘 #2: 循環する $ref でスタックオーバーフローを起こしてはならない。
      const schema = {
        ...obj({ node: { $ref: '#/$defs/Node' } }),
        $defs: {
          Node: obj({
            value: { type: 'string' },
            child: { $ref: '#/$defs/Node' },
          }),
        },
      };
      const params = { node: { value: 42, child: null } };
      expect(() => SchemaValidator.validate(schema, params)).not.toThrow();
    });

    it('should handle deeply nested anyOf without stack overflow', () => {
      // Finding #6: deeply nested composition keywords should not crash.
      // Build a schema with deep nesting of anyOf (exceeds depth-64 limit).
      // （訳）指摘 #6: 深く入れ子になった合成キーワードでクラッシュしてはならない。
      // anyOf を深く入れ子にしたスキーマを組み立てる（深さ 64 の上限を超える）。
      let inner: Record<string, unknown> = { type: 'string' };
      for (let i = 0; i < 100; i++) {
        inner = { anyOf: [inner, { type: 'null' }] };
      }
      const params = { val: 42 };
      expect(() =>
        SchemaValidator.validate(obj({ val: inner }), params),
      ).not.toThrow();
      // Depth limit (64) is exceeded, so getAcceptedTypes returns null and
      // coercion is skipped — value stays unchanged. This is the safe behavior.
      // （訳）深さの上限（64）を超えるので getAcceptedTypes は null を返し、矯正はスキップされる —— 値は変わらない。
      // これが安全な振る舞いである。
      expect(params.val).toBe(42);
    });
  });

  describe('additionalProperties recursion', () => {
    // `{ type: 'object', additionalProperties: <object of additional `type`s> }`
    // （訳）`{ type: 'object', additionalProperties: <追加の値が `type` 型であるオブジェクト> }` を作る。
    const nested = (type: string) => ({
      type: 'object',
      additionalProperties: { type: 'object', additionalProperties: { type } },
    });

    it('should coerce booleans in nested additionalProperties', () => {
      // Finding #3: additionalProperties-only schemas should recurse
      // （訳）指摘 #3: additionalProperties だけのスキーマでも再帰的に処理すべき。
      const params = valid(nested('boolean'), { a: { b: 'true', c: 'false' } });
      expect(params.a.b).toBe(true);
      expect(params.a.c).toBe(false);
    });

    it('should coerce strings in nested additionalProperties', () => {
      expect(
        valid(nested('string'), { outer: { inner: 42 } }).outer.inner,
      ).toBe('42');
    });
  });

  // 【補足】配列の配列（行列）の中の JSON 文字列も矯正する。
  describe('arrays of arrays coercion', () => {
    it('should coerce stringified JSON in arrays of arrays', () => {
      // Finding #4: fixStringifiedJsonValues should recurse into nested arrays
      // （訳）指摘 #4: fixStringifiedJsonValues は入れ子の配列の中まで再帰すべき。
      const schema = obj({ matrix: arrayOf(arrayOf(orNull(strings()))) });
      const params = valid(schema, { matrix: [['["a"]'], ['["b","c"]']] });
      expect(params.matrix).toEqual([[['a']], [['b', 'c']]]);
    });
  });

  // 【補足】boolean と string の両方を許す場所で、"true" → true → "true" のような往復変換や値の破損が起きないこと。
  describe('boolean/string round-trip safety', () => {
    it('should not coerce "true" when schema accepts both boolean and string', () => {
      // Finding #5: anyOf: [boolean, string] with input "true" — the string
      // "true" is already valid (string is accepted), so validation passes
      // and no coercion runs at all. No round-trip occurs.
      //
      // 日本語
      // 指摘 #5: anyOf: [boolean, string] に入力 "true" —— 文字列の "true" はそのままで有効（string を受け付ける）なので、
      // 検証は通り、矯正は一切走らない。往復変換は起きない。
      const schema = obj({ val: anyOf('boolean', 'string') });
      expect(valid(schema, { val: 'true' }).val).toBe('true');
    });

    it('should preserve string when coercion runs due to other failure', () => {
      // When coercion runs (triggered by required_num failing), the string
      // "true" must stay a string: fixBooleanValues skips it (string is also
      // accepted) and fixStringValues skips it (it is already a string). No
      // round-trip or corruption occurs. Previously fixBooleanValues coerced
      // "true" → true here, regressing vs main.
      //
      // 日本語
      // （required_num の失敗がきっかけで）矯正が走る場合でも、文字列 "true" は文字列のままでなければならない:
      // fixBooleanValues はそれをスキップし（string も受け付けるため）、fixStringValues もスキップする（すでに文字列）。
      // 往復変換や破損は起きない。以前は fixBooleanValues がここで "true" → true に矯正しており、main に対する退行だった。
      const schema = obj(
        { val: anyOf('boolean', 'string'), required_num: { type: 'integer' } },
        'val',
        'required_num',
      );
      expect(
        coerced(schema, { val: 'true', required_num: 'not_a_number' }).val,
      ).toBe('true');
    });

    it('should preserve string in tuple position when schema accepts both', () => {
      // Same invariant as above, but for prefixItems tuples: position 0
      // (anyOf [boolean, string], "true") and position 1 (string, "hello")
      // both stay strings.
      //
      // 日本語
      // 上と同じ不変条件を prefixItems のタプルで確認する: 位置 0（anyOf [boolean, string]、"true"）と
      // 位置 1（string、"hello"）はどちらも文字列のまま。
      const schema = obj(
        {
          tuple: {
            type: 'array',
            prefixItems: [anyOf('boolean', 'string'), { type: 'string' }],
          },
          required_num: { type: 'integer' },
        },
        'tuple',
        'required_num',
      );
      const params = coerced(schema, {
        tuple: ['true', 'hello'],
        required_num: 'not_a_number',
      });
      expect(params.tuple).toEqual(['true', 'hello']);
    });
  });

  // 【補足】プロトタイプ汚染（prototype pollution）対策: $ref で "#/__proto__" のようなパスを指定されても、
  // Object.prototype などの JS 内部オブジェクトに辿り着いてはいけない（悪意あるスキーマで挙動を乗っ取られるのを防ぐ）。
  describe('resolveRef prototype pollution guard', () => {
    it('should not resolve $ref to __proto__', () => {
      // Finding #7: $ref of "#/__proto__" should not resolve to Object.prototype
      // （訳）指摘 #7: "#/__proto__" の $ref は Object.prototype に解決されてはならない。
      const schema = obj({ val: { $ref: '#/__proto__' } });
      expect(() =>
        SchemaValidator.validate(schema, { val: 'anything' }),
      ).not.toThrow();
    });

    // 【補足】"#/constructor" のような参照でも JS の組み込みプロパティに辿り着かないこと。
    it('should not resolve $ref to constructor', () => {
      const schema = obj({ val: { $ref: '#/constructor' } });
      expect(() =>
        SchemaValidator.validate(schema, { val: 'anything' }),
      ).not.toThrow();
    });
  });

  // 【補足】anyOf / oneOf / allOf の各選択肢に書かれた $ref の先（$defs/Config）まで辿り、入れ子のフィールドを
  // 真偽値・文字列・JSON 配列それぞれに矯正すること。`[keyword]:` は計算プロパティ名（変数の値をキー名に使う構文）。
  describe('$ref inside composition variants', () => {
    it.each(['anyOf', 'oneOf', 'allOf'])(
      'coerces nested boolean, string and JSON fields through %s references',
      (keyword) => {
        const schema = {
          ...obj({
            config: {
              [keyword]:
                keyword === 'allOf'
                  ? [{ $ref: '#/$defs/Config' }]
                  : [{ $ref: '#/$defs/Config' }, { type: 'null' }],
            },
          }),
          $defs: {
            Config: obj({
              enabled: { type: 'boolean' },
              label: { type: 'string' },
              tags: orNull(strings()),
            }),
          },
        };
        expect(
          valid(schema, {
            config: { enabled: 'true', label: 42, tags: '["a","b"]' },
          }),
        ).toEqual({ config: { enabled: true, label: '42', tags: ['a', 'b'] } });
      },
    );
  });

  // 【補足】スキーマのプロパティ名が toString のように Object.prototype のメソッドと同名でも、正しく矯正されること。
  describe('Object.hasOwn regression', () => {
    it('should coerce property named toString (Object.prototype shadow)', () => {
      // Regression test: getEffectiveProperties uses Object.hasOwn instead of
      // `in` to avoid prototype chain traversal. Without this guard, a schema
      // property named 'toString' would be silently skipped because
      // 'toString' in {} is true (found on Object.prototype).
      //
      // 日本語
      // 回帰テスト: getEffectiveProperties は、プロトタイプチェーンを辿らないよう `in` ではなく Object.hasOwn を使う。
      // このガードが無いと、'toString' in {} は true（Object.prototype 上で見つかる）なので、'toString' という名前の
      // スキーマのプロパティは黙ってスキップされてしまう。
      const schema = obj({
        obj: orNull(obj({ toString: { type: 'string' } })),
      });
      const params = valid(schema, { obj: { toString: 42 } });
      expect((params.obj as Record<string, unknown>)['toString']).toBe('42');
    });
  });

  // 【補足】prefixItems（タプル: 配列の位置ごとに型が違う）での矯正を検証するグループ。
  // prefixItems は draft-2020-12 のキーワードだが、矯正処理自体は $schema に関係なく prefixItems を辿る。
  describe('prefixItems (tuple) coercion', () => {
    // `{ type: 'array', prefixItems, ...rest }`
    // （訳）`{ type: 'array', prefixItems, ...rest }` を作る。
    const tuple = (prefixItems: unknown[], rest: object = {}) => ({
      type: 'array',
      prefixItems,
      ...rest,
    });

    // 【補足】タプルの位置 0（文字列配列 or null）にある JSON 文字列を配列に矯正し、位置 1（string）はそのまま。
    it('should coerce stringified JSON in tuple with prefixItems-only schema', () => {
      const schema = {
        $schema: DRAFT_2020,
        ...obj({ tuple: tuple([orNull(strings()), { type: 'string' }]) }),
      };
      const params = valid(schema, { tuple: ['["a","b"]', 'hello'] });
      expect(params.tuple).toEqual([['a', 'b'], 'hello']);
    });

    // 【補足】位置 0 が boolean なら 'true' → true。bad_field で初回検証を失敗させ、矯正を走らせている。
    it('should coerce boolean strings in tuple with prefixItems', () => {
      const schema = obj(
        {
          tuple: tuple([{ type: 'boolean' }, { type: 'string' }]),
          bad_field: { type: 'number' },
        },
        'bad_field',
      );
      const params = coerced(schema, {
        tuple: ['true', 'hello'],
        bad_field: 'not_a_number',
      });
      expect(params.tuple).toEqual([true, 'hello']);
    });

    // 【補足】位置 0 が string なら数値 42 → '42'、位置 1 が integer なら 7 のまま。
    it('should coerce non-string values to strings in tuple with prefixItems', () => {
      const schema = {
        $schema: DRAFT_2020,
        ...obj({ tuple: tuple([{ type: 'string' }, { type: 'integer' }]) }),
      };
      expect(valid(schema, { tuple: [42, 7] }).tuple).toEqual(['42', 7]);
    });

    // 【補足】prefixItems の範囲を超えた要素には items のスキーマ（string）を適用する。
    it('should handle mixed prefixItems + items', () => {
      const schema = obj(
        {
          data: tuple([{ type: 'boolean' }], { items: { type: 'string' } }),
          bad_field: { type: 'number' },
        },
        'bad_field',
      );
      const params = coerced(schema, {
        data: ['true', 42, 99],
        bad_field: 'not_a_number',
      });
      // Position 0: prefixItems boolean coercion; positions 1+: items string coercion
      // （訳）位置 0: prefixItems による boolean への矯正。位置 1 以降: items による string への矯正。
      expect(params.data).toEqual([true, '42', '99']);
    });

    // 【補足】prefixItems の範囲外で items が制約を持たない（true）場合、範囲外の要素は触らない。
    it('should skip elements beyond prefixItems range when no items', () => {
      const schema = {
        $schema: DRAFT_2020,
        // items: true accepts any additional items without constraint
        // （訳）items: true は、追加の要素を制約なしで何でも受け付ける。
        ...obj({ tuple: tuple([{ type: 'boolean' }], { items: true }) }),
      };
      const params = valid(schema, {
        tuple: ['true', 'should_stay', 'also_stay'],
      });
      expect(params.tuple).toEqual([true, 'should_stay', 'also_stay']);
    });

    // 【補足】タプルの要素がオブジェクトなら、その中のフィールドまで再帰的に矯正する。
    it('should recurse into object elements in prefixItems tuple', () => {
      const schema = obj(
        {
          tuple: tuple([
            obj({ enabled: { type: 'boolean' }, name: { type: 'string' } }),
            { type: 'integer' },
          ]),
          bad_field: { type: 'number' },
        },
        'bad_field',
      );
      const params = coerced(schema, {
        tuple: [{ enabled: 'true', name: 42 }, 99],
        bad_field: 'not_a_number',
      });
      expect(params.tuple).toEqual([{ enabled: true, name: '42' }, 99]);
    });

    // 【補足】prefixItems の各エントリーにある $ref も解決してから矯正する。
    it('should resolve $ref inside prefixItems entries', () => {
      const schema = {
        ...obj(
          {
            tuple: tuple([
              { $ref: '#/$defs/FlagProp' },
              { $ref: '#/$defs/NameProp' },
            ]),
            bad_field: { type: 'number' },
          },
          'bad_field',
        ),
        $defs: { FlagProp: { type: 'boolean' }, NameProp: { type: 'string' } },
      };
      const params = coerced(schema, {
        tuple: ['true', 42],
        bad_field: 'not_a_number',
      });
      expect(params.tuple).toEqual([true, '42']);
    });

    it('should coerce stringified JSON inside nested tuple elements', () => {
      // Exercises the fixStringifiedJsonValuesInArray path when a tuple
      // element is itself an array with prefixItems (nested tuple).
      // Note: boolean/string passes do NOT recurse into nested array
      // elements (consistent with existing uniform-array behavior).
      // The JSON-stringify pass (pass 3) does recurse.
      //
      // 日本語
      // タプルの要素がそれ自体 prefixItems を持つ配列（入れ子のタプル）の場合に、fixStringifiedJsonValuesInArray の
      // 経路を通す。
      // 注意: 真偽値・文字列の矯正段階は入れ子の配列要素の中まで再帰しない（既存の一様な配列の挙動と同じ）。
      // JSON 文字列の矯正段階（第 3 段階）は再帰する。
      const schema = {
        $schema: DRAFT_2020,
        ...obj({
          tuple: tuple([
            tuple([orNull(strings()), { type: 'string' }]),
            { type: 'string' },
          ]),
        }),
      };
      // tuple[0] = ['["a"]', 'hello'] — an array where position 0 is a
      // JSON string. Pass 3 recurses into the nested array via
      // fixStringifiedJsonValuesInArray, which handles the prefixItems
      // on the inner array and coerces '["a"]' → ['a'].
      //
      // 日本語
      // tuple[0] = ['["a"]', 'hello'] —— 位置 0 が JSON 文字列である配列。第 3 段階は fixStringifiedJsonValuesInArray を
      // 介して入れ子の配列に再帰し、内側の配列の prefixItems を処理して '["a"]' → ['a'] に矯正する。
      const params = valid(schema, { tuple: [['["a"]', 'hello'], 'world'] });
      expect(params.tuple).toEqual([[['a'], 'hello'], 'world']);
    });

    it('should handle stringified JSON array inside nested tuple element', () => {
      // Value at tuple[0] is a JSON string that parses to an array.
      // The outer prefixItems[0] accepts array (not string), so pass 3
      // coerces '["hello"]' → ["hello"]. The inner array is then
      // validated by Ajv against the nested prefixItems schema.
      //
      // 日本語
      // tuple[0] の値は、パースすると配列になる JSON 文字列。外側の prefixItems[0] は（文字列ではなく）配列を受け付ける
      // ので、第 3 段階が '["hello"]' → ["hello"] に矯正する。その後、内側の配列は入れ子の prefixItems スキーマに
      // 対して Ajv で検証される。
      const schema = {
        $schema: DRAFT_2020,
        ...obj({
          tuple: tuple([tuple([{ type: 'string' }]), { type: 'string' }]),
        }),
      };
      expect(valid(schema, { tuple: ['["hello"]', 'x'] }).tuple).toEqual([
        ['hello'],
        'x',
      ]);
    });
  });

  // 【補足】スキーマの properties を合成する getEffectiveProperties が、プロトタイプ汚染を起こさないことを検証する。
  // ツールのスキーマは外部の MCP サーバーから来るため、悪意あるスキーマを想定した防御が必要。
  describe('getEffectiveProperties prototype pollution guard', () => {
    it('should not coerce data via __proto__-polluted property prototype', () => {
      // Critical: a malicious MCP schema can register
      // `properties: {__proto__: {trigger_field: {type: 'boolean'}}, safe: ...}`.
      // With the unfixed code, `merged['__proto__'] = v` on a plain `{}`
      // triggers the prototype setter, polluting `merged` with `trigger_field`.
      // A subsequent lookup of `merged['trigger_field']` (for a data key not
      // actually defined in the schema) returns the polluted schema and
      // coerces a legitimate 'true' string to boolean.
      //
      // The fix uses Object.create(null) (no prototype chain to pollute)
      // AND skips dangerous keys (__proto__/constructor/prototype) during
      // the copy.
      //
      // A safe sibling property is included so that getEffectiveProperties
      // returns a non-undefined value (the early-return check is
      // `Object.keys(merged).length > 0`; without a sibling, the polluted
      // merged has zero own keys and is treated as empty).
      //
      // A required 'bad' field forces Ajv to fail initially so the coercion
      // passes actually run.
      //
      // JSON.parse is used to make __proto__ an OWN enumerable property.
      // Object-literal `{__proto__: ...}` would set the prototype chain
      // instead and defeat the test.
      //
      // 日本語
      // 重大: 悪意ある MCP のスキーマは
      // `properties: {__proto__: {trigger_field: {type: 'boolean'}}, safe: ...}` を登録できる。
      // 修正前のコードでは、普通の `{}` に対する `merged['__proto__'] = v` がプロトタイプの setter を起動し、
      // `merged` を `trigger_field` で汚染する。その後、（スキーマに実際には定義されていないデータのキーについて）
      // `merged['trigger_field']` を参照すると汚染されたスキーマが返り、正当な 'true' という文字列を真偽値に矯正してしまう。
      //
      // 修正では Object.create(null)（汚染しうるプロトタイプチェーンを持たない）を使い、かつコピー時に危険なキー
      // （__proto__ / constructor / prototype）をスキップする。
      //
      // getEffectiveProperties が undefined 以外を返すよう、安全な兄弟プロパティを含めている（早期 return の条件は
      // `Object.keys(merged).length > 0` で、兄弟が無いと汚染された merged は自身のキーが 0 個で空とみなされる）。
      //
      // 必須の 'bad' フィールドで Ajv の初回検証を失敗させ、矯正の各段階が実際に走るようにする。
      //
      // __proto__ を「自身の列挙可能なプロパティ」にするため JSON.parse を使う。オブジェクトリテラルの
      // `{__proto__: ...}` だとプロトタイプチェーンが設定されてしまい、テストにならない。
      const schema = JSON.parse(`{
        "type": "object",
        "properties": {
          "__proto__": { "trigger_field": { "type": "boolean" } },
          "safe": { "type": "string" },
          "bad": { "type": "string" }
        },
        "required": ["bad"]
      }`);
      // Sanity: __proto__ is an own property of schema.properties
      // （訳）前提の確認: __proto__ が schema.properties 自身のプロパティであること。
      expect(Object.hasOwn(schema.properties, '__proto__')).toBe(true);

      // trigger_field is not a real property of the schema. It happens to
      // match a field inside the __proto__'s value. bad is a number, schema
      // expects a string — Ajv fails, triggering coercion.
      //
      // 日本語
      // trigger_field はスキーマの本当のプロパティではない。たまたま __proto__ の値の中のフィールドと一致するだけ。
      // bad は数値だがスキーマは文字列を期待する —— Ajv は失敗し、矯正が走る。
      const params = { trigger_field: 'true', bad: 5 };
      expect(() => SchemaValidator.validate(schema, params)).not.toThrow();
      // Without the fix: 'true' would be coerced to true via the polluted
      // prototype. With the fix: trigger_field is not in the schema's own
      // properties and the value stays as a string.
      //
      // 日本語
      // 修正が無いと: 汚染されたプロトタイプ経由で 'true' が true に矯正されてしまう。修正後: trigger_field は
      // スキーマ自身のプロパティに無いので、値は文字列のまま残る。
      expect(params.trigger_field).toBe('true');
      // bad should still coerce normally to its expected string type.
      // （訳）bad は通常どおり、期待される文字列型に矯正されるべき。
      expect(params.bad).toBe('5');
    });

    it('should still coerce legitimate sibling keys when __proto__ is in properties', () => {
      // Defence-in-depth: even if __proto__ is present, legitimate sibling
      // keys must still coerce normally.
      // （訳）多層防御: __proto__ が存在しても、正当な兄弟キーは通常どおり矯正されなければならない。
      const schema = JSON.parse(`{
        "type": "object",
        "properties": {
          "__proto__": { "type": "boolean" },
          "legitimate": { "type": "string" }
        }
      }`);
      const params = { legitimate: 42 };
      expect(() => SchemaValidator.validate(schema, params)).not.toThrow();
      expect(params.legitimate).toBe('42');
      // Object.prototype must not be modified either.
      // （訳）Object.prototype も変更されていてはならない。
      expect(
        (Object.prototype as Record<string, unknown>)['polluted'],
      ).toBeUndefined();
    });

    it('should skip constructor and prototype keys as own properties', () => {
      // Use JSON.parse to make constructor/prototype OWN enumerable properties.
      // Include a sibling so getEffectiveProperties returns non-undefined.
      //
      // 日本語
      // constructor / prototype を自身の列挙可能なプロパティにするため JSON.parse を使う。
      // getEffectiveProperties が undefined 以外を返すよう、兄弟プロパティを含める。
      const schema = JSON.parse(`{
        "type": "object",
        "properties": {
          "constructor": { "type": "boolean" },
          "prototype": { "type": "string" },
          "name": { "type": "string" }
        }
      }`);
      // Sanity: all three are own properties of schema.properties
      // （訳）前提の確認: 3 つとも schema.properties 自身のプロパティであること。
      expect(Object.hasOwn(schema.properties, 'constructor')).toBe(true);
      expect(Object.hasOwn(schema.properties, 'prototype')).toBe(true);
      expect(Object.hasOwn(schema.properties, 'name')).toBe(true);

      const params = { name: 99 };
      expect(() => SchemaValidator.validate(schema, params)).not.toThrow();
      // The safe 'name' key still gets coerced; the dangerous keys are
      // skipped so they cannot fabricate behavior via prototype traversal.
      // （訳）安全な 'name' キーは引き続き矯正される。危険なキーはスキップされるので、プロトタイプを辿って
      // 振る舞いを捏造することはできない。
      expect(params.name).toBe('99');
    });
  });

  describe('fixStringifiedJsonValuesInArray element-level schema', () => {
    it('should coerce stringified JSON in nested uniform arrays of objects', () => {
      // Regression: previously getAcceptedTypes was called on the OUTER array
      // schema (yielding {array}), not the element-level schema. Parsed
      // objects would never match {array}, so coercion was silently skipped.
      // The fix resolves the inner items schema before checking accepted types.
      //
      // The data shape is matrix: [ ['{"a":1}'] ] — an array containing an
      // array containing a stringified JSON object. The outer uniform-items
      // pass in fixStringifiedJsonValues dispatches into
      // fixStringifiedJsonValuesInArray for each sub-array.
      //
      // 日本語
      // 回帰テスト: 以前は getAcceptedTypes が、要素レベルのスキーマではなく「外側」の配列スキーマに対して呼ばれて
      // いた（結果は {array}）。パースしたオブジェクトは {array} に決して一致しないので、矯正は黙ってスキップされて
      // いた。修正では、受け付ける型を確認する前に内側の items のスキーマを解決する。
      //
      // データの形は matrix: [ ['{"a":1}'] ] —— JSON オブジェクトの文字列を含む配列を含む配列。fixStringifiedJsonValues
      // の一様 items の処理が、各部分配列について fixStringifiedJsonValuesInArray に処理を振り分ける。
      const schema = obj({ matrix: arrayOf(arrayOf({ type: 'object' })) });
      // With the fix, '{"a":1}' is parsed and coerced to {a:1} because the
      // element schema accepts 'object'. Without the fix, the helper would
      // check {array} (the outer schema's type), find no match for 'object',
      // and silently skip — leaving validation to fail with "must be object".
      //
      // 日本語
      // 修正後は、要素のスキーマが 'object' を受け付けるので '{"a":1}' がパースされて {a:1} に矯正される。
      // 修正が無いと、ヘルパーは {array}（外側のスキーマの型）を確認して 'object' に一致せず、黙ってスキップする
      // —— その結果、検証は "must be object" で失敗する。
      expect(valid(schema, { matrix: [['{"a":1}']] }).matrix).toEqual([
        [{ a: 1 }],
      ]);
    });
  });

  // 【補足】受け付ける型の計算（getAcceptedTypes）のメモ化により、指数的に枝分かれする $ref の木で
  // サービス拒否（DoS: 処理時間の爆発でエージェントが止まる）を起こさないことを検証する。
  describe('getAcceptedTypes memoization (branching $ref DoS guard)', () => {
    it('collapses an exponentially branching $ref type tree to linear time', () => {
      // Regression guard for the [Critical] review finding (PR #4793): a
      // compact schema can encode an exponentially branching type tree via
      // $ref, e.g.
      //   $defs/D0 = {type: number}
      //   $defs/Dn = {anyOf: [{$ref: Dn-1}, {$ref: Dn-1}]}
      // Before memoization, getAcceptedTypes re-traversed every shared
      // $defs/Dk target once per path reaching it — O(2^depth) calls
      // (~9s at depth 24 on a laptop, projected to days by depth 40). The
      // memoization cache keys on the *resolved* $defs object (shared across
      // all refs to it), collapsing the descent to O(depth).
      //
      // `val` holds a value that is VALID against the branching schema (a
      // number, since D0 accepts number). That keeps Ajv's work linear — it
      // short-circuits anyOf on the first passing branch and emits no
      // exponential error array — so the test bounds memory regardless of
      // depth. A sibling `bad` field fails, triggering the coercion path that
      // calls getAcceptedTypes on the full branching tree for `val`.
      //
      // 日本語
      // [Critical] のレビュー指摘（PR #4793）に対する回帰ガード: コンパクトなスキーマでも、$ref を使って指数的に
      // 枝分かれする型の木を表現できる。例:
      //   $defs/D0 = {type: number}
      //   $defs/Dn = {anyOf: [{$ref: Dn-1}, {$ref: Dn-1}]}
      // メモ化以前は、getAcceptedTypes は共有された各 $defs/Dk の参照先を、そこに到達する経路の数だけ辿り直していた
      // —— O(2^depth) 回の呼び出し（ノート PC で深さ 24 なら約 9 秒、深さ 40 では数日と推定）。メモ化のキャッシュは
      // 「解決後の」$defs オブジェクト（それへのすべての参照で共有される）をキーにするので、探索は O(depth) に縮む。
      //
      // `val` は枝分かれするスキーマに対して「有効な」値（D0 が number を受け付けるので数値）を持つ。これにより
      // Ajv の処理は線形に保たれる —— anyOf は最初に通った分岐で打ち切られ、指数的なエラー配列も作られない ——
      // ので、深さに関係なくテストのメモリ使用量は抑えられる。兄弟の `bad` フィールドが失敗し、`val` について
      // 枝分かれする木全体で getAcceptedTypes を呼ぶ矯正の経路を起動する。
      const DEPTH = 24;
      const $defs: Record<string, unknown> = { D0: { type: 'number' } };
      for (let i = 1; i <= DEPTH; i++) {
        $defs[`D${i}`] = {
          anyOf: [{ $ref: `#/$defs/D${i - 1}` }, { $ref: `#/$defs/D${i - 1}` }],
        };
      }
      const schema = {
        ...obj(
          { val: { $ref: `#/$defs/D${DEPTH}` }, bad: { type: 'string' } },
          'val',
          'bad',
        ),
        $defs,
      };
      const params = { val: 42, bad: 123 };

      const start = Date.now();
      const result = SchemaValidator.validate(schema, params);
      const elapsed = Date.now() - start;

      expect(result).toBeNull();
      // val is a valid number — its schema accepts number, so it is unchanged.
      // （訳）val は有効な数値 —— そのスキーマは number を受け付けるので変更されない。
      expect(params.val).toBe(42);
      // bad is coerced number → string.
      // （訳）bad は数値 → 文字列に矯正される。
      expect(params.bad).toBe('123');
      // Fixed: <50ms. Unfixed (2^24 ≈ 16M getAcceptedTypes calls): ~9s. The
      // 1s budget catches a regression on any realistic hardware without
      // flaking on slow CI (the fixed path does linear work in both Ajv and
      // the coercion passes).
      //
      // 日本語
      // 修正後: 50ms 未満。修正前（2^24 ≈ 1600 万回の getAcceptedTypes 呼び出し）: 約 9 秒。1 秒の予算は、
      // 遅い CI で不安定にならずに（修正後の経路は Ajv でも矯正段階でも線形の処理しかしない）、現実的などんな
      // ハードウェアでも退行を検出できる。
      // 【補足】expectWithinLatencyBudget（test-utils/latency-budget.ts）は、並列実行時などに予算を倍率で調整するヘルパー。
      expectWithinLatencyBudget(elapsed, 1000, { poolMultiplier: 20 });
    });
  });
});

// 【補足】コンパイル結果のキャッシュ（schemaValidator.ts の compileOnce）の検証。
// Ajv は既定でスキーマオブジェクトの参照ごとにコンパイル結果を保持するため、ツールを呼び出しごとに作り直す
// 呼び出し元があるとバリデーターが無限に増える（メモリリーク）。そこで実装は:
// 1. スキーマを JSON テキストに変換し、同じテキストなら 1 つのバリデーターを共有する
// 2. コンパイルはテキストからパースし直したコピーに対して行う（呼び出し元が後で元オブジェクトを変更しても影響しない）
// 3. JSON テキストで正確に表せないスキーマ（NaN, undefined, toJSON, 非列挙プロパティ等）や、コピーのコンパイルに
//    失敗するスキーマは共有せず、従来どおり Ajv に直接コンパイルさせる
// 以下のテストは、この最適化がキャッシュの取り違えや挙動の変化を起こさないことを確認する。
describe('SchemaValidator compile cache', () => {
  // 【補足】参照の異なる、内容の等しいスキーマで 50 回検証しても、Ajv の compile は 1 回しか呼ばれないこと。
  // Ajv のクラスを動的 import し、prototype.compile にスパイを仕掛けて回数を数えている。
  it('compiles equal schemas once, whatever their object identity', async () => {
    const { default: AjvPkg } = await import('ajv');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const AjvClass = ((AjvPkg as any).default || AjvPkg) as any;
    const compile = vi.spyOn(AjvClass.prototype, 'compile');
    const name = probe('compileOnceProbe');
    try {
      for (let i = 0; i < 50; i++) {
        const schema = {
          type: 'object',
          properties: { [name]: { type: 'string' } },
        };
        expect(SchemaValidator.validate(schema, { [name]: 'x' })).toBeNull();
      }
      expect(compile).toHaveBeenCalledTimes(1);
    } finally {
      compile.mockRestore();
    }
  });

  // 【補足】一度検証したスキーマオブジェクトを後から書き換えても、同じ内容の新しいスキーマ（fresh）に
  // 古いバリデーター（string 用）が渡されないこと。キャッシュのキーがテキストで、コピーからコンパイルしているため。
  it('never hands a mutated schema object its old validator for fresh text', () => {
    const name = probe('mutationProbe');
    const property = { type: 'string' };
    const mutated = { type: 'object', properties: { [name]: property } };
    expect(SchemaValidator.validate(mutated, { [name]: 'x' })).toBeNull();
    property.type = 'boolean';
    SchemaValidator.validate(mutated, { [name]: true });

    const fresh = {
      type: 'object',
      properties: { [name]: { type: 'boolean' } },
    };
    expect(SchemaValidator.validate(fresh, { [name]: true })).toBeNull();
    expect(SchemaValidator.validate(fresh, { [name]: 'x' })).not.toBeNull();
  });

  // 【補足】JSON テキストでは区別できない値（null・NaN・Infinity はどれも "null" になる）を含むスキーマを、
  // 同じキャッシュエントリーとして混同しないこと。
  it('keeps apart schemas that JSON text cannot tell apart', () => {
    const name = probe('exactProbe');
    const constant = (value: unknown) => ({
      type: 'object',
      properties: { [name]: { const: value } },
    });

    expect(SchemaValidator.validate(constant(null), { [name]: null })).toBe(
      null,
    );
    expect(
      SchemaValidator.validate(constant(Number.NaN), { [name]: null }),
    ).not.toBeNull();
    expect(
      SchemaValidator.validate(constant(Number.POSITIVE_INFINITY), {
        [name]: null,
      }),
    ).not.toBeNull();
  });

  // 【補足】toJSON メソッドで別の内容に化けるスキーマを、その化けた先（plain）のバリデーターで検証しないこと。
  it('does not let a toJSON method stand in for a schema', () => {
    const name = probe('disguiseProbe');
    const plain = { type: 'object', description: name };
    const disguised = {
      type: 'object',
      required: [name],
      toJSON: () => plain,
    };

    expect(SchemaValidator.validate(plain, {})).toBeNull();
    expect(SchemaValidator.validate(disguised, {})).toContain(name);
  });

  // 【補足】$id を持つスキーマを毎回作り直しても、$id の重複エラーにならず正しく検証されること。
  it('validates a rebuilt schema that carries an $id', () => {
    const id = probe('id-probe');
    const schema = () => ({
      $id: `https://example.com/schemas/${id}.json`,
      type: 'object',
      properties: { idProbe: { type: 'integer' } },
      required: ['idProbe'],
    });

    for (let i = 0; i < 3; i++) {
      expect(SchemaValidator.validate(schema(), {})).toContain('idProbe');
    }
  });

  it('compiles a schema that fails to compile as Ajv always has', () => {
    // Ajv cannot load the draft-04 meta-schema, so the first compile fails
    // and validation is skipped; Ajv compiles the same object on later calls.
    //
    // 日本語
    // Ajv は draft-04 のメタスキーマを読み込めないので、初回のコンパイルは失敗し、検証はスキップされる。
    // 同じオブジェクトは、以降の呼び出しで Ajv がコンパイルする。
    // 【補足】JSON.parse が 1 回だけ（初回のコピー作成時）しか呼ばれないこと＝失敗したテキストを何度もコピーし直さないことも確認する。
    const name = probe('draftProbe');
    const schema = {
      $schema: 'http://json-schema.org/draft-04/schema#',
      type: 'object',
      properties: { [name]: { type: 'integer' } },
      required: [name],
    };
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const results = [0, 1, 2].map(() => SchemaValidator.validate(schema, {}));

      expect(results[0]).toBeNull();
      expect(results[1]).toContain(name);
      expect(results[2]).toContain(name);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('does not compile a copy for each rebuilt schema that fails to compile', () => {
    // A per-call tool build or a rediscovery hands over a new object each
    // time. Only the first one is compiled from a copy parsed from its text.
    //
    // 日本語
    // 呼び出しごとのツール構築や再検出（rediscovery）では、毎回新しいオブジェクトが渡される。テキストからパースした
    // コピーでコンパイルされるのは最初のものだけ。
    const name = probe('rebuiltDraftProbe');
    const schema = () => ({
      $schema: 'http://json-schema.org/draft-04/schema#',
      type: 'object',
      properties: { [name]: { type: 'integer' } },
      required: [name],
    });
    const parse = vi.spyOn(JSON, 'parse');
    try {
      for (let i = 0; i < 3; i++) {
        expect(SchemaValidator.validate(schema(), {})).toBeNull();
      }
      // As before, Ajv compiles such an object on its second use, and the
      // object is not serialized again.
      // （訳）以前と同様、Ajv はそのようなオブジェクトを 2 回目の使用でコンパイルし、オブジェクトが再びシリアライズされることはない。
      const reused = schema();
      expect(SchemaValidator.validate(reused, {})).toBeNull();
      const stringify = vi.spyOn(JSON, 'stringify');
      try {
        for (let i = 0; i < 2; i++) {
          expect(SchemaValidator.validate(reused, {})).toContain(name);
        }
        expect(stringify.mock.calls.map(([value]) => value)).not.toContain(
          reused,
        );
      } finally {
        stringify.mockRestore();
      }
      // An object rebuilt after that still fails its own first compile.
      // （訳）その後で作り直したオブジェクトも、自分自身の初回コンパイルではやはり失敗する。
      expect(SchemaValidator.validate(schema(), {})).toBeNull();
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('validates each rebuilt schema with an $id that fails to compile on its second use', () => {
    // The copy parsed from the text claims the $id first, so each object's
    // first compile fails as a duplicate of it. Ajv still keeps the object
    // and compiles it on its second use, as it did before.
    //
    // 日本語
    // テキストからパースしたコピーが先に $id を登録するので、各オブジェクトの初回コンパイルはその重複として失敗する。
    // それでも Ajv はオブジェクトを保持し、以前と同じく 2 回目の使用でコンパイルする。
    const id = probe('id-fail-probe');
    const schema = () => ({
      $id: `https://example.com/schemas/${id}.json`,
      $schema: 'http://json-schema.org/draft-04/schema#',
      type: 'object',
      properties: { idFailProbe: { type: 'integer' } },
      required: ['idFailProbe'],
    });
    for (let i = 0; i < 2; i++) {
      const object = schema();
      expect(SchemaValidator.validate(object, {})).toBeNull();
      expect(SchemaValidator.validate(object, {})).toContain('idFailProbe');
    }
  });

  // 【補足】呼び出し元が自分のスキーマ内のオブジェクト（const の値）を後から書き換えても、
  // 別の呼び出し元の同じ内容のスキーマが、その変更の影響を受けたバリデーターを共有しないこと。
  it('shares no validator with a caller that mutates its schema object', () => {
    const name = probe('sharedProbe');
    const schema = (constant: { value: number }) => ({
      type: 'object',
      properties: { [name]: { const: constant } },
    });
    const shared = { value: 1 };
    const mutated = schema(shared);
    expect(
      SchemaValidator.validate(mutated, { [name]: { value: 1 } }),
    ).toBeNull();
    shared.value = 2;

    expect(
      SchemaValidator.validate(schema({ value: 1 }), { [name]: { value: 1 } }),
    ).toBeNull();
  });

  // 【補足】JSON テキストが内容を正しく表さないスキーマ（継承した getter、非列挙プロパティ、Array のサブクラス、
  // toJSON 付きの配列、enum 内の undefined）は、テキストのコピーではなくオブジェクトそのものからコンパイルされ、
  // 本来の内容どおりに検証されること。
  it('validates a schema that JSON text does not describe by its own content', () => {
    const inheritedProbe = probe('inheritedProbe');
    class Inherited {
      get required() {
        return [inheritedProbe];
      }
    }
    const hiddenProbe = probe('hiddenProbe');
    const hidden = { type: 'object' };
    Object.defineProperty(hidden, 'required', {
      value: [hiddenProbe],
      enumerable: false,
    });
    class Listed extends Array<string> {}
    const listedProbe = probe('listedProbe');
    const listed = Listed.from([listedProbe]);
    const disguisedProbe = probe('disguisedProbe');
    const enumProbe = probe('enumProbe');

    expect(
      SchemaValidator.validate(
        Object.assign(new Inherited(), { type: 'object' }),
        {},
      ),
    ).toContain(inheritedProbe);
    expect(SchemaValidator.validate(hidden, {})).toContain(hiddenProbe);
    expect(
      SchemaValidator.validate(
        {
          type: 'object',
          required: Object.assign([disguisedProbe], { toJSON: () => [] }),
        },
        {},
      ),
    ).toContain(disguisedProbe);
    // Its text is that of a plain array with the same items, so only the
    // absence of a parsed copy shows that it was compiled from the object.
    // （訳）そのテキストは同じ要素を持つ普通の配列と同じなので、オブジェクトからコンパイルされたことは、
    // パースしたコピーが無いこと（JSON.parse が呼ばれないこと）でしか分からない。
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(
        SchemaValidator.validate({ type: 'object', required: listed }, {}),
      ).toContain(listedProbe);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
    expect(
      SchemaValidator.validate(
        {
          type: 'object',
          properties: { [enumProbe]: { enum: [undefined] } },
        },
        { [enumProbe]: 'x' },
      ),
    ).toBeNull();
  });

  // 【補足】一度検証したスキーマオブジェクトは、2 回目以降 JSON.stringify で再シリアライズされないこと（性能のため）。
  // JSON テキストで表せるスキーマ・表せないスキーマの両方で確認する。
  it.each([
    [
      'that JSON text describes',
      (name: string) => ({
        type: 'object',
        properties: { [name]: { type: 'string' } },
      }),
    ],
    [
      'that JSON text does not describe',
      (name: string) => ({
        type: 'object',
        properties: {
          [name]: { type: 'string' },
          nanProbe: { const: Number.NaN },
        },
      }),
    ],
  ])('does not serialize a second time a schema object %s', (_label, build) => {
    const name = probe('reuseProbe');
    const schema = build(name);
    expect(SchemaValidator.validate(schema, { [name]: 'x' })).toBeNull();
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      for (const value of ['y', 'z']) {
        expect(SchemaValidator.validate(schema, { [name]: value })).toBeNull();
      }
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  // 【補足】コンパイルに失敗したスキーマオブジェクトも、2 回目以降に再シリアライズされないこと。
  it.each([
    [
      'whose first compile failed',
      (name: string) => ({
        $schema: 'http://json-schema.org/draft-04/schema#',
        type: 'object',
        properties: { [name]: { type: 'string' } },
      }),
      // Ajv compiles such an object on its second use.
      // （訳）Ajv はそのようなオブジェクトを 2 回目の使用でコンパイルする。
      (name: string) => expect.stringContaining(name),
    ],
    [
      'that never compiles',
      (name: string) => ({
        type: 'object',
        properties: { [name]: { $ref: '#/definitions/missing' } },
      }),
      () => null,
    ],
  ])(
    'does not serialize a second time a schema object %s',
    (_label, build, later) => {
      const name = probe('failedReuseProbe');
      const schema = build(name);
      expect(SchemaValidator.validate(schema, { [name]: 'x' })).toBeNull();
      const stringify = vi.spyOn(JSON, 'stringify');
      try {
        for (let i = 0; i < 2; i++) {
          expect(SchemaValidator.validate(schema, { [name]: {} })).toEqual(
            later(name),
          );
        }
        // Compiling serializes parts of a schema, but never the object
        // itself.
        // （訳）コンパイルはスキーマの一部をシリアライズするが、オブジェクトそのものは決してシリアライズしない。
        expect(stringify.mock.calls.map(([value]) => value)).not.toContain(
          schema,
        );
      } finally {
        stringify.mockRestore();
      }
    },
  );

  it('shares one validator between rebuilt schemas holding -0, which the text writes as 0', async () => {
    // JSON.parse gives -0 for -0.0, and Ajv validates it as 0, so each rebuilt
    // object, $id and all, is validated on its first use.
    //
    // 日本語
    // JSON.parse は -0.0 に対して -0 を返し、Ajv はそれを 0 として検証するので、作り直した各オブジェクトは
    // （$id も含めて）初回の使用で検証される。
    // 【補足】JSON テキストでは -0 は "0" になるが、検証結果は同じなので 1 つのバリデーターを共有してよい（compile 1 回）。
    const { default: AjvPkg } = await import('ajv');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const AjvClass = ((AjvPkg as any).default || AjvPkg) as any;
    const compile = vi.spyOn(AjvClass.prototype, 'compile');
    const name = probe('zeroProbe');
    try {
      for (let i = 0; i < 3; i++) {
        const schema = {
          $id: `https://example.com/schemas/${name}.json`,
          type: 'object',
          properties: { [name]: { type: 'number', minimum: -0 } },
        };
        expect(SchemaValidator.validate(schema, { [name]: -1 })).toContain(
          name,
        );
      }
      expect(compile).toHaveBeenCalledTimes(1);
    } finally {
      compile.mockRestore();
    }
  });

  it('compiles a schema holding an array with a named property from the object', () => {
    // The text drops the property, but a JSON pointer in a $ref reaches it.
    // （訳）テキストからはそのプロパティ（配列に付けた名前付きプロパティ note）が落ちるが、$ref の JSON ポインターはそこに届く。
    const name = probe('pointedProbe');
    const schema = {
      $id: `https://example.com/schemas/${name}.json`,
      type: 'object',
      allOf: Object.assign([{}], { note: { required: [name] } }),
      properties: { wrapped: { $ref: '#/allOf/note' } },
    };

    expect(SchemaValidator.validate(schema, { wrapped: {} })).toContain(name);
  });

  it('compiles a schema holding an object without a prototype from the object', () => {
    // Ajv tells such an object from a plain one with the same keys, which is
    // all that a copy parsed from the text would hold.
    // （訳）Ajv はそのような（プロトタイプを持たない）オブジェクトを、同じキーを持つ普通のオブジェクトと区別する。
    // テキストからパースしたコピーが持てるのは後者だけである。
    const name = probe('bareProbe');
    const bare = Object.create(null) as Record<string, unknown>;
    bare['x'] = 1;
    const schema = { type: 'object', properties: { [name]: { const: bare } } };

    expect(SchemaValidator.validate(schema, { [name]: { x: 1 } })).toContain(
      name,
    );
  });

  it('gives a schema whose $id another schema holds the results it gave before', () => {
    // The text changes but the $id stays, as when a server updates a tool.
    // （訳）テキストは変わるが $id は同じまま。サーバーがツールを更新したときのような状況。
    const id = probe('taken-id-probe');
    const schema = (name: string) => ({
      $id: `https://example.com/schemas/${id}.json`,
      type: 'object',
      properties: { [name]: { type: 'integer' } },
      required: [name],
    });
    const first = probe('takenFirstProbe');
    const second = probe('takenSecondProbe');

    expect(SchemaValidator.validate(schema(first), {})).toContain(first);
    for (let i = 0; i < 2; i++) {
      const object = schema(second);
      expect(SchemaValidator.validate(object, {})).toBeNull();
      expect(SchemaValidator.validate(object, {})).toContain(second);
    }
  });

  // 【補足】コンパイル失敗時のデバッグログには、コピーが先に登録した $id の重複エラーではなく、
  // そのスキーマ本来のエラー（draft-04 のメタスキーマが無い）が 1 回だけ記録されること。
  it("logs a failing schema's own error, not a duplicate of the $id its copy claimed", () => {
    const schema = {
      $id: `https://example.com/schemas/${probe('logged-id-probe')}.json`,
      $schema: 'http://json-schema.org/draft-04/schema#',
      type: 'object',
    };
    debugLogger.warn.mockClear();

    expect(SchemaValidator.validate(schema, {})).toBeNull();
    expect(debugLogger.warn).toHaveBeenCalledOnce();
    expect(debugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'no schema with key or ref "http://json-schema.org/draft-04/schema#"',
      ),
    );
  });
});
