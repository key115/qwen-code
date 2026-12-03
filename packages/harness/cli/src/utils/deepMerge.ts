/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MergeStrategy } from '../config/settingsSchema.js';

// 【補足】このファイルの役割: 複数階層の設定（システム既定 → ユーザー → ワークスペース → システム上書き
// など）を 1 つの設定オブジェクトに深くマージする。キーごとのマージ方法（配列を連結するか、重複排除して
// 和集合にするか、浅くマージするか、上書きするか）は settingsSchema.ts の MergeStrategy で決まり、
// 呼び出し側が getMergeStrategyForPath() で「このパスはどの戦略か」を答える。
// 主な呼び出し元: config/settings.ts（customDeepMerge()）。後に渡したソースほど優先（後勝ち）。

// 【補足】マージ対象になりうる値の型（JSON で表せる値とほぼ同じ）。

export type Mergeable =
  | string
  | number
  | boolean
  | null
  | undefined
  | object
  | Mergeable[];

export type MergeableObject = Record<string, Mergeable>;

function isPlainObject(item: unknown): item is MergeableObject {
  return !!item && typeof item === 'object' && !Array.isArray(item);
}

// 【補足】source の各キーを target に取り込む（target を直接書き換える）。キーごとの分岐:
//  1. SHALLOW_MERGE 指定で両方に値がある → 1 階層だけ `{...旧, ...新}` で合成（中までは再帰しない）。
//  2. 既存値が配列で CONCAT → 連結、UNION → 連結後に Set で重複排除。指定なしなら後述の上書きへ。
//  3. 両方がプレーンオブジェクト → 再帰的にマージ。
//  4. 新しい値だけがオブジェクト → 空オブジェクトを作ってそこへ再帰コピー（source を共有参照しないため）。
//  5. それ以外（プリミティブ、配列の既定動作など）→ 新しい値で上書き。
// source 側が undefined のキーは「未指定」とみなして既存値を残す。
// 型 `${MergeStrategy}` はテンプレートリテラル型で、enum の値の文字列そのもの（'concat' 等）も受け付けるための書き方。
function mergeRecursively(
  target: MergeableObject,
  source: MergeableObject,
  getMergeStrategyForPath: (path: string[]) => `${MergeStrategy}` | undefined,
  path: string[] = [],
) {
  for (const key of Object.keys(source)) {
    // JSON.parse can create objects with __proto__ as an own property.
    // We must skip it to prevent prototype pollution.
    // JSON.parse は __proto__ を自身のプロパティとして持つオブジェクトを作ることがある。
    // プロトタイプ汚染を防ぐため、このプロパティは飛ばす。
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    const srcValue = source[key];
    if (srcValue === undefined) {
      continue;
    }
    const newPath = [...path, key];
    const objValue = target[key];
    const mergeStrategy = getMergeStrategyForPath(newPath);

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

// 【補足】空オブジェクトから始め、sources を左から順にマージした新しいオブジェクトを返す。
// `...sources` は可変長引数（Java の `MergeableObject... sources` に相当）。
export function customDeepMerge(
  getMergeStrategyForPath: (path: string[]) => `${MergeStrategy}` | undefined,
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
