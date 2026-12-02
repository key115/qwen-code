/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Read a file the PR itself named, from the worktree, without letting the PR
// choose what gets read.
//
// The widening resolves import specifiers, which means it opens files whose
// paths come from the diff under review. Two ways that goes wrong, and only
// the first is obvious:
//
//   1. The path is not a regular file. Opening a fifo blocks the synchronous
//      read forever, and a device like `/dev/zero` grows the buffer until
//      SIGKILL — neither throws, so a `catch` that frees the worktree lease
//      never runs and every later review of the PR hangs the same way.
//
//   2. The path resolves outside the worktree. `lstat` spares only the FINAL
//      component: an INTERMEDIATE one can be a symlink the PR planted, which
//      is ordinary git content a standard checkout materializes. The string
//      stays lexically inside while the kernel resolves it outside. That
//      matters twice over here, because what the reader returns is
//      content-derived and reaches `scope.interaction` in the published
//      report — an arbitrary-file read AND a channel out of the machine.
//
// So containment is by filesystem reality, never by the string. Same class
// and same defence as `script-lint`'s `firstLineOf`.
//
// Every refusal answers `null`, which the widening already reads as "no edge
// from this file". A refused read therefore costs the round its widening for
// that file and nothing else: the unwidened scope is the floor.
//
// 日本語
// PR 自身が名指ししたファイルを作業ツリー（worktree）から読む。ただし「何を読むか」を PR に選ばせない。
//
// スコープ拡張（widening）は import 指定子（import specifier）を解決するため、レビュー対象の差分から
// 来たパスのファイルを開くことになる。これが問題になる経路は 2 つあり、明白なのは 1 つ目だけである:
//
//   1. パスが通常ファイルでない。FIFO を開くと同期読み取りが永遠にブロックし、`/dev/zero` のような
//      デバイスは SIGKILL されるまでバッファを膨らませ続ける。どちらも例外を投げないので、worktree の
//      リース（lease）を解放する `catch` が実行されず、その PR の以降のレビューがすべて同様にハングする。
//
//   2. パスが worktree の外に解決される。`lstat` が守るのは「最後の」要素だけで、「途中の」要素は PR が
//      仕込んだシンボリックリンクでありうる（通常の git コンテンツで、標準のチェックアウトで実体化される）。
//      文字列上は内側に見えても、カーネルは外側へ解決する。ここではそれが二重に問題になる。読み取り結果は
//      内容由来の値として公開レポートの `scope.interaction` に届くため、任意ファイル読み取りであると同時に
//      マシン外への情報経路にもなるからだ。
//
// したがって「内側かどうか」は文字列ではなくファイルシステムの実態で判定する。`script-lint` の
// `firstLineOf` と同じ種類の問題で、同じ防御である。
//
// 拒否はすべて `null` を返し、スコープ拡張側はこれを「このファイルからのエッジなし」と既に解釈する。
// よって読み取りを拒否しても失うのはそのファイルについての拡張だけで、拡張前のスコープが下限として残る。
//
// 【補足】このファイルの役割: レビューコマンドのスコープ拡張用に、worktree 内に閉じた安全なファイル読み取り関数を作る。
// 主な呼び出し元は packages/cli/src/commands/review/fetch-pr.ts で、widenScope() の `readWorktree` に
// containedWorktreeReader(wt) を渡している。テストは同ディレクトリの worktree-reader.test.ts。

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

/** Reads repo-relative paths under `root`, refusing anything that escapes. */
// root 配下のリポジトリ相対パスを読み、範囲外に出るものは拒否する。
// 【補足】戻り値は「パス → 内容 or null」の関数（クロージャ）。Java でいえば Function<String, String> を返すファクトリに近い。
// root の実パスは生成時に 1 回だけ計算し、返した関数の中で使い回す。
export function containedWorktreeReader(
  root: string,
): (repoRelPath: string) => string | null {
  // Resolved ONCE. Null when the root itself will not resolve, which fails
  // every read closed rather than containing against a path that is not
  // there.
  // Absolutised first: callers pass a repo-relative worktree path, and
  // `resolve(root, rel)` below produces an absolute one — comparing the two
  // as given would never match.
  // ルートを最初に1回だけ解決する。
  // ルート自体を解決できない場合は null とし、実在しない範囲と比較せず、すべての読み取りを拒否する。
  // 呼び出し元からはリポジトリ相対の作業ツリーパスが来るが、下の resolve(root, rel) は絶対パスを返すので、先にルートも絶対化しないと一致しない。
  let rootReal: string | null;
  try {
    rootReal = realpathSync(resolve(root));
  } catch {
    rootReal = null;
  }
  return (repoRelPath: string): string | null => {
    if (rootReal === null) return null;
    // 【補足】判定手順: (1) lstat で最終要素が通常ファイルか確認（FIFO・デバイス・シンボリックリンク自体を拒否）、
    // (2) realpath で途中のシンボリックリンクまで解決した実パスが root の実パス配下か確認、(3) 通過したら UTF-8 で読む。
    // 存在しない等の例外もすべて null に畳む。
    try {
      const abs = resolve(root, repoRelPath);
      if (!lstatSync(abs).isFile()) return null;
      const real = realpathSync(abs);
      if (real !== rootReal && !real.startsWith(rootReal + sep)) return null;
      return readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  };
}
