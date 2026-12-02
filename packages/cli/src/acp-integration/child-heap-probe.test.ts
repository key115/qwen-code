/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: child-heap-probe.ts の単体テスト。このモジュールは、デーモン
// （`qwen serve`）が起動した ACP 子プロセスの中で、V8 の旧世代（old generation）ヒープの
// 最大使用量（high-water mark）や major GC 回数を記録し、`--max-old-space-size` 上限に対して
// どれだけメモリが必要だったかをデーモンへ報告できるようにする。
// 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（shouldProbeChildHeap(process.env) が
// true のときだけ startChildHeapProbe() を開始）。
// テストの多くは V8 の統計関数（heapSpaceStatistics / heapStatistics）や GC 監視（gcObserver）を
// 偽物に差し替えて決定的に検証し、最後の数件だけは本物の V8 に対して実行する。
import { describe, expect, it } from 'vitest';
import type * as v8 from 'node:v8';
import { constants as perfConstants } from 'node:perf_hooks';
import {
  shouldProbeChildHeap,
  startChildHeapProbe,
  type ChildHeapProbe,
  type ChildHeapProbeSnapshot,
} from './child-heap-probe.js';

// 【補足】V8 のヒープ空間（heap space）1 つ分の統計を作るヘルパー。size はコミット済みサイズ、
// used は使用中サイズ（省略時は size と同じ）。
function space(name: string, size: number, used = size): v8.HeapSpaceInfo {
  return {
    space_name: name,
    space_size: size,
    space_used_size: used,
    space_available_size: Math.max(0, size - used),
    physical_space_size: size,
  };
}

// 【補足】ヒープ全体の統計のうち total_heap_size だけを持つ偽データ。
const heap = (total: number): v8.HeapInfo =>
  ({ total_heap_size: total }) as v8.HeapInfo;

// 【補足】snapshot() はまだ 1 度も採取に成功していないと undefined を返すため、
// 成功を前提とするテスト用に undefined なら例外にするヘルパー。
function snapshotOf(probe: ChildHeapProbe): ChildHeapProbeSnapshot {
  const snapshot = probe.snapshot();
  if (!snapshot) throw new Error('expected at least one successful sample');
  return snapshot;
}

// 【補足】計測を有効にするかの判定。デーモンが子プロセスに付ける環境変数 QWEN_CODE_SERVE=1 だけを見る。
describe('shouldProbeChildHeap', () => {
  it('probes only a daemon-spawned child', () => {
    expect(shouldProbeChildHeap({ QWEN_CODE_SERVE: '1' })).toBe(true);
    expect(shouldProbeChildHeap({})).toBe(false);
  });

  it('treats the marker as an exact value, not a truthy string', () => {
    // '0' and 'false' are truthy strings. The daemon marker has already had
    // this bug once, so the negative cases are pinned rather than assumed:
    // an operator setting QWEN_CODE_SERVE=0 means the opposite of what a
    // truthiness test concludes.
    // '0' や 'false' は（JavaScript では空でない文字列なので）真値（truthy）の文字列である。
    // デーモンのマーカーは過去に一度このバグを起こしているため、否定ケースを推測に任せず固定している:
    // 運用者が QWEN_CODE_SERVE=0 と設定したなら、それは真偽判定が導く結論とは逆の意味である。
    for (const value of ['0', 'false', '', 'true', 'yes', '01', ' 1']) {
      expect(shouldProbeChildHeap({ QWEN_CODE_SERVE: value })).toBe(false);
    }
  });
});

// 【補足】計測本体のテスト群。
describe('startChildHeapProbe', () => {
  it('sums old-generation spaces rather than old_space alone', () => {
    // The regression that motivates the whole module: a child can OOM against
    // its ceiling with old_space at a few MB while large_object_space holds
    // everything.
    // このモジュール全体の動機となった退行（regression）: 子プロセスは old_space が数 MB のまま、
    // large_object_space にすべてを溜め込んで上限に達し OOM になることがある。
    // 【補足】old_space(3MB) + large_object_space(183MB) = 186MB が合計され、new_space は除外される。
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => [
        space('old_space', 3 * 1024 * 1024),
        space('large_object_space', 183 * 1024 * 1024),
        space('new_space', 64 * 1024 * 1024),
      ],
      heapStatistics: () => heap(0),
    });
    try {
      expect(snapshotOf(probe).peakOldGenerationBytes).toBe(186 * 1024 * 1024);
    } finally {
      probe.stop();
    }
  });

  it('excludes the young generation and read-only space from the sum', () => {
    // 【補足】若い世代（new_space 等）と読み取り専用空間は合計から除外され、かつ「既知の除外対象」
    // なので未分類（unclassifiedSpaceNames）にも入らないこと。
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => [
        space('old_space', 100),
        space('new_space', 5_000),
        space('new_large_object_space', 5_000),
        space('read_only_space', 5_000),
      ],
      heapStatistics: () => heap(0),
    });
    try {
      const snapshot = snapshotOf(probe);
      expect(snapshot.peakOldGenerationBytes).toBe(100);
      expect(snapshot.unclassifiedSpaceNames).toEqual([]);
    } finally {
      probe.stop();
    }
  });

  it('reports an unknown space name instead of dropping it silently', () => {
    // 【補足】将来の V8 で未知の空間名が現れたら、黙って捨てずに unclassifiedSpaceNames で報告する。
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => [
        space('old_space', 100),
        space('some_future_v8_space', 999),
      ],
      heapStatistics: () => heap(0),
    });
    try {
      const snapshot = snapshotOf(probe);
      expect(snapshot.unclassifiedSpaceNames).toEqual(['some_future_v8_space']);
      // Not summed — the point of the field is to say the sum is incomplete,
      // not to guess which side the unknown space belongs on.
      // 合計には含めない — このフィールドの目的は「合計が不完全である」と伝えることであり、
      // 未知の空間がどちら側に属するかを推測することではない。
      expect(snapshot.peakOldGenerationBytes).toBe(100);
    } finally {
      probe.stop();
    }
  });

  it('holds the high-water mark when usage falls back', () => {
    // 【補足】使用量が下がっても、記録される値は過去最大値（high-water mark）のまま維持される。
    let committed = 500;
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => [space('old_space', committed)],
      heapStatistics: () => heap(0),
    });
    try {
      committed = 9_000;
      expect(snapshotOf(probe).peakOldGenerationBytes).toBe(9_000);
      committed = 10;
      expect(snapshotOf(probe).peakOldGenerationBytes).toBe(9_000);
    } finally {
      probe.stop();
    }
  });

  it('keeps the last good values when V8 readings throw', () => {
    // 【補足】制限付きコンテナ等で V8 統計の読み取りが例外を投げても、最後に成功した値を保持する。
    let failing = false;
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => {
        if (failing) throw new Error('restricted container');
        return [space('old_space', 4_096)];
      },
      heapStatistics: () => {
        if (failing) throw new Error('restricted container');
        return heap(8_192);
      },
    });
    try {
      expect(snapshotOf(probe).peakOldGenerationBytes).toBe(4_096);
      failing = true;
      const snapshot = snapshotOf(probe);
      expect(snapshot.peakOldGenerationBytes).toBe(4_096);
      expect(snapshot.peakTotalHeapBytes).toBe(8_192);
    } finally {
      probe.stop();
    }
  });

  it('reports nothing until the first successful sample', () => {
    // The restricted-container steady state: every read throws. A zeroed
    // report here would read downstream as measured, needs-nothing, and
    // coverage-complete — the manufactured zero the bridge and status layers
    // refuse to emit — so the probe reports absence instead, exactly like a
    // child without the probe.
    // 制限付きコンテナでの定常状態: 毎回の読み取りが例外を投げる。ここでゼロを報告すると、下流では
    // 「計測済み・追加不要・網羅済み」と読まれてしまう — これはブリッジ層やステータス層が出すことを拒んでいる
    // 「でっち上げのゼロ」そのもの — ので、プローブは代わりに「値なし」を報告する。プローブを持たない子と同じ扱い。
    let failing = true;
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => {
        if (failing) throw new Error('restricted container');
        return [space('old_space', 4_096)];
      },
      heapStatistics: () => {
        if (failing) throw new Error('restricted container');
        return heap(8_192);
      },
    });
    try {
      expect(probe.snapshot()).toBeUndefined();
      failing = false;
      const snapshot = snapshotOf(probe);
      expect(snapshot.peakOldGenerationBytes).toBe(4_096);
      expect(snapshot.peakTotalHeapBytes).toBe(8_192);
    } finally {
      probe.stop();
    }
  });

  it('leaves the live set at zero until a major GC is observed', () => {
    // `peakLiveSetBytes` is only meaningful immediately after a major
    // collection; a used-size read at any other moment includes garbage. With
    // no major GC observed it must read 0 rather than report an interval
    // sample as if it were a live set.
    // `peakLiveSetBytes` が意味を持つのは major GC（メジャーコレクション）の直後だけで、それ以外の
    // タイミングの使用量にはゴミ（garbage）が含まれる。major GC を観測していない間は、周期的な
    // 採取値をライブセット（live set: GC 後も生き残る実データ量）のように報告せず 0 のままにする。
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => [space('old_space', 8_000, 7_000)],
      heapStatistics: () => heap(0),
    });
    try {
      const snapshot = snapshotOf(probe);
      expect(snapshot.peakOldGenerationBytes).toBe(8_000);
      expect(snapshot.peakLiveSetBytes).toBe(0);
      expect(snapshot.majorGcCount).toBe(0);
    } finally {
      probe.stop();
    }
  });

  it('updates the live set and GC figures from major-GC entries', () => {
    // The observer callback is the only writer of these three fields, so
    // deliver entries through the same detail.kind check production runs: a
    // wrong kind comparison or a callback that never runs stays green without
    // this pin.
    // GC 監視のコールバックはこの 3 フィールドの唯一の書き込み元なので、本番と同じ detail.kind の
    // 判定を通してエントリを渡す: kind の比較が間違っていたり、コールバックが一度も実行されなかったり
    // しても、このテストが無ければ緑（成功）のままになってしまう。
    let gcCallback: ((entries: PerformanceEntry[]) => void) | undefined;
    let disconnected = false;
    const gcEntry = (kind: number, duration: number) =>
      ({ detail: { kind }, duration }) as unknown as PerformanceEntry;
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => [space('old_space', 8_000, 7_000)],
      heapStatistics: () => heap(9_000),
      gcObserver: (callback) => {
        gcCallback = callback;
        return {
          disconnect: () => {
            disconnected = true;
          },
        };
      },
    });
    try {
      // A minor collection delivers an entry too; it must not move the live
      // set or the counters.
      // minor GC もエントリを届けるが、ライブセットやカウンターを動かしてはならない。
      gcCallback?.([gcEntry(perfConstants.NODE_PERFORMANCE_GC_MINOR, 3)]);
      expect(snapshotOf(probe).peakLiveSetBytes).toBe(0);
      expect(snapshotOf(probe).majorGcCount).toBe(0);

      gcCallback?.([gcEntry(perfConstants.NODE_PERFORMANCE_GC_MAJOR, 5)]);
      const snapshot = snapshotOf(probe);
      expect(snapshot.peakLiveSetBytes).toBe(7_000);
      expect(snapshot.majorGcCount).toBe(1);
      expect(snapshot.majorGcMs).toBe(5);
    } finally {
      probe.stop();
    }
    // 【補足】stop() で GC 監視（PerformanceObserver 相当）も切断されることを確認する。
    expect(disconnected).toBe(true);
  });

  it('classifies every heap space the running Node actually reports', () => {
    // Deliberately against the real V8, not a fixture. A fixture can only
    // contain space names somebody already thought of, so only the live call
    // catches a taxonomy this repo supports and the sets do not — the failure
    // that would silently under-count every other figure.
    // 意図的に偽データではなく本物の V8 に対して実行する。偽データには誰かが既に思いついた空間名しか
    // 入らないので、このリポジトリが対応する Node のヒープ空間分類と、コード内の集合とのずれを
    // 捕まえられるのは実際の呼び出しだけである — そのずれは他のすべての数値を黙って過少計上させる。
    const probe = startChildHeapProbe();
    try {
      expect(snapshotOf(probe).unclassifiedSpaceNames).toEqual([]);
    } finally {
      probe.stop();
    }
  });

  it('tracks a real allocation upward against the real V8', () => {
    // Compared against a baseline taken before allocating, not against zero.
    // `> 0` would pass on a probe that never sampled again after construction.
    // ゼロとではなく、確保前に取った基準値と比較する。`> 0` だと、生成後に一度も
    // 再採取しないプローブでも通ってしまう。
    const probe = startChildHeapProbe();
    try {
      const before = snapshotOf(probe).peakOldGenerationBytes;
      const held: unknown[] = [];
      // ~16 MiB per array, into large_object_space — the space an
      // old_space-only implementation would miss entirely.
      // 配列 1 つあたり約 16 MiB で、large_object_space に入る — old_space だけを見る実装なら
      // 完全に見逃してしまう空間。
      for (let i = 0; i < 12; i++) held.push(new Array(2_000_000).fill(i));
      const after = snapshotOf(probe).peakOldGenerationBytes;
      expect(after).toBeGreaterThan(before + 100 * 1024 * 1024);
      expect(held.length).toBe(12);
    } finally {
      probe.stop();
    }
  });

  it('stops sampling after stop()', () => {
    // 【補足】1ms 周期の採取タイマーが stop() で止まり、30ms 待っても読み取り回数が増えないこと。
    // テスト関数が Promise を返すと、vitest はその解決までテスト完了を待つ。
    let reads = 0;
    const probe = startChildHeapProbe({
      heapSpaceStatistics: () => {
        reads++;
        return [space('old_space', 1)];
      },
      heapStatistics: () => heap(1),
      intervalMs: 1,
    });
    probe.stop();
    const after = reads;
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(reads).toBe(after);
        resolve();
      }, 30);
    });
  });
});
