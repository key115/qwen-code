/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  prepareWorkflowSchema,
  validateStructuredResult,
  type WorkflowSchemaValidate,
} from './workflow-schema.js';
import { SchemaValidator } from '../../utils/schemaValidator.js';

// 【補足】このファイルの役割: workflow-schema.ts の単体テスト。
// ワークフロースクリプトの agent({schema}) に渡された JSON Schema を、エージェント起動前に
// prepareWorkflowSchema() で「厳密コンパイル・明白な矛盾検出・専用バリデーター生成」する処理と、
// エージェントの構造化出力を validateStructuredResult() で検証する処理を確かめる。
// 本体は workflow-orchestrator.ts の agent() 実行時（prepareWorkflowSchema）と、構造化出力ツール・
// 再開キャッシュの検証（validateStructuredResult）から呼ばれる。
// 「どのオブジェクトも満たせないスキーマ」を事前に弾けないと、エージェントがトークンを使い切っても
// 出力を返せないため、拒否ケースと誤拒否しないケース（witness 付き）の両方を網羅している。

// 【補足】テスト用ヘルパー: 受理されるはずのスキーマを準備してバリデーター関数を返す（拒否されたら即失敗）。
// prepareWorkflowSchema の戻り値は { ok: true; validate } | { ok: false; error } の判別共用体（discriminated union）で、
// `if (!result.ok)` の後は TypeScript が result を ok:true 側に絞り込むため result.validate を参照できる。
function prepared(schema: unknown): WorkflowSchemaValidate {
  const result = prepareWorkflowSchema(schema);
  if (!result.ok) throw new Error(`expected a usable schema: ${result.error}`);
  return result.validate;
}

// 【補足】テスト用ヘルパー: 拒否されるはずのスキーマを準備し、そのエラーメッセージを返す。
function refusal(schema: unknown): string {
  const result = prepareWorkflowSchema(schema);
  if (result.ok) throw new Error('expected the schema to be refused');
  return result.error;
}

describe('prepareWorkflowSchema', () => {
  // 【補足】そもそも JSON Schema として使えない入力の拒否を検証するグループ。
  describe('refuses a schema that is not a usable JSON Schema object', () => {
    // 【補足】オブジェクト以外（null・配列・真偽値・文字列）は形の名前入りの定型メッセージで拒否される。
    // JSON Schema 仕様上は true も「何でも受理」の有効なスキーマだが、構造化出力では使わせない。
    it.each([
      ['null', null],
      ['an array', [{ type: 'object' }]],
      ['a boolean', true],
      ['a string', 'object'],
    ])('%s', (shape, schema) => {
      expect(refusal(schema)).toBe(
        `agent({schema}): must be a JSON Schema object, got ${shape}.`,
      );
    });

    // 【補足】Ajv の厳密コンパイル（SchemaValidator.compileStrict）で落ちるケース。
    // 綴り間違いのキーワード（propertees）、解決できない/外部の $ref、未対応ドラフトなどを、
    // 「黙って検証を省略」せず明示的に拒否することを確認する。
    it.each([
      ['a non-string type', { type: 42 }],
      ['an unknown keyword', { type: 'object', propertees: {} }],
      ['an unresolvable $ref', { $ref: '#/$defs/Missing' }],
      ['a remote $ref', { $ref: 'https://example.com/schema.json' }],
      [
        'an unsupported draft',
        { $schema: 'https://json-schema.org/draft/2019-09/schema' },
      ],
      ['a malformed required', { type: 'object', required: 'x' }],
    ])('%s', (_name, schema) => {
      expect(refusal(schema)).toMatch(
        /^agent\(\{schema\}\): is not a valid JSON Schema: /,
      );
    });

    // 【補足】$async:true のスキーマは Ajv が Promise を返すバリデーターを作るため拒否する。
    // unhandledRejection リスナーを一時登録し、拒否の過程で処理されない Promise の reject が
    // 発生しない（＝検証を一度も走らせずに拒否している）ことも確認している。
    it('an asynchronous schema, before it can validate anything', () => {
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', listener);
      try {
        expect(
          refusal({
            $async: true,
            type: 'object',
            required: ['n'],
            properties: { n: { type: 'number' } },
          }),
        ).toContain('uses $async');
      } finally {
        process.off('unhandledRejection', listener);
      }
      expect(unhandled).toEqual([]);
    });

    // 【補足】ルートは同期でも、$ref 先の定義に $async があれば拒否されることを確認する。
    it('an asynchronous subschema under a synchronous root', () => {
      expect(
        refusal({
          type: 'object',
          properties: { x: { $ref: '#/definitions/A' } },
          definitions: { A: { $async: true, type: 'string' } },
        }),
      ).toMatch(/^agent\(\{schema\}\): /);
    });

    // 【補足】エラー文にキー名が含まれても、ANSI エスケープ等の制御文字は除去されることを確認する
    // （端末表示の乱れ・偽装を防ぐセキュリティ上の対策）。
    it('strips control characters from the reason', () => {
      const error = refusal({ type: 'object', 'bad\u001b[31mkey': 1 });
      // eslint-disable-next-line no-control-regex
      expect(error).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    });
  });

  // 【補足】コンパイルは通るが、どのオブジェクトも満たせない「矛盾」を findContradiction() が検出し、
  // 問題箇所を JSON Pointer（#/required/1 など）で示すことを検証するグループ。
  describe('contradictions', () => {
    // 【補足】required にあるのに additionalProperties:false で禁止されているプロパティ。
    it('names a required property a closed object forbids', () => {
      expect(
        refusal({
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary', 'answer'],
          additionalProperties: false,
        }),
      ).toBe(
        'agent({schema}): #/required/1 requires "answer", but this object forbids it via additionalProperties:false (it is not in properties and matches no patternProperties).',
      );
    });

    // 【補足】required のプロパティのスキーマが false の場合。キー 'a/b~c' は JSON Pointer の
    // エスケープ規則（/ → ~1、~ → ~0）で a~1b~0c と表記されることも確認している。
    it('names a required property whose schema is false', () => {
      expect(
        refusal({
          type: 'object',
          properties: { 'a/b~c': false },
          required: ['a/b~c'],
        }),
      ).toBe(
        'agent({schema}): #/required/0 requires "a/b~c", but #/properties/a~1b~0c is false, which forbids it.',
      );
    });

    it('names a required property a patternProperties false forbids', () => {
      expect(
        refusal({
          type: 'object',
          patternProperties: { '^x': false },
          required: ['xy'],
        }),
      ).toContain('#/patternProperties/^x is false');
    });

    // 【補足】required の件数が maxProperties を上回る矛盾。
    it('names more required properties than maxProperties allows', () => {
      expect(
        refusal({
          type: 'object',
          required: ['a', 'b', 'c'],
          maxProperties: 2,
        }),
      ).toBe(
        'agent({schema}): #/required lists 3 distinct properties, but #/maxProperties allows at most 2.',
      );
    });

    // 【補足】構造化出力の結果は必ず JSON オブジェクトなので、ルートが type・const・enum で
    // オブジェクトを一切受け付けないスキーマは拒否される。
    it.each([
      [{ type: 'string' }, 'type "string"'],
      [{ type: ['string', 'null'] }, 'type ["string","null"]'],
      [{ const: 'x' }, 'its const is not an object'],
      [{ enum: ['a', 1] }, 'its enum has no object member'],
    ])('refuses a root that excludes every object: %j', (schema, reason) => {
      expect(refusal(schema)).toContain(reason);
    });

    // 【補足】必須かつオブジェクト限定のプロパティは中まで辿り、入れ子の矛盾も検出することを確認する。
    it('follows required object-only properties to a nested contradiction', () => {
      expect(
        refusal({
          type: 'object',
          required: ['outer'],
          properties: {
            outer: {
              type: 'object',
              required: ['inner'],
              additionalProperties: false,
            },
          },
        }),
      ).toContain('#/properties/outer/required/0 requires "inner"');
    });

    // Each schema below accepts at least one object, shown by the witness.
    //
    // 日本語
    // 以下の各スキーマには、受理されるオブジェクトが少なくとも一つあります。それぞれの具体例を示します。
    // 【補足】誤検出（false positive）防止のテスト。矛盾検出は「証明できるものだけ」拒否する保守的な設計で、
    // null 許容・任意プロパティ・anyOf の別分岐・空配列・参照されない定義などで回避できるなら受理する。
    // 各行は [名前, スキーマ, witness（そのスキーマを満たす実例）] で、witness が実際に検証を通る（null）ことまで確かめる。
    it.each([
      [
        'an optional false property',
        { type: 'object', properties: { x: false } },
        {},
      ],
      [
        'a required nullable object whose own rules are impossible',
        {
          type: 'object',
          required: ['x'],
          properties: {
            x: {
              type: ['object', 'null'],
              required: ['y'],
              additionalProperties: false,
            },
          },
        },
        { x: null },
      ],
      [
        'a required object marked nullable',
        {
          type: 'object',
          required: ['x'],
          properties: {
            x: {
              type: 'object',
              nullable: true,
              required: ['y'],
              additionalProperties: false,
            },
          },
        },
        { x: null },
      ],
      [
        'a required key matched by patternProperties',
        {
          type: 'object',
          patternProperties: { '^x$': { type: 'string' } },
          required: ['x'],
          additionalProperties: false,
        },
        { x: 'ok' },
      ],
      [
        'required without properties on an open object',
        { type: 'object', required: ['x'] },
        { x: 1 },
      ],
      [
        'an optional impossible property',
        {
          type: 'object',
          properties: {
            optional: {
              type: 'object',
              required: ['x'],
              additionalProperties: false,
            },
          },
        },
        {},
      ],
      [
        'an impossible branch that is not the only choice',
        {
          anyOf: [
            { type: 'object', required: ['x'], additionalProperties: false },
            { type: 'object' },
          ],
        },
        { y: 1 },
      ],
      [
        'a root $ref',
        {
          $ref: '#/$defs/Output',
          $defs: {
            Output: { type: 'object', properties: { x: { type: 'string' } } },
          },
        },
        { x: 'ok' },
      ],
      [
        'an unreferenced impossible definition',
        {
          type: 'object',
          definitions: {
            Never: {
              type: 'object',
              required: ['x'],
              additionalProperties: false,
            },
          },
        },
        {},
      ],
      [
        'an impossible array item, avoided by an empty array',
        {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['x'],
                additionalProperties: false,
              },
            },
          },
        },
        { items: [] },
      ],
      [
        'a draft-2020-12 schema with a trailing #',
        {
          $schema: 'https://json-schema.org/draft/2020-12/schema#',
          type: 'object',
          properties: {
            tags: { type: 'array', prefixItems: [{ type: 'string' }] },
          },
        },
        { tags: ['a'] },
      ],
      [
        'enum data that looks like a schema',
        {
          type: 'object',
          properties: {
            kind: { enum: [{ required: ['x'], additionalProperties: false }] },
          },
        },
        {},
      ],
    ])('accepts %s', (_name, schema, witness) => {
      const validate = prepared(schema);
      expect(validate(witness)).toBeNull();
    });
  });

  // 【補足】properties で宣言したキーが patternProperties にも一致するケース。Ajv の strict モードは
  // 通常これを警告扱いにするが、allowMatchingProperties で許可し、両方の制約が適用されることを検証する。
  describe('properties that also match patternProperties', () => {
    const overlapping = {
      type: 'object',
      properties: { foo: { type: 'string' } },
      patternProperties: { '^f': { minLength: 1 } },
      required: ['foo'],
    };

    it('prepares the schema and enforces both constraints', () => {
      const validate = prepared(overlapping);
      expect(validate({ foo: 'ok' })).toBeNull();
      expect(validate({ foo: '' })).toContain(
        'must NOT have fewer than 1 characters',
      );
      expect(validate({})).toContain("required property 'foo'");
    });

    it('still refuses an unknown keyword next to the overlap', () => {
      expect(refusal({ ...overlapping, propertees: {} })).toMatch(
        /^agent\(\{schema\}\): is not a valid JSON Schema: /,
      );
    });
  });

  // 【補足】準備済みバリデーターの実際の検証動作を確かめるグループ。
  describe('validation', () => {
    // 【補足】ツール引数検証と同じ型変換（coercion）が効くことの確認。LLM は 'true' や '3' のように
    // 文字列で値を返しがちなので、boolean・string・配列（JSON 文字列）・integer へ変換して受理する。
    // バリデーターは渡したオブジェクトをその場で書き換える（value が変換後の値になる）点に注意。
    it('keeps the four coercion passes of tool parameter validation', () => {
      const validate = prepared({
        type: 'object',
        properties: {
          flag: { type: 'boolean' },
          label: { type: 'string' },
          list: { type: 'array', items: { type: 'string' } },
          count: { type: 'integer' },
          either: { type: ['string', 'number'] },
        },
      });
      const value: Record<string, unknown> = {
        flag: 'true',
        label: 7,
        list: '["a"]',
        count: '3',
        either: 4,
      };
      expect(validate(value)).toBeNull();
      expect(value).toEqual({
        flag: true,
        label: '7',
        list: ['a'],
        count: 3,
        either: 4,
      });
    });

    // 【補足】email など既知の format は検査し、uint64 のような未知の format はエラーにせず素通しする。
    it('checks known formats and tolerates unknown ones', () => {
      const validate = prepared({
        type: 'object',
        properties: {
          email: { type: 'string', format: 'email' },
          id: { type: 'string', format: 'uint64' },
        },
      });
      expect(validate({ email: 'a@b.co', id: 'anything' })).toBeNull();
      expect(validate({ email: 'not-an-email' })).toContain('format');
    });

    // 【補足】共有バリデーターでは初回呼び出しが未検証で通り得る問題（ファイル冒頭の説明参照）が、
    // ここでは起きないことを確認する。
    it('refuses a missing required property on the first call', () => {
      expect(prepared({ type: 'object', required: ['answer'] })({})).toContain(
        "must have required property 'answer'",
      );
    });

    // 【補足】同じ $id を持つ別スキーマが二つあっても、それぞれ独立した Ajv インスタンス
    // （compileIsolated）でコンパイルされ、互いの規則が混ざらないことを確認する。
    it('does not let a shared $id skip validation', () => {
      const first = prepared({
        $id: 'https://example.com/out',
        type: 'object',
        required: ['a'],
      });
      const second = prepared({
        $id: 'https://example.com/out',
        type: 'object',
        required: ['b'],
      });
      expect(second({})).toContain("required property 'b'");
      expect(first({})).toContain("required property 'a'");
      expect(second({ a: 1 })).toContain("required property 'b'");
      expect(first({ b: 1 })).toContain("required property 'a'");
      expect(second({ b: 1 })).toBeNull();
    });

    // 【補足】共有の SchemaValidator（MCP ツール用）が先に同じ $id を登録済みでも、
    // ワークフロー側のバリデーターは影響を受けず検証することを確認する。
    it('does not let an $id the shared validator claimed skip validation', () => {
      const schema = { $id: 'https://example.com/claimed', type: 'object' };
      expect(SchemaValidator.validate(schema, {})).toBeNull();
      const validate = prepared({
        $id: 'https://example.com/claimed',
        type: 'object',
        required: ['x'],
      });
      expect(validate({})).toContain("required property 'x'");
    });

    // 【補足】準備時にスキーマを JSON 経由でディープコピーしているため、呼び出し元が後から
    // 元のオブジェクトを書き換えても検証規則は変わらないことを確認する。
    it('is not changed by later changes to the caller schema', () => {
      const schema: Record<string, unknown> = {
        type: 'object',
        required: ['x'],
      };
      const validate = prepared(schema);
      schema['required'] = [];
      expect(validate({})).toContain("required property 'x'");
    });
  });
});

// 【補足】エージェントの構造化出力を検証するラッパー validateStructuredResult() のテスト。
// 戻り値は { value } か { error } の共用体で、例外を投げずに結果を返す契約を確かめる。
describe('validateStructuredResult', () => {
  const validate = prepared({
    type: 'object',
    properties: { n: { type: 'number' } },
    required: ['n'],
  });

  // 【補足】型変換はコピーに対して行われ、呼び出し元の元の値（n: '5'）は変更されないことを確認する。
  it('returns a validated, coerced copy and leaves the value alone', () => {
    const value = { n: '5' };
    const checked = validateStructuredResult(value, validate);
    expect(checked).toEqual({ value: { n: 5 } });
    expect(value).toEqual({ n: '5' });
  });

  it.each([null, 'text', [1], 3])('refuses a non-object %j', (value) => {
    expect(validateStructuredResult(value, validate)).toEqual({
      error: 'the result is not a JSON object',
    });
  });

  it('reports why an object does not pass', () => {
    expect(validateStructuredResult({}, validate)).toEqual({
      error: expect.stringContaining("required property 'n'"),
    });
  });

  // 【補足】バリデーター自体が例外を投げても、呼び出し元へ例外を伝播させず { error } に変換する。
  it('reports a validator that throws instead of throwing', () => {
    expect(
      validateStructuredResult({}, () => {
        throw new Error('boom');
      }),
    ).toEqual({ error: 'boom' });
  });
});
