/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../../interface/message/message.js';
import type { Session } from '../../interface/session/session.js';
import type { Turn } from '../../interface/turn/turn.js';
import { groupMessagesIntoTurns } from '../../../factory/turn-factory.js';
import { TurnImpl } from '../turn/turn-impl.js';

/**
 * Standard in-memory implementation of the {@link Session} aggregate.
 *
 * Fields are kept package-visible so that the factory can populate them
 * directly after `new SessionImpl()`. External callers consume the aggregate
 * through the {@link Session} interface, which exposes only reviewed getters
 * and setters.
 *
 * 日本語
 * {@link Session} 集約（aggregate）の標準的なインメモリ実装。
 *
 * ファクトリーが `new SessionImpl()` の直後にフィールドへ直接値を入れられるよう、
 * フィールドはパッケージ内から見える状態（public）にしてある。外部の利用者は
 * {@link Session} インターフェース経由で扱い、そこにはレビュー済みの getter / setter
 * だけが公開されている。
 *
 * 【補足】このファイルの役割:
 * - 1 つの会話セッション（transcript ファイル 1 本分）のメタデータとメッセージ列・ターン列を保持する。
 * - 生成元: `sessions/factory/session-factory.ts`（`new SessionImpl()` して各フィールドを埋める）。
 * - 利用先: `standard-session-manager.ts` などの SessionManager がセッション一覧・再開（resume）に使う。
 * - Message = transcript の 1 行、Turn = 1 回のユーザー入力（promptId）にぶら下がるメッセージのまとまり。
 * - 永続化（ファイル書き込み）はここでは行わない。純粋にメモリ上の状態だけを扱う。
 */
export class SessionImpl implements Session {
  // Identity
  // 識別情報（ID）のフィールド
  sessionId = '';
  remoteId: string | undefined;

  // Origin
  // 生成元（どのエントリポイント・バージョン・ユーザー種別で作られたか）
  entrypoint: string | undefined;
  version: string | undefined;
  userType: string | undefined;

  // Location
  // 場所（プロジェクト・作業ディレクトリ・git ブランチ・worktree などのパス情報）
  // 【補足】worktree は `string | null | undefined` の 3 状態。【推測】null は「worktree を使っていないと
  // 明示的に記録」、undefined は「情報が無い（古い記録など）」を区別するため。
  projectDir = '';
  sessionPath = '';
  cwd = '';
  gitBranch: string | undefined;
  worktree: string | null | undefined;
  directories: readonly string[] | undefined;
  transcriptProjectDir: string | undefined;
  transcriptBucketDir: string | undefined;
  sourceWorktreePath: string | undefined;
  displayProjectPath: string | undefined;

  // Time
  // 時刻（ISO 8601 文字列）
  startedAt = '';
  updatedAt = '';

  // Catalog metadata
  // 一覧表示用のメタデータ（タグ・要約・最後のプロンプト・ユーザー指定タイトル・AI 生成タイトル）
  tag: string | undefined;
  summary: string | undefined;
  lastPrompt: string | undefined;
  customTitle: string | undefined;
  aiTitle: string | undefined;

  // Presentation
  // 表示用の情報（一覧での番号、現在のセッションか、検索用テキストなど）
  index = 0;
  currentSession = false;
  fullContent: string | undefined;
  searchableMessages: readonly Message[] = [];
  searchableContent: string | undefined;

  // Statistics
  // 統計情報のフィールド
  fileSize: number | undefined;

  // Children
  // 子要素（メッセージ列とターン列）
  // 【補足】`readonly Message[]` は配列の中身を変更できない型。追加時は addMessage() のように
  // 新しい配列を作って差し替える（イミュータブル更新）。
  messages: readonly Message[] = [];
  turns: readonly Turn[] = [];
  /** Map from promptId to the owning turn for incremental updates. （promptId → そのメッセージが属するターン の対応表。addMessage() で差分更新するために使う） */
  private readonly turnByPromptId = new Map<string, TurnImpl>();

  constructor() {
    // Intentionally empty: all construction logic lives in the factory.
    // 意図的に空: 構築ロジックはすべてファクトリー側にある。
  }

  // Identity
  // 識別情報の getter
  // 【補足】ここから下は 1 行 getter が並ぶ。.prettierignore で packages/harness/ が除外されているため
  // 1 行形式のまま保たれている。
  getSessionId(): string { return this.sessionId; }
  getRemoteId(): string | undefined { return this.remoteId; }

  // Origin
  // 生成元の getter
  getEntrypoint(): string | undefined { return this.entrypoint; }
  getVersion(): string | undefined { return this.version; }
  getUserType(): string | undefined { return this.userType; }

  // Location
  // 場所の getter
  getProjectDir(): string { return this.projectDir; }
  getSessionPath(): string { return this.sessionPath; }
  getCwd(): string { return this.cwd; }
  getGitBranch(): string | undefined { return this.gitBranch; }
  getWorktree(): string | null | undefined { return this.worktree; }
  getDirectories(): readonly string[] | undefined { return this.directories; }
  getTranscriptProjectDir(): string | undefined { return this.transcriptProjectDir; }
  getTranscriptBucketDir(): string | undefined { return this.transcriptBucketDir; }
  getSourceWorktreePath(): string | undefined { return this.sourceWorktreePath; }
  getDisplayProjectPath(): string | undefined { return this.displayProjectPath; }

  // Time
  // 時刻の getter
  getStartedAt(): string { return this.startedAt; }
  getUpdatedAt(): string { return this.updatedAt; }

  // Catalog metadata
  // 一覧表示用メタデータ
  getTag(): string | undefined { return this.tag; }
  getSummary(): string | undefined { return this.summary; }
  getLastPrompt(): string | undefined { return this.lastPrompt; }
  getCustomTitle(): string | undefined { return this.customTitle; }
  getAiTitle(): string | undefined { return this.aiTitle; }

  // Presentation
  // 表示用の getter / setter
  getIndex(): number { return this.index; }
  setIndex(value: number): void { this.index = value; }
  isCurrentSession(): boolean { return this.currentSession; }
  // 【補足】例: "Session 3: バグ修正 (12 messages, updated 2026-01-01T00:00:00Z)"。
  // index が 0（未設定）なら `||` により sessionId が使われる。
  getDisplayInfo(): string {
    return `Session ${this.getIndex() || this.sessionId}: ${this.getDisplayName()} (${this.getMessageCount()} messages, updated ${this.updatedAt})`;
  }

  // 【補足】表示名の優先順位: ユーザー指定タイトル > AI 生成タイトル > 最後のプロンプト > 要約 > 最初のユーザー発言。
  // getFirstUserMessage() は必ず文字列を返すため、末尾の 'Empty conversation' には実質到達しない。
  getDisplayName(): string {
    return (
      this.customTitle ??
      this.aiTitle ??
      this.lastPrompt ??
      this.summary ??
      this.getFirstUserMessage() ??
      'Empty conversation'
    );
  }
  getFullContent(): string | undefined { return this.fullContent; }
  getSearchableMessages(): readonly Message[] { return this.searchableMessages; }
  getSearchableContent(): string | undefined { return this.searchableContent; }

  // Content access
  // 中身へのアクセス
  getMessages(): readonly Message[] { return this.messages; }
  getTurns(): readonly Turn[] { return this.turns; }

  // 【補足】messages を丸ごと差し替えた後（ファクトリーでの読み込み時など）に呼び、turns と turnByPromptId を
  // 整合させる。1 件ずつ追加する場合は addMessage() が差分更新するので不要。
  // `turn as TurnImpl` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
  /** Rebuilds the turn index from the current message chain. （現在のメッセージ列からターン一覧と promptId 索引を作り直す） */
  rebuildTurns(): void {
    this.turns = groupMessagesIntoTurns(this.messages, this.sessionId);
    this.turnByPromptId.clear();
    for (const turn of this.turns) {
      this.turnByPromptId.set(turn.getPromptId(), turn as TurnImpl);
    }
  }

  // Statistics
  // 統計の getter
  getMessageCount(): number { return this.messages.length; }
  getUserMessageCount(): number {
    // Real user-message counting requires Message aggregate projection.
    // 本当のユーザーメッセージ数を数えるには Message 集約の射影（projection）が必要（未実装）。
    // 【補足】そのため現在は常に 0 を返す。実際に数えたい場合は countUserMessages() を使う。
    return 0;
  }
  getFileSize(): number | undefined { return this.fileSize; }

  // Queries
  // 問い合わせ
  // 【補足】`m.isResumable?.()` はオプショナル呼び出し。メソッドが存在しない場合は呼ばずに undefined を返す
  // （Message を部分的に実装したテスト用オブジェクトなどでも落ちないようにするため）。
  hasResumableMessages(): boolean {
    return this.messages.some((m) => m.isResumable?.());
  }

  getFirstUserMessage(): string {
    for (const message of this.messages) {
      const text = message.getRealUserPromptText?.();
      if (text) return text;
      const fallback = message.getPromptFallbackText?.();
      if (fallback) return fallback;
    }
    return 'Empty conversation';
  }

  countUserMessages(): number {
    return this.messages.filter((m) => m.getRole?.() === 'user').length;
  }

  // 【補足】履歴に表示されるメッセージ数。assistant は全件、user は非表示（ツール結果など）を除いたもの、
  // system / attachment は数えない。
  countDisplayMessages(): number {
    return this.messages.filter((m) => {
      const role = m.getRole?.();
      if (role === 'assistant') return true;
      if (role !== 'user') return false;
      return !m.isHiddenUserMessage?.();
    }).length;
  }

  getWorkspaceDirectories(): readonly string[] {
    return this.directories ?? [];
  }

  // In-memory state mutation
  // メモリ上の状態変更
  // 【補足】メッセージを 1 件追加し、ターン構造も差分更新する。振り分けは次の 3 通り:
  //   1. promptId あり → 同じ promptId のターンへ追加（無ければ新しいターンを作成）
  //   2. promptId なし & 既存ターンあり → 直近のターンへ追加
  //   3. promptId なし & ターンが 1 つも無い → そのメッセージの uuid を promptId とする仮のターンを作成
  // その後、user メッセージならターンのプロンプト文を更新し、compact_boundary（会話圧縮の境界）の
  // system メッセージならターンに境界フラグを立てる。
  addMessage(message: Message): void {
    this.messages = [...this.messages, message];

    const promptId = message.getPromptId();
    let turn: TurnImpl | undefined;

    if (promptId) {
      turn = this.turnByPromptId.get(promptId);
      if (!turn) {
        turn = new TurnImpl();
        turn.promptId = promptId;
        turn.sessionId = this.sessionId;
        turn.requestSetId = message.getRequestSetId();
        turn.agentId = message.getAgentId();
        this.turnByPromptId.set(promptId, turn);
        this.turns = [...this.turns, turn];
      }
    } else if (this.turns.length > 0) {
      // Orphan messages attach to the most recent turn.
      // 所属ターンが分からないメッセージ（孤児）は、直近のターンにぶら下げる。
      turn = this.turns[this.turns.length - 1] as TurnImpl;
    } else {
      // No preceding turn exists: create a synthetic single-message turn.
      // 先行するターンが無い: このメッセージだけを含む合成ターンを作る。
      turn = new TurnImpl();
      turn.promptId = message.getUuid();
      turn.sessionId = this.sessionId;
      turn.requestSetId = message.getRequestSetId();
      turn.agentId = message.getAgentId();
      this.turnByPromptId.set(turn.promptId, turn);
      this.turns = [turn];
    }

    turn.messages = [...turn.messages, message];

    if (message.getRole() === 'user') {
      const text = message.getRealUserPromptText?.() ?? message.getPromptFallbackText?.();
      if (text) {
        turn.promptText = text;
      }
      if (!turn.requestSetId) {
        turn.requestSetId = message.getRequestSetId();
      }
    }

    const payload = message.getPayload();
    if (
      message.getRole() === 'system' &&
      payload?.['subtype'] === 'compact_boundary'
    ) {
      turn.compactBoundary = true;
    }
  }

}
