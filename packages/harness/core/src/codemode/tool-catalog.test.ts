/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-catalog.ts の単体テスト。tool-catalog.ts はツールの JSON Schema を
// 「TypeScript 風の型シグネチャ文字列」に変換し、CodeMode でモデルに見せるツールカタログ
// （`declare const tools: { Read(args: {...}): Promise<...>; ... }`）や検索結果の要約を作る。
// モデルはこの文字列を読んでスクリプトを書くため、型表記の崩れ・コメント注入・トークン超過は
// そのまま誤ったツール呼び出しにつながる。ここではその出力文字列を厳密に固定している。
// estimateTextTokens はカタログがトークン予算内に収まったかを確かめるために使う。
import { estimateTextTokens } from '../utils/tokenCalculation.js';
import { describe, expect, it, vi } from 'vitest';
import {
  compactToolMatch,
  describeProgrammaticContract,
  describeProgrammaticInput,
  describeProgrammaticResult,
  describeProgrammaticTool,
  renderToolCatalog,
  schemaToTs,
  toolAccessor,
} from './tool-catalog.js';

describe('TypeScript tool catalog', () => {
  // 【補足】compactToolMatch() のキャッシュ動作を検証する。
  // 1. definition を getter にして vi.fn() で呼び出し回数を数える（definition の生成は重い想定）
  // 2. 1 回目の結果オブジェクトを書き換えても、2 回目の結果は影響を受けない
  //    （キャッシュの中身をそのまま返さず、毎回新しいオブジェクトを作っている）
  // 3. 同じ entry に対して definition は 1 回しか読まれない（WeakMap キャッシュが効いている）
  // 4. 別の entry オブジェクトなら、キャッシュは共有されず新しい定義が反映される
  // about は説明文の最初の 1 文（'Read a file.'）だけになることも確認している。
  it('caches compact rendering per catalog entry without sharing result objects', () => {
    const definition = vi.fn(() => ({
      description: 'Read a file. More details.',
      inputSchema: { type: 'string' },
    }));
    const entry = {
      name: 'Read',
      description: '',
      get definition() {
        return definition();
      },
    };
    const first = compactToolMatch(entry);
    expect(first).toEqual({ name: 'Read', about: 'Read a file.', input: 'string' });
    first.input = 'changed';
    expect(compactToolMatch(entry)).toEqual({
      name: 'Read',
      about: 'Read a file.',
      input: 'string',
    });
    expect(definition).toHaveBeenCalledTimes(1);
    expect(
      compactToolMatch({
        name: 'Read',
        description: '',
        definition: { description: 'Updated.', inputSchema: { type: 'number' } },
      }),
    ).toEqual({ name: 'Read', about: 'Updated.', input: 'number' });
  });

  // 【補足】definition（詳細なスキーマ情報）が無いエントリでも、description から about を作り、
  // input は 'unknown' にフォールバックすることを検証する。
  it('preserves compact fallbacks when catalog metadata is absent', () => {
    expect(
      compactToolMatch({
        name: 'Read',
        description: 'Read files. Details.',
      }),
    ).toEqual({ name: 'Read', about: 'Read files.', input: 'unknown' });
  });

  // 【補足】schemaToTs() の主要な JSON Schema → TS 型の変換規則を検証する。
  // - enum → 文字列リテラルのユニオン（"a" | "b"）
  // - required に無いプロパティは `?:`（オプショナル）
  // - type: ['integer', 'null'] → number | null（integer は TS では number）
  // - 識別子として書けないキー（'-n'）は引用符で囲む
  // - ネストした object の配列 → Array<{...}>、const → リテラル型（1）
  // - additionalProperties → Record<string, number>、anyOf → ユニオン
  // - 空スキーマは unknown、properties の無い object は Record<string, unknown>
  it('renders common JSON Schema shapes as compact TypeScript', () => {
    expect(
      schemaToTs(
        {
          type: 'object',
          required: ['mode', 'paths'],
          properties: {
            mode: { enum: ['a', 'b'] },
            paths: { type: 'array', items: { type: 'string' } },
            limit: { type: ['integer', 'null'] },
            '-n': { type: 'boolean' },
            nested: {
              type: 'array',
              items: { type: 'object', properties: { id: { const: 1 } } },
            },
            extra: { type: 'object', additionalProperties: { type: 'number' } },
            either: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          },
        },
        { docs: false },
      ),
    ).toBe(
      [
        '{',
        '  mode: "a" | "b";',
        '  paths: string[];',
        '  limit?: number | null;',
        '  "-n"?: boolean;',
        '  nested?: Array<{',
        '    id?: 1;',
        '  }>;',
        '  extra?: Record<string, number>;',
        '  either?: string | number;',
        '}',
      ].join('\n'),
    );
    expect(schemaToTs({}, { docs: false })).toBe('unknown');
    expect(schemaToTs({ type: 'object' }, { docs: false })).toBe(
      'Record<string, unknown>',
    );
  });

  // 【補足】2 つの安全策を検証する。
  // 1. 20 段ネストしたスキーマでも、最大深さ（MAX_DEPTH）で打ち切って unknown にする
  //    （巨大・循環的なスキーマで出力が膨らむのを防ぐ）
  // 2. description に含まれる `*/` を `*\/` にエスケープする。エスケープしないと生成される
  //    `/** ... */` コメントがそこで閉じてしまい、後続の説明文が TS コードとして解釈される。
  it('bounds recursion and escapes doc comments', () => {
    let schema: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 20; i++)
      schema = { type: 'object', properties: { x: schema } };
    expect(schemaToTs(schema, { docs: false })).toContain('unknown');
    expect(
      schemaToTs(
        {
          type: 'object',
          properties: { a: { type: 'string', description: 'ends */ here' } },
        },
        { docs: true },
      ),
    ).toContain('/** ends *\\/ here */');
  });

  // 【補足】renderToolCatalog() のトークン予算処理を検証する。予算（ここでは 150 トークン）に収まらない
  // シグネチャ（Huge）は途中で切らずに丸ごと省き、収まるもの（Read）だけを載せる。
  // 省いたツールがあれば 'Additional tools ...'（searchTools などで探せるという案内）を付け、
  // 全体が予算以内であることも確認する。途中で切れた型定義はモデルを混乱させるため。
  it('bounds the catalog without cutting signatures and advertises omitted tools', () => {
    const small = '  Read(args: { path: string }): Promise<string>;';
    const huge =
      '  Huge(args: { ' +
      'lots: string; '.repeat(2000) +
      '}): Promise<string>;';
    const catalog = renderToolCatalog([huge, small], 150);
    expect(catalog).toContain(small);
    expect(catalog).not.toContain('Huge(args');
    expect(catalog).toContain('Additional tools');
    expect(estimateTextTokens(catalog)).toBeLessThanOrEqual(150);
  });

  // 【補足】ツール 1 つ分の各種表示を検証する。
  // - toolAccessor(): 識別子なら tools.Read、ハイフン入りなど識別子でなければ tools["mcp-x"]
  // - describeProgrammaticInput(): 引数の型（不正な引数で呼ばれたときの修正ヒントに使う）
  // - describeProgrammaticResult(): CodeMode での戻り値の型の説明文
  // - describeProgrammaticTool(): 説明＋完全なシグネチャ
  // - describeProgrammaticContract(): カタログの 1 メンバー。docs=true なら `/** ... */` で
  //   ツールとプロパティの説明を埋め込む
  it('renders accessors, input repair hints and catalog members', () => {
    const tool = {
      name: 'Read',
      description: 'Read a file.',
      parametersJsonSchema: {
        type: 'object',
        required: ['file_path'],
        properties: { file_path: { type: 'string', description: 'Path.' } },
      },
    };
    const output = {
      type: 'object',
      required: ['content'],
      properties: { content: { type: 'string' } },
    };
    expect(toolAccessor('Read')).toBe('tools.Read');
    expect(toolAccessor('mcp-x')).toBe('tools["mcp-x"]');
    expect(describeProgrammaticInput(tool)).toBe(
      'tools.Read(args: {\n  file_path: string;\n})',
    );
    expect(describeProgrammaticResult('Read', output)).toBe(
      'CodeMode: tools.Read(args) resolves to { content: string; }.',
    );
    expect(describeProgrammaticTool(tool, output)).toContain(
      'Read a file.\ntools.Read(args: {\n  file_path: string;\n}): Promise<{\n  content: string;\n}>',
    );
    expect(describeProgrammaticResult('mcp-x', output)).toContain(
      'tools["mcp-x"](args)',
    );
    expect(
      renderToolCatalog([describeProgrammaticContract(tool, output, false)]),
    ).toBe(
      'declare const tools: {\n  Read(args: {\n    file_path: string;\n  }): Promise<{\n    content: string;\n  }>;\n};',
    );
    expect(describeProgrammaticContract(tool, output, true)).toContain(
      '  /** Read a file. */\n  Read(args: {\n    /** Path. */\n',
    );
  });

  // 【補足】長い説明文は MAX_DOC_CHARS で切り詰めて '…' を付けるが、末尾に付ける CodeMode 用の
  // 注記（note）は切らずに必ず残ることを検証する。注記にはスクリプト内での使い方の制約など
  // モデルに必ず伝えたい情報が入るため。
  it('truncates long descriptions but keeps the CodeMode note whole', () => {
    const tool = {
      name: 'Read',
      description: 'Reads files. '.repeat(60),
      parametersJsonSchema: { type: 'object', properties: {} },
    };
    const note = 'Text files only.';
    const comment = describeProgrammaticContract(tool, {}, true, note).split(
      '\n',
    )[0];
    expect(comment).toContain('…');
    expect(comment.endsWith(`${note} */`)).toBe(true);
  });
});
