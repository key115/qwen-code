/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests for `--json-schema` headless structured output.
 *
 * Validates that:
 *   - A valid schema makes the synthetic `structured_output` tool the only
 *     way for the model to terminate, and the submitted args land in the
 *     result message's `structured_result` field.
 *   - Schema validation happens at CLI parse time; bad schemas fail fast
 *     with a non-zero exit code instead of silently no-oping at runtime.
 *   - File-based schemas (`@/path/to/schema.json`) are loaded and parsed.
 *
 * 日本語
 * `--json-schema` によるヘッドレスの構造化出力（structured output）の統合テスト。
 *
 * 次を検証する:
 *   - 有効なスキーマを渡すと、合成ツール `structured_output` がモデルにとって唯一の終了手段になり、
 *     送信された引数が result メッセージの `structured_result` フィールドに入る。
 *   - スキーマの検証は CLI の引数解析時に行われる。不正なスキーマは実行時に黙って無視されるのではなく、
 *     0 以外の終了コードで即座に失敗する。
 *   - ファイル指定のスキーマ（`@/path/to/schema.json`）が読み込まれ、解析される。
 *
 * 【補足】このファイルの役割: 上記をビルド済み CLI の実行で確かめる。合成ツールの定義は packages/core/src/tools/syntheticOutput.ts。成功系のテストは実モデルに依頼するため、
 * モデルが structured_output ツールを正しく呼べるかにも依存する。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TestRig, validateModelOutput } from '../test-helper.js';

// 【補足】json 出力の result メッセージのうち、テストで参照するフィールドの型。
interface ResultMessage {
  type: string;
  is_error: boolean;
  result?: string;
  structured_result?: unknown;
  error?: { message: string };
}

// 【補足】JSON 出力（メッセージ配列）から type === 'result' のメッセージを探す。
// `(msg): msg is ResultMessage => ...` は型述語（type predicate）付きのコールバックで、
// find の戻り値型を ResultMessage に絞り込める（Java の instanceof による絞り込みに近い）。
function findResultMessage(parsed: unknown): ResultMessage | undefined {
  if (!Array.isArray(parsed)) return undefined;
  return parsed.find(
    (msg): msg is ResultMessage =>
      typeof msg === 'object' &&
      msg !== null &&
      (msg as { type?: unknown }).type === 'result',
  );
}

describe('--json-schema headless structured output', () => {
  let rig: TestRig;

  afterEach(async () => {
    if (rig) await rig.cleanup();
  });

  // 【補足】インラインの JSON スキーマ（answer: number）を渡し、structured_result.answer が 4 になること、
  // result 文字列がその JSON 文字列化であること、structured_output ツールが実際に呼ばれたことを確認する。
  it('emits structured_result when the model fills the schema', async () => {
    rig = new TestRig();
    await rig.setup('json-schema-inline');

    const schema = JSON.stringify({
      type: 'object',
      required: ['answer'],
      properties: {
        answer: { type: 'number' },
      },
      additionalProperties: false,
    });

    const stdout = await rig.run(
      'What is 2 + 2? Submit it via the structured_output tool.',
      '--output-format',
      'json',
      '--json-schema',
      schema,
    );

    const parsed = JSON.parse(stdout);
    const result = findResultMessage(parsed);
    expect(result, 'expected a result message').toBeDefined();
    expect(result!.is_error).toBe(false);
    expect(result, 'expected structured_result on success').toHaveProperty(
      'structured_result',
    );

    const structured = result!.structured_result as { answer?: unknown };
    expect(structured).toBeTypeOf('object');
    expect(structured.answer).toBe(4);

    // The `result` string must be the JSON-stringified payload (contract).
    // 日本語: `result` 文字列は送信内容（payload）を JSON 文字列化したものでなければならない（契約）。
    expect(typeof result!.result).toBe('string');
    expect(JSON.parse(result!.result!)).toEqual(structured);

    // The structured_output tool must have been invoked.
    // 日本語: structured_output ツールが呼び出されていなければならない。
    const toolLogs = rig.readToolLogs();
    const found = toolLogs.find(
      (l) => l.toolRequest.name === 'structured_output',
    );
    expect(
      found,
      `expected structured_output tool call, saw: ${toolLogs.map((l) => l.toolRequest.name).join(', ')}`,
    ).toBeTruthy();

    validateModelOutput(stdout, null, 'json-schema inline');
  });

  // 【補足】`--json-schema @<パス>` 形式でファイルからスキーマを読み込めることを確認する（city / country の 2 項目）。
  it('loads a schema from disk via the @path syntax', async () => {
    rig = new TestRig();
    await rig.setup('json-schema-file');

    const schemaPath = join(rig.testDir!, 'schema.json');
    writeFileSync(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['city', 'country'],
        properties: {
          city: { type: 'string' },
          country: { type: 'string' },
        },
        additionalProperties: false,
      }),
    );

    const stdout = await rig.run(
      'What is the capital of France and what country is it in? Submit via structured_output.',
      '--output-format',
      'json',
      '--json-schema',
      `@${schemaPath}`,
    );

    const result = findResultMessage(JSON.parse(stdout));
    expect(result?.is_error).toBe(false);
    const structured = result!.structured_result as {
      city?: unknown;
      country?: unknown;
    };
    expect(structured).toBeTypeOf('object');
    expect(typeof structured.city).toBe('string');
    expect(typeof structured.country).toBe('string');
    expect(String(structured.city).toLowerCase()).toContain('paris');
  });

  // 【補足】JSON として解析できない文字列を渡すと、引数解析時にエラー終了することを確認する。
  // rig.run() は非 0 終了で例外を投げるので、expect.fail に到達したら失敗とする。
  it('fails fast at CLI parse time on invalid JSON', async () => {
    rig = new TestRig();
    await rig.setup('json-schema-bad-json');

    let thrown: Error | undefined;
    try {
      await rig.run('hi', '--json-schema', '{not valid json');
      expect.fail('expected non-zero exit on invalid JSON');
    } catch (e) {
      thrown = e as Error;
    }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toMatch(/--json-schema is not valid JSON/i);
  });

  // 【補足】JSON としては正しいが JSON Schema として不正なスキーマを渡すと、引数解析時にエラー終了することを確認する。
  it('fails fast at CLI parse time on invalid JSON Schema', async () => {
    rig = new TestRig();
    await rig.setup('json-schema-bad-schema');

    // Root type is `object` so the root-accepts-object precheck passes;
    // Ajv strict-compile then rejects the unknown nested `type`.
    //
    // 日本語
    // ルートの type は `object` なので「ルートがオブジェクトを受け付けるか」の事前チェックは通り、
    // その後の Ajv（JSON Schema 検証ライブラリ）の strict コンパイルが、ネストした未知の `type` を拒否する。
    let thrown: Error | undefined;
    try {
      await rig.run(
        'hi',
        '--json-schema',
        JSON.stringify({
          type: 'object',
          properties: { x: { type: 'this-is-not-a-real-type' } },
        }),
      );
      expect.fail('expected non-zero exit on invalid schema');
    } catch (e) {
      thrown = e as Error;
    }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toMatch(
      /--json-schema is not a valid JSON Schema/i,
    );
  });

  // 【補足】存在しないスキーマファイルを指定すると「読めない」エラーで終了することを確認する。
  it('rejects a missing schema file', async () => {
    rig = new TestRig();
    await rig.setup('json-schema-missing-file');

    let thrown: Error | undefined;
    try {
      await rig.run('hi', '--json-schema', '@/tmp/__does_not_exist__.json');
      expect.fail('expected non-zero exit on missing file');
    } catch (e) {
      thrown = e as Error;
    }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toMatch(/--json-schema could not read/i);
  });

  // 【補足】スキーマ指定時にモデルが structured_output を呼ばずにプレーンテキストで終わった場合、
  // 終了コード 1・is_error=true・「Model produced plain text」のエラーになることを確認する。
  it('exits 1 with is_error=true when the model emits plain text instead of calling structured_output', async () => {
    rig = new TestRig();
    await rig.setup('json-schema-plain-text-error');

    const schema = JSON.stringify({
      type: 'object',
      required: ['answer'],
      properties: { answer: { type: 'string' } },
      additionalProperties: false,
    });

    // Force the model down the plain-text path deterministically by
    // excluding the synthetic tool from the registry. Without
    // structured_output available, the model has no choice but to emit
    // plain text, which is exactly the failure mode this branch handles
    // (`config.getJsonSchema()` set + no submission == exit 1 + isError).
    //
    // 日本語
    // 合成ツールをツールレジストリから除外することで、モデルを確実にプレーンテキストの経路へ進ませる。
    // structured_output が使えなければ、モデルはプレーンテキストを出すしかなく、それこそがこの分岐が扱う失敗パターン
    // （`config.getJsonSchema()` が設定済み + 送信なし == 終了コード 1 + isError）である。
    let thrown: Error | undefined;
    try {
      await rig.run(
        'Reply with the literal text "ok".',
        '--output-format',
        'json',
        '--json-schema',
        schema,
        '--exclude-tools',
        'structured_output',
      );
      expect.fail('expected non-zero exit when model emits plain text');
    } catch (e) {
      thrown = e as Error;
    }

    expect(thrown).toBeDefined();

    // Stdout (containing the JSON result array) is captured in the error
    // body in JSON-output mode.
    //
    // 日本語
    // JSON 出力モードでは、stdout（JSON の result 配列を含む）がエラー本文に取り込まれている。
    const stdoutMatch = thrown!.message.match(
      /Stdout:\n([\s\S]*?)(?:\n\nStderr:|$)/,
    );
    expect(
      stdoutMatch,
      `expected JSON stdout in error body, got: ${thrown!.message.slice(0, 400)}`,
    ).toBeTruthy();

    const parsed = JSON.parse(stdoutMatch![1]);
    const result = findResultMessage(parsed);
    expect(result).toBeDefined();
    expect(result!.is_error).toBe(true);
    expect(result!.error?.message).toMatch(/Model produced plain text/i);

    // structured_output must NOT have been called (otherwise the success
    // branch would have terminated and we'd never hit this code path).
    //
    // 日本語
    // structured_output は呼ばれていてはならない（呼ばれていれば成功分岐で終了しており、このコード経路には来ない）。
    const calls = rig.readToolLogs().map((l) => l.toolRequest.name);
    expect(calls).not.toContain('structured_output');
  });
});
