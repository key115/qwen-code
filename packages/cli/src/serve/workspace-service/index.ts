/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * DaemonWorkspaceService facade factory.
 *
 * Public entry point exposing workspace-scoped methods: status queries,
 * tool toggle, init, and MCP server restart. Status/mutation work is
 * delegated to the ACP child through injected callbacks so the facade
 * takes no direct reference to the bridge.
 *
 * 日本語
 * DaemonWorkspaceService ファサードのファクトリ。
 *
 * ワークスペース単位のメソッド（ステータス照会、ツール切り替え、init、MCP サーバー再起動）を
 * 公開する入口。ステータス照会や変更操作の処理は注入されたコールバックを通じて ACP 子プロセスに
 * 委譲するので、ファサードはブリッジへの直接参照を持たない。
 *
 * 【補足】このファイルの役割: `createDaemonWorkspaceService(deps)` を公開し、types.ts の
 * `DaemonWorkspaceService` インターフェースを実装したオブジェクトを返す。
 * 主な呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（プライマリ/セカンダリ/
 * ワークスペース修飾ランタイムごとに生成）と packages/cli/src/serve/server.ts（注入が無い場合の既定生成）。
 * 主な責務:
 * - スキル状態の取得（ACP 子プロセス → 保持済みスナップショット → デーモンローカル列挙のフォールバック、
 *   スロットル付きの stale-while-revalidate）
 * - スキル/ツールの有効化切り替え、スキルのインストール/削除と各セッションへの反映
 * - 信頼（trust）、権限、音声設定、プロジェクトフック承認などの設定書き込み
 * - QWEN.md の init（シンボリックリンク経由の書き込みを防ぐ安全なファイル作成）、MCP 再起動、reload
 * 変更後は publishWorkspaceEvent で SSE イベントを発行し、接続中のクライアントに通知する。
 */

import { randomUUID } from 'node:crypto';
import { promises as fs, constants as fsConstants } from 'node:fs';
import * as path from 'node:path';

import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
  BridgeChannelClosedError,
  STATUS_SCHEMA_VERSION,
  createIdleWorkspaceMcpStatus,
  createIdleWorkspaceSkillsStatus,
  createIdleWorkspaceProvidersStatus,
  createIdleWorkspaceExtensionsStatus,
  createIdleWorkspaceHooksStatus,
  createIdleEnvStatus,
  createIdleAcpPreflightCells,
  mapDomainErrorToErrorKind,
  type ServeWorkspacePreflightStatus,
  type ServeWorkspaceSkillsRefreshResult,
  type ServeWorkspaceSkillsStatus,
} from '@qwen-code/acp-bridge/status';

import {
  WorkspaceInitPathEscapeError,
  WorkspaceInitSymlinkError,
  WorkspaceInitConflictError,
  WorkspaceInitRaceError,
  McpServerNotFoundError,
  McpServerRestartFailedError,
  SessionNotFoundError,
  WorkspaceChangePartiallyAppliedError,
} from '@qwen-code/acp-bridge/bridgeErrors';

import { MCP_RESTART_SERVER_DEADLINE_MS } from '@qwen-code/acp-bridge/mcpTimeouts';
import {
  WORKSPACE_SKILLS_REVALIDATE_INTERVAL_MS,
  WORKSPACE_SKILLS_REVALIDATE_TIMEOUT_MS,
} from '../workspace-skills-refresh-policy.js';

import { loadSettings } from '../../config/settings.js';
import {
  getProjectHooksApprovalState,
  getProjectHooksForApprovalFromRawWorkspace,
  hashProjectHooks,
  loadHookApprovals,
  summarizeProjectHooks,
} from '../../config/hook-approvals.js';
import {
  evaluateDaemonWorkspaceTrust,
  readDaemonTrustPolicySnapshot,
} from '../../config/daemon-trust-policy.js';
import {
  getWorkspaceTrustStatus,
  loadTrustedFolders,
  TrustLevel,
} from '../../config/trustedFolders.js';
import { buildPermissionSettings } from '../../config/permission-settings.js';
import {
  buildWorkspaceVoiceSettingsWrites,
  buildWorkspaceVoiceStatus,
  validateWorkspaceVoiceState,
  voiceSettingsScopeToWire,
  WorkspaceVoiceError,
  type WorkspaceVoiceSettingsWrite,
} from '../../services/voice-service.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  deleteWorkspaceSkill,
  installWorkspaceSkill,
  WorkspaceSkillManagementError,
} from '../workspace-skill-management.js';

import {
  WorkspacePermissionRulesSessionRequiredError,
  WorkspaceSkillNotFoundError,
  WorkspaceSettingsPartialPersistError,
  WorkspaceTrustGrantIneffectiveError,
  WorkspaceProjectHooksNotPendingError,
  WorkspaceProjectHooksChangedError,
} from './types.js';
import type {
  DaemonWorkspaceService,
  DaemonWorkspaceServiceDeps,
  WorkspaceRequestContext,
  RestartMcpServerResult,
  WorkspaceTrustChangeRequest,
  WorkspacePermissionRulesUpdate,
  WorkspaceVoiceSettingsUpdate,
  WorkspaceAcpPreheatResult,
  WorkspaceAcpStatusResult,
  WorkspaceSkillBatchToggleResult,
  WorkspaceSkillToggleResult,
  WorkspaceSkillToggleActivation,
  PersistDisabledSkillsBatchResult,
  WorkspaceSkillInstallOptions,
  WorkspaceSkillInstallRequest,
  WorkspaceSkillMutationResult,
  WorkspaceSkillScope,
} from './types.js';

// Re-export types for consumers.
// 利用側のために型を再エクスポートする。
export type {
  DaemonWorkspaceService,
  DaemonWorkspaceServiceDeps,
  WorkspaceRequestContext,
  RestartMcpServerResult,
  WorkspaceTrustChangeRequest,
  WorkspaceTrustChangeResult,
  WorkspaceTrustDesiredState,
  WorkspacePermissionRulesUpdate,
  WorkspaceVoiceSettingsUpdate,
  WorkspaceAcpPreheatResult,
  WorkspaceAcpStatusResult,
  WorkspaceSkillBatchToggleResult,
  WorkspaceSkillBatchToggleItem,
  WorkspaceSkillToggleError,
  WorkspaceSkillToggleErrorCode,
  WorkspaceSkillToggleResult,
  WorkspaceSkillToggleActivation,
  EnvReloadResult,
  ReloadResponse,
} from './types.js';

export {
  WorkspacePermissionRulesSessionRequiredError,
  WorkspaceSkillNotFoundError,
  mapWorkspaceSkillToggleError,
} from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// （日本語: ヘルパー関数群）

// Wire-visible age at which snapshot.stale becomes true.
// 応答（ワイヤー上）に見える snapshot.stale が true になる経過時間（ミリ秒）。
const WORKSPACE_SKILLS_STALE_AFTER_MS = 1_000;

// 【補足】スキル切り替えの SSE イベントに載せる「変更（mutation）」記述を作る。
// 一意な id（UUID）を付け、クライアントが自分の楽観的更新とサーバーからの通知を突き合わせられるようにする【推測】。
// `'skill_toggle' as const` は文字列を string ではなくリテラル型として扱わせる指定。
function createSkillToggleMutation(input: {
  skills: ReadonlyArray<{ name: string; enabled: boolean }>;
  activation: WorkspaceSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
}) {
  return {
    id: randomUUID(),
    kind: 'skill_toggle' as const,
    skills: input.skills.map((skill) => ({
      name: skill.name,
      enabled: skill.enabled,
    })),
    activation: input.activation,
    sessionsRefreshed: input.sessionsRefreshed,
    sessionsFailed: input.sessionsFailed,
  };
}

/**
 * Walk up from `inputPath` until we find an ancestor that exists on disk,
 * then `realpath` it. Used by `initWorkspace` to canonicalize the parent
 * chain before writing, so a symlinked intermediate directory can't
 * redirect the write outside the workspace.
 *
 * 日本語
 * `inputPath` から上位へ辿り、ディスク上に存在する祖先が見つかったらその `realpath` を返す。
 * `initWorkspace` が書き込み前に親ディレクトリの連なりを正規化するために使い、
 * 途中のディレクトリがシンボリックリンクであっても、ワークスペース外へ書き込みを
 * 逸らされないようにする。
 */
async function canonicalizeExistingAncestor(
  inputPath: string,
): Promise<string> {
  let current = inputPath;
  while (true) {
    try {
      return await fs.realpath(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) throw err;
      current = parent;
    }
  }
}

/**
 * Post-open parent re-verification. After a successful `fs.open(..., 'wx')`
 * or `O_NOFOLLOW` open, re-canonicalize the parent directory and verify it
 * still resolves within the workspace. Closes the TOCTOU window between
 * the pre-open canonicalize and the open. On failure, closes the fd
 * (for creates) and throws `WorkspaceInitSymlinkError`.
 *
 * 日本語
 * オープン後の親ディレクトリ再検証。`fs.open(..., 'wx')` または `O_NOFOLLOW` での
 * オープンが成功した後、親ディレクトリを再度正規化し、まだワークスペース内に解決されるかを確認する。
 * これにより、オープン前の正規化とオープンの間の TOCTOU（検査時点と使用時点のずれ）の隙を塞ぐ。
 * 失敗時は（新規作成の場合）fd を閉じて `WorkspaceInitSymlinkError` を投げる。
 * 【注意: 実装との差異】実装は fd を閉じない（下のコメントのとおり、呼び出し元の finally が閉じる）。
 * `_fh` 引数は未使用（先頭の `_` は未使用であることを示す慣習）。
 */
async function verifyParentPostOpen(
  target: string,
  wsCanonical: string,
  _fh: import('node:fs/promises').FileHandle,
): Promise<void> {
  const parentCanonical = await canonicalizeExistingAncestor(
    path.dirname(target),
  );
  const within =
    parentCanonical === wsCanonical ||
    parentCanonical.startsWith(wsCanonical + path.sep);
  if (within) return;
  // Do NOT close fh here — the caller's `finally` block handles it.
  // Closing here would cause a double-close on Node 22+ (ERR_INVALID_STATE).
  // ここで fh を閉じてはいけない。呼び出し元の `finally` ブロックが閉じる。
  // ここで閉じると Node 22 以降では二重クローズ（ERR_INVALID_STATE）になる。
  throw new WorkspaceInitSymlinkError(
    target,
    'parent',
    `Workspace context file ${JSON.stringify(target)}'s parent moved ` +
      `outside the workspace between the pre-open canonicalize and ` +
      `the post-open verify (parent canonicalizes to ${JSON.stringify(parentCanonical)}, ` +
      `workspace canonicalizes to ${JSON.stringify(wsCanonical)}). ` +
      `Refusing to write — investigate the concurrent writer or the ` +
      `parent-directory permissions.`,
  );
}

// 【補足】Promise に制限時間を付ける汎用ヘルパー。timeoutMs 以内に決着しなければ TimeoutError で reject する。
// 元の Promise 自体は中断されない（バックグラウンドで走り続ける）点に注意。
class TimeoutError extends Error {}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new TimeoutError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timeout);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------
// （日本語: ファクトリ本体）

/**
 * 【補足】DaemonWorkspaceService の実装を生成する。クラスではなくクロージャで状態
 * （スキル状態のキャッシュ、世代番号など）を保持し、最後にメソッドを持つオブジェクトリテラルを返す。
 * @param deps 依存（types.ts の DaemonWorkspaceServiceDeps を参照）
 */
export function createDaemonWorkspaceService(
  deps: DaemonWorkspaceServiceDeps,
): DaemonWorkspaceService {
  // 【補足】オブジェクトの分割代入。`preheatAcpChild: preheatAcpChildOnBridge` は
  // プロパティ preheatAcpChild を別名のローカル変数 preheatAcpChildOnBridge として取り出す
  // （返すオブジェクトの同名メソッドと名前が衝突しないようにするため）。
  const {
    boundWorkspace,
    isWorkspaceTrusted,
    assertGenerationOpen,
    contextFilename,
    statusProvider,
    workspaceProvidersStatusProvider,
    workspaceSkillsStatusProvider,
    isChannelLive,
    persistDisabledTools,
    persistDisabledSkills,
    persistDisabledSkillsBatch,
    persistSetting,
    persistSettings,
    skillInstallEnv,
    voiceEnv,
    voiceSettingsScope,
    preheatAcpChild: preheatAcpChildOnBridge,
    queryWorkspaceStatus,
    invokeWorkspaceCommand,
    refreshExtensionsForAllSessions: refreshExtensionsForAllSessionsOnBridge,
    publishWorkspaceEvent,
  } = deps;

  // 【補足】紐付いたワークスペースの設定を読み込む。未信頼の場合はワークスペース設定と .env を読まない
  // （未信頼リポジトリの設定ファイルが勝手に効くのを防ぐセキュリティ上の境界）。
  const loadBoundSettings = (skipLoadEnvironment = false) => {
    const workspaceTrusted = isWorkspaceTrusted();
    return loadSettings(boundWorkspace, {
      skipLoadEnvironment: skipLoadEnvironment || !workspaceTrusted,
      skipWorkspaceSettings: !workspaceTrusted,
      workspaceTrusted,
    });
  };
  const assertActiveGeneration = () => assertGenerationOpen?.();
  // 【補足】同じエラーオブジェクトのプリヒート失敗ログを 1 回だけ出すための記録。
  // WeakSet はキーへの弱参照なので、エラーオブジェクトが不要になれば GC で自動的に消える。
  const loggedPreheatFailures = new WeakSet<object>();
  const logPreheatFailure = (err: unknown) => {
    if (typeof err === 'object' && err !== null) {
      if (loggedPreheatFailures.has(err)) return;
      loggedPreheatFailures.add(err);
    }
    writeStderrLineSafe(
      `qwen serve: ACP preheat failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  };

  // Last skills status answered by a live ACP child, retained so
  // skill-backed slash commands (e.g. `/review`) keep autocompleting after
  // the child channel has been reaped. See `getWorkspaceSkillsStatus`.
  // ライブな ACP 子プロセスが最後に返したスキル状態。子プロセスのチャネルが回収（reap）された後も
  // スキル由来のスラッシュコマンド（例: `/review`）が補完され続けるよう保持する。
  // `getWorkspaceSkillsStatus` を参照。
  // 【補足】関連する状態変数:
  // - lastWorkspaceSkillsStatusAt: 保持中の結果を得た読み取りの開始時刻
  // - lastWorkspaceSkillsReadStartedAt: 直近の読み取り開始時刻（スロットル判定用）
  // - workspaceSkillsGeneration: 無効化のたびに増える世代番号（古い読み取り結果の反映防止）
  // - workspaceSkillsReadSequence / publishedWorkspaceSkillsReadSequence: 読み取りの通し番号と、
  //   最後に反映した番号（遅れて終わった古い読み取りが新しい結果を上書きしないため）
  // - inFlightWorkspaceSkillsStatus: 進行中の読み取り（同じ世代なら共有する）
  let lastWorkspaceSkillsStatus: ServeWorkspaceSkillsStatus | undefined;
  let lastWorkspaceSkillsStatusAt = 0;
  let lastWorkspaceSkillsReadStartedAt: number | undefined;
  let workspaceSkillsGeneration = 0;
  let workspaceSkillsReadSequence = 0;
  let publishedWorkspaceSkillsReadSequence = 0;
  let inFlightWorkspaceSkillsStatus:
    | {
        generation: number;
        promise: Promise<ServeWorkspaceSkillsStatus>;
      }
    | undefined;

  // 【補足】保持しているスキル状態のスナップショットを破棄し、世代を進める。
  const invalidateWorkspaceSkillsSnapshot = () => {
    workspaceSkillsGeneration += 1;
    lastWorkspaceSkillsStatus = undefined;
    lastWorkspaceSkillsStatusAt = 0;
    lastWorkspaceSkillsReadStartedAt = undefined;
    inFlightWorkspaceSkillsStatus = undefined;
  };

  // Dropping the daemon-local enumerator's cached managers is only required
  // when the underlying inventory may have changed; a preheat leaves it valid.
  // デーモンローカル列挙器のキャッシュ済みマネージャーを捨てる必要があるのは、元になる
  // スキル一覧（ディスク上の内容）が変わった可能性がある場合だけ。プリヒートではそれは有効なまま。
  const invalidateWorkspaceSkillsInventory = () => {
    invalidateWorkspaceSkillsSnapshot();
    workspaceSkillsStatusProvider?.invalidate?.(boundWorkspace);
  };

  // 【補足】ACP に触れず、デーモンローカルの列挙結果だけを返す。プロバイダー未注入や失敗時は
  // アイドル（未初期化）ステータスを返す。
  const getWorkspaceSkillsConfigStatus = async () => {
    if (workspaceSkillsStatusProvider) {
      try {
        return await workspaceSkillsStatusProvider(boundWorkspace);
      } catch (err) {
        writeStderrLine(
          `qwen serve: getWorkspaceSkillsConfigStatus local provider failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return createIdleWorkspaceSkillsStatus(boundWorkspace);
  };

  // 【補足】どの取得元からもスキル一覧を得られなかったことを示す、エラー付きの未初期化ステータス。
  const unavailableWorkspaceSkillsStatus = (): ServeWorkspaceSkillsStatus => ({
    ...createIdleWorkspaceSkillsStatus(boundWorkspace),
    errors: [
      {
        kind: 'skills',
        status: 'error',
        error: 'Skills catalog is unavailable; retry the request',
      },
    ],
  });

  // 【補足】保持中のスキル状態に snapshot メタ情報（観測時刻・経過時間・古いか・再取得中か）を
  // 付けて返す。クライアントはこれを見て「古いかもしれない一覧」であることを表示できる。
  const skillsSnapshot = (): ServeWorkspaceSkillsStatus | undefined => {
    if (!lastWorkspaceSkillsStatus) return undefined;
    const ageMs = Math.max(0, Date.now() - lastWorkspaceSkillsStatusAt);
    return {
      ...lastWorkspaceSkillsStatus,
      snapshot: {
        observedAt: lastWorkspaceSkillsStatusAt,
        ageMs,
        stale: ageMs >= WORKSPACE_SKILLS_STALE_AFTER_MS,
        refreshing: inFlightWorkspaceSkillsStatus !== undefined,
      },
    };
  };

  /**
   * 【補足】スキル状態を 1 回観測する。取得元の優先順位:
   * 1. ACP 子プロセス（queryWorkspaceStatus。子が居なければアイドル値が返る）
   *    → 初期化済みでエラーなし、または保持済みスナップショットがあり allowRetainedSnapshot なら、それを返す
   * 2. デーモンローカル列挙（workspaceSkillsStatusProvider）
   *    （allowRetainedSnapshot=false なら事前にキャッシュを無効化して新規列挙させる）
   * 3. どちらも失敗: requireEnumerated なら「利用不可」、そうでなければ保持済みスナップショット → 利用不可
   * @param allowRetainedSnapshot 保持済みスナップショットへのフォールバックを許すか
   * @param requireEnumerated 変更操作の判断用に、実際に列挙できた結果を必須とするか
   */
  const readWorkspaceSkillsStatus = async (
    allowRetainedSnapshot = true,
    requireEnumerated = false,
  ): Promise<ServeWorkspaceSkillsStatus> => {
    let status: ServeWorkspaceSkillsStatus;
    try {
      status = await queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceSkills,
        () => createIdleWorkspaceSkillsStatus(boundWorkspace),
      );
    } catch (err) {
      // The channel can die mid-RPC (`liveChannelInfo()` was valid at the
      // check but the child exited before the call completed). Treat that
      // like "no live child" and fall back to the cache / daemon-local
      // enumeration below instead of failing the request — matching
      // getWorkspaceEnvStatus / getWorkspacePreflightStatus.
      //
      // 日本語
      // RPC の途中でチャネルが死ぬことがある（確認時点では `liveChannelInfo()` が有効だったが、
      // 呼び出し完了前に子プロセスが終了した）。これは「ライブな子プロセスなし」と同様に扱い、
      // リクエストを失敗させずに下のキャッシュ/デーモンローカル列挙へフォールバックする。
      // getWorkspaceEnvStatus / getWorkspacePreflightStatus と同じ方針。
      writeStderrLine(
        `qwen serve: getWorkspaceSkillsStatus query failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      status = createIdleWorkspaceSkillsStatus(boundWorkspace);
    }
    if (
      (status.initialized && !status.errors?.length) ||
      (allowRetainedSnapshot && lastWorkspaceSkillsStatus)
    ) {
      if (status.errors?.length) {
        writeStderrLine(
          `qwen serve: workspace skills observation reported errors, keeping the retained catalog: ${status.errors
            .map((cell) => cell.error)
            .join('; ')}`,
        );
      }
      return status;
    }
    // Fall back to daemon-local enumeration, so a child that has not
    // answered even once (e.g. a preheat that times out under `npm run dev`)
    // still yields the on-disk skills — `/review` included. The provider
    // handles its own errors, but it is injected, so guard the call too and
    // report unavailability rather than failing the request —
    // matching getWorkspaceEnvStatus / getWorkspacePreflightStatus.
    //
    // 日本語
    // デーモンローカル列挙にフォールバックする。これにより、一度も応答していない子プロセス
    // （例: `npm run dev` でタイムアウトしたプリヒート）でも、ディスク上のスキル（`/review` を含む）が得られる。
    // プロバイダーは自前でエラー処理をするが、注入されたものなので呼び出し自体もガードし、
    // リクエストを失敗させずに「利用不可」を報告する。getWorkspaceEnvStatus /
    // getWorkspacePreflightStatus と同じ方針。
    if (status.errors?.length) {
      writeStderrLine(
        `qwen serve: workspace skills observation reported errors, falling back to daemon-local enumeration: ${status.errors
          .map((cell) => cell.error)
          .join('; ')}`,
      );
    }
    if (workspaceSkillsStatusProvider) {
      try {
        if (!allowRetainedSnapshot) {
          workspaceSkillsStatusProvider.invalidate?.(boundWorkspace);
        }
        status = await workspaceSkillsStatusProvider(boundWorkspace);
      } catch (err) {
        writeStderrLine(
          `qwen serve: getWorkspaceSkillsStatus local provider failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!status.initialized || status.errors?.length) {
      const unavailable = status.errors?.length
        ? { ...status, initialized: false }
        : unavailableWorkspaceSkillsStatus();
      // Fresh sources failed. A valid retained observation still answers an
      // ordinary read, but a mutation must decide from an enumerated catalog.
      // 新しい取得元はどちらも失敗した。通常の読み取りには有効な保持済み観測結果で応答してよいが、
      // 変更操作は実際に列挙できたカタログに基づいて判断しなければならない。
      return requireEnumerated
        ? unavailable
        : (skillsSnapshot() ?? unavailable);
    }
    return status;
  };

  /**
   * 【補足】スキル状態を再取得し、成功すれば保持中スナップショットを更新する。
   * - 同じ世代の読み取りが進行中ならその Promise を共有する（重複実行の抑止）。
   * - 既にスナップショットがある（バックグラウンド更新）場合は 5 秒のタイムアウトを付ける。
   *   初回（フォアグラウンド）の読み取りは観測結果が必要なのでタイムアウトを付けない。
   * - 反映条件: 世代が変わっていない・自分より新しい読み取りがまだ反映していない・成功した結果。
   * - 失敗時はログを出して「利用不可」ステータスを返す（例外にはしない）。
   */
  const revalidateWorkspaceSkillsStatus =
    (): Promise<ServeWorkspaceSkillsStatus> => {
      const generation = workspaceSkillsGeneration;
      if (inFlightWorkspaceSkillsStatus?.generation === generation) {
        return inFlightWorkspaceSkillsStatus.promise;
      }
      const startedAt = Date.now();
      const sequence = ++workspaceSkillsReadSequence;
      lastWorkspaceSkillsReadStartedAt = startedAt;
      // A foreground read needs an observation. Let ACP's configured timeout
      // run before local enumeration, even when either takes more than 5s.
      // フォアグラウンドの読み取りには観測結果が必要。ACP 側で設定されたタイムアウトを
      // ローカル列挙に移る前に最後まで待つ。ACP とローカル列挙のどちらかが 5 秒を超える場合でも同様。
      // 【補足】そのため下では、バックグラウンド時（スナップショットあり）だけ 5 秒の withTimeout を付ける。
      const background = lastWorkspaceSkillsStatus !== undefined;
      const observation = Promise.resolve()
        .then(() => readWorkspaceSkillsStatus())
        .then((status) => {
          assertActiveGeneration();
          // Releasing a slow task's slot must not prevent eventual updates.
          // Order publication by start sequence, independently of the clock.
          // 遅いタスクの枠（in-flight）を解放しても、その結果が最終的に反映されることを妨げてはならない。
          // 反映の順序は時計ではなく開始順の通し番号で決める。
          if (
            generation === workspaceSkillsGeneration &&
            sequence > publishedWorkspaceSkillsReadSequence &&
            status.initialized &&
            !status.errors?.length
          ) {
            lastWorkspaceSkillsStatus = status;
            lastWorkspaceSkillsStatusAt = startedAt;
            publishedWorkspaceSkillsReadSequence = sequence;
          }
          return status;
        });
      const read: NonNullable<typeof inFlightWorkspaceSkillsStatus> = {
        generation,
        promise: (background
          ? withTimeout(
              observation,
              WORKSPACE_SKILLS_REVALIDATE_TIMEOUT_MS,
              'workspace skills revalidation',
            )
          : observation
        )
          .catch((error: unknown) => {
            assertActiveGeneration();
            writeStderrLineSafe(
              `qwen serve: workspace skills revalidation failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return unavailableWorkspaceSkillsStatus();
          })
          .finally(() => {
            if (inFlightWorkspaceSkillsStatus === read) {
              inFlightWorkspaceSkillsStatus = undefined;
            }
          }),
      };
      inFlightWorkspaceSkillsStatus = read;
      return read.promise;
    };

  /**
   * 【補足】通常のスキル状態読み取り（stale-while-revalidate）。
   * - スナップショットが無い: 再取得を待って返す。ただし進行中の読み取りが無く、
   *   前回開始から 1 秒未満（スロットル中）なら即「利用不可」を返す。
   * - スナップショットがある: 即座にスナップショットを返し、スロットル外なら
   *   バックグラウンドで再取得を起動する（結果は待たない）。
   */
  const getWorkspaceSkillsStatus = (): Promise<ServeWorkspaceSkillsStatus> => {
    assertActiveGeneration();
    const elapsed =
      lastWorkspaceSkillsReadStartedAt === undefined
        ? Infinity
        : Date.now() - lastWorkspaceSkillsReadStartedAt;
    const canStart =
      elapsed < 0 || elapsed >= WORKSPACE_SKILLS_REVALIDATE_INTERVAL_MS;
    if (!lastWorkspaceSkillsStatus) {
      if (!inFlightWorkspaceSkillsStatus && !canStart) {
        return Promise.resolve(unavailableWorkspaceSkillsStatus());
      }
      return revalidateWorkspaceSkillsStatus().then(
        (status) => skillsSnapshot() ?? status,
      );
    }
    if (!inFlightWorkspaceSkillsStatus && canStart) {
      void revalidateWorkspaceSkillsStatus().catch((error: unknown) => {
        writeStderrLineSafe(
          `qwen serve: workspace skills revalidation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    return Promise.resolve(skillsSnapshot()!);
  };

  // 【補足】スキルのインストール/削除などの後処理。キャッシュを捨て、子プロセスが生きていれば
  // workspaceSkillsRefresh コマンド（reason: 'content'）で各セッションのスキルキャッシュを更新させる。
  // 失敗しても変更操作自体は成功扱い（ログのみ）。セッション/チャネル消滅のエラーは想定内なので黙殺する。
  // finally でもう一度無効化するのは、更新中に読み取られた古い結果を確実に捨てるため【推測】。
  const refreshWorkspaceSkillsAfterMutation = async (): Promise<void> => {
    invalidateWorkspaceSkillsInventory();
    if (!(isChannelLive?.() ?? false)) return;
    try {
      const refreshed =
        await invokeWorkspaceCommand<ServeWorkspaceSkillsRefreshResult>(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { cwd: boundWorkspace, reason: 'content' },
        );
      // `content` is the only reason that refreshes skill caches, so this is
      // the one path where a non-zero count is meaningful. The mutation itself
      // still succeeded; surface the partial refresh rather than dropping it.
      // スキルキャッシュを再読み込みする理由は `content` だけなので、件数が 0 でないことに
      // 意味があるのはこの経路だけ。変更操作自体は成功しているので、部分的な再読み込み失敗を
      // 握りつぶさずにログで表に出す。
      if ((refreshed.configsFailed ?? 0) > 0) {
        writeStderrLine(
          `qwen serve: ${refreshed.configsFailed} skill cache refresh(es) failed after mutation`,
        );
      }
    } catch (err) {
      if (
        !(err instanceof SessionNotFoundError) &&
        !(err instanceof BridgeChannelClosedError)
      ) {
        writeStderrLine(
          `qwen serve: workspace skill refresh after mutation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      invalidateWorkspaceSkillsInventory();
    }
  };

  // -- Facade --
  // （日本語: ファサード本体。DaemonWorkspaceService を実装したオブジェクトを返す）
  // 【補足】多くのメソッドは ctx を使わないため `_ctx` と命名している（未使用引数の慣習）。
  return {
    // -- Status queries (delegate to ACP child via queryWorkspaceStatus) --
    // （日本語: ステータス照会。queryWorkspaceStatus で ACP 子プロセスに委譲する）

    async getWorkspaceMcpStatus(_ctx: WorkspaceRequestContext) {
      return queryWorkspaceStatus(SERVE_STATUS_EXT_METHODS.workspaceMcp, () =>
        createIdleWorkspaceMcpStatus(boundWorkspace),
      );
    },

    async getWorkspaceSkillsStatus(
      _ctx: WorkspaceRequestContext,
      opts?: { requireFresh?: boolean },
    ) {
      if (opts?.requireFresh) {
        assertActiveGeneration();
        const status = await readWorkspaceSkillsStatus(false);
        assertActiveGeneration();
        return status;
      }
      // Skills are enumerated by the ACP child, which owns the live
      // SkillManager (including extension-provided skills). `queryWorkspaceStatus`
      // returns the idle placeholder (`initialized: false`, empty `skills`)
      // whenever no child channel is live — before the first session, after
      // the default immediate reap or a configured idle timeout stops it, and
      // when a cold-start preheat times out before the child ever answers. In
      // those windows the Web Shell's
      // pre-first-prompt slash-command list would otherwise drop every skill,
      // so `/rev` stops autocompleting `/review`. `initialized` cleanly
      // separates a real child answer (always `true`) from the placeholder.
      //
      // 日本語
      // スキルは、ライブな SkillManager（拡張機能提供のスキルを含む）を持つ ACP 子プロセスが列挙する。
      // `queryWorkspaceStatus` は、子プロセスのチャネルが生きていないとき（最初のセッション前、
      // 既定の即時回収や設定されたアイドルタイムアウトで停止した後、コールドスタートのプリヒートが
      // 子プロセスの初回応答前にタイムアウトしたとき）は常にアイドルのプレースホルダー
      // （`initialized: false`、空の `skills`）を返す。そうした期間には、Web Shell の
      // 「最初のプロンプト前」のスラッシュコマンド一覧からすべてのスキルが消えてしまい、
      // `/rev` と打っても `/review` が補完されなくなる。`initialized` によって、子プロセスの
      // 実応答（常に `true`）とプレースホルダーを明確に区別できる。
      // 【補足】requireFresh 指定時は上でスナップショットを使わずに新規観測を待つ。
      return getWorkspaceSkillsStatus();
    },

    async getWorkspaceSkillsRuntimeStatus(_ctx: WorkspaceRequestContext) {
      return queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceSkills,
        () => createIdleWorkspaceSkillsStatus(boundWorkspace),
      );
    },

    async getWorkspaceSkillsConfigStatus(_ctx: WorkspaceRequestContext) {
      return getWorkspaceSkillsConfigStatus();
    },

    // 【補足】デーモンローカルのプロバイダー状態が注入されていればそれを優先し、無ければ ACP に問い合わせる。
    async getWorkspaceProvidersStatus(_ctx: WorkspaceRequestContext) {
      if (workspaceProvidersStatusProvider) {
        return workspaceProvidersStatusProvider(
          boundWorkspace,
          isChannelLive?.() ?? false,
        );
      }
      return queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceProviders,
        () => createIdleWorkspaceProvidersStatus(boundWorkspace),
      );
    },

    /**
     * 【補足】ACP 子プロセスを先行起動（プリヒート）する。流れ:
     * 1. ブリッジ側のプリヒート関数が無ければ、チャネルが生きているかだけで結果を返す。
     * 2. プリヒートを開始し、timeoutMs（既定 5 秒）で待ち打ち切る。プリヒート自体は
     *    打ち切り後も裏で続き、失敗は logPreheatFailure でログに残る。
     * 3. 成功（チャネルが生きている）なら、スキル状態スナップショットを無効化する
     *    （子プロセスが答えられるようになったので、次の読み取りで子プロセスの結果を取らせる）。
     *    タイムアウト後にチャネルが上がっていた場合は、起動が未完了の可能性があるので無効化しない。
     * performance.now() は単調増加の高精度タイマーで、所要時間の計測に使う。
     */
    async preheatAcpChild(
      _ctx: WorkspaceRequestContext,
      opts?: { timeoutMs?: number },
    ): Promise<WorkspaceAcpPreheatResult> {
      assertActiveGeneration();
      const startedAt = performance.now();
      const channelLive = () => isChannelLive?.() ?? false;
      // 【補足】`Omit<T, K>` は型 T からキー K を除いた型（durationMs はここで計算して付ける）。
      const finish = (
        result: Omit<WorkspaceAcpPreheatResult, 'durationMs'>,
        invalidateInventory = true,
      ): WorkspaceAcpPreheatResult => {
        if (result.ready && invalidateInventory) {
          assertActiveGeneration();
          invalidateWorkspaceSkillsSnapshot();
        }
        return {
          ...result,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        };
      };

      if (!preheatAcpChildOnBridge) {
        if (channelLive()) {
          return finish({ ready: true, channelLive: true });
        }
        return finish({
          ready: false,
          channelLive: false,
          reason: 'error',
          error: 'ACP preheat is unavailable',
        });
      }

      // 【補足】`Promise.resolve().then(...)` で包むのは、関数が同期的に例外を投げた場合も
      // reject された Promise として扱うため。
      const preheat = Promise.resolve().then(() => preheatAcpChildOnBridge());
      void preheat.catch(logPreheatFailure);
      try {
        await withTimeout(preheat, opts?.timeoutMs ?? 5_000, 'ACP preheat');
      } catch (err) {
        if (err instanceof TimeoutError) {
          writeStderrLineSafe(
            `qwen serve: ACP preheat timed out after ${opts?.timeoutMs ?? 5_000}ms`,
          );
        }
        const live = channelLive();
        if (live) {
          // The channel came up after the timeout, so startup may still be
          // incomplete; keep the retained inventory until a read revalidates.
          // タイムアウト後にチャネルが上がったので、起動はまだ未完了かもしれない。
          // 読み取りで再検証されるまで、保持中のスキル一覧を残しておく。
          return finish({ ready: true, channelLive: true }, false);
        }
        return finish({
          ready: false,
          channelLive: false,
          reason: err instanceof TimeoutError ? 'timeout' : 'error',
          error:
            err instanceof TimeoutError
              ? 'ACP preheat did not complete before the timeout'
              : 'ACP preheat failed',
        });
      }

      const live = channelLive();
      if (!live) {
        writeStderrLineSafe(
          'qwen serve: ACP preheat resolved without a live channel',
        );
      }
      return live
        ? finish({ ready: true, channelLive: true })
        : finish({
            ready: false,
            channelLive: false,
            reason: 'error',
            error: 'ACP preheat did not produce a live channel',
          });
    },

    async getWorkspaceAcpStatus(
      _ctx: WorkspaceRequestContext,
    ): Promise<WorkspaceAcpStatusResult> {
      return { channelLive: isChannelLive?.() ?? false };
    },

    async getWorkspaceEnvStatus(_ctx: WorkspaceRequestContext) {
      // Env status is answered daemon-locally from process state — no ACP
      // query needed. The old bridge used statusProvider.getEnvStatus()
      // directly; replicate that behavior here.
      // env ステータスはデーモンローカルのプロセス状態から応答するので、ACP への問い合わせは不要。
      // 旧ブリッジは statusProvider.getEnvStatus() を直接使っていたので、ここでも同じ挙動を再現する。
      const acpChannelLive = isChannelLive?.() ?? false;
      if (!statusProvider) {
        return createIdleEnvStatus(boundWorkspace, acpChannelLive);
      }
      try {
        return await statusProvider.getEnvStatus(
          boundWorkspace,
          acpChannelLive,
        );
      } catch (err) {
        writeStderrLine(
          `qwen serve: getEnvStatus failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return createIdleEnvStatus(boundWorkspace, acpChannelLive);
      }
    },

    async getWorkspacePreflightStatus(_ctx: WorkspaceRequestContext) {
      // Preflight stitches two halves:
      // 1. Daemon cells from statusProvider.getDaemonPreflightCells() — always local
      // 2. ACP cells from queryWorkspaceStatus (live ACP child) or idle placeholders
      // preflight は 2 つの部分をつなぎ合わせる:
      // 1. statusProvider.getDaemonPreflightCells() によるデーモン側の項目（常にローカル）
      // 2. queryWorkspaceStatus（ライブな ACP 子プロセス）またはアイドルのプレースホルダーによる ACP 側の項目
      const acpChannelLive = isChannelLive?.() ?? false;
      const idleCells = createIdleAcpPreflightCells();

      // Get daemon cells (local, no ACP query).
      // デーモン側の項目を取得する（ローカル。ACP への問い合わせなし）。
      // 【補足】`ServeWorkspacePreflightStatus['cells']` はインデックスアクセス型で、
      // 型のプロパティ cells の型を取り出す書き方。
      let daemonCells: ServeWorkspacePreflightStatus['cells'] = [];
      if (statusProvider) {
        try {
          daemonCells =
            await statusProvider.getDaemonPreflightCells(boundWorkspace);
        } catch (err) {
          // Daemon cells failing is non-fatal; proceed with empty.
          // デーモン側項目の失敗は致命的ではないので、空のまま続行する。
          writeStderrLine(
            `qwen serve: getDaemonPreflightCells failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Get ACP cells — either from live child or idle placeholders.
      // ACP 側の項目を取得する。ライブな子プロセスから、またはアイドルのプレースホルダーから。
      let acpCells: ServeWorkspacePreflightStatus['cells'] = idleCells;
      let errors: ServeWorkspacePreflightStatus['errors'] | undefined;

      if (acpChannelLive) {
        try {
          const acpResult = await queryWorkspaceStatus(
            SERVE_STATUS_EXT_METHODS.workspacePreflight,
            () => ({ cells: idleCells }),
          );
          // The ACP response may contain only ACP-locality cells.
          // ACP の応答には ACP 側（locality が ACP）の項目だけが含まれうる。
          // 【補足】`'cells' in acpResult` はプロパティ存在チェックによる型の絞り込み（型ガード）。
          if (acpResult && 'cells' in acpResult) {
            const result = acpResult as {
              cells: ServeWorkspacePreflightStatus['cells'];
              errors?: ServeWorkspacePreflightStatus['errors'];
            };
            // Filter to only ACP cells from the ACP response (daemon cells come from our provider).
            // ACP の応答から ACP 側の項目だけに絞る（デーモン側の項目は自前のプロバイダーから得る）。
            acpCells = result.cells.filter((c) => c.locality !== 'daemon');
            errors = result.errors;
          }
        } catch (err) {
          // ACP query failed — fall back to idle placeholders and report error.
          // ACP への問い合わせが失敗した。アイドルのプレースホルダーにフォールバックし、エラーを報告する。
          acpCells = idleCells;
          const errorKind = mapDomainErrorToErrorKind(err);
          errors = [
            {
              kind: 'preflight',
              status: 'error',
              error: err instanceof Error ? err.message : String(err),
              ...(errorKind ? { errorKind } : {}),
            },
          ];
        }
      }

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: boundWorkspace,
        initialized: true,
        acpChannelLive,
        cells: [...daemonCells, ...acpCells],
        ...(errors && errors.length > 0 ? { errors } : {}),
      } as ServeWorkspacePreflightStatus;
    },

    async getWorkspaceHooksStatus(_ctx: WorkspaceRequestContext) {
      const status = await queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceHooks,
        () => createIdleWorkspaceHooksStatus(boundWorkspace),
      );
      // The approval prompt must appear on a cold daemon too: no live ACP
      // child means the idle placeholder, which knows nothing about the
      // workspace file. Read the same pending-decision truth locally.
      // 承認プロンプトはコールドなデーモンでも表示されなければならない。ライブな ACP 子プロセスが
      // 無い場合はアイドルのプレースホルダーになり、それはワークスペースのファイルについて何も知らない。
      // そこで、承認待ちかどうかという同じ事実をローカルで読み取る。
      if (status.pendingApproval) return status;
      try {
        // Same rule as the live child: explicit folder trust authorizes the
        // block, so no card for hooks that would run.
        // ライブな子プロセスと同じ規則: 明示的なフォルダ信頼がブロックを承認したことになるので、
        // 実行されることになるフックについて承認カードは出さない。
        // 【補足】以下では承認確認のためだけに、未信頼でもワークスペース設定を読む
        // （preserveInvalidWorkspaceSettings で不正な設定も保持したまま読む）。読み取り失敗時は元の status を返す。
        if (isWorkspaceTrusted()) return status;
        const settings = loadSettings(boundWorkspace, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: false,
          workspaceTrusted: true,
          preserveInvalidWorkspaceSettings: true,
        });
        if (settings.merged.disableAllHooks) return status;
        const approval = getProjectHooksForApprovalFromRawWorkspace(settings);
        if (!approval || getProjectHooksApprovalState(approval) !== 'pending') {
          return status;
        }
        return {
          ...status,
          pendingApproval: true,
          pendingApprovalHooks: summarizeProjectHooks(
            approval.resolved,
            approval.hooks,
          ),
          pendingApprovalHash: hashProjectHooks(approval),
        };
      } catch {
        return status;
      }
    },

    async getWorkspaceExtensionsStatus(_ctx: WorkspaceRequestContext) {
      return queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceExtensions,
        () => createIdleWorkspaceExtensionsStatus(boundWorkspace),
      );
    },

    async approveProjectHooks(
      _ctx: WorkspaceRequestContext,
      decision: 'approve' | 'reject',
      expectedHash?: string,
    ) {
      assertActiveGeneration();
      // Load the workspace file for review only; this never trusts the
      // folder or feeds the execution accessors.
      // ワークスペースのファイルは確認用にのみ読み込む。これでフォルダを信頼することはなく、
      // 実行用のアクセサー（実際にフックを動かす側）に渡すこともない。
      const settings = loadSettings(boundWorkspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: false,
        workspaceTrusted: true,
        preserveInvalidWorkspaceSettings: true,
      });
      const approval = getProjectHooksForApprovalFromRawWorkspace(settings);
      if (!approval) {
        throw new WorkspaceProjectHooksNotPendingError();
      }
      const approvalHash = hashProjectHooks(approval);
      // The client echoes the hash it rendered; a block that changed since
      // then must not be persisted as approved unseen — the user reviews the
      // new block and decides again.
      // クライアントは自分が表示したハッシュを送り返してくる。その後に変更されたブロックを、
      // 見られないまま承認済みとして永続化してはならない。利用者は新しいブロックを確認して改めて判断する。
      if (expectedHash !== undefined && expectedHash !== approvalHash) {
        throw new WorkspaceProjectHooksChangedError();
      }
      await loadHookApprovals().setState(
        approval,
        decision === 'approve' ? 'approved' : 'rejected',
      );
      assertActiveGeneration();
      // Best-effort live propagation: the persisted decision is
      // authoritative, and every config re-reads the store on reload. A
      // cold daemon (no ACP child) simply applies it on next start.
      // ライブへの反映はベストエフォート（できる範囲で行う）。永続化された判断が正であり、
      // すべての設定は再読み込み時にストアを読み直す。コールドなデーモン（ACP 子プロセスなし）では
      // 単に次回起動時に適用される。
      let reloaded = false;
      try {
        await invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.projectHooksApprove,
          { decision, hash: approvalHash },
        );
        reloaded = true;
      } catch {
        // No live channel, or the child predates the control method.
        // ライブなチャネルが無い、または子プロセスがこの制御メソッドより古いバージョン。
      }
      return { decision, reloaded };
    },

    async getWorkspaceTrustStatus(_ctx: WorkspaceRequestContext) {
      return getWorkspaceTrustStatus(
        loadBoundSettings(true).merged,
        boundWorkspace,
      );
    },

    async getWorkspacePermissionsStatus(_ctx: WorkspaceRequestContext) {
      return buildPermissionSettings(loadBoundSettings());
    },

    // 【補足】voiceEnv（ランタイムローカルの環境変数）が注入されている場合は、
    // .env の読み込み（process.env への反映）をスキップする。
    async getWorkspaceVoiceStatus(_ctx: WorkspaceRequestContext) {
      return buildWorkspaceVoiceStatus(
        boundWorkspace,
        loadBoundSettings(Boolean(voiceEnv)),
      );
    },

    // -- Mutations --
    // （日本語: ワークスペースへの変更操作）

    // 【補足】信頼状態の変更は自分では行わず、'trust_change_requested' イベントを発行して
    // オペレーター（ローカルの利用者）に判断を委ねるだけ。そのため accepted は常に false。
    async requestWorkspaceTrustChange(
      ctx: WorkspaceRequestContext,
      request: WorkspaceTrustChangeRequest,
    ) {
      assertActiveGeneration();
      publishWorkspaceEvent({
        type: 'trust_change_requested',
        data: {
          workspaceCwd: boundWorkspace,
          desiredState: request.desiredState,
          ...(request.reason !== undefined ? { reason: request.reason } : {}),
        },
        originatorClientId: ctx.originatorClientId,
      });
      return {
        accepted: false,
        desiredState: request.desiredState,
        requiresOperatorAction: true,
      };
    },

    async grantWorkspaceTrust(_ctx: WorkspaceRequestContext) {
      assertActiveGeneration();
      loadTrustedFolders().setValue(
        boundWorkspace,
        TrustLevel.TRUST_FOLDER,
        true,
      );
      // Workspace settings cannot establish bootstrap trust. Check the
      // reconciler's host policy before checking the status we report.
      // ワークスペース設定では起動時の信頼を確立できない。報告するステータスを確認する前に、
      // リコンサイラー（reconciler）のホストポリシーを確認する。
      // 【補足】2 段階の確認: (1) デーモンの信頼ポリシー上で対象が信頼されたか、
      // (2) 設定を含めた実効的な信頼状態が 'trusted' か。どちらかが満たされなければ
      // 書き込みは残したまま WorkspaceTrustGrantIneffectiveError を投げる。
      const snapshot = await readDaemonTrustPolicySnapshot();
      const decision = evaluateDaemonWorkspaceTrust(snapshot, boundWorkspace);
      if (!decision.targetTrusted) {
        throw new WorkspaceTrustGrantIneffectiveError(
          decision.state,
          decision.source,
        );
      }
      const status = getWorkspaceTrustStatus(
        loadBoundSettings(true).merged,
        boundWorkspace,
      );
      if (status.effective.state !== 'trusted') {
        throw new WorkspaceTrustGrantIneffectiveError(
          status.effective.state,
          status.effective.source,
        );
      }
      return status;
    },

    async setWorkspacePermissionRules(
      ctx: WorkspaceRequestContext,
      request: WorkspacePermissionRulesUpdate,
    ) {
      assertActiveGeneration();
      // 【補足】権限ルールの更新はライブな ACP セッション経由で行う（qwen/permissions/setRules）。
      // 成功・部分適用のどちらでも 'settings_changed' イベントを発行する。
      // セッションが無い（SessionNotFoundError）場合は専用エラーに変換する。
      const key = `permissions.${request.ruleType}`;
      try {
        const result = await invokeWorkspaceCommand(
          'qwen/permissions/setRules',
          {
            cwd: boundWorkspace,
            scope: request.scope,
            ruleType: request.ruleType,
            rules: request.rules,
          },
        );
        assertActiveGeneration();
        publishWorkspaceEvent({
          type: 'settings_changed',
          data: { key, value: request.rules, scope: request.scope },
          originatorClientId: ctx.originatorClientId,
        });
        return result as ReturnType<typeof buildPermissionSettings>;
      } catch (err) {
        if (
          err instanceof WorkspaceChangePartiallyAppliedError &&
          err.result !== undefined
        ) {
          // Saved but not applied everywhere: observers still need the change.
          // 保存はされたがすべてには適用されていない。それでも監視側には変更を伝える必要がある。
          assertActiveGeneration();
          publishWorkspaceEvent({
            type: 'settings_changed',
            data: { key, value: request.rules, scope: request.scope },
            originatorClientId: ctx.originatorClientId,
          });
          throw err;
        }
        if (!(err instanceof SessionNotFoundError)) {
          throw err;
        }
        throw new WorkspacePermissionRulesSessionRequiredError();
      }
    },

    async setWorkspaceVoiceSettings(
      ctx: WorkspaceRequestContext,
      request: WorkspaceVoiceSettingsUpdate,
    ) {
      assertActiveGeneration();
      if (!persistSettings && !persistSetting) {
        throw new WorkspaceVoiceError(
          501,
          'not_implemented',
          'Workspace voice settings persistence is not available',
        );
      }

      // 【補足】音声設定の更新手順:
      // 1. 現在の設定を読み、要求を検証して、書き込み（キー・スコープ・値）の一覧を作る。
      // 2. persistSettings（一括書き込み）があればそれを使い、無ければ persistSetting で 1 件ずつ書く。
      // 3. 書き込めた分だけ 'settings_changed' イベントを発行する。途中で失敗した場合も、
      //    既に書けた分は通知してから WorkspaceSettingsPartialPersistError を投げる。
      const settings = loadBoundSettings(Boolean(voiceEnv));
      validateWorkspaceVoiceState(settings, request, { env: voiceEnv });
      const writes = buildWorkspaceVoiceSettingsWrites(settings, request, {
        workspaceTrusted: isWorkspaceTrusted(),
        ...(voiceSettingsScope ? { scopeOverride: voiceSettingsScope } : {}),
      });

      const publishWrite = (write: WorkspaceVoiceSettingsWrite) => {
        publishWorkspaceEvent({
          type: 'settings_changed',
          data: {
            key: write.key,
            value: write.value,
            scope: voiceSettingsScopeToWire(write.scope),
          },
          originatorClientId: ctx.originatorClientId,
        });
      };

      if (persistSettings) {
        try {
          await persistSettings(boundWorkspace, writes, assertGenerationOpen);
        } catch (err) {
          if (err instanceof WorkspaceSettingsPartialPersistError) {
            assertActiveGeneration();
            for (const write of err.committedWrites) {
              publishWrite(write);
            }
          }
          throw err;
        }
        assertActiveGeneration();
        for (const write of writes) {
          publishWrite(write);
        }
      } else {
        const committed: WorkspaceVoiceSettingsWrite[] = [];
        for (const write of writes) {
          try {
            await persistSetting!(
              boundWorkspace,
              write.scope,
              write.key,
              write.value,
              assertGenerationOpen,
            );
          } catch (err) {
            assertActiveGeneration();
            writeStderrLine(
              `qwen serve: workspace voice partial persist error (workspace=${boundWorkspace}, committed=${committed.length}/${writes.length}, failedKey=${write.key}, failedScope=${voiceSettingsScopeToWire(write.scope)}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            for (const committedWrite of committed) {
              publishWrite(committedWrite);
            }
            throw new WorkspaceSettingsPartialPersistError(
              `Voice settings partial persist failed: committed=${committed.length}/${writes.length}`,
              committed,
              err,
            );
          }
          assertActiveGeneration();
          committed.push(write);
        }
        assertActiveGeneration();
        for (const write of committed) {
          publishWrite(write);
        }
      }

      return buildWorkspaceVoiceStatus(
        boundWorkspace,
        loadBoundSettings(Boolean(voiceEnv)),
      );
    },

    // 【補足】ツールの有効/無効を設定ファイルに書き、'tool_toggled' イベントを発行する。
    async setWorkspaceToolEnabled(
      ctx: WorkspaceRequestContext,
      toolName: string,
      enabled: boolean,
    ) {
      assertActiveGeneration();
      await persistDisabledTools(
        boundWorkspace,
        toolName,
        enabled,
        assertGenerationOpen,
      );
      assertActiveGeneration();
      publishWorkspaceEvent({
        type: 'tool_toggled',
        data: { toolName, enabled },
        originatorClientId: ctx.originatorClientId,
      });
      return { toolName, enabled };
    },

    /**
     * 【補足】1 つのスキルの有効/無効を切り替える。手順:
     * 1. persistDisabledSkills で設定ファイル（skills.disabled 等）に書き込む。
     * 2. activation の初期値を決める: チャネルが生きていれば 'applied'
     *    （変更あり かつ refreshRuntime=false なら 'reconciling'）、生きていなければ 'deferred'。
     * 3. 変更があった場合: キャッシュを無効化し、チャネルが生きていて refreshRuntime なら
     *    workspaceSkillsRefresh（reason: 'settings'）で各セッションへ反映する。
     *    一部失敗なら 'partial'、セッション/チャネル消滅なら 'deferred'。
     * 4. 変更された設定キーごとに 'settings_changed' イベント（mutation 情報付き）を発行する。
     */
    async setWorkspaceSkillEnabled(
      ctx: WorkspaceRequestContext,
      requestedSkillName: string,
      enabled: boolean,
      opts?: { refreshRuntime?: boolean },
    ): Promise<WorkspaceSkillToggleResult> {
      assertActiveGeneration();
      const skillName = requestedSkillName.trim();
      const persisted = await persistDisabledSkills(
        boundWorkspace,
        skillName,
        enabled,
        assertGenerationOpen,
      );
      assertActiveGeneration();
      const channelLive = isChannelLive?.() ?? false;
      const refreshRuntime = opts?.refreshRuntime !== false;
      let activation: WorkspaceSkillToggleResult['activation'] = channelLive
        ? persisted.changed && !refreshRuntime
          ? 'reconciling'
          : 'applied'
        : 'deferred';
      let sessionsRefreshed = 0;
      let sessionsFailed = 0;

      if (persisted.changed) {
        invalidateWorkspaceSkillsInventory();
        if (channelLive && refreshRuntime) {
          try {
            const refreshed =
              await invokeWorkspaceCommand<ServeWorkspaceSkillsRefreshResult>(
                SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
                { cwd: boundWorkspace, reason: 'settings' },
              );
            assertActiveGeneration();
            sessionsRefreshed = refreshed.sessionsRefreshed;
            // `reason: 'settings'` never touches skill caches, so
            // `configsFailed` is structurally 0 here — folding it in would only
            // conflate two different failures behind one count.
            // `reason: 'settings'` はスキルキャッシュに触れないので、ここでの `configsFailed` は
            // 構造上 0 になる。これを合算しても、2 種類の異なる失敗を 1 つの件数に混ぜるだけになる。
            sessionsFailed = refreshed.sessionsFailed;
            if (sessionsFailed > 0) activation = 'partial';
          } catch (err) {
            if (
              err instanceof SessionNotFoundError ||
              err instanceof BridgeChannelClosedError
            ) {
              activation = 'deferred';
            } else {
              activation = 'partial';
              sessionsFailed = 1;
              writeStderrLine(
                `qwen serve: workspace skill refresh failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          invalidateWorkspaceSkillsInventory();
        }

        assertActiveGeneration();
        // 【補足】永続化関数が変更キーを返さなかった場合は、skills.disabled の変更として扱う
        // （空配列ならキー削除を表す undefined）。
        const settingsChanges = persisted.settingsChanges ?? [
          {
            key: 'skills.disabled' as const,
            value:
              persisted.disabled.length > 0 ? persisted.disabled : undefined,
          },
        ];
        const mutation = createSkillToggleMutation({
          skills: [{ name: skillName, enabled }],
          activation,
          sessionsRefreshed,
          sessionsFailed,
        });
        for (const change of settingsChanges) {
          publishWorkspaceEvent({
            type: 'settings_changed',
            data: {
              key: change.key,
              value: change.value,
              scope: 'workspace',
              mutation,
            },
            originatorClientId: ctx.originatorClientId,
          });
        }
      }

      return {
        skillName,
        enabled,
        changed: persisted.changed,
        ...(persisted.block ? { block: persisted.block } : {}),
        activation,
        sessionsRefreshed,
        sessionsFailed,
      };
    },

    /**
     * 【補足】複数スキルを一括で切り替える。setWorkspaceSkillEnabled と同じ流れだが、
     * 設定書き込みとセッション再読み込みをそれぞれ 1 回にまとめる。
     * 永続化結果はスキル名を小文字化して突き合わせ、要求した名前の結果が欠けていれば
     * 内部不整合として例外を投げる。errors は現状常に空配列。
     */
    async setWorkspaceSkillsEnabled(
      ctx: WorkspaceRequestContext,
      requestedSkillNames: readonly string[],
      enabled: boolean,
    ): Promise<WorkspaceSkillBatchToggleResult> {
      assertActiveGeneration();
      const skillNames = requestedSkillNames.map((name) => name.trim());
      const persisted: PersistDisabledSkillsBatchResult =
        skillNames.length > 0
          ? await persistDisabledSkillsBatch(
              boundWorkspace,
              skillNames,
              enabled,
              assertGenerationOpen,
            )
          : { outcomes: [], settingsChanges: [] };
      assertActiveGeneration();
      const persistedByName = new Map(
        persisted.outcomes.map((outcome) => [
          outcome.skillName.trim().toLowerCase(),
          outcome,
        ]),
      );
      const results: WorkspaceSkillBatchToggleResult['results'] = [];
      for (const skillName of skillNames) {
        const outcome = persistedByName.get(skillName.toLowerCase());
        if (!outcome) {
          throw new Error(
            `Missing persisted Skill batch outcome: ${skillName}`,
          );
        }
        results.push({
          skillName: outcome.skillName,
          enabled,
          changed: outcome.changed,
        });
      }

      const changed = results.some((result) => result.changed);
      const channelLive = isChannelLive?.() ?? false;
      let activation: WorkspaceSkillBatchToggleResult['activation'] =
        channelLive ? 'applied' : 'deferred';
      let sessionsRefreshed = 0;
      let sessionsFailed = 0;
      if (changed) {
        invalidateWorkspaceSkillsInventory();
        if (channelLive) {
          try {
            const refreshed =
              await invokeWorkspaceCommand<ServeWorkspaceSkillsRefreshResult>(
                SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
                { cwd: boundWorkspace, reason: 'settings' },
              );
            assertActiveGeneration();
            sessionsRefreshed = refreshed.sessionsRefreshed;
            // `reason: 'settings'` never touches skill caches, so
            // `configsFailed` is structurally 0 here — folding it in would only
            // conflate two different failures behind one count.
            // `reason: 'settings'` はスキルキャッシュに触れないので、ここでの `configsFailed` は
            // 構造上 0 になる。これを合算しても、2 種類の異なる失敗を 1 つの件数に混ぜるだけになる。
            sessionsFailed = refreshed.sessionsFailed;
            if (sessionsFailed > 0) activation = 'partial';
          } catch (err) {
            if (
              err instanceof SessionNotFoundError ||
              err instanceof BridgeChannelClosedError
            ) {
              activation = 'deferred';
            } else {
              activation = 'partial';
              sessionsFailed = 1;
              writeStderrLine(
                `qwen serve: workspace skill refresh failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          invalidateWorkspaceSkillsInventory();
        }
        assertActiveGeneration();
        const mutation = createSkillToggleMutation({
          skills: results
            .filter((result) => result.changed)
            .map((result) => ({
              name: result.skillName,
              enabled: result.enabled,
            })),
          activation,
          sessionsRefreshed,
          sessionsFailed,
        });
        for (const change of persisted.settingsChanges) {
          publishWorkspaceEvent({
            type: 'settings_changed',
            data: { ...change, scope: 'workspace', mutation },
            originatorClientId: ctx.originatorClientId,
          });
        }
      }

      return {
        enabled,
        activation,
        sessionsRefreshed,
        sessionsFailed,
        results,
        errors: [],
      };
    },

    // 【補足】スキルのインストール。実処理は ../workspace-skill-management.ts の installWorkspaceSkill。
    // GitHub トークンはランタイムローカル環境の GH_TOKEN → GITHUB_TOKEN の順で使う。
    // refreshRuntime=false ならキャッシュ無効化のみ、それ以外は各セッションのスキルキャッシュも更新する。
    async installWorkspaceSkill(
      _ctx: WorkspaceRequestContext,
      request: WorkspaceSkillInstallRequest,
      opts?: WorkspaceSkillInstallOptions & { refreshRuntime?: boolean },
    ): Promise<WorkspaceSkillMutationResult> {
      assertActiveGeneration();
      const result = await installWorkspaceSkill(
        boundWorkspace,
        request,
        skillInstallEnv?.['GH_TOKEN'] ?? skillInstallEnv?.['GITHUB_TOKEN'],
        assertGenerationOpen,
        opts,
      );
      assertActiveGeneration();
      if (opts?.refreshRuntime === false) invalidateWorkspaceSkillsInventory();
      else await refreshWorkspaceSkillsAfterMutation();
      assertActiveGeneration();
      return result;
    },

    /**
     * 【補足】スキルの削除。手順:
     * 1. 最新のスキル一覧を取得する（refreshRuntime=false ならデーモンローカル列挙、
     *    それ以外は readWorkspaceSkillsStatus(false, true) で保持データを使わず列挙必須）。
     *    列挙できなければ 503 skills_config_unavailable。
     * 2. 名前（大文字小文字を無視）とスコープに対応するレベル（workspace→project、global→user）で絞り込み、
     *    完全一致を優先、無ければ候補が 1 件のときだけ採用する。
     *    どこにも無ければ WorkspaceSkillNotFoundError、別レベルにしか無い/インストール先不明なら 409。
     * 3. ../workspace-skill-management.ts の deleteWorkspaceSkill で安全確認しつつ削除する
     *    （途中で消えていた ENOENT は「見つからない」に変換）。
     * 4. キャッシュ無効化（とセッション更新）を行う。
     */
    async deleteWorkspaceSkill(
      _ctx: WorkspaceRequestContext,
      requestedSkillName: string,
      scope: WorkspaceSkillScope,
      opts?: { refreshRuntime?: boolean },
    ): Promise<WorkspaceSkillMutationResult> {
      assertActiveGeneration();
      const normalizedName = requestedSkillName.trim().toLowerCase();
      const exactName = requestedSkillName.trim();
      if (opts?.refreshRuntime === false) invalidateWorkspaceSkillsInventory();
      // Deletion must not decide from retained data: a skill installed
      // out-of-band after the observation would be reported missing.
      // 削除の判断を保持データから行ってはならない。観測後に別経路でインストールされたスキルが
      // 「見つからない」と報告されてしまうため。
      const status =
        opts?.refreshRuntime === false
          ? await getWorkspaceSkillsConfigStatus()
          : await readWorkspaceSkillsStatus(false, true);
      assertActiveGeneration();
      if (!status.initialized || status.errors?.length) {
        throw new WorkspaceSkillManagementError(
          'skills_config_unavailable',
          'Skills configuration could not be enumerated',
          503,
        );
      }
      const expectedLevel = scope === 'workspace' ? 'project' : 'user';
      const matches = status.skills.filter(
        (candidate) => candidate.name.trim().toLowerCase() === normalizedName,
      );
      const scopedMatches = matches.filter(
        (candidate) => candidate.level === expectedLevel,
      );
      const skill =
        scopedMatches.find((candidate) => candidate.name === exactName) ??
        (scopedMatches.length === 1 ? scopedMatches[0] : undefined);
      if (!skill && matches.length === 0) {
        throw new WorkspaceSkillNotFoundError(requestedSkillName);
      }
      if (!skill?.installedPath) {
        throw new WorkspaceSkillManagementError(
          'skill_not_managed',
          'Skill is not managed in the requested scope',
          409,
        );
      }
      let result: WorkspaceSkillMutationResult;
      try {
        result = await deleteWorkspaceSkill(
          boundWorkspace,
          scope,
          skill.name,
          skill.installedPath,
          assertGenerationOpen,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new WorkspaceSkillNotFoundError(requestedSkillName);
        }
        throw error;
      }
      assertActiveGeneration();
      if (opts?.refreshRuntime === false) invalidateWorkspaceSkillsInventory();
      else await refreshWorkspaceSkillsAfterMutation();
      assertActiveGeneration();
      return result;
    },

    /**
     * 【補足】ワークスペースにコンテキストファイル（QWEN.md 等）を作成する。セキュリティ上、
     * ワークスペース外への書き込みやシンボリックリンク追従を多段階で防ぐ:
     * 1. 文字列上の境界チェック（`../` 等でワークスペース外を指していないか）
     * 2. 親ディレクトリを realpath で正規化し、ワークスペース内に解決されるか
     * 3. 対象自体がシンボリックリンクや通常ファイル以外（FIFO 等）でないか
     * 4. 既存内容で動作を決める: 内容あり → force なら上書き、無ければ競合エラー /
     *    空白のみ → 何もしない（noop）/ 存在しない → 新規作成
     * 5. 新規作成は 'wx'（排他的作成）、上書きは O_NOFOLLOW でオープンし、オープン後に親を再検証
     *    （TOCTOU 対策）。最後に 'workspace_initialized' イベントを発行する。
     * 【補足】作成時は空ファイルを書き、上書き時は内容を 0 バイトに切り詰めるだけで、
     * テンプレート本文はここでは書かない（本文の生成は別処理の担当と思われる【推測】）。
     */
    async initWorkspace(
      ctx: WorkspaceRequestContext,
      opts: { force?: boolean },
    ) {
      assertActiveGeneration();
      // Resolve the context filename against the workspace root.
      // コンテキストファイル名をワークスペースルート基準で解決する。
      const filename = contextFilename;
      const target = path.resolve(boundWorkspace, filename);

      // Textual boundary check: reject paths that escape the workspace.
      // 文字列上の境界チェック: ワークスペースから抜け出すパスを拒否する。
      const withinWorkspace =
        target === boundWorkspace ||
        target.startsWith(boundWorkspace + path.sep);
      if (!withinWorkspace) {
        throw new WorkspaceInitPathEscapeError(filename, boundWorkspace);
      }

      // Symlink check on parent path: canonicalize and verify.
      // 親パスのシンボリックリンクチェック: 正規化して検証する。
      const wsCanonical = await fs.realpath(boundWorkspace);
      const parentCanonical = await canonicalizeExistingAncestor(
        path.dirname(target),
      );
      const parentWithinWorkspace =
        parentCanonical === wsCanonical ||
        parentCanonical.startsWith(wsCanonical + path.sep);
      if (!parentWithinWorkspace) {
        throw new WorkspaceInitSymlinkError(
          target,
          'parent',
          `Configured workspace context filename ${JSON.stringify(filename)} ` +
            `has a parent path that resolves outside the bound workspace ` +
            `(parent canonicalizes to ${JSON.stringify(parentCanonical)}, ` +
            `workspace canonicalizes to ${JSON.stringify(wsCanonical)}). ` +
            `Refusing to write — replace any symlinked parent directory ` +
            `with a real directory before re-running init.`,
        );
      }

      // Symlink check on the target itself.
      // 対象ファイル自体のシンボリックリンクチェック。
      // 【補足】lstat はリンクを辿らずにリンク自体の情報を返す（stat はリンク先を返す）。
      try {
        const lst = await fs.lstat(target);
        if (lst.isSymbolicLink()) {
          throw new WorkspaceInitSymlinkError(
            target,
            'target',
            `Workspace context file ${JSON.stringify(target)} is a symlink. ` +
              `Refusing to follow it for write — replace the symlink with a ` +
              `regular file (or remove it) before re-running init.`,
          );
        }
        if (!lst.isFile()) {
          throw new WorkspaceInitSymlinkError(
            target,
            'target',
            `Workspace context file ${JSON.stringify(target)} is not a regular file ` +
              `(mode=${lst.mode.toString(8)}). Refusing to proceed — ` +
              `FIFOs, sockets, and device nodes can block or misbehave on read/write.`,
          );
        }
      } catch (err) {
        if (err instanceof WorkspaceInitSymlinkError) throw err;
        const code = (err as { code?: unknown } | null | undefined)?.code;
        if (code !== 'ENOENT') throw err;
        // ENOENT — target doesn't exist; fresh create is fine.
        // ENOENT — 対象が存在しないので、新規作成してよい。
      }

      // Determine action based on existing file state.
      // 既存ファイルの状態から動作を決める。
      let action: 'created' | 'overwrote' | 'noop' = 'created';
      try {
        const existing = await fs.readFile(target, 'utf8');
        if (existing.trim().length > 0) {
          const existingSize = Buffer.byteLength(existing, 'utf8');
          if (opts.force !== true) {
            throw new WorkspaceInitConflictError(target, existingSize);
          }
          action = 'overwrote';
        } else {
          // Whitespace-only file: treat as noop.
          // 空白だけのファイル: 何もしない（noop）として扱う。
          action = 'noop';
        }
      } catch (err) {
        if (err instanceof WorkspaceInitConflictError) throw err;
        const code = (err as { code?: unknown } | null | undefined)?.code;
        if (code !== 'ENOENT') throw err;
        // ENOENT — fall through to create.
        // ENOENT — そのまま新規作成へ進む。
      }

      // Write the file.
      // ファイルを書き込む。
      if (action === 'created') {
        // Atomic exclusive create to close TOCTOU window.
        // TOCTOU の隙を塞ぐため、原子的な排他作成を行う。
        // 【補足】'wx' フラグは「存在しなければ作成、存在すれば EEXIST で失敗」を OS レベルで一度に行う。
        // `import('node:fs/promises').FileHandle` は型だけを動的 import 構文で参照する書き方。
        let fh: import('node:fs/promises').FileHandle;
        try {
          assertActiveGeneration();
          fh = await fs.open(target, 'wx');
        } catch (err) {
          const code = (err as { code?: unknown } | null | undefined)?.code;
          if (code === 'EEXIST') {
            throw new WorkspaceInitRaceError(
              target,
              'eexist',
              `Workspace context file ${JSON.stringify(target)} appeared ` +
                `between our absence check and the create — refusing to ` +
                `proceed (a regular file or symlink was just placed at the ` +
                `target path, and following it could escape the workspace).`,
            );
          }
          throw err;
        }
        try {
          // Post-open parent re-verification narrows the parent-symlink
          // TOCTOU window between `canonicalizeExistingAncestor` and
          // `fs.open`. Must verify before writing content.
          // オープン後の親ディレクトリ再検証で、`canonicalizeExistingAncestor` と `fs.open` の間の
          // 親シンボリックリンクに関する TOCTOU の隙を狭める。内容を書き込む前に検証しなければならない。
          await verifyParentPostOpen(target, wsCanonical, fh);
          assertActiveGeneration();
          await fh.writeFile('', 'utf8');
        } finally {
          await fh.close();
        }
      } else if (action === 'overwrote') {
        // Use O_WRONLY | O_NOFOLLOW to avoid following symlinks that
        // may have been swapped in between our lstat check and this open.
        // lstat チェックとこのオープンの間にすり替えられたかもしれないシンボリックリンクを辿らないよう、
        // O_WRONLY | O_NOFOLLOW を使う。
        // 【補足】O_NOFOLLOW が無いプラットフォーム（Windows など）では `?? 0` でフラグなしになる。
        // 'w' フラグを使わないのは、オープン時点で切り詰めず、検証後に切り詰めるため。
        let overwriteFh: import('node:fs/promises').FileHandle;
        try {
          assertActiveGeneration();
          overwriteFh = await fs.open(
            target,
            fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
          );
        } catch (err) {
          const code = (err as { code?: unknown } | null | undefined)?.code;
          if (code === 'ELOOP') {
            throw new WorkspaceInitSymlinkError(
              target,
              'target',
              `Workspace context file ${JSON.stringify(target)} could not ` +
                `be opened with O_NOFOLLOW (ELOOP); the path may have been ` +
                `swapped to a symlink between the content check and the ` +
                `overwrite. Refusing to follow it.`,
            );
          }
          if (code === 'ENOENT') {
            throw new WorkspaceInitRaceError(
              target,
              'enoent',
              `Workspace context file ${JSON.stringify(target)} was deleted ` +
                `between the content check and the overwrite (likely a ` +
                `concurrent writer). Refusing to recreate blindly; rerun init.`,
            );
          }
          throw err;
        }
        try {
          // Post-open parent re-verification (same as create path).
          // オープン後の親ディレクトリ再検証（新規作成の経路と同じ）。
          await verifyParentPostOpen(target, wsCanonical, overwriteFh);
          // Truncate AFTER verify, using the fd we already hold.
          // 検証の後で、既に保持している fd を使って切り詰める。
          assertActiveGeneration();
          await overwriteFh.truncate(0);
        } finally {
          await overwriteFh.close();
        }
      }
      // action === 'noop' — no write needed.
      // action === 'noop' — 書き込み不要。

      assertActiveGeneration();
      publishWorkspaceEvent({
        type: 'workspace_initialized',
        data: { path: target, action },
        originatorClientId: ctx.originatorClientId,
      });

      return { path: target, action };
    },

    /**
     * 【補足】MCP サーバーを ACP 子プロセス経由で再起動する（期限 MCP_RESTART_SERVER_DEADLINE_MS）。
     * - 失敗時は JSON-RPC エラーの data.errorKind を見て、ドメインエラー
     *   （McpServerNotFoundError / McpServerRestartFailedError）に変換する。
     * - 成功時は結果の形（types.ts の RestartMcpServerResult）に応じて
     *   'mcp_server_restarted' / 'mcp_server_restart_refused' イベントを発行する。
     *   プール（同名サーバーの複数エントリ）の場合はエントリごとに発行し、不正なエントリはログを出して飛ばす。
     */
    async restartMcpServer(
      ctx: WorkspaceRequestContext,
      serverName: string,
      opts?: { entryIndex?: number },
    ) {
      assertActiveGeneration();
      const params: Record<string, unknown> = { serverName };
      if (opts?.entryIndex !== undefined) {
        params['entryIndex'] = opts.entryIndex;
      }

      let result: RestartMcpServerResult;
      try {
        result = await invokeWorkspaceCommand<RestartMcpServerResult>(
          SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart,
          params,
          { timeoutMs: MCP_RESTART_SERVER_DEADLINE_MS },
        );
      } catch (err) {
        const data = (err as { data?: unknown })?.data;
        if (data && typeof data === 'object') {
          const kind = (data as { errorKind?: unknown }).errorKind;
          const sn = (data as { serverName?: unknown }).serverName;
          if (kind === 'mcp_server_not_found' && typeof sn === 'string') {
            throw new McpServerNotFoundError(sn);
          }
          if (kind === 'mcp_restart_failed' && typeof sn === 'string') {
            const status = (data as { mcpStatus?: unknown }).mcpStatus;
            throw new McpServerRestartFailedError(
              sn,
              typeof status === 'string' ? status : 'unknown',
            );
          }
        }
        throw err;
      }

      assertActiveGeneration();
      // Pool-mode: fan out per-entry events.
      // プールモード: エントリごとのイベントに展開して発行する。
      if ('entries' in result) {
        const entries = Array.isArray(result.entries) ? result.entries : [];
        if (!Array.isArray(result.entries)) {
          writeStderrLine(
            `qwen serve: pool restart response carried 'entries' field ` +
              `but it is not an array (server=${serverName}); ` +
              `treating as empty.`,
          );
        }
        for (const entry of entries) {
          if (
            typeof entry !== 'object' ||
            entry === null ||
            typeof (entry as { entryIndex?: unknown }).entryIndex !== 'number'
          ) {
            writeStderrLine(
              `qwen serve: skipping malformed pool restart entry ` +
                `(server=${serverName}): ${JSON.stringify(entry)}`,
            );
            continue;
          }
          if (entry.restarted) {
            publishWorkspaceEvent({
              type: 'mcp_server_restarted',
              data: {
                serverName: result.serverName,
                durationMs: entry.durationMs ?? 0,
                entryIndex: entry.entryIndex,
              },
              originatorClientId: ctx.originatorClientId,
            });
          } else {
            publishWorkspaceEvent({
              type: 'mcp_server_restart_refused',
              data: {
                serverName: result.serverName,
                reason: 'restart_failed',
                entryIndex: entry.entryIndex,
                ...(entry.reason ? { details: entry.reason } : {}),
              },
              originatorClientId: ctx.originatorClientId,
            });
          }
        }
      } else if (result.restarted === true) {
        publishWorkspaceEvent({
          type: 'mcp_server_restarted',
          data: {
            serverName: result.serverName,
            durationMs: result.durationMs,
          },
          originatorClientId: ctx.originatorClientId,
        });
      } else {
        publishWorkspaceEvent({
          type: 'mcp_server_restart_refused',
          data: {
            serverName: result.serverName,
            reason: (result as { reason?: string }).reason,
          },
          originatorClientId: ctx.originatorClientId,
        });
      }

      return result;
    },

    /**
     * 【補足】設定全体の再読み込み。手順:
     * 1. デーモン側の環境変数（.env / settings.env）を再読み込みする（失敗してもログのみ）。
     * 2. ACP 子プロセスに workspaceReload（タイムアウト 30 秒）を送り、子側の設定・セッションを更新させる。
     *    部分適用エラーなら得られた結果を採用し、子プロセスが居なければ 'ACP child not running'。
     * 3. 'settings_reloaded' イベントを発行し、同じ内容を ReloadResponse として返す。
     * 子プロセス側の失敗は例外にせず childError に入れて返す。
     */
    async reload(ctx: WorkspaceRequestContext) {
      assertActiveGeneration();
      let runtimeEnvironmentApplied: boolean | undefined;
      if (deps.reloadDaemonEnv) {
        try {
          const result = await deps.reloadDaemonEnv(
            boundWorkspace,
            assertGenerationOpen,
          );
          runtimeEnvironmentApplied = result.runtimeEnvironmentApplied;
        } catch (err) {
          runtimeEnvironmentApplied = false;
          writeStderrLine(
            `qwen serve: daemon reload failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      assertActiveGeneration();

      let childReloaded = false;
      let env: { updatedKeys: string[]; removedKeys: string[] } = {
        updatedKeys: [],
        removedKeys: [],
      };
      let changedKeys: string[] = [];
      let sessionsRefreshed: string[] | undefined;
      let sessionsSkipped: string[] | undefined;
      let childError: string | undefined;
      type ChildReloadResult = {
        env: { updatedKeys: string[]; removedKeys: string[] };
        changedKeys: string[];
        sessionsRefreshed: string[];
        sessionsSkipped: string[];
      };
      const applyChildResult = (childResult: ChildReloadResult) => {
        childReloaded = true;
        env = childResult.env;
        changedKeys = childResult.changedKeys;
        sessionsRefreshed = childResult.sessionsRefreshed;
        sessionsSkipped = childResult.sessionsSkipped;
      };
      try {
        applyChildResult(
          await invokeWorkspaceCommand<ChildReloadResult>(
            SERVE_CONTROL_EXT_METHODS.workspaceReload,
            { cwd: boundWorkspace },
            { timeoutMs: 30_000 },
          ),
        );
      } catch (err) {
        if (
          err instanceof WorkspaceChangePartiallyAppliedError &&
          err.result !== undefined
        ) {
          applyChildResult(err.result as ChildReloadResult);
        }
        if (err instanceof SessionNotFoundError) {
          childError = 'ACP child not running';
        } else {
          childError = err instanceof Error ? err.message : String(err);
          writeStderrLine(`qwen serve: reload failed: ${childError}`);
        }
      }

      assertActiveGeneration();
      publishWorkspaceEvent({
        type: 'settings_reloaded',
        data: {
          env,
          changedKeys,
          childReloaded,
          sessionsRefreshed,
          sessionsSkipped,
          childError,
          ...(runtimeEnvironmentApplied === undefined
            ? {}
            : { runtimeEnvironmentApplied }),
        },
        originatorClientId: ctx.originatorClientId,
      });

      return {
        env,
        changedKeys,
        childReloaded,
        sessionsRefreshed,
        sessionsSkipped,
        childError,
        ...(runtimeEnvironmentApplied === undefined
          ? {}
          : { runtimeEnvironmentApplied }),
      };
    },

    /**
     * 【補足】モデルプロバイダー設定だけを再読み込みする。
     * - subscriptionSignedOut（サブスクリプションのサインアウト）時は、まず子プロセスを起動しておき、
     *   親（デーモン）側の環境同期は行わない。
     * - それ以外は親側の起動用環境を同期する（専用関数が無ければ reloadDaemonEnv で代用）。
     * - 次に子プロセスへ workspaceModelProvidersReload を送る。どこかで失敗すれば failed=true。
     */
    async reloadModelProviders(_ctx: WorkspaceRequestContext, options) {
      assertActiveGeneration();
      if (options?.subscriptionSignedOut) {
        await deps.preheatAcpChild?.();
        assertActiveGeneration();
      }
      let failed = false;
      const reloadModelProvidersDaemonEnv =
        deps.reloadModelProvidersDaemonEnv ?? deps.reloadDaemonEnv;
      if (reloadModelProvidersDaemonEnv && !options?.subscriptionSignedOut) {
        try {
          const result = await reloadModelProvidersDaemonEnv(
            boundWorkspace,
            assertGenerationOpen,
          );
          failed = result.runtimeEnvironmentApplied === false;
        } catch {
          assertActiveGeneration();
          failed = true;
          writeStderrLine(
            'qwen serve: model-provider parent environment sync failed',
          );
        }
      }
      assertActiveGeneration();

      try {
        const child = await invokeWorkspaceCommand<{
          configsFailed?: number;
        }>(
          SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
          {
            cwd: boundWorkspace,
            ...(options?.subscriptionSignedOut
              ? { subscriptionSignedOut: true }
              : {}),
          },
          { timeoutMs: 30_000 },
        );
        if ((child.configsFailed ?? 0) > 0) failed = true;
        // 【補足】戻り値 status: 'applied'（反映済み）/ 'deferred'（子プロセス不在で次回起動時に反映）/
        // 'failed'（どこかで失敗）。
        if (options?.subscriptionSignedOut) {
          assertActiveGeneration();
        }
        return { status: failed ? 'failed' : 'applied' };
      } catch (err) {
        assertActiveGeneration();
        if (
          err instanceof SessionNotFoundError ||
          err instanceof BridgeChannelClosedError
        ) {
          return { status: failed ? 'failed' : 'deferred' };
        }
        writeStderrLine('qwen serve: model-provider ACP child sync failed');
        return { status: 'failed' };
      }
    },

    invalidateWorkspaceSkillsStatus() {
      invalidateWorkspaceSkillsInventory();
    },

    // 【補足】子プロセスに workspaceSkillsRefresh（reason: 'all' = 設定とスキル内容の両方）を送り、
    // 指定セッション（省略時は全セッション）のスキルを再読み込みさせる。成否にかかわらず
    // finally でデーモン側のスキル状態キャッシュを無効化する。
    async refreshWorkspaceSkills(_ctx, sessionIds) {
      assertActiveGeneration();
      try {
        const result =
          await invokeWorkspaceCommand<ServeWorkspaceSkillsRefreshResult>(
            SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
            {
              cwd: boundWorkspace,
              reason: 'all',
              ...(sessionIds !== undefined ? { sessionIds } : {}),
            },
          );
        assertActiveGeneration();
        return result;
      } finally {
        invalidateWorkspaceSkillsInventory();
      }
    },

    // 【補足】ブリッジに注入された一斉再読み込み関数に委譲する。SessionNotFoundError 以外の失敗は
    // 例外にせず { refreshed: 0, failed: 1 } を返す（未配線の場合も同様）。
    async refreshExtensionsForAllSessions(sessionIds) {
      assertActiveGeneration();
      try {
        if (!refreshExtensionsForAllSessionsOnBridge) {
          throw new Error('refreshExtensionsForAllSessions is not wired');
        }
        return await refreshExtensionsForAllSessionsOnBridge(sessionIds);
      } catch (err) {
        if (err instanceof SessionNotFoundError) throw err;
        writeStderrLine(
          `qwen serve: refreshExtensionsForAllSessions failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { refreshed: 0, failed: 1 };
      } finally {
        invalidateWorkspaceSkillsInventory();
      }
    },
  };
}
