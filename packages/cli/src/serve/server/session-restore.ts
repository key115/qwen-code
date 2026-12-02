/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 保存済みセッションを復元（`POST /session/:id/load` と `/resume`）する中核処理。
// - restoreSessionCore(): HTTP の req/res に依存しない復元本体。serve/routes/session.ts のルート、
//   serve/server.ts、serve/run-qwen-serve.ts（プロセス内呼び出し）から使われる。
// - reconcileRestoredSessionWorktree(): ブリッジで復元した後、セッションの worktree サイドカーに
//   記録された git worktree へ作業ディレクトリ（cwd）を付け直し、所有権を検証する。
// - 主な登場人物: ブリッジ（acp-session-bridge.ts。子プロセスのエージェントとの ACP 接続を管理）、
//   サイドカー（セッションごとの worktree 情報 JSON）、worktree マーカー（worktree 内の所有セッション記録）、
//   所有権ロック（worktree-ownership-op.ts）、アーカイブコーディネーター（session-archive.ts）。
// - 「legacy サイドカー」は workspaceCwd を持たない旧形式で、ベストエフォートで扱い、ロックを取らない。
//   「strict（Part 4A）サイドカー」は workspaceCwd を持つ新形式で、所有権を厳密に検証する。
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  GitWorktreeService,
  readWorktreeSessionMarkerStrict,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { readSessionBranchSidecar } from '@qwen-code/qwen-code-core/services/session-branch-sidecar.js';
import {
  isReservedStandaloneSessionSource,
  readLoadableLiveConversationMetadata,
} from '../../runtime/live-session-source.js';
import { AGENT_SESSION_SOURCE_TYPE } from '../../runtime/agent-session-source.js';
import {
  SessionNotFoundError,
  type BridgeRestoredSession,
} from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  assertSessionRestorable,
  resolveSessionIdForRestore,
  type SessionArchiveCoordinator,
} from './session-archive.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import {
  isWorktreePathInManagedRoots,
  readRuntimeWorktreeRoot,
  resolveRuntimeWorktreeRootSetting,
} from './worktree-root.js';
import { WorktreeRestoreUnavailableError } from './worktree-restore-errors.js';
import {
  WorktreeMarkerMissingError,
  WorktreeResetInterruptedError,
  WorktreeSessionSupersededError,
} from './worktree-reset-errors.js';
import {
  readRecentPromptTerminals,
  reconcileDanglingPromptTerminals,
  withPromptTerminals,
} from '../prompt-terminal-ledger.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import type {
  RequestedSessionIdAdmission,
  RequestedSessionIdReservation,
} from '../session-id-admission.js';

/**
 * Key for the worktree ownership lock (`acquireWorktreeOwnershipOp`) of a
 * sidecar's recorded checkout, by the rule stated in
 * `server/worktree-ownership-op.ts`: for a checkout that resolves, it gives
 * the same key as the reset route's `realTarget` and the orphan cleanup's
 * `canonicalPath`, and the restore compares it with its own `realTarget`. A
 * path that does not resolve falls back to the raw sidecar path, and the
 * restore never attests it.
 *
 * 日本語
 * サイドカーに記録されたチェックアウト（worktree）に対する worktree 所有権ロック
 * （`acquireWorktreeOwnershipOp`）のキー。`server/worktree-ownership-op.ts` に記載の規則に従う:
 * 解決できるチェックアウトについては、リセットルートの `realTarget` や孤立 worktree 掃除の `canonicalPath` と
 * 同じキーを返し、復元処理は自身の `realTarget` とこれを比較する。解決できないパスは生のサイドカーパスに
 * フォールバックし、復元処理がそれを証明（attest）することは決してない。
 * 【補足】realpathSync はシンボリックリンクを解決した実パスを返す（存在しなければ例外）。
 */
function ownershipLockKeyForWorktree(recordedPath: string): string {
  try {
    return fs.realpathSync(recordedPath);
  } catch {
    return recordedPath;
  }
}

export const ownershipLockKeyForWorktreeForTesting =
  ownershipLockKeyForWorktree;

/**
 * Refuses a restore whose worktree checks would act on a checkout this
 * request does not hold the ownership lock for: a reset of that checkout
 * could move its ownership, or roll back its supersede link, while the
 * restore reads it. A plain error, so the restore fails closed (500) like
 * the untyped integrity failures there; a later restore re-reads the sidecar
 * and takes the right lock.
 *
 * 日本語
 * このリクエストが所有権ロックを保持していないチェックアウトに対して worktree の検査を行おうとする復元を
 * 拒否する: そのチェックアウトがリセットされると、復元処理が読んでいる最中に所有権が移ったり、
 * supersede（置き換え）のリンクが巻き戻されたりし得るため。型なしの通常エラーとし、そこにある他の型なしの
 * 整合性エラーと同様に安全側に倒して失敗（500）させる。後の復元はサイドカーを読み直し、正しいロックを取る。
 */
function assertWorktreeOwnershipLockHeld(
  heldKey: string | undefined,
  checkoutKey: string,
): void {
  if (heldKey !== checkoutKey) {
    throw new Error(
      'Worktree ownership lock does not cover the restored checkout',
    );
  }
}

// 【補足】reconcileRestoredSessionWorktree() への入力。restoreSessionCore() が組み立てて渡す。
interface ReconcileRestoredSessionWorktreeInput {
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  /** Canonical id the bridge registered the restored entry under. （ブリッジが復元エントリを登録した正規化済みのセッション ID。） */
  sessionId: string;
  /**
   * Persisted spelling of the id: the sidecar is keyed by it and any
   * worktree marker present must name it.
   *
   * 日本語
   * ID の永続化時の表記: サイドカーはこの表記をキーにしており、worktree マーカーが存在するなら
   * この ID を記録していなければならない。
   * 【補足】sessionId（正規化済み）と大文字小文字などの表記が異なり得る。
   */
  restoredStorageSessionId: string;
  /**
   * The bridge's restore result; `currentCwd`, `worktree` and
   * `worktreeState` are updated in place.
   *
   * 日本語
   * ブリッジの復元結果。`currentCwd`、`worktree`、`worktreeState` はこのオブジェクト上で直接更新される。
   */
  session: BridgeRestoredSession;
  /** Must match whether the bridge restore was asked to defer its question. （ブリッジの復元で質問の保留を要求したかどうかと一致させること。） */
  deferRestoreAskUserQuestionPrompt: boolean;
  /**
   * Key of the ownership lock the caller holds, or `undefined` when it took
   * none. The non-legacy checks refuse a checkout this key does not cover.
   *
   * 日本語
   * 呼び出し元が保持している所有権ロックのキー。ロックを取っていなければ `undefined`。legacy でない検査は、
   * このキーがカバーしないチェックアウトを拒否する。
   */
  heldWorktreeOwnershipLockKey: string | undefined;
  /**
   * Whether the child is holding automatic work until this restore relocates
   * it. Armed only when the sidecar was still strict in the read under the
   * ownership lock; a hold left without a strict reconciliation can never be
   * released, so a later downgrade fails closed.
   *
   * 日本語
   * この復元が cwd を付け替えるまで、子プロセス（エージェント）が自動作業を保留しているかどうか。
   * 所有権ロック下での読み取り時点でサイドカーがまだ strict だった場合にのみ有効化される。strict な
   * 整合処理なしに残された保留は決して解除できないため、後からサイドカーが格下げされた場合は安全側に倒して失敗させる。
   */
  automaticWorkDeferred: boolean;
  /** Checked just before the session is marked `persisted-v1`. （セッションに `persisted-v1` を付ける直前に検査する、ランタイム世代が開いているかの確認関数。） */
  assertRuntimeGenerationOpen: (() => void) | undefined;
  /**
   * Releases the restored session, discarding a deferred question first;
   * awaited before any failure is rethrown.
   *
   * 日本語
   * 復元したセッションを解放する（保留中の質問があれば先に破棄する）。失敗を再スローする前に必ず await される。
   */
  cleanupRestoredSession: () => Promise<void>;
  daemonLog: DaemonLogger | undefined;
}

/**
 * Re-attaches a restored session to the worktree its sidecar records,
 * after the bridge restore and before the response.
 *
 * A legacy sidecar (no recorded workspace) is best-effort and never earns
 * `persisted-v1`: a sidecar that fails validation, or a relocation that
 * throws, is logged and leaves the worktree unattached, but a checkout
 * marker that names another session or reads `invalid` fails the restore.
 * Any other sidecar must prove ownership: one that reads `invalid` always
 * fails, every failure releases the session and rethrows, and success
 * marks the session `persisted-v1` except in the one shape explained at
 * `hasUnlocatedRestoredPrompt`. When the deferred automatic-work hold is
 * installed — the read under the ownership lock saw a strict sidecar — the
 * sidecar must remain strict until reconciliation; it cannot become a
 * missing or legacy sidecar.
 *
 * The caller owns three things, as `restoreSessionHandler` does:
 * - The worktree ownership lock (`acquireWorktreeOwnershipOp`), taken when
 *   its own read before the bridge restore finds a sidecar that records
 *   its workspace, and held across the bridge restore and this call. Its
 *   key is passed in as `heldWorktreeOwnershipLockKey`: a sidecar that was
 *   missing, legacy or `invalid` at that earlier read, or that now names a
 *   different checkout, reaches the non-legacy checks without this
 *   checkout's lock and is refused there.
 * - A deferred restore question: fired only after this call returns, and
 *   discarded by `cleanupRestoredSession`.
 * - Live-conversation runtimes: they skip this call, and the caller places
 *   the restored entry in its isolated conversation directory instead.
 *
 * 日本語
 * ブリッジによる復元の後、レスポンスを返す前に、復元したセッションをサイドカーが記録している worktree へ
 * 再接続する。
 *
 * legacy サイドカー（ワークスペースの記録なし）はベストエフォートで、`persisted-v1` を得ることはない:
 * 検証に失敗したサイドカーや例外を投げた cwd 移動はログに記録して worktree 未接続のままにするが、
 * チェックアウトのマーカーが別セッションを指している、または `invalid` と読める場合は復元を失敗させる。
 * それ以外のサイドカーは所有権を証明しなければならない: `invalid` と読めるものは常に失敗し、あらゆる失敗は
 * セッションを解放して再スローし、成功時は `hasUnlocatedRestoredPrompt` で説明する 1 つの形を除いて
 * セッションに `persisted-v1` を付ける。自動作業の保留が設定されている場合（所有権ロック下の読み取りで
 * strict なサイドカーを見た場合）、サイドカーは整合処理まで strict のままでなければならず、欠落や legacy に
 * なってはならない。
 *
 * 呼び出し元は `restoreSessionHandler` と同様に次の 3 つを担う:
 * - worktree 所有権ロック（`acquireWorktreeOwnershipOp`）: ブリッジ復元前の自身の読み取りでワークスペースを
 *   記録したサイドカーが見つかった場合に取得し、ブリッジ復元とこの呼び出しの間ずっと保持する。そのキーは
 *   `heldWorktreeOwnershipLockKey` として渡される: 先の読み取り時点で欠落・legacy・`invalid` だった
 *   サイドカーや、現在は別のチェックアウトを指すサイドカーは、そのチェックアウトのロックなしに
 *   legacy でない検査に到達し、そこで拒否される。
 * - 保留された復元時の質問: この呼び出しが戻った後にのみ発火し、`cleanupRestoredSession` で破棄される。
 * - ライブ会話（live-conversation）ランタイム: この呼び出しをスキップし、呼び出し元が代わりに復元エントリを
 *   隔離された会話ディレクトリに配置する。
 *
 * 【補足】大まかな分岐:
 * 1. 自動作業保留中なのにサイドカーが strict でなくなっていたら失敗。
 * 2. legacy サイドカー（valid かつ workspaceCwd なし）: ワークスペース内に収まっているか検証し、
 *    OK なら cwd を移して worktree 情報を設定（失敗は警告ログのみ）。
 * 3. strict サイドカー（missing 以外）: ロック保持・supersede・スナップショット保持状態・ワークスペース一致・
 *    包含・マーカー所有権を順に検証し、cwd を移して `persisted-v1` を付ける。失敗時はセッションを解放して再スロー。
 * 4. サイドカーが missing なら何もしない（worktree を使わないセッション）。
 */
async function reconcileRestoredSessionWorktree({
  runtime,
  workspaceCwd,
  sessionId,
  restoredStorageSessionId,
  session,
  deferRestoreAskUserQuestionPrompt,
  heldWorktreeOwnershipLockKey,
  automaticWorkDeferred,
  assertRuntimeGenerationOpen,
  cleanupRestoredSession,
  daemonLog,
}: ReconcileRestoredSessionWorktreeInput): Promise<void> {
  const sidecarPath = createWorkspaceRuntimeSessionService(
    runtime,
  ).getWorktreeSessionPath(restoredStorageSessionId);
  const sidecarResult = await readWorktreeSessionStrict(sidecarPath);
  if (
    automaticWorkDeferred &&
    (sidecarResult.state !== 'valid' ||
      sidecarResult.session.workspaceCwd === undefined)
  ) {
    // The hold is installed only when the locked read saw a strict sidecar.
    // A record that degraded after that read leaves no strict reconciliation
    // to release it, so fail closed instead of handing back a session whose
    // automatic work can never resume. Legacy records that were never strict
    // under the lock keep the lock-free legacy path below.
    //
    // 日本語
    // 保留はロック下の読み取りで strict なサイドカーを見た場合にのみ設定される。その読み取り後に格下げされた
    // レコードには保留を解除する strict な整合処理が残らないので、自動作業が二度と再開できないセッションを
    // 返すのではなく、安全側に倒して失敗させる。ロック下で一度も strict でなかった legacy レコードは、
    // 下のロック不要の legacy 経路を通る。
    await cleanupRestoredSession();
    throw new Error('Worktree sidecar changed during restore');
  }
  if (
    sidecarResult.state === 'valid' &&
    sidecarResult.session.workspaceCwd === undefined
  ) {
    const sidecar = sidecarResult.session;
    let realTarget: string | undefined;
    let candidateRoots: string[] = [];
    let validationError: unknown;
    try {
      // 【補足】legacy 経路の検証: ワークスペースのルート（実パス）とリポジトリのトップレベルを許可ルートとし、
      // サイドカーの originalCwd がそのいずれかであること、worktreePath が管理対象の worktree ルート配下に
      // あること（パストラバーサル等の防止）を確認する。失敗しても例外にせず validationError に記録する。
      const workspaceRoots = [fs.realpathSync(workspaceCwd)];
      let repoTop: string | null = null;
      try {
        repoTop = await new GitWorktreeService(workspaceCwd).getRepoTopLevel();
      } catch {
        // Not a git repo or getRepoTopLevel unavailable.
        // git リポジトリではない、または getRepoTopLevel が利用できない場合（無視して続行）。
      }
      if (repoTop) {
        const realRepoTop = fs.realpathSync(repoTop);
        if (!workspaceRoots.includes(realRepoTop)) {
          workspaceRoots.push(realRepoTop);
        }
      }
      const parsedWorktreeRoot = readRuntimeWorktreeRoot(runtime);
      const realOriginalCwd = fs.realpathSync(sidecar.originalCwd);
      if (!workspaceRoots.includes(realOriginalCwd)) {
        throw new Error('legacy sidecar belongs to another workspace');
      }
      candidateRoots = workspaceRoots.map((root) =>
        path.join(root, ...parsedWorktreeRoot.segments),
      );
      realTarget = fs.realpathSync(sidecar.worktreePath);
      const contained = isWorktreePathInManagedRoots(
        realTarget,
        workspaceRoots,
        parsedWorktreeRoot,
      );
      if (!contained) {
        throw new Error('worktree sidecar path failed containment');
      }
    } catch (error) {
      validationError = error;
      realTarget = undefined;
    }
    if (realTarget) {
      try {
        const marker = await readWorktreeSessionMarkerStrict(realTarget);
        if (
          marker.state !== 'missing' &&
          (marker.state !== 'valid' ||
            marker.sessionId !== restoredStorageSessionId)
        ) {
          throw new Error('Worktree marker ownership is invalid');
        }
      } catch (error) {
        await cleanupRestoredSession();
        throw error;
      }
    }
    if (!realTarget) {
      daemonLog?.warn('worktree sidecar path failed containment', {
        sessionId,
        path: sidecar.worktreePath,
        error:
          validationError instanceof Error
            ? validationError.message
            : String(validationError),
      });
    } else {
      const worktree = {
        slug: sidecar.slug,
        path: realTarget,
        branch: sidecar.worktreeBranch,
        baseCommit:
          sidecar.worktreeBase || sidecar.originalHeadCommit || undefined,
        baseBranch: sidecar.originalBranch || undefined,
      };
      try {
        if (!session.hasActivePrompt) {
          await runtime.bridge.changeSessionCwd(sessionId, {
            path: worktree.path,
            allowedRoots: candidateRoots,
          });
          session.currentCwd = worktree.path;
        }
        runtime.bridge.setSessionWorktree(sessionId, worktree);
        session.worktree = worktree;
      } catch (restoreErr) {
        daemonLog?.warn('worktree restore failed on load/resume', {
          sessionId,
          worktreePath: worktree.path,
          error:
            restoreErr instanceof Error
              ? restoreErr.message
              : String(restoreErr),
        });
      }
    }
  } else if (sidecarResult.state !== 'missing') {
    try {
      if (sidecarResult.state !== 'valid') {
        throw new Error('Worktree sidecar is missing or invalid');
      }
      const sidecar = sidecarResult.session;
      // The ownership lock was keyed by the read before the bridge
      // restore. A sidecar that was missing, legacy or invalid then,
      // or that now names another checkout, reaches here without
      // this checkout's lock.
      //
      // 日本語
      // 所有権ロックはブリッジ復元前の読み取りをキーにして取得された。その時点で欠落・legacy・invalid だった
      // サイドカーや、現在は別のチェックアウトを指すサイドカーは、このチェックアウトのロックなしにここへ到達する。
      assertWorktreeOwnershipLockHeld(
        heldWorktreeOwnershipLockKey,
        ownershipLockKeyForWorktree(sidecar.worktreePath),
      );
      // For a Channel restore whose earlier read found a sidecar that
      // records its workspace, restoreSessionHandler already refused a
      // superseded sidecar under the ownership lock; every other restore
      // relies on this check. A superseded session is released and never
      // handed back, whatever path raced us here.
      //
      // 日本語
      // 先の読み取りでワークスペースを記録したサイドカーが見つかった Channel 復元については、restoreSessionHandler が
      // 既に所有権ロック下で supersede 済みのサイドカーを拒否している。それ以外の復元はすべてこの検査に頼る。
      // supersede（置き換え）されたセッションは、どの経路が競合してここに来たとしても、解放され決して返されない。
      if (sidecar.supersededBy !== undefined) {
        throw new WorktreeSessionSupersededError(
          restoredStorageSessionId,
          sidecar.supersededBy,
        );
      }
      if (sidecar.worktreeRemoved !== undefined) {
        throw new WorktreeRestoreUnavailableError(
          'This session has a retained worktree. Use /session/:id/worktree-restore to restore its snapshot.',
        );
      }
      const realWorkspace = fs.realpathSync(workspaceCwd);
      if (sidecar.workspaceCwd !== undefined) {
        let realSidecarWorkspace: string;
        try {
          realSidecarWorkspace = fs.realpathSync(sidecar.workspaceCwd);
        } catch {
          throw new Error(
            'Worktree sidecar workspace is missing or inaccessible',
          );
        }
        if (realSidecarWorkspace !== realWorkspace) {
          throw new Error('Worktree sidecar belongs to another workspace');
        }
      }
      const workspaceRoots = [realWorkspace];
      let repoTop: string | null = null;
      try {
        repoTop = await new GitWorktreeService(realWorkspace).getRepoTopLevel();
      } catch {
        // A missing repository makes containment validation fail below.
        // リポジトリが無い場合は、下の包含検証（containment）で失敗させる。
      }
      if (repoTop && repoTop !== realWorkspace) {
        workspaceRoots.push(fs.realpathSync(repoTop));
      }
      let realOriginalCwd: string;
      try {
        realOriginalCwd = fs.realpathSync(sidecar.originalCwd);
      } catch {
        throw new Error(
          'Worktree sidecar workspace is missing or inaccessible',
        );
      }
      if (!workspaceRoots.includes(realOriginalCwd)) {
        throw new Error('Worktree sidecar belongs to another workspace');
      }
      const parsedWorktreeRoot = readRuntimeWorktreeRoot(runtime);
      const candidateRoots = workspaceRoots.map((root) =>
        path.join(root, ...parsedWorktreeRoot.segments),
      );
      // Compared with the ownership lock key below, so it must keep the
      // rule stated in `server/worktree-ownership-op.ts`.
      //
      // 日本語
      // 下で所有権ロックのキーと比較するので、`server/worktree-ownership-op.ts` に記載の規則を守る必要がある。
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(sidecar.worktreePath);
      } catch {
        throw new Error('Worktree checkout is missing or inaccessible');
      }
      // Again on the path the checks below act on, in case the
      // checkout appeared since the key was derived from the raw path.
      //
      // 日本語
      // 下の検査が実際に作用するパスで再度確認する。キーを生のパスから導出した後にチェックアウトが
      // 出現した場合に備えるため。
      assertWorktreeOwnershipLockHeld(heldWorktreeOwnershipLockKey, realTarget);
      const contained = isWorktreePathInManagedRoots(
        realTarget,
        workspaceRoots,
        parsedWorktreeRoot,
      );
      if (!contained) {
        throw new Error('Worktree sidecar path failed containment');
      }
      const marker = await readWorktreeSessionMarkerStrict(realTarget);
      if (
        marker.state !== 'valid' ||
        marker.sessionId !== restoredStorageSessionId
      ) {
        // Interrupted-transfer classification: this session's sidecar
        // names the session it supersedes, the old session's sidecar
        // agrees, and the marker never moved (or was cleaned). The
        // transfer crashed between the sidecar rewrite and the
        // flip; the repair is retrying the reset.
        //
        // 日本語
        // 中断された引き継ぎ（transfer）の分類: このセッションのサイドカーが置き換え元のセッションを指し、旧セッションの
        // サイドカーもそれに同意しており、マーカーは移動していない（または消去された）。引き継ぎがサイドカーの書き換えと
        // マーカーの切り替えの間でクラッシュした状態であり、修復方法はリセットの再試行である。
        if (
          sidecar.supersedes !== undefined &&
          (marker.state === 'missing' ||
            (marker.state === 'valid' &&
              marker.sessionId === sidecar.supersedes))
        ) {
          const oldSidecar = await readWorktreeSessionStrict(
            createWorkspaceRuntimeSessionService(
              runtime,
            ).getWorktreeSessionPath(sidecar.supersedes),
          );
          if (
            oldSidecar.state === 'valid' &&
            oldSidecar.session.supersededBy === restoredStorageSessionId
          ) {
            // The other side of this handoff is the SUPERSEDED
            // session, so it must not ride the wire as
            // `replacementSessionId`: that key tells a caller to load
            // the id it carries, and the session being restored here
            // already is the replacement. The old id is diagnostic.
            //
            // 日本語
            // この引き継ぎの相手側は「置き換えられた（SUPERSEDED）」セッションなので、`replacementSessionId` として
            // 送ってはならない: そのキーは呼び出し元に「その ID をロードせよ」と伝えるものであり、ここで復元している
            // セッション自体が既に置き換え先である。旧 ID は診断用の情報に留める。
            daemonLog?.warn('worktree restore found an interrupted reset', {
              sessionId: restoredStorageSessionId,
              supersedesSessionId: sidecar.supersedes,
            });
            throw new WorktreeResetInterruptedError(restoredStorageSessionId);
          }
        }
        if (marker.state === 'missing') {
          throw new WorktreeMarkerMissingError(restoredStorageSessionId);
        }
        throw new Error('Worktree marker ownership is invalid');
      }
      const worktree = {
        slug: sidecar.slug,
        path: realTarget,
        branch: sidecar.worktreeBranch,
        baseCommit:
          sidecar.worktreeBase || sidecar.originalHeadCommit || undefined,
        baseBranch: sidecar.originalBranch || undefined,
      };
      // A parked deferred restore prompt reads inactive here by
      // design (the bridge's restore response excludes it), so the
      // deferred shape still reaches the relocating branch and earns
      // its attestation. A genuinely active session refuses the
      // relocation instead of being moved under its prompt.
      //
      // A restore that never asked for the deferral still reports an
      // active prompt when `restoreAskUserQuestion` is on: the bridge
      // fires the re-hung question during the cold restore, and that
      // response carries no `currentCwd`. Relocating it is impossible
      // (`changeSessionCwd` chains onto the prompt queue and refuses
      // while a prompt is live), and failing closed would kill the
      // session the caller just recovered — inside a checkout a
      // non-suppressed restore lets the child place itself in. Keep
      // the pre-4B outcome for that one shape: worktree metadata
      // without the attestation this restore cannot earn.
      //
      // 日本語
      // 保留された復元時プロンプトは、設計上ここでは非アクティブと読める（ブリッジの復元レスポンスはそれを
      // 除外する）。そのため保留の形でも cwd を移す分岐に到達し、証明（attestation）を得られる。本当にアクティブな
      // セッションは、プロンプト実行中に移動させられるのではなく、移動を拒否する。
      //
      // 保留を要求しなかった復元でも、`restoreAskUserQuestion` が有効だとアクティブなプロンプトを報告する:
      // ブリッジがコールド復元中に再提示した質問を発火し、そのレスポンスには `currentCwd` が含まれない。
      // それを移動するのは不可能で（`changeSessionCwd` はプロンプトキューに連結され、プロンプト実行中は拒否する）、
      // 安全側に倒して失敗させると、呼び出し元が今まさに回復したセッションを殺してしまう — 抑止されていない復元では
      // 子プロセスが自分で配置できるチェックアウトの中にいるのに。その 1 つの形についてのみ 4B 以前の結果を保つ:
      // この復元が得られない証明なしで、worktree のメタデータだけを設定する。
      const hasUnlocatedRestoredPrompt =
        session.hasActivePrompt &&
        !session.attached &&
        session.currentCwd === undefined &&
        !deferRestoreAskUserQuestionPrompt;
      if (hasUnlocatedRestoredPrompt) {
        runtime.bridge.setSessionWorktree(sessionId, worktree);
        session.worktree = worktree;
      } else {
        if (session.hasActivePrompt) {
          if (session.currentCwd !== realTarget) {
            throw new Error('Active session is outside its worktree');
          }
        } else {
          const changed = await runtime.bridge.changeSessionCwd(sessionId, {
            path: realTarget,
            allowedRoots: candidateRoots,
          });
          if (changed.newCwd !== realTarget) {
            throw new Error('Worktree relocation was rejected');
          }
          session.currentCwd = changed.newCwd;
        }
        runtime.bridge.setSessionWorktree(sessionId, worktree);
        assertRuntimeGenerationOpen?.();
        session.worktree = worktree;
        session.worktreeState = 'persisted-v1';
      }
    } catch (restoreErr) {
      daemonLog?.warn('worktree integrity validation failed', {
        sessionId: session.sessionId,
        error:
          restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
      });
      await cleanupRestoredSession();
      throw restoreErr;
    }
  }
}

// 【補足】スナップショット復元（session-worktree-restore.ts）から通常の復元へ引き渡す所有権ロック。
// worktreeKey はロックのキー、release はロック解放関数。
export interface WorktreeRestoreHandoff {
  worktreeKey: string;
  release: () => void;
}

// 【補足】復元結果。判別可能なユニオン型（kind で分岐）で、cancelled は呼び出し元が途中で離脱した場合。
export type SessionRestoreResult =
  | { kind: 'restored'; session: BridgeRestoredSession }
  | { kind: 'cancelled' };

/**
 * The restore half of `POST /session/:id/load` and `/resume`, from the
 * restore admission through the worktree reconcile, the deferred question
 * and the response payload — with no `req`/`res` in sight, so an in-process
 * caller can restore a session too. The route keeps parsing, the
 * virtual-subagent and legacy standalone branches, redaction and error
 * mapping; typed errors propagate unchanged so both callers classify them
 * the same way.
 *
 * The reservation and the worktree ownership lock are taken and released
 * here, and every read that depends on them stays inside that window.
 *
 * 日本語
 * `POST /session/:id/load` と `/resume` の「復元」部分。復元の受け入れ（admission）から worktree の整合、
 * 保留された質問、レスポンスのペイロードまでを担い、`req`/`res` を一切扱わないので、プロセス内の呼び出し元も
 * セッションを復元できる。ルート側にはパラメータ解析、仮想サブエージェントと legacy スタンドアロンの分岐、
 * 秘匿化（redaction）、エラーの対応付けが残る。型付きエラーはそのまま伝播するので、両方の呼び出し元が同じように分類できる。
 *
 * 予約（reservation）と worktree 所有権ロックはここで取得・解放され、それらに依存する読み取りはすべてその期間内に収まる。
 *
 * 【補足】処理の流れ:
 * 1. セッション ID の予約（同じ ID の同時復元を防ぐ）。
 * 2. アーカイブの共有レーン内で: 永続化 ID の解決 → 復元可能か検査 → メタデータ読み込み →
 *    サイドカーの事前読み取りで所有権ロックの要否を判断 → ロック取得とロック下での再読み取り →
 *    ブリッジで load/resume → ライブ会話なら隔離ディレクトリへ移動 → 未完了プロンプトの整合。
 * 3. クライアントが切断していればセッションを解放して cancelled を返す。
 * 4. reconcileRestoredSessionWorktree() で worktree に再接続し、ブランチ起点コミットを補完。
 * 5. 保留した質問を発火し、レスポンスにプロンプト終端情報を付けて返す。
 * 6. finally で予約とロックを必ず解放する。
 */
export async function restoreSessionCore(options: {
  action: 'load' | 'resume';
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  sessionId: string;
  /** Already-held ownership from the immediately preceding snapshot restore. （直前に行ったスナップショット復元から引き継いだ、保持済みの所有権ロック。） */
  worktreeRestoreHandoff?: WorktreeRestoreHandoff;
  archiveCoordinator: SessionArchiveCoordinator;
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
  assertRuntimeGenerationOpen: (() => void) | undefined;
  daemonLog: DaemonLogger | undefined;
  materializeLiveConversationDirectory:
    | ((sessionId: string) => Promise<string>)
    | undefined;
  historyPageSize: number | undefined;
  liveReplayMode: 'full' | 'summary' | undefined;
  compactedReplayMode: 'full' | 'summary' | undefined;
  clientId: string | undefined;
  approvalMode: ApprovalMode | undefined;
  restoreSource: { sourceType?: string; sourceId?: string };
  /** True once the caller no longer wants the result (HTTP: `!res.writable`). （呼び出し元が結果を不要とした時点で true を返す。HTTP では `!res.writable`＝クライアント切断。） */
  isCancelled: () => boolean;
  /** HTTP telemetry sink; an in-process caller has none. （HTTP テレメトリ用の通知先。プロセス内の呼び出し元は持たない。） */
  onWorkspaceResolved?: (workspaceCwd: string) => void;
}): Promise<SessionRestoreResult> {
  const {
    action,
    runtime,
    workspaceCwd,
    sessionId,
    worktreeRestoreHandoff,
    archiveCoordinator,
    requestedSessionIdAdmission,
    assertRuntimeGenerationOpen,
    daemonLog,
    materializeLiveConversationDirectory,
    historyPageSize,
    liveReplayMode,
    compactedReplayMode,
    clientId,
    approvalMode,
    restoreSource,
    isCancelled,
    onWorkspaceResolved,
  } = options;
  let sessionIdReservation: RequestedSessionIdReservation | undefined;
  let restoredStorageSessionId = sessionId;
  let suppressWorktreeContextRestore = false;
  let deferRestoreAskUserQuestionPrompt = false;
  let deferAutomaticWorkUntilCwdRestore = false;
  let releaseWorktreeRestore = worktreeRestoreHandoff?.release;
  let heldWorktreeOwnershipLockKey = worktreeRestoreHandoff?.worktreeKey;
  try {
    if (!isInternalWorkspaceRuntime(runtime)) {
      sessionIdReservation = requestedSessionIdAdmission.reserveRestore(
        sessionId,
        {
          bridge: runtime.bridge,
          workspaceCwd,
          workspaceId: runtime.workspaceId,
        },
      );
    }
    // The coordinator canonicalizes lock keys (every case variant of a
    // caller id contends on one key), so the request spelling alone
    // covers the raw-spelled batch delete/archive/unarchive locks.
    //
    // 日本語
    // コーディネーターはロックキーを正規化する（呼び出し元 ID の大文字小文字の違いはすべて 1 つのキーで競合する）ので、
    // リクエストの表記だけで、生の表記を使う一括削除／アーカイブ／アーカイブ解除のロックをカバーできる。
    const session = await runWithWorkspaceRuntimeStorage(runtime, () =>
      archiveCoordinator.runSharedMany([sessionId], async () => {
        const sessionService = createWorkspaceRuntimeSessionService(runtime);
        const persistedSessionId = await resolveSessionIdForRestore(
          sessionService,
          sessionId,
        );
        if (persistedSessionId) {
          restoredStorageSessionId = persistedSessionId;
        } else if (isInternalWorkspaceRuntime(runtime)) {
          throw new SessionNotFoundError(sessionId);
        }
        const location = await assertSessionRestorable(
          workspaceCwd,
          restoredStorageSessionId,
          sessionId,
          runtime.sessionRuntimeBaseDir,
          resolveRuntimeWorktreeRootSetting(runtime),
        );
        if (location === undefined && isInternalWorkspaceRuntime(runtime)) {
          throw new SessionNotFoundError(sessionId);
        }
        // Recover the persisted parent lineage so the restored live entry
        // reports it (the bridge otherwise creates the entry without it, and
        // status calls would show a restored sub-session as top-level).
        //
        // 日本語
        // 永続化された親子関係（lineage）を復元し、復元したライブエントリがそれを報告するようにする（そうしないと
        // ブリッジは親情報なしでエントリを作り、ステータス呼び出しで復元したサブセッションがトップレベルとして表示される）。
        const metadata =
          runtime.provenance === 'live-conversation'
            ? await readLoadableLiveConversationMetadata(
                restoredStorageSessionId,
                sessionService,
              )
            : await sessionService.readCreationMetadata(
                restoredStorageSessionId,
              );
        // The reserved standalone source is hidden only on the internal
        // Conversations runtime. Ordinary workspace restores keep
        // loading legacy transcripts that happen to carry the reserved
        // source string — create-side admission already blocks new ones,
        // so every such transcript on an ordinary store predates the
        // gate and must not become unreachable.
        //
        // 日本語
        // 予約済みのスタンドアロンソースは、内部の Conversations ランタイムでのみ隠される。通常のワークスペースの
        // 復元では、たまたま予約済みのソース文字列を持つ legacy トランスクリプトの読み込みを続ける — 作成側の受け入れ
        // 処理が新規作成を既にブロックしているので、通常ストア上のそうしたトランスクリプトはすべてそのゲート導入以前の
        // ものであり、到達不能にしてはならない。
        if (
          metadata === undefined ||
          (isInternalWorkspaceRuntime(runtime) &&
            isReservedStandaloneSessionSource(metadata))
        ) {
          throw new SessionNotFoundError(sessionId);
        }
        const {
          sourceType: _reservedSourceType,
          sourceId: _reservedSourceId,
          ...metadataWithoutSource
        } = metadata;
        // Agent-source sessions strip their source on restore as well:
        // the restore is a person reading history, and the admission gate
        // in acpAgent refuses `sourceType: 'agent'` materialisation with
        // no live run behind it — keeping the source would make a finished
        // agent's transcript unopenable while it stays listed.
        //
        // 日本語
        // エージェントソースのセッションも復元時にソースを取り除く: 復元は人が履歴を読む行為であり、acpAgent の
        // 受け入れゲートは実行中のランがない `sourceType: 'agent'` の実体化を拒否する — ソースを残すと、終了した
        // エージェントのトランスクリプトが一覧には出るのに開けなくなってしまう。
        // 【補足】上の分割代入で sourceType / sourceId を取り出し、残りを metadataWithoutSource に入れている
        // （`_` 始まりの変数は未使用であることを示す慣習）。
        const restoreMetadata =
          (!isInternalWorkspaceRuntime(runtime) &&
            isReservedStandaloneSessionSource(metadata)) ||
          metadata.sourceType === AGENT_SESSION_SOURCE_TYPE
            ? metadataWithoutSource
            : metadata;
        const hasPersistedSource =
          'sourceType' in restoreMetadata &&
          restoreMetadata.sourceType !== undefined;
        const restoreRequestMetadata = {
          ...restoreMetadata,
          ...(hasPersistedSource || isInternalWorkspaceRuntime(runtime)
            ? {}
            : restoreSource),
        };
        const isChannelRestore =
          restoreRequestMetadata.sourceType === 'channel';
        // 【補足】isPart4AWorktreeRestore: ワークスペースを記録した strict サイドカーを持ち、所有権ロックが必要な復元か。
        // part4AWorktreeKey: そのロックのキー。
        let isPart4AWorktreeRestore = false;
        let part4AWorktreeKey: string | undefined;
        if (runtime.provenance !== 'live-conversation') {
          const sidecarBeforeRestore = await readWorktreeSessionStrict(
            sessionService.getWorktreeSessionPath(restoredStorageSessionId),
          );
          if (isChannelRestore) {
            // The superseded decision is deliberately NOT taken here:
            // this pre-read only supplies the ownership lock's key, and a
            // transfer that rolls back between the two would make this
            // route redirect the caller to a replacement the same daemon
            // is about to delete. It is re-read under the lock below.
            //
            // 日本語
            // supersede の判断は意図的にここでは行わない: この事前読み取りは所有権ロックのキーを得るためだけのもので、
            // 2 回の読み取りの間に引き継ぎが巻き戻されると、このルートは同じデーモンが削除しようとしている置き換え先へ
            // 呼び出し元をリダイレクトしてしまう。下でロック下で読み直す。
            suppressWorktreeContextRestore = !(
              sidecarBeforeRestore.state === 'valid' &&
              sidecarBeforeRestore.session.workspaceCwd === undefined
            );
          }
          // The ownership validation in reconcileRestoredSessionWorktree
          // runs for every non-live restore, and the reset route is
          // public, so the lock cannot be Channel-only: a source-less
          // restore would otherwise attest exclusive ownership while a
          // transfer moves it. Legacy sidecars (no recorded workspace)
          // validate on the legacy path and stay lock-free.
          //
          // 日本語
          // reconcileRestoredSessionWorktree の所有権検証はライブでないすべての復元で実行され、リセットルートは公開
          // されているので、ロックを Channel 専用にはできない: さもないとソースなしの復元が、引き継ぎで所有権が移動して
          // いる最中に排他的所有権を証明してしまう。legacy サイドカー（ワークスペースの記録なし）は legacy 経路で検証し、ロックは取らない。
          isPart4AWorktreeRestore =
            sidecarBeforeRestore.state === 'valid' &&
            sidecarBeforeRestore.session.workspaceCwd !== undefined;
          if (
            isPart4AWorktreeRestore &&
            sidecarBeforeRestore.state === 'valid'
          ) {
            part4AWorktreeKey = ownershipLockKeyForWorktree(
              sidecarBeforeRestore.session.worktreePath,
            );
          }
        } else {
          suppressWorktreeContextRestore = isChannelRestore;
        }
        if (worktreeRestoreHandoff) {
          if (!isPart4AWorktreeRestore || part4AWorktreeKey === undefined) {
            throw new Error(
              'Restored worktree binding changed before session load',
            );
          }
          assertWorktreeOwnershipLockHeld(
            worktreeRestoreHandoff.worktreeKey,
            part4AWorktreeKey,
          );
        }
        const canDeferRestoreQuestion =
          runtime.bridge.fireDeferredRestoreAskUserQuestionPrompt !==
            undefined &&
          runtime.bridge.discardDeferredRestoreAskUserQuestionPrompt !==
            undefined;
        // The pre-read only decides whether to take the ownership lock: a
        // reset or transfer can replace the sidecar while this request waits
        // for it. The read under the lock is the authoritative one, and it
        // decides whether the strict path — and with it the automatic-work
        // hold — still applies. A sidecar that is already legacy there keeps
        // the pre-existing lock-free legacy behavior.
        //
        // 日本語
        // 事前読み取りはロックを取るかどうかを決めるだけ: このリクエストがロックを待つ間に、リセットや引き継ぎが
        // サイドカーを置き換え得る。ロック下での読み取りが正であり、strict 経路（とそれに伴う自動作業の保留）が
        // まだ適用されるかを決める。その時点で既に legacy のサイドカーは、従来どおりロック不要の legacy 動作を保つ。
        let sidecarStrictUnderLock = false;
        if (isPart4AWorktreeRestore && part4AWorktreeKey !== undefined) {
          if (!worktreeRestoreHandoff) {
            releaseWorktreeRestore =
              await acquireWorktreeOwnershipOp(part4AWorktreeKey);
            heldWorktreeOwnershipLockKey = part4AWorktreeKey;
          }
          const sidecarUnderLock = await readWorktreeSessionStrict(
            sessionService.getWorktreeSessionPath(restoredStorageSessionId),
          );
          if (
            sidecarUnderLock.state === 'valid' &&
            sidecarUnderLock.session.workspaceCwd !== undefined
          ) {
            if (sidecarUnderLock.session.worktreeRemoved !== undefined) {
              throw new WorktreeRestoreUnavailableError(
                'This session has a retained worktree. Use /session/:id/worktree-restore before ordinary load or resume.',
              );
            }
            sidecarStrictUnderLock = true;
            if (isChannelRestore) {
              assertWorktreeOwnershipLockHeld(
                heldWorktreeOwnershipLockKey,
                ownershipLockKeyForWorktree(
                  sidecarUnderLock.session.worktreePath,
                ),
              );
            }
          }
          if (isChannelRestore) {
            // A reset moved this session's worktree ownership to a
            // replacement: never restore the superseded session — tell
            // the caller where the ownership went so it can redirect (and
            // self-heal its registry). Decided on the locked read, so a
            // transfer that rolled back while this request waited cannot
            // make it redirect to a replacement that no longer exists.
            //
            // 日本語
            // リセットによってこのセッションの worktree 所有権が置き換え先へ移っている: 置き換えられたセッションは決して
            // 復元せず、所有権の移動先を呼び出し元に伝えてリダイレクト（と自身のレジストリの自己修復）をさせる。ロック下の
            // 読み取りで判断するので、待機中に巻き戻された引き継ぎによって、もう存在しない置き換え先へリダイレクトすることはない。
            if (
              sidecarUnderLock.state === 'valid' &&
              sidecarUnderLock.session.supersededBy !== undefined
            ) {
              throw new WorktreeSessionSupersededError(
                restoredStorageSessionId,
                sidecarUnderLock.session.supersededBy,
              );
            }
          }
        }
        deferAutomaticWorkUntilCwdRestore =
          isPart4AWorktreeRestore &&
          sidecarStrictUnderLock &&
          canDeferRestoreQuestion;
        // The hold does not imply suppression: the child's own worktree
        // restore only heals a missing ownership marker and sets the resumed
        // notice — it never relocates nor starts automatic work — so it must
        // keep running for non-Channel restores. Suppressing it would turn a
        // missing marker into a permanent 409 and drop the notice.
        //
        // 日本語
        // 保留は抑止を意味しない: 子プロセス自身の worktree 復元は、欠けた所有権マーカーを修復して再開通知を設定する
        // だけで、cwd の移動も自動作業の開始もしない — したがって Channel 以外の復元では実行し続けなければならない。
        // 抑止すると、マーカーの欠落が恒久的な 409 になり、通知も失われてしまう。
        deferRestoreAskUserQuestionPrompt =
          (suppressWorktreeContextRestore ||
            deferAutomaticWorkUntilCwdRestore) &&
          canDeferRestoreQuestion;
        assertRuntimeGenerationOpen?.();
        if (isInternalWorkspaceRuntime(runtime)) {
          sessionIdReservation = requestedSessionIdAdmission.reserveRestore(
            sessionId,
            {
              bridge: runtime.bridge,
              workspaceCwd,
              workspaceId: runtime.workspaceId,
            },
          );
          onWorkspaceResolved?.(runtime.workspaceCwd);
        }
        let liveConversationCwd: string | undefined;
        if (runtime.provenance === 'live-conversation') {
          const materialize = materializeLiveConversationDirectory;
          if (!materialize) {
            throw new Error('Live conversation workspace is unavailable.');
          }
          // Keyed on the canonical id, not the persisted spelling: the
          // bridge registers the live entry under the canonical id, and
          // every later materialize/discard call derives the directory
          // from that same id.
          //
          // 日本語
          // 永続化時の表記ではなく正規化済み ID をキーにする: ブリッジはライブエントリを正規化済み ID で登録し、
          // 後の materialize／discard 呼び出しもすべて同じ ID からディレクトリを導出するため。
          liveConversationCwd = await materialize(sessionId);
        }
        assertRuntimeGenerationOpen?.();
        // 【補足】ここでブリッジ経由で子プロセスのエージェントにセッションを読み込ませる。load は履歴を
        // レスポンスに含めて再生（historyReplay: 'response'）し、resume は履歴を返さずに再開する。
        const restored =
          action === 'load'
            ? await runtime.bridge.loadSession({
                sessionId,
                workspaceCwd,
                ...(suppressWorktreeContextRestore
                  ? { suppressWorktreeContextRestore: true }
                  : {}),
                ...(deferRestoreAskUserQuestionPrompt
                  ? { deferRestoreAskUserQuestionPrompt: true }
                  : {}),
                ...(deferAutomaticWorkUntilCwdRestore
                  ? { deferAutomaticWorkUntilCwdRestore: true }
                  : {}),
                historyReplay: 'response',
                ...(historyPageSize !== undefined ? { historyPageSize } : {}),
                ...(liveReplayMode !== undefined ? { liveReplayMode } : {}),
                ...(compactedReplayMode !== undefined
                  ? { compactedReplayMode }
                  : {}),
                ...(clientId !== undefined ? { clientId } : {}),
                ...(approvalMode !== undefined ? { approvalMode } : {}),
                ...restoreRequestMetadata,
              })
            : await runtime.bridge.resumeSession({
                sessionId,
                workspaceCwd,
                ...(suppressWorktreeContextRestore
                  ? { suppressWorktreeContextRestore: true }
                  : {}),
                ...(deferRestoreAskUserQuestionPrompt
                  ? { deferRestoreAskUserQuestionPrompt: true }
                  : {}),
                ...(deferAutomaticWorkUntilCwdRestore
                  ? { deferAutomaticWorkUntilCwdRestore: true }
                  : {}),
                ...(clientId !== undefined ? { clientId } : {}),
                ...(approvalMode !== undefined ? { approvalMode } : {}),
                ...restoreRequestMetadata,
              });
        // Every path that can register a Live entry relocates it before a
        // prompt can start. Re-queuing cd for an active entry would block
        // this load behind the prompt it is meant to observe.
        //
        // 日本語
        // ライブエントリを登録し得るすべての経路は、プロンプトが開始できる前にそれを移動する。アクティブなエントリに
        // 対して cd を再キューすると、このロードが観測するはずのプロンプトの後ろでブロックされてしまう。
        if (liveConversationCwd !== undefined) {
          if (restored.hasActivePrompt) {
            if (restored.currentCwd === liveConversationCwd) {
              return restored;
            }
            try {
              if (restored.clientId) {
                await runtime.bridge.detachClient(
                  restored.sessionId,
                  restored.clientId,
                );
              }
            } catch {
              // Preserve the isolation error. Never kill an active owner.
              // 隔離違反の元のエラーを保持する。アクティブな所有者（実行中のプロンプト）は決して kill しない。
            }
            throw new Error(
              'Active Live session is outside its isolated conversation directory.',
            );
          }
          try {
            const changed = await runtime.bridge.changeSessionCwd(sessionId, {
              path: liveConversationCwd,
              allowedRoots: [runtime.workspaceCwd],
              managedRelocation: 'live-conversation',
            });
            if (changed.newCwd !== liveConversationCwd) {
              throw new Error(
                'Live conversation directory relocation was rejected.',
              );
            }
            restored.currentCwd = changed.newCwd;
          } catch (error) {
            try {
              if (restored.attached) {
                if (restored.clientId) {
                  await runtime.bridge.detachClient(
                    restored.sessionId,
                    restored.clientId,
                  );
                }
              } else {
                await runtime.bridge.killSession(restored.sessionId, {
                  requireZeroAttaches: true,
                });
              }
            } catch {
              // Preserve the relocation error.
              // 移動（relocation）失敗の元のエラーを保持する（後片付けの失敗は握りつぶす）。
            }
            throw error;
          }
        }
        // Prompt terminal ledger: reconcile prompts left in_flight by
        // a dead previous daemon before responding. Only the cold path
        // (no live entry attached and no active prompt on a live entry)
        // is eligible — an attached load has a live owner that will
        // publish the real terminal itself, and live-conversation
        // workspaces store transcripts outside the runtime layout this
        // reconciliation reads. Gated on `action === 'load'` to match
        // the load-mediation contract (resume keeps its exact
        // pre-existing response shape).
        //
        // 日本語
        // プロンプト終端台帳（ledger）: 応答する前に、死んだ以前のデーモンが in_flight のまま残したプロンプトを整合
        // する。対象はコールド経路（ライブエントリが接続されておらず、ライブエントリ上にアクティブなプロンプトもない）
        // のみ — 接続済みのロードには本当の終端を自ら公開するライブの所有者がおり、live-conversation ワークスペースは
        // この整合処理が読むランタイムのレイアウトの外にトランスクリプトを保存している。ロード仲介の契約に合わせて
        // `action === 'load'` に限定する（resume は従来のレスポンス形状を厳密に保つ）。
        if (
          action === 'load' &&
          !restored.attached &&
          !restored.hasActivePrompt &&
          !deferRestoreAskUserQuestionPrompt &&
          runtime.provenance !== 'live-conversation'
        ) {
          try {
            await reconcileDanglingPromptTerminals(sessionService, sessionId);
          } catch {
            // Best-effort: a failure leaves dangling prompts unknown
            // (fail-closed) and must never fail the load itself.
            //
            // 日本語
            // ベストエフォート: 失敗すると未完了のプロンプトは不明のまま（安全側）になるが、ロード自体を失敗させてはならない。
          }
        }
        return restored;
      }),
    );
    // 【補足】以降の失敗時に復元したセッションを片付ける関数。保留中の質問を破棄し、接続済みならクライアントを
    // 切り離し、未接続ならセッションを終了する（他にアタッチがない場合のみ）。後片付けの失敗は無視する。
    const cleanupRestoredSession = async (): Promise<void> => {
      if (deferRestoreAskUserQuestionPrompt) {
        runtime.bridge.discardDeferredRestoreAskUserQuestionPrompt?.(
          session.sessionId,
          session.clientId,
        );
      }
      if (session.attached) {
        await runtime.bridge
          .detachClient(session.sessionId, session.clientId)
          .catch(() => {});
      } else {
        await runtime.bridge
          .killSession(session.sessionId, { requireZeroAttaches: true })
          .catch(() => {});
      }
    };
    try {
      assertRuntimeGenerationOpen?.();
    } catch (error) {
      await cleanupRestoredSession();
      throw error;
    }
    // Mirror the `POST /session` disconnect-cleanup path (see the
    // long comment above the matching `if (!res.writable)` there
    // for the rationale around `res.writable` vs `req.aborted` /
    // `req.destroyed`, plus the `requireZeroAttaches` race
    // and the attach-rollback case). Restore needs the
    // same cleanup because a client that disconnects during a
    // multi-second `session/load` would otherwise leave a freshly
    // restored session in `byId` with no client holding its id.
    //
    // 日本語
    // `POST /session` の切断時クリーンアップ経路と同じ処理（`res.writable` と `req.aborted` / `req.destroyed` の
    // 使い分け、`requireZeroAttaches` の競合、アタッチの巻き戻しについては、そちらの対応する
    // `if (!res.writable)` の上にある長いコメントを参照）。復元にも同じクリーンアップが必要: 数秒かかる
    // `session/load` の間にクライアントが切断すると、復元したばかりのセッションが、誰もその ID を持たないまま
    // `byId` に残ってしまうため。
    if (isCancelled()) {
      void cleanupRestoredSession();
      return { kind: 'cancelled' };
    }
    if (runtime.provenance !== 'live-conversation') {
      await reconcileRestoredSessionWorktree({
        runtime,
        workspaceCwd,
        sessionId,
        restoredStorageSessionId,
        session,
        deferRestoreAskUserQuestionPrompt,
        heldWorktreeOwnershipLockKey,
        automaticWorkDeferred: deferAutomaticWorkUntilCwdRestore,
        assertRuntimeGenerationOpen,
        cleanupRestoredSession,
        daemonLog,
      });
    }
    // Re-apply the persisted branch point for a checkpoint-branch session
    // (persist-only at branch time, so no live entry captured it there). The
    // setter is fill-only: a session that already recorded a start commit
    // (spawn capture, or branch/worktree meta) is left untouched (R8-2).
    //
    // 日本語
    // チェックポイントブランチのセッションについて、永続化された分岐点を再適用する（ブランチ作成時は永続化のみで、
    // その時点ではライブエントリが記録していないため）。設定関数は「未設定の場合のみ埋める」: 既に開始コミットを
    // 記録しているセッション（起動時の取得、またはブランチ／worktree のメタデータ）には触れない（R8-2）。
    try {
      const branchSidecar = readSessionBranchSidecar(
        createWorkspaceRuntimeSessionService(
          runtime,
        ).getBranchSessionPathForArchiveState(
          restoredStorageSessionId,
          'active',
        ),
      );
      if (branchSidecar) {
        runtime.bridge.setSessionBaseCommit?.(
          session.sessionId,
          branchSidecar.baseCommit,
        );
      }
    } catch {
      // Best-effort hydration; the restore stays valid without it.
      // ベストエフォートの補完。これが無くても復元自体は有効。
    }
    if (isCancelled()) {
      await cleanupRestoredSession();
      return { kind: 'cancelled' };
    }
    try {
      assertRuntimeGenerationOpen?.();
    } catch (error) {
      await cleanupRestoredSession();
      throw error;
    }
    // 【補足】保留していた復元時の質問（AskUserQuestion）をここで発火する。受け入れられればアクティブな
    // プロンプトありとし、受け入れられなかった load ではコールド経路と同じくプロンプト終端の整合を行う。
    const deferredRestorePromptAdmitted =
      deferRestoreAskUserQuestionPrompt &&
      (runtime.bridge.fireDeferredRestoreAskUserQuestionPrompt?.(
        session.sessionId,
        session.clientId,
      ) ??
        false);
    if (deferredRestorePromptAdmitted) {
      session.hasActivePrompt = true;
    } else if (
      deferRestoreAskUserQuestionPrompt &&
      action === 'load' &&
      !session.attached &&
      !session.hasActivePrompt &&
      runtime.provenance !== 'live-conversation'
    ) {
      try {
        await reconcileDanglingPromptTerminals(
          createWorkspaceRuntimeSessionService(runtime),
          sessionId,
        );
      } catch {
        // Best-effort: a failure leaves dangling prompts unknown
        // (fail-closed) and must never fail the load itself.
        //
        // 日本語
        // ベストエフォート: 失敗すると未完了のプロンプトは不明のまま（安全側）になるが、ロード自体を失敗させてはならない。
      }
    }
    try {
      assertRuntimeGenerationOpen?.();
    } catch (error) {
      await cleanupRestoredSession();
      throw error;
    }
    daemonLog?.info(
      `session ${action}${session.attached ? ' (attached)' : ''}`,
      { sessionId: session.sessionId, clientId: session.clientId },
    );
    // The load response embeds the replay snapshot inline; redact the
    // skill bodies there just like the SSE egress does (#9234).
    //
    // 日本語
    // load のレスポンスは再生スナップショットをインラインで埋め込む。SSE の送出と同様に、そこに含まれる
    // スキル本文を秘匿化する（#9234）。
    // 【注意: 実装との差異】この関数内では withPromptTerminals() でプロンプト終端情報を付加するだけで、
    // スキル本文の秘匿化は行っていない。関数の JSDoc にあるとおり秘匿化はルート側の責務で、実際に
    // serve/routes/session.ts では戻り値の session に redactSdkSurfaceReplay() を適用してからレスポンスを返している。
    const responseSession = withPromptTerminals(
      session,
      action === 'load'
        ? readRecentPromptTerminals(
            createWorkspaceRuntimeSessionService(runtime),
            sessionId,
          )
        : undefined,
    );
    return { kind: 'restored', session: responseSession };
  } finally {
    sessionIdReservation?.release();
    releaseWorktreeRestore?.();
  }
}
