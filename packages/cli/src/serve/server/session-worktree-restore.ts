/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 削除（またはアーカイブ）された git worktree を、セッションに
// 保存されたスナップショット（worktree snapshot）から復元し、セッションへ再バインドする。
// - 主な呼び出し元: serve/routes/session.ts のセッション復元処理（restoreWorktreeFromSessionSnapshot）。
// - 状態はセッションごとの「サイドカー」JSON（worktreeSessionService.ts の WorktreeSession）に
//   保存されており、worktreeRemoved が付いていれば「worktree は削除済み、スナップショットあり」を意味する。
// - 同時実行の安全性のため、worktree 所有権ロック（worktree-ownership-op.ts）とアーカイブの
//   排他ロック（session-archive.ts の SessionArchiveCoordinator）を決まった順序で取得する。
// - 復元後は「排他マーカー」ファイルで worktree ディレクトリの所有セッションを示す。
// - 失敗時は WorktreeRestoreUnavailableError を投げ、新規作成したディレクトリのみ巻き戻す。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  createWorktreeSessionMarkerExclusive,
  GitWorktreeService,
  readWorktreeSessionMarkerStrict,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  readWorktreeSessionStrict,
  writeWorktreeSession,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  restoreWorktreeSnapshot,
  selectWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { runGit } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { normalizeSessionIdForLookup } from '../../config/session-id.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  canonicalPathForTesting,
  preclassifyWorktreeCleanup,
} from './worktree-orphan-cleanup.js';
import {
  sessionLiveOnBridge,
  type SessionArchiveCoordinator,
} from './session-archive.js';
import type { WorktreeRestoreHandoff } from './session-restore.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import { finishInterruptedSnapshotMove } from './worktree-snapshot-pairs.js';
import {
  assertNoConflictingWorktreeOwners,
  assertRestoreCoordinates,
  resolveManagedWorktreePath,
} from './worktree-snapshot-binding.js';

// 【補足】候補セッション ID（生の ID と正規化後の ID の両方）のいずれかが「退役（retirement）」
// 処理のフェンス中であれば、エラー（code: 'session_retirement_fenced'）を投げる。
// 退役途中のネイティブセッションに worktree を復元して競合させないためのガード。
// bridge は Partial<Pick<...>> 型で、getSessionRetirement を持たないブリッジ（テスト用など）では何もしない。
// 呼び出し元: 本ファイルの復元処理内の各段階、および serve/routes/session.ts。
export function assertNotRetirementFenced(
  bridge: Partial<Pick<AcpSessionBridge, 'getSessionRetirement'>>,
  candidateIds: readonly string[],
): void {
  if (!bridge.getSessionRetirement) return;
  const ids = new Set<string>();
  for (const id of candidateIds) {
    ids.add(id);
    ids.add(normalizeSessionIdForLookup(id));
  }
  for (const id of ids) {
    if (bridge.getSessionRetirement(id)) {
      throw Object.assign(
        new Error('This native session is fenced for retirement'),
        { code: 'session_retirement_fenced' },
      );
    }
  }
}

// 【補足】パスがディレクトリとして存在すればそのパス、存在しなければ null を返す。
// lstat を使うため、シンボリックリンクはディレクトリとみなさない（null になる）。
async function stateAt(directory: string): Promise<string | null> {
  try {
    return (await fs.lstat(directory)).isDirectory() ? directory : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// 【補足】指定ディレクトリの HEAD コミット ID と現在のブランチ名（detached HEAD なら空文字）を
// git コマンドで並列に取得する。NO_EXEC_CONFIG は、リポジトリ側の設定で任意コマンドが
// 実行されないようにする git の -c オプション群（セキュリティ対策）。
async function headAndBranch(
  directory: string,
): Promise<{ head: string; branch: string }> {
  const [head, branch] = await Promise.all([
    runGit(directory, [...NO_EXEC_CONFIG, 'rev-parse', 'HEAD']),
    runGit(directory, [...NO_EXEC_CONFIG, 'branch', '--show-current']),
  ]);
  return { head: head.trim(), branch: branch.trim() };
}

// 【補足】ディレクトリ内の排他セッションマーカーが有効で、かつこのセッションのものかを判定する。
async function preservedMarkerMatches(
  sessionId: string,
  directory: string,
): Promise<boolean> {
  const marker = await readWorktreeSessionMarkerStrict(directory);
  return marker.state === 'valid' && marker.sessionId === sessionId;
}

// 【補足】ブランチ名が git として正しい形式で、かつ元リポジトリの refs/heads/<branch> が
// 指定コミット（スナップショット取得時の HEAD）を指したまま変わっていないかを判定する。
// ブランチが動いていればブランチに再接続せず detached HEAD で復元するために使う。
async function namedRefAtHead(
  sourceCwd: string,
  branch: string,
  head: string,
): Promise<boolean> {
  if (!branch) return false;
  const validBranch = await runGit(sourceCwd, [
    ...NO_EXEC_CONFIG,
    'check-ref-format',
    '--branch',
    branch,
  ]).then(
    () => true,
    () => false,
  );
  if (!validBranch) return false;
  const resolved = await runGit(sourceCwd, [
    ...NO_EXEC_CONFIG,
    'rev-parse',
    '--verify',
    `refs/heads/${branch}^{commit}`,
  ]).catch(() => '');
  return resolved.trim() === head;
}

import { WorktreeRestoreUnavailableError } from './worktree-restore-errors.js';
import { readRuntimeWorktreeRoot } from './worktree-root.js';
export { WorktreeRestoreUnavailableError };

// 【補足】復元結果。session は更新後のサイドカー内容、branch は復元後のブランチ名
// （detached なら空文字）、reconstructed は「ディレクトリを新規に作り直したか」
// （既存 worktree をそのまま使った場合は false）。
export interface RestoredWorktreeBinding {
  session: WorktreeSession;
  branch: string;
  reconstructed: boolean;
}

// 【補足】セッションのスナップショットから worktree を復元するメイン関数。処理の流れ:
// 1. 非プライマリのランタイムでは、呼び出し元が明示的に登録済みワークスペースを指定した場合のみ許可。
// 2. worktree ルートを解決し、preclassifyWorktreeCleanup() で復元候補（サイドカー）を事前分類する。
// 3. 必要なロックキーを辞書順で取得し（デッドロック回避）、アーカイブ排他ロック内で以下を行う:
//    a. 退役フェンス・セッション位置（active/archived）・サイドカーの変化・競合所有者を再検証。
//    b. 中断されたスナップショット移動を完了させ、使用するスナップショットを選ぶ。
//    c. スナップショットの HEAD が完全なオブジェクト ID で、元リポジトリに存在することを確認。
//    d. 復元先が既に存在する場合はマーカー・ブランチ・内容を検証して再利用、存在しなければ
//       worktree を新規作成 → (可能なら)ブランチに接続 → スナップショット展開 → 検証 → マーカー作成。
//    e. 最終検証の後、サイドカーを書き換え（worktreeRemoved を除去）、読み戻して確認する。
// 4. handoffWorktreeOwnership が渡されていれば、保持中のロック解放処理を後続のセッション読み込みへ
//    引き渡す（finally で解放しない）。そうでなければ finally で全ロックを解放する。
export async function restoreWorktreeFromSessionSnapshot(options: {
  runtime: WorkspaceRuntime;
  sessionId: string;
  archiveCoordinator: SessionArchiveCoordinator;
  assertRuntimeGenerationOpen?: () => void;
  /** Server-local transfer into the ordinary load that follows this restore. （この復元に続く通常のセッション読み込みへ、ロックの所有権をサーバー内で引き渡すためのコールバック。） */
  handoffWorktreeOwnership?: (handoff: WorktreeRestoreHandoff) => void;
  /** True only for an explicit registered owner supplied by the caller. （呼び出し元が明示的に登録済みのワークスペース所有者を指定した場合のみ true。） */
  explicitWorkspaceCwd?: boolean;
}): Promise<RestoredWorktreeBinding> {
  const { runtime, sessionId, archiveCoordinator } = options;
  if (!runtime.primary && options.explicitWorkspaceCwd !== true) {
    throw new WorktreeRestoreUnavailableError(
      'Non-primary snapshot restore requires an explicit registered workspace owner',
    );
  }
  let worktreeRoot: string;
  try {
    worktreeRoot = readRuntimeWorktreeRoot(runtime).normalized;
  } catch (error) {
    throw new WorktreeRestoreUnavailableError(
      error instanceof Error ? error.message : String(error),
    );
  }
  const service = createWorkspaceRuntimeSessionService(runtime, {
    worktreeRoot,
  });
  const initial = await preclassifyWorktreeCleanup(
    service,
    sessionId,
    runtime.workspaceCwd,
    { worktreeRoot },
  );
  if (!initial)
    throw new WorktreeRestoreUnavailableError(
      'No owned snapshot restoration candidate',
    );
  await assertRestoreCoordinates(initial);
  const source = new GitWorktreeService(initial.sidecar.originalCwd, {
    worktreeRoot,
  });
  const expected = canonicalPathForTesting(
    source.getUserWorktreePath(initial.sidecar.slug),
  );
  // Pre-acquire both the missing-path raw key and the future resolved key in
  // global lexicographic order BEFORE taking the archive exclusive lock. This
  // matches withWorktreeArchiveMove's sorted lock order and eliminates ABBA
  // deadlocks across symlinked worktrees parents without changing the
  // raw-fallback lock key contract relied on by the reset route.
  //
  // 日本語
  // アーカイブの排他ロックを取る「前に」、存在しないパス用の生のキーと、将来解決される
  // キーの両方を、全体で共通の辞書順で先に取得しておく。これは withWorktreeArchiveMove の
  // ソート済みロック順序と一致し、シンボリックリンクされた worktree 親ディレクトリをまたぐ
  // ABBA デッドロック（2 つの処理が互いに相手の持つロックを待つ状態）を解消する。リセット
  // ルートが依存している「生パスへのフォールバック」というロックキーの契約は変えない。
  // 【補足】Set で重複を除いてから sort() し、常に同じ順序で取得する。releases には解放関数を
  // 取得順に積み、releaseAll() は逆順に解放する。
  const sortedLockKeys = [
    ...new Set([
      initial.lockKey,
      expected,
      resolveManagedWorktreePath(expected),
    ]),
  ].sort();
  const heldLockKeys = new Set<string>();
  const releases: Array<() => void> = [];
  const releaseAll = () => {
    for (let i = releases.length - 1; i >= 0; i--) {
      releases[i]!();
    }
  };
  let handedOff = false;
  let handoffKey = initial.lockKey;
  try {
    for (const key of sortedLockKeys) {
      releases.push(await acquireWorktreeOwnershipOp(key));
      heldLockKeys.add(key);
    }
    // 【補足】ここからはアーカイブ処理と排他的に実行される。ロック待ちの間に状態が変わり得るため、
    // 事前分類（initial）の内容をロック内で取り直した latest と比較して再検証する。
    const task = archiveCoordinator.runExclusiveMany([sessionId], async () => {
      assertNotRetirementFenced(runtime.bridge, [sessionId]);
      const location = await service.getMaintainableSessionLocation(sessionId);
      if (location === 'archived') {
        throw new WorktreeRestoreUnavailableError(
          'Unarchive this session before restoring its worktree',
        );
      }
      if (location !== 'active') {
        throw new WorktreeRestoreUnavailableError(
          'Resolve active/archived session conflicts before restoring its worktree',
        );
      }
      const latest = await preclassifyWorktreeCleanup(
        service,
        sessionId,
        runtime.workspaceCwd,
        { worktreeRoot },
      );
      if (
        !latest ||
        latest.sidecarPath !== service.getWorktreeSessionPath(sessionId)
      ) {
        throw new WorktreeRestoreUnavailableError(
          'Snapshot restoration state changed',
        );
      }
      await assertRestoreCoordinates(latest);
      await assertNoConflictingWorktreeOwners(
        service,
        sessionId,
        latest.sidecarPath,
        expected,
        (otherId) => sessionLiveOnBridge(runtime.bridge, otherId),
      );
      if (
        latest.sidecar.slug !== initial.sidecar.slug ||
        latest.sidecar.originalCwd !== initial.sidecar.originalCwd ||
        latest.sidecar.workspaceCwd !== initial.sidecar.workspaceCwd
      ) {
        throw new WorktreeRestoreUnavailableError(
          'Snapshot restoration ownership changed',
        );
      }
      if (
        latest.otherStateSidecarDir !== undefined &&
        latest.sidecar.worktreeRemoved !== undefined
      ) {
        await finishInterruptedSnapshotMove(
          latest.otherStateSidecarDir,
          path.dirname(latest.sidecarPath),
          sessionId,
          latest.sidecar.worktreeRemoved.archiveKey,
        );
      }
      const selected = await selectWorktreeSnapshot({
        directory: path.dirname(latest.sidecarPath),
        sessionId,
        slug: latest.sidecar.slug,
        ...(latest.sidecar.worktreeRemoved
          ? { archiveKey: latest.sidecar.worktreeRemoved.archiveKey }
          : {}),
      });
      if (!selected) {
        throw new WorktreeRestoreUnavailableError(
          'The snapshot pair for this session is unavailable',
        );
      }
      // 【補足】リポジトリのハッシュ形式（sha1 なら 40 桁、sha256 なら 64 桁）を調べ、
      // スナップショットに記録された HEAD が省略形でない完全なコミット ID かを検証する。
      const objectFormat = (
        await runGit(latest.sidecar.originalCwd, [
          ...NO_EXEC_CONFIG,
          'rev-parse',
          '--show-object-format',
        ])
      ).trim();
      const hexLength =
        objectFormat === 'sha1' ? 40 : objectFormat === 'sha256' ? 64 : 0;
      if (
        hexLength === 0 ||
        !new RegExp(`^[0-9a-f]{${hexLength}}$`).test(selected.meta.headCommit)
      ) {
        throw new WorktreeRestoreUnavailableError(
          'Snapshot head is not a full object id for this repository',
        );
      }
      try {
        await runGit(latest.sidecar.originalCwd, [
          ...NO_EXEC_CONFIG,
          'cat-file',
          '-e',
          `${selected.meta.headCommit}^{commit}`,
        ]);
      } catch {
        throw new WorktreeRestoreUnavailableError(
          'The snapshot base commit is no longer present in the repository',
        );
      }

      // 【補足】復元先ディレクトリが既に存在するかで分岐する。
      // - 存在する: 排他マーカーが自セッションのものであることが前提。worktreeRemoved が無ければ
      //   既に復元済みとみなしそのまま返す。あれば中途半端な復元とみなし内容を検証する。
      // - 存在しない: worktree を新規作成してスナップショットを展開する。
      const existing = await stateAt(expected);
      let expectedBranch = '';
      if (existing) {
        if (!(await preservedMarkerMatches(sessionId, expected))) {
          throw new WorktreeRestoreUnavailableError(
            'The restore target does not have the exclusive session marker',
          );
        }
        if (!latest.sidecar.worktreeRemoved) {
          const canonicalKey = canonicalPathForTesting(expected);
          if (!heldLockKeys.has(canonicalKey)) {
            throw new WorktreeRestoreUnavailableError(
              'Restored worktree path changed while restoring',
            );
          }
          handoffKey = canonicalKey;
          return {
            session: latest.sidecar,
            branch: latest.sidecar.worktreeBranch,
            reconstructed: false,
          };
        }
        const current = await headAndBranch(expected);
        if (current.branch !== '' && current.branch !== selected.meta.branch) {
          throw new WorktreeRestoreUnavailableError(
            'Restored worktree branch does not match the selected snapshot',
          );
        }
        expectedBranch = current.branch;
        const firstExistingMatch = await verifyRestoredWorktreeSnapshot({
          worktreePath: expected,
          snapshotPath: selected.snapshotPath,
          meta: { ...selected.meta, branch: expectedBranch },
        });
        if (!firstExistingMatch) {
          throw new WorktreeRestoreUnavailableError(
            'Restored content does not match the selected snapshot',
          );
        }
      } else {
        const attach =
          latest.sidecar.worktreeRemoved !== undefined &&
          (await namedRefAtHead(
            latest.sidecar.originalCwd,
            selected.meta.branch,
            selected.meta.headCommit,
          ));
        assertNotRetirementFenced(runtime.bridge, [sessionId]);
        const created = await source.createUserWorktree(
          latest.sidecar.slug,
          selected.meta.headCommit,
          { detached: true },
        );
        if (!created.success || !created.worktree) {
          throw new WorktreeRestoreUnavailableError(
            created.error ?? 'Could not create the restore target',
          );
        }
        // The ref is attached only at the unchanged captured commit. It is
        // never reset, and a moved/inaccessible ref leaves a detached HEAD.
        // Re-canonicalize `expected` now that the directory exists so a
        // symlinked parent matches the newly created realpath.
        //
        // 日本語
        // ブランチ ref への接続は、取得時のコミットから変わっていない場合に限る。ref を
        // リセットすることは決してなく、ref が移動済み／アクセス不能なら detached HEAD のままにする。
        // ディレクトリが作成された今、`expected` を改めて正規化し、シンボリックリンクされた
        // 親ディレクトリでも新しく作られた実パス（realpath）と一致するようにする。
        // 【補足】canDiscardCreatedCheckout は「作成された worktree が想定パスと正確に一致する」場合のみ
        // true で、失敗時の巻き戻し（ディレクトリ削除）を許可する条件になる。
        const canDiscardCreatedCheckout =
          canonicalPathForTesting(created.worktree.path) ===
          canonicalPathForTesting(expected);
        let hasOwnershipMarker = false;
        try {
          let attachedBranch = false;
          if (
            attach &&
            (await namedRefAtHead(
              latest.sidecar.originalCwd,
              selected.meta.branch,
              selected.meta.headCommit,
            ))
          ) {
            // 【補足】ブランチへのチェックアウトを試み、失敗しても例外にせず false とする。
            // 成功後も HEAD・ブランチが想定どおりでなければ detached に戻す。
            attachedBranch = await source
              .checkoutBranchInCheckout(expected, selected.meta.branch, {
                noOverwriteIgnore: true,
              })
              .then(
                () => true,
                () => false,
              );
            if (attachedBranch) {
              const afterBranch = await headAndBranch(expected);
              if (
                afterBranch.head !== selected.meta.headCommit ||
                (afterBranch.branch !== '' &&
                  afterBranch.branch !== selected.meta.branch)
              ) {
                await runGit(expected, [
                  ...NO_EXEC_CONFIG,
                  'checkout',
                  '--detach',
                  selected.meta.headCommit,
                ]);
                attachedBranch = false;
              } else if (afterBranch.branch !== selected.meta.branch) {
                attachedBranch = false;
              }
            }
          }
          expectedBranch = attachedBranch ? selected.meta.branch : '';
          await restoreWorktreeSnapshot(
            selected.snapshotPath,
            expected,
            selected.meta,
          );
          // Verify restored content/HEAD before claiming the directory with
          // the exclusive marker so a first-pass mismatch cleanly rolls back
          // the newly created checkout instead of stranding retries.
          //
          // 日本語
          // 排他マーカーでディレクトリを確保する前に、復元した内容と HEAD を検証する。こうすると
          // 初回の不一致時に新規作成したチェックアウトをきれいに巻き戻せ、再試行が行き詰まらない。
          const firstCreatedMatch = await verifyRestoredWorktreeSnapshot({
            worktreePath: expected,
            snapshotPath: selected.snapshotPath,
            meta: { ...selected.meta, branch: expectedBranch },
          });
          if (!firstCreatedMatch) {
            throw new WorktreeRestoreUnavailableError(
              'Restored content does not match the selected snapshot',
            );
          }
          options.assertRuntimeGenerationOpen?.();
          assertNotRetirementFenced(runtime.bridge, [sessionId]);
          if (!(await preservedMarkerMatches(sessionId, expected))) {
            await createWorktreeSessionMarkerExclusive(expected, sessionId);
          }
          hasOwnershipMarker = true;
        } catch (error) {
          // Only an exactly identified new target may be rolled back. Once
          // ownership is established, the existing partial-restore verifier
          // must decide whether it can recover; this is not a general delete.
          //
          // 日本語
          // 巻き戻し（削除）してよいのは、正確に特定できた新規作成ターゲットだけである。いったん
          // 所有権（マーカー）が確立したら、回復可能かどうかは既存の部分復元検証処理が判断する。
          // これは汎用的な削除処理ではない。
          // 【補足】マーカーが「missing」と確認できた場合にのみ削除し、`git worktree prune` で
          // git 側の worktree 登録も掃除する。元のエラーと後片付けのエラーは AggregateError にまとめる。
          if (canDiscardCreatedCheckout && !hasOwnershipMarker) {
            let markerMissing = false;
            try {
              markerMissing =
                (await readWorktreeSessionMarkerStrict(expected)).state ===
                'missing';
            } catch (markerError) {
              throw new AggregateError(
                [error, markerError],
                'Could not verify ownership before cleaning up the restore target',
              );
            }
            if (markerMissing) {
              try {
                await fs.rm(expected, { recursive: true, force: true });
                await runGit(latest.sidecar.originalCwd, [
                  ...NO_EXEC_CONFIG,
                  'worktree',
                  'prune',
                ]).catch(() => undefined);
              } catch (cleanupError) {
                throw new AggregateError(
                  [error, cleanupError],
                  'Could not clean up the newly created restore target',
                );
              }
            }
          }
          throw error;
        }
      }
      // 【補足】サイドカーへ書き込む直前に、ランタイム世代が閉じていないか（ワークスペースの
      // 再起動・削除が起きていないか）を確認し、内容を再検証する（二段階検証）。
      options.assertRuntimeGenerationOpen?.();
      const secondMatch = await verifyRestoredWorktreeSnapshot({
        worktreePath: expected,
        snapshotPath: selected.snapshotPath,
        meta: { ...selected.meta, branch: expectedBranch },
      });
      if (!secondMatch) {
        throw new WorktreeRestoreUnavailableError(
          'Restored content changed before binding',
        );
      }
      options.assertRuntimeGenerationOpen?.();
      assertNotRetirementFenced(runtime.bridge, [sessionId]);
      if (!(await preservedMarkerMatches(sessionId, expected))) {
        throw new WorktreeRestoreUnavailableError(
          'The restore target does not have the exclusive session marker',
        );
      }
      const canonicalKey = canonicalPathForTesting(expected);
      if (!heldLockKeys.has(canonicalKey)) {
        throw new WorktreeRestoreUnavailableError(
          'Restored worktree path changed while restoring',
        );
      }
      // 【補足】サイドカーを「worktree あり」の状態に更新する。スプレッド構文 `...` で既存値を
      // コピーしてから一部を上書きし、delete で worktreeRemoved フィールドを取り除く。
      // 書き込み後に読み戻して、ディスク上の状態が期待どおりかを最終確認する。
      const session = {
        ...latest.sidecar,
        worktreePath: canonicalKey,
        worktreeBranch: expectedBranch,
      };
      delete session.worktreeRemoved;
      await writeWorktreeSession(latest.sidecarPath, session);
      const persisted = await readWorktreeSessionForBinding(latest.sidecarPath);
      if (
        !persisted ||
        persisted.worktreeBranch !== expectedBranch ||
        Boolean(persisted.worktreeRemoved)
      ) {
        throw new WorktreeRestoreUnavailableError(
          'Restored binding failed its final state check',
        );
      }
      handoffKey = canonicalKey;
      return { session, branch: expectedBranch, reconstructed: !existing };
    });
    // 【補足】後続のセッション読み込みにロック解放を引き渡す場合は handedOff=true として、
    // finally での解放をスキップする（読み込み完了まで worktree を保護し続けるため）。
    const binding = await task;
    if (options.handoffWorktreeOwnership) {
      options.handoffWorktreeOwnership({
        worktreeKey: handoffKey,
        release: releaseAll,
      });
      handedOff = true;
    }
    return binding;
  } finally {
    if (!handedOff) {
      releaseAll();
    }
  }
}

// 【補足】サイドカーを厳格に読み、有効な場合のみその内容を返す（不正・欠落なら undefined）。
async function readWorktreeSessionForBinding(
  filePath: string,
): Promise<WorktreeSession | undefined> {
  const result = await readWorktreeSessionStrict(filePath);
  if (result.state !== 'valid') return undefined;
  return result.session;
}
