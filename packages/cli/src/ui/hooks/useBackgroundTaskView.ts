/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * useBackgroundTaskView — subscribes to the three background-task
 * registries (background subagents, managed shells, and event monitors)
 * AND to `MemoryManager` for dream consolidation tasks, merging them
 * into a single ordered snapshot of `DialogEntry`s. Each registry fires
 * `statusChange` on register too, so a single subscription per registry
 * is enough to keep the snapshot fresh for new + transitioning entries.
 * The `MemoryManager.subscribe({ taskType: 'dream' })` filter routes
 * dream-task transitions to the same refresh path while skipping the
 * per-UserQuery extract notifies that have no dialog surface.
 *
 * Surfaces that only care about live work (the footer pill, the
 * composer's Down-arrow route) filter for active states themselves.
 *
 * Intentionally ignores activity updates (appendActivity). Tool-call
 * traffic from a running background agent would otherwise churn the
 * Footer pill and the AppContainer every few hundred ms. The detail
 * dialog subscribes to the activity callback directly when it needs
 * live Progress updates.
 *
 * 日本語
 * useBackgroundTaskView — 3 つのバックグラウンドタスクのレジストリ（バックグラウンドのサブエージェント、
 * 管理対象のシェル、イベントモニター）と、dream（記憶の統合）タスク用の `MemoryManager` を購読し、
 * それらを順序付きの `DialogEntry` の単一スナップショットにまとめる。各レジストリは登録時にも
 * `statusChange` を発火するので、レジストリごとに 1 つ購読すれば、新規エントリと状態遷移中のエントリの
 * 両方についてスナップショットを最新に保てる。`MemoryManager.subscribe({ taskType: 'dream' })` の
 * フィルターにより、dream タスクの遷移は同じ更新経路へ流れ、ダイアログに表示する場所の無い
 * ユーザー問い合わせごとの extract（記憶抽出）通知はスキップされる。
 *
 * 実行中の作業だけを気にする表示箇所（フッターのピル表示、コンポーザーの下矢印キーでの遷移先）は、
 * 自分でアクティブな状態に絞り込む。
 *
 * 進捗（activity）の更新（appendActivity）は意図的に無視する。そうしないと、実行中の
 * バックグラウンドエージェントのツール呼び出しのたびに、フッターのピルと AppContainer が数百ミリ秒ごとに
 * 再描画されてしまう。詳細ダイアログは、リアルタイムの進捗が必要なときに activity のコールバックを直接購読する。
 *
 * 【補足】このファイルの役割: バックグラウンドタスク一覧ダイアログ・フッターのピル等が描画する
 * 「全バックグラウンドタスクの統合ビュー」を作るフック。呼び出し元:
 * packages/cli/src/ui/contexts/BackgroundTaskViewContext.tsx（Context 経由で各 UI へ配布）。
 * ワークフロー実行（WorkflowRunRegistry）のタスクも同じ一覧に含まれる。
 */

import { useState, useEffect } from 'react';
import {
  type AgentTask,
  type Config,
  type MemoryTaskRecord,
  type MonitorTask,
  type ShellTask,
  type TaskState,
  type WorkflowTask,
} from '@qwen-code/qwen-code-core';
import { reorderChildrenUnderParents } from '../components/background-view/agent-forest.js';

// Cap on retained terminal dream entries surfaced via the dialog.
// `MemoryManager.tasks` has no eviction; without this cap the list
// grows unboundedly with completed dreams over the project's lifetime.
// 3 is small enough to stay glanceable yet keeps the most recent
// outcomes visible across rapid succession (e.g. the user opening the
// dialog right after two dreams completed).
//
// 日本語
// ダイアログに表示する、終了済み dream エントリの保持上限。
// `MemoryManager.tasks` には追い出し（eviction）が無く、この上限が無いとプロジェクトの存続期間中に
// 完了した dream で一覧が際限なく増える。3 は一目で見渡せる程度に小さく、かつ短時間に続けて完了した
// 直近の結果も見えるだけの数（例: 2 つの dream が完了した直後にユーザーがダイアログを開く場合）。
const MAX_RETAINED_TERMINAL_DREAMS = 3;

/**
 * @deprecated Use {@link AgentTask} from `@qwen-code/qwen-code-core`
 * directly. Kept as a one-release alias while UI consumers migrate.
 *
 * 日本語
 * 非推奨。`@qwen-code/qwen-code-core` の {@link AgentTask} を直接使うこと。
 * UI 側の利用箇所が移行する間、1 リリース分だけ残している別名。
 */
export type AgentDialogEntry = AgentTask;

/**
 * Dream-task adapter. MemoryManager owns its own task records
 * (MemoryTaskRecord) and intentionally lives outside the registry trio;
 * this view-model wraps the subset of fields the dialog needs and
 * narrows status to the four values that ever appear in the dialog
 * (skipped/pending records are filtered out at the source).
 *
 * 日本語
 * dream タスク用のアダプター。MemoryManager は独自のタスクレコード（MemoryTaskRecord）を持ち、
 * 意図的に 3 つのレジストリの外にある。このビューモデルはダイアログに必要なフィールドだけを包み、
 * status をダイアログに実際に現れる 4 つの値に絞り込む（skipped/pending のレコードは取得元で除外される）。
 *
 * 【補足】「dream」は、過去のセッションを振り返ってメモリ（記憶）トピックファイルへ統合する
 * バックグラウンドのエージェント処理。
 */
export type DreamDialogEntry = {
  kind: 'dream';
  /** MemoryTaskRecord.id — used as React key + lookup. （MemoryTaskRecord.id — React の key と検索に使う） */
  dreamId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startTime: number;
  /**
   * Wall-clock instant the record's `status` last changed. For
   * `completed` / `failed` this is when the dream actually finished;
   * for `cancelled` this is the moment `cancelTask` ran (NOT when
   * the fork agent finishes unwinding — that can lag by seconds for
   * agents mid-tool-call). The dialog renders elapsed from this
   * value, so a freshly-cancelled record snaps to "Stopped · Ns"
   * even while the underlying fork is still releasing the lock.
   *
   * 日本語
   * レコードの `status` が最後に変わった実時刻。`completed` / `failed` では dream が実際に終わった時刻。
   * `cancelled` では `cancelTask` が実行された時刻（fork したエージェントが後始末を終えた時刻ではない —
   * ツール呼び出し中のエージェントでは数秒遅れることがある）。ダイアログはこの値から経過時間を描くので、
   * キャンセル直後のレコードは、下で fork がまだロックを解放している最中でも「Stopped · N 秒」にすぐ切り替わる。
   */
  endTime?: number;
  progressText?: string;
  error?: string;
  /** Number of sessions the dream is reviewing — populated on schedule. （dream が振り返っているセッション数 — スケジュール時に設定される） */
  sessionCount?: number;
  /** Memory topic files written — populated on completion. （書き込まれたメモリのトピックファイル — 完了時に設定される） */
  touchedTopics?: readonly string[];
  /**
   * Best-effort warnings populated by `runDream` when post-fork
   * housekeeping fails (gating-metadata write or consolidation-lock
   * release). The dream itself completed successfully — these are
   * informational so the user can explain why subsequent dreams may
   * be silently skipped as `'locked'` or why the scheduler gate
   * isn't seeing the most recent dream's timestamp.
   *
   * 日本語
   * fork 後の後処理（ゲート判定用メタデータの書き込み、または統合ロックの解放）が失敗したときに
   * `runDream` が設定するベストエフォートの警告。dream 自体は正常に完了している — これらは情報提供用で、
   * 以降の dream が `'locked'` として黙ってスキップされ得る理由や、スケジューラーの判定が最新の dream の
   * タイムスタンプを見ていない理由をユーザーが説明できるようにする。
   */
  lockReleaseError?: string;
  metadataWriteError?: string;
};

/**
 * A unified view-model entry the dialog/pill/context render against.
 * Discriminated by `kind`; per-kind fields are inlined verbatim so
 * renderer code can stay mechanical (`entry.kind === 'agent'` /
 * `'shell'` / `'monitor'` / `'dream'` guard, then access fields directly).
 *
 * The `agent`/`shell`/`monitor` arms are the core `TaskState` union
 * member — `kind` lives on the core entry, so the merge step here no
 * longer tags it. `dream` remains adapted from `MemoryManager` and is
 * unioned in here while the dream task placement is decided in PR 2.
 *
 * 日本語
 * ダイアログ／ピル／コンテキストが描画に使う、統一されたビューモデルのエントリ。
 * `kind` で判別し、種類ごとのフィールドはそのまま展開しているので、描画コードは機械的に書ける
 * （`entry.kind === 'agent'` / `'shell'` / `'monitor'` / `'dream'` で絞り込んでから、フィールドに直接アクセスする）。
 *
 * `agent`/`shell`/`monitor` の各分岐は core の `TaskState` ユニオンのメンバー — `kind` は core 側の
 * エントリが持っているので、ここでの統合処理ではもう付与しない。`dream` は引き続き `MemoryManager` から
 * 変換したもので、dream タスクの置き場所が PR 2 で決まるまでの間、ここでユニオンに加えている。
 * 【補足】実際の TaskState には `workflow` も含まれる（entryId() の switch を参照）。
 */
export type DialogEntry = TaskState | DreamDialogEntry;

export interface UseBackgroundTaskViewResult {
  entries: readonly DialogEntry[];
}

/**
 * Two-bucket roster ordering so "new OR running tasks should appear at the
 * top" (the literal phrasing of the issue this view-model serves). A pure
 * startTime DESC sort surfaces the newest LAUNCH but lets an older
 * long-running / paused entry fall below a batch of newer terminal entries
 * — the user opens the dialog wanting to check the running work, and finds
 * it buried under noise.
 *
 *   bucket 1 — active (running + pausing + paused), sorted by startTime DESC so the
 *              most recent launch sits at the very top.
 *   bucket 2 — terminal (completed / failed / cancelled), sorted by
 *              endTime DESC so the most recently FINISHED entry is the
 *              first terminal row (matches "what changed while I wasn't
 *              looking" intuition; startTime would put a long-running task
 *              that just settled below an old quick task that finished
 *              hours ago).
 *
 * Shared by the dialog snapshot and the detail view's Sub-agents roster so
 * a capped child list can't hide a running child behind older completed
 * siblings.
 *
 * 日本語
 * 「新しい、または実行中のタスクは上に表示すべき」（このビューモデルが対応した issue の文言そのまま）を
 * 実現する、2 つのグループ（bucket）による並び順。単純な startTime の降順ソートでは、最も新しく起動したものは
 * 上に来るが、古くから実行中／一時停止中のエントリが、新しい終了済みエントリの集まりの下に沈んでしまう —
 * ユーザーは実行中の作業を確認したくてダイアログを開くのに、それがノイズに埋もれてしまう。
 *
 *   グループ 1 — アクティブ（running + pausing + paused）。startTime の降順で、最も新しく起動したものが一番上。
 *   グループ 2 — 終了済み（completed / failed / cancelled）。endTime の降順で、最も最近「終わった」
 *                エントリが終了済みの先頭行になる（「見ていない間に何が変わったか」という直感に合う。
 *                startTime だと、長時間実行されて今終わったタスクが、何時間も前に終わった短いタスクより
 *                下に来てしまう）。
 *
 * ダイアログのスナップショットと、詳細ビューのサブエージェント一覧の両方で共有し、件数上限のある
 * 子の一覧で、実行中の子が古い完了済みの兄弟の後ろに隠れないようにする。
 * 【補足】Array.prototype.sort の比較関数として使う（負なら a が先、正なら b が先）。
 */
export function compareActiveThenTerminal(
  a: { status: string; startTime: number; endTime?: number },
  b: { status: string; startTime: number; endTime?: number },
): number {
  const aActive =
    a.status === 'running' || a.status === 'pausing' || a.status === 'paused';
  const bActive =
    b.status === 'running' || b.status === 'pausing' || b.status === 'paused';
  if (aActive !== bActive) return aActive ? -1 : 1;
  if (aActive) return b.startTime - a.startTime;
  // Terminal bucket: fall back to startTime when an entry has no endTime
  // (defensive — the registries stamp endTime on every running → terminal
  // transition, so this only matters for synthetic / partially-restored
  // entries).
  // 終了済みグループ: endTime が無いエントリは startTime で代用する（防御的な処理 — レジストリは
  // running → 終了状態への遷移のたびに endTime を記録するので、これが効くのは合成された／部分的に
  // 復元されたエントリだけ）。
  return (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime);
}

/** Stable id of an entry regardless of kind — used as React key + lookup. （種類にかかわらずエントリの安定した id — React の key と検索に使う） */
// 【補足】default 分岐の `const _exhaustive: never = entry` は網羅性チェック。新しい kind が追加されて
// case が足りないと、ここでコンパイルエラーになる（Java の switch 式の網羅性チェックに相当）。
export function entryId(entry: DialogEntry): string {
  switch (entry.kind) {
    case 'agent':
      return entry.agentId;
    case 'shell':
      return entry.shellId;
    case 'monitor':
      return entry.monitorId;
    case 'workflow':
      return entry.runId;
    case 'dream':
      return entry.dreamId;
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `entryId: unknown DialogEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

export function useBackgroundTaskView(
  config: Config | null,
): UseBackgroundTaskViewResult {
  const [entries, setEntries] = useState<DialogEntry[]>([]);

  // 【補足】各レジストリのコールバックに refresh を登録し、変化のたびに全エントリを作り直して setEntries する。
  // レジストリのコールバックは「1 つだけ保持する setter 方式」なので、クリーンアップで undefined を渡して外す。
  useEffect(() => {
    if (!config) return;
    const agentRegistry = config.getBackgroundTaskRegistry();
    const shellRegistry = config.getBackgroundShellRegistry();
    const monitorRegistry = config.getMonitorRegistry();
    const workflowRegistry = config.getWorkflowRunRegistry();
    const memoryManager = config.getMemoryManager();
    const projectRoot = config.getProjectRoot();
    // Dream snapshot signature, kept as a defense-in-depth dedup for
    // the dream-filtered memory listener below. The taskType filter
    // already skips the listener entirely on extract notifies; this
    // signature additionally absorbs the rare case where dream
    // metadata is updated without an observable dialog change.
    //
    // 日本語
    // dream のスナップショットの署名。下の dream 用メモリリスナーの重複抑止を多重防御として残している。
    // taskType フィルターにより extract の通知ではリスナー自体が呼ばれないが、この署名はさらに、
    // ダイアログ上の変化を伴わずに dream のメタデータだけが更新されるまれなケースも吸収する。
    let lastDreamSig = '';

    // Declared before `refresh` so the function ordering can't trip
    // the temporal-dead-zone if a future refactor adds a synchronous
    // call to refresh between the two `const` bindings.
    // `refresh` より前に宣言しておく。将来のリファクタリングで 2 つの `const` 束縛の間に refresh の
    // 同期呼び出しが追加されても、TDZ（temporal dead zone: 宣言前の const を参照するとエラーになる区間）に
    // 引っかからないようにするため。
    const computeDreamSig = (dreams: readonly MemoryTaskRecord[]): string =>
      dreams.map((t) => `${t.id}:${t.status}:${t.updatedAt}`).join('|');
    const listVisibleDreams = (): MemoryTaskRecord[] =>
      memoryManager
        .listTasksByType('dream')
        .filter(
          (task) =>
            task.projectRoot === projectRoot ||
            task.metadata?.['scope'] === 'user',
        );

    // refresh accepts a pre-fetched dream snapshot so the memory
    // listener can reuse the same array it computed for its dedup
    // check — avoids a second listTasksByType call AND eliminates the
    // race window where the listener's gate sig and the entries it
    // builds would otherwise come from two separate snapshots.
    // refresh は事前に取得した dream のスナップショットを受け取れるので、メモリリスナーは重複判定で計算した
    // 配列をそのまま再利用できる — listTasksByType の 2 回目の呼び出しを避けると同時に、リスナーの判定用署名と
    // 組み立てるエントリが別々のスナップショットから来てしまう競合の窓をなくす。
    const refresh = (dreamSnapshot?: readonly MemoryTaskRecord[]) => {
      const agentEntries: AgentTask[] = [...agentRegistry.getAll()];
      const shellEntries: ShellTask[] = [...shellRegistry.getAll()];
      const monitorEntries: MonitorTask[] = [...monitorRegistry.getAll()];
      const workflowEntries: WorkflowTask[] = [...workflowRegistry.list()];
      // Dream entries: only surface tasks that actually fired.
      // `pending` is a sub-second transition state and `skipped`
      // records arise from the rare race where the schedule-time
      // lock check passed but `acquireDreamLock` then hit EEXIST in
      // runDream — these never reflect user-visible work, so filter
      // them out. (Most gate misses don't create a record at all;
      // scheduleDream returns `{status: 'skipped'}` early without
      // touching the task map.) Extract tasks also intentionally
      // stay out of this view — they fire on every UserQuery and
      // their completion is already covered by the `memory_saved`
      // toast in useLlmStream.
      //
      // Cap retained terminal entries — MemoryManager.tasks Map has no
      // eviction path, so completed/failed dreams accumulate forever
      // (every fired dream over the project's lifetime). Without this
      // cap the dialog would grow unbounded; with it the user sees all
      // running dreams plus the most recent few terminal results
      // (mirrors MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS).
      //
      // 日本語
      // dream のエントリ: 実際に発火したタスクだけを表示する。`pending` は 1 秒未満の遷移状態で、
      // `skipped` のレコードは、スケジュール時のロック確認は通ったが runDream で `acquireDreamLock` が
      // EEXIST になったまれな競合から生じる — どちらもユーザーに見える作業を表さないので除外する。
      // （判定に外れたほとんどの場合はレコード自体が作られない。scheduleDream はタスクマップに触れずに
      // 早期に `{status: 'skipped'}` を返す。）extract タスクも意図的にこのビューから外している —
      // ユーザー問い合わせのたびに発火し、その完了は useLlmStream の `memory_saved` トーストで既に伝えている。
      //
      // 終了済みエントリの保持数に上限を設ける — MemoryManager.tasks の Map には追い出しの経路が無いので、
      // 完了／失敗した dream が永遠に溜まる（プロジェクトの存続期間中に発火したすべての dream）。この上限が
      // 無いとダイアログは際限なく大きくなる。上限があれば、ユーザーには実行中のすべての dream と、直近数件の
      // 終了結果が見える（MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS と同じ考え方）。
      const allDreams = dreamSnapshot ?? listVisibleDreams();
      const runningDreams = allDreams.filter((t) => t.status === 'running');
      const terminalDreams = allDreams
        .filter(
          (t) =>
            t.status === 'completed' ||
            t.status === 'failed' ||
            t.status === 'cancelled',
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, MAX_RETAINED_TERMINAL_DREAMS);
      const dreamEntries: DialogEntry[] = [
        ...runningDreams,
        ...terminalDreams,
      ].map((t) => {
        // 【補足】metadata は型の保証が無い自由形式（Record）なので、typeof / Array.isArray で実行時に
        // 型を確かめてから取り出す（不正な値は undefined にする）。
        const sessionCount = t.metadata?.['sessionCount'];
        const touchedTopics = t.metadata?.['touchedTopics'];
        const lockReleaseError = t.metadata?.['lockReleaseError'];
        const metadataWriteError = t.metadata?.['metadataWriteError'];
        return {
          kind: 'dream' as const,
          dreamId: t.id,
          status: t.status as 'running' | 'completed' | 'failed' | 'cancelled',
          startTime: Date.parse(t.createdAt),
          endTime: t.status === 'running' ? undefined : Date.parse(t.updatedAt),
          progressText: t.progressText,
          error: t.error,
          sessionCount:
            typeof sessionCount === 'number' ? sessionCount : undefined,
          touchedTopics: Array.isArray(touchedTopics)
            ? (touchedTopics.filter((s) => typeof s === 'string') as string[])
            : undefined,
          lockReleaseError:
            typeof lockReleaseError === 'string' ? lockReleaseError : undefined,
          metadataWriteError:
            typeof metadataWriteError === 'string'
              ? metadataWriteError
              : undefined,
        };
      });
      // Two-bucket merge — see compareActiveThenTerminal for the full
      // rationale. Entries falling out the bottom of the terminal bucket
      // are eventually pruned by each registry's terminal-entry cap (see
      // `MAX_RETAINED_TERMINAL_AGENTS` / `MAX_RETAINED_TERMINAL_SHELLS`
      // / `MAX_RETAINED_TERMINAL_MONITORS`).
      // 2 グループでの統合 — 詳しい理由は compareActiveThenTerminal を参照。終了済みグループの下からあふれた
      // エントリは、最終的に各レジストリの終了済みエントリ上限によって削除される
      // （`MAX_RETAINED_TERMINAL_AGENTS` / `MAX_RETAINED_TERMINAL_SHELLS` / `MAX_RETAINED_TERMINAL_MONITORS` を参照）。
      const merged = [
        ...agentEntries,
        ...shellEntries,
        ...monitorEntries,
        ...workflowEntries,
        ...dreamEntries,
      ].sort(compareActiveThenTerminal);
      // Cache the dream signature derived from the freshly-built
      // entries — the memory listener uses this to skip redundant
      // setEntries calls when an extract notify fires (extract has no
      // dialog surface, so the merged result is identical). Computed
      // from the same `allDreams` snapshot used to build dreamEntries
      // so the gate value can never desync from what's on screen.
      // 作り直したエントリから得た dream の署名をキャッシュする — メモリリスナーはこれを使い、extract の通知が
      // 来たときの冗長な setEntries 呼び出しを省く（extract はダイアログに表示されないので統合結果は同一）。
      // dreamEntries を作ったのと同じ `allDreams` スナップショットから計算するので、判定値が画面の内容と
      // ずれることはない。
      lastDreamSig = computeDreamSig(allDreams);
      // Nested sub-agents: group each agent under its parent (depth-first)
      // while non-agent entries and root agents keep the bucket positions
      // assigned above. A tree can legitimately span the two buckets (a
      // running parent with a just-completed child), so grouping must be a
      // post-pass on the sorted list rather than part of the comparator.
      // 入れ子のサブエージェント: 各エージェントを親の下に（深さ優先で）まとめつつ、エージェント以外の
      // エントリとルートのエージェントは上で決まったグループ内の位置を保つ。1 つのツリーが 2 つのグループに
      // またがるのは正当なこと（実行中の親と、完了したばかりの子）なので、まとめる処理は比較関数の一部ではなく、
      // ソート済みリストに対する後処理でなければならない。
      setEntries(reorderChildrenUnderParents(merged));
    };

    // Wrap registry callbacks in a thunk so React's setStatusChange
    // signature (no-arg) doesn't accidentally pass an entry into
    // refresh's `dreamSnapshot` parameter.
    // レジストリのコールバックはサンク（引数なしのラッパー関数）で包む。コールバックが誤ってエントリを
    // refresh の `dreamSnapshot` 引数に渡してしまわないようにするため。
    const refreshFromRegistry = () => refresh();

    refresh();

    agentRegistry.setStatusChangeCallback(refreshFromRegistry);
    shellRegistry.setStatusChangeCallback(refreshFromRegistry);
    monitorRegistry.setStatusChangeCallback(refreshFromRegistry);
    workflowRegistry.setStatusChangeCallback(refreshFromRegistry);

    // Permission bubbling: a background agent parking (or resolving) a tool
    // call for approval mutates `pendingApprovals` without a status change,
    // so subscribe here too. This keeps the footer pill's "needs approval"
    // hint and the dialog roster fresh. Unlike activity updates (ignored on
    // purpose to avoid per-tool-call churn), approval changes are rare and
    // user-actionable, so refreshing the snapshot on them is worthwhile.
    //
    // 日本語
    // 権限要求の伝播: バックグラウンドのエージェントがツール呼び出しを承認待ちで保留（または解決）すると、
    // 状態変化を伴わずに `pendingApprovals` が変わるので、ここでも購読する。これでフッターのピルの
    // 「承認が必要」表示とダイアログの一覧が最新に保たれる。進捗の更新（ツール呼び出しごとの頻繁な更新を
    // 避けるため意図的に無視）と違い、承認の変化はまれでユーザーが対応すべきものなので、それに応じて
    // スナップショットを更新する価値がある。
    agentRegistry.setApprovalChangeCallback(refreshFromRegistry);
    workflowRegistry.setApprovalChangeCallback(refreshFromRegistry);

    // The change callback above only repaints the "needs approval" badge; it
    // cannot answer a request, and the registry now fails closed without a
    // real responder. Register the TUI's snapshot refresh as the host
    // channel: it makes the parked approval part of `entries`, which the
    // background-tasks dialog renders and settles through
    // `resolvePendingApproval`.
    //
    // 日本語
    // 上の変更コールバックは「承認が必要」バッジを再描画するだけで、要求に答えることはできない。また
    // レジストリは本物の応答者がいないと安全側に失敗する（fail closed＝拒否扱い）ようになった。そこで TUI の
    // スナップショット更新をホスト側の窓口として登録する: これにより保留中の承認が `entries` に含まれ、
    // バックグラウンドタスクのダイアログがそれを描画し、`resolvePendingApproval` を通じて決着させる。
    workflowRegistry.setApprovalRequestCallback(refreshFromRegistry);

    // Memory listener fires only on dream-task transitions —
    // `subscribe({ taskType: 'dream' })` skips the per-extract notify
    // entirely so we don't pay the per-UserQuery O(n) signature cost
    // for transitions we have no surface for. The dream-content
    // signature dedup remains as a second-line guard against the rare
    // case where dream metadata is updated without observable changes
    // to the dialog (e.g. a future progressText-only patch on the
    // same status). The fetched snapshot is forwarded to refresh so
    // both the gate and the rendered dreamEntries come from one read.
    //
    // 日本語
    // メモリリスナーは dream タスクの遷移でのみ発火する — `subscribe({ taskType: 'dream' })` は extract ごとの
    // 通知を完全にスキップするので、表示先の無い遷移のためにユーザー問い合わせごとの O(n) の署名計算コストを
    // 払わずに済む。dream 内容の署名による重複抑止は、ダイアログに見える変化なしに dream のメタデータが
    // 更新されるまれなケース（例: 同じ status のまま progressText だけを更新する将来のパッチ）に対する
    // 第 2 の防御として残している。取得したスナップショットは refresh に渡すので、判定と描画される
    // dreamEntries の両方が 1 回の読み取りから得られる。
    const memoryListener = () => {
      const dreams = listVisibleDreams();
      const sig = computeDreamSig(dreams);
      if (sig === lastDreamSig) return;
      refresh(dreams);
    };
    const unsubscribeMemory = memoryManager.subscribe(memoryListener, {
      taskType: 'dream',
    });

    return () => {
      agentRegistry.setStatusChangeCallback(undefined);
      shellRegistry.setStatusChangeCallback(undefined);
      monitorRegistry.setStatusChangeCallback(undefined);
      workflowRegistry.setStatusChangeCallback(undefined);
      agentRegistry.setApprovalChangeCallback(undefined);
      workflowRegistry.setApprovalChangeCallback(undefined);
      workflowRegistry.setApprovalRequestCallback(undefined);
      unsubscribeMemory();
    };
  }, [config]);

  return { entries };
}
