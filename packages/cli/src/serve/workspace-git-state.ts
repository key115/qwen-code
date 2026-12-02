/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンがワークスペース（作業ディレクトリ）ごとに
// Git の状態（ブランチ名・ステージ数・ahead/behind など）をキャッシュし、変化があれば
// SSE（Server-Sent Events）でクライアントへ `git_branch_changed` / `git_status_changed` を配信する。
// - インスタンスは packages/cli/src/serve/server.ts で 1 つだけ生成され（new WorkspaceGitState()）、
//   ワークスペース削除時に disposeWorkspace()、サーバー停止時に dispose() が呼ばれる。
// - HTTP ルート packages/cli/src/serve/routes/workspace-git.ts が getStatus() を呼ぶ。
// - 実際の Git 呼び出し（git status の実行、ブランチ監視）は @qwen-code/qwen-code-core 側の
//   getGitWorkingTreeStatus / resolveBranchName / watchRepoBranch が担う。
// 設計の要点: 通常は「最後に分かっている状態」を即返し、裏で（間引き付きで）再計算する
// stale-while-revalidate 方式。重い `git status` サブプロセスが連打されないようにしている。

import {
  getGitWorkingTreeStatus,
  resolveBranchName,
  watchRepoBranch,
  type GitOperation,
  type GitWorkingTreeStatus,
} from '@qwen-code/qwen-code-core';
import type { WorkspaceEventPublisher } from './acp-session-bridge.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';

// 【補足】HTTP レスポンスおよび `git_status_changed` イベントの data として外部に出る形（ワイヤ形式）。
// `v: 2` はリテラル型（値が必ず 2 の型）で、ペイロードのバージョンを示す。
// `?:` 付きフィールドは省略可能（Java の null 許容とは異なり「プロパティ自体が無い」ことを許す）。
export interface WorkspaceGitStatus {
  v: 2;
  workspaceCwd: string;
  branch: string | null;
  /** v2 enriched fields — absent when not a repo or git is unavailable. （v2 で追加された詳細フィールド。Git リポジトリでない場合や git が使えない場合は存在しない） */
  detached?: boolean;
  /** false for an unborn HEAD (no commits yet): no worktree base exists. （HEAD が未生成＝まだコミットが無い場合は false。worktree の基点が存在しない） */
  hasHead?: boolean;
  staged?: number;
  unstaged?: number;
  untracked?: number;
  conflicted?: number;
  hasUpstream?: boolean;
  ahead?: number;
  behind?: number;
  stashCount?: number;
  /** In-progress operation (merge/rebase/cherry-pick/revert/bisect). （進行中の操作：merge / rebase / cherry-pick / revert / bisect） */
  operation?: GitOperation;
  /** Epoch ms when the enriched fields were computed. （詳細フィールドを計算した時刻。エポックミリ秒） */
  computedAt?: number;
}

// 【補足】ワークスペース 1 つ分の内部キャッシュエントリ（外部には出ない）。
// branch はファイル監視（watchRepoBranch）で常に最新化され、status は git status の結果をキャッシュする。
interface WorkspaceGitEntry {
  branch: string | undefined;
  dispose: () => void;
  /** Last computed working-tree summary; served as last-known on fast paths. （最後に計算した作業ツリーの要約。高速パスでは「最後に分かっている値」として返す） */
  status?: GitWorkingTreeStatus;
  statusComputedAt?: number;
  /** In-flight working-tree computation, shared by all callers. （実行中の作業ツリー計算。全呼び出し元で共有する） */
  statusPromise?: Promise<void>;
  /** Last time a computation was kicked, for background-refresh throttling. （最後に計算を起動した時刻。バックグラウンド再計算の間引きに使う） */
  refreshStartedAt?: number;
  /** Set on dispose: a late-finishing refresh must not publish. （dispose 時に立てる。遅れて終わった再計算がイベントを配信しないようにするため） */
  disposed?: boolean;
}

/**
 * Minimum interval between background working-tree refreshes. `wait: true`
 * callers bypass it — only reactive kicks (one per fast `getStatus`) are
 * throttled, so a focus/poll burst can't queue a train of `git status`
 * subprocesses.
 *
 * 日本語
 * バックグラウンドで作業ツリーを再計算する最小間隔。`wait: true` の呼び出しはこの制限を受けない。
 * 間引かれるのは高速パスの `getStatus` 1 回ごとに発生する反応的な起動だけで、
 * フォーカス切り替えやポーリングが集中しても `git status` サブプロセスが連なって積まれないようにする。
 */
const BACKGROUND_REFRESH_THROTTLE_MS = 2_000;

function sameWorkingTreeStatus(
  a: GitWorkingTreeStatus,
  b: GitWorkingTreeStatus,
): boolean {
  // Exhaustiveness guard: if a field is added to GitWorkingTreeStatus,
  // this line will fail to compile until the field is added below.
  //
  // 日本語
  // 網羅性チェック: GitWorkingTreeStatus にフィールドが追加されると、下にそのフィールドを
  // 追加するまでこの行がコンパイルエラーになる。
  // 【補足】`Record<keyof T, true>` は「T の全キーを必須キーに持つオブジェクト型」。
  // 比較漏れ（新フィールドを比較し忘れてイベントが出ない不具合）を型で防ぐ仕掛け。
  // `void _exhaustive;` は未使用変数エラー（noUnusedLocals）を避けるためだけの式。
  const _exhaustive: Record<keyof GitWorkingTreeStatus, true> = {
    branch: true,
    detached: true,
    hasHead: true,
    hasUpstream: true,
    ahead: true,
    behind: true,
    staged: true,
    unstaged: true,
    untracked: true,
    conflicted: true,
    stashCount: true,
    operation: true,
  };
  void _exhaustive;
  // branch is compared even though materialize() overlays the watcher branch:
  // a status.branch delta is the first signal of a checkout the watcher has
  // not yet seen — publishing is intentionally conservative.
  // hasHead compares with ?? true: the field is optional on the wire and a
  // one-sided absence must not read as a change (the first-commit transition
  // false → true is exactly the delta the worktree default waits for).
  //
  // 日本語
  // materialize() はウォッチャー側のブランチで上書きするが、それでも branch を比較する:
  // status.branch の差分は、ウォッチャーがまだ検知していないチェックアウトの最初の兆候になり得るため。
  // イベント配信は意図的に保守的（迷ったら配信する）にしている。
  // hasHead は `?? true` で比較する: ワイヤ上では省略可能なフィールドなので、片方だけ欠けていることを
  // 変化と見なしてはならない（初回コミットによる false → true の遷移こそ、worktree の既定動作が待っている差分）。
  return (
    a.branch === b.branch &&
    a.detached === b.detached &&
    (a.hasHead ?? true) === (b.hasHead ?? true) &&
    a.hasUpstream === b.hasUpstream &&
    a.ahead === b.ahead &&
    a.behind === b.behind &&
    a.staged === b.staged &&
    a.unstaged === b.unstaged &&
    a.untracked === b.untracked &&
    a.conflicted === b.conflicted &&
    a.stashCount === b.stashCount &&
    a.operation === b.operation
  );
}

// 【補足】ワークスペースごとの Git 状態キャッシュ本体。
// entries は「ワークスペースパス → エントリ生成中/生成済みの Promise」の Map。
// Promise 自体を保持するので、同じワークスペースへの同時アクセスでもエントリ生成（ブランチ監視の開始）は 1 回だけになる。
export class WorkspaceGitState {
  private readonly entries = new Map<string, Promise<WorkspaceGitEntry>>();

  /**
   * Default (fast) path: return the last-known status immediately — branch-only
   * when the working-tree summary has never been computed — and kick a
   * throttled background refresh that publishes `git_status_changed` when it
   * finds a delta. `wait: true` awaits a fresh computation and returns the
   * full status (in-flight refreshes are shared), matching the pre-cache
   * blocking semantics.
   *
   * 日本語
   * 既定（高速）パス: 最後に分かっている状態を即座に返す（作業ツリーの要約が一度も計算されていなければ
   * ブランチのみ）。同時に間引き付きのバックグラウンド再計算を起動し、差分があれば `git_status_changed` を配信する。
   * `wait: true` の場合は新しい計算を待ってから完全な状態を返す（実行中の再計算は共有する）。
   * これはキャッシュ導入前のブロッキング動作と同じ意味になる。
   * 【補足】routes/workspace-git.ts の GET ルートから呼ばれ、`?wait=1` のとき wait: true になる。
   * bridge は SSE でワークスペースイベントを配信するための発行者（acp-session-bridge.ts の WorkspaceEventPublisher）。
   */
  async getStatus(
    workspaceCwd: string,
    bridge: WorkspaceEventPublisher,
    opts?: { wait?: boolean },
  ): Promise<WorkspaceGitStatus> {
    const entry = await this.getOrCreateEntry(workspaceCwd, bridge);
    // 【補足】`void promise` は「待たずに投げっぱなしにする（fire-and-forget）」ことを明示する書き方。
    // 【推測】結果を意図的に待たないことを読み手に示す慣習（このリポジトリの eslint.config.js では
    // no-floating-promises は有効化されていない）。
    if (opts?.wait) {
      await this.startRefresh(workspaceCwd, entry, bridge, true);
    } else {
      void this.startRefresh(workspaceCwd, entry, bridge, false);
    }
    return this.materialize(workspaceCwd, entry);
  }

  // 【補足】サーバー停止時に全ワークスペースのブランチ監視を止める（server.ts で stopWorkspaceGitState として登録）。
  // エントリがまだ生成中の場合もあるため、Promise の完了を待ってから disposed を立てて監視を解除する。
  dispose(): void {
    for (const pending of this.entries.values()) {
      void pending
        .then((entry) => {
          entry.disposed = true;
          entry.dispose();
        })
        .catch(() => {});
    }
    this.entries.clear();
  }

  // 【補足】特定ワークスペースのキャッシュと監視だけを破棄する。server.ts で
  // app.locals.stopWorkspaceGitStateForWorkspace として登録され、run-qwen-serve.ts のランタイム停止（drain）処理
  // （daemon_shutdown 以外の理由のとき）から呼ばれる。
  disposeWorkspace(workspaceCwd: string): void {
    const pending = this.entries.get(workspaceCwd);
    if (!pending) return;
    this.entries.delete(workspaceCwd);
    void pending
      .then((entry) => {
        entry.disposed = true;
        entry.dispose();
      })
      .catch(() => {});
  }

  private materialize(
    workspaceCwd: string,
    entry: WorkspaceGitEntry,
  ): WorkspaceGitStatus {
    const status = entry.status;
    // The watcher keeps `entry.branch` live between refreshes; prefer it over
    // the (possibly stale) summary branch. A missing summary yields the
    // branch-only shape with no `computedAt`, which clients distinguish from
    // "computed and clean".
    //
    // Decision (6882263037): the cold-cache shape deliberately omits
    // `hasHead` (and every other computed field) rather than guessing a
    // value before the first status refresh lands. Absent `hasHead` means
    // "not yet computed" — a transient unknown, not a definitive answer.
    // The worktree default (design D1) intentionally reads this optimistically:
    // `App.gitModeEligible` arms on `hasHead !== false` and `gitModeIntent`
    // treats `hasHead === undefined` as transient, so an omitted field keeps
    // an armed intent alive; only a definitive `hasHead: false` (an unborn
    // HEAD with no worktree base) clears it. That is the shipped contract,
    // not a misreading. A consumer that needs a definitive answer before
    // acting must wait for a payload carrying `computedAt`; the cold-cache
    // shape is not a reason to fabricate a `hasHead` value. The first payload
    // after daemon start is branch-only by design; the watcher's refresh
    // fills the computed fields shortly after.
    //
    // 日本語
    // ウォッチャーが再計算の合間も `entry.branch` を最新に保つので、（古い可能性がある）要約側のブランチより
    // こちらを優先する。要約が無い場合は `computedAt` を持たないブランチのみの形を返し、
    // クライアントはこれを「計算済みでクリーン」とは区別できる。
    //
    // 決定事項（6882263037）: キャッシュが冷えている（未計算の）形では、最初の状態更新が届く前に値を推測せず、
    // `hasHead`（および他の計算フィールドすべて）を意図的に省略する。`hasHead` が無いことは
    // 「まだ計算していない」＝一時的な不明を意味し、確定的な答えではない。
    // worktree の既定動作（設計 D1）は意図的にこれを楽観的に解釈する: `App.gitModeEligible` は
    // `hasHead !== false` で有効化し、`gitModeIntent` は `hasHead === undefined` を一時的なものとして扱うため、
    // フィールドが省略されていても有効化済みの意図は維持される。それを解除するのは確定的な `hasHead: false`
    // （worktree の基点が無い未生成の HEAD）だけ。これは出荷済みの契約であり、誤読ではない。
    // 行動前に確定的な答えが必要な利用者は `computedAt` を含むペイロードを待つこと。
    // 冷えたキャッシュの形だからといって `hasHead` の値をでっち上げる理由にはならない。
    // デーモン起動後の最初のペイロードは設計上ブランチのみであり、少し後にウォッチャーの再計算が計算フィールドを埋める。
    if (!status) {
      return { v: 2, workspaceCwd, branch: entry.branch ?? null };
    }
    return {
      v: 2,
      workspaceCwd,
      branch: entry.branch ?? status.branch ?? null,
      detached: status.detached,
      hasHead: status.hasHead,
      staged: status.staged,
      unstaged: status.unstaged,
      untracked: status.untracked,
      conflicted: status.conflicted,
      hasUpstream: status.hasUpstream,
      ahead: status.ahead,
      behind: status.behind,
      stashCount: status.stashCount,
      // 【補足】条件付きスプレッド: operation があるときだけプロパティを追加し、無いときはキー自体を出さない。
      ...(status.operation ? { operation: status.operation } : {}),
      computedAt: entry.statusComputedAt ?? Date.now(),
    };
  }

  /**
   * Start a working-tree computation unless one is already in flight (shared)
   * or a non-forced kick lands within the throttle window. Returns the
   * in-flight promise, or undefined when throttled. A failed computation keeps
   * the previous cache and stays silent; a successful one publishes
   * `git_status_changed` only when the summary actually changed.
   *
   * 日本語
   * 作業ツリーの計算を開始する。ただし既に実行中なら（それを共有して）開始せず、強制でない起動が
   * 間引き期間内に来た場合も開始しない。実行中の Promise を返し、間引かれた場合は undefined を返す。
   * 計算に失敗した場合は前回のキャッシュを保持して何も配信しない。成功した場合は、要約が実際に
   * 変化したときだけ `git_status_changed` を配信する。
   * 【補足】処理の流れ:
   *   1. 実行中の statusPromise があればそれを返す（同時実行の重複排除）。
   *   2. force でなく、前回起動から BACKGROUND_REFRESH_THROTTLE_MS 未満なら何もしない。
   *   3. 非同期即時関数（async IIFE）で git status を実行し、結果をキャッシュへ反映。
   *   4. 変化があり、かつ dispose 済みでなければ SSE へ配信。
   *   5. finally で statusPromise をクリア（自分自身がまだ登録されている場合のみ）。
   */
  private startRefresh(
    workspaceCwd: string,
    entry: WorkspaceGitEntry,
    bridge: WorkspaceEventPublisher,
    force: boolean,
  ): Promise<void> | undefined {
    if (entry.statusPromise) return entry.statusPromise;
    if (
      !force &&
      entry.refreshStartedAt !== undefined &&
      Date.now() - entry.refreshStartedAt < BACKGROUND_REFRESH_THROTTLE_MS
    ) {
      return undefined;
    }
    entry.refreshStartedAt = Date.now();
    const run = (async () => {
      const status = await getGitWorkingTreeStatus(workspaceCwd).catch(
        (err) => {
          writeStderrLineSafe(
            `qwen serve: git status failed for ${workspaceCwd}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        },
      );
      if (!status) return;
      const changed =
        !entry.status || !sameWorkingTreeStatus(entry.status, status);
      entry.status = status;
      entry.statusComputedAt = Date.now();
      if (changed && !entry.disposed) {
        try {
          bridge.publishWorkspaceEvent({
            type: 'git_status_changed',
            data: this.materialize(workspaceCwd, entry),
          });
        } catch {
          // SSE fan-out is a side effect — it must not reject the refresh
          // (an awaited wait:true call would 500 the route) or drop the cache.
          //
          // 日本語
          // SSE への一斉配信（fan-out）は副作用にすぎないので、再計算を reject させてはならない
          // （wait:true で await している呼び出しがルートを 500 エラーにしてしまう）し、キャッシュを捨ててもならない。
        }
      }
    })();
    entry.statusPromise = run;
    void run.finally(() => {
      if (entry.statusPromise === run) {
        entry.statusPromise = undefined;
      }
    });
    return run;
  }

  // 【補足】エントリを取得し、無ければ生成する。生成中の Promise を即座に Map へ登録するので、
  // 並行呼び出しは同じ Promise を共有する。生成に失敗したら Map から取り除き（次回再試行できるように）、
  // エラーは呼び出し元へ再送出する。`=== pending` の確認は、その間に別の Promise へ差し替わっていた場合に消さないため。
  private getOrCreateEntry(
    workspaceCwd: string,
    bridge: WorkspaceEventPublisher,
  ): Promise<WorkspaceGitEntry> {
    const existing = this.entries.get(workspaceCwd);
    if (existing) return existing;

    const pending = this.createEntry(workspaceCwd, bridge).catch((error) => {
      if (this.entries.get(workspaceCwd) === pending) {
        this.entries.delete(workspaceCwd);
      }
      throw error;
    });
    this.entries.set(workspaceCwd, pending);
    return pending;
  }

  // 【補足】エントリを新規作成する: 現在のブランチ名を解決し、watchRepoBranch で .git/logs/HEAD（reflog）の変化を監視する。
  // HEAD が動くとコールバックが呼ばれ、refresh() で再解決して差分があれば `git_branch_changed` を配信する。
  // watchRepoBranch が返す解除関数を entry.dispose に保存し、dispose 時に監視を止める。
  private async createEntry(
    workspaceCwd: string,
    bridge: WorkspaceEventPublisher,
  ): Promise<WorkspaceGitEntry> {
    const entry: WorkspaceGitEntry = {
      branch: await resolveBranchName(workspaceCwd),
      dispose: () => {},
    };
    const refresh = async () => {
      const branch = await resolveBranchName(workspaceCwd);
      if (branch === entry.branch) return;
      entry.branch = branch;
      if (entry.disposed) return;
      bridge.publishWorkspaceEvent({
        type: 'git_branch_changed',
        data: { workspaceCwd, branch: branch ?? null },
      });
    };
    entry.dispose = await watchRepoBranch(workspaceCwd, () => {
      void refresh().catch(() => {});
    });
    return entry;
  }
}
