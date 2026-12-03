/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  parseProcessTable,
  sampleProcessTreeRssBytes,
  sumProcessTreeRssBytes,
} from './process-resources.js';

// 【補足】このファイルの役割: process-resources.ts（プロセスツリー全体のメモリ使用量 RSS を集計する
// ユーティリティ）の単体テスト。本番では packages/cli/src/acp-integration/acpAgent.ts がリソース状況の
// 報告に使う。仕組み: `ps` の出力（pid ppid rss の 3 列）をパースし、指定したルート PID から子孫を
// 辿って rss を合計する（ps の rss は 1024 バイト単位なので、第 3 引数の倍率 1024 を掛けてバイトにする）。

// 【補足】数値 3 つの行だけを拾い、ヘッダーなどそれ以外の行は無視すること。
describe('parseProcessTable', () => {
  it('parses pid/ppid/rss triplets and ignores other lines', () => {
    const rows = parseProcessTable(`
  1     0   1024
  2     1   2048
  not a row
  3     1   4096
`);
    expect(rows).toEqual([
      { pid: 1, ppid: 0, rss: 1024 },
      { pid: 2, ppid: 1, rss: 2048 },
      { pid: 3, ppid: 1, rss: 4096 },
    ]);
  });
});

describe('sumProcessTreeRssBytes', () => {
  // 【補足】1 → 2 → 3 と連なる子孫は合計に含め、親が 9（無関係）の pid 4 は含めない。
  it('sums the root and every descendant, ignoring unrelated rows', () => {
    const rows = parseProcessTable('1 0 100\n2 1 200\n3 2 300\n4 9 400\n');
    expect(sumProcessTreeRssBytes(rows, 1, 1024)).toBe(
      (100 + 200 + 300) * 1024,
    );
  });

  it('returns undefined when the root is absent', () => {
    expect(
      sumProcessTreeRssBytes(parseProcessTable('2 1 10\n'), 1, 1024),
    ).toBeUndefined();
  });

  // 【補足】親子関係が循環している不正なデータ（【推測】取得中に PID が再利用された場合などに起こり得る）でも
  // 無限ループにならず、各プロセスを 1 回ずつだけ数えること。
  it('terminates on a parent cycle', () => {
    expect(
      sumProcessTreeRssBytes(
        [
          { pid: 1, ppid: 2, rss: 10 },
          { pid: 2, ppid: 1, rss: 20 },
        ],
        1,
        1,
      ),
    ).toBe(30);
  });
});

// 【補足】実際に ps を実行して現在のプロセスツリーを計測する。Windows は PowerShell（Get-CimInstance）を使う
// 別経路になるため、このテストの対象外にしている。
describe('sampleProcessTreeRssBytes', () => {
  it.runIf(process.platform !== 'win32')(
    'samples the current process tree',
    async () => {
      const bytes = await sampleProcessTreeRssBytes(process.pid);
      expect(bytes).toBeGreaterThan(0);
    },
  );
});
