/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定（settings.json）を複数スコープ（システム既定・ユーザー・ワークスペース・システム）から
// 1 つにまとめるための深いマージ（deep merge）。キーのパスごとにマージ方法（MergeStrategy）を切り替えられる。
// 呼び出し元: config/settings.ts（customDeepMerge(getMergeStrategyForPath, {}, systemDefaults, user, ...) など）。
// 後に渡したソースほど優先される（同じキーは後勝ち）。

// 【補足】TypeScript の enum は Java の enum に似るが、ここでは各メンバーが文字列値を持つ「文字列 enum」。
export enum MergeStrategy {
  // Replace the old value with the new value. This is the default.
  //
  // 日本語
  // 古い値を新しい値で置き換える。これが既定の動作。
  REPLACE = 'replace',
  // Concatenate arrays.
  //
  // 日本語
  // 配列を連結する。
  CONCAT = 'concat',
  // Merge arrays, ensuring unique values.
  //
  // 日本語
  // 配列をマージし、同じ値は 1 つにまとめる。
  UNION = 'union',
  // Shallow merge objects.
  //
  // 日本語
  // オブジェクトを浅くマージする。
  SHALLOW_MERGE = 'shallow_merge',
}

// 【補足】Mergeable はマージ対象になりうる値のユニオン型（`|` で列挙）。配列要素にも自分自身を使う再帰型。
export type Mergeable =
  | string
  | number
  | boolean
  | null
  | undefined
  | object
  | Mergeable[];

export type MergeableObject = Record<string, Mergeable>;

// 【補足】戻り値の `item is MergeableObject` は型ガード（type guard）。true を返した分岐では
// item が MergeableObject 型として扱われる（Java の instanceof 後の自動キャストに近い）。配列は除外する。
function isPlainObject(item: unknown): item is MergeableObject {
  return !!item && typeof item === 'object' && !Array.isArray(item);
}

function mergeRecursively(
  target: MergeableObject,
  source: MergeableObject,
  getMergeStrategyForPath: (path: string[]) => MergeStrategy | undefined,
  path: string[] = [],
) {
  for (const key of Object.keys(source)) {
    // 【補足】プロトタイプ汚染（prototype pollution）対策: 設定ファイルに `__proto__` 等が書かれていても
    // Object.prototype を書き換えられないよう、危険なキーは無視する。
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    const newPath = [...path, key];
    const srcValue = source[key];
    const objValue = target[key];
    const mergeStrategy = getMergeStrategyForPath(newPath);

    // 【補足】分岐の優先順:
    //   1. SHALLOW_MERGE かつ両方に値あり → 1 階層だけスプレッド構文で合成（source 側が優先）
    //   2. 既存値が配列で CONCAT / UNION 指定 → 連結 / 重複除去して連結（source が配列でなければ 1 要素の配列として扱う）
    //   3. 両方プレーンオブジェクト → 再帰的にマージ
    //   4. source だけオブジェクト → 新しい空オブジェクトにコピー（元オブジェクトとの参照共有を避ける）
    //   5. それ以外（プリミティブ、REPLACE の配列など） → source の値で上書き

    if (mergeStrategy === MergeStrategy.SHALLOW_MERGE && objValue && srcValue) {
      const obj1 =
        typeof objValue === 'object' && objValue !== null ? objValue : {};
      const obj2 =
        typeof srcValue === 'object' && srcValue !== null ? srcValue : {};
      target[key] = { ...obj1, ...obj2 };
      continue;
    }

    if (Array.isArray(objValue)) {
      const srcArray = Array.isArray(srcValue) ? srcValue : [srcValue];
      if (mergeStrategy === MergeStrategy.CONCAT) {
        target[key] = objValue.concat(srcArray);
        continue;
      }
      if (mergeStrategy === MergeStrategy.UNION) {
        target[key] = [...new Set(objValue.concat(srcArray))];
        continue;
      }
    }

    if (isPlainObject(objValue) && isPlainObject(srcValue)) {
      mergeRecursively(objValue, srcValue, getMergeStrategyForPath, newPath);
    } else if (isPlainObject(srcValue)) {
      target[key] = {};
      mergeRecursively(
        target[key] as MergeableObject,
        srcValue,
        getMergeStrategyForPath,
        newPath,
      );
    } else {
      target[key] = srcValue;
    }
  }
  return target;
}

// 【補足】`...sources` は可変長引数（Java の `MergeableObject... sources` 相当）。
// 新しい空オブジェクトに先頭から順にマージするので、引数のオブジェクトを直接書き換えることは基本的にない
// （ただし配列などの値は参照がそのまま結果に入ることがある）。
// falsy なソース（undefined 等）は読み飛ばす。
export function customDeepMerge(
  getMergeStrategyForPath: (path: string[]) => MergeStrategy | undefined,
  ...sources: MergeableObject[]
): MergeableObject {
  const result: MergeableObject = {};

  for (const source of sources) {
    if (source) {
      mergeRecursively(result, source, getMergeStrategyForPath);
    }
  }

  return result;
}
