/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションのリプレイ（再生）ウィンドウとライブジャーナル（進行中ターンの
// イベント記録）のサイズ上限の既定値・最大値と、オプション値の検証（normalize*）をまとめた定数モジュール。
// 主な利用箇所:
// - packages/acp-bridge/src/compactionEngine.ts（コンストラクタで normalize* を呼ぶ）
// - packages/acp-bridge/src/session-control-plane.ts（ブリッジ生成時のオプション検証）
// - packages/cli/src/commands/serve.ts（CLI フラグの既定値・説明文）、
//   packages/cli/src/serve/run-qwen-serve.ts（デーモン起動時の検証と成長プール設定）
// normalize* はいずれも「undefined なら既定値、不正値なら TypeError」という同じ方針。

// 【補足】圧縮済みリプレイの既定上限は 4 MiB、指定可能な最大は 256 MiB。
export const DEFAULT_COMPACTED_REPLAY_MAX_BYTES = 4 * 1024 * 1024;
export const MAX_COMPACTED_REPLAY_MAX_BYTES = 256 * 1024 * 1024;

// 【補足】ライブジャーナルの既定上限: 1 万イベント / 8 MiB。`10_000` の `_` は数値区切り（Java と同様）。
export const DEFAULT_MAX_JOURNAL_EVENTS = 10_000;
export const DEFAULT_MAX_JOURNAL_BYTES = 8 * 1024 * 1024;

/**
 * Per-session hard cap adaptive live-journal growth never exceeds,
 * regardless of the daemon-wide growth pool. Aligned with
 * `MAX_COMPACTED_REPLAY_MAX_BYTES` — both bound daemon heap retained for
 * one session's replay state.
 *
 * Memory-ceiling note: one in-flight turn retains TWO journals that share
 * these caps — the `full` journal plus the `summary` projection for
 * summary-mode loads — so a session's live-journal heap is bounded by
 * twice the effective cap (2x the baseline, or 2x the grown cap under
 * adaptive growth), not one. Operators sizing daemon memory from
 * `maxJournalBytes x live sessions` must double the journal term.
 *
 * 日本語
 * デーモン全体の成長プールの残量に関係なく、適応的なライブジャーナル成長が超えることのない
 * セッション単位のハード上限。`MAX_COMPACTED_REPLAY_MAX_BYTES` と揃えてある — どちらも
 * 1 セッションのリプレイ状態としてデーモンのヒープに保持される量を制限するもの。
 *
 * メモリ上限に関する注意: 進行中の 1 ターンは、この上限を共有する 2 つのジャーナルを保持する —
 * `full` ジャーナルと、summary モードの読み込み用の `summary` 射影である。そのためセッションの
 * ライブジャーナルのヒープは実効上限の 1 倍ではなく 2 倍（ベースラインの 2 倍、または適応成長後の
 * 上限の 2 倍）で制限される。`maxJournalBytes x 稼働セッション数` からデーモンのメモリを見積もる
 * 運用者は、ジャーナルの項を 2 倍にしなければならない。
 */
export const JOURNAL_GROWTH_HARD_CAP_BYTES = 256 * 1024 * 1024;

/**
 * One live session's contribution to growth-pool accounting: its current
 * journal byte cap plus the cap it started at. Growth beyond the session's
 * OWN baseline is the accounted resource, so sessions on bridges with
 * different baselines are each charged from their own starting cap.
 *
 * 日本語
 * 成長プールの会計に対する、稼働中の 1 セッションの寄与分: 現在のジャーナルのバイト上限と、
 * 開始時の上限。会計対象となるのはセッション「自身の」ベースラインを超えた成長分なので、
 * ベースラインの異なるブリッジ上のセッションは、それぞれ自分の開始時上限から課金される。
 * 【補足】packages/cli/src/serve/run-qwen-serve.ts の registerJournalGrowthSessionLimits で
 * 各ブリッジからこの配列を集計し、journalGrowthPolicy.ts の成長判定に使う。
 */
export interface JournalGrowthSessionLimit {
  /** The session's current journal byte cap. （セッションの現在のジャーナルのバイト上限） */
  limitBytes: number;
  /** The journal byte cap the session started at. （セッション開始時のジャーナルのバイト上限） */
  baselineBytes: number;
}

// 【補足】圧縮済みリプレイ上限を検証する。安全な整数（Number.isSafeInteger。JS の number は倍精度浮動
// 小数なので 2^53 以内かを確認する）かつ 1〜MAX の範囲でなければ例外。
export function normalizeCompactedReplayMaxBytes(
  value: number | undefined,
): number {
  if (value === undefined) return DEFAULT_COMPACTED_REPLAY_MAX_BYTES;
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_COMPACTED_REPLAY_MAX_BYTES
  ) {
    throw new TypeError(
      `Invalid compactedReplayMaxBytes: ${value}. ` +
        `Must be a positive safe integer in [1, ${MAX_COMPACTED_REPLAY_MAX_BYTES}].`,
    );
  }
  return value;
}

// 【補足】ジャーナルのイベント数上限を検証する（上限側の制約はなく、正の安全な整数であればよい）。
export function normalizeMaxJournalEvents(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_JOURNAL_EVENTS;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(
      `Invalid maxJournalEvents: ${value}. ` +
        'Must be a positive safe integer.',
    );
  }
  return value;
}

// 【補足】ジャーナルのバイト上限を検証する（正の安全な整数）。
export function normalizeMaxJournalBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_JOURNAL_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(
      `Invalid maxJournalBytes: ${value}. ` +
        'Must be a positive safe integer.',
    );
  }
  return value;
}

/**
 * `undefined` disables adaptive journal growth (the policy is only wired
 * when a pool is configured — `runQwenServe` derives one from the daemon
 * memory budget unless the operator pinned the journal flags).
 *
 * 日本語
 * `undefined` は適応的なジャーナル成長を無効にする（このポリシーはプールが設定されている場合にのみ
 * 組み込まれる — 運用者がジャーナル系フラグを固定していない限り、`runQwenServe` がデーモンの
 * メモリ予算からプールを導出する）。
 * 【補足】他の normalize* と違い、undefined の既定値を補わずそのまま返す点に注意。
 */
export function normalizeJournalGrowthPoolBytes(
  value: number | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(
      `Invalid journalGrowthPoolBytes: ${value}. ` +
        'Must be a positive safe integer.',
    );
  }
  return value;
}
