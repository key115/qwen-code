/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 値を厳格に JSON 文字列化する serializeJson() を提供する。
// JSON.stringify と違い、NaN/Infinity・undefined・関数・循環参照・クラスインスタンス
// （プレーンオブジェクト/配列以外）・列挙可能な Symbol キー・疎配列などを黙って変換せず
// TypeError で拒否する。evaluate の結果を「JSON 化可能な値だけ」に制限するために使われる。
// 呼び出し元: src/playwright/locator-operations.ts（serializeJson.toString() で関数のソースを
// 文字列化し、ページ内で実行するスクリプトに埋め込む）。
// 【補足】重要: 関数本体はソース文字列としてページに送られるため、念のため本体の内側には
// 説明コメントを追加していない（ビルド方法によっては送信されるスクリプト文字列に含まれ得るため）。
// 処理の概要: ancestors（現在たどっている祖先オブジェクトの集合）で循環参照を検出し、
// プリミティブは JSON.stringify、配列/オブジェクトは要素を再帰的に encode して連結する。

// This function is also sent to the page; keep it independent of module bindings.
// この関数はページにも送られるため、モジュールの束縛（import や外部変数）に依存させないこと。
export function serializeJson(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(item: unknown): string {
    if (
      item === null ||
      typeof item === 'string' ||
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item))
    )
      return JSON.stringify(item);
    if (typeof item !== 'object' || item === null || ancestors.has(item))
      throw new TypeError('Value must be JSON-serializable');
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    if (
      (!array &&
        prototype !== null &&
        Object.getPrototypeOf(prototype) !== null) ||
      Object.getOwnPropertySymbols(item).some((key) =>
        Object.prototype.propertyIsEnumerable.call(item, key),
      )
    )
      throw new TypeError('Value must be JSON-serializable');
    ancestors.add(item);
    try {
      if (array) {
        const length = item.length;
        if (Object.keys(item).length !== length)
          throw new TypeError('Value must be JSON-serializable');
        const entries: string[] = [];
        for (let index = 0; index < length; index++)
          entries.push(encode(item[index]));
        return '[' + entries.join(',') + ']';
      }
      return (
        '{' +
        Object.entries(item)
          .map(([key, entry]) => JSON.stringify(key) + ':' + encode(entry))
          .join(',') +
        '}'
      );
    } finally {
      ancestors.delete(item);
    }
  }
  return encode(value);
}
