/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectAvailableMemoryMb,
  formatMemoryBudgetStderr,
  isValidMemoryBudgetMb,
  journalGrowthPoolMb,
  legacyChildCeilingMb,
  MAX_CHILD_HEAP_MB,
  MAX_JOURNAL_GROWTH_POOL_MB,
  MAX_MEMORY_BUDGET_MB,
  MIN_CHILD_HEAP_MB,
  MIN_MEMORY_BUDGET_MB,
  normalizeMemoryBudgetMb,
  recommendedChildShareMb,
  resolveDaemonMemoryBudget,
  serveJournalGrowthPoolMb,
} from './daemon-memory-budget.js';

// 【補足】このファイルの役割: `qwen serve` デーモンのメモリ予算計算（daemon-memory-budget.ts）の
// 純粋関数群を検証する単体テスト。対象は次のとおり。
// - resolveDaemonMemoryBudget(): 利用可能メモリ / --memory-budget-mb フラグから
//   設定予算・実効予算・ルート予約・子プール・従来の子ヒープ上限を算出する
// - normalizeMemoryBudgetMb() / isValidMemoryBudgetMb(): フラグ値の範囲検証
// - recommendedChildShareMb(): 子 1 つあたりの取り分（報告用、適用はしない）
// - detectAvailableMemoryMb(): cgroup 制限（process.constrainedMemory）とホスト総メモリの選択
// - formatMemoryBudgetStderr(): 起動時に stderr へ出すメッセージ
// - journalGrowthPoolMb() / serveJournalGrowthPoolMb(): ライブジャーナル成長用プール
// 主な呼び出し元は packages/cli/src/serve/run-qwen-serve.ts（serve 起動時の予算決定）。

const MB = 1024 * 1024;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveDaemonMemoryBudget', () => {
  it.each([
    // available MB, configured, effective, reserve, pool, legacy ceiling
    // 利用可能 MB, 設定予算, 実効予算, ルート予約, 子プール, 従来の子ヒープ上限
    // 【補足】例: 32 GiB → 予算は半分の 16384、予約は 10%（上限 1024）、プールは残り 15360。
    // 小さいホストでは予約が下限 256 に張り付く（3494 / 2048 の行）。
    [32_768, 16_384, 16_384, 1_024, 15_360, 16_384],
    [16_384, 8_192, 8_192, 819, 7_373, 8_192],
    [8_192, 4_096, 4_096, 409, 3_687, 4_096],
    [3_494, 1_747, 1_747, 256, 1_491, 1_747],
    [2_048, 1_024, 1_024, 256, 768, 1_024],
  ])(
    'derives the figures from %i MB of available memory',
    (
      availableMemoryMb,
      configuredBudgetMb,
      effectiveBudgetMb,
      rootReserveMb,
      childPoolMb,
      legacyChildCeilingMb,
    ) => {
      expect(resolveDaemonMemoryBudget({ availableMemoryMb })).toEqual({
        configuredBudgetMb,
        effectiveBudgetMb,
        budgetSource: 'derived',
        availableMemoryMb,
        availableMemorySource: 'host',
        rootReserveMb,
        childPoolMb,
        legacyChildCeilingMb,
        insufficientMemory: effectiveBudgetMb < MIN_MEMORY_BUDGET_MB,
      });
    },
  );

  it('never reports a budget the host cannot back', () => {
    // The point of separating configured from effective: a tiny host must not
    // report a denominator larger than itself, and the minimum-budget constant
    // must not be allowed to invent one.
    //
    // 日本語
    // 設定予算と実効予算を分けている理由がこれ: 小さなホストが自分自身より大きな分母を報告しては
    // ならず、最小予算の定数（MIN_MEMORY_BUDGET_MB）がありもしない予算をでっち上げてもいけない。
    for (const availableMemoryMb of [256, 512, 768, 1_024, 2_048, 32_768]) {
      const budget = resolveDaemonMemoryBudget({ availableMemoryMb });
      expect(budget.effectiveBudgetMb).toBeLessThanOrEqual(availableMemoryMb);
    }
  });

  // 【補足】検証内容: ルート予約の下限 256MB が、極小ホストで予算そのものを超えないこと
  // （超えると子プールが負になる）。
  it('never reports a reserve larger than the budget it comes out of', () => {
    for (const availableMemoryMb of [128, 256, 512, 768]) {
      const budget = resolveDaemonMemoryBudget({ availableMemoryMb });
      expect(budget.rootReserveMb).toBeLessThanOrEqual(
        budget.effectiveBudgetMb,
      );
      expect(budget.childPoolMb).toBeGreaterThanOrEqual(0);
    }
  });

  // 【補足】検証内容: 最小予算（1024MB）未満のホストでは予算を引き上げず、
  // insufficientMemory フラグで知らせるだけであること。
  it('flags a host too small for the documented minimum without clamping up', () => {
    expect(resolveDaemonMemoryBudget({ availableMemoryMb: 768 })).toMatchObject(
      {
        configuredBudgetMb: 384,
        effectiveBudgetMb: 384,
        insufficientMemory: true,
      },
    );
  });

  // 【補足】検証内容: フラグで指定した予算がホストメモリより大きい場合、設定値（configured）は
  // そのまま記録しつつ、実効値（effective）はホストメモリで頭打ちにすること。
  it('caps an explicit budget at host memory rather than believing it', () => {
    expect(
      resolveDaemonMemoryBudget({
        budgetMb: MAX_MEMORY_BUDGET_MB,
        availableMemoryMb: 2_048,
      }),
    ).toMatchObject({
      configuredBudgetMb: MAX_MEMORY_BUDGET_MB,
      effectiveBudgetMb: 2_048,
      budgetSource: 'flag',
    });
  });

  it('caps a derived budget at the flag maximum on a very large host', () => {
    // On a host above 2 TB the raw 50% fraction exceeds MAX_MEMORY_BUDGET_MB;
    // the configured figure must stay within what the flag itself accepts.
    //
    // 日本語
    // 2TB を超えるホストでは、そのまま 50% を取ると MAX_MEMORY_BUDGET_MB を超えてしまう。
    // 設定値は、フラグ自体が受け付ける範囲内に収まっていなければならない。
    const budget = resolveDaemonMemoryBudget({
      availableMemoryMb: 3 * 1024 * 1024,
    });
    expect(budget.configuredBudgetMb).toBe(MAX_MEMORY_BUDGET_MB);
    expect(budget.budgetSource).toBe('derived');
  });

  it('honors an explicit budget below host memory', () => {
    expect(
      resolveDaemonMemoryBudget({ budgetMb: 2_048, availableMemoryMb: 32_768 }),
    ).toMatchObject({
      configuredBudgetMb: 2_048,
      effectiveBudgetMb: 2_048,
      childPoolMb: 2_048 - 256,
    });
  });

  // 【補足】検証内容: 範囲外（最小 1024 未満）のフラグ値は TypeError で拒否されること。
  it('rejects an out-of-range explicit budget', () => {
    expect(() => resolveDaemonMemoryBudget({ budgetMb: 512 })).toThrow(
      TypeError,
    );
  });

  // 【補足】検証内容: テスト用の差し込み口（seam: availableMemorySource 引数）で渡した
  // 'constrained'（cgroup 由来）という出所が、結果にそのまま反映されること。
  it('reports the constrained source through the seam', () => {
    const budget = resolveDaemonMemoryBudget({
      availableMemoryMb: 4_096,
      availableMemorySource: 'constrained',
    });
    expect(budget.availableMemorySource).toBe('constrained');
    expect(budget.availableMemoryMb).toBe(4_096);
  });
});

// 【補足】normalizeMemoryBudgetMb(): フラグ値が [MIN, MAX] の整数でなければ、範囲を含む
// メッセージで例外を投げる。`%p` は vitest の it.each で値を整形して表示するプレースホルダー。
describe('normalizeMemoryBudgetMb', () => {
  it.each([0, -1, 1.5, Number.NaN, 1_023, MAX_MEMORY_BUDGET_MB + 1])(
    'rejects %p with a message naming the valid range',
    (value) => {
      expect(() => normalizeMemoryBudgetMb(value)).toThrow(
        new RegExp(`\\[${MIN_MEMORY_BUDGET_MB}, ${MAX_MEMORY_BUDGET_MB}\\]`),
      );
    },
  );

  it('accepts the boundaries', () => {
    expect(normalizeMemoryBudgetMb(MIN_MEMORY_BUDGET_MB)).toBe(
      MIN_MEMORY_BUDGET_MB,
    );
    expect(normalizeMemoryBudgetMb(MAX_MEMORY_BUDGET_MB)).toBe(
      MAX_MEMORY_BUDGET_MB,
    );
  });
});

// 【補足】recommendedChildShareMb(): 子プールを子の数で割った「仮の」1 子あたりの取り分。
// [MIN_CHILD_HEAP_MB, MAX_CHILD_HEAP_MB] で範囲制限した上で、従来の子ヒープ上限を超えない。
// 実際のヒープ上限には適用されず、報告（見積もり）用途のみ。
describe('recommendedChildShareMb', () => {
  const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 32_768 });

  // 【補足】検証内容: 子が増えても取り分が増えない（単調非増加）こと。
  it('is monotonically non-increasing in the child count', () => {
    let previous = Number.POSITIVE_INFINITY;
    for (let children = 1; children <= 25; children++) {
      const share = recommendedChildShareMb(budget, children);
      expect(share).toBeLessThanOrEqual(previous);
      previous = share;
    }
  });

  // 【補足】検証内容: 子 1 つでも、現在の子ヒープ上限（legacyChildCeilingMb）を超える値を
  // 推奨しないこと（今より多く与える方向の見積もりにならない）。
  it('never exceeds the ceiling a child gets today', () => {
    for (const availableMemoryMb of [768, 1_024, 2_048, 8_192, 32_768]) {
      const scoped = resolveDaemonMemoryBudget({ availableMemoryMb });
      expect(recommendedChildShareMb(scoped, 1)).toBeLessThanOrEqual(
        legacyChildCeilingMb(availableMemoryMb),
      );
    }
  });

  // 【補足】検証内容: 子が非常に多くても子ごとの下限（MIN_CHILD_HEAP_MB）で止まること。
  it('bottoms out at the per-child floor', () => {
    expect(recommendedChildShareMb(budget, 10_000)).toBe(MIN_CHILD_HEAP_MB);
  });

  // 【補足】検証内容: 128 GiB ホストのようにプールが 16 GiB を超えても、取り分は
  // V8 の上限として採用している 16 GiB（MAX_CHILD_HEAP_MB）で頭打ちになること。
  it('is capped at the 16 GB V8 ceiling on a very large host', () => {
    const large = resolveDaemonMemoryBudget({ availableMemoryMb: 128 * 1024 });
    expect(large.childPoolMb).toBeGreaterThan(MAX_CHILD_HEAP_MB);
    expect(recommendedChildShareMb(large, 1)).toBe(MAX_CHILD_HEAP_MB);
  });

  it('can sit below the per-child floor when the legacy ceiling is lower', () => {
    // On a small host the legacy ceiling sits below MIN_CHILD_HEAP_MB, and
    // the final Math.min(share, ceiling) wins over the clamp's floor.
    //
    // 日本語
    // 小さなホストでは従来の上限が MIN_CHILD_HEAP_MB を下回り、最後の
    // Math.min(share, ceiling) が clamp の下限より優先される（結果が下限未満になり得る）。
    const small = resolveDaemonMemoryBudget({ availableMemoryMb: 768 });
    expect(small.legacyChildCeilingMb).toBeLessThan(MIN_CHILD_HEAP_MB);
    expect(recommendedChildShareMb(small, 1)).toBe(small.legacyChildCeilingMb);
    expect(recommendedChildShareMb(small, 1)).toBeLessThan(MIN_CHILD_HEAP_MB);
  });

  it('exposes the registered-vs-live gap it exists to measure', () => {
    // 25 registered but one live child: dividing by registrations would cut
    // that child ~25x for memory no dormant workspace is holding. This is why
    // the figure is reported and not applied.
    //
    // 日本語
    // 登録済みが 25 個でも稼働中の子が 1 つだけなら、登録数で割るとその子の取り分は約 1/25 に
    // 削られるが、休眠中のワークスペースはメモリを使っていない。だからこの数値は報告するだけで
    // 適用はしない。
    // 【補足】15360 / 25 = 614.4 → 614、子 1 つなら子プール全体の 15360。
    expect(recommendedChildShareMb(budget, 25)).toBe(614);
    expect(recommendedChildShareMb(budget, 1)).toBe(15_360);
  });
});

// 【補足】detectAvailableMemoryMb(): process.constrainedMemory()（cgroup などコンテナの
// メモリ制限。Node 19.6 以降、制限なしなら 0）と os.totalmem() を比べ、ホスト総量より
// 厳密に小さい正の制限値があればそれを 'constrained' として採用し、それ以外はホスト総量を使う。
// ここでは両関数を spyOn でモックしてコンテナ / 非コンテナ環境を再現している。
describe('detectAvailableMemoryMb', () => {
  it('prefers a cgroup constraint below the host total', () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(32_768 * MB);
    vi.spyOn(
      process as { constrainedMemory: () => number },
      'constrainedMemory',
    ).mockReturnValue(4_096 * MB);
    expect(detectAvailableMemoryMb()).toEqual({
      memoryMb: 4_096,
      source: 'constrained',
    });
  });

  // 【補足】cgroup v1 では「無制限」を非常に大きな値で表すため、ホスト総量を超える値は無視する。
  it('ignores a cgroup v1 "unlimited" sentinel above the host total', () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(32_768 * MB);
    vi.spyOn(
      process as { constrainedMemory: () => number },
      'constrainedMemory',
    ).mockReturnValue(Number.MAX_SAFE_INTEGER);
    expect(detectAvailableMemoryMb()).toEqual({
      memoryMb: 32_768,
      source: 'host',
    });
  });

  it('falls back to the host total when unconstrained', () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(8_192 * MB);
    vi.spyOn(
      process as { constrainedMemory: () => number },
      'constrainedMemory',
    ).mockReturnValue(0);
    expect(detectAvailableMemoryMb()).toEqual({
      memoryMb: 8_192,
      source: 'host',
    });
  });

  it('treats a cgroup limit exactly equal to the host total as unconstrained', () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(16_384 * MB);
    vi.spyOn(
      process as { constrainedMemory: () => number },
      'constrainedMemory',
    ).mockReturnValue(16_384 * MB);
    expect(detectAvailableMemoryMb()).toEqual({
      memoryMb: 16_384,
      source: 'host',
    });
  });
});

describe('isValidMemoryBudgetMb', () => {
  it('accepts the boundaries', () => {
    expect(isValidMemoryBudgetMb(MIN_MEMORY_BUDGET_MB)).toBe(true);
    expect(isValidMemoryBudgetMb(MAX_MEMORY_BUDGET_MB)).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN, 1_023, MAX_MEMORY_BUDGET_MB + 1])(
    'rejects %p',
    (value) => {
      expect(isValidMemoryBudgetMb(value)).toBe(false);
    },
  );
});

// 【補足】formatMemoryBudgetStderr(): `qwen serve` 起動時に stderr へ出す 1 行メッセージ。
// 上限で切り下げた場合や最小予算を下回る場合に、追加の説明文が付くことを検証する。
// 実効予算未満のホストで「派生（derived）予算には何 MB のホストが必要か」を案内するのは
// フラグ未指定のときだけ（フラグ指定時は案内しない）。
describe('formatMemoryBudgetStderr', () => {
  it('formats a plain derived budget above the minimum', () => {
    const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 32_768 });
    expect(formatMemoryBudgetStderr(budget)).toBe(
      'qwen serve: memory budget 16384 MB (derived, 32768 MB available via host)',
    );
  });

  it('formats the capped-down branch', () => {
    const budget = resolveDaemonMemoryBudget({
      budgetMb: MAX_MEMORY_BUDGET_MB,
      availableMemoryMb: 2_048,
    });
    expect(formatMemoryBudgetStderr(budget)).toContain(
      '; capped down from the configured',
    );
  });

  it('names the host floor on the derived insufficient path', () => {
    const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 768 });
    const message = formatMemoryBudgetStderr(budget);
    expect(message).toContain('; below the 1024 MB minimum budget');
    expect(message).toContain(
      'a derived budget needs a host with at least ~2048 MB',
    );
    expect(message).toContain('pass --memory-budget-mb to override');
    expect(message).toContain('requires at least 1024 MB available');
  });

  it('does not mention the derived host floor on the flag path', () => {
    const budget = resolveDaemonMemoryBudget({
      budgetMb: 1_024,
      availableMemoryMb: 512,
    });
    const message = formatMemoryBudgetStderr(budget);
    expect(message).toContain('; below the 1024 MB minimum budget');
    expect(message).not.toContain('a derived budget needs');
  });
});

describe('journalGrowthPoolMb', () => {
  it.each([
    // available MB, expected pool MB (5% of effective budget, clamped)
    // 利用可能 MB, 期待するプール MB（実効予算の 5%、範囲制限あり）
    // 【補足】例: 32768 → 実効予算 16384 × 5% = 819.2 → 819。
    // テスト名の `5%%` は it.each のフォーマット文字列で % をエスケープしたもの（表示は 5%）。
    [32_768, 819],
    [16_384, 409],
    [8_192, 204],
    [2_048, 51],
  ])(
    'derives 5%% of the effective budget from %i MB available',
    (availableMemoryMb, expectedPoolMb) => {
      const budget = resolveDaemonMemoryBudget({ availableMemoryMb });
      expect(journalGrowthPoolMb(budget)).toBe(expectedPoolMb);
    },
  );

  it('derives the pool from the capped effective budget, not the flag', () => {
    // The flag may exceed host memory; the pool must divide the capped
    // effective budget, not the uncapped flag, or growth is funded from
    // capacity the host cannot back.
    //
    // 日本語
    // フラグはホストメモリを超え得る。プールは上限適用前のフラグ値ではなく、上限を適用した
    // 実効予算を分割しなければならない。そうしないと、ホストが裏付けられない容量から成長分を
    // 賄うことになる。
    // 【補足】実効予算 4096 × 5% = 204.8 → 204（フラグの 8192 で計算すると 409 になってしまう）。
    const budget = resolveDaemonMemoryBudget({
      budgetMb: 8_192,
      availableMemoryMb: 4_096,
    });
    expect(budget.effectiveBudgetMb).toBe(4_096);
    expect(journalGrowthPoolMb(budget)).toBe(204);
  });

  it('disables the pool on a below-minimum host instead of flooring', () => {
    // Any positive pool would carve growth capacity out of a budget the
    // host cannot back; insufficient memory must disable growth outright.
    //
    // 日本語
    // 正の値のプールを少しでも割り当てると、ホストが裏付けられない予算から成長容量を切り出す
    // ことになる。メモリ不足時は成長を完全に無効化しなければならない（下限値で埋めない）。
    const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 512 });
    expect(budget.insufficientMemory).toBe(true);
    expect(journalGrowthPoolMb(budget)).toBe(0);
  });

  it('never exceeds the headroom left after the root reserve', () => {
    // A synthetic budget whose reserve leaves less than the pool formula:
    // the pool must shrink to the post-reserve headroom rather than take
    // the clamped figure.
    //
    // 日本語
    // ルート予約を引いた残りが、プールの計算式の値より小さくなる人工的な予算を作る。
    // プールは範囲制限後の値ではなく、予約後の余裕（childPoolMb）まで縮まなければならない。
    // 【補足】`{ ...obj, childPoolMb: 16 }` はスプレッド構文でオブジェクトを複製し、1 項目だけ上書きする書き方。
    const budget = {
      ...resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 }),
      childPoolMb: 16,
    };
    expect(journalGrowthPoolMb(budget)).toBe(16);
  });

  it('caps at the maximum on a huge budget', () => {
    const budget = resolveDaemonMemoryBudget({
      budgetMb: MAX_MEMORY_BUDGET_MB,
      availableMemoryMb: MAX_MEMORY_BUDGET_MB,
    });
    expect(journalGrowthPoolMb(budget)).toBe(MAX_JOURNAL_GROWTH_POOL_MB);
  });
});

// 【補足】serveJournalGrowthPoolMb(): serve 層での最終判断。運用者がジャーナルの件数上限
// （maxJournalEvents）かバイト上限（maxJournalBytes）を明示指定していれば、その設定を優先して
// 適応的な成長を無効（0）にする。それ以外は journalGrowthPoolMb() の値を使う。
describe('serveJournalGrowthPoolMb', () => {
  const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 });

  it('derives the pool when neither journal cap is pinned', () => {
    expect(serveJournalGrowthPoolMb({ budget })).toBe(
      journalGrowthPoolMb(budget),
    );
  });

  it('disables growth when the entry cap is pinned', () => {
    expect(serveJournalGrowthPoolMb({ budget, maxJournalEvents: 5_000 })).toBe(
      0,
    );
  });

  it('disables growth when the byte cap is pinned', () => {
    expect(
      serveJournalGrowthPoolMb({ budget, maxJournalBytes: 16 * 1024 * 1024 }),
    ).toBe(0);
  });

  it('disables growth on an insufficient host', () => {
    const small = resolveDaemonMemoryBudget({ availableMemoryMb: 512 });
    expect(serveJournalGrowthPoolMb({ budget: small })).toBe(0);
  });
});
