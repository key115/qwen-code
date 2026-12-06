/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { decodeSearchContent } from './searchOutput.js';

// 【補足】このファイルの役割: searchOutput.ts の decodeSearchContent() のテスト。
// ripgrep を --json で実行すると、1 行 1 JSON のレコード（begin / match / context / end）が出力される。
// decodeSearchContent() はこれを「パス\0行番号:内容」形式の文字列配列に変換し、
// tools/ripGrep.ts（Grep ツールの content モード）が結果整形に使う。
describe('decodeSearchContent', () => {
  // 【補足】壊れた JSON（途中で切れた行）、JSON でない行、null / 配列 / 空オブジェクト、
  // data が不正なレコードが混ざっていても、それらを読み飛ばして正しい一致行だけを返すことを確認する。
  // 具体例:
  //   - パス名 'a:b\nfile.txt' に ':' や改行が含まれても、区切りに NUL（\0）を使うので曖昧にならない
  //   - 複数行にまたがる一致テキスト 'needle\r\n中文 needle\r\n' は行ごとに分割し、行番号を 1, 2 と振る
  //   - CRLF の \r は除去される
  it('preserves complete results around malformed records and missing event data', () => {
    const record = (type: string, data: unknown) =>
      JSON.stringify({ type, data });
    const path = { text: 'a:b\nfile.txt' };
    const records = [
      record('begin', { path }),
      record('match', {
        path,
        lines: { text: 'needle\r\n中文 needle\r\n' },
        line_number: 1,
      }),
      '{"type":',
      'noise',
      'null',
      '[]',
      '{}',
      record('match', null),
      record('context', 42),
      record('end', { path, binary_offset: null }),
      '{',
    ];
    expect(
      decodeSearchContent(records, { context: true, onlyMatching: false }),
    ).toEqual([
      'a:b\nfile.txt\0' + '1:needle',
      'a:b\nfile.txt\0' + '2:中文 needle',
    ]);
  });
});
