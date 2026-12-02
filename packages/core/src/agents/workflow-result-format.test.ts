/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workflow-result-format.ts（ワークフロースクリプトが返した結果値を、
// 通知やツール結果に載せる文字列へ変換する共通処理）の単体テスト。
// - stringifyWorkflowResult: 任意の値を JSON 文字列化する。Error・Map・Set・BigInt・循環参照など
//   素の JSON.stringify では情報が消えたり例外になったりする値を扱う。第 2 引数 true で整形 (pretty) 出力。
// - truncateWorkflowText: 文字数上限で切り詰め、末尾に「… (truncated)」を付ける。
// 呼び出し元: packages/core/src/tools/workflow/workflow.ts、workflow-run-registry.ts、
// packages/core/src/tools/agent/agent.ts、packages/cli/src/ui/commands/workflowsCommand.ts など。
// 【補足】runInContext は別レルム（独立したグローバル環境）で評価するため、そこで作った Error は
// こちらの Error クラスのインスタンスではない (instanceof が false)。スクリプトはサンドボックス (VM) で
// 動くので、この状況が実際に起きる。
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  stringifyWorkflowResult,
  truncateWorkflowText,
} from './workflow-result-format.js';

describe('workflow result formatting', () => {
  // 【補足】検証内容: 別レルムの Error は instanceof Error では判定できない（前提の確認）が、内部タグ
  // ([object Error]) で Error と認識し、"Error: disk full" として文字列化すること。
  it('retains the message of an Error created in a different VM realm', () => {
    const failure: unknown = runInContext(
      'new Error("disk full")',
      createContext({}),
    );
    expect(failure).not.toBeInstanceOf(Error);
    expect(Object.prototype.toString.call(failure)).toBe('[object Error]');
    expect(stringifyWorkflowResult(failure)).toBe('Error: disk full');
  });

  // 【補足】検証内容: オブジェクトの中に入れ子になった VM 由来の Error も、圧縮・整形どちらの出力でも
  // メッセージ文字列に変換されること（JSON.stringify の replacer で処理している）。
  it('retains nested VM Error messages in compact and pretty results', () => {
    const failure: unknown = runInContext(
      'new Error("disk full")',
      createContext({}),
    );
    for (const pretty of [false, true]) {
      expect(
        JSON.parse(stringifyWorkflowResult({ errors: [failure] }, pretty)),
      ).toEqual({ errors: ['Error: disk full'] });
    }
  });

  // 【補足】検証内容: メッセージの無い Error でもスタックトレース（内部パスを含み得る）を出さず
  // "Error: " とだけ表示すること。
  it('renders a messageless Error without its runtime stack', () => {
    expect(stringifyWorkflowResult(new Error())).toBe('Error: ');
  });

  // 【補足】検証内容: Map は [キー, 値] の配列、Set は値の配列に変換し、数値キー 1 と文字列キー '1' を
  // 区別したまま保つこと。値の中の Error も文字列化されること。
  it('preserves Map keys, Set values, and nested VM Errors', () => {
    const result: unknown = runInContext(
      `({ failed: new Map([[1, new Error('numeric key')], ['1', new Set(['string key'])]]) })`,
      createContext({}),
    );
    expect(JSON.parse(stringifyWorkflowResult(result))).toEqual({
      failed: [
        [1, 'Error: numeric key'],
        ['1', ['string key']],
      ],
    });
  });

  // 【補足】検証内容: 循環参照を含む値は JSON 化できないため、例外を投げず
  // 「non-JSON-serializable」の代替文言を返すこと。
  it('keeps the fallback for a circular result containing an Error', () => {
    const result: { error: Error; self?: unknown } = {
      error: new Error('disk full'),
    };
    result.self = result;
    expect(stringifyWorkflowResult(result)).toBe(
      '(workflow returned a non-JSON-serializable value of type object)',
    );
  });

  // 【補足】検証内容: stack が無い Error は「名前: メッセージ」(TypeError: invalid input) で表示すること。
  it('renders an Error without a stack using its name and message', () => {
    const error = new TypeError('invalid input');
    error.stack = undefined;
    expect(stringifyWorkflowResult(error)).toBe('TypeError: invalid input');
  });

  // 【補足】検証内容: undefined・文字列・null・BigInt (1n) の扱いが、圧縮出力（通知用）と整形出力（ツール結果用）で
  // 一致すること。BigInt は JSON 化できないので代替文言になる。オブジェクトだけは整形の有無で書式が変わる。
  it('shares result semantics between compact notifications and pretty tool results', () => {
    for (const pretty of [false, true]) {
      expect(stringifyWorkflowResult(undefined, pretty)).toBe(
        '(workflow returned no value)',
      );
      expect(stringifyWorkflowResult('plain', pretty)).toBe('plain');
      expect(stringifyWorkflowResult(null, pretty)).toBe('null');
      expect(stringifyWorkflowResult(1n, pretty)).toContain(
        'non-JSON-serializable',
      );
    }
    expect(stringifyWorkflowResult({ ok: true })).toBe('{"ok":true}');
    expect(stringifyWorkflowResult({ ok: true }, true)).toBe(
      '{\n  "ok": true\n}',
    );
  });

  // 【補足】検証内容: 切り詰め後の長さに「… (truncated)」マーカー自体も含めて上限以内に収めること、
  // 絵文字（サロゲートペア）を分断しないよう 1 文字手前で切ること（そのため長さが 400 ではなく 399 になる）、
  // 上限以内の文字列はそのまま返すこと。
  it('includes the marker in the cap and never splits a Unicode pair', () => {
    const text =
      'x'.repeat(399 - '… (truncated)'.length) + '🙂' + 'tail'.repeat(20);
    const preview = truncateWorkflowText(text, 400);
    expect(preview).toHaveLength(399);
    expect(preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(preview).toMatch(/… \(truncated\)$/);
    expect(truncateWorkflowText('hello', 400)).toBe('hello');
  });
});
