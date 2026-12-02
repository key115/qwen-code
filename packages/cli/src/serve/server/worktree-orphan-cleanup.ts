/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import {
  buildWorktreeSnapshotMeta,
  captureWorktreeSnapshot,
  carriedOverlayStillHeldBySource,
  computeCarriedIdentities,
  GitWorktreeService,
  isDisposableIgnoredEntry,
  readWorktreeSessionMarkerStrict,
  readWorktreeSessionStrict,
  WORKTREE_SESSION_FILE,
  worktreeBranchForSlug,
  hasHiddenIndexBit,
  worktreeHasPendingGitOperation,
  worktreeHasPopulatedGitlink,
  worktreeHasWork,
  type SessionService,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core';
import {
  selectWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
  type WorktreeSnapshotPaths,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { runGit } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  assertWorktreeRootContainmentSync,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { safeLogValue } from './request-helpers.js';

/**
 * Ownership-verified worktree cleanup for the delete path (#11024).
 *
 * `deleteDaemonSessions` removes the persisted record AND the sidecar
 * (the ownership evidence), so cleanup classification must happen before
 * the record is deleted and execution after the deletion is confirmed.
 * Every step fails closed: any doubt preserves the checkout and logs a
 * named warning; the session record deletion itself is never blocked.
 *
 * 日本語
 * 削除経路（delete path）向けの、所有権を検証したうえでの worktree クリーンアップ（#11024）。
 *
 * `deleteDaemonSessions` は永続化されたレコードとサイドカー（所有権の証拠）の両方を削除するので、
 * クリーンアップの分類（classification）はレコード削除の前に、実行はその削除が確定した後に行う
 * 必要がある。すべての段階はフェイルクローズ: 少しでも疑わしければチェックアウトを保全し、
 * 理由付きの警告をログに出す。セッションレコードの削除そのものは決して妨げない。
 */
// 【補足】このファイルの役割: セッション削除/アーカイブ/保持期間（retention）掃除の際に、
// そのセッション専用に作られた git worktree（チェックアウト）を安全に片付ける処理の中核。
// 全体の流れ（呼び出し側は packages/cli/src/serve/server/session-archive.ts の deleteDaemonSessions()
// / archiveDaemonSessions() と worktree-retention.ts）:
// 1. preclassifyWorktreeCleanup(): ロック無しでサイドカーを読み、片付け候補の計画（plan）を作る。
// 2. acquireWorktreeCleanupLock(): 同じチェックアウトに対するリストア/リセットと直列化する。
// 3. verifyWorktreeCleanupOwnership(): ロック下で読み直し、マーカー・包含・共有の有無を厳密に検証。
// 4. （呼び出し元がレコードを削除/移動）
// 5. executeWorktreeCleanup(): 作業内容があればスナップショット（tar.gz）を取ってから削除し、
//    状態が変わった・判断できない場合は保全（preserve）する。
// 用語: サイドカー = `<sessionId>.worktree.json`（セッション側の記録）、マーカー = チェックアウト内の
// WORKTREE_SESSION_FILE（どのセッションが所有するかをチェックアウト側に記録したもの）。

// 【補足】preclassifyWorktreeCleanup() が返すクリーンアップ計画。以降の検証・実行で共有される。
// sidecar は verifyWorktreeCleanupOwnership() がロック下で読み直した値に差し替える（可変）。
export interface WorktreeCleanupPlan {
  sessionId: string;
  sidecar: WorktreeSession;
  sidecarPath: string;
  /** Canonical worktree path: realpath when resolvable, raw otherwise. （正規化した worktree パス: 解決できれば realpath、できなければ生のパス） */
  lockKey: string;
  /** Validated repository-relative worktree root for this workspace. （このワークスペース用に検証済みの、リポジトリ相対の worktree ルート。既定値なら省略） */
  worktreeRoot?: string;
  /**
   * The sidecar dir of the other archive state, when it differs from the
   * one `sidecarPath` lives in.
   *
   * 日本語
   * もう一方のアーカイブ状態（active/archived）のサイドカーディレクトリ。`sidecarPath` が置かれている
   * ディレクトリと異なる場合のみ設定される。
   */
  otherStateSidecarDir?: string;
}

/**
 * Also derives the ownership lock key, so it must keep the rule stated in
 * `worktree-ownership-op.ts`, which the restore and the reset route follow
 * too.
 *
 * 日本語
 * 所有権ロックのキーも導出するので、`worktree-ownership-op.ts` に書かれた規則（リストアとリセットの
 * ルートも従う規則）を守り続けなければならない。
 */
function canonicalPath(candidate: string): string {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

// 【補足】名前に ForTesting とあるが、worktree-snapshot-pairs.ts など本番コードからも使われている。
export const canonicalPathForTesting = canonicalPath;

function logWarning(message: string): void {
  writeStderrLine(`qwen serve: ${message}`);
}

function logInfo(message: string): void {
  // An explicit level marker so a successful capture is distinguishable from
  // the preserve/failure warnings on the same stderr channel (F4-1).
  // 明示的なレベル表示を付け、同じ stderr に出る保全/失敗の警告と、成功したキャプチャを区別できるようにする（F4-1）。
  writeStderrLine(`qwen serve: level=info ${message}`);
}

// 【補足】「チェックアウトを消さずに残した」ことを理由付きで警告ログに出す。safeLogValue は
// 制御文字のエスケープと長さ制限を行い、ログ注入（log injection）を防ぐ。
export function logWorktreeCleanupPreserve(
  sessionId: string,
  reason: string,
): void {
  logWarning(
    `worktree cleanup preserved checkout action=delete session=${safeLogValue(
      sessionId,
    )} reason=${safeLogValue(reason)}`,
  );
}

export function logWorktreeCleanupSnapshot(
  sessionId: string,
  snapshotPath: string,
): void {
  // A successful capture is normal operation, not an alert: keep it out of
  // the warning channel so log scanners do not treat it as a preserve/failure.
  // The archive path is the only durable pointer until U5 lands, so it must be
  // a usable full path — do NOT run it through safeLogValue's 82-char budget
  // (R4-4). It is daemon-generated; JSON.stringify still escapes control chars.
  //
  // 日本語
  // キャプチャ成功は通常動作であって警告ではない: ログ監視ツールが保全/失敗と誤認しないよう、
  // 警告チャネルから外す。U5 が実装されるまではアーカイブのパスが唯一の永続的な手がかりなので、
  // 使えるフルパスでなければならない — safeLogValue の 82 文字制限に通してはならない（R4-4）。
  // パスはデーモンが生成したものであり、JSON.stringify で制御文字はエスケープされる。
  logInfo(
    `worktree cleanup snapshotted checkout action=delete session=${safeLogValue(
      sessionId,
    )} snapshot=${JSON.stringify(snapshotPath)}`,
  );
}

/**
 * Advisory pre-read of the session's sidecar (no locks held). Returns a
 * cleanup plan only for a daemon-route-owned worktree session
 * (strict-valid sidecar with `workspaceCwd`). A `supersededBy` link
 * marks the expected post-reset state — the checkout belongs to the
 * replacement now — and skips silently so preserve-and-log keeps its
 * meaning. A `supersedes` link means this session IS the current owner
 * (it took the checkout from a predecessor), so it stays cleanable;
 * the sharing scan discounts tombstones (sibling sidecars carrying
 * `supersededBy`) instead: its direct predecessor alone always, older
 * ones once no superseded session naming the checkout is still live.
 *
 * The sidecar is an untrusted input class (crash-truncated or
 * hand-edited), so the two fields that later derive the containment
 * allow-list and select the removal target are validated here, before
 * either one is trusted: both must be absolute, and when the runtime's
 * own workspace cwd is supplied they must belong to that workspace —
 * `workspaceCwd` must realpath to it exactly and `originalCwd` must be
 * the workspace or its repo top-level, the same pair the sibling
 * routes accept. Any doubt preserves the checkout with a named log
 * line; the session record deletion itself is never blocked.
 *
 * 日本語
 * セッションのサイドカーを事前に参考読み（advisory pre-read。ロックは保持しない）する。
 * クリーンアップ計画を返すのは、デーモンのルートが所有する worktree セッション
 * （厳密に妥当で `workspaceCwd` を持つサイドカー）の場合だけ。`supersededBy` リンクはリセット後の
 * 想定どおりの状態（チェックアウトはもう置き換え先のもの）を示すので、黙ってスキップし、
 * 「保全してログ」の意味を保つ。`supersedes` リンクはこのセッションが現所有者である
 * （前任者からチェックアウトを引き継いだ）ことを意味するので、片付け対象のままにする。
 * 代わりに共有チェックでは墓標（`supersededBy` を持つ兄弟サイドカー）を割り引く:
 * 直接の前任者は常に、より古いものはチェックアウトを指す置き換え済みセッションがもう稼働していない場合に限る。
 *
 * サイドカーは信頼できない入力（クラッシュで途中切れ、手で編集）に分類されるため、後で包含の
 * 許可リストを導出し削除対象を選ぶ 2 つのフィールドは、どちらかを信頼する前にここで検証する:
 * どちらも絶対パスでなければならず、ランタイム自身のワークスペース cwd が渡された場合は
 * そのワークスペースに属していなければならない — `workspaceCwd` は realpath でそれと完全に一致し、
 * `originalCwd` はワークスペースかそのリポジトリのトップレベルでなければならない（兄弟ルートが受け入れる
 * のと同じ組）。少しでも疑わしければ理由付きのログ行を出してチェックアウトを保全する。
 * セッションレコードの削除そのものは決して妨げない。
 */
// 【補足】戻り値 undefined は「片付け対象なし（または保全）」。options:
// - quiet: 保全ログを出さない（保持期間掃除など、頻繁に走る経路での騒音を避ける）【推測】。
// - runtimeRoots: 許可する originalCwd の候補を呼び出し元が明示する（未指定なら git でトップレベルを求める）。
// - worktreeRoot: 設定 worktree.root の値（不正なら保全）。
export async function preclassifyWorktreeCleanup(
  service: SessionService,
  sessionId: string,
  runtimeWorkspaceCwd?: string,
  options: {
    quiet?: boolean;
    runtimeRoots?: readonly string[];
    worktreeRoot?: string;
  } = {},
): Promise<WorktreeCleanupPlan | undefined> {
  // 【補足】保全ログを出して undefined を返す小さなヘルパー。`return preserve('...')` の形で早期終了に使う。
  const preserve = (reason: string): undefined => {
    if (!options.quiet) logWorktreeCleanupPreserve(sessionId, reason);
    return undefined;
  };
  let parsedWorktreeRoot: ParsedWorktreeRoot;
  try {
    parsedWorktreeRoot = parseWorktreeRoot(options.worktreeRoot);
  } catch (error) {
    return preserve(
      `invalid worktree.root (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  // The delete path covers active and archived records alike, and the
  // sidecar moves with the record — check the active location first.
  //
  // 日本語
  // 削除経路は active と archived の両方のレコードを対象とし、サイドカーはレコードと一緒に移動する —
  // まず active の場所を調べる（無ければ archived を調べる）。
  let sidecarPath = service.getWorktreeSessionPath(sessionId);
  let sidecar = await readWorktreeSessionStrict(sidecarPath);
  if (sidecar.state === 'missing') {
    const archivedPath = service.getWorktreeSessionPathForArchiveState(
      sessionId,
      'archived',
    );
    if (archivedPath !== sidecarPath) {
      sidecarPath = archivedPath;
      sidecar = await readWorktreeSessionStrict(sidecarPath);
    }
  }
  // 【補足】readWorktreeSessionStrict は state が 'missing' | 'invalid' | 'valid' の判別共用体
  // （discriminated union）を返す。state を比較すると TypeScript が型を絞り込み、'valid' の場合だけ
  // `.session` に、'invalid' の場合だけ `.reason` にアクセスできる（Java の sealed interface + パターンマッチに近い）。
  if (sidecar.state === 'missing') return undefined;
  if (sidecar.state === 'invalid') {
    return preserve(`unreadable sidecar (${sidecar.reason})`);
  }
  const session = sidecar.session;
  // 【補足】workspaceCwd が無い = デーモンのルート以外（CLI の対話セッション等）で作られた worktree なので対象外。
  if (session.workspaceCwd === undefined) return undefined;
  if (session.supersededBy !== undefined) return undefined;
  if (
    !path.isAbsolute(session.workspaceCwd) ||
    !path.isAbsolute(session.originalCwd)
  ) {
    return preserve('sidecar base is not an absolute path');
  }
  if (runtimeWorkspaceCwd !== undefined) {
    if (
      canonicalPath(session.workspaceCwd) !== canonicalPath(runtimeWorkspaceCwd)
    ) {
      return preserve('sidecar belongs to another workspace');
    }
    const workspaceRoots = (options.runtimeRoots ?? [runtimeWorkspaceCwd]).map(
      canonicalPath,
    );
    if (options.runtimeRoots === undefined) {
      try {
        const repoTop = await new GitWorktreeService(
          runtimeWorkspaceCwd,
        ).getRepoTopLevel();
        if (repoTop && canonicalPath(repoTop) !== workspaceRoots[0]) {
          workspaceRoots.push(canonicalPath(repoTop));
        }
      } catch {
        // Not a git repo — the workspace root alone bounds originalCwd.
        // git リポジトリではない — ワークスペースのルートだけで originalCwd の範囲を限定する。
      }
    }
    if (!workspaceRoots.includes(canonicalPath(session.originalCwd))) {
      return preserve('sidecar original cwd is outside the accepted roots');
    }
  }
  // 【補足】自分と反対側のアーカイブ状態のディレクトリを記録しておく（後の共有チェックで両側を走査するため）。
  // 返り値では条件付きスプレッド `...(cond ? {} : { key })` を使い、値が無いプロパティを付けないようにしている。
  const activeDir = path.dirname(service.getWorktreeSessionPath(sessionId));
  const archivedDir = path.dirname(
    service.getWorktreeSessionPathForArchiveState(sessionId, 'archived'),
  );
  const ownDir = path.dirname(sidecarPath);
  const otherStateSidecarDir = ownDir === activeDir ? archivedDir : activeDir;
  return {
    sessionId,
    sidecar: session,
    sidecarPath,
    lockKey: canonicalPath(session.worktreePath),
    ...(parsedWorktreeRoot.isDefault
      ? {}
      : { worktreeRoot: parsedWorktreeRoot.normalized }),
    ...(otherStateSidecarDir !== ownDir ? { otherStateSidecarDir } : {}),
  };
}

/** Serialize one session's record mutation + cleanup with restores and resets. （1 セッションのレコード変更 + クリーンアップを、リストア/リセットと直列化する） */
export function acquireWorktreeCleanupLock(
  plan: WorktreeCleanupPlan,
): Promise<() => void> {
  return acquireWorktreeOwnershipOp(plan.lockKey);
}

// 【補足】再読込しても直らない「恒久的な破損」と判断する理由文字列。これ以外の invalid（書き込み途中の
// 一時的な読み取り失敗など）は readSidecarForArchiveLock() で短い待機を挟んで再試行する。
const PERMANENT_SIDECAR_CORRUPTION_REASONS = new Set([
  'invalid sidecar JSON',
  'invalid sidecar contents',
  'unsafe sidecar size or identity',
]);

// 【補足】アーカイブ移動用のロックキーを求めるためにサイドカーを読む。一時的な invalid なら
// 5ms → 10ms → 20ms と待って最大 3 回読み直す（簡易な指数バックオフ）。
async function readSidecarForArchiveLock(sidecarPath: string) {
  let sidecar = await readWorktreeSessionStrict(sidecarPath);
  for (const delayMs of [5, 10, 20]) {
    if (
      sidecar.state !== 'invalid' ||
      PERMANENT_SIDECAR_CORRUPTION_REASONS.has(sidecar.reason)
    ) {
      return sidecar;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    sidecar = await readWorktreeSessionStrict(sidecarPath);
  }
  return sidecar;
}

function isWorktreeSidecarAbsent(sidecarPath: string): boolean {
  try {
    fs.lstatSync(sidecarPath);
    return false;
  } catch (error) {
    // Only a genuinely missing entry skips the strict sidecar read. A
    // dangling symlink, unreadable parent or other stat error stays on the
    // fail-closed path below.
    //
    // 日本語
    // 本当に存在しないエントリだけが厳密なサイドカー読み込みを省略できる。リンク先の無い
    // シンボリックリンク、読めない親ディレクトリ、その他の stat エラーは、後続のフェイルクローズ経路に残す。
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Synchronous presence check across a session's active and archived sidecar
 * locations. Returns true only when both paths are genuine ENOENT so callers
 * can stay on their synchronous coordinator prefix without treating dangling
 * symlinks or unreadable parents as absent.
 *
 * 日本語
 * セッションの active と archived 両方のサイドカー位置を同期的に確認する。両方が本当に ENOENT の
 * 場合だけ true を返すので、呼び出し元はリンク切れのシンボリックリンクや読めない親を「存在しない」と
 * 誤認することなく、同期的なコーディネータ前半部分（await を挟まない区間）に留まれる。
 */
export function areWorktreeSidecarsAbsent(
  service: SessionService,
  sessionId: string,
): boolean {
  const activeSidecarPath = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    'active',
  );
  if (!isWorktreeSidecarAbsent(activeSidecarPath)) {
    return false;
  }
  const archivedSidecarPath = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    'archived',
  );
  return (
    archivedSidecarPath === activeSidecarPath ||
    isWorktreeSidecarAbsent(archivedSidecarPath)
  );
}

// 【補足】セッションのアーカイブ/アーカイブ解除（active ⇔ archived の移動）を、関係する worktree の
// 所有権ロックの下で実行する。`<T>` はジェネリクスで、move() の戻り値型をそのまま返す。
// 呼び出し元: packages/cli/src/serve/server/session-archive.ts、session-worktree-restore.ts。
export async function withWorktreeArchiveMove<T>(
  service: SessionService,
  sessionId: string,
  sourceState: 'active' | 'archived',
  move: () => Promise<T>,
): Promise<T> {
  // Keep no-sidecar work on the caller's synchronous prefix so the next batch
  // item cannot acquire its coordinator first.
  //
  // 日本語
  // サイドカーが無い場合の処理は呼び出し元の同期的な前半部分に留め、一括処理の次の項目が
  // 先にコーディネータを取得できないようにする（await を挟むとイベントループで順序が入れ替わり得るため）。
  if (areWorktreeSidecarsAbsent(service, sessionId)) {
    return move();
  }
  const otherState: 'active' | 'archived' =
    sourceState === 'active' ? 'archived' : 'active';
  const lockKeys = new Set<string>();
  for (const state of [sourceState, otherState] as const) {
    const sidecarPath = service.getWorktreeSessionPathForArchiveState(
      sessionId,
      state,
    );
    const sidecar = await readSidecarForArchiveLock(sidecarPath);
    if (sidecar.state === 'valid') {
      lockKeys.add(canonicalPath(sidecar.session.worktreePath));
    } else if (
      sidecar.state === 'invalid' &&
      !PERMANENT_SIDECAR_CORRUPTION_REASONS.has(sidecar.reason)
    ) {
      throw new Error(
        `Could not read worktree sidecar for archive lock: ${sidecar.reason}`,
      );
    }
  }
  if (lockKeys.size === 0) return move();
  const releases: Array<() => void> = [];
  try {
    // Acquire in deterministic order to avoid ABBA deadlocks if a conflict
    // state names two different worktree paths across active/archived.
    //
    // 日本語
    // 競合状態で active/archived が 2 つの異なる worktree パスを指す場合に ABBA デッドロック
    // （A→B と B→A の順で取り合う）を避けるため、決まった順序（ソート順）で取得する。
    for (const key of [...lockKeys].sort()) {
      releases.push(await acquireWorktreeOwnershipOp(key));
    }
    return await move();
  } finally {
    for (let i = releases.length - 1; i >= 0; i -= 1) {
      releases[i]!();
    }
  }
}

// 【補足】チェックアウトが置かれてよい管理ルート（`<base>/<worktree.root>`）の候補一覧を作る。
// base は workspaceCwd と originalCwd、およびそれぞれの git トップレベル。包含チェックに失敗した
// ルート（シンボリックリンクで外を指す等）は含めない。verifyWorktreeCleanupOwnership() から使われる。
export async function worktreeAllowedRoots(
  workspaceCwd: string,
  originalCwd: string,
  worktreeRoot?: string,
): Promise<string[]> {
  const parsedRoot = parseWorktreeRoot(worktreeRoot);
  const roots = new Set<string>();
  const tryAddRoot = (base: string): void => {
    const candidate = path.join(base, ...parsedRoot.segments);
    try {
      assertWorktreeRootContainmentSync(
        base,
        candidate,
        parsedRoot,
        path.join(base, '.git'),
      );
      roots.add(candidate);
    } catch {
      // Unsafe symlink/junction containment — refuse to admit this root.
      // シンボリックリンク/ジャンクションの包含が安全でない — このルートは受け入れない。
    }
  };
  for (const base of [workspaceCwd, originalCwd]) {
    // A relative or empty base would resolve against the daemon's own
    // cwd — never let it derive a root. preclassify already rejects
    // such sidecars; this is the defense in depth underneath it.
    //
    // 日本語
    // 相対パスや空の base はデーモン自身の cwd を基準に解決されてしまう — そこからルートを導出させない。
    // preclassify は既にそのようなサイドカーを拒否しているが、これはその下の多層防御（defense in depth）。
    if (!path.isAbsolute(base)) continue;
    tryAddRoot(base);
    try {
      const repoTop = await new GitWorktreeService(base, {
        worktreeRoot: parsedRoot.normalized,
      }).getRepoTopLevel();
      if (repoTop) {
        tryAddRoot(repoTop);
      }
    } catch {
      // Not a git repo from this base — its own root still counts.
      // この base からは git リポジトリではない — base 自身のルートは引き続き有効。
    }
  }
  return [...roots];
}

const SIDECAR_SUFFIX = '.worktree.json';

/**
 * Full ownership verification, called under the cleanup lock before the
 * record is deleted or archived. The sidecar is re-read because the pre-read was
 * advisory; the marker must name exactly this session; the checkout
 * must resolve under the workspace worktree roots; and no other
 * session's sidecar may name the same checkout (a freshly transferred
 * replacement satisfies the naive ownership bar during exactly the
 * window the superseded redirect exists to heal). The exception is a
 * tombstone, a sidecar carrying `supersededBy`: the direct predecessor
 * alone always, older ones once `isSessionLive` reports every session
 * naming the checkout gone.
 */
export async function verifyWorktreeCleanupOwnership(
  plan: WorktreeCleanupPlan,
  isSessionLive: (sessionId: string) => boolean,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { sessionId, sidecar } = plan;
  const locked = await readWorktreeSessionStrict(plan.sidecarPath);
  if (locked.state !== 'valid') {
    return {
      ok: false,
      reason:
        locked.state === 'missing'
          ? 'sidecar disappeared before delete'
          : `unreadable sidecar (${locked.reason})`,
    };
  }
  const current = locked.session;
  if (
    current.workspaceCwd === undefined ||
    current.supersededBy !== undefined ||
    current.slug !== sidecar.slug ||
    current.worktreePath !== sidecar.worktreePath ||
    current.originalCwd !== sidecar.originalCwd ||
    current.workspaceCwd !== sidecar.workspaceCwd
  ) {
    // A `supersededBy` link appearing here means the session was
    // superseded between the advisory read and the lock — its checkout
    // ownership moved away mid-flight, so there is nothing to clean.
    return { ok: false, reason: 'sidecar changed before delete' };
  }
  const marker = await readWorktreeSessionMarkerStrict(plan.lockKey);
  if (marker.state !== 'valid' || marker.sessionId !== sessionId) {
    return {
      ok: false,
      reason:
        marker.state === 'valid'
          ? 'marker names another session'
          : `marker ${marker.state}`,
    };
  }
  let allowedRoots: string[];
  try {
    allowedRoots = await worktreeAllowedRoots(
      current.workspaceCwd,
      current.originalCwd,
      plan.worktreeRoot,
    );
  } catch (error) {
    return {
      ok: false,
      reason: `invalid worktree.root (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  const contained = allowedRoots.some((root) => {
    try {
      const realRoot = fs.realpathSync(root);
      return (
        plan.lockKey === realRoot ||
        plan.lockKey.startsWith(realRoot + path.sep)
      );
    } catch {
      return false;
    }
  });
  if (!contained) {
    return { ok: false, reason: 'checkout outside workspace worktree roots' };
  }
  const currentDir = path.dirname(plan.sidecarPath);
  const directories = new Set([currentDir]);
  if (plan.otherStateSidecarDir !== undefined) {
    directories.add(plan.otherStateSidecarDir);
  }
  const ownFile = path.resolve(plan.sidecarPath);
  const tombstoneIds = new Set<string>();
  let olderTombstone = false;
  for (const directory of directories) {
    let entries: string[];
    try {
      entries = await fsp.readdir(directory);
    } catch (error) {
      if (
        directory !== currentDir &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        continue;
      }
      return {
        ok: false,
        reason: `sidecar scan failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    for (const entry of entries) {
      if (!entry.endsWith(SIDECAR_SUFFIX)) continue;
      const filePath = path.join(directory, entry);
      if (path.resolve(filePath) === ownFile) continue;
      const other = await readWorktreeSessionStrict(filePath);
      if (other.state === 'missing') continue;
      if (other.state === 'invalid') {
        return {
          ok: false,
          reason: `unreadable sibling sidecar ${path.relative(
            path.dirname(currentDir),
            filePath,
          )}`,
        };
      }
      if (canonicalPath(other.session.worktreePath) !== plan.lockKey) continue;
      // A tombstone (a session that handed the checkout on in a reset)
      // legitimately names the same checkout; it is evidence of the
      // transfer, not sharing. It cannot own the checkout while the marker,
      // read above under the ownership lock every reset also takes, names
      // this session. The link is not followed: each reset rewrites only the
      // pair it transfers between, so after several resets older tombstones
      // name sessions that may since have been deleted or archived.
      if (other.session.supersededBy === undefined) {
        return { ok: false, reason: `checkout shared with ${entry}` };
      }
      tombstoneIds.add(entry.slice(0, -SIDECAR_SUFFIX.length));
      if (other.session.supersededBy !== sessionId) olderTombstone = true;
    }
  }
  // With only the direct predecessor, the one-reset rule discounts it
  // regardless: the bridge may have reopened it at the workspace root since
  // (scheduled-task keepalive, ACP load), and refusing then would leak the
  // checkout for good. Older tombstones are discounted only once no
  // superseded session naming the checkout is still on the bridge, in
  // either archive state's dir: a reset whose sever did not finish leaves
  // its superseded session running, possibly with background work in the
  // checkout.
  if (olderTombstone) {
    for (const otherId of tombstoneIds) {
      if (isSessionLive(otherId)) {
        return {
          ok: false,
          reason: `superseded session ${otherId} is still live`,
        };
      }
    }
  }
  // Every guard above verified plan.lockKey, but the removal call
  // re-derives its own target from originalCwd + slug. Assert the two
  // denote the same directory before the destructive phase may run —
  // both sides canonicalized, because the sidecar stores the realpath'd
  // path while the service joins against a merely resolved root.
  const removalTarget = canonicalPath(
    new GitWorktreeService(current.originalCwd, {
      worktreeRoot: plan.worktreeRoot,
    }).getUserWorktreePath(current.slug),
  );
  if (removalTarget !== plan.lockKey) {
    return {
      ok: false,
      reason: 'slug does not resolve to the verified checkout',
    };
  }
  // Verification passed against the locked re-read — the destructive
  // phase must consume those values, not the advisory snapshot.
  plan.sidecar = current;
  return { ok: true };
}

/**
 * Whether the checkout still holds any entries. `removeWorktree` can
 * delete the contents and fail only the final `rmdir` (its fallback
 * `fs.rm(recursive, force)` removes children first, and git itself
 * unlinks files before a failing `rmdir`), so a `success: false`
 * result does not mean the checkout survived intact — the log line
 * must re-observe the filesystem instead of certifying preservation.
 * Unreadable or missing counts as not populated: when we cannot see
 * the contents we do not claim they survived.
 */
async function checkoutStillPopulated(worktreePath: string): Promise<boolean> {
  try {
    return (await fsp.readdir(worktreePath)).length > 0;
  } catch {
    return false;
  }
}

/**
 * Identity of everything the archive can lose: a per-path record of its status
 * and raw-byte content identity — the same collapsed `status --ignored=matching
 * -z` listing the has-work gate and the capture exclusion consult (R6-1), with
 * `git hash-object --no-filters` identities for each non-disposable file record.
 * The earlier status+`diff HEAD` digest saw only untracked NAMES and tracked
 * content, so an autosave rewriting an untracked or ignored file mid-tar went
 * unnoticed (R8-1); it also executed any configured textconv driver (R8-2).
 * Disposable ignored output and daemon bookkeeping never count as drift —
 * otherwise a build writing node_modules during the tar would strand every
 * checkout. Returns null on read failure so the caller preserves (fail-closed).
 */
async function checkoutChangeDigest(
  worktreePath: string,
): Promise<string | null> {
  try {
    const status = await runGit(
      worktreePath,
      [
        ...NO_EXEC_CONFIG,
        '--no-optional-locks',
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignored=matching',
        '-z',
      ],
      undefined,
      64 * 1024 * 1024,
    );
    const records = status.split('\0');
    const paths: string[] = [];
    const types = new Map<string, string>();
    const symlinkTargets = new Map<string, string>();
    const pending: Array<{ xy: string; rel: string }> = [];
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (record.length === 0) continue;
      const xy = record.slice(0, 2);
      pending.push({ xy, rel: record.slice(3) });
      // Rename/copy entries have a second BARE source-path record: it has no
      // status prefix or path kind. Consuming it here avoids lstat-ing a
      // truncated source and making every rename look unreadable (audit).
      if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
        i += 1;
      }
    }
    const originalStatusCount = pending.length;
    for (let i = 0; i < pending.length; i++) {
      const { xy, rel } = pending[i];
      // Disposable ignored output and daemon bookkeeping are waived by the
      // same gate geometry; they are not work and never count as drift.
      if (
        rel === WORKTREE_SESSION_FILE ||
        (rel.startsWith(`${WORKTREE_SESSION_FILE}.`) &&
          !rel.slice(WORKTREE_SESSION_FILE.length + 1).includes('/') &&
          rel.endsWith('.tmp'))
      ) {
        continue;
      }
      // Only the ORIGINAL collapsed ignored entry can authorize a disposable
      // waiver. A non-disposable parent makes the tar include every child,
      // including a nested node_modules subtree, so the digest must see it.
      if (
        i < originalStatusCount &&
        xy === '!!' &&
        isDisposableIgnoredEntry(rel)
      ) {
        continue;
      }
      // Enumerate collapsed directories without following links so a rewrite
      // inside an ignored directory or an untracked nested repository has a
      // raw identity just like an ordinary file. The archive walks both too.
      if ((xy === '!!' || xy === '??') && rel.endsWith('/')) {
        const entries = await fsp.readdir(path.join(worktreePath, rel), {
          withFileTypes: true,
        });
        for (const entry of entries) {
          const child = `${rel}${entry.name}${entry.isDirectory() ? '/' : ''}`;
          pending.push({ xy, rel: child });
        }
        continue;
      }
      const stat = await fsp
        .lstat(path.join(worktreePath, rel))
        .catch((error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        });
      if (stat === null) {
        // A tracked deletion is a real, archivable state, not a digest read
        // failure. computeCarriedIdentities records it as a null identity.
        types.set(rel, xy);
        paths.push(rel);
        continue;
      }
      paths.push(rel);
      types.set(rel, xy);
      if (stat.isSymbolicLink()) {
        symlinkTargets.set(
          rel,
          await fsp.readlink(path.join(worktreePath, rel)),
        );
      }
    }
    const identities = new Map(
      (await computeCarriedIdentities(worktreePath, paths)).map((e) => [
        e.path,
        e,
      ]),
    );
    const lines = paths.sort().map((rel) => {
      const id = identities.get(rel);
      return `${rel}\0${types.get(rel)}\0${id?.hash ?? ''}\0${
        id?.executable ? '1' : '0'
      }\0${
        id?.hash === null
          ? 'absent'
          : id
            ? 'regular'
            : symlinkTargets.has(rel)
              ? `symlink:${JSON.stringify(symlinkTargets.get(rel))}`
              : 'nonregular'
      }`;
    });
    return lines.join('\0');
  } catch {
    return null;
  }
}

export const checkoutChangeDigestForTesting = checkoutChangeDigest;

/**
 * Execute a verified cleanup after the record deletion or archive move was
 * confirmed, still under the cleanup lock. Archive keeps its sidecar in the
 * archived location; delete has already removed its ownership record. The marker is
 * re-verified (nothing may have flipped it since classification). A checkout
 * with work is snapshotted then deleted (P6 U3); a pristine one is deleted
 * bare only while the carry source still holds the overlay; a state the
 * snapshot cannot represent faithfully is preserved. The branch is deleted
 * safely (never forced) and a preserved branch is logged so "checkout
 * removed, branch kept" stays distinguishable from "checkout kept,
 * ownership doubtful".
 */
export interface WorktreeCleanupExecutionOptions {
  /** Retained chats always require an archive, unlike a bare carried delete. */
  requireSnapshot?: boolean;
  /** Last chance to protect a newly live/pinned chat before physical removal. */
  beforeRemoval?: (snapshot?: WorktreeSnapshotPaths) => Promise<boolean>;
  /** Runs after all guards, immediately before the destructive Git operation. */
  beforePhysicalRemoval?: () => Promise<boolean>;
}

export interface WorktreeCleanupExecution {
  removed: boolean;
  snapshot?: WorktreeSnapshotPaths;
  removal?: Awaited<ReturnType<GitWorktreeService['removeUserWorktree']>>;
}

export async function executeWorktreeCleanup(
  plan: WorktreeCleanupPlan,
  options: WorktreeCleanupExecutionOptions = {},
): Promise<WorktreeCleanupExecution> {
  const { sessionId, sidecar } = plan;
  let snapshot: WorktreeSnapshotPaths | undefined;
  const preserved = (
    removal?: WorktreeCleanupExecution['removal'],
  ): WorktreeCleanupExecution => ({
    removed: false,
    ...(snapshot ? { snapshot } : {}),
    ...(removal ? { removal } : {}),
  });
  const marker = await readWorktreeSessionMarkerStrict(plan.lockKey);
  if (marker.state !== 'valid' || marker.sessionId !== sessionId) {
    logWorktreeCleanupPreserve(
      sessionId,
      'marker changed after session mutation',
    );
    return preserved();
  }
  // An initialized submodule holds its own object database (possibly unpushed
  // commits) that neither the worktree tar nor the removal preserves, so the
  // checkout must be kept whole — before either the snapshot or the clean
  // deletion path (P1 submodule). The probe is fail-closed: an unreadable
  // checkout also reads as populated, so the reason names both arms (R5-7).
  if (await worktreeHasPopulatedGitlink(plan.lockKey)) {
    logWorktreeCleanupPreserve(
      sessionId,
      'initialized submodule present (or gitlink probe unreadable)',
    );
    return preserved();
  }
  // Exempt the recorded carried overlay only while its content still matches
  // the carry-time identities, so a checkout whose only content is the
  // pristine carried copy is collected rather than preserved forever, while
  // a session change to a carried path reads as work and is snapshotted
  // (R9-6). Absent carriedEntries (legacy sidecars, no-carry creations) keeps
  // the gate behaving exactly as before. Fingerprint the checkout BEFORE
  // this classification: source verification may read a large carried file,
  // and a new session file saved meanwhile must differ from this baseline.
  const beforeDigest = await checkoutChangeDigest(plan.lockKey);
  let needsSnapshot =
    options.requireSnapshot === true ||
    (await worktreeHasWork(plan.lockKey, sidecar.carriedEntries));
  // A pristine carried-only checkout reads clean, but collecting it WITHOUT an
  // archive is safe only while the source checkout still holds the overlay —
  // the overlay is a copy of the source's dirty state, and the source may have
  // moved on (R5-2). Verify the source side; if it no longer holds the overlay
  // (or cannot be read), snapshot instead of deleting bare. The source is the
  // checkout the carry came FROM (carriedFrom), which a /cd into a sibling
  // checkout makes differ from originalCwd — verifying originalCwd there
  // could authorize deleting the overlay's last copy (R5-14).
  if (
    !needsSnapshot &&
    sidecar.carriedEntries &&
    sidecar.carriedEntries.length > 0 &&
    !(await carriedOverlayStillHeldBySource(
      sidecar.carriedFrom ?? sidecar.originalCwd,
      sidecar.carriedEntries,
      plan.lockKey,
    ))
  ) {
    needsSnapshot = true;
  }
  // A bare carried-only path has no archive; its checked source gate applies.
  let checkoutMatchesCapture = true;
  if (needsSnapshot) {
    // P6 U3: a managed session worktree with genuine work is snapshotted then
    // deleted instead of preserved forever — the archive preserves the work
    // and reopening the chat offers restore (D7). A capture failure falls
    // back to the conservative preserve: never delete without a durable
    // snapshot. Tool/agent worktrees are not cleaned here, so their refusal
    // semantics are unchanged.
    try {
      const meta = await buildWorktreeSnapshotMeta(plan.lockKey, {
        sessionId,
        slug: sidecar.slug,
        baseCommit: sidecar.worktreeBase || sidecar.originalHeadCommit,
      });
      snapshot = await captureWorktreeSnapshot({
        worktreePath: plan.lockKey,
        snapshotDir: path.dirname(plan.sidecarPath),
        meta,
      });
      checkoutMatchesCapture = snapshot.checkoutMatchesCapture;
      // Name the archive so the snapshot is discoverable after the record and
      // sidecar are gone. It is keyed by sessionId in the chats dir; the
      // reopen-restore affordance (P6 U5) reads it back by that key, and the
      // retention sweep (P6 U4) prunes it.
      logWorktreeCleanupSnapshot(sessionId, snapshot.snapshotPath);
    } catch (error) {
      logWorktreeCleanupPreserve(
        sessionId,
        `snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return preserved();
    }
  }
  const checkoutRemovalGuardsPass = async (): Promise<boolean> => {
    if (
      options.beforePhysicalRemoval &&
      !(await options.beforePhysicalRemoval())
    ) {
      logWorktreeCleanupPreserve(
        sessionId,
        'retention scope is no longer exclusively owned',
      );
      return false;
    }
    // An editor autosave can land between the has-work gate and the end of the
    // tar stream (P1 edits during capture). Removal is conditional on the
    // checkout still matching the captured contents: any drift — a late file,
    // a new edit, a staged change — preserves rather than deleting what the
    // archive could not cover (fail-closed on a read failure too).
    const currentDigest = await checkoutChangeDigest(plan.lockKey);
    if (
      beforeDigest === null ||
      currentDigest === null ||
      beforeDigest !== currentDigest
    ) {
      logWorktreeCleanupPreserve(
        sessionId,
        'checkout changed during cleanup (or its change digest is unreadable)',
      );
      return false;
    }
    // An index bit set during capture can hide a tracked edit from every
    // content digest. The shared probe keeps the clean-sparse carve-out.
    if (await hasHiddenIndexBit(plan.lockKey)) {
      logWorktreeCleanupPreserve(
        sessionId,
        'hidden index bit appeared during cleanup',
      );
      return false;
    }
    // The archive check below also runs Git, so administrative state must be
    // observed after it (and every other guard) rather than before it.
    if (
      !needsSnapshot &&
      sidecar.carriedEntries &&
      sidecar.carriedEntries.length > 0 &&
      !(await carriedOverlayStillHeldBySource(
        sidecar.carriedFrom ?? sidecar.originalCwd,
        sidecar.carriedEntries,
        plan.lockKey,
      ))
    ) {
      logWorktreeCleanupPreserve(
        sessionId,
        'carried source changed during cleanup',
      );
      return false;
    }
    // A submodule initialized during capture keeps its object store outside
    // the checkout root: neither the archive nor removal preserves that store.
    if (await worktreeHasPopulatedGitlink(plan.lockKey)) {
      logWorktreeCleanupPreserve(
        sessionId,
        'initialized submodule appeared during cleanup',
      );
      return false;
    }
    if (snapshot !== undefined) {
      const selected = await selectWorktreeSnapshot({
        directory: path.dirname(plan.sidecarPath),
        sessionId,
        slug: sidecar.slug,
        archiveKey: path.basename(snapshot.snapshotPath),
      });
      if (
        !selected ||
        selected.snapshotPath !== snapshot.snapshotPath ||
        selected.metaPath !== snapshot.metaPath ||
        !(await verifyRestoredWorktreeSnapshot({
          worktreePath: plan.lockKey,
          snapshotPath: selected.snapshotPath,
          meta: selected.meta,
        }))
      ) {
        logWorktreeCleanupPreserve(
          sessionId,
          'checkout no longer matches the captured snapshot',
        );
        return false;
      }
    }
    if (await worktreeHasPendingGitOperation(plan.lockKey)) {
      logWorktreeCleanupPreserve(
        sessionId,
        'git operation became pending during cleanup',
      );
      return false;
    }
    return true;
  };
  try {
    if (!(await checkoutRemovalGuardsPass())) return preserved();
  } catch (error) {
    logWorktreeCleanupPreserve(
      sessionId,
      `guard failed before removal: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return preserved();
  }
  if (!checkoutMatchesCapture) {
    logWorktreeCleanupPreserve(sessionId, 'checkout changed during capture');
    return preserved();
  }
  if (options.beforeRemoval) {
    if (!(await options.beforeRemoval(snapshot))) {
      logWorktreeCleanupPreserve(
        sessionId,
        'retention eligibility changed before removal',
      );
      return preserved();
    }
    // The eligibility callback may wait, but no new capture follows it. Close
    // that ack-to-removal window with the same fail-closed guards; a rejected
    // removal still preserves every new file and any non-content Git state.
    try {
      if (!(await checkoutRemovalGuardsPass())) return preserved();
    } catch (error) {
      logWorktreeCleanupPreserve(
        sessionId,
        `post-binding guard failed before removal: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return preserved();
    }
  }
  // originalCwd is the root the creating worktree service used; the
  // sidecar contract reserves it for exactly this resolution, and the
  // locked verification asserted this derived target is the verified
  // checkout.
  const result = await new GitWorktreeService(sidecar.originalCwd, {
    worktreeRoot: plan.worktreeRoot,
  }).removeUserWorktree(sidecar.slug, {
    deleteBranch: true,
    // A sidecar recording the slug-derived branch names a named creation
    // (which owns its ref); '' or a user branch means detached/in-place,
    // which never created the slug ref. The recorded base lets the guard
    // tell agent commits from an unreachable creation base.
    branchOwned:
      sidecar.worktreeBranch !== '' &&
      sidecar.worktreeBranch === worktreeBranchForSlug(sidecar.slug),
    baseCommit: sidecar.worktreeBase || sidecar.originalHeadCommit,
  });
  const remaining = await fsp
    .lstat(plan.lockKey)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      return undefined;
    });
  if (remaining === undefined) {
    logWorktreeCleanupPreserve(
      sessionId,
      'checkout presence could not be confirmed after removal',
    );
    return preserved(result);
  }
  if (!result.success) {
    const errorText = result.error ?? 'unknown error';
    if (remaining !== null) {
      if (await checkoutStillPopulated(plan.lockKey)) {
        logWorktreeCleanupPreserve(
          sessionId,
          `checkout removal failed: ${errorText}`,
        );
      } else {
        logWarning(
          `worktree cleanup removal failed, checkout may be partially deleted action=delete session=${safeLogValue(
            sessionId,
          )} reason=${safeLogValue(errorText)}`,
        );
      }
      return preserved(result);
    }
    // A later prune or bookkeeping step can fail after the directory really
    // disappeared. Keep that diagnostic, but use the observed ENOENT so the
    // caller can persist the already-complete snapshot binding.
    logWarning(
      `worktree cleanup removal failed, checkout may be partially deleted action=delete session=${safeLogValue(
        sessionId,
      )} reason=${safeLogValue(errorText)}`,
    );
  }
  if (result.branchPreserved || result.keptBranch) {
    logWarning(
      `worktree cleanup removed checkout but kept branch action=delete session=${safeLogValue(
        sessionId,
      )} slug=${safeLogValue(sidecar.slug)} branch=${safeLogValue(
        result.keptBranch ?? sidecar.worktreeBranch,
      )} reason=${result.branchPreserved ? 'unmerged commits' : 'branch kept'}`,
    );
  }
  if (remaining !== null) {
    logWorktreeCleanupPreserve(
      sessionId,
      'checkout still present after removal',
    );
    return preserved(result);
  }
  return {
    removed: true,
    ...(snapshot ? { snapshot } : {}),
    removal: result,
  };
}
