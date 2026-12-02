/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Helper module to bridge iconv-lite CJS module with our ESM codebase.
 * iconv-lite v0.6.x uses ambient `declare module` type declarations
 * that are incompatible with NodeNext module resolution.
 * This module provides properly-typed wrappers.
 *
 * 日本語
 * CommonJS（CJS）モジュールである iconv-lite を、このプロジェクトの ESM コードベースから使うための
 * 橋渡しモジュール。iconv-lite v0.6.x は環境宣言（ambient な `declare module`）による型定義を
 * 使っており、NodeNext のモジュール解決とは相性が悪い。このモジュールは正しく型付けされた
 * ラッパーを提供する。
 */
// 【補足】このファイルの役割: 文字コード変換ライブラリ iconv-lite（GBK、Big5、Shift_JIS などの
// UTF-8 以外の文字コードの読み書き）を静的 import で読み込み、型付きの関数として公開する。
// - 主な呼び出し元: packages/core/src/services/sync-file-encoding.ts（ファイルの文字コードを保った同期的な読み書き）。
// - 同じ目的で動的 import（遅延読み込み）を行う版が ./load-iconv-lite.ts にある。

interface IconvLite {
  decode(buffer: Buffer, encoding: string): string;
  encode(content: string, encoding: string): Buffer;
  encodingExists(encoding: string): boolean;
}

// iconv-lite is a CJS module. Under NodeNext resolution, its ambient type
// declarations don't map correctly. We import the default export (which is
// the CJS module.exports object) and cast it to a proper interface.
//
// 日本語
// iconv-lite は CJS モジュール。NodeNext 解決の下では、その環境宣言の型定義が正しく対応付かない。
// そこで default export（CJS の module.exports オブジェクトそのもの）を import し、
// 適切なインターフェースにキャストする。
// 【補足】`as unknown as IconvLite` は二段階キャスト。TypeScript は無関係な型同士の直接キャストを
// 拒否するため、一度 unknown を経由する（Java の強制キャストに近いが、実行時チェックは一切ない）。
import iconvModule from 'iconv-lite';
const iconvLite: IconvLite = iconvModule as unknown as IconvLite;

/**
 * Decode a buffer using the specified encoding.
 *
 * 日本語
 * 指定した文字コードでバッファをデコード（バイト列 → 文字列）する。
 * @param buffer The buffer to decode（デコードするバッファ）
 * @param encoding The encoding to use (e.g. 'gbk', 'big5', 'shift_jis')（使用する文字コード）
 * @returns The decoded string（デコードされた文字列）
 */
export function iconvDecode(buffer: Buffer, encoding: string): string {
  return iconvLite.decode(buffer, encoding);
}

/**
 * Encode a string to a buffer using the specified encoding.
 *
 * 日本語
 * 指定した文字コードで文字列をエンコード（文字列 → バイト列）する。
 * @param content The string to encode（エンコードする文字列）
 * @param encoding The encoding to use (e.g. 'gbk', 'big5', 'shift_jis')（使用する文字コード）
 * @returns The encoded buffer（エンコードされたバッファ）
 */
export function iconvEncode(content: string, encoding: string): Buffer {
  return iconvLite.encode(content, encoding);
}

/**
 * Check if an encoding is supported by iconv-lite.
 *
 * 日本語
 * iconv-lite がその文字コードをサポートしているかを確認する。
 * @param encoding The encoding name to check（確認する文字コード名）
 * @returns True if the encoding is supported（サポートされていれば true）
 */
export function iconvEncodingExists(encoding: string): boolean {
  return iconvLite.encodingExists(encoding);
}
