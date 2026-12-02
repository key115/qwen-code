/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { selectWorktreeSnapshot } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  assertWorktreeRootContainmentSync,
  parseWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import {
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { SessionService } from '@qwen-code/qwen-code-core';
import {
  preclassifyWorktreeCleanup,
  type WorktreeCleanupPlan,
} from './worktree-orphan-cleanup.js';
import { WorktreeRestoreUnavailableError } from './worktree-restore-errors.js';

// 【補足】このファイルの役割: worktree のスナップショット（削除前に退避した作業内容の tar.gz と
// メタ情報の組）を、サイドカー（`<sessionId>.worktree.json`。セッションと worktree の対応を記録する
// ファイル）に結び付ける（binding）ための検証ヘルパー群。
// - resolveManagedWorktreePath: チェックアウト削除前後で一貫したパス座標を得る。
// - assertRestoreCoordinates: サイドカーの記録が管理ルート/slug と整合するか検証する。
// - assertNoConflictingWorktreeOwners: 同じチェックアウトを他セッションが所有していないか確認する。
// - reconcileUnrecordedRemovedWorktree: 削除は済んだがサイドカーに記録されていない worktree に、
//   スナップショットの archiveKey を後付けで記録する（履歴の修復）。
// 主な呼び出し元: packages/cli/src/serve/server/worktree-retention.ts、worktree-snapshot-pairs.ts、
// session-list.ts、session-worktree-restore.ts。検証に失敗すると WorktreeRestoreUnavailableError（HTTP 409）になる。

/**
 * Resolves a managed worktree path consistently before and after checkout
 * removal: resolves existing paths via `fs.realpathSync`, and when the leaf is
 * absent (`ENOENT`) resolves the nearest existing ancestor so a symlinked
 * `.qwen/worktrees` parent yields the same coordinate before and after removal.
 * Used for coordinate/owner matching and pre-locking, never to replace the
 * raw-fallback ownership lock key the reset route depends on.
 *
 * 日本語
 * 管理対象 worktree のパスを、チェックアウト削除の前後で一貫して解決する: 存在するパスは
 * `fs.realpathSync` で解決し、末端が存在しない（`ENOENT`）場合は最も近い既存の祖先を解決する。
 * これにより、親の `.qwen/worktrees` がシンボリックリンクであっても削除前後で同じ座標が得られる。
 * 座標/所有者の照合と事前ロックに使うものであり、リセットのルートが依存する
 * 「生パスへフォールバックする」所有権ロックキーの置き換えには決して使わない。
 */
// 【補足】手順の例: `/link/worktrees/foo`（/link は /real へのシンボリックリンク、foo は削除済み）の場合、
// 1. realpathSync('/link/worktrees/foo') → ENOENT
// 2. 親 '/link/worktrees' を realpath → '/real/worktrees'
// 3. 末尾に取り除いた 'foo' を付け直して '/real/worktrees/foo' を返す。
// ENOENT 以外のエラー（権限不足など）やルートまで遡っても解決できない場合は path.resolve の結果を返す。
export function resolveManagedWorktreePath(candidate: string): string {
  if (candidate.length === 0) return candidate;
  const resolved = path.resolve(candidate);
  try {
    return fsSync.realpathSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return resolved;
    }
  }
  const trailing: string[] = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    trailing.push(path.basename(current));
    current = parent;
    try {
      const realAncestor = fsSync.realpathSync(current);
      return path.join(realAncestor, ...trailing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return resolved;
      }
    }
  }
}

// 【補足】クリーンアップ計画（WorktreeCleanupPlan。worktree-orphan-cleanup.ts の
// preclassifyWorktreeCleanup() が作る）のサイドカー記録が、スナップショットからのリストア先として
// 信頼できるかを検証する。
// 1. workspaceCwd が記録されている（デーモンのルート経由で作られた worktree である）こと。
// 2. worktree.root 設定に基づく管理ディレクトリが originalCwd と .git に対して包含を満たすこと。
// 3. 記録された worktreePath が「管理ディレクトリ/slug」と一致すること（任意のパスへの書き戻しを防ぐ）。
// 4. slug 自体が妥当であること（validateUserWorktreeSlug はエラーメッセージを返し、妥当なら falsy を返す）。
// いずれかに失敗すると WorktreeRestoreUnavailableError を投げる。
export async function assertRestoreCoordinates(
  plan: WorktreeCleanupPlan,
): Promise<void> {
  if (plan.sidecar.workspaceCwd === undefined) {
    throw new WorktreeRestoreUnavailableError(
      'Snapshot restore requires a registered workspace owner',
    );
  }
  const parsedRoot = parseWorktreeRoot(plan.worktreeRoot);
  const source = new GitWorktreeService(plan.sidecar.originalCwd, {
    worktreeRoot: parsedRoot.normalized,
  });
  try {
    assertWorktreeRootContainmentSync(
      plan.sidecar.originalCwd,
      source.getUserWorktreesDir(),
      parsedRoot,
      path.join(plan.sidecar.originalCwd, '.git'),
    );
  } catch (error) {
    throw new WorktreeRestoreUnavailableError(
      error instanceof Error
        ? error.message
        : 'Snapshot restore worktree.root failed containment',
    );
  }
  const expected = resolveManagedWorktreePath(
    source.getUserWorktreePath(plan.sidecar.slug),
  );
  if (expected !== resolveManagedWorktreePath(plan.sidecar.worktreePath)) {
    throw new WorktreeRestoreUnavailableError(
      'Snapshot restore path does not match the managed slug',
    );
  }
  if (GitWorktreeService.validateUserWorktreeSlug(plan.sidecar.slug)) {
    throw new WorktreeRestoreUnavailableError(
      'Snapshot restore slug is invalid',
    );
  }
}

// 【補足】active/archived 両方のサイドカーディレクトリを走査し、同じチェックアウト（expected）を
// 指す他セッションのサイドカーが無いことを確認する。扱いは次のとおり:
// - 読めない（invalid）サイドカーがあれば判断できないのでフェイルクローズで拒否。
// - 別パスを指すものは無関係として無視。
// - `supersededBy === sessionId`（このセッションに置き換えられた直前の所有者）は無視。
// - 別セッションに置き換えられた古い墓標（tombstone）は記録しておき、最後にまだ稼働中（live）なら拒否。
// - 置き換えられていない別セッションが同じパスを主張していれば拒否。
// `as const` はリテラル型（'active' | 'archived'）として扱わせる TypeScript 構文。
export async function assertNoConflictingWorktreeOwners(
  service: SessionService,
  sessionId: string,
  sidecarPath: string,
  expected: string,
  isSessionLive: (sessionId: string) => boolean,
): Promise<void> {
  const expectedResolved = resolveManagedWorktreePath(expected);
  const olderTombstones: string[] = [];
  for (const state of ['active', 'archived'] as const) {
    const directory = path.dirname(
      service.getWorktreeSessionPathForArchiveState('', state),
    );
    let entries: string[];
    try {
      entries = await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith('.worktree.json')) continue;
      const filePath = path.join(directory, entry);
      if (filePath === sidecarPath) continue;
      const other = await readWorktreeSessionStrict(filePath);
      if (other.state === 'missing') continue;
      if (other.state !== 'valid') {
        throw new WorktreeRestoreUnavailableError(
          'Other worktree records have become unavailable',
        );
      }
      if (
        resolveManagedWorktreePath(other.session.worktreePath) !==
        expectedResolved
      ) {
        continue;
      }
      if (other.session.supersededBy === sessionId) continue;
      if (other.session.supersededBy !== undefined) {
        olderTombstones.push(entry.slice(0, -'.worktree.json'.length));
        continue;
      }
      throw new WorktreeRestoreUnavailableError(
        'The restore target is claimed by another session',
      );
    }
  }
  for (const otherId of olderTombstones) {
    if (isSessionLive(otherId)) {
      throw new WorktreeRestoreUnavailableError(
        'An older session still claims the restore target',
      );
    }
  }
}

// 【補足】チェックアウトは既にディスクから消えているのに、サイドカーに `worktreeRemoved`
// （削除済み + 対応するスナップショットの archiveKey）が記録されていない状態を修復する。
// 例えばスナップショット作成後・サイドカー更新前にデーモンがクラッシュした場合に起こり得る【推測】。
// 手順:
// 1. preclassifyWorktreeCleanup で最新のサイドカーを読み直し、引数で期待した
//    サイドカーパス/worktree パス/管理ルートと一致し、未記録であることを確認する（一致しなければ false）。
// 2. チェックアウトが本当に存在しない（lstat が ENOENT）ことを確認する。
// 3. active/archived 両方のサイドカーディレクトリから、このセッション・slug のスナップショット組を探す。
//    0 件なら false、2 件以上なら曖昧なので例外。
// 4. 座標検証と他所有者の不在確認を行い、もう一度チェックアウトの不在を確かめてから
//    サイドカーに worktreeRemoved.archiveKey を書き込み、読み直して永続化を確認する。
// 戻り値 true = 修復（記録）できた。呼び出し元は worktree-retention.ts（'reconciled' 判定）と
// worktree-snapshot-pairs.ts。
export async function reconcileUnrecordedRemovedWorktree(
  service: SessionService,
  sessionId: string,
  sidecarPath: string,
  expectedWorktreePath: string,
  expectedManagedRoot: string | undefined,
  // Archive callers may lack a live registry: unknown ownership stays preserved.
  // アーカイブ経由の呼び出し元は稼働中セッションの登録簿を持たないことがある: 所有権が不明なら保全側に倒す
  // （既定値 `() => true` は「全セッションが稼働中」とみなすので、古い墓標があれば拒否される）。
  isSessionLive: (sessionId: string) => boolean = () => true,
  worktreeRoot?: string,
): Promise<boolean> {
  const latest = await preclassifyWorktreeCleanup(
    service,
    sessionId,
    service.getProjectRoot(),
    { worktreeRoot },
  );
  if (
    !latest ||
    latest.sidecarPath !== sidecarPath ||
    resolveManagedWorktreePath(latest.lockKey) !==
      resolveManagedWorktreePath(expectedWorktreePath) ||
    latest.sidecar.worktreeRemoved !== undefined ||
    (expectedManagedRoot === undefined
      ? true
      : resolveManagedWorktreePath(
          new GitWorktreeService(latest.sidecar.originalCwd, {
            worktreeRoot: latest.worktreeRoot,
          }).getUserWorktreesDir(),
        ) !== resolveManagedWorktreePath(expectedManagedRoot))
  ) {
    return false;
  }
  try {
    await fs.lstat(latest.lockKey);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const directories = new Set([path.dirname(latest.sidecarPath)]);
  if (latest.otherStateSidecarDir !== undefined) {
    directories.add(latest.otherStateSidecarDir);
  }
  const candidates: Array<
    NonNullable<Awaited<ReturnType<typeof selectWorktreeSnapshot>>>
  > = [];
  for (const directory of directories) {
    // The other archive-state directory may legitimately be absent. Other
    // errors stay fail-closed rather than authorizing a different pair.
    //
    // 日本語
    // もう一方のアーカイブ状態のディレクトリは正当に存在しないことがある。それ以外のエラーは、
    // 別のスナップショット組を誤って承認しないよう、フェイルクローズのまま（例外として伝播）にする。
    const directoryExists = await fs.lstat(directory).then(
      () => true,
      (error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' ? false : Promise.reject(error),
    );
    if (!directoryExists) continue;
    const selected = await selectWorktreeSnapshot({
      directory,
      sessionId,
      slug: latest.sidecar.slug,
    });
    if (selected) candidates.push(selected);
  }
  if (candidates.length === 0) return false;
  if (candidates.length !== 1) {
    throw new WorktreeRestoreUnavailableError(
      'Historical retained snapshot pairs are ambiguous across archive states',
    );
  }
  await assertRestoreCoordinates(latest);
  await assertNoConflictingWorktreeOwners(
    service,
    sessionId,
    latest.sidecarPath,
    latest.lockKey,
    isSessionLive,
  );
  // Re-check after the ownership/pair scans: an appearing directory is not
  // the already-removed checkout this historical repair is allowed to bind.
  //
  // 日本語
  // 所有権/スナップショット組の走査の後で再確認する: 走査中に現れたディレクトリは、この履歴修復が
  // 結び付けてよい「すでに削除済みのチェックアウト」ではない（await の間に状態が変わり得るため）。
  try {
    await fs.lstat(latest.lockKey);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const archiveKey = path.basename(candidates[0]!.snapshotPath);
  await writeWorktreeSession(latest.sidecarPath, {
    ...latest.sidecar,
    worktreeRemoved: { archiveKey },
  });
  const persisted = await readWorktreeSessionStrict(latest.sidecarPath);
  return (
    persisted.state === 'valid' &&
    persisted.session.worktreeRemoved?.archiveKey === archiveKey
  );
}
