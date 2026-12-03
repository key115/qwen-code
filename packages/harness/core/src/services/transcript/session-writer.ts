/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ActiveLeafEntry,
  AiTitleEntry,
  ContentReplacementEntry,
  CustomTitleEntry,
  Entry,
  FileHistorySnapshotEntry,
  LastPromptEntry,
  RuntimeConfigEntry,
  SessionMode,
  SummaryMessage,
  TagEntry,
  TokenStatsEntry,
  TranscriptWorktreeSession,
  TranscriptMessage,
  WorktreeStateEntry,
  WorkspaceDirectoriesEntry,
} from '../../protocol/transcript/entry.js';
import type {
  Message,
  UserMessage,
} from '../../protocol/transcript/message.js';
import {
  getRealUserPromptText,
  isTaskLifecycleSubtype,
} from '../../protocol/transcript/message-utils.js';
import { shouldExposeTokenUsage } from '../../protocol/token-usage-visibility.js';
import { CUSTOM_PROVIDER_SOURCE } from '../../provider/custom/types.js';
import { cloneUsageForSdkOutput } from '../../engine/headless-projection.js';
import { projectFileToolResultForExternalUse } from '../../tools/file-tool-result-projection.js';
import {
  selectMcpResultMeta,
  selectToolResultSideChannel,
} from '../../protocol/transcript/tool-result-side-channel.js';
import { runLogger } from '../../utils/runLogger.js';
import { emitSessionPhaseFinished } from '../../utils/diagnosticInterceptors.js';
import { CODE_MODE_RESULT_TYPE } from '../../codemode/types.js';
import { isRecord } from '../../utils/markdownUtils.js';
import { countResumeEntryItems } from './resume-read-budget.js';
import type { AppendChannelLease } from './append-coordinator.js';

// 【補足】このファイルの役割: 1 セッション分の会話履歴をトランスクリプト（JSONL ファイル）へ書き込む
// SessionTranscriptWriter と、実行時メッセージ（Message）を保存用の形（TranscriptMessage）に変換する関数群。
// - 実行時の Message[] を受け取り、保存すべきものだけに絞り（isLoggableMessage）、書き込み済みの UUID を除き、
//   parentUuid（親メッセージ）を付けて親子チェーンとして追記する
// - タイトル・最後のプロンプト・タグ・作業ディレクトリ等のメタデータをメモリに保持し、ファイル末尾へ書き直す
//   （session-catalog.ts が末尾 64KiB だけ読んで一覧表示できるようにするため）
// - 最初の実メッセージが来るまではファイルを作らず、エントリをバッファする（「実体化（materialize）」の遅延）
// - 書き込み操作はすべて enqueueOperation() で直列化される
// 生成・管理は store.ts の TranscriptStore が行い、利用側は writer-handle.ts の TranscriptWriterHandle 経由で呼ぶ。
// 実際のファイル追記は AppendChannelLease（append-coordinator.ts / append-channel.ts）が担当する。

// 【補足】Writer 生成時の引数。channel=書き込み先ファイルの追記チャネル、cwd/entrypoint/version 等は
// 各メッセージに刻印される実行コンテキスト。
export interface SessionTranscriptWriterOptions {
  channel: AppendChannelLease;
  sessionId: string;
  cwd: string;
  entrypoint: string;
  userType?: string;
  version?: string;
  gitBranch?: string;
}

export interface RelocateSessionTranscriptOptions {
  readonly filePath: string;
  readonly cwd: string;
  readonly gitBranch?: string;
  readonly worktreeSession: TranscriptWorktreeSession | null;
}

// 【補足】relocate() 時に呼び出し側（store.ts の relocateWriter）が渡すコールバックの型。
// 移動先のチャネル確保とファイル移動を行い、新しいチャネルを返す。
// sourceFileMayBeMissing=true は「まだ実体化前なので移動元ファイルが無くてもよい」という意味。
export type PrepareTranscriptRelocation = (
  sourceFilePath: string,
  targetFilePath: string,
  sourceFileMayBeMissing: boolean,
) => Promise<AppendChannelLease>;

// 【補足】active-leaf（現在の会話の末端メッセージ）記録のオプション。explicit=ユーザー操作（巻き戻し等）による明示的な指定、
// rewound=巻き戻しによるもの、durable=即座にディスクへ確定させる（バッチ待ちしない）。
export interface RecordActiveLeafOptions {
  explicit: boolean;
  rewound?: boolean;
  durable?: boolean;
}

// 【補足】Writer がメモリに保持するメタデータのスナップショット。resume 時の復元（hydrateSessionMetadata）や
// fork 時のコピー（createForkSnapshot）で使う。`ContentReplacementEntry['replacements'][number]` は
// 「replacements 配列の要素の型」を取り出すインデックスアクセス型。
export interface SessionWriterMetadataSnapshot {
  readonly customTitle?: string;
  readonly aiTitle?: string;
  readonly lastPrompt?: string;
  readonly tag?: string;
  readonly workspaceDirectories?: readonly string[];
  readonly runtimeConfig?: RuntimeConfigEntry;
  readonly mode?: SessionMode;
  readonly contentReplacements?: ReadonlyArray<
    ContentReplacementEntry['replacements'][number]
  >;
}

export interface SessionWriterForkSnapshot
  extends SessionWriterMetadataSnapshot {
  readonly transcriptChain: readonly TranscriptMessage[];
}

// 【補足】projectMessagesForTranscript() の入力。startingParentUuid=最初のメッセージの親、
// preserveTimestamps=元のタイムスタンプを残すか（fork では true、通常書き込みでは現在時刻で上書き）。
export interface TranscriptMessageProjectionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly entrypoint: string;
  readonly userType?: string;
  readonly version?: string;
  readonly gitBranch?: string;
  readonly isSidechain?: boolean;
  readonly agentId?: string;
  readonly startingParentUuid?: string | null;
  readonly preserveTimestamps?: boolean;
}

export interface TranscriptMessageProjection {
  readonly messages: TranscriptMessage[];
  readonly lastChainUuid: string | null;
  readonly latestCompactBoundaryUuid?: string;
}

// 【補足】ストリーミング中の assistant メッセージ断片（stop_reason がまだ無いもの）の保留バッファ。
// 最終的な assistant メッセージが来るまで書き込みを保留する（下の stageAssistantFragmentsForInsert 参照）。
interface PendingAssistantFragments {
  messages: Message[];
  startingParentUuid: string | null;
}

// 【補足】タスクの進捗通知など、一時的で保存不要な system メッセージの subtype。
const TRANSIENT_TASK_SYSTEM_SUBTYPES = new Set([
  'task_started',
  'task_progress',
  'task_notification',
  'permission_mode_transient',
]);

/**
 * Transcript writer for persisted session history.
 *
 * The writer accepts runtime `Message[]`, filters them to loggable transcript
 * entries, deduplicates already-written prefixes, then appends JSONL entries
 * with parent-chain metadata.
 *
 * 日本語
 * 保存されるセッション履歴を書き込むトランスクリプト Writer。
 * 実行時の `Message[]` を受け取り、トランスクリプトに記録すべきエントリだけに絞り込み、
 * 既に書き込んだ先頭部分（prefix）を重複排除したうえで、親チェーン情報付きの JSONL エントリとして追記する。
 * 【補足】主なフィールド:
 * - messageSet: 書き込み済みメッセージ UUID の集合（重複書き込み防止）
 * - parentCursorByScope: スコープ（main / sidechain:agentId）ごとの「次に書くメッセージの親 UUID」
 * - pendingEntriesBeforeMaterialization: ファイル実体化前に溜めたエントリ
 * - hasMaterializedTranscript: ファイルを実体化済みか
 * - metadataTailDirty: 末尾のメタデータを書き直す必要があるか
 * - operationChain: 操作を直列化するための Promise の鎖
 * - currentXxx: タイトル等の最新メタデータのキャッシュ（末尾への再追記に使う）
 * - homeCwd / homeGitBranch: worktree から戻るときに使う元の作業ディレクトリ・ブランチ
 */
export class SessionTranscriptWriter {
  private filePath: string;
  private channel: AppendChannelLease;
  private readonly sessionId: string;
  private cwd: string;
  private readonly homeCwd: string;
  private readonly entrypoint: string;
  private readonly userType: string;
  private readonly version: string;
  private gitBranch?: string;
  private readonly homeGitBranch?: string;
  private currentSessionLastPrompt?: string;
  private currentSessionTitle?: string;
  private currentSessionAiTitle?: string;
  private currentSessionTag?: string;
  private currentWorkspaceDirectories?: string[];
  private currentRuntimeConfig?: RuntimeConfigEntry;
  private currentSessionMode?: SessionMode;
  private currentContentReplacements: Array<
    ContentReplacementEntry['replacements'][number]
  > = [];
  private currentSessionActiveLeaf?: ActiveLeafEntry;

  private readonly messageSet = new Set<string>();
  private pendingEntriesBeforeMaterialization: Entry[] = [];
  private operationChain: Promise<void> = Promise.resolve();
  private hasMaterializedTranscript = false;
  private metadataTailDirty = false;
  private lifecycle: 'open' | 'closing' | 'closed' = 'open';
  private closePromise: Promise<void> | undefined;
  private readonly pendingAssistantFragments = new Map<
    string,
    PendingAssistantFragments
  >();
  private readonly parentCursorByScope = new Map<string, string | null>();

  constructor(options: SessionTranscriptWriterOptions) {
    this.channel = options.channel;
    this.filePath = options.channel.filePath;
    this.sessionId = options.sessionId;
    this.cwd = options.cwd;
    this.homeCwd = options.cwd;
    this.entrypoint = options.entrypoint;
    this.userType = options.userType ?? 'external';
    this.version = options.version ?? 'unknown';
    this.gitBranch = options.gitBranch;
    this.homeGitBranch = options.gitBranch;
    runLogger.log(
      'transcript.writer.initialized',
      `session=${this.sessionId}`,
      `path=${this.filePath}`,
      `cwd=${this.cwd}`,
      `version=${this.version}`,
    );
    emitSessionPhaseFinished({
      sessionId: this.sessionId,
      phase: 'transcript.writer.initialized',
      success: true,
      data: {
        path: this.filePath,
        cwd: this.cwd,
        entrypoint: this.entrypoint,
        user_type: this.userType,
        version: this.version,
      },
    });
  }

  getSessionFilePath(): string {
    return this.filePath;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  /**
   * Move the active transcript to another project bucket and switch the
   * context stamped on every subsequently persisted message.
   *
   * The operation is serialized with message writes. The caller prepares the
   * target channel and moves the file without overwriting an existing session.
   *
   * 日本語
   * 動作中のトランスクリプトを別のプロジェクト用ディレクトリ（bucket）へ移動し、以降に保存される
   * すべてのメッセージに刻印されるコンテキスト（cwd、ブランチ）を切り替える。
   * この操作はメッセージ書き込みと直列化される。移動先チャネルの準備と、既存セッションを上書きしない
   * ファイル移動は呼び出し側が行う。
   * 【補足】手順: 書き込み待ちをフラッシュ → 末尾メタデータを書き出し → パスが変わるなら prepareTarget で移動して
   * チャネルを差し替え → cwd/ブランチ更新 → 実体化前のバッファを移動先に書き出し → `relocated` と
   * `worktree-state` エントリを即時追記。
   */
  relocate(
    options: RelocateSessionTranscriptOptions,
    prepareTarget: PrepareTranscriptRelocation,
  ): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      await this.channel.flush();
      await this.appendCachedMetadataEntriesToTail();
      await this.channel.flush();

      const sourceFilePath = this.filePath;
      let targetChannel: AppendChannelLease | undefined;
      if (sourceFilePath !== options.filePath) {
        targetChannel = await prepareTarget(
          sourceFilePath,
          options.filePath,
          !this.hasMaterializedTranscript,
        );
        await this.channel.release();
        this.channel = targetChannel;
        this.filePath = targetChannel.filePath;
      }

      this.cwd = options.cwd;
      this.gitBranch = options.gitBranch;
      // A host may relocate immediately after writer creation, before the
      // first user/assistant message materializes buffered startup metadata.
      // Flush that buffer into the target bucket before recording the move.
      // ホストは Writer 生成直後、最初の user/assistant メッセージがバッファ中の起動時メタデータを実体化する前に
      // relocate することがある。移動を記録する前に、そのバッファを移動先へ書き出しておく。
      await this.materializeTranscript();
      await this.appendEntriesImmediately([
        {
          type: 'relocated',
          sessionId: this.sessionId,
          relocatedCwd: options.cwd,
        },
        {
          type: 'worktree-state',
          sessionId: this.sessionId,
          worktreeSession: options.worktreeSession,
        },
      ]);
      this.metadataTailDirty = true;
      runLogger.log(
        'transcript.writer.relocated',
        `session=${this.sessionId}`,
        `from=${sourceFilePath}`,
        `to=${this.filePath}`,
        `cwd=${this.cwd}`,
      );
    });
  }

  /** Worktree 切换状态在返回前落盘；尚未物化的普通空会话只缓冲初始 null。 （Worktree の切り替え状態は、このメソッドが返る前にディスクへ書き込む。ただしまだ実体化していない通常の空セッションでは、初期値 null の状態だけはバッファに溜める。） */
  // 【補足】worktree に入った（worktreeSession あり）・旧ファイル履歴の破棄指示がある・既に実体化済み、のいずれかなら
  // 即時に書き込む。そうでない「何も起きていない初期状態」は、空のトランスクリプトファイルを作らないようバッファする。
  // discardLegacyFileHistorySnapshots は条件付きでプロパティを足すため `as const` でリテラル型 true にしている。
  recordWorktreeState(
    worktreeSession: TranscriptWorktreeSession | null,
    discardLegacyFileHistorySnapshots = false,
  ): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      const entry: WorktreeStateEntry = {
        type: 'worktree-state',
        sessionId: this.sessionId,
        worktreeSession,
        ...(discardLegacyFileHistorySnapshots
          ? { discardLegacyFileHistorySnapshots: true as const }
          : {}),
      };
      if (
        worktreeSession ||
        discardLegacyFileHistorySnapshots ||
        this.hasMaterializedTranscript
      ) {
        await this.materializeTranscript();
        await this.appendEntriesImmediately([entry]);
      } else {
        await this.writeOrBuffer([entry]);
      }
      this.synchronizeWorktreeRuntimeState(worktreeSession);
    });
  }

  /** 运行目录投影与落盘分离，失败补偿期间的消息仍使用实际执行上下文。 （実行ディレクトリの反映はディスク書き込みとは分けて行う。失敗時の補償処理中に書かれるメッセージも、実際の実行コンテキストを使い続けるため。） */
  // 【補足】worktree 状態から cwd / gitBranch を決める:
  // - pendingExit（worktree から抜ける途中）: 元の cwd / 元のブランチ
  // - worktree 内: worktree の cwd（無ければ worktree のパス）/ worktree のブランチ
  // - worktree 外（null）: Writer 生成時の cwd / ブランチ
  synchronizeWorktreeRuntimeState(
    state: TranscriptWorktreeSession | null,
  ): void {
    this.assertOpen();
    this.cwd = state?.pendingExit
      ? state.originalCwd
      : (state?.worktreeCwd ?? state?.worktreePath ?? this.homeCwd);
    this.gitBranch = state?.pendingExit
      ? (state.originalBranch ?? this.homeGitBranch)
      : state
        ? state.worktreeBranch
        : this.homeGitBranch;
    this.metadataTailDirty = true;
  }

  hasMessageUuid(messageUuid: string): boolean {
    this.assertOpen();
    return this.messageSet.has(messageUuid);
  }

  // 【補足】既存トランスクリプトを引き継ぐ（store.ts の createState → hydrate から呼ばれる）。
  // 既存メッセージの UUID を書き込み済みとして登録し、メインチェーンの親カーソルを設定して、実体化済み扱いにする。
  // これにより、resume 後に同じメッセージ列が再送されても二重に書き込まれない。
  initializeExistingTranscript(
    messageUuids: Iterable<string> = [],
    mainParentUuid?: string | null,
  ): void {
    this.assertOpen();
    let adoptedMessages = 0;
    for (const messageUuid of messageUuids) {
      this.messageSet.add(messageUuid);
      adoptedMessages++;
    }
    if (mainParentUuid !== undefined) {
      this.parentCursorByScope.set(
        getTranscriptScopeKey(false),
        mainParentUuid,
      );
    }
    this.hasMaterializedTranscript = true;
    runLogger.log(
      'transcript.writer.adopted_existing',
      `session=${this.sessionId}`,
      `messages=${adoptedMessages}`,
      `path=${this.filePath}`,
    );
  }

  /**
   * Aligns the in-memory main-chain cursor with a runtime projection selected
   * by the caller. This does not append metadata; the next normal write will
   * persist the resulting active leaf through the regular writer pipeline.
   *
   * 日本語
   * メモリ上のメインチェーンのカーソル（次の親 UUID）を、呼び出し側が選んだ実行時の投影結果に合わせる。
   * メタデータは追記しない。結果としての active leaf は、次の通常書き込み時に通常の Writer パイプラインで保存される。
   */
  adoptMainParentUuid(parentUuid: string | null): void {
    this.assertOpen();
    this.parentCursorByScope.set(getTranscriptScopeKey(false), parentUuid);
  }

  primeWorkspaceDirectories(directories: readonly string[]): void {
    this.assertOpen();
    this.currentWorkspaceDirectories = [...directories];
  }

  // 【補足】resume 時に読み込んだメタデータをキャッシュへ流し込む。配列・オブジェクトはコピーして、
  // 呼び出し元のデータと共有しない（後で片方を書き換えても影響しないように）。空文字は undefined に正規化。
  hydrateSessionMetadata(snapshot: SessionWriterMetadataSnapshot): void {
    this.assertOpen();
    this.currentSessionTitle = snapshot.customTitle || undefined;
    this.currentSessionAiTitle = snapshot.aiTitle || undefined;
    this.currentSessionLastPrompt = snapshot.lastPrompt || undefined;
    this.currentSessionTag = snapshot.tag || undefined;
    this.currentWorkspaceDirectories = snapshot.workspaceDirectories
      ? [...snapshot.workspaceDirectories]
      : undefined;
    this.currentRuntimeConfig = snapshot.runtimeConfig
      ? { ...snapshot.runtimeConfig }
      : undefined;
    this.currentSessionMode = snapshot.mode;
    this.currentContentReplacements = (snapshot.contentReplacements ?? []).map(
      (replacement) => ({ ...replacement }),
    );
  }

  // 【補足】fork（会話の分岐コピー）用に、現在のメッセージ列を保存形式へ変換し、メタデータのコピーと一緒に返す。
  // 書き込み操作と直列化するので、書き込み途中の中途半端な状態を読むことはない。
  createForkSnapshot(
    messages: readonly Message[],
  ): Promise<SessionWriterForkSnapshot> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      const projection = projectMessagesForTranscript(messages, {
        sessionId: this.sessionId,
        cwd: this.cwd,
        entrypoint: this.entrypoint,
        userType: this.userType,
        version: this.version,
        ...(this.gitBranch ? { gitBranch: this.gitBranch } : {}),
        preserveTimestamps: true,
      });
      return {
        transcriptChain: projection.messages,
        ...(this.currentSessionTitle
          ? { customTitle: this.currentSessionTitle }
          : {}),
        ...(this.currentSessionAiTitle
          ? { aiTitle: this.currentSessionAiTitle }
          : {}),
        ...(this.currentSessionLastPrompt
          ? { lastPrompt: this.currentSessionLastPrompt }
          : {}),
        ...(this.currentSessionTag ? { tag: this.currentSessionTag } : {}),
        ...(this.currentWorkspaceDirectories
          ? { workspaceDirectories: [...this.currentWorkspaceDirectories] }
          : {}),
        ...(this.currentRuntimeConfig
          ? { runtimeConfig: { ...this.currentRuntimeConfig } }
          : {}),
        ...(this.currentSessionMode ? { mode: this.currentSessionMode } : {}),
        contentReplacements: this.currentContentReplacements.map(
          (replacement) => ({ ...replacement }),
        ),
      };
    });
  }

  /** 调用方须先取得读取名额；回调不可重新排入此 Writer/Channel。 （呼び出し側は先に読み取り枠（resume-read-budget.ts の attempt）を確保しておくこと。コールバック内から、この Writer/Channel に操作を再投入してはならない。） */
  // 【補足】コールバック内で同じ Writer に操作を積むと、自分自身の完了待ちになりデッドロックする。
  withTranscriptRead<T>(read: (filePath: string) => Promise<T>): Promise<T> {
    this.assertOpen();
    return this.enqueueOperation(() =>
      this.channel.withExclusiveRead(() => read(this.channel.filePath)),
    );
  }

  /** Reads committed transcript bytes through the writer's append order domain. （Writer の追記順序の中で、確定済みのトランスクリプトのバイト列を読む。） */
  readTranscriptSnapshot(): Promise<Buffer> {
    this.assertOpen();
    return this.enqueueOperation(() => this.channel.readAll());
  }

  /**
   * Serializes this batch with other writer operations. AppendChannel rolls
   * back failed appends before allowing storage-exhaustion retries. Metadata
   * tail writes may fail after messages commit; retry deduplicates their UUIDs.
   *
   * 日本語
   * このバッチを他の Writer 操作と直列化して書き込む。AppendChannel は、ストレージ枯渇時の再試行を許す前に
   * 失敗した追記をロールバックする。メタデータの末尾書き込みはメッセージ確定後に失敗することがあるが、
   * 再試行時には UUID で重複排除される。
   * 【補足】戻り値は書き込み後のチェーン末端の UUID（次の親）。主な呼び出し元は会話ループ側で、
   * 1 ターンごとに会話全体の Message[] を渡してくる想定（既に書いた分は重複排除でスキップされる）。
   */
  async recordMessages(
    messages: readonly Message[],
    startingParentUuidHint?: string | null,
    options: {
      /**
       * 立即落盘（append + barrier），不等 100ms 批量定时器。仅用于「写盘位于
       * 用户可见延迟链路前方」的调用点（如会话提交的用户消息），其余路径保持批量，
       * 避免工具密集轮次写放大。
       *
       * 日本語
       * 100ms のバッチタイマーを待たず、即座にディスクへ書き込む（append + barrier）。
       * 「ディスク書き込みがユーザーに見える遅延の経路上にある」呼び出し箇所（例: セッションに送信された
       * ユーザーメッセージ）だけで使う。それ以外の経路はバッチのままにして、ツール呼び出しの多いターンで
       * 書き込み回数が膨らむ（write amplification）のを避ける。
       */
      immediate?: boolean;
    } = {},
  ): Promise<string | null> {
    this.assertOpen();
    return this.recordTranscriptInternal(messages, {
      startingParentUuidHint,
      immediate: options.immediate,
    });
  }

  // 【補足】サイドチェーン（サブエージェントの会話など、メインの会話とは別の枝）としてメッセージを書く。
  // agentId ごとに親カーソルが別管理される。
  async recordSidechainMessages(
    messages: readonly Message[],
    agentId?: string,
    startingParentUuidHint?: string | null,
  ): Promise<string | null> {
    this.assertOpen();
    return this.recordTranscriptInternal(messages, {
      isSidechain: true,
      agentId,
      startingParentUuidHint,
    });
  }

  // 【補足】メッセージ書き込みの本体。手順:
  // 1. tombstone（削除印）が付いたメッセージを、保留中の assistant 断片から取り除く
  // 2. 保存対象だけに絞り（cleanMessagesForLogging）、開始時の親 UUID を決める（ヒント優先、無ければスコープのカーソル）
  // 3. 先頭から「書き込み済み かつ チェーン参加メッセージ」が続く間はスキップ（再送された prefix の重複排除）。
  //    最初の新規メッセージ以降はすべて対象にする
  // 4. ストリーミング断片を保留／放出する（stageAssistantFragmentsForInsert）
  // 5. 新規が無ければカーソル更新のみ（全部既出なら末尾メタデータを書き直す）。あれば insertMessageChain() で書き込む
  // 6. 書き込みに失敗し未確定のメッセージがあれば、消費した保留断片を元に戻す
  private async recordTranscriptInternal(
    messages: readonly Message[],
    options: {
      isSidechain?: boolean;
      agentId?: string;
      startingParentUuidHint?: string | null;
      immediate?: boolean;
    } = {},
  ): Promise<string | null> {
    return this.enqueueOperation(async () => {
      const scopeKey = getTranscriptScopeKey(
        options.isSidechain ?? false,
        options.agentId,
      );
      this.applyTombstonesToPendingFragments(messages, scopeKey);
      const cleaned = cleanMessagesForLogging(messages);

      let startingParentUuid =
        options.startingParentUuidHint !== undefined
          ? options.startingParentUuidHint
          : (this.parentCursorByScope.get(scopeKey) ?? null);
      let seenNewMessage = false;
      let newMessages: Message[] = [];

      for (const message of cleaned) {
        if (
          !seenNewMessage &&
          this.messageSet.has(message.uuid) &&
          isChainParticipant(message)
        ) {
          // A replayed prefix only deduplicates messages; it must not select
          // an older branch and detach messages written after that prefix.
          // 再送された先頭部分は重複排除するだけ。古い枝を選び直して、その後に書いたメッセージを
          // チェーンから切り離すようなことをしてはいけない。
          continue;
        } else {
          seenNewMessage = true;
          newMessages.push(message);
        }
      }

      const previousFragments = this.pendingAssistantFragments.get(scopeKey);
      const staged = this.stageAssistantFragmentsForInsert(
        newMessages,
        scopeKey,
        startingParentUuid,
      );
      newMessages = staged.messages;
      startingParentUuid = staged.startingParentUuid;

      if (newMessages.length === 0) {
        if (!seenNewMessage && cleaned.length > 0) {
          await this.appendCachedMetadataEntriesToTail();
        }
        this.parentCursorByScope.set(scopeKey, startingParentUuid);
        return startingParentUuid;
      }

      try {
        return await this.insertMessageChain(
          newMessages,
          options.isSidechain ?? false,
          options.agentId,
          startingParentUuid,
          options.immediate === true,
        );
      } catch (error) {
        // Staging a terminal assistant consumes earlier streaming fragments.
        // Keep them available when the append failed before committing them.
        // 最終的な assistant を準備（staging）すると、それより前のストリーミング断片を消費する。
        // それらを確定する前に追記が失敗したなら、断片を再び使えるように戻しておく。
        if (
          !newMessages.every((message) => this.messageSet.has(message.uuid))
        ) {
          if (previousFragments) {
            this.pendingAssistantFragments.set(scopeKey, previousFragments);
          } else {
            this.pendingAssistantFragments.delete(scopeKey);
          }
        }
        throw error;
      }
    });
  }

  // 【補足】受け取ったメッセージ中の tombstone（「この UUID のメッセージは取り消された」という印）を見て、
  // 保留中の断片から該当するものを除く。全部消えたら保留自体を削除する。
  // `.filter((uuid): uuid is string => ...)` は型ガード付き filter で、結果の型を string[] に絞り込む。
  private applyTombstonesToPendingFragments(
    messages: readonly Message[],
    scopeKey: string,
  ): void {
    const pending = this.pendingAssistantFragments.get(scopeKey);
    if (!pending) {
      return;
    }

    const tombstonedUuids = new Set(
      messages
        .map(extractTombstoneTargetUuid)
        .filter((uuid): uuid is string => typeof uuid === 'string'),
    );
    if (tombstonedUuids.size === 0) {
      return;
    }

    const remaining = pending.messages.filter(
      (message) => !tombstonedUuids.has(message.uuid),
    );
    if (remaining.length === 0) {
      this.pendingAssistantFragments.delete(scopeKey);
      return;
    }

    this.pendingAssistantFragments.set(scopeKey, {
      ...pending,
      messages: remaining,
    });
  }

  // 【補足】ストリーミング中の assistant 断片の扱いを決める。
  // - 断片（stop_reason が無い assistant）は pendingRun に溜め、すぐには出力しない
  // - 断片の後に完成した assistant が来たら、溜めた断片をまとめて出力してから続ける
  // - 断片の後に assistant 以外が来たら、溜めた断片は捨てる（完成しなかった応答とみなす）
  // - 最後まで断片のままなら、次回の呼び出しに備えて pendingAssistantFragments に保存する
  // 前回の保留があれば、今回のメッセージ列の先頭で重複している断片を取り除き、保留時点の親 UUID から再開する。
  // 例: [user, a1(断片), a2(断片)] → user だけ出力し a1,a2 を保留。次に [user, a1, a2, a3(完成)] →
  //     a1,a2 は先頭重複として除かれ、保留から a1,a2,a3 がまとめて出力される。
  private stageAssistantFragmentsForInsert(
    messages: readonly Message[],
    scopeKey: string,
    startingParentUuid: string | null,
  ): { messages: Message[]; startingParentUuid: string | null } {
    let staged = [...messages];
    const pending = this.pendingAssistantFragments.get(scopeKey);
    let pendingRun: Message[] = [];
    let pendingRunStartingParentUuid = startingParentUuid;
    let effectiveStartingParentUuid = startingParentUuid;
    let currentParentUuid = startingParentUuid;

    if (pending) {
      staged = stripLeadingPendingFragments(staged, pending.messages);
      pendingRun = [...pending.messages];
      pendingRunStartingParentUuid = pending.startingParentUuid;
      effectiveStartingParentUuid = pending.startingParentUuid;
      currentParentUuid = pending.startingParentUuid;
      this.pendingAssistantFragments.delete(scopeKey);
    }

    const output: Message[] = [];
    const appendOutput = (message: Message): void => {
      output.push(message);
      if (isChainParticipant(message)) {
        currentParentUuid = message.uuid;
      }
    };

    for (const message of staged) {
      if (isPendingAssistantFragment(message)) {
        if (pendingRun.length === 0) {
          pendingRunStartingParentUuid = currentParentUuid;
        }
        pendingRun.push(message);
        continue;
      }

      if (pendingRun.length > 0) {
        if (message.type === 'assistant') {
          for (const pendingMessage of pendingRun) {
            appendOutput(pendingMessage);
          }
        }
        pendingRun = [];
      }

      appendOutput(message);
    }

    if (pendingRun.length > 0) {
      this.pendingAssistantFragments.set(scopeKey, {
        messages: pendingRun,
        startingParentUuid: pendingRunStartingParentUuid,
      });
    }

    return {
      messages: output,
      startingParentUuid: effectiveStartingParentUuid,
    };
  }

  // 【補足】未実体化ならファイルを作ってバッファを書き出し、追記待ちをフラッシュし、末尾メタデータを書き直す。
  flush(): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      await this.materializeTranscript();
      await this.channel.flush();
      await this.appendCachedMetadataEntriesToTail();
      await this.channel.flush();
    });
  }

  async close(): Promise<void> {
    if (this.lifecycle === 'closed') {
      return;
    }
    if (this.lifecycle === 'closing') {
      return this.closePromise;
    }
    this.lifecycle = 'closing';
    this.closePromise = this.enqueueOperation(async () => {
      // Release the lease even if the final flush failed, and settle on
      // 'closed' either way so a failed close cannot wedge the writer in
      // 'closing'. The first error wins — a flush failure describes the
      // underlying problem better than the release that follows it.
      // 最後のフラッシュが失敗してもリース（チャネル）は解放し、どちらの場合も最終的に 'closed' にする。
      // こうしないと、close の失敗で Writer が 'closing' のまま動けなくなる。エラーは最初のものを優先する
      // （フラッシュの失敗の方が、その後の解放の失敗より根本原因をよく表すため）。
      let failure: unknown;
      try {
        // Closing an unmaterialized writer must not create a metadata-only
        // transcript. SDK startup can initialize and then release a session
        // before the first user message; persisting the buffered initial
        // worktree state here would make the same session id unavailable to
        // the real query that follows. Durable worktree transitions already
        // materialize eagerly, while initial metadata is flushed together
        // with the first real message.
        // 未実体化の Writer を閉じるときに、メタデータだけのトランスクリプトを作ってはいけない。
        // SDK の起動処理は、最初のユーザーメッセージより前にセッションを初期化して解放することがある。
        // ここでバッファ中の初期 worktree 状態を保存してしまうと、続く本当のクエリが同じセッション ID を
        // 使えなくなる。永続的な worktree の遷移は既に即時実体化されるし、初期メタデータは最初の実メッセージと
        // 一緒に書き出される。
        // 【補足】そのためここでは materializeTranscript() を呼ばない（flush() との違い）。
        await this.channel.flush();
        await this.appendCachedMetadataEntriesToTail();
        await this.channel.flush();
      } catch (error) {
        failure = error;
      }
      try {
        await this.channel.release();
      } catch (error) {
        failure ??= error;
      } finally {
        this.lifecycle = 'closed';
      }
      if (failure !== undefined) {
        throw failure;
      }
    });
    return this.closePromise;
  }

  // 【補足】以下の record* 系メソッドはメタデータを記録する。共通パターン: キャッシュを更新 → エントリを追記。
  // - appendMetadataEntry: 実体化前なら書かない（キャッシュだけ更新し、実体化時に buildCachedMetadataEntries でまとめて書く）
  // - appendNonCachedEntry: キャッシュから再生成できないので、実体化前ならバッファに溜める
  recordLastPrompt(lastPrompt: string): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentSessionLastPrompt = lastPrompt;
      await this.appendMetadataEntry({
        type: 'last-prompt',
        sessionId: this.sessionId,
        lastPrompt,
      });
    });
  }

  recordCustomTitle(customTitle: string): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentSessionTitle = customTitle;
      await this.appendMetadataEntry({
        type: 'custom-title',
        sessionId: this.sessionId,
        customTitle,
      });
    });
  }

  recordAiTitle(aiTitle: string): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentSessionAiTitle = aiTitle;
      await this.appendNonCachedEntry({
        type: 'ai-title',
        sessionId: this.sessionId,
        aiTitle,
      });
    });
  }

  recordSummary(leafUuid: string, summary: string): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      await this.appendNonCachedEntry({
        type: 'summary',
        leafUuid,
        summary,
      });
    });
  }

  recordTag(tag: string | null): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentSessionTag = tag ?? undefined;
      await this.appendMetadataEntry({
        type: 'tag',
        sessionId: this.sessionId,
        tag: tag ?? '',
      });
    });
  }

  recordWorkspaceDirectories(directories: readonly string[]): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentWorkspaceDirectories = [...directories];
      await this.appendMetadataEntry({
        type: 'workspace-directories',
        sessionId: this.sessionId,
        directories: [...directories],
      });
    });
  }

  recordRuntimeConfig(
    config: Omit<RuntimeConfigEntry, 'type' | 'sessionId' | 'timestamp'>,
  ): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      const entry: RuntimeConfigEntry = {
        type: 'runtime-config',
        sessionId: this.sessionId,
        ...config,
        timestamp: Date.now(),
      };
      this.currentRuntimeConfig = entry;
      await this.appendMetadataEntry(entry);
    });
  }

  /**
   * Persist the latest prompt token count so session resume can restore the
   * context window progress bar without waiting for a new API call.
   *
   * 日本語
   * 最新のプロンプトのトークン数を保存し、セッション再開時に新しい API 呼び出しを待たずに
   * コンテキストウィンドウの使用率バーを復元できるようにする。
   */
  recordTokenStats(promptTokenCount: number): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      const entry: TokenStatsEntry = {
        type: 'token-stats',
        sessionId: this.sessionId,
        promptTokenCount,
        timestamp: Date.now(),
      };
      await this.appendNonCachedEntry(entry);
    });
  }

  recordFileHistorySnapshot(
    entry: Omit<FileHistorySnapshotEntry, 'type'>,
  ): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      await this.appendNonCachedEntry({
        type: 'file-history-snapshot',
        messageId: entry.messageId,
        snapshot: entry.snapshot,
        isSnapshotUpdate: entry.isSnapshotUpdate,
      });
    });
  }

  recordContentReplacement(
    replacements: ContentReplacementEntry['replacements'],
    agentId?: string,
  ): Promise<void> {
    this.assertOpen();
    if (replacements.length === 0) {
      return Promise.resolve();
    }
    return this.enqueueOperation(async () => {
      await this.appendNonCachedEntry({
        type: 'content-replacement',
        sessionId: this.sessionId,
        ...(agentId ? { agentId } : {}),
        replacements,
      });
      this.currentContentReplacements.push(
        ...replacements.map((replacement) => ({ ...replacement })),
      );
    });
  }

  // 【補足】会話の現在の末端（active leaf）を記録し、メインチェーンの親カーソルもそこへ移す。
  // 巻き戻し（rewind）などでチェーンの途中を末端にする場合に使う。durable なら即時書き込みして実体化済みにする。
  recordActiveLeaf(
    leafUuid: string | null,
    options: RecordActiveLeafOptions,
  ): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      const entry: ActiveLeafEntry = {
        type: 'active-leaf',
        sessionId: this.sessionId,
        leafUuid,
        explicit: options.explicit,
        ...(options.rewound !== undefined ? { rewound: options.rewound } : {}),
        timestamp: Date.now(),
      };
      if (options.durable) {
        await this.appendEntriesImmediately([entry]);
        this.hasMaterializedTranscript = true;
      } else {
        await this.appendMetadataEntry(entry);
      }
      this.currentSessionActiveLeaf = entry;
      this.parentCursorByScope.set(getTranscriptScopeKey(false), leafUuid);
    });
  }

  reAppendSessionMetadata(skipTitleRefresh = false): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(() =>
      this.reAppendSessionMetadataInternal(skipTitleRefresh),
    );
  }

  // 【補足】ファイル末尾 64KiB を読み、他プロセス等が書いた最新のタイトル・タグ・作業ディレクトリを
  // キャッシュに取り込んでから、キャッシュ済みメタデータ一式を末尾へ追記し直す。
  // 末尾にメタデータを置き直すことで、末尾だけを読む一覧表示（session-catalog.ts）でも最新値が見える。
  // JSON 全体をパースせず、行頭の prefix 一致と文字列走査で値を取り出している（速度のため）。
  private async reAppendSessionMetadataInternal(
    skipTitleRefresh: boolean,
  ): Promise<void> {
    if (!this.hasMaterializedTranscript) {
      return;
    }

    const tail = await this.readFileTail();
    if (!tail) {
      return;
    }

    const tailLines = tail.split('\n');

    if (!skipTitleRefresh) {
      const titleLine = findLastLineWithPrefix(
        tailLines,
        '{"type":"custom-title"',
      );
      if (titleLine) {
        const tailTitle = extractLastJsonStringField(titleLine, 'customTitle');
        if (tailTitle !== undefined) {
          this.currentSessionTitle = tailTitle || undefined;
        }
      }
    }

    const tagLine = findLastLineWithPrefix(tailLines, '{"type":"tag"');
    if (tagLine) {
      const tailTag = extractLastJsonStringField(tagLine, 'tag');
      if (tailTag !== undefined) {
        this.currentSessionTag = tailTag || undefined;
      }
    }

    const workspaceDirectoriesLine = findLastLineWithPrefix(
      tailLines,
      '{"type":"workspace-directories"',
    );
    if (workspaceDirectoriesLine) {
      const tailDirectories = extractWorkspaceDirectories(
        workspaceDirectoriesLine,
      );
      if (tailDirectories) {
        this.currentWorkspaceDirectories = tailDirectories;
      }
    }

    await this.appendEntries(this.buildCachedMetadataEntries());
    this.metadataTailDirty = false;
  }

  // 【補足】新規メッセージを実際に書き込む。手順:
  // 1. projectMessagesForTranscript() で保存形式に変換（parentUuid 付与、実行時専用フィールド除去）
  // 2. user / assistant を含み未実体化なら、ここでファイルを実体化（バッファ済みメタデータを先に書く）
  // 3. 最新のユーザープロンプトをキャッシュ
  // 4. メインチェーンなら、末端を示す active-leaf エントリ（explicit=false）をメッセージの後ろに付けて一緒に書く。
  //    compact 境界を含む場合は compactBoundaryUuid を付け、境界の確定（commit）を表す
  // 5. 書き込み確定後に messageSet とカーソルを更新し、ターン終了時（ツール呼び出し以外で応答が完了）なら末尾メタデータを書き直す
  private async insertMessageChain(
    messages: readonly Message[],
    isSidechain: boolean,
    agentId?: string,
    startingParentUuid?: string | null,
    immediate = false,
  ): Promise<string | null> {
    const projection = projectMessagesForTranscript(messages, {
      sessionId: this.sessionId,
      cwd: this.cwd,
      entrypoint: this.entrypoint,
      userType: this.userType,
      version: this.version,
      ...(this.gitBranch ? { gitBranch: this.gitBranch } : {}),
      isSidechain,
      ...(agentId ? { agentId } : {}),
      startingParentUuid,
    });
    const transcriptMessages = projection.messages;
    const lastChainUuid = projection.lastChainUuid;
    const latestCompactBoundaryUuid = projection.latestCompactBoundaryUuid;

    let materializedNow = false;
    let materializedBufferedEntries = 0;
    if (
      !this.hasMaterializedTranscript &&
      transcriptMessages.some(
        (message) => message.type === 'user' || message.type === 'assistant',
      )
    ) {
      materializedBufferedEntries = await this.materializeTranscript(immediate);
      materializedNow = true;
    }

    const latestPrompt = this.extractLatestPrompt(messages);
    if (latestPrompt && latestPrompt !== this.currentSessionLastPrompt) {
      this.currentSessionLastPrompt = latestPrompt;
    }

    const nextActiveLeaf: ActiveLeafEntry | undefined =
      !isSidechain && lastChainUuid !== null
        ? {
            type: 'active-leaf',
            sessionId: this.sessionId,
            leafUuid: lastChainUuid,
            explicit: false,
            ...(latestCompactBoundaryUuid
              ? { compactBoundaryUuid: latestCompactBoundaryUuid }
              : {}),
            timestamp: Date.now(),
          }
        : undefined;
    await this.writeOrBuffer(
      [...transcriptMessages, ...(nextActiveLeaf ? [nextActiveLeaf] : [])],
      immediate,
    );
    if (nextActiveLeaf) {
      this.currentSessionActiveLeaf = nextActiveLeaf;
    }
    if (materializedNow) {
      runLogger.log(
        'transcript.writer.materialized',
        `session=${this.sessionId}`,
        `entries=${transcriptMessages.length}`,
        `buffered_entries=${materializedBufferedEntries}`,
        `path=${this.filePath}`,
      );
      emitSessionPhaseFinished({
        sessionId: this.sessionId,
        phase: 'transcript.writer.materialized',
        success: true,
        data: {
          entries: transcriptMessages.length,
          buffered_entries: materializedBufferedEntries,
          path: this.filePath,
        },
      });
    }
    // Message + active-leaf append has committed. A later metadata-tail
    // failure must not make a retry append these same messages again.
    // メッセージ + active-leaf の追記は確定した。この後のメタデータ末尾書き込みが失敗しても、
    // 再試行で同じメッセージを再び追記しないようにする。
    for (const message of messages) {
      this.messageSet.add(message.uuid);
    }
    if (lastChainUuid !== null) {
      this.parentCursorByScope.set(
        getTranscriptScopeKey(isSidechain, agentId),
        lastChainUuid,
      );
    }
    this.metadataTailDirty = true;
    if (shouldRefreshMetadataTailAfterInsert(messages)) {
      await this.appendCachedMetadataEntriesToTail();
    }

    return lastChainUuid;
  }

  private extractLatestPrompt(messages: readonly Message[]): string | null {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const prompt = getRealUserPromptText(message);
      if (prompt) {
        return prompt;
      }
    }

    return null;
  }

  // 【補足】通常の追記（チャネル側のバッチタイマーでまとめて書かれる）。
  private async appendEntries(entries: readonly Entry[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    await this.channel.append(entries);
  }

  private async appendEntriesImmediately(
    entries: readonly Entry[],
  ): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    const append = this.channel.append(entries);
    // Observe both promises even when the channel barrier fails. Awaiting the
    // barrier first would skip the append rejection and leak it as an
    // unhandled promise during fail-stop persistence errors.
    // チャネルの barrier が失敗した場合でも、両方の Promise を観測する。先に barrier だけを await すると
    // append 側の reject を見逃し、致命的な永続化エラー（fail-stop）の際に「未処理の Promise 拒否
    // （unhandled rejection）」として漏れてしまう。
    // 【補足】barrier はそれまでの追記がディスクに確定するまで待つ操作。即時書き込み用。
    await Promise.all([append, this.channel.barrier()]);
  }

  private enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    // Serialize writer operations while keeping the scheduling tail fulfilled.
    // The original operation promise still rejects its caller. AppendChannel
    // decides whether a persistence error is recoverable or fail-stop.
    // Writer の操作を直列化しつつ、スケジューリング用の鎖の末尾は常に成功（fulfilled）状態に保つ。
    // 元の操作の Promise は呼び出し元に対してはちゃんと reject する。永続化エラーが回復可能か
    // 致命的（fail-stop）かは AppendChannel が判断する。
    // 【補足】Java の単一スレッド Executor にタスクを積むイメージ。鎖の末尾が reject のままだと、
    // 1 回の失敗で以降のすべての操作が実行されなくなるため、失敗も undefined に変換して鎖を繋ぐ。
    const run = this.operationChain.then(() => operation());
    this.operationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async appendMetadataEntry(
    entry:
      | LastPromptEntry
      | CustomTitleEntry
      | TagEntry
      | WorkspaceDirectoriesEntry
      | RuntimeConfigEntry
      | ActiveLeafEntry,
  ): Promise<void> {
    if (!this.hasMaterializedTranscript) {
      return;
    }

    await this.appendEntries([entry]);
  }

  private async appendNonCachedEntry(
    entry:
      | SummaryMessage
      | AiTitleEntry
      | FileHistorySnapshotEntry
      | ContentReplacementEntry
      | TokenStatsEntry,
  ): Promise<void> {
    await this.writeOrBuffer([entry]);
    this.metadataTailDirty = true;
  }

  /**
   * Write entries to disk if the transcript has been materialized,
   * otherwise buffer them for later flushing.
   *
   * 日本語
   * トランスクリプトが実体化済みならエントリをディスクへ書き込み、そうでなければ後で書き出すためにバッファする。
   */
  private async writeOrBuffer(
    entries: readonly Entry[],
    immediate = false,
  ): Promise<void> {
    if (this.hasMaterializedTranscript) {
      if (immediate) await this.appendEntriesImmediately(entries);
      else await this.appendEntries(entries);
    } else {
      this.pendingEntriesBeforeMaterialization.push(...entries);
    }
  }

  // 【補足】キャッシュしているメタデータから、末尾に書き直すべきエントリ一式を組み立てる。
  private buildCachedMetadataEntries(): Entry[] {
    const entries: Entry[] = [];

    if (this.currentSessionLastPrompt) {
      entries.push({
        type: 'last-prompt',
        sessionId: this.sessionId,
        lastPrompt: this.currentSessionLastPrompt,
      });
    }

    if (this.currentSessionTitle) {
      entries.push({
        type: 'custom-title',
        sessionId: this.sessionId,
        customTitle: this.currentSessionTitle,
      });
    }

    if (this.currentSessionAiTitle) {
      entries.push({
        type: 'ai-title',
        sessionId: this.sessionId,
        aiTitle: this.currentSessionAiTitle,
      });
    }

    if (this.currentSessionTag) {
      entries.push({
        type: 'tag',
        sessionId: this.sessionId,
        tag: this.currentSessionTag,
      });
    }

    if (this.currentWorkspaceDirectories) {
      entries.push({
        type: 'workspace-directories',
        sessionId: this.sessionId,
        directories: [...this.currentWorkspaceDirectories],
      });
    }

    if (this.currentRuntimeConfig) {
      entries.push(this.currentRuntimeConfig);
    }

    if (this.currentSessionActiveLeaf) {
      entries.push(this.currentSessionActiveLeaf);
    }

    return entries;
  }

  // 【補足】トランスクリプトファイルを「実体化」する: キャッシュ済みメタデータ + 実体化前バッファをまとめて書き出す。
  // 既に実体化済みなら何もしない。戻り値は書き出したエントリ数（ログ用）。
  private async materializeTranscript(immediate = false): Promise<number> {
    if (this.hasMaterializedTranscript) {
      return 0;
    }

    const cachedMetadataEntries = this.buildCachedMetadataEntries();
    const entriesToFlush = [
      ...cachedMetadataEntries,
      ...this.pendingEntriesBeforeMaterialization,
    ];
    if (entriesToFlush.length > 0) {
      if (immediate) await this.appendEntriesImmediately(entriesToFlush);
      else await this.appendEntries(entriesToFlush);
    }
    this.hasMaterializedTranscript = true;
    this.pendingEntriesBeforeMaterialization = [];
    return entriesToFlush.length;
  }

  private async appendCachedMetadataEntriesToTail(): Promise<void> {
    if (!this.hasMaterializedTranscript || !this.metadataTailDirty) {
      return;
    }

    const entries = this.buildCachedMetadataEntries();
    if (entries.length === 0) {
      this.metadataTailDirty = false;
      return;
    }

    await this.appendEntriesImmediately(entries);
    this.metadataTailDirty = false;
  }

  private async readFileTail(bufferSize = 64 * 1024): Promise<string> {
    return (await this.channel.readTail(bufferSize)).toString('utf8');
  }

  private assertOpen(): void {
    if (this.lifecycle !== 'open') {
      throw new Error(`SessionTranscriptWriter is ${this.lifecycle}`);
    }
  }
}

/**
 * Keeps only runtime messages that should be written to the transcript file.
 *
 * The transform step preserves a single call site for transcript-specific
 * normalization.
 *
 * 日本語
 * 実行時メッセージのうち、トランスクリプトファイルに書き込むべきものだけを残す。
 * 変換ステップは、トランスクリプト固有の正規化を 1 か所の呼び出しに集約しておくためのもの。
 */
export function cleanMessagesForLogging(
  messages: readonly Message[],
): Message[] {
  const filtered = messages.filter(isLoggableMessage);
  return transformMessagesForExternalTranscript(filtered, messages);
}

/**
 * Applies the transcript writer's canonical runtime-to-JSONL projection.
 *
 * Forking and persistence must share this transform so filtering, runtime-only
 * field removal and special parent relationships cannot drift apart.
 *
 * 日本語
 * Writer の正規の「実行時 → JSONL」変換（投影）を適用する。
 * fork と永続化は必ずこの変換を共有し、絞り込み・実行時専用フィールドの除去・特殊な親子関係の扱いが
 * 両者で食い違わないようにする。
 * 【補足】親子関係の特殊ルール:
 * - compact 境界: 物理的な parentUuid は null（チェーンの新しい根）にし、本来の親は logicalParentUuid に残す。
 *   preserved でない境界は requiresActiveLeafCommit=true とし、後続の active-leaf で確定したときだけ有効とする
 * - ツール結果の user メッセージ（sourceToolAssistantUUID あり）: 呼び出し元の assistant を親にする
 * - チェーン参加メッセージ（isChainParticipant）だけが次の親になる
 * 各メッセージに sessionId / cwd / version / gitBranch / timestamp 等を刻印する。
 */
export function projectMessagesForTranscript(
  messages: readonly Message[],
  options: TranscriptMessageProjectionOptions,
): TranscriptMessageProjection {
  const cleaned = cleanMessagesForLogging(messages);
  let parentUuid = options.startingParentUuid ?? null;
  let lastChainUuid: string | null = null;
  let latestCompactBoundaryUuid: string | undefined;
  const transcriptMessages: TranscriptMessage[] = [];

  for (const message of cleaned) {
    let effectiveParentUuid = parentUuid;
    let logicalParentUuid: string | null | undefined;

    if (message.type === 'system' && message.subtype === 'compact_boundary') {
      logicalParentUuid = parentUuid;
      effectiveParentUuid = null;
      if (!message.compactMetadata?.preservedSegment) {
        latestCompactBoundaryUuid = message.uuid;
      }
    }

    if (message.type === 'user' && message.sourceToolAssistantUUID) {
      effectiveParentUuid = message.sourceToolAssistantUUID;
    }

    const transcriptMessage: TranscriptMessage = {
      ...stripRuntimeOnlyTranscriptFields(message),
      parentUuid: effectiveParentUuid,
      ...(logicalParentUuid !== undefined ? { logicalParentUuid } : {}),
      isSidechain: options.isSidechain ?? false,
      ...(options.agentId ? { agentId: options.agentId } : {}),
      cwd: options.cwd,
      sessionId: options.sessionId,
      userType: options.userType ?? 'external',
      entrypoint: options.entrypoint,
      version: options.version ?? 'unknown',
      ...(options.gitBranch ? { gitBranch: options.gitBranch } : {}),
      timestamp:
        options.preserveTimestamps && message.timestamp
          ? message.timestamp
          : new Date().toISOString(),
      ...(message.type === 'system' &&
      message.subtype === 'compact_boundary' &&
      !message.compactMetadata?.preservedSegment
        ? { requiresActiveLeafCommit: true }
        : {}),
    };

    transcriptMessages.push(boundCodeModeHistoryDetails(transcriptMessage));

    if (isChainParticipant(message)) {
      parentUuid = message.uuid;
      lastChainUuid = message.uuid;
    }
  }

  return {
    messages: transcriptMessages,
    lastChainUuid,
    ...(latestCompactBoundaryUuid ? { latestCompactBoundaryUuid } : {}),
  };
}

// Write-time policy for auxiliary child-tool details, not a read-time ceiling
// on existing transcripts. Keep this independent from resume admission.
// 補助的な子ツール詳細に対する「書き込み時」の方針であり、既存トランスクリプトを読むときの上限ではない。
// resume の準入制御（resume-read-budget.ts）とは独立させておくこと。
// 【補足】1 行 8MiB、入れ子要素 5 万、深さ 128 を超える code mode の結果は、下の関数で詳細を間引いて保存する。
const CODE_MODE_HISTORY_DETAIL_LIMITS = {
  maxLineBytes: 8 * 1024 ** 2,
  maxNestedItemsPerEntry: 50_000,
  maxDepth: 128,
};

/** Keep child tool details when the complete entry fits the detail policy. （エントリ全体が詳細ポリシーに収まるなら、子ツールの詳細をそのまま残す。） */
// 【補足】code mode（モデルがコードで複数ツールを呼ぶ実行形態）の結果には、子ツール呼び出しごとの
// hostResult（出力本体）が含まれ巨大になりうる。段階的に縮める:
// 1. そのまま上限に収まればそのまま
// 2. 収まらなければ hostResult を「Tool output omitted from history.」+ is_error だけに置き換える
// 3. それでも収まらなければ hostResult 自体を削除する
// grouped は 1 メッセージに tool_result が複数ある場合で、toolUseResult が配列になっている。
function boundCodeModeHistoryDetails(
  entry: TranscriptMessage,
): TranscriptMessage {
  if (entry.type !== 'user' || entry.toolUseResult == null) return entry;
  const grouped =
    Array.isArray(entry.message.content) &&
    entry.message.content.filter((block) => block.type === 'tool_result')
      .length > 1;
  const results = grouped ? entry.toolUseResult : [entry.toolUseResult];
  if (!Array.isArray(results)) return entry;
  const isCodeMode = (result: unknown): result is { calls: unknown[] } =>
    isRecord(result) &&
    result['type'] === CODE_MODE_RESULT_TYPE &&
    result['callsMode'] === 'delta' &&
    typeof result['rootToolUseId'] === 'string' &&
    Array.isArray(result['calls']);
  if (!results.some(isCodeMode)) return entry;
  const fits = (record: TranscriptMessage) =>
    Number.isFinite(
      countResumeEntryItems(record, CODE_MODE_HISTORY_DETAIL_LIMITS, {
        maxTextChars: CODE_MODE_HISTORY_DETAIL_LIMITS.maxLineBytes,
      }),
    ) &&
    Buffer.byteLength(JSON.stringify(record)) <=
      CODE_MODE_HISTORY_DETAIL_LIMITS.maxLineBytes;
  if (fits(entry)) return entry;

  const summarize = (keepOutcome: boolean): TranscriptMessage => {
    const summaries = results.map((result) => {
      if (!isCodeMode(result)) return result;
      const calls = result.calls.map((call) => {
        if (!isRecord(call) || !isRecord(call['hostResult'])) return call;
        const { hostResult, ...summary } = call;
        if (!keepOutcome) return summary;
        return {
          ...summary,
          hostResult: {
            content: 'Tool output omitted from history.',
            is_error: hostResult['is_error'],
          },
        };
      });
      return { ...result, calls };
    });
    return { ...entry, toolUseResult: grouped ? summaries : summaries[0] };
  };
  const compact = summarize(true);
  // Drop omission notices too if the parent result leaves room only for the call summaries.
  // 親の結果に、呼び出しの要約分しか余地が無いなら、「省略しました」という注記も落とす。
  return fits(compact) ? compact : summarize(false);
}

// 【補足】トランスクリプトに保存すべきメッセージか。進捗（progress）、ツール使用要約、tombstone、
// 一時的なタスク系 system メッセージ、中身の無いフック成功通知は保存しない。
export function isLoggableMessage(message: Message): boolean {
  if (
    message.type === 'system' &&
    TRANSIENT_TASK_SYSTEM_SUBTYPES.has(message.subtype)
  ) {
    return false;
  }

  switch (message.type) {
    case 'progress':
    case 'tool_use_summary':
    case 'tombstone':
      return false;
    case 'attachment':
      return !isEmptyHookSuccess(message);
    case 'system':
      return !isTaskLifecycleSubtype(message.subtype);
    default:
      return true;
  }
}

// 【補足】parentUuid の親子チェーンに参加する（＝次のメッセージの親になれる）メッセージか。
export function isChainParticipant(message: Message): boolean {
  switch (message.type) {
    case 'user':
    case 'assistant':
    case 'system':
      return true;
    case 'attachment':
      return !isEmptyHookSuccess(message);
    default:
      return false;
  }
}

// 【補足】フック（hook）成功通知のうち、content も stdout/stderr も空のもの。記録する価値が無いので除外する。
// `Extract<Message, { type: 'attachment' }>` はユニオン型から type が 'attachment' のものだけを取り出す型演算。
function isEmptyHookSuccess(
  message: Extract<Message, { type: 'attachment' }>,
): boolean {
  const attachment = message.attachment;
  if (attachment.type !== 'hook_success') return false;
  const isBlank = (value: unknown) =>
    typeof value !== 'string' || value.trim() === '';
  return (
    !attachment['content'] &&
    isBlank(attachment['stdout']) &&
    isBlank(attachment['stderr'])
  );
}

// 【補足】親カーソル・保留断片を区別するスコープキー。例: 'main:'、'sidechain:agent-123'。
function getTranscriptScopeKey(isSidechain: boolean, agentId?: string): string {
  return `${isSidechain ? 'sidechain' : 'main'}:${agentId ?? ''}`;
}

// 【補足】ストリーミング途中の assistant 断片か（stop_reason が null/undefined で、API エラーメッセージでもない）。
// `== null` は null と undefined の両方に一致する（=== との違いに注意）。
function isPendingAssistantFragment(message: Message): boolean {
  return (
    message.type === 'assistant' &&
    message.message.stop_reason == null &&
    message.isApiErrorMessage !== true
  );
}

function stripLeadingPendingFragments(
  messages: readonly Message[],
  pendingMessages: readonly Message[],
): Message[] {
  let cursor = 0;
  while (
    cursor < messages.length &&
    cursor < pendingMessages.length &&
    messages[cursor]?.uuid === pendingMessages[cursor]?.uuid
  ) {
    cursor++;
  }
  return messages.slice(cursor);
}

function extractTombstoneTargetUuid(message: Message): string | undefined {
  if (message.type !== 'tombstone') {
    return undefined;
  }

  const target = message.message;
  if (target && typeof target === 'object' && 'uuid' in target) {
    const uuid = target.uuid;
    return typeof uuid === 'string' ? uuid : undefined;
  }

  return undefined;
}

// 【補足】実行時にしか意味の無いフィールドを除く。assistant からは requestId を除き、usage（トークン使用量）は
// 公開してよい場合（カスタムプロバイダー、公開設定、課金クレジット情報あり）だけ残す。system からは total_tokens を除く。
// `const { requestId: _requestId, ...host } = message` は分割代入で requestId 以外を host に集める書き方。
function stripRuntimeOnlyTranscriptFields(message: Message): Message {
  if (message.type === 'assistant') {
    const { requestId: _requestId, ...host } = message;
    const { usage, ...payload } = message.message;
    // 会话用量按原可见性规则落盘；计费字段由请求计量在消息组装阶段补回。
    // セッションの使用量は、元の公開ルールに従ってディスクへ保存する。課金関連フィールドは、
    // リクエスト計測側がメッセージ組み立て段階で補う。
    const exposeTokenCounts = message.modelSource === CUSTOM_PROVIDER_SOURCE;
    const persistUsage =
      exposeTokenCounts ||
      shouldExposeTokenUsage() ||
      hasCreditsMetadata(usage);
    return {
      ...host,
      message: {
        ...payload,
        ...(usage !== undefined && persistUsage
          ? { usage: cloneUsageForSdkOutput(usage, { exposeTokenCounts }) }
          : {}),
      },
    };
  }

  if (message.type === 'system') {
    if (message.usage) {
      const { total_tokens: _totalTokens, ...restUsage } = message.usage;
      return {
        ...message,
        usage: restUsage,
      } as Message;
    }
    return message;
  }

  return message;
}

interface CreditsUsageMetadata {
  billable?: boolean;
  credits?: number;
  original_credits?: number;
}

function hasCreditsMetadata(value: unknown): value is CreditsUsageMetadata {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const {
    billable,
    credits,
    original_credits: originalCredits,
  } = value as CreditsUsageMetadata;
  return (
    typeof billable === 'boolean' ||
    (typeof credits === 'number' && Number.isFinite(credits)) ||
    (typeof originalCredits === 'number' && Number.isFinite(originalCredits))
  );
}

// 【補足】外部向けトランスクリプト用の変換: user メッセージのツール結果をファイルツール用に投影し、
// isVirtual（実行時だけの仮想メッセージの印）フィールドを取り除く。_allMessages は現在未使用。
function transformMessagesForExternalTranscript(
  messages: readonly Message[],
  _allMessages: readonly Message[],
): Message[] {
  return messages.map((message) => {
    const projected =
      message.type === 'user'
        ? projectUserToolResultsForExternalTranscript(message)
        : message;
    if (!projected.isVirtual) {
      return projected;
    }

    const { isVirtual: _omit, ...rest } = projected;
    return rest;
  });
}

// 【補足】user メッセージに含まれる各 tool_result の付随情報（toolUseResult）を、外部公開向けの形に変換する
// （projectFileToolResultForExternalUse）。MCP ツールの結果（mcpMeta あり）は変換しない。
// 何も変わらなければ元のオブジェクトをそのまま返し、無駄なコピーを避ける。
function projectUserToolResultsForExternalTranscript(
  message: UserMessage,
): UserMessage {
  if (message.toolUseResult === undefined) return message;
  const content = message.message.content;
  if (!Array.isArray(content)) return message;

  const toolResultCount = content.filter(
    (block) => block.type === 'tool_result',
  ).length;
  if (toolResultCount === 0) return message;

  let changed = false;
  const projectedResults = Array.from(
    { length: toolResultCount },
    (_, index) => {
      const result = selectToolResultSideChannel(
        message.toolUseResult,
        index,
        toolResultCount,
      );
      const mcpMeta = selectMcpResultMeta(
        message.mcpMeta,
        index,
        toolResultCount,
      );
      const projected =
        mcpMeta === undefined
          ? projectFileToolResultForExternalUse(result)
          : result;
      changed ||= projected !== result;
      return projected;
    },
  );

  if (!changed) return message;
  return {
    ...message,
    toolUseResult:
      toolResultCount === 1 ? projectedResults[0] : projectedResults,
  };
}

// 【補足】ターンが完了した（ツール呼び出し待ちではない最終応答の assistant が来た）ときだけ末尾メタデータを書き直す。
// 毎回書き直すとファイルが膨らむので、区切りのよいタイミングに限定している。
function shouldRefreshMetadataTailAfterInsert(
  messages: readonly Message[],
): boolean {
  return messages.some(
    (message) =>
      message.type === 'assistant' &&
      !isPendingAssistantFragment(message) &&
      message.message.stop_reason !== 'tool_use',
  );
}

function findLastLineWithPrefix(
  lines: readonly string[],
  prefix: string,
): string | undefined {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (line?.startsWith(prefix)) {
      return line;
    }
  }
  return undefined;
}

// 【補足】JSON テキストから `"key":"..."` 形式の文字列値を、JSON.parse せずに探して取り出す。
// エスケープ（\）は 2 文字飛ばしで扱い、エスケープを含む値だけ JSON.parse でデコードする。
// 注意: 2 種類のパターン（コロンの後の空白あり/なし）を順に走査するため、両方が混在すると
// 「テキスト上で最後」ではなく「後のパターンで最後に見つかった値」が返る。
function extractLastJsonStringField(
  text: string,
  key: string,
): string | undefined {
  const patterns = [`"${key}":"`, `"${key}": "`];
  let lastValue: string | undefined;

  for (const pattern of patterns) {
    let searchFrom = 0;
    while (true) {
      const index = text.indexOf(pattern, searchFrom);
      if (index < 0) {
        break;
      }

      const valueStart = index + pattern.length;
      let cursor = valueStart;
      while (cursor < text.length) {
        if (text[cursor] === '\\') {
          cursor += 2;
          continue;
        }
        if (text[cursor] === '"') {
          const raw = text.slice(valueStart, cursor);
          lastValue = raw.includes('\\') ? JSON.parse(`"${raw}"`) : raw;
          break;
        }
        cursor++;
      }
      searchFrom = cursor + 1;
    }
  }

  return lastValue;
}

function extractWorkspaceDirectories(text: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') {
      return undefined;
    }
    const directories =
      'directories' in parsed ? parsed.directories : undefined;
    if (!Array.isArray(directories)) {
      return undefined;
    }
    return directories.filter(
      (directory): directory is string => typeof directory === 'string',
    );
  } catch {
    return undefined;
  }
}
