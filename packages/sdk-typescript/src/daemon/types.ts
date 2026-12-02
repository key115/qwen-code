/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Wire types for the `qwen serve` daemon HTTP API.
 *
 * These mirror the shapes emitted by `packages/cli/src/serve` but are
 * defined SDK-side to avoid an SDK→CLI dependency. The shapes are stable
 * once the capabilities envelope's `v` advances; bumping `v` is what
 * signals breaking wire changes (per the design doc).
 *
 * 日本語
 * `qwen serve` デーモンの HTTP API で送受信する型。
 * `packages/cli/src/serve` が出力するデータ構造に合わせる。SDK が CLI に依存しないよう、型は SDK 側でも定義する。
 * capabilities 応答の `v` で互換性を管理し、通信形式に非互換な変更がある場合は設計文書のとおり `v` を上げる。
 */

import {
  PERMISSION_MODES,
  type PermissionMode,
} from '../types/permission-mode.js';

export type DaemonMode = 'http-bridge' | 'native';

/** Goal v2 wire types, duplicated here to keep the SDK independent of Core. （Goal v2 の通信型。SDK がコアに依存しないよう、ここにも定義する。） */
export type GoalStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'complete';

export type GoalActivity = 'idle' | 'running' | 'verifying';

export interface TranscriptCursor {
  recordId: string | null;
}

/**
 * Why the runtime stopped a Goal at one of its enumerated bounds. Set alongside
 * `lastReason` — that stays the human-readable half, this is the half a client
 * may key behavior off. Resuming an evidence-limited Goal restarts its evidence
 * window: the objective and revision carry over, but evidence recorded before
 * the resume is no longer citable. The three budget kinds each mark a spent
 * autonomous authorization that a resume re-arms: `token_budget` for model
 * spend, `turn_budget` for finished turns, `time_budget` for active wall time.
 * Older daemons never send the last two.
 *
 * 日本語
 * ランタイムが定められた上限に達して目標の実行を停止した理由。
 * 人が読む理由の `lastReason` と併せて設定し、クライアントはこの値で処理を分岐できる。
 * 証拠の上限で止まった目標を再開すると、証拠として使える履歴の範囲が再開時点から始まる。
 * 目標とリビジョンは引き継ぐが、再開前の記録は証拠として引用できなくなる。
 * 自律実行の枠を使い切った場合は、再開操作によって再び実行を許可する。
 * 消費したモデルのトークン数は `token_budget`、終了したターン数は `turn_budget`、実際に稼働していた経過時間は
 * `time_budget` で示す。旧版デーモンは後の 2 種類を送らない。
 */
export type GoalLimitKind =
  | 'evidence_catalog'
  | 'checkpoint_request'
  | 'token_budget'
  | 'turn_budget'
  | 'time_budget';

export interface GoalRecord {
  goalId: string;
  revision: number;
  objective: string;
  status: GoalStatus;
  evidenceCursor: TranscriptCursor;
  turnCount: number;
  activeTimeMs: number;
  /**
   * Model tokens billed to Goal turns, direct foreground subagents, and the
   * Goal's verifier and checkpoint checks. Nested/background agents, other side
   * queries, cron and notification turns are excluded. Optional because an older daemon sends a snapshot
   * without it.
   *
   * 日本語
   * 目標のターン、直接起動したフォアグラウンドのサブエージェント、
   * 目標の達成検証とチェックポイントの確認に計上されたモデルのトークン数。
   * 入れ子やバックグラウンドのエージェント、別の問い合わせ、cron や通知のターンは含まない。
   * 旧版のデーモンが送るスナップショットにはこの項目がない。
   */
  tokensUsed?: number;
  /**
   * The ceiling `tokensUsed` may reach before the Goal stops and waits for
   * the user. Absent means the Goal is unbounded, which is also what an older
   * daemon's snapshot looks like.
   *
   * 日本語
   * 目標が停止してユーザーの操作を待つまでに、`tokensUsed` が達し得る上限。省略時は無制限。
   * 旧版のデーモンもこの項目のないスナップショットを送る。
   */
  tokenBudget?: number;
  /**
   * The count `turnCount` may reach before the Goal stops and waits for the
   * user. Absent means no turn ceiling, which is both the default and what an
   * older daemon's snapshot looks like.
   *
   * 日本語
   * 目標が停止してユーザーの操作を待つまでに、`turnCount` が達し得る上限。既定では上限を設けず、項目を省略する。
   * 旧版デーモンのスナップショットにもこの項目はない。
   */
  turnBudget?: number;
  /**
   * The ceiling on `activeTimeMs` -- wall time spent running -- before the
   * Goal stops and waits for the user, in milliseconds. Absent means no time
   * ceiling, which is both the default and what an older daemon sends.
   *
   * 日本語
   * 目標が停止してユーザーの操作を待つまでに、`activeTimeMs` が達し得る上限。実際に稼働していた経過時間をミリ秒で表す。
   * 既定では上限を設けず、項目を省略する。旧版デーモンもこの項目を送らない。
   */
  activeTimeBudgetMs?: number;
  createdAt: number;
  updatedAt: number;
  /**
   * @deprecated Goals no longer run evidence checkpoints, so a current daemon
   * never sends this. Kept so a snapshot from an older daemon still types.
   *
   * 現行の目標は証拠のチェックポイントを実行しないため、デーモンはこの値を送らない。
   * 旧版のスナップショットに型を付けるために残している。
   */
  checkpointStalls?: number;
  /**
   * @deprecated See `checkpointStalls`: only an older daemon sends this.
   *
   * `checkpointStalls` を参照。旧版のデーモンだけが送る。
   */
  lastCheckpointFailure?: string;
  lastReason?: string;
  limitKind?: GoalLimitKind;
}

export interface GoalSnapshotV2 {
  v: 2;
  goal: GoalRecord | null;
  activity: GoalActivity;
  clearedGoal?: {
    goalId: string;
    revision: number;
    updatedAt: number;
  };
}

/**
 * The reason a `/goal pause` records, duplicated here for the same reason the
 * Goal wire types are: the SDK stays independent of Core. It must match
 * `GOAL_PAUSE_REASON_COMMAND` in
 * `packages/core/src/goals/goal-protocol.ts`, and stay within that file's
 * `GOAL_PAUSE_REASON_MAX_CHARACTERS`, or the daemon rejects the request.
 *
 * 日本語
 * `/goal pause` で記録する理由。目標の通信型と同じく SDK がコアに依存しないよう、ここにも定義する。
 * `packages/core/src/goals/goal-protocol.ts` の `GOAL_PAUSE_REASON_COMMAND` と一致し、同ファイルの
 * `GOAL_PAUSE_REASON_MAX_CHARACTERS` 以下でなければ、デーモンは要求を拒否する。
 */
export const GOAL_PAUSE_REASON_COMMAND = 'Paused with /goal pause.';

/**
 * @deprecated Goals no longer run evidence checkpoints, so there is no stall
 * streak to show against this, and core no longer defines the limit it used
 * to mirror. Kept only because it is part of the published surface.
 *
 * 現行の目標は証拠のチェックポイントを実行せず、連続して停滞した回数も表示しない。
 * 対応する上限はコアから削除済みだが、公開 API に含まれるため残している。
 */
export const GOAL_CHECKPOINT_STALL_LIMIT = 3;

export type GoalControlRequest =
  | { action: 'create'; objective: string }
  | {
      action: 'replace' | 'edit';
      objective: string;
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'pause';
      expectedGoalId: string;
      expectedRevision: number;
      /**
       * Why the Goal is being paused, in the user's words. Accepted on
       * `pause` alone: the daemon rejects any other key on `resume`/`clear`,
       * so this must not be folded back into a shared union member.
       *
       * 日本語
       * ユーザー自身が入力した一時停止の理由。受け付けるのは `pause` の場合だけである。
       * `resume` と `clear` ではデーモンが追加キーを拒否するため、この項目は共用体の共通部分に含めない。
       */
      reason?: string;
    }
  | {
      action: 'resume' | 'clear';
      expectedGoalId: string;
      expectedRevision: number;
    };

export interface GoalStateResponse {
  snapshot: GoalSnapshotV2;
}

export interface DaemonProtocolVersions {
  current: string;
  supported: string[];
}

export interface DaemonCapabilitiesLimits {
  maxRegisteredWorkspaces?: number;
  maxChannelControlWorkspaces?: number;
  maxPendingPromptsPerSession?: number | null;
  maxSessionsPerWorkspace?: number | null;
  maxTotalSessions?: number | null;
  /** Server-side deadline for ACP session load/resume. （ACP セッションの読み込み・再開を打ち切るサーバー側の期限。） */
  sessionRestoreTimeoutMs?: number;
  /** Present when `workspace_file_upload` is advertised. （`workspace_file_upload` が提供されている場合に含まれる。） */
  maxWorkspaceFileUploadBytes?: number;
  /** Only raw Skill archives and zip-file sources; legacy limits are unchanged. （Skill の生アーカイブと ZIP ファイル由来のソースだけに適用する。従来の制限は引き続き適用する。） */
  maxSkillArchiveBytes?: number;
  maxSkillArchiveExpandedBytes?: number;
  maxSkillArchiveEntries?: number;
  maxSkillArchiveManifestBytes?: number;
}

export interface DaemonWorkspaceCapability {
  id: string;
  cwd: string;
  displayName?: string;
  ssh?: { host: string; port?: number; directory: string };
  primary: boolean;
  trusted: boolean;
  /** Whether persistent Agent collaboration is enabled for this workspace. （このワークスペースで永続的なエージェント連携を使えるかどうか。） */
  agentCollaborationEnabled?: boolean;
  /** Whether new sessions in this workspace can use Workflow. （このワークスペースで新規セッションが Workflow を使えるかどうか。） */
  workflowsEnabled?: boolean;
  /** Whether this runtime can be removed without restarting the daemon. （デーモンを再起動せずに、このランタイムを削除できるかどうか。） */
  removable?: boolean;
  /** Daemon-owned Live conversation runtime. （デーモンが所有する Live 会話ランタイム。） */
  kind?: 'live';
}

export interface DaemonWorkspaceUpdate {
  displayName: string | null;
}

export type DaemonGitCloneJobStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface DaemonGitCloneJob {
  jobId: string;
  status: DaemonGitCloneJobStatus;
  startedAt: number;
  finishedAt?: number;
  /** Latest reported completion percentage, when the clone reports one. （クローン処理が完了率を報告する場合、その最新の値。） */
  percent?: number;
  /** Latest sanitized progress or failure line. （端末への出力に適さない文字を取り除いた、最新の進捗またはエラーの行。） */
  message?: string;
  /** Canonical clone directory, present when `status` is `succeeded`. （クローン先の正規化済みディレクトリ。`status` が `succeeded` の場合に含まれる。） */
  cwd?: string;
  error?: { code: string; message: string };
}

export interface DaemonWorkspaceRemovalActivity {
  sessions: number;
  activePrompts: number;
  pendingSessionStarts: number;
  acpConnections: number;
  memoryTasks: number;
  channelWorkers: number;
  voiceSessions?: number;
  workspaceRuntime?: number;
}

export interface DaemonRuntimeStopRequest {
  confirmInterruptions: true;
  expectedChannelId: string;
  expectedRuntimeEpoch: number;
  expectedStopToken: string;
  expectedSessionIds: string[];
}

export interface DaemonRuntimeStopSession {
  sessionId: string;
  displayName?: string;
  hasActivePrompt: boolean;
  queuedPrompts: number;
  isWaitingForPermission: boolean;
  isWaitingForUserQuestion: boolean;
  hasRunningBackgroundTasks?: boolean;
}

/** One live ACP channel addressed by a workspace runtime stop. （ワークスペースのランタイム停止で対象になる、実行中の ACP チャネル 1 件。） */
export interface DaemonRuntimeStopChannel {
  channelId: string;
  runtimeEpoch: number;
  executionEngine?: 'legacy' | 'managed';
}

export interface DaemonRuntimeStopResult {
  /** The first stopped channel. （停止したチャネルのうち先頭のもの。） */
  channelId: string;
  /** The newest epoch among the stopped channels. （停止したチャネルのうち最新のエポック。） */
  runtimeEpoch: number;
  /** Every stopped channel; absent from daemons that predate it. （停止したすべてのチャネル。旧版のデーモンは省略する。） */
  channels?: DaemonRuntimeStopChannel[];
  stopToken: string;
  state: 'stopping' | 'stopped' | 'incomplete' | 'failed';
  stopped: boolean;
  released: boolean;
  affectedSessionIds: string[];
  closedSessionIds: string[];
  interruptedSessionIds: string[];
  remainingSessionIds: string[];
  /** Failure detail, or a warning if stopped and released are true. （停止または解放に失敗した場合は詳細。両方に成功した場合は警告。） */
  error?: string;
}

/**
 * Echo `stopToken`, `channelId`, `runtimeEpoch` and the exact session IDs to
 * confirm a stop. A channel started after the preview stales it.
 *
 * 日本語
 * 停止を確定するには、プレビューで受け取った `stopToken`、`channelId`、`runtimeEpoch` とセッション ID
 * 一式をそのまま返す。プレビュー後にチャネルが起動すると、このプレビューは無効になる。
 */
export interface DaemonRuntimeStopSnapshot {
  /** The first listed channel. （一覧の先頭のチャネル。） */
  channelId?: string;
  /** The newest epoch among the listed channels. （一覧にあるチャネルのうち最新のエポック。） */
  runtimeEpoch: number;
  /** Every live channel; absent from daemons that predate it. （実行中のすべてのチャネル。旧版のデーモンは省略する。） */
  channels?: DaemonRuntimeStopChannel[];
  stopToken: string;
  blockedReasons: string[];
  sessions: DaemonRuntimeStopSession[];
  lastStop?: DaemonRuntimeStopResult;
}

export interface DaemonRuntimeStopOption extends DaemonRuntimeStopSnapshot {
  workspaceId: string;
  cwd: string;
  displayName?: string;
  primary: boolean;
  state: string;
  canStop: boolean;
  enabledTaskCount: number | null;
  activity?: DaemonWorkspaceRemovalActivity;
}

export interface DaemonRuntimeStopOptions {
  committedAcpChildren: number;
  maxConcurrentChildren: number | null;
  workspaces: DaemonRuntimeStopOption[];
}

export interface DaemonWorkspaceRuntimeStopResult
  extends DaemonRuntimeStopResult {
  workspaceId: string;
  committedAcpChildren: number;
  maxConcurrentChildren: number | null;
}

export interface DaemonWorkspaceRemovalResult {
  removed: true;
  workspaceId: string;
  workspaceCwd: string;
  forced: boolean;
  persistedRegistrationRemoved: boolean;
  activity: DaemonWorkspaceRemovalActivity;
}

/** In-progress Git operation detected from the repo's transient state. （リポジトリの一時状態から検出した、進行中の Git 操作。） */
export type DaemonGitOperation =
  | 'merge'
  | 'rebase'
  | 'cherry-pick'
  | 'revert'
  | 'bisect';

export interface DaemonWorkspaceGitIgnoredPaths {
  v: 1;
  ignoredPaths: string[];
}

/**
 * Current Git metadata returned from a workspace Git status route.
 *
 * `v: 1` daemons return only `branch`. `v: 2` daemons additionally return the
 * enriched working-tree summary; every enriched field is optional so older
 * clients (and non-repo / git-unavailable workspaces) degrade gracefully.
 *
 * 日本語
 * ワークスペースの Git 状態の取得で返すメタデータ。
 * `v: 1` のデーモンは `branch` だけを返す。`v: 2` では作業ツリーの詳細も返す。
 * 旧版クライアントや Git を利用できないワークスペース、Git リポジトリがないワークスペースにも対応するため、
 * 追加項目はすべて省略できる。
 */
export interface DaemonWorkspaceGitStatus {
  v: 1 | 2;
  workspaceCwd: string;
  /** Branch name, short detached-HEAD hash, or null outside a Git repository. （ブランチ名。detached HEAD では短縮ハッシュ、Git リポジトリ外では null になる。） */
  branch: string | null;
  /** v2: HEAD is detached (branch holds the short SHA). （v2。detached HEAD のとき true。branch には短縮 SHA が入る。） */
  detached?: boolean;
  /** v2: false for an unborn HEAD (no commits yet). （v2。まだコミットのない HEAD では false。） */
  hasHead?: boolean;
  /** v2: number of staged entries. （v2。ステージング済みの項目数。） */
  staged?: number;
  /** v2: number of unstaged (modified) entries. （v2。未ステージの変更項目数。） */
  unstaged?: number;
  /** v2: number of untracked entries. （v2。追跡対象外の項目数。） */
  untracked?: number;
  /** v2: number of conflicted (unmerged) entries. （v2。競合により未マージの項目数。） */
  conflicted?: number;
  /** v2: branch has a configured upstream. （v2。ブランチにアップストリームの設定があるかどうか。） */
  hasUpstream?: boolean;
  /** v2: commits ahead of upstream. （v2。アップストリームより先行するコミット数。） */
  ahead?: number;
  /** v2: commits behind upstream. （v2。アップストリームより遅れているコミット数。） */
  behind?: number;
  /** v2: number of stash entries. （v2。stash の件数。） */
  stashCount?: number;
  /** v2: in-progress operation (merge/rebase/cherry-pick/revert/bisect). （v2。進行中の操作（merge、rebase、cherry-pick、revert、bisect）。） */
  operation?: DaemonGitOperation;
  /** v2: epoch ms when the enriched fields were computed. （v2。追加項目を集計した時刻。Unix エポックからのミリ秒。） */
  computedAt?: number;
  /** The active session can branch into a managed worktree. （アクティブなセッションを分岐させ、管理対象のワークツリーで作業を続けられる。） */
  worktreeSupported?: boolean;
}

/** One changed file in the working-tree-vs-HEAD diff file list. （作業ツリーと HEAD の差分ファイル一覧に含まれる変更ファイル 1 件。） */
export interface DaemonWorkspaceGitDiffFile {
  /** Repo-root-relative path (render after sanitizing — git allows odd bytes). （リポジトリのルートからの相対パス。Git のパスには表示に適さないバイトも入るため、無害化してから表示する。） */
  path: string;
  /** Pre-rename path when this entry is a rename; absent otherwise. `path` is
   *
   * 日本語
   * 改名されたファイルの旧パス。改名されていなければ省略する。ファイル単位の差分の取得には、改名後の `path` を使う。
   *  the current (post-rename) path used to fetch the per-file diff. */
  oldPath?: string;
  /** Lines added (`0` for binary files). （追加行数。バイナリファイルの場合は `0`。） */
  added?: number;
  /** Lines removed (`0` for binary files). （削除行数。バイナリファイルの場合は `0`。） */
  removed?: number;
  isBinary: boolean;
  isUntracked: boolean;
  isDeleted: boolean;
  /** Untracked text file exceeded the read cap, so `added` is a lower bound. （追跡対象外のテキストファイルが読み取り上限を超えたため、`added` は下限値になる。） */
  truncated: boolean;
}

/** File list + summary returned from `GET /workspace/git/diff`. （`GET /workspace/git/diff` が返すファイル一覧と集計。） */
export interface DaemonWorkspaceGitDiff {
  v: 1;
  workspaceCwd: string;
  /** `false` for a non-repo / missing-HEAD / transient-state workspace. （リポジトリに属さない、HEAD がない、または Git 操作の途中にあるワークスペースでは `false`。） */
  available: boolean;
  filesCount: number;
  linesAdded: number;
  linesRemoved: number;
  files: DaemonWorkspaceGitDiffFile[];
  /** `filesCount - files.length`: files dropped by the per-file cap. （`filesCount - files.length` は、返すファイル一覧の上限を超えて省略されたファイル数。） */
  hiddenCount: number;
}

/** A unified-diff hunk, mirroring the `diff` library's `Hunk` over the wire. （unified diff のまとまり 1 件。通信形式は `diff` ライブラリの `Hunk` に対応する。） */
export interface DaemonDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Diff lines, each prefixed with `' '`, `'+'`, or `'-'`. （差分の各行。行頭には `' '`、`'+'`、`'-'` のいずれかが付く。） */
  lines: string[];
}

/** Single-file hunks returned from `GET /workspace/git/diff/file?path=`. （`GET /workspace/git/diff/file?path=` が返す、ファイル 1 件の差分のまとまり。） */
export interface DaemonWorkspaceGitDiffHunks {
  v: 1;
  workspaceCwd: string;
  /** The requested repo-root-relative path, echoed back. （リクエストに含まれていた、リポジトリのルートからの相対パス。） */
  path: string;
  /** `false` when the file has no diff (unchanged / binary / untracked-empty). （変更がない、バイナリである、または追跡対象外で空のファイルであるため差分がない場合は `false`。） */
  available: boolean;
  hunks: DaemonDiffHunk[];
  /**
   * Present (and `true`) when the daemon's per-file caps cut content from
   * `hunks`, so the viewer can label the diff incomplete. Absent from older
   * daemons and untruncated responses (additive to v=1).
   *
   * 日本語
   * デーモンのファイル別の上限により、`hunks` の内容を省略した場合に `true` が含まれる。
   * クライアントで差分の一部だけを表示していることを示せる。
   * 旧版のデーモンと、省略のない応答ではこの項目はない（v=1 への追加項目）。
   */
  truncated?: boolean;
}

/** A single commit entry in the log list. （ログ一覧に含まれるコミット 1 件。） */
export interface DaemonGitLogEntry {
  sha: string;
  shortSha: string;
  authorName: string;
  authorEmail: string;
  /** Unix timestamp in seconds. （Unix タイムスタンプ（秒）。） */
  authorDate: number;
  subject: string;
  /** Ref decorations, e.g. `"HEAD -> main, origin/main, v1.2.0"`. （参照名の表示。たとえば `"HEAD -> main, origin/main, v1.2.0"`。） */
  refs?: string;
  /** Parent SHAs (length > 1 ⇒ merge commit). （親コミットの SHA 一覧。2 件以上ならマージコミット。） */
  parents: string[];
}

/** Optional filters for `GET /workspace/git/log`. （`GET /workspace/git/log` の省略可能なフィルター。） */
export interface DaemonGitLogOptions {
  /** Walk every local branch, remote branch, and tag instead of HEAD only. （HEAD に加え、すべてのローカルブランチ、リモートブランチ、タグから履歴をたどる。） */
  all?: boolean;
  /** Keep only commits whose message, author, or hash matches. （コミットメッセージ、作者名、ハッシュのいずれかが条件に一致するコミットに絞る。） */
  search?: string;
  /**
   * Single refs whose reachable commits are excluded from the window. Used
   * to drop commits already covered by a bound PR. Requires the
   * `workspace_git_log_exclude_refs` capability; an unsafe ref makes the
   * daemon refuse the fetch (`available:false`).
   *
   * 日本語
   * 指定した各参照から到達できるコミットを取得範囲から除く。PR に紐付く履歴にすでに含まれるコミットを外す場合に使う。
   * `workspace_git_log_exclude_refs` の対応が必要で、安全と判定できない参照がある場合、
   * デーモンは取得を拒否する（`available:false`）。
   */
  excludeRefs?: string[];
}

/** Response from `GET /workspace/git/log`. （`GET /workspace/git/log` の応答。） */
export interface DaemonGitLog {
  v: 1;
  workspaceCwd: string;
  /** `false` when git is not available for this workspace. （このワークスペースで Git を利用できない場合は `false`。） */
  available: boolean;
  entries: DaemonGitLogEntry[];
  hasMore: boolean;
}

/** Per-file numstat entry within a commit detail. （コミット詳細に含まれるファイル 1 件分の numstat。） */
export interface DaemonGitCommitFileStat {
  path: string;
  added: number;
  removed: number;
  isBinary: boolean;
}

/** Response from `GET /workspace/git/log/commit?sha=`. （`GET /workspace/git/log/commit?sha=` の応答。） */
export interface DaemonGitCommitDetail {
  v: 1;
  workspaceCwd: string;
  /** `false` when the commit was not found or git is unavailable. （コミットが見つからないか Git が利用できない場合は `false`。） */
  available: boolean;
  sha?: string;
  shortSha?: string;
  authorName?: string;
  authorEmail?: string;
  authorDate?: number;
  subject?: string;
  body?: string;
  refs?: string;
  parents?: string[];
  files?: DaemonGitCommitFileStat[];
  filesCount?: number;
  linesAdded?: number;
  linesRemoved?: number;
  hiddenCount?: number;
}

/** A single branch entry in the branch listing. （ブランチ一覧の項目 1 件。） */
export interface DaemonGitBranchInfo {
  name: string;
  isHead: boolean;
  upstream?: string;
  /** The configured upstream ref no longer exists (git's `[gone]` state). （設定済みのアップストリーム参照が存在しなくなった。Git の `[gone]` に当たる。） */
  upstreamGone?: boolean;
  ahead: number;
  behind: number;
  /** Where `git push` would push (git's own resolution); may differ from
   *
   * 日本語
   * Git 自身が解決した `git push` の送信先。取得先と送信先を使い分ける構成では `upstream` と異なることがある。解決できない場合は省略する。
   *  `upstream` in triangular workflows. Absent when unresolvable. */
  pushTarget?: string;
  /** Commits ahead of the push target; absent when `pushTarget` is. （push 先より先行するコミット数。`pushTarget` がなければ省略する。） */
  pushAhead?: number;
  /** Commits behind the push target; absent when `pushTarget` is. （push 先より遅れているコミット数。`pushTarget` がなければ省略する。） */
  pushBehind?: number;
  /** Push destination resolves but its ref is missing (push creates it). （push 先を特定できるが、対象の参照はまだ存在しない。push 時に作成される。） */
  pushGone?: boolean;
  /** Unix epoch seconds of the branch tip commit. （ブランチの先頭コミットの時刻。Unix エポックからの秒数。） */
  commitDate: number;
  commitSubject: string;
}

/** A single tag entry in the branch listing. （ブランチ一覧に含まれるタグ 1 件。） */
export interface DaemonGitTagInfo {
  name: string;
  /** Unix epoch seconds. （Unix エポックからの秒数。） */
  date: number;
  subject: string;
}

/** Response from `GET /workspaces/:workspace/git/branches`. （`GET /workspaces/:workspace/git/branches` の応答。） */
export interface DaemonGitBranchesResult {
  v: 1;
  workspaceCwd: string;
  available: boolean;
  local: DaemonGitBranchInfo[];
  remote: DaemonGitBranchInfo[];
  tags: DaemonGitTagInfo[];
  recent: string[];
  head: string;
  detached: boolean;
}

/** One worktree of the workspace's repository. （ワークスペースのリポジトリに属するワークツリー 1 件。） */
export interface DaemonGitWorktree {
  /** Absolute path as git records it. （Git が記録した絶対パス。） */
  path: string;
  head: string;
  /** Short branch name; `null` when detached or bare. （短いブランチ名。detached HEAD またはベアリポジトリでは `null`。） */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  /** Present when the worktree is locked; the reason when git recorded one. （ロックされたワークツリーに含まれる。理由が Git に記録されていれば、その内容を返す。） */
  locked?: string;
  /** Present when the directory is gone and git would prune the entry. （ディレクトリがすでになく、Git の prune の対象となる場合に含まれる。） */
  prunable?: string;
  /** The main worktree, listed first and never removable. （一覧の先頭にある主ワークツリー。削除できない。） */
  isMain: boolean;
  /** The selected workspace's own checkout. （選択中のワークスペース自身がチェックアウトした場所。） */
  isWorkspace: boolean;
  /** Present for worktrees Qwen Code created under `.qwen/worktrees/`. （Qwen Code が `.qwen/worktrees/` に作成したワークツリーに含まれる。） */
  slug?: string;
}

/** Response from `GET /workspaces/:workspace/git/worktrees`. （`GET /workspaces/:workspace/git/worktrees` の応答。） */
export interface DaemonGitWorktreesResult {
  v: 1;
  workspaceCwd: string;
  /** `false` when the workspace is not a git repository. （ワークスペースが Git リポジトリでない場合は `false`。） */
  available: boolean;
  worktrees: DaemonGitWorktree[];
}

/** Response from `GET /workspaces/:workspace/git/worktrees/status?path=`. （`GET /workspaces/:workspace/git/worktrees/status?path=` の応答。） */
export interface DaemonGitWorktreeStatus {
  v: 1;
  path: string;
  /** `false` when the working tree could not be read. （作業ツリーを読み取れない場合は `false`。） */
  available: boolean;
  branch?: string | null;
  detached?: boolean;
  staged?: number;
  unstaged?: number;
  untracked?: number;
  conflicted?: number;
  ahead?: number;
  behind?: number;
}

/** Response from `POST /workspaces/:workspace/git/worktrees/remove`. （`POST /workspaces/:workspace/git/worktrees/remove` の応答。） */
export interface DaemonGitWorktreeRemoveResult {
  removed: true;
  path: string;
  /**
   * Present when git dropped the registration but the directory is still on
   * disk: the checkout's deletion failed, or the entry was stale and cleared
   * by a prune, which deletes no files.
   *
   * 日本語
   * Git の登録は外れたが、ディレクトリがディスクに残っている場合に含まれる。
   * チェックアウトの削除に失敗したか、古い登録項目を prune で取り除いた場合である。prune はファイルを削除しない。
   */
  directoryRemains?: true;
}

/** Response from `POST /workspaces/:workspace/git/checkout` (2xx body). （`POST /workspaces/:workspace/git/checkout` が成功したときの本文（2xx）。） */
export interface DaemonGitCheckoutResult {
  branch: string;
  detached: boolean;
  /**
   * SHA of the auto-stash entry kept by a successful `stash` checkout.
   * The entry holds the pre-switch changes; restore it manually with
   * `git stash apply` when wanted. A 409 failure whose entry survives
   * with a known SHA (a failed restore, or a parked-operation refusal
   * after the push) carries the same field in its ERROR body
   * (`{ error, message, stashSha }`), not in this interface.
   *
   * 日本語
   * `stash` 方式への切り替えが成功した際に残る自動 stash の SHA。
   * 切り替え前の変更を保持しており、必要なら `git stash apply` で手動復元できる。
   * 復元に失敗した場合など、409 でも SHA が判明していて stash が残るときは、
   * 成功時のこの型ではなくエラー本文（`{ error, message, stashSha }`）に同じフィールドが含まれる。
   * stash に積んだ後、別の Git 操作の保留を理由に切り替えを拒否した場合も同様である。
   */
  stashSha?: string;
}

/** Response from `POST /workspaces/:workspace/git/push`. （`POST /workspaces/:workspace/git/push` の応答。） */
export interface DaemonGitPushResult {
  success: boolean;
  output: string;
}

/** Response from `POST /workspaces/:workspace/git/pull`. （`POST /workspaces/:workspace/git/pull` の応答。） */
export interface DaemonGitPullResult {
  success: boolean;
  output: string;
  /**
   * Present and true when the pull succeeded but restoring the
   * auto-stashed changes failed; the stash entry is kept, and the
   * working tree may carry conflict markers.
   *
   * 日本語
   * pull は成功したが、自動 stash の復元に失敗した場合に `true` が含まれる。stash は保持され、作業ツリーに競合マーカーが残ることがある。
   */
  stashRestoreConflict?: boolean;
  /**
   * Present and true when the pull and restore succeeded but a stash
   * entry was kept on the stack; `output` carries the notice.
   *
   * 日本語
   * pull と復元は成功したが、stash がスタックに保持された場合に `true` が含まれる。その旨の案内は `output` に含まれる。
   */
  stashKept?: boolean;
  /**
   * SHA of the kept auto-stash entry when `stashRestoreConflict` or
   * `stashKept` is set.
   *
   * 日本語
   * `stashRestoreConflict` または `stashKept` が設定されているときに残した自動 stash の SHA。
   */
  stashSha?: string;
}

/** Response from `POST /workspaces/:workspace/git/commit`. （`POST /workspaces/:workspace/git/commit` の応答。） */
export interface DaemonGitCommitResult {
  sha: string;
  subject: string;
}

/** A single configured remote. `pushUrl` equals `fetchUrl` unless a
 *
 * 日本語
 * 設定済みのリモート 1 件。push 用の URL を別途設定していなければ `pushUrl` は `fetchUrl` と同じ（`git remote set-url --push`）。
 * push-URL override is configured (`git remote set-url --push`). */
export interface DaemonGitRemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  /** Configured fetch URLs beyond the first (multi-fetch remotes). （取得先が複数設定されているリモートの、2 件目以降の fetch URL。） */
  extraFetchUrls: number;
  /** Configured push URLs beyond the first (mirror-push remotes). （送信先が複数設定されているリモートの、2 件目以降の push URL。） */
  extraPushUrls: number;
  /** The remote feeds a partial clone (`remote.<name>.promisor`). （部分クローンに必要なオブジェクトを提供するリモートかどうか（`remote.<name>.promisor`）。） */
  promisor: boolean;
  /** `remote.<name>.partialclonefilter` value when configured. （設定されている場合の `remote.<name>.partialclonefilter` の値。） */
  partialCloneFilter?: string;
  /** A configured fetch refspec differs from git's add-time default. （設定されている fetch refspec がリモート追加時の Git の既定値と異なるかどうか。） */
  customRefspec: boolean;
  /** Other `remote.<name>.*` settings (proxy, mirror, tagopt, …) that
   *
   * 日本語
   * リモートを削除すると失われ、追加し直しても復元されない、ほかの `remote.<name>.*` 設定（proxy、mirror、tagopt など）。
   * removal destroys and re-adding cannot restore. */
  otherSettings: number;
}

/** Response from `GET /workspaces/:workspace/git/remotes`. （`GET /workspaces/:workspace/git/remotes` の応答。） */
export interface DaemonGitRemotesResult {
  v: 1;
  workspaceCwd: string;
  available: boolean;
  remotes: DaemonGitRemoteInfo[];
}

/** Response from the remote add/remove mutations: the fresh list. （リモートの追加・削除後に返す最新の一覧。） */
export interface DaemonGitRemoteMutationResult {
  v: 1;
  workspaceCwd: string;
  remotes: DaemonGitRemoteInfo[];
}

/** Review decision for an open pull request, lowercased from GitHub's enum. （オープンなプルリクエストのレビュー判断。GitHub の列挙値を小文字にしたもの。） */
export type DaemonGitHubPullRequestReviewDecision =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

/** Aggregated CI rollup state for an open pull request. （オープンなプルリクエストの CI の集計状態。） */
export type DaemonGitHubPullRequestChecks =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'none';

/** A single open pull request in the list. （一覧に含まれるオープンなプルリクエスト 1 件。） */
export interface DaemonGitHubPullRequest {
  number: number;
  title: string;
  url: string;
  /** Author login, or empty when the account was deleted. （作成者のログイン名。アカウントが削除済みの場合は空になる。） */
  author: string;
  headRefName: string;
  state: 'open' | 'draft';
  reviewDecision: DaemonGitHubPullRequestReviewDecision | null;
  checks: DaemonGitHubPullRequestChecks;
  /** Unix timestamp in seconds. （Unix タイムスタンプ（秒）。） */
  updatedAt: number;
}

/** Response from `GET /workspaces/:workspace/github/prs`. （`GET /workspaces/:workspace/github/prs` の応答。） */
export interface DaemonGitHubPullRequestList {
  v: 1;
  workspaceCwd: string;
  /** `false` when the workspace is not a git repository. （ワークスペースが Git リポジトリでない場合は `false`。） */
  available: boolean;
  pullRequests: DaemonGitHubPullRequest[];
}

/** One changed file within a pull request's file list. （プルリクエストのファイル一覧に含まれる変更ファイル 1 件。） */
export interface DaemonGitHubPullRequestFile {
  path: string;
  additions: number;
  deletions: number;
}

/** Response from `GET /workspaces/:workspace/github/prs/:number/files`. （`GET /workspaces/:workspace/github/prs/:number/files` の応答。） */
export interface DaemonGitHubPullRequestFiles {
  v: 1;
  workspaceCwd: string;
  /** `false` when the workspace is not a git repository. （ワークスペースが Git リポジトリでない場合は `false`。） */
  available: boolean;
  files: DaemonGitHubPullRequestFile[];
  /** Rows dropped because the per-file list is capped. （ファイル一覧の上限を超えて省略した行数。） */
  hiddenCount: number;
  /** PR-wide totals (cover hidden rows too). （プルリクエスト全体の合計。上限を超えて省略した行も含む。） */
  additions: number;
  deletions: number;
  /** The PR head commit (`headRefOid`), for scoping commit fallback. （コミットから代替取得する際、対象範囲を特定するプルリクエストの先頭コミット（`headRefOid`）。） */
  headSha: string;
}

/** Response from `POST /workspaces/:workspace/github/prs/create`. （`POST /workspaces/:workspace/github/prs/create` の応答。） */
export interface DaemonGitHubPullRequestCreateResult {
  url: string;
  number: number | null;
}

/**
 * Web Shell product branding returned from `GET /brand`, resolved from the
 * operator settings scopes only (system defaults, user, system). Every field is
 * optional and an empty object is a valid response meaning "use the client's
 * built-in brand".
 *
 * 日本語
 * `GET /brand` が返す Web Shell の製品名とロゴの設定。
 * 運用者が管理する設定範囲（システム既定値、ユーザー、システム）だけを参照する。
 * 各項目は省略可能で、空オブジェクトはクライアントの組み込み設定を使うことを示す。
 */
export interface DaemonBrand {
  /** Product name. Absent means the client's built-in name. （製品名。省略時はクライアントの組み込みの名前を使う。） */
  name?: string;
  /**
   * Logo as a `data:image/svg+xml` URI, ready for an `img` src or a favicon
   * href. Absent means the client's built-in logo. Clients must render this as
   * an image, never as injected markup.
   *
   * 日本語
   * ロゴを `data:image/svg+xml` URI で返す。`img` の src やファビコンの href に指定できる。
   * 省略時はクライアント内蔵のロゴを使う。クライアントは URI を画像として読み込み、マークアップとして埋め込まない。
   */
  logoDataUri?: string;
}

/** Capabilities envelope returned from `GET /capabilities`. （`GET /capabilities` が返す機能情報。） */
export interface DaemonCapabilities {
  v: 1;
  /**
   * Serve protocol versions supported by the daemon. Optional because this is
   * additive to v=1; older v=1 daemons omit it.
   *
   * 日本語
   * デーモンが対応する Serve プロトコルのバージョン。v=1 への追加項目であり、旧版の v=1 デーモンは省略する。
   */
  protocolVersions?: DaemonProtocolVersions;
  /**
   * Qwen Code CLI/SDK version served by this daemon. Optional because this is
   * additive to v=1; older v=1 daemons omit it.
   *
   * 日本語
   * このデーモンが提供する Qwen Code CLI / SDK のバージョン。v=1 への追加項目であり、旧版の v=1 デーモンは省略する。
   */
  qwenCodeVersion?: string;
  /**
   * Process-wide live-state polling interval in milliseconds. Older daemons
   * omit it; polling consumers should default to 5000 ms.
   *
   * 日本語
   * デーモン全体の状態を取得するポーリング間隔（ミリ秒）。旧版のデーモンは省略するため、その場合のクライアントの既定値は 5000 ms。
   */
  sessionLiveStatePollIntervalMs?: number;
  mode: DaemonMode;
  /**
   * Feature tags the client should gate UI off (e.g. `permission_vote`,
   * `session_events`). Never gate UI off `mode`.
   *
   * 日本語
   * クライアントが UI の機能を有効にする判断に使うタグ（`permission_vote`、`session_events` など）。`mode` はこの判定に使わない。
   */
  features: string[];
  /**
   * Numeric daemon limits. `null` means the daemon advertises the limit as
   * disabled; absence means an older daemon did not advertise it.
   *
   * 日本語
   * デーモンが設ける数値上限。`null` は上限が無効であることを明示し、項目の省略は旧版デーモンがこの上限を通知しないことを示す。
   */
  limits?: DaemonCapabilitiesLimits;
  modelServices: string[];
  /**
   * Transport protocols the daemon advertises. Clients use this to
   * negotiate the preferred transport (e.g. `['rest-sse', 'acp-ws',
   * 'acp-http']`). Optional because older v=1 daemons predate
   * transport negotiation — absence implies `['rest-sse']` only.
   *
   * 日本語
   * デーモンが提供するトランスポートの一覧。クライアントは `['rest-sse', 'acp-ws', 'acp-http']` などから優先方式を選ぶ。
   * 旧版の v=1 デーモンは方式のネゴシエーションに対応していないため省略する。その場合は `['rest-sse']` だけを利用できる。
   */
  transports?: readonly string[];
  /**
   * Absolute canonical workspace path this daemon is bound to
   * as its primary workspace. Clients use this to (a) detect mismatch
   * before posting `/session` on old single-workspace daemons, and (b)
   * omit `cwd` on `POST /session` — the route falls back to this path
   * when the body has no `cwd` field. Newer daemons that advertise
   * `multi_workspace_sessions` keep this field as the primary workspace
   * compatibility value and expose every accepted runtime in
   * `workspaces[]`.
   *
   * Optional at the type level because the field is an additive
   * extension to v=1 envelopes. Daemons
   * predating this feature still announce `v: 1` but omit this field; the
   * protocol's "bump v only on incompatible frame changes" stance
   * (see `qwen-serve-protocol.md`) makes additive optionality the
   * correct shape. All newer daemons populate it.
   *
   * **SDK consumers**: if you need the value as a non-undefined
   * `string` (e.g. to call `.startsWith()` or pass into a function
   * typed `string`), use the `requireWorkspaceCwd` helper from this
   * module — it throws `DaemonCapabilityMissingError` with an
   * actionable "this daemon predates workspaceCwd support" message instead of
   * letting the call site hit a cryptic
   * "Cannot read properties of undefined".
   *
   * 日本語
   * デーモンの主ワークスペースの正規化済み絶対パス。
   * 旧版の単一ワークスペース用デーモンでは、クライアントは `/session` に送信する前に指定先との不一致を検出できる。
   * `POST /session` の本文に `cwd` がない場合は、デーモンがこのパスを使う。
   * `multi_workspace_sessions` に対応するデーモンも、互換性のためこの値には主ワークスペースを設定する。
   * 選択可能なランタイムはすべて `workspaces[]` に列挙する。
   * この項目は v=1 に後から加わった。旧版デーモンも `v: 1` を通知するが、この項目は返さない。
   * 通信フレームの非互換な変更でだけ `v` を上げるため、省略可能として型を定義する。
   * 詳細は `qwen-serve-protocol.md` を参照。対応済みのデーモンは必ず設定する。
   * **SDK の利用側**で `.startsWith()` を呼ぶなど、値を `undefined` ではない `string` として扱うには、このモジュールの
   * `requireWorkspaceCwd` を使う。未対応の場合は `DaemonCapabilityMissingError` によって不足している機能を案内する。
   * 呼び出し先で `"Cannot read properties of undefined"` が発生するより先に原因が分かる。
   */
  workspaceCwd?: string;
  /**
   * Registered workspace runtimes. Newer daemons include the primary runtime
   * even in single-workspace mode so workspace-qualified features can address
   * it by ID; `workspaceCwd` remains the primary cwd for old clients.
   *
   * 日本語
   * 登録済みのワークスペースランタイム。新しいデーモンでは単一ワークスペースモードでも、ID
   * で主ランタイムを指定できるよう一覧に含める。旧版クライアント向けの `workspaceCwd` も主ワークスペースの cwd を返す。
   */
  workspaces?: DaemonWorkspaceCapability[];
}

/**
 * Thrown by `requireWorkspaceCwd` (and any future
 * `requireCapability` helpers) when the daemon's
 * `/capabilities` envelope is missing a field the caller needs.
 * Carries the field name so handlers can branch on it.
 *
 * 日本語
 * デーモンの `/capabilities` 応答に呼び出し元が必要とする項目がない場合に、`requireWorkspaceCwd` などが送出する。
 * 将来の `requireCapability` ヘルパーも同じ例外を使える。ハンドラーは例外が持つフィールド名で処理を分岐できる。
 */
export class DaemonCapabilityMissingError extends Error {
  readonly capability: string;
  constructor(capability: string, hint: string) {
    super(
      `DaemonCapabilities.${capability} is missing — ${hint}. The daemon ` +
        `you are connected to likely predates the feature that added ` +
        `this field; upgrade the daemon or fall back to a different ` +
        `code path that doesn't require it.`,
    );
    this.name = 'DaemonCapabilityMissingError';
    this.capability = capability;
  }
}

/**
 * Assert that `caps.workspaceCwd` is populated (i.e. the daemon was
 * built with workspaceCwd support) and return it as a non-undefined `string`. Throws
 * `DaemonCapabilityMissingError` otherwise so the call site gets an
 * actionable error rather than a downstream
 * `Cannot read properties of undefined`.
 *
 * Use this when you need the value as a guaranteed `string` —
 * e.g. to render in UI, log, compare with `.startsWith()`, or pass
 * into a function typed `string`. If your code is fine with the
 * value being absent (e.g. you fall back to `POST /session` without
 * `workspaceCwd` and let the daemon choose), just read
 * `caps.workspaceCwd` directly.
 *
 * 日本語
 * `caps.workspaceCwd` が設定されていることを確認し、`undefined` ではない `string` として返す。
 * デーモンが workspaceCwd に対応していなければ `DaemonCapabilityMissingError` を送出する。
 * 呼び出し先で `Cannot read properties of undefined` になる前に原因を示す。
 * UI への表示、ログの出力、`.startsWith()` での比較、引数型が `string` の関数への受け渡しなど、
 * 文字列が必要なときに使う。値の省略に対応できる場合（たとえば `workspaceCwd` がない場合に `POST /session`
 * の指定を省き、デーモンの既定の選択に任せる場合）は `caps.workspaceCwd` を直接参照できる。
 */
export function requireWorkspaceCwd(caps: DaemonCapabilities): string {
  if (typeof caps.workspaceCwd !== 'string' || caps.workspaceCwd.length === 0) {
    throw new DaemonCapabilityMissingError(
      'workspaceCwd',
      caps.workspaceCwd === ''
        ? 'daemon returned an empty workspaceCwd (newer daemon with a bug)'
        : 'daemon predates workspaceCwd support; upgrade it',
    );
  }
  return caps.workspaceCwd;
}

/** Process-global update state from `GET /daemon/update`. （`GET /daemon/update` が返す、プロセス全体の更新状態。） */
export interface DaemonUpdateStatus {
  state:
    | 'available'
    | 'up-to-date'
    | 'installing'
    | 'ready'
    | 'restarting'
    | 'unavailable'
    | 'error';
  currentVersion?: string;
  latestVersion?: string;
  canInstall: boolean;
  instructions?: string[];
  message?: string;
}

/** Detail level accepted by `GET /daemon/status?detail=`. （`GET /daemon/status?detail=` で指定できる詳細レベル。） */
export type DaemonStatusReportDetail = 'summary' | 'full';

/** Overall health rollup of a daemon status report. （デーモンの状態レポート全体の健全性を集計した値。） */
export type DaemonStatusReportLevel = 'ok' | 'warning' | 'error';

export type DaemonLogMode = 'stable' | 'fallback' | 'stderr-only';
export type DaemonLogHealth = 'ok' | 'degraded';
export type DaemonLogIssue =
  | 'init_failed'
  | 'rotation_failed'
  | 'retention_failed'
  | 'queue_overflow'
  | 'write_failed'
  | 'lease_compromised';

/** One triage finding surfaced by the daemon status rollup. （デーモンの状態を集計した際に、切り分けが必要と判定された項目 1 件。） */
export interface DaemonStatusReportIssue {
  code: string;
  severity: 'warning' | 'error';
  message: string;
  /** Status section the issue was derived from (e.g. `workspace.mcp`). （問題の検出元となった状態レポートのセクション（`workspace.mcp` など）。） */
  section?: string;
}

/**
 * One independently-degraded workspace diagnostics section in a
 * `detail=full` status report (`full.workspace.<name>`). `data` is the raw
 * section payload (shape varies per section) — render `summary` instead.
 *
 * 日本語
 * `detail=full` の状態レポートに含まれる、個別に機能が低下したワークスペース診断セクション（`full.workspace.<name>`）。
 * `data` はセクションごとに形式が異なる生データで、表示には `summary` を使う。
 */
export interface DaemonStatusReportSection {
  status: DaemonStatusReportLevel | 'unavailable';
  durationMs: number;
  summary?: Record<string, string | number | boolean | null>;
  data?: unknown;
  error?: { kind: 'timeout' | 'error'; message: string };
}

/** Per-session diagnostics row in a `detail=full` status report. （`detail=full` の状態レポートに含まれる、セッション 1 件分の診断情報。） */
export interface DaemonStatusReportSession {
  sessionId: string;
  workspaceCwd: string;
  createdAt: string;
  displayName?: string;
  clientCount: number;
  subscriberCount: number;
  attachCount: number;
  pendingPromptCount: number;
  pendingPermissionCount: number;
  hasActivePrompt: boolean;
  lastEventId: number;
  eventRingCount?: number;
  eventRingBytes?: number;
  eventRingEarliestEventId?: number;
  eventRingEvictedEvents?: number;
  eventRingEvictedBytes?: number;
  availableCommandsSnapshotBytes?: number;
  lastSeenAt?: number;
  currentModelId?: string;
  currentApprovalMode?: string;
  /** Selected execution policy while the session is in Plan. （セッションがプランモードにある間に選択した実行ポリシー。） */
  planExecutionMode?: string;
  /**
   * Effective live-journal caps right now — the baseline, or higher when
   * adaptive growth raised them mid-turn. Absent on older daemons.
   *
   * 日本語
   * 現時点で適用されるライブジャーナルの上限。通常は基本値で、ターンの途中で自動拡張した場合は引き上げ後の値。旧版のデーモンは省略する。
   */
  maxJournalEvents?: number;
  maxJournalBytes?: number;
}

/**
 * One time-bucketed sample in the Daemon Status metrics series. **Manual mirror
 * of `packages/cli/src/serve/daemon-metrics-ring.ts` → `DaemonMetricsBucket`;
 * keep the two field lists in sync.** Each bucket covers a fixed window: the
 * request/token counters, the `*P50Ms`/`*P95Ms` percentiles, the
 * `llmApiErrors`/`llmApiRetries` counters, and `promptsCompleted` aggregate
 * what happened *during* the window, while
 * `activeSessions`/`activePrompts`/`queuedPrompts`/`rssBytes`/`heapUsedBytes`/
 * `eventLoopLagP99Ms` are gauges read at seal time `t`.
 *
 * 日本語
 * デーモンの状態メトリクスを時間枠ごとに集計したサンプル 1 件。
 * **`packages/cli/src/serve/daemon-metrics-ring.ts` の `DaemonMetricsBucket` を手作業で反映しており、
 * 双方のフィールドを同期する。** 各サンプルは一定の期間を対象にし、リクエスト数とトークン数、`*P50Ms` と `*P95Ms`
 * のパーセンタイル、`llmApiErrors` と `llmApiRetries` の件数、`promptsCompleted` を期間内の実績から集計する。
 * `activeSessions`、`activePrompts`、`queuedPrompts`、`rssBytes`、`heapUsedBytes`、`eventLoopLagP99Ms`
 * は集計を締める時刻 `t` に観測する。
 */
export interface DaemonMetricsSeriesBucket {
  /** Epoch ms at which this bucket was sealed (window end). （集計を締めた時刻。期間の終了時点を Unix エポックからのミリ秒で表す。） */
  t: number;
  /** Active sessions at seal time. （集計を締めた時点のアクティブなセッション数。） */
  activeSessions: number;
  /** In-flight prompts at seal time (tasks running concurrently). （集計を締めた時点で実行中のプロンプト数。同時に動作しているタスクの件数を表す。） */
  activePrompts: number;
  /** Prompts queued (accepted, not yet dispatched) across sessions at seal time. （集計を締めた時点で、すべてのセッションを通じてキューで待機しているプロンプト数。受付済みで実行は未開始。） */
  queuedPrompts: number;
  /** HTTP requests completed in the window. （期間内に応答を終えた HTTP リクエスト数。） */
  requests: number;
  /** Subset of `requests` returning 4xx/5xx. （`requests` のうち、HTTP 4xx または 5xx を返した件数。） */
  errors: number;
  /** Median HTTP request duration over the window (ms); 0 when idle. （期間内の HTTP リクエストの所要時間の中央値（ミリ秒）。リクエストがなければ 0。） */
  latencyP50Ms: number;
  /** p95 HTTP request duration over the window (ms); 0 when idle. （期間内の HTTP リクエストの所要時間の 95 パーセンタイル（ミリ秒）。リクエストがなければ 0。） */
  latencyP95Ms: number;
  /** Prompts that finished in the window (task throughput). （期間内に処理を終えたプロンプト数。タスクの処理量を表す。） */
  promptsCompleted: number;
  /** p95 prompt queue-wait over the window (ms); backpressure signal. （期間内のプロンプトがキューで待った時間の 95 パーセンタイル（ミリ秒）。処理の混雑度を示す。） */
  promptQueueWaitP95Ms: number;
  /** p95 end-to-end prompt duration over the window (ms). （期間内のプロンプトの受付から終了までの所要時間の 95 パーセンタイル（ミリ秒）。） */
  promptDurationP95Ms: number;
  /** Median per-round LLM API round-trip over the window (ms); daemon→model,
   *
   * 日本語
   * 期間内にデーモンがモデルと通信した、LLM API 往復時間の中央値（ミリ秒）。呼び出し 1 回ごとに測る。
   * `latency*` はクライアントとデーモン間の指標である。該当する実績がなければ 0。
   *  not the client→daemon `latency*`. 0 when none. */
  llmApiP50Ms: number;
  /** p95 per-round LLM API round-trip over the window (ms); 0 when none. （期間内の LLM API 呼び出し 1 回あたりの往復時間の 95 パーセンタイル（ミリ秒）。呼び出しがなければ 0。） */
  llmApiP95Ms: number;
  /** Model API errors in the window (one per failed model API attempt);
   *
   * 日本語
   * 期間内にモデル API の呼び出しが失敗した回数。プロバイダー側の失敗を試行ごとに数える。
   * `errors` はクライアントとデーモン間の HTTP エラーを数える。
   *  provider-side failures, distinct from the client→daemon HTTP `errors`. */
  llmApiErrors: number;
  /** Automatic backoff retries in the window (one per retried attempt). （期間内に待機を挟んで自動で再試行した回数。再試行ごとに 1 件と数える。） */
  llmApiRetries: number;
  /** Process CPU utilization over the window, percent of total capacity across
   *
   * 日本語
   * 期間内のプロセスの CPU 使用率。全コアの総容量に対する割合を 0～100 に収める。
   *  all cores, clamped to [0,100]. */
  cpuPercent: number;
  /** Resident set size at seal time (bytes). （集計の締め時点でプロセスが物理メモリに保持している領域のサイズ（RSS、バイト）。） */
  rssBytes: number;
  /** V8 heap used at seal time (bytes). （集計の締め時点で使用している V8 ヒープのサイズ（バイト）。） */
  heapUsedBytes: number;
  /** Event-loop lag p99 over the window (ms); CPU-saturation signal. （期間内のイベントループ遅延の 99 パーセンタイル（ミリ秒）。CPU の飽和を示す指標。） */
  eventLoopLagP99Ms: number;
  /** Bytes received from the ACP child over the stdio pipe in the window. （期間内に標準入出力のパイプ経由で ACP 子プロセスから受け取ったバイト数。） */
  pipeInBytes: number;
  /** Bytes sent to the ACP child over the stdio pipe in the window. （期間内に標準入出力のパイプ経由で ACP 子プロセスへ送ったバイト数。） */
  pipeOutBytes: number;
  /** Active REST/SSE streams at seal time. （集計を締めた時点のアクティブな REST/SSE ストリームの数。） */
  sseConnections: number;
  /** Active ACP WebSocket streams at seal time. （集計を締めた時点のアクティブな ACP WebSocket ストリームの数。） */
  wsConnections: number;
  /** Active ACP connections at seal time. （集計を締めた時点のアクティブな ACP 接続数。） */
  acpConnections: number;
  /** Rate-limited (429) rejections in the window. （期間内にレート制限で拒否した件数（HTTP 429）。） */
  rateLimitRejected: number;
  /** Input (prompt) tokens burned in the window. （期間内に消費した入力（プロンプト）トークン数。） */
  tokensIn: number;
  /** Output (completion) tokens burned in the window. （期間内に消費した出力（生成結果）トークン数。） */
  tokensOut: number;
  /** ACP child process CPU % at seal time (self-reported over ACP; percent of
   *  total capacity across all cores, clamped [0,100]) — where the real LLM/tool
   *
   * 日本語
   * 集計を締めた時点で、LLM やツールが動く ACP 子プロセスの CPU 使用率。
   * ACP を通じた自己申告値で、全コアの総容量に対する割合を 0～100 に収める。子プロセスがなければ 0。
   *  work runs. 0 when no child. */
  childCpuPercent: number;
  /** ACP child process RSS at seal time (bytes; self-reported). 0 when none. （集計を締めた時点で ACP 子プロセスが物理メモリに保持している領域のサイズ（RSS、バイト）。子プロセスによる報告値で、子プロセスがなければ 0。） */
  childRssBytes: number;
}

/**
 * Status report envelope returned from `GET /daemon/status`. Fields the
 * daemon may add over time arrive as additive optional members, mirroring
 * the `DaemonCapabilities` convention.
 *
 * 日本語
 * `GET /daemon/status` が返す状態レポート。将来追加される項目は `DaemonCapabilities` と同様に省略可能なフィールドとして届く。
 */
export interface DaemonStatusReport {
  v: 1;
  detail: DaemonStatusReportDetail;
  generatedAt: string;
  status: DaemonStatusReportLevel;
  issues: DaemonStatusReportIssue[];
  daemon: {
    pid: number;
    uptimeMs: number;
    mode: DaemonMode;
    workspaceCwd: string;
    /** Startup timing/preheat snapshot; `preheat.status` is widened to string. （起動時間と事前準備のスナップショット。`preheat.status` の型は個別の値に限定せず string とする。） */
    startup?: {
      processStartedAt: string;
      listenerReadyAt?: string;
      processToListenMs?: number;
      runQwenServeToListenMs?: number;
      preheat: { status: string; durationMs?: number; error?: string };
    };
    qwenCodeVersion?: string;
    daemonId?: string;
    runId?: string;
    logMode?: DaemonLogMode;
    logHealth?: DaemonLogHealth;
    /** Present only in `detail=full` responses. （`detail=full` の応答だけに含まれる。） */
    logPath?: string;
    /** Present only in `detail=full` responses. （`detail=full` の応答だけに含まれる。） */
    logIssues?: readonly DaemonLogIssue[];
    /** Present only in `detail=full` responses. （`detail=full` の応答だけに含まれる。） */
    logDroppedRecords?: number;
    /** Present only in `detail=full` responses. （`detail=full` の応答だけに含まれる。） */
    logDroppedBytes?: number;
  };
  security: {
    tokenConfigured: boolean;
    requireAuth: boolean;
    loopbackBind: boolean;
    allowOriginConfigured: boolean;
    allowOriginMode: string;
    sessionShellCommandEnabled: boolean;
  };
  limits: {
    maxRegisteredWorkspaces?: number;
    maxChannelControlWorkspaces?: number;
    maxSessions: number | null;
    maxTotalSessions: number | null;
    maxPendingPromptsPerSession: number | null;
    listenerMaxConnections: number | null;
    /**
     * Effective admission cap for concurrent long-lived streams across every
     * surface; the live occupancy is `runtime.transport.streamOccupancy.total`
     * (`restSseActive` remains the REST event surface alone). `null` =
     * unlimited. Additive — older daemons omit this field.
     *
     * 日本語
     * すべての接続先を通じて同時に受け付けられる長時間ストリームの実効上限。
     * 現在の使用数は `runtime.transport.streamOccupancy.total` を参照する。
     * `restSseActive` は引き続き REST イベントのストリームだけを数える。`null` は無制限。
     * 旧版のデーモンはこの項目を省略する。
     */
    maxSseConnections?: number | null;
    /**
     * Per-listener admission clamps paired with `maxSseConnections`
     * (issue #17554): `primary`, `local-control`, `remote-access`. Each
     * pairing listener keeps its own short-request headroom. `null` =
     * unlimited. Additive — older daemons omit this field.
     *
     * 日本語
     * `maxSseConnections` と組み合わせて使うリスナー別の受け付け上限（issue #17554）。
     * 対象は `primary`、`local-control`、`remote-access`。ペアリング先の各リスナーは短時間リクエスト用の枠を確保する。
     * `null` は無制限。旧版のデーモンは省略する。
     */
    maxSseConnectionsPerListener?: Record<string, number | null>;
    eventRingSize: number;
    eventRingMaxBytes?: number;
    promptDeadlineMs: number | null;
    writerIdleTimeoutMs: number | null;
    channelIdleTimeoutMs: number;
    sessionIdleTimeoutMs: number;
    /**
     * Grace period after a prompt settles before an otherwise-idle session may
     * be auto-closed, in ms. `0` means the feature is disabled and the session
     * closes immediately. Additive — older daemons omit this field.
     *
     * 日本語
     * プロンプトの処理が終わった後、ほかに処理のないセッションが自動で閉じるまでの猶予（ミリ秒）。
     * `0` を指定すると猶予は無効になり、セッションはすぐに閉じる。旧版のデーモンは省略する。
     */
    sessionPromptSettledCloseGraceMs?: number;
    acpConnectionCap: number | null;
    acpPreAttachMaxFramesPerStream?: number | null;
    acpPreAttachMaxFramesPerConnection?: number | null;
    acpPreAttachMaxFramesGlobal?: number | null;
    acpPreAttachMaxPayloadBytesPerConnection?: number | null;
    acpPreAttachMaxPayloadBytesGlobal?: number | null;
    compactedReplayMaxBytes: number;
    maxJournalEvents: number;
    maxJournalBytes: number;
    /**
     * The daemon's resolved memory model and admission policy.
     * Additive — older daemons omit it, and it is `null` on paths that resolve
     * none.
     *
     * 日本語
     * デーモンが適用するメモリモデルと受け付けポリシー。旧版のデーモンはこの項目を省略し、対象となるポリシーがない経路では `null` になる。
     */
    memory?: {
      /**
       * True only when managed child-count admission and the fixed old-space
       * ceiling are both applied. Does not bound total process RSS.
       *
       * 日本語
       * 管理対象の子プロセス数と固定の old-space 上限を両方適用する場合だけ true。プロセスの総 RSS に対する上限ではない。
       */
      enforced: boolean;
      /**
       * Adaptive live-journal growth derived from the budget: session journal caps really do grow
       * within this daemon-wide pool mid-turn. `null` when growth is
       * disabled; absent on daemons predating it.
       *
       * 日本語
       * メモリの予算から算出したライブジャーナルの自動拡張。
       * セッションのジャーナル上限はターンの途中でもデーモン全体の枠内で引き上げられる。自動拡張を無効にした場合は `null`。
       * 旧版のデーモンはこの項目を省略する。
       */
      journalGrowth?: {
        poolBytes: number;
        hardCapBytes: number;
        baselineMaxEvents: number;
        baselineMaxBytes: number;
      } | null;
      /**
       * The fixed per-child heap partition, applied only under `enforce`.
       * `null` when no policy was built; absent on daemons predating it.
       *
       * 日本語
       * 子プロセスごとに固定で割り当てるヒープ容量。`enforce` の場合だけ適用する。ポリシーを構成しなかった場合は `null`。
       * 旧版のデーモンは項目を省略する。
       */
      childHeap?: {
        mode: 'off' | 'observe' | 'admit' | 'enforce';
        admissionEnforced?: boolean;
        /**
         * `null` under `off`, which models nothing — distinct from `0`,
         * a computed answer meaning the pool hosts no child.
         *
         * 日本語
         * `off` では算定しないため `null`。`0` は算定の結果、プールに子プロセスを収容できないことを示す。
         */
        maxConcurrentChildren: number | null;
        /**
         * Never 0 and never below `modeled.minChildHeapMb`; `null` instead,
         * under `off` and wherever no partition fits within that floor.
         *
         * 日本語
         * 0 または `modeled.minChildHeapMb` 未満の値は返さない。`off` の場合や、下限を満たす割り当てができない場合は `null`。
         */
        perChildCeilingMb: number | null;
        /**
         * Admission pressure only. 0 does not mean the partition is safe to
         * apply. Under `observe` and `admit`, children retain legacy heap
         * arguments. A channel swap at full occupancy also books one, and on
         * a host too small to model a partition this equals the total ACP
         * spawn count.
         *
         * 日本語
         * 受け付け余力を表す指標。0 でも、その容量を安全に割り当てられるとは限らない。
         * `observe` と `admit` では、子プロセスのヒープに従来の引数を使う。
         * 稼働数が上限に達した状態でのチャネル入れ替えでも 1 件分を確保する。
         * ホストが小さく容量を算定できない場合は、ACP プロセスの総起動数と一致する。
         */
        refusals: number;
      } | null;
      configuredBudgetMb: number;
      effectiveBudgetMb: number;
      budgetSource: 'flag' | 'derived';
      availableMemoryMb: number;
      availableMemorySource: 'constrained' | 'host';
      insufficientMemory: boolean;
      /** Memory model used for child-count admission, not reserved memory. （子プロセスを何件まで受け入れられるか判断するためのメモリモデル。実際にメモリを予約する値には使わない。） */
      modeled: {
        rootReserveMb: number;
        childPoolMb: number;
        minChildHeapMb: number;
        maxChildHeapMb: number;
        legacyChildCeilingMb: number;
      };
    } | null;
  };
  capabilities: {
    protocolVersions: DaemonProtocolVersions;
    features: string[];
  };
  /** Present only when one daemon hosts multiple workspace runtimes. （一つのデーモンが複数のワークスペースランタイムを実行している場合だけ含まれる。） */
  workspaces?: DaemonWorkspaceCapability[];
  runtime: {
    /** Present while the daemon runtime is still starting up. （デーモンのランタイムが起動中の場合に含まれる。） */
    loading?: boolean;
    /** Present when the daemon runtime failed to start. （デーモンのランタイムが起動に失敗した場合に含まれる。） */
    error?: string;
    sessions: { active: number };
    permissions: { pending: number; policy: string };
    /**
     * Load-based fresh-session admission state. Additive — older daemons
     * omit this field, and `enabled: false` marks the operator opt-out or
     * an injected bridge. While `overloaded`, new child spawns are refused
     * with 503 `system_overloaded`; live sessions and the control plane stay
     * open. `reason` is widened to string per the SDK convention.
     *
     * 日本語
     * システムの負荷に応じて新規セッションを受け付けるかどうかを示す。旧版のデーモンはこの項目を省略する。
     * 運用者が無効にした場合、またはブリッジが注入される構成では `enabled: false` を返す。
     * `overloaded` の間は新しい子プロセスの起動を HTTP 503 の `system_overloaded` で拒否する。
     * 既存のセッションと制御機能は引き続き使える。SDK の方針に従い `reason` の型は string とする。
     */
    loadAdmission?: {
      enabled: boolean;
      overloaded: boolean;
      reason: string | null;
      loadRatio: number;
      eventLoopLagP99Ms: number;
      sampledAtMs: number;
    };
    channel: { live: boolean };
    // Mirrors the daemon's ChannelWorkerSnapshot. `state` and `signal` are
    // widened to string to avoid coupling the wire type to the daemon's unions.
    //
    // 日本語
    // デーモンの ChannelWorkerSnapshot に対応する。
    // デーモン側の共用体に依存しないよう、`state` と `signal` は string に広げる。
    channelWorker: DaemonChannelWorkerSnapshot;
    /** Present only when a multi-workspace daemon has channel workers. （複数のワークスペースを扱うデーモンにチャネルワーカーがある場合だけ含まれる。） */
    channelWorkers?: DaemonChannelWorkerGroupSnapshot[];
    transport: {
      restSseActive: number;
      /**
       * Listener-slot occupancy across every long-lived stream surface
       * (issue #17554), by surface (`restEvents`, `agentEvents`,
       * `generation`, `artifactLibrary`, `hostedEvents`, `acpSse`, `acpWs`)
       * and by listener (`primary`, `local-control`, `remote-access`).
       * Includes ACP WebSocket connections: the gauge measures slots, not
       * frames. Keys are widened to string per the SDK convention.
       * Additive — older daemons omit this field.
       *
       * 日本語
       * 長時間ストリームが使用している接続枠（issue #17554）。
       * 接続の種類（`restEvents`、`agentEvents`、`generation`、`artifactLibrary`、`hostedEvents`、`acpSse`、`acpWs`）
       * およびリスナー（`primary`、`local-control`、`remote-access`）別に集計する。
       * ACP WebSocket の接続も含み、測るのはフレーム数ではなく使用中の枠数である。SDK の方針に従いキーの型は string とする。
       * 旧版のデーモンはこの項目を省略する。
       */
      streamOccupancy?: {
        total: number;
        bySurface: Record<string, number>;
        byListener: Record<string, number>;
      };
      acp: {
        enabled: boolean;
        connections: number;
        connectionStreams: number;
        sessionStreams: number;
        sseStreams: number;
        wsStreams: number;
        pendingClientRequests: number;
        preAttach?: {
          bufferedConnectionFrames: number;
          bufferedSessionFrames: number;
          pendingDeliveryFrames: number;
          usedFrames: number;
          usedBytes: number;
          highWaterFrames: number;
          highWaterBytes: number;
          guardFailures: number;
        };
      };
    };
    rateLimit: {
      enabled: boolean;
      rejectedSinceStart: Record<string, number>;
    };
    /**
     * Live counts against the resolved memory budget, with advisory per-child
     * shares. Additive and observation-only; absent when no budget resolved.
     * Each share is capped at the legacy child ceiling, and floored at the
     * minimum child heap only when the ceiling allows — on a small host the
     * ceiling sits below the floor, so share x count can exceed the child
     * pool. Read a share as advisory, not a partition of the pool.
     *
     * 日本語
     * 確定したメモリ予算に対する現在の子プロセス数と、子プロセス 1 件あたりの参考値。
     * 観測用の追加項目で、予算が決まらなかった場合は省略する。
     * 参考値は従来の子プロセスの上限以内とし、その上限が子プロセスの最低ヒープ容量以上の場合に限り、最低容量を下限とする。
     * 小規模ホストでは上限が下限より小さく、参考値と件数を掛けると子プロセス全体の枠を超え得る。
     * 実際に分割・割り当てた容量を示すものではない。
     */
    memory?: {
      /**
       * Registration count: non-removed workspace entries, including draining,
       * transitioning, or blocked ones. Not a live-child count.
       *
       * 日本語
       * 削除済みを除くワークスペースの登録数。終了待ち、状態遷移中、ブロック中も含む。稼働中の子プロセス数とは別の指標である。
       */
      registeredWorkspaces: number;
      /**
       * Daemon-managed ACP children with a live (non-dying) channel, including
       * transitioning or blocked entries. Excludes a workspace whose kill has
       * started even if the child has not exited. Not a process-tree count.
       *
       * 日本語
       * 終了処理を開始していない有効なチャネルを持つ、デーモン管理下の ACP 子プロセス数。状態遷移中やブロック中の項目も含む。
       * 終了処理が始まったワークスペースは、子プロセスがまだ終了していなくても除外する。プロセスツリー全体は数えない。
       */
      activeAcpChildren: number;
      committedAcpChildren?: number | null;
      /**
       * Which children the daemon's RSS sampling covers, and only while an
       * SSE/WS watcher is active; with no client observing, nothing is
       * sampled. After the last watcher detaches, each reading persists until
       * it ages out (~30s).
       *
       * A union, unlike the daemon's own type: `primary_only` is what daemons
       * before the aggregate send, and this mirror describes every version.
       *
       * 日本語
       * デーモンが RSS をサンプリングする子プロセスの範囲。
       * SSE または WebSocket の監視クライアントが一つでも接続している間に限って測定する。
       * 最後の監視接続が切れた後も、各測定値は有効期限（約 30 秒）まで残る。
       * デーモン内の型と異なり、この型は全バージョンを扱う共用体である。集計の導入前のデーモンは `primary_only` を返す。
       */
      childRssCoverage: 'primary_only' | 'active_children';
      /**
       * Aggregate RSS across the children `childRssCoverage` names. Both an
       * over-count (summed per-process RSS double-counts shared pages) and a
       * floor (each child reports only its own process, so its MCP descendants
       * and all channel workers are missing). Not the daemon tree's memory.
       *
       * Optional because it is additive within an existing block: a daemon
       * that shipped `runtime.memory` before it exists sends the block without
       * it, and a daemon reporting `primary_only` never sends it at all.
       *
       * 日本語
       * `childRssCoverage` が示す子プロセスの RSS の合計。プロセスごとに足すため共有ページは重複する。
       * 一方、各子プロセスは自分の RSS だけを報告するため、配下の MCP プロセスやチャネルワーカーの分は含まない。
       * デーモンのプロセスツリー全体を計測してはいない。
       * 既存のオブジェクトに追加した省略可能な項目である。`runtime.memory` だけに対応した旧版はこの項目を省く。
       * `primary_only` を報告するデーモンも送らない。
       */
      children?: {
        /** A floor rather than a total whenever `sampled < activeAcpChildren`. （`sampled < activeAcpChildren` の場合は、一部の測定に基づく下限値。） */
        rssBytes: number;
        /** Contributors. The denominator is the sibling `activeAcpChildren`. （集計に値を報告した子プロセス数。全体の件数は同じ階層の `activeAcpChildren`。） */
        sampled: number;
        /**
         * Age of the oldest reading in the sum. `null` when nothing was
         * sampled, and also when every contributor predates the field — so
         * `null` never means "fresh".
         *
         * 日本語
         * 合計に含まれる最古の測定値の経過時間。測定値がない場合や、すべての報告元がこの項目に未対応の場合は `null`。
         * `null` は最新の値であることを示さない。
         */
        oldestReadingAgeMs: number | null;
        /**
         * Lifetime V8 old-generation high-water marks across the sampled
         * children, as a **maximum, not a sum** — a heap ceiling applies per
         * child, and the peaks were reached at different times.
         *
         * `null`, never a zeroed object, when no sampled child reported one.
         * With no SSE/WS watcher attached nothing is sampled at all, so this
         * is a routine state, and zeros there would assert that no child needs
         * any heap.
         *
         * Optional for the same reason as the enclosing block: a daemon that
         * predates the fields omits it. Observational — nothing here sizes a
         * child or refuses a spawn.
         *
         * 日本語
         * サンプリングした子プロセスごとの V8 の旧世代ヒープについて、起動以来の最大値のうち最も大きい値。
         * ヒープ上限は子プロセスごとに適用され、ピークに達する時刻も異なるため、合計にはしない。
         * 報告する子プロセスがなければ `null`。SSE または WebSocket の監視クライアントがいないときは計測しないため、
         * これは通常あり得る。ゼロを並べたオブジェクトでは、子プロセスにヒープが不要だという誤った意味になる。
         * 外側のオブジェクトと同じく旧版のデーモンは省略する。観測用の値で、子プロセスへの容量配分や起動前の判定には使わない。
         */
        heap?: {
          /** Committed high-water. Rises with the ceiling the child was given,
           *
           * 日本語
           * コミット済み領域の最大値。子プロセスに与える上限とともに大きくなるため、作業負荷が実際に必要とする容量の上限の目安になる。
           *  so it bounds what the workload needs rather than stating it. */
          peakOldGenerationBytes: number;
          /** Retained-after-major-GC high-water, independent of the ceiling.
           *  An upper bound rather than an exact live set: GC entries arrive
           *  asynchronously, so allocation between the collection and the read
           *  is counted. 0 when no major GC was observed — not a measured
           *
           * 日本語
           * メジャー GC 後に残った領域の最大値。設定した上限には依存しない。
           * GC の記録は非同期で届くため、回収後から読み取りまでに割り当てた分も含み、
           * 値は厳密な生存オブジェクトの量ではなく上限となる。
           * メジャー GC が観測されていなければ 0 であり、測定結果がゼロだったことは示さない。
           *  zero. */
          peakLiveSetBytes: number;
          /** `total_heap_size` high-water; includes the young generation. （`total_heap_size` の最大値。若い世代も含む。） */
          peakTotalHeapBytes: number;
          majorGcCount: number;
          majorGcMs: number;
          /**
           * Heap spaces no reporting child could classify, unioned. Non-empty
           * means the byte figures are incomplete and must not be read as a
           * full measurement: V8 changes its space taxonomy between versions,
           * and an unknown space is dropped from the sums, which under-counts.
           *
           * 日本語
           * 報告した子プロセスで分類できなかったヒープ領域の種類をまとめたもの。V8 はバージョンにより領域の分類を変える。
           * 分類できない領域は合計に加えないため、一覧が空でなければバイト数は実際より小さく、全体の容量には使えない。
           */
          unclassifiedSpaceNames: string[];
          /** How many of `sampled` contributed a heap report. （`sampled` のうち、ヒープの測定値を報告した子プロセス数。） */
          reported: number;
        } | null;
      };
      modeled: {
        /** `null` when no workspace is registered. （登録済みのワークスペースがなければ `null`。） */
        recommendedShareAtRegisteredMb: number | null;
        /** `null` when no ACP child is active. （アクティブな ACP 子プロセスがなければ `null`。） */
        recommendedShareAtActiveMb: number | null;
      };
      /**
       * The daemon root's own memory pressure. Reported in both modes; only
       * `observe` also raises a status issue from it, so `off` leaves the
       * top-level `status` rollup unaffected. Root process only: these are
       * this process's own figures, so children growing does not move them —
       * compare against `children.rssBytes` for that.
       *
       * Optional because it is additive *within* an existing block: a daemon
       * that shipped `runtime.memory` before this field exists and sends the
       * block without it. Typing it as required would make this mirror lie
       * about those daemons.
       *
       * 日本語
       * デーモン自身のメモリ逼迫状況。両モードで報告するが、状態レポートに問題を追加するのは `observe` だけで、`off`
       * では最上位の `status` 集計には反映しない。親プロセス自身の数値なので、子プロセスのメモリが増えても変わらない。
       * 子プロセスを調べるには `children.rssBytes` を参照する。
       * 既存の `runtime.memory` オブジェクトに追加した項目である。
       * これを必須にすると、メモリ報告には対応するがこの項目を送らない旧版と整合しない。
       */
      pressure?: {
        mode: 'off' | 'observe';
        level: 'normal' | 'soft' | 'hard' | 'critical';
        /** `unknown` means neither denominator was usable, not that all is well. （`unknown` は比率の算出に使う二つの基準がどちらも得られないことを示す。正常であることは示さない。） */
        source: 'rss' | 'heap' | 'unknown';
        ratio: number;
        rssBytes: number;
        rssRatio: number;
        availableBytes: number;
        heapUsedBytes: number;
        heapRatio: number;
        heapLimitBytes: number;
      };
    };
    /** Optional daemon-process performance counters. （デーモンプロセスのパフォーマンスカウンター。省略可能。） */
    perf?: {
      eventLoop: {
        meanMs: number;
        p50Ms: number;
        p99Ms: number;
        maxMs: number;
      };
      promptQueueWait?: {
        count: number;
        meanMs: number;
        maxMs: number;
        lastMs: number | null;
      };
      pipe: {
        inbound: { count: number; totalBytes: number; maxBytes: number };
        outbound: { count: number; totalBytes: number; maxBytes: number };
      };
    };
    /**
     * Rolling per-interval activity series backing the Daemon Status charts
     * (requests, latency, prompts, tokens, memory, event-loop lag over time).
     * Optional/additive: absent on daemons predating it or before the sampler
     * seals its first bucket. Ordered oldest→newest.
     *
     * 日本語
     * デーモンの状態グラフを構成する時系列サンプル。
     * リクエスト数、遅延、プロンプト数、トークン数、メモリ、イベントループ遅延を一定間隔で集計し、古い順に並べる。
     * 旧版デーモンや、測定器がまだ最初の集計を締めていない段階では省略する。
     */
    metrics?: {
      series: DaemonMetricsSeriesBucket[];
    };
    /**
     * Prompt/session activity counters. Optional because this is additive to
     * v=1; daemons predating it omit the sub-object. `lastActivityAt`/
     * `idleSinceMs` are null when the daemon has seen no activity yet.
     *
     * 日本語
     * プロンプトとセッションの活動件数。v=1 への追加項目で、旧版デーモンはこのオブジェクトを省略する。
     * デーモンが一度も活動を観測していなければ `lastActivityAt` と `idleSinceMs` は null。
     */
    activity?: {
      activePrompts: number;
      pendingPrompts?: number;
      queuedPrompts?: number;
      lastActivityAt: string | null;
      idleSinceMs: number | null;
    };
    process: {
      rss: number;
      heapTotal: number;
      heapUsed: number;
      external?: number;
      arrayBuffers?: number;
    };
  };
  /** Present only when requested with `detail=full`. （`detail=full` を指定した場合だけ含まれる。） */
  full?: {
    sessions: DaemonStatusReportSession[];
    /** Additive; absent when reading full status from an older daemon. （追加項目。旧版のデーモンから詳細な状態を取得した場合は省略される。） */
    acpMounts?: Array<{
      workspaceId: string | null;
      primary: boolean;
      connectionCount: number;
      wsStreams: number;
      preAttachGuardFailures: number;
    }>;
    acpConnections: Array<{
      connectionIdPrefix?: string;
      workspaceId?: string | null;
      workspaceCwd?: string;
      primary?: boolean;
      bufferedConnectionFrames?: number;
      bufferedSessionFrames?: number;
      pendingDeliveryFrames?: number;
      preAttachOwnedFrames?: number;
      preAttachOwnedBytes?: number;
      [key: string]: unknown;
    }>;
    workspace: Record<string, DaemonStatusReportSection>;
    auth: {
      supportedDeviceFlowProviders: string[];
      pendingDeviceFlowCount: number;
    };
  };
}

/** Worktree metadata returned when a session is created with worktree isolation. （ワークツリーで分離してセッションを作成した場合に返すメタデータ。） */
export interface DaemonWorktreeInfo {
  slug: string;
  path: string;
  /** Empty string while the worktree is detached (no branch ref). （detached HEAD によってブランチ参照がない間は空文字列。） */
  branch: string;
  /**
   * The base tip the worktree was created from (its physical creation base).
   * A legacy sidecar without `worktreeBase` is restored from
   * `originalHeadCommit`, so this is populated on restore even for worktrees
   * persisted before the field. The commit fallback prefers the session's own
   * top-level start commit over this derived tip, so a plain session that
   * hands off into a worktree keeps its pre-handoff commits.
   *
   * 日本語
   * ワークツリーの作成元になった時点のコミット（実際に作成した際の基点）。
   * `worktreeBase` を持たない旧形式のサイドカーファイルでは `originalHeadCommit` から復元する。
   * この項目の導入前に作成したワークツリーでも復元時に値が入る。
   * コミット履歴を補完するときは、ここから取得した基点よりも、セッション本体が持つ開始時のコミットを優先する。
   * 通常のセッションがワークツリーへ引き継いだ場合も、引き継ぎ前のコミットを含められる。
   */
  baseCommit?: string;
  /**
   * The branch the worktree was created from (its upstream base). The commit
   * fallback excludes commits reachable from it so integrating upstream does
   * not re-list pre-session work. Absent when unknown.
   *
   * 日本語
   * ワークツリーの作成元ブランチ（アップストリームの基点）。
   * コミット履歴を補完するときは、このブランチから到達できるコミットを除く。
   * アップストリームを取り込んでも、セッション開始前の作業を再掲しないためである。不明なら省略する。
   */
  baseBranch?: string;
  /** An owned checkout removed after capturing its retained snapshot. （保持対象のスナップショットを取得した後に削除した、所有下のチェックアウト。） */
  worktreeRemoved?: { archiveKey: string };
  /** True only after a matching archive pair passed strict validation. （対応するアーカイブの組が厳密な検証を通った後だけ true。） */
  canRestore?: boolean;
}

/** Result of `POST /session/:id/worktree-branch` ("Create branch here"). （`POST /session/:id/worktree-branch`（「ここでブランチを作成」）の結果。） */
export interface DaemonWorktreeBranchResult {
  sessionId: string;
  worktree: DaemonWorktreeInfo;
}

/** Result of `POST /session/:id/worktree-handoff` ("Hand off"). （`POST /session/:id/worktree-handoff`（「引き継ぐ」）の結果。） */
export interface DaemonWorktreeHandoffResult {
  sessionId: string;
  /** Null after handing off to the local checkout. （ローカルのチェックアウトへの引き継ぎ後は null。） */
  worktree: DaemonWorktreeInfo | null;
  currentCwd: string;
}

/** Branch metadata returned when a session is created with a new branch. （新しいブランチを作成してセッションを始めた場合に返すメタデータ。） */
export interface DaemonBranchInfo {
  name: string;
  baseBranch: string;
  /**
   * The HEAD the branch was created from — the session's start commit.
   * Immutable; the commit fallback scopes its window to `<baseCommit>..HEAD`.
   * Live-only: branch metadata is not yet restored across a daemon restart,
   * so this (and `baseBranch`) are absent on a restored branch session and the
   * fallback suppresses until durable branch metadata lands. Worktree sessions
   * carry the start commit durably on `worktree.baseCommit` instead.
   *
   * 日本語
   * ブランチを作成したときの HEAD。セッションの開始時コミットで、作成後は変わらない。
   * コミット履歴を補完するときは `<baseCommit>..HEAD` を対象とする。
   * ブランチのメタデータはデーモンの再起動時にまだ復元できないため、ブランチセッションを復元すると、この値と `baseBranch`
   * は含まれない。ブランチ情報が永続化されるまでは補完を行わない。
   * ワークツリーを使うセッションでは、開始時のコミットを `worktree.baseCommit` に保存する。
   */
  baseCommit?: string;
}

/** GitHub pull request bound to a session (e.g. created from the Web Shell Git dialog). （セッションに紐付く GitHub のプルリクエスト。Web Shell の Git ダイアログで作成したものなど。） */
export interface DaemonSessionPrInfo {
  number: number;
  url: string;
  /** Snapshot of the PR's state at last bind/refresh; optional. （最後に紐付けた時点、または更新した時点の PR の状態。省略可能。） */
  state?: 'open' | 'merged' | 'closed';
  /**
   * Binding provenance: `create`/`worktree` are the session's own delivery
   * units; `review` is a PR merely mentioned in a review/verify command and is
   * not this session's work. Absent on bindings persisted before provenance.
   *
   * 日本語
   * 紐付けの経緯。`create` と `worktree` はセッション自身の成果物を届ける PR を指す。
   * `review` はレビュー・検証コマンドが参照した PR で、セッション自身の作業を届ける対象にはならない。
   * 導入前に保存した紐付けにはこの項目がない。
   */
  source?: 'create' | 'worktree' | 'review';
  /**
   * Issues the PR closes (its GitHub closing references), derived by the
   * daemon's refresh sweep; absent until the first sweep after binding.
   *
   * 日本語
   * PR がクローズする Issue（GitHub の closing references）。デーモンが状態を巡回して更新する際に取得する。
   * 紐付け後の初回巡回までは省略する。
   */
  issues?: DaemonSessionIssueInfo[];
}

export interface DaemonSessionIssueInfo {
  number: number;
  url: string;
  /** Snapshot of the issue's state at last refresh; optional. （最後の更新時点での Issue の状態。省略可能。） */
  state?: 'open' | 'completed' | 'not_planned';
}

export interface DaemonBackgroundTurn {
  turnId: string;
  taskId: string;
  /**
   * What produced the turn. `peer` is a message another session sent to
   * this one, which the receiving session's cross-session gate accepted.
   * It is not a task: its `taskId` is the message id, and `tasks/cancel`
   * does not answer to it.
   *
   * 日本語
   * ターンが発生したきっかけ。`peer` は他セッションから受け取ったメッセージを、
   * 受信側セッションがセッション間の許可判定で受け入れたものを指す。この種類はタスクとして扱わない。
   * `taskId` はメッセージ ID であり、`tasks/cancel` の対象にはならない。
   */
  kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer';
  toolUseId?: string;
  sourceTurnId?: string;
  label?: string;
  startedAt: number;
}

export function parseDaemonBackgroundTurn(
  value: unknown,
): DaemonBackgroundTurn | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record['turnId'] !== 'string' ||
    !record['turnId'] ||
    typeof record['taskId'] !== 'string' ||
    !record['taskId'] ||
    (record['kind'] !== 'agent' &&
      record['kind'] !== 'monitor' &&
      record['kind'] !== 'shell' &&
      record['kind'] !== 'workflow' &&
      record['kind'] !== 'peer') ||
    typeof record['startedAt'] !== 'number' ||
    !Number.isFinite(record['startedAt']) ||
    record['startedAt'] < 0 ||
    ['toolUseId', 'sourceTurnId', 'label'].some(
      (key) => record[key] !== undefined && typeof record[key] !== 'string',
    )
  )
    return undefined;
  return value as DaemonBackgroundTurn;
}

/** Effective built-in Generated UI state of the owning runtime session. （このランタイムセッションで適用中の、組み込みの Generated UI の状態。） */
export interface DaemonGeneratedUiStatus {
  version: 1;
  enabled: boolean;
  reason?: string;
}

/** Returned from `POST /session`. （`POST /session` が返す内容。） */
export interface DaemonSession {
  generatedUi?: DaemonGeneratedUiStatus;
  startupConfigApplied?: SessionStartupConfigApplied;
  sessionId: string;
  /** Immutable runtime ownership root used for daemon routing. （ランタイムの所有元を表す変更不能なルート。デーモンが要求の転送先を決める際に使う。） */
  workspaceCwd: string;
  /** Current agent cwd when it differs from `workspaceCwd`. （エージェントの現在の作業ディレクトリ。`workspaceCwd` と異なる場合に含まれる。） */
  currentCwd?: string;
  /** True when an existing session was reused under sessionScope:single. （`sessionScope:single` に従って既存のセッションを再利用した場合は true。） */
  attached: boolean;
  /**
   * Opaque id stamped by the daemon for this attached HTTP client. Newer
   * daemons return it from create/load/resume; older daemons omit it.
   *
   * 日本語
   * 接続した HTTP クライアントにデーモンが割り当てた、内部形式を公開しない ID。
   * 新しいデーモンは作成、読み込み、再開の応答で返す。旧版では省略する。
   */
  clientId?: string;
  /** ISO 8601 timestamp of when the session was created. （セッションを作成した日時。ISO 8601 形式。） */
  createdAt?: string;
  /** True while the live session has an in-flight prompt. （セッションが稼働中で、処理中のプロンプトがある間は true。） */
  hasActivePrompt?: boolean;
  backgroundTurn?: DaemonBackgroundTurn;
  hasRunningBackgroundTasks?: boolean;
  /**
   * Epoch token of the session's event bus. Newer daemons stamp it on the
   * create/attach response; older daemons omit it and the first subscription
   * learns it from the `X-Qwen-Event-Epoch` response header.
   *
   * 日本語
   * セッションのイベントバスのエポックを示すトークン。新しいデーモンは作成・接続時の応答に含める。
   * 旧版が省略した場合は、初回購読の応答ヘッダー `X-Qwen-Event-Epoch` から取得する。
   */
  eventEpoch?: string;
  /** Immutable creator attribution, absent on legacy/unattributed sessions. （作成元を識別する変更不能な情報。旧形式または作成元不明のセッションでは省略する。） */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. （`sourceType` と組み合わせて使う、発生元固有の識別子。省略可能。） */
  sourceId?: string;
  /** True iff supplied source metadata was durably written to the transcript. （渡された発生元のメタデータを会話履歴に永続化できた場合に限り true。） */
  sourcePersisted?: boolean;
  /**
   * Only present on a fresh spawn (`attached: false`) that carried
   * `modelServiceId` or `startupConfig`. Always true for successful
   * startupConfig preparation. For legacy model selection, true confirms
   * the model switch; false means the apply failed (surfaced via
   * `model_switch_failed`) and the session is running on the agent's
   * default model. An attach omits the key or, when it coalesced with an
   * in-flight spawn, reports the spawn owner's outcome — on attach the
   * `model_switch_failed` event is the caller's signal. Lets create
   * callers distinguish a confirmed selection from a silent fallback
   * instead of assuming the requested model is live.
   *
   * 日本語
   * `modelServiceId` または `startupConfig` を指定して新しく起動した場合（`attached: false`）だけ含まれる。
   * startupConfig の準備に成功すれば常に true。従来のモデル選択では、切り替え成功で true。
   * 適用に失敗すると false を返し、`model_switch_failed` で知らせたうえでエージェントの既定モデルを使う。
   * 既存セッションへの接続では項目を省略するが、進行中の起動処理と合流した場合は起動元の結果を返す。
   * 接続側が失敗を知るには `model_switch_failed` イベントを使う。
   * 作成側はこの値によって、選択が確定したのか、指定と異なるモデルで続行したのかを区別できる。
   */
  modelApplied?: boolean;
  /** Present when the session was created with worktree isolation. （ワークツリーで分離してセッションを作成した場合に含まれる。） */
  worktree?: DaemonWorktreeInfo;
  /** Durable worktree metadata/ownership attestation from the daemon. （デーモンが永続化したワークツリーのメタデータと、所有元の証明。） */
  worktreeState?: 'persisted-v1';
  /**
   * Present on a worktree-reset response when the superseded session survived
   * the sever step because its child refused the conditional idle close (it
   * holds work — a background shell inside the worktree, for example). The
   * transfer itself committed and `worktreeState` still attests the
   * replacement, but the old session is still live inside that checkout, so
   * the daemon keeps its reset barrier armed: prompts and the other writers
   * that reach the checkout keep failing with `worktree_reset_active` until
   * the survivor is discarded.
   *
   * Diagnostic only: no first-party caller reads it, and nothing depends
   * on one doing so. The channel worker reports the same success message
   * either way, and what actually keeps the survivor out of the checkout is
   * the armed barrier plus the on-disk sidecar link, not this flag. An
   * external caller that needs to tell "the old id is gone" from "still
   * live but fenced" should read it, since a `200` alone does not say which.
   *
   * 日本語
   * ワークツリーのリセットで、旧セッションが切り離し後も残った場合の応答に含まれる。
   * たとえばワークツリー内のバックグラウンドシェルを実行中で、子プロセスがアイドル時に限った終了要求を拒否した場合である。
   * 移管自体は確定しており、`worktreeState` は引き続き新しいセッションの所有を示す。
   * 旧セッションが同じチェックアウトで生きている間はリセットの制限を維持し、旧セッションを破棄するまで、
   * チェックアウトに達するプロンプトとその他の書き込みを `worktree_reset_active` で拒否し続ける。
   * この値は診断専用で、製品内のクライアントは読まず、処理もこれに依存しない。
   * チャネルワーカーはどちらでも同じ成功メッセージを出す。
   * 旧セッションからチェックアウトを守るのは、制限の適用状態とディスク上のサイドカーファイルの関連付けである。
   * 外部の呼び出し元が「古い ID は消えた」と「まだ生きているが書き込みを阻止している」を区別する場合は、この値を読む。
   * `200` だけでは区別できない。
   */
  supersededSessionLive?: boolean;
  /** Present when the session was created with a new branch. （新しいブランチを作成してセッションを始めた場合に含まれる。） */
  branch?: DaemonBranchInfo;
}

/**
 * ACP state returned by session load/resume routes.
 *
 * Fields mirror the ACP `LoadSessionResponse` / `ResumeSessionResponse`
 * shapes (see `@agentclientprotocol/sdk`):
 * - `models`: the agent's `SessionModelState` — current model id +
 *   available models the session can switch to.
 * - `modes`: the agent's `SessionModeState` — current mode id +
 *   available approval / interaction modes.
 * - `configOptions`: array of `SessionConfigOption` describing
 *   per-session toggles the client can flip via
 *   `POST /session/:id/config-option`.
 *
 * They are typed as `unknown` here to avoid coupling the SDK to ACP's
 * internal protocol types, which the SDK doesn't re-export. Callers
 * that need richer typing should narrow to the ACP shapes themselves.
 *
 * 日本語
 * セッションの読み込み・再開 API が返す ACP の状態。
 * フィールドは ACP の `LoadSessionResponse` と `ResumeSessionResponse` に対応する（`@agentclientprotocol/sdk` を参照）。
 * - `models` はエージェントの `SessionModelState`。現在のモデル ID と、そのセッションで切り替えられるモデルの一覧。
 * - `modes` はエージェントの `SessionModeState`。現在のモード ID と、使用可能な承認・対話モードの一覧。
 * - `configOptions` は `SessionConfigOption` の配列。`POST /session/:id/config-option` で変更できるセッション単位の設定。
 * SDK が再公開していない ACP 内部の型に依存しないよう、ここでは型を `unknown` とする。
 * より詳しい型が必要な呼び出し元は ACP の型に絞り込む。
 */
export interface DaemonSessionState {
  _meta?: Record<string, unknown> | null;
  models?: unknown;
  modes?: unknown;
  configOptions?: unknown[] | null;
  [key: string]: unknown;
}

/** Returned from `POST /session/:id/load` and `POST /session/:id/resume`. （`POST /session/:id/load` および `POST /session/:id/resume` が返す内容。） */
export interface DaemonRestoredSession extends DaemonSession {
  state: DaemonSessionState;
  artifactWarnings?: string[];
  /**
   * Restored artifact snapshot embedded by newer daemons so clients can surface
   * a session-level artifact entry before the replay renders. Absent on older
   * daemons and on sessions with no artifacts; clients fall back to
   * `GET /session/:id/artifacts`.
   *
   * 日本語
   * 新しいデーモンが応答に含める、復元済み成果物のスナップショット。
   * 再生履歴を表示する前に、セッション単位の成果物を一覧に出せる。旧版デーモンや成果物のないセッションでは省略する。
   * クライアントは `GET /session/:id/artifacts` を使って取得できる。
   */
  artifacts?: DaemonSessionArtifact[];
  /** True when persisted replay could only be reconstructed partially. （永続化した再生履歴を一部しか復元できなかった場合は true。） */
  partial?: true;
  /** Diagnostic for a partial persisted replay. （永続化した再生履歴を一部しか復元できなかった場合の診断情報。） */
  replayError?: string;
  /** Compacted events for completed turns (load only). （完了したターンの、圧縮済みイベント。読み込み時だけ返す。） */
  compactedReplay?: DaemonEvent[];
  /** Bounded replay events for the current incomplete turn (load only). （現在の未完了ターンの再生イベント。件数に上限があり、読み込み時だけ返す。） */
  liveJournal?: DaemonEvent[];
  /** Bounded in-memory lifecycle supplement for a persisted replay page. （永続化した再生履歴のページを補う、件数を制限したメモリ内のライフサイクル情報。） */
  lifecycleReplay?: DaemonEvent[];
  /** The lifecycle supplement does not cover the complete retained history. （ライフサイクルの補足だけでは、保持された履歴全体をカバーできない。） */
  lifecycleReplayIncomplete?: boolean;
  /** True when older persisted records precede this load replay page. （この読み込み時の再生ページより古い永続化レコードがある場合は true。） */
  historyHasMore?: boolean;
  /**
   * Fallback pagination anchor: the oldest `qwen.session.recordId` in
   * the last persisted transcript page the daemon could read when the replay
   * snapshot's `history_truncated` marker carries none. Live sessions
   * whose in-flight turn pushed the journal past its cap before any
   * turn boundary fired have no recordId-bearing `session_update` in
   * the retained window, so the marker ships without an anchor; the
   * daemon backfills this field from the transcript so clients can
   * still page backward via `beforeRecordId`. Absent when no anchor
   * was needed or none could be read.
   *
   * 日本語
   * 再生スナップショットの `history_truncated` マーカーに基準点がない場合に使う、ページ移動用の代替の基準点。
   * デーモンが読み取れた永続化済みの会話履歴の最終ページから、最も古い `qwen.session.recordId` を取得する。
   * ターンの境界に達する前に、実行中のターンによってジャーナルが上限を超えた場合は、保持範囲に recordId を持つ
   * `session_update` がなく、マーカーに基準点を含められない。
   * そこで保存した履歴からこのフィールドを補い、クライアントが引き続き `beforeRecordId`
   * で過去へページ移動できるようにする。補完が不要な場合や、基準点を読み取れなかった場合は省略する。
   */
  historyAnchorRecordId?: string;
  /** Event bus watermark — used as initial SSE cursor. （イベントバスが到達した位置。SSE の最初のカーソルに使う。） */
  lastEventId?: number;
  /**
   * Epoch token of the event bus that produced `lastEventId`. Pass it back
   * as `SubscribeOptions.epoch` alongside the cursor so a daemon restart
   * between this response and the subscription is detected (forces a
   * `state_resync_required` with reason `epoch_reset`). Absent on older
   * daemons — the bus falls back to its numeric stale-cursor heuristic.
   *
   * 日本語
   * `lastEventId` を発行したイベントバスのエポックトークン。
   * カーソルとともに `SubscribeOptions.epoch` で送り返すと、この応答と購読の間にデーモンが再起動した場合に検出できる。
   * 再起動時は `epoch_reset` を理由とする `state_resync_required` が発生する。
   * 旧版のデーモンが省略する場合は、バスがカーソルの数値から有効期限切れを推定する。
   */
  eventEpoch?: string;
  /**
   * Publish-time summary/unverified-seed boundary captured with a full load
   * snapshot in eventEpoch. A suffix starting after it excludes those sources,
   * not other partial/truncated/degraded content. Zero precedes the first event;
   * absence is not zero. Omitted for summary reads and persisted-page refreshes.
   *
   * 日本語
   * 完全な読み込みスナップショットとともに eventEpoch 内で取得した、発行時点の要約と未検証の初期情報の境界。
   * この境界の後から始まる範囲には、それらの情報源は含まれない。
   * ほかの不完全な内容、省略された内容、復元品質が下がった内容は含まれ得る。
   * 0 は最初のイベントより前を表し、項目がない場合とは区別する。要約の取得や、保存済みページの再取得では省略する。
   */
  replayProjectionWatermark?: number;
  /**
   * True when publication retention or compaction failed for this session
   * (load only): `compactedReplay`/`liveJournal` may lag behind live
   * events. Clients should prefer the full transcript (see
   * `fullTranscriptAvailable`) over the degraded snapshot.
   *
   * 日本語
   * セッションで公開データの保持または圧縮に失敗した場合に true。読み込み時のみ。
   * `compactedReplay` と `liveJournal` がリアルタイムのイベントより遅れている可能性がある。
   * クライアントはこのスナップショットよりも会話履歴全体を優先する（`fullTranscriptAvailable` を参照）。
   */
  replayDegraded?: boolean;
}

export interface BranchSessionRequest {
  name?: string;
}

export interface HistoricalBranchSessionRequest extends BranchSessionRequest {
  atRecordId: string;
}

export interface WorktreeBranchSessionRequest extends BranchSessionRequest {
  atRecordId?: string;
  worktree: { slug?: string };
}

export type DaemonBranchSessionRequest =
  | BranchSessionRequest
  | HistoricalBranchSessionRequest
  | WorktreeBranchSessionRequest;

export interface DaemonBranchPoint {
  assistantRecordUuid: string;
  checkpointUuid: string;
}

export interface DaemonPersistedBranchedSession {
  sourceWarnings?: string[];
  sessionId: string;
  displayName: string;
  forkedFrom: { sessionId: string; displayName: string };
}

export interface DaemonBranchedSession
  extends DaemonRestoredSession,
    DaemonPersistedBranchedSession {}

export type DaemonBranchSessionResult =
  | DaemonBranchedSession
  | DaemonPersistedBranchedSession;

export interface SideTaskSessionRequest {
  name?: string;
}

export interface DaemonSideTaskSession extends DaemonRestoredSession {
  sourceWarnings?: string[];
  displayName: string;
  parentSessionId: string;
}

export interface ForkSessionRequest {
  directive: string;
}

export interface DaemonForkSessionResult {
  sessionId: string;
  description: string;
  launched: boolean;
}

/**
 * A person's send from the open session to another session
 * (`POST /session/:id/sub-sessions`, capability `session_sub_session_send`).
 *
 * 日本語
 * 開いているセッションから別のセッションへ、人がメッセージを送る操作（`POST /session/:id/sub-sessions`、機能タグ
 * `session_sub_session_send`）。
 */
export interface SendToSubSessionRequest {
  prompt: string;
  /** Registered workspace path or id; absent means the session's own. （登録済みワークスペースのパスまたは ID。省略した場合はセッション自身のワークスペース。） */
  workspace?: string;
  /** Any other active session, to send to instead of starting one. （セッションを新しく立ち上げず、ほかの稼働中セッションに送るときの宛先。） */
  targetSessionId?: string;
}

export interface DaemonSubSessionSendResult {
  sessionId: string;
  /** Set when the target runs in another workspace. （宛先が別のワークスペースで動く場合に設定する。） */
  workspaceCwd?: string;
  /** The completion's task id, set for a follow-up. （追加の依頼を送る際に設定する、完了した処理のタスク ID。） */
  taskId?: string;
}

/**
 * Wire-format mirror of `BridgePendingInteraction*` in
 * `packages/acp-bridge/src/bridgeTypes.ts`; keep fields synchronized.
 * Session runtime interaction details returned by live session endpoints.
 *
 * 日本語
 * `packages/acp-bridge/src/bridgeTypes.ts` の `BridgePendingInteraction*` に対応する通信形式。
 * 双方のフィールドを同期する。稼働中のセッション向け API が返す、ランタイムの操作待ち状態の詳細。
 */
export interface DaemonPendingInteractionOption {
  optionId: string;
  label?: string;
  kind?: string;
}

export interface DaemonPendingPermissionInteraction {
  requestId: string;
  kind: 'permission';
  createdAt: string;
  action: {
    type?: string;
    title?: string;
    content?: unknown;
    locations?: unknown;
    input?: unknown;
  };
  options: DaemonPendingInteractionOption[];
}

export interface DaemonPendingUserQuestion {
  /** Key to use in `PermissionResponse.answers` when voting. （投票時に `PermissionResponse.answers` で使うキー。） */
  answerKey: string;
  header?: string;
  question?: string;
  options?: Array<{ label?: string; description?: string }>;
  multiSelect?: boolean;
  [key: string]: unknown;
}

export interface DaemonPendingUserQuestionInteraction {
  requestId: string;
  kind: 'user_question';
  createdAt: string;
  title?: string;
  questions: DaemonPendingUserQuestion[];
  options: DaemonPendingInteractionOption[];
}

export type DaemonPendingInteraction =
  | DaemonPendingPermissionInteraction
  | DaemonPendingUserQuestionInteraction;

/** Wire-format mirror of the bridge's `BridgeSessionSummary`; keep fields synchronized. （ブリッジの `BridgeSessionSummary` に対応する通信形式。フィールドを同期する。） */
export interface DaemonSessionSummary {
  sessionId: string;
  workspaceCwd: string;
  createdAt?: string;
  updatedAt?: string;
  /** Recorded ISO time of the latest real user input on the active main branch.
   *
   * 日本語
   * アクティブなメインブランチにユーザーが最後に実際に入力した日時（ISO 形式）。
   * 取得できない場合は省略し、createdAt や updatedAt で代用しない。
   * Absent when unavailable; never substitute createdAt or updatedAt. */
  lastUserPromptAt?: string;
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  /** Id of the session that spawned this one (via `create_sub_session`), or
   * absent for a top-level session. Lets a UI link a sub-session back to its
   *
   * 日本語
   * `create_sub_session` でこのセッションを起動した親セッションの ID。最上位のセッションでは省略する。
   * UI で子セッションから親へのリンクを表示するのに使える。
   * parent. */
  parentSessionId?: string;
  /** Immutable creator attribution, absent on legacy/unattributed sessions. （作成元を識別する変更不能な情報。旧形式または作成元不明のセッションでは省略する。） */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. （`sourceType` と組み合わせて使う、発生元固有の識別子。省略可能。） */
  sourceId?: string;
  clientCount?: number;
  hasActivePrompt?: boolean;
  /** Prompts admitted but not yet finished (running + queued); flips at
   *
   * 日本語
   * 受け付け済みで終了していないプロンプト数。実行中と待機中を含む。
   * アクティブフラグより先に、要求を受け付けた時点で変わる。旧版のデーモンは省略する。
   * admission, before the active flag. Absent on older daemons. */
  pendingPromptCount?: number;
  /** Per-session active-work observation from the owning runtime. （所有元ランタイムが観測した、セッションごとの実行中の作業。） */
  activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
  backgroundTurn?: DaemonBackgroundTurn;
  hasRunningBackgroundTasks?: boolean;
  isWaitingForPermission?: boolean;
  isWaitingForUserQuestion?: boolean;
  pendingInteractionCount?: number;
  hasTurnError?: boolean;
  /**
   * Persisted prompt-ledger evidence that the session's latest prompt was cut
   * off mid-flight (dangling admission, reconciled interruption, or a teardown
   * flush), so opening the session can offer "Continue execution". A hint for
   * list surfaces only — the loaded session's recovery status stays
   * authoritative. Absent when there is no ledger evidence; never `false`.
   *
   * 日本語
   * セッションの直近のプロンプトが実行中に途切れたことを示すプロンプト台帳の記録。
   * 受け付け記録だけが残った場合、照合で中断が確定した場合、終了処理で中断を書き出した場合が該当する。
   * セッションを開くときに「実行を続ける」と案内するための情報で、一覧だけで使う。
   * 復旧状態の判断には実際に読み込んだセッションの状態を優先する。
   * 台帳に記録がなければフィールドを省略し、`false` は返さない。
   */
  needsContinuation?: boolean;
  /** Present for live sessions in status and workspace-list responses. （状態レポートとワークスペース一覧のうち、稼働中のセッションに含まれる。） */
  turnError?: {
    message: string;
    code?: string;
    errorKind?: string;
  };
  /** Present for live sessions in status and workspace-list responses. （状態レポートとワークスペース一覧のうち、稼働中のセッションに含まれる。） */
  pendingInteractions?: DaemonPendingInteraction[];
  isArchived?: boolean;
  isPinned?: boolean;
  pinnedAt?: string;
  groupId?: string | null;
  /** Quick color grouping tag; mutually exclusive with `groupId` in the UI. （色で手早く分類するタグ。UI では `groupId` と同時に設定できない。） */
  color?: DaemonSessionGroupPresetColor | null;
  /** Present when the session was created with worktree isolation. （ワークツリーで分離してセッションを作成した場合に含まれる。） */
  worktree?: DaemonWorktreeInfo;
  /** Present when the session was created with a new branch. （新しいブランチを作成してセッションを始めた場合に含まれる。） */
  branch?: DaemonBranchInfo;
  /**
   * The HEAD captured when the session was created — its immutable start
   * commit. Present for plain sessions (which have no branch/worktree meta);
   * branch/worktree sessions carry it on their respective meta instead. The
   * commit fallback scopes its window to `<baseCommit>..HEAD`. Live-only for
   * plain sessions (not restored across a daemon restart); absent when the
   * creation read failed. Worktree sessions carry it durably on
   * `worktree.baseCommit`.
   *
   * 日本語
   * セッションを作成したときの HEAD。作成後に変更しないセッション開始時コミットで、
   * ブランチやワークツリーのメタデータがない通常のセッションに含まれる。
   * ブランチとワークツリーを使うセッションはそれぞれのメタデータに保持する。
   * コミット履歴を補完するときは `<baseCommit>..HEAD` を対象とする。通常セッションの値は稼働中だけ使う。
   * デーモン再起動後には復元せず、作成時に読み取れなければ省略する。
   * ワークツリーのセッションは `worktree.baseCommit` に永続化する。
   */
  baseCommit?: string;
  /** Present when GitHub PRs have been bound to the session (last = latest). （セッションに GitHub の PR を紐付けた場合に含まれる。最後の項目が最新。） */
  prs?: DaemonSessionPrInfo[];
  /**
   * Session artifact count, present when non-zero. Live sessions carry the
   * live public count; there, absent means ZERO — the in-memory store is
   * authoritative, and the list merge drops a stale sidecar-derived count
   * when the live entry omits the field — EXCEPT while
   * `artifactCountPending` is true (see there). Cold sessions carry the
   * restorable count hydrated best-effort from the artifact summary
   * sidecar; there, absent means unknown (older daemon or no sidecar yet),
   * not zero.
   *
   * 日本語
   * セッションの成果物数。0 件以外の場合に含まれる。
   * 稼働中のセッションでは、公開されている成果物の現在件数を返し、省略は **0 件**を意味する。
   * メモリ内ストアの値が優先され、一覧を統合する際は稼働中の項目に件数がなければ古いサイドカーファイル由来の値を破棄する。
   * ただし `artifactCountPending` が true の場合を除く。
   * 停止中のセッションは、成果物の要約ファイルを可能な範囲で読み、復元できる件数を返す。
   * この場合の省略は不明（旧版デーモンか要約ファイルが未作成）を示す。
   */
  artifactCount?: number;
  /**
   * True while the session's artifact restore is still in flight: the
   * session is live, but its store is not hydrated yet, so `artifactCount`
   * is omitted and MUST NOT be read as zero. The list merge keeps the
   * sidecar-enriched count for such rows. Absent once the restore settles.
   *
   * 日本語
   * セッションの成果物を復元中の場合は true。セッションは稼働していてもストアの復元が済んでいないため `artifactCount`
   * を省略する。この場合は 0 件と解釈しない。一覧の統合時には、サイドカーファイルから補った件数を保持する。
   * 復元処理が終わるとこの項目を省略する。
   */
  artifactCountPending?: boolean;
  /**
   * List-facing projection of the session's Goal, read from the goal
   * sidecar on disk. Present for unloaded and archived sessions too,
   * unlike the live-only Goals listing; absent when the session has no
   * goal. Older daemons omit it.
   *
   * 日本語
   * セッションの一覧に表示する目標の情報。ディスク上の目標サイドカーファイルから読み込む。
   * 稼働中だけを対象にする Goals 一覧と異なり、未読み込みやアーカイブ済みのセッションも対象となる。
   * 目標のないセッションや旧版デーモンでは省略する。
   */
  goal?: DaemonSessionGoalInfo;
}

/**
 * The goal sidecar's wire projection: identity + lifecycle state. Budgets
 * and spend stay on the Goals page's live listing.
 *
 * 日本語
 * 目標のサイドカーファイルから、識別情報と進行状態を送受信用に取り出したもの。予算と消費量は Goals ページの稼働中一覧で扱う。
 */
export interface DaemonSessionGoalInfo {
  status: GoalStatus;
  objective: string;
  /** ISO time of the goal's last transition. （目標の状態が最後に変わった日時。ISO 形式。） */
  updatedAt: string;
}

export type DaemonSessionExportFormat = 'html' | 'md' | 'json' | 'jsonl';

export interface DaemonSessionExportResult {
  content: string;
  filename: string;
  mimeType: string;
  format: DaemonSessionExportFormat;
}

export interface DaemonSessionTranscriptPageOptions {
  /** Projection of persisted replay; defaults to full. （永続化した再生履歴をどの形式で返すか。既定では詳細をすべて返す。） */
  compactedReplayMode?: 'full' | 'summary';
  cursor?: string;
  /** Start a forward page containing this persisted navigation turn UUID. （指定した保存済みのナビゲーション用ターン UUID を含むページから、時系列の昇順で取得する。） */
  atRecordId?: string;
  /** Turn-index snapshot required by explicit record anchors. （レコードの基準点を明示した取得に必要な、ターンインデックスのスナップショット。） */
  snapshot?: string;
  /** Start a newest-to-oldest page before this persisted record UUID. （保存済みのこのレコード UUID より前を、新しい順に取得する。） */
  beforeRecordId?: string;
  /** Read pages from newest to oldest. （新しいページから順に読み取る。） */
  direction?: 'backward';
  limit?: number;
  clientId?: string;
}

export interface DaemonSessionTranscriptPage {
  v: 1;
  sessionId: string;
  events: DaemonEvent[];
  nextCursor?: string;
  hasMore: boolean;
  startTime?: string;
  lastUpdated?: string;
  partial?: true;
  replayError?: string;
  targetRecordId?: string;
  hasOlder?: boolean;
}

/** Complete persisted tool replay for one navigation turn; agents are summaries. （ナビゲーション対象の 1 ターンに保存されたツール実行の完全な再生データ。エージェントについては要約を含む。） */
export interface DaemonSessionToolCalls {
  v: 1;
  sessionId: string;
  turnId: string;
  events: DaemonEvent[];
}

export type DaemonSessionTurnHooksPage =
  import('./ui/hook-lifecycle.js').HookTurnPage;
export type DaemonSessionTurnHooksPageOptions =
  DaemonSessionTurnIndexPageOptions;

export interface DaemonSessionTurnIndexPageOptions {
  snapshot?: string;
  start?: number;
  limit?: number;
  clientId?: string;
}

export interface DaemonSessionTurnIndexEntry {
  ordinal: number;
  turnId: string;
  kind: 'prompt' | 'realtime' | 'scheduled';
  promptId?: string;
  /** Canonical persisted identity for per-turn history queries. （ターン単位で履歴を取得する際に使う、永続化された正式な識別子。） */
  historyPromptId?: string;
  timestamp?: string;
  label: string;
  detail?: string;
}

export interface DaemonSessionTurnIndexPage {
  v: 1;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  start: number;
  turns: DaemonSessionTurnIndexEntry[];
  startTime?: string;
  lastUpdated?: string;
}

export interface DaemonSubagentSessionResolution {
  sessionId: string;
  taskId: string;
  title: string;
  status: string;
  durationMs?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

export type DaemonSessionArchiveState = 'active' | 'archived';

export type DaemonSessionGroupPresetColor =
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'blue'
  | 'purple';

/** Shape hint only; the daemon validates exactly six Hex digits at runtime. （型は形式の目安を示す。16 進数でちょうど 6 桁あることは、デーモンが実行時に検証する。） */
export type DaemonSessionGroupHexColor = `#${string}`;

export type DaemonSessionGroupColor =
  | DaemonSessionGroupPresetColor
  | DaemonSessionGroupHexColor;

export interface DaemonSessionGroup {
  id: string;
  name: string;
  color: DaemonSessionGroupColor;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface DaemonSessionGroupCatalog {
  groups: DaemonSessionGroup[];
  colorOptions: DaemonSessionGroupPresetColor[];
}

export interface DaemonSessionGroupInput {
  name: string;
  color: DaemonSessionGroupColor;
}

export interface DaemonSessionGroupUpdate {
  name?: string;
  color?: DaemonSessionGroupColor;
  order?: number;
}

export interface DaemonSessionOrganizationUpdate {
  isPinned?: boolean;
  groupId?: string | null;
  color?: DaemonSessionGroupPresetColor | null;
}

export interface DaemonSessionOrganizationResult {
  sessionId: string;
  groupId: string | null;
  isPinned: boolean;
  pinnedAt?: string;
  color?: DaemonSessionGroupPresetColor | null;
  updatedAt: string;
}

export type DaemonSessionListView = 'organized';

export type DaemonSessionGroupFilter =
  | 'all'
  | 'pinned'
  | 'ungrouped'
  | (string & {});

export interface DaemonSessionListPageOptions {
  /** Descending order; question sort requires session_last_user_prompt_sort. Unknown times sort last. （降順。最後の質問時刻で並べるには session_last_user_prompt_sort が必要。時刻が不明なものは末尾に置く。） */
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  pageSize?: number;
  cursor?: string;
  archiveState?: DaemonSessionArchiveState;
  view?: DaemonSessionListView;
  group?: DaemonSessionGroupFilter;
  /**
   * Restrict the page to sessions spawned by this parent (via
   * `create_sub_session`), matched against each session's `parentSessionId`.
   * Cannot be combined with `view: 'organized'`. The whole workspace is
   * gathered and filtered before pagination, and the returned `nextCursor` is
   * opaque and activity-based.
   *
   * 日本語
   * この親が `create_sub_session` で生成したセッションに絞り込む。各セッションの `parentSessionId` と照合する。
   * `view: 'organized'` との併用はできない。ワークスペース全体を取得して絞り込んだ後でページに分割する。
   * 返される `nextCursor` はアクティビティに基づく不透明なカーソル。
   */
  parentSessionId?: string;
  /** Filter by source; `default` includes legacy and `qwen-live` tasks. （作成元で絞り込む。`default` には従来のタスクと `qwen-live` のタスクが含まれる。） */
  sourceType?: string;
  /** Restrict the page to this source identifier. Requires `sourceType`. （この作成元 ID に一致するものだけをページに含める。`sourceType` が必要。） */
  sourceId?: string;
  /**
   * List the sessions currently live in the workspace bridge instead of
   * persisted history, so closed rows cannot crowd live sessions out of the
   * first page. Served over native REST; the ACP transport does not carry it.
   * Cannot be combined with `view`, archived `archiveState`,
   * `parentSessionId`, `sourceType`, or `sourceId`.
   *
   * 日本語
   * ワークスペースのブリッジで現在稼働中のセッションを一覧にする。
   * これにより、保存済み履歴の終了したセッションで最初のページが埋まるのを防ぐ。
   * ネイティブ REST で提供し、ACP トランスポートでは利用できない。
   * `view`、アーカイブ済みを指定する `archiveState`、`parentSessionId`、`sourceType`、`sourceId` との併用はできない。
   */
  liveOnly?: boolean;
}

export interface DaemonSessionListPage {
  sessions: DaemonSessionSummary[];
  nextCursor?: string;
  liveMergeFailed?: boolean;
  truncated?: boolean;
}

export interface DaemonSessionCatalogWorkspace {
  /** Registered workspace id or absolute cwd. （登録済みワークスペースの ID または作業ディレクトリの絶対パス。） */
  workspace: string;
  /** This workspace's opaque cursor from a previous catalog batch. （このワークスペースについて、前回のカタログ一括取得で返された不透明なカーソル。） */
  cursor?: string;
}

export interface DaemonSessionCatalogRequest {
  /** 1–20 entries; `all` excludes internal workspaces. （1～20 件。`all` は内部ワークスペースを除く。） */
  workspaces: 'all' | DaemonSessionCatalogWorkspace[];
  /** Shared filters; pageSize is 1–100, default 20. `liveOnly` is not shared. （共通の絞り込み条件。pageSize は 1～100 で、既定値は 20。`liveOnly` は共通の条件に含まれない。） */
  options?: Omit<DaemonSessionListPageOptions, 'cursor' | 'liveOnly'>;
  includeGroups?: boolean;
}

export interface DaemonSessionCatalogPage extends DaemonSessionListPage {
  workspace: string;
  workspaceId: string;
  cwd: string;
  groups?: DaemonSessionGroupCatalog;
}

export interface DaemonSessionCatalogError {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export interface DaemonSessionCatalogResult {
  /** One page or explicit error per selected workspace, in selection order. （選択したワークスペースごとに、選択順で 1 ページまたは明示的なエラーを返す。） */
  workspaces: Array<DaemonSessionCatalogPage | DaemonSessionCatalogError>;
}

/** One content-search hit: the matching session plus an excerpt of the match. （本文検索の結果 1 件。一致したセッションと該当箇所の抜粋を含む。） */
export interface DaemonSessionSearchMatch {
  session: DaemonSessionSummary;
  /** Short single-line excerpt of the first matching message. （最初に一致したメッセージからの短い 1 行の抜粋。） */
  snippet: string;
}

export interface DaemonSessionSearchResult {
  results: DaemonSessionSearchMatch[];
}

export interface DaemonSessionSearchOptions {
  /**
   * Maximum matching sessions to return; the server rejects values outside
   * 1–50 with 400 `invalid_search_max_results`.
   *
   * 日本語
   * 返すセッションの最大件数。サーバーは 1～50 の範囲外の値を
   * 400 `invalid_search_max_results` で拒否する。
   */
  maxResults?: number;
  signal?: AbortSignal;
}

export interface DaemonSessionCatalogVersion {
  generation: string;
  revision: number;
}

export interface DaemonSessionLiveState {
  sessionId: string;
  clientCount: number;
  hasActivePrompt: boolean;
  /** Absent when talking to an older daemon. （古いデーモンからの応答では省略される。） */
  activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
  backgroundTurn?: DaemonBackgroundTurn;
  hasRunningBackgroundTasks?: boolean;
  isWaitingForPermission: boolean;
  isWaitingForUserQuestion: boolean;
  hasTurnError?: boolean;
  /**
   * Daemon-observed activity watermark: the newest terminal of a prompt that
   * reached the running state in the current bridge, as an ISO timestamp.
   * Absent before the first such terminal and after a bridge or runtime
   * replacement. It is not proof that the transcript was flushed, so clients
   * treat it as recency for ordering only.
   *
   * 日本語
   * デーモンが観測した直近のアクティビティ時刻。
   * 現在のブリッジで実行中になったプロンプトのうち、最後に終端状態に達した時刻を ISO 形式で示す。
   * 該当するプロンプトが初めて終端状態に達する前と、ブリッジまたはランタイムが置き換わった後は省略される。
   * この時刻から会話記録の書き出し完了は判断できない。クライアントは新しい順に並べる目的にのみ使用する。
   */
  updatedAt?: string;
}

export interface DaemonWorkspaceSessionLiveState {
  v: 1;
  catalogVersion: DaemonSessionCatalogVersion;
  sessions: DaemonSessionLiveState[];
}

export interface DaemonSessionLiveStateBatchRequest {
  /** 1–20 registered workspace ids or absolute cwd paths. （登録済みワークスペースの ID または作業ディレクトリの絶対パスを 1～20 件指定する。） */
  workspaces: string[];
}

export interface DaemonSessionLiveStateBatchSnapshot
  extends DaemonWorkspaceSessionLiveState {
  /** Original selector from the request. （リクエストで指定された元の選択条件。） */
  workspace: string;
  workspaceId: string;
  cwd: string;
}

export interface DaemonSessionLiveStateBatchError {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export interface DaemonSessionLiveStateBatchResult {
  workspaces: Array<
    DaemonSessionLiveStateBatchSnapshot | DaemonSessionLiveStateBatchError
  >;
}

/** One session whose newest prompt did not settle. （直近のプロンプトが確定しなかったセッション 1 件。） */
export interface DaemonRestartRecoveryItem {
  sessionId: string;
  /** ISO timestamp of the newest prompt-ledger record in the scan tail. （走査対象の末尾部分にあるプロンプト台帳の最新レコードの ISO タイムスタンプ。） */
  lastActivityAt: string;
  /** `in_flight`, a terminal code such as `daemon_shutdown`, or `interrupted`. （`in_flight`、`daemon_shutdown` などの終端コード、または `interrupted`。） */
  interruption: string;
}

export interface DaemonRestartRecoveryBatchRequest {
  workspaces: string[];
  /**
   * Scan window in milliseconds. The daemon defaults to 24 hours and caps at
   * 30 days.
   *
   * 日本語
   * 走査対象期間（ミリ秒）。デーモンの既定値は 24 時間、上限は 30 日。
   */
  sinceMs?: number;
}

export interface DaemonWorkspaceRestartRecoverySnapshot {
  workspace: string;
  workspaceId: string;
  cwd: string;
  v: 1;
  items: DaemonRestartRecoveryItem[];
  truncated: boolean;
}

export interface DaemonWorkspaceRestartRecoveryError {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export interface DaemonRestartRecoveryBatchResult {
  workspaces: Array<
    DaemonWorkspaceRestartRecoverySnapshot | DaemonWorkspaceRestartRecoveryError
  >;
}

export interface DaemonRestartRecoverySessionRef {
  workspace: string;
  sessionId: string;
}

export interface DaemonRestartRecoveryContinueRequest {
  sessions: DaemonRestartRecoverySessionRef[];
  /** Required to continue an `interrupted_turn` in a batch. （一括処理で `interrupted_turn` を続行する際に必要。） */
  confirmToolTurn?: boolean;
}

export type DaemonRestartRecoveryContinueStatus =
  | 'accepted'
  | 'not_continuable'
  | 'confirmation_required'
  | 'rejected'
  | 'error';

export interface DaemonRestartRecoveryContinueResult {
  workspace: string;
  sessionId: string;
  status: DaemonRestartRecoveryContinueStatus;
  kind?:
    | 'clean'
    | 'interrupted_prompt'
    | 'interrupted_turn'
    | 'degraded_history';
  interruption?: 'none' | 'interrupted_prompt' | 'interrupted_turn';
  code?: string;
  promptId?: string;
  lastEventId?: number;
  eventEpoch?: string;
}

export interface DaemonRestartRecoveryContinueBatchResult {
  results: DaemonRestartRecoveryContinueResult[];
}

export interface DaemonWorkspaceSessionInfo {
  active: number;
  archived: number;
  total: number;
  live?: number;
  expensive: true;
  cost: 'disk_scan';
  truncated?: boolean;
}

export interface DaemonArchiveSessionsResult {
  archived: string[];
  alreadyArchived: string[];
  resolvedConflicts?: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: string }>;
}

export interface DaemonUnarchiveSessionsResult {
  unarchived: string[];
  alreadyActive: string[];
  resolvedConflicts?: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: string }>;
}

/** Effective mutable metadata returned from `PATCH /session/:id/metadata`. （`PATCH /session/:id/metadata` が返す、変更可能なメタデータの適用後の値。） */
export interface SessionMetadataResult {
  displayName?: string;
  prs?: DaemonSessionPrInfo[];
}

type OpenStringUnion<T extends string> = T | (string & {});

/** Known artifact kinds mirrored from the daemon/core contract. （デーモンとコアの契約に対応する既知の成果物種別。） */
export type SessionSourceLocator =
  | { type: 'workspace_file'; workspacePath: string }
  | { type: 'attachment'; attachmentId: string }
  | { type: 'url'; url: string };

export interface SessionSourceInput {
  title: string;
  locator: SessionSourceLocator;
  description?: string;
}

export interface SessionSource extends SessionSourceInput {
  id: string;
  kind: 'file' | 'link';
  workspaceCwd?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSourcesResult {
  revision: number;
  sources: SessionSource[];
}

export interface SessionSourcesSnapshot extends SessionSourcesResult {
  version: 1;
}

export interface SessionSourceUpsertResult {
  revision: number;
  source: SessionSource;
  change: 'created' | 'updated' | 'unchanged';
}

export interface SessionSourceRemoveResult {
  revision: number;
  removed: boolean;
}

export type KnownDaemonSessionArtifactKind =
  | 'file'
  | 'link'
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'notebook'
  | 'document'
  | 'other';

export type DaemonSessionArtifactKind =
  OpenStringUnion<KnownDaemonSessionArtifactKind>;

export type KnownDaemonSessionArtifactStorage =
  | 'workspace'
  | 'external_url'
  | 'managed'
  | 'published';

export type DaemonSessionArtifactStorage =
  OpenStringUnion<KnownDaemonSessionArtifactStorage>;

export type KnownDaemonSessionArtifactSource = 'tool' | 'hook' | 'client';

export type DaemonSessionArtifactSource =
  OpenStringUnion<KnownDaemonSessionArtifactSource>;

export type KnownDaemonSessionArtifactStatus =
  | 'available'
  | 'missing'
  | 'changed';

export type DaemonSessionArtifactStatus =
  OpenStringUnion<KnownDaemonSessionArtifactStatus>;

export type KnownDaemonSessionArtifactRetention = 'ephemeral' | 'restorable';

export type DaemonSessionArtifactRetention =
  OpenStringUnion<KnownDaemonSessionArtifactRetention>;

export type KnownDaemonSessionArtifactRestoreState =
  | 'live'
  | 'restored'
  | 'unverified'
  | 'blocked';

export type DaemonSessionArtifactRestoreState =
  OpenStringUnion<KnownDaemonSessionArtifactRestoreState>;

export type KnownDaemonSessionArtifactPersistenceWarning =
  | 'persistence_unavailable'
  | 'metadata_only_restore'
  | 'restore_validation_failed'
  | 'sticky_override_active';

export type DaemonSessionArtifactPersistenceWarning =
  OpenStringUnion<KnownDaemonSessionArtifactPersistenceWarning>;

export interface DaemonSessionArtifactInput {
  kind?: KnownDaemonSessionArtifactKind;
  storage?: Exclude<KnownDaemonSessionArtifactStorage, 'published'>;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention?: KnownDaemonSessionArtifactRetention;
  clientRetained?: boolean;
}

export interface DaemonSessionArtifact {
  id: string;
  kind: DaemonSessionArtifactKind;
  storage: DaemonSessionArtifactStorage;
  source: DaemonSessionArtifactSource;
  status: DaemonSessionArtifactStatus;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention: DaemonSessionArtifactRetention;
  restoreState?: DaemonSessionArtifactRestoreState;
  persistenceWarning?: DaemonSessionArtifactPersistenceWarning;
  persistedAt?: string;
  clientRetained: boolean;
  createdAt: string;
  updatedAt: string;
  toolCallId?: string;
  toolName?: string;
  hookEventName?: string;
  clientId?: string;
}

export type KnownDaemonSessionArtifactChangeAction =
  | 'created'
  | 'updated'
  | 'removed';
export type DaemonSessionArtifactChangeAction =
  OpenStringUnion<KnownDaemonSessionArtifactChangeAction>;

export type KnownDaemonSessionArtifactRemovalReason =
  | 'eviction'
  | 'explicit'
  | 'unpin_to_ephemeral';
export type DaemonSessionArtifactRemovalReason =
  OpenStringUnion<KnownDaemonSessionArtifactRemovalReason>;

export interface DaemonSessionArtifactChange {
  action: DaemonSessionArtifactChangeAction;
  artifactId: string;
  artifact?: DaemonSessionArtifact;
  reason?: DaemonSessionArtifactRemovalReason;
}

export interface DaemonSessionArtifactsEnvelope {
  v: 1;
  sessionId: string;
  artifacts: DaemonSessionArtifact[];
  generatedAt: string;
  limits: {
    maxArtifacts: number;
  };
  warnings?: string[];
  warningDetails?: DaemonSessionArtifactWarningDetail[];
}

export interface DaemonArtifactLibrarySessionMetadata {
  displayName?: string;
  createdAt: string;
  archiveState: 'active' | 'archived';
  sourceType: string;
  sourceId?: string;
}

export interface DaemonArtifactLibrarySessionEnvelope
  extends DaemonSessionArtifactsEnvelope {
  session: DaemonArtifactLibrarySessionMetadata;
}

export interface DaemonArtifactLibraryMemberError {
  sessionId: string;
  status: number;
  code: string;
  message: string;
  snapshotSize?: number;
  maxBytes?: number;
  dimension?: 'snapshot' | 'line' | 'index' | 'replay' | 'artifact_library';
  measuredBytes?: number;
  retryable?: boolean;
}

export interface DaemonWorkspaceArtifactLibraryResult {
  v: 1;
  sessions: DaemonArtifactLibrarySessionEnvelope[];
  errors: DaemonArtifactLibraryMemberError[];
}

export type DaemonWorkspaceArtifactLibraryStreamEvent =
  | { type: 'start'; v: 1; total: number }
  | ({ type: 'session' } & DaemonArtifactLibrarySessionEnvelope)
  | ({ type: 'session_error'; v: 1 } & DaemonArtifactLibraryMemberError)
  | {
      type: 'complete';
      v: 1;
      total: number;
      succeeded: number;
      failed: number;
      skipped: number;
    }
  | {
      type: 'error';
      v: 1;
      status: number;
      code: string;
      message: string;
    };

export interface DaemonSessionArtifactMutationResult {
  v: 1;
  sessionId: string;
  changes: DaemonSessionArtifactChange[];
  warnings?: string[];
  warningDetails?: DaemonSessionArtifactWarningDetail[];
}

export interface DaemonSessionArtifactWarningDetail {
  code: string;
  operation: 'upsert' | 'remove' | 'restore' | (string & {});
  artifactIds?: string[];
  durability?: 'durable' | 'live_only' | 'unavailable' | (string & {});
  retryable?: boolean;
  message: string;
}

export type DaemonStatus =
  | 'ok'
  | 'warning'
  | 'error'
  | 'disabled'
  | 'not_started'
  | 'unknown';

/**
 * Closed taxonomy of structured error categories surfaced on diagnostic
 * status cells (workspace preflight, env, MCP guardrails). SDK consumers
 * can switch on a known set rather than parsing free-form messages.
 *
 * 日本語
 * 診断ステータスの各項目（ワークスペースの事前チェック、環境、MCP の制限）で使う、構造化エラーの種類を列挙する。
 * SDK の利用側は、自由形式のメッセージを解析せず、ここで定めた種類に応じて分岐できる。
 */
export const DAEMON_ERROR_KINDS = [
  'missing_binary',
  'blocked_egress',
  'auth_env_error',
  'init_timeout',
  'restore_timeout',
  'protocol_error',
  'missing_file',
  'parse_error',
  // Budget refusal under `--mcp-budget-mode=enforce`.
  //
  // 日本語
  // `--mcp-budget-mode=enforce` で上限に達したため拒否された。
  'budget_exhausted',
  // Runtime MCP mutation routes (POST/DELETE /workspace/mcp/servers).
  //
  // 日本語
  // 実行中の MCP 設定を変更するルート（POST/DELETE /workspace/mcp/servers）。
  'mcp_budget_would_exceed',
  'mcp_server_spawn_failed',
  'invalid_config',
  // A prompt exceeded the daemon-configured wallclock cap (or the
  // request's own `deadlineMs`, capped at the server flag).
  //
  // 日本語
  // プロンプトの実行時間がデーモンに設定された上限を超えた。またはリクエストに
  // `deadlineMs` が指定されており、その期限を超えた（上限はサーバーのフラグで指定する値）。
  'prompt_deadline_exceeded',
  // An SSE writer's write was stuck waiting for `drain` — the consumer
  // stopped reading — past the daemon's writer-stall budget.
  //
  // 日本語
  // SSE の受信側が読み取りを止めたため、書き込み側が `drain` を待ち続け、
  // デーモンが書き込みの停止を許容する時間を超えた。
  'writer_idle_timeout',
  // The model response stream ended before a complete turn could be read.
  //
  // 日本語
  // ターンを最後まで読み取る前にモデルの応答ストリームが終了した。
  'model_stream_interrupted',
  // Tool-call loop protection stopped the current turn.
  //
  // 日本語
  // ツール呼び出しのループ防止機構が現在のターンを停止した。
  'loop_detected',
] as const;

export type DaemonErrorKind = (typeof DAEMON_ERROR_KINDS)[number];

export interface DaemonStatusCell {
  kind: string;
  status: DaemonStatus;
  error?: string;
  errorKind?: DaemonErrorKind;
  hint?: string;
}

export type DaemonMcpDiscoveryState =
  | 'not_started'
  | 'in_progress'
  | 'completed';

export type DaemonMcpServerRuntimeStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected';

export type DaemonMcpTransport =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'websocket'
  | 'sdk'
  | 'unknown';

export interface DaemonWorkspaceMcpServerStatus extends DaemonStatusCell {
  kind: 'mcp_server';
  name: string;
  mcpStatus?: DaemonMcpServerRuntimeStatus;
  transport: DaemonMcpTransport;
  disabled: boolean;
  hasOAuthTokens?: boolean;
  requiresAuth?: boolean;
  approvalState?: 'pending' | 'rejected';
  authenticationState?: 'pending' | 'succeeded' | 'failed';
  authenticationError?: string;
  source?: 'user' | 'project' | 'extension';
  configOrigin?:
    | 'user_settings'
    | 'workspace_settings'
    | 'project_mcp_json'
    | 'system_settings'
    | 'extension'
    | 'runtime';
  removable?: boolean;
  config?: {
    command?: string;
    args?: string[];
    httpUrl?: string;
    url?: string;
    cwd?: string;
  };
  description?: string;
  extensionName?: string;
  /**
   * Count of MCP resources (`resources/list`) this server advertises.
   * Rides the base status so a client can show "Resources: N" and gate a
   * resource browser without a separate fetch. Absent on older daemons;
   * present (including `0`) on newer daemons for non-disabled servers.
   * The full list is fetched lazily via `workspaceMcpResources()`.
   *
   * 日本語
   * このサーバーが公開する MCP リソースの数（`resources/list`）。
   * 基本ステータスに含まれるため、クライアントは追加取得せずに「Resources: N」と表示し、リソース一覧を開けるか判断できる。
   * 古いデーモンでは省略される。新しいデーモンでは、無効化されていないサーバーに対して `0` も含めて件数を返す。
   * 一覧自体は必要になった時点で `workspaceMcpResources()` から取得する。
   */
  resourceCount?: number;
  /**
   * Count of MCP prompts (`prompts/list`) this server advertises.
   * Inline-only — prompts have no drill-down endpoint (they surface as
   * slash commands). Absent on older daemons; present (including `0`) on
   * newer daemons for non-disabled servers.
   *
   * 日本語
   * このサーバーが公開する MCP プロンプトの数（`prompts/list`）。件数はステータス内でのみ提供する。
   * プロンプトはスラッシュコマンドとして表示され、詳細を取得する専用エンドポイントはない。
   * 古いデーモンでは省略される。新しいデーモンでは、無効化されていないサーバーに対して `0` も含めて件数を返す。
   */
  promptCount?: number;
  /**
   * Why this server is not live, when known.
   * `'config'`  -- operator-disabled via `disabledMcpServers`.
   * `'budget'`  -- refused by the workspace MCP client budget
   *               (snapshot also surfaces `errorKind:
   *               'budget_exhausted'`).
   * Absent on older daemons.
   *
   * 日本語
   * このサーバーが稼働していない理由。理由が判明している場合に返す。
   * `'config'` は、運用者が `disabledMcpServers` で無効にしたことを示す。
   * `'budget'` は、ワークスペースの MCP クライアント数の上限により拒否されたことを示す（スナップショットにも
   * `errorKind: 'budget_exhausted'` が含まれる）。
   * 古いデーモンでは省略される。
   */
  disabledReason?: 'config' | 'budget';
}

/** Budget enforcement mode for MCP client guardrails. （MCP クライアントの上限をどのように適用するかを示すモード。） */
export type DaemonMcpBudgetMode = 'enforce' | 'warn' | 'off';

/**
 * MCP client budget status cell. Daemons advertising
 * `mcp_workspace_pool` emit workspace-scoped accounting; the legacy
 * no-pool fallback emits session-scoped accounting. Consumers MUST
 * tolerate unrecognized scope values — drop, don't fail.
 *
 * 日本語
 * MCP クライアントの上限と使用状況。`mcp_workspace_pool` に対応するデーモンはワークスペース単位の集計値を返し、
 * プールを使わない従来の方式ではセッション単位の集計値を返す。
 * 利用側は未知のスコープ値を受け取っても処理を続ける必要がある。該当項目は読み飛ばす。
 */
export interface DaemonMcpBudgetStatusCell extends DaemonStatusCell {
  kind: 'mcp_budget';
  /**
   * `'workspace'` means sessions inside the selected runtime share an
   * MCP pool and budget. `'session'` is the legacy per-session manager
   * used when `mcp_workspace_pool` is absent.
   *
   * The `string & {}` widening keeps IDE autocomplete + literal
   * narrowing for known scopes while allowing unknown scopes through
   * — the protocol contract is "consumers MUST tolerate additional
   * scope values, drop don't fail." See `qwen-serve-protocol.md`.
   *
   * 日本語
   * `'workspace'` では、選択したランタイム内のセッションが MCP プールと上限を共有する。
   * `'session'` は、`mcp_workspace_pool` がない場合に使う従来のセッション単位のマネージャーを示す。
   * `string & {}` で型を広げることで、既知のスコープでは IDE の補完とリテラル型による絞り込みが使え、
   * 未知の値も受け取れる。プロトコル上、利用側は追加のスコープ値を許容し、該当項目を読み飛ばして処理を続ける必要がある。
   * `qwen-serve-protocol.md` を参照。
   */
  scope: 'session' | 'workspace' | (string & {});
  liveCount: number;
  /** Configured cap. Absent when mode is `off`. （設定された上限。モードが `off` の場合は省略される。） */
  budget?: number;
  mode: DaemonMcpBudgetMode;
  refusedCount: number;
}

/** Extra workspace directories persisted at workspace scope. （ワークスペース単位で保存された追加ディレクトリ。） */
export interface DaemonWorkspaceDirectories {
  v: 1;
  primaryDirectory: string;
  directories: string[];
}

/** Result of adding or removing one extra workspace directory. （ワークスペースの追加ディレクトリを 1 件登録または削除した結果。） */
export interface DaemonWorkspaceDirectoriesMutation
  extends DaemonWorkspaceDirectories {
  changed: boolean;
  warnings: string[];
}

export interface DaemonWorkspaceMcpStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  runtimeEpoch?: number;
  source?: 'live' | 'cache';
  discoveryState?: DaemonMcpDiscoveryState;
  servers: DaemonWorkspaceMcpServerStatus[];
  errors?: DaemonStatusCell[];
  /** Live MCP client count, all transports. Absent on older daemons. （稼働中の MCP クライアント数。すべてのトランスポートを含む。古いデーモンでは省略される。） */
  clientCount?: number;
  /** Configured budget. Absent when no cap set. （設定された上限。上限を設定していない場合は省略される。） */
  clientBudget?: number;
  /** Active enforcement mode. Absent on older daemons. （現在適用されている制限モード。古いデーモンでは省略される。） */
  budgetMode?: DaemonMcpBudgetMode;
  /**
   * Workspace-level budget cells. Empty array (not absent) on newer
   * daemons when no budget is configured AND mode resolves to `off`.
   * Older daemons omit the field.
   *
   * 日本語
   * ワークスペース単位の上限と使用状況。新しいデーモンでは、上限が設定されておらず、かつ有効なモードが `off` の場合、空配列を返す。
   * 古いデーモンではフィールド自体が省略される。
   */
  budgets?: DaemonMcpBudgetStatusCell[];
}

export type DaemonMcpConfigScope = 'user' | 'workspace';

export interface DaemonWorkspaceMcpConfigStatus {
  v: 1;
  effective: Record<string, unknown>;
  user: Record<string, unknown>;
  workspace: Record<string, unknown>;
}

export interface DaemonMcpConfigMutationResult {
  name?: string;
  serverName?: string;
  scope?: DaemonMcpConfigScope;
  config?: unknown;
  action?: 'enable' | 'disable';
  ok?: true;
  changed?: boolean;
  activation: 'applied' | 'deferred' | 'reconciling';
}

/** Response of `POST /workspace/mcp/initialize`. （`POST /workspace/mcp/initialize` の応答。） */
export interface DaemonWorkspaceMcpInitializeResult {
  /** True only when this request started a new background discovery task. （このリクエストによって新しいバックグラウンド探索タスクが開始された場合のみ true。） */
  accepted: boolean;
}

export interface DaemonWorkspaceMcpReloadResult {
  accepted: boolean;
}

export interface DaemonWorkspaceMcpReloadOptions {
  forceReconnectAll?: boolean;
  forceReconnectWhich?: string[];
}

export interface DaemonWorkspaceMcpToolStatus {
  name: string;
  serverToolName?: string;
  description?: string;
  schema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  isValid: boolean;
  invalidReason?: string;
}

export interface DaemonWorkspaceMcpToolsStatus {
  v: 1;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  runtimeEpoch?: number;
  acpChannelLive: boolean;
  tools: DaemonWorkspaceMcpToolStatus[];
  errors?: DaemonStatusCell[];
}

/**
 * One resource advertised by an MCP server (`resources/list`). Metadata
 * only — content is read on demand in-chat via the `@<serverName>:<uri>`
 * reference reconstructed from the parent `serverName` + this `uri`.
 *
 * 日本語
 * MCP サーバーが公開するリソース 1 件のメタデータ（`resources/list`）。
 * 内容を読むときは、親の `serverName` とこの `uri` から `@<serverName>:<uri>` の参照を組み立て、チャット内で必要に応じて読み取る。
 */
export interface DaemonWorkspaceMcpResourceStatus {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

/**
 * Drill-down payload returned by `workspaceMcpResources(serverName)`.
 * Mirrors `DaemonWorkspaceMcpToolsStatus`.
 *
 * 日本語
 * `workspaceMcpResources(serverName)` が返すリソースの詳細。`DaemonWorkspaceMcpToolsStatus` と同じ構造を取る。
 */
export interface DaemonWorkspaceMcpResourcesStatus {
  v: 1;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  runtimeEpoch?: number;
  acpChannelLive: boolean;
  resources: DaemonWorkspaceMcpResourceStatus[];
  errors?: DaemonStatusCell[];
}

export type DaemonSkillLevel = 'project' | 'user' | 'extension' | 'bundled';

export interface DaemonWorkspaceSkillStatus extends DaemonStatusCell {
  kind: 'skill';
  name: string;
  description: string;
  level: DaemonSkillLevel;
  modelInvocable: boolean;
  disabledReason?: 'hard' | 'default' | 'inactive_extension';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
  userInvocable?: false;
  installedPath?: string;
  argumentHint?: string;
  model?: string;
  /** Canonical name of the extension that provides this skill. （このスキルを提供する拡張機能の正式な名前。） */
  extensionName?: string;
  /** Localized presentation name; never use as an extension identity. （現在の言語に合わせた表示名。拡張機能の識別には使用しない。） */
  extensionDisplayName?: string;
}

export interface DaemonWorkspaceSkillsSnapshot {
  workspaceCwd: string;
  skills: Array<{
    name: string;
    description: string;
    body: string;
    model_invocable?: boolean;
    user_invocable?: boolean;
  }>;
}

export interface DaemonWorkspaceSkillsStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  runtimeEpoch?: number;
  skills: DaemonWorkspaceSkillStatus[];
  errors?: DaemonStatusCell[];
  /** Daemon observation metadata; omitted by direct runtime/config reads. （デーモンが観測したメタデータ。ランタイムまたは設定を直接読み取る場合は省略される。） */
  snapshot?: {
    observedAt: number;
    ageMs: number;
    stale: boolean;
    refreshing: boolean;
  };
}

/** Sanitized Skill and MCP snapshots built from one live session's Config. （稼働中の 1 セッションの Config から作成し、機密情報を除いたスキルと MCP のスナップショット。） */
export interface DaemonSessionResourcesStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  skills: DaemonWorkspaceSkillsStatus;
  /**
   * Session-scoped MCP snapshot. Status, discovery, and accounting come from
   * the selected session's manager; workspace-owned pool, budget, and
   * discovery-error enrichments are absent. The name-keyed `hasOAuthTokens`,
   * `requiresAuth`, `authenticationState`, and `authenticationError` fields
   * are always absent; consumers must not treat their absence as a negative
   * authentication state.
   *
   * 日本語
   * セッション単位の MCP スナップショット。ステータス、探索結果、使用状況は選択したセッションのマネージャーから取得する。
   * ワークスペース側で付加するプール、上限、探索エラーの情報は含まれない。
   * 名前をキーとする `hasOAuthTokens`、`requiresAuth`、`authenticationState`、`authenticationError` は常に省略される。
   * 利用側はこれらの欠落から未認証とは判断できない。
   */
  mcp: DaemonWorkspaceMcpStatus;
}

export interface DaemonWorkspaceAcpStatusResult {
  channelLive: boolean;
}

export interface DaemonWorkspaceAcpPreheatResult {
  ready: boolean;
  channelLive: boolean;
  durationMs: number;
  reason?: 'timeout' | 'error';
  error?: string;
}

export interface DaemonWorkspaceRuntimeStatus {
  v: 1;
  workspaceCwd: string;
  state: 'cold' | 'starting' | 'active' | 'idle' | 'stopping';
  runtimeLive: boolean;
  runtimeEpoch: number;
  capabilities?: {
    mcp?: {
      state: 'not_started' | 'starting' | 'ready' | 'stale' | 'error';
      revision: number;
      runtimeEpoch?: number;
      error?: { code: string; message: string };
    };
    skills?: {
      state: 'not_started' | 'starting' | 'ready' | 'stale' | 'error';
      revision: number;
      runtimeEpoch?: number;
      error?: { code: string; message: string };
    };
  };
}

export interface DaemonWorkspaceProviderCurrent {
  authType?: string;
  modelId?: string;
  baseUrl?: string;
  fastModelId?: string;
  visionModelId?: string;
}

export interface DaemonWorkspaceProviderModel {
  configurationKey?: string;
  modelId: string;
  baseModelId: string;
  name: string;
  description?: string | null;
  contextLimit?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isCurrent: boolean;
  isRuntime: boolean;
  configOptions?: unknown[];
}

export interface DaemonWorkspaceProviderStatus extends DaemonStatusCell {
  kind: 'model_provider';
  authType: string;
  current: boolean;
  models: DaemonWorkspaceProviderModel[];
}

export interface DaemonWorkspaceProvidersStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  acpChannelLive?: boolean;
  current?: DaemonWorkspaceProviderCurrent;
  approvalMode?: DaemonApprovalMode;
  providers: DaemonWorkspaceProviderStatus[];
  errors?: DaemonStatusCell[];
}

/**
 * Workspace memory snapshot returned from
 * `GET /workspace/memory`. Mirrors the `kind / status / error?` cell
 * pattern used by mcp/skills/providers — adapters can render any of
 * the four with the same component.
 *
 * 日本語
 * `GET /workspace/memory` が返すワークスペースメモリのスナップショット。
 * mcp、skills、providers と同じ `kind / status / error?` 形式を使うため、アダプターは 4 種類を同じコンポーネントで表示できる。
 */
export type DaemonContextFileScope = 'workspace' | 'global';

export interface DaemonWorkspaceMemoryFile {
  kind: 'memory_file';
  path: string;
  scope: DaemonContextFileScope;
  bytes: number;
  /**
   * Present only for `workspaceMemory({ includeContent: true })` when the
   * read succeeded and the on-disk bytes are valid BOM-free UTF-8 — only
   * then may a client treat it as the file's full text for a replace
   * write. Absent for non-UTF-8/BOM'd files and for reads that raced a
   * write.
   *
   * 日本語
   * `workspaceMemory({ includeContent: true })` で読み取りに成功し、ディスク上のバイト列が BOM なしの正しい UTF-8
   * の場合のみ返す。この場合に限り、クライアントは置換書き込み用のファイル全文として扱える。
   * UTF-8 以外、BOM 付きのファイル、または読み取りが書き込みと競合した場合は省略される。
   */
  content?: string;
  /**
   * Present and true when `content` stops at the daemon's read cap, the
   * read raced a concurrent write, or the on-disk bytes are not BOM-free
   * UTF-8. `content` is omitted for the latter two cases; retrying
   * unchanged bytes cannot repair an encoding issue.
   *
   * 日本語
   * `content` がデーモンの読み取り上限で途切れた場合、読み取りが並行書き込みと競合した場合、またはディスク上のバイト列が
   * BOM なしの UTF-8 として不正な場合に true が入る。
   * 後の 2 ケースでは `content` は省略される。エンコーディングの問題は、同じバイト列を読み直しても解消しない。
   */
  truncated?: boolean;
}

export interface DaemonWorkspaceMemoryStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  files: DaemonWorkspaceMemoryFile[];
  totalBytes: number;
  fileCount: number;
  ruleCount: number;
  errors?: DaemonStatusCell[];
}

/**
 * Body of `POST /workspace/memory`. `mode` defaults to `'append'`
 * server-side when omitted; clients SHOULD send it explicitly so a
 * future server-side default flip doesn't silently change semantics.
 *
 * 日本語
 * `POST /workspace/memory` の本文。`mode` を省略した場合のサーバー側の既定値は `'append'`。
 * 将来サーバーの既定値が変わっても意図せず動作が変わらないよう、クライアントは明示的に指定することが望ましい。
 */
export interface DaemonWriteMemoryRequest {
  scope: DaemonContextFileScope;
  content: string;
  mode?: 'append' | 'replace';
}

export interface DaemonWriteMemoryResult {
  ok: true;
  filePath: string;
  /**
   * Bytes actually written by THIS request. `0` when the daemon
   * short-circuited the write (`changed: false`) — e.g. whitespace-
   * only append. NOT the on-disk file size; callers needing that
   * should issue a `GET /workspace/memory` for the file's current
   * `bytes`.
   *
   * 日本語
   * このリクエストが実際に書き込んだバイト数。空白だけの追記など、デーモンが書き込みを省略した場合（`changed: false`）は `0`。
   * ディスク上のファイルの現在のサイズが必要なら、`GET /workspace/memory` が返す `bytes` を参照する。
   */
  bytesWritten: number;
  mode: 'append' | 'replace';
  /**
   * `true` when the daemon actually mutated the file on disk. `false`
   * for whitespace-only `append` requests that short-circuited
   * upstream — the route accepted the request as well-formed (200
   * OK) but the helper detected the trimmed content was empty and
   * skipped the write to avoid an mtime bump + a misleading
   * `memory_changed` event. SDK consumers can branch on this to
   * suppress redundant cache invalidation. Optional at the type
   * level for forward-compat with daemons that predate the field —
   * those return undefined and callers should treat that as
   * `changed: true` (the legacy contract).
   *
   * 日本語
   * デーモンがディスク上のファイルを実際に変更した場合は `true`。
   * 空白だけの `append` は、正しい形式のリクエストとして受理する（200 OK）が、
   * 空白を取り除くと内容が空になるため書き込みを省略し、`false` を返す。
   * これにより不要な mtime の更新と誤解を招く `memory_changed` イベントを防ぐ。
   * SDK の利用側はこの値を調べてキャッシュの不要な無効化を省ける。導入前のデーモンとの互換性のため、型では省略可能。
   * 古いデーモンが返す undefined は、従来の契約どおり `changed: true` として扱う。
   */
  changed?: boolean;
}

export type DaemonWorkspaceMemoryRememberContextMode = 'workspace' | 'clean';
export type DaemonWorkspaceMemoryRememberTargetScope = 'project' | 'user';

export type DaemonWorkspaceMemoryTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed';

export type DaemonWorkspaceMemoryRememberTaskStatus =
  DaemonWorkspaceMemoryTaskStatus;

export type DaemonWorkspaceMemoryTopic =
  | 'user'
  | 'feedback'
  | 'project'
  | 'reference';

export interface DaemonWorkspaceMemoryRememberResult {
  summary?: string;
  filesTouched: string[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface DaemonWorkspaceMemoryRememberTask {
  taskId: string;
  status: DaemonWorkspaceMemoryTaskStatus;
  contextMode: DaemonWorkspaceMemoryRememberContextMode;
  scope?: DaemonWorkspaceMemoryRememberTargetScope;
  createdAt: string;
  updatedAt: string;
  result?: DaemonWorkspaceMemoryRememberResult;
  error?: {
    code: string;
    message: string;
    details?: string;
  };
}

export interface DaemonWorkspaceMemoryRememberOptions {
  contextMode?: DaemonWorkspaceMemoryRememberContextMode;
  scope?: DaemonWorkspaceMemoryRememberTargetScope;
  clientId?: string;
}

export interface DaemonWorkspaceMemoryForgetMatch {
  topic: DaemonWorkspaceMemoryTopic;
  summary: string;
  filePath: string;
}

export interface DaemonWorkspaceMemoryForgetResult {
  summary?: string;
  removedEntries: DaemonWorkspaceMemoryForgetMatch[];
  touchedTopics: DaemonWorkspaceMemoryTopic[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface DaemonWorkspaceMemoryForgetTask {
  taskId: string;
  status: DaemonWorkspaceMemoryTaskStatus;
  scope?: DaemonWorkspaceMemoryRememberTargetScope;
  createdAt: string;
  updatedAt: string;
  result?: DaemonWorkspaceMemoryForgetResult;
  error?: {
    code: string;
    message: string;
    details?: string;
  };
}

export interface DaemonWorkspaceMemoryForgetOptions {
  scope?: DaemonWorkspaceMemoryRememberTargetScope;
  clientId?: string;
}

export interface DaemonWorkspaceMemoryDreamResult {
  summary?: string;
  touchedTopics: DaemonWorkspaceMemoryTopic[];
  dedupedEntries: number;
}

export interface DaemonWorkspaceMemoryDreamTask {
  taskId: string;
  status: DaemonWorkspaceMemoryTaskStatus;
  createdAt: string;
  updatedAt: string;
  result?: DaemonWorkspaceMemoryDreamResult;
  error?: {
    code: string;
    message: string;
    details?: string;
  };
}

export interface DaemonWorkspaceMemoryDreamOptions {
  clientId?: string;
}

export type DaemonMemoryImportScope = 'project' | 'user';

export interface DaemonMemoryImportSourceFile {
  path: string;
  content: string;
}

export interface DaemonMemoryImportSource {
  version: 1;
  source: 'codex';
  files: DaemonMemoryImportSourceFile[];
}

export interface DaemonMemoryImportSection {
  id: string;
  groupId: string;
  title: string;
  path: string;
  line: number;
  content: string;
  references: string[];
  suggestedScope: DaemonMemoryImportScope | 'unassigned';
  sourceProject?: string;
  reason: string;
  selectable: boolean;
}

export interface DaemonMemoryImportEstimate {
  basis: 'source-only-with-context-reserve';
  modelCalls: number;
  sourceTokens: number;
  maxOutputTokens: number;
  reservedTokens: number;
  exceedsBudget: boolean;
  limits: {
    maxCalls: number;
    maxReservedTokens: number;
    batchSections: number;
    sourceBytes: number;
    contextBytes: number;
    outputTokens: number;
    promptBytes: number;
  };
}

export interface DaemonMemoryImportPreview {
  version: 1;
  kind: 'preview';
  digest: string;
  groups: Array<{
    id: string;
    scope: DaemonMemoryImportSection['suggestedScope'];
    sourceProject?: string;
    sectionIds: string[];
    estimate: DaemonMemoryImportEstimate;
  }>;
  sections: DaemonMemoryImportSection[];
  warnings: string[];
  estimate: DaemonMemoryImportEstimate;
}

export interface DaemonMemoryImportSelection {
  id: string;
  scope: DaemonMemoryImportScope;
}

export interface DaemonMemoryImportRequest {
  source: DaemonMemoryImportSource;
  selection: DaemonMemoryImportSelection[];
  idempotencyKey: string;
}

export interface DaemonMemoryImportItemResult {
  id: string;
  scope: DaemonMemoryImportScope;
  status: 'pending' | 'added' | 'duplicate' | 'conflict' | 'skipped' | 'failed';
  reason?: string;
  refs?: string[];
}

export interface DaemonMemoryImportResult {
  sourceSections: number;
  newDocuments: number;
  duplicateSections: number;
  conflictSections: number;
  failedSections: number;
}

export interface DaemonMemoryImportTask {
  version: 1;
  kind: 'task';
  id: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  items: DaemonMemoryImportItemResult[];
  usage: { modelCalls: number; reservedTokens: number };
  budget: { maxCalls: number; maxReservedTokens: number };
  result?: DaemonMemoryImportResult;
}

export type DaemonContentHash = `sha256:${string}`;

const DAEMON_CONTENT_HASH_RE = /^sha256:[0-9a-f]{64}$/;

export function isDaemonContentHash(
  value: unknown,
): value is DaemonContentHash {
  return typeof value === 'string' && DAEMON_CONTENT_HASH_RE.test(value);
}

export interface DaemonWorkspaceFile {
  kind: 'file';
  path: string;
  content: string;
  encoding: string;
  bom: boolean;
  lineEnding: 'crlf' | 'lf';
  sizeBytes: number;
  returnedBytes: number;
  truncated: boolean;
  hash?: DaemonContentHash;
  matchedIgnore: 'file' | 'directory' | null;
  originalLineCount: number | null;
  /**
   * Resume token for the next page, or `null` at the end. Optional in the type
   * because a daemon older than `workspace_file_read_cursor` sends neither
   * this nor `hasMore` — same reason `hash` is optional.
   *
   * 日本語
   * 次のページを取得するための再開トークン。末尾では `null`。
   * `workspace_file_read_cursor` 導入前のデーモンはこのフィールドと `hasMore` をどちらも返さないため、型では省略可能。
   * `hash` も同じ理由で省略できる。
   */
  nextCursor?: string | null;
  /** Whether content remains beyond what was returned. （今回返された部分より後に、続きの内容があるかどうか。） */
  hasMore?: boolean;
}

export interface DaemonWorkspaceFileBytes {
  kind: 'file_bytes';
  path: string;
  offset: number;
  sizeBytes: number;
  returnedBytes: number;
  truncated: boolean;
  contentBase64: string;
  hash?: DaemonContentHash;
}

interface DaemonWorkspaceFileWriteRequestBase {
  path: string;
  content: string;
  bom?: boolean;
  encoding?: string;
  lineEnding?: 'crlf' | 'lf';
}

export type DaemonWorkspaceFileWriteRequest =
  | (DaemonWorkspaceFileWriteRequestBase & {
      mode: 'create';
      expectedHash?: DaemonContentHash;
    })
  | (DaemonWorkspaceFileWriteRequestBase & {
      mode: 'replace';
      expectedHash: DaemonContentHash;
    });

export interface DaemonWorkspaceFileEditRequest {
  path: string;
  oldText: string;
  newText: string;
  expectedHash: DaemonContentHash;
}

export interface DaemonWorkspaceFileWriteResult {
  kind: 'file_write';
  path: string;
  mode: 'create' | 'replace';
  created: boolean;
  sizeBytes: number;
  hash: DaemonContentHash;
  encoding: string;
  bom: boolean;
  lineEnding: 'crlf' | 'lf';
  matchedIgnore: 'file' | 'directory' | null;
}

export interface DaemonWorkspaceFileEditResult {
  kind: 'file_edit';
  path: string;
  replacements: 1;
  sizeBytes: number;
  hash: DaemonContentHash;
  encoding: string;
  bom: boolean;
  lineEnding: 'crlf' | 'lf';
  matchedIgnore: 'file' | 'directory' | null;
}

/**
 * Binary file upload request. The bytes are sent as
 * `application/octet-stream`; `path` is the target relative to the workspace
 * root. Uploads never overwrite — an occupied name is auto-numbered by the
 * daemon, and the returned `path` is the final server-confirmed name.
 *
 * 日本語
 * バイナリファイルのアップロード要求。バイト列は `application/octet-stream` で送る。
 * `path` はワークスペースルートを基準とした保存先の相対パス。
 * 既存のファイルは上書きしない。同名のファイルがあるとデーモンが自動で連番を付け、応答の `path` にサーバーが確定したパスを返す。
 */
export interface DaemonWorkspaceFileUploadRequest {
  path: string;
  data: ArrayBuffer | Uint8Array | Blob;
  signal?: AbortSignal;
  /** Omitted inherits the client's default; `0` disables the timeout. （省略時はクライアントの既定値を使用し、`0` でタイムアウトを無効にする。） */
  timeoutMs?: number;
  /**
   * Browser-only upload progress. Requesting progress where
   * `XMLHttpRequest` is unavailable throws before sending.
   *
   * 日本語
   * ブラウザー専用のアップロード進捗通知。`XMLHttpRequest` が利用できない環境で進捗通知を要求すると、送信前に例外が発生する。
   */
  onProgress?: (event: { loaded: number; total: number }) => void;
}

export interface DaemonWorkspaceFileUploadResult {
  kind: 'file_upload';
  path: string;
  sizeBytes: number;
  hash: DaemonContentHash;
}

/**
 * Subagent CRUD types. `agentType` on the wire is
 * the `name` field from the agent's frontmatter (case-insensitive);
 * `level` distinguishes project-/user-/builtin-/extension-level
 * registrations. Built-in / extension agents are read-only — POST and
 * DELETE return 403 `agent_readonly`.
 *
 * 日本語
 * サブエージェントの CRUD 用の型。通信時の `agentType` はエージェントのフロントマターにある `name` に対応し、
 * 大文字と小文字を区別しない。`level` はプロジェクト、ユーザー、組み込み、拡張機能の各登録元を区別する。
 * 組み込みと拡張機能のエージェントは読み取り専用。POST と DELETE は 403 `agent_readonly` を返す。
 */
/**
 * Storage level for a subagent definition.
 *
 * `project` / `user` / `builtin` are the levels the `qwen serve`
 * daemon currently surfaces through `GET /workspace/agents` and the
 * per-`agentType` detail route.
 *
 * `extension` and `session` are present on the union for forward-
 * compat but the daemon does NOT return them today — the daemon-
 * scoped `SubagentManager` is constructed against a stub `Config`
 * whose `getActiveExtensions()` returns `[]` (extension plumbing has
 * no entry point through the workspace daemon yet) and session-level
 * subagents live in a runtime-only cache no CRUD route reads. SDK
 * consumers writing exhaustive switches over `DaemonAgentLevel`
 * should therefore include arms for both values but treat them as
 * unreachable on today's route surface — having them on the type
 * avoids a breaking SDK change when a future PR exposes either
 * source.
 *
 * 日本語
 * サブエージェント定義の保存レベル。
 * 現在の `qwen serve` デーモンが `GET /workspace/agents` と `agentType` ごとの詳細ルートで返すのは、`project`、`user`、`builtin`。
 * 将来の互換性を考慮して `extension` と `session` も共用体に含めているが、現在のデーモンは返さない。
 * デーモン単位の `SubagentManager` はスタブの `Config` を使い、その `getActiveExtensions()` は `[]` を返す。
 * ワークスペースのデーモンには拡張機能を受け取る入口がまだない。
 * セッション単位のサブエージェントはランタイム専用のキャッシュにあり、どの CRUD ルートもそのキャッシュを読まない。
 * SDK の利用側で `DaemonAgentLevel` を網羅的に処理する場合は両方の値に対応する分岐を用意する。
 * 現在のルートからその分岐に到達することはない。
 * 型にあらかじめ含めることで、将来どちらかの登録元を公開するときも SDK に破壊的変更は生じない。
 */
export type DaemonAgentLevel =
  | 'project'
  | 'user'
  | 'builtin'
  | 'extension'
  | 'session';

export interface DaemonWorkspaceAgentSummary {
  kind: 'agent';
  name: string;
  description: string;
  level: DaemonAgentLevel;
  isBuiltin: boolean;
  hasTools: boolean;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  color?: string;
  background?: boolean;
  approvalMode?: string;
  permissionMode?: string;
  maxTurns?: number;
  mcpServerNames?: string[];
  hookEvents?: string[];
  runConfig?: { max_time_minutes?: number; max_turns?: number };
  extensionName?: string;
  filePath?: string;
}

export interface DaemonWorkspaceAgentDetail
  extends DaemonWorkspaceAgentSummary {
  systemPrompt: string;
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
}

export interface DaemonWorkspaceAgentsStatus {
  v: 1;
  workspaceCwd: string;
  agents: DaemonWorkspaceAgentSummary[];
  errors?: DaemonStatusCell[];
}

/**
 * Body of `POST /workspace/agents`. The daemon translates `scope` into
 * the corresponding `SubagentLevel` (`workspace`→`project`,
 * `global`→`user`).
 *
 * 日本語
 * `POST /workspace/agents` の本文。デーモンは `scope` を対応する `SubagentLevel` に変換する（`workspace`→`project`、`global`→`user`）。
 */
export interface DaemonCreateAgentRequest {
  name: string;
  description: string;
  systemPrompt: string;
  scope: 'workspace' | 'global';
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  runConfig?: { max_time_minutes?: number; max_turns?: number };
  color?: string;
  approvalMode?: string;
  permissionMode?: string;
  maxTurns?: number;
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
  background?: boolean;
}

export interface DaemonGeneratedAgentContent {
  name: string;
  description: string;
  systemPrompt: string;
}

/** Stateless generation events emitted by the resolved workspace runtime. （解決済みのワークスペースランタイムが出力する、状態を保持しない生成イベント。） */
export type DaemonWorkspaceGenerationEvent = DaemonSessionGenerationEvent;

/**
 * Body of `POST /workspace/agents/:agentType`. `name` / `level` /
 * `filePath` / `isBuiltin` are intentionally omitted — agent type
 * comes from the URL, level is determined by the existing record, and
 * the other two are server-managed.
 *
 * 日本語
 * `POST /workspace/agents/:agentType` の本文。`name`、`level`、`filePath`、`isBuiltin` は受け取らない。
 * エージェント種別は URL から取得し、レベルは既存のレコードから決定する。残る 2 項目はサーバーが管理する。
 */
export interface DaemonUpdateAgentRequest {
  description?: string;
  systemPrompt?: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string | null;
  runConfig?: { max_time_minutes?: number; max_turns?: number };
  color?: string | null;
  approvalMode?: string | null;
  permissionMode?: string | null;
  maxTurns?: number | null;
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
  background?: boolean;
}

export interface DaemonAgentMutationResult {
  ok: true;
  agent: DaemonWorkspaceAgentDetail;
  /**
   * `true` when the daemon actually rewrote the agent definition;
   * `false` when the request was a no-op (every supplied field
   * already matched the existing record). The update route emits
   * the field on every response (introduced alongside the no-op
   * short-circuit); create responses currently omit it
   * because every successful create is a write — typed consumers
   * should treat `undefined` as `true` (the legacy contract). This
   * mirrors `DaemonWriteMemoryResult.changed`. Optional at the type
   * level for forward-compat with daemons that predate the field.
   *
   * 日本語
   * デーモンがエージェント定義を書き換えた場合は `true`、指定したすべての値が既存レコードと一致し変更を省略した場合は
   * `false`。更新ルートは、変更のない書き込みを省略するようになった時点から、すべての応答にこのフィールドを含める。
   * 作成に成功すると必ず書き込みが行われるため、現在の作成応答には含まれない。
   * 型を使う利用側は、従来の契約どおり `undefined` を `true` として扱う。`DaemonWriteMemoryResult.changed` と同じ挙動。
   * フィールド導入前のデーモンにも対応できるよう、型では省略可能。
   */
  changed?: boolean;
}

export type DaemonEnvKind =
  | 'runtime'
  | 'platform'
  | 'sandbox'
  | 'proxy'
  | 'env_var'
  | 'memory';

export interface DaemonEnvCell extends DaemonStatusCell {
  kind: DaemonEnvKind;
  name: string;
  present?: boolean;
  /** Non-sensitive value; ALWAYS omitted for kind='env_var'. （機密性のない値。kind='env_var' の場合は常に省略される。） */
  value?: string;
}

export interface DaemonWorkspaceEnvStatus {
  v: 1;
  workspaceCwd: string;
  initialized: true;
  acpChannelLive: boolean;
  cells: DaemonEnvCell[];
  errors?: DaemonStatusCell[];
}

export type DaemonPreflightKind =
  | 'node_version'
  | 'cli_entry'
  | 'workspace_dir'
  | 'ripgrep'
  | 'git'
  | 'npm'
  | 'auth'
  | 'mcp_discovery'
  | 'skills'
  | 'providers'
  | 'tool_registry'
  | 'egress';

export interface DaemonPreflightCell extends DaemonStatusCell {
  kind: DaemonPreflightKind;
  locality: 'daemon' | 'acp';
  detail?: Record<string, unknown>;
}

export interface DaemonWorkspacePreflightStatus {
  v: 1;
  workspaceCwd: string;
  initialized: true;
  acpChannelLive: boolean;
  cells: DaemonPreflightCell[];
  errors?: DaemonStatusCell[];
}

export interface DaemonWorkspaceToolStatus {
  name: string;
  displayName?: string;
  description?: string;
  enabled: boolean;
}

export interface DaemonWorkspaceToolsStatus {
  v: 1;
  workspaceCwd: string;
  initialized: true;
  acpChannelLive: boolean;
  tools: DaemonWorkspaceToolStatus[];
  errors?: DaemonStatusCell[];
}

export interface DaemonSessionContextStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  state: DaemonSessionState;
  recovery?: {
    kind:
      | 'clean'
      | 'interrupted_prompt'
      | 'interrupted_turn'
      | 'degraded_history';
    canContinue: boolean;
    cancellationConfirmationId?: string;
  };
}

export type DaemonContinueSessionResult =
  | {
      accepted: true;
      interruption: 'interrupted_prompt' | 'interrupted_turn';
      promptId: string;
      lastEventId: number;
      eventEpoch?: string;
    }
  | {
      accepted: false;
      interruption: 'none' | 'interrupted_prompt' | 'interrupted_turn';
    };

/** Local category estimates are independent of the reported totalTokens. （ローカルで算出するカテゴリ別の推定値は、報告された totalTokens とは独立している。） */
export interface DaemonContextCategoryBreakdown {
  systemPrompt: number;
  builtinTools: number;
  mcpTools: number;
  /** Instructions are separate when present; older producers combine them with memory. （指示を個別に取得できる場合は別に計上する。古い生成元ではメモリと合算する。） */
  instructionFiles?: number;
  memoryFiles: number;
  skills: number;
  /** Startup prelude outside the skill listing. Absent from older daemons. （起動時に読み込まれる内容のうち、スキル一覧に含まれない部分。古いデーモンでは省略される。） */
  startupContext?: number;
  /**
   * Independent conversation estimate after the startup prelude, never derived
   * from or capped by totalTokens. When `totalTokens` is 0
   * (no provider count yet: after a model switch, `/restore` or a resume) this
   * is a local estimate of the history rather than 0, so the rows include the
   * conversation. Older daemons report 0 there.
   *
   * 日本語
   * 起動時の前置きに続く会話部分の独立した推定値。totalTokens からの逆算も、それによる上限制限も行わない。
   * モデルの切り替え、`/restore`、セッションの再開直後など、プロバイダーからの集計値がまだなく `totalTokens` が 0
   * の場合も、履歴をローカルで推定するため、内訳に会話が含まれる。古いデーモンではこの場合に 0 を返す。
   */
  messages: number;
  /** @deprecated Legacy residual; accepted from old daemons but no longer emitted or displayed. */
  unattributed?: number;
  /** Cached prefix tokens; an annotation that overlaps categories. Absent from older daemons. （キャッシュ済みのプレフィックストークン数。カテゴリ別の集計と重複する参考値。古いデーモンでは省略される。） */
  cachedTokens?: number;
  freeSpace: number;
  autocompactBuffer: number;
}

export interface DaemonContextToolDetail {
  name: string;
  tokens: number;
}

export interface DaemonContextMemoryDetail {
  path: string;
  tokens: number;
  /**
   * Absolute on-disk path when the row maps to a file the context preview
   * can open: inside the session workspace, or a global memory file. Absent
   * for synthetic aggregates and instruction files outside that readable
   * scope (parent-directory or extension files). Absent from older daemons.
   *
   * 日本語
   * 行がコンテキストのプレビューで開けるファイルに対応するとき、そのディスク上の絶対パスを示す。
   * 対象はセッションのワークスペース内のファイルとグローバルメモリファイル。
   * 合算して作った行と、読み取り範囲外の指示ファイル（親ディレクトリ、拡張機能のファイル）では省略される。古いデーモンでも省略される。
   */
  absolutePath?: string;
}

export interface DaemonContextSkillDetail {
  name: string;
  tokens: number;
  loaded?: boolean;
  bodyTokens?: number;
}

export interface DaemonSessionContextUsage {
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  breakdown: DaemonContextCategoryBreakdown;
  builtinTools: DaemonContextToolDetail[];
  mcpTools: DaemonContextToolDetail[];
  instructionFiles?: DaemonContextMemoryDetail[];
  memoryFiles: DaemonContextMemoryDetail[];
  skills: DaemonContextSkillDetail[];
  isEstimated?: boolean;
  showDetails?: boolean;
}

export interface DaemonSessionContextUsageStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  /**
   * Stable workspace root the session was admitted under. Unlike
   * `workspaceCwd` (the live target dir, which moves when a session enters a
   * worktree or `cd`s into a subdirectory), this stays at the registered
   * workspace root, so a client can resolve the owning workspace for file
   * reads. Absent from older daemons.
   *
   * 日本語
   * セッションを受け入れたときに登録されていたワークスペースのルート。
   * 現在の対象ディレクトリを示す `workspaceCwd` は、セッションがワークツリーに入ったり、`cd`
   * でサブディレクトリに移動したりすると変わる。
   * この値は登録時のルートを保持するため、クライアントはファイルの読み取り先を所有するワークスペースを特定できる。
   * 古いデーモンでは省略される。
   */
  workspaceRoot?: string;
  usage: DaemonSessionContextUsage;
  formattedText: string;
}

export interface DaemonAvailableCommand {
  name: string;
  description?: string;
  input: { hint: string } | null;
  _meta?: Record<string, unknown> | null;
}

export interface DaemonSessionSupportedCommandsStatus {
  v: 1;
  sessionId: string;
  availableCommands: DaemonAvailableCommand[];
  availableSkills: string[];
  /** Whether Workflow is available for this session. （このセッションで Workflow が利用可能かどうか。） */
  workflowsEnabled?: boolean;
  workflowToolFeatures?: {
    sourceRef: boolean;
    agentStepId: boolean;
    workflowStepId: boolean;
    /** Whether `run-saved` reads `args` and `sourceRef` from the request. （`run-saved` がリクエストから `args` と `sourceRef` を読み取るかどうか。） */
    runSavedArgs?: boolean;
    /** Whether the `run-script` action exists. （`run-script` アクションが存在するかどうか。） */
    runScript?: boolean;
    /**
     * Whether the session's model may run named workflows only. The host's
     * own `run-saved`, `run-script`, `retry` and `rerun` are not restricted.
     *
     * 日本語
     * セッションのモデルが名前付きワークフローだけを実行できる設定かどうか。
     * ホスト自身の `run-saved`、`run-script`、`retry`、`rerun` は制限されない。
     */
    nameOnly?: boolean;
    /**
     * Whether `retry` and `rerun` accept a run restored from history
     * (`isHistorical`), such as one a daemon restart interrupted.
     *
     * 日本語
     * デーモンの再起動で中断された実行など、履歴から復元した実行（`isHistorical`）を `retry` と `rerun` が受け付けるかどうか。
     */
    retryHistorical?: boolean;
  };
  /** Reusable workflow definitions visible to this session. （このセッションから利用できる再利用可能なワークフロー定義。） */
  savedWorkflows?: Array<{
    name: string;
    /** `extension` definitions are named `<extension>:<workflow>`. （`extension` の定義名は `<extension>:<workflow>` の形式。） */
    source: 'project' | 'user' | 'extension';
  }>;
}

/** Parsed `export const meta` contract of a saved workflow script. （保存済みワークフロースクリプトの `export const meta` を解析した結果。） */
export interface DaemonSavedWorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

/** One saved workflow definition, resolved and read for display. （表示用に名前を解決して読み込んだ保存済みワークフロー定義 1 件。） */
export interface DaemonSessionSavedWorkflowDetail {
  v: 1;
  sessionId: string;
  name: string;
  source: 'project' | 'user' | 'extension';
  /** Absolute path of the `.js` file the definition was read from. （定義の読み込み元となった `.js` ファイルの絶対パス。） */
  scriptPath: string;
  /** Full script source, `export const meta` included. （`export const meta` を含むスクリプトのソース全文。） */
  script: string;
  /** Parsed meta block, or null when the script declares none or it is malformed. （解析済みの meta ブロック。スクリプトに宣言がない場合、または形式が不正な場合は null。） */
  meta: DaemonSavedWorkflowMeta | null;
  /** Why `meta` is null although a meta block is present. （meta ブロックがあるにもかかわらず `meta` が null である理由。） */
  metaError?: string;
}

/**
 * Response for `GET /session/:id/saved-workflows/:name`. `workflow` is null
 * when the name is unknown or Workflow controls are unavailable for the
 * session (untrusted workspace) — the same shape on every transport.
 *
 * 日本語
 * `GET /session/:id/saved-workflows/:name` の応答。
 * 名前が不明な場合や、ワークスペースが信頼されておらずセッションで Workflow の操作を利用できない場合、`workflow` は
 * null になる。
 * どのトランスポートでも同じ形式を返す。
 */
export interface DaemonSessionSavedWorkflowStatus {
  v: 1;
  sessionId: string;
  name: string;
  workflow: DaemonSessionSavedWorkflowDetail | null;
}

export type DaemonSessionTaskLifecycleStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type DaemonSessionProcessTaskLifecycleStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DaemonSessionAgentTaskStatus {
  kind: 'agent';
  id: string;
  label: string;
  description: string;
  status: DaemonSessionTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  subagentType?: string;
  isBackgrounded: boolean;
  error?: string;
  resumeBlockedReason?: string;
  stats?: { totalTokens: number; toolUses: number; durationMs: number };
  recentActivities?: Array<{ name: string; description: string; at: number }>;
  prompt?: string;
  /** Tool call in the parent session that launched this agent. （このエージェントを起動した、親セッション内のツール呼び出し。） */
  toolUseId?: string;
  /**
   * `id` of the agent task that spawned this one. Absent for agents
   * launched by the top-level session. Sub-agents may spawn sub-agents
   * (bounded by `maxSubagentDepth`); clients render the roster as a tree
   * by correlating this against sibling `id`s.
   *
   * 日本語
   * このエージェントを起動した親エージェントのタスクの `id`。最上位のセッションから直接起動した場合は省略する。
   * サブエージェントも `maxSubagentDepth` の範囲で別のサブエージェントを起動できる。
   * クライアントはこの値を一覧にあるほかのタスクの `id` と照合し、親子関係をツリー表示する。
   */
  parentAgentId?: string;
  /**
   * Display name (`subagentType`) of the spawning agent, captured at
   * registration time so it survives the parent's eviction from the
   * registry. Display-only.
   *
   * 日本語
   * このエージェントを起動した親エージェントの表示名（`subagentType`）。
   * 親がレジストリから削除された後も表示できるよう、登録時に記録する。表示専用。
   */
  parentName?: string;
  /** Launch depth (0-based; 0 = spawned by the top-level session). （起動時の階層の深さ。0 始まりで、最上位のセッションから直接起動した場合は 0。） */
  depth?: number;
}

export interface DaemonSessionShellTaskStatus {
  kind: 'shell';
  id: string;
  label: string;
  description: string;
  status: DaemonSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  command: string;
  cwd: string;
  pid?: number;
  exitCode?: number;
  error?: string;
}

export interface DaemonSessionMonitorTaskStatus {
  kind: 'monitor';
  id: string;
  label: string;
  description: string;
  status: DaemonSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  command: string;
  pid?: number;
  eventCount: number;
  lastEventTime: number;
  droppedLines: number;
  exitCode?: number;
  error?: string;
  ownerAgentId?: string;
  toolUseId?: string;
}

export interface DaemonWorkflowPhaseVisit {
  id: string;
  index: number;
  title: string;
  startedAt: number;
  endedAt?: number;
}

/** A phase the script declares in `meta.phases`, reached or not. （スクリプトが `meta.phases` に宣言したフェーズ。実行がまだ到達していないものも含む。） */
export interface DaemonWorkflowPlannedPhase {
  title: string;
  detail?: string;
}

export type DaemonWorkflowDispatchStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'cached';

export interface DaemonWorkflowDispatchStatusEntry {
  stepId?: string;
  workflowCallId?: string;
  id: string;
  phaseVisitId: string | null;
  label: string;
  prompt: string;
  subagentId?: string;
  status: DaemonWorkflowDispatchStatus;
  dependsOn: string[];
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

export interface DaemonWorkflowApprovalStatusEntry {
  approvalId: string;
  subagentId: string;
  name: string;
  description: string;
  at: number;
}

interface DaemonWorkflowEventBase {
  id: string;
  at: number;
}

export type DaemonWorkflowEvent =
  | (DaemonWorkflowEventBase & {
      type: 'phase-started';
      phaseVisitId: string;
      title: string;
    })
  | (DaemonWorkflowEventBase & {
      type: 'phase-completed';
      phaseVisitId: string;
    })
  | (DaemonWorkflowEventBase & {
      type:
        | 'dispatch-queued'
        | 'dispatch-started'
        | 'dispatch-completed'
        | 'dispatch-cancelled'
        | 'dispatch-cached';
      dispatchId: string;
    })
  | (DaemonWorkflowEventBase & {
      type: 'dispatch-failed';
      dispatchId: string;
      error: string;
    })
  | (DaemonWorkflowEventBase & { type: 'log'; message: string })
  | (DaemonWorkflowEventBase & {
      type: 'approval-requested' | 'approval-settled';
      name: string;
      dispatchId?: string;
    })
  | (DaemonWorkflowEventBase & {
      type: 'workflow-completed' | 'workflow-cancelled';
    })
  | (DaemonWorkflowEventBase & {
      type: 'workflow-failed';
      error: string;
    });

/**
 * A workflow run's large-run flag: the first size threshold it crossed. Mirrors
 * the daemon's `ServeWorkflowSizeWarning`.
 *
 * 日本語
 * ワークフロー実行が大規模になったことを示すフラグ。最初に超えた規模のしきい値を記録する。
 * デーモンの `ServeWorkflowSizeWarning` に対応する。
 */
export interface DaemonWorkflowSizeWarning {
  axis: 'agents' | 'tokens';
  /** Dispatches issued by the run, excluding journal replays. （この実行が発行したディスパッチの数。ジャーナルからの再生は除く。） */
  scheduledAgents: number;
  totalTokens: number;
  projectedTokens: number;
  agentCap: number;
  tokenCap: number;
  /** Whether the agent threshold came from the size guideline setting. （エージェント数のしきい値が規模の目安を定めた設定に由来するかどうか。） */
  capFromGuideline: boolean;
  at: number;
}

export interface DaemonWorkflowCallTrace {
  id: string;
  stepId?: string;
  workflowName?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt?: number;
  error?: string;
}

/**
 * Start input for the `run-saved` and `run-script` workflow actions. The
 * control actions ignore it: a retry or rerun replays the original run's own
 * `args` and `sourceRef`. Mirrors the daemon's `ServeWorkflowActionInput`.
 *
 * 日本語
 * ワークフローの `run-saved` と `run-script` の開始時の入力。制御操作はこの入力を使わない。
 * 再試行・再実行では元の実行の `args` と `sourceRef` を再利用する。デーモンの `ServeWorkflowActionInput` に対応する。
 */
export interface DaemonWorkflowActionInput {
  /** Bound to the script's `args` global; any JSON value. （スクリプトのグローバル変数 `args` に渡す値。任意の JSON 値を指定できる。） */
  args?: unknown;
  /** The caller's own definition id and revision, recorded on the run. （呼び出し元が管理する定義 ID とリビジョン。実行の記録に保存する。） */
  sourceRef?: { id: string; revision: string };
  /** `run-script` only: the script source to run. （`run-script` のみ。実行するスクリプトのソース。） */
  script?: string;
}

export interface DaemonSessionWorkflowTaskStatus {
  sourceRef?: { id: string; revision: string };
  workflowCalls?: DaemonWorkflowCallTrace[];
  workflowCallsTruncated?: boolean;
  kind: 'workflow';
  id: string;
  /** Tool call in the parent session that launched this workflow. （このワークフローを起動した親セッションのツール呼び出し。） */
  toolUseId?: string;
  /** Chat that owns the dispatch transcripts, including project-wide history. （ディスパッチの会話記録を所有するチャット。プロジェクト全体の履歴で表示する記録も含む。） */
  parentSessionId?: string;
  /** Saved workflow definition name, when this run came from one. （保存済みのワークフロー定義から開始した場合の定義名。） */
  workflowName?: string;
  /**
   * Restored from the project snapshot store. `pause` and `resume` do not
   * apply; `delete-history` does, and so do `retry` and `rerun` when
   * `workflowToolFeatures.retryHistorical` is reported.
   *
   * 日本語
   * プロジェクトのスナップショットストアから復元した実行。`pause` と `resume` は適用できない。
   * `delete-history` は利用でき、`workflowToolFeatures.retryHistorical` が報告されていれば `retry` と `rerun`
   * も利用できる。
   */
  isHistorical?: boolean;
  /**
   * The run was launched with `args` too large for its snapshot to keep. It
   * is one reason for {@link argsUnavailable}, reported separately so a
   * client can say which.
   *
   * 日本語
   * 開始時の `args` が大きすぎて実行のスナップショットに保存できなかったことを示す。
   * {@link argsUnavailable} となる理由の一つで、クライアントが理由を明示できるよう個別に報告する。
   */
  argsOmitted?: true;
  /**
   * The run cannot be retried or rerun from history because its history does
   * not have the `args` to start it with: they were too large to keep
   * (`argsOmitted`), or the snapshot predates keeping them at all and so
   * cannot say whether the run had any. Offer neither action when this is
   * set -- the daemon answers both with `workflow_args_unavailable`.
   *
   * 日本語
   * 開始に必要な `args` が履歴にないため、その履歴から実行を再試行・再実行できない。
   * 引数が大きすぎて保存できなかった（`argsOmitted`）か、スナップショットが引数保存への対応前のもので、
   * 引数があったかどうかも分からない。この値が設定されている場合は、どちらの操作も提示しない。
   * デーモンはいずれにも `workflow_args_unavailable` を返す。
   */
  argsUnavailable?: true;
  sourceRunId?: string;
  startMode?: 'retry' | 'rerun';
  label: string;
  description: string;
  status: DaemonSessionTaskLifecycleStatus | 'pausing';
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  isBackgrounded: boolean;
  currentPhase: string | null;
  phaseVisits: DaemonWorkflowPhaseVisit[];
  /**
   * The phases the script declares in `meta.phases`, in order. Present from
   * the start of the run, so a client can show phases the script has not
   * reached yet; absent when the script declares none, and on daemons that
   * predate the field.
   *
   * 日本語
   * スクリプトが `meta.phases` に宣言した順のフェーズ一覧。
   * 実行開始時から取得でき、まだ到達していないフェーズもクライアントに表示できる。
   * スクリプトにフェーズ宣言がない場合と、このフィールドに対応する前のデーモンでは省略する。
   */
  plannedPhases?: DaemonWorkflowPlannedPhase[];
  dispatches: DaemonWorkflowDispatchStatusEntry[];
  agentsDispatched: number;
  agentsCompleted: number;
  /** Calls re-run from a prior failed or interrupted attempt. （以前に失敗または中断した試行から再実行した呼び出し。） */
  agentsRespawned?: number;
  /** Present once the run crossed a large-run threshold. （実行が大規模と判定されるしきい値を超えた時点から返す。） */
  sizeWarning?: DaemonWorkflowSizeWarning;
  tokensSpent: number;
  tokenBudgetTotal: number | null;
  recentLogs: string[];
  /** Ordered runtime facts; absent for snapshots created before event tracing. （実行時に発生した事象を順に記録したもの。イベント追跡の導入前に作成したスナップショットでは省略する。） */
  events?: DaemonWorkflowEvent[];
  pendingApprovalCount: number;
  pendingApprovals?: DaemonWorkflowApprovalStatusEntry[];
  error?: string;
}

export interface DaemonSessionScheduledTaskStatus {
  id: string;
  /** 'cron' for session-scoped cron_create jobs, 'wakeup' for self-paced loop_wakeup. （セッション単位の cron_create ジョブは 'cron'、自ら次の起動を予約する loop_wakeup は 'wakeup'。） */
  source: 'cron' | 'wakeup';
  cronExpr: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  expiresAt: number | null;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  gate?: string;
  /** False when the owning session's scheduler has been disabled. （このジョブを所有するセッションのスケジューラーを無効にした場合は false。） */
  enabled?: boolean;
}

export type DaemonSessionCancelableTaskKind =
  | DaemonSessionTaskWithWorkflowStatus['kind']
  | 'cron';

export type DaemonSessionTaskStatus =
  | DaemonSessionAgentTaskStatus
  | DaemonSessionShellTaskStatus
  | DaemonSessionMonitorTaskStatus;

export type DaemonSessionTaskWithWorkflowStatus =
  | DaemonSessionTaskStatus
  | DaemonSessionWorkflowTaskStatus;

export interface DaemonSessionTasksStatus {
  v: 1;
  sessionId: string;
  now: number;
  tasks: DaemonSessionTaskStatus[];
  /** Present when requested with `includeSubSessions`. （`includeSubSessions` を指定して要求した場合に返す。） */
  subSessions?: DaemonSessionSubSessionTaskStatus[];
  /** Active in-memory session-scoped cron jobs and pending loop wakeups. （メモリ内で有効なセッション単位の cron ジョブと、実行待ちのループの起動予約。） */
  scheduledTasks?: DaemonSessionScheduledTaskStatus[];
}

/**
 * A `sent` launch whose result the daemon reports back to this session:
 * a person's send from its page, or the model's `create_sub_session`.
 * Kept in daemon memory, so a daemon restart forgets it.
 *
 * 日本語
 * デーモンが結果をこのセッションに返す `sent` の起動記録。
 * ユーザーがセッションのページから送信した場合と、モデルが `create_sub_session` を呼んだ場合がある。
 * デーモンのメモリに保持するため、再起動すると失われる。
 */
export interface DaemonSessionSubSessionTaskStatus {
  kind: 'session';
  /** The completion's task id. （完了通知に対応するタスク ID。） */
  id: string;
  /** The session the message went to. （メッセージを送信した先のセッション。） */
  sessionId: string;
  workspaceCwd: string;
  label: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  /** A person sent it from the session page, not the session's model. （モデルによる自動送信と区別し、ユーザー自身がセッションのページから送信したことを示す。） */
  byPerson: boolean;
  /**
   * The target is waiting on a permission or a question. Absent from daemons
   * that predate it.
   *
   * 日本語
   * 送信先が権限の承認または質問への回答を待っていることを示す。このフィールドに対応する前のデーモンでは省略する。
   */
  waitingForInput?: boolean;
}

/**
 * On-demand detail for one shell task. `memoryBytes` is the resident memory
 * of the shell's process tree (shared pages counted once per process);
 * `outputTail` is the last few KB of the captured stdout/stderr.
 *
 * 日本語
 * 必要に応じて取得するシェルタスク 1 件の詳細。
 * `memoryBytes` はシェルのプロセスツリーの常駐メモリ量で、共有ページはプロセスごとに 1 回ずつ数える。
 * `outputTail` は取得した標準出力・標準エラー出力の末尾数 KB。
 */
export interface DaemonSessionShellTaskRuntime {
  memoryBytes?: number;
  outputBytes?: number;
  outputModifiedAt?: number;
  outputTail?: string;
  outputTailTruncated?: boolean;
  outputError?: string;
}

export interface DaemonSessionTaskRuntimeStatus {
  v: 1;
  sessionId: string;
  taskId: string;
  /** Null when the task is unknown/evicted or is not a shell task. （タスクが不明、記録がすでに削除された、またはシェルタスク以外である場合は null。） */
  runtime: DaemonSessionShellTaskRuntime | null;
}

export interface DaemonSessionAgentsStatus {
  v: 1;
  sessionId: string;
  now: number;
  tasks: DaemonSessionAgentTaskStatus[];
}

export interface DaemonAgentTraceNode {
  agentId: string;
  agentType: string;
  description: string;
  parentSessionId: string;
  parentAgentId: string | null;
  rootAgentId: string;
  toolUseId?: string;
  depth?: number;
  status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  createdAt: string;
  lastUpdatedAt?: string;
  lastError?: string;
  lineageState: 'complete' | 'orphaned' | 'cycle';
}

export interface DaemonAgentTrace {
  v: 1;
  sessionId: string;
  nodes: DaemonAgentTraceNode[];
  rootAgentIds: string[];
  warnings: string[];
}

export interface DaemonSessionWorkflowTasksStatus {
  v: 1;
  sessionId: string;
  now: number;
  tasks: DaemonSessionTaskWithWorkflowStatus[];
  /** Active in-memory session-scoped cron jobs and pending loop wakeups. （メモリ内で有効なセッション単位の cron ジョブと、実行待ちのループの起動予約。） */
  scheduledTasks?: DaemonSessionScheduledTaskStatus[];
}

export interface DaemonLspServerStatus {
  name: string;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'READY' | 'FAILED';
  languages: string[];
  transport?: string;
  command?: string;
  error?: string;
}

export interface DaemonSessionLspStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  enabled: boolean;
  configuredServers: number;
  readyServers: number;
  failedServers: number;
  inProgressServers: number;
  notStartedServers: number;
  statusUnavailable?: true;
  initializationError?: string;
  servers: DaemonLspServerStatus[];
}

export interface DaemonSessionStatsModelMetrics {
  api: {
    totalRequests: number;
    totalErrors: number;
    totalLatencyMs: number;
  };
  tokens: {
    prompt: number;
    /** Provider-reported candidate tokens; may already include reasoning. （プロバイダーが報告した候補出力のトークン数。推論トークンをすでに含む場合がある。） */
    candidates: number;
    /** Prompt plus all generated output, with reasoning counted once. （プロンプトと生成出力全体の合計トークン数。推論トークンは 1 回だけ数える。） */
    total: number;
    cached: number;
    /** Reasoning tokens, shown as a subset of generated output. （生成出力の内数として表示する推論トークン数。） */
    thoughts: number;
  };
  /** Streaming timing; absent until a streamed request records its TTFT. （ストリーミングの所要時間。ストリーミング要求で最初のトークンまでの時間（TTFT）が初めて記録されるまで省略する。） */
  generation?: {
    /** Streamed requests with a recorded time to first token. （最初のトークンまでの時間を記録したストリーミング要求の数。） */
    timedRequests: number;
    totalTtftMs: number;
    /**
     * Time from the first to the last visible output, summed over requests
     * whose window is at least 100 ms. With `totalThroughputOutputTokens` it
     * gives the generation-window rate that clients before
     * `totalOutputSpeedDurationMs` show.
     *
     * 日本語
     * 表示可能な最初の出力から最後の出力までの時間の合計。この区間が 100 ms 以上の要求だけを集計する。
     * `totalOutputSpeedDurationMs` に対応する前のクライアントは、この値と `totalThroughputOutputTokens`
     * から生成中の出力速度を算出して表示する。
     */
    totalGenerationDurationMs: number;
    /** Output tokens of the requests in `totalGenerationDurationMs`. （`totalGenerationDurationMs` の集計対象となった要求の出力トークン数。） */
    totalThroughputOutputTokens: number;
    /**
     * Time from the first to the last visible output, summed over every timed
     * request like `totalTtftMs`. Absent from older daemons.
     *
     * 日本語
     * 表示可能な最初の出力から最後の出力までの時間の合計。`totalTtftMs` と同様に、計測したすべての要求を対象とする。
     * 古いデーモンでは省略する。
     */
    totalTimedGenerationDurationMs?: number;
    /**
     * Output tokens, reasoning counted once, of the timed requests that
     * reported any. Absent from older daemons.
     *
     * 日本語
     * 計測した要求のうち、出力トークン数が報告されたものの合計。推論トークンは 1 回だけ数える。古いデーモンでは省略する。
     */
    totalOutputSpeedTokens?: number;
    /**
     * TTFT plus generation time of the requests in `totalOutputSpeedTokens`:
     * output speed divides the tokens by it. Absent from older daemons.
     *
     * 日本語
     * `totalOutputSpeedTokens` の対象となる要求について、最初のトークンまでの時間（TTFT）と生成時間を合計したもの。
     * 出力速度はそのトークン数をこの時間で割って求める。古いデーモンでは省略する。
     */
    totalOutputSpeedDurationMs?: number;
  };
  /**
   * Most recent timed, non-internal responses (oldest first, at most 200).
   * Absent until a streamed response records its timing, and from older
   * daemons.
   *
   * 日本語
   * 計測済みの直近の応答を最大 200 件、古い順に保持する。内部応答は除く。
   * ストリーミング応答の所要時間を初めて記録するまでは省略する。古いデーモンでも省略する。
   */
  timingSamples?: Array<{
    /** Event time, epoch ms. （イベント発生時刻。エポックからの経過ミリ秒。） */
    at: number;
    ttftMs: number;
    /**
     * From the first to the last visible output. Output speed divides
     * `outputTokens` by `ttftMs + generationMs`; for a daemon without
     * `generation.totalOutputSpeedDurationMs`, by `generationMs` when it is at
     * least 100 ms.
     *
     * 日本語
     * 表示可能な最初の出力から最後の出力までの時間。出力速度は `outputTokens` を `ttftMs + generationMs` で割って求める。
     * `generation.totalOutputSpeedDurationMs` を持たないデーモンの場合は、`generationMs` が 100 ms
     * 以上のときにこの生成時間だけで割る。
     */
    generationMs: number;
    /** Reasoning counted once; older daemons sent the provider's count. （推論トークンを 1 回だけ数えた出力トークン数。古いデーモンはプロバイダーが報告した数をそのまま返していた。） */
    outputTokens: number;
    /** Subagent that issued the request; absent for the main conversation. （要求を発行したサブエージェント。メインの会話では省略する。） */
    source?: string;
  }>;
  /** Failed API calls; absent until the first failure, and from older daemons. （失敗した API 呼び出し。最初の失敗までは省略する。古いデーモンでも省略する。） */
  failures?: {
    /** Count per HTTP status code, else error type, else `unknown`. （HTTP ステータスコード別の件数。ステータスコードがなければエラー種別別に数え、それもなければ `unknown` に集計する。） */
    byKind: Record<string, number>;
    /** Most recent failures, oldest first, at most 50. （直近の失敗を最大 50 件、古い順に保持する。） */
    recent: Array<{ at: number; kind: string; source?: string }>;
  };
}

export interface DaemonSessionStatsToolByName {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  decisions: {
    accept: number;
    reject: number;
    modify: number;
    auto_accept: number;
  };
}

export interface DaemonSessionStatsSkillByName {
  count: number;
  success: number;
  fail: number;
}

/** One subagent invocation's token consumption, with readable labels. （1 回のサブエージェント呼び出しのトークン消費量。表示用のラベルを含む。） */
export interface DaemonSessionStatsSource {
  /** Unique invocation id of the subagent. （サブエージェントの呼び出しを一意に識別する ID。） */
  id: string;
  /** Agent type name (e.g. "general-purpose"). （エージェント種別名（例："general-purpose"）。） */
  type: string;
  /** Business/task name for this invocation. （この呼び出しの業務名またはタスク名。） */
  name: string;
  tokens: DaemonSessionStatsModelMetrics['tokens'];
}

/** Returned from `GET /session/:id/stats`. （`GET /session/:id/stats` の応答。） */
export interface DaemonSessionStatsStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  sessionStartTimeMs: number;
  durationMs: number;
  promptCount: number;
  models: Record<string, DaemonSessionStatsModelMetrics>;
  /**
   * Per-subagent-invocation token totals, sorted by total tokens desc.
   * `main` conversation calls are excluded — they are the aggregate remainder.
   *
   * 日本語
   * サブエージェントの呼び出しごとのトークン数を合計の降順で返す。`main` の会話による呼び出し分は含めない。
   * その分は全体の集計値からサブエージェント分を差し引いた残りにあたる。
   */
  sources?: DaemonSessionStatsSource[];
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    totalDurationMs: number;
    byName: Record<string, DaemonSessionStatsToolByName>;
  };
  files: {
    totalLinesAdded: number;
    totalLinesRemoved: number;
  };
  skills?: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    byName: Record<string, DaemonSessionStatsSkillByName>;
  };
}

/**
 * Summary window the usage dashboard aggregates over (UI: Today / 7D / 30D).
 * `week` = trailing 7 days, `month` = trailing 30 days. Mirrors the subset of
 * core's `TimeRange` the route accepts.
 *
 * 日本語
 * 使用状況ダッシュボードの集計期間（画面では「今日」「7 日」「30 日」）。`week` は直近 7 日間、`month` は直近 30 日間。
 * Core の `TimeRange` のうち、このルートが受け付ける値に対応する。
 */
export type DaemonUsageRange = 'today' | 'week' | 'month';

/**
 * Flattened summary totals for the usage dashboard hero + breakdown tiles.
 * Mirrors core's `UsageDashboardTotals`.
 *
 * 日本語
 * 使用状況ダッシュボードの主要指標と内訳の表示に使う合計値を、フラットな構造でまとめたもの。Core の `UsageDashboardTotals` に対応する。
 */
export interface DaemonUsageDashboardTotals {
  totalTokens: number;
  inputTokens: number;
  /** Output tokens with reasoning counted once, so input + output = total. （推論分を 1 回だけ数えた出力トークン数。入力と出力の和が総トークン数になる。） */
  outputTokens: number;
  cachedTokens: number;
  /** Raw reasoning count; most providers already include it in outputTokens. （報告された推論トークン数。ほとんどのプロバイダーでは outputTokens にすでに含まれる。） */
  thoughtsTokens: number;
  requests: number;
  sessions: number;
  toolCalls: number;
  linesAdded: number;
  linesRemoved: number;
  /** cachedTokens / inputTokens as a 0..1 fraction (0 when there is no input). （cachedTokens / inputTokens を 0～1 の割合で表す。入力がない場合は 0。） */
  cacheReadRate: number;
}

/** One model's token share of the range. Mirrors core's `UsageModelShare`. （対象期間の総トークン数に占めるモデル 1 つの割合。Core の `UsageModelShare` に対応する。） */
export interface DaemonUsageModelShare {
  model: string;
  totalTokens: number;
  /** cachedTokens / inputTokens, 0..1. （cachedTokens / inputTokens の値。範囲は 0～1。） */
  cacheReadRate: number;
  /** totalTokens / range total, 0..1. （totalTokens を対象期間の総トークン数で割った値。範囲は 0～1。） */
  share: number;
}

/** One skill's invocation count over the range. Mirrors `UsageSkillCall`. （対象期間のスキルごとの呼び出し回数。`UsageSkillCall` に対応する。） */
export interface DaemonUsageSkillCall {
  name: string;
  count: number;
}

/** Tokens plus distinct active-session counts for daily charts. Mirrors `UsageDailyPoint`. （日別グラフに使うトークン数と、重複を除いたアクティブセッション数。`UsageDailyPoint` に対応する。） */
export interface DaemonUsageDailyPoint {
  date: string;
  tokens: number;
  /** Distinct `sessionId`s from ended non-supplement records and ledger rows on this date. （その日に終了した補足分以外のレコードと、その日の台帳の行に含まれる `sessionId` を重複を除いて数える。） */
  sessions: number;
}

/** One heatmap cell: tokens (intensity) + cache rate. Mirrors `UsageHeatmapDay`. （ヒートマップの 1 セル。トークン数を色の濃淡で示し、キャッシュ率も含む。`UsageHeatmapDay` に対応する。） */
export interface DaemonUsageHeatmapDay {
  tokens: number;
  /** cachedTokens / inputTokens for that day, 0..1. （その日の cachedTokens / inputTokens の値。範囲は 0～1。） */
  cacheReadRate: number;
}

/**
 * Returned from `GET /usage/dashboard`. Aggregate local token usage across all
 * projects, powering the Daemon Status "统计 / Usage" tab. Mirrors core's
 * `UsageDashboard`.
 *
 * 日本語
 * `GET /usage/dashboard` の応答。すべてのプロジェクトにわたるローカルのトークン使用量を集計し、
 * デーモンのステータス画面の使用状況タブ（「统计 / Usage」）に表示する。Core の `UsageDashboard` に対応する。
 */
export interface DaemonUsageDashboard {
  generatedAt: string;
  /** The window `summary` covers; the heatmap below is always ~6 months. （`summary` の集計期間。下のヒートマップの対象は常に約 6 か月間。） */
  range: DaemonUsageRange;
  summary: DaemonUsageDashboardTotals;
  /** Per-model token share for the range, sorted by tokens desc. （対象期間のモデル別のトークン割合。トークン数の降順。） */
  models: DaemonUsageModelShare[];
  /** Skill invocations for the range, sorted by count desc. （対象期間のスキルの呼び出し回数。回数の降順。） */
  skills: DaemonUsageSkillCall[];
  /** Per-day tokens + distinct active-session counts across the range window. （対象期間の日別トークン数と、日ごとに重複を除いたアクティブセッション数。） */
  daily: DaemonUsageDailyPoint[];
  /** Per-day cells keyed by local `YYYY-MM-DD`, trailing `heatmapDays`. （直近 `heatmapDays` 日分の日別セル。現地時間の日付 `YYYY-MM-DD` をキーとする。） */
  heatmap: Record<string, DaemonUsageHeatmapDay>;
  heatmapDays: number;
}

/** Returned from `POST /session/:id/model`. ACP currently allows an opaque body. （`POST /session/:id/model` の応答。現在の ACP は、本文の内部構造を規定しない。） */
export interface SetModelResult {
  [key: string]: unknown;
}

/** Returned from `POST /session/:id/feedback`. （`POST /session/:id/feedback` の応答。） */
export interface RateSessionTurnResult {
  /**
   * False when the session workspace's `ui.enableUserFeedback` setting
   * suppresses collection; true once the event reached the session's
   * telemetry logger. RUM delivery itself remains best-effort and is
   * additionally gated by the usage-statistics opt-in.
   *
   * 日本語
   * セッションのワークスペース設定 `ui.enableUserFeedback` で収集が無効なら false。
   * イベントがセッションのテレメトリロガーに届くと true。
   * RUM への配信自体はベストエフォートで、使用統計の送信にも同意している必要がある。
   */
  recorded: boolean;
}

/** Creation-only selection; does not change shared defaults or later session behavior. （作成時だけ適用する選択。共有の既定値や、その後のセッションの動作には影響しない。） */
export interface SessionStartupConfig {
  modelServiceId: string;
  reasoningEffort?: ReasoningSelection;
}

/** Confirmed state after startup preparation, not a lifetime policy. （起動準備を終えた時点で確認した状態。セッション存続中のポリシーを定めるものではない。） */
export interface SessionStartupConfigApplied extends SessionStartupConfig {
  effectiveReasoning?:
    | {
        state: 'enabled';
        effort?: Exclude<ReasoningSelection, 'default' | 'none'>;
      }
    | { state: 'disabled' }
    | { state: 'provider-default' };
}

/** Returned from `POST /session/:id/config-option`. （`POST /session/:id/config-option` の応答。） */
export const DAEMON_REASONING_SELECTIONS = [
  'none',
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningSelection = (typeof DAEMON_REASONING_SELECTIONS)[number];

export interface DaemonSessionConfigOptionResult {
  configOptions: unknown[];
  /** For workflow_mode, confirms session persistence; reasoning_effort retains settings persistence semantics. （workflow_mode の場合はセッションに永続化したことを示す。reasoning_effort は従来どおり設定への永続化を表す。） */
  persisted: boolean;
}

/** Returned from `POST /session/:id/language`. （`POST /session/:id/language` の応答。） */
export interface SetSessionLanguageResult {
  language: string;
  outputLanguage: string | null;
  refreshed: boolean;
}

/**
 * Returned from `POST /language` (capability `user_language_sync`). The
 * sessionless user-level sync succeeds with zero sessions; the `refresh`
 * summary reports the best-effort runtime fan-out.
 *
 * 日本語
 * `POST /language`（機能 `user_language_sync`）の応答。
 * このユーザー単位の同期はセッションに依存せず、セッションが 0 件でも成功する。
 * `refresh` は各ランタイムへの反映を試みた結果の集計である。
 */
export interface SetUserLanguageResult {
  language: string;
  /** Resolved output language, or `null` when `syncOutputLanguage` was false. （解決した出力言語。`syncOutputLanguage` が false の場合は `null`。） */
  outputLanguage: string | null;
  refresh: {
    /** Runtimes that applied the switch over a live channel. （接続中のチャネル経由で切り替えを適用したランタイムの数。） */
    runtimes: number;
    /** Sessions attempted (per-session failures are counted in `failed`). （更新を試みたセッションの数。セッション単位の失敗は `failed` に計上する。） */
    sessions: number;
    /** Session-level refresh failures plus failed runtimes. （セッション単位で更新に失敗した件数と、失敗したランタイムの数の合計。） */
    failed: number;
  };
}

/**
 * Closed enumeration of session approval modes the
 * daemon exposes via `POST /session/:id/approval-mode`. Mirrors core's
 * `ApprovalMode` enum — the drift detector test in
 * `packages/cli/src/acp-integration/approvalMode.test.ts` walks the
 * core enum and fails CI if any value is missing here.
 *
 * Order matters for diagnostic UIs that render the modes in the
 * advertised sequence.
 *
 * 日本語
 * デーモンが `POST /session/:id/approval-mode` で公開するセッションの承認モードを網羅する列挙値。
 * Core の `ApprovalMode` 列挙型に対応する。`packages/cli/src/acp-integration/approvalMode.test.ts` の整合性テストは
 * Core の列挙値をすべて調べ、ここにない値があれば CI を失敗させる。
 * 公開された順にモードを表示する診断画面があるため、並び順にも意味がある。
 */
export const DAEMON_APPROVAL_MODES = PERMISSION_MODES;
export type DaemonApprovalMode = PermissionMode;

/**
 * Result body of `POST /session/:id/approval-mode`. `previous` and
 * `mode` are typed as `string` (rather than `DaemonApprovalMode`) so
 * older SDK builds against a hypothetical future fifth mode literal
 * still parse — branch on the values you handle and treat the rest as
 * opaque. `persisted: true` indicates the change was also written to
 * `tools.approvalMode` in workspace settings (set via the route's
 * optional `persist: true` body flag).
 *
 * 日本語
 * `POST /session/:id/approval-mode` の応答本文。
 * 将来 5 つ目のモード値が追加されても古い SDK で解析できるよう、`previous` と `mode` は `DaemonApprovalMode` に限定せず
 * `string` 型にしている。呼び出し側は対応する値だけで分岐し、未知の値の意味を仮定しない。
 * `persisted: true` はワークスペース設定の `tools.approvalMode` にも変更を書き込んだことを示す。
 * 要求本文の省略可能な `persist: true` フラグで指定する。
 */
export interface DaemonApprovalModeResult {
  sessionId: string;
  planExecutionMode?: string;
  mode: string;
  previous: string;
  persisted: boolean;
}

/**
 * Result body of `POST /workspace/tools/:name/
 * enable`. The `enabled` flag echoes the requested state; daemon
 * always succeeds when the bridge has a `persistDisabledTools` hook
 * (production wires it). Already-registered tools in active sessions
 * are not retroactively unregistered — see `tool_toggled` event docs.
 *
 * 日本語
 * `POST /workspace/tools/:name/enable` の応答本文。`enabled` は要求された状態をそのまま返す。
 * ブリッジに `persistDisabledTools` フックがあればデーモンでの処理は常に成功する。
 * 本番構成ではこのフックが接続されている。実行中のセッションにすでに登録されたツールの登録を遡って解除することはない。
 * `tool_toggled` イベントの説明を参照。
 */
export interface DaemonToolToggleResult {
  toolName: string;
  enabled: boolean;
}

export type DaemonSkillToggleActivation =
  | 'applied'
  | 'deferred'
  | 'reconciling'
  | 'partial';

export type DaemonUserSkillActivation =
  | { state: 'enabled' }
  | { state: 'disabled'; mode?: 'hard' | 'default' };

export interface DaemonUserSkillsActivationResult {
  scope: 'user';
  state: 'enabled' | 'disabled';
  mode?: 'hard' | 'default';
  /** Queue disposition for this write, not effective Skill availability. （この書き込みを反映する処理のキュー上の扱いを示す。スキルが実際に利用可能かどうかは別に確認する。） */
  propagation: 'queued' | 'deferred' | 'not_required';
  results: Array<{ skillName: string; changed: boolean }>;
}

export interface DaemonSkillToggleMutationSkill {
  name: string;
  enabled: boolean;
}

export interface DaemonSkillToggleMutation {
  id: string;
  kind: 'skill_toggle';
  skills: DaemonSkillToggleMutationSkill[];
  activation: DaemonSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
}

export interface DaemonSkillToggleResult {
  skillName: string;
  enabled: boolean;
  changed: boolean;
  activation: DaemonSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
}

export interface DaemonSkillRefreshResult {
  sessionsRefreshed: number;
  sessionsFailed: number;
  configsRefreshed: number;
  configsFailed: number;
  reason: 'all';
}

/** Per-target error codes returned by older daemon versions. （古いバージョンのデーモンが対象ごとに返すエラーコード。） */
export type DaemonSkillBatchToggleErrorCode =
  | 'skill_not_found'
  | 'skill_not_toggleable'
  | 'skill_inactive_extension';

export interface DaemonSkillBatchToggleError {
  skillName: string;
  code: DaemonSkillBatchToggleErrorCode;
  error: string;
  reason?: 'not_user_invocable' | 'inactive_extension' | 'locked';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
}

export interface DaemonSkillBatchToggleResult {
  enabled: boolean;
  activation: DaemonSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
  results: DaemonSkillBatchToggleItem[];
  errors: DaemonSkillBatchToggleError[];
}

export interface DaemonSkillBatchToggleItem {
  skillName: string;
  enabled: boolean;
  changed: boolean;
}

export type DaemonSkillScope = 'workspace' | 'global';

export type DaemonSkillInstallSource =
  | { type: 'github'; url: string }
  | { type: 'folder'; path: string }
  | { type: 'zip'; contentBase64: string };

export interface DaemonSkillInstallRequest {
  name: string;
  scope: DaemonSkillScope;
  source: DaemonSkillInstallSource;
}

export type DaemonSkillConfigInstallRequest =
  | DaemonSkillInstallRequest
  | {
      name: string;
      scope: DaemonSkillScope;
      attemptId?: string;
      source: { type: 'zip-file'; path: string; sha256?: string };
    };

export interface DaemonSkillInstallOptions {
  signal?: AbortSignal;
  /** Native sources default to 130 seconds; 0 disables only the client timeout. （ネイティブのインストール元では既定値は 130 秒。0 を指定するとクライアント側のタイムアウトだけを無効にする。） */
  timeoutMs?: number;
}

export interface DaemonSkillArchiveInstallRequest
  extends Omit<DaemonWorkspaceFileUploadRequest, 'path'> {
  name: string;
  attemptId?: string;
}

export interface DaemonSkillArchiveInstallResult
  extends DaemonSkillMutationResult {
  attemptId: string;
  archiveSha256: string;
}

export interface DaemonSkillInstallAttempt {
  attemptId: string;
  scope: DaemonSkillScope;
  skillName: string;
  workspaceId: string;
  generationId?: number;
  state: 'running' | 'committed' | 'not_committed' | 'recovery_required';
  phase:
    | 'receiving'
    | 'copying'
    | 'waiting'
    | 'extracting'
    | 'publishing'
    | 'cleanup';
  archiveSha256?: string;
  result?: DaemonSkillMutationResult;
  error?: { code: string; message: string; retainedPaths?: string[] };
}

export interface DaemonSkillMutationResult {
  skillName: string;
  scope: DaemonSkillScope;
  installedPath?: string;
  deleted?: boolean;
  activation?: DaemonSkillToggleActivation;
  attemptId?: string;
  archiveSha256?: string;
  activationWarning?: string;
}

export interface DaemonSettingDescriptor {
  key: string;
  type: string;
  label: string;
  category: string;
  description?: string;
  requiresRestart: boolean;
  default: unknown;
  /**
   * The value a host writes when it toggles a boolean that has no stored
   * value and no schema default, mirroring `unsetToggleValue` in the CLI
   * settings dialogs. Absent when the schema does not declare one.
   *
   * 日本語
   * 保存値もスキーマの既定値もない真偽値を切り替えたとき、ホストが書き込む値。
   * CLI の設定ダイアログの `unsetToggleValue` に対応する。スキーマに宣言がない場合は省略する。
   */
  unsetToggleValue?: boolean;
  options?: ReadonlyArray<{ value: string | number; label: string }>;
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
  };
}

export interface DaemonWorkspaceSettingsStatus {
  v: 1;
  warnings?: Array<{
    type: 'corrupted';
    recovered: boolean;
  }>;
  settings: DaemonSettingDescriptor[];
}

export interface DaemonSettingUpdateResult {
  key: string;
  scope: 'workspace' | 'user';
  value: unknown;
  requiresRestart: boolean;
}

export interface DaemonModelConfiguration {
  key: string;
  authType: string;
  modelId: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
  contextWindowSize?: number;
  canEditContextWindow?: boolean;
  purpose: 'chat' | 'image' | 'voice' | 'realtime';
  imageModel?: string;
  advisorModel?: string;
}

export type DaemonModelPreferenceScope = 'user' | 'workspace';
export type DaemonModelPreferenceEffort = Exclude<
  ReasoningSelection,
  'none' | 'default'
>;
export type DaemonModelPreferenceField = 'enabled' | 'effort' | 'contextWindow';
export type DaemonModelPreferenceSource =
  | DaemonModelPreferenceScope
  | 'system'
  | 'model';

export interface DaemonModelPreference {
  contextWindow?: number;
  reasoning?: { enabled?: boolean; effort?: DaemonModelPreferenceEffort };
}

export interface DaemonModelPreferenceRow {
  key: string;
  modelId: string;
  authType: string;
  name: string;
  provider?: string;
  isCurrent: boolean;
  contextLimit: number;
  reasoning?: {
    canEnable: boolean;
    canDisable: boolean;
    efforts: DaemonModelPreferenceEffort[];
    effortEnablesThinking: boolean;
  };
  locked: DaemonModelPreferenceField[];
  values: {
    user: DaemonModelPreference;
    workspace: DaemonModelPreference;
    userEffective: DaemonModelPreference;
    effective: DaemonModelPreference;
    inherited: Record<DaemonModelPreferenceScope, DaemonModelPreference>;
  };
  sources: Record<DaemonModelPreferenceField, DaemonModelPreferenceSource>;
  inheritedSources: Record<
    DaemonModelPreferenceScope,
    Record<DaemonModelPreferenceField, DaemonModelPreferenceSource>
  >;
}

export interface DaemonModelPreferences {
  workspaceWritable: boolean;
  models: DaemonModelPreferenceRow[];
}

export interface DaemonModelPreferencesPatch {
  scope: DaemonModelPreferenceScope;
  changes: Array<{
    key: string;
    contextWindow?: number | null;
    reasoning?: {
      enabled?: boolean | null;
      effort?: DaemonModelPreferenceEffort | null;
    };
  }>;
}

export interface DaemonModelConfigurationUpdateResult {
  updated: true;
  requiresRestart: boolean;
  runtimeSync?: DaemonModelProviderRuntimeSyncResult;
}

/** Identifies a configured model to remove from `modelProviders`. （`modelProviders` から削除する設定済みモデルを特定する。） */
export interface DaemonModelDeleteRequest {
  key?: string;
  authType: string;
  modelId: string;
  baseUrl?: string;
}

export interface DaemonModelProviderRuntimeSyncResult {
  status: 'applied' | 'deferred' | 'failed';
}

export interface DaemonModelDeleteResult {
  removed: boolean;
  clearedActiveModel: boolean;
  /** True when a committed write targets a restart-required setting. （確定した書き込みの対象が、反映に再起動を必要とする設定なら true。） */
  requiresRestart?: boolean;
  runtimeSync?: DaemonModelProviderRuntimeSyncResult;
}

export type DaemonVoiceMode = 'hold' | 'tap';

export type DaemonVoiceTransport =
  | 'qwen-asr-chat'
  | 'qwen-asr-realtime'
  | 'dashscope-task-realtime';

export interface DaemonVoiceModelDescriptor {
  name?: string;
  baseUrl?: string;
  contextWindow?: number;
  id: string;
  transport: DaemonVoiceTransport;
}

export interface DaemonWorkspaceVoiceStatus {
  v: 1;
  workspaceCwd: string;
  enabled: boolean;
  mode: DaemonVoiceMode;
  language: string;
  voiceModel: string | null;
  availableVoiceModels: DaemonVoiceModelDescriptor[];
}

export interface DaemonWorkspaceVoiceUpdate {
  enabled?: boolean;
  mode?: DaemonVoiceMode;
  language?: string;
  voiceModel?: string;
}

export type DaemonVoiceAudioInput = Blob | ArrayBuffer | Uint8Array;

export interface DaemonWorkspaceVoiceTranscribeOptions {
  mimeType: string;
  voiceModel?: string;
  clientId?: string;
  timeoutMs?: number;
}

export interface DaemonWorkspaceVoiceTranscriptionResult {
  v: 1;
  text: string;
  model: string;
  transport: DaemonVoiceTransport;
}

export type DaemonLiveState =
  | 'unavailable'
  | 'idle'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'stopping'
  | 'error';

export type DaemonLiveBlocker =
  | 'host_missing'
  | 'host_disconnected'
  | 'host_version'
  | 'microphone_permission'
  | 'accessibility_permission'
  | 'screen_recording_permission'
  | 'audio_input'
  | 'audio_output'
  | 'global_shortcut'
  | 'appshot'
  | 'provider_config'
  | 'provider_unreachable';

export type DaemonLiveRequirementState =
  | 'ready'
  | 'missing'
  | 'denied'
  | 'unavailable'
  | 'checking';

/** Process-global Live Voice state. It never contains provider credentials. （プロセス全体で共有する Live Voice の状態。プロバイダーの認証情報は含まない。） */
export interface DaemonLiveStatus {
  v: 1;
  available: boolean;
  state: DaemonLiveState;
  shortcut: string;
  blocker?: DaemonLiveBlocker;
  message?: string;
  callId?: string;
  coordinator?: {
    workspaceCwd: string;
    workspaceId?: string;
    sessionId: string;
  };
  inputMuted?: boolean;
  outputMuted?: boolean;
  transcript?: string;
  caption?: string;
  statusText?: string;
  requirements?: Partial<
    Record<
      | 'host'
      | 'microphone'
      | 'accessibility'
      | 'screenRecording'
      | 'audioInput'
      | 'audioOutput'
      | 'globalShortcut'
      | 'appshot'
      | 'provider',
      DaemonLiveRequirementState
    >
  >;
  host?: {
    version?: string;
    protocolVersion?: number;
    /**
     * Present as `'browser'` when the Web Shell page itself holds the Host
     * lease over WS `/live/web`. Absent for the native macOS Host.
     *
     * 日本語
     * Web Shell のページ自体が WebSocket の `/live/web` 経由で Host のリースを保持しているとき、`'browser'` を返す。
     * ネイティブの macOS Host の場合は省略する。
     */
    kind?: 'native' | 'browser';
  };
}

export type DaemonLiveHostInstallState =
  | 'missing'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'launching'
  | 'installed'
  | 'error';

export interface DaemonLiveHostInstallStatus {
  state: DaemonLiveHostInstallState;
  version?: string;
  progress?: number;
  message?: string;
  retryable?: boolean;
}

/** WebShell-only Live onboarding state. Provider credentials are never returned. （Web Shell 専用の Live 初期設定の状態。プロバイダーの認証情報は返さない。） */
export interface DaemonLiveSetupStatus {
  v: 1;
  enabled: boolean;
  keyConfigured: boolean;
  model: string;
  /**
   * Where the selected model's key comes from. `route`: the `envKey` of its
   * `realtimeOnly` route — `apiKey` cannot be set and `replace` is refused.
   * `settings`: the stored `liveVoice.apiKey`. Absent on older daemons, which
   * only know `settings`.
   *
   * 日本語
   * 選択したモデルのキーの取得元。`route` は `realtimeOnly` ルートの `envKey` から取得するため、`apiKey` は設定できず、
   * `replace` も拒否する。`settings` は保存済みの `liveVoice.apiKey` を使う。
   * 古いデーモンは `settings` だけに対応し、このフィールドを省略する。
   */
  keySource?: 'route' | 'settings';
  /** The environment variable a `route` key is read from. Never its value. （`route` のキーの読み取り元となる環境変数の名前。その値は返さない。） */
  keyEnv?: string;
  /**
   * Why the resolved route cannot produce a credential (rejected `baseUrl`,
   * missing `envKey`). Absent when the credential resolves, when the only
   * problem is the unset `keyEnv` variable, and on older daemons.
   *
   * 日本語
   * 解決したルートから認証情報を取得できない理由（`baseUrl` の拒否、`envKey` の欠落）。
   * 認証情報を解決できた場合、唯一の問題が `keyEnv` の指す環境変数の未設定である場合、および古いデーモンでは省略する。
   */
  keyError?: string;
  /**
   * Whether a clear-text `liveVoice.apiKey` is stored (never its value), so
   * `clear` can be offered even when the selected model cannot use the key.
   * Absent on older daemons.
   *
   * 日本語
   * 平文の `liveVoice.apiKey` が保存されているかを示す。値自体は返さない。
   * 選択中のモデルにはこのキーが使えない場合でも、`clear` を提示できる。古いデーモンでは省略する。
   */
  storedKey?: boolean;
  /** Why `model` cannot be resolved; absent when it resolves. （`model` を解決できない理由。解決できる場合は省略する。） */
  modelError?: string;
  /** Absent on daemons that predate selectable Live Voice models. （Live Voice のモデル選択に対応する前のデーモンでは省略する。） */
  voice?: string;
  /**
   * The base URL the selected model connects through: the stored
   * `liveVoice.endpoint`, empty while the default is in use, or with
   * `keySource: 'route'` the route's `baseUrl` (which cannot be set here).
   * Absent on daemons that predate a configurable endpoint.
   *
   * 日本語
   * 選択したモデルの接続先のベース URL。通常は保存済みの `liveVoice.endpoint` で、既定値を使っている間は空。
   * `keySource: 'route'` ならルートの `baseUrl` を返し、ここから変更することはできない。
   * エンドポイント設定に対応する前のデーモンでは省略する。
   */
  endpoint?: string;
  /** Why the stored endpoint would be refused at call time. （保存済みのエンドポイントが通話時に拒否される理由。） */
  endpointError?: string;
  /** `realtimeOnly` routes the user may pick from; absent on older daemons. （ユーザーが選択できる `realtimeOnly` のルート。古いデーモンでは省略する。） */
  models?: Array<{ id: string; provider: string; name?: string }>;
  /**
   * Whether the native macOS Host can attach on this daemon. `false` means
   * the browser is the only endpoint, so install/launch/shortcut do not
   * apply. Absent on older daemons, which are macOS-only.
   *
   * 日本語
   * このデーモンにネイティブの macOS Host が接続できるかどうか。
   * `false` の場合、接続できるのはブラウザーだけで、インストール・起動・ショートカットは対象外。
   * macOS のみに対応していた古いデーモンでは省略する。
   */
  nativeHost?: boolean;
  shortcut: string;
  install: DaemonLiveHostInstallStatus;
  live: DaemonLiveStatus;
}

export type DaemonLiveSetupApiKeyMutation =
  | { operation: 'replace'; value: string }
  | { operation: 'clear' };

export interface DaemonLiveSetupUpdate {
  enabled?: boolean;
  shortcut?: string;
  apiKey?: DaemonLiveSetupApiKeyMutation;
  /**
   * `modelId` or `provider:modelId` of a `realtimeOnly` route, or any model
   * id used with the stored `endpoint` and key.
   *
   * 日本語
   * `realtimeOnly` ルートの `modelId` または `provider:modelId`。
   * 保存済みの `endpoint` とキーを使う場合は、その接続先で使う任意のモデル ID。
   */
  model?: string;
  voice?: string;
  /**
   * An OpenAI-compatible base URL (`https://…/compatible-mode/v1`) on a
   * DashScope or `*.maas.aliyuncs.com` host, stored as entered; empty
   * restores the default. Refused with `live_endpoint_unused` when the model
   * follows a `realtimeOnly` route.
   *
   * 日本語
   * DashScope または `*.maas.aliyuncs.com` のホスト上にある OpenAI 互換ベース URL（`https://…/compatible-mode/v1`）。
   * 入力どおりに保存し、空にすると既定値に戻す。
   * モデルが `realtimeOnly` ルートを使う場合は `live_endpoint_unused` で拒否する。
   */
  endpoint?: string;
}

export interface DaemonLiveMuteUpdate {
  inputMuted?: boolean;
  outputMuted?: boolean;
}

export type DaemonWorkspaceTrustState = 'trusted' | 'untrusted' | 'unknown';

export type DaemonWorkspaceTrustSource = 'disabled' | 'ide' | 'file' | 'none';

export type DaemonWorkspaceTrustLevel =
  | 'TRUST_FOLDER'
  | 'TRUST_PARENT'
  | 'DO_NOT_TRUST';

export interface DaemonWorkspaceTrustStatus {
  v: 1;
  workspaceCwd: string;
  folderTrustEnabled: boolean;
  effective: {
    state: DaemonWorkspaceTrustState;
    source: DaemonWorkspaceTrustSource;
  };
  explicitTrustLevel: DaemonWorkspaceTrustLevel | null;
  requiresDaemonRestartForChanges: true;
}

export type DaemonWorkspaceTrustReconciliationState =
  | 'stable'
  | 'applying'
  | 'failed';

export interface DaemonWorkspaceTrustStatusV2 {
  v: 2;
  workspaceCwd: string;
  folderTrustEnabled: boolean;
  configured: {
    state: DaemonWorkspaceTrustState | 'error';
    source: DaemonWorkspaceTrustSource;
    explicitTrustLevel: DaemonWorkspaceTrustLevel | null;
  };
  effective:
    | { state: 'trusted'; trusted: true }
    | { state: 'untrusted'; trusted: false }
    | { state: 'unavailable'; trusted: null };
  reconciliation: {
    state: DaemonWorkspaceTrustReconciliationState;
    revision: string;
    appliedRevision: string | null;
    error?: {
      code:
        | 'trust_policy_invalid'
        | 'trust_policy_unreadable'
        | 'runtime_rebuild_failed';
    };
  };
  requiresDaemonRestartForChanges: false;
}

export type DaemonWorkspaceTrustStatusResponse =
  | DaemonWorkspaceTrustStatus
  | DaemonWorkspaceTrustStatusV2;

export type DaemonWorkspaceTrustDesiredState = 'trusted' | 'untrusted';

export interface DaemonWorkspaceTrustChangeRequest {
  desiredState: DaemonWorkspaceTrustDesiredState;
  reason?: string;
}

export interface DaemonWorkspaceTrustChangeResult {
  accepted: boolean;
  desiredState: DaemonWorkspaceTrustDesiredState;
  requiresOperatorAction: true;
}

export type DaemonPermissionScope = 'user' | 'workspace';

export type DaemonPermissionRuleType = 'allow' | 'ask' | 'deny';

export interface DaemonPermissionRuleSet {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface DaemonWorkspacePermissionScopeState {
  path: string;
  rules: DaemonPermissionRuleSet;
}

export interface DaemonWorkspacePermissionsStatus {
  v: 1;
  user: DaemonWorkspacePermissionScopeState;
  workspace: DaemonWorkspacePermissionScopeState;
  merged: DaemonPermissionRuleSet;
  isTrusted: boolean;
}

/**
 * Result body of `POST /workspace/init`.
 *
 * - `'created'`: the target file did not exist; daemon scaffolded an
 *   empty file fresh.
 * - `'overwrote'`: the target file had non-whitespace content and the
 *   caller passed `force: true`; daemon truncated to empty.
 * - `'noop'`: the target file already existed but contained only
 *   whitespace, so the daemon left it alone (no write, no on-disk
 *   change). Honors the "init only if absent" intent without
 *   requiring `force: true`.
 *
 * Note: `path` is the absolute path on the daemon host filesystem —
 * not the client's. Per the runtime-locality contract, file ops
 * resolve in the daemon environment.
 *
 * 日本語
 * `POST /workspace/init` の応答本文。
 * - `'created'`：対象ファイルは存在せず、デーモンが空のファイルを新規作成した。
 * - `'overwrote'`：対象ファイルに空白以外の内容があり、呼び出し元が `force: true` を指定したため、デーモンがファイルを空にした。
 * - `'noop'`：対象ファイルはすでに存在し、空白以外の内容がなかった。
 *   デーモンは書き込みを行わず、ディスク上のファイルをそのまま残した。
 *   この場合は `force: true` を指定せずに「なければ初期化する」という意図を満たせる。
 * `path` はデーモンホストのファイルシステム上の絶対パス。
 * ファイル操作は実行場所の契約に従い、クライアント側ではなくデーモンの環境でパスを解決する。
 */
export interface DaemonInitWorkspaceResult {
  path: string;
  action: 'created' | 'overwrote' | 'noop';
}

export interface DaemonGithubSetupRequest {
  consent: true;
}

export interface DaemonGithubSetupWorkflowResult {
  sourcePath: string;
  path: string;
  status: 'written' | 'failed';
  sizeBytes?: number;
  error?: string;
}

export interface DaemonGithubSetupGitignoreResult {
  path: '.gitignore';
  status: 'created' | 'updated' | 'unchanged' | 'failed' | 'skipped';
  added?: string[];
  error?: string;
}

export interface DaemonGithubSetupResult {
  kind: 'github_setup';
  workspaceCwd: string;
  gitRepoRoot: string;
  releaseTag: string;
  readmeUrl: string;
  secretsUrl?: string;
  workflows: DaemonGithubSetupWorkflowResult[];
  gitignore: DaemonGithubSetupGitignoreResult;
  warnings: string[];
  partial?: boolean;
}

/**
 * Returned from `POST /session/:id/recap`. The recap
 * is a one-sentence "where did I leave off" summary generated by core's
 * `generateSessionRecap` via a side-query against the fast model.
 *
 * `recap` is `null` (not absent, not an empty string) when:
 * - the session has fewer than two dialog turns yet,
 * - the side-query returns no extractable `<recap>...</recap>` payload,
 * - or any underlying model error occurred (the core helper is
 *   best-effort and never throws).
 *
 * The route returns 200 in all three cases; only hard errors (unknown
 * session, ACP transport down, bridge timeout) surface as non-2xx.
 * Pre-flight `caps.features.session_recap` before calling.
 *
 * 日本語
 * `POST /session/:id/recap` の応答。Core の `generateSessionRecap` が高速モデルへの補助クエリで、前回どこまで進めたかを 1 文にまとめる。
 * 次の場合、`recap` フィールドを省略したり空文字列にしたりせず、明示的に `null` を返す。
 * - セッションにまだ 2 ターン分の対話がない。
 * - 補助クエリの結果から `<recap>...</recap>` ペイロードを取り出せない。
 * - モデルでエラーが発生した（Core のヘルパーはベストエフォートで、例外を送出しない）。
 * これら 3 つの場合はいずれも 200 を返す。2xx 以外になるのは、セッションが不明、ACP の通信が停止、
 * ブリッジがタイムアウトといった処理を継続できないエラーの場合だけである。
 * 呼び出す前に `caps.features.session_recap` を確認する。
 */
export interface DaemonSessionRecapResult {
  sessionId: string;
  recap: string | null;
}

/**
 * A transcript row a client draws, for the session's Mods to rewrite:
 * `component` names the site, and `props` are the ones the row draws with
 * (for `AssistantMessage`: `{ text, isFirstOfReply }`).
 *
 * 日本語
 * セッションの Mod が書き換えられる、クライアントに表示する会話記録の 1 行。`component` はフックの対象箇所を示す。
 * `props` にはその行を描画する際のプロパティが入る（`AssistantMessage` では `{ text, isFirstOfReply }`）。
 */
export interface DaemonModRow {
  component: string;
  props: Record<string, unknown>;
}

/**
 * A session's answer for one row. `unhooked`: no hook hears the site in this
 * session, so ask it no more. `unanswered`: the hooks did not answer in time
 * or the session moved on; ask again later. `answered`: draw `props` where
 * the hooks rewrote the row, and the row's own props otherwise.
 * Pre-flight `caps.features.session_mod_rows` before asking.
 *
 * 日本語
 * 1 行に対するセッションの応答。`unhooked` は、このセッションには対象箇所を処理するフックがないことを示す。
 * 以後はその箇所を問い合わせない。`unanswered` はフックの応答が間に合わなかったか、
 * セッションが次の処理に進んだことを示し、後で再照会できる。
 * `answered` ならフックで書き換えた行を `props` で描画し、それ以外には行自身のプロパティを使う。
 * 照会前に `caps.features.session_mod_rows` を確認する。
 */
export type DaemonModRowAnswer =
  | { status: 'unhooked' }
  | { status: 'unanswered' }
  | { status: 'answered'; props?: Record<string, unknown> };

export type DaemonSessionBtwStreamEvent =
  | { v: 1; type: 'answer' | 'done'; requestId: string; answer: string }
  | { v: 1; type: 'error'; requestId: string; code: string; message: string };

export type DaemonSessionGenerationEvent =
  | {
      v: 1;
      type: 'started';
      requestId: string;
      model: string;
      modelSource: 'fast' | 'main';
    }
  | { v: 1; type: 'thinking'; requestId: string }
  | { v: 1; type: 'delta'; requestId: string; seq: number; text: string }
  | {
      v: 1;
      type: 'done';
      requestId: string;
      model: string;
      modelSource: 'fast' | 'main';
      inputTokens?: number;
      outputTokens?: number;
    }
  | { v: 1; type: 'error'; code: string; message: string };

export interface DaemonSessionBtwResult {
  sessionId: string;
  answer: string | null;
}

/**
 * Result body of `POST /session/:id/mid-turn-message`. `accepted` is `true`
 * when the message is owned by the daemon, either in the running turn's queue
 * or promoted into the normal prompt FIFO. On a rejection, `reason` is
 * `'session_idle'` when an open session has no prompt admitted to its prompt
 * FIFO and no active Goal turn, so the caller can resubmit the message as an
 * ordinary prompt; the verdict describes only what can drain a mid-turn
 * message, not everything the session may hold (a session snapshot can still
 * report `hasActivePrompt: true`). It is absent on older daemons and on every
 * other rejection cause (queue full, closing session, attachment budget,
 * mismatched `messageId` — the payload the daemon already admitted is kept,
 * though that is not a delivery promise: a removed promoted message
 * disappears from pending-prompt snapshots at once — one that had not
 * started is dropped where it stands, one already running is hidden until
 * its aborted turn settles — so the removal response is the only
 * `removed = true` a client observes), so callers must
 * keep their own idle detection alongside it. For a new admission, a
 * `content` reference the session no longer holds (or an invalid one) does
 * not produce this body: the request is declined before the idle verdict
 * with a 410/400 `{ error, code }` response. A matching same-`messageId`
 * retry is answered `{ accepted: true }` and a closing session
 * `{ accepted: false }` first.
 *
 * 日本語
 * `POST /session/:id/mid-turn-message` の応答本文。
 * メッセージがデーモンの管理下に入り、実行中のターンのキューにあるか、通常のプロンプト FIFO に移された場合は `accepted`
 * が `true` になる。開いているセッションでプロンプト FIFO に受け付け済みのプロンプトがなく、アクティブな Goal
 * ターンもないために拒否した場合、`reason` は `'session_idle'` となる。この場合は通常のプロンプトとして再送できる。
 * この判定が示すのはターン中のメッセージを処理できるかどうかだけで、セッションが保持する状態全体ではない。
 * スナップショットが `hasActivePrompt: true` を報告することもある。
 *
 * 古いデーモン、およびそれ以外の拒否理由（キューが満杯、セッションの終了処理中、添付の上限、`messageId` の不一致）
 * では理由フィールドを省略する。このため、呼び出し元でもアイドル状態の判定を続ける必要がある。
 * ID が不一致ならデーモンはすでに受け付けたペイロードを保持するが、配信を保証するわけではない。
 * 通常のキューに移したメッセージを削除すると、保留中のプロンプトのスナップショットから直ちに消える。
 * 未開始ならその場で取り除き、実行中なら中断したターンが確定するまで表示しない。
 * そのため、クライアントが `removed = true` を観測できるのは削除の応答だけである。
 *
 * 新規受付で、`content` の参照先をセッションがすでに保持していない場合や参照が無効な場合は、この応答本文を返さない。
 * アイドル判定より先に 410 または 400 の `{ error, code }` で拒否する。
 * ただし、同じ `messageId` と内容が一致する再試行には `{ accepted: true }`、終了処理中のセッションには
 * `{ accepted: false }` を先に返す。
 */
export interface DaemonMidTurnMessageResult {
  accepted: boolean;
  messageId?: string;
  reason?: 'session_idle';
}

export interface DaemonRemoveMidTurnMessageResult {
  removed: boolean;
}

/**
 * `requested` is true when user messages were waiting in the mid-turn queue
 * and the agent was asked to deliver them now; false when none were waiting.
 *
 * 日本語
 * ターン中のキューで待っていたユーザーメッセージをすぐに届けるようエージェントに依頼した場合は `requested` が true。
 * 待っていたメッセージがなければ false。
 */
export interface DaemonSendMidTurnMessagesNowResult {
  requested: boolean;
}

/**
 * One entry still waiting in the daemon's mid-turn queue (projection of the
 * bridge's `MidTurnQueueEntry`). The queue is session-global. `content` carries
 * any image blocks attached to the message, so a refreshed client
 * can rebuild its queued row with the attachments intact.
 *
 * 日本語
 * デーモンのターン中のキューで待機している 1 件（ブリッジの `MidTurnQueueEntry` から公開する項目）。
 * キューはセッション全体で共有する。`content` にはメッセージに添付された画像ブロックも含まれるため、
 * クライアントを再読み込みしても添付を含めて待機中の行を復元できる。
 */
export interface DaemonMidTurnMessageSummary {
  messageId: string;
  text: string;
  content?: PromptContentBlock[];
}

/**
 * Response body of `GET /session/:id/mid-turn-messages`. Reconciliation
 * session-owned snapshot for page refresh, session switching, and missed
 * event recovery: a row whose `messageId` appears in
 * `messages` is still waiting (restore/keep it), a row whose id appears in
 * `settledMessageIds` was injected or explicitly removed, and an id in
 * `promotedMessageIds` entered the normal prompt FIFO. None may be resent.
 * Older daemons lack the route — pre-flight the
 * `session_mid_turn_message_query` capability before calling.
 *
 * 日本語
 * `GET /session/:id/mid-turn-messages` の応答本文。
 * 再読み込み、セッションの切り替え、取り逃したイベントからの復旧時に、
 * セッション側の状態と照合するためのスナップショット。
 * 行の `messageId` が `messages` にあれば待機中なので復元または保持する。
 * `settledMessageIds` にあれば実行中のターンに渡されたか明示的に削除され、`promotedMessageIds` にあれば通常のプロンプト
 * FIFO に移された。いずれの ID も再送してはならない。
 * 古いデーモンにはこのルートがないので、呼び出す前に `session_mid_turn_message_query` 機能を確認する。
 */
export interface DaemonMidTurnMessagesResult {
  messages: DaemonMidTurnMessageSummary[];
  settledMessageIds: string[];
  promotedMessageIds: string[];
}

/**
 * One entry in the daemon's pending prompt queue. The `state` is
 * `'running'` for the currently dispatching prompt and `'queued'`
 * for prompts waiting in the FIFO. `content` carries any image blocks attached
 * to the prompt, so a refreshed client can restore
 * the full payload (text + images) instead of just the text.
 *
 * 日本語
 * デーモンの保留中のプロンプトキューの 1 件。
 * 送出中のプロンプトは `state` が `'running'`、FIFO 内で順番待ちのプロンプトは `'queued'`。
 * `content` にはプロンプトに添付された画像ブロックも含まれるため、
 * 再読み込み後のクライアントはテキストと画像を含む元のペイロード全体を復元できる。
 */
export interface DaemonPendingPromptSummary {
  promptId: string;
  text: string;
  content?: PromptContentBlock[];
  queuedAt: number;
  state: 'queued' | 'running';
  originatorClientId?: string;
}

export interface DaemonPendingPromptsResult {
  pendingPrompts: DaemonPendingPromptSummary[];
}

export interface DaemonRemovePendingPromptResult {
  removed: boolean;
}

export interface DaemonShellCommandResult {
  exitCode: number | null;
  output: string;
  aborted: boolean;
}

/**
 * Result body of `POST /workspace/mcp/:server/
 * restart`. Discriminated by `restarted`: `true` carries the wall-
 * clock duration of the disconnect+reconnect+rediscover sequence;
 * `false` is a soft skip with the reason. Both shapes return HTTP
 * 200 — only hard errors (server not configured, no live ACP child)
 * surface as non-2xx.
 *
 * Soft skip reasons:
 * - `'in_flight'`: another restart / discovery is already in progress
 *   for this server. Caller should wait or retry.
 * - `'disabled'`: the server is configured but in
 *   `excludedMcpServers`. Re-enable it before restart.
 * - `'budget_would_exceed'`: under `--mcp-budget-mode=enforce`, the
 *   target server is not currently in `reservedSlots` and the live
 *   total has reached `clientBudget`. Caller should free a slot
 *   (disconnect another server) before retrying.
 *
 * 日本語
 * `POST /workspace/mcp/:server/restart` の応答本文。`restarted` で区別する。
 * `true` の場合は切断・再接続・再検出に実際に要した時間を含み、`false` の場合は理由付きで再起動を見送ったことを示す。
 * どちらも HTTP 200 を返す。2xx 以外となるのは、サーバーが未設定、稼働中の ACP
 * 子プロセスがないといった処理を継続できないエラーだけである。
 * 再起動を見送る理由は以下のとおり。
 * - `'in_flight'`：このサーバーでは別の再起動または検出がすでに進行中。完了を待つか再試行する。
 * - `'disabled'`：サーバーは設定済みだが `excludedMcpServers` に含まれる。再起動する前に再度有効にする。
 * - `'budget_would_exceed'`：`--mcp-budget-mode=enforce` の適用下で、対象サーバーが現在 `reservedSlots` に含まれず、
 *   稼働中の合計が `clientBudget` に達している。別のサーバーを切断して空きスロットを確保してから再試行する。
 */
export interface DaemonReloadResponse {
  env: { updatedKeys: string[]; removedKeys: string[] };
  changedKeys: string[];
  childReloaded: boolean;
  sessionsRefreshed?: string[];
  sessionsSkipped?: string[];
  childError?: string;
  runtimeEnvironmentApplied?: boolean;
}

/** A bounded, credential-redacted adapter startup diagnostic. （アダプター起動時の診断情報。返す量に上限を設け、認証情報を伏せている。） */
export interface DaemonChannelStartupFailure {
  channel: string;
  /** The daemon currently emits only `connect`; this is widened for evolution. （現在デーモンが送るのは `connect` のみ。将来ほかの値も扱えるよう、型には余地を持たせている。） */
  phase: string;
  code?: string;
  message: string;
}

export interface DaemonChannelStartupAttemptFailure
  extends DaemonChannelStartupFailure {
  workspaceCwd: string;
}

/**
 * Mirrors the daemon's ChannelWorkerSnapshot. `state` and `signal` are
 * widened to string to avoid coupling the wire type to the daemon's unions.
 *
 * 日本語
 * デーモンの ChannelWorkerSnapshot に対応する。
 * 通信上の型がデーモン内部のユニオン型に依存しないよう、`state` と `signal` は文字列型にしている。
 */
export interface DaemonChannelWorkerSnapshot {
  enabled: boolean;
  state: string;
  channels: string[];
  requestedChannels?: string[];
  pid?: number;
  startedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  restartCount?: number;
  lastExitAt?: string;
  lastRestartAt?: string;
  nextRestartAt?: string;
  lastHeartbeatAt?: string;
  staleHeartbeatAt?: string;
  startupFailures?: DaemonChannelStartupFailure[];
  startupFailuresTruncated?: boolean;
}

export type DaemonChannelSelection =
  | { mode: 'all' }
  | { mode: 'names'; names: string[] };

export interface DaemonChannelDelivery {
  kind: 'channel';
  target: {
    channelName: string;
    type: 'user' | 'chat';
    id: string;
  };
}

export interface DaemonChannelNotifyRequest {
  text: string;
  delivery: DaemonChannelDelivery;
}

export interface DaemonChannelNotifyResult {
  delivered: true;
  deliveryId: string;
}

export type DaemonChannelControlTransition =
  | 'idle'
  | 'starting'
  | 'reconciling'
  | 'stopping'
  | 'rolling_back';

/** A channel worker snapshot annotated with its owning workspace. （チャネルワーカーのスナップショットに、そのワーカーを所有するワークスペースを付加したもの。） */
export interface DaemonChannelWorkerGroupSnapshot
  extends DaemonChannelWorkerSnapshot {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
}

export interface DaemonChannelControlState {
  enabled: boolean;
  selection: DaemonChannelSelection | null;
  pendingSelection?: DaemonChannelSelection;
  transition: DaemonChannelControlTransition;
  workers: DaemonChannelWorkerGroupSnapshot[];
}

export interface DaemonChannelSetResult {
  changed: boolean;
  replaced: boolean;
  partial: boolean;
  state: DaemonChannelControlState;
}

export interface DaemonChannelStopResult {
  changed: boolean;
  state: DaemonChannelControlState;
}

export interface DaemonChannelWorkerStartErrorResponse {
  error: string;
  code: 'channel_worker_start_failed';
  rolledBack?: boolean;
  rollbackError?: string;
  state: DaemonChannelControlState;
  startupFailures?: DaemonChannelStartupAttemptFailure[];
  startupFailuresTruncated?: boolean;
}

/**
 * Result of `POST /workspace/channel/reload`: the daemon restarted its channel
 * worker group (which re-reads settings.json). `worker` is the compatible
 * primary snapshot, or the first snapshot when only a non-primary workspace
 * owns channels; inspect daemon status for the full multi-workspace list.
 *
 * 日本語
 * `POST /workspace/channel/reload` の結果。デーモンはチャネルのワーカー群を再起動し、ワーカー群が settings.json
 * を読み直す。`worker` には互換性のため主ワークスペースのスナップショットを返す。
 * 主ワークスペースがチャネルを所有せず、ほかのワークスペースだけが所有する場合は先頭のスナップショットを返す。
 * 全ワークスペースの一覧はデーモンのステータスで確認する。
 */
export interface DaemonChannelReloadResult {
  reloaded: boolean;
  worker: DaemonChannelWorkerSnapshot;
}

export type DaemonChannelConfigFieldKind =
  | 'string'
  | 'secret'
  | 'boolean'
  | 'number'
  | 'enum'
  | 'string-list'
  | 'record'
  | 'object';

/**
 * One selectable value of a config field. `description` explains the value
 * in management UIs; `group` buckets related values under one picker
 * section. Both are optional display metadata — validators only ever read
 * `value`.
 *
 * 日本語
 * 設定フィールドで選択できる値の一つ。`description` は管理画面に表示する値の説明、`group`
 * は関連する値を選択メニューの同じセクションにまとめるためのグループ。
 * どちらも表示用の省略可能なメタデータで、検証処理が参照するのは `value` だけである。
 */
interface DaemonChannelConfigFieldOption {
  value: string;
  label: string;
  description?: string;
  group?: string;
}

interface DaemonChannelConfigFieldDescriptorBase {
  key: string;
  label: string;
  options?: readonly DaemonChannelConfigFieldOption[];
  default?: string;
  description?: string;
}

export interface DaemonChannelConfigValueFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'string' | 'secret';
  required?: boolean;
  envResolvable?: boolean;
  /** Render the field as a multi-line text area in management UIs. （管理画面でこのフィールドを複数行のテキスト入力欄として表示する。） */
  multiline?: boolean;
  properties?: never;
}

export interface DaemonChannelConfigPlainValueFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'boolean' | 'string-list' | 'record';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  properties?: never;
}

export interface DaemonChannelConfigEnumFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'enum';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  options: readonly DaemonChannelConfigFieldOption[];
  properties?: never;
}

export interface DaemonChannelConfigNumberFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'number';
  required?: boolean;
  envResolvable?: never;
  multiline?: never;
  /** Exclusive lower bound: the value must be strictly greater than this. （下限値を含まない。この値より大きい値だけを許可する。） */
  exclusiveMinimum?: number;
  /**
   * Inclusive lower bound: the value may equal this. Needed because a field
   * whose real floor is 0 cannot express it with `exclusiveMinimum` — writing
   * -1 to admit 0 also admits (-1, 0), which the editor then accepts and the
   * adapter rejects at save. When both are declared the stricter one wins.
   *
   * 日本語
   * 下限値を含む。この値と等しくてもよい。実際の下限が 0 のフィールドは `exclusiveMinimum` だけでは表現できない。
   * 0 を許可するために -1 を指定すると、区間 (-1, 0) の値までエディターが許可し、保存時にアダプターが拒否する。
   * 両方の下限を宣言した場合は、厳しい方を適用する。
   */
  minimum?: number;
  /** Inclusive upper bound. A poll interval above Node's 32-bit timer range is
   *
   * 日本語
   * 上限値を含む。ポーリング間隔が Node の 32 ビットタイマーの範囲を超えると、間隔は 1 ms に切り詰められる。
   * 上限のない間隔フィールドでは、極めて頻繁なポーリングを繰り返す設定を保存できてしまう。
   * clamped to 1ms, so an unbounded interval field can persist a hot loop. */
  maximum?: number;
  properties?: never;
}

export interface DaemonChannelConfigObjectFieldDescriptor
  extends DaemonChannelConfigFieldDescriptorBase {
  kind: 'object';
  required?: false;
  envResolvable?: never;
  multiline?: never;
  properties: readonly DaemonChannelConfigNestedFieldDescriptor[];
}

export type DaemonChannelConfigNestedFieldDescriptor =
  | (Omit<
      DaemonChannelConfigValueFieldDescriptor,
      'kind' | 'envResolvable' | 'multiline'
    > & {
      kind: Exclude<
        DaemonChannelConfigFieldKind,
        'secret' | 'enum' | 'number' | 'object'
      >;
      envResolvable?: never;
      multiline?: never;
    })
  | (Omit<DaemonChannelConfigEnumFieldDescriptor, 'kind' | 'envResolvable'> & {
      kind: 'enum';
      envResolvable?: never;
    })
  | (Omit<
      DaemonChannelConfigNumberFieldDescriptor,
      'kind' | 'envResolvable'
    > & {
      kind: 'number';
      envResolvable?: never;
    })
  | DaemonChannelConfigObjectFieldDescriptor;

export type DaemonChannelConfigFieldDescriptor =
  | DaemonChannelConfigValueFieldDescriptor
  | DaemonChannelConfigPlainValueFieldDescriptor
  | DaemonChannelConfigEnumFieldDescriptor
  | DaemonChannelConfigNumberFieldDescriptor
  | DaemonChannelConfigObjectFieldDescriptor;

export interface DaemonChannelTypeDescriptor {
  type: string;
  displayName: string;
  manageable: boolean;
  /**
   * Whether the adapter offers browser-rendered QR login. Absent on daemons
   * that predate the capability.
   *
   * 日本語
   * アダプターがブラウザーに QR コードを表示してログインする方式を提供するかどうか。この機能に対応する前のデーモンでは省略する。
   */
  supportsQrLogin?: boolean;
  fields: readonly DaemonChannelConfigFieldDescriptor[];
  /** True for sending-only integrations; absent on older daemons. （送信専用の連携では true。古いデーモンでは省略する。） */
  outboundOnly?: boolean;
  /** Adapter-owned logical destination, without endpoint credentials. （アダプターが管理する論理的な配信先。エンドポイントの認証情報は含まない。） */
  defaultDeliveryTarget?: {
    type: 'user' | 'chat';
    id: string;
    label?: string;
  };
}

export type DaemonChannelTypeCatalog = DaemonChannelTypeDescriptor[];

export type DaemonChannelQrLoginStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'expired'
  | 'cancelled';

/**
 * A browser-rendered QR login session. Carries no credential values: the daemon
 * persists them itself and the client only learns that binding succeeded.
 *
 * 日本語
 * ブラウザーに QR コードを表示するログインセッション。
 * 認証情報の値はデーモン自身が保存するため、このデータには含まれない。クライアントには紐付けに成功したことだけが伝わる。
 */
export interface DaemonChannelQrLoginView {
  loginId: string;
  channelType: string;
  channelName: string;
  status: DaemonChannelQrLoginStatus;
  expiresAt: number;
  /** Rendered QR image; only the initiating client receives it. （描画済みの QR コード画像。ログインを開始したクライアントだけが受け取る。） */
  qrCodeDataUrl?: string;
  error?: string;
}

export interface DaemonChannelQrLoginStartResult
  extends DaemonChannelQrLoginView {
  /** True when an existing pending login for the same channel was reattached. （同じチャネルで進行中の既存のログインに再接続した場合は true。） */
  attached: boolean;
}

export interface DaemonChannelRuntimeState {
  state: 'stopped' | 'starting' | 'connected' | 'partial' | 'error';
  lastError?: string;
}

export interface DaemonChannelSecretState {
  present: boolean;
  source?: 'literal' | 'environment';
}

export interface DaemonChannelInstanceSnapshot {
  name: string;
  config: Record<string, unknown>;
  secrets: Record<string, DaemonChannelSecretState>;
  startsWithServe: boolean;
  runtime: DaemonChannelRuntimeState;
}

export interface DaemonChannelsSnapshot {
  revision: string;
  instances: Record<string, DaemonChannelInstanceSnapshot>;
}

export type DaemonChannelEventType = 'inbound' | 'outbound' | 'task' | 'poll';

/**
 * One entry of a Channel's event journal: what the Channel did, not what a
 * message said. Records never carry message text.
 *
 * 日本語
 * チャネルのイベントジャーナルの 1 件。チャネルが行った処理を記録する。メッセージ本文は記録に含めない。
 */
export interface DaemonChannelEvent {
  at: string;
  channel: string;
  type: DaemonChannelEventType;
  outcome: string;
  reason?: string;
  triggerKind?: string;
  repository?: string;
  thread?: string;
  number?: number;
  actor?: string;
  sessionId?: string;
  /**
   * Workspace owning `sessionId`, when the Channel knew it at write time.
   * Bound-session delivery can target a session in another workspace;
   * clients need this to open it. Absent on older records, where the
   * journal's own workspace is the fallback.
   *
   * 日本語
   * チャネルが書き込み時に把握していた、`sessionId` の所有ワークスペース。
   * 紐付けたセッション宛ての配信では別のワークスペースのセッションが対象になることがあり、
   * クライアントが開く際にこの情報を使う。古い記録では省略され、その場合はジャーナルが属するワークスペースを使う。
   */
  sessionWorkspaceCwd?: string;
  messageId?: string;
  durationMs?: number;
  error?: string;
  detail?: Record<string, string | number | boolean>;
}

export interface DaemonChannelEventsSnapshot {
  events: DaemonChannelEvent[];
  /**
   * True when older events are missing: the record limit was reached, a
   * journal was left out by the route's read bounds, or a journal was taller
   * than the tail window the route reads.
   *
   * 日本語
   * 古いイベントが欠けていれば true。記録件数の上限に達した場合、
   * ルートの読み取り上限によりジャーナル全体が対象外となった場合、
   * またはジャーナルがルートの読み取る末尾の範囲よりも長かった場合が該当する。
   */
  truncated: boolean;
  /**
   * Non-secret link metadata (platform type, API base URL, and the resolved
   * GitHub web origin) for the channels named in `events`, resolved from the
   * merged system + user + workspace settings and filtered to channels owned
   * by the queried workspace. Present only when at least one channel
   * resolves; absent on older daemons. Lets a client link journal rows of
   * channels configured outside the workspace's own settings scope.
   *
   * 日本語
   * `events` に登場するチャネルについて、リンクに使う機密性のないメタデータ（プラットフォーム種別、API のベース URL、
   * 解決済みの GitHub Web オリジン）を返す。システム、ユーザー、ワークスペースの設定を統合して解決し、
   * 照会対象のワークスペースが所有するチャネルに絞り込む。1 件以上解決できた場合だけ返し、古いデーモンでは省略する。
   * これにより、ワークスペース自身の設定スコープ外で構成したチャネルでも、
   * クライアントからジャーナルの行にリンクを付けられる。
   */
  channelLinkMeta?: Record<string, DaemonChannelLinkMeta>;
}

export interface DaemonChannelLinkMeta {
  type?: string;
  baseUrl?: string;
  /**
   * The resolved GitHub web origin (e.g. `https://github.com` or a GHE web
   * host). Clients should concatenate it directly; `baseUrl` remains for
   * daemons that predate this field.
   *
   * 日本語
   * 解決済みの GitHub Web オリジン（例：`https://github.com` または GitHub Enterprise の Web ホスト）。
   * クライアントはこの値にパスを直接連結する。`baseUrl` はこのフィールドに対応する前のデーモン向けに残している。
   */
  webOrigin?: string;
}

export interface DaemonChannelEventsQuery {
  limit?: number;
  types?: readonly DaemonChannelEventType[];
  channels?: readonly string[];
  since?: string;
}

export type DaemonChannelSecretUpdate =
  | { operation: 'preserve' }
  | { operation: 'replace'; value: string }
  | { operation: 'clear' };

export interface DaemonRevisionRequest {
  expectedRevision: string;
}

export interface DaemonChannelUpsertRequest extends DaemonRevisionRequest {
  config: Record<string, unknown> & { type: string };
  secrets?: Record<string, DaemonChannelSecretUpdate>;
}

export interface DaemonChannelStartupRequest extends DaemonRevisionRequest {
  enabled: boolean;
}

export interface DaemonChannelMutationResult {
  snapshot: DaemonChannelsSnapshot;
  instance: DaemonChannelInstanceSnapshot;
}

export interface DaemonChannelPairingRequest {
  senderId: string;
  senderName: string;
  subject?: DaemonChannelPairingSubject;
  code: string;
  createdAt: number;
}

export interface DaemonChannelPairingSubject {
  type: 'user' | 'group';
  id: string;
  name: string;
}

export interface DaemonChannelPairingRequestsSnapshot {
  requests: DaemonChannelPairingRequest[];
}

export interface DaemonChannelPairingApprovalRequest {
  code: string;
}

export interface DaemonChannelPairingApprovalResult
  extends DaemonChannelPairingRequestsSnapshot {
  approved: DaemonChannelPairingRequest;
}

export interface DaemonChannelPairingApprovalsSnapshot {
  senderIds: string[];
  groupIds?: string[];
}

export type DaemonChannelPairingRevocationRequest =
  | { senderId: string; groupId?: never }
  | { senderId?: never; groupId: string };

export interface DaemonChannelPairingRevocationResult
  extends DaemonChannelPairingApprovalsSnapshot {
  revoked: string;
}

export interface DaemonChannelManagementOptions {
  clientId?: string;
  timeoutMs?: number;
}

export type DaemonMcpRestartResult =
  | {
      serverName: string;
      restarted: true;
      durationMs: number;
    }
  | {
      serverName: string;
      restarted: false;
      skipped: true;
      reason:
        | 'in_flight'
        | 'disabled'
        | 'budget_would_exceed'
        | 'authentication_required';
    }
  | {
      serverName: string;
      entries: Array<{
        entryIndex: number;
        restarted: boolean;
        durationMs?: number;
        reason?: string;
      }>;
    };

export type DaemonMcpManageAction =
  | 'approve'
  | 'enable'
  | 'disable'
  | 'authenticate'
  | 'clear-auth';

export interface DaemonMcpManageResult {
  serverName: string;
  action: DaemonMcpManageAction;
  ok: true;
  changed?: boolean;
  messages?: string[];
  authUrl?: string;
  pending?: boolean;
}

/**
 * Structural subset of core's `MCPServerConfig` exposed
 * on the `POST /workspace/mcp/servers` route body. Covers all wire-
 * relevant transport fields without pulling in core-only concerns
 * (e.g. `includeTools` / `excludeTools` filtering, `extensionName`).
 *
 * All fields are optional — the daemon infers transport family from
 * whichever set of fields is populated (stdio: `command`; SSE: `url`;
 * HTTP: `httpUrl`; WebSocket: `tcp`; SDK: `type: 'sdk'`).
 *
 * 日本語
 * Core の `MCPServerConfig` のうち、`POST /workspace/mcp/servers` の要求本文で公開する構造。
 * 通信に関係するトランスポート用フィールドはすべて含む。
 * `includeTools`・`excludeTools` による絞り込みや `extensionName` など、Core 内部だけで使う設定は除く。
 * すべてのフィールドが省略可能。デーモンは値が設定されたフィールドから方式を判定する。
 * stdio は `command`、SSE は `url`、HTTP は `httpUrl`、WebSocket は `tcp`、SDK は `type: 'sdk'` で識別する。
 */
export interface MCPServerConfigShape {
  readonly type?: 'stdio' | 'sse' | 'http' | 'websocket' | 'sdk';
  readonly command?: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  readonly url?: string;
  readonly httpUrl?: string;
  readonly headers?: Record<string, string>;
  readonly tcp?: string;
  readonly timeout?: number;
  readonly discoveryTimeoutMs?: number;
  readonly versionNegotiation?: 'auto' | 'legacy';
  readonly appResourceMaxBytes?: number;
  readonly appResourceTimeoutMs?: number;
  readonly trust?: boolean;
  readonly description?: string;
  readonly oauth?: Record<string, unknown>;
}

/**
 * Body of `POST /workspace/mcp/servers` — adds (or
 * replaces) a runtime MCP server.
 *
 * 日本語
 * `POST /workspace/mcp/servers` の要求本文。ランタイムに MCP サーバーを追加し、既存なら置き換える。
 */
export interface DaemonRuntimeMcpAddRequest {
  readonly name: string;
  readonly config: MCPServerConfigShape;
  readonly displayName?: string;
}

/**
 * Response of `POST /workspace/mcp/servers`.
 * Discriminated union: `.skipped` is absent (or `never`) on the
 * success branch and `true` on the soft-refuse branch. Callers
 * narrow with `if ('skipped' in res && res.skipped)`.
 *
 * 日本語
 * `POST /workspace/mcp/servers` の応答。判別可能なユニオン型で、成功時には `.skipped` が存在しない（または型が `never`）。
 * エラーにせず処理を見送った場合は `true`。呼び出し元は `if ('skipped' in res && res.skipped)` で型を絞り込む。
 */
export type DaemonRuntimeMcpAddResult =
  | {
      readonly name: string;
      readonly transport: DaemonMcpTransport;
      readonly replaced: boolean;
      readonly shadowedSettings: boolean;
      readonly toolCount: number;
      readonly originatorClientId: string;
      readonly skipped?: never;
    }
  | {
      readonly name: string;
      readonly skipped: true;
      readonly reason: 'budget_warning_only' | 'runtime_name_conflict';
    };

/**
 * Response of `DELETE /workspace/mcp/servers/:name`.
 * Discriminated union: `.skipped` absent on success, `true` on
 * soft-refuse (server was not present — idempotent skip).
 *
 * 日本語
 * `DELETE /workspace/mcp/servers/:name` の応答。判別可能なユニオン型で、成功時は `.skipped` が存在しない。
 * サーバーがすでに存在せず、エラーにせず冪等に削除を見送った場合は `true`。
 */
export type DaemonRuntimeMcpRemoveResult =
  | {
      readonly name: string;
      readonly removed: true;
      readonly wasShadowingSettings: boolean;
      readonly originatorClientId: string;
      readonly skipped?: never;
    }
  | {
      readonly name: string;
      readonly skipped: true;
      readonly reason: 'not_present';
    };

/**
 * Returned from `POST /session/:id/heartbeat`. `lastSeenAt` is the
 * server-side `Date.now()` epoch (ms) the daemon stored for this
 * session. `clientId` is echoed back only when the caller supplied a
 * trusted one through `X-Qwen-Client-Id`. Older daemons do
 * not expose this route — clients should pre-flight
 * `caps.features.client_heartbeat` before sending.
 *
 * 日本語
 * `POST /session/:id/heartbeat` の応答。`lastSeenAt` は、このセッションについてデーモンが保存したサーバー側の
 * `Date.now()` の値（エポックからの経過ミリ秒）。
 * 呼び出し元が信頼できる `clientId` を `X-Qwen-Client-Id` で指定した場合だけ、その ID を応答にも含める。
 * 古いデーモンにはこのルートがないので、送信前に `caps.features.client_heartbeat` を確認する。
 */
export interface HeartbeatResult {
  sessionId: string;
  clientId?: string;
  lastSeenAt: number;
}

/** Auth device-flow wire types. （デバイスフローによる認証の通信上の型。） */

export type DaemonAuthProviderId = 'qwen-oauth' | (string & {});

// Sdk-prefixed aliases single-source the canonical definitions from
// `./events.js` so a single source of truth governs both layers
// (event payloads + REST wire shapes). TypeScript handles the
// circular type-only import cleanly because there is no runtime
// dependency direction. Local `type X = ...` aliases (rather than a
// re-export) make the symbols usable INSIDE this module too -- required
// by `DaemonDeviceFlowState` / `DaemonAuthProviderStatus` below.
//
// 日本語
// Sdk を付けた型の別名が参照する正規の定義は、
// `./events.js` に集約する。イベントのペイロードと
// REST の通信形式は同じ定義に従う。TypeScript では、
// 相互にインポートするのが型だけなら実行時の依存が生じないため、
// この循環参照を扱える。ローカルに `type X = ...` で別名を定義すると、
// 再エクスポートの場合と違い、このモジュールの内部でも型名を使える。
// 以下の `DaemonDeviceFlowState` と `DaemonAuthProviderStatus` がこの別名を必要とする。
import type {
  DaemonAuthDeviceFlowStatus,
  DaemonAuthDeviceFlowErrorKind,
} from './events.js';
export type DaemonAuthDeviceFlowSdkStatus = DaemonAuthDeviceFlowStatus;
export type DaemonAuthDeviceFlowSdkErrorKind = DaemonAuthDeviceFlowErrorKind;

/** Returned from `POST /workspace/auth/device-flow`. （`POST /workspace/auth/device-flow` の応答。） */
export interface DaemonDeviceFlowStartResult {
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  status: DaemonAuthDeviceFlowSdkStatus;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: number;
  intervalMs: number;
  /** True iff the daemon returned an existing pending entry rather than
   *
   * 日本語
   * デーモンが新たなフローを開始せず、保留中の既存のエントリを返した場合に限り true。プロバイダーごとに一つのフローを引き継ぐ。
   *  starting a fresh flow (per-provider singleton take-over). */
  attached: boolean;
  initiatorClientId?: string;
}

/** Returned from `GET /workspace/auth/device-flow/:id`. （`GET /workspace/auth/device-flow/:id` の応答。） */
export interface DaemonDeviceFlowState {
  deviceFlowId: string;
  providerId: DaemonAuthProviderId;
  status: DaemonAuthDeviceFlowSdkStatus;
  errorKind?: DaemonAuthDeviceFlowSdkErrorKind;
  hint?: string;
  userCode?: string;
  verificationUri?: string;
  verificationUriComplete?: string;
  expiresAt?: number;
  intervalMs?: number;
  lastPolledAt?: number;
  createdAt: number;
  initiatorClientId?: string;
}

export interface DaemonAuthProviderStatus extends DaemonStatusCell {
  kind: 'auth_provider';
  providerId: DaemonAuthProviderId;
  expiresAt?: number;
  /** Best-effort non-PII account label. Never email/phone/username. （取得できた範囲で返す、個人を特定できないアカウントの表示名。メールアドレス、電話番号、ユーザー名は使わない。） */
  accountAlias?: string;
}

/** Returned from `GET /workspace/auth/status`. （`GET /workspace/auth/status` の応答。） */
export interface DaemonAuthStatusSnapshot {
  v: 1;
  workspaceCwd: string;
  /** Currently registered providers and their auth status. （現在登録されているプロバイダーと、その認証状態。） */
  providers: DaemonAuthProviderStatus[];
  /** Pending flows; userCode/verificationUri intentionally redacted (the
   *
   * 日本語
   * 保留中のフロー。userCode と verificationUri は意図的に伏せる。完全な記録は GET /workspace/auth/device-flow/:id で取得する。
   *  full record is fetched via GET /workspace/auth/device-flow/:id). */
  pendingDeviceFlows: Array<{
    deviceFlowId: string;
    providerId: DaemonAuthProviderId;
    expiresAt: number;
  }>;
  /** Provider ids the daemon advertises support for under
   *
   * 日本語
   * デーモンが `POST /workspace/auth/device-flow` で対応を表明しているプロバイダーの ID。
   *  `POST /workspace/auth/device-flow`. */
  supportedDeviceFlowProviders: DaemonAuthProviderId[];
}

export interface DaemonAuthProviderModel {
  id: string;
  contextWindowSize?: number;
  enableThinking?: boolean;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  description?: string;
}

export interface DaemonAuthProviderBaseUrlOption {
  id: string;
  label: string;
  url: string;
  documentationUrl?: string;
  apiKeyUrl?: string;
}

export interface DaemonAuthProviderDescriptor {
  id: string;
  label: string;
  description: string;
  uiGroup?: string;
  protocol: string;
  protocolOptions?: string[];
  baseUrl?: string | DaemonAuthProviderBaseUrlOption[];
  envKey?: string;
  models?: DaemonAuthProviderModel[];
  modelsEditable?: boolean;
  apiKeyPlaceholder?: string;
  documentationUrl?: string;
  showAdvancedConfig?: boolean;
  uiLabels?: {
    flowTitle?: string;
    baseUrlStepTitle?: string;
  };
  steps: Array<
    'protocol' | 'wireApi' | 'baseUrl' | 'apiKey' | 'models' | 'advancedConfig'
  >;
}

export interface DaemonAuthProviderCatalog {
  v: 1;
  workspaceCwd: string;
  providers: DaemonAuthProviderDescriptor[];
  groups: Array<{
    id: 'qwencloud' | 'alibaba' | 'third-party' | 'custom';
    label: string;
    description: string;
    providerIds: string[];
  }>;
}

export interface DaemonAuthProviderInstallRequest {
  providerId: string;
  protocol?: string;
  wireApi?: 'chat-completions' | 'responses';
  baseUrl?: string;
  apiKey: string;
  modelIds?: string[];
  advancedConfig?: {
    /** Replace all advanced form controls; omitted fields otherwise stay unchanged. （詳細フォームの設定項目をすべて置き換える。この指定がなければ、省略したフィールドは現在の値を保持する。） */
    replaceExisting?: boolean;
    purpose?: 'image' | 'voice';
    enableThinking?: boolean;
    multimodal?: {
      image?: boolean;
      pdf?: boolean;
      audio?: boolean;
      video?: boolean;
    };
    contextWindowSize?: number;
    maxTokens?: number;
  };
}

export interface DaemonAuthProviderInstallResult {
  v: 1;
  providerId: string;
  providerLabel: string;
  authType: string;
  modelId?: string;
  baseUrl?: string;
  message: string;
  runtimeSync?: DaemonModelProviderRuntimeSyncResult;
}

/** A frame in the SSE event stream. （SSE イベントストリームの 1 フレーム。） */
export interface DaemonEvent {
  /**
   * Monotonic per-session id; pass back as `Last-Event-ID` to resume.
   *
   * Optional because terminal/synthetic frames (notably `stream_error`)
   * are emitted without an `id` line so they don't pollute the
   * Last-Event-ID sequence the client uses for resume tracking. Consumers
   * persisting the last-seen id should ignore frames where `id === undefined`.
   *
   * 日本語
   * セッションごとに単調増加する ID。再開時には `Last-Event-ID` として送り返す。
   * 終端フレームや合成フレーム（特に `stream_error`）は、クライアントが再開位置に使う Last-Event-ID の系列を乱さないよう
   * `id` 行なしで送るため、このフィールドは省略可能。
   * 最後に観測した ID を保存する利用側は、`id === undefined` のフレームを読み飛ばす。
   */
  id?: number;
  /** Schema version; clients should ignore frames whose `v` they don't understand. （スキーマのバージョン。クライアントは、認識できない `v` のフレームを読み飛ばす。） */
  v: 1;
  /** Frame discriminator: `session_update`, `permission_request`, etc. （フレームの種別を示す値。`session_update`、`permission_request` など。） */
  type: string;
  /** Frame payload — opaque JSON. （フレームのペイロード。内部構造を規定しない JSON。） */
  data: unknown;
  /** Admitted prompt identifier for events belonging to a specific turn. （特定のターンに属するイベントが持つ、受け付け済みプロンプトの識別子。） */
  promptId?: string;
  /** Envelope metadata, including daemon-emitted timestamps when available. （エンベロープのメタデータ。取得可能な場合はデーモンが付与したタイムスタンプも含む。） */
  _meta?: Record<string, unknown>;
  originatorClientId?: string;
}

export interface PromptTextContent {
  type: 'text';
  text: string;
}

export type DaemonSessionAttachmentReference = Record<string, unknown> & {
  type: 'image' | 'resource';
  attachmentId: string;
  mimeType: string;
  size: number;
};

export interface DaemonSessionAttachmentData {
  data: string;
  mimeType: string;
}

/**
 * The set of content blocks the daemon's prompt route accepts. The full ACP
 * `ContentBlock` union is wider; SDK clients can pass any of those shapes
 * through — the route forwards the array verbatim.
 *
 * 日本語
 * デーモンのプロンプトルートが受け付けるコンテンツブロックの集合。
 * ACP の `ContentBlock` ユニオン全体はさらに広く、SDK のクライアントはそれらの形式も渡せる。
 * ルートは受け取った配列をそのまま転送する。
 */
export type PromptContentBlock = PromptTextContent | Record<string, unknown>;

/** Returned from `POST /session/:id/prompt`. （`POST /session/:id/prompt` の応答。） */
export interface PromptResult {
  stopReason: string;
  branchPoint?: DaemonBranchPoint;
  [key: string]: unknown;
}

export interface PermissionOutcomeCancelled {
  outcome: 'cancelled';
}

export interface PermissionOutcomeSelected {
  outcome: 'selected';
  optionId: string;
}

export type PermissionOutcome =
  | PermissionOutcomeCancelled
  | PermissionOutcomeSelected;

export interface PermissionResponse {
  /** Execution permission displayed when approving a DAC plan. （DAC プランの承認時に表示する実行権限。） */
  expectedPlanExecutionMode?: string;
  outcome: PermissionOutcome;
  /** Answers to ask_user_question, keyed by its `answerKey`. （ask_user_question への回答。各質問の `answerKey` をキーとする。） */
  answers?: Record<string, string>;
  [key: string]: unknown;
}

export interface DaemonMessageGroupsSnapshot {
  snapshot: string;
  groups: Array<{
    id: string;
    promptId?: string;
    promptIds?: string[];
    recordIds: string[];
  }>;
}

export interface DaemonDeleteMessageGroupsResult {
  deletedGroupIds: string[];
  deletedPromptIds: string[];
}

export interface DaemonRewindSnapshotInfo {
  promptId: string;
  daemonPromptId?: string;
  turnIndex: number;
  timestamp: string;
  diffStats: { filesChanged: number; insertions: number; deletions: number };
}

export interface DaemonRewindResult {
  rewound: boolean;
  targetTurnIndex: number;
  filesChanged: string[];
  filesFailed: string[];
}

// ---------------------------------------------------------------------------
// Issue #4514 T3.9: workspace + session hooks diagnostic surfaces.
// ---------------------------------------------------------------------------
//
// 日本語
// Issue #4514 T3.9：ワークスペースとセッションのフックに関する診断情報。

/**
 * Widened event-name union for hook events. Core's `HookEventName` is a
 * closed enum; the `(string & {})` arm keeps SDK consumers forward-compat
 * when the daemon returns a new event name not yet in the SDK's enum.
 *
 * 日本語
 * フックのイベント名を表す拡張可能なユニオン型。
 * Core の `HookEventName` は列挙型だが、`(string & {})` も許可しておくことで、デーモンが SDK
 * の列挙値にまだない新しいイベント名を返しても、SDK の利用側は扱える。
 */
export type DaemonHookEventName =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'PostToolBatch'
  | 'Notification'
  | 'UserPromptSubmit'
  | 'UserPromptExpansion'
  | 'SessionStart'
  | 'Stop'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'PreCompact'
  | 'PostCompact'
  | 'SessionEnd'
  | 'PermissionRequest'
  | 'PermissionDenied'
  | 'StopFailure'
  | 'TodoCreated'
  | 'TodoCompleted'
  | 'InstructionsLoaded'
  | 'FileChanged'
  | (string & {});

export type DaemonHookMatcherKind =
  | 'toolName'
  | 'agentType'
  | 'trigger'
  | 'sessionTrigger'
  | 'error'
  | 'notificationType'
  | 'commandName'
  | 'filePath';

export interface DaemonHookEventMeta {
  description: string;
  matcherKind?: DaemonHookMatcherKind;
}

export interface DaemonCommandHookConfig {
  type: 'command';
  command: string;
  name?: string;
  description?: string;
  timeout?: number;
  env?: Record<string, string>;
  async?: boolean;
  shell?: 'bash' | 'powershell';
  statusMessage?: string;
}

export interface DaemonHttpHookConfig {
  type: 'http';
  url: string;
  name?: string;
  description?: string;
  timeout?: number;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  if?: string;
  statusMessage?: string;
  once?: boolean;
}

export interface DaemonFunctionHookConfig {
  type: 'function';
  id?: string;
  name?: string;
  description?: string;
  timeout?: number;
  errorMessage?: string;
  statusMessage?: string;
}

export interface DaemonPromptHookConfig {
  type: 'prompt';
  prompt: string;
  name?: string;
  description?: string;
  timeout?: number;
  model?: string;
  statusMessage?: string;
}

export interface DaemonUnknownHookConfig {
  type: string;
  name?: string;
  description?: string;
  timeout?: number;
  statusMessage?: string;
}

export type DaemonHookConfig =
  | DaemonCommandHookConfig
  | DaemonHttpHookConfig
  | DaemonFunctionHookConfig
  | DaemonPromptHookConfig
  | DaemonUnknownHookConfig;

export type DaemonHookSource =
  | 'project'
  | 'user'
  | 'system'
  | 'extensions'
  | 'session';

export interface DaemonHookEntry {
  kind: 'hook';
  eventName: DaemonHookEventName;
  config: DaemonHookConfig;
  source: DaemonHookSource;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /** Why a disabled hook is off (e.g. 'untrusted'); absent when enabled. （フックが無効になっている理由（例：'untrusted'）。有効な場合は省略する。） */
  disabledReason?: string;
  hookId?: string;
  skillRoot?: string;
}

export interface DaemonWorkspaceHooksStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  disabled: boolean;
  hooks: DaemonHookEntry[];
  events: Record<string, DaemonHookEventMeta>;
  /** Project hooks await the user's approval; see the hooks approve control. （プロジェクトのフックがユーザーの承認を待っている。フックの承認操作を参照。） */
  pendingApproval?: boolean;
  /** Sanitized display lines of the withheld hooks, for the approval prompt. （承認待ちのため保留したフックの内容を、安全に表示できる形に整えた行。承認プロンプトに表示する。） */
  pendingApprovalHooks?: string[];
  /**
   * The hash of the block the prompt renders. Echo it back to
   * `approveWorkspaceHooks` so the decision binds to the exact block the
   * user reviewed; a block that changed since the render stays pending.
   *
   * 日本語
   * プロンプトに表示したブロックのハッシュ。`approveWorkspaceHooks` にこの値を送り返すと、
   * 判断がユーザーが確認したブロックと厳密に結び付く。表示後に変更されたブロックは承認待ちのまま残る。
   */
  pendingApprovalHash?: string;
  errors?: DaemonStatusCell[];
}

export interface DaemonSessionHooksStatus {
  v: 1;
  sessionId: string;
  workspaceCwd: string;
  disabled: boolean;
  hooks: DaemonHookEntry[];
  errors?: DaemonStatusCell[];
}

// ---------------------------------------------------------------------------
// Workspace extensions diagnostic surface.
// ---------------------------------------------------------------------------
//
// 日本語
// ワークスペースの拡張機能に関する診断情報。

export type DaemonExtensionInstallType =
  | 'git'
  | 'local'
  | 'link'
  | 'archive-url'
  | 'github-release'
  | 'npm'
  | 'snapshot';

export type DaemonExtensionOriginSource =
  | 'QwenCode'
  | 'Claude'
  | 'Gemini'
  | 'Qoder'
  | 'AgentPlugins';

export interface DaemonExtensionCapabilities {
  mcpServerCount: number;
  skillCount: number;
  agentCount: number;
  hookCount: number;
  commandCount: number;
  contextFileCount: number;
  channelCount: number;
  hasSettings: boolean;
}

export type DaemonExtensionUpdateState =
  | 'checking for updates'
  | 'updated, needs restart'
  | 'updated with warnings'
  | 'updating'
  | 'updated'
  | 'update available'
  | 'up to date'
  | 'error'
  | 'not updatable'
  | 'unknown';

export interface DaemonExtensionDetails {
  mcpServers: string[];
  commands: string[];
  skills: string[];
  agents: string[];
  contextFiles: string[];
  settings: string[];
}

export interface DaemonExtensionEntry {
  kind: 'extension';
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  version: string;
  isActive: boolean;
  path: string;
  source?: string;
  installType?: DaemonExtensionInstallType;
  originSource?: DaemonExtensionOriginSource;
  ref?: string;
  autoUpdate?: boolean;
  credentialPersistence?: 'stored' | 'one_time';
  updateState?: DaemonExtensionUpdateState;
  capabilities: DaemonExtensionCapabilities;
  details?: DaemonExtensionDetails;
}

export interface DaemonWorkspaceExtensionsStatus {
  v: 1;
  workspaceCwd: string;
  initialized: boolean;
  extensions: DaemonExtensionEntry[];
  errors?: DaemonStatusCell[];
}

export type DaemonExtensionSummary = Omit<
  DaemonExtensionEntry,
  'capabilities' | 'details'
>;

export type DaemonWorkspaceExtensionSummaries = Omit<
  DaemonWorkspaceExtensionsStatus,
  'extensions'
> & { extensions: DaemonExtensionSummary[] };

export interface ExtensionInstallRequest {
  /** Git, GitHub, npm, or an absolute path on the daemon host. （Git、GitHub、npm、またはデーモンホスト上の絶対パス。） */
  source: string;
  credentialPersistence?: 'stored' | 'one_time';
  ref?: string;
  autoUpdate?: boolean;
  allowPreRelease?: boolean;
  registry?: string;
  consent?: boolean;
}

export interface ExtensionArchiveInstallRequest {
  archive: Blob;
  filename: string;
  consent?: boolean;
}

export type ExtensionInitialActivation =
  | { scope: 'user' }
  | { scope: 'workspace'; workspaceId: string };

export interface ExtensionManagementInstallRequest
  extends ExtensionInstallRequest {
  consent: true;
  activation: ExtensionInitialActivation;
}

export type ExtensionActivationState = 'enabled' | 'disabled';
export type ExtensionWorkspaceActivation = ExtensionActivationState | null;
export type ExtensionWorkspaceBatchActivationState =
  | ExtensionActivationState
  | 'inherit';

export interface ExtensionCatalogEntry {
  id: string;
  name: string;
  version: string;
  installType?: DaemonExtensionInstallType;
  credentialPersistence?: 'stored' | 'one_time';
  defaultActivation: ExtensionActivationState;
  workspaceOverrideCount: number;
}

export interface ExtensionCatalog {
  v: 1;
  generation: number;
  extensions: ExtensionCatalogEntry[];
}

export interface WorkspaceExtensionProjectionEntry {
  extensionId: string;
  name: string;
  version: string;
  defaultActivation: ExtensionActivationState;
  workspaceActivation: ExtensionWorkspaceActivation;
  effectiveActivation: ExtensionActivationState;
  activationSource:
    | 'cli_override'
    | 'workspace_override'
    | 'legacy_path_rule'
    | 'default';
}

export interface WorkspaceExtensionProjection {
  v: 1;
  workspaceId: string;
  workspaceCwd: string;
  trusted: boolean;
  desiredGeneration: number;
  appliedGeneration: number;
  extensions: WorkspaceExtensionProjectionEntry[];
}

export interface WorkspaceExtensionSkillState {
  name: string;
  defaultEnabled: boolean;
  workspaceEnabled: boolean | null;
  effectiveEnabled: boolean;
  disabledReason?: 'hard' | 'default' | 'inactive_extension';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
}

export interface WorkspaceExtensionState {
  v: 1;
  workspaceId: string;
  workspaceCwd: string;
  extensionId: string;
  name: string;
  skills: WorkspaceExtensionSkillState[];
}

export interface ExtensionStateUpdate {
  skills: Array<{ name: string; state: ExtensionActivationState }>;
}

export interface ExtensionInstallResponse {
  accepted: true;
  operationId: string;
}

export type ExtensionMutationResponse = ExtensionInstallResponse;

export type ExtensionOperationState =
  | 'queued'
  | 'running'
  | 'waiting_for_input'
  | 'succeeded'
  | 'succeeded_with_refresh_error'
  | 'succeeded_with_warnings'
  | 'failed';

export interface ExtensionOperationResult {
  status:
    | 'installed'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'uninstalled'
    | 'checked'
    | 'refreshed';
  source?: string;
  name?: string;
  version?: string;
  credentialPersistence?: 'stored' | 'one_time';
  credentialStorage?: 'keychain' | 'encrypted_file';
  refreshed?: number;
  failed?: number;
  error?: string;
  updated?: boolean;
  reason?: string;
  states?: Record<string, DaemonExtensionUpdateState>;
  resourceStates?: { skills: WorkspaceExtensionSkillState[] };
  results?: Array<
    ExtensionDefaultActivationBatchItem | ExtensionWorkspaceActivationBatchItem
  >;
}

export interface ExtensionDefaultActivationBatchItem {
  name: string;
  defaultActivation: ExtensionActivationState;
}

export interface ExtensionWorkspaceActivationBatchItem {
  name: string;
  workspaceActivation: ExtensionWorkspaceActivation;
  effectiveActivation: ExtensionActivationState;
}

export interface ExtensionOperationStatus {
  v: 1;
  operationId: string;
  operation: string;
  status: ExtensionOperationState;
  phase?: 'preparing' | 'committing' | 'reconciling';
  createdAt: number;
  updatedAt: number;
  source?: string;
  name?: string;
  result?: ExtensionOperationResult;
  interaction?: ExtensionPendingInteraction;
  error?: string;
  code?: string;
  warnings?: Array<{
    workspaceId?: string;
    workspaceCwd: string;
    code?: string;
    error: string;
  }>;
}

export interface ExtensionActiveOperations {
  v: 1;
  operations: ExtensionOperationStatus[];
}

export type ExtensionPendingInteraction =
  | ExtensionMarketplacePluginInteraction
  | ExtensionSettingInteraction;

export interface ExtensionMarketplacePluginInteraction {
  id: string;
  kind: 'marketplace_plugin';
  marketplace: { name: string };
  plugins: Array<{
    name: string;
    description?: string;
    source: string;
    category?: string;
    tags?: string[];
  }>;
}

export interface ExtensionSettingInteraction {
  id: string;
  kind: 'setting';
  setting: {
    name: string;
    description: string;
    sensitive: boolean;
  };
}

export type ExtensionInteractionResponse =
  | { pluginName: string }
  | { value: string }
  | { cancelled: true };

export interface ExtensionInteractionResponseResult {
  accepted: true;
}

export type ExtensionScope = 'user' | 'workspace';

export interface ExtensionScopeRequest {
  scope: ExtensionScope;
}

export interface ExtensionUpdateCheckResponse {
  states: Record<string, DaemonExtensionUpdateState>;
}

export interface ExtensionRefreshResponse {
  refreshed: number;
  failed: number;
}

/** One Generated UI card's saved view state; revision 0 means never saved. （Generated UI カード 1 枚の保存済み表示状態。リビジョン 0 は一度も保存されていないことを示す。） */
export interface DaemonGeneratedUiState {
  cardId: string;
  revision: number;
  value: unknown;
}

/**
 * Outcome of saving view state. `stale` carries the current revision and value
 * when another view saved first; `too_large` reports the size limit in bytes.
 *
 * 日本語
 * 表示状態を保存した結果。別のビューが先に保存していた場合は `stale` で現在のリビジョンと値を返す。
 * `too_large` の場合はサイズ上限をバイト単位で返す。
 */
export type DaemonGeneratedUiStateWriteResult =
  | { outcome: 'saved'; cardId: string; revision: number }
  | { outcome: 'stale'; cardId: string; revision: number; value: unknown }
  | { outcome: 'too_large'; cardId: string; limitBytes: number };

export interface DaemonMcpAppToolCall {
  serverName: string;
  resourceUri: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface DaemonMcpAppToolResult {
  content?: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
    [key: string]: unknown;
  }>;
  isError?: boolean;
  structuredContent?: unknown;
  [key: string]: unknown;
}

export interface DaemonSubscriptionConfig {
  enabled: boolean;
  signedIn?: boolean;
  plansUrl?: string;
}

export interface DaemonSubscriptionUserInfo {
  sub: string;
  name: string;
  email: string;
  member_type: string;
}

export interface DaemonSubscriptionFlow {
  id: string;
  status: 'waiting' | 'ready' | 'error' | 'cancelled';
  authorizationUrl?: string;
  userInfo?: DaemonSubscriptionUserInfo;
  errorCode?: string;
  errorStage?:
    | 'device'
    | 'exchange'
    | 'credentials'
    | 'userinfo'
    | 'refresh'
    | 'revoke'
    | 'cleanup';
  errorStatus?: number;
  retryAfterMs?: number;
}

export interface DaemonSubscriptionActivation {
  authType: 'qwen-subscription';
  modelId: string;
  runtimeSync: DaemonModelProviderRuntimeSyncResult;
}

/**
 * WeChat login state. The credential is process-global (one account.json in
 * the daemon's home), so these views are served outside any workspace scope.
 * Neither carries the bot token: it is consumed by the daemon when it saves
 * the account and is never returned to a client.
 *
 * 日本語
 * WeChat のログイン状態。認証情報はプロセス全体で共有し、デーモンのホームに 1 つの account.json を保存するため、
 * これらのビューは個別のワークスペースに属さない。どちらのビューにもボットトークンは含めない。
 * デーモンがアカウントを保存するときに使い、クライアントには返さない。
 */
export interface DaemonWeixinAccountStatus {
  /** False once the daemon has disposed these routes; login is unavailable. （デーモンがこれらのルートを破棄すると false になり、ログインは利用できない。） */
  enabled: boolean;
  configured: boolean;
  userId?: string;
  savedAt?: string;
}

export interface DaemonWeixinLoginFlow {
  id: string;
  /** Not monotonic: `scanned` can return to `waiting` with a replacement QR. （状態は一方向にだけ進むわけではない。新しい QR コードに切り替わると、`scanned` から `waiting` に戻ることがある。） */
  status: 'waiting' | 'scanned' | 'ready' | 'expired' | 'error';
  /** Block-glyph QR rendering, absent when the encoder could not render it. （ブロック文字で描画した QR コード。エンコーダーが描画できなかった場合は省略する。） */
  qrText?: string;
  /**
   * The URL the operator scans. A live status does not guarantee one: while
   * the daemon mints a replacement after an expiry the view has neither this
   * nor qrText, and terminal views have neither. Derive the scan prompt from
   * these two fields, never from `status`.
   *
   * 日本語
   * オペレーターがスキャンする URL。進行中の状態でも URL があるとは限らない。
   * 期限切れの後、デーモンが代わりのコードを発行している間は、このフィールドと qrText のどちらもない。
   * 終了状態でも両方省略する。スキャンを促すかどうかは `status` から推測せず、この 2 フィールドで判断する。
   */
  qrcodeUrl?: string;
  /** Set on the failure terminals only; `ready` carries none. （失敗による終了状態のときだけ設定する。`ready` では省略する。） */
  errorCode?: string;
}
