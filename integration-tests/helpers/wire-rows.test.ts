/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: integration-tests/helpers/wire-rows.ts の parseWireRows() の単体テスト。
// parseWireRows は hosted-recovery-blocked-wedge-driver.ts が「追記途中かもしれない JSONL ファイル」を
// ポーリングで読むときに使う。検証の柱は次の 2 点:
//   - 改行で終わっていない末尾（書き込み途中の行）は捨て、完全な行だけを返すこと
//   - 改行で終わった壊れた行は黙って捨てず、例外（SyntaxError）を投げること
// 境界ケース（空文字・改行のみ・1 行のみ）も個別に押さえ、実装の小さな変更（ミューテーション）を検出できるようにしている。
// 【補足】import パスが './wire-rows.js' なのは ESM + TypeScript の慣習で、ソースが .ts でも
// 出力後の拡張子 .js を書く。

import { describe, expect, it } from 'vitest';
import { parseWireRows } from './wire-rows.js';

describe('parseWireRows', () => {
  // 【補足】空のバッファ（まだ何も書かれていないファイル）からは行が 0 件であることを確認する。
  it('returns no rows for an empty buffer', () => {
    expect(parseWireRows('')).toEqual([]);
  });

  // 【補足】唯一の行がまだ改行で終わっていない＝書き込み途中とみなし、解析せず 0 件を返すことを確認する。
  // これが無いと、追記途中の不完全な JSON を JSON.parse して例外になってしまう。
  it('returns no rows when the only row has no trailing newline yet', () => {
    expect(parseWireRows('{"kind":"a"}')).toEqual([]);
  });

  // 【補足】完全な行は残し、改行で終わらない末尾の行だけを捨てることを確認する（本関数の中心的な振る舞い）。
  it('drops an unterminated tail and keeps the complete rows', () => {
    // Two complete rows keep lastIndexOf -> indexOf observable; with a single
    // complete row that mutant survives.
    //
    // 日本語
    // 完全な行を 2 つ用意することで、実装の lastIndexOf を indexOf に書き換える変異（mutant）を
    // 検出できるようにしている。完全な行が 1 つだけだと両者の結果が同じになり、その変異を見逃す。
    // 【補足】ミューテーションテスト（mutation testing）: 実装をわざと少し変えてもテストが
    // 失敗するか（＝テストが十分に厳密か）を確かめる手法。
    expect(parseWireRows('{"kind":"a"}\n{"kind":"b"}\n{"kind":"c"')).toEqual([
      { kind: 'a' },
      { kind: 'b' },
    ]);
  });

  // 【補足】改行で終わる 1 行だけのバッファが、ちょうど 1 件として解析されることを確認する。
  it('returns one row for a single terminated row', () => {
    expect(parseWireRows('{"kind":"a"}\n')).toEqual([{ kind: 'a' }]);
  });

  // 【補足】改行だけのバッファでは、分割で生じる空文字が filter(Boolean) で除外され
  // 0 件になる（空文字を JSON.parse して例外にならない）ことを確認する。
  it('returns no rows for a buffer that is only a newline', () => {
    expect(parseWireRows('\n')).toEqual([]);
  });

  // 【補足】改行で終わっている（＝書き込み完了済みの）壊れた行は、黙ってスキップせず
  // JSON.parse の SyntaxError をそのまま投げることを確認する。ログ破損を見逃さないための仕様。
  it('still throws on a malformed complete row', () => {
    expect(() => parseWireRows('{"kind":"a"}\n{"kind":\n')).toThrow(
      SyntaxError,
    );
  });
});
