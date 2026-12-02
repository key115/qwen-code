/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 文字コード変換ライブラリ iconv-lite を、初回利用時に動的 import
// （`import()`）で遅延読み込みする。起動時に重いモジュールを読み込まずに済ませるため。
// - 主な呼び出し元: packages/core/src/services/fileSystemService.ts、./fileUtils.ts（UTF-8 以外のファイルの読み書き）。
// - 静的 import 版は ./iconvHelper.ts。
// 【補足】使う 3 つの関数だけを持つ最小限の型。
export interface IconvLite {
  decode(buffer: Buffer, encoding: string): string;
  encode(content: string, encoding: string): Buffer;
  encodingExists(encoding: string): boolean;
}

// 【補足】読み込み中／読み込み済みの Promise をモジュールスコープでキャッシュする。
// 同時に複数回呼ばれても import は 1 回だけ実行される（Promise 自体を共有するため）。
let iconvLiteModulePromise: Promise<IconvLite> | undefined;

// 【補足】型ガード: 3 つの関数がすべて揃っていれば IconvLite とみなす。
// Partial<T> は T の全プロパティを省略可能にした型。
function isIconvLite(candidate: Partial<IconvLite>): candidate is IconvLite {
  return (
    'decode' in candidate &&
    typeof candidate.decode === 'function' &&
    'encode' in candidate &&
    typeof candidate.encode === 'function' &&
    'encodingExists' in candidate &&
    typeof candidate.encodingExists === 'function'
  );
}

// 【補足】iconv-lite を読み込んで返す。`??=` は「左辺が null/undefined のときだけ代入」する演算子で、
// 初回呼び出し時だけ import を開始する。CJS モジュールを ESM から動的 import すると、実体が
// `default` に入る場合とそうでない場合があるため、両方に対応している。
// 【補足】読み込みが失敗（reject）した Promise もキャッシュされ、以後の呼び出しも同じ失敗を返す。
export function loadIconvLite(): Promise<IconvLite> {
  iconvLiteModulePromise ??= import('iconv-lite').then((module) => {
    const imported = module as unknown as Partial<IconvLite> & {
      default?: IconvLite;
    };
    const candidate =
      'default' in imported && imported.default ? imported.default : imported;
    if (!isIconvLite(candidate)) {
      throw new Error('iconv-lite module does not match the expected API');
    }
    return candidate;
  });
  return iconvLiteModulePromise;
}
