/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）が使ってよいメモリ量（メモリ予算）を決定し、
// その内訳（ルート予約・子プロセス用プール・ジャーナル成長用プール等）を計算する。
// - packages/cli/src/serve/run-qwen-serve.ts が resolveDaemonMemoryBudget() で予算を決め、
//   formatMemoryBudgetStderr() で起動時に stderr へ表示し、serveJournalGrowthPoolMb() で
//   ジャーナル成長用プールを決める。
// - packages/cli/src/serve/fast-path.ts が --memory-budget-mb フラグを isValidMemoryBudgetMb() で検証。
// - child-heap-policy.ts が子プロセスのヒープ分割の分母として DaemonMemoryBudget を使う。
// - spawnChannel.ts が detectAvailableMemoryMb() で利用可能メモリを取得する。
// 全体像: 利用可能メモリ（cgroup 制限 or ホスト総量）→ 予算（フラグ or 半分）→
// ルート予約（10%, 256〜1024MB）を引いた残りが子プロセス用プール（childPoolMb）。
import os from 'node:os';

// Mirrored from the inline literals in spawnChannel.ts:getAcpMemoryArgs()
// (only LEGACY_CHILD_HEAP_FRACTION and MAX_CHILD_HEAP_MB have counterparts
// there; the remaining constants are new to this module). If those change,
// update these to match. The import direction is blocked by the fast-path
// bundle closure check; reversing it is tracked as follow-up.
//
// 日本語
// spawnChannel.ts:getAcpMemoryArgs() 内のインラインのリテラル値を写したもの
// （そこに対応物があるのは LEGACY_CHILD_HEAP_FRACTION と MAX_CHILD_HEAP_MB だけで、残りの定数は
// このモジュールで新たに導入したもの）。あちらが変わったら、こちらも合わせて更新すること。
// 逆向きの import は fast-path のバンドル閉包チェックで禁止されており、向きを反転する対応は
// 後続作業として管理されている。

/** Mirrors the hardcoded 0.5 in spawnChannel.ts:getAcpMemoryArgs(). （spawnChannel.ts:getAcpMemoryArgs() にハードコードされた 0.5 の写し。利用可能メモリの半分を子のヒープ上限にする） */
export const LEGACY_CHILD_HEAP_FRACTION = 0.5;
/** This module's own derived-budget fraction; free to move independently. （このモジュール独自の「導出予算」の割合。上とは独立に変更してよい） */
export const DEFAULT_MEMORY_BUDGET_FRACTION = 0.5;
// 【補足】予算として受け付ける範囲（1GB〜1TB）。`1_024` の `_` は数値区切り文字（Java と同じ）。
export const MIN_MEMORY_BUDGET_MB = 1_024;
export const MAX_MEMORY_BUDGET_MB = 1_048_576;

// 【補足】子プロセス 1 つあたりのヒープの下限（512MB）と上限（16GB）。
export const MIN_CHILD_HEAP_MB = 512;
export const MAX_CHILD_HEAP_MB = 16_384;

// 【補足】ルート（デーモン本体）用の予約。予算の 10% を 256MB〜1024MB の範囲に収めた値。
export const ROOT_RESERVE_FRACTION = 0.1;
export const MIN_ROOT_RESERVE_MB = 256;
export const MAX_ROOT_RESERVE_MB = 1_024;

/**
 * Adaptive live-journal growth: the pool (carved from the effective
 * budget) that per-session journal caps may grow into beyond their
 * baseline when an in-flight turn outgrows them. Derived once here and
 * shared by every bridge the daemon constructs, which together account
 * every live session against the ONE aggregate pool. A ceiling, not a
 * preallocation — nothing is reserved until a session actually grows.
 *
 * 日本語
 * 適応的なライブジャーナルの成長: 実行中のターンがセッションごとのジャーナル上限を超えて
 * 大きくなったとき、その上限が基準値を超えて成長してよいプール（実効予算から切り出す）。
 * ここで一度だけ導出し、デーモンが構築するすべてのブリッジで共有する。全ブリッジが合わせて、
 * すべての稼働中セッションを「1 つの」合計プールに対して計上する。これは上限であって事前確保
 * ではない — セッションが実際に成長するまで何も予約しない。
 * 【補足】予算の 5%、最大 1024MB。ジャーナル＝セッションのイベント履歴（再接続時の再生用）。
 * run-qwen-serve.ts が serveJournalGrowthPoolMb() で値を得てバイト数に換算し、デーモン全体で 1 つの集約プールとして使う。
 */
export const JOURNAL_GROWTH_POOL_FRACTION = 0.05;
export const MAX_JOURNAL_GROWTH_POOL_MB = 1_024;

// 【補足】予算の出どころ: 'flag'（--memory-budget-mb で指定）/ 'derived'（自動導出）。
// 利用可能メモリの出どころ: 'constrained'（cgroup 等の制限）/ 'host'（ホスト総量）。
export type MemoryBudgetSource = 'flag' | 'derived';
export type AvailableMemorySource = 'constrained' | 'host';

/**
 * The daemon's resolved memory figures. Purely descriptive: nothing here
 * changes how a child is spawned. It exists so `GET /daemon/status` can report
 * how much memory the daemon believes it has, and so a later child-capacity
 * policy has one denominator to be designed against rather than inventing its
 * own.
 *
 * 日本語
 * デーモンが確定したメモリ関連の数値。純粋に記述的なもの: ここにある値は子プロセスの起動方法を
 * 何も変えない。`GET /daemon/status` がデーモン自身の認識するメモリ量を報告できるように、また
 * 将来の子プロセス容量ポリシーが独自の分母を発明せずに済むよう、設計の基準となる分母を 1 つ
 * 提供するために存在する。
 * 【補足】その後 child-heap-policy.ts がこの予算を分母として使うようになっている。
 */
export interface DaemonMemoryBudget {
  /** What was asked for — the flag value, or half of host memory. （要求された値 — フラグの値、またはホストメモリの半分） */
  readonly configuredBudgetMb: number;
  /**
   * What the daemon can actually work with: `configured` capped at resolved
   * host/cgroup memory. These differ when an operator passes a budget larger
   * than the machine, and reporting only the configured figure would make
   * every ratio derived from it meaningless.
   *
   * 日本語
   * デーモンが実際に使える値: `configured` を、確定したホスト/cgroup のメモリで頭打ちにしたもの。
   * 運用者がマシンより大きな予算を渡すと両者は異なり、設定値だけを報告すると、そこから導いた
   * 比率がすべて無意味になってしまう。
   */
  readonly effectiveBudgetMb: number;
  readonly budgetSource: MemoryBudgetSource;
  /**
   * Memory the daemon may actually use: the cgroup limit when one applies,
   * otherwise host total. Named for what it is rather than for the host,
   * because under a cgroup the two differ and the cgroup figure is the one
   * every ratio must divide by.
   *
   * 日本語
   * デーモンが実際に使ってよいメモリ: cgroup の制限があればその値、無ければホストの総量。
   * ホストではなく実態に即した名前にしているのは、cgroup 配下では両者が異なり、すべての比率の
   * 分母にすべきなのは cgroup の値だからである。
   */
  readonly availableMemoryMb: number;
  readonly availableMemorySource: AvailableMemorySource;
  readonly rootReserveMb: number;
  /** `effectiveBudgetMb` minus the root reserve. （`effectiveBudgetMb` からルート予約を引いた値＝子プロセス用プール） */
  readonly childPoolMb: number;
  /**
   * A conservative model of the ceiling an ACP child receives today, with no
   * budget involved: `min(50% of available memory, 16 GB)`. Re-derived rather
   * than read from the spawn path, so it can sit below the figure a child
   * actually receives; the divergences are documented on `legacyChildCeilingMb`.
   * Reported so the gap between current behavior and any future policy is
   * visible before that policy exists.
   *
   * 日本語
   * 予算とは無関係に、ACP 子プロセスが現在受け取る上限の保守的なモデル:
   * `min(利用可能メモリの 50%, 16GB)`。起動経路から読むのではなく改めて導出しているので、
   * 子が実際に受け取る値より小さくなることがある。その食い違いは `legacyChildCeilingMb` 関数の
   * 側に記載している。現在の動作と将来のポリシーの差を、そのポリシーができる前から見えるように
   * するために報告している。
   */
  readonly legacyChildCeilingMb: number;
  /**
   * True when the machine is too small to run the daemon within the documented
   * minimum budget. An observation, not a refusal — and deliberately not a
   * reason to clamp the budget upward, which would report a denominator the
   * host cannot back.
   *
   * 日本語
   * マシンが小さすぎて、文書化された最小予算内でデーモンを動かせない場合に true。観測結果であって
   * 拒否ではない — そして意図的に、予算を上方に補正する理由にもしない。そうするとホストが
   * 裏付けられない分母を報告することになるため。
   */
  readonly insufficientMemory: boolean;
}

// 【補足】value を [low, high] の範囲に収める。
function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high);
}

/**
 * Memory available to the daemon process tree, in MB.
 *
 * `process.constrainedMemory()` already reads cgroup v1 and v2 through libuv.
 * It is clamped to the host total because cgroup v1/v2 may report "unlimited"
 * as a huge sentinel value rather than as an absent limit.
 *
 * `packages/core/src/services/memoryPressureMonitor.ts` has a fuller cgroup
 * walk with its own sentinel handling; it is a private method on a class the
 * daemon never constructs, so consolidating onto it is left as follow-up.
 *
 * 日本語
 * デーモンのプロセスツリーが利用できるメモリ（MB）。
 *
 * `process.constrainedMemory()` は既に libuv 経由で cgroup v1 と v2 を読んでいる。cgroup v1/v2 は
 * 「無制限」を制限なしではなく巨大な番兵値として報告することがあるので、ホスト総量で頭打ちにする。
 *
 * `packages/core/src/services/memoryPressureMonitor.ts` にはより完全な cgroup の走査と独自の
 * 番兵値処理があるが、それはデーモンが一度も構築しないクラスの private メソッドなので、
 * そちらへの統合は後続作業としている。
 * 【補足】constrainedMemory は Node のバージョンによっては存在しないため、型を広げて存在確認してから
 * 呼んでいる（`as { constrainedMemory?: ... }` は型アサーション＝Java のキャストに近いが実行時検査はない）。
 */
export function detectAvailableMemoryMb(): {
  memoryMb: number;
  source: AvailableMemorySource;
} {
  const constrainedMemory = (process as { constrainedMemory?: () => number })
    .constrainedMemory;
  const constrained =
    typeof constrainedMemory === 'function' ? constrainedMemory() : 0;
  const totalBytes = os.totalmem();
  if (constrained > 0 && constrained < totalBytes) {
    return {
      memoryMb: Math.floor(constrained / (1024 * 1024)),
      source: 'constrained',
    };
  }
  return { memoryMb: Math.floor(totalBytes / (1024 * 1024)), source: 'host' };
}

// The raise-only spawn guard can leave a child above this modeled ceiling.
// 起動時のガードは「引き上げのみ」なので、子がこのモデル上の上限より大きいヒープで動くことがある。
// 【補足】spawnChannel.ts の getAcpMemoryArgs() は、目標値が Node の現在の上限より大きいときだけ
// --max-old-space-size を付ける。親から引き継いだ上限がもっと大きければ、そちらが残る。
export function legacyChildCeilingMb(availableMemoryMb?: number): number {
  const memoryMb = availableMemoryMb ?? detectAvailableMemoryMb().memoryMb;
  return Math.min(
    Math.floor(memoryMb * LEGACY_CHILD_HEAP_FRACTION),
    MAX_CHILD_HEAP_MB,
  );
}

/**
 * Validates an operator-supplied budget. Range only — relating it to host
 * memory is `resolveDaemonMemoryBudget`'s job, because that is a capping
 * decision rather than a rejection.
 *
 * 日本語
 * 運用者が指定した予算を検証する。範囲チェックのみ — ホストメモリとの関係付けは
 * `resolveDaemonMemoryBudget` の役目であり、それは拒否ではなく頭打ちの判断だからである。
 */
export function isValidMemoryBudgetMb(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value >= MIN_MEMORY_BUDGET_MB &&
    value <= MAX_MEMORY_BUDGET_MB
  );
}

// 【補足】予算値を検証し、不正なら TypeError を投げる（正しければそのまま返す）。
export function normalizeMemoryBudgetMb(value: number): number {
  if (!isValidMemoryBudgetMb(value)) {
    throw new TypeError(
      `Invalid memoryBudgetMb: ${value}. ` +
        `Must be a safe integer in [${MIN_MEMORY_BUDGET_MB}, ${MAX_MEMORY_BUDGET_MB}].`,
    );
  }
  return value;
}

// 【補足】--memory-budget-mb が範囲外のときの CLI 向けエラーメッセージ（fast-path.ts が使う）。
export function memoryBudgetRangeError(): string {
  return (
    'qwen serve: --memory-budget-mb must be an integer in ' +
    `[${MIN_MEMORY_BUDGET_MB}, ${MAX_MEMORY_BUDGET_MB}].`
  );
}

/**
 * What a per-child share *would* be if the pool were divided `children` ways,
 * clamped so it could never exceed today's ceiling.
 *
 * Reported, never applied. Dividing by a workspace count is not a sound policy
 * on its own: registration does not spawn a child, so a count including
 * dormant workspaces penalises the live ones, and the per-child floor means
 * divided shares can still sum past the pool. A real policy needs admission at
 * spawn time keyed on concurrently live children; this figure exists to size
 * that work, not to substitute for it.
 *
 * 日本語
 * プールを `children` 個に分けた場合の子 1 つあたりの取り分が *もし* あるとしたらいくらか。
 * 現在の上限を決して超えないよう範囲を制限している。
 *
 * 報告するだけで、適用はしない。ワークスペース数で割ることは、それ単体では健全なポリシーでは
 * ない: 登録しても子は起動しないので、休眠中のワークスペースを含めた数で割ると稼働中のものが
 * 不利になり、子ごとの下限があるため、分けた取り分の合計がプールを超えることもある。本当の
 * ポリシーには、同時に稼働する子の数をキーにした起動時の受け入れ制御が必要であり、この数値は
 * その作業の規模を見積もるためのもので、代わりになるものではない。
 */
export function recommendedChildShareMb(
  budget: DaemonMemoryBudget,
  /** Must be at least 1. With no children there is no per-child share to model. （1 以上であること。子がいなければ子ごとの取り分はモデル化できない） */
  children: number,
): number {
  const share = clamp(
    Math.floor(budget.childPoolMb / Math.max(children, 1)),
    MIN_CHILD_HEAP_MB,
    MAX_CHILD_HEAP_MB,
  );
  return Math.min(share, budget.legacyChildCeilingMb);
}

/**
 * Daemon-wide pool, in MB, that adaptive live-journal growth may draw on.
 * Divides the same capacity denominator as the child policy; the journal
 * lives in the daemon heap rather than in a child, but the budget is the
 * single figure this module offers and 5% of it keeps the pool a rounding
 * error next to child heaps while still covering several fully-grown
 * sessions (per-session growth hard-caps at 256 MiB). A session retains
 * TWO journals (full plus summary projection) under the granted cap, so a
 * fully-grown session's retained heap can reach ~2x the growth charged
 * here; sizing from this pool must double the journal term, as the
 * memory-ceiling note on JOURNAL_GROWTH_HARD_CAP_BYTES documents. Returns
 * 0 — growth disabled — on a host too small for the minimum budget, and
 * never exceeds the headroom left after the root reserve.
 *
 * 日本語
 * 適応的なライブジャーナルの成長が利用できる、デーモン全体のプール（MB）。子プロセスの
 * ポリシーと同じ容量の分母を分割する。ジャーナルは子ではなくデーモンのヒープに置かれるが、
 * 予算はこのモジュールが提供する唯一の数値であり、その 5% なら子のヒープと比べて誤差程度の
 * 大きさに収まりつつ、完全に成長したセッションをいくつか賄える（セッションごとの成長は
 * 256MiB で頭打ち）。1 セッションは許可された上限のもとでジャーナルを「2 つ」（全体と要約
 * 射影）保持するので、完全に成長したセッションの保持ヒープはここで計上する成長量の約 2 倍に
 * なり得る。このプールから容量を見積もる際は、JOURNAL_GROWTH_HARD_CAP_BYTES のメモリ上限の
 * 注記にあるとおり、ジャーナル分を 2 倍にしなければならない。最小予算に満たないホストでは
 * 0（成長無効）を返し、ルート予約後に残る余裕を超えることはない。
 */
export function journalGrowthPoolMb(budget: DaemonMemoryBudget): number {
  if (budget.insufficientMemory) return 0;
  return Math.min(
    Math.floor(budget.effectiveBudgetMb * JOURNAL_GROWTH_POOL_FRACTION),
    MAX_JOURNAL_GROWTH_POOL_MB,
    budget.childPoolMb,
  );
}

/**
 * The serve layer's growth-pool decision in MB: 0 disables adaptive
 * journal growth. Growth is off when the operator pinned either journal
 * cap (explicit config wins) or `journalGrowthPoolMb` reports no pool.
 *
 * 日本語
 * serve 層での成長プールの決定値（MB）: 0 なら適応的なジャーナル成長を無効にする。運用者が
 * どちらかのジャーナル上限を固定している場合（明示的な設定が優先）か、`journalGrowthPoolMb` が
 * プール無しと報告した場合に、成長は無効になる。
 */
export function serveJournalGrowthPoolMb(input: {
  budget: DaemonMemoryBudget;
  maxJournalEvents?: number;
  maxJournalBytes?: number;
}): number {
  if (input.maxJournalEvents !== undefined) return 0;
  if (input.maxJournalBytes !== undefined) return 0;
  return journalGrowthPoolMb(input.budget);
}

// 【補足】デーモンのメモリ予算を確定する。手順:
// 1. 利用可能メモリを検出（テスト時は input.availableMemoryMb で差し替え可能）。
// 2. 設定予算 = フラグ値（検証付き）または「利用可能メモリ × 0.5」（上限 1TB）。
// 3. 実効予算 = min(設定予算, 利用可能メモリ)。
// 4. ルート予約 = clamp(実効予算 × 10%, 256, 1024)、ただし実効予算を超えない。
// 5. 子プール = 実効予算 − ルート予約。実効予算が 1024MB 未満なら insufficientMemory=true。
// 例: 16GB ホスト・フラグなし → 設定 8192, 実効 8192, 予約 819, 子プール 7373MB。
export function resolveDaemonMemoryBudget(
  input: {
    budgetMb?: number;
    /** Test seam: bypasses detection so the arithmetic is pure. （テスト用の差し込み口: 検出を迂回し、計算を純粋関数にする） */
    availableMemoryMb?: number;
    /** Paired with availableMemoryMb; defaults to 'host'. （availableMemoryMb と組で使う。既定値は 'host'） */
    availableMemorySource?: AvailableMemorySource;
  } = {},
): DaemonMemoryBudget {
  const detected =
    input.availableMemoryMb === undefined
      ? detectAvailableMemoryMb()
      : {
          memoryMb: input.availableMemoryMb,
          source: input.availableMemorySource ?? ('host' as const),
        };
  const availableMemoryMb = detected.memoryMb;

  const configuredBudgetMb =
    input.budgetMb === undefined
      ? Math.min(
          Math.floor(availableMemoryMb * DEFAULT_MEMORY_BUDGET_FRACTION),
          MAX_MEMORY_BUDGET_MB,
        )
      : normalizeMemoryBudgetMb(input.budgetMb);
  // Never report a denominator the machine cannot back, in either direction:
  // an explicit budget above available memory is capped, and a derived budget
  // below the documented minimum is left alone rather than clamped up.
  // マシンが裏付けられない分母は、どちらの方向にも決して報告しない: 利用可能メモリを超える
  // 明示的な予算は頭打ちにし、文書化された最小値を下回る導出予算は切り上げずにそのままにする。
  const effectiveBudgetMb = Math.min(configuredBudgetMb, availableMemoryMb);

  // The minimum reserve can exceed a very small budget, which would report a
  // reserve larger than the thing it is carved out of. Cap it so the three
  // figures stay consistent; such a host is already flagged insufficient.
  // 最小予約が非常に小さい予算を上回ることがあり、そうなると切り出し元より大きい予約を報告して
  // しまう。3 つの数値が整合するよう上限をかける。そのようなホストは既に不足（insufficient）と
  // フラグ付けされている。
  const rootReserveMb = Math.min(
    clamp(
      Math.floor(effectiveBudgetMb * ROOT_RESERVE_FRACTION),
      MIN_ROOT_RESERVE_MB,
      MAX_ROOT_RESERVE_MB,
    ),
    effectiveBudgetMb,
  );

  return {
    configuredBudgetMb,
    effectiveBudgetMb,
    budgetSource: input.budgetMb === undefined ? 'derived' : 'flag',
    availableMemoryMb,
    availableMemorySource: detected.source,
    rootReserveMb,
    childPoolMb: effectiveBudgetMb - rootReserveMb,
    legacyChildCeilingMb: legacyChildCeilingMb(availableMemoryMb),
    insufficientMemory: effectiveBudgetMb < MIN_MEMORY_BUDGET_MB,
  };
}

// 【補足】起動時に stderr へ出す予算の説明文を組み立てる。頭打ちされた場合や最小予算未満の場合は
// その旨と対処（--memory-budget-mb の指定）を追記する。
export function formatMemoryBudgetStderr(budget: DaemonMemoryBudget): string {
  let message =
    `qwen serve: memory budget ${budget.effectiveBudgetMb} MB ` +
    `(${budget.budgetSource}, ${budget.availableMemoryMb} MB available ` +
    `via ${budget.availableMemorySource})`;
  if (budget.effectiveBudgetMb < budget.configuredBudgetMb) {
    message += `; capped down from the configured ${budget.configuredBudgetMb} MB`;
  }
  if (budget.insufficientMemory) {
    message += `; below the ${MIN_MEMORY_BUDGET_MB} MB minimum budget`;
    if (budget.budgetSource === 'derived') {
      const minHostMb = Math.ceil(
        MIN_MEMORY_BUDGET_MB / DEFAULT_MEMORY_BUDGET_FRACTION,
      );
      message +=
        ` (a derived budget needs a host with at least ~${minHostMb} MB;` +
        ` pass --memory-budget-mb to override — requires at least ${MIN_MEMORY_BUDGET_MB} MB available)`;
    }
  }
  return message;
}
