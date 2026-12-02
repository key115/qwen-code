/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  GitWorktreeService,
  hasHiddenIndexBit,
  worktreeHasPendingGitOperation,
  worktreeHasPopulatedGitlink,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  selectWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
  type WorktreeSnapshotPaths,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  inspectSessionRuntimeLiveness,
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  assertWorktreeRootContainment,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { collectBoundSessionIds } from '../scheduled-task-keepalive.js';
import { readSettingsSnapshot } from '../../config/settings.js';
import { normalizeSessionIdForLookup } from '../../config/session-id.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import {
  invalidateWorkspaceSessionListCache,
  isBridgeSessionRetirementFenced,
} from './session-list.js';
import {
  canonicalPathForTesting,
  executeWorktreeCleanup,
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
  acquireWorktreeCleanupLock,
  type WorktreeCleanupPlan,
} from './worktree-orphan-cleanup.js';
import { sessionLiveOnBridge } from './session-archive.js';
import {
  reconcileUnrecordedRemovedWorktree,
  resolveManagedWorktreePath,
} from './worktree-snapshot-binding.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { safeLogValue } from './request-helpers.js';

// 【補足】このファイルの役割: worktree の「保持期間（retention）」掃除。デーモンのルートが作った
// セッション用 worktree が設定 `worktree.maxRetained`（既定 15）を超えた場合、最近使われていない
// ものからスナップショット（tar.gz）を取ってチェックアウトを削除し、ディスクを回収する。
// 主な流れ:
// 1. startWorktreeRetention(): packages/cli/src/serve/server.ts から、ワークスペースランタイムごとに
//    起動される定期実行（30 秒間隔）のスケジューラ。
// 2. sweepWorktreeRetentionOnce(): 1 回分の掃除。loadScopes() で各ランタイムの管理ルートを求め、
//    そのルートをこのランタイムが単独所有していることを確認する（共有なら何もしない）。
// 3. collectEligible(): 削除候補を集め、新しい順に limit 件を残して古いものを返す。
// 4. removeRetainedCheckout(): ロック下で再検証し、worktree-orphan-cleanup.ts の
//    executeWorktreeCleanup() でスナップショット取得 → 物理削除を行う。
// 安全側の方針: 稼働中・ピン留め・スケジュールタスクに紐付く・外部プロセスが使用中・設定が読めない
// などの疑いがあれば一切削除しない（skipped / issues に理由を記録してログ出力）。

// 【補足】保持する worktree 数の既定値と、掃除の実行間隔（ミリ秒）。`30_000` の `_` は数値の区切り文字。
const DEFAULT_RETENTION_COUNT = 15;
const RETENTION_INTERVAL_MS = 30_000;

// 【補足】1 つのワークスペースランタイムに対する掃除の範囲（scope）。
// repoTop = git リポジトリのトップレベル（正規化済み）、root = repoTop 配下の管理ルート
// （`<repoTop>/<worktree.root>`。設定エラー時は undefined）、limit = 保持数。
export interface RetentionScope {
  runtime: WorkspaceRuntime;
  repoTop: string | undefined;
  root: string | undefined;
  worktreeRoot: ParsedWorktreeRoot;
  /**
   * Managed worktree directories belonging to this runtime: the repository
   * top-level root (shared-root collision key) plus the workspace cwd root
   * when registered at a monorepo subdirectory.
   *
   * 日本語
   * このランタイムに属する管理対象の worktree ディレクトリ: リポジトリのトップレベルのルート
   * （ルートを共有しているかの衝突判定キー）に加えて、モノレポのサブディレクトリで登録されている場合は
   * ワークスペース cwd のルート。
   */
  managedRoots: ReadonlySet<string>;
  limit: number;
  /** An attested root with unreadable settings blocks only that root. （設定が読めない確認済みルートは、そのルートだけの掃除を止める） */
  settingsError?: string;
  /** A non-active, non-removed sibling workspace (transitioning/blocked/draining) shares this root. （active でも削除済みでもない兄弟ワークスペース（遷移中/ブロック中/終了処理中）がこのルートを共有している） */
  sharedWithNonActive?: boolean;
}

// 【補足】1 回の掃除結果。removed = 削除したセッション ID、skipped = 見送った理由やセッション ID、
// issues = エラー。startWorktreeRetention() が skipped/issues を stderr に出力する。
export interface WorktreeRetentionReport {
  removed: string[];
  skipped: string[];
  issues: string[];
}

// 【補足】ランタイムの環境変数と信頼状態に基づいて設定を読み、保持数（worktree.maxRetained）と
// worktree.root を返す。不正な設定は例外にして「掃除を一時停止」させる（推測で消さないため）。
// worktree-root.ts の readWorkspaceWorktreeRoot() と同様に、信頼されていないワークスペース設定は読まない。
function readRetentionSettings(runtime: WorkspaceRuntime): {
  limit: number;
  worktreeRoot: ParsedWorktreeRoot;
} {
  const environment = runtime.env.effectiveEnv;
  if (!environment) {
    throw new Error(
      'workspace environment is unavailable; retention is paused',
    );
  }
  const settings = readSettingsSnapshot(runtime.workspaceCwd, {
    environment: runtime.env.effectiveEnv,
    workspaceTrusted: runtime.trusted,
  });
  const activeLayers = [
    settings.systemDefaults.settings,
    settings.user.settings,
    ...(runtime.trusted ? [settings.workspace.settings] : []),
    settings.system.settings,
    settings.merged,
  ];
  for (const layer of activeLayers) {
    const section: unknown = (layer as Record<string, unknown>)['worktree'];
    if (
      section !== undefined &&
      (section === null ||
        typeof section !== 'object' ||
        Array.isArray(section))
    ) {
      throw new Error(
        'worktree settings must be an object; retention is paused',
      );
    }
  }
  const configuredLimit = settings.merged.worktree?.maxRetained;
  const value =
    configuredLimit === undefined ? DEFAULT_RETENTION_COUNT : configuredLimit;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      'worktree.maxRetained must be a nonnegative safe integer; retention is paused',
    );
  }
  let worktreeRoot: ParsedWorktreeRoot;
  try {
    worktreeRoot = parseWorktreeRoot(settings.merged.worktree?.root);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; retention is paused`,
    );
  }
  return { limit: value, worktreeRoot };
}

// 【補足】ワークスペースの git トップレベルを正規化して返す。git リポジトリでなければ undefined。
// ただし git が答えなかったのに祖先ディレクトリに `.git` がある場合（壊れたリポジトリや権限不足）は、
// 「リポジトリではない」と誤判定して保護が外れないよう例外にする（フェイルクローズ）。
async function retentionRepoTop(
  workspaceCwd: string,
): Promise<string | undefined> {
  const service = new GitWorktreeService(workspaceCwd);
  const repoTop = await service.getRepoTopLevel();
  if (repoTop === null) {
    let directory = resolveManagedWorktreePath(workspaceCwd);
    for (;;) {
      try {
        await fs.lstat(path.join(directory, '.git'));
        throw new Error(
          `Git metadata exists but the repository root is unavailable: ${workspaceCwd}`,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const parent = path.dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
    }
  }
  return canonicalPathForTesting(repoTop);
}

// 【補足】リポジトリトップから管理ルート（例: `<repoTop>/.qwen/worktrees`）を求め、
// 包含チェック（シンボリックリンクでリポジトリ外や .git 内を指していないか）を行ってから正規化して返す。
async function retentionRootForRepoTop(
  canonicalRepoTop: string,
  parsedRoot: ParsedWorktreeRoot,
): Promise<string> {
  const managedRootService = new GitWorktreeService(canonicalRepoTop, {
    worktreeRoot: parsedRoot.normalized,
  });
  const dir = managedRootService.getUserWorktreesDir();
  await assertWorktreeRootContainment(
    canonicalRepoTop,
    dir,
    parsedRoot,
    path.join(canonicalRepoTop, '.git'),
  );
  return resolveManagedWorktreePath(dir);
}

/**
 * A live owner outside this daemon (for example a TUI that resumed the same
 * session) never appears on this runtime's bridge, but its runtime record
 * names the checkout it is working in. Search only the runtime bases (not the
 * arbitrary repository source tree, which would stall retention on large repos
 * or unreadable source subdirectories): `missing` is what daemon-created chats
 * return, while `active` or `unknown` (an unreadable, corrupt, newer-schema,
 * or foreign-host/namespace record) preserves the checkout.
 *
 * 日本語
 * このデーモン外の稼働中の所有者（例えば同じセッションを再開した TUI）は、このランタイムの bridge には
 * 決して現れないが、そのランタイム記録には作業中のチェックアウトが記されている。検索するのは
 * ランタイムの基点ディレクトリだけ（任意のリポジトリのソースツリーは検索しない。大きなリポジトリや
 * 読めないソースのサブディレクトリで掃除が止まってしまうため）: デーモンが作ったチャットは `missing` を返し、
 * `active` や `unknown`（読めない、壊れている、新しいスキーマ、または別ホスト/名前空間の記録）は
 * チェックアウトを保全する。
 */
// 【補足】戻り値 true = 「使用中かもしれない」（削除しない）。判定中の例外も true 扱い（フェイルクローズ）。
// セッション ID は正規化前と正規化後（normalizeSessionIdForLookup）の両方で調べる。
async function ownerProcessActive(
  sessionId: string,
  sidecar: { originalCwd: string; worktreePath: string; workspaceCwd?: string },
): Promise<boolean> {
  try {
    const roots = [
      sidecar.originalCwd,
      sidecar.worktreePath,
      ...(sidecar.workspaceCwd ? [sidecar.workspaceCwd] : []),
    ];
    const normalized = normalizeSessionIdForLookup(sessionId);
    const ids =
      normalized === sessionId ? [sessionId] : [sessionId, normalized];
    for (const candidateId of ids) {
      const inspected = await inspectSessionRuntimeLiveness(
        candidateId,
        roots,
        { scanProjectRoots: false },
      );
      if (inspected === 'active' || inspected === 'unknown') {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * A linked worktree (or a subdirectory inside it) can be registered as its own
 * daemon workspace. Its own `git rev-parse --show-toplevel` names the linked
 * worktree rather than the primary repository, so root equality does not detect
 * it. Never sweep a checkout that contains any registered workspace.
 *
 * 日本語
 * リンクされた worktree（またはその中のサブディレクトリ）は、それ自体をデーモンのワークスペースとして
 * 登録できる。その `git rev-parse --show-toplevel` はプライマリリポジトリではなくリンクされた worktree を
 * 指すため、ルートの一致では検出できない。登録済みワークスペースを含むチェックアウトは決して掃除しない。
 */
function hasRegisteredWorkspaceInsideCheckout(
  registry: WorkspaceRegistry,
  checkoutPath: string,
): boolean {
  const foldsCase =
    process.platform === 'win32' || process.platform === 'darwin';
  const normalizePath = (value: string) =>
    foldsCase ? value.toLowerCase() : value;
  const realCheckout = normalizePath(resolveManagedWorktreePath(checkoutPath));
  for (const entry of registry.listEntries()) {
    const realWorkspace = normalizePath(
      resolveManagedWorktreePath(entry.workspaceCwd),
    );
    if (
      realWorkspace === realCheckout ||
      realWorkspace.startsWith(realCheckout + path.sep)
    ) {
      return true;
    }
  }
  return false;
}

// 【補足】掃除を続けてよいかの確認。canContinue()（スケジューラ停止で false）に加え、レジストリ上で
// このワークスペースがまだ active で、現在のランタイムが同一インスタンスであり、ガード（guard）が
// 閉じられていない（ランタイムの差し替え・終了処理中でない）ことを確認する。名前は assert だが例外は投げず boolean を返す。
function assertCurrentRuntime(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  canContinue: () => boolean,
): boolean {
  if (!canContinue()) return false;
  const entry = registry.getManagedEntryByWorkspaceId(runtime.workspaceId);
  if (
    entry?.state !== 'active' ||
    entry.current?.runtime !== runtime ||
    entry.current.guard.closed
  ) {
    return false;
  }
  try {
    entry.current.guard.assertOpen();
    return true;
  } catch {
    return false;
  }
}

// 【補足】登録されているすべての active なランタイムについて RetentionScope を作る。自分のランタイムだけで
// なく全ランタイムを調べるのは、「同じ管理ルートを他のランタイムも使っていないか」（共有の検出）を
// 証明するため。自分の limit が 0（掃除無効）なら undefined を返す。結果は stderr にもログ出力する。
async function loadScopes(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
): Promise<RetentionScope[] | undefined> {
  if (readRetentionSettings(runtime).limit === 0) return undefined;
  const scopes: RetentionScope[] = [];
  const erroredRepoTops = new Map<string, string>();
  for (const candidate of registry.list()) {
    // Root discovery also covers maxRetained=0: conflicts still block all
    // automatic reclamation shared by more than one runtime.
    // ルートの検出は maxRetained=0 のランタイムも対象にする: 複数ランタイムで共有されるルートでは、衝突によって自動回収がすべて止まる。
    const repoTop = await retentionRepoTop(candidate.workspaceCwd);
    if (repoTop === undefined) continue;
    // Untrusted scopes are never swept, but their roots still count in the
    // collision proof; their separately managed records must not be ignored.
    // 信頼されていないスコープは掃除しないが、そのルートは衝突判定には数える。別に管理されている記録を無視してはならない。
    let limit = 0;
    let worktreeRoot: ParsedWorktreeRoot = parseWorktreeRoot(undefined);
    let root: string | undefined;
    let settingsError: string | undefined;
    try {
      const parsed = readRetentionSettings(candidate);
      limit = parsed.limit;
      worktreeRoot = parsed.worktreeRoot;
      root = await retentionRootForRepoTop(repoTop, worktreeRoot);
    } catch (error) {
      settingsError = error instanceof Error ? error.message : String(error);
      erroredRepoTops.set(repoTop, settingsError);
    }
    const workspaceManagedRoot = resolveManagedWorktreePath(
      new GitWorktreeService(canonicalPathForTesting(candidate.workspaceCwd), {
        worktreeRoot: worktreeRoot.normalized,
      }).getUserWorktreesDir(),
    );
    scopes.push({
      runtime: candidate,
      repoTop,
      root,
      worktreeRoot,
      managedRoots: new Set(
        root !== undefined
          ? [root, workspaceManagedRoot]
          : [workspaceManagedRoot],
      ),
      limit,
      ...(settingsError === undefined ? {} : { settingsError }),
    });
  }
  // 【補足】同じ repoTop を持つ別スコープで設定エラーがあれば、そのエラーを伝播させる（同じルートを守るため）。
  for (const scope of scopes) {
    if (
      scope.settingsError === undefined &&
      scope.repoTop !== undefined &&
      erroredRepoTops.has(scope.repoTop)
    ) {
      scope.settingsError = erroredRepoTops.get(scope.repoTop);
    }
  }
  // Registered siblings in transitioning/blocked/draining states are omitted
  // from registry.list() but still claim their repository until removed.
  // 遷移中/ブロック中/終了処理中の状態にある登録済みの兄弟は registry.list() から除外されるが、削除されるまではリポジトリを使用中とみなす。
  const nonActiveRepoTops = new Set<string>();
  for (const entry of registry.listEntries()) {
    if (entry.state === 'active') continue;
    const repoTop = await retentionRepoTop(entry.workspaceCwd);
    if (repoTop !== undefined) nonActiveRepoTops.add(repoTop);
  }
  for (const scope of scopes) {
    if (scope.repoTop !== undefined && nonActiveRepoTops.has(scope.repoTop)) {
      scope.sharedWithNonActive = true;
    }
  }
  writeStderrLine(
    `qwen serve: retention scopes=${JSON.stringify(
      scopes.map((scope) => ({
        id: scope.runtime.workspaceId,
        primary: scope.runtime.primary,
        trusted: scope.runtime.trusted,
        root: scope.root,
        limit: scope.limit,
        ...(scope.settingsError !== undefined
          ? { settingsError: scope.settingsError }
          : {}),
      })),
    )}`,
  );
  return scopes;
}

// 【補足】候補の「最終利用時刻」をナノ秒（bigint）で返す。並べ替えで新しいものを残すために使う。
// 優先順: 最後のユーザープロンプト時刻 → トランスクリプト（`<id>.jsonl`）の mtime → サイドカーの mtime。
// `1_000_000n` は BigInt リテラル（ミリ秒 → ナノ秒の換算）。
async function candidateActivityNs(
  service: ReturnType<typeof createWorkspaceRuntimeSessionService>,
  plan: WorktreeCleanupPlan,
): Promise<bigint> {
  const archiveState =
    plan.sidecarPath === service.getWorktreeSessionPath(plan.sessionId)
      ? 'active'
      : 'archived';
  const promptTime = await service.getLastUserPromptAt(
    plan.sessionId,
    archiveState,
  );
  if (promptTime !== undefined) {
    const milliseconds = Date.parse(promptTime);
    if (!Number.isFinite(milliseconds)) {
      throw new Error('invalid persisted session timestamp');
    }
    return BigInt(milliseconds) * 1_000_000n;
  }
  const transcriptPath = path.join(
    path.dirname(plan.sidecarPath),
    `${plan.sessionId}.jsonl`,
  );
  try {
    return (await fs.lstat(transcriptPath, { bigint: true })).mtimeNs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return (await fs.lstat(plan.sidecarPath, { bigint: true })).mtimeNs;
  }
}

async function isRetentionSessionPinned(
  organization: SessionOrganizationService,
  sessionId: string,
): Promise<boolean> {
  return organization.isSessionPinnedStrict(sessionId);
}

// 【補足】スケジュールタスク（cron タスク）に紐付いているセッション ID の集合。これらは後で再開される
// 予定があるので掃除しない。照合漏れを防ぐため、元の ID と正規化後の ID の両方を入れる。
async function boundRetentionSessionIds(
  runtime: WorkspaceRuntime,
): Promise<ReadonlySet<string>> {
  const bound = new Set<string>();
  for (const id of collectBoundSessionIds(
    await readCronTasks(runtime.workspaceCwd),
  )) {
    bound.add(id);
    bound.add(normalizeSessionIdForLookup(id));
  }
  return bound;
}

function isSessionBound(
  boundSessions: ReadonlySet<string>,
  sessionId: string,
): boolean {
  return (
    boundSessions.has(sessionId) ||
    boundSessions.has(normalizeSessionIdForLookup(sessionId))
  );
}

// 【補足】削除してよい候補を集める。手順:
// 1. active/archived のサイドカーディレクトリを列挙し、大文字小文字違いの ID の出現場所を集計する
//    （大文字小文字を区別しないファイルシステムでの取り違えを防ぐ）。
// 2. 各サイドカーについて、場所が一意であること（大文字小文字違いや両状態への重複が無いこと。違えば skipped に
//    記録して見送り）、preclassifyWorktreeCleanup() で計画が作れて未削除であること、管理ルートがこのランタイムの
//    ものであること（違えば例外 = 掃除全体を中止）を確認する。
// 3. 稼働中、退役処理中（fenced）、内部に登録ワークスペースあり、外部プロセス使用中、ピン留め、のいずれかなら除外。
// 4. ロック下で所有権を検証し、稼働中でもスケジュールタスクに紐付いてもおらず検証も通れば 'eligible' として候補へ。
//    稼働中でも紐付きでもなく所有権検証だけが失敗した場合は、削除記録の修復
//    （reconcileUnrecordedRemovedWorktree）を試み、成功すれば 'reconciled' として報告する。
// 5. 最終利用時刻の新しい順に並べ、先頭 limit 件（残すもの）を除き、古い順にして返す。
// coordinator.runExclusiveMany() はセッション単位の排他（アーカイブ操作などとの競合防止）。
async function collectEligible(
  scope: RetentionScope,
  registry: WorkspaceRegistry,
  service: ReturnType<typeof createWorkspaceRuntimeSessionService>,
  coordinator: SessionArchiveCoordinator,
  report: WorktreeRetentionReport,
): Promise<WorktreeCleanupPlan[]> {
  const boundSessions = await boundRetentionSessionIds(scope.runtime);
  const candidates: Array<WorktreeCleanupPlan & { activityNs: bigint }> = [];
  const seen = new Set<string>();
  const archiveStates = ['active', 'archived'] as const;
  const entriesByState = new Map<(typeof archiveStates)[number], string[]>();
  const locationsByLowerId = new Map<string, Set<string>>();
  for (const archiveState of archiveStates) {
    const directory = path.dirname(
      service.getWorktreeSessionPathForArchiveState('', archiveState),
    );
    let entries: string[];
    try {
      entries = (await fs.readdir(directory)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    entriesByState.set(archiveState, entries);
    for (const entry of entries) {
      let id: string | undefined;
      if (entry.endsWith('.worktree.json')) {
        id = entry.slice(0, -'.worktree.json'.length);
      } else if (entry.endsWith('.jsonl')) {
        id = entry.slice(0, -'.jsonl'.length);
      }
      if (!id) continue;
      const lower = id.toLowerCase();
      let set = locationsByLowerId.get(lower);
      if (!set) {
        set = new Set<string>();
        locationsByLowerId.set(lower, set);
      }
      set.add(`${archiveState}:${id}`);
    }
  }
  for (const archiveState of archiveStates) {
    const entries = entriesByState.get(archiveState);
    if (!entries) continue;
    for (const entry of entries) {
      if (!entry.endsWith('.worktree.json')) continue;
      const sessionId = entry.slice(0, -'.worktree.json'.length);
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      const caseVariants = locationsByLowerId.get(sessionId.toLowerCase());
      const location = await service.getMaintainableSessionLocation(sessionId);
      const otherState = archiveState === 'active' ? 'archived' : 'active';
      const otherSidecar = await fs
        .lstat(
          service.getWorktreeSessionPathForArchiveState(sessionId, otherState),
        )
        .catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        });
      if (
        (caseVariants?.size ?? 0) > 1 ||
        location !== archiveState ||
        otherSidecar !== null
      ) {
        report.skipped.push(
          `session archive location is not unique: ${sessionId}`,
        );
        continue;
      }
      const plan = await preclassifyWorktreeCleanup(
        service,
        sessionId,
        scope.runtime.workspaceCwd,
        { worktreeRoot: scope.worktreeRoot.normalized },
      );
      if (!plan || plan.sidecar.worktreeRemoved !== undefined) continue;
      const planRoot = resolveManagedWorktreePath(
        new GitWorktreeService(plan.sidecar.originalCwd, {
          worktreeRoot: scope.worktreeRoot.normalized,
        }).getUserWorktreesDir(),
      );
      if (!scope.managedRoots.has(planRoot)) {
        throw new Error('management root is not attested to this runtime');
      }
      const organization = new SessionOrganizationService(
        scope.runtime.workspaceCwd,
      );
      if (sessionLiveOnBridge(scope.runtime.bridge, sessionId)) {
        continue;
      }
      if (isBridgeSessionRetirementFenced(scope.runtime.bridge, sessionId)) {
        continue;
      }
      if (hasRegisteredWorkspaceInsideCheckout(registry, plan.lockKey)) {
        continue;
      }
      if (await ownerProcessActive(sessionId, plan.sidecar)) continue;
      if (await isRetentionSessionPinned(organization, sessionId)) continue;
      const release = await acquireWorktreeCleanupLock(plan);
      try {
        const eligibility = await coordinator.runExclusiveMany(
          [sessionId],
          async () => {
            const ownership = await verifyWorktreeCleanupOwnership(plan, (id) =>
              sessionLiveOnBridge(scope.runtime.bridge, id),
            );
            const claimed =
              sessionLiveOnBridge(scope.runtime.bridge, sessionId) ||
              isSessionBound(boundSessions, sessionId);
            if (!claimed && ownership.ok) return 'eligible';
            if (claimed) return 'ineligible';
            return (await reconcileUnrecordedRemovedWorktree(
              service,
              plan.sessionId,
              plan.sidecarPath,
              plan.lockKey,
              planRoot,
              (id) => sessionLiveOnBridge(scope.runtime.bridge, id),
              scope.worktreeRoot.normalized,
            ))
              ? 'reconciled'
              : 'ineligible';
          },
        );
        if (eligibility === 'ineligible') continue;
        if (eligibility === 'reconciled') {
          report.skipped.push(
            `worktree removal record reconciled from snapshot: ${sessionId}`,
          );
          continue;
        }
      } catch {
        // A moved sidecar or an archive transition only makes this advisory
        // candidate ineligible; the locked deletion check remains decisive.
        // サイドカーの移動やアーカイブ状態の遷移は、この参考的な候補を不適格にするだけ。最終判断はロック下での削除チェックが行う。
        continue;
      } finally {
        release();
      }
      candidates.push({
        ...plan,
        activityNs: await candidateActivityNs(service, plan),
      });
    }
  }
  // 【補足】並べ替え: activityNs の降順（新しい順）、同時刻なら lockKey の昇順。slice(limit) で新しい
  // limit 件を除外し、reverse() で古い順にする。最後の map で activityNs を分割代入により取り除く
  // （`_activityNs` の先頭 `_` は未使用変数の lint 警告を避ける慣習）。
  return candidates
    .sort(
      (a, b) =>
        (a.activityNs === b.activityNs
          ? 0
          : a.activityNs < b.activityNs
            ? 1
            : -1) ||
        (a.lockKey < b.lockKey ? -1 : a.lockKey > b.lockKey ? 1 : 0),
    )
    .slice(scope.limit)
    .reverse()
    .map(({ activityNs: _activityNs, ...plan }) => plan);
}

// 【補足】削除を見送った（保全した）試行で作ってしまったスナップショットを、冗長なら削除する。
// チェックアウトが無傷で残り、スナップショットの内容と一致し、所有権も確認できる場合に限り、
// この試行で作った組だけを消す（既存や他セッションのアーカイブには触れない）。
async function discardPreservedAttemptSnapshot(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  plan: WorktreeCleanupPlan,
  snapshot: NonNullable<
    Awaited<ReturnType<typeof executeWorktreeCleanup>>['snapshot']
  >,
  canContinue: () => boolean,
): Promise<void> {
  const service = createWorkspaceRuntimeSessionService(runtime);
  const current = await preclassifyWorktreeCleanup(
    service,
    plan.sessionId,
    runtime.workspaceCwd,
    { worktreeRoot: plan.worktreeRoot },
  );
  if (!current || current.sidecar.worktreeRemoved !== undefined) return;
  const ownership = await verifyWorktreeCleanupOwnership(current, (id) =>
    sessionLiveOnBridge(runtime.bridge, id),
  );
  if (!ownership.ok) return;
  if (!assertCurrentRuntime(registry, runtime, canContinue)) {
    return;
  }
  // Restrict deletion to the pair created by this attempt. Pre-existing or
  // other-session archives are never promoted or pruned as orphans.
  // 削除対象をこの試行で作った組に限定する。既存のアーカイブや他セッションのアーカイブを、孤児として昇格させたり刈り取ったりは決してしない。
  const selected = await selectWorktreeSnapshot({
    directory: path.dirname(plan.sidecarPath),
    sessionId: plan.sessionId,
    slug: plan.sidecar.slug,
    archiveKey: path.basename(snapshot.snapshotPath),
  });
  if (
    !selected ||
    selected.snapshotPath !== snapshot.snapshotPath ||
    selected.metaPath !== snapshot.metaPath
  ) {
    return;
  }
  const [hiddenIndex, pending, populatedGitlink] = await Promise.all([
    hasHiddenIndexBit(current.lockKey),
    worktreeHasPendingGitOperation(current.lockKey),
    worktreeHasPopulatedGitlink(current.lockKey),
  ]);
  if (hiddenIndex || pending || populatedGitlink) return;
  if (
    !(await verifyRestoredWorktreeSnapshot({
      worktreePath: current.lockKey,
      snapshotPath: selected.snapshotPath,
      meta: selected.meta,
    }))
  ) {
    return;
  }
  // Pin/liveness vetoes checkout removal. It does not require keeping an
  // already redundant pair once ownership and the intact checkout are proven.
  // ピン留め/稼働中はチェックアウトの削除を拒否する理由になる。だが所有権と無傷のチェックアウトが証明されれば、既に冗長な組を残しておく必要はない。
  if (
    !assertCurrentRuntime(registry, runtime, canContinue) ||
    !(
      await verifyWorktreeCleanupOwnership(current, (id) =>
        sessionLiveOnBridge(runtime.bridge, id),
      )
    ).ok
  ) {
    return;
  }
  await fs.unlink(selected.metaPath);
  await fs.unlink(selected.snapshotPath);
}

// 【補足】物理削除の前に、サイドカーへ worktreeRemoved.archiveKey（どのスナップショットから復元できるか）を
// 書き込んで永続化する。スナップショットの組が揃っていて、チェックアウトの内容と一致することも確認する。
// これが無いと、削除後にリストアの手がかりが失われる。executeWorktreeCleanup() の beforeRemoval から呼ばれる。
async function persistRetainedAttemptBinding(
  plan: WorktreeCleanupPlan,
  snapshot: WorktreeSnapshotPaths,
): Promise<void> {
  const archiveKey = path.basename(snapshot.snapshotPath);
  const selected = await selectWorktreeSnapshot({
    directory: path.dirname(plan.sidecarPath),
    sessionId: plan.sessionId,
    slug: plan.sidecar.slug,
    archiveKey,
  });
  if (
    !selected ||
    selected.snapshotPath !== snapshot.snapshotPath ||
    selected.metaPath !== snapshot.metaPath
  ) {
    throw new Error('The retained snapshot pair is incomplete');
  }
  if (
    !(await verifyRestoredWorktreeSnapshot({
      worktreePath: plan.lockKey,
      snapshotPath: selected.snapshotPath,
      meta: selected.meta,
    }))
  ) {
    throw new Error('The checkout no longer matches the retained snapshot');
  }
  const current = await readWorktreeSessionStrict(plan.sidecarPath);
  // This binding must be durable before the destructive operation. A failed
  // write therefore abandons the removal rather than losing recovery state.
  // この結び付けは破壊的な操作の前に永続化されていなければならない。したがって書き込みに失敗したら、復旧情報を失うのではなく削除を断念する。
  if (
    current.state !== 'valid' ||
    (current.session.worktreeRemoved !== undefined &&
      current.session.worktreeRemoved.archiveKey !== archiveKey)
  ) {
    throw new Error('The worktree record changed before retention binding');
  }
  await writeWorktreeSession(plan.sidecarPath, {
    ...current.session,
    worktreeRemoved: { archiveKey },
  });
  const persisted = await readWorktreeSessionStrict(plan.sidecarPath);
  if (
    persisted.state !== 'valid' ||
    persisted.session.worktreeRemoved?.archiveKey !== archiveKey
  ) {
    throw new Error('The retained snapshot binding could not be persisted');
  }
}

// 【補足】削除が拒否・失敗した場合に、persistRetainedAttemptBinding() で書いた worktreeRemoved を取り消す
// （チェックアウトが残っているのに「削除済み」と記録されたままになるのを防ぐ）。removalAttempted が true なら、
// 部分的に削除されていないかをスナップショットとの一致で確認し、一致しなければ記録を残す（false を返す）。
async function clearRejectedAttemptBinding(
  runtime: WorkspaceRuntime,
  plan: WorktreeCleanupPlan,
  snapshot: WorktreeSnapshotPaths,
  removalAttempted: boolean,
): Promise<boolean> {
  const archiveKey = path.basename(snapshot.snapshotPath);
  const current = await readWorktreeSessionStrict(plan.sidecarPath);
  if (
    current.state !== 'valid' ||
    current.session.worktreeRemoved?.archiveKey !== archiveKey ||
    !(
      await verifyWorktreeCleanupOwnership(plan, (id) =>
        sessionLiveOnBridge(runtime.bridge, id),
      )
    ).ok
  ) {
    return false;
  }
  // A late prune or branch cleanup might have partly removed the checkout.
  // 後段の prune やブランチ削除がチェックアウトを部分的に消してしまったかもしれない。
  if (removalAttempted) {
    const selected = await selectWorktreeSnapshot({
      directory: path.dirname(plan.sidecarPath),
      sessionId: plan.sessionId,
      slug: plan.sidecar.slug,
      archiveKey,
    });
    if (
      !selected ||
      selected.snapshotPath !== snapshot.snapshotPath ||
      selected.metaPath !== snapshot.metaPath ||
      !(await verifyRestoredWorktreeSnapshot({
        worktreePath: plan.lockKey,
        snapshotPath: snapshot.snapshotPath,
        meta: selected.meta,
      }))
    ) {
      return false;
    }
  }
  const restored = { ...current.session };
  delete restored.worktreeRemoved;
  await writeWorktreeSession(plan.sidecarPath, restored);
  const persisted = await readWorktreeSessionStrict(plan.sidecarPath);
  return (
    persisted.state === 'valid' &&
    persisted.session.worktreeRemoved === undefined
  );
}

// 【補足】removeRetainedCheckout() の結果を表す文字列リテラルのユニオン型（Java の enum に近い用途）。
// 'disabled' / 'limit-changed' / 'root-changed' は設定が途中で変わったことを示し、掃除ループを中断させる。
type RetainedCheckoutRemovalOutcome =
  | 'removed'
  | 'skipped'
  | 'disabled'
  | 'limit-changed'
  | 'root-changed';

// 【補足】1 つの候補を実際に削除する。クリーンアップロック + セッション単位の排他の下で:
// 1. 所有権・ピン留め・退役処理中を再確認し、設定（保持数・worktree.root）が変わっていないか読み直す。
// 2. executeWorktreeCleanup() を requireSnapshot: true で呼ぶ（必ずスナップショットを取る）。
//    - beforeRemoval: 稼働中等の再確認後、スナップショットの結び付けをサイドカーに永続化する。
//    - beforePhysicalRemoval: スコープを再計算し、管理ルートを今もこのランタイムが単独所有しているかを確認する。
// 3. 削除されなかった場合は結び付けを取り消し、冗長なスナップショットを片付ける。
async function removeRetainedCheckout(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
  plan: WorktreeCleanupPlan,
  expectedRoot: RetentionScope['root'],
  expectedRepoTop: RetentionScope['repoTop'],
  expectedWorktreeRoot: string,
  expectedLimit: number,
  canContinue: () => boolean,
  onBindingPersisted?: () => void,
): Promise<RetainedCheckoutRemovalOutcome> {
  const release = await acquireWorktreeCleanupLock(plan);
  try {
    return await coordinator.runExclusiveMany([plan.sessionId], async () => {
      const ownership = await verifyWorktreeCleanupOwnership(plan, (id) =>
        sessionLiveOnBridge(runtime.bridge, id),
      );
      if (!ownership.ok || plan.sidecar.worktreeRemoved !== undefined) {
        return 'skipped';
      }
      const organization = new SessionOrganizationService(runtime.workspaceCwd);
      if (await isRetentionSessionPinned(organization, plan.sessionId)) {
        return 'skipped';
      }
      if (isBridgeSessionRetirementFenced(runtime.bridge, plan.sessionId)) {
        return 'skipped';
      }
      // Re-read the configured retention limit and root after acquiring the
      // ownership and session locks, before starting snapshot capture: settings
      // may have been disabled (`0`), raised, or retargeted while waiting.
      //
      // 日本語
      // 所有権ロックとセッションロックを取得した後、スナップショットのキャプチャを始める前に、設定された
      // 保持数とルートを読み直す: 待っている間に設定が無効化（`0`）、引き上げ、または別の場所へ変更されたかもしれない。
      const locked = readRetentionSettings(runtime);
      if (locked.limit === 0) {
        return 'disabled';
      }
      if (locked.worktreeRoot.normalized !== expectedWorktreeRoot) {
        return 'root-changed';
      }
      if (locked.limit !== expectedLimit) {
        return 'limit-changed';
      }
      let attemptSnapshot: WorktreeSnapshotPaths | undefined;
      let physicalRemovalEntered = false;
      let outcome: Awaited<ReturnType<typeof executeWorktreeCleanup>>;
      try {
        outcome = await executeWorktreeCleanup(plan, {
          requireSnapshot: true,
          beforeRemoval: async (snapshot) => {
            if (!assertCurrentRuntime(registry, runtime, canContinue)) {
              return false;
            }
            if (await isRetentionSessionPinned(organization, plan.sessionId)) {
              return false;
            }
            if (sessionLiveOnBridge(runtime.bridge, plan.sessionId))
              return false;
            if (isBridgeSessionRetirementFenced(runtime.bridge, plan.sessionId))
              return false;
            if (hasRegisteredWorkspaceInsideCheckout(registry, plan.lockKey))
              return false;
            if (await ownerProcessActive(plan.sessionId, plan.sidecar))
              return false;
            if (
              isSessionBound(
                await boundRetentionSessionIds(runtime),
                plan.sessionId,
              )
            ) {
              return false;
            }
            if (snapshot) {
              attemptSnapshot = snapshot;
              await persistRetainedAttemptBinding(plan, snapshot);
              onBindingPersisted?.();
            }
            return true;
          },
          beforePhysicalRemoval: async () => {
            if (
              !runtime.trusted ||
              expectedRoot === undefined ||
              !assertCurrentRuntime(registry, runtime, canContinue)
            ) {
              return false;
            }
            const scopes = await loadScopes(runtime, registry);
            if (!scopes) return false;
            const current = scopes.find(
              (candidate) => candidate.runtime === runtime,
            );
            if (
              current?.root !== expectedRoot ||
              current.worktreeRoot.normalized !== expectedWorktreeRoot ||
              current.sharedWithNonActive
            ) {
              return false;
            }
            const evaluated = new Set(
              scopes.map((candidate) => candidate.runtime.workspaceId),
            );
            for (const entry of registry.listEntries()) {
              if (
                entry.state === 'active' &&
                evaluated.has(entry.workspaceId)
              ) {
                continue;
              }
              if (entry.workspaceId === runtime.workspaceId) {
                if (entry.state !== 'active') return false;
                continue;
              }
              const entryRepoTop = await retentionRepoTop(entry.workspaceCwd);
              if (
                entryRepoTop !== undefined &&
                entryRepoTop === expectedRepoTop
              ) {
                return false;
              }
              // Plain non-Git workspaces are excluded only after the full ancestor
              // probe proves that absence, never when Git discovery is unreadable.
              // 素の非 Git ワークスペースは、祖先ディレクトリの完全な調査で Git が無いと証明された後にだけ除外する。Git の検出が読めない場合は決して除外しない。
              evaluated.add(entry.workspaceId);
            }
            const latestEntries = registry.listEntries();
            if (
              latestEntries.some((entry) => !evaluated.has(entry.workspaceId))
            ) {
              return false;
            }
            if (
              !registry.list().includes(runtime) ||
              !assertCurrentRuntime(registry, runtime, canContinue)
            ) {
              return false;
            }
            const holders = scopes.filter(
              (candidate) => candidate.root === expectedRoot,
            );
            if (
              holders.length !== 1 ||
              holders[0]?.runtime !== runtime ||
              holders.some(
                (candidate) =>
                  candidate.settingsError !== undefined ||
                  candidate.sharedWithNonActive,
              )
            ) {
              return false;
            }
            // These reads intentionally follow the current scope discovery, rather
            // than repeating the stale state seen before binding persistence.
            // これらの読み取りは、結び付けの永続化前に見た古い状態を繰り返すのではなく、意図的に現在のスコープ検出の後に行う。
            const organization = new SessionOrganizationService(
              runtime.workspaceCwd,
            );
            if (await isRetentionSessionPinned(organization, plan.sessionId)) {
              return false;
            }
            if (sessionLiveOnBridge(runtime.bridge, plan.sessionId))
              return false;
            if (isBridgeSessionRetirementFenced(runtime.bridge, plan.sessionId))
              return false;
            if (hasRegisteredWorkspaceInsideCheckout(registry, plan.lockKey))
              return false;
            if (await ownerProcessActive(plan.sessionId, plan.sidecar))
              return false;
            if (
              isSessionBound(
                await boundRetentionSessionIds(runtime),
                plan.sessionId,
              )
            ) {
              return false;
            }
            const allowed = runtime.trusted && canContinue();
            // Only the post-binding pass (after beforeRemoval assigned
            // attemptSnapshot) precedes removeUserWorktree.
            // removeUserWorktree の直前に来るのは、結び付け後のパス（beforeRemoval が attemptSnapshot を設定した後）だけ。
            // 【補足】executeWorktreeCleanup はガードを beforeRemoval の前後で 2 回実行するため、1 回目（まだ attemptSnapshot が無い）では
            // physicalRemovalEntered を立てない。これが立った後の例外では、結び付けを取り消さない（削除が進んだ可能性があるため）。
            if (allowed && attemptSnapshot !== undefined) {
              physicalRemovalEntered = true;
            }
            return allowed;
          },
        });
      } catch (error) {
        if (attemptSnapshot && !physicalRemovalEntered) {
          await clearRejectedAttemptBinding(
            runtime,
            plan,
            attemptSnapshot,
            false,
          ).catch(() => undefined);
        }
        throw error;
      }
      if (outcome.removed) {
        return outcome.snapshot !== undefined ? 'removed' : 'skipped';
      }
      if (
        attemptSnapshot &&
        !(await clearRejectedAttemptBinding(
          runtime,
          plan,
          attemptSnapshot,
          outcome.removal !== undefined,
        ))
      ) {
        return 'skipped';
      }
      if (
        outcome.snapshot?.checkoutMatchesCapture &&
        assertCurrentRuntime(registry, runtime, canContinue)
      ) {
        await discardPreservedAttemptSnapshot(
          runtime,
          registry,
          plan,
          outcome.snapshot,
          canContinue,
        );
      }
      return 'skipped';
    });
  } finally {
    release();
  }
}

// 【補足】1 回分の掃除の公開エントリポイント。runWithWorkspaceRuntimeStorage() で、このランタイムの
// セッション保存先（sessionRuntimeBaseDir）を AsyncLocalStorage の文脈に設定してから本体を実行する
// （packages/core/src/config/storage.ts の Storage.runWithResolvedRuntimeBaseDir()）。
// canContinue は長い処理の途中で中断すべきかを返すコールバック（スケジューラ停止時に false）。
export async function sweepWorktreeRetentionOnce(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
  canContinue: () => boolean = () => true,
): Promise<WorktreeRetentionReport> {
  return runWithWorkspaceRuntimeStorage(runtime, () =>
    sweepWorktreeRetentionOnceInStorage(
      runtime,
      registry,
      coordinator,
      canContinue,
    ),
  );
}

// 【補足】掃除の本体。前提条件（信頼済み・active・設定が読める・管理ルートを単独所有・非 active な
// 兄弟と共有していない）を満たさなければ理由を report.skipped に入れて何もしない。候補ごとに設定を
// 読み直し、変化していればループを中断する。finally で、カタログ（セッション一覧）に影響する変更が
// あった場合はセッション一覧キャッシュを無効化し、bridge にカタログ変更を通知する。
async function sweepWorktreeRetentionOnceInStorage(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
  canContinue: () => boolean,
): Promise<WorktreeRetentionReport> {
  const report: WorktreeRetentionReport = {
    removed: [],
    skipped: [],
    issues: [],
  };
  if (!runtime.trusted) {
    report.skipped.push('runtime is not trusted');
    return report;
  }
  if (!assertCurrentRuntime(registry, runtime, canContinue)) {
    const entry = registry.getManagedEntryByWorkspaceId(runtime.workspaceId);
    writeStderrLine(
      `qwen serve: retention inactive workspace=${safeLogValue(runtime.workspaceCwd)} id=${safeLogValue(runtime.workspaceId)} state=${safeLogValue(entry?.state)} identityMatch=${safeLogValue(entry?.current?.runtime === runtime)} guardClosed=${safeLogValue(entry?.current?.guard.closed)}`,
    );
    report.skipped.push('runtime is not active');
    return report;
  }
  const scopes = await loadScopes(runtime, registry);
  if (!scopes) return report;
  const scope = scopes.find((candidate) => candidate.runtime === runtime);
  if (scope?.settingsError !== undefined) {
    report.skipped.push(
      `retention settings cannot be read for this root: ${scope.settingsError}`,
    );
    return report;
  }
  if (
    !scope?.root ||
    scopes.some(
      (candidate) =>
        !candidate.root &&
        (candidate.repoTop === undefined ||
          candidate.repoTop === scope.repoTop),
    )
  ) {
    report.skipped.push('management root cannot be uniquely attested');
    return report;
  }
  const holders = scopes.filter((candidate) => candidate.root === scope.root);
  const holderSettingsError = holders.find(
    (candidate) => candidate.settingsError !== undefined,
  )?.settingsError;
  if (holderSettingsError !== undefined) {
    report.skipped.push(
      `retention settings cannot be read for this root: ${holderSettingsError}`,
    );
    return report;
  }
  if (
    holders.length !== 1 ||
    holders[0]?.runtime !== runtime ||
    scope.sharedWithNonActive
  ) {
    report.skipped.push('management root is shared');
    return report;
  }
  const service = createWorkspaceRuntimeSessionService(runtime);
  let candidates: WorktreeCleanupPlan[];
  let bindingPersisted = false;
  try {
    try {
      candidates = await collectEligible(
        scope,
        registry,
        service,
        coordinator,
        report,
      );
    } catch (error) {
      report.issues.push(
        error instanceof Error ? error.message : String(error),
      );
      return report;
    }
    writeStderrLine(
      `qwen serve: retention candidates workspace=${safeLogValue(runtime.workspaceCwd)} count=${candidates.length}`,
    );
    for (const plan of candidates) {
      if (!assertCurrentRuntime(registry, runtime, canContinue)) {
        report.skipped.push(`${plan.sessionId}: runtime drained`);
        continue;
      }
      // Re-read the limit for every candidate: a capture is minutes of work
      // on a large checkout, so retention may have been disabled
      // (`worktree.maxRetained: 0`) or raised since this sweep started.
      // Without this re-check the sweep kept capturing and removing remaining
      // candidates against a stale plan.
      //
      // 日本語
      // 候補ごとに保持数を読み直す: 大きなチェックアウトのキャプチャには数分かかるので、この掃除の開始後に
      // 保持が無効化（`worktree.maxRetained: 0`）されたり引き上げられたりしている可能性がある。
      // この再確認が無かった頃は、古い計画のまま残りの候補のキャプチャと削除を続けてしまっていた。
      let sweepSettings: ReturnType<typeof readRetentionSettings>;
      try {
        sweepSettings = readRetentionSettings(runtime);
      } catch (error) {
        report.issues.push(
          error instanceof Error ? error.message : String(error),
        );
        break;
      }
      if (sweepSettings.limit === 0) {
        report.skipped.push('retention disabled during sweep');
        break;
      }
      if (
        sweepSettings.worktreeRoot.normalized !== scope.worktreeRoot.normalized
      ) {
        report.skipped.push('worktree.root retargeted during sweep');
        break;
      }
      if (sweepSettings.limit !== scope.limit) {
        report.skipped.push('retention limit changed during sweep');
        break;
      }
      try {
        const outcome = await removeRetainedCheckout(
          runtime,
          registry,
          coordinator,
          plan,
          scope.root,
          scope.repoTop,
          scope.worktreeRoot.normalized,
          scope.limit,
          canContinue,
          () => {
            bindingPersisted = true;
          },
        );
        if (outcome === 'removed') {
          report.removed.push(plan.sessionId);
        } else if (outcome === 'disabled') {
          report.skipped.push('retention disabled during sweep');
          break;
        } else if (outcome === 'root-changed') {
          report.skipped.push('worktree.root retargeted during sweep');
          break;
        } else if (outcome === 'limit-changed') {
          report.skipped.push('retention limit changed during sweep');
          break;
        } else {
          report.skipped.push(plan.sessionId);
        }
      } catch (error) {
        report.issues.push(
          `${plan.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return report;
  } finally {
    const catalogChanged =
      bindingPersisted ||
      report.removed.length > 0 ||
      report.skipped.some((entry) =>
        entry.startsWith('worktree removal record reconciled from snapshot: '),
      );
    if (catalogChanged) {
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        workspaceCwd: runtime.workspaceCwd,
        archiveStates: ['active', 'archived'],
      });
      if (assertCurrentRuntime(registry, runtime, canContinue)) {
        runtime.bridge.markSessionCatalogChanged?.();
      }
    }
  }
}

// 【補足】startWorktreeRetention() が返す制御用オブジェクト。stop() でタイマーを止め、実行中の掃除の完了を待つ。
// activeWork は掃除が実行中かどうか（getter）。
export interface WorktreeRetentionController {
  stop: () => Promise<void>;
  readonly activeWork: boolean;
}

// 【補足】定期掃除を開始する。呼び出し元: packages/cli/src/serve/server.ts（ワークスペースランタイムの起動時）。
// - 起動直後に 1 回 tick() し、以後 intervalMs ごとに setInterval で実行する。
// - inFlight で多重実行を防ぐ（前回の掃除が終わるまで次の tick は何もしない）。
// - timer.unref() により、このタイマーだけが残っていても Node.js プロセスの終了を妨げない。
// - 例外は catch してログに出すだけで、スケジューラ自体は止めない。
export function startWorktreeRetention(
  runtime: WorkspaceRuntime,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
  intervalMs = RETENTION_INTERVAL_MS,
): WorktreeRetentionController {
  writeStderrLine(
    `qwen serve: worktree retention scheduler start workspace=${safeLogValue(runtime.workspaceCwd)}`,
  );
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  const tick = () => {
    if (stopped || inFlight) return;
    inFlight = runWithWorkspaceRuntimeStorage(runtime, () =>
      sweepWorktreeRetentionOnce(
        runtime,
        registry,
        coordinator,
        () => !stopped,
      ),
    )
      .then((result) => {
        for (const reason of [...result.skipped, ...result.issues]) {
          writeStderrLine(
            `qwen serve: worktree retention preserved state workspace=${safeLogValue(runtime.workspaceCwd)} reason=${safeLogValue(reason)}`,
          );
        }
      })
      .catch((error: unknown) => {
        writeStderrLine(
          `qwen serve: worktree retention paused workspace=${safeLogValue(runtime.workspaceCwd)} reason=${safeLogValue(error instanceof Error ? error.message : String(error))}`,
        );
      })
      .finally(() => {
        inFlight = undefined;
      });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return {
    get activeWork() {
      return inFlight !== undefined;
    },
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
