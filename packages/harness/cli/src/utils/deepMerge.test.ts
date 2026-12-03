/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { customDeepMerge } from './deepMerge.js';
import { MergeStrategy } from '../config/settingsSchema.js';

// 【補足】このファイルの役割: deepMerge.ts の customDeepMerge() のテスト。複数スコープの settings.json
// （システム既定 → User → Project など）を 1 つの設定にまとめるときに使う深いマージ関数。
// 第 1 引数 getMergeStrategy は「キーのパス（例: ['hooks', 'disabled']）→ マージ方法」を返す関数で、
// 設定スキーマ（config/settingsSchema.ts）の定義に従って次のどれかを選ぶ:
//   - undefined（既定）: オブジェクトは再帰的にマージ、配列やプリミティブは後勝ちで置き換え
//   - CONCAT: 配列を連結（例: フック一覧はスコープをまたいで全部実行したい）
//   - UNION: 配列の和集合（重複除去。例: 無効化リスト）
//   - SHALLOW_MERGE: そのオブジェクトのプロパティを 1 段だけマージ
// 後に渡したソースほど優先される（Project が User を上書きする、という設定の優先順位を表す）。

describe('customDeepMerge', () => {
  it('should merge simple objects', () => {
    const target = { a: 1, b: 2 };
    const source = { b: 3, c: 4 };
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    expect(result).toEqual({ a: 1, b: 3, c: 4 });
  });

  it('should merge nested objects', () => {
    const target = { a: { x: 1 }, b: 2 };
    const source = { a: { y: 2 }, c: 3 };
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    expect(result).toEqual({ a: { x: 1, y: 2 }, b: 2, c: 3 });
  });

  it('should replace arrays by default', () => {
    const target = { a: [1, 2] };
    const source = { a: [3, 4] };
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    expect(result).toEqual({ a: [3, 4] });
  });

  it('should concatenate arrays with CONCAT strategy', () => {
    const target = { a: [1, 2] };
    const source = { a: [3, 4] };
    const getMergeStrategy = (path: string[]) =>
      path.join('.') === 'a' ? MergeStrategy.CONCAT : undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    expect(result).toEqual({ a: [1, 2, 3, 4] });
  });

  it('should union arrays with UNION strategy', () => {
    const target = { a: [1, 2, 3] };
    const source = { a: [3, 4, 5] };
    const getMergeStrategy = (path: string[]) =>
      path.join('.') === 'a' ? MergeStrategy.UNION : undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    expect(result).toEqual({ a: [1, 2, 3, 4, 5] });
  });

  it('should shallow merge objects with SHALLOW_MERGE strategy', () => {
    const target = { a: { x: 1, y: 1 } };
    const source = { a: { y: 2, z: 2 } };
    const getMergeStrategy = (path: string[]) =>
      path.join('.') === 'a' ? MergeStrategy.SHALLOW_MERGE : undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    // This is still a deep merge, but the properties of the object are merged.
    // 深いマージであり、オブジェクトのプロパティもマージする。
    expect(result).toEqual({ a: { x: 1, y: 2, z: 2 } });
  });

  it('should handle multiple source objects', () => {
    const target = { a: 1 };
    const source1 = { b: 2 };
    const source2 = { c: 3 };
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, target, source1, source2);
    expect(result).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('should return an empty object if no sources are provided', () => {
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy);
    expect(result).toEqual({});
  });

  it('should return a deep copy of the first source if only one is provided', () => {
    // 【補足】ソースが 1 つでも同じ参照を返さずコピーを返す（toEqual で中身は同じ、not.toBe で別物）。
    // 結果を後で書き換えても元の設定オブジェクトに影響しないようにするため。
    const target = { a: { b: 1 } };
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, target);
    expect(result).toEqual(target);
    expect(result).not.toBe(target);
  });

  it('should not mutate the original source objects', () => {
    // 【補足】JSON.parse(JSON.stringify(x)) は手軽なディープコピーのイディオム。マージ前の内容を
    // 保存しておき、マージ後もソースが一切書き換わっていないことを確認する。
    const target = { a: { x: 1 }, b: [1, 2] };
    const source = { a: { y: 2 }, b: [3, 4] };
    const originalTarget = JSON.parse(JSON.stringify(target));
    const originalSource = JSON.parse(JSON.stringify(source));
    const getMergeStrategy = () => undefined;

    customDeepMerge(getMergeStrategy, target, source);

    expect(target).toEqual(originalTarget);
    expect(source).toEqual(originalSource);
  });

  it('should not mutate sources when merging multiple levels deep', () => {
    const s1 = { data: { common: { val: 'from s1' }, s1_only: true } };
    const s2 = { data: { common: { val: 'from s2' }, s2_only: true } };
    const s1_original = JSON.parse(JSON.stringify(s1));
    const s2_original = JSON.parse(JSON.stringify(s2));

    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, s1, s2);

    expect(s1).toEqual(s1_original);
    expect(s2).toEqual(s2_original);
    expect(result).toEqual({
      data: {
        common: { val: 'from s2' },
        s1_only: true,
        s2_only: true,
      },
    });
  });

  it('should handle complex nested strategies', () => {
    const target = {
      level1: {
        arr1: [1, 2],
        arr2: [1, 2],
        obj1: { a: 1 },
      },
    };
    const source = {
      level1: {
        arr1: [3, 4],
        arr2: [2, 3],
        obj1: { b: 2 },
      },
    };
    const getMergeStrategy = (path: string[]) => {
      const p = path.join('.');
      if (p === 'level1.arr1') return MergeStrategy.CONCAT;
      if (p === 'level1.arr2') return MergeStrategy.UNION;
      if (p === 'level1.obj1') return MergeStrategy.SHALLOW_MERGE;
      return undefined;
    };

    const result = customDeepMerge(getMergeStrategy, target, source);

    expect(result).toEqual({
      level1: {
        arr1: [1, 2, 3, 4],
        arr2: [1, 2, 3],
        obj1: { a: 1, b: 2 },
      },
    });
  });

  it('should not pollute the prototype', () => {
    // 【補足】プロトタイプ汚染（prototype pollution）対策の確認。JavaScript では全オブジェクトが
    // Object.prototype を共有しているため、悪意ある設定ファイルの "__proto__" / "constructor.prototype" /
    // "prototype" キーをそのままマージすると、プログラム中のすべての {} に任意のプロパティが生えてしまう
    // （Java にはない JS 特有の脆弱性）。これらのキーは無視され、空の {} にも何も追加されないことを確認する。
    const maliciousSource = JSON.parse('{"__proto__": {"polluted1": "true"}}');
    const getMergeStrategy = () => undefined;
    let result = customDeepMerge(getMergeStrategy, {}, maliciousSource);

    expect(result).toEqual({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(({} as any).polluted1).toBeUndefined();

    const maliciousSource2 = JSON.parse(
      '{"constructor": {"prototype": {"polluted2": "true"}}}',
    );
    result = customDeepMerge(getMergeStrategy, {}, maliciousSource2);
    expect(result).toEqual({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(({} as any).polluted2).toBeUndefined();

    const maliciousSource3 = JSON.parse('{"prototype": {"polluted3": "true"}}');
    result = customDeepMerge(getMergeStrategy, {}, maliciousSource3);
    expect(result).toEqual({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(({} as any).polluted3).toBeUndefined();
  });

  it('should use additionalProperties merge strategy for dynamic properties', () => {
    // Simulates how hooks work: hooks.disabled uses UNION, but hooks.PreToolUse (dynamic) uses CONCAT
    // フックのマージを再現する。hooks.disabled は UNION、動的な hooks.PreToolUse は CONCAT を使う。
    const target = {
      hooks: {
        PreToolUse: [{ command: 'user-hook-1' }, { command: 'user-hook-2' }],
        disabled: ['hook-a'],
      },
    };
    const source = {
      hooks: {
        PreToolUse: [{ command: 'workspace-hook-1' }],
        disabled: ['hook-b'],
      },
    };

    // Mock the getMergeStrategyForPath behavior for hooks
    // フック用に getMergeStrategyForPath の動作をモックにする。
    const getMergeStrategy = (path: string[]) => {
      const p = path.join('.');
      // hooks.disabled uses UNION strategy (explicitly defined in schema)
      // hooks.disabled はスキーマで明示した UNION を使う。
      if (p === 'hooks.disabled') return MergeStrategy.UNION;
      // hooks.PreToolUse uses CONCAT strategy (via additionalProperties)
      // hooks.PreToolUse は additionalProperties に従い CONCAT を使う。
      if (p === 'hooks.PreToolUse') return MergeStrategy.CONCAT;
      return undefined;
    };

    const result = customDeepMerge(getMergeStrategy, target, source);

    // PreToolUse should concatenate
    // PreToolUse は配列を連結する。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((result as any)['hooks']['PreToolUse']).toEqual([
      { command: 'user-hook-1' },
      { command: 'user-hook-2' },
      { command: 'workspace-hook-1' },
    ]);
    // disabled should union (deduplicate)
    // disabled は和集合を取り、重複を除く。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((result as any)['hooks']['disabled']).toEqual(['hook-a', 'hook-b']);
  });

  it('should overwrite primitive with object', () => {
    const target = { a: 1 };
    const source = { a: { b: 2 } };
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    expect(result).toEqual({ a: { b: 2 } });
  });

  it('should overwrite object with primitive', () => {
    const target = { a: { b: 2 } };
    const source = { a: 1 };
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    expect(result).toEqual({ a: 1 });
  });

  it('should not overwrite with undefined', () => {
    // 【補足】ソース側の値が undefined のキーは「未設定」とみなし、既存の値を消さない。
    const target = { a: 1 };
    const source = { a: undefined };
    const getMergeStrategy = () => undefined;
    const result = customDeepMerge(getMergeStrategy, target, source);
    expect(result).toEqual({ a: 1 });
  });
});
