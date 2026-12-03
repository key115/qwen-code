/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `sliceDiffByLines` carries two contracts nothing else in the review can
// re-establish: the bytes it keeps are byte-identical to the input's (a
// decode/re-encode rewrites every hunk of a non-UTF-8 file), and the ranges
// it is given are `parseDiff`'s own per-file ranges — so a round-trip through
// parse → slice → parse must reproduce the selected sections exactly.
//
// 日本語
// `sliceDiffByLines` は、レビューの他の部分では保証し直せない 2 つの契約を担う。
// (1) 残すバイト列は入力とバイト単位で同一であること（一度デコードして再エンコードすると、
// UTF-8 以外のファイルのハンクがすべて書き換わってしまう）。
// (2) 渡される範囲は `parseDiff` 自身のファイル単位の範囲であること。したがって
// parse → slice → parse と往復させたとき、選んだ節（section）がそのまま再現されなければならない。
// 【補足】このファイルの役割: lib/diff-plan.ts の sliceDiffByLines()（差分 Buffer から行範囲を
// 切り出す関数。lib/local-diff.ts と capture-local.ts から呼ばれる）を検証する。
// ファイル単位の切り出し、バイト単位の完全一致、範囲の並べ替えと末尾超過時の切り詰めを確認する。

import { describe, it, expect } from 'vitest';
import { parseDiff, sliceDiffByLines } from './diff-plan.js';

// 【補足】2 ファイル（a.ts と b.ts）分の最小の unified diff。parseDiff() が各ファイルの
// diffStart/diffEnd（差分テキスト中の行番号）を返すので、それを使って b.ts だけを切り出す。
const DIFF = [
  'diff --git a/a.ts b/a.ts',
  'index 111..222 100644',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,1 +1,1 @@',
  '-const a = 1;',
  '+const a = 2;',
  'diff --git a/b.ts b/b.ts',
  'index 333..444 100644',
  '--- a/b.ts',
  '+++ b/b.ts',
  '@@ -1,1 +1,1 @@',
  '-const b = 1;',
  '+const b = 2;',
  '',
].join('\n');

describe('sliceDiffByLines', () => {
  // 【補足】b.ts の節だけを残した結果が a.ts を含まず、再度 parseDiff() しても b.ts だけが得られることを確認する。
  it('keeps exactly the selected file sections, parseable on their own', () => {
    const parsed = parseDiff(DIFF);
    const keep = parsed.files
      .filter((f) => f.path === 'b.ts')
      .map((f) => ({ startLine: f.diffStart, endLine: f.diffEnd }));
    const out = sliceDiffByLines(Buffer.from(DIFF, 'utf8'), keep);
    const text = out.toString('utf8');
    expect(text).toContain('b/b.ts');
    expect(text).not.toContain('a.ts');
    expect(parseDiff(text).files.map((f) => f.path)).toEqual(['b.ts']);
  });

  // 【補足】不正な UTF-8 バイト（0x80, 0x81）と単独の CR（0x0d）を含む 1 行目だけを切り出し、
  // 文字列変換を経ずに元のバイト列と完全に一致することを確認する（1 行目の LF まで）。
  it('is byte-exact: invalid UTF-8 and lone CR survive verbatim', () => {
    const raw = Buffer.concat([
      Buffer.from('keep '),
      Buffer.from([0x80, 0x0d, 0x81]),
      Buffer.from('\ndrop\n'),
    ]);
    const out = sliceDiffByLines(raw, [{ startLine: 1, endLine: 1 }]);
    expect([...out]).toEqual([...raw.subarray(0, raw.indexOf(0x0a) + 1)]);
  });

  // 【補足】範囲を逆順に渡しても行順に並べ直されること、および最終行を超える endLine（9）が
  // バッファ末尾で切り詰められることを確認する。
  it('re-orders ranges by line and clamps past the last line', () => {
    const buf = Buffer.from('l1\nl2\nl3\n', 'utf8');
    expect(
      sliceDiffByLines(buf, [
        { startLine: 3, endLine: 9 },
        { startLine: 1, endLine: 1 },
      ]).toString('utf8'),
    ).toBe('l1\nl3\n');
  });
});
