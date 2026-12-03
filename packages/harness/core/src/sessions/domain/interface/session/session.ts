/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session — the aggregate root.
 *
 * A Session is a PURE IN-MEMORY aggregate: every method below operates on the
 * in-memory projection only and performs no I/O. All disk persistence
 * (transcript appends, metadata entries, rewind active-leaf records, fork
 * transcripts) is orchestrated by {@link SessionManager}, which pairs each
 * memory mutation with the corresponding transcript write — e.g.
 * `manager.append(session, message)` is `session.addMessage(message)` plus
 * the transcript append.
 *
 * A session instance is distinguished along several data axes (all verified
 * against the current sources): identity (sessionId), remote mirror (remoteId),
 * origin (entrypoint/version/userType), location
 * (projectDir/sessionPath/cwd/gitBranch/worktree), time, catalog metadata,
 * and fork lineage. Daemon-managed lifecycle state (generation, launch
 * request, idle flags) is deliberately NOT part of the entity — it is host
 * state about a session, not of the session.
 *
 * Physical reality this model mirrors: there is no session registry. The
 * JSONL transcript file IS the authoritative store (file name = sessionId),
 * everything on this entity is derived from its entries, and all
 * modifications are appended entries — never in-place rewrites.
 *
 * 日本語
 * Session（セッション）— 集約ルート（aggregate root。DDD の用語で、関連オブジェクトの入口となるエンティティ）。
 *
 * Session は「純粋なインメモリ集約」であり、以下のメソッドはすべてメモリ上の射影（projection）
 * だけを操作し、I/O は一切行わない。ディスクへの永続化（トランスクリプトへの追記、メタデータエントリー、
 * 巻き戻し時の active-leaf レコード、フォーク先のトランスクリプト）はすべて SessionManager が
 * 取り仕切り、メモリの変更と対応するトランスクリプト書き込みをペアで行う。
 * 例: `manager.append(session, message)` は `session.addMessage(message)` + トランスクリプト追記。
 *
 * セッションインスタンスはいくつかのデータ軸で区別される（いずれも現行ソースで確認済み）:
 * 識別子（sessionId）、リモートのミラー（remoteId）、起点（entrypoint/version/userType）、
 * 場所（projectDir/sessionPath/cwd/gitBranch/worktree）、時刻、カタログ用メタデータ、フォークの系譜。
 * デーモンが管理するライフサイクル状態（generation、起動要求、アイドルフラグ）は意図的にエンティティに含めない。
 * それは「セッションについての」ホスト側の状態であって、「セッション自身の」状態ではないため。
 *
 * このモデルが写し取っている物理的な実態: セッションの登録簿（レジストリ）は存在しない。
 * JSONL トランスクリプトファイルこそが正となるストア（ファイル名 = sessionId）であり、
 * このエンティティ上のすべての値はそのエントリー群から導出され、変更はすべて「エントリーの追記」で行う。
 * 既存行をその場で書き換えることはしない。
 *
 * 【補足】このファイルの役割: セッション集約の読み取り/最小限の更新用インターフェース。
 * - 生成: factory/session-factory.ts（SessionStamp から組み立て）。
 * - 永続化を伴う操作: domain/interface/manager/session-manager.ts の SessionManager。
 * - 追記専用（append-only）設計なので、タイトル変更なども「新しいメタデータ行を足す」ことで表現し、
 *   読み込み時に最後の値を採用する（後勝ち）。
 */

import type { Message } from '../message/message.js';
import type { Turn } from '../turn/turn.js';

/** One persisted conversation, held as an in-memory projection. （永続化された 1 つの会話を、メモリ上の射影として保持したもの） */
export interface Session {
  // ── Identity ──
  // ── 識別子（セッションを一意に特定する値） ──

  getSessionId(): string;
  /** Server-issued mirror key (`qs_`-prefixed); present only for remote-hosted sessions. （サーバーが発行するミラー用キー（`qs_` 接頭辞）。リモートでホストされるセッションのみ） */
  getRemoteId(): string | undefined;

  // ── Origin ──
  // ── 起点（どこから・何で作られたか） ──

  /** Where the session was started from. （セッションの開始元） */
  getEntrypoint(): string | undefined;
  /** CLI/SDK version that wrote the session. （セッションを書き込んだ CLI/SDK のバージョン） */
  getVersion(): string | undefined;
  /** User type stamp, e.g. 'external' for interactive sessions. （ユーザー種別。例: 対話セッションなら 'external'） */
  getUserType(): string | undefined;

  // ── Location & project context ──
  // ── 場所とプロジェクトの文脈 ──

  /** Project directory owning the transcript bucket. （トランスクリプト格納先（bucket）を所有するプロジェクトディレクトリ） */
  getProjectDir(): string;
  /** Absolute path of the transcript JSONL file. （トランスクリプト JSONL ファイルの絶対パス） */
  getSessionPath(): string;
  /** Effective working directory (folds worktree state + relocation entries). （実効的な作業ディレクトリ。worktree 状態と移動（relocation）エントリーを畳み込んだ結果） */
  getCwd(): string;
  /** Most recently recorded git branch in the active chain. （アクティブなチェーン上で最後に記録された git ブランチ） */
  getGitBranch(): string | undefined;
  /** Worktree binding; null means explicitly exited. （git worktree との紐付け。null は明示的に worktree を抜けたことを表す。undefined は記録なし） */
  getWorktree(): string | null | undefined;
  /** Workspace directories authorized for the session. （このセッションでアクセスを許可されたワークスペースディレクトリ） */
  getDirectories(): readonly string[] | undefined;
  /** Project directory that owns the transcript bucket (for writer rebinding). （トランスクリプト格納先を所有するプロジェクトディレクトリ。ライターの再バインドに使う） */
  getTranscriptProjectDir(): string | undefined;
  /** Absolute path of the transcript bucket (~/.qwen/projects/<sanitized>). （トランスクリプト格納先ディレクトリの絶対パス。~/.qwen/projects/<サニタイズ済みパス>） */
  getTranscriptBucketDir(): string | undefined;
  /** Worktree path this session came from (cross-worktree sessions only). （このセッションの出自である worktree のパス。worktree をまたぐセッションのみ） */
  getSourceWorktreePath(): string | undefined;
  /** Logical project path shown in session pickers, independent of storage. （セッション選択画面に表示する論理的なプロジェクトパス。保存場所とは無関係） */
  getDisplayProjectPath(): string | undefined;

  // ── Time ──
  // ── 時刻 ──

  /** ISO timestamp of the session's first entry. （最初のエントリーの ISO 時刻） */
  getStartedAt(): string;
  /** ISO timestamp of the session's last update. （最終更新の ISO 時刻） */
  getUpdatedAt(): string;

  // ── Catalog metadata ──
  // ── カタログ（一覧表示）用メタデータ: タグ、要約、最後のプロンプト、ユーザー指定タイトル、AI 生成タイトル ──
  getTag(): string | undefined;
  getSummary(): string | undefined;
  getLastPrompt(): string | undefined;
  getCustomTitle(): string | undefined;
  getAiTitle(): string | undefined;

  // ── Presentation & addressing ──
  // ── 表示と指し示し（番号指定など） ──

  /** 1-based position in the owning project's catalog; 0 when unranked. （所属プロジェクトの一覧での 1 始まりの順位。順位なしは 0） */
  getIndex(): number;
  setIndex(value: number): void;
  /** Whether this session is the caller's current session. （呼び出し側が今使っているセッションか） */
  isCurrentSession(): boolean;
  /** One-line summary: `Session N: <first user message> (…)`; for logs/UI. （ログ/UI 用の 1 行要約: `Session N: <最初のユーザーメッセージ> (…)`） */
  getDisplayInfo(): string;
  /** Human-readable title: custom > ai > last-prompt > summary > first user message. （人が読むタイトル。優先順位: ユーザー指定 > AI 生成 > 最後のプロンプト > 要約 > 最初のユーザーメッセージ） */
  getDisplayName(): string;
  /** Flattened searchable text of the whole conversation, when projected. （会話全体を平坦化した検索用テキスト。射影時に作られた場合のみ） */
  getFullContent(): string | undefined;
  /**
   * Searchable text excerpts projected when the catalog is built with
   * `includeFullContent`. These are display/Search-layer artifacts, not the
   * full runtime message chain.
   *
   * 日本語
   * カタログを `includeFullContent` 付きで構築したときに射影される検索用テキストの抜粋。
   * これは表示/検索レイヤー用の成果物であり、実行時に使う完全なメッセージチェーンではない。
   */
  getSearchableMessages(): readonly Message[];
  getSearchableContent(): string | undefined;

  // ── Content access ──
  // ── 内容へのアクセス ──

  /**
   * Returns the full projected message chain of the active transcript path.
   *
   * Elements are domain {@link Message} aggregates: structural facts plus
   * the underlying protocol payload (per message via `getPayload()`).
   * Callers that need the turn-grouped DAG view should iterate turns and
   * their messages instead.
   *
   * 日本語
   * アクティブなトランスクリプト経路（ルート〜active leaf）上のメッセージチェーン全体を返す。
   *
   * 要素はドメインの Message 集約で、構造上の事実とプロトコルペイロード（各メッセージの
   * `getPayload()`）を持つ。ターン単位にまとめた DAG ビューが欲しい呼び出し側は、
   * 代わりに getTurns() でターンとその中のメッセージを順に辿ること。
   * 【補足】DAG には巻き戻しで捨てられた枝も残るが、ここで返るのは「今有効な 1 本の経路」だけ。
   */
  getMessages(): readonly Message[];

  /** Returns all turns in this session, in chain order. （このセッションの全ターンをチェーン順で返す） */
  getTurns(): readonly Turn[];

  // ── Statistics ──
  // ── 統計（メッセージ数やファイルサイズ） ──

  getMessageCount(): number;
  getUserMessageCount(): number;
  /** Transcript file size in bytes. （トランスクリプトファイルのサイズ（バイト）） */
  getFileSize(): number | undefined;

  // ── Queries ──
  // ── 問い合わせ ──

  /** Whether this session contains any resumable messages. （再開対象となるメッセージを 1 つでも含むか） */
  hasResumableMessages(): boolean;

  /** Returns the first real user prompt, or a fallback display text. （最初の本物のユーザープロンプト、無ければ代替表示テキストを返す） */
  getFirstUserMessage(): string;

  /** Counts user messages that are visible in default history. （既定の履歴に表示される user メッセージ数を数える） */
  countUserMessages(): number;

  /** Counts messages that are displayable in default history. （既定の履歴に表示可能なメッセージ数を数える） */
  countDisplayMessages(): number;

  /** Returns the workspace directories resolved for this session. （このセッション用に解決されたワークスペースディレクトリを返す） */
  getWorkspaceDirectories(): readonly string[];

  // ── In-memory state mutation ──
  // Memory-only; the paired transcript write lives on SessionManager.
  // ── メモリ上の状態変更 ──
  // メモリだけを変更する。対になるトランスクリプト書き込みは SessionManager 側にある。

  /**
   * Adds a message to the in-memory main chain. The caller is responsible
   * for building the {@link Message} (e.g. via `buildMessage`); duplicates by
   * uuid are ignored.
   *
   * 日本語
   * メモリ上のメインチェーンにメッセージを追加する。Message の組み立ては呼び出し側の責任
   * （例: `buildMessage` を使う）。同じ uuid の重複追加は無視される。
   */
  addMessage(message: Message): void;

  // Note: catalog metadata mutations (customTitle, aiTitle, lastPrompt, tag,
  // summary, workspaceDirectories, activeLeaf) are intentionally NOT exposed
  // as direct setters on the aggregate. They are written to the transcript
  // via SessionTranscriptWriter and projected back onto Session by the reader.
  //
  // 日本語
  // 注意: カタログ用メタデータ（customTitle, aiTitle, lastPrompt, tag, summary,
  // workspaceDirectories, activeLeaf）の変更は、意図的に集約の setter として公開していない。
  // これらは SessionTranscriptWriter でトランスクリプトに書き込まれ、読み込み側（reader）が
  // Session へ射影し直す。
  // 【補足】setter を置くと「メモリだけ変わってディスクに残らない」不整合が起き得るため、
  // 書き込み経路をライター経由の 1 本に絞っている。
}
