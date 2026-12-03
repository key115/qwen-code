/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Transcript JSONL entry types.
 *
 * This file extends runtime `Message` values with chain metadata and required
 * session fields, then combines them with non-message metadata entries that are
 * stored in the same transcript file.
 *
 * 日本語
 * トランスクリプト JSONL のエントリー型。
 *
 * このファイルは実行時の `Message` 値に、チェーン（親子関係）のメタデータと必須のセッション項目を加えて拡張し、
 * さらに同じトランスクリプトファイルに保存される「メッセージ以外のメタデータエントリー」と組み合わせる。
 *
 * 【補足】このファイルの役割: セッションの会話記録は JSONL（1 行 1 JSON）ファイルに追記保存される。
 * 各行がここで定義する Entry 型のどれか 1 つになる。type フィールドの値で種類を判別する。
 * 書き込みは core/src/services/transcript/session-writer.ts 周辺、読み込み（再開・Resume 時）は
 * transcript 系のローダーが担う【推測】。メッセージは parentUuid で親を指すツリー（連結リスト）構造になっており、
 * 巻き戻しや分岐（sidechain＝サブエージェントなど）を表現できる。
 */

import type { FileHistorySnapshot } from '../../file-history/file-history.js';
import type { Message } from './message.js';
import type { LlmGenerationConfig } from '../../config/generation-config.js';

// ============================================================================
// TranscriptMessage — Message + chain metadata + session context
// ============================================================================
// TranscriptMessage — Message ＋ チェーンのメタデータ ＋ セッション情報

/**
 * A `Message` persisted in the JSONL transcript, enriched with:
 *
 * - `parentUuid` / `logicalParentUuid` / `isSidechain`
 *   These describe transcript relationships and are stripped when transcript
 *   entries are converted back to runtime messages.
 *
 * - required session stamps such as `cwd`, `sessionId`, `userType`, `version`
 *   These are required in the transcript so each persisted entry is
 *   self-describing.
 *
 * 日本語
 * JSONL トランスクリプトに永続化される `Message`。次の情報が追加されている:
 *
 * - `parentUuid` / `logicalParentUuid` / `isSidechain`
 *   トランスクリプト内の関係（親メッセージ、論理上の親、本筋から外れた分岐か）を表す。
 *   トランスクリプトのエントリーを実行時メッセージに戻すときには取り除かれる。
 *
 * - `cwd`, `sessionId`, `userType`, `version` などの必須のセッション刻印
 *   各エントリーが単独で意味が分かる（自己記述的な）ように、トランスクリプトでは必須にしている。
 *
 * 【補足】`Message & {...}` は交差型（intersection type）で、Message の全プロパティに右側のプロパティを足した型。
 * Java でいえば「Message を継承してフィールドを追加したクラス」に近い。
 * forkedFrom は、別セッションのどのメッセージから分岐（fork）したかを記録する。
 */
export type TranscriptMessage = Message & {
  parentUuid: string | null;
  logicalParentUuid?: string | null;
  isSidechain: boolean;
  cwd: string;
  sessionId: string;
  userType: string;
  version: string;
  timestamp: string;
  gitBranch?: string;
  agentId?: string;
  teamName?: string;
  agentName?: string;
  agentColor?: string;
  promptId?: string;
  forkedFrom?: {
    sessionId: string;
    messageUuid: string;
  };
};

// ============================================================================
// Metadata entry types — non-message JSONL entries
// ============================================================================
// メタデータエントリー型 — メッセージ以外の JSONL エントリー
// 【補足】以下はいずれも type フィールドの文字列リテラルで区別される。主なもの:
// - summary: 会話要約（leafUuid は要約対象の末端メッセージ）
// - custom-title / ai-title: ユーザー指定 / AI 生成のセッションタイトル
// - last-prompt: 最後のユーザー入力（セッション一覧の表示用【推測】）
// - tag / mode: セッションのタグ、モード（coordinator=調整役 / normal）
// - workspace-directories: 作業対象ディレクトリの一覧
// - runtime-config: モデル名・推論レベル・コンテキスト長などの実行時設定
// - content-replacement: 大きな内容を短いスタブに置き換えた記録（どのメッセージの何番目のブロックか）
// - file-history-snapshot: ファイル編集履歴のスナップショット（巻き戻し用）
// - token-stats: プロンプトのトークン数統計
// - active-leaf: 現在アクティブな会話の末端（巻き戻し・圧縮境界の記録を含む）

export type SummaryMessage = {
  type: 'summary';
  leafUuid: string;
  summary: string;
};

export type CustomTitleEntry = {
  type: 'custom-title';
  sessionId: string;
  customTitle: string;
};

export type AiTitleEntry = {
  type: 'ai-title';
  sessionId: string;
  aiTitle: string;
};

export type LastPromptEntry = {
  type: 'last-prompt';
  sessionId: string;
  lastPrompt: string;
};

export type TagEntry = {
  type: 'tag';
  sessionId: string;
  tag: string;
};

export type SessionMode = 'coordinator' | 'normal';

export type ModeEntry = {
  type: 'mode';
  sessionId: string;
  mode: SessionMode;
};

export type WorkspaceDirectoriesEntry = {
  type: 'workspace-directories';
  sessionId: string;
  directories: string[];
};

export type RuntimeConfigEntry = {
  type: 'runtime-config';
  sessionId: string;
  model?: string;
  reasoningEffort?: string | null;
  contextWindow?: number | null;
  /** Effective unified generation config for the current session/model. （現在のセッション/モデルで実際に有効な、統一形式の生成設定） */
  generation?: LlmGenerationConfig | null;
  timestamp: number;
};

export type ContentReplacementEntry = {
  type: 'content-replacement';
  sessionId: string;
  agentId?: string;
  replacements: Array<{
    messageUuid: string;
    blockIndex: number;
    originalType: string;
    stubContent: string;
  }>;
};

export type FileHistorySnapshotEntry = {
  type: 'file-history-snapshot';
  messageId: string;
  snapshot: FileHistorySnapshot;
  isSnapshotUpdate: boolean;
};

export type TokenStatsEntry = {
  type: 'token-stats';
  sessionId: string;
  promptTokenCount: number;
  timestamp: number;
};

export type ActiveLeafEntry = {
  type: 'active-leaf';
  sessionId: string;
  leafUuid: string | null;
  explicit: boolean;
  rewound?: boolean;
  compactBoundaryUuid?: string;
  timestamp: number;
};

/** Records that the active session moved to a different project directory. （アクティブなセッションが別のプロジェクトディレクトリへ移動したことを記録する） */
export type RelocatedEntry = {
  type: 'relocated';
  sessionId: string;
  relocatedCwd: string;
};

/**
 * Worktree lifecycle state persisted with the main transcript.
 *
 * The common fields intentionally match the native worktree transcript shape.
 * `lifecycle` and `hookBased` retain the owner/attached safety semantics.
 *
 * 日本語
 * メインのトランスクリプトと一緒に永続化される、Worktree（git worktree）のライフサイクル状態。
 *
 * 共通フィールドは、ネイティブ（本家）の worktree トランスクリプト形式と意図的に一致させている。
 * `lifecycle` と `hookBased` は、owner（作成した側）/ attached（既存のものに接続した側）という安全上の意味付けを保持する。
 *
 * 【補足】lifecycle が 'owner' ならこのセッションが worktree を作った所有者で、終了時に削除してよい。
 * 'attached' なら既存の worktree を借りているだけなので削除してはならない【推測】。
 */
export interface TranscriptWorktreeSession {
  originalCwd: string;
  /** Native-compatible pre-enter cwd; older producers may omit it. （ネイティブ互換の「worktree に入る前の cwd」。古い書き込み側は省略することがある） */
  preEnterOriginalCwd?: string;
  worktreePath: string;
  /** 历史 JSONL 可能缺失；新写入必须提供。 （過去の JSONL では欠けていることがある。新しく書き込む際は必須） */
  worktreeCwd?: string;
  worktreeName: string;
  worktreeBranch?: string;
  originalBranch?: string;
  originalHeadCommit?: string;
  sessionId: string;
  lifecycle?: 'owner' | 'attached';
  hookBased?: boolean;
  /** Native-compatible marker for EnterWorktree({ path }). （EnterWorktree({ path }) で既存の worktree に入ったことを示す、ネイティブ互換のマーカー） */
  enteredExisting?: boolean;
  /** 切换到当前 Worktree 后尚待释放 owner 的旧 checkout；只在交接期间存在。 （現在の Worktree に切り替えた後、まだ owner を解放していない古い checkout。引き継ぎの間だけ存在する） */
  pendingOwnerReleasePath?: string;
  /** 退出已开始但尚未结算；恢复只释放 owner 并返回原项目，不自动删除 checkout。 （退出処理は始まったがまだ完了していない。復旧時は owner を解放して元のプロジェクトに戻るだけで、checkout は自動削除しない） */
  // 【補足】`pendingExit?: true` は「true か未設定か」の 2 状態だけを許す型（false は書かない）。
  pendingExit?: true;
}

export type WorktreeStateEntry = {
  type: 'worktree-state';
  sessionId: string;
  worktreeSession: TranscriptWorktreeSession | null;
  /** 缺失 Worktree 回退时保留快照来源边界，后续普通 Resume 也不能接受旧的无 cwd 快照。 （Worktree が失われてフォールバックした際に、スナップショットの出所の境界を残す。以後の通常の Resume でも、cwd を持たない古いスナップショットを受け入れてはならない） */
  discardLegacyFileHistorySnapshots?: true;
};

// ============================================================================
// Entry union — all JSONL entry types
// ============================================================================
// Entry ユニオン — すべての JSONL エントリー型

/**
 * Discriminated union of all JSONL entry types.
 *
 * `TranscriptMessage` discriminates on `type` = MessageType
 * ('user' | 'assistant' | 'system' | 'progress' | 'tool_use_summary' | 'tombstone').
 *
 * Metadata entries discriminate on their own `type` string literals
 * ('summary' | 'custom-title' | 'ai-title' | 'last-prompt' | 'tag' | 'mode' | 'content-replacement').
 *
 * These are disjoint sets, so the union is properly discriminated.
 *
 * This starts with the entry types currently needed by transcript read/write
 * paths; additional variants can be added without changing the union shape.
 *
 * 日本語
 * すべての JSONL エントリー型の判別可能ユニオン（discriminated union）。
 *
 * `TranscriptMessage` は `type` = MessageType
 * （'user' | 'assistant' | 'system' | 'progress' | 'tool_use_summary' | 'tombstone'）で判別する。
 *
 * メタデータエントリーはそれぞれ独自の `type` 文字列リテラル
 * （'summary' | 'custom-title' | 'ai-title' | 'last-prompt' | 'tag' | 'mode' | 'content-replacement'）で判別する。
 *
 * 両者は互いに重ならない集合なので、ユニオンは正しく判別できる。
 *
 * 現時点でトランスクリプトの読み書き経路が必要とするエントリー型から始めており、
 * ユニオンの形を変えずに種類を追加できる。
 *
 * 【補足】判別可能ユニオン: 共通フィールド（ここでは type）の値で型を絞り込める仕組み。
 * `if (entry.type === 'summary')` と書くと、その中では entry が SummaryMessage 型として扱われる。
 * Java の sealed interface ＋ instanceof パターンマッチに近い。
 * 【注意: 実装との差異】上記のメッセージ type 一覧は現在の MessageType（message.ts）と完全には一致せず
 * （'attachment' などが無い）、メタデータの一覧も一部（workspace-directories など）が省かれている。
 */
export type Entry =
  | TranscriptMessage
  | SummaryMessage
  | CustomTitleEntry
  | AiTitleEntry
  | LastPromptEntry
  | TagEntry
  | ModeEntry
  | WorkspaceDirectoriesEntry
  | RuntimeConfigEntry
  | ContentReplacementEntry
  | FileHistorySnapshotEntry
  | TokenStatsEntry
  | ActiveLeafEntry
  | RelocatedEntry
  | WorktreeStateEntry;

// ============================================================================
// Type guards
// ============================================================================
// 型ガード

/**
 * Type guard for transcript entries that participate in persisted message
 * chains. Includes every attachment accepted by the transcript writer,
 * because later entries may use the attachment as their parent.
 *
 * 日本語
 * 永続化されたメッセージチェーン（parentUuid でつながる列）に参加するエントリーかを判定する型ガード。
 * トランスクリプトの書き込み側が受け付ける attachment はすべて含める。後続のエントリーが
 * その attachment を親として参照することがあるため。
 *
 * 【補足】戻り値の型 `entry is TranscriptMessage` は「型述語（type predicate）」。true を返した分岐では
 * コンパイラが entry を TranscriptMessage 型として扱う。user / assistant / system / attachment 以外
 * （progress などやメタデータエントリー）は false。
 */
export function isTranscriptMessage(entry: Entry): entry is TranscriptMessage {
  if (entry.type === 'attachment') {
    return 'attachment' in entry;
  }
  return (
    entry.type === 'user' ||
    entry.type === 'assistant' ||
    entry.type === 'system'
  );
}
