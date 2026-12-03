/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  convertSchema,
  relaxSchemaForFunctionCalling,
} from './schemaConverter.js';
import { SchemaValidator } from './schemaValidator.js';

// 【補足】このファイルの役割: schemaConverter.ts の単体テスト。
// schemaConverter.ts はツール（Tool Calling）の引数を表す JSON Schema を、LLM プロバイダーへ送る直前に整形する関数群で、
// openaiContentGenerator/converter.ts や anthropicContentGenerator/converter.ts から呼ばれる。
// - convertSchema(): 'auto' では何も変えず、'openapi_30' では Gemini などが要求する OpenAPI 3.0 形式へダウングレードする
//   （型の配列 → nullable、const → enum、数値の exclusiveMinimum → boolean 形式、enum の文字列化、未対応キーワード削除など）。
// - relaxSchemaForFunctionCalling(): OpenAI 互換ゲートウェイ向けに、送信時だけ一部の制約を緩める（#7315）。
// どちらも「properties のキー（プロパティ名）を JSON Schema のキーワードと取り違えない」ことが重要で、
// それを確かめるテストが複数ある（例: `type` や `const` という名前のプロパティを持つツール）。

describe('convertSchema', () => {
  // 【補足】'auto' モードでは入力をそのまま返す（変換しない）ことを確認する。
  describe('mode: auto (default)', () => {
    it('should preserve type arrays', () => {
      const input = { type: ['string', 'null'] };
      expect(convertSchema(input, 'auto')).toEqual(input);
    });

    it('should preserve items array (tuples)', () => {
      const input = {
        type: 'array',
        items: [{ type: 'string' }, { type: 'number' }],
      };
      expect(convertSchema(input, 'auto')).toEqual(input);
    });

    it('should preserve mixed enums', () => {
      const input = { enum: [1, 2, '3'] };
      expect(convertSchema(input, 'auto')).toEqual(input);
    });

    it('should preserve unsupported keywords', () => {
      const input = {
        $schema: 'http://json-schema.org/draft-07/schema#',
        exclusiveMinimum: 10,
        type: 'number',
      };
      expect(convertSchema(input, 'auto')).toEqual(input);
    });
  });

  // 【補足】'openapi_30' モードの各変換規則を 1 つずつ検証する。
  // OpenAPI 3.0 は JSON Schema の古い方言（Draft 4 系）に近く、type に配列を書けない・null 型が無い
  // （代わりに nullable: true）・exclusiveMinimum が boolean、といった違いがある。
  describe('mode: openapi_30 (strict)', () => {
    it('should convert type arrays to nullable', () => {
      const input = { type: ['string', 'null'] };
      const expected = { type: 'string', nullable: true };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('should fallback to first type for non-nullable arrays', () => {
      const input = { type: ['string', 'number'] };
      const expected = { type: 'string' };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    // 【補足】['null', 'string', ...] のように null が先頭にあっても、型には null 以外の最初の型を選ぶ。
    it('should not emit null as the fallback type for nullable unions', () => {
      const input = { type: ['null', 'string', 'number'] };
      const expected = { type: 'string', nullable: true };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('should fall back to the original type when all types are null', () => {
      const input = { type: ['null'] };
      const expected = { type: 'null', nullable: true };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('should convert const to enum', () => {
      const input = { const: 'foo' };
      const expected = { enum: ['foo'] };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('should stringify a non-string const like any other enum', () => {
      // `enum: [1, 2]` becomes `['1', '2']` because Gemini requires string
      // enums; a const-derived enum is the same kind of value and must obey
      // the same rule.
      //
      // 日本語
      // Gemini は enum を文字列で要求するので `enum: [1, 2]` は `['1', '2']` になる。
      // const から作った enum も同じ種類の値なので、同じ規則に従わなければならない。
      expect(convertSchema({ const: 5 }, 'openapi_30')).toEqual({
        enum: ['5'],
      });
      expect(convertSchema({ const: true }, 'openapi_30')).toEqual({
        enum: ['true'],
      });
      expect(
        convertSchema({ type: 'integer', const: 0 }, 'openapi_30'),
      ).toEqual({ type: 'integer', enum: ['0'] });
    });

    // 【補足】Draft 6 以降の `exclusiveMinimum: 10`（数値）を、Draft 4 / OpenAPI 3.0 形式の
    // `minimum: 10, exclusiveMinimum: true` に変換する。以下のテストは既に Draft 4 形式のものを壊さないこと、
    // 2 回変換しても結果が変わらない（冪等）ことも確認している。
    it('should convert exclusiveMinimum number to boolean', () => {
      const input = { type: 'number', exclusiveMinimum: 10 };
      const expected = {
        type: 'number',
        minimum: 10,
        exclusiveMinimum: true,
      };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('should keep a Draft 4 boolean exclusive limit instead of dropping it', () => {
      expect(
        convertSchema(
          { type: 'number', minimum: 10, exclusiveMinimum: true },
          'openapi_30',
        ),
      ).toEqual({ type: 'number', minimum: 10, exclusiveMinimum: true });
      expect(
        convertSchema(
          { type: 'number', maximum: 10, exclusiveMaximum: true },
          'openapi_30',
        ),
      ).toEqual({ type: 'number', maximum: 10, exclusiveMaximum: true });
    });

    it('should keep a nested Draft 4 boolean exclusive limit', () => {
      expect(
        convertSchema(
          {
            type: 'object',
            properties: {
              pct: { type: 'number', minimum: 0, exclusiveMinimum: true },
            },
          },
          'openapi_30',
        ),
      ).toEqual({
        type: 'object',
        properties: {
          pct: { type: 'number', minimum: 0, exclusiveMinimum: true },
        },
      });
    });

    it('should be idempotent for exclusive limits', () => {
      const once = convertSchema(
        { type: 'number', exclusiveMinimum: 10 },
        'openapi_30',
      );
      expect(convertSchema(once, 'openapi_30')).toEqual(once);
    });

    // Guard against over-correcting: the numeric form must still be CONSUMED
    // by step 3 rather than passed through, or the boolean it writes would be
    // overwritten by the number and the output would stop being Draft 4.
    //
    // 日本語
    // 修正しすぎを防ぐ: 数値形式は素通しせず、ステップ 3 で必ず *消費* されなければならない。
    // さもないと、書き込んだ boolean が数値で上書きされ、出力が Draft 4 形式ではなくなってしまう。
    it('should not pass a numeric exclusive limit through unconverted', () => {
      const result = convertSchema(
        { type: 'number', exclusiveMaximum: 5 },
        'openapi_30',
      );
      expect(result['exclusiveMaximum']).toBe(true);
      expect(result['maximum']).toBe(5);
    });

    it('should convert nested objects recursively', () => {
      const input = {
        type: 'object',
        properties: {
          prop1: { type: ['integer', 'null'], exclusiveMaximum: 5 },
        },
      };
      const expected = {
        type: 'object',
        properties: {
          prop1: {
            type: 'integer',
            nullable: true,
            maximum: 5,
            exclusiveMaximum: true,
          },
        },
      };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('should convert nested nullable union fallbacks recursively', () => {
      const input = {
        type: 'object',
        properties: {
          prop1: { type: ['null', 'object', 'string'] },
        },
      };
      const expected = {
        type: 'object',
        properties: {
          prop1: { type: 'object', nullable: true },
        },
      };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('should stringify enums', () => {
      const input = { enum: [1, 2, '3'] };
      const expected = { enum: ['1', '2', '3'] };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    // 【補足】items に配列（タプル型）を書く形式は OpenAPI 3.0 で使えないため削除する。
    it('should remove tuple items (array of schemas)', () => {
      const input = {
        type: 'array',
        items: [{ type: 'string' }, { type: 'number' }],
      };
      const expected = { type: 'array' };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('should remove unsupported keywords', () => {
      const input = {
        $schema: 'http://json-schema.org/draft-07/schema#',
        $id: '#foo',
        type: 'string',
        default: 'bar',
        dependencies: { foo: ['bar'] },
        patternProperties: { '^foo': { type: 'string' } },
      };
      const expected = { type: 'string' };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('never treats property names as schema keywords', () => {
      // `properties` keys are names, not keywords. Walking the map as if it
      // were a schema node makes each step misfire on a colliding name: the
      // const step replaces a property called `const` with a bogus `enum`,
      // the skip list drops one called `default`, and one called `type` is
      // copied verbatim instead of being converted.
      //
      // 日本語
      // `properties` のキーは名前であってキーワードではない。このマップをスキーマのノードであるかのように
      // 走査すると、名前が衝突するたびに各ステップが誤動作する: const のステップは `const` という名前の
      // プロパティを偽の `enum` に置き換え、スキップリストは `default` という名前のものを落とし、
      // `type` という名前のものは変換されずにそのままコピーされてしまう。
      const input = {
        type: 'object',
        properties: {
          type: { type: ['string', 'null'], description: 'a prop named type' },
          const: { type: 'string', enum: [1, 2] },
          default: { type: 'boolean' },
          enum: { type: ['integer', 'null'] },
          items: { type: 'string' },
          $schema: { type: 'string' },
          dependencies: { type: 'string' },
          patternProperties: { type: 'string' },
        },
        required: ['type'],
      };
      const expected = {
        type: 'object',
        properties: {
          // Converted as a schema, not read as a `type` keyword.
          // `type` キーワードとして読まれるのではなく、スキーマとして変換される。
          type: {
            type: 'string',
            nullable: true,
            description: 'a prop named type',
          },
          const: { type: 'string', enum: ['1', '2'] },
          default: { type: 'boolean' },
          enum: { type: 'integer', nullable: true },
          items: { type: 'string' },
          $schema: { type: 'string' },
          dependencies: { type: 'string' },
          patternProperties: { type: 'string' },
        },
        required: ['type'],
      };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    // 【補足】$defs / definitions（再利用するスキーマの定義置き場）も「名前 → スキーマ」のマップとして扱うことを確認する。
    it('converts $defs and definitions as name maps too', () => {
      const input = {
        type: 'object',
        $defs: { const: { type: ['string', 'null'] } },
        definitions: { default: { type: ['number', 'null'] } },
      };
      const expected = {
        type: 'object',
        $defs: { const: { type: 'string', nullable: true } },
        definitions: { default: { type: 'number', nullable: true } },
      };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });

    it('still removes keyword-level unsupported fields beside a map', () => {
      // The map guard must not become an escape hatch for the real keywords:
      // a top-level `$schema` is still dropped even when a property shares
      // its name.
      //
      // 日本語
      // マップの保護が本物のキーワードの抜け道になってはならない: プロパティが同じ名前を持っていても、
      // トップレベルの `$schema` はやはり削除される。
      const input = {
        $schema: 'http://json-schema.org/draft-07/schema#',
        $id: '#foo',
        type: 'object',
        properties: { $schema: { type: 'string' } },
      };
      const expected = {
        type: 'object',
        properties: { $schema: { type: 'string' } },
      };
      expect(convertSchema(input, 'openapi_30')).toEqual(expected);
    });
  });
});

// Regression for #7315: gateways enforcing OpenAI's structured-output
// contract promote every property to required when an object level carries
// `additionalProperties: false` — mutually exclusive optional tool fields
// (Agent working_dir vs isolation) become impossible to satisfy.
//
// 日本語
// #7315 の回帰テスト: OpenAI の構造化出力（structured output）の契約を強制するゲートウェイは、
// オブジェクトの階層が `additionalProperties: false` を持つと全プロパティを必須に格上げしてしまう —
// 互いに排他的な任意のツールフィールド（Agent ツールの working_dir と isolation）が満たせなくなる。
// 【補足】そのため送信用スキーマでは、任意プロパティがある階層の additionalProperties: false を取り除く。
// ツール実行前のローカル検証は元のスキーマで行うので、制約が実質的に失われるわけではない。
describe('relaxSchemaForFunctionCalling', () => {
  // 【補足】第 3 引数 openUndeclaredObjects=true のとき、properties を宣言しつつ additionalProperties を省略した階層に
  // 明示的に additionalProperties: true を付けることを検証する。JSON Schema では省略＝追加キー可だが、
  // 一部の制約付きデコーダー（DashScope など）は省略を「閉じている」と解釈してしまうため。
  // false や独自の値が書かれた階層、unevaluatedProperties を使うスキーマには付けない。
  describe('openUndeclaredObjects', () => {
    const docsSchema = {
      type: 'object',
      properties: {
        segment: { type: 'string' },
        docs: {
          type: 'array',
          items: {
            type: 'object',
            properties: { category_id: { enum: ['a', 'b'] } },
            required: ['category_id'],
          },
        },
        unprocessed: { type: 'array', items: { type: 'object' } },
        options: { type: 'object', properties: {} },
        unevaluatedProperties: { type: 'string' },
      },
      required: ['segment', 'docs'],
    };

    it('makes omitted additionalProperties explicit on levels that declare properties', () => {
      const relaxed = relaxSchemaForFunctionCalling(docsSchema, true, true) as {
        additionalProperties?: unknown;
        properties: Record<string, Record<string, unknown>>;
      };
      expect(relaxed.additionalProperties).toBe(true);
      const docItems = relaxed.properties['docs']!['items'] as Record<
        string,
        unknown
      >;
      expect(docItems['additionalProperties']).toBe(true);
      expect(docItems['required']).toEqual(['category_id']);
      // Objects without declared properties are already open on the wire.
      // プロパティを宣言していないオブジェクトは、送信形式の時点ですでに開いている（追加キー可）。
      expect(
        relaxed.properties['unprocessed']!['items'] as Record<string, unknown>,
      ).toEqual({ type: 'object' });
      expect(relaxed.properties['options']).toEqual({ type: 'object' });
    });

    it('never opens a level whose source says false or carries its own value', () => {
      const schema = {
        type: 'object',
        properties: {
          strippedFalse: {
            type: 'object',
            properties: { x: { type: 'string' }, y: { type: 'string' } },
            required: ['x'],
            additionalProperties: false,
          },
          keptFalse: {
            type: 'object',
            properties: { z: { type: 'string' } },
            required: ['z'],
            additionalProperties: false,
          },
          typed: {
            type: 'object',
            properties: { w: { type: 'string' } },
            additionalProperties: { type: 'number' },
          },
          unevaluated: {
            type: 'object',
            properties: { v: { type: 'string' } },
            unevaluatedProperties: false,
          },
          additionalProperties: { type: 'boolean' },
        },
        required: ['keptFalse'],
        additionalProperties: false,
      };
      const relaxed = relaxSchemaForFunctionCalling(schema, true, true) as {
        additionalProperties?: unknown;
        properties: Record<string, Record<string, unknown>>;
      };
      expect(relaxed.additionalProperties).toBeUndefined();
      expect(
        relaxed.properties['strippedFalse']!['additionalProperties'],
      ).toBeUndefined();
      expect(relaxed.properties['keptFalse']!['additionalProperties']).toBe(
        false,
      );
      expect(relaxed.properties['typed']!['additionalProperties']).toEqual({
        type: 'number',
      });
      expect(
        relaxed.properties['unevaluated']!['additionalProperties'],
      ).toBeUndefined();
      expect(relaxed.properties['additionalProperties']).toEqual({
        type: 'boolean',
      });
    });

    it('leaves the schema unchanged when the option is off', () => {
      expect(
        JSON.stringify(relaxSchemaForFunctionCalling(docsSchema, true)),
      ).not.toContain('additionalProperties');
    });

    // 【補足】allOf や $ref で別のスキーマを合成し、unevaluatedProperties: false で閉じているケース。
    // ここに additionalProperties: true を挿入すると unevaluatedProperties の評価結果が変わってしまうため、
    // 挿入しないこと（未宣言の color が引き続き拒否されること）を実際の SchemaValidator で確認する。
    const itemSchema = { properties: { name: { type: 'string' } } };

    it.each([
      {
        keyword: 'allOf',
        composition: { allOf: [itemSchema], unevaluatedProperties: false },
      },
      {
        keyword: '$ref',
        composition: {
          $defs: {
            item: itemSchema,
            closed: { $ref: '#/$defs/item', unevaluatedProperties: false },
          },
          $ref: '#/$defs/closed',
        },
      },
    ])('preserves unevaluatedProperties across $keyword', ({ composition }) => {
      const schema = { type: 'object', ...composition };
      const wire = {
        ...relaxSchemaForFunctionCalling(schema, true, true),
        $schema: 'https://json-schema.org/draft/2020-12/schema',
      };

      expect(SchemaValidator.validate(wire, { name: 'apple' })).toBeNull();
      expect(
        SchemaValidator.validate(wire, { name: 'apple', color: 'red' }),
      ).toContain('unevaluated properties');
    });
  });

  // 【補足】Agent ツールに似たスキーマで、任意プロパティ（working_dir / isolation）がある階層の
  // additionalProperties: false と $schema が取り除かれ、required やプロパティの順序は保たれることを確認する。
  it('strips additionalProperties:false on levels with optional properties', () => {
    const agentLike = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        description: { type: 'string' },
        prompt: { type: 'string' },
        working_dir: { type: 'string' },
        isolation: { type: 'string', enum: ['worktree'] },
      },
      required: ['description', 'prompt'],
      additionalProperties: false,
    };
    const relaxed = relaxSchemaForFunctionCalling(agentLike);
    expect(relaxed['additionalProperties']).toBeUndefined();
    expect(relaxed['$schema']).toBeUndefined();
    expect(relaxed['required']).toEqual(['description', 'prompt']);
    expect(Object.keys(relaxed['properties'] as object)).toEqual([
      'description',
      'prompt',
      'working_dir',
      'isolation',
    ]);
  });

  it('keeps additionalProperties:false when every property is required', () => {
    const strictSchema = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'number' },
      },
      required: ['a', 'b'],
      additionalProperties: false,
    };
    expect(
      relaxSchemaForFunctionCalling(strictSchema)['additionalProperties'],
    ).toBe(false);
  });

  it('relaxes nested object levels independently', () => {
    const nested = {
      type: 'object',
      properties: {
        outerRequired: {
          type: 'object',
          properties: {
            x: { type: 'string' },
            y: { type: 'string' },
          },
          required: ['x'],
          additionalProperties: false,
        },
        strictInner: {
          type: 'object',
          properties: { z: { type: 'string' } },
          required: ['z'],
          additionalProperties: false,
        },
      },
      required: ['outerRequired', 'strictInner'],
      additionalProperties: false,
    };
    const relaxed = relaxSchemaForFunctionCalling(nested) as {
      additionalProperties?: unknown;
      properties: Record<string, { additionalProperties?: unknown }>;
    };
    // Top level: all props required -> constraint kept.
    // トップレベル: 全プロパティが必須 -> 制約は保たれる。
    expect(relaxed.additionalProperties).toBe(false);
    // Inner with an optional property -> stripped.
    // 任意プロパティを持つ内側の階層 -> 削除される。
    expect(
      relaxed.properties['outerRequired']!.additionalProperties,
    ).toBeUndefined();
    // Inner fully required -> kept.
    // すべて必須の内側の階層 -> 保たれる。
    expect(relaxed.properties['strictInner']!.additionalProperties).toBe(false);
  });

  it('preserves non-false additionalProperties forms and recurses into them', () => {
    const schema = {
      type: 'object',
      properties: { a: { type: 'string' } },
      additionalProperties: {
        type: 'object',
        properties: { inner: { type: 'string' } },
        required: [],
        additionalProperties: false,
      },
    };
    const relaxed = relaxSchemaForFunctionCalling(schema) as {
      additionalProperties: { additionalProperties?: unknown };
    };
    expect(typeof relaxed.additionalProperties).toBe('object');
    expect(relaxed.additionalProperties.additionalProperties).toBeUndefined();
  });

  it('never treats property names as schema keywords', () => {
    // `properties` keys are names, not keywords: a property literally
    // called $schema / $id / uniqueItems / additionalProperties must survive
    // the walk.
    //
    // 日本語
    // `properties` のキーは名前であってキーワードではない: 文字どおり $schema / $id / uniqueItems /
    // additionalProperties という名前のプロパティは、走査後も残らなければならない。
    const schema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'https://example.com/tool.schema.json',
      type: 'object',
      properties: {
        $schema: { type: 'string' },
        $id: { type: 'string' },
        uniqueItems: { type: 'boolean' },
        additionalProperties: { type: 'boolean' },
      },
      required: ['$schema', '$id', 'uniqueItems', 'additionalProperties'],
      additionalProperties: false,
      $defs: {
        $schema: { type: 'number' },
      },
    };
    const relaxed = relaxSchemaForFunctionCalling(schema) as {
      $schema?: unknown;
      $id?: unknown;
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties?: unknown;
      $defs: Record<string, unknown>;
    };
    // Keyword-level $schema AND $id dropped; property-level names intact.
    // キーワードとしての $schema と $id は削除され、プロパティ名としてのものはそのまま残る。
    expect(relaxed.$schema).toBeUndefined();
    expect(relaxed.$id).toBeUndefined();
    expect(Object.keys(relaxed.properties)).toEqual([
      '$schema',
      '$id',
      'uniqueItems',
      'additionalProperties',
    ]);
    expect(relaxed.required).toEqual([
      '$schema',
      '$id',
      'uniqueItems',
      'additionalProperties',
    ]);
    // All properties required -> the constraint keyword stays.
    // 全プロパティが必須 -> 制約キーワードは残る。
    expect(relaxed.additionalProperties).toBe(false);
    // $defs is a name map too.
    // $defs も名前のマップである。
    expect(Object.keys(relaxed.$defs)).toEqual(['$schema']);
  });

  // 【補足】uniqueItems は一部の OpenAI 互換エンドポイントが拒否するため、すべての階層から（true/false を問わず）削除する。
  it('removes uniqueItems recursively', () => {
    const schema = {
      type: 'object',
      properties: {
        evidenceRefs: {
          type: 'array',
          uniqueItems: true,
          items: { type: 'string' },
        },
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              blockedBy: {
                type: 'array',
                uniqueItems: true,
                items: { type: 'string' },
              },
            },
          },
        },
        disabled: {
          type: 'array',
          uniqueItems: false,
          items: { type: 'string' },
        },
      },
    };

    expect(relaxSchemaForFunctionCalling(schema)).toEqual({
      type: 'object',
      properties: {
        evidenceRefs: {
          type: 'array',
          items: { type: 'string' },
        },
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              blockedBy: {
                type: 'array',
                items: { type: 'string' },
              },
            },
          },
        },
        disabled: {
          type: 'array',
          items: { type: 'string' },
        },
      },
    });
  });

  // 【補足】第 2 引数 relaxGrammarConstraints=true のときの緩和: 文法（grammar）ベースで出力を制約するエンドポイントは、
  // 中身の無い閉じたオブジェクトや、1999 以上の長さ・要素数の制限を巨大または無効なルールに変換してしまうため削除する。
  // 1998 以下（bounded）は残ることも確認している。
  it('removes grammar-hostile empty objects and repetition limits', () => {
    const schema = {
      type: 'object',
      properties: {
        empty: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        closed: { type: 'object', additionalProperties: false },
        typelessClosed: { additionalProperties: false },
        nullableClosed: {
          type: ['object', 'null'],
          additionalProperties: false,
        },
        bounded: { type: 'string', maxLength: 1998 },
        long: { type: 'string', maxLength: 1999 },
        padded: { type: 'string', minLength: 1999 },
        many: {
          type: 'array',
          maxItems: 1999,
          items: { type: 'string' },
        },
        largeBatch: {
          type: 'array',
          minItems: 1999,
          items: { type: 'string' },
        },
      },
    };

    expect(relaxSchemaForFunctionCalling(schema, true)).toEqual({
      type: 'object',
      properties: {
        empty: { type: 'object' },
        closed: { type: 'object' },
        typelessClosed: {},
        nullableClosed: { type: ['object', 'null'] },
        bounded: { type: 'string', maxLength: 1998 },
        long: { type: 'string' },
        padded: { type: 'string' },
        many: {
          type: 'array',
          items: { type: 'string' },
        },
        largeBatch: {
          type: 'array',
          items: { type: 'string' },
        },
      },
    });
  });

  // 【補足】patternProperties や dependencies などのキーも名前なので、`uniqueItems` という名前でも削除しないことを確認する。
  it('never treats schema-map keys as schema keywords', () => {
    const namedUniqueItems = { uniqueItems: { type: 'string' } };
    const schema = {
      type: 'object',
      patternProperties: namedUniqueItems,
      dependencies: namedUniqueItems,
      dependentSchemas: namedUniqueItems,
      dependentRequired: { uniqueItems: ['value'] },
    };

    expect(relaxSchemaForFunctionCalling(schema)).toEqual(schema);
  });

  // 【補足】const / default / enum / examples の値は「データ」でありスキーマではないので、中に uniqueItems や $schema があっても
  // 削除しない。ただし入力と同じ参照ではなく、コピーが返る（not.toBe）ことも確認している。
  it('does not treat JSON literal values as nested schemas', () => {
    const literal = { uniqueItems: true, $schema: 'literal' };
    const schema = {
      type: 'object',
      const: literal,
      default: literal,
      enum: [literal],
      example: literal,
      examples: [literal],
    };

    const relaxed = relaxSchemaForFunctionCalling(schema) as {
      const: Record<string, unknown>;
    };
    expect(relaxed).toEqual(schema);
    expect(relaxed.const).not.toBe(schema.const);
  });

  // 【補足】純粋関数であること（入力を書き換えない）の確認。ツール定義は使い回されるため、書き換えると他の経路に影響する。
  it('does not mutate the input schema', () => {
    const input = {
      type: 'object',
      properties: { a: { type: 'string' } },
      required: [],
      additionalProperties: false,
    };
    const snapshot = JSON.parse(JSON.stringify(input));
    relaxSchemaForFunctionCalling(input);
    expect(input).toEqual(snapshot);
  });
});
