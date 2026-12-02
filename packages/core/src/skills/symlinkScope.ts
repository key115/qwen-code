/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキルディレクトリ内のシンボリックリンク（symlink）を検証する共通関数を提供する。
// skill-manager.ts（project/user/bundled の解析）と skill-load.ts（拡張機能の解析）の両方から
// validateSymlinkTarget() が呼ばれ、2 つの経路の判定を一致させる。
// リンク先がスキルディレクトリの外にあっても意図的に許可している（理由は下の JSDoc を参照）。
import * as fs from 'fs/promises';

/**
 * Result of validating a symlink entry inside a skills directory.
 *
 *  - `ok: true`  → target resolves and is a directory.
 *  - `ok: false` → `not-directory` (target exists but is a file/socket/etc.)
 *    or `invalid` (broken link, permission denied, stat race). Callers log
 *    a warn and skip the entry.
 *
 * Symlinks pointing outside the skills directory are intentionally **not**
 * rejected. The original symlink support
 * (`f02225226 feat(core): add symlink support for skill manager`) was
 * designed to let users "organize and share skills more flexibly by using
 * symbolic links" — typical layout is one skills repo on disk, with
 * subsets symlinked into `~/.qwen/skills/`. PR #3604 added a containment
 * check that rejected any out-of-scope target as a code-execution-vector
 * mitigation; the threat model only fits scenarios where an attacker can
 * write a symlink but **not** a regular file (extremely narrow on a
 * single-user `~/.qwen/skills/`, since write access to the dir lets the
 * attacker drop a real `SKILL.md` directly), so the check was net
 * negative — it broke the supported user-managed-symlink workflow without
 * meaningfully reducing the underlying hooks-as-shell-execution risk.
 * If a project-level containment policy is wanted later, scope it to the
 * `project` level only rather than re-enabling it everywhere.
 *
 * 日本語
 * スキルディレクトリ内のシンボリックリンクのエントリを検証した結果。
 *
 *  - `ok: true`  → リンク先が解決でき、ディレクトリである。
 *  - `ok: false` → `not-directory`（リンク先は存在するがファイル/ソケット等）
 *    または `invalid`（壊れたリンク、権限拒否、stat 時の競合）。呼び出し元は警告を出してエントリを読み飛ばす。
 *
 * スキルディレクトリの外を指すシンボリックリンクは意図的に拒否「しない」。元々のシンボリックリンク対応
 * （`f02225226 feat(core): add symlink support for skill manager`）は、ユーザーが
 * 「シンボリックリンクを使ってより柔軟にスキルを整理・共有できる」ように設計された。典型的な構成は、
 * ディスク上に 1 つのスキルリポジトリを置き、その一部を `~/.qwen/skills/` にリンクするというもの。
 * PR #3604 はコード実行経路の緩和策として範囲外のリンク先を一律に拒否する包含チェックを追加したが、
 * その脅威モデルは「攻撃者がシンボリックリンクは書けるが通常ファイルは書けない」状況にしか当てはまらない
 * （単一ユーザーの `~/.qwen/skills/` ではきわめて限定的。ディレクトリへの書き込み権があれば攻撃者は
 * 本物の `SKILL.md` を直接置けるため）。したがってこのチェックは差し引きでマイナスだった —
 * サポート対象であるユーザー管理のシンボリックリンク運用を壊す一方、根本にある
 * 「フックがシェル実行になる」リスクを実質的には下げなかった。
 * 将来プロジェクトレベルの包含ポリシーが必要になったら、全体で再有効化するのではなく
 * `project` レベルだけに限定すること。
 *
 * 【補足】`ok` の値で分岐する判別可能なユニオン型（discriminated union）。`if (!check.ok)` の後では
 * TypeScript が reason / error を持つ側の型に絞り込んでくれる。
 */
export type SymlinkTargetCheck =
  | { ok: true; realPath: string }
  | {
      ok: false;
      reason: 'not-directory' | 'invalid';
      error?: unknown;
    };

/**
 * Validate that a symlink at `skillDir` (a) resolves and (b) targets a
 * directory. The target is allowed to live anywhere on disk.
 *
 * Used by both `skill-load.ts` (extension parser) and `skill-manager.ts`
 * (project/user/bundled parser) so the two paths stay in sync.
 *
 * 日本語
 * `skillDir` にあるシンボリックリンクが (a) 解決でき、(b) ディレクトリを指していることを検証する。
 * リンク先はディスク上のどこにあってもよい。
 *
 * `skill-load.ts`（拡張機能のパーサー）と `skill-manager.ts`（project/user/bundled のパーサー）の
 * 両方が使い、2 つの経路の判定を揃える。
 * 【補足】例外は投げず、すべて戻り値（SymlinkTargetCheck）で結果を返す。
 */
export async function validateSymlinkTarget(
  skillDir: string,
): Promise<SymlinkTargetCheck> {
  let realPath: string;
  try {
    realPath = await fs.realpath(skillDir);
  } catch (error) {
    return { ok: false, reason: 'invalid', error };
  }
  let targetStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    targetStat = await fs.stat(realPath);
  } catch (error) {
    return { ok: false, reason: 'invalid', error };
  }
  if (!targetStat.isDirectory()) {
    return { ok: false, reason: 'not-directory' };
  }
  return { ok: true, realPath };
}
