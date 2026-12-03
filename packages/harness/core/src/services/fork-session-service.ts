/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話セッションの「フォーク（fork、分岐）」を作るサービス。
// 既存セッション（source）の会話記録（transcript、JSONL）を、新しいセッション ID（target）の
// 新しいファイルとしてコピーし、そこから別の会話を続けられるようにする（Git のブランチに近いイメージ）。
// 主な呼び出し元:
// - packages/harness/cli/src/ui/commands/branchCommand.ts（/branch コマンド: 実行中の会話を分岐）
// - packages/harness/cli/src/ui/hooks/useSessionBrowser.ts（過去セッションを選んでフォークして再開）
// コピー対象: 会話メッセージ、ファイル編集履歴のチェックポイント（file history）、モード・タグ・実行時設定、
// 大きなツール結果の置換情報（content replacement）、作業ディレクトリ一覧など。
// 途中で失敗した場合は、作りかけの成果物をロールバック（削除）して中途半端なセッションを残さない。
import { stat } from 'node:fs/promises';
import {
  beginResumeRead,
  type ResumeReadAttempt,
} from './transcript/resume-read-budget.js';
import * as path from 'node:path';
import type {
  SessionWriterStateSnapshot,
  TranscriptStore,
} from './transcript/store.js';
import type { SessionWriterForkSnapshot } from './transcript/session-writer.js';
import {
  countDisplayMessages,
  countUserMessages,
  getFirstUserMessage,
  getSessionWorkspaceDirectories,
  isSafeSessionFileStem,
  listTranscriptSessions,
  type TranscriptSessionInfo,
} from './transcriptSessionService.js';
import { getSessionTranscriptPath } from './transcript-paths.js';
import { SessionStateStore } from './session-state-store.js';
import {
  isTranscriptMessage,
  type ContentReplacementEntry,
  type CustomTitleEntry,
  type Entry,
  type ModeEntry,
  type RuntimeConfigEntry,
  type SessionMode,
  type TagEntry,
  type TranscriptMessage,
  type TranscriptWorktreeSession,
} from '../protocol/transcript/entry.js';
import {
  copyFileHistoryBackupFiles,
  deleteFileCheckpointSession,
  resolveFileCheckpointRoot,
  type FileHistorySnapshot,
} from '../file-history/file-history.js';
import type { Message } from '../protocol/transcript/message.js';
import { getDisplayablePromptText } from '../protocol/transcript/message-utils.js';
import { getErrorMessage } from '../utils/errors.js';
import { runLogger } from '../utils/runLogger.js';
import { isValidSessionIdUuid } from '../utils/sessionIdValidation.js';
import { assertResumeDropsTurn } from './resumeSessionAt.js';
import { projectTranscriptMessages } from './transcript/resume-projector.js';
import { selectHistoricalLineage } from './transcript/historical-lineage.js';
import {
  TranscriptRepository,
  type TranscriptResumeReadState,
} from './transcript/repository.js';

// 【補足】フォーク処理固有のエラー。呼び出し側は instanceof で判別して、ユーザー向けメッセージとして表示する。
export class ForkSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForkSessionError';
  }
}

// 【補足】createFork() の入力。projectRoot / targetSessionId が新セッション側、source* が元セッション側の情報。
export interface ForkSessionInput {
  /** 新 Fork 的 transcript 与 SessionState 归属根。 （新しいフォークの transcript と SessionState が属するルートディレクトリ。） */
  projectRoot: string;
  /** 新 Fork 的运行目录；默认与 artifact 根相同。 （新しいフォークの実行ディレクトリ。既定では成果物（artifact）のルートと同じ。） */
  targetCwd?: string;
  sourceSessionId: string;
  /** Exact resolved source path for historical and cross-worktree forks. （過去セッションや別 worktree のセッションをフォークする場合の、解決済みの正確な元ファイルパス。） */
  sourceSessionPath?: string;
  /** Project root that owns sourceSessionPath. Defaults to projectRoot. （sourceSessionPath を所有するプロジェクトルート。既定は projectRoot。） */
  sourceProjectRoot?: string;
  sourceSessionInfo?: TranscriptSessionInfo;
  targetSessionId: string;
  /** Keep the source chain only through this entry UUID. （元の会話チェーンを、このエントリ UUID までだけ残す（それ以降は切り捨てる）。） */
  resumeSessionAt?: string;
  /** Refuse the truncation unless the discarded range belongs to this turn. （切り捨てられる範囲がこのターンに属する場合を除き、切り捨てを拒否する（誤った位置での分岐を防ぐ安全策）。） */
  resumeDropsTurn?: string;
  targetTitle?: string;
  /** Effective worktree state for the new session; null means target cwd. （新セッションの実効 worktree 状態。null は target の cwd を使うことを意味する。） */
  targetWorktreeSession?: TranscriptWorktreeSession | null;
  /**
   * Authoritative state owned by a currently running session.
   *
   * Interactive branching must not rediscover its own conversation through
   * the session catalog: the active writer may still have pending entries, and
   * macOS can deny a second open of a long-lived transcript even though the
   * process still owns the live conversation. Historical-session forks omit
   * this snapshot and continue to load the source transcript from disk.
   *
   * 日本語
   * 現在実行中のセッションが所有している、正となる（authoritative）状態。
   *
   * 対話中の分岐では、自分自身の会話をセッション一覧から再発見してはならない。アクティブな Writer には
   * まだ書き込み待ちのエントリがあるかもしれないし、macOS では、プロセスがまだ生きている会話を所有していても、
   * 長時間開いている transcript を 2 回目に開こうとすると拒否されることがある。
   * 過去セッションのフォークではこのスナップショットを省略し、従来どおりディスクから元の transcript を読む。
   */
  runtimeSnapshot?: ForkSessionRuntimeSnapshot;
  /**
   * Fail the fork when any checkpoint backup blob cannot be copied. Defaults to
   * false: a missing source blob must not block branching; the copy reports it
   * and the fork keeps the snapshots it could migrate.
   *
   * 日本語
   * チェックポイントのバックアップ blob を 1 つでもコピーできなければフォークを失敗させる。既定は false:
   * 元の blob が欠けていても分岐を妨げてはならない。コピー処理がそれを報告し、フォークは移行できた
   * スナップショットだけを保持する。
   */
  strictFileHistoryRestore?: boolean;
}

// 【補足】実行中セッションから取ったスナップショット。Writer のフォーク用スナップショット
// （transcript/session-writer.ts の SessionWriterForkSnapshot）に、作業ディレクトリとファイル履歴を足したもの。
// `extends` は Java のインターフェース継承と同じ感覚で、親のプロパティをすべて引き継ぐ。
export interface ForkSessionRuntimeSnapshot extends SessionWriterForkSnapshot {
  directories?: readonly string[];
  fileHistorySnapshots?: readonly FileHistorySnapshot[];
}

// 【補足】captureActiveSessionSnapshot() の入力。messages は UI 側が保持している現在の会話メッセージ。
// `Omit<T, K>` は型 T から K のプロパティを除いた型（type/sessionId/timestamp はここで補うので不要）。
export interface CaptureActiveForkSnapshotInput {
  projectRoot: string;
  sourceSessionId: string;
  /** 已解析的活动 Writer 路径，兼容历史会话的实际归属。 （解決済みのアクティブな Writer のパス。過去セッションの実際の所属場所にも対応するため。） */
  sourceSessionPath?: string;
  messages: readonly Message[];
  directories?: readonly string[];
  fileHistorySnapshots?: readonly FileHistorySnapshot[];
  runtimeConfig?: Omit<RuntimeConfigEntry, 'type' | 'sessionId' | 'timestamp'>;
}

// 【補足】createFork() の結果。新セッションをすぐ再開（resume）するのに必要な情報一式を返す。
export interface ForkSessionResult {
  /** Exact newly written entries, including metadata, for initial mirroring. （新しく書き込まれたエントリ（メタデータを含む）そのもの。初期のミラーリング用。） */
  entries: readonly Entry[];
  sessionId: string;
  sessionPath: string;
  messages: Message[];
  fileHistorySnapshots: FileHistorySnapshot[];
  runtimeConfig?: RuntimeConfigEntry;
  directories?: string[];
  sourceSessionInfo: TranscriptSessionInfo;
  worktreeSession: TranscriptWorktreeSession | null;
  forkedFrom: {
    sessionId: string;
    messageUuid: string;
  };
  /** Target transcript's freshly written writer state; lets resume skip re-reading it. （新しく書かれた target transcript の Writer 状態。これがあれば resume 時に再読み込みを省ける。） */
  resumeState: TranscriptResumeReadState;
}

// 【補足】フォーク元から読み取った状態の内部表現。実行中スナップショット経由でもディスク読み込み経由でも、
// いったんこの形に揃えてから selectForkSourceAt() → buildForkEntries() に渡す。
interface ForkSourceState {
  transcriptChain: TranscriptMessage[];
  messages: Message[];
  fileHistorySnapshots: FileHistorySnapshot[];
  runtimeConfig?: RuntimeConfigEntry;
  directories?: string[];
  contentReplacements: ReadonlyArray<
    ContentReplacementEntry['replacements'][number]
  >;
  mode?: SessionMode;
  tag?: string;
  sourceSessionInfo: TranscriptSessionInfo;
}

// 【補足】書き込んだエントリから、新セッション用の Writer 状態（resume 時の再読み込みを省くためのキャッシュ）を組み立てる。
// `(entry): entry is X => ...` は型ガード付きのコールバックで、find/filter の結果が X 型に絞り込まれる。
// `...(cond ? { a } : {})` は「条件を満たすときだけプロパティを追加する」TypeScript/JS の定番イディオム。
function buildForkWriterState(
  entries: readonly Entry[],
  mainParentUuid: string,
): SessionWriterStateSnapshot {
  const customTitle = entries.find(
    (entry): entry is CustomTitleEntry => entry.type === 'custom-title',
  );
  const tag = entries.find((entry): entry is TagEntry => entry.type === 'tag');
  const mode = entries.find(
    (entry): entry is ModeEntry => entry.type === 'mode',
  );
  const runtimeConfig = entries.find(
    (entry): entry is RuntimeConfigEntry => entry.type === 'runtime-config',
  );
  const contentReplacements = entries.find(
    (entry): entry is ContentReplacementEntry =>
      entry.type === 'content-replacement',
  );
  return {
    messageUuids: entries
      .filter((entry): entry is TranscriptMessage => isTranscriptMessage(entry))
      .map((entry) => entry.uuid),
    mainParentUuid,
    ...(customTitle ? { customTitle: customTitle.customTitle } : {}),
    ...(tag ? { tag: tag.tag } : {}),
    ...(runtimeConfig ? { runtimeConfig } : {}),
    ...(mode ? { mode: mode.mode } : {}),
    ...(contentReplacements
      ? { contentReplacements: contentReplacements.replacements }
      : {}),
  };
}

// 【補足】フォーク処理の本体クラス。TranscriptStore（transcript の読み書きを担う層）をコンストラクタで受け取る。
// `constructor(private readonly store: ...)` はパラメータプロパティ構文で、フィールド宣言と代入を同時に行う。
export class ForkSessionService {
  constructor(private readonly store: TranscriptStore) {}

  // 【補足】実行中のセッションをフォークする前に、その時点の状態をスナップショットとして取得する。
  // 呼び出し元: packages/harness/cli/src/ui/commands/branchCommand.ts（/branch の実行時）。
  // 手順:
  // 1. 既存の Writer（書き込み中のファイルハンドル）を取得する。無ければエラー。
  // 2. beginResumeRead() で読み込み枠（同時読み込み数の制限）を確保してから、Writer にフォーク用スナップショットを作らせる。
  // 3. Writer 経由で transcript を 'historical' ビューで読み、全履歴のチェーンを得る。
  // 4. 実行時設定・作業ディレクトリ・ファイル履歴を補って返す。finally で枠の解放と Writer のクローズを必ず行う。
  async captureActiveSessionSnapshot(
    input: CaptureActiveForkSnapshotInput,
  ): Promise<ForkSessionRuntimeSnapshot> {
    assertSafeSourceSessionId(input.sourceSessionId);
    const sourceSessionPath =
      input.sourceSessionPath ??
      getSessionTranscriptPath(input.projectRoot, input.sourceSessionId);
    const writer = await this.store.acquireExistingSessionWriter({
      filePath: sourceSessionPath,
      sessionId: input.sourceSessionId,
    });
    if (!writer) {
      throw new ForkSessionError(
        `Active transcript writer for session "${input.sourceSessionId}" is unavailable.`,
      );
    }

    let attempt: ResumeReadAttempt | undefined;
    try {
      // 先准入再进入追加顺序域，避免持锁等待另一恢复读取的 flush。
      // 先に読み込みの許可（admission）を得てから追記の順序管理領域に入る。こうすることで、
      // ロックを持ったまま別の復元読み込みの flush を待つ（デッドロック的な待ち）事態を避ける。
      attempt = await beginResumeRead();
      const snapshot = await writer.createForkSnapshot(input.messages);
      const historical = await writer.withTranscriptRead((filePath) =>
        new TranscriptRepository().readForResume(filePath, {
          sessionId: input.sourceSessionId,
          attempt: attempt!,
          view: 'historical',
        }),
      );
      if (!historical)
        throw new ForkSessionError(
          'Active transcript disappeared during fork.',
        );
      const runtimeConfig =
        snapshot.runtimeConfig ??
        (input.runtimeConfig
          ? {
              type: 'runtime-config' as const,
              ...input.runtimeConfig,
              sessionId: input.sourceSessionId,
              timestamp: Date.now(),
            }
          : undefined);
      return {
        ...snapshot,
        transcriptChain: [...historical.chain],
        ...(runtimeConfig ? { runtimeConfig } : {}),
        directories: snapshot.workspaceDirectories
          ? [...snapshot.workspaceDirectories]
          : input.directories
            ? [...input.directories]
            : undefined,
        fileHistorySnapshots: [...(input.fileHistorySnapshots ?? [])],
      };
    } finally {
      attempt?.finish();
      await writer.close();
    }
  }

  // 【補足】フォークを作成するメイン処理。手順:
  // 1. 入力検証（target は正しい UUID で、source と異なること）。
  // 2. 元の状態を読む（実行中スナップショットがあればそれ、無ければディスクの transcript）。
  // 3. resumeSessionAt が指定されていれば、その地点までに会話を切り詰める（selectForkSourceAt）。
  // 4. 新セッション用のエントリ一式を組み立てる（buildForkEntries）。
  // 5. transcript ファイルを排他的に新規作成 → チェックポイントの blob をコピー → SessionState を作成。
  //    途中で失敗したら、作った分だけロールバックする。target が既に存在すれば（EEXIST）専用エラーにする。
  // 6. 作ったファイルの stat から resume 用状態を組み立て、結果を返す。
  async createFork(input: ForkSessionInput): Promise<ForkSessionResult> {
    const forkStartedAt = Date.now();
    // 【補足】phase は各工程の開始・終了・失敗と所要時間をログに残すための小さなラッパー。
    // `async <T>(...)` はジェネリックなアロー関数で、run の戻り値の型 T をそのまま返す。
    const phase = async <T>(
      name: string,
      run: () => Promise<T>,
      details?: Record<string, unknown>,
    ): Promise<T> => {
      const startedAt = Date.now();
      runLogger.log('[fork]', {
        phase: name,
        event: 'started',
        sourceSessionId: input.sourceSessionId,
        targetSessionId: input.targetSessionId,
        ...details,
      });
      try {
        const value = await run();
        runLogger.log('[fork]', {
          phase: name,
          event: 'finished',
          durationMs: Date.now() - startedAt,
          sourceSessionId: input.sourceSessionId,
          targetSessionId: input.targetSessionId,
          ...details,
        });
        return value;
      } catch (error) {
        runLogger.log('[fork]', {
          phase: name,
          event: 'failed',
          durationMs: Date.now() - startedAt,
          sourceSessionId: input.sourceSessionId,
          targetSessionId: input.targetSessionId,
          error: getErrorMessage(error),
          ...details,
        });
        throw error;
      }
    };
    const { sourceSessionPath, sourceProjectRoot } =
      resolveSourceLocation(input);
    const targetSessionPath = getSessionTranscriptPath(
      input.projectRoot,
      input.targetSessionId,
    );

    if (!isValidSessionIdUuid(input.targetSessionId)) {
      throw new ForkSessionError(
        `Target session "${input.targetSessionId}" must be a valid UUID.`,
      );
    }
    if (input.targetSessionId === input.sourceSessionId) {
      throw new ForkSessionError(
        `Target session "${input.targetSessionId}" must be different from the source session.`,
      );
    }
    // 【補足】実行中セッション（runtimeSnapshot あり）ならメモリ上の状態を、そうでなければディスクから読む。
    const loadedSource = await phase('load_source', () =>
      input.runtimeSnapshot
        ? Promise.resolve(this.readRuntimeSnapshot(input))
        : this.readPersistedSource(input, sourceSessionPath, sourceProjectRoot),
    );
    const source = selectForkSourceAt(
      loadedSource,
      input.resumeSessionAt,
      input.resumeDropsTurn,
      input.sourceSessionId,
    );
    const transcriptChain = source.transcriptChain;
    if (transcriptChain.length === 0) {
      throw new ForkSessionError('No conversation to branch.');
    }

    const messages = source.messages;
    if (
      !messages.some(
        (message) => message.type === 'user' || message.type === 'assistant',
      )
    ) {
      throw new ForkSessionError('No conversation to branch.');
    }

    const forkedFrom = {
      sessionId: input.sourceSessionId,
      messageUuid: transcriptChain.at(-1)!.uuid,
    };
    const directories = source.directories;

    const buildEntriesStartedAt = Date.now();
    const { entries, fileHistorySnapshots } = this.buildForkEntries({
      sourceSessionId: input.sourceSessionId,
      targetSessionId: input.targetSessionId,
      transcriptChain,
      fileHistorySnapshots: source.fileHistorySnapshots,
      contentReplacements: source.contentReplacements,
      runtimeConfig: source.runtimeConfig,
      mode: source.mode,
      tag: source.tag,
      title: input.targetTitle,
      targetCwd: input.targetCwd ?? input.projectRoot,
      targetWorktreeSession: input.targetWorktreeSession ?? null,
    });
    runLogger.log('[fork]', {
      phase: 'build_entries',
      event: 'finished',
      durationMs: Date.now() - buildEntriesStartedAt,
      sourceSessionId: input.sourceSessionId,
      targetSessionId: input.targetSessionId,
      entries: entries.length,
      snapshots: fileHistorySnapshots.length,
    });

    const targetStateStore = new SessionStateStore({
      projectRoot: input.projectRoot,
      sessionId: input.targetSessionId,
    });
    // 【補足】ロールバック時に「どこまで作ったか」を判断するためのフラグ。
    let transcriptCreated = false;
    let stateCreated = false;
    let fileHistoryAttempted = false;
    try {
      // Create the target transcript first: createExclusive is the ownership
      // gate, so a duplicate target id never reaches the checkpoint copy below
      // and cannot clobber the existing session's backups.
      //
      // 日本語
      // 最初に target の transcript を作成する。createExclusive が所有権のゲートになっているので、
      // ID が重複した target は下のチェックポイントのコピーまで到達せず、既存セッションのバックアップを
      // 上書きしてしまうことはない。
      await phase('write_transcript', () =>
        this.store.createForkTranscript(targetSessionPath, entries),
      );
      transcriptCreated = true;
      // Fork owns all checkpoint work: copy every referenced blob now, so
      // resuming the new session never writes or copies again.
      //
      // 日本語
      // チェックポイント関連の作業はすべてフォークが担当する。参照されている blob をここで全部コピーしておくので、
      // 新しいセッションを再開するときに再度書き込んだりコピーしたりすることはない。
      if (fileHistorySnapshots.length > 0) {
        fileHistoryAttempted = true;
        await phase(
          'copy_checkpoints',
          () =>
            copyFileHistoryBackupFiles({
              checkpointRoot: resolveFileCheckpointRoot(),
              sourceSessionId: input.sourceSessionId,
              targetSessionId: input.targetSessionId,
              snapshots: fileHistorySnapshots,
              strict: input.strictFileHistoryRestore === true,
            }),
          { snapshots: fileHistorySnapshots.length },
        );
      }
      await phase('create_state', () =>
        targetStateStore.createExclusive(directories),
      );
      stateCreated = true;
    } catch (error) {
      // 【補足】失敗時のロールバック。作成済み・試行済みの成果物だけを削除する。
      // `'code' in error` は「error に code プロパティがあるか」を確かめる型の絞り込み（Node.js のエラーコード判定）。
      if (transcriptCreated || stateCreated || fileHistoryAttempted) {
        await this.rollbackForkArtifacts({
          projectRoot: input.projectRoot,
          sessionId: input.targetSessionId,
          sessionPath: targetSessionPath,
          originalError: error,
          deleteTranscript: transcriptCreated,
          deleteState: stateCreated,
          deleteFileHistory: fileHistoryAttempted,
        });
      }
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'EEXIST'
      ) {
        throw new ForkSessionError(
          `Target session "${input.targetSessionId}" already exists.`,
        );
      }
      throw error;
    }

    runLogger.log('[fork]', {
      phase: 'total',
      event: 'finished',
      durationMs: Date.now() - forkStartedAt,
      sourceSessionId: input.sourceSessionId,
      targetSessionId: input.targetSessionId,
      entries: entries.length,
      snapshots: fileHistorySnapshots.length,
    });
    // 【補足】作成直後の transcript ファイルの stat（デバイス番号・inode・サイズ・更新時刻）を記録しておく。
    // resume 時にこれと現在のファイルが一致すれば「フォーク後に変更されていない」と判断でき、再読み込みを省ける。
    const targetFileStat = await stat(targetSessionPath);
    const resumeState: TranscriptResumeReadState = {
      filePath: targetSessionPath,
      sessionId: input.targetSessionId,
      snapshot: {
        device: targetFileStat.dev,
        inode: targetFileStat.ino,
        size: targetFileStat.size,
        modifiedTimeMs: targetFileStat.mtimeMs,
        changedTimeMs: targetFileStat.ctimeMs,
      },
      writerState: buildForkWriterState(entries, forkedFrom.messageUuid),
      runtimeTailUuid: messages.at(-1)?.uuid ?? null,
      worktreeStates:
        input.targetWorktreeSession?.sessionId === input.targetSessionId
          ? [input.targetWorktreeSession]
          : [],
    };
    return {
      sessionId: input.targetSessionId,
      sessionPath: targetSessionPath,
      entries,
      messages,
      fileHistorySnapshots,
      runtimeConfig: source.runtimeConfig,
      directories,
      sourceSessionInfo: source.sourceSessionInfo,
      worktreeSession: input.targetWorktreeSession ?? null,
      forkedFrom,
      resumeState,
    };
  }

  // 【補足】作成済みのフォーク成果物（transcript、SessionState、ファイル履歴）を削除する公開 API。
  // フォーク後の再開に失敗した場合などに呼び出し側が後始末に使う（packages/harness/cli/src/ui/hooks/useSessionBrowser.ts）。
  // 誤って別セッションのファイルを消さないよう、パスが sessionId から導かれる正規パスと一致するか先に検証する。
  async deleteForkArtifacts(input: {
    projectRoot: string;
    sessionId: string;
    sessionPath: string;
    originalError?: unknown;
  }): Promise<void> {
    const expectedPath = getSessionTranscriptPath(
      input.projectRoot,
      input.sessionId,
    );
    if (path.resolve(input.sessionPath) !== path.resolve(expectedPath)) {
      throw new ForkSessionError(
        `Fork transcript path does not belong to session "${input.sessionId}".`,
      );
    }
    await this.rollbackForkArtifacts({
      ...input,
      deleteFileHistory: true,
    });
  }

  // 【補足】実行中セッションのスナップショット（input.runtimeSnapshot）から ForkSourceState を作る。
  // `input.runtimeSnapshot!` の `!` は非 null アサーション（呼び出し側で存在確認済みなので null でないと宣言する）。
  // projectTranscriptMessages(..., 'runtime') は transcript のエントリを実行時用のメッセージ形式に変換する。
  private readRuntimeSnapshot(input: ForkSessionInput): ForkSourceState {
    const snapshot = input.runtimeSnapshot!;
    const transcriptChain = [...snapshot.transcriptChain];
    const sourceProjectRoot = input.sourceProjectRoot ?? input.projectRoot;
    const sourceSessionPath = getSessionTranscriptPath(
      sourceProjectRoot,
      input.sourceSessionId,
    );
    const directories = snapshot.directories
      ? [...snapshot.directories]
      : snapshot.workspaceDirectories
        ? [...snapshot.workspaceDirectories]
        : undefined;
    const sourceSessionInfo =
      input.sourceSessionInfo ??
      buildSourceSessionInfo({
        sessionId: input.sourceSessionId,
        sessionPath: sourceSessionPath,
        projectRoot: sourceProjectRoot,
        transcriptChain,
        directories,
        customTitle: snapshot.customTitle,
        aiTitle: snapshot.aiTitle,
        lastPrompt: snapshot.lastPrompt,
        isCurrentSession: true,
      });

    return {
      transcriptChain,
      messages: [...projectTranscriptMessages(transcriptChain, 'runtime')],
      fileHistorySnapshots: [...(snapshot.fileHistorySnapshots ?? [])],
      runtimeConfig: snapshot.runtimeConfig,
      directories,
      contentReplacements: (snapshot.contentReplacements ?? []).map(
        (replacement) => ({ ...replacement }),
      ),
      mode: snapshot.mode,
      tag: snapshot.tag,
      sourceSessionInfo,
    };
  }

  // 【補足】ディスク上の transcript からフォーク元の状態を読み込む（過去セッションのフォーク用）。
  private async readPersistedSource(
    input: ForkSessionInput,
    sourceSessionPath: string,
    sourceProjectRoot: string,
  ): Promise<ForkSourceState> {
    // The transcript and the session state file are independent reads; the
    // state store only needs the source identity, so overlap the two.
    //
    // 日本語
    // transcript とセッション状態ファイルは互いに独立した読み込みで、状態ストアは元セッションの
    // 識別情報さえあればよいので、2 つを並行して実行する。
    // 【補足】Promise.all は複数の Promise を並行実行し、すべて完了するのを待つ（どれかが失敗すれば全体が失敗）。
    const [loadResult, stateDirectories] = await Promise.all([
      this.store
        .repository()
        .readForFork(sourceSessionPath, input.sourceSessionId),
      // Legacy transcript metadata remains a valid fallback when encrypted
      // session state is unavailable.
      //
      // 日本語
      // 暗号化されたセッション状態が利用できない場合は、旧来の transcript のメタデータが有効なフォールバックとして残る。
      getSessionWorkspaceDirectories(sourceProjectRoot, input.sourceSessionId),
    ]);
    if (!loadResult) {
      throw new ForkSessionError(
        `Source session "${input.sourceSessionId}" does not exist.`,
      );
    }

    const persistedDirectories = loadResult.metadata.workspaceDirectories.get(
      input.sourceSessionId,
    );
    const directories =
      stateDirectories ??
      (persistedDirectories ? [...persistedDirectories] : undefined);

    const sourceSessionInfo =
      input.sourceSessionInfo ??
      buildSourceSessionInfo({
        sessionId: input.sourceSessionId,
        sessionPath: sourceSessionPath,
        projectRoot: sourceProjectRoot,
        transcriptChain: [...loadResult.chain],
        directories,
        customTitle: loadResult.metadata.customTitles.get(
          input.sourceSessionId,
        ),
        aiTitle: loadResult.metadata.aiTitles.get(input.sourceSessionId),
        lastPrompt: loadResult.metadata.lastPrompts.get(input.sourceSessionId),
        isCurrentSession: false,
      });

    return {
      transcriptChain: [...loadResult.chain],
      messages: [...projectTranscriptMessages(loadResult.chain, 'runtime')],
      fileHistorySnapshots: [...loadResult.fileHistorySnapshots],
      runtimeConfig: loadResult.metadata.runtimeConfigs.get(
        input.sourceSessionId,
      ),
      directories,
      contentReplacements:
        loadResult.contentReplacements.get(input.sourceSessionId) ?? [],
      mode: loadResult.metadata.modes.get(input.sourceSessionId),
      tag: loadResult.metadata.tags.get(input.sourceSessionId),
      sourceSessionInfo,
    };
  }

  // 【補足】分岐セッション用の重複しないタイトルを作る。
  // 例: baseTitle が "Fix bug" なら、まず "Fix bug (Branch)"。既にあれば "Fix bug (Branch 2)"、
  // それもあれば "Fix bug (Branch 3)" … と、既存タイトルで使われていない最小の番号を選ぶ。
  // "(Branch)"（番号なし）は 1 番として扱う。
  async generateUniqueBranchTitle(
    projectRoot: string,
    baseTitle: string,
    options: { excludeSessionIds?: readonly string[] } = {},
  ): Promise<string> {
    const sessions = await listTranscriptSessions(projectRoot, undefined, {
      excludeSessionIds: options.excludeSessionIds,
      lightweight: true,
    });
    const candidate = `${baseTitle} (Branch)`;
    if (!sessions.some((session) => session.displayName === candidate)) {
      return candidate;
    }

    const usedNumbers = new Set<number>([1]);
    const pattern = new RegExp(
      `^${escapeRegExp(baseTitle)} \\(Branch(?: (\\d+))?\\)$`,
    );

    for (const session of sessions) {
      const match = session.displayName.match(pattern);
      if (!match) {
        continue;
      }
      usedNumbers.add(match[1] ? Number.parseInt(match[1], 10) : 1);
    }

    let nextNumber = 2;
    while (usedNumbers.has(nextNumber)) {
      nextNumber += 1;
    }

    return `${baseTitle} (Branch ${nextNumber})`;
  }

  // 【補足】新セッションに書き込むエントリ一式を組み立てる。内容:
  // 1. 会話メッセージ: sessionId を target に差し替え、forkedFrom（元セッションと元メッセージ UUID）を付与。
  // 2. ファイル履歴スナップショット: 残ったメッセージに対応するものだけ。
  // 3. relocated（作業ディレクトリ）と worktree-state。
  // 4. mode / tag / runtime-config / custom-title / content-replacement（元にあれば）。
  // 5. active-leaf（会話の末端と、直近の圧縮（compact）境界）。
  private buildForkEntries(input: {
    sourceSessionId: string;
    targetSessionId: string;
    transcriptChain: TranscriptMessage[];
    fileHistorySnapshots: readonly FileHistorySnapshot[];
    contentReplacements: ReadonlyArray<
      ContentReplacementEntry['replacements'][number]
    >;
    runtimeConfig?: RuntimeConfigEntry;
    mode?: SessionMode;
    tag?: string;
    title?: string;
    targetCwd: string;
    targetWorktreeSession: TranscriptWorktreeSession | null;
  }): { entries: Entry[]; fileHistorySnapshots: FileHistorySnapshot[] } {
    const entries: Entry[] = input.transcriptChain.map((entry) => {
      const commonForkFields = {
        sessionId: input.targetSessionId,
        isSidechain: false,
        forkedFrom: {
          sessionId: input.sourceSessionId,
          messageUuid: entry.uuid,
        },
      };
      const forkedEntry: TranscriptMessage = {
        ...entry,
        ...commonForkFields,
      };
      return forkedEntry;
    });

    // 快照随 fork transcript 一次性落盘，resume 不再逐条补写（每条会撞上
    // AppendChannel 的批量刷盘窗口）。截断点之后的快照没有对应 messageId，丢弃。
    // スナップショットはフォークの transcript と一緒に一度にディスクへ書き出す。resume 時に 1 件ずつ
    // 追記することはしない（1 件ごとに AppendChannel のバッチ書き込みの待ち時間に引っかかるため）。
    // 切り捨て地点より後のスナップショットは対応する messageId が無いので捨てる。
    const liveMessageIds = new Set(
      input.transcriptChain.map((entry) => entry.uuid),
    );
    const fileHistorySnapshots = input.fileHistorySnapshots.filter((snapshot) =>
      liveMessageIds.has(snapshot.messageId),
    );
    for (const snapshot of fileHistorySnapshots) {
      entries.push({
        type: 'file-history-snapshot',
        messageId: snapshot.messageId,
        snapshot,
        isSnapshotUpdate: false,
      });
    }

    entries.push(
      {
        type: 'relocated',
        sessionId: input.targetSessionId,
        relocatedCwd: input.targetCwd,
      },
      {
        type: 'worktree-state',
        sessionId: input.targetSessionId,
        worktreeSession: input.targetWorktreeSession,
      },
    );

    if (input.mode) {
      entries.push({
        type: 'mode',
        sessionId: input.targetSessionId,
        mode: input.mode,
      });
    }

    if (input.tag) {
      entries.push({
        type: 'tag',
        sessionId: input.targetSessionId,
        tag: input.tag,
      });
    }

    if (input.runtimeConfig) {
      entries.push({
        ...input.runtimeConfig,
        sessionId: input.targetSessionId,
        timestamp: Date.now(),
      });
    }

    if (input.title?.trim()) {
      entries.push({
        type: 'custom-title',
        sessionId: input.targetSessionId,
        customTitle: input.title.trim(),
      });
    }

    if (input.contentReplacements.length > 0) {
      entries.push({
        type: 'content-replacement',
        sessionId: input.targetSessionId,
        replacements: input.contentReplacements.map((replacement) => ({
          ...replacement,
        })),
      });
    }

    // The fork copies message records, not the source's active-leaf commits.
    // Commit the latest ordinary Compact boundary in the target session so a
    // fresh bounded resume can safely discard its pre-Compact history.
    //
    // 日本語
    // フォークがコピーするのはメッセージの記録であって、元セッションの active-leaf のコミットではない。
    // 最新の通常の Compact 境界を target セッションに記録しておくことで、新規の範囲限定 resume が
    // Compact より前の履歴を安全に読み飛ばせるようにする。
    // 【補足】Compact（圧縮）とは、コンテキストウィンドウが溢れそうなときに古い会話を要約に置き換える処理。
    // preservedSegment 付きの境界は通常の境界ではないので対象外にしている。
    const latestCompactBoundary = input.transcriptChain.findLast(
      (entry) =>
        entry.type === 'system' &&
        entry.subtype === 'compact_boundary' &&
        !entry.compactMetadata?.preservedSegment,
    );
    entries.push({
      type: 'active-leaf',
      sessionId: input.targetSessionId,
      ...(latestCompactBoundary
        ? { compactBoundaryUuid: latestCompactBoundary.uuid }
        : {}),
      leafUuid: input.transcriptChain.at(-1)!.uuid,
      explicit: false,
      timestamp: Date.now(),
    });

    return { entries, fileHistorySnapshots };
  }

  // 【補足】作りかけのフォーク成果物を削除する。各削除は並行実行し（Promise.allSettled は失敗があっても
  // 全部の完了を待つ）、失敗したものがあれば元のエラーと合わせて AggregateError（複数エラーをまとめる標準エラー）で投げる。
  // deleteTranscript / deleteState は省略時 true 扱い、deleteFileHistory は明示的に true のときだけ削除する。
  private async rollbackForkArtifacts(input: {
    projectRoot: string;
    sessionId: string;
    sessionPath: string;
    originalError?: unknown;
    deleteTranscript?: boolean;
    deleteState?: boolean;
    deleteFileHistory?: boolean;
  }): Promise<void> {
    const operations: Array<Promise<void>> = [];
    if (input.deleteTranscript !== false) {
      operations.push(this.store.deleteTranscript(input.sessionPath));
    }
    if (input.deleteState !== false) {
      operations.push(
        new SessionStateStore({
          projectRoot: input.projectRoot,
          sessionId: input.sessionId,
        }).delete(),
      );
    }
    if (input.deleteFileHistory === true) {
      operations.push(
        deleteFileCheckpointSession(
          resolveFileCheckpointRoot(),
          input.sessionId,
        ),
      );
    }
    const results = await Promise.allSettled(operations);
    const cleanupErrors: unknown[] = [];
    for (const result of results) {
      if (result.status === 'rejected') {
        cleanupErrors.push(result.reason as unknown);
      }
    }
    if (cleanupErrors.length > 0) {
      const cleanupDetails = cleanupErrors.map(getErrorMessage).join('; ');
      throw new AggregateError(
        input.originalError
          ? [input.originalError, ...cleanupErrors]
          : cleanupErrors,
        input.originalError
          ? `Failed to remove incomplete fork session "${input.sessionId}" after "${getErrorMessage(input.originalError)}": ${cleanupDetails}`
          : `Failed to remove incomplete fork session "${input.sessionId}": ${cleanupDetails}`,
      );
    }
  }
}

// 【補足】resumeSessionAt が指定されていれば、その UUID までの系譜（lineage）に会話を切り詰める。
// selectHistoricalLineage が残す部分（retainedChain）と捨てる部分（discardedChain）を分け、
// assertResumeDropsTurn で「捨てる範囲が想定どおりのターンか」を検証する。
// content replacement も残ったメッセージに関係するものだけに絞る。
function selectForkSourceAt(
  source: ForkSourceState,
  resumeSessionAt: string | undefined,
  resumeDropsTurn: string | undefined,
  sourceSessionId: string,
): ForkSourceState {
  if (!resumeSessionAt) {
    return source;
  }
  const selection = selectHistoricalLineage(
    source.transcriptChain,
    resumeSessionAt,
    'through-target',
  );
  if (!selection) {
    throw new ForkSessionError(
      `Resume point "${resumeSessionAt}" was not found in session "${sourceSessionId}".`,
    );
  }

  assertResumeDropsTurn(selection.discardedChain, resumeDropsTurn);
  const transcriptChain = [...selection.retainedChain];
  const liveMessageIds = new Set(transcriptChain.map((entry) => entry.uuid));
  return {
    ...source,
    transcriptChain,
    messages: [...selection.runtimeMessages],
    fileHistorySnapshots: [...source.fileHistorySnapshots],
    contentReplacements: source.contentReplacements.filter((replacement) =>
      liveMessageIds.has(replacement.messageUuid),
    ),
  };
}

// 【補足】文字列を正規表現の中でリテラルとして使えるよう、特殊文字をエスケープする。
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】フォーク元ファイルの場所を決める。sourceSessionPath が明示されていても、それが
// sessionId から導かれる正規パスと一致しなければ拒否する（任意のファイルを読ませないための安全策）。
function resolveSourceLocation(input: ForkSessionInput): {
  sourceSessionPath: string;
  sourceProjectRoot: string;
} {
  assertSafeSourceSessionId(input.sourceSessionId);
  const sourceProjectRoot = input.sourceProjectRoot ?? input.projectRoot;
  const expectedPath = getSessionTranscriptPath(
    sourceProjectRoot,
    input.sourceSessionId,
  );
  const sourceSessionPath = input.sourceSessionPath ?? expectedPath;
  if (path.resolve(sourceSessionPath) !== path.resolve(expectedPath)) {
    throw new ForkSessionError(
      `Source transcript path does not belong to session "${input.sourceSessionId}".`,
    );
  }
  return { sourceSessionPath, sourceProjectRoot };
}

// 【補足】セッション ID がファイル名として安全か（パス区切り文字や .. を含まないか）を検査する。
function assertSafeSourceSessionId(sessionId: string): void {
  if (!isSafeSessionFileStem(sessionId)) {
    throw new ForkSessionError(`Source session "${sessionId}" is invalid.`);
  }
}

// 【補足】呼び出し側からセッション情報が渡されなかった場合に、transcript の内容から一覧表示用の情報を組み立てる。
// 表示名の優先順位: ユーザーが付けたタイトル → AI が付けたタイトル → 最後のプロンプト → 最初のユーザーメッセージ。
function buildSourceSessionInfo(input: {
  sessionId: string;
  sessionPath: string;
  projectRoot: string;
  transcriptChain: readonly TranscriptMessage[];
  directories?: readonly string[];
  customTitle?: string;
  aiTitle?: string;
  lastPrompt?: string;
  isCurrentSession: boolean;
}): TranscriptSessionInfo {
  const messages = input.transcriptChain;
  const firstUserMessage = getFirstUserMessage(messages);
  const displayableLastPrompt = getDisplayablePromptText(input.lastPrompt);
  const displayName =
    input.customTitle ??
    input.aiTitle ??
    displayableLastPrompt ??
    firstUserMessage;
  const now = new Date().toISOString();
  return {
    id: input.sessionId,
    file: input.sessionId,
    fileName: path.basename(input.sessionPath),
    sessionPath: input.sessionPath,
    startTime: messages[0]?.timestamp ?? now,
    lastUpdated: messages.at(-1)?.timestamp ?? now,
    messageCount: countDisplayMessages(messages),
    userMessageCount: countUserMessages(messages),
    displayName,
    firstUserMessage,
    isCurrentSession: input.isCurrentSession,
    index: 0,
    ...(input.customTitle ? { customTitle: input.customTitle } : {}),
    ...(input.aiTitle ? { aiTitle: input.aiTitle } : {}),
    ...(displayableLastPrompt ? { lastPrompt: displayableLastPrompt } : {}),
    ...(input.directories ? { directories: [...input.directories] } : {}),
    transcriptProjectRoot: input.projectRoot,
    transcriptProjectDir: path.dirname(input.sessionPath),
  };
}
