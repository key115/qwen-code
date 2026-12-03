/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { BRAND_NAME, BRAND_WORKTREE_OWNER_FILE } from '../config/brand.js';
import type { Config } from '../config/config.js';
import { clearSessionPromptCaches } from '../context/system-context.js';
import type { TranscriptWorktreeSession } from '../protocol/transcript/entry.js';
import type { TranscriptWriterHandle } from './transcript/writer-handle.js';
import {
  getOriginalCwd,
  setCwd,
  setOriginalCwd,
  hasIsolatedShellSession,
  runWithShellSession,
} from '../utils/Shell.js';
import { resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import { runLogger } from '../utils/runLogger.js';
import { isMissingPathError } from '../utils/errors.js';
import { isFsTouchUnsafePath } from '../utils/pathShape.js';
import { runWithWorkspaceTransition } from '../utils/workspaceTransition.js';
import type {
  FinalizeWorktreeRequest,
  FinalizeWorktreeResult,
  LeaveWorktreeRequest,
  LeaveWorktreeResult,
  PreparedWorktree,
  WorktreeRequest,
  WorktreeInspection,
  WorktreeMaterialization,
  WorktreeRemoveHookResult,
  WorktreeSettings,
} from './worktree/contracts.js';
import {
  cleanupWorktreeSession,
  cleanupCreatedWorktreeForSession,
  countWorktreeChanges,
  readWorktreeBaseCommit,
  createWorktreeForSession,
  findProjectRootForWorktree,
  resolveExistingWorktreeForSession,
  WorktreeRepositoryNotFoundError,
} from './worktreeService.js';
import { validateWorktreeSlug, worktreePathFor } from './worktree/naming.js';
import { canonicalizeWorktreePath } from './worktree/pathIdentity.js';
import {
  addWorktreeReservation,
  withWorktreeReservation,
  type WorktreeCreationReservation,
} from './worktree/creationReservation.js';
import {
  claimWorktreeOwnership,
  claimReusableWorktreeOwnership,
  getWorktreeEntryOwnership,
  getWorktreeOwnerClaimId,
  rollbackReusableWorktreeOwnership,
  hasRegisteredWorktree,
  inspectWorktreeOwnership,
  isWorktreeOwnedBySession,
  prepareHookWorktreeOwnershipRelease,
  readWorktreeOwnerState,
  releaseWorktreeOwnershipForHandoff,
  releaseWorktreeOwnership,
  type WorktreeOwnerState,
} from './worktree-owner-state.js';

// 【補足】このファイルの役割:
// - セッション単位で git worktree（同じリポジトリの別作業ディレクトリ）へ「入る / 再開する / 出る / 終了処理する」を管理するサービス。
// - 主な公開 API は末尾の worktreeSessionService（prepare / enter / restore / leave / finalize）。
//   呼び出し元: config/worktreeRuntime.ts（prepare・enter・restore）、CLI のセッション削除・フォーク処理など。
// - 実際の git 操作は worktreeService.ts、所有権（owner）マーカーの読み書きは worktree-owner-state.ts、
//   排他ロックは worktree/creationReservation.ts に委譲する。
// - 重要な概念:
//   * owner: その worktree を作った（削除してよい）セッション。attached: 他人の worktree に相乗りしているだけで削除権限なし。
//   * pendingExit: 退出処理の途中で中断したことを示す JSONL 上の印。再開時に restore() が退出を完了させる。
//   * pendingOwnerReleasePath: worktree を切り替えた際、まだ解放できていない旧 worktree の owner。後で清算（settle）する。
// - 設計の要点: 「実行時状態（Config / cwd）」と「永続状態（transcript JSONL）」と「owner マーカー」の 3 つを、
//   途中で失敗してもクラッシュしても矛盾しないよう、順序とロールバックを細かく制御している。
// - 既存コメントは中国語で書かれているため、各コメントの直下に（訳）として日本語訳を付けている。
//
// 【補足】worktree 作成をユーザー定義の Hook（WorktreeCreate / WorktreeRemove）に任せる場合のアダプター。
// Hook が設定されていると git worktree add の代わりに外部コマンドで作業ディレクトリを用意する。
export interface WorktreeCreateHookAdapter {
  hasWorktreeCreateHook: () => boolean;
  executeWorktreeCreateHook: (name: string) => Promise<{ worktreePath: string }>;
}

export interface WorktreeRemoveHookAdapter {
  executeWorktreeRemoveHook: (
    worktreePath: string,
  ) => Promise<WorktreeRemoveHookResult | boolean>;
}

/** 仅在 prepare 调用期间存在，不写入 Config 或 JSONL。 （prepare 呼び出しの間だけ存在し、Config や JSONL には書き込まれない） */
export interface WorktreePrepareContext {
  sessionId: string;
  activeWorktreeSettings?: WorktreeSettings;
  createHookAdapter?: WorktreeCreateHookAdapter;
  removeHookAdapter?: WorktreeRemoveHookAdapter;
}

// 【補足】enter / restore / leave / finalize に渡される実行コンテキスト。
// - phase: 'runtime'（通常操作中）か 'restore'（セッション再開中）か。restore 中の enter は禁止。
// - recordWorktreeState: transcript（JSONL）へ worktree 状態を即時書き込むコールバック。null は「worktree 外」を意味する。
export interface WorktreeSessionContext {
  config: Config;
  sessionId: string;
  phase: 'runtime' | 'restore';
  /** 所有入口均在 Writer 就绪后执行，不能绕过持久化。 （どの入口も transcript の Writer が準備できてから実行され、永続化を迂回できない） */
  recordWorktreeState: (
    state: TranscriptWorktreeSession | null,
    discardLegacyFileHistorySnapshots?: boolean,
  ) => Promise<void>;
  removeHookAdapter?: WorktreeRemoveHookAdapter;
}

// 【補足】restore() の結果を表す判別共用体（discriminated union）。status の値で他のフィールドが決まる。
// Java なら sealed interface + record 3 種に相当。
// - restored: worktree に戻れた / fallback: worktree が無いなどで元のディレクトリへ戻った / failed: 復元不可
export type WorktreeRestoreResult =
  | { status: 'restored'; settings: WorktreeSettings }
  | { status: 'fallback'; pendingCleanup?: string }
  | {
      status: 'failed';
      message: string;
    };

// 【補足】`A & B` は交差型（intersection type）。WorktreeSettings の全フィールド + entryWarning を持つ型になる。
export type WorktreeEnterResult = WorktreeSettings & {
  /** 目标状态已提交，但补偿未完整完成时返回给调用方的瞬时警告。 （目的の状態は確定したが、補償処理が完全には終わらなかったときに呼び出し元へ返す一時的な警告） */
  entryWarning?: string;
};

export interface WorktreeSessionService {
  prepare(
    context: WorktreePrepareContext,
    request: WorktreeRequest,
  ): Promise<PreparedWorktree>;
  enter(
    context: WorktreeSessionContext,
    prepared: PreparedWorktree,
  ): Promise<WorktreeEnterResult>;
  restore(
    context: WorktreeSessionContext,
    state: TranscriptWorktreeSession,
  ): Promise<WorktreeRestoreResult>;
  leave(
    context: WorktreeSessionContext,
    request: LeaveWorktreeRequest,
  ): Promise<LeaveWorktreeResult>;
  finalize(
    context: WorktreeSessionContext,
    request: FinalizeWorktreeRequest,
  ): Promise<FinalizeWorktreeResult>;
}

// 【補足】Config / シェル / プロセスの「現在どのディレクトリで動いているか」を丸ごと記録したスナップショット。
// 切り替え前に captureRuntimeSnapshot() で保存し、失敗時は applyWorktreeRuntimeState() でこの状態に戻す（ロールバック用）。
interface RuntimeSnapshot {
  targetDir: string;
  workingDir: string;
  shellOriginalCwd: string;
  workspaceDirectories: readonly string[];
  worktreeSettings: WorktreeSettings | undefined;
  processCwd: string;
}

// 预占只绑定本次 prepare 结果，不增加 PreparedWorktree/Config/JSONL 状态字段。
// （訳）予約（ロック）はこの prepare 呼び出しの結果にだけ結び付け、PreparedWorktree / Config / JSONL に状態フィールドを増やさない。
// 【補足】WeakMap はキー（PreparedWorktree オブジェクト）が GC されると値も自動で消える Map。prepare() で取得したロックを
// enter() まで持ち回し、enter() 終了時（worktreeSessionService.enter の finally）で解放・削除する。
const creationReservations = new WeakMap<
  PreparedWorktree,
  WorktreeCreationReservation[]
>();

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// 【補足】candidate が root 自身かその配下かを判定する。path.relative の結果が '..' で始まる・絶対パスになる場合は外側。
// 例: isInsidePath('/a', '/a/b') → true、isInsidePath('/a', '/ab') → false（文字列の前方一致ではないのが重要）。
function isInsidePath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

// 【補足】記録された worktreeCwd が worktreePath の内側にあることを、シンボリックリンク解決後の実パスで確認する。
// 食い違えば例外（所有権の状態はそのまま残す）。
async function assertRecordedWorktreePathIdentity(
  worktreePath: string,
  worktreeCwd: string | undefined,
): Promise<void> {
  if (!worktreeCwd) return;
  const checkoutRoot = await canonicalizeWorktreePath(worktreePath);
  const runtimeCwd = await canonicalizeWorktreePath(worktreeCwd);
  // 历史 Hook 可能持久化符号链接别名；别名失效后，不能把查不到注册当作 owner 已释放。
  // （訳）過去の Hook はシンボリックリンクの別名パスを保存している可能性がある。別名が壊れた後で「登録が見つからない」
  // ことを「owner（所有権）が既に解放された」と解釈してはいけない。
  if (!isInsidePath(checkoutRoot, runtimeCwd)) {
    throw new Error(
      `Cannot verify worktree path ${worktreePath} against recorded working directory ${worktreeCwd}. Restore the checkout path before retrying; ownership state was preserved.`,
    );
  }
}

// 【補足】ワークスペースのディレクトリ一覧から、指定 worktree の checkout 配下のものを取り除く（worktree を出る/切り替える時用）。
async function removeWorktreeRuntimeDirectories(
  directories: readonly string[],
  settings: Pick<WorktreeSettings, 'path'> | undefined,
): Promise<readonly string[]> {
  if (!settings) {
    return directories;
  }
  const checkoutRoot = await canonicalizeWorktreePath(settings.path);
  // WorkspaceContext 保存真实路径；Hook 的别名路径必须先解析再移除整个 checkout。
  // （訳）WorkspaceContext は実パスを保存している。Hook の別名パスはまず実パスへ解決してから、checkout 全体を取り除く必要がある。
  return directories.filter(
    (directory) => !isInsidePath(checkoutRoot, path.resolve(directory)),
  );
}

// 【補足】ワークスペースのディレクトリ一覧から、元の作業ディレクトリ（originalCwd）そのものを取り除く。
async function removeOriginalWorkspaceDirectory(
  directories: readonly string[],
  originalCwd: string | undefined,
): Promise<readonly string[]> {
  if (!originalCwd) return directories;
  const canonicalOriginalCwd = await canonicalizeWorktreePath(originalCwd);
  // WorkspaceContext 已规范化目录；仅比较身份，不改写会话及产物的原始归属。
  // （訳）WorkspaceContext のディレクトリは正規化済み。ここでは同一かどうかを比べるだけで、セッションや成果物の元の所属は書き換えない。
  return directories.filter(
    (directory) => path.relative(canonicalOriginalCwd, directory) !== '',
  );
}

// 【補足】worktree の作成/参照の基準になる checkout ルート（git リポジトリのルート）を実パスで求める。
// Git リポジトリが見つからず、Hook も無い create 要求ならエラー。
async function resolveCheckoutRoot(
  request: WorktreeRequest,
  hookBased: boolean,
): Promise<string> {
  const discovered = await findProjectRootForWorktree(request.originalCwd);
  if (!discovered && request.kind === 'create' && !hookBased) {
    throw new WorktreeRepositoryNotFoundError(request.originalCwd);
  }
  // 普通工作区也能进入其内嵌套仓库的 checkout；合法性由 Attach 校验负责。
  // （訳）Git 管理外の通常のワークスペースからでも、その中にネストしたリポジトリの checkout へ入れる。妥当性のチェックは Attach 側の検証が担う。
  return fs.realpath(
    discovered ??
      (request.kind === 'create' ? request.projectRoot : request.originalCwd),
  );
}

// 【補足】元の作業ディレクトリが checkout ルートから見てどの相対位置にあるかを求め、worktree 内の同じ位置を作業ディレクトリにする。
// 例: checkoutRoot=/repo, originalCwd=/repo/pkg/app, worktreePath=/wt → /wt/pkg/app。
// 途中で何度も実パスを確認しているのは、シンボリックリンク経由で worktree の外へ抜け出すのを防ぐため（パストラバーサル対策）。
async function resolveWorktreeCwd(
  checkoutRoot: string,
  originalCwd: string,
  worktreePath: string,
): Promise<string> {
  const canonicalOriginalCwd = await fs.realpath(originalCwd);
  const relativeProjectPath = path.relative(checkoutRoot, canonicalOriginalCwd);
  if (
    path.isAbsolute(relativeProjectPath) ||
    relativeProjectPath === '..' ||
    relativeProjectPath.startsWith(`..${path.sep}`)
  ) {
    throw new Error(
      `Cannot prepare worktree: ${originalCwd} is outside the source checkout.`,
    );
  }

  const canonicalWorktreePath = await fs.realpath(worktreePath);
  const candidate = path.resolve(worktreePath, relativeProjectPath);
  const canonicalCandidatePath = path.resolve(
    canonicalWorktreePath,
    relativeProjectPath,
  );
  if (!isInsidePath(canonicalWorktreePath, canonicalCandidatePath)) {
    throw new Error(
      `Cannot prepare worktree: relative project path escapes ${worktreePath}.`,
    );
  }

  const target = await fs.stat(candidate).catch(() => undefined);
  if (!target?.isDirectory()) {
    throw new Error(
      `Cannot prepare worktree: ${candidate} does not exist as a directory.`,
    );
  }

  const canonicalCandidate = await fs.realpath(candidate);
  if (!isInsidePath(canonicalWorktreePath, canonicalCandidate)) {
    throw new Error(
      `Cannot prepare worktree: ${candidate} resolves outside the worktree.`,
    );
  }
  return canonicalCandidate;
}

// 【補足】worktreeService が返した作成/解決結果（WorktreeMaterialization）を、Config に保持する WorktreeSettings 形式へ詰め替える。
function toWorktreeSettings(
  session: WorktreeMaterialization,
  originalCwd: string,
  worktreeCwd: string,
): WorktreeSettings {
  return {
    name: session.worktreeName,
    path: session.worktreePath,
    worktreeCwd,
    baseSha: session.originalHeadCommit ?? '',
    originalCwd,
    worktreeBranch: session.worktreeBranch,
    originalBranch: session.originalBranch,
    originalHeadCommit: session.originalHeadCommit,
    hookBased: session.hookBased,
    enteredExisting: session.enteredExisting,
  };
}

// 【補足】現在の実行時状態を RuntimeSnapshot として保存する。ロールバック用の「切り替え前の状態」。
function captureRuntimeSnapshot(config: Config): RuntimeSnapshot {
  return {
    targetDir: config.getTargetDir(),
    workingDir: config.getWorkingDir(),
    shellOriginalCwd: getOriginalCwd(),
    workspaceDirectories: config.getWorkspaceContext().getDirectories(),
    worktreeSettings: config.getWorktreeSettings(),
    processCwd: process.cwd(),
  };
}

// 【補足】スナップショットの内容を Config・シェル・プロセスへ一括適用する（worktree へ入る/出る/ロールバックの全てで使う中心処理）。
// 最後に system prompt 等のキャッシュをクリアし、LLM に渡す作業ディレクトリ情報も新しい場所に合わせる。
function applyWorktreeRuntimeState(
  config: Config,
  snapshot: RuntimeSnapshot,
): void {
  // 先执行可能失败的进程目录切换，避免失败时先安装部分 Config/Shell 状态。
  // （訳）失敗し得るプロセスのカレントディレクトリ変更（process.chdir）を最初に行う。そうしないと、失敗時に
  // Config / Shell の状態だけが中途半端に切り替わってしまう。
  // 【補足】hasIsolatedShellSession(config) が true のときはシェルセッションが独自の cwd を持つため、プロセス全体の cwd は動かさない。
  if (!hasIsolatedShellSession(config) && process.cwd() !== snapshot.processCwd) {
    process.chdir(snapshot.processCwd);
  }
  config.setWorktreeSettings(snapshot.worktreeSettings);
  config.setTargetDir(snapshot.targetDir);
  config.setWorkingDir(snapshot.workingDir);
  setCwd(snapshot.workingDir);
  setOriginalCwd(snapshot.shellOriginalCwd);
  config.getWorkspaceContext().setDirectories(snapshot.workspaceDirectories);
  config.refreshRuntimeWorkspaceServices();
  config.synchronizeWorktreeRuntimeState(
    snapshot.worktreeSettings
      ? toTranscriptWorktreeSession(
          snapshot.worktreeSettings,
          config.getSessionId(),
        )
      : null,
  );
  clearSessionPromptCaches(config);
}

/** 仅在运行目录与 JSONL 状态均已提交后，才丢弃旧 checkout 的内存快照。 （実行ディレクトリと JSONL の状態が両方確定した後でのみ、旧 checkout のメモリ上スナップショットを捨てる） */
function commitFileHistoryRuntimeCwd(
  config: Config,
  snapshot: RuntimeSnapshot,
): void {
  config.getFileHistoryManager()?.rebaseCwd(snapshot.workingDir);
}

// 【補足】指定 cwd で動くための新しいスナップショットを作る。ワークスペースは cwd を先頭にし、残すディレクトリを後ろに並べる。
function buildRuntimeSnapshot(
  worktreeSettings: WorktreeSettings | undefined,
  cwd: string,
  retainedDirectories: readonly string[],
): RuntimeSnapshot {
  return {
    targetDir: cwd,
    workingDir: cwd,
    shellOriginalCwd: cwd,
    workspaceDirectories: [cwd, ...retainedDirectories.filter((dir) => dir !== cwd)],
    worktreeSettings,
    processCwd: cwd,
  };
}

// 【補足】実行時の WorktreeSettings を、transcript（JSONL）に保存する TranscriptWorktreeSession 形式へ変換する。
// `...(cond ? { key } : {})` は「条件を満たすときだけプロパティを足す」TypeScript/JS の定番イディオム。
export function toTranscriptWorktreeSession(
  settings: WorktreeSettings,
  sessionId: string,
): TranscriptWorktreeSession {
  if (!settings.originalCwd) {
    throw new Error('Cannot persist a worktree session without originalCwd.');
  }
  const originalHeadCommit =
    settings.originalHeadCommit || settings.baseSha || undefined;
  return {
    originalCwd: settings.originalCwd,
    worktreePath: settings.path,
    worktreeCwd: settings.worktreeCwd,
    worktreeName: settings.name,
    worktreeBranch: settings.worktreeBranch,
    originalBranch: settings.originalBranch,
    ...(originalHeadCommit ? { originalHeadCommit } : {}),
    sessionId: settings.sessionId ?? sessionId,
    lifecycle: settings.lifecycle,
    hookBased: settings.hookBased,
    enteredExisting: settings.enteredExisting,
    pendingOwnerReleasePath: settings.pendingOwnerReleasePath,
  };
}

/** Fork 可以继续使用当前 checkout，但不能继承父会话的清理权限。 （フォークしたセッションは現在の checkout を使い続けられるが、親セッションの削除権限は引き継がない） */
export function toAttachedForkWorktreeSession(
  source: WorktreeSettings | TranscriptWorktreeSession,
  forkSessionId: string,
): TranscriptWorktreeSession {
  const { pendingOwnerReleasePath: _pendingOwnerReleasePath, ...session } =
    'worktreePath' in source
      ? source
      : toTranscriptWorktreeSession(source, forkSessionId);
  return {
    ...session,
    sessionId: forkSessionId,
    lifecycle: 'attached',
  };
}

/** 复用 Writer 初始化流程，为新会话写入明确的对象或 null 三态。 （Writer の初期化処理を再利用し、新しいセッションに「オブジェクト / null」を明示的に書き込む。未記録を含めて三状態になる） */
export async function recordInitialWorktreeTranscriptState(
  config: {
    getWorktreeSettings(): WorktreeSettings | undefined;
    getSessionId(): string;
  },
  writer: Pick<TranscriptWriterHandle, 'recordWorktreeState'>,
): Promise<void> {
  const settings = config.getWorktreeSettings();
  await writer.recordWorktreeState(
    settings
      ? toTranscriptWorktreeSession(settings, config.getSessionId())
      : null,
  );
}

// 【補足】context.recordWorktreeState() を呼んで worktree 状態を transcript へ書き込む薄いラッパー。
// discardLegacyFileHistorySnapshots=true のときだけ第 2 引数を渡す。
async function persistWorktreeState(
  context: WorktreeSessionContext,
  state: TranscriptWorktreeSession | null,
  discardLegacyFileHistorySnapshots = false,
): Promise<void> {
  if (discardLegacyFileHistorySnapshots) {
    await context.recordWorktreeState(state, true);
  } else {
    await context.recordWorktreeState(state);
  }
}

// 【補足】enter / leave / finalize の前提条件チェック: 再開中（restore）ではないこと、かつ永続化コールバックがあること。
function assertEnterPersistence(context: WorktreeSessionContext): void {
  if (context.phase === 'restore') {
    throw new Error('Cannot enter a worktree while restoring a session.');
  }
  assertPersistence(context);
}

function assertPersistence(context: WorktreeSessionContext): void {
  if (typeof context.recordWorktreeState !== 'function') {
    throw new Error('Worktree operations require immediate transcript persistence.');
  }
}

// 【補足】2 つのパスが実パスで同じ場所を指すか。どちらかが解決できなければ false。
function pathsReferToSameWorktree(
  first: string,
  second: string,
): Promise<boolean> {
  return Promise.all([
    fs.realpath(first).catch(() => undefined),
    fs.realpath(second).catch(() => undefined),
  ]).then(([canonicalFirst, canonicalSecond]) =>
    canonicalFirst !== undefined && canonicalFirst === canonicalSecond,
  );
}

// 【補足】worktree を切り替えるとき、今いる worktree をこのセッションが所有していれば、そのパス（後で owner を解放する対象）を返す。
// 所有していない・同じ worktree への切り替えなら undefined。所有状態を確認できない場合は安全側に倒して例外。
async function resolvePreviousOwnerPathForSwitch(
  context: WorktreeSessionContext,
  previous: WorktreeSettings | undefined,
  next: Pick<WorktreeSettings, 'path'>,
): Promise<string | undefined> {
  if (
    previous?.lifecycle !== 'owner' ||
    previous.sessionId !== context.sessionId ||
    !previous.path ||
    (await pathsReferToSameWorktree(previous.path, next.path))
  ) {
    return undefined;
  }

  await assertRecordedWorktreePathIdentity(previous.path, previous.worktreeCwd);
  const ownership = await inspectWorktreeOwnership(
    previous.path,
    context.sessionId,
    previous.hookBased === true,
    previous.originalCwd,
  );
  if (ownership === 'owned-by-session') {
    return previous.path;
  }
  if (ownership === 'not-owned' || ownership === 'owned-by-another-session') {
    return undefined;
  }
  throw new Error(
    'Cannot verify previous worktree ownership before switching worktrees.',
  );
}

async function releaseWorktreeOwnershipOrThrow(
  worktreePath: string,
  sessionId: string,
  hookBased: boolean,
): Promise<void> {
  if (!(await releaseWorktreeOwnership(worktreePath, sessionId, hookBased))) {
    throw new Error(
      `Failed to release worktree ownership for session ${sessionId}.`,
    );
  }
}

// 【補足】旧 worktree の owner を、ロック（withWorktreeReservation）内で引き継ぎ用に解放する。
// 他のセッション（生存中のプロセス = ownerPid あり）が既に引き継いでいれば「解放済み」とみなす。
// 例外は握りつぶして 'unavailable' を返し、呼び出し側が後で再試行できるようにする。
// `Awaited<ReturnType<typeof f>>` は「関数 f の戻り値の Promise を剥がした型」を取り出す型演算。
async function releasePendingOwnerHandoff(
  sessionId: string,
  previousOwnerPath: string,
  originalCwd: string | undefined,
  reservations?: WorktreeCreationReservation[],
): Promise<Awaited<ReturnType<typeof releaseWorktreeOwnershipForHandoff>>> {
  let outcome: Awaited<ReturnType<typeof releaseWorktreeOwnershipForHandoff>>;
  try {
    outcome = await withWorktreeReservation(
      previousOwnerPath,
      async () => {
        const result = await releaseWorktreeOwnershipForHandoff(
          previousOwnerPath,
          sessionId,
          originalCwd,
        );
        if (result === 'owned-by-another-session') {
          const owner = await readWorktreeOwnerState(previousOwnerPath, false);
          if (
            owner?.ownerPid !== undefined &&
            owner.ownerSessionId !== sessionId
          )
            return 'already-released';
        }
        return result;
      },
      reservations,
    );
  } catch (error) {
    runLogger.warn(
      '[WorktreeSession] 旧 Worktree owner 交接释放异常，保留交接状态等待恢复重试。',
      error,
    );
    outcome = 'unavailable';
  }

  return outcome;
}

interface PendingOwnerHandoffSettlement {
  settings: WorktreeSettings;
  completed: boolean;
}

/**
 * 结算旧 checkout 的 owner 交接，不改变当前 checkout 的生命周期权限。
 *
 * attached Worktree 也可能携带旧 owner 的交接债务；此处只移除该债务，
 * 绝不能借此赋予当前 Worktree 删除权限。
 *
 * 日本語
 * 旧 checkout の owner 引き継ぎを清算する。現在の checkout のライフサイクル権限は変えない。
 *
 * attached の worktree も、以前の owner からの引き継ぎ負債（未解放の所有権）を抱えていることがある。ここではその負債を取り除くだけで、
 * それを理由に現在の worktree へ削除権限を与えては絶対にいけない。
 * 【補足】戻り値の completed が false なら清算未完了（後で再試行）。completePendingOwnerHandoff() は false を例外に変換する。
 */
async function settlePendingOwnerHandoff(
  context: WorktreeSessionContext,
  settings: WorktreeSettings,
  reservations?: WorktreeCreationReservation[],
): Promise<PendingOwnerHandoffSettlement> {
  const previousOwnerPath = settings.pendingOwnerReleasePath;
  if (!previousOwnerPath) {
    return { settings, completed: true };
  }

  const outcome = await releasePendingOwnerHandoff(
    context.sessionId,
    previousOwnerPath,
    settings.originalCwd,
    reservations,
  );

  if (outcome !== 'released' && outcome !== 'already-released') {
    runLogger.warn(
      `[WorktreeSession] 旧 Worktree owner 交接尚未完成，结果=${outcome}。`,
    );
    return { settings, completed: false };
  }

  const { pendingOwnerReleasePath: _pendingOwnerReleasePath, ...settled } =
    settings;
  context.config.setWorktreeSettings(settled);
  try {
    await persistWorktreeState(
      context,
      toTranscriptWorktreeSession(settled, context.sessionId),
    );
  } catch (error) {
    context.config.setWorktreeSettings(settings);
    runLogger.warn(
      '[WorktreeSession] 旧 Worktree owner 已释放，但交接状态确认写入失败，将在恢复时重试。',
      error,
    );
    return { settings, completed: false };
  }
  return { settings: settled, completed: true };
}

// 【補足】settlePendingOwnerHandoff() の厳格版。清算できなければ例外を投げる（enter / leave / finalize 前の前処理で使う）。
async function completePendingOwnerHandoff(
  context: WorktreeSessionContext,
  settings: WorktreeSettings,
  reservations?: WorktreeCreationReservation[],
): Promise<WorktreeSettings> {
  const settlement = await settlePendingOwnerHandoff(
    context,
    settings,
    reservations,
  );
  if (!settlement.completed) {
    throw new Error('Cannot complete the pending worktree owner handoff.');
  }
  return settlement.settings;
}

// 【補足】再開時の作業ディレクトリを決める。
// 1. transcript に worktreeCwd が記録されていれば、それが worktree 内の実在ディレクトリか検証して使う
// 2. 無ければ（古い記録）元リポジトリとの位置関係から resolveWorktreeCwd() で再計算する
// 3. それも無理なら worktree のルートを使う
async function resolveRestoreWorktreeCwd(
  state: TranscriptWorktreeSession,
  canonicalWorktreePath: string,
): Promise<{ worktreeCwd?: string; error?: string }> {
  if (state.worktreeCwd !== undefined) {
    if (typeof state.worktreeCwd !== 'string' || state.worktreeCwd.length === 0) {
      return { error: 'Persisted worktreeCwd is invalid.' };
    }
    try {
      const canonicalCwd = await fs.realpath(state.worktreeCwd);
      const stat = await fs.stat(canonicalCwd);
      if (!stat.isDirectory() || !isInsidePath(canonicalWorktreePath, canonicalCwd)) {
        return { error: 'Persisted worktreeCwd is outside the worktree.' };
      }
      return { worktreeCwd: canonicalCwd };
    } catch {
      return { error: 'Persisted worktreeCwd is not an accessible directory.' };
    }
  }

  try {
    const sourceLayout = await resolveGitRepositoryLayout(state.originalCwd);
    if (
      sourceLayout &&
      (state.hookBased ||
        (await findProjectRootForWorktree(canonicalWorktreePath)) ===
          path.dirname(sourceLayout.commonDir))
    ) {
      return {
        worktreeCwd: await resolveWorktreeCwd(
          await fs.realpath(sourceLayout.worktreeRoot),
          state.originalCwd,
          canonicalWorktreePath,
        ),
      };
    }
  } catch {
    // 历史状态无法精确映射时，Worktree 根仍可提供连续恢复能力。
    // （訳）過去の状態から作業ディレクトリを正確に対応付けられない場合でも、worktree のルートを使えば再開は継続できる。
  }
  return { worktreeCwd: canonicalWorktreePath };
}

// 【補足】JSONL から読んだ worktree 状態が最低限の形式（安全な絶対パス・名前・sessionId 等）を満たすか検査する。
// JSONL は手で壊されたり古い形式だったりし得るため、信用せずに検証してから使う。
// `(candidate: unknown): candidate is string` は型ガード。true を返すとその後 candidate を string として扱える。
function isValidTranscriptWorktreeState(
  state: TranscriptWorktreeSession,
): boolean {
  const isSafeAbsolutePath = (candidate: unknown): candidate is string =>
    typeof candidate === 'string' &&
    candidate.length > 0 &&
    path.isAbsolute(candidate) &&
    !isFsTouchUnsafePath(candidate);
  return (
    isSafeAbsolutePath(state.worktreePath) &&
    (state.worktreeCwd === undefined ||
      isSafeAbsolutePath(state.worktreeCwd)) &&
    typeof state.worktreeName === 'string' &&
    state.worktreeName.length > 0 &&
    isSafeAbsolutePath(state.originalCwd) &&
    typeof state.sessionId === 'string' &&
    state.sessionId.length > 0 &&
    (state.pendingExit === undefined || state.pendingExit === true) &&
    (state.pendingOwnerReleasePath === undefined ||
      isSafeAbsolutePath(state.pendingOwnerReleasePath))
  );
}

// 【補足】worktreePath が、記録された元リポジトリ（originalCwd）と同じ Git リポジトリの linked worktree かどうかを判定する。
// Git の場合は commonDir（共有 .git ディレクトリ）が一致するかで判断する。Hook 製の場合は owner マーカーの originalCwd で判断する。
// allowNestedRepository=true なら、元プロジェクト配下にネストした別リポジトリの worktree も許可する。
async function hasMatchingRepositoryIdentity(
  state: Pick<TranscriptWorktreeSession, 'originalCwd' | 'hookBased'>,
  worktreePath: string,
  allowNestedRepository = false,
): Promise<boolean> {
  if (state.hookBased) {
    // Hook 可返回非 Git 目录，但遗留注册证明它原本是 Git checkout。
    // 指针损坏时不能降为 attached，也不能创建新的根目录 owner 标记。
    // （訳）Hook は Git 以外のディレクトリを返すこともあるが、Git 側に登録が残っているなら元は Git の checkout だった証拠。
    // その場合（.git ポインターが壊れている状態）は attached に格下げしてはいけないし、ルートに新しい owner マーカーを作ってもいけない。
    if (await hasRegisteredWorktree(state.originalCwd, worktreePath)) {
      return false;
    }
    const owner = await readWorktreeOwnerState(worktreePath, true);
    if (!owner?.originalCwd) {
      // 历史 attached 会话在原 owner 退出后可能没有外部标记，仍以已选 transcript 为恢复依据。
      // （訳）過去の attached セッションは、元の owner が終了した後だと外部マーカーが無いことがある。その場合も選択された transcript を再開の根拠とする。
      return true;
    }
    if (isFsTouchUnsafePath(owner.originalCwd)) {
      return false;
    }
    const [recordedOrigin, ownerOrigin] = await Promise.all([
      canonicalizeWorktreePath(state.originalCwd),
      canonicalizeWorktreePath(owner.originalCwd),
    ]);
    return recordedOrigin === ownerOrigin;
  }
  const [sourceLayout, worktreeLayout] = await Promise.all([
    resolveGitRepositoryLayout(state.originalCwd),
    resolveGitRepositoryLayout(worktreePath),
  ]);
  if (
    !worktreeLayout?.isWorktree ||
    (await fs.realpath(worktreeLayout.worktreeRoot)) !== worktreePath
  ) {
    return false;
  }
  if (
    sourceLayout &&
    path.normalize(sourceLayout.commonDir).normalize('NFC') ===
      path.normalize(worktreeLayout.commonDir).normalize('NFC')
  ) {
    return true;
  }
  // 与首次 Attach 相同：允许原项目下的嵌套仓库，但不是任意其他仓库。
  // 命名创建仍要求同仓库，不能把目标路径上的嵌套 checkout 当作创建结果复用。
  // （訳）初回 Attach と同じく、元プロジェクト配下のネストしたリポジトリは許可するが、無関係な他のリポジトリは許可しない。
  // 名前指定での作成（create）は同じリポジトリであることを引き続き要求し、対象パスにあるネスト checkout を作成結果として流用してはいけない。
  if (!allowNestedRepository) return false;
  const originalRoot = await fs.realpath(state.originalCwd);
  const repositoryRoot = path.dirname(worktreeLayout.commonDir);
  return (
    repositoryRoot !== originalRoot &&
    isInsidePath(originalRoot, repositoryRoot)
  );
}

/**
 * 验证持久化的 owner 交接只会指向原项目或其嵌套仓库中的 linked Worktree。
 *
 * 已删除的旧 checkout 仍须通过注册或 owner 证据结算；无法验证时保留交接。
 * 仍存在的路径必须完整验证，避免损坏 JSONL 清除当前或其他仓库的 owner。
 *
 * 日本語
 * 永続化された owner 引き継ぎ先が、元プロジェクトかそのネストしたリポジトリの linked worktree だけを指していることを検証する。
 *
 * 既に削除された旧 checkout も、登録情報か owner の証拠によって清算する必要がある。検証できなければ引き継ぎは保留のまま残す。
 * まだ存在するパスは完全に検証すること。壊れた JSONL によって現在のリポジトリや他リポジトリの owner を消してしまわないため。
 * 【補足】戻り値: 解放すべき旧 checkout の実パス / 既に清算済みなら undefined / 不正なら例外。
 */
async function resolveValidatedPendingOwnerReleasePath(
  state: TranscriptWorktreeSession,
  canonicalCurrentWorktreePath?: string,
  reservations?: WorktreeCreationReservation[],
): Promise<string | undefined> {
  const pendingOwnerReleasePath = state.pendingOwnerReleasePath;
  if (!pendingOwnerReleasePath) {
    return undefined;
  }

  if (
    path.resolve(pendingOwnerReleasePath) === path.resolve(state.worktreePath)
  ) {
    throw new Error(
      'Pending worktree owner handoff cannot target the current worktree.',
    );
  }

  let pendingStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    pendingStat = await fs.stat(pendingOwnerReleasePath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return pendingOwnerReleasePath;
    }
    throw new Error(
      `Pending worktree owner handoff path cannot be accessed: ${toError(error).message}`,
    );
  }
  if (!pendingStat.isDirectory()) {
    throw new Error('Pending worktree owner handoff path is not a directory.');
  }

  const canonicalPendingPath = await fs.realpath(pendingOwnerReleasePath);
  if (
    canonicalCurrentWorktreePath !== undefined &&
    isInsidePath(canonicalCurrentWorktreePath, canonicalPendingPath)
  ) {
    throw new Error(
      'Pending worktree owner handoff cannot target the current worktree or its child directories.',
    );
  }

  const pendingOwner = await readWorktreeOwnerState(canonicalPendingPath);
  const matchesHookSource =
    pendingOwner?.ownerSessionId === state.sessionId &&
    pendingOwner.originalCwd !== undefined &&
    (pendingOwner.originalCwd === path.resolve(state.originalCwd) ||
      (await pathsReferToSameWorktree(
        pendingOwner.originalCwd,
        state.originalCwd,
      )));
  if (
    !matchesHookSource &&
    !(await hasMatchingRepositoryIdentity(
      // 当前目标可能是 Hook Worktree，不能因此跳过旧 Git checkout 的身份校验。
      // （訳）現在の対象が Hook 製 worktree であっても、それを理由に旧 Git checkout の同一性チェックを省略してはいけない。
      { originalCwd: state.originalCwd },
      canonicalPendingPath,
      true,
    )) &&
    !(await hasRegisteredWorktree(state.originalCwd, canonicalPendingPath))
  ) {
    // 非 Git Hook 的来源证明随 owner 一起删除。确认写入中断后，
    // 在锁内确认 owner 已不存在即可结束交接，不再尝试释放此路径。
    // （訳）Git 以外の Hook の場合、出自を証明する情報は owner と一緒に削除される。確定の書き込みが中断した後は、
    // ロック内で owner が既に存在しないことを確認できれば引き継ぎ完了とみなし、このパスの解放はもう試みない。
    const ownership = await withWorktreeReservation(
      canonicalPendingPath,
      () =>
        inspectWorktreeOwnership(
          canonicalPendingPath,
          state.sessionId,
          true,
          state.originalCwd,
        ),
      reservations,
    );
    if (
      ownership === 'not-owned' &&
      // 不能把当前 checkout 的普通子目录当作已完成交接的另一个 checkout。
      // （訳）現在の checkout の単なるサブディレクトリを、引き継ぎ済みの別 checkout と取り違えてはいけない。
      (canonicalCurrentWorktreePath === undefined ||
        !isInsidePath(canonicalCurrentWorktreePath, canonicalPendingPath))
    ) {
      return undefined;
    }
    if (ownership === 'unavailable') {
      throw new Error('Cannot verify pending worktree owner handoff metadata.');
    }
    throw new Error(
      'Pending worktree owner handoff belongs to a different Git repository.',
    );
  }

  return canonicalPendingPath;
}

/**
 * 在销毁 transcript 前完成其中记录的 owner 交接。
 *
 * 此函数不会修改 transcript：释放成功后保留的交接标记可在后续恢复时
 * 被幂等地结算；释放失败则调用方必须保留 transcript，避免永久丢失重试
 * 所需的持久化信息。
 *
 * 日本語
 * transcript を削除する前に、そこに記録された owner の引き継ぎを完了させる。
 *
 * この関数は transcript を変更しない。解放に成功した後に残った引き継ぎマーカーは、後の再開時に冪等に清算できる。
 * 解放に失敗した場合、呼び出し側は transcript を残さなければならない。そうしないと再試行に必要な永続情報が永久に失われる。
 */
export async function releasePersistedWorktreeOwnerHandoff(
  state: TranscriptWorktreeSession,
  sessionId: string,
  reservations?: WorktreeCreationReservation[],
): Promise<void> {
  if (!state.pendingOwnerReleasePath) {
    return;
  }
  if (state.sessionId !== sessionId) {
    throw new Error(
      'Pending worktree owner handoff belongs to a different session.',
    );
  }

  let canonicalCurrentWorktreePath: string | undefined;
  try {
    canonicalCurrentWorktreePath = await fs.realpath(state.worktreePath);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw new Error(
        `Current worktree path cannot be accessed: ${toError(error).message}`,
      );
    }
  }

  const previousOwnerPath = await resolveValidatedPendingOwnerReleasePath(
    state,
    canonicalCurrentWorktreePath,
    reservations,
  );
  if (!previousOwnerPath) {
    return;
  }

  const outcome = await releasePendingOwnerHandoff(
    sessionId,
    previousOwnerPath,
    state.originalCwd,
    reservations,
  );
  if (outcome !== 'released' && outcome !== 'already-released') {
    throw new Error(
      `Cannot complete the pending worktree owner handoff: ${outcome}.`,
    );
  }
}

/**
 * 在删除 transcript 前结算当前会话拥有的 Worktree 及其遗留交接。
 *
 * owner metadata 是 Worktree 生命周期权限的唯一持久化来源；若先删除
 * transcript 而不释放它，后续会话无法再安全地接管该 checkout。
 *
 * 日本語
 * transcript を削除する前に、現在のセッションが所有する worktree と、残っている引き継ぎを清算する。
 *
 * owner メタデータは worktree のライフサイクル権限を永続化している唯一の場所。解放せずに transcript を先に消すと、
 * 以後のセッションがその checkout を安全に引き継げなくなる。
 * 【補足】呼び出し元: harness/cli/src/utils/sessionTranscriptDeletion.ts（セッション削除時）。
 */
export async function releasePersistedWorktreeSessionOwnership(
  state: TranscriptWorktreeSession,
  sessionId: string,
): Promise<void> {
  await withWorktreeReservation(state.worktreePath, () =>
    releaseReservedSessionOwnership(state, sessionId),
  );
}

// 【補足】Hook 製 worktree が消えていて所有権の後始末を確認できないことを示す専用エラー。
// restoreOriginalRuntime() で instanceof により識別し、再開時は「会話だけ戻して記録は保持」に切り替える。
class PendingHookOwnershipError extends Error {}

/** 调用方已锁定当前 checkout；pending handoff 另行锁定其旧 checkout。 （呼び出し側は現在の checkout をロック済み。保留中の引き継ぎは旧 checkout を別途ロックする） */
async function releaseReservedSessionOwnership(
  state: TranscriptWorktreeSession,
  sessionId: string,
  reservations?: WorktreeCreationReservation[],
): Promise<void> {
  const releasesCurrentOwner = state.lifecycle === 'owner';
  if (!releasesCurrentOwner && !state.pendingOwnerReleasePath) {
    return;
  }
  if (state.sessionId !== sessionId) {
    throw new Error('Persisted worktree state belongs to a different session.');
  }

  if (releasesCurrentOwner) {
    await assertRecordedWorktreePathIdentity(
      state.worktreePath,
      state.worktreeCwd,
    );
  }
  await releasePersistedWorktreeOwnerHandoff(state, sessionId, reservations);

  if (releasesCurrentOwner) {
    let originalCwd =
      state.pendingExit || state.hookBased ? state.originalCwd : undefined;
    if (!originalCwd) {
      try {
        await fs.stat(state.worktreePath);
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
        // checkout 消失不代表 Git 私有目录中的 owner 已释放。
        // （訳）checkout ディレクトリが消えていても、Git のプライベートディレクトリ（.git/worktrees/...）内の owner 情報が解放済みとは限らない。
        originalCwd = state.originalCwd;
      }
    }
    const outcome = await releaseWorktreeOwnershipForHandoff(
      state.worktreePath,
      sessionId,
      originalCwd,
      state.hookBased === true,
    );
    if (outcome === 'missing-hook-checkout') {
      throw new PendingHookOwnershipError(
        `The Hook worktree at ${state.worktreePath} is missing and ownership cleanup could not be verified. Restore the checkout and its Git pointer before deleting this session or entering another worktree.`,
      );
    }
    if (outcome === 'owned-by-another-session' && !state.hookBased) {
      const currentOwner = await readWorktreeOwnerState(
        state.worktreePath,
        false,
      );
      // 同名会话已经接管；删除旧记录不能释放新 owner，也不必再结算旧权限。
      // （訳）同名の worktree を別セッションが既に引き継いでいる。古い記録の削除で新しい owner を解放してはいけないし、古い権限の清算も不要。
      if (
        currentOwner?.ownerPid !== undefined &&
        currentOwner.ownerSessionId !== sessionId
      )
        return;
    }
    if (outcome !== 'released' && outcome !== 'already-released') {
      throw new Error(
        `Cannot release worktree ownership before deleting its transcript: ${outcome}.`,
      );
    }
  }
}

// 【補足】prepare() 済みの worktree に入る中心処理。大まかな手順:
// 1. 前提チェック（再開中でない、同じセッション向けに prepare されたか）と、現在の実行時状態のスナップショット取得
// 2. JSONL に途中終了した退出（pendingExit）が残っていれば restore() で先に完了させる
// 3. 旧 worktree の未清算の引き継ぎがあれば清算し、切り替え後に解放すべき旧 owner パスを求める
// 4. 新しい worktree を自分が owner として扱えるか（新規作成 / 既存を再取得 / 相乗り attached）を判定
// 5. 実行時状態を切り替え → JSONL に新状態を書き込み → owner マーカーを取得（claim）
// 6. 旧 worktree の owner 引き継ぎを清算して結果を返す
// 失敗時（catch）は、どこまで進んだかのフラグ（didPersistNextState 等）を見て、実行時状態・JSONL・owner・作成した worktree を
// 可能な範囲で巻き戻す。巻き戻せない場合は entryWarning 付きで新状態のまま返すか、元のエラーに復旧失敗の情報を付けて投げる。
async function enter(
  context: WorktreeSessionContext,
  prepared: PreparedWorktree,
): Promise<WorktreeEnterResult> {
  assertEnterPersistence(context);
  if (prepared.preparedForSessionId !== context.sessionId) {
    throw new Error(
      'Cannot enter a worktree prepared for a different session.',
    );
  }

  let previousRuntime = captureRuntimeSnapshot(context.config);
  const { settings: preparedSettings } = prepared;
  const namedGitWorktree =
    !preparedSettings.hookBased && !preparedSettings.enteredExisting;
  let ownsLifecycle = false;
  let claimedForThisAttempt = false;
  let reclaimedForThisAttempt = false;
  let previousOwner: WorktreeOwnerState | null = null;
  let didPersistNextState = false;
  let didRestorePreviousPersistedState = false;
  let retainClaimEvidence = false;
  let runtimeTransitionAttempted = false;
  let canCleanupCreatedWorktree = prepared.created;
  const reservations = creationReservations.get(prepared) ?? [];
  creationReservations.set(prepared, reservations);

  try {
    for (const reservation of reservations) reservation.assertHeld();
    // 部分退出已清空运行态，但 JSONL 仍可能持有未结算的 owner；不能直接覆盖。
    // （訳）途中で止まった退出（leave）は実行時状態こそ空にしているが、JSONL にはまだ清算されていない owner が残っている可能性がある。そのまま上書きしてはいけない。
    // 【補足】そのため transcript のインデックスを読み直し、pendingExit（退出途中）の記録があれば先に restore() で退出を完了させる。
    const index = await context.config
      .getTranscriptStore()
      .repository()
      .loadIndex(context.config.getActiveSessionTranscriptPath(), {
        consistency: 'flush-pending',
        profile: { kind: 'metadata' },
      });
    const persistedState = index?.metadata.worktreeSessions.get(
      context.sessionId,
    );
    if (persistedState?.pendingExit) {
      await addWorktreeReservation(reservations, persistedState.worktreePath);
      const outcome = await restore(context, persistedState, reservations);
      if (outcome.status === 'failed') {
        throw new Error(outcome.message);
      }
      // 退出已完成，后续 Enter 失败只能回到该已提交的普通状态。
      // （訳）退出は完了した。この後 enter が失敗した場合に戻れるのは、この確定済みの通常状態だけ。
      previousRuntime = captureRuntimeSnapshot(context.config);
    }
    // 单个交接标记只能承载一笔债务；再次切换前先结算，失败则保留原会话。
    // （訳）引き継ぎマーカー（pendingOwnerReleasePath）は 1 件の未清算分しか保持できない。再度切り替える前に清算し、失敗したら元のセッション状態を保つ。
    if (previousRuntime.worktreeSettings?.pendingOwnerReleasePath) {
      previousRuntime.worktreeSettings = await completePendingOwnerHandoff(
        context,
        previousRuntime.worktreeSettings,
        reservations,
      );
    }
    const previousOwnerPath = await resolvePreviousOwnerPathForSwitch(
      context,
      previousRuntime.worktreeSettings,
      preparedSettings,
    );

    if (prepared.created) {
      // 先持久化认领目标；恢复时仍以 owner metadata 校验实际删除权限。
      // （訳）まず「所有する予定の対象」を永続化する。再開時には owner メタデータで実際の削除権限を改めて確認する。
      ownsLifecycle = true;
    } else if (namedGitWorktree) {
      const ownership = await getWorktreeEntryOwnership(
        preparedSettings.path,
        context.sessionId,
      );
      if (ownership === 'unavailable') {
        throw new Error(
          'Cannot verify worktree ownership; existing checkout left unchanged.',
        );
      }
      ownsLifecycle = ownership === 'claim';
    } else {
      const ownership = await inspectWorktreeOwnership(
        preparedSettings.path,
        context.sessionId,
        preparedSettings.hookBased === true,
      );
      if (
        ownership === 'owned-by-another-session' ||
        ownership === 'unavailable'
      ) {
        throw new Error(
          ownership === 'owned-by-another-session'
            ? `Cannot enter worktree: it is owned by another active ${BRAND_NAME} session.`
            : `Cannot verify worktree ownership; runtime state was left unchanged. Inspect ${path.join(preparedSettings.path, '.' + BRAND_WORKTREE_OWNER_FILE)} and the Git private owner metadata; see the diagnostic log for details.`,
        );
      }
      ownsLifecycle = ownership === 'owned-by-session';
      if (
        ownsLifecycle &&
        preparedSettings.hookBased &&
        (await claimWorktreeOwnership(
          preparedSettings.path,
          context.sessionId,
          preparedSettings.originalCwd,
        )) !== 'owned'
      ) {
        throw new Error(
          'Cannot protect legacy hook ownership metadata; runtime state was left unchanged.',
        );
      }
    }

    const settings: WorktreeSettings = {
      ...preparedSettings,
      lifecycle: ownsLifecycle ? 'owner' : 'attached',
      ...(ownsLifecycle ? { sessionId: context.sessionId } : {}),
    };
    const pendingSettings = previousOwnerPath
      ? { ...settings, pendingOwnerReleasePath: previousOwnerPath }
      : settings;
    const nextRuntime = buildRuntimeSnapshot(
      pendingSettings,
      pendingSettings.worktreeCwd,
      await removeWorktreeRuntimeDirectories(
        await removeOriginalWorkspaceDirectory(
          previousRuntime.workspaceDirectories,
          pendingSettings.originalCwd,
        ),
        previousRuntime.worktreeSettings,
      ),
    );
    runtimeTransitionAttempted = true;
    applyWorktreeRuntimeState(context.config, nextRuntime);
    await persistWorktreeState(
      context,
      toTranscriptWorktreeSession(pendingSettings, context.sessionId),
    );
    didPersistNextState = true;
    for (const reservation of reservations) reservation.assertHeld();
    if (prepared.created) {
      const ownerBeforeClaim = await readWorktreeOwnerState(
        preparedSettings.path,
        preparedSettings.hookBased === true,
      );
      // owner 一旦落盘，JSONL 已能定位它；认领前中断则由现有 restore 恢复为 attached。
      // （訳）owner 情報がディスクに書かれれば JSONL から辿れる。所有権の取得前に中断した場合は、既存の restore 処理が attached として復元する。
      // 【補足】そのため claim の直前に canCleanupCreatedWorktree を false にし、claim の結果が不明な間は作ったばかりの worktree を消さないようにしている。
      canCleanupCreatedWorktree = false;
      const ownership = await claimWorktreeOwnership(
        preparedSettings.path,
        context.sessionId,
        preparedSettings.hookBased ? preparedSettings.originalCwd : undefined,
        preparedSettings.hookBased
          ? undefined
          : getWorktreeOwnerClaimId(context.config),
      );
      retainClaimEvidence = ownership === 'cleanup-pending';
      if (ownership !== 'owned') {
        throw new Error(
          ownership === 'owned-by-another-session'
            ? `Cannot enter worktree: it is owned by another active ${BRAND_NAME} session.`
            : `Cannot verify worktree ownership; checkout retained at ${preparedSettings.path}. Inspect ${path.join(preparedSettings.path, '.' + BRAND_WORKTREE_OWNER_FILE)} and the Git private owner metadata; restore access or repair conflicting/malformed metadata before retrying.`,
        );
      }
      canCleanupCreatedWorktree = true;
      claimedForThisAttempt =
        ownerBeforeClaim?.ownerSessionId !== context.sessionId;
    } else if (namedGitWorktree && ownsLifecycle) {
      previousOwner = await readWorktreeOwnerState(
        preparedSettings.path,
        false,
      );
      if (
        (await claimReusableWorktreeOwnership(
          preparedSettings.path,
          context.sessionId,
          getWorktreeOwnerClaimId(context.config),
        )) !== 'owned'
      ) {
        throw new Error(
          'Cannot verify worktree ownership; existing checkout left unchanged.',
        );
      }
      reclaimedForThisAttempt = true;
    }
    commitFileHistoryRuntimeCwd(context.config, nextRuntime);

    if (!previousOwnerPath) {
      return settings;
    }

    return (
      await settlePendingOwnerHandoff(context, pendingSettings, reservations)
    ).settings;
  } catch (error) {
    const recoveryErrors: Error[] = [];
    const committedRuntime = captureRuntimeSnapshot(context.config);
    try {
      if (runtimeTransitionAttempted && !retainClaimEvidence) {
        applyWorktreeRuntimeState(context.config, previousRuntime);
        if (didPersistNextState) {
          await persistWorktreeState(
            context,
            previousRuntime.worktreeSettings
              ? toTranscriptWorktreeSession(
                  previousRuntime.worktreeSettings,
                  context.sessionId,
                )
              : null,
          );
          didRestorePreviousPersistedState = true;
        }
      }
    } catch (recoveryError) {
      recoveryErrors.push(toError(recoveryError));
    }

    if (didPersistNextState && !didRestorePreviousPersistedState) {
      // 回写失败或 owner 清理未确认时保留目标及其恢复依据，不能删除 checkout。
      // （訳）元状態の書き戻しに失敗した、または owner の後始末が確認できない場合は、対象とその復旧用の情報を残す。checkout を削除してはいけない。
      // 【補足】この場合は例外にせず entryWarning（警告）付きで「新しい worktree に入った状態」を返す（WorktreeEnterResult 参照）。
      let didRestoreCommittedRuntime = false;
      try {
        await runWithWorkspaceTransition(context.config, async () => {
          applyWorktreeRuntimeState(context.config, committedRuntime);
          commitFileHistoryRuntimeCwd(context.config, committedRuntime);
        });
        didRestoreCommittedRuntime = true;
      } catch (recoveryError) {
        recoveryErrors.push(toError(recoveryError));
      }
      const recoveryMessage = retainClaimEvidence
        ? 'Owner cleanup could not be confirmed; the persisted target was retained for recovery.'
        : 'Previous worktree state could not be restored.';
      const recoveryDetails =
        recoveryErrors.length > 0
          ? ` Recovery also failed: ${recoveryErrors.map((failure) => failure.message).join('; ')}`
          : '';
      const entryWarning =
        `${toError(error).message} ${recoveryMessage} ` +
        `Checkout retained at ${preparedSettings.path}.${recoveryDetails}`;
      const retainedSettings = committedRuntime.worktreeSettings;
      if (!retainedSettings || !didRestoreCommittedRuntime) {
        throw new Error(entryWarning);
      }
      runLogger.warn(`[WorktreeSession] ${entryWarning}`);
      return { ...retainedSettings, entryWarning };
    }

    try {
      if (reclaimedForThisAttempt) {
        await rollbackReusableWorktreeOwnership(
          preparedSettings.path,
          context.sessionId,
          previousOwner,
          getWorktreeOwnerClaimId(context.config),
        );
      }
      if (claimedForThisAttempt) {
        await releaseWorktreeOwnershipOrThrow(
          preparedSettings.path,
          context.sessionId,
          preparedSettings.hookBased === true,
        );
      }
    } catch (recoveryError) {
      if (reclaimedForThisAttempt) {
        // 回滚写入失败时保留目标运行态，Config 关闭后仍能释放本次占用。
        // （訳）ロールバックの書き込みに失敗した場合は対象の実行時状態を保つ。こうすれば Config の終了処理で今回の占有を解放できる。
        applyWorktreeRuntimeState(context.config, committedRuntime);
      }
      recoveryErrors.push(toError(recoveryError));
    }

    // 新状态已成功回滚后，同样可以安全补偿本次刚创建的资源。
    // （訳）新しい状態のロールバックに成功していれば、今回作成したばかりのリソース（worktree）も安全に後片付けできる。
    if (
      canCleanupCreatedWorktree &&
      reservations.every((reservation) => reservation.held) &&
      (!didPersistNextState || didRestorePreviousPersistedState)
    ) {
      try {
        await cleanupCreatedWorktreeForSession(
          {
            worktreePath: preparedSettings.path,
            hookBased: preparedSettings.hookBased,
          },
          preparedSettings.originalCwd!,
          context.removeHookAdapter,
        );
      } catch (recoveryError) {
        recoveryErrors.push(toError(recoveryError));
      }
    }

    if (prepared.created && reservations.some((reservation) => !reservation.held)) {
      recoveryErrors.push(new Error(`Checkout retained at ${preparedSettings.path} because its reservation was lost.`));
    }
    if (recoveryErrors.length > 0) {
      throw new Error(
        `${toError(error).message} Recovery also failed: ${recoveryErrors
          .map((recoveryError) => recoveryError.message)
          .join('; ')}`,
      );
    }
    throw error;
  }
}

// 【補足】worktree に戻れない（消えている / 退出途中だった）ときに、元の作業ディレクトリへ戻す（status: 'fallback'）。
// 手順: 引き継ぎ先の検証 → 元ディレクトリの存在確認 → owner の解放 → pendingExit を書く → 実行時状態を元に戻す → JSONL を null（worktree 外）にする。
async function restoreOriginalRuntime(
  context: WorktreeSessionContext,
  state: TranscriptWorktreeSession,
  previousRuntime: RuntimeSnapshot,
  reservations?: WorktreeCreationReservation[],
): Promise<WorktreeRestoreResult> {
  try {
    await resolveValidatedPendingOwnerReleasePath(
      state,
      undefined,
      reservations,
    );
  } catch (error) {
    return {
      status: 'failed',
      message: toError(error).message,
    };
  }
  try {
    const originalStat = await fs.stat(state.originalCwd);
    if (!originalStat.isDirectory()) {
      return {
        status: 'failed',
        message: 'Persisted original working directory is not a directory.',
      };
    }
    await fs.realpath(state.originalCwd);
  } catch (originalError) {
    return {
      status: 'failed',
      message: `Persisted worktree is unavailable and original working directory cannot be accessed: ${toError(originalError).message}`,
    };
  }

  const fallbackRuntime = buildRuntimeSnapshot(
    undefined,
    state.originalCwd,
    await removeWorktreeRuntimeDirectories(
      previousRuntime.workspaceDirectories,
      previousRuntime.worktreeSettings ?? { path: state.worktreePath },
    ),
  );
  let pendingCleanup: string | undefined;
  try {
    await releaseReservedSessionOwnership(
      state,
      context.sessionId,
      reservations,
    );
  } catch (error) {
    if (
      context.phase === 'restore' &&
      error instanceof PendingHookOwnershipError
    ) {
      pendingCleanup = `Returned to the original project and retained the session recovery record. ${error.message}`;
    } else {
      return {
        status: 'failed',
        message: toError(error).message,
      };
    }
  }
  try {
    if (!state.pendingExit || pendingCleanup) {
      // sidecar-only 会话可能一直留在旧 bucket。先保留已确认的项目归属，
      // 再写普通状态；中断后复用既有退出恢复流程，不重新进入 checkout。
      // （訳）sidecar だけのセッションは古いバケットに残り続けることがある。まず確認済みのプロジェクト所属（pendingExit 付きの記録）を残してから、
      // 通常状態を書き込む。途中で中断しても既存の退出リカバリーをそのまま使え、checkout に入り直すことはない。
      await persistWorktreeState(
        context,
        {
          ...state,
          sessionId: context.sessionId,
          pendingOwnerReleasePath: undefined,
          pendingExit: true,
        },
        pendingCleanup !== undefined,
      );
    }
    applyWorktreeRuntimeState(context.config, fallbackRuntime);
    // 无法确认外置 owner 时只恢复对话，不销毁用于后续结算的退出意图。
    // （訳）外部の owner を確認できない場合は会話の再開だけ行い、後で清算するための退出意図（pendingExit）は消さない。
    if (!pendingCleanup) await persistWorktreeState(context, null, true);
    commitFileHistoryRuntimeCwd(context.config, fallbackRuntime);
    return {
      status: 'fallback',
      ...(pendingCleanup ? { pendingCleanup } : {}),
    };
  } catch (error) {
    applyWorktreeRuntimeState(context.config, previousRuntime);
    throw error;
  }
}

// 【補足】セッション再開（resume）時に、transcript に記録された worktree 状態を復元する。
// 呼び出し元: config/worktreeRuntime.ts（worktreeSessionService.restore 経由）、および enter() 内（pendingExit の後始末）。
// 1. 記録の形式検証、別セッションの保留中データでないかの確認
// 2. worktree が存在しない、または pendingExit なら restoreOriginalRuntime() で元ディレクトリへ戻る
// 3. リポジトリ同一性・引き継ぎ先・作業ディレクトリを検証
// 4. owner だった場合は所有権が今も自分にあるか確認して owner / attached を決める
// 5. 実行時状態を適用し、引き継ぎを清算、JSONL を更新、必要なら owner を再取得。失敗したら元の状態に戻して例外
async function restore(
  context: WorktreeSessionContext,
  state: TranscriptWorktreeSession,
  reservations?: WorktreeCreationReservation[],
): Promise<WorktreeRestoreResult> {
  assertPersistence(context);
  if (!isValidTranscriptWorktreeState(state)) {
    return {
      status: 'failed',
      message: 'Persisted worktree state is incomplete.',
    };
  }
  if (
    (state.pendingOwnerReleasePath !== undefined || state.pendingExit) &&
    state.sessionId !== context.sessionId
  ) {
    return {
      status: 'failed',
      message: 'Pending worktree owner handoff belongs to a different session.',
    };
  }

  const previousRuntime = captureRuntimeSnapshot(context.config);
  let canonicalWorktreePath: string;
  try {
    const worktreeStat = await fs.stat(state.worktreePath);
    if (!worktreeStat.isDirectory()) {
      return {
        status: 'failed',
        message: 'Persisted worktree path is not a directory.',
      };
    }
    canonicalWorktreePath = await fs.realpath(state.worktreePath);
  } catch (error) {
    if (!isMissingPathError(error)) {
      return {
        status: 'failed',
        message: `Persisted worktree path cannot be accessed: ${toError(error).message}`,
      };
    }
    return restoreOriginalRuntime(
      context,
      state,
      previousRuntime,
      reservations,
    );
  }

  // 退出恢复不再进入 checkout；通过原仓库结算 owner，允许 .git 已被部分清理。
  // （訳）退出途中からの再開では checkout に入り直さない。元のリポジトリ経由で owner を清算するため、.git が部分的に削除済みでも構わない。
  if (state.pendingExit) {
    return restoreOriginalRuntime(
      context,
      state,
      previousRuntime,
      reservations,
    );
  }

  if (
    !(await hasMatchingRepositoryIdentity(state, canonicalWorktreePath, true))
  ) {
    return {
      status: 'failed',
      message:
        'Persisted worktree path has missing or mismatched Git repository metadata.',
    };
  }

  let pendingOwnerReleasePath: string | undefined;
  try {
    pendingOwnerReleasePath = await resolveValidatedPendingOwnerReleasePath(
      state,
      canonicalWorktreePath,
      reservations,
    );
  } catch (error) {
    return {
      status: 'failed',
      message: toError(error).message,
    };
  }

  const resolved = await resolveRestoreWorktreeCwd(
    state,
    canonicalWorktreePath,
  );
  if (!resolved.worktreeCwd) {
    return {
      status: 'failed',
      message: resolved.error ?? 'Persisted worktree CWD is invalid.',
    };
  }

  let ownsLifecycle = false;
  if (state.lifecycle === 'owner' && state.sessionId === context.sessionId) {
    const ownership = await inspectWorktreeOwnership(
      canonicalWorktreePath,
      context.sessionId,
      state.hookBased === true,
    );
    if (
      ownership === 'unavailable' ||
      (ownership === 'owned-by-session' &&
        state.hookBased &&
        (await claimWorktreeOwnership(
          canonicalWorktreePath,
          context.sessionId,
          state.originalCwd,
        )) !== 'owned')
    ) {
      return {
        status: 'failed',
        message: `Cannot verify worktree ownership. Restore left the persisted state unchanged. Inspect ${path.join(canonicalWorktreePath, '.' + BRAND_WORKTREE_OWNER_FILE)} and the Git private owner metadata; see the diagnostic log for conflicting paths and repair malformed metadata manually.`,
      };
    }
    ownsLifecycle =
      ownership === 'owned-by-session' &&
      (state.hookBased ||
        (await getWorktreeEntryOwnership(
          canonicalWorktreePath,
          context.sessionId,
        )) === 'claim');
  }
  // 旧版本的 transcript 可能把重入时的 HEAD 存为起点；Git checkout 以独立记录为准。
  // （訳）旧バージョンの transcript は、再入室時の HEAD を起点コミットとして保存していることがある。Git の checkout では別途記録された起点を正とする。
  const originalHeadCommit = state.hookBased
    ? state.originalHeadCommit
    : await readWorktreeBaseCommit(canonicalWorktreePath);
  const settings: WorktreeSettings = {
    name: state.worktreeName,
    path: canonicalWorktreePath,
    worktreeCwd: resolved.worktreeCwd,
    baseSha: originalHeadCommit ?? '',
    lifecycle: ownsLifecycle ? 'owner' : 'attached',
    originalCwd: state.originalCwd,
    worktreeBranch: state.worktreeBranch,
    originalBranch: state.originalBranch,
    originalHeadCommit,
    ...(ownsLifecycle ? { sessionId: context.sessionId } : {}),
    hookBased: state.hookBased,
    enteredExisting: state.enteredExisting,
    ...(pendingOwnerReleasePath ? { pendingOwnerReleasePath } : {}),
  };
  const nextRuntime = buildRuntimeSnapshot(
    settings,
    settings.worktreeCwd,
    await removeWorktreeRuntimeDirectories(
      await removeOriginalWorkspaceDirectory(
        previousRuntime.workspaceDirectories,
        settings.originalCwd,
      ),
      previousRuntime.worktreeSettings,
    ),
  );

  let claimedOwner = false;
  let previousOwner: WorktreeOwnerState | null = null;
  try {
    applyWorktreeRuntimeState(context.config, nextRuntime);
    const settledSettings = await completePendingOwnerHandoff(
      context,
      settings,
      reservations,
    );
    if (!settings.pendingOwnerReleasePath) {
      await persistWorktreeState(
        context,
        toTranscriptWorktreeSession(settledSettings, context.sessionId),
      );
    }
    if (ownsLifecycle && !state.hookBased) {
      previousOwner = await readWorktreeOwnerState(
        canonicalWorktreePath,
        false,
      );
      if (
        (await claimReusableWorktreeOwnership(
          canonicalWorktreePath,
          context.sessionId,
          getWorktreeOwnerClaimId(context.config),
        )) !== 'owned'
      )
        throw new Error('Cannot restore worktree ownership.');
      claimedOwner = true;
    }
    commitFileHistoryRuntimeCwd(context.config, nextRuntime);
    return { status: 'restored', settings: settledSettings };
  } catch (error) {
    if (claimedOwner) {
      try {
        await rollbackReusableWorktreeOwnership(
          canonicalWorktreePath,
          context.sessionId,
          previousOwner,
          getWorktreeOwnerClaimId(context.config),
        );
      } catch (rollbackError) {
        // 保留已提交的运行态，关闭时仍能释放本次占用。
        // （訳）確定済みの実行時状態を保つ。終了時に今回の占有を解放できるようにするため。
        throw new AggregateError(
          [error, rollbackError],
          'Worktree ownership rollback failed; target runtime retained for cleanup.',
        );
      }
    }
    applyWorktreeRuntimeState(context.config, previousRuntime);
    throw error;
  }
}

// 【補足】現在 worktree 内にいる場合の設定を返す。いなければ例外（leave / finalize の前提）。
function getActiveWorktreeSettings(
  context: WorktreeSessionContext,
): WorktreeSettings {
  const settings = context.config.getWorktreeSettings();
  if (!settings?.originalCwd) {
    throw new Error('The current session is not in a worktree.');
  }
  return settings;
}

// 【補足】worktreeCwd が実在するディレクトリで、かつ worktree ルートの内側にあることを確認する。
async function validateWorktreePaths(settings: WorktreeSettings): Promise<void> {
  const [canonicalPath, canonicalCwd] = await Promise.all([
    fs.realpath(settings.path),
    fs.realpath(settings.worktreeCwd),
  ]);
  const cwdStat = await fs.stat(canonicalCwd);
  if (!cwdStat.isDirectory() || !isInsidePath(canonicalPath, canonicalCwd)) {
    throw new Error('Worktree runtime path does not belong to the worktree root.');
  }
}

// 【補足】finalize の 'inspect' 用。worktree 内の変更ファイル数・コミット数と、このセッションが owner かどうかを調べる。
// 削除してよいかをユーザーに確認する UI などで使われる【推測】。
async function inspectWorktree(
  settings: WorktreeSettings,
  sessionId: string,
): Promise<WorktreeInspection> {
  let validPaths = true;
  try {
    await validateWorktreePaths(settings);
  } catch {
    validPaths = false;
  }
  const owner =
    validPaths &&
    settings.lifecycle === 'owner' &&
    settings.sessionId === sessionId &&
    (await isWorktreeOwnedBySession(
      settings.path,
      sessionId,
      settings.hookBased === true,
    ));
  const changes = validPaths
    ? await countWorktreeChanges(
        settings.path,
        settings.hookBased
          ? settings.baseSha
          : await readWorktreeBaseCommit(settings.path),
      )
    : null;
  return {
    changedFiles: changes?.changedFiles ?? null,
    commits: changes?.commits ?? null,
    owner,
  };
}

// 【補足】worktree を削除してよいかの検査。owner であることが必須で、force でなければ未コミット変更や新規コミットが無いことも要求する。
// 変更を確認できない（null）場合も安全側に倒して拒否する。
async function assertRemovableWorktree(
  context: WorktreeSessionContext,
  settings: WorktreeSettings,
  force: boolean,
): Promise<void> {
  await validateWorktreePaths(settings);
  if (
    settings.lifecycle !== 'owner' ||
    settings.sessionId !== context.sessionId ||
    !(await isWorktreeOwnedBySession(
      settings.path,
      context.sessionId,
      settings.hookBased === true,
    ))
  ) {
    throw new Error(
      'Only the current worktree owner can remove this checkout.',
    );
  }
  if (force) {
    return;
  }
  const changes = await countWorktreeChanges(
    settings.path,
    settings.hookBased
      ? settings.baseSha
      : await readWorktreeBaseCommit(settings.path),
  );
  if (changes === null) {
    throw new Error('Cannot verify worktree changes without explicit force.');
  }
  if (changes.changedFiles > 0 || changes.commits > 0) {
    throw new Error('Worktree contains changes and cannot be removed without force.');
  }
}

// 【補足】worktree を出た後の「元のディレクトリで動く」実行時スナップショットを作る。
async function buildOriginalRuntime(
  settings: WorktreeSettings,
  previousRuntime: RuntimeSnapshot,
): Promise<RuntimeSnapshot> {
  return buildRuntimeSnapshot(
    undefined,
    settings.originalCwd!,
    await removeWorktreeRuntimeDirectories(
      previousRuntime.workspaceDirectories,
      settings,
    ),
  );
}

// 【補足】現在の worktree から出る。worktree パスのロックを取ってから leaveReserved() を実行する。
async function leave(
  context: WorktreeSessionContext,
  request: LeaveWorktreeRequest,
): Promise<LeaveWorktreeResult> {
  return withWorktreeReservation(getActiveWorktreeSettings(context).path,
    (reservation) => leaveReserved(context, request, reservation));
}

// 【補足】worktree から出る本体（ロック取得済み）。request.action は 'keep'（worktree を残す）か 'remove'（削除する）。
// 手順:
// 1. 引き継ぎを清算し、元ディレクトリ用のスナップショットを作る。remove なら削除可能か検査
// 2. JSONL に pendingExit（退出意図）を書く ← ここ以降でクラッシュしても再開時に退出を完了できる
// 3. 実行時状態を元ディレクトリへ切り替える
// 4. keep なら owner を解放、remove なら worktree を削除（Hook なら Hook 用の owner も解放）
// 5. JSONL を null（worktree 外）にして確定
// 失敗時は、取り消せる段階なら元の worktree 状態へ戻して例外。削除が既に進んでいて戻せないなら、
// 元ディレクトリ側の状態で確定させ cleanup.status='partial' を返す。
async function leaveReserved(
  context: WorktreeSessionContext,
  request: LeaveWorktreeRequest,
  reservation: WorktreeCreationReservation,
): Promise<LeaveWorktreeResult> {
  assertEnterPersistence(context);
  const activeSettings = getActiveWorktreeSettings(context);
  const settings = await completePendingOwnerHandoff(context, activeSettings);
  const previousRuntime = captureRuntimeSnapshot(context.config);
  const originalRuntime = await buildOriginalRuntime(
    settings,
    previousRuntime,
  );

  if (request.action === 'remove') {
    await assertRemovableWorktree(context, settings, request.force);
  }

  const releaseHookOwner =
    request.action === 'remove' && settings.hookBased
      ? await prepareHookWorktreeOwnershipRelease(
          settings.path,
          context.sessionId,
        )
      : undefined;
  const activeState = toTranscriptWorktreeSession(settings, context.sessionId);
  let didPersistExitIntent = false;
  let cleanupAttempted = false;
  let canRestorePreviousRuntime = true;
  try {
    await persistWorktreeState(context, {
      ...activeState,
      pendingExit: true,
    });
    didPersistExitIntent = true;
    reservation.assertHeld();
    applyWorktreeRuntimeState(
      context.config,
      originalRuntime,
    );
    if (request.action === 'keep') {
      if (settings.lifecycle === 'owner') {
        await releaseWorktreeOwnershipOrThrow(
          settings.path,
          context.sessionId,
          settings.hookBased === true,
        );
      }
    } else {
      cleanupAttempted = true;
      const cleanup = await cleanupWorktreeSession(
        {
          worktreeSettings: settings,
          currentSessionId: context.sessionId,
          force: request.force,
        },
        context.removeHookAdapter,
      );
      if (!cleanup.removed) {
        throw new Error(
          cleanup.message ?? `Worktree cleanup was refused: ${cleanup.reason}.`,
        );
      }
      // Hook 可以清理外部资源而保留目录；完成后仍须释放 CLI 的 owner 标记。
      // Hook 已确认完成，此后的 owner/JSONL 失败只能保留退出意图，不能回滚为活动 owner。
      // （訳）Hook は外部リソースだけ片付けてディレクトリを残すことがあるので、完了後も CLI の owner マーカーは解放する必要がある。
      // Hook の完了が確認された以降は、owner / JSONL の処理が失敗しても退出意図を保持するだけで、アクティブな owner には戻せない。
      canRestorePreviousRuntime = false;
      if (releaseHookOwner) {
        reservation.assertHeld();
        const outcome = await releaseHookOwner();
        if (outcome !== 'released' && outcome !== 'already-released') {
          throw new Error(
            `Cannot release Hook worktree ownership after removal: ${outcome}.`,
          );
        }
      }
    }
    canRestorePreviousRuntime = false;
    await persistWorktreeState(context, null);
    commitFileHistoryRuntimeCwd(context.config, originalRuntime);
    return {
      action: request.action,
      worktreePath: settings.path,
      originalCwd: settings.originalCwd!,
    };
  } catch (error) {
    let failure = toError(error);
    if (
      cleanupAttempted &&
      canRestorePreviousRuntime &&
      !settings.hookBased &&
      !(await hasMatchingRepositoryIdentity(activeState, settings.path, true))
    ) {
      // Git 删除可能已注销 checkout，却留下目录；不能回滚成活动 Worktree。
      // （訳）Git の削除処理は checkout の登録を解除したのにディレクトリだけ残すことがある。その状態をアクティブな worktree に戻してはいけない。
      canRestorePreviousRuntime = false;
      try {
        await releaseReservedSessionOwnership(
          {
            ...activeState,
            pendingExit: true,
          },
          context.sessionId,
        );
        await persistWorktreeState(context, null);
      } catch (settlementError) {
        failure = new AggregateError(
          [error, settlementError],
          `${failure.message} Exit confirmation failed: ${toError(settlementError).message}`,
        );
      }
    }
    // 已完成的副作用不能回滚为 owner；未完成的退出优先恢复旧运行态。
    // （訳）完了済みの副作用は owner 状態へ巻き戻せない。退出が未完了なら、まず元の実行時状態の復元を優先する。
    if (canRestorePreviousRuntime) {
      try {
        // 回写失败仍保留退出意图供下次恢复重试。
        // （訳）書き戻しに失敗しても退出意図（pendingExit）は残り、次回の再開時にリトライされる。
        applyWorktreeRuntimeState(context.config, previousRuntime);
        if (didPersistExitIntent) {
          await persistWorktreeState(context, activeState);
        }
      } catch (recoveryError) {
        let checkoutMissing = false;
        try {
          await fs.stat(settings.path);
        } catch (statError) {
          checkoutMissing = isMissingPathError(statError);
        }
        if (!checkoutMissing) {
          throw new AggregateError(
            [error, recoveryError],
            `${toError(error).message} Worktree exit rollback also failed: ${toError(recoveryError).message}`,
          );
        }
        canRestorePreviousRuntime = false;
      }
      if (canRestorePreviousRuntime) throw error;
    }
    applyWorktreeRuntimeState(context.config, originalRuntime);
    commitFileHistoryRuntimeCwd(context.config, originalRuntime);
    // 确认失败时 JSONL 保留 pendingExit；Resume 幂等结算，不会再次删除目录。
    // （訳）確定に失敗した場合、JSONL には pendingExit が残る。Resume（再開）時の清算は冪等で、ディレクトリを再度削除することはない。
    // 【補足】呼び出し元には cleanup.status = 'partial' で「一部失敗」を伝える。
    return {
      action: request.action,
      worktreePath: settings.path,
      originalCwd: settings.originalCwd!,
      cleanup: { status: 'partial', message: failure.message },
    };
  }
}

// 【補足】セッション終了時などに worktree の扱いを決める。
// - inspect: 変更状況を調べて返すだけ / remove: leave() で削除して出る / keep: 引き継ぎを清算して worktree はそのまま
async function finalize(
  context: WorktreeSessionContext,
  request: FinalizeWorktreeRequest,
): Promise<FinalizeWorktreeResult> {
  assertEnterPersistence(context);
  const activeSettings = getActiveWorktreeSettings(context);
  if (request.action === 'inspect') {
    return {
      action: 'inspect',
      ...(await inspectWorktree(activeSettings, context.sessionId)),
    };
  }
  if (request.action === 'remove') {
    const result = await leave(context, request);
    return {
      action: 'remove',
      ...(result.cleanup ? { cleanup: result.cleanup } : {}),
    };
  }
  await completePendingOwnerHandoff(context, activeSettings);
  return { action: 'keep' };
}

// 【補足】worktree に入る準備（まだ入らない）。git worktree の作成、または既存 worktree の解決を行う。
// 1. Hook を使うかを判定し、checkout ルートと対象パスを求める（create なら名前の妥当性も検証）
// 2. 対象パスをロック（予約）する。並行する他プロセスの作成・入室と衝突しないため
// 3. 名前指定の作成で既存 checkout がある場合は再利用可能か確認（他人のものなら attached として sparsePaths を空にする）
// 4. prepareReservedWorktree() で実際に作成/解決し、ロックを creationReservations に紐付けて返す
// 失敗したらロックを全部解放して例外を再送出する。
async function prepare(
  context: WorktreePrepareContext,
  request: WorktreeRequest,
): Promise<PreparedWorktree> {
  const hookBased =
    request.kind === 'create' &&
    context.createHookAdapter?.hasWorktreeCreateHook();
  const checkoutRoot = await resolveCheckoutRoot(request, hookBased === true);
  if (request.kind === 'create') validateWorktreeSlug(request.name);
  const targetPath =
    request.kind === 'create'
      ? worktreePathFor(checkoutRoot, request.name)
      : path.resolve(
          context.activeWorktreeSettings?.worktreeCwd ?? request.originalCwd,
          request.path,
        );
  const reservations: WorktreeCreationReservation[] = [];
  await addWorktreeReservation(reservations, targetPath);
  try {
    let preparedRequest = request;
    if (request.kind === 'create' && !hookBased) {
      const ownership = await assertNamedWorktreeReusable(
        context.sessionId,
        request,
        targetPath,
      );
      if (ownership === 'attached') {
        // 附着期间使用原 checkout；不能按新会话的配置修改其他会话的 sparse cone。
        // （訳）attach（相乗り）中は元の checkout をそのまま使う。新しいセッションの設定で他セッションの sparse-checkout 範囲（cone）を変えてはいけない。
        preparedRequest = {
          ...request,
          options: { ...request.options, sparsePaths: [] },
        };
      }
    }
    const prepared = await prepareReservedWorktree(
      context,
      preparedRequest,
      checkoutRoot,
      reservations,
    );
    for (const reservation of reservations) reservation.assertHeld();
    creationReservations.set(prepared, reservations);
    return prepared;
  } catch (error) {
    await Promise.all(reservations.map((reservation) => reservation.release()));
    throw error;
  }
}

/** 在预占锁内验证已有 checkout，避免拒绝进入前 sparse-checkout 已修改其他会话的文件。 （予約ロック内で既存 checkout を検証する。入室を拒否する前に sparse-checkout が他セッションのファイルを変えてしまうのを防ぐため） */
async function assertNamedWorktreeReusable(
  sessionId: string,
  request: Pick<WorktreeRequest, 'originalCwd'>,
  targetPath: string,
): Promise<'claim' | 'attached'> {
  let canonicalPath: string;
  try {
    canonicalPath = await fs.realpath(targetPath);
  } catch (error) {
    if (isMissingPathError(error)) return 'claim';
    throw error;
  }
  // Git 允许在预先创建的空目录中创建 Worktree，保留该行为。
  // （訳）Git は事前に作られた空ディレクトリへの worktree 作成を許しているので、その挙動を維持する（空なら新規作成扱い = 'claim'）。
  if ((await fs.readdir(canonicalPath)).length === 0) return 'claim';
  if (!(await hasMatchingRepositoryIdentity(request, canonicalPath))) {
    throw new Error(
      'Cannot reuse worktree: path is not a linked worktree of the original Git repository.',
    );
  }
  const ownership = await getWorktreeEntryOwnership(canonicalPath, sessionId);
  if (ownership === 'unavailable') {
    throw new Error(
      'Cannot verify worktree ownership; existing checkout left unchanged.',
    );
  }
  return ownership;
}

// 【補足】ロック取得済みの状態で worktree を作成（create）または既存のものを解決（attach）し、PreparedWorktree を組み立てる。
// 作業ディレクトリの計算に失敗した場合、今回作成した worktree は（ロックを保持している限り）削除して後始末する。
async function prepareReservedWorktree(
  context: WorktreePrepareContext,
  request: WorktreeRequest,
  checkoutRoot: string,
  reservations: WorktreeCreationReservation[],
): Promise<PreparedWorktree> {
  const session =
    request.kind === 'create'
      ? await createWorktreeForSession(
          request.name,
          checkoutRoot,
          context.createHookAdapter,
          request.options,
          request.originalCwd,
        )
      : await resolveExistingWorktreeForSession(
          context.sessionId,
          request.path,
          request.launchRoot,
          context.activeWorktreeSettings,
          request.originalCwd,
        );
  if (session.hookBased) {
    // Hook 的实际路径只有执行后才知道；不同名称也不能共同拥有同一目录。
    // 获取锁或校验 owner 失败时绝不能调用 remove hook，返回的可能是其他会话的目录。
    // （訳）Hook が返す実パスは実行後にしか分からない。名前が違っても同じディレクトリを複数が所有してはいけない。
    // ロック取得や owner 検証に失敗した場合は、決して remove hook を呼ばないこと。返されたのは他セッションのディレクトリかもしれない。
    await addWorktreeReservation(reservations, session.worktreePath);
    const ownership = await inspectWorktreeOwnership(
      session.worktreePath,
      context.sessionId,
      true,
    );
    if (ownership === 'owned-by-another-session' || ownership === 'unavailable') {
      throw new Error(ownership === 'owned-by-another-session'
        ? `Cannot enter worktree: it is owned by another active ${BRAND_NAME} session.`
        : `Cannot verify worktree ownership; checkout retained at ${session.worktreePath}.`);
    }
    if (ownership === 'owned-by-session') session.created = false;
  }
  let worktreeCwd: string;
  try {
    // 持久化已验证的 checkout 根，而非 Hook 别名；项目子目录仍由 worktreeCwd 单独表达。
    // （訳）Hook の別名パスではなく、検証済みの checkout ルート（実パス）を永続化する。プロジェクトのサブディレクトリは worktreeCwd で別途表す。
    session.worktreePath = await fs.realpath(session.worktreePath);
    const sourceLayout = await resolveGitRepositoryLayout(request.originalCwd);
    const enteringNestedRepository =
      request.kind === 'attach' &&
      (await findProjectRootForWorktree(session.worktreePath)) !==
        (sourceLayout ? path.dirname(sourceLayout.commonDir) : undefined);
    worktreeCwd = await resolveWorktreeCwd(
      // 创建位置属于仓库，子目录映射则必须相对于启动所在的 checkout。
      // 嵌套仓库没有外层仓库的相对项目目录，首次进入其 checkout 根即可。
      // 非 Git Hook 没有仓库相对目录，不能用之前的运行根推导项目位置。
      // （訳）作成場所はリポジトリに属するが、サブディレクトリの対応付けは起動した checkout からの相対で行う必要がある。
      // ネストしたリポジトリには外側リポジトリ基準の相対プロジェクトパスが無いので、最初はその checkout ルートに入ればよい。
      // Git ではない Hook にはリポジトリ相対のディレクトリが無いため、以前の実行ルートからプロジェクト位置を推測してはいけない。
      // 【補足】例: リポジトリ /repo で /repo/packages/app から起動し worktree /repo/.qwen/worktrees/x を作った場合、
      // worktreeCwd は /repo/.qwen/worktrees/x/packages/app になる（resolveWorktreeCwd が計算）。【推測】worktree の配置場所は worktreePathFor() 依存。
      await fs.realpath(
        enteringNestedRepository
          ? request.originalCwd
          : (sourceLayout?.worktreeRoot ??
            (session.hookBased ? request.originalCwd : checkoutRoot)),
      ),
      request.originalCwd,
      session.worktreePath,
    );
  } catch (error) {
    if (session.created && reservations.every((reservation) => reservation.held)) {
      try {
        await cleanupCreatedWorktreeForSession(
          session,
          checkoutRoot,
          context.removeHookAdapter,
        );
      } catch (cleanupError) {
        throw new Error(
          `${toError(error).message} Cleanup of newly created worktree also failed at ${session.worktreePath}: ${toError(cleanupError).message}`,
        );
      }
    }
    throw error;
  }

  return {
    settings: toWorktreeSettings(session, request.originalCwd, worktreeCwd),
    created: session.created,
    preparedForSessionId: context.sessionId,
  };
}

// 【補足】外部に公開するサービス本体（シングルトンのオブジェクトリテラル）。各メソッドを次のラッパーで包んでいる:
// - runWithShellSession: シェルセッション単位の cwd 管理の中で実行する
// - runWithWorkspaceTransition: ワークスペース切り替え中であることを示し、関連サービスとの整合を取る【推測】
// - enter の finally: prepare() で取ったロックを必ず解放し、WeakMap からも削除する（成功・失敗どちらでも）
// - restore: 記録が有効な形式なら worktree パスをロックしてから復元する
export const worktreeSessionService: WorktreeSessionService = {
  prepare,
  enter: (context, prepared) =>
    runWithShellSession(context.config, async () => {
      try {
        return await runWithWorkspaceTransition(context.config, () =>
          enter(context, prepared),
        );
      } finally {
        await Promise.all(
          (creationReservations.get(prepared) ?? []).map((reservation) =>
            reservation.release(),
          ),
        );
        creationReservations.delete(prepared);
      }
    }),
  restore: (context, state) =>
    runWithShellSession(context.config, () =>
      runWithWorkspaceTransition(context.config, () =>
        isValidTranscriptWorktreeState(state)
          ? withWorktreeReservation(state.worktreePath, () => restore(context, state))
          : restore(context, state)),
    ),
  leave: (context, request) =>
    runWithShellSession(context.config, () =>
      runWithWorkspaceTransition(context.config, () => leave(context, request)),
    ),
  finalize: (context, request) =>
    runWithShellSession(context.config, () =>
      runWithWorkspaceTransition(context.config, () => finalize(context, request)),
    ),
};
