/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 保存済みセッション（transcript = 会話ログ JSONL ファイル）の
// 一覧表示とセッション再開（resume）のための読み込みを担当するサービス。
// - listTranscriptSessions(): ~/.qwen/projects/<プロジェクト>/ 配下の *.jsonl を走査し、
//   セッションピッカーや --list-sessions 用の情報（TranscriptSessionInfo）を作る。
// - resolveTranscriptSession() / resolveLatestTranscriptSession(): --resume <番号|uuid> や
//   --continue の指定から 1 セッションを決め、再開に必要なメッセージ列などを読み込む。
// - hasResumableTranscriptMessages() 等: 「再開する価値がある会話か」「表示件数」を判定する補助関数。
// 主な呼び出し元: worktree-discovery.ts（worktree 横断のセッション検索）、
// fork-session-service.ts、packages/harness/cli/src/ui/hooks/useSessionSummaryProps.ts。
// 実際のファイル解析は transcript/repository.ts（TranscriptRepository）、再開時の読み取り上限は
// transcript/resume-read-budget.ts（ResumeReadAttempt）に委ねる。
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getTranscriptProjectDir } from './transcript-paths.js';
import {
  TranscriptRepository,
  createBoundedResumeReadState,
  type ResumeTranscriptResult,
  type TranscriptResumeReadState,
} from './transcript/repository.js';
import {
  beginResumeRead,
  isResumeReadError,
  type ResumeReadAttempt,
} from './transcript/resume-read-budget.js';
import type { TranscriptMetadataView } from './transcript/index.js';
import type { ScanProfile } from './transcript/scanner.js';
import { readTranscriptSessionCatalogMetadata } from './transcript/session-catalog.js';
import { SessionStateStore } from './session-state-store.js';
import type { Message } from '../protocol/transcript/message.js';
import {
  getDisplayablePromptText,
  getDisplayableUserText,
  getRealUserPromptText,
  getUserTextBlocks,
  getUserPromptFallbackText,
  isHiddenUserMessageInDefaultHistory,
  isHumanTaskInputMessage,
  isToolResultUserMessage,
  parseBashInputPromptText,
} from '../protocol/transcript/message-utils.js';
import type { FileHistorySnapshot } from '../file-history/file-history.js';
import type {
  RuntimeConfigEntry,
  TranscriptWorktreeSession,
} from '../protocol/transcript/entry.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】一覧作成時に同時に読むファイル数の上限。全ファイルを一度に Promise.all すると
// ファイルディスクリプタやメモリを使いすぎるため、8 件ずつのバッチで処理する。
const SESSION_LIST_READ_CONCURRENCY = 8;

// 【補足】ユニオン型（union type）: 文字列リテラルのどれか 1 つだけを許す型。
// Java の enum に近いが、実体はただの文字列。

export type TranscriptSessionErrorCode =
  | 'NO_SESSIONS_FOUND'
  | 'INVALID_SESSION_IDENTIFIER';

// 【補足】セッション解決の失敗を表す例外。code で原因を判別でき、CLI 側は
// メッセージをそのままユーザーに表示する（そのため文言に --resume 等の使い方案内を含む）。
export class TranscriptSessionError extends Error {
  constructor(
    readonly code: TranscriptSessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TranscriptSessionError';
  }

  static noSessionsFound(): TranscriptSessionError {
    return new TranscriptSessionError(
      'NO_SESSIONS_FOUND',
      'No previous sessions found for this project.',
    );
  }

  static invalidSessionIdentifier(
    identifier: string,
    projectDir?: string,
  ): TranscriptSessionError {
    const dirInfo = projectDir ? ` in ${projectDir}` : '';
    return new TranscriptSessionError(
      'INVALID_SESSION_IDENTIFIER',
      `Invalid session identifier "${identifier}".\n  Searched for sessions${dirInfo}.\n  Use --list-sessions to see available sessions, then use --continue to load the most recent conversation saved under the current project directory, or use --resume {number} / --resume {uuid} to load a specific conversation.`,
    );
  }
}

// 【補足】全文検索用に正規化した 1 メッセージ（role と平文テキストだけ）。
export interface TranscriptSessionTextMessage {
  role: 'user' | 'assistant';
  content: string;
}

// 【補足】セッション 1 件分の一覧表示用情報。ピッカー（選択 UI）での表示・並べ替え・検索と、
// 選択後の再開処理（buildSessionResult）への受け渡しに使う。
// - id / file: セッション ID（= ファイル名から .jsonl を除いたもの）
// - index: 新しい順に 1 から振った番号（--resume 3 のように番号指定で使う）
// - displayName: タイトル表示。customTitle → aiTitle → lastPrompt → summary → 最初のユーザー発話 の優先順
// - messageCount / userMessageCount: 表示対象のメッセージ数（ツール結果や隠しメッセージは除く）
// - fullContent / messages: includeFullContent 指定時のみ。会話本文の検索に使う
// `?:` が付いたフィールドは省略可能（undefined になりうる）。
export interface TranscriptSessionInfo {
  id: string;
  file: string;
  fileName: string;
  sessionPath: string;
  startTime: string;
  messageCount: number;
  userMessageCount: number;
  lastUpdated: string;
  displayName: string;
  firstUserMessage: string;
  isCurrentSession: boolean;
  index: number;
  summary?: string;
  customTitle?: string;
  aiTitle?: string;
  lastPrompt?: string;
  fullContent?: string;
  messages?: TranscriptSessionTextMessage[];
  directories?: string[];
  forkedFrom?: {
    sessionId: string;
    messageUuid: string;
  };
  /** The project root that owns this transcript bucket (for writer rebinding on resume). （この transcript 置き場（bucket）を所有するプロジェクトルート。再開時に writer を結び直すために使う） */
  transcriptProjectRoot?: string;
  /** Absolute path to the transcript project directory (~/.qwen/projects/<sanitized>). （transcript 用プロジェクトディレクトリの絶対パス） */
  transcriptProjectDir?: string;
  /** Project scope checked by a project picker; revalidated on selected resume. （プロジェクトピッカーが確認したプロジェクト範囲。選択して再開するときに再検証される） */
  transcriptScopeProjectRoot?: string;
  /** The worktree path this session came from (for scope attribution, only set for cross-worktree sessions). （このセッションの出所となる worktree のパス。どの範囲のセッションか示すためのもので、別 worktree 由来のセッションにだけ設定される） */
  sourceWorktreePath?: string;
  /** Logical project path shown in session pickers, independent of transcript storage. （セッションピッカーに表示する論理的なプロジェクトパス。transcript の保存場所とは無関係） */
  displayProjectPath?: string;
  /** Most recently recorded git branch in the active transcript chain. （有効な会話チェーン上で最後に記録された git ブランチ） */
  gitBranch?: string;
  /** Effective cwd after folding transcript relocation entries. （transcript の移動（relocation）エントリをすべて反映した後の実効カレントディレクトリ） */
  cwd?: string;
  /** Latest persisted main-session worktree state; null means explicitly exited. （メインセッションの最新の worktree 状態。null は worktree から明示的に抜けたことを表す） */
  worktreeSession?: TranscriptWorktreeSession | null;
  /** 从既有 Worktree 记录推导的逻辑项目根；不随退出清空，也不是物理 bucket。 （既存の worktree 記録から導いた論理的なプロジェクトルート。worktree を抜けても消えず、物理的な保存先 bucket でもない） */
  originalCwd?: string;
  /** Transcript file size in bytes. （transcript ファイルのバイト数） */
  fileSize?: number;
  /** True when the picker loaded only bounded catalog metadata. （ピッカーが上限付きのカタログ用メタデータだけを読んだ場合に true。本文は未読） */
  isMetadataOnly?: boolean;
}

// 【補足】再開対象として 1 セッションを解決した結果。messages は再開後に会話履歴として
// 復元するメッセージ列、fileHistorySnapshots はファイル変更の巻き戻し（/rewind 等）用のスナップショット、
// runtimeConfig は前回のモデル設定などの実行時設定。
export interface ResolveTranscriptSessionResult {
  sessionPath: string;
  messages: Message[];
  fileHistorySnapshots: FileHistorySnapshot[];
  runtimeConfig?: RuntimeConfigEntry;
  displayInfo: string;
  sessionInfo: TranscriptSessionInfo;
  /** 本次恢复读取派生的初始化数据，不持久化。 （今回の再開読み取りから導いた初期化データ。永続化はしない） */
  transcriptReadState?: TranscriptResumeReadState;
  resumeCandidate?: ResumeTranscriptResult;
  resumeAttempt?: ResumeReadAttempt;
}

// 【補足】一覧取得のオプション。
// - signal: 中断シグナル（AbortSignal）。ユーザーのキャンセルで読み取りを止める
// - resumeAttempt / forResume: 再開目的の読み取りでは読み取り量の予算（budget）を共有して上限を守る
// - includeFullContent: 本文検索用に会話テキストも集める（重い）
export interface ListTranscriptSessionsOptions {
  signal?: AbortSignal;
  resumeAttempt?: ResumeReadAttempt;
  forResume?: boolean;
  includeFullContent?: boolean;
  /** Read bounded catalog metadata instead of constructing resume graphs. （再開用の会話グラフを組み立てず、上限付きのカタログ用メタデータだけを読む） */
  lightweight?: boolean;
  /** Override the transcript project directory (bypasses getTranscriptProjectDir). （transcript のプロジェクトディレクトリを上書き指定する。getTranscriptProjectDir を使わない） */
  projectDir?: string;
  /** Session files that must not be opened while building the catalog. （一覧作成中に開いてはいけないセッションファイル（例: 書き込み中の現在セッション）） */
  excludeSessionIds?: readonly string[];
}

interface LoadedTranscriptSession {
  sessionInfo: TranscriptSessionInfo;
  messages: Message[];
  fileHistorySnapshots: FileHistorySnapshot[];
  runtimeConfig?: RuntimeConfigEntry;
  transcriptReadState?: TranscriptResumeReadState;
  resumeCandidate?: ResumeTranscriptResult;
}

// 【補足】一覧（軽量メタデータ）から選ばれたセッションについて、本格的に全文を読み直して
// 再開用の結果を組み立てる。一覧時は isMetadataOnly の軽量情報しかないため、ここで
// resolveTranscriptSessionById() により messages 等を取得し、一覧側の情報（index など）とマージする。
// `{ ...a, ...b }` は後ろのオブジェクトのプロパティが優先される浅いマージ。
async function buildSessionResult(
  selected: TranscriptSessionInfo,
  attempt?: ResumeReadAttempt,
): Promise<ResolveTranscriptSessionResult> {
  const result = await resolveTranscriptSessionById(
    selected.transcriptProjectRoot ?? path.dirname(selected.sessionPath),
    selected.id,
    selected.isCurrentSession ? selected.id : undefined,
    {
      projectDir: path.dirname(selected.sessionPath),
      resumeAttempt: attempt,
    },
  );
  if (!result) throw TranscriptSessionError.invalidSessionIdentifier(selected.id);
  result.sessionInfo = { ...selected, ...result.sessionInfo, index: selected.index };
  result.displayInfo = `Session ${selected.index}: ${result.sessionInfo.firstUserMessage} (${result.sessionInfo.messageCount} messages, updated ${result.sessionInfo.lastUpdated})`;
  return result;
}

// 【補足】assistant メッセージから text ブロックだけを連結する（tool_use や thinking は除外）。
// filter の `(block): block is X => ...` は型ガード（type guard）で、戻り値が true の要素は
// 型 X として扱えると TypeScript に伝える。Extract<U, {type:'text'}> はユニオン型 U から
// type が 'text' のメンバーだけを取り出す組み込み型。
function getSearchTextForAssistantMessage(message: Message): string {
  if (message.type !== 'assistant') {
    return '';
  }

  return message.message.content
    .filter(
      (
        block,
      ): block is Extract<
        (typeof message.message.content)[number],
        { type: 'text' }
      > => block.type === 'text',
    )
    .map((block) => block.text)
    .join('');
}

// 【補足】会話本文検索用に、表示対象の user/assistant メッセージだけを平文で集める。
// 隠しメッセージ（システムが注入したもの等）と圧縮要約（compact summary）は除く。
function getSearchMessages(
  messages: readonly Message[],
): TranscriptSessionTextMessage[] {
  const normalized: TranscriptSessionTextMessage[] = [];

  for (const message of messages) {
    if (message.type === 'user') {
      if (
        isHiddenUserMessageInDefaultHistory(message) ||
        message.isCompactSummary === true
      ) {
        continue;
      }
      const content = getDisplayableUserText(message) ?? '';
      if (content.trim()) {
        normalized.push({ role: 'user', content });
      }
      continue;
    }

    if (message.type === 'assistant') {
      const content = getSearchTextForAssistantMessage(message);
      if (content.trim()) {
        normalized.push({ role: 'assistant', content });
      }
    }
  }

  return normalized;
}

// 【補足】末尾から遡って、最後に記録された git ブランチ名を探す。
function getLastGitBranch(messages: readonly Message[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const gitBranch = messages[index]?.gitBranch;
    if (gitBranch) {
      return gitBranch;
    }
  }
  return undefined;
}

// 【補足】一覧で表示する「最初のユーザー発話」を求める。本物のプロンプトが見つかれば即返し、
// 見つからなければ最初に得られた代替テキスト（fallback）、それもなければ 'Empty conversation'。
// `??=` は「左辺が null/undefined のときだけ代入」する演算子なので、最初の fallback が保持される。
export function getFirstUserMessage(messages: readonly Message[]): string {
  let fallback: string | null = null;

  for (const message of messages) {
    const prompt = getRealUserPromptText(message);
    if (prompt) {
      return prompt;
    }

    fallback ??= getUserPromptFallbackText(message);
  }

  return fallback ?? 'Empty conversation';
}

// 【補足】この user メッセージが「再開する意味のある文脈」かを判定する。
// 圧縮要約は会話の要約なので再開対象、隠しメッセージは対象外、
// 人間が入力したプロンプトやシェルコマンドは対象、という順で判定する。
function isResumableUserMessage(message: Message): boolean {
  if (message.type !== 'user') {
    return false;
  }
  if (message.isCompactSummary === true) {
    return true;
  }
  if (isHiddenUserMessageInDefaultHistory(message)) {
    return false;
  }
  if (
    getRealUserPromptText(message) !== null ||
    (message.origin?.kind === 'human' &&
      getDisplayableUserText(message) !== undefined)
  ) {
    return true;
  }

  // Shell commands are resumable context even when no model turn follows.
  // Slash-command wrappers alone only represent local UI actions.
  //
  // 日本語
  // シェルコマンド（! で実行したもの）は、その後にモデルの応答がなくても再開する価値のある文脈である。
  // 一方、スラッシュコマンドのラッパーだけでは、ローカルの UI 操作を表すにすぎない。
  if (
    getUserTextBlocks(message).some(
      (text) => parseBashInputPromptText(text) !== null,
    )
  ) {
    return true;
  }

  // A human-submitted prompt turn is resumable context even when its text
  // blocks do not classify — e.g. a prompt led by host-injected
  // <user-pasted-image> tags — and no model reply was persisted yet. Without
  // this, a turn cancelled before the first assistant message leaves the
  // whole session unresumable.
  //
  // 日本語
  // 人間が送信したプロンプトのターンは、テキストブロックをうまく分類できなくても
  // （例: ホストが注入した <user-pasted-image> タグで始まるプロンプト）、まだモデルの応答が
  // 保存されていなくても、再開する価値のある文脈である。これがないと、最初の assistant
  // メッセージより前にキャンセルされたターンのせいで、セッション全体が再開できなくなる。
  return isHumanTaskInputMessage(message);
}

// 【補足】セッションに再開可能なメッセージが 1 つでもあるか。false のセッションは一覧から外される
// （例: 起動してすぐ終了しただけの空セッション）。CLI の終了時サマリー
// （cli/src/ui/hooks/useSessionSummaryProps.ts）でも「再開案内を出すか」の判定に使われる。
export function hasResumableTranscriptMessages(
  messages: readonly Message[],
): boolean {
  return messages.some(
    (message) =>
      message.type === 'assistant' ||
      isResumableUserMessage(message) ||
      (message.type === 'system' && message.isCompactSummary === true),
  );
}

// 【補足】一覧に載せられなかったセッションの診断ログ用に、メッセージを種類別に数える。
function getSessionIndexMessageCounts(messages: readonly Message[]): {
  assistant: number;
  displayableUser: number;
  compactSummary: number;
  hiddenUser: number;
  system: number;
} {
  let assistant = 0;
  let displayableUser = 0;
  let compactSummary = 0;
  let hiddenUser = 0;
  let system = 0;

  for (const message of messages) {
    if (message.type === 'assistant') {
      assistant++;
      continue;
    }

    if (message.type === 'system') {
      system++;
      if (message.isCompactSummary === true) {
        compactSummary++;
      }
      continue;
    }

    if (message.type !== 'user') {
      continue;
    }

    if (message.isCompactSummary === true) {
      compactSummary++;
      continue;
    }

    if (isHiddenUserMessageInDefaultHistory(message)) {
      hiddenUser++;
      continue;
    }

    displayableUser++;
  }

  return { assistant, displayableUser, compactSummary, hiddenUser, system };
}

// 【補足】表示対象のユーザーメッセージ数（隠し・圧縮要約を除く。ツール結果は含む）。
export function countUserMessages(messages: readonly Message[]): number {
  return messages.filter(
    (message) =>
      message.type === 'user' &&
      !isHiddenUserMessageInDefaultHistory(message) &&
      message.isCompactSummary !== true,
  ).length;
}

// 【補足】一覧に表示する「メッセージ数」。assistant と、表示対象かつツール結果でない user を数える。
export function countDisplayMessages(messages: readonly Message[]): number {
  return messages.filter((message) => {
    if (message.type === 'assistant') {
      return true;
    }

    if (message.type !== 'user') {
      return false;
    }

    return (
      !isHiddenUserMessageInDefaultHistory(message) &&
      message.isCompactSummary !== true &&
      !isToolResultUserMessage(message)
    );
  }).length;
}

// 【補足】transcript 内のメタデータ索引から、タイトル類と要約を取り出す。
// summary は会話の葉（leaf = 最後のメッセージ）の UUID に紐づいて保存されている。
function getSessionMetadata(
  sessionId: string,
  leafUuid: string | undefined,
  metadata: TranscriptMetadataView,
): {
  summary?: string;
  customTitle?: string;
  aiTitle?: string;
  lastPrompt?: string;
} {
  return {
    summary: leafUuid ? metadata.summaries.get(leafUuid) : undefined,
    customTitle: metadata.customTitles.get(sessionId),
    aiTitle: metadata.aiTitles.get(sessionId),
    lastPrompt: metadata.lastPrompts.get(sessionId),
  };
}

// 【補足】セッションの追加ワークスペースディレクトリ（/directory add 等で増やしたもの）を得る。
// 新形式ではセッション状態ストア（SessionStateStore）に保存されており、無い・読めない場合は
// 旧形式（transcript 内に記録された値）にフォールバックする。
export async function getSessionWorkspaceDirectories(
  projectRoot: string,
  sessionId: string,
  legacyTranscriptDirectories?: string[],
): Promise<string[] | undefined> {
  try {
    const directories = await new SessionStateStore({
      projectRoot,
      sessionId,
    }).getWorkspaceDirectories();
    return directories ?? legacyTranscriptDirectories;
  } catch {
    return legacyTranscriptDirectories;
  }
}

// 【補足】transcript ファイル 1 つを読み、一覧用情報と再開用データを作る中心関数。
// 手順:
//   1. attempt（再開読み取り予算）があれば上限付きの readForResume()、なければ
//      全体解析の resolveSession() で読む（bounded / full のどちらか一方だけが値を持つ）。
//   2. 再開可能なメッセージも、空のチェックポイントも、worktree 状態もなければ、
//      理由を診断ログに出して null（一覧に載せない）。
//   3. ファイルの更新日時・サイズ、ワークスペースディレクトリ、タイトル類を集める。
//   4. cwd は worktree 中なら worktree のパス、worktree を抜けた（null）なら元の cwd、
//      それ以外は relocation 反映後の cwd → 会話末尾の cwd の優先順で決める。
// `full!` の `!` は非 null アサーション（「ここでは undefined でない」とコンパイラに伝える）。
async function loadTranscriptSession(
  projectRoot: string,
  filePath: string,
  currentSessionId: string | undefined,
  options: ListTranscriptSessionsOptions,
  repository: TranscriptRepository,
  profile: ScanProfile = { kind: 'full' },
  attempt?: ResumeReadAttempt,
): Promise<LoadedTranscriptSession | null> {
  const sessionId = path.basename(filePath, '.jsonl');
  const bounded = attempt
    ? await repository.readForResume(filePath, { sessionId, attempt })
    : undefined;
  const full = attempt ? undefined : await repository.resolveSession(filePath, { profile });
  const loadResult = bounded ?? full;
  if (!loadResult) return null;
  const metadata = bounded?.metadata ?? full!.index.metadata;
  const transcriptChain = loadResult.chain;
  const messages = [...loadResult.messages];
  const emptyLeaf = metadata.activeLeaves.get(sessionId);
  const hasEmptyCheckpoint = emptyLeaf?.explicit === true && emptyLeaf.leafUuid === null;
  if (
    !hasResumableTranscriptMessages(messages) &&
    !hasEmptyCheckpoint &&
    !metadata.worktreeSessions.get(sessionId)
  ) {
    const counts = getSessionIndexMessageCounts(messages);
    runLogger.warn(
      'transcript.session.unindexable',
      `session=${sessionId}`,
      `current_session=${currentSessionId === sessionId}`,
      `entries=${bounded?.retainedEntries ?? full!.index.entriesInFileOrder.length}`,
      `transcript_messages=${bounded?.retainedMessageCount ?? full!.compatible.messagesByUuid.size}`,
      `chain_messages=${transcriptChain.length}`,
      `assistant_messages=${counts.assistant}`,
      `displayable_user_messages=${counts.displayableUser}`,
      `compact_summary_messages=${counts.compactSummary}`,
      `hidden_user_messages=${counts.hiddenUser}`,
      `system_messages=${counts.system}`,
      `has_compact_boundary=${bounded?.hasCompactBoundary ?? full!.compatible.hasCompactBoundary}`,
      `path=${filePath}`,
    );
    return null;
  }
  // 【補足】bounded 読み取り時は読み取り時点のスナップショット情報を使い、ファイルを再度 stat しない
  // （読み取り中に書き込まれても一貫した値にするため）。
  const stat = bounded
    ? { mtime: new Date(bounded.snapshot.modifiedTimeMs), size: bounded.snapshot.size }
    : await fs.stat(filePath);
  const firstTimestamp = messages[0]?.timestamp ?? stat.mtime.toISOString();
  const lastUpdated = stat.mtime.toISOString();
  const directories = await getSessionWorkspaceDirectories(
    projectRoot,
    sessionId,
    metadata.workspaceDirectories.get(sessionId)
      ? [...metadata.workspaceDirectories.get(sessionId)!]
      : undefined,
  );
  attempt?.check();
  const leafUuid = messages.at(-1)?.uuid;
  const { summary, customTitle, aiTitle, lastPrompt } = getSessionMetadata(sessionId, leafUuid, metadata);
  const displayableLastPrompt = getDisplayablePromptText(lastPrompt);
  const firstUserMessage = getFirstUserMessage(messages);
  const userMessageCount = countUserMessages(messages);
  const displayName = customTitle ?? aiTitle ?? displayableLastPrompt ?? summary ?? firstUserMessage;
  const forkedFrom = transcriptChain.at(-1)?.forkedFrom;
  const searchMessages = options.includeFullContent ? getSearchMessages(messages) : undefined;
  const worktreeSession = metadata.worktreeSessions.get(sessionId);
  const lastWorktreeEntry = full?.index.entriesInFileOrder.findLast(
    ({ entry }) => entry.type === 'worktree-state' && entry.sessionId === sessionId && entry.worktreeSession !== null,
  )?.entry;
  const originalCwd = bounded?.originalCwd ?? (
    lastWorktreeEntry?.type === 'worktree-state' ? lastWorktreeEntry.worktreeSession?.originalCwd : undefined
  );
  const sessionInfo: TranscriptSessionInfo = {
    id: sessionId,
    file: sessionId,
    fileName: path.basename(filePath),
    sessionPath: filePath,
    startTime: firstTimestamp,
    lastUpdated,
    fileSize: stat.size,
    gitBranch: worktreeSession?.worktreeBranch ?? getLastGitBranch(messages),
    cwd:
      worktreeSession?.worktreeCwd ??
      worktreeSession?.worktreePath ??
      (worktreeSession === null ? originalCwd : undefined) ??
      metadata.relocatedCwds.get(sessionId) ?? transcriptChain.at(-1)?.cwd,
    ...(metadata.worktreeSessions.has(sessionId) ? { worktreeSession } : {}),
    ...(originalCwd ? { originalCwd } : {}),
    messageCount: countDisplayMessages(messages),
    userMessageCount,
    displayName,
    firstUserMessage,
    isCurrentSession: currentSessionId === sessionId,
    index: 0,
    summary,
    customTitle,
    aiTitle,
    lastPrompt: displayableLastPrompt,
    directories,
    ...(forkedFrom ? { forkedFrom } : {}),
    ...(searchMessages ? {
      messages: searchMessages,
      fullContent: searchMessages.map((message) => message.content).join(' '),
    } : {}),
  };
  return {
    sessionInfo,
    messages,
    fileHistorySnapshots: [...loadResult.fileHistorySnapshots],
    runtimeConfig: metadata.runtimeConfigs.get(sessionId),
    ...(bounded ? { transcriptReadState: createBoundedResumeReadState(bounded), resumeCandidate: bounded } : {}),
  };
}

// 【補足】一覧表示用に 1 セッションの情報だけを読む。'compact-tail' プロファイルは
// 最後の圧縮境界（compact boundary）以降を中心に読む軽めのスキャン。
export async function loadTranscriptSessionInfo(
  projectRoot: string,
  filePath: string,
  currentSessionId: string | undefined,
  options: ListTranscriptSessionsOptions,
  repository: TranscriptRepository = new TranscriptRepository(),
): Promise<TranscriptSessionInfo | null> {
  return (
    (
      await loadTranscriptSession(
        projectRoot,
        filePath,
        currentSessionId,
        options,
        repository,
        { kind: 'compact-tail' },
      )
    )?.sessionInfo ?? null
  );
}

interface TranscriptFileCandidate {
  fileName: string;
  filePath: string;
  size: number;
  mtime: Date;
}

// 【補足】ファイル名一覧を stat して、通常ファイルだけを「新しい更新日時順（同時刻ならファイル名降順）」
// で返す。stat に失敗したファイル（途中で削除された等）は debug ログを出して黙って除外する。
async function listTranscriptFileCandidates(
  projectDir: string,
  fileNames: readonly string[],
): Promise<TranscriptFileCandidate[]> {
  const candidates: TranscriptFileCandidate[] = [];
  for (
    let offset = 0;
    offset < fileNames.length;
    offset += SESSION_LIST_READ_CONCURRENCY
  ) {
    const batch = fileNames.slice(
      offset,
      offset + SESSION_LIST_READ_CONCURRENCY,
    );
    const stats = await Promise.all(
      batch.map(async (fileName): Promise<TranscriptFileCandidate | null> => {
        const filePath = path.join(projectDir, fileName);
        try {
          const stat = await fs.stat(filePath);
          return stat.isFile()
            ? { fileName, filePath, size: stat.size, mtime: stat.mtime }
            : null;
        } catch (error) {
          runLogger.debug(
            `transcript.session.stat_failed file=${fileName} path=${filePath} error=${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
      }),
    );
    candidates.push(
      ...stats.filter(
        (candidate): candidate is TranscriptFileCandidate => candidate !== null,
      ),
    );
  }

  return candidates.sort((left, right) =>
    right.mtime.getTime() !== left.mtime.getTime()
      ? right.mtime.getTime() - left.mtime.getTime()
      : right.fileName.localeCompare(left.fileName),
  );
}

// 【補足】軽量モードの 1 セッション読み込み。ファイル全体を解析せず、session-catalog.ts の
// readTranscriptSessionCatalogMetadata() で先頭・末尾などに限ったメタデータだけを読む。
// そのため messageCount は 0 固定で、isMetadataOnly: true を付ける（選択後に buildSessionResult で全文を読む）。
async function loadLightweightTranscriptSessionInfo(
  projectRoot: string,
  candidate: TranscriptFileCandidate,
  currentSessionId: string | undefined,
): Promise<TranscriptSessionInfo | null> {
  const sessionId = path.basename(candidate.fileName, '.jsonl');
  const metadata = await readTranscriptSessionCatalogMetadata(
    candidate.filePath,
    sessionId,
    candidate.size,
  );
  if (metadata.resumability === 'no' && !metadata.worktreeSession) {
    return null;
  }
  const directories = await getSessionWorkspaceDirectories(
    projectRoot,
    sessionId,
    metadata.directories,
  );

  return {
    id: sessionId,
    file: sessionId,
    fileName: candidate.fileName,
    sessionPath: candidate.filePath,
    startTime: metadata.startTime ?? candidate.mtime.toISOString(),
    lastUpdated: candidate.mtime.toISOString(),
    fileSize: candidate.size,
    gitBranch: metadata.gitBranch,
    cwd: metadata.cwd,
    ...(metadata.worktreeSession !== undefined
      ? { worktreeSession: metadata.worktreeSession }
      : {}),
    messageCount: 0,
    userMessageCount: 0,
    displayName: metadata.displayName,
    firstUserMessage: metadata.firstUserMessage,
    isCurrentSession: currentSessionId === sessionId,
    index: 0,
    summary: metadata.summary,
    customTitle: metadata.customTitle,
    aiTitle: metadata.aiTitle,
    lastPrompt: metadata.lastPrompt,
    directories,
    ...(metadata.forkedFrom ? { forkedFrom: metadata.forkedFrom } : {}),
    isMetadataOnly: true,
  };
}

// 【補足】プロジェクトの保存済みセッション一覧を、新しい順・番号付きで返す。
// 手順:
//   1. transcript ディレクトリの *.jsonl を列挙（ディレクトリが無ければ空配列）。excludeSessionIds は除外。
//   2. 軽量モード: 更新日時順に候補を作り、8 件ずつメタデータだけを読む。
//      通常モード: 8 件ずつ全体解析して読む。
//   3. 同じ ID が複数あれば更新日時が新しい方を残す。
//   4. 更新日時の降順に並べ、index に 1, 2, 3... を振る。
// 個々のファイルの読み込み失敗はログを出して null（一覧から除外）にし、一覧全体は失敗させない。
export async function listTranscriptSessions(
  projectRoot: string,
  currentSessionId?: string,
  options: ListTranscriptSessionsOptions = {},
): Promise<TranscriptSessionInfo[]> {
  const projectDir = options.projectDir ?? getTranscriptProjectDir(projectRoot);

  let fileNames: string[];
  try {
    fileNames = await fs.readdir(projectDir);
  } catch (error) {
    // 【補足】ENOENT = ディレクトリが存在しない（このプロジェクトでまだ一度もセッションがない）。
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const transcriptFileNames = fileNames
    .filter(
      (fileName) =>
        fileName.endsWith('.jsonl') &&
        !options.excludeSessionIds?.includes(path.basename(fileName, '.jsonl')),
    )
    .sort();
  const rawSessions: Array<TranscriptSessionInfo | null> = [];

  if (options.lightweight && !options.includeFullContent) {
    const candidates = await listTranscriptFileCandidates(
      projectDir,
      transcriptFileNames,
    );
    let skippedUnresumable = 0;
    for (
      let offset = 0;
      offset < candidates.length;
      offset += SESSION_LIST_READ_CONCURRENCY
    ) {
      const batch = candidates.slice(
        offset,
        offset + SESSION_LIST_READ_CONCURRENCY,
      );
      const loaded = await Promise.all(
        batch.map((candidate) =>
          loadLightweightTranscriptSessionInfo(
            projectRoot,
            candidate,
            currentSessionId,
          ).catch((error) => {
            runLogger.debug(
              `transcript.session.catalog_failed file=${candidate.fileName} path=${candidate.filePath} error=${error instanceof Error ? error.message : String(error)}`,
            );
            return null;
          }),
        ),
      );
      skippedUnresumable += loaded.filter((session) => session === null).length;
      for (const session of loaded) {
        // 【補足】再開目的のときは、一覧としてメモリに保持する量を読み取り予算に計上する。
        // 文字列は UTF-16 でメモリ上 2 バイト/文字程度になるため ×2 で概算し、
        // オブジェクト自体のオーバーヘッドとして 512 バイトを足している。予算超過時は
        // addStructure() が例外を投げ、巨大な一覧でメモリを使い切るのを防ぐ。
        if (session && options.forResume && options.resumeAttempt) {
          let bytes = 512;
          for (const value of Object.values(session)) {
            if (typeof value === 'string') bytes += Buffer.byteLength(value, 'utf8') * 2;
            else if (Array.isArray(value)) {
              for (const item of value) if (typeof item === 'string') bytes += Buffer.byteLength(item, 'utf8') * 2;
            }
          }
          options.resumeAttempt.addStructure(bytes);
        }
        rawSessions.push(session);
      }
      // 【補足】バッチごとにイベントループへ制御を返す（setImmediate）。大量のファイルがあっても
      // UI 描画やキャンセル処理が止まらないようにするため。
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (skippedUnresumable > 0) {
      runLogger.debug(
        `transcript.session.catalog_filtered count=${skippedUnresumable} project_dir=${projectDir}`,
      );
    }
  } else {
    const repository = new TranscriptRepository();
    for (
      let offset = 0;
      offset < transcriptFileNames.length;
      offset += SESSION_LIST_READ_CONCURRENCY
    ) {
      const batch = transcriptFileNames.slice(
        offset,
        offset + SESSION_LIST_READ_CONCURRENCY,
      );
      rawSessions.push(
        ...(await Promise.all(
          batch.map((fileName) =>
            loadTranscriptSessionInfo(
              projectRoot,
              path.join(projectDir, fileName),
              currentSessionId,
              options,
              repository,
            ).catch((err) => {
              // 【補足】再開目的で予算超過・キャンセルなどが起きた場合は、そのファイルだけ
              // 飛ばすのではなく一覧取得全体を中断する。
              if (options.forResume && isResumeReadError(err)) throw err;
              runLogger.warn(
                'transcript.session.load_failed',
                `file=${fileName}`,
                `path=${path.join(projectDir, fileName)}`,
                `error=${err instanceof Error ? err.message : String(err)}`,
              );
              return null;
            }),
          ),
        )),
      );
    }
  }

  const dedupedById = new Map<string, TranscriptSessionInfo>();
  for (const session of rawSessions) {
    if (!session) {
      continue;
    }

    const existing = dedupedById.get(session.id);
    if (
      !existing ||
      new Date(session.lastUpdated).getTime() >
        new Date(existing.lastUpdated).getTime()
    ) {
      dedupedById.set(session.id, session);
    }
  }

  const sessions = Array.from(dedupedById.values()).sort(
    (left, right) =>
      new Date(right.lastUpdated).getTime() -
      new Date(left.lastUpdated).getTime(),
  );

  sessions.forEach((session, index) => {
    session.index = index + 1;
  });

  return sessions;
}

// 【補足】ユーザー入力のセッション ID をそのままファイル名に使うため、パストラバーサル
// （../ で別ディレクトリに出る攻撃・事故）を防ぐ検証。英数字始まりで英数字・. _ - のみ、かつ '..' を含まないこと。
export function isSafeSessionFileStem(sessionId: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId) && !sessionId.includes('..')
  );
}

// 【補足】'3' のような正の整数表記かを判定（'03' や '3a' は false）。--resume 3 を番号指定とみなすため。
function isNumericSessionIndex(value: string): boolean {
  const index = Number.parseInt(value, 10);
  return !Number.isNaN(index) && String(index) === value && index > 0;
}

// 【補足】セッション ID から直接ファイルを開いて再開用データを作る。ファイルが無ければ null。
// resumeAttempt が渡されなかった場合はここで新たに読み取り試行を開始し、失敗時や null を返すときは
// 自分で finish()（同時実行枠の解放）する。成功時は結果に attempt を載せて返し、呼び出し側が
// 再開処理の完了後に finish する責任を持つ。
export async function resolveTranscriptSessionById(
  projectRoot: string,
  sessionId: string,
  currentSessionId?: string,
  options: ListTranscriptSessionsOptions = {},
): Promise<ResolveTranscriptSessionResult | null> {
  if (!isSafeSessionFileStem(sessionId)) {
    return null;
  }

  const projectDir = options.projectDir ?? getTranscriptProjectDir(projectRoot);
  const sessionPath = path.join(projectDir, `${sessionId}.jsonl`);

  try {
    const stats = await fs.stat(sessionPath);
    if (!stats.isFile()) {
      return null;
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }

  const attempt =
    options.resumeAttempt ?? (await beginResumeRead({ signal: options.signal }));
  try {
    const loaded = await loadTranscriptSession(
      projectRoot, sessionPath, currentSessionId, options,
      new TranscriptRepository(), { kind: 'full' }, attempt,
    );
    if (!loaded) {
      if (!options.resumeAttempt) attempt.finish();
      return null;
    }
    const info = loaded.sessionInfo;
    info.transcriptProjectRoot = projectRoot;
    info.transcriptProjectDir = projectDir;
    info.isMetadataOnly = false;
    return {
      ...loaded,
      sessionPath,
      displayInfo: `Session ${sessionId}: ${info.firstUserMessage} (${info.messageCount} messages, updated ${info.lastUpdated})`,
      resumeAttempt: attempt,
    };
  } catch (error) {
    if (!options.resumeAttempt) attempt.finish();
    throw error;
  }
}

// 【補足】--resume <引数> の解決。数値以外なら UUID 等の ID として直接探し、
// 数値なら一覧の番号（1 = 最新）として選ぶ。どちらでも見つからなければ使い方案内付きの例外。
export async function resolveTranscriptSession(
  projectRoot: string,
  resumeArg: string,
  currentSessionId?: string,
): Promise<ResolveTranscriptSessionResult> {
  const trimmed = resumeArg.trim();
  if (!isNumericSessionIndex(trimmed)) {
    const direct = await resolveTranscriptSessionById(
      projectRoot,
      trimmed,
      currentSessionId,
    );
    if (direct) {
      return direct;
    }
    throw TranscriptSessionError.invalidSessionIdentifier(
      trimmed,
      getTranscriptProjectDir(projectRoot),
    );
  }

  const attempt = await beginResumeRead();
  try {
  const sessions = await listTranscriptSessions(projectRoot, currentSessionId, { lightweight: true, forResume: true, resumeAttempt: attempt });
  if (sessions.length === 0) {
    throw TranscriptSessionError.noSessionsFound();
  }

  let selected: TranscriptSessionInfo | undefined;

  selected = sessions.find((session) => session.id === trimmed);
  if (!selected) {
    const index = Number.parseInt(trimmed, 10);
    if (
      !Number.isNaN(index) &&
      String(index) === trimmed &&
      index > 0 &&
      index <= sessions.length
    ) {
      selected = sessions[index - 1];
    }
  }

  if (!selected) {
    throw TranscriptSessionError.invalidSessionIdentifier(
      trimmed,
      getTranscriptProjectDir(projectRoot),
    );
  }

  // 【補足】配列の length を 0 にすると要素がすべて捨てられる。全文読み込みの前に
  // 一覧のメモリを解放しておくための処理。
  sessions.length = 0;
  return await buildSessionResult(selected, attempt);
  } catch (error) {
    attempt.finish();
    throw error;
  }
}

// 【補足】--continue 用。現在のプロジェクトで最も新しく更新されたセッションを再開対象にする。
export async function resolveLatestTranscriptSession(
  projectRoot: string,
  currentSessionId?: string,
): Promise<ResolveTranscriptSessionResult> {
  const attempt = await beginResumeRead();
  try {
    const sessions = await listTranscriptSessions(projectRoot, currentSessionId, { lightweight: true, forResume: true, resumeAttempt: attempt });
    const selected = sessions[0];
    if (!selected) throw TranscriptSessionError.noSessionsFound();
    sessions.length = 0;
    return await buildSessionResult(selected, attempt);
  } catch (error) {
    attempt.finish();
    throw error;
  }
}
