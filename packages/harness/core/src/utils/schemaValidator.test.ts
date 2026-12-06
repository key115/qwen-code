/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SchemaValidator } from './schemaValidator.js';

// 【補足】このファイルの役割: schemaValidator.ts の SchemaValidator のテスト。
// SchemaValidator は、LLM が Tool Calling で返したツール引数（params）を、ツール定義の
// JSON Schema（draft-07 / draft-2020-12）で検証する（内部は JSON Schema ライブラリ Ajv の想定）。
// 戻り値はエラーメッセージ文字列（問題なしなら null）。主な呼び出し元:
// tool-executor/streaming/streaming-tool-executor.ts、workflows/workflow-runtime.ts、
// services/sessionTitleService.ts など。
// 型強制（coercion）のモード:
//   - 'coerce'（既定）: '10' → 10 のように型を自動変換して検証（params を書き換える）
//   - 'coerce-on-failure': まず変換なしで検証し、失敗したときだけ変換を試す。変換しても失敗なら
//     params は元のまま残す
// LLM は数値を文字列で返すなど型を間違えやすいため、寛容に受け付けつつ誤りは検出する設計。
describe('SchemaValidator', () => {
  // 【補足】スキーマにない引数（additionalProperties: false 違反）を、値を含めずに
  // 「どのパスのどのキーか」だけでエラーメッセージにする。値には秘密情報が入りうるため。
  describe.each([
    'http://json-schema.org/draft-07/schema#',
    'https://json-schema.org/draft/2020-12/schema',
  ])('unsupported parameter diagnostics (%s)', ($schema) => {
    it('identifies the unsupported field and its parent without including its value', () => {
      const params = { options: { '-l': 'private value' } };
      const schema = {
        $schema,
        type: 'object',
        properties: {
          options: { type: 'object', additionalProperties: false },
        },
      };
      const failure = SchemaValidator.validateWithDetails(schema, params);

      expect(failure?.message).toBe(
        'An unexpected parameter `options.-l` was provided',
      );
      expect(SchemaValidator.validateStrict(schema, params)).toBe(
        failure?.message,
      );
      expect(failure?.errors[0]).toMatchObject({
        keyword: 'additionalProperties',
        instancePath: '/options',
        params: { additionalProperty: '-l' },
        message: 'must NOT have additional properties',
      });
      expect(params).toEqual({ options: { '-l': 'private value' } });
    });

    // 【補足】Ajv の instancePath は JSON Pointer 形式で '/' を '~1'、'~' を '~0' にエスケープする。
    // それを元のキー名 'a/b~c' に戻し、配列添字は [0]、数字のオブジェクトキーは .0 と区別して表示する。
    it('decodes escaped keys and distinguishes array indices from numeric object keys', () => {
      const schema = {
        $schema,
        type: 'object',
        properties: {
          'a/b~c': {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                '0': { type: 'object', additionalProperties: false },
              },
            },
          },
        },
      };
      const params = { 'a/b~c': [{ '0': { '-l': 'private value' } }] };
      const message = 'An unexpected parameter `a/b~c[0].0.-l` was provided';

      expect(SchemaValidator.validate(schema, params)).toBe(message);
      expect(SchemaValidator.validateStrict(schema, params)).toBe(message);
      expect(params).toEqual({ 'a/b~c': [{ '0': { '-l': 'private value' } }] });
    });
  });

  describe.each([
    'http://json-schema.org/draft-07/schema#',
    'https://json-schema.org/draft/2020-12/schema',
  ])('coerce-on-failure (%s)', ($schema) => {
    // 【補足】「文字列または数値、またはそれらのユニークな配列」という oneOf（いずれか 1 つだけに一致）のスキーマ。
    // 常に型変換する 'coerce' モードだと、'123' が string にも（変換後）number にも一致して oneOf が
    // 失敗しうる。'coerce-on-failure' ではまず無変換で検証するのでこれが正しく通る。
    const scalar = { oneOf: [{ type: 'string' }, { type: 'number' }] };
    const schema = {
      $schema,
      type: 'object',
      required: ['value'],
      properties: {
        value: {
          oneOf: [
            ...scalar.oneOf,
            { type: 'array', minItems: 1, uniqueItems: true, items: scalar },
          ],
        },
      },
    };

    it.each([
      { value: 123 },
      { value: '123' },
      { value: [123] },
      { value: ['123'] },
      { value: 'abc' },
      { value: ['abc'] },
    ])('accepts a valid union without changing $value', (original) => {
      const params = structuredClone(original);
      expect(
        SchemaValidator.validate(schema, params, 'coerce-on-failure'),
      ).toBeNull();
      expect(params).toEqual(original);
    });

    it.each([{ value: {} }, { value: [] }, { value: ['abc', 'abc'] }, {}])(
      'rejects invalid union input %j',
      (params) => {
        expect(
          SchemaValidator.validate(schema, params, 'coerce-on-failure'),
        ).not.toBeNull();
      },
    );

    // 【補足】無変換で失敗 → 変換で成功した場合は、変換後の値を params に反映（commit）する。
    it('commits successful number and boolean coercion', () => {
      const params = { offset: '10', enabled: 'true' };
      expect(
        SchemaValidator.validateWithDetails(
          {
            $schema,
            type: 'object',
            properties: {
              offset: { type: 'number' },
              enabled: { type: 'boolean' },
            },
          },
          params,
          'coerce-on-failure',
        ),
      ).toBeNull();
      expect(params).toEqual({ offset: 10, enabled: true });
    });

    // 【補足】変換しても制約（minimum: 0）違反なら、変換後の検証エラーを返しつつ params は元の文字列のまま。
    it('returns the final constraint error without committing failed coercion', () => {
      const params = { offset: '-1' };
      const failure = SchemaValidator.validateWithDetails(
        {
          $schema,
          type: 'object',
          properties: { offset: { type: 'number', minimum: 0 } },
        },
        params,
        'coerce-on-failure',
      );
      expect(failure?.errors[0].keyword).toBe('minimum');
      expect(failure?.message).toContain('must be >= 0');
      expect(params).toEqual({ offset: '-1' });
    });

    it('still validates known formats', () => {
      expect(
        SchemaValidator.validate(
          {
            $schema,
            type: 'object',
            properties: { date: { type: 'string', format: 'date' } },
          },
          { date: 'not-a-date' },
          'coerce-on-failure',
        ),
      ).not.toBeNull();
    });
  });

  // 【補足】モード未指定の既存呼び出し元では、従来どおり型変換が有効（後方互換性）。
  it('keeps coercion enabled by default for existing callers', () => {
    const params = { offset: '10' };
    expect(
      SchemaValidator.validate(
        { type: 'object', properties: { offset: { type: 'number' } } },
        params,
      ),
    ).toBeNull();
    expect(params).toEqual({ offset: 10 });
  });

  it('should allow any params if schema is undefined', () => {
    const params = {
      foo: 'bar',
    };
    expect(SchemaValidator.validate(undefined, params)).toBeNull();
  });

  it('rejects null params', () => {
    const schema = {
      type: 'object',
      properties: {
        foo: {
          type: 'string',
        },
      },
    };
    expect(SchemaValidator.validate(schema, null)).toBe(
      'Value of params must be an object',
    );
  });

  it('rejects params that are not objects', () => {
    const schema = {
      type: 'object',
      properties: {
        foo: {
          type: 'string',
        },
      },
    };
    expect(SchemaValidator.validate(schema, 'not an object')).toBe(
      'Value of params must be an object',
    );
  });

  it('allows schema with extra properties', () => {
    const schema = {
      type: 'object',
      properties: {
        example_enum: {
          type: 'string',
          enum: ['FOO', 'BAR'],
          // enum-descriptions is not part of the JSON schema spec.
          // This test verifies that the SchemaValidator allows the
          // use of extra keywords, like this one, in the schema.
          //
          // 日本語
          // enum-descriptions は JSON Schema 仕様には含まれないキーワード。
          // このテストは、こうした独自キーワードがスキーマにあっても SchemaValidator が
          // エラーにしない（strict モードで弾かない）ことを確認する。
          // 【補足】MCP サーバーなど外部から来るツール定義には独自キーワードが含まれがちなため。
          'enum-descriptions': ['a foo', 'a bar'],
        },
      },
    };
    const params = {
      example_enum: 'BAR',
    };

    expect(SchemaValidator.validate(schema, params)).toBeNull();
  });

  it('allows custom format values', () => {
    const schema = {
      type: 'object',
      properties: {
        duration: {
          type: 'string',
          // See: https://cloud.google.com/docs/discovery/type-format
          // （訳）参照: 上記 URL（Google API Discovery の型フォーマット一覧）
          // 【補足】未知の format 値は検証せずに通す。既知の format（'date' など）は次のテストのとおり検証する。
          format: 'google-duration',
        },
        mask: {
          type: 'string',
          format: 'google-fieldmask',
        },
        foo: {
          type: 'string',
          format: 'something-totally-custom',
        },
      },
    };
    const params = {
      duration: '10s',
      mask: 'foo.bar,biz.baz',
      foo: 'some value',
    };
    expect(SchemaValidator.validate(schema, params)).toBeNull();
  });

  it('allows valid values for known formats', () => {
    const schema = {
      type: 'object',
      properties: {
        today: {
          type: 'string',
          format: 'date',
        },
      },
    };
    const params = {
      today: '2025-04-08',
    };
    expect(SchemaValidator.validate(schema, params)).toBeNull();
  });

  it('rejects invalid values for known formats', () => {
    const schema = {
      type: 'object',
      properties: {
        today: {
          type: 'string',
          format: 'date',
        },
      },
    };
    const params = {
      today: 'this is not a date',
    };
    expect(SchemaValidator.validate(schema, params)).not.toBeNull();
  });

  it('allows schemas with draft-07 $schema property', () => {
    const schema = {
      type: 'object',
      properties: { name: { type: 'string' } },
      $schema: 'http://json-schema.org/draft-07/schema#',
    };
    const params = { name: 'test' };
    expect(SchemaValidator.validate(schema, params)).toBeNull();
  });

  it.each(['coerce', 'coerce-on-failure'] as const)(
    'allows unsupported schema versions in %s mode',
    (mode) => {
      // Future-proof: any unrecognized schema version should skip validation
      // with a warning rather than failing
      //
      // 日本語
      // 将来への備え: 認識できないスキーマバージョンは、失敗させずに警告を出して検証をスキップする。
      const schema = {
        type: 'object',
        properties: { name: { type: 'string' } },
        $schema: 'https://json-schema.org/draft/2030-99/schema',
      };
      const params = { name: 'test' };
      expect(SchemaValidator.validate(schema, params, mode)).toBeNull();
    },
  );

  describe('JSON Schema draft-2020-12 support', () => {
    it('validates params against draft-2020-12 schema', () => {
      const schema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          message: {
            type: 'string',
          },
        },
        required: ['message'],
      };

      // Valid data should pass
      // （訳）正しいデータは通る
      expect(SchemaValidator.validate(schema, { message: 'hello' })).toBeNull();
      // Invalid data should fail (proves validation actually works).
      // Note: with coerceTypes enabled, scalars like 123 are coerced to "123",
      // so we use an array which cannot be coerced to a string.
      //
      // 日本語
      // 不正なデータは失敗する（＝検証が実際に機能している証拠）。
      // 注意: 型変換（coerceTypes）が有効なので 123 のようなスカラー値は "123" に変換されて通ってしまう。
      // そのため文字列に変換できない配列を使っている。
      expect(
        SchemaValidator.validate(schema, { message: ['not', 'a', 'string'] }),
      ).not.toBeNull();
    });

    it('validates draft-2020-12 schema with prefixItems', () => {
      // prefixItems is a draft-2020-12 feature (replaces tuple validation)
      // （訳）prefixItems は draft-2020-12 の機能（従来の配列形式 items によるタプル検証を置き換えたもの）
      const schema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          coords: {
            type: 'array',
            prefixItems: [{ type: 'number' }, { type: 'number' }],
            items: false,
          },
        },
      };

      // Valid: exactly 2 numbers
      // （訳）正しい: ちょうど 2 つの数値
      expect(SchemaValidator.validate(schema, { coords: [1, 2] })).toBeNull();
      // Invalid: 3 items when items: false
      // （訳）不正: items: false（追加要素を禁止）なのに 3 要素ある
      expect(
        SchemaValidator.validate(schema, { coords: [1, 2, 3] }),
      ).not.toBeNull();
    });

    it('validates draft-2020-12 schema with $defs', () => {
      // draft-2020-12 uses $defs instead of definitions
      // （訳）draft-2020-12 では definitions の代わりに $defs を使う（$ref で参照する共通定義）
      const schema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        $defs: {
          ChatRole: {
            type: 'string',
            enum: ['System', 'User', 'Assistant'],
          },
        },
        properties: {
          role: { $ref: '#/$defs/ChatRole' },
        },
        required: ['role'],
      };

      // Valid enum value
      // （訳）正しい列挙値
      expect(SchemaValidator.validate(schema, { role: 'User' })).toBeNull();
      // Invalid enum value (proves validation works)
      // （訳）不正な列挙値（検証が機能していることの証明）
      expect(
        SchemaValidator.validate(schema, { role: 'InvalidRole' }),
      ).not.toBeNull();
    });
  });
});
