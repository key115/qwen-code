/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-wide accounting for adaptive live-journal growth.
 *
 * Each session's compaction engine starts at the configured journal caps
 * (defaults: 10 000 entries / 8 MiB). When an in-flight turn outgrows them
 * — the canonical case is a single turn fanning out many concurrent
 * subagents, whose streamed events all land on the parent session's bus —
 * the engine asks its growth advisor before evicting. This module is that
 * advisor's accounting core: it grants doublings of a session's caps while
 * the sum of growth granted across every live session sharing the pool
 * stays within the pool (derived once from the daemon memory budget), and
 * never past a per-session hard cap.
 *
 * A multi-workspace daemon runs one bridge per workspace but only ONE pool:
 * `runQwenServe` hands every bridge the same pool and a provider that
 * reports every sharing session's current cap, so each bridge's advisor
 * accounts against the same aggregate. The accounting is stateless on
 * purpose: the caller reports every sharing session's CURRENT journal byte
 * cap and its own starting baseline on each request, so there is no grant
 * ledger to reconcile when sessions are reaped. Growth beyond the baseline
 * is the accounted resource; baseline caps are not charged against the
 * pool. One journal's growth is charged per session, but a session retains
 * TWO journals (full plus summary projection) under the granted cap, so its
 * retained heap can reach ~2x the charged growth — an accepted over-commit
 * documented at JOURNAL_GROWTH_HARD_CAP_BYTES. Baselines are per-session,
 * so bridges sharing one pool may run different baselines without
 * mischarging each other's untouched sessions.
 *
 * 日本語
 * ライブジャーナルの適応的な拡張（adaptive growth）に関する、デーモン全体での会計（accounting）。
 *
 * 各セッションのコンパクションエンジン（compaction engine）は、設定されたジャーナル上限
 * （既定: 10 000 件 / 8 MiB）から始まる。進行中のターンがその上限を超えたとき — 典型例は、
 * 1 つのターンが多数のサブエージェントを並行に起動し、それらのストリームイベントがすべて親
 * セッションのイベントバスに流れ込む場合 — エンジンは古いイベントを追い出す（evict）前に
 * 拡張アドバイザー（growth advisor）に問い合わせる。このモジュールはそのアドバイザーの会計の中核で、
 * プールを共有する全ライブセッションに付与した拡張分の合計がプール（デーモンのメモリ予算から
 * 一度だけ算出）に収まる限り、かつセッションごとのハード上限を超えない範囲で、セッションの上限を
 * 倍々に増やすことを許可する。
 *
 * マルチワークスペースのデーモンはワークスペースごとに 1 つのブリッジを動かすが、プールは 1 つだけ:
 * `runQwenServe` はすべてのブリッジに同じプールと、共有している全セッションの現在の上限を報告する
 * プロバイダーを渡すので、各ブリッジのアドバイザーは同じ総量に対して会計を行う。会計は意図的に
 * ステートレスである: 呼び出し側は要求のたびに、共有している全セッションの「現在の」ジャーナル
 * バイト上限と、自分の開始時の基準値（baseline）を報告する。そのため、セッションが回収されたときに
 * 突き合わせるべき付与台帳（grant ledger）が存在しない。会計対象は基準値を超えた拡張分であり、
 * 基準値の上限自体はプールに課金されない。課金はセッションごとにジャーナル 1 つ分の拡張だが、
 * セッションは付与された上限のもとで「2 つ」のジャーナル（完全版と要約プロジェクション）を保持する
 * ので、保持するヒープは課金された拡張の約 2 倍に達しうる — これは JOURNAL_GROWTH_HARD_CAP_BYTES
 * に記載された、受け入れ済みの過剰割り当て（over-commit）である。基準値はセッションごとなので、
 * 1 つのプールを共有するブリッジ同士が異なる基準値で動いても、互いの未拡張セッションに誤って
 * 課金することはない。
 *
 * 【補足】このファイルの役割: 上記ポリシーの純粋関数的な実装。
 * - 生成: session-control-plane.ts で、`opts.journalGrowthPoolBytes` があるときだけ
 *   createJournalGrowthPolicy() を呼ぶ（プールが無ければ従来どおり固定上限で追い出す）。
 * - 利用: 同ファイルでコンパクションエンジン（compactionEngine.ts）の拡張アドバイザーとして
 *   `journalGrowthPolicy.grant({...})` を呼ぶ。
 */

import type { JournalGrowthSessionLimit } from './replayWindowLimits.js';

// 【補足】ポリシー生成時の固定パラメータ。
export interface JournalGrowthPolicyOptions {
  /** The per-session journal entry cap every session starts at. （全セッションが開始時に持つ、セッションごとのジャーナル件数上限） */
  baselineEvents: number;
  /** The per-session journal byte cap every session starts at. （全セッションが開始時に持つ、セッションごとのジャーナルバイト上限） */
  baselineBytes: number;
  /**
   * Pool, in bytes, available for growth BEYOND the per-session baselines.
   * Derived once from the daemon memory budget by `runQwenServe` and shared
   * by every bridge it constructs; each bridge accounts every sharing
   * session's live cap against it.
   *
   * 日本語
   * セッションごとの基準値を「超える」拡張に使えるプール（バイト）。`runQwenServe` がデーモンの
   * メモリ予算から一度だけ算出し、それが生成する全ブリッジで共有する。各ブリッジは、共有している
   * 全セッションのライブな上限をこれに対して会計する。
   */
  poolBytes: number;
  /** Per-session hard cap the granted byte cap never exceeds. （付与するバイト上限が決して超えない、セッションごとのハード上限） */
  hardCapBytes: number;
}

// 【補足】拡張を求める 1 回分の要求。current* は要求元セッションの現在の上限。
export interface JournalGrowthRequest {
  currentMaxEvents: number;
  currentMaxBytes: number;
  /**
   * Current journal byte caps of all live sessions sharing the pool,
   * INCLUDING the requester's pre-growth cap, each with the baseline cap
   * that session started at.
   *
   * 日本語
   * プールを共有する全ライブセッションの現在のジャーナルバイト上限（要求元の拡張前の上限を
   * 「含む」）と、それぞれのセッションが開始時に持っていた基準上限。
   * 【補足】`readonly T[]` は読み取り専用配列型（要素の追加・変更をコンパイル時に禁止する）。
   */
  allSessionLimits: readonly JournalGrowthSessionLimit[];
}

// 【補足】許可された新しい上限（件数・バイト）。
export interface JournalGrowthGrant {
  maxEvents: number;
  maxBytes: number;
}

// 【補足】grant() が undefined を返したら「拡張不可」で、エンジンは従来どおり古いイベントを追い出す。
export interface JournalGrowthPolicy {
  grant(request: JournalGrowthRequest): JournalGrowthGrant | undefined;
}

export function createJournalGrowthPolicy(
  opts: JournalGrowthPolicyOptions,
): JournalGrowthPolicy {
  // Entries scale proportionally with bytes so a byte cap grown N× carries
  // N× the entry cap too (defaults: 10 000 entries / 8 MiB → 320 000
  // entries at the 256 MiB hard cap). The proportional product can exceed
  // the safe-integer range even when every input is a valid safe integer
  // (a tiny baseline byte cap with a huge entry cap); clamping keeps the
  // grant acceptable to the engine, which rejects unsafe caps whole.
  //
  // 日本語
  // 件数上限はバイト上限に比例して拡大するので、バイト上限を N 倍にすると件数上限も N 倍になる
  // （既定値なら: 10 000 件 / 8 MiB → ハード上限 256 MiB で 320 000 件）。入力がすべて有効な
  // 安全整数（safe integer）でも、比例計算の積は安全整数の範囲を超えうる（ごく小さい基準バイト
  // 上限と巨大な件数上限の組み合わせなど）。クランプ（上限で切り詰め）することで、安全でない
  // 上限を丸ごと拒否するエンジンにも受け入れられる値にしている。
  const hardCapEvents = Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.max(
      opts.baselineEvents,
      Math.ceil((opts.hardCapBytes / opts.baselineBytes) * opts.baselineEvents),
    ),
  );
  return {
    grant(request: JournalGrowthRequest): JournalGrowthGrant | undefined {
      // 【補足】判定手順:
      // 1. 既にハード上限に達していれば拡張不可。
      // 2. 全セッションの「基準値を超えた分」の合計（付与済み拡張量）を求め、プール残量を出す。
      // 3. 残量が無ければ拡張不可。あれば「倍」「残量全部」「ハード上限」の最小値を新上限とする。
      // 例: プール 64 MiB・現在 8 MiB・他セッションの拡張 0 → min(16, 8+64, 256) = 16 MiB。
      if (request.currentMaxBytes >= opts.hardCapBytes) return undefined;
      const extraGranted = request.allSessionLimits.reduce(
        (sum, session) =>
          sum + Math.max(0, session.limitBytes - session.baselineBytes),
        0,
      );
      const available = opts.poolBytes - extraGranted;
      if (available <= 0) return undefined;
      // Double toward the hard cap, but never take more than the pool has
      // left — the granted headroom can be fully consumed by this session.
      // 日本語訳: ハード上限に向けて倍にするが、プールの残量より多くは取らない — 付与した余裕は
      // このセッションが使い切ってよい。
      const maxBytes = Math.min(
        request.currentMaxBytes * 2,
        request.currentMaxBytes + available,
        opts.hardCapBytes,
      );
      if (maxBytes <= request.currentMaxBytes) return undefined;
      const maxEvents = Math.min(
        Math.max(
          request.currentMaxEvents,
          Math.ceil((maxBytes / opts.baselineBytes) * opts.baselineEvents),
        ),
        hardCapEvents,
      );
      return { maxBytes, maxEvents };
    },
  };
}
