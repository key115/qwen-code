/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: トランスクリプト JSONL に書かれる「メッセージ以外」の行（メタデータエントリー）の型定義。
// どれも type フィールドで種類を区別する。追記専用ファイルなので、同じ種類が複数行あれば後の行が有効（後勝ち）。
// 主な書き手: domain/impl/writer/session-transcript-writer-impl.ts。読み手: infra/reader 配下。

// 【補足】コンパクション要約。leafUuid は「どのチェーン末尾に対する要約か」を指す。
export interface SummaryEntry {
  readonly type: 'summary';
  readonly leafUuid: string;
  readonly summary: string;
}

export interface CustomTitleEntry {
  readonly type: 'custom-title';
  readonly sessionId: string;
  readonly customTitle: string;
}

export interface AiTitleEntry {
  readonly type: 'ai-title';
  readonly sessionId: string;
  readonly aiTitle: string;
}

export interface LastPromptEntry {
  readonly type: 'last-prompt';
  readonly sessionId: string;
  readonly lastPrompt: string;
}

export interface TagEntry {
  readonly type: 'tag';
  readonly sessionId: string;
  readonly tag: string;
}

export interface WorkspaceDirectoriesEntry {
  readonly type: 'workspace-directories';
  readonly sessionId: string;
  readonly directories: readonly string[];
}

// 【補足】会話 DAG の「今の末尾」を指すカーソル。巻き戻しや再開時にどの枝をたどるかを決める。
// - explicit: 巻き戻し等で明示的に設定されたら true、メッセージ追記に伴う自動記録なら false。
// - rewound: 巻き戻しによる移動か。
// - compactBoundaryUuid: コンパクション境界の uuid（自動記録時のみ。コーデックの形チェック参照）。
// - timestamp: エポックミリ秒（数値）。メッセージの ISO 文字列とは形式が違う点に注意。
export interface ActiveLeafEntry {
  readonly type: 'active-leaf';
  readonly sessionId: string;
  readonly leafUuid: string | null;
  readonly explicit: boolean;
  readonly rewound?: boolean;
  readonly compactBoundaryUuid?: string;
  readonly timestamp: number;
}

// ============================================================================
// Legacy-aligned metadata entry types
// ============================================================================
// 旧実装に合わせたメタデータエントリー型
// 【補足】このパッケージのライターは書かないが、旧実装が書いた行を読み込めるよう型と形チェックを用意している。

/** Session operating mode. （セッションの動作モード: 通常（normal）またはコーディネーター（coordinator）） */
export type SessionMode = 'coordinator' | 'normal';

export interface ModeEntry {
  readonly type: 'mode';
  readonly sessionId: string;
  readonly mode: SessionMode;
}

/**
 * Runtime configuration snapshot persisted in the transcript.
 *
 * `generation` is intentionally typed as an opaque record to avoid coupling
 * with the runtime `LlmGenerationConfig` interface.
 *
 * 日本語
 * トランスクリプトに永続化された実行時設定のスナップショット（使用モデル、推論の強さ、コンテキストウィンドウ等）。
 *
 * `generation` は、実行時の `LlmGenerationConfig` インターフェースと結合しないよう、意図的に不透明なレコード型にしている。
 */
export interface RuntimeConfigEntry {
  readonly type: 'runtime-config';
  readonly sessionId: string;
  readonly model?: string;
  readonly reasoningEffort?: string | null;
  readonly contextWindow?: number | null;
  readonly generation?: Record<string, unknown> | null;
  readonly timestamp: number;
}

/**
 * Declares that specific message blocks have been replaced with stub content
 * (e.g. for display or compaction purposes).
 *
 * 日本語
 * 特定のメッセージブロックがスタブ（代替の短い内容）に置き換えられたことを宣言する
 * （例: 表示用やコンパクションのため）。
 * 【補足】元のメッセージ行は書き換えず、「この uuid の何番目のブロックは置換済み」という行を追記することで表現する。
 */
export interface ContentReplacementEntry {
  readonly type: 'content-replacement';
  readonly sessionId: string;
  readonly agentId?: string;
  readonly replacements: ReadonlyArray<{
    readonly messageUuid: string;
    readonly blockIndex: number;
    readonly originalType: string;
    readonly stubContent: string;
  }>;
}

/**
 * File history snapshot persisted in the transcript.
 *
 * `snapshot` is intentionally typed as an opaque record to avoid coupling with
 * the runtime `FileHistorySnapshot` interface.
 *
 * 日本語
 * トランスクリプトに永続化されたファイル履歴のスナップショット。
 *
 * `snapshot` は、実行時の `FileHistorySnapshot` インターフェースと結合しないよう、意図的に不透明なレコード型にしている。
 * 【補足】【推測】ファイル編集の巻き戻し（チェックポイント）用に、メッセージ（messageId）時点のファイル状態を記録するもの。
 */
export interface FileHistorySnapshotEntry {
  readonly type: 'file-history-snapshot';
  readonly messageId: string;
  readonly snapshot: Record<string, unknown>;
  readonly isSnapshotUpdate: boolean;
}

/** Prompt token count recorded for the session. （セッションについて記録されたプロンプトのトークン数） */
export interface TokenStatsEntry {
  readonly type: 'token-stats';
  readonly sessionId: string;
  readonly promptTokenCount: number;
  readonly timestamp: number;
}

// ============================================================================
// Relocation entries
// ============================================================================
// 移動（relocation）に関するエントリー

/** Records that the active session moved to a different project directory. （アクティブなセッションが別のプロジェクトディレクトリへ移動したことを記録する） */
export interface RelocatedEntry {
  readonly type: 'relocated';
  readonly sessionId: string;
  readonly relocatedCwd: string;
}

/**
 * Worktree lifecycle state persisted with the main transcript.
 *
 * The common fields intentionally match the native worktree transcript shape.
 * `lifecycle` and `hookBased` retain the owner/attached safety semantics.
 *
 * 日本語
 * メインのトランスクリプトと一緒に永続化される、git worktree のライフサイクル状態。
 *
 * 共通フィールドは、ネイティブの worktree トランスクリプトの形と意図的に一致させている。
 * `lifecycle` と `hookBased` は owner（自分で作った worktree）/ attached（既存の worktree に入った）
 * の安全上の意味（例: 終了時に worktree を削除してよいか）を保持する。
 */
export interface TranscriptWorktreeSession {
  readonly originalCwd: string;
  /** Native-compatible pre-enter cwd; older producers may omit it. （ネイティブ互換の「worktree に入る前の cwd」。古い書き手は省略することがある） */
  readonly preEnterOriginalCwd?: string;
  readonly worktreePath: string;
  readonly worktreeName: string;
  readonly worktreeBranch?: string;
  readonly originalBranch?: string;
  readonly originalHeadCommit?: string;
  readonly sessionId: string;
  readonly lifecycle?: 'owner' | 'attached';
  readonly hookBased?: boolean;
  /** Native-compatible marker for EnterWorktree({ path }). （EnterWorktree({ path }) で既存 worktree に入ったことを示すネイティブ互換のマーカー） */
  readonly enteredExisting?: boolean;
}

// 【補足】worktree 状態の記録行。worktreeSession が null なら「worktree から明示的に抜けた」ことを表す
// （Session.getWorktree() が null を返すケースに対応）。
export interface WorktreeStateEntry {
  readonly type: 'worktree-state';
  readonly sessionId: string;
  readonly worktreeSession: TranscriptWorktreeSession | null;
}

