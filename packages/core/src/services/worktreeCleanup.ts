/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `<projectRoot>/.qwen/worktrees/` 配下に残った、AgentTool の
// `isolation: 'worktree'` が作った使い捨て git worktree（`agent-<7桁16進>` 形式）のうち、
// 古くて作業が残っていないものを自動削除する。主な呼び出し元は
// packages/core/src/config/config.ts（CLI 起動時のバックグラウンド掃除）。
// git 操作そのものは gitWorktreeService.ts の GitWorktreeService に委譲し、
// worktree ルートの安全性検証は utils/worktree-root.ts が行う。
// 基本方針は「フェイルクローズ（fail-closed）」: 少しでも疑わしければ削除しない。
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  AGENT_WORKTREE_SLUG_PATTERN,
  GitWorktreeService,
  worktreeBranchForSlug,
  worktreeHasWork,
} from './gitWorktreeService.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
} from '../utils/worktree-root.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('WORKTREE_CLEANUP');

/**
 * Slug patterns for throwaway worktrees we are willing to auto-clean.
 *
 * Currently only the `agent-<7hex>` shape produced by
 * `AgentTool isolation:'worktree'` qualifies. User-named worktrees created
 * via `EnterWorktreeTool` are managed manually via `ExitWorktreeTool`, and
 * `validateUserWorktreeSlug` reserves the `agent-` prefix — except for the
 * exact `agent-<7hex>` shape, which is allowed through so `AgentTool`
 * isolation can share the same `createUserWorktree` path. A user can
 * therefore still pick that exact shape explicitly, and on disk such a
 * worktree is indistinguishable from an ephemeral agent one (no marker
 * records which path created it). That is why the dirty check below must
 * treat ANY content — including untracked files — as a reason to keep the
 * worktree, minus the three exemptions {@link worktreeHasWork} enumerates
 * (disposable build output, symlinks, the session marker): name-shape
 * matching alone cannot protect a user-named `agent-<7hex>` worktree from
 * being swept (issue #12735).
 *
 * Mirrors claude-code's `EPHEMERAL_WORKTREE_PATTERNS` in
 * `utils/worktree.ts`, restricted to the patterns qwen-code actually emits.
 *
 * 日本語
 * 自動削除してよい使い捨て worktree のスラッグ（名前）パターン。
 *
 * 現在該当するのは `AgentTool isolation:'worktree'` が生成する `agent-<7桁16進>` 形式だけ。
 * `EnterWorktreeTool` で作られるユーザー命名の worktree は `ExitWorktreeTool` で手動管理され、
 * `validateUserWorktreeSlug` は `agent-` 接頭辞を予約している ── ただし正確な
 * `agent-<7桁16進>` 形式だけは例外的に許可される。これは `AgentTool` の分離機能が
 * 同じ `createUserWorktree` 経路を共有できるようにするため。したがってユーザーもその形式を
 * 明示的に選べてしまい、ディスク上ではそのような worktree はエージェントの一時 worktree と
 * 区別できない（どの経路で作られたかを記録する目印が無い）。だからこそ下の「汚れ」チェックは、
 * 未追跡ファイルを含む「あらゆる」内容を worktree を残す理由として扱わねばならない
 * （{@link worktreeHasWork} が列挙する 3 つの例外 ── 使い捨てのビルド出力、シンボリックリンク、
 * セッションマーカー ── を除く）。名前の形だけの照合では、ユーザー命名の `agent-<7桁16進>`
 * worktree が掃除されるのを防げない（issue #12735）。
 *
 * claude-code の `utils/worktree.ts` にある `EPHEMERAL_WORKTREE_PATTERNS` に倣い、
 * qwen-code が実際に生成するパターンだけに絞っている。
 */
const EPHEMERAL_WORKTREE_PATTERNS: readonly RegExp[] = [
  AGENT_WORKTREE_SLUG_PATTERN,
];

/**
 * Default age threshold for stale ephemeral worktree cleanup (30 days).
 * Matches claude-code's threshold so the on-disk hygiene story is the same.
 *
 * 日本語
 * 古い一時 worktree を掃除する際の既定の経過時間しきい値（30 日）。
 * claude-code と同じしきい値にして、ディスク上の衛生管理の考え方を揃えている。
 */
export const STALE_WORKTREE_CUTOFF_MS = 30 * 24 * 60 * 60 * 1000;

function isEphemeralSlug(slug: string): boolean {
  return EPHEMERAL_WORKTREE_PATTERNS.some((re) => re.test(slug));
}

/**
 * Removes stale ephemeral worktrees under `<projectRoot>/.qwen/worktrees/`.
 *
 * Safety guarantees (fail-closed):
 * - Only touches slugs matching {@link EPHEMERAL_WORKTREE_PATTERNS}.
 * - Skips entries newer than {@link STALE_WORKTREE_CUTOFF_MS} (default 30 days).
 * - Skips entries with any uncommitted work — tracked, untracked, or
 *   git-ignored content — via the shared {@link worktreeHasWork}
 *   predicate the daemon reaper also uses (#12758); only disposable
 *   build output, symlinks (their targets live outside the checkout)
 *   and the session marker stay exempt.
 * - Skips entries with commits not reachable from the upstream remote.
 * - Any error reading git status / log → skip the entry (don't delete).
 *
 * Returns the number of worktrees actually removed.
 *
 * 日本語
 * `<projectRoot>/.qwen/worktrees/` 配下の古い一時 worktree を削除する。
 *
 * 安全保証（フェイルクローズ）:
 * - {@link EPHEMERAL_WORKTREE_PATTERNS} に一致するスラッグだけを対象にする。
 * - {@link STALE_WORKTREE_CUTOFF_MS}（既定 30 日）より新しいエントリは飛ばす。
 * - 未コミットの作業 ── 追跡済み・未追跡・git で無視された内容 ── が少しでもあるエントリは
 *   飛ばす。判定にはデーモンの回収処理（reaper）も使う共通の {@link worktreeHasWork} 述語を使う
 *   （#12758）。例外は使い捨てのビルド出力、シンボリックリンク（リンク先はチェックアウト外にある）、
 *   セッションマーカーだけ。
 * - 上流リモートから到達できないコミットがあるエントリは飛ばす。
 * - git status / log の読み取りでエラーが起きたら → そのエントリは飛ばす（削除しない）。
 *
 * 実際に削除した worktree の数を返す。
 * 【補足】options.worktreeRoot は設定 `worktree.root`（worktree の置き場所の上書き）。
 * 不正値やプロジェクト外を指す場合は何もせず 0 を返す。
 */
export async function cleanupStaleAgentWorktrees(
  projectRoot: string,
  options: { cutoffMs?: number; worktreeRoot?: string } = {},
): Promise<number> {
  const cutoffMs = options.cutoffMs ?? STALE_WORKTREE_CUTOFF_MS;
  const cutoffDate = Date.now() - cutoffMs;

  // 【補足】worktree.root 設定を解析・正規化し、さらにその場所がプロジェクト（と .git）に対して
  // 安全な位置にあるか（パストラバーサル等で外部を消さないか）を検証する。どちらも失敗なら 0。
  let parsedRoot;
  try {
    parsedRoot = parseWorktreeRoot(options.worktreeRoot);
  } catch (error) {
    debugLogger.warn(
      `Stale worktree sweep skipped due to invalid worktree.root: ${error}`,
    );
    return 0;
  }

  const service = new GitWorktreeService(projectRoot, {
    worktreeRoot: parsedRoot.normalized,
  });
  const worktreesDir = service.getUserWorktreesDir();
  try {
    await assertWorktreeRootContainment(
      projectRoot,
      worktreesDir,
      parsedRoot,
      path.join(projectRoot, '.git'),
    );
  } catch (error) {
    debugLogger.warn(
      `Stale worktree sweep skipped due to unsafe worktree.root containment: ${error}`,
    );
    return 0;
  }

  // Fast bail-out for the common case (user has never used worktrees):
  // skip the dynamic readdir entirely instead of relying on the catch
  // path's ENOENT handler, which preserves the original stack on any
  // other I/O error.
  // （よくあるケース（ユーザーが worktree を一度も使っていない）での早期脱出:
  //   catch 側の ENOENT 処理に頼らず readdir 自体を省略する。そうすることで、
  //   その他の I/O エラーでは元のスタックが保たれる。）
  try {
    await fs.access(worktreesDir);
  } catch {
    return 0;
  }

  let entries;
  try {
    entries = await fs.readdir(worktreesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    debugLogger.warn(`Failed to read ${worktreesDir}: ${error}`);
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isEphemeralSlug(entry.name)) continue;

    const worktreePath = path.join(worktreesDir, entry.name);

    let mtimeMs: number;
    try {
      const stats = await fs.stat(worktreePath);
      mtimeMs = stats.mtimeMs;
    } catch (error) {
      // Permission error / unmounted FS / EIO → skip this entry but
      // log so an operator can correlate accumulating disk usage with
      // the stat failure that prevents reaping. ENOENT is the only
      // truly silent case (the entry vanished between readdir and
      // stat) and is also benign.
      // （権限エラー／アンマウントされた FS／EIO → このエントリは飛ばすがログは残す。
      //   運用者が、ディスク使用量の増加と、回収を妨げている stat 失敗とを結び付けられるように。
      //   本当に黙ってよいのは ENOENT だけ（readdir と stat の間にエントリが消えた）で、これも無害。）
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.warn(
          `cleanupStaleAgentWorktrees: cannot stat ${worktreePath} — skipping: ${error}`,
        );
      }
      continue;
    }
    if (mtimeMs >= cutoffDate) continue;

    // Fail-closed: any sign of in-progress work or unmerged commits → keep.
    // Run both checks concurrently — neither depends on the other and each
    // spawns its own git invocation.
    // （フェイルクローズ: 作業中の形跡や未マージのコミットが少しでもあれば → 残す。
    //   2 つのチェックは互いに依存せず、それぞれ別の git を起動するので並行に実行する。）
    // 【補足】Promise.all は複数の Promise を並行に待ち、全結果を配列で返す（Java の
    // CompletableFuture.allOf に近い）。分割代入 `[dirty, unmerged]` で受け取る。
    const [dirty, unmerged] = await Promise.all([
      worktreeHasWork(worktreePath),
      service.hasUnmergedWorktreeCommits(entry.name),
    ]);
    if (dirty || unmerged) {
      // A deliberately preserved entry needs its own breadcrumb. The caller
      // logs "nothing to remove" at debug when the sweep returns 0, so
      // without this line an operator chasing growth under
      // `.qwen/worktrees/` cannot tell "the sweep never saw it" from "the
      // sweep saw it and refused" — and now that any untracked file
      // preserves an entry, refusing is a common outcome. Stays at `debug`
      // for the reason recorded at the call site in config.ts: `info` on
      // every CLI start that has any dirty worktree is log noise.
      //
      // 日本語
      // 意図的に残したエントリには専用の手がかりが必要。呼び出し側は掃除が 0 を返すと
      // debug レベルで「削除対象なし」と記録するので、この行が無いと `.qwen/worktrees/` の
      // 肥大化を追う運用者は「掃除がそれを見なかった」のか「見たうえで拒否した」のか
      // 区別できない ── しかも今は未追跡ファイル 1 つでエントリが残るので、拒否はよくある結果。
      // config.ts の呼び出し箇所に記録された理由により `debug` に留める: 汚れた worktree がある
      // CLI 起動のたびに `info` を出すのはログのノイズになる。
      debugLogger.debug(
        `cleanupStaleAgentWorktrees: keeping ${entry.name} (${
          dirty ? 'uncommitted changes' : 'unmerged commits'
        })`,
      );
      continue;
    }

    const result = await service.removeUserWorktree(entry.name, {
      deleteBranch: true,
      // Stale agent worktrees were created named, so the slug ref is
      // theirs even if the agent switched branches before exiting.
      // （古いエージェント worktree は名前付きで作られたので、エージェントが終了前に
      //   ブランチを切り替えていても、スラッグ名のブランチ ref はその worktree のものである。）
      branchOwned: true,
    });
    if (!result.success) {
      debugLogger.warn(
        `Failed to remove stale agent worktree ${worktreePath}: ${result.error}`,
      );
      continue;
    }
    if (result.branchPreserved || result.keptBranch) {
      // Race: commits landed between hasUnmergedWorktreeCommits and
      // git branch -d, or the checkout's own branch survives. The
      // directory is gone but a branch remains so the work can still be
      // recovered. Surface it so an operator grepping logs can spot it.
      // （競合: hasUnmergedWorktreeCommits と git branch -d の間にコミットが入った、または
      //   チェックアウト自身のブランチが残っている。ディレクトリは消えたがブランチが残るので、
      //   作業はまだ復旧できる。ログを grep する運用者が気付けるよう warn で出す。）
      debugLogger.warn(
        `Removed stale agent worktree ${worktreePath} but kept branch ` +
          `${result.keptBranch ?? worktreeBranchForSlug(entry.name)}`,
      );
    } else {
      debugLogger.debug(`Removed stale agent worktree ${worktreePath}`);
    }
    removed += 1;
  }

  if (removed > 0) {
    debugLogger.debug(
      `cleanupStaleAgentWorktrees: removed ${removed} stale worktree(s)`,
    );
  }
  return removed;
}

// 【補足】テスト専用に非公開関数を公開するための慣用的なエクスポート。
export const __test__ = { isEphemeralSlug };
