/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_CHILD_HEAP_FRACTION,
  legacyChildCeilingMb,
  MAX_CHILD_HEAP_MB,
} from './daemon-memory-budget.js';

// 【補足】このファイルの役割: 子プロセス（ACP エージェント）起動時に付ける Node のヒープ引数
// （spawnChannel.ts の getAcpMemoryArgs()）と、メモリ予算モジュール（daemon-memory-budget.ts の
// legacyChildCeilingMb() / LEGACY_CHILD_HEAP_FRACTION / MAX_CHILD_HEAP_MB）が同じ定数・同じ方針で
// 計算していることを確かめる「パリティ（一致）テスト」。
// getAcpMemoryArgs() は 0.5 と 16_384 をインラインのリテラルで持っているため、どちらか一方だけが
// 変更されると、予算モジュールが報告する値と実際に子へ与えるヒープ上限がずれてしまう。それを防ぐ。
// os.totalmem / v8.getHeapStatistics / process.constrainedMemory をモックしてホスト環境を再現する。

const MB = 1024 * 1024;

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるため、モックの中から参照する
// 可変の値（ホストの総メモリ、現在の V8 ヒープ上限）をここで定義する。
// オブジェクトの value を書き換えれば、各テストでモックの返す値を変えられる。
const { mockedTotalMem, mockedHeapSizeLimit } = vi.hoisted(() => ({
  mockedTotalMem: { value: 8_192 * 1024 * 1024 },
  mockedHeapSizeLimit: { value: 2_048 * 1024 * 1024 },
}));

// Without this stub each of the 11 vi.resetModules() + spawnChannel.js
// re-imports below re-evaluates core's built barrel, which registers two
// top-level process 'exit' listeners per cycle (sleepInhibitor and
// ShellExecutionService's static block):
// ~6s slower here, and Node's MaxListenersExceededWarning once past 5 cycles.
// The suite still passes without it, so this is a runtime/noise guard, not a
// module-resolution requirement. Extend this object if the closure grows
// another core-root value import.
//
// 日本語
// このスタブが無いと、下にある 11 回の vi.resetModules() + spawnChannel.js の再インポートの
// たびに core のビルド済みバレル（barrel: まとめて再エクスポートする index）が再評価され、
// 1 サイクルごとにトップレベルの process 'exit' リスナーが 2 つ（sleepInhibitor と
// ShellExecutionService の static ブロック）登録される。その結果ここで約 6 秒遅くなり、
// 5 サイクルを超えると Node の MaxListenersExceededWarning が出る。
// このスタブが無くてもテストは通るので、これは実行時間とノイズ対策であって、モジュール解決に
// 必須のものではない。依存の閉包（closure）が core ルートからの値の import をさらに増やしたら、
// このオブジェクトに追加すること。
vi.mock('@qwen-code/qwen-code-core', () => ({
  SkillError: class extends Error {},
}));

// 【補足】node:os をモックし、totalmem() だけを mockedTotalMem.value を返す関数に差し替える。
// default エクスポート（`import os from 'node:os'`）と名前付きエクスポートの両方を置き換えている
// のは、ESM ではどちらの形で import されても同じモックが使われるようにするため。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const totalmem = () => mockedTotalMem.value;
  return {
    ...actual,
    default: { ...actual, totalmem },
    totalmem,
  };
});

// 【補足】node:v8 をモックし、getHeapStatistics().heap_size_limit（現在の V8 ヒープ上限）だけを
// 差し替える。getAcpMemoryArgs() は目標値がこの上限より大きいときだけ --max-old-space-size を付ける。
vi.mock('node:v8', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:v8')>();
  return {
    ...actual,
    getHeapStatistics: () => ({
      ...actual.getHeapStatistics(),
      heap_size_limit: mockedHeapSizeLimit.value,
    }),
  };
});

beforeEach(() => {
  // getAcpMemoryArgs() memoizes its result into spawnChannel module state, so
  // every case resets the registry and re-imports the module dynamically.
  //
  // 日本語
  // getAcpMemoryArgs() は結果を spawnChannel モジュールの状態にメモ化（キャッシュ）するので、
  // 各ケースでモジュールレジストリをリセットし、動的 import でモジュールを読み込み直す。
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('spawn-path constant parity', () => {
  // 【補足】検証内容: 8 GiB ホスト（上限に達しない状態）で、getAcpMemoryArgs() が付ける
  // --max-old-space-size の値が legacyChildCeilingMb() と一致すること。
  // 最後の 2 行は、totalmem を変えても同じ配列インスタンス（toBe＝参照一致）が返る＝
  // 結果がメモ化されていることも確かめている。
  // process.constrainedMemory は型定義上オプショナルなので、spyOn のために型アサーションしている。
  it('getAcpMemoryArgs uses the same fraction as legacyChildCeilingMb (unsaturated)', async () => {
    const availableMb = 8_192;
    mockedTotalMem.value = availableMb * MB;
    mockedHeapSizeLimit.value = 2_048 * MB;
    vi.spyOn(
      process as { constrainedMemory: () => number },
      'constrainedMemory',
    ).mockReturnValue(0);

    const { getAcpMemoryArgs } = await import('./spawnChannel.js');
    const args = getAcpMemoryArgs();
    const expected = legacyChildCeilingMb(availableMb);
    expect(expected).toBe(
      Math.min(
        Math.floor(availableMb * LEGACY_CHILD_HEAP_FRACTION),
        MAX_CHILD_HEAP_MB,
      ),
    );
    expect(expected).toBeLessThan(MAX_CHILD_HEAP_MB);
    expect(args).toContain(`--max-old-space-size=${expected}`);
    mockedTotalMem.value = 4_096 * MB;
    expect(getAcpMemoryArgs()).toBe(args);
  });

  // 【補足】検証内容: さまざまなホスト / cgroup 条件で getAcpMemoryArgs() の出力が期待どおりか。
  // 各行の列: [ケース名, ホストの総メモリ MB, constrainedMemory() のバイト数,
  //            現在のヒープ上限 MB, 期待する --max-old-space-size の MB（undefined なら付かない）]
  // - cgroup の「無制限」を表す巨大な番兵値（sentinel）や、ホスト以上の制限値は無視してホスト値を使う。
  // - 目標値（利用可能メモリの半分）が現在のヒープ上限以下なら、引数を付けない（下げることはしない）。
  // - 64 GiB ホストでは半分が 16 GiB 上限（MAX_CHILD_HEAP_MB）に頭打ちになる。
  // `as const` は配列をタプル（各要素の型が固定された読み取り専用配列）として推論させるための指定。
  it.each([
    ['cgroup v1 unlimited sentinel', 7_265, 2 ** 63 - 4_096, 2_096, 3_632],
    ['cgroup v2 unlimited sentinel', 7_265, 2 ** 64, 2_096, 3_632],
    ['cgroup limit above host memory', 7_265, 8_192 * MB, 2_096, 3_632],
    ['cgroup limit equal to host memory', 7_265, 7_265 * MB, 2_096, 3_632],
    ['unconstrained host', 7_265, 0, 2_096, 3_632],
    ['6 GiB cgroup limit', 7_265, 6_144 * MB, 2_096, 3_072],
    [
      '4 GiB cgroup limit below the current heap limit',
      7_265,
      4_096 * MB,
      2_096,
      undefined,
    ],
    [
      '2 GiB cgroup limit below the current heap limit',
      7_265,
      2_048 * MB,
      1_048,
      undefined,
    ],
    [
      'target equal to the current heap limit',
      7_265,
      6_144 * MB,
      3_072,
      undefined,
    ],
    ['saturated 64 GiB host', 65_536, 0, 4_096, MAX_CHILD_HEAP_MB],
  ] as const)(
    'preserves the host-derived policy for %s',
    async (
      _name,
      hostMb,
      constrainedBytes,
      currentLimitMb,
      expectedTargetMb,
    ) => {
      mockedTotalMem.value = hostMb * MB;
      mockedHeapSizeLimit.value = currentLimitMb * MB;
      vi.spyOn(process, 'constrainedMemory').mockReturnValue(constrainedBytes);

      const { getAcpMemoryArgs } = await import('./spawnChannel.js');
      expect(getAcpMemoryArgs()).toEqual([
        ...(expectedTargetMb === undefined
          ? []
          : [`--max-old-space-size=${expectedTargetMb}`]),
        '--expose-gc',
      ]);
    },
  );

  it('caps the modeled ceiling at MAX_CHILD_HEAP_MB on a saturated host', () => {
    // floor(32_768 * 0.5) lands exactly on the cap, so only a host strictly
    // above it exercises the Math.min in legacyChildCeilingMb.
    //
    // 日本語
    // floor(32_768 * 0.5) はちょうど上限値になるので、上限を厳密に超えるホストでなければ
    // legacyChildCeilingMb 内の Math.min（上限で切る処理）は実際には働かない。そのため 64 GiB を使う。
    expect(legacyChildCeilingMb(65_536)).toBe(MAX_CHILD_HEAP_MB);
  });
});
