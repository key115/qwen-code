/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createChildHeapPolicy } from './child-heap-policy.js';
import {
  MIN_CHILD_HEAP_MB,
  resolveDaemonMemoryBudget,
} from './daemon-memory-budget.js';

// 【補足】このファイルの役割: child-heap-policy.ts の createChildHeapPolicy()（デーモンのメモリ予算から
// 「同時に許す ACP 子プロセス数」と「1 子あたりの V8 ヒープ上限（MB）」を計算し、起動ごとの
// 受け入れ/拒否を判定するポリシー）の単体テスト。予算は daemon-memory-budget.ts の
// resolveDaemonMemoryBudget()（利用可能メモリ availableMemoryMb や明示予算 budgetMb から算出）で作る。
// 主な不変条件:
// - 子の数 × 1 子あたり上限 ≤ 子プロセス用プール（childPoolMb）
// - 上限は MIN_CHILD_HEAP_MB（512MB）未満にならない。収まらないなら子 0・上限 null
// - モード: off（何もしない）/ observe（計算と拒否数の計上のみ）/ admit・enforce（実際に拒否する）

// 【補足】旧来のワークスペース上限 MAX_DAEMON_WORKSPACES（本来 25）をモックで 256 に差し替える。
// 【推測】ポリシーの子プロセス上限（内部定数 MAX_MODELED_ACP_CHILDREN = 25）がこの旧定数に
// 依存していないことを示すため（依存していれば大容量ホストで 25 を超える結果になる）。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より前に適用される。
vi.mock('./channel-control-timeouts.js', () => ({
  MAX_DAEMON_WORKSPACES: 256,
}));

// 【補足】実際に拒否を行う 2 モード（admit / enforce）で同じテストを繰り返す（describe.each）。
// `as const` により mode の型が 'admit' | 'enforce' のリテラル型になる。
describe.each(['admit', 'enforce'] as const)(
  'child count admission: %s',
  (mode) => {
    // 【補足】利用可能 7265MiB のホストでは従来どおり 6 子・544MB のモデルになり、6 子目までは許可、
    // 7 子目で拒否され、拒否数（refusals）が 1 になることを確認。
    it('uses the unchanged six-slot model on a 7265 MiB host', () => {
      const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 7265 });
      const policy = createChildHeapPolicy({ budget, mode });
      expect(policy.snapshot()).toMatchObject({
        maxConcurrentChildren: 6,
        perChildCeilingMb: 544,
      });
      expect(policy.decide(6)).toEqual({ refuse: false });
      expect(policy.decide(7)).toEqual({ refuse: true });
      expect(policy.snapshot().refusals).toBe(1);
    });
    // 【補足】子を 1 つもモデル化できない予算（512MB ホスト）で admit/enforce を指定すると、生成時に
    // 'at least one child' を含むエラーになる（全起動が拒否される設定を黙って受け入れない）。
    // 一方 observe なら例外にはならず、上限 0 が報告されるだけ。
    it('rejects an admitting configuration that cannot model a child', () => {
      const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 512 });
      expect(() => createChildHeapPolicy({ budget, mode })).toThrow(
        'at least one child',
      );
      expect(
        createChildHeapPolicy({ budget, mode: 'observe' }).snapshot()
          .maxConcurrentChildren,
      ).toBe(0);
    });
  },
);

describe('createChildHeapPolicy', () => {
  // 【補足】2GB〜256GB の各ホストで、子の数 > 0、上限 ≥ 512MB、かつ「子の数 × 上限 ≤ プール」が
  // 成り立つことを確認する（固定分割の不変条件）。
  it.each([2_048, 8_192, 32_768, 262_144])(
    'models a partition whose total fits the pool (%i MB host)',
    (availableMemoryMb) => {
      // The invariant a per-spawn share could not hold: sizing each child by
      // the count live at *its* spawn accumulates grants as P x H(n), because
      // V8 cannot lower a running child's ceiling. A constant ceiling makes
      // the total n x ceiling, which admission keeps inside the pool.
      //
      // 日本語
      // 起動ごとの取り分では守れない不変条件: 各子を *その子の* 起動時点の稼働数で割り当てると、
      // V8 は稼働中の子の上限を下げられないので、割り当てが P x H(n)（H(n) は調和数）と累積する。
      // 上限を一定にすれば合計は n x 上限となり、受け入れ制御がそれをプール内に収める。
      const b = resolveDaemonMemoryBudget({ availableMemoryMb });
      const { maxConcurrentChildren, perChildCeilingMb } =
        createChildHeapPolicy({ budget: b, mode: 'observe' }).snapshot();

      // `observe` always models, so both are numbers here — `off` has its own
      // test. Assert that before the `!`s, so a regression that nulled them
      // fails on a named assertion instead of on NaN arithmetic below.
      //
      // 日本語
      // `observe` は常にモデル化するので、ここでは両方とも数値になる — `off` には専用のテストがある。
      // `!`（非 null アサーション）を使う前にそれを検証しておく。そうすれば、値を null にしてしまう
      // 回帰が起きたとき、下の NaN 計算で失敗するのではなく、名前の付いたアサーションで失敗する。
      expect(maxConcurrentChildren).not.toBeNull();
      expect(perChildCeilingMb).not.toBeNull();
      expect(maxConcurrentChildren!).toBeGreaterThan(0);
      expect(perChildCeilingMb!).toBeGreaterThanOrEqual(MIN_CHILD_HEAP_MB);
      expect(maxConcurrentChildren! * perChildCeilingMb!).toBeLessThanOrEqual(
        b.childPoolMb,
      );
    },
  );

  it('admits no child when the pool cannot cover one, and offers no ceiling', () => {
    // A 512 MB host derives a 256 MB budget whose root reserve consumes all of
    // it, leaving a pool of 0. Clamping the count up to 1 here produced a
    // ceiling of 0 — and `--max-old-space-size=0` is not a zero ceiling, it is
    // V8's *default* heap, so that would have modelled gigabytes against an
    // empty pool.
    //
    // 日本語
    // 512MB のホストは 256MB の予算を導出し、そのすべてをルート用の予約が消費するので、プールは 0 になる。
    // ここで子の数を 1 に切り上げると上限 0 が生まれていた — そして `--max-old-space-size=0` は
    // 上限 0 ではなく V8 の *既定* ヒープを意味するので、空のプールに対して数 GB をモデル化してしまっていた。
    const empty = resolveDaemonMemoryBudget({ availableMemoryMb: 512 });
    expect(empty.childPoolMb).toBe(0);
    expect(
      createChildHeapPolicy({ budget: empty, mode: 'observe' }).snapshot(),
    ).toMatchObject({ maxConcurrentChildren: 0, perChildCeilingMb: null });
  });

  it('never models a ceiling below the documented minimum', () => {
    // A 1024 MB host leaves a 256 MB pool — under the 512 MB floor, so still
    // no admissible child rather than one child at half the minimum.
    // （1024MB のホストではプールが 256MB になる — 512MB の下限未満なので、最低値の半分で子を 1 つ
    // 許すのではなく、受け入れ可能な子は 0 のままにする）
    const small = resolveDaemonMemoryBudget({ availableMemoryMb: 1_024 });
    expect(small.childPoolMb).toBeLessThan(MIN_CHILD_HEAP_MB);
    const snap = createChildHeapPolicy({
      budget: small,
      mode: 'observe',
    }).snapshot();
    expect(snap.maxConcurrentChildren).toBe(0);
    expect(snap.perChildCeilingMb).toBeNull();
  });

  // Every case above resolves a *derived* budget, where the pool reaches 0
  // before the legacy ceiling can drop under the floor. An explicit budget
  // separates the two: `--memory-budget-mb` has a floor of 1024 while the
  // legacy ceiling is `floor(available / 2)`, so on a host under 1024 MB the
  // pool clears 512 and the cap does not. `docs/users/qwen-serve.md` tells
  // operators on exactly these hosts to pass that flag, so this band is the
  // documented remedy rather than a contrived input.
  //
  // 日本語
  // 上のケースはすべて *導出* された予算を使っており、従来の上限が下限を下回るより先にプールが 0 になる。
  // 明示的な予算はこの 2 つを切り離す: `--memory-budget-mb` の下限は 1024 だが、従来の上限は
  // `floor(available / 2)` なので、1024MB 未満のホストではプールは 512 を超えるのに上限は超えない。
  // `docs/users/qwen-serve.md` はまさにそういうホストの運用者にそのフラグを渡すよう案内しているので、
  // この範囲はわざとらしい入力ではなく、ドキュメントに書かれた対処そのものである。
  it.each([768, 900, 1_000, 1_023])(
    'models no partition when the capped ceiling would fall under the floor (%i MB host, explicit budget)',
    (availableMemoryMb) => {
      const budget = resolveDaemonMemoryBudget({
        availableMemoryMb,
        budgetMb: 1_024,
      });
      // The shape that makes this reachable: pool clears the floor, cap does
      // not. Asserted so a change to either derivation retires this test
      // loudly instead of leaving it passing vacuously.
      // （ここに到達できる形: プールは下限を超え、上限は超えない。どちらかの導出が変わったときに、
      // このテストが空虚に通り続けるのではなく、はっきり失敗して役目を終えるよう検証しておく）
      expect(budget.childPoolMb).toBeGreaterThanOrEqual(MIN_CHILD_HEAP_MB);
      expect(budget.legacyChildCeilingMb).toBeLessThan(MIN_CHILD_HEAP_MB);

      const snap = createChildHeapPolicy({
        budget,
        mode: 'observe',
      }).snapshot();
      expect(snap.perChildCeilingMb).toBeNull();
      expect(snap.maxConcurrentChildren).toBe(0);
      // The contradiction this prevents: a ceiling published next to a
      // `minChildHeapMb` it sits below, in the same snapshot.
      // （これが防ぐ矛盾: 同じスナップショット内で、`minChildHeapMb` より小さい上限が並んで公開されること）
      expect(snap.minChildHeapMb).toBe(MIN_CHILD_HEAP_MB);
    },
  );

  it('still models the partition at the first budget the floor allows', () => {
    // 1024 MB available is where the legacy ceiling reaches exactly 512, so
    // the boundary is inclusive. Without this, refusing unconditionally would
    // satisfy the band test above and lose the feature on small hosts.
    //
    // 日本語
    // 利用可能 1024MB は従来の上限がちょうど 512 になる地点なので、境界は「以上」で含む。
    // このテストが無いと、無条件に拒否する実装でも上の範囲テストを満たしてしまい、
    // 小さなホストでこの機能が失われる。
    const budget = resolveDaemonMemoryBudget({
      availableMemoryMb: 1_024,
      budgetMb: 1_024,
    });
    expect(
      createChildHeapPolicy({ budget, mode: 'observe' }).snapshot(),
    ).toMatchObject({ maxConcurrentChildren: 1, perChildCeilingMb: 512 });
  });

  it('sizes an 8 GB host for seven children, and a large host independently of the legacy workspace cap', () => {
    // Pinned: these are the numbers an operator plans against. The large host
    // divides by the modeled child cap rather than pool/512, so the ceiling is
    // 614 MB and not the floor.
    //
    // 日本語
    // 固定値で検証する: これらは運用者が計画を立てる際に使う数値である。大容量ホストでは
    // プール / 512 ではなく、モデル上の子の上限（25）で割るので、上限は下限の 512 ではなく 614MB になる。
    // 【補足】8GB ホスト → 7 子 × 526MB、32GB ホスト → 25 子 × 614MB。
    expect(
      createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 }),
        mode: 'observe',
      }).snapshot(),
    ).toMatchObject({ maxConcurrentChildren: 7, perChildCeilingMb: 526 });

    expect(
      createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 32_768 }),
        mode: 'observe',
      }).snapshot(),
    ).toMatchObject({ maxConcurrentChildren: 25, perChildCeilingMb: 614 });
  });

  // 【補足】observe モードでは拒否はしないが、上限以下の起動は refuse=false、上限を超える起動は
  // refuse=true と判定され、そのたびに拒否数が加算されることを確認（上限ちょうどは許可）。
  it('counts spawns past the modeled limit', () => {
    const b = resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 });
    const policy = createChildHeapPolicy({ budget: b, mode: 'observe' });
    // Non-null because the mode is `observe`; `off` publishes no limit.
    // （モードが `observe` なので null ではない。`off` は上限を公開しない）
    const limit = policy.snapshot().maxConcurrentChildren!;

    expect(policy.decide(1).refuse).toBe(false);
    expect(policy.decide(limit).refuse).toBe(false);
    expect(policy.snapshot().refusals).toBe(0);

    expect(policy.decide(limit + 1).refuse).toBe(true);
    policy.decide(limit + 9);
    expect(policy.snapshot().refusals).toBe(2);
  });

  // 【補足】off モードでは、どれだけ多い子の数でも拒否せず拒否数も数えず、分割の数値も null で公開しないことを確認。
  it('models nothing at all when off', () => {
    const off = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 }),
      mode: 'off',
    });
    // An off policy must never accrue refusals, or the counter would report on
    // a daemon that modelled nothing.
    // （off のポリシーは決して拒否数を積み上げてはならない。さもないと、何もモデル化していない
    // デーモンについてカウンターが報告してしまう）
    expect(off.decide(9_999).refuse).toBe(false);
    expect(off.snapshot().refusals).toBe(0);

    // And it must publish no partition. `null`, not `0` — this same 8 GB
    // budget models 7 children at 526 MB under `observe`, so reporting those
    // figures here would hand an operator a partition they switched off with
    // nothing on the wire marking it inert. Zero is a different claim: it is
    // the computed answer for a pool too small to host one child.
    //
    // 日本語
    // さらに分割を公開してはならない。`0` ではなく `null` — この同じ 8GB の予算は `observe` なら
    // 7 子 × 526MB をモデル化するので、ここでその数値を報告すると、運用者が無効にした分割を、
    // 通信上それが無効だと示すものが何も無いまま渡してしまう。0 は別の主張であり、
    // 子を 1 つも収容できないほど小さいプールに対する計算結果を意味する。
    expect(off.snapshot().maxConcurrentChildren).toBeNull();
    expect(off.snapshot().perChildCeilingMb).toBeNull();
  });

  it('models the partition under observe on the same budget', () => {
    // The other half of the assertion above: without this, nulling the
    // figures unconditionally would satisfy the `off` test and lose the
    // feature.
    // （上のアサーションの残り半分: これが無いと、数値を無条件に null にする実装でも `off` のテストを
    // 満たしてしまい、機能が失われる）
    const observe = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 }),
      mode: 'observe',
    }).snapshot();

    expect(observe.maxConcurrentChildren).toBe(7);
    expect(observe.perChildCeilingMb).toBe(526);
  });
});
