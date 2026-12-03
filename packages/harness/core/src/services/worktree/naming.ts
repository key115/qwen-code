/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { CONFIG_DIR } from '../../utils/paths.js';

// 【補足】このファイルの役割: worktree の名前（slug）の検証と、slug からブランチ名・ディレクトリパスを
// 導く命名規則、および PR 参照文字列の解析をまとめたもの。主に worktreeService.ts と
// worktreeSessionService.ts から使われる。
// 例: slug "user/feature" → ブランチ "worktree-user+feature"、
//     ディレクトリ "<repoRoot>/<CONFIG_DIR>/worktrees/user+feature"（CONFIG_DIR は .qwen 等の設定ディレクトリ名）

// 【補足】slug の "/" 区切り 1 区間に許す文字（英数字・ドット・アンダースコア・ハイフン）。
const VALID_WORKTREE_SLUG_SEGMENT = /^[a-zA-Z0-9._-]+$/;

export const MAX_WORKTREE_SLUG_LENGTH = 256;

/**
 * Validates a worktree slug to prevent path traversal and directory escape.
 *
 * Forward slashes are allowed for nesting (e.g. `user/feature-foo`); each
 * segment is validated independently, so `.` / `..` segments and drive-spec
 * characters are rejected.
 *
 * Throws synchronously — callers rely on this running before any side effects.
 *
 * 日本語
 * パストラバーサル（path traversal）やディレクトリ外への脱出を防ぐため、worktree の slug を検証する。
 *
 * 入れ子のためのスラッシュは許可する（例: `user/feature-foo`）。各区間を個別に検証するので、
 * `.` / `..` の区間やドライブ指定文字（Windows の `C:` の `:` など）は拒否される。
 *
 * 同期的に例外を投げる。呼び出し側は、副作用（ディレクトリ作成など）より前にこれが実行されることを前提にしている。
 * 【補足】例: "../etc" や "a//b"（空区間）、"a:b" はエラー。"user/feat.1" は OK。
 */
export function validateWorktreeSlug(slug: string): void {
  if (slug.length > MAX_WORKTREE_SLUG_LENGTH) {
    throw new Error(
      `Invalid worktree name: must be ${MAX_WORKTREE_SLUG_LENGTH} characters or fewer (got ${slug.length})`,
    );
  }
  for (const segment of slug.split('/')) {
    if (segment === '.' || segment === '..') {
      throw new Error(
        `Invalid worktree name "${slug}": must not contain "." or ".." path segments`,
      );
    }
    if (!VALID_WORKTREE_SLUG_SEGMENT.test(segment)) {
      throw new Error(
        `Invalid worktree name "${slug}": each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`,
      );
    }
  }
}

/**
 * Flatten nested slugs (`user/feature` → `user+feature`) for branch names
 * and directory paths. Nesting is unsafe in git refs (D/F conflict) and
 * filesystem (parent `git worktree remove` deletes children).
 *
 * 日本語
 * ブランチ名やディレクトリパスに使うため、入れ子の slug を平坦化する（`user/feature` → `user+feature`）。
 * 入れ子は Git の ref では危険（D/F 衝突: `user` というブランチと `user/feature` は共存できない）であり、
 * ファイルシステムでも危険（親の `git worktree remove` で子まで消える）。
 */
export function flattenSlug(slug: string): string {
  return slug.replaceAll('/', '+');
}

/** Derive the git branch name for a worktree slug. （worktree の slug から Git ブランチ名を導く） */
export function worktreeBranchName(slug: string): string {
  return `worktree-${flattenSlug(slug)}`;
}

// 【補足】リポジトリ内で管理下 worktree を置く親ディレクトリ（<repoRoot>/<CONFIG_DIR>/worktrees）。
export function worktreesDir(repoRoot: string): string {
  return path.join(repoRoot, CONFIG_DIR, 'worktrees');
}

/** 创建与预占共用同一套 slug 到实际路径的映射，不作为公开 API 导出。 */
// （訳）作成処理と予約（ロック）処理が同じ「slug → 実際のパス」対応を使うための関数。公開 API としてはエクスポートしない
// （パッケージの index.ts からは出さない、という意味）。
// 【補足】両者でパス計算がずれると、ロックしたパスと実際に作るパスが食い違い排他が効かなくなるため共通化している。
export function worktreePathFor(repoRoot: string, slug: string): string {
  return path.join(worktreesDir(repoRoot), flattenSlug(slug));
}

// 【補足】worktreePathFor と違い name を平坦化せずにそのまま連結する（【推測】呼び出し側が平坦化済みの名前を渡す前提）。
// worktreeService.ts の低レベル関数 createWorktree() で使われる。
export function getWorktreePath(projectRoot: string, name: string): string {
  return path.join(projectRoot, CONFIG_DIR, 'worktrees', name);
}

/**
 * Parse a PR reference from a string.
 * Accepts GitHub PR URLs, GitLab MR URLs, or `#N` format.
 * Returns the review number or null.
 *
 * 日本語
 * 文字列から PR 参照を解析する。GitHub の PR URL、GitLab の MR URL、または `#N` 形式を受け付け、
 * レビュー番号を返す（解析できなければ null）。
 * 【補足】例: "https://github.com/o/r/pull/42" → 42、"https://gitlab.com/g/sub/p/-/merge_requests/7" → 7、
 * "#13" → 13。末尾のスラッシュやクエリ・アンカー（?x=1, #diff）は許容する。
 */
export function parsePRReference(input: string): number | null {
  const githubMatch = input.match(
    /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)\/?(?:[?#].*)?$/i,
  );
  if (githubMatch?.[1]) {
    return parseInt(githubMatch[1], 10);
  }

  // GitLab project paths may contain nested groups.
  // GitLab のプロジェクトパスには入れ子のグループが含まれうる（そのため [^?#]+ で複数階層を許す）。
  const gitlabMatch = input.match(
    /^https?:\/\/[^/]+\/[^?#]+\/-\/merge_requests\/(\d+)\/?(?:[?#].*)?$/i,
  );
  if (gitlabMatch?.[1]) {
    return parseInt(gitlabMatch[1], 10);
  }

  const hashMatch = input.match(/^#(\d+)$/);
  if (hashMatch?.[1]) {
    return parseInt(hashMatch[1], 10);
  }

  return null;
}
