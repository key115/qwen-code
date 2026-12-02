/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）が起動する ACP エージェント子プロセスの
// 「ヒープ分割（heap partition）」ポリシー。メモリ予算（daemon-memory-budget.ts）から
// 「同時に何個の子を許すか」と「1 子あたりの V8 old-space 上限（MB）」を計算し、
// 起動のたびに受け入れ/拒否（admission）を判定する。
// - 作成: packages/cli/src/serve/run-qwen-serve.ts の createChildHeapPolicy 呼び出し。
// - 判定: spawnChannel.ts の createSpawnChannelFactory が子プロセス起動前に decide() を呼ぶ。
// - 'enforce' モードでは perChildCeilingMb が child-heap-args.ts 経由で --max-old-space-size になる。
// - snapshot() は run-qwen-serve.ts の getChildHeapPolicySnapshot 経由でデーモンのステータス報告
//   （packages/cli/src/serve/daemon-status.ts）に使われる。
import {
  MIN_CHILD_HEAP_MB,
  type DaemonMemoryBudget,
} from './daemon-memory-budget.js';

// 【補足】モデル上の同時 ACP 子プロセス数の上限（メモリが十分にあってもこれ以上は許さない）。
const MAX_MODELED_ACP_CHILDREN = 25;

/**
 * Whether the daemon models a per-child heap partition.
 *
 * `off` — do not model it.
 *
 * `observe` — compute the partition and count the spawns it would have
 * refused. Nothing is applied: no child receives a derived
 * `--max-old-space-size`, and no spawn is refused.
 *
 * `admit` — enforce only the modeled process count, retaining legacy heap flags.
 *
 * `enforce` — experimental opt-in count admission plus a fixed old-space
 * ceiling. Workloads must be calibrated against that ceiling; neither the
 * partition nor the refusal count establishes workload safety or bounds RSS.
 *
 * 日本語
 * デーモンが子プロセスごとのヒープ分割をモデル化するかどうか。
 *
 * `off` — モデル化しない。
 *
 * `observe` — 分割を計算し、本来なら拒否していたはずの起動を数える。何も適用はしない:
 * どの子も導出された `--max-old-space-size` を受け取らず、どの起動も拒否されない。
 *
 * `admit` — モデル上のプロセス数だけを強制し、従来のヒープフラグはそのまま維持する。
 *
 * `enforce` — 実験的なオプトイン。プロセス数による受け入れ制御に加え、固定の old-space 上限を
 * 課す。ワークロードはその上限に合わせて調整（キャリブレーション）されていなければならない。
 * 分割も拒否数も、ワークロードの安全性を保証したり RSS を抑えたりするものではない。
 * 【補足】文字列リテラルのユニオン型は Java の enum に相当する使い方。
 */
export type ChildHeapMode = 'off' | 'observe' | 'admit' | 'enforce';

// 【補足】ポリシーの現在値のスナップショット（報告用）。childPoolMb は子プロセス用に使える
// メモリ総量、minChildHeapMb は 1 子あたりの最低ヒープ（512MB）。
export interface ChildHeapPolicySnapshot {
  mode: ChildHeapMode;
  childPoolMb: number;
  minChildHeapMb: number;
  /**
   * Children the pool could host concurrently under the modeled partition.
   * **0** when no partition can be modeled at all — either the pool cannot
   * cover one child at `minChildHeapMb`, or the ceiling would land under that
   * floor once capped at today's host-derived one. Both are real states on a
   * small host, and neither is the same as 1.
   *
   * `null` under `off`, which models nothing. That is a different statement
   * from `0`: zero is a computed answer meaning "this pool hosts no child",
   * while null means no partition was computed at all. Collapsing them would
   * make an operator who disabled the model read it as a host too small to
   * run anything.
   *
   * 日本語
   * モデル化した分割のもとで、プールが同時に収容できる子プロセス数。分割をまったくモデル化
   * できない場合は **0** — プールが `minChildHeapMb` の子 1 つすら賄えない場合か、現在の
   * ホスト由来の上限で頭打ちにした結果、上限がその下限を下回る場合のいずれか。どちらも小さな
   * ホストでは実際に起こる状態であり、どちらも 1 と同じではない。
   *
   * 何もモデル化しない `off` では `null`。これは `0` とは異なる意味を持つ: ゼロは「このプールは
   * 子を 1 つも収容できない」という計算結果であり、null は分割をまったく計算していないという
   * 意味である。両者をまとめてしまうと、モデルを無効にした運用者が「何も動かせないほど小さな
   * ホスト」と読み違えてしまう。
   */
  maxConcurrentChildren: number | null;
  /**
   * The ceiling every child would receive. Never 0 and never below
   * `minChildHeapMb` — `null` instead, under `off` and on any host where the
   * partition cannot be modeled within that floor. A zero would be worse than
   * useless: `--max-old-space-size=0` means *V8's default heap*, so emitting
   * one would authorise gigabytes against an empty pool.
   *
   * 日本語
   * すべての子プロセスが受け取る上限。決して 0 にはならず、`minChildHeapMb` を下回ることもない —
   * `off` の場合や、その下限以内で分割をモデル化できないホストでは、代わりに `null` になる。
   * ゼロは役に立たないどころか有害: `--max-old-space-size=0` は *V8 の既定ヒープ* を意味するので、
   * それを出力すると空のプールに対して何 GB ものヒープを許可してしまう。
   */
  perChildCeilingMb: number | null;
  /**
   * Spawns that would have been refused for exceeding
   * `maxConcurrentChildren`.
   *
   * Read it as admission pressure and nothing more. In particular a count of
   * 0 does **not** mean the partition is safe to apply: outside `enforce`,
   * children run on the far larger host-derived ceiling, so a workload needing
   * more old space than `perChildCeilingMb` is perfectly healthy here and would
   * only fail once the partition were applied.
   *
   * Two ways it counts something other than capacity pressure, both by
   * construction:
   *
   * - **Channel swaps at full occupancy.** The decision reads
   *   `committedProcessCount`, which counts a terminating child until it
   *   actually exits — deliberately, since its memory is still resident. So a
   *   replacement spawned before the old child exits transiently makes the
   *   count one higher than steady state. Where `MAX_MODELED_ACP_CHILDREN` is the
   *   binding term (`childPoolMb >= 12800`, i.e. a ~32 GB host and up), a
   *   daemon at 25 live children books a refusal on every channel replacement,
   *   with no memory pressure involved. Do not net this out by giving the
   *   comparison swap headroom: that would admit a 26th ceiling against a
   *   25-child pool, trading a metric artifact for real overcommit.
   * - **Hosts too small to model a partition.** `maxConcurrentChildren` is 0
   *   there, so this equals the total ACP spawn count. Correct by the
   *   definition and alarming to read; `insufficientMemory` on the budget is
   *   the field that says why.
   *
   * 日本語
   * `maxConcurrentChildren` を超えるため拒否されていたはずの起動の数。
   *
   * 受け入れ圧力（admission pressure）としてのみ読むこと。特に、0 という値は分割を適用しても
   * 安全だという意味では **ない**: `enforce` 以外では子プロセスはずっと大きいホスト由来の上限で
   * 動いているので、`perChildCeilingMb` より多くの old space を必要とするワークロードもここでは
   * 健全に動き、分割を適用して初めて失敗する。
   *
   * 構造上、容量の圧迫以外のものを数えてしまうケースが 2 つある:
   *
   * - **満員時のチャネル入れ替え。** 判定は `committedProcessCount` を読み、これは終了処理中の
   *   子を実際に終了するまで数える — メモリがまだ常駐しているので意図的にそうしている。そのため、
   *   古い子の終了前に起動された代替の子は、一時的に定常状態より 1 多いカウントを生む。
   *   `MAX_MODELED_ACP_CHILDREN` が効いている条件（`childPoolMb >= 12800`、つまり約 32GB 以上の
   *   ホスト）では、25 個の子が稼働中のデーモンはチャネル入れ替えのたびに、メモリ圧迫と無関係に
   *   拒否を 1 件記録する。比較に入れ替え用の余裕を持たせてこれを相殺してはならない: それは
   *   25 子のプールに 26 個目の上限を許すことになり、メトリクス上の見かけの問題を本物の
   *   過剰割り当て（overcommit）と引き換えにしてしまう。
   * - **分割をモデル化できないほど小さなホスト。** そこでは `maxConcurrentChildren` が 0 なので、
   *   この値は ACP の起動総数と等しくなる。定義どおり正しいが読むと驚く値であり、その理由を
   *   示すのは予算側の `insufficientMemory` フィールドである。
   */
  refusals: number;
}

// 【補足】ポリシー本体のインターフェース。decide() は起動 1 回ごとの受け入れ判定、
// snapshot() は現在値の報告。
export interface ChildHeapPolicy {
  /**
   * @param concurrentChildren Children already committed *including this one*
   *   — `ProcessRegistry.committedProcessCount` taken after `reserve()`.
   *   （*今回の子を含めて* 既に確定している子プロセス数。`reserve()` の後に取得した
   *   `ProcessRegistry.committedProcessCount`）
   * 【補足】戻り値の refuse が true なら、この起動はモデル上の上限を超えている。
   * 'off' 以外では拒否のたびに refusals が増える（実際に拒否するかは呼び出し側のモード次第）。
   */
  decide(concurrentChildren: number): { refuse: boolean };
  snapshot(): ChildHeapPolicySnapshot;
}

// 【補足】ポリシーを生成する。admit/enforce モードなのに子を 1 つもモデル化できない予算なら、
// 起動時点で TypeError を投げる（全起動が拒否される設定を黙って受け入れないため）。
export function createChildHeapPolicy(options: {
  budget: DaemonMemoryBudget;
  mode: ChildHeapMode;
}): ChildHeapPolicy {
  const { budget, mode } = options;
  let refusals = 0;

  // A FIXED partition, not a share of the pool divided by the children live
  // at this instant. A per-spawn share bounds the child *count* but not the
  // memory: V8 cannot lower a running child's ceiling, so grants accumulate
  // as P + P/2 + P/3 + ... = P x H(n) — 2.6x the pool at seven children on an
  // 8 GB host. Holding the ceiling constant makes the total n * ceiling, and
  // admitting at most `maxConcurrentChildren` keeps that inside the pool by
  // construction, with no ledger and no dependence on arrival order.
  //
  // Not clamped to a minimum of one. A pool below `MIN_CHILD_HEAP_MB` hosts
  // no child at all, and saying "1" there produced a ceiling of 0 — which V8
  // reads as its *default* heap, roughly 4 GB, against a pool of nothing.
  //
  // 日本語
  // 「固定」の分割であって、プールをその瞬間に稼働中の子の数で割った取り分ではない。起動ごとの
  // 取り分は子の *数* は抑えるがメモリは抑えない: V8 は稼働中の子の上限を下げられないので、
  // 割り当てが P + P/2 + P/3 + ... = P x H(n) と累積する（H(n) は調和数）— 8GB のホストで
  // 子が 7 個なら、プールの 2.6 倍になる。上限を一定に保てば合計は n * 上限になり、
  // 最大 `maxConcurrentChildren` 個までしか受け入れないことで、台帳を持たず到着順にも依存せずに、
  // 構造上それをプール内に収められる。
  //
  // 最小 1 には切り上げない。`MIN_CHILD_HEAP_MB` 未満のプールは子を 1 つも収容できず、そこで
  // 「1」と言うと上限 0 が生まれていた — V8 はそれを *既定の* ヒープ（約 4GB）と解釈し、
  // 中身が無いプールに対して割り当ててしまう。
  // 【補足】admissible = min(floor(プール / 512MB), 25)。
  const admissible = Math.min(
    Math.floor(budget.childPoolMb / MIN_CHILD_HEAP_MB),
    MAX_MODELED_ACP_CHILDREN,
  );
  // `floor(pool / admissible) >= MIN_CHILD_HEAP_MB` by construction, but the
  // legacy cap is `floor(available / 2)` and is under the floor whenever
  // available memory is below 1024 MB. The `Math.min` lets it win, so the
  // partition could publish a ceiling *below* the `minChildHeapMb` sitting
  // next to it in the same snapshot — a host with 768 MB available and an
  // explicit `--memory-budget-mb 1024` modeled one child at 384 MB. Not
  // reachable from a derived budget (the pool hits 0 first), but the docs tell
  // operators on exactly those hosts to pass that flag, so the documented
  // remedy is what reaches the band.
  //
  // Refuse the model rather than shrink under the floor: a ceiling the module
  // says no child may run at is not a partition, and this is the figure a
  // configured `enforce` would hand to `--max-old-space-size`. Such a host
  // already reports `insufficientMemory`, which is where an operator should
  // be reading it from.
  //
  // 日本語
  // 構造上 `floor(pool / admissible) >= MIN_CHILD_HEAP_MB` だが、従来の上限は
  // `floor(available / 2)` であり、利用可能メモリが 1024MB 未満なら下限を下回る。`Math.min` では
  // そちらが勝つので、分割は同じスナップショット内で隣にある `minChildHeapMb` *より小さい* 上限を
  // 公開し得た — 利用可能 768MB のホストで明示的に `--memory-budget-mb 1024` を指定すると、
  // 子 1 つを 384MB でモデル化していた。導出された予算からは到達しない（先にプールが 0 になる）が、
  // ドキュメントはまさにそういうホストの運用者にそのフラグを渡すよう案内しているので、
  // 案内どおりの対処こそがこの範囲に到達する。
  //
  // 下限を下回るまで縮めるのではなく、モデル化そのものを拒否する: このモジュール自身が
  // 「どの子もその値では動かせない」と言っている上限は分割とは呼べず、しかもこれは `enforce` を
  // 設定した場合に `--max-old-space-size` に渡される数値である。そのようなホストは既に
  // `insufficientMemory` を報告しており、運用者はそちらを見るべきである。
  const rawCeilingMb =
    admissible > 0
      ? Math.min(
          Math.floor(budget.childPoolMb / admissible),
          budget.legacyChildCeilingMb,
        )
      : null;
  const modelable = rawCeilingMb !== null && rawCeilingMb >= MIN_CHILD_HEAP_MB;
  // Kept in lockstep: publishing "one child fits" beside a null ceiling would
  // be the same contradiction from the other side.
  // 両者は連動させる: 上限が null なのに「子が 1 つ収まる」と公開するのは、反対側から見た
  // 同じ矛盾になる。
  const maxConcurrentChildren = modelable ? admissible : 0;
  const perChildCeilingMb = modelable ? rawCeilingMb : null;

  if ((mode === 'admit' || mode === 'enforce') && maxConcurrentChildren === 0) {
    throw new TypeError(
      'ACP admission requires a memory budget that models at least one child.',
    );
  }

  return {
    // 【補足】今回の起動を含めた子の数が上限を超えたら refuse。'off' では常に許可し、数えもしない。
    decide(concurrentChildren) {
      if (mode === 'off') return { refuse: false };
      const refuse = concurrentChildren > maxConcurrentChildren;
      if (refuse) refusals += 1;
      return { refuse };
    },

    snapshot() {
      // `off` publishes no partition. The figures are computed above either
      // way — the arithmetic is free and the code stays branchless — but
      // reporting them under a mode documented as "do not model it" would
      // hand an operator a 7-child / 526 MB partition they switched off, with
      // nothing on the wire saying it is inert.
      //
      // 日本語
      // `off` は分割を公開しない。数値はいずれにせよ上で計算している — 計算はタダで、コードも
      // 分岐なしで済む — が、「モデル化しない」と文書化されたモードでそれを報告すると、運用者が
      // 無効にした 7 子 / 526MB の分割を、それが無効であることを示す情報なしに見せてしまう。
      const modeled = mode !== 'off';
      return {
        mode,
        childPoolMb: budget.childPoolMb,
        minChildHeapMb: MIN_CHILD_HEAP_MB,
        maxConcurrentChildren: modeled ? maxConcurrentChildren : null,
        perChildCeilingMb: modeled ? perChildCeilingMb : null,
        refusals,
      };
    },
  };
}
