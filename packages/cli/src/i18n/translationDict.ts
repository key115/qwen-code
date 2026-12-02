/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の UI 文言翻訳（i18n）で使う辞書の型と、動的 import した
// 翻訳モジュールから辞書オブジェクトを取り出す・形を検証する小さなヘルパーを定義する。
// 主な呼び出し元は packages/cli/src/i18n/index.ts の tryImportTranslations() /
// tryImportBundledTranslations()（同梱の locales/*.js やユーザー指定の翻訳ファイルを読み込む処理）。
// 依存を持たない独立モジュールにしてあるのは、index.ts 以外（テスト等）からも安全に使えるようにするため【推測】。

// 【補足】翻訳値は 3 種類のユニオン型（union type）:
//   - string: 通常の訳文
//   - string[]: 複数行・候補リストなど配列で持つ訳文
//   - 関数: パラメータ（例: { count: '3' }）を受け取って訳文を組み立てる。Readonly<...> は
//     受け取ったオブジェクトを書き換えないことを型で表明している（Java の不変ビューに近い）。
export type TranslationValue =
  | string
  | string[]
  | ((params: Readonly<Record<string, string>>) => string);
// 【補足】辞書はキー（英語の原文や識別子）→ 翻訳値のマップ。Record<K, V> は Java の Map<K, V> に
// 相当するが、実体は普通の JavaScript オブジェクト。
export type TranslationDict = Record<string, TranslationValue>;

// 【補足】ESM の動的 import() は「モジュール名前空間オブジェクト」を返すため、`export default {...}`
// で書かれた辞書は module.default に入る。一方 CommonJS 風に変換されたものや名前付き export で
// 書かれたものは module 自体が辞書になる。どちらの形式でも辞書本体を取り出せるよう吸収する。
// hasOwnProperty.call を使うのは、プロトタイプ由来の 'default' を誤検出しないため。
export function getTranslationModuleExport(
  module: Record<string, unknown>,
): unknown {
  return Object.prototype.hasOwnProperty.call(module, 'default')
    ? module['default']
    : module;
}

// 【補足】型ガード（type guard）関数。戻り値型 `value is TranslationDict` により、true を返した
// 分岐では呼び出し側で value が TranslationDict 型として扱われる（Java の instanceof 後の
// キャストを関数化したようなもの）。null・配列・空オブジェクトを除外し、「キーを 1 つ以上持つ
// 普通のオブジェクト」であることだけを確認する（各値の型までは検証しない浅いチェック）。
// 空辞書を不正扱いにすることで、読み込み失敗を index.ts 側でエラーとして扱える。
export function isTranslationDict(value: unknown): value is TranslationDict {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  );
}
