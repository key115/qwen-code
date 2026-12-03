/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { encodeTextFileContentAsync } from './fileSystemService.js';
import { decodeBufferWithEncodingInfoAsync } from '../utils/fileUtils.js';
import {
  decodeBufferWithEncodingInfo,
  encodeTextFileContent,
} from './sync-file-encoding.js';

// 【補足】このファイルの役割: sync-file-encoding.ts の「同期版」デコード/エンコード関数が、
// 既存の「非同期版」（utils/fileUtils.ts の decodeBufferWithEncodingInfoAsync、
// services/fileSystemService.ts の encodeTextFileContentAsync）と完全に同じ結果を返すことを確認する。
// 同期版は非同期版の処理を書き写したもののため、片方だけ修正されて挙動がずれる（BOM の扱いや
// 文字コード推定結果が違う等）と、読み込み経路によってファイル内容が変わってしまう。それを防ぐ回帰テスト。
// モックは使わず、実際のバイト列を両方に与えて toEqual で比較する。
describe('sync file encoding compatibility', () => {
  // 【補足】デコード側の比較。it.each は Java の JUnit @ParameterizedTest に相当し、
  // 配列の各要素 [名前, 入力] ごとにテストを 1 件ずつ生成する（%s にはテスト名として先頭要素が入る）。
  // 空・UTF-8・BOM 付き UTF-8・GBK（中国語の文字コード。「你好世界这是中文测试」のバイト列）という、
  // decodeBufferWithEncodingInfo の分岐（空 / BOM / UTF-8 判定 / 文字コード推定）をそれぞれ通る入力を用意している。
  it.each([
    ['empty', Buffer.alloc(0)],
    ['UTF-8', Buffer.from('Hello, 世界', 'utf8')],
    [
      'UTF-8 BOM',
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from('Hello', 'utf8'),
      ]),
    ],
    [
      'GBK',
      Buffer.from([
        0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7, 0xd5, 0xe2, 0xca, 0xc7,
        0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4,
      ]),
    ],
  ])('matches the async decoder for %s input', async (_name, input) => {
    expect(await decodeBufferWithEncodingInfoAsync(input)).toEqual(
      decodeBufferWithEncodingInfo(input),
    );
  });

  // 【補足】エンコード（書き戻し）側の比較。第 3 引数 meta は読み込み時に得たメタ情報
  // （改行コード lineEnding、BOM 有無、文字コード encoding）。メタなし・CRLF・BOM・gb18030・
  // 存在しない文字コード（UTF-8 へのフォールバック経路）の 5 パターンで、同期版と非同期版が
  // 同じ Buffer を返すことを確認する。`as const` は 'crlf' を string ではなくリテラル型として扱わせる指定。
  it.each([
    ['UTF-8', undefined],
    ['CRLF', { lineEnding: 'crlf' as const }],
    ['UTF-8 BOM', { bom: true }],
    ['GBK', { encoding: 'gb18030' }],
    ['unsupported encoding', { encoding: 'unsupported-codec' }],
  ])('matches the async encoder for %s metadata', async (_name, meta) => {
    expect(
      await encodeTextFileContentAsync('/test/file.txt', 'Hello\n世界\n', meta),
    ).toEqual(encodeTextFileContent('/test/file.txt', 'Hello\n世界\n', meta));
  });
});
