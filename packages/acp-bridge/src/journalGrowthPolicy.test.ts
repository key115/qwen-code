/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: journalGrowthPolicy.ts の createJournalGrowthPolicy()（ライブジャーナル
// の上限を、デーモン全体で共有するメモリプールの範囲内で倍々に拡張してよいかを判定する会計ロジック）
// を検証するテスト。本体は compactionEngine.ts の拡張相談（growth advisor）や session-control-plane.ts
// から使われ、多数のサブエージェントでイベントが急増したときに古いイベントを追い出す代わりに
// 上限を広げるかどうかを決める。
// grant() の計算式（本体より）:
//   使用済み拡張量 = Σ max(0, 各セッションの limitBytes − そのセッション自身の baselineBytes)
//   残量 available = poolBytes − 使用済み拡張量（0 以下なら undefined = 拡張不可）
//   新 maxBytes = min(現在 × 2, 現在 + available, hardCapBytes)
//   新 maxEvents = バイトに比例（baselineEvents × maxBytes / baselineBytes）、安全整数でクランプ
// 各テストは、この式のどの項が効くかを数値で狙い撃ちしている。
import { describe, expect, it } from 'vitest';
import { createJournalGrowthPolicy } from './journalGrowthPolicy.js';

// 【補足】既定値に合わせた定数（10 000 件 / 8 MiB が基準、セッションごとのハード上限 256 MiB）。
const MiB = 1024 * 1024;
const BASELINE_EVENTS = 10_000;
const BASELINE_BYTES = 8 * MiB;
const HARD_CAP_BYTES = 256 * MiB;

const makePolicy = (poolBytes: number) =>
  createJournalGrowthPolicy({
    baselineEvents: BASELINE_EVENTS,
    baselineBytes: BASELINE_BYTES,
    poolBytes,
    hardCapBytes: HARD_CAP_BYTES,
  });

// 【補足】allSessionLimits の 1 要素（あるセッションの現在のバイト上限と、そのセッションの基準値）を作る。
// baselineBytes は省略時に既定の 8 MiB になる（デフォルト引数）。
const session = (limitBytes: number, baselineBytes = BASELINE_BYTES) => ({
  limitBytes,
  baselineBytes,
});

describe('createJournalGrowthPolicy', () => {
  // 【補足】プールに十分な余裕があれば上限が 2 倍（8 → 16 MiB）になり、件数上限も比例して
  // 10 000 → 20 000 件になることを確認する。
  it('doubles the requester caps within the pool and scales entries proportionally', () => {
    const policy = makePolicy(48 * MiB);
    expect(
      policy.grant({
        currentMaxEvents: BASELINE_EVENTS,
        currentMaxBytes: BASELINE_BYTES,
        allSessionLimits: [session(BASELINE_BYTES)],
      }),
    ).toEqual({ maxBytes: 16 * MiB, maxEvents: 20_000 });
  });

  // 【補足】基準値のままのセッションが 33 個あっても（基準分の合計 264 MiB はプール 32 MiB を
  // はるかに超えるが）、基準分はプールに計上されないため拡張が許可されることを確認する。
  it('does not charge baseline caps against the pool', () => {
    const policy = makePolicy(32 * MiB);
    expect(
      policy.grant({
        currentMaxEvents: BASELINE_EVENTS,
        currentMaxBytes: BASELINE_BYTES,
        allSessionLimits: Array.from({ length: 33 }, () =>
          session(BASELINE_BYTES),
        ),
      }),
    ).toEqual({ maxBytes: 16 * MiB, maxEvents: 20_000 });
  });

  // 【補足】プールの残りが「倍」に足りないときは、残量の分だけ拡張されることを確認する。
  it('grants only the remaining pool when a partial headroom is left', () => {
    const policy = makePolicy(48 * MiB);
    // Another session already grew to 52 MiB (44 MiB beyond baseline).
    // 日本語訳: 別のセッションが既に 52 MiB まで拡張済み（基準値より 44 MiB 多い）。
    // 【補足】残量は 48 − 44 = 4 MiB なので、新上限は min(16, 8 + 4, 256) = 12 MiB、件数は 15 000。
    expect(
      policy.grant({
        currentMaxEvents: BASELINE_EVENTS,
        currentMaxBytes: BASELINE_BYTES,
        allSessionLimits: [session(BASELINE_BYTES), session(52 * MiB)],
      }),
    ).toEqual({ maxBytes: 12 * MiB, maxEvents: 15_000 });
  });

  // 【補足】他セッションが 56 MiB（基準 +48 MiB）まで拡張済みでプールを使い切っているときは
  // undefined（拡張不可）になることを確認する。
  it('refuses once the pool is fully granted', () => {
    const policy = makePolicy(48 * MiB);
    expect(
      policy.grant({
        currentMaxEvents: BASELINE_EVENTS,
        currentMaxBytes: BASELINE_BYTES,
        allSessionLimits: [session(BASELINE_BYTES), session(56 * MiB)],
      }),
    ).toBeUndefined();
  });

  it('does not charge an untouched session that started at a larger baseline', () => {
    // Bridges sharing one pool may run different baselines. A session on a
    // 16 MiB-baseline bridge sitting AT its baseline has not grown; an
    // 8 MiB-baseline policy must not misread it as 8 MiB of granted growth
    // and refuse headroom while the pool is unused.
    //
    // 日本語
    // 1 つのプールを共有するブリッジ同士でも、基準値は異なりうる。基準 16 MiB のブリッジ上で
    // 基準値ちょうどにあるセッションは拡張していない。基準 8 MiB のポリシーがこれを「8 MiB の
    // 付与済み拡張」と誤読し、プールが未使用なのに余裕を拒否してはならない。
    const policy = makePolicy(12 * MiB);
    expect(
      policy.grant({
        currentMaxEvents: BASELINE_EVENTS,
        currentMaxBytes: BASELINE_BYTES,
        allSessionLimits: [
          session(BASELINE_BYTES),
          session(16 * MiB, 16 * MiB),
        ],
      }),
    ).toEqual({ maxBytes: 16 * MiB, maxEvents: 20_000 });
  });

  it('charges a grown session by its own baseline, not the policy baseline', () => {
    // The 16 MiB-baseline session grew to 24 MiB: 8 MiB of growth by its
    // OWN baseline, where the requester's 8 MiB baseline would misread it
    // as 16 MiB, overcharge the pool, and shrink this grant to 12 MiB.
    //
    // 日本語
    // 基準 16 MiB のセッションが 24 MiB まで拡張した: そのセッション「自身の」基準で見れば 8 MiB の
    // 拡張だが、要求元の基準 8 MiB で見ると 16 MiB と誤読してプールに過大計上し、今回の付与が
    // 12 MiB に縮んでしまう。
    // 【補足】正しい計算: 残量 20 − 8 = 12 MiB → min(16, 8 + 12, 256) = 16 MiB。
    const policy = makePolicy(20 * MiB);
    expect(
      policy.grant({
        currentMaxEvents: BASELINE_EVENTS,
        currentMaxBytes: BASELINE_BYTES,
        allSessionLimits: [
          session(BASELINE_BYTES),
          session(24 * MiB, 16 * MiB),
        ],
      }),
    ).toEqual({ maxBytes: 16 * MiB, maxEvents: 20_000 });
  });

  // 【補足】プールに余裕があっても、要求元が既にハード上限（256 MiB）なら undefined になることを確認する。
  it('refuses a session already at the hard cap', () => {
    const policy = makePolicy(512 * MiB);
    expect(
      policy.grant({
        currentMaxEvents: 320_000,
        currentMaxBytes: HARD_CAP_BYTES,
        allSessionLimits: [session(HARD_CAP_BYTES)],
      }),
    ).toBeUndefined();
  });

  // 【補足】128 MiB を倍にするとちょうど 256 MiB（ハード上限）になり、件数は比例して 320 000 件に
  // なることを確認する。
  it('caps the grant at the per-session hard cap with proportional entries', () => {
    const policy = makePolicy(512 * MiB);
    expect(
      policy.grant({
        currentMaxEvents: 160_000,
        currentMaxBytes: 128 * MiB,
        allSessionLimits: [session(128 * MiB)],
      }),
    ).toEqual({ maxBytes: HARD_CAP_BYTES, maxEvents: 320_000 });
  });

  it('clamps a partial grant to the hard cap when doubling overshoots it', () => {
    // Doubling lands at 384 MiB and pool headroom allows 192 + 328 MiB;
    // only the hard-cap clamp term keeps the grant at 256 MiB (starting
    // exactly at 128 MiB would make the clamp indistinguishable from the
    // doubling term).
    //
    // 日本語
    // 倍にすると 384 MiB、プールの余裕では 192 + 328 MiB まで許される。付与を 256 MiB に抑えるのは
    // ハード上限のクランプ項だけである（ちょうど 128 MiB から始めると、クランプ項と倍化項の区別が
    // つかなくなる）。
    // 【補足】328 MiB = プール 512 − 自身の拡張分（192 − 8 = 184）。
    const policy = makePolicy(512 * MiB);
    expect(
      policy.grant({
        currentMaxEvents: 240_000,
        currentMaxBytes: 192 * MiB,
        allSessionLimits: [session(192 * MiB)],
      }),
    ).toEqual({ maxBytes: HARD_CAP_BYTES, maxEvents: 320_000 });
  });

  it('accounts the requester through its reported pre-growth cap', () => {
    // allSessionLimits carries the requester's CURRENT cap; granting
    // `current + available` keeps the daemon-wide sum at or below the
    // pool. The numbers make the pool-remainder term alone win (doubling
    // would reach 32 MiB), so a fixture that omits the requester's cap
    // produces a different grant and fails this test.
    //
    // 日本語
    // allSessionLimits には要求元の「現在の」上限が入っている。`current + available` を付与すれば、
    // デーモン全体の合計はプール以下に保たれる。この数値ではプール残量の項だけが勝つ（倍にすると
    // 32 MiB になる）ので、要求元の上限を含め忘れたフィクスチャでは付与値が変わり、このテストは失敗する。
    const policy = makePolicy(20 * MiB);
    const grant = policy.grant({
      currentMaxEvents: 20_000,
      currentMaxBytes: 16 * MiB,
      allSessionLimits: [session(16 * MiB)],
    });
    // Extra already granted to the requester: 8 MiB; left: 12 MiB.
    // 日本語訳: 要求元に付与済みの拡張は 8 MiB、残りは 12 MiB（→ 16 + 12 = 28 MiB、件数 35 000）。
    expect(grant).toEqual({ maxBytes: 28 * MiB, maxEvents: 35_000 });
  });

  it('clamps the proportional event cap to the safe-integer range', () => {
    // Every input is a valid safe integer, but with a 1-byte baseline the
    // proportional entry cap is 256 MiB x MAX_SAFE_INTEGER — far past the
    // safe range. An unsafe maxEvents would make the engine reject the whole
    // grant, including an otherwise-funded byte grant.
    //
    // 日本語
    // 入力はすべて有効な安全整数だが、基準 1 バイトでは比例による件数上限が 256 MiB ×
    // MAX_SAFE_INTEGER となり、安全な範囲をはるかに超える。安全でない maxEvents だとエンジンは
    // 付与全体を拒否し、本来なら資金のある（プール内に収まる）バイトの付与まで失われてしまう。
    // 【補足】JavaScript の number は倍精度浮動小数点数なので、2^53 − 1（MAX_SAFE_INTEGER）を超える
    // 整数は正確に表せない（Java の long とは異なる）。
    const policy = createJournalGrowthPolicy({
      baselineEvents: Number.MAX_SAFE_INTEGER,
      baselineBytes: 1,
      poolBytes: 64 * MiB,
      hardCapBytes: HARD_CAP_BYTES,
    });
    const grant = policy.grant({
      currentMaxEvents: Number.MAX_SAFE_INTEGER,
      currentMaxBytes: BASELINE_BYTES,
      allSessionLimits: [session(BASELINE_BYTES, 1)],
    });
    expect(grant).toBeDefined();
    expect(Number.isSafeInteger(grant?.maxEvents)).toBe(true);
    expect(grant?.maxEvents).toBe(Number.MAX_SAFE_INTEGER);
    expect(grant?.maxBytes).toBe(16 * MiB);
  });
});
