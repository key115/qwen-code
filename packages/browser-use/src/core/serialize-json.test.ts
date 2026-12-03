/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { serializeJson } from './serialize-json.js';

// 【補足】このファイルの役割: src/core/serialize-json.ts の serializeJson()（JSON.stringify より厳格に、
// JSON として表せない値を黙って変換せず拒否する文字列化）の単体テスト。
// この関数は src/playwright/locator-operations.ts で serializeJson.toString() としてソース文字列化され、
// ページ内で実行されるスクリプトに埋め込まれる（evaluate の結果を JSON 化可能な値に限定するため）。
// そのため「別レルム（別の JS 実行環境）の値を扱えること」「ページ側に改変されうる挙動
// （toJSON、イテレーター）に依存しないこと」が重要な検証観点になる。
describe('evaluation JSON serialization', () => {
  // 【補足】別 VM レルムで作られたオブジェクト（Object.prototype が別物）、プロトタイプが null のオブジェクト、
  // 同じオブジェクトへの重複参照（循環ではない）をすべて正しく JSON 化できることを確認する。
  it('supports cross-realm JSON data, null prototypes, and repeated references', () => {
    const record = Object.assign(Object.create(null), { value: 1 });
    const data = vm.runInNewContext('({ list: [true, null, "text", 1.5] })');
    expect(JSON.parse(serializeJson([data, record, record]))).toEqual([
      { list: [true, null, 'text', 1.5] },
      { value: 1 },
      { value: 1 },
    ]);
  });

  // 【補足】循環参照、穴のある配列（new Array(2)）、配列に付けた余分なプロパティ、列挙可能な Symbol キーは
  // JSON.stringify なら黙って欠落・null 化されるが、serializeJson ではすべて例外にすることを確認する。
  it('rejects cycles, sparse arrays, extra array properties, and enumerable symbols', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    for (const value of [
      cycle,
      new Array(2),
      Object.assign([1], { extra: true }),
      { [Symbol('value')]: 1 },
    ]) {
      expect(() => serializeJson(value)).toThrow('JSON-serializable');
    }
  });

  // 【補足】getter は 1 回だけ読む（2 回目以降は NaN を返す意地悪な getter でも 42 が採用される）こと、
  // および toJSON フック（JSON.stringify が自動で呼ぶ変換関数）を呼ばないことを確認する。
  // 列挙不可の toJSON は無視され、列挙可能な toJSON（関数値）は JSON 化できない値として拒否される。
  // ページが仕込んだ toJSON や getter で結果をすり替えられないようにするため。
  it('reads getters once and never invokes a toJSON hook', () => {
    let reads = 0;
    const value = {
      get answer() {
        reads++;
        return reads === 1 ? 42 : NaN;
      },
    };
    Object.defineProperty(value, 'toJSON', { value: () => 'wrong' });
    expect(serializeJson(value)).toBe('{"answer":42}');
    expect(reads).toBe(1);
    expect(() => serializeJson({ toJSON: () => 1 })).toThrow(
      'JSON-serializable',
    );
  });

  // 【補足】関数のソース文字列を別 VM レルムで評価し直した「注入版」でも動くこと（モジュールの import や外部変数に依存しない）、
  // そして配列の Symbol.iterator を差し替えても（ここでは [9] を返す）影響を受けず、本来の要素 [1,2] を
  // 出力することを確認する。Infinity のような非有限数は注入版でも拒否される。
  it('keeps the injected encoder independent of its module and array iterators', () => {
    const encode = vm.runInNewContext(
      `(${serializeJson.toString()})`,
    ) as typeof serializeJson;
    const data = [1, 2];
    Object.defineProperty(data, Symbol.iterator, {
      value: () => [9][Symbol.iterator](),
    });
    expect(encode(data)).toBe('[1,2]');
    expect(() => encode({ nested: Infinity })).toThrow('JSON-serializable');
  });
});
