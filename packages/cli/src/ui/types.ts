/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の対話 UI（ui/ 配下）全体で共有する型定義の集まり。
// 中心は「会話履歴（history）の 1 項目」を表す HistoryItem 型で、ユーザー発言・モデル応答・
// ツール呼び出しグループ・各種スラッシュコマンドの結果表示などを、`type` プロパティで区別する
// 判別可能ユニオン（discriminated union）として定義している。
// - 履歴の追加・更新: packages/cli/src/ui/hooks/useHistoryManager.ts、use-llm-stream.ts など
// - 描画: packages/cli/src/ui/components/HistoryItemDisplay.tsx が type ごとにコンポーネントを振り分ける
// - スラッシュコマンドの結果型（SlashCommandProcessorResult）や確認ダイアログの要求型も定義する
// ui/ 配下の 200 以上のファイル（テスト含む）から import される基盤的なファイル。
// 【補足】TypeScript の `enum X { A = 'a' }` は文字列列挙型で、実行時にもオブジェクトとして存在する
// （Java の enum に近いが、メソッドは持てない）。`type A = B & { … }` は交差型で、B のプロパティに
// 追加のプロパティを合成する（Java の継承に近い使い方）。
import type { RestoreToolResponseBinding } from './utils/restore-tool-response.js';
import type {
  CompactionThresholds,
  CompressionStatus,
  FindingsResultDisplay,
  MCPServerConfig,
  ThoughtSummary,
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolResultDisplay,
  AgentStatus,
  ArenaDiffSummary,
  GoalSnapshotV2,
  GoalStateCause,
} from '@qwen-code/qwen-code-core';
import type { PartListUnion } from '@google/genai';
import type { ReactNode } from 'react';

export type { ThoughtSummary };

// 【補足】認証の状態。起動時や /auth コマンドでの認証ダイアログの表示制御に使う。
export enum AuthState {
  // Attempting to authenticate or re-authenticate
  // 認証または再認証を試みている
  Unauthenticated = 'unauthenticated',
  // Auth dialog is open for user to select auth method
  // ユーザーが認証方法を選ぶための認証ダイアログが開いている
  Updating = 'updating',
  // Successfully authenticated
  // 認証に成功した
  Authenticated = 'authenticated',
}

// Only defining the state enum needed by the UI
//
// 日本語
// UI が必要とする状態の列挙型だけを定義する。
// 【補足】モデルとのやり取りの状態。Idle=待機中（入力可能）、Responding=応答をストリーミング受信中、
// WaitingForConfirmation=ツール実行の承認をユーザーに求めている。スピナーや入力欄の有効/無効の判定に使う。
export enum StreamingState {
  Idle = 'idle',
  Responding = 'responding',
  WaitingForConfirmation = 'waiting_for_confirmation',
}

// Copied from server/src/core/turn.ts for CLI usage
// CLI で使うため server/src/core/turn.ts からコピーしたもの
// 【補足】現在の対応ファイルは packages/core/src/core/turn.ts（server パッケージは旧名）【推測】。
export enum LlmEventType {
  Content = 'content',
  ToolCallRequest = 'tool_call_request',
  // Add other event types if the UI hook needs to handle them
  // UI のフックで扱う必要があれば、他のイベント種別を追加する
}

// 【補足】UI に表示するツール呼び出しの状態。Pending（待機）→ Confirming（承認待ち）→ Executing（実行中）→
// Success / Error / Canceled（終了）の順に遷移する。
export enum ToolCallStatus {
  Pending = 'Pending',
  Canceled = 'Canceled',
  Confirming = 'Confirming',
  Executing = 'Executing',
  Success = 'Success',
  Error = 'Error',
}

// 【補足】メッセージに埋め込む画像。data は Base64 文字列【推測】、mimeType は 'image/png' など。
export interface InlineImageData {
  data: string;
  mimeType: string;
}

// 【補足】ツール呼び出しのイベント（UI 向け）。args の型 Record<string, never> は「値の型を持たない空の
// オブジェクト」を意味し、ここでは引数の中身を扱わないことを示している【推測】。
export interface ToolCallEvent {
  type: 'tool_call';
  status: ToolCallStatus;
  callId: string;
  name: string;
  args: Record<string, never>;
  resultDisplay: ToolResultDisplay | undefined;
  confirmationDetails: ToolCallConfirmationDetails | undefined;
}

// 【補足】ツール呼び出し 1 件分の表示用データ。HistoryItemToolGroup.tools の要素で、
// packages/cli/src/ui/components/messages/ToolMessage.tsx などが描画する。
// callId は呼び出しの一意 ID、name はツール名、description は人向けの要約（例: 編集対象のファイル名）、
// resultDisplay は結果の表示内容、confirmationDetails は承認待ちのときに確認ダイアログへ渡す詳細。
export interface IndividualToolCallDisplay {
  callId: string;
  name: string;
  description: string;
  /**
   * Raw tool-call arguments, rendered inline under the header when
   * `ui.showToolCallArgs` is on. `description` is only ever a human summary
   * (`invocation.getDescription()`) — for most built-in tools it drops the
   * actual parameters (Edit shows just the filename), which is what the
   * setting exists to recover.
   *
   * Holds the same object reference as the scheduler's `request.args` — no
   * copy, so it costs nothing in memory. Undefined on the daemon path, which
   * never carries args across the boundary; the args row is then skipped.
   *
   * 日本語
   * ツール呼び出しの生の引数。`ui.showToolCallArgs` が有効なとき、見出しの下にそのまま表示される。
   * `description` はあくまで人向けの要約（`invocation.getDescription()`）で、多くの組み込みツールでは
   * 実際のパラメータが落ちている（Edit はファイル名しか表示しない）。それを取り戻すのがこの設定の目的。
   *
   * スケジューラーの `request.args` と同じオブジェクト参照を保持する（コピーしない）ので、メモリの
   * 追加コストはない。デーモン経由の経路では引数が境界を越えて運ばれないので undefined になり、
   * 引数の行は表示されない。
   */
  args?: Record<string, unknown>;
  resultDisplay: ToolResultDisplay | string | undefined;
  // 【補足】テキスト専用のモデル向けに、別の画像対応モデルで画像を文字起こしする「vision bridge」が
  // 動いたときの通知文（core の config.ts の vision bridge 設定を参照）。
  visionBridgeNotice?: string;
  /**
   * Full tool-result text for the Ctrl+O full-detail transcript (§4.9).
   * Derived (NOT persisted) — extracted via `getToolResponseDisplayText` from
   * the already-persisted `functionResponse` parts at live/resume/replay time.
   * Used only when `fullDetail && isCollapsibleTool(name)` to replace the
   * summary `resultDisplay` for read/search/list tools whose `returnDisplay`
   * is only a count. Undefined → fall back to the summary.
   *
   * 日本語
   * Ctrl+O の詳細表示（full-detail transcript、§4.9）用の、ツール結果の全文。
   * 派生データ（永続化しない）で、ライブ表示・再開・再生の時点で、すでに永続化された `functionResponse` の
   * パーツから `getToolResponseDisplayText` で取り出す。`fullDetail && isCollapsibleTool(name)` のときだけ、
   * `returnDisplay` が件数だけの読み取り・検索・一覧系ツールについて、要約の `resultDisplay` の代わりに使う。
   * undefined なら要約に戻る。
   */
  detailedDisplay?: string;
  /**
   * The findings display a later report_findings call replaced. Kept so a
   * rewind past the replacing call can restore this report's checklist;
   * dropped by history compaction together with resultDisplay.
   *
   * 日本語
   * 後の report_findings 呼び出しで置き換えられた、指摘事項（findings）の表示。置き換えた呼び出しより前まで
   * 巻き戻した（rewind）ときに、このレポートのチェックリストを復元できるよう保持する。履歴の圧縮時には
   * resultDisplay と一緒に破棄される。
   */
  supersededFindingsDisplay?: FindingsResultDisplay;
  /** Inline images carried by this tool's persisted response parts. （このツールの永続化された応答パーツに含まれるインライン画像。） */
  images?: InlineImageData[];
  /** Images hidden after the per-row rendering limit. （1 行あたりの描画上限を超えて非表示にした画像の数。） */
  omittedImageCount?: number;
  status: ToolCallStatus;
  confirmationDetails: ToolCallConfirmationDetails | undefined;
  // 【補足】結果を Markdown として描画するか、ptyId はシェル実行に割り当てた疑似端末（PTY）の ID、
  // executionStartTime は実行開始時刻（経過時間の表示用）。
  renderOutputAsMarkdown?: boolean;
  ptyId?: number;
  executionStartTime?: number;
  /** If this tool call operated on a managed-auto-memory file, indicates whether it was a read or write. （このツール呼び出しが管理対象の自動メモリファイルを操作した場合、読み取りか書き込みかを示す。） */
  isMemoryOp?: 'read' | 'write';
}

// 【補足】会話履歴の圧縮（コンテキストウィンドウ節約のため、古い履歴を要約などで縮める処理）の表示データ。
// トークン数は圧縮前（original）と圧縮後（new）。
export interface CompressionProps {
  isPending: boolean;
  originalTokenCount: number | null;
  newTokenCount: number | null;
  compressionStatus: CompressionStatus | null;
  /**
   * Which compression path produced this item. 'summarize' replaces the
   * pre-marker history with a synthetic summary prefix; 'fast' (rule-based,
   * no LLM summary) removes no user prompts from the API history, so its
   * marker must not be treated as a rewind boundary. Absent on items from
   * older sessions, which are treated as 'summarize'.
   *
   * 日本語
   * この項目をどの圧縮方式が生成したか。'summarize' はマーカーより前の履歴を合成した要約の前置きで
   * 置き換える。'fast'（規則ベースで LLM による要約なし）は API 履歴からユーザーのプロンプトを削除しないので、
   * そのマーカーを巻き戻しの境界として扱ってはならない。古いセッションの項目には無く、その場合は
   * 'summarize' として扱う。
   */
  compressionKind?: 'summarize' | 'fast';
  /**
   * Token-count provenance (#9309). The compression paths measure on
   * different scales, so estimated numbers are rendered with a '~' prefix
   * to keep consecutive banners from reading as lost context.
   *
   * 日本語
   * トークン数の出どころ（#9309）。圧縮の経路ごとに測り方の尺度が異なるので、推定値には '~' を付けて表示し、
   * 連続するバナーの数値の差がコンテキストの消失のように読めないようにする。
   */
  originalTokenCountIsEstimated?: boolean;
  newTokenCountIsEstimated?: boolean;
}

/**
 * Structured companion to the `/compress` sentences a command streams over ACP.
 *
 * The English sentence stays on the wire so text-only ACP hosts keep rendering
 * something, but a host that owns its own UI language renders the outcome from
 * this instead. Token counts travel as numbers (never preformatted) so the
 * consumer picks its own grouping and estimated marker.
 *
 * 日本語
 * コマンドが ACP 経由でストリーミングする `/compress` の文に添える構造化データ。
 *
 * テキストしか扱えない ACP ホストでも何か表示できるよう英語の文は通信上に残すが、独自の UI 言語を持つ
 * ホストは代わりにこれを使って結果を描画する。トークン数は（整形済みの文字列ではなく）数値のまま送るので、
 * 受け手が桁区切りや推定値の印を自分で選べる。
 * 【補足】ACP（Agent Client Protocol）は IDE などの外部クライアントと CLI のエージェントをつなぐプロトコル。
 * phase で判別するユニオン型: 'progress'（実行中）、'noop'（何もしなかった）、'done'（完了、トークン数付き）。
 */
export type ContextCompressionMeta =
  | {
      phase: 'progress';
    }
  | {
      /**
       * Terminal, like `done`: the fast path had nothing to strip. The session
       * merges it into the progress block so the pending row is replaced in
       * place, which is why it carries no counts.
       *
       * 日本語
       * `done` と同じく終端の状態で、高速経路で取り除くものが無かったことを表す。セッションはこれを進捗の
       * ブロックに統合し、保留中の行をその場で置き換える。そのためトークン数を持たない。
       */
      phase: 'noop';
    }
  | {
      phase: 'done';
      originalTokenCount: number;
      newTokenCount: number;
      originalTokenCountIsEstimated?: boolean;
      newTokenCountIsEstimated?: boolean;
      /** Server-authored advisory; free-form text, not a translation key. （サーバー側が書いた注意書き。翻訳キーではなく自由形式のテキスト。） */
      warning?: string;
    };

/**
 * A note about the invocation itself, emitted before the compression starts.
 *
 * It rides on its own `_meta` key rather than on `contextCompression`: the
 * reducer folds a turn's text frames into one block and spreads `_meta` key by
 * key, so a note sharing that key would be overwritten by the result frame that
 * follows. A host that reads this key renders the note as its own row beside
 * the compression it belongs to.
 *
 * 日本語
 * 圧縮の開始前に出す、呼び出しそのものについての注記。
 *
 * これは `contextCompression` ではなく専用の `_meta` キーに載せる。リデューサーは 1 ターンのテキストフレームを
 * 1 つのブロックにまとめ、`_meta` をキーごとに展開（スプレッド）して合成するので、同じキーを共有すると
 * 後に続く結果フレームで注記が上書きされてしまうため。このキーを読むホストは、注記を対応する圧縮の横に
 * 独立した行として描画する。
 */
export interface ContextCompressionNotice {
  phase: 'notice';
  /** Instruction budget the caller was clipped to. （呼び出し元の指示（instructions）が切り詰められた上限。） */
  instructionsLimit: number;
}

// 【補足】会話の要約ファイルを生成・保存する処理（/summary 系コマンド【推測】）の進捗表示データ。
export interface SummaryProps {
  isPending: boolean;
  stage: 'generating' | 'saving' | 'completed';
  filePath?: string; // Path to the saved summary file （保存した要約ファイルのパス）
}

// 【補足】すべての履歴項目に共通するプロパティ。各 HistoryItemXxx 型は `HistoryItemBase & { type: … }` の
// 交差型で、これに種類ごとのプロパティを足して定義する。
export interface HistoryItemBase {
  text?: string; // Text content for user/gemini/info/error messages（ユーザー、gemini、情報、エラーメッセージの本文。）
  /** Display-only flags that do not affect canonical history semantics. （正規の履歴の意味には影響しない、表示専用のフラグ。） */
  display?: {
    /**
     * If true, the item is kept in history for turn mapping but not
     * rendered in the restored transcript. Set by ui.history.collapseOnResume
     * when resuming a session.
     *
     * 日本語
     * true なら、この項目はターンの対応付けのため履歴に残すが、復元した会話記録には描画しない。
     * セッション再開時に ui.history.collapseOnResume 設定によって付けられる。
     */
    suppressOnRestore?: boolean;
    /**
     * Identifies special display-only items, like the summary row added
     * when history is collapsed.
     *
     * 日本語
     * 履歴を折りたたんだときに追加される要約の行のような、表示専用の特別な項目を識別する。
     */
    kind?: 'collapse-summary';
  };
}

// 【補足】以下が履歴項目の種類ごとの型。`type` の文字列リテラルで区別される。
// なお 'gemini' / 'gemini_content' などの名前は、このプロジェクトの元になった Gemini CLI の名残で、
// 実際には使用中のモデル（Qwen など）の応答を表す。
// 【補足】ユーザーの入力。recallText は入力履歴の呼び出し（↑キー）で復元する文字列【推測】、
// promptId はこのプロンプトの ID。
export type HistoryItemUser = HistoryItemBase & {
  type: 'user';
  text: string;
  recallText?: string;
  promptId?: string;
  /** Source-record link for conversation rewind, never for file restore. （会話の巻き戻し用の、元レコードへのリンク。ファイルの復元には決して使わない。） */
  rewindId?: string;
  /**
   * Whether this UI history item represents a user turn that reached the model.
   *
   * NOTE: This is set explicitly by slash command processing because visible
   * slash-command invocations may be handled locally without entering API
   * history. Regular user messages leave this undefined and are classified by
   * the legacy lexical fallback in isRealUserTurn. New user-item paths with
   * ambiguous model-history behavior must set this explicitly.
   *
   * 日本語
   * この UI 履歴項目が、モデルに届いたユーザーのターンを表すかどうか。
   *
   * 注意: これはスラッシュコマンドの処理で明示的に設定される。画面に表示されるスラッシュコマンドの呼び出しは、
   * API 履歴に入らずにローカルで処理されることがあるため。通常のユーザーメッセージでは undefined のままで、
   * isRealUserTurn にある従来の字句的な判定（フォールバック）で分類される。モデル履歴への送られ方があいまいな
   * 新しいユーザー項目の経路では、これを明示的に設定しなければならない。
   */
  sentToModel?: boolean;
};

// 【補足】モデルの応答（確定済み）。timestamp は応答時刻（ミリ秒）【推測】。
export type HistoryItemLlm = HistoryItemBase & {
  type: 'gemini';
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  timestamp?: number;
};

// 【補足】長い応答をストリーミング中に分割して確定したときの「続き」部分【推測】。
// 'gemini_thought' / 'gemini_thought_content' はモデルの思考（thinking）の表示で、同様の関係。
export type HistoryItemLlmContent = HistoryItemBase & {
  type: 'gemini_content';
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
};

export type HistoryItemLlmThought = HistoryItemBase & {
  type: 'gemini_thought';
  text: string;
  durationMs?: number;
  isStreaming?: boolean;
  thoughtGroupId?: number;
};

export type HistoryItemLlmThoughtContent = HistoryItemBase & {
  type: 'gemini_thought_content';
  text: string;
  isStreaming?: boolean;
  thoughtGroupId?: number;
};

export type HistoryItemInfo = HistoryItemBase & {
  type: 'info';
  text: string;
  presentation?: 'subscription-success';
  linkUrl?: string;
  linkText?: string;
};

export type HistoryItemError = HistoryItemBase & {
  type: 'error';
  text: string;
  hint?: string; // Optional inline hint (e.g., retry countdown) displayed in secondary color （任意の行内ヒント（例: 再試行までのカウントダウン）。副次的な色で表示する）
};

export type HistoryItemWarning = HistoryItemBase & {
  type: 'warning';
  text: string;
};

export type HistoryItemSuccess = HistoryItemBase & {
  type: 'success';
  text: string;
};

export type HistoryItemRetryCountdown = HistoryItemBase & {
  type: 'retry_countdown';
  text: string;
};

// Dim, tip-style disclosure shown when the vision bridge runs (success or
// cancellation). Failures use the prominent ERROR variant instead.
// vision bridge が動いたとき（成功またはキャンセル）に表示する、薄い色のヒント風のお知らせ。
// 失敗した場合は代わりに目立つ ERROR 型を使う。
export type HistoryItemVisionNotice = HistoryItemBase & {
  type: 'vision_notice';
  text: string;
};

// 【補足】/about コマンドの結果（バージョン・OS・モデル・認証方式などのシステム情報）。
// 値は packages/cli/src/ui/systemInfo.ts が集める。
export type HistoryItemAbout = HistoryItemBase & {
  type: 'about';
  systemInfo: {
    cliVersion: string;
    osPlatform: string;
    osArch: string;
    osRelease: string;
    nodeVersion: string;
    npmVersion: string;
    sandboxEnv: string;
    modelVersion: string;
    selectedAuthType: string;
    ideClient: string;
    sessionId: string;
    memoryUsage: string;
    baseUrl?: string;
    gitCommit?: string;
    lspStatus?: string;
  };
};

export type HistoryItemHelp = HistoryItemBase & {
  type: 'help';
  timestamp: Date;
};

export type HistoryItemStats = HistoryItemBase & {
  type: 'stats';
  duration: string;
};

/**
 * Structured payload rendered by `/diff`. Kept as plain data (not React nodes)
 * so the same model can feed both the Ink-based interactive display and the
 * plain-text non-interactive / ACP output.
 *
 * 日本語
 * `/diff` が描画する構造化データ。同じモデルを、Ink ベースの対話型表示と、プレーンテキストの非対話・ACP 出力の
 * 両方に使えるよう、（React ノードではなく）単純なデータとして保持する。
 * 【補足】DiffRenderRow は変更ファイル 1 件分の行。
 */
export interface DiffRenderRow {
  filename: string;
  /** Pre-rename path when this row is a rename; absent otherwise. `filename`
   *  is the current (post-rename) path used to address the file.
   *  この行がリネームの場合はリネーム前のパス。それ以外では無い。`filename` はファイルを指す現在の
   *  （リネーム後の）パス。 */
  oldPath?: string;
  /** `undefined` for binary files; a line count (lower bound if `truncated`)
   *  otherwise.
   *  バイナリファイルでは `undefined`。それ以外は行数（`truncated` なら下限値）。 */
  added?: number;
  /** `undefined` for binary and untracked files. （バイナリファイルと未追跡ファイルでは `undefined`。） */
  removed?: number;
  isBinary: boolean;
  isUntracked: boolean;
  /** `true` when the file is removed from the worktree relative to HEAD.
   *  Mutually exclusive with `isUntracked`.
   *  HEAD と比べて作業ツリーからファイルが削除されている場合に `true`。`isUntracked` とは同時に成り立たない。 */
  isDeleted: boolean;
  /** Only set for untracked text files that exceeded the read cap. （読み取り上限を超えた未追跡のテキストファイルでのみ設定される。） */
  truncated: boolean;
}

// 【補足】/diff 全体の集計（変更ファイル数・追加/削除行数）と、表示する行の一覧。
export interface DiffRenderModel {
  filesCount: number;
  linesAdded: number;
  linesRemoved: number;
  rows: DiffRenderRow[];
  /** `filesCount - rows.length` when the per-file cap truncated the listing. （ファイル数の上限で一覧が切り詰められたときの `filesCount - rows.length`。） */
  hiddenCount: number;
}

export type HistoryItemDiffStats = HistoryItemBase & {
  type: 'diff_stats';
  model: DiffRenderModel;
};

export type HistoryItemModelStats = HistoryItemBase & {
  type: 'model_stats';
};

export type HistoryItemToolStats = HistoryItemBase & {
  type: 'tool_stats';
};

export type HistoryItemSkillStats = HistoryItemBase & {
  type: 'skill_stats';
};

export type HistoryItemQuit = HistoryItemBase & {
  type: 'quit';
  duration: string;
};

/**
 * Displayed after a turn when managed-auto-memory files were written
 * (either in-turn by the model, or by the post-turn dream/extract pipeline).
 *
 * 日本語
 * 管理対象の自動メモリファイルが書き込まれた（ターン中にモデルが書いた、またはターン後の dream/extract 処理が
 * 書いた）ときに、ターンの後に表示する。
 */
export type HistoryItemMemorySaved = HistoryItemBase & {
  type: 'memory_saved';
  /** Number of memory files written / updated. （書き込み・更新したメモリファイルの数。） */
  writtenCount: number;
  /** Verb to display, e.g. 'Saved' or 'Updated'. Defaults to 'Saved'. （表示する動詞。例: 'Saved'、'Updated'。既定は 'Saved'。） */
  verb?: string;
};

// 【補足】1 回のモデル応答で要求されたツール呼び出しの一群（バッチ）。履歴上は 1 項目にまとめて表示する。
export type HistoryItemToolGroup = HistoryItemBase & {
  type: 'tool_group';
  tools: IndividualToolCallDisplay[];
  /** Count of tool calls that wrote to managed-auto-memory files. Pre-computed for badge rendering. （管理対象の自動メモリファイルに書き込んだツール呼び出しの数。バッジ表示用に事前計算する。） */
  memoryWriteCount?: number;
  /** Count of tool calls that read from managed-auto-memory files. Pre-computed for badge rendering. （管理対象の自動メモリファイルを読み取ったツール呼び出しの数。バッジ表示用に事前計算する。） */
  memoryReadCount?: number;
  // 【補足】モデルではなくユーザー操作（スラッシュコマンドなど）で起動したツールなら true【推測】。
  isUserInitiated?: boolean;
  /**
   * Identity of the scheduler batch that produced this group (#9420).
   * Minted when the batch is scheduled and stamped on both the live
   * pending copy and the committed copy, so the transient double render
   * of one batch collapses by identity — never by callIds, which collide
   * across unrelated batches. Unique per mount, so ids persisted in
   * checkpoints can never match newly minted ones; adapter-built groups
   * carry no id. Neither is ever collapsed.
   *
   * 日本語
   * このグループを生成したスケジューラーのバッチの識別子（#9420）。バッチのスケジュール時に発行され、
   * ライブの保留中コピーと確定済みコピーの両方に付けられる。これにより、1 つのバッチが一時的に二重描画
   * されても識別子で 1 つにまとめられる。callId では決してまとめない（無関係なバッチ間で衝突するため）。
   * マウントごとに一意なので、チェックポイントに永続化された ID が新しく発行された ID と一致することはない。
   * アダプターが作ったグループは ID を持たない。どちらもまとめられることはない。
   */
  batchId?: string;
};

/**
 * Short LLM-generated label summarizing a preceding tool batch. Emitted after
 * the batch completes and consumed by compact-mode rendering to replace the
 * generic "Tool × N" line with something like "Searched in auth/". Also
 * surfaces to SDK clients as a `tool_use_summary` stream message.
 *
 * 日本語
 * 直前のツールのバッチを要約した、LLM が生成する短いラベル。バッチの完了後に出され、コンパクト表示モードの
 * 描画で汎用的な「Tool × N」の行を「Searched in auth/」のような表示に置き換えるのに使う。SDK クライアントにも
 * `tool_use_summary` というストリームメッセージとして届く。
 */
export type HistoryItemToolUseSummary = HistoryItemBase & {
  type: 'tool_use_summary';
  summary: string;
  /** Tool callIds this summary describes. Used to locate the target tool_group. （この要約が説明するツールの callId 群。対象の tool_group を見つけるのに使う。） */
  precedingToolUseIds: string[];
};

export type HistoryItemNotification = HistoryItemBase & {
  type: 'notification';
  text: string;
};

// 【補足】ユーザーがシェルモード（`!` で始まる入力など）で直接実行したシェルコマンド【推測】。
export type HistoryItemUserShell = HistoryItemBase & {
  type: 'user_shell';
  text: string;
};

export type HistoryItemCompression = HistoryItemBase & {
  type: 'compression';
  compression: CompressionProps;
};

export type HistoryItemSummary = HistoryItemBase & {
  type: 'summary';
  summary: SummaryProps;
};

export type HistoryItemExtensionsList = HistoryItemBase & {
  type: 'extensions_list';
};

// 【補足】/tools コマンドで一覧表示するツール 1 件の情報。
export interface ToolDefinition {
  name: string;
  displayName: string;
  description?: string;
  /** Omni media-policy tool that only runs via fixed policies: it is hidden
   * from the model's declarations, so /tools annotates it for the human.
   * 固定のポリシー経由でしか実行されない Omni メディアポリシーのツール。モデルへの宣言からは隠されているので、
   * /tools では人向けに注記を付ける。 */
  fixedOnly?: boolean;
  /**
   * Registered, but its schema is not in the eager model request — the tool
   * is reached on demand via `tool_search`. Set for `shouldDefer` tools and
   * for tools the `tools.eager` allowlist omits (#9827, #10075).
   *
   * 日本語
   * 登録はされているが、そのスキーマは最初からモデルへのリクエストに含まれない（eager でない）ツール。
   * 必要になったときに `tool_search` 経由で利用される。`shouldDefer` のツールと、`tools.eager` の許可リストに
   * 含まれないツールに設定される（#9827、#10075）。
   * 【補足】全ツールのスキーマを毎回送るとトークンを消費するため、遅延（deferred）させて節約する仕組み。
   */
  deferred?: boolean;
}

export interface SkillDefinition {
  name: string;
  description?: string;
  level?: string;
}

export type HistoryItemToolsList = HistoryItemBase & {
  type: 'tools_list';
  tools: ToolDefinition[];
  showDescriptions: boolean;
};

export type HistoryItemSkillsList = HistoryItemBase & {
  type: 'skills_list';
  skills: SkillDefinition[];
};

// JSON-friendly types for using as a simple data model showing info about an
// MCP Server.
// MCP サーバーの情報を表示するための単純なデータモデルとして使う、JSON に変換しやすい型。
// 【補足】MCP（Model Context Protocol）は外部のツールやプロンプトをエージェントに提供する標準プロトコル。
// これらは /mcp コマンドの表示（HistoryItemMcpStatus）で使う。
export interface JsonMcpTool {
  serverName: string;
  name: string;
  description?: string;
  schema?: {
    parametersJsonSchema?: unknown;
    parameters?: unknown;
  };
}

export interface JsonMcpPrompt {
  serverName: string;
  name: string;
  description?: string;
}

export type HistoryItemMcpStatus = HistoryItemBase & {
  type: 'mcp_status';
  servers: Record<string, MCPServerConfig>;
  tools: JsonMcpTool[];
  prompts: JsonMcpPrompt[];
  authStatus: Record<
    string,
    'authenticated' | 'expired' | 'unauthenticated' | 'not-configured'
  >;
  blockedServers: Array<{ name: string; extensionName: string }>;
  discoveryInProgress: boolean;
  connectingServers: string[];
  showDescriptions: boolean;
  showSchema: boolean;
  showTips: boolean;
};

// --- Context Usage types ---
// --- コンテキスト使用量（/context コマンド）の型 ---

// 【補足】コンテキストウィンドウの使用量の段階。safe（余裕あり）→ warn（警告）→ auto（自動圧縮の発動域）→
// hard（上限に近い）。
export type ContextTier = 'safe' | 'warn' | 'auto' | 'hard';

/**
 * Alias for the core compaction-thresholds shape. Re-exported under the
 * CLI-friendly name so consumers in this package don't pull on the core
 * module path; structurally identical to `CompactionThresholds`. The
 * `readonly` modifiers on the core type are immaterial for UI rendering,
 * but kept implicitly through the alias.
 *
 * 日本語
 * core の圧縮しきい値の型の別名。このパッケージの利用側が core のモジュールパスに依存しないよう、
 * CLI 向けの名前で再エクスポートしている。構造は `CompactionThresholds` と同一。core の型にある
 * `readonly` 修飾子は UI の描画には関係ないが、別名を通じて暗黙的に保たれる。
 */
export type ContextThresholds = CompactionThresholds;

// 【補足】コンテキストの内訳（カテゴリごとのトークン数）。/context の棒グラフや表で使う。
/** Local category estimates are independent of the reported totalTokens. （ローカルで推定したカテゴリ別の値は、報告された totalTokens とは独立している。） */
export interface ContextCategoryBreakdown {
  systemPrompt: number;
  builtinTools: number;
  mcpTools: number;
  /** Instructions are separate when present; older producers combine them with memory. （指示ファイルがあれば別に数える。古い生成元ではメモリと合算している。） */
  instructionFiles?: number;
  memoryFiles: number;
  /** Skill tool definition + the `<available_skills>` listing as sent + loaded bodies. （Skill ツールの定義 + 送信された `<available_skills>` の一覧 + 読み込まれた本文。） */
  skills: number;
  /** Startup prelude outside the skill listing: environment context, MCP server instructions, deferred-tools reminder. （スキル一覧以外の起動時の前置き: 環境のコンテキスト、MCP サーバーの指示、遅延ツールの案内。） */
  startupContext?: number;
  /**
   * Independent content estimate of the conversation after the startup prelude.
   * It is never derived from or capped by totalTokens. With no
   * provider total (`totalTokens` 0, e.g. after `/model`, `/restore` or a
   * resume) it is nonzero, and it is only *part* of the local estimate that
   * drives the tier: the tier then keys on the request overhead plus this
   * value, not on this value or on `totalTokens` alone.
   *
   * 日本語
   * 起動時の前置きより後の会話内容を、独立に推定した値。totalTokens から導いたり、それで上限を抑えたりは
   * 決してしない。プロバイダーの合計値が無い場合（`totalTokens` が 0。例: `/model`、`/restore`、再開の直後）は
   * 0 以外になり、それは段階（tier）を決めるローカル推定の「一部」にすぎない。その場合の段階は、この値単独や
   * `totalTokens` 単独ではなく、リクエストのオーバーヘッドにこの値を加えたもので決まる。
   */
  messages: number;
  /** @deprecated Legacy residual; accepted in old history but no longer emitted or displayed. （旧来の残差。古い履歴では受け付けるが、もう出力も表示もしない。） */
  unattributed?: number;
  /** Provider-reported cached prefix. An annotation, not a category: the cached prefix spans several categories. （プロバイダーが報告したキャッシュ済みの先頭部分。カテゴリではなく注記。キャッシュ部分は複数のカテゴリにまたがるため。） */
  cachedTokens?: number;
  // 【補足】ウィンドウの空き容量（トークン数）。
  freeSpace: number;
  /**
   * Distance from the auto-compaction threshold to the window edge.
   * Derived from `thresholds.auto` (= `contextWindowSize - auto`); retained
   * so the legacy three-segment progress bar in `ContextUsage.tsx` keeps
   * working without a separate code path.
   *
   * 日本語
   * 自動圧縮のしきい値からウィンドウの端までの距離。`thresholds.auto` から導く（= `contextWindowSize - auto`）。
   * `ContextUsage.tsx` にある従来の 3 区分のプログレスバーが、別の処理経路なしで動き続けるよう残している。
   */
  autocompactBuffer: number;
  /** Three-tier ladder used by auto-compaction (warn / auto / hard) plus the effective window. （自動圧縮が使う 3 段階のしきい値（warn / auto / hard）と実効ウィンドウ。） */
  thresholds: ContextThresholds;
  /**
   * Which tier the current usage sits in. `safe` is below `warn`; `warn` /
   * `auto` / `hard` mean `totalTokens` has crossed the corresponding tier.
   *
   * 日本語
   * 現在の使用量がどの段階にあるか。`safe` は `warn` 未満。`warn` / `auto` / `hard` は、`totalTokens` が
   * 対応する段階を超えたことを意味する。
   */
  currentTier: ContextTier;
}

// 【補足】ツール 1 件あたりのトークン数（/context の詳細表示用）。
export interface ContextToolDetail {
  name: string;
  tokens: number;
}

// 【補足】メモリ/指示ファイル 1 件あたりのトークン数。
export interface ContextMemoryDetail {
  path: string;
  tokens: number;
  /**
   * Absolute on-disk path when the row maps to a file the context preview
   * can open: inside the session workspace, or a global memory file. Absent
   * for synthetic aggregates and for instruction files outside that readable
   * scope (parent-directory or extension files), which stay non-interactive.
   *
   * 日本語
   * この行が、コンテキストのプレビューで開けるファイル（セッションのワークスペース内、またはグローバルな
   * メモリファイル）に対応する場合の、ディスク上の絶対パス。合成した集計行や、その読み取り可能範囲の外にある
   * 指示ファイル（親ディレクトリや拡張機能のファイル）では無く、それらは操作できない行のままになる。
   */
  absolutePath?: string;
}

// 【補足】スキル 1 件あたりのトークン数。
export interface ContextSkillDetail {
  name: string;
  /** Token cost of this skill's entry in the `<available_skills>` listing as sent (after budget trimming) （送信された `<available_skills>` 一覧にあるこのスキルの項目のトークン数（予算による切り詰め後）） */
  tokens: number;
  /** Whether this skill has been invoked and its full body loaded into context （このスキルが呼び出され、本文全体がコンテキストに読み込まれたか） */
  loaded?: boolean;
  /** Token cost of the loaded SKILL.md body (only set when loaded is true) （読み込まれた SKILL.md 本文のトークン数（loaded が true のときだけ設定）） */
  bodyTokens?: number;
}

// 【補足】/context コマンドの結果表示。
export type HistoryItemContextUsage = HistoryItemBase & {
  type: 'context_usage';
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  breakdown: ContextCategoryBreakdown;
  builtinTools: ContextToolDetail[];
  mcpTools: ContextToolDetail[];
  instructionFiles?: ContextMemoryDetail[];
  memoryFiles: ContextMemoryDetail[];
  skills: ContextSkillDetail[];
  /** True when totalTokens is absent or derived from a local estimate rather than provider usage. （totalTokens が無いか、プロバイダーの使用量ではなくローカルの推定から導いた場合に true。） */
  isEstimated?: boolean;
  /** When true, show per-item detail sections (tools, memory, skills). Default: false (compact). （true なら項目ごとの詳細欄（ツール、メモリ、スキル）を表示する。既定は false（簡潔表示）。） */
  showDetails?: boolean;
};

/**
 * Arena agent completion card data.
 *
 * 日本語
 * Arena のエージェント完了カードのデータ。
 * 【補足】Arena は複数のエージェント（モデル）に同じタスクを並行して解かせて結果を比べる機能【推測】。
 */
export interface ArenaAgentCardData {
  label: string;
  status: AgentStatus;
  durationMs: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  successfulToolCalls: number;
  failedToolCalls: number;
  rounds: number;
  error?: string;
  diff?: string;
  diffSummary?: ArenaDiffSummary;
  modifiedFiles?: string[];
  approachSummary?: string;
}

export type HistoryItemArenaAgentComplete = HistoryItemBase & {
  type: 'arena_agent_complete';
  agent: ArenaAgentCardData;
};

export type HistoryItemArenaSessionComplete = HistoryItemBase & {
  type: 'arena_session_complete';
  sessionStatus: string;
  task: string;
  totalDurationMs: number;
  agents: ArenaAgentCardData[];
};

/**
 * Insight progress message.
 *
 * 日本語
 * Insight（利用状況の分析レポート生成）の進捗メッセージ。
 */
export type HistoryItemInsightProgress = HistoryItemBase & {
  type: 'insight_progress';
  progress: InsightProgressProps;
};

// 【補足】/btw（メインの応答を止めずに投げる補助的な質問）の表示データ。
// packages/cli/src/ui/utils/btw-view.ts が組み立てる。
export interface BtwProps {
  question: string;
  /** Streamed text while pending, the final answer once settled. （実行中はストリーミング中のテキスト、完了後は最終的な回答。） */
  answer: string;
  isPending: boolean;
  /** The answer is an error message rather than model output. （answer がモデルの出力ではなくエラーメッセージであることを示す。） */
  isError?: boolean;
  /** Retry status shown while a pending request waits to retry. （実行中のリクエストが再試行を待っている間に表示する再試行の状態。） */
  retryStatus?: string;
  /** Earlier answered side questions that can be browsed. （閲覧できる、過去に回答済みの補助質問の数。） */
  historyCount?: number;
  /** 1-based position among the earlier answers while browsing them. （過去の回答を閲覧中の、その中での位置（1 始まり）。） */
  browsePosition?: number;
  /** True while ←/→ browse mode is active, which enables `c` and `x`. （←/→ の閲覧モード中は true。このとき `c` と `x` が有効になる。） */
  browsing?: boolean;
  /** The view's own request is still running, even while an earlier answer
   *  is shown, so Space/Enter do not dismiss it.
   *  過去の回答を表示している間でも、ビュー自身のリクエストがまだ実行中であることを示す。そのため
   *  Space/Enter では閉じない。 */
  ownRequestPending?: boolean;
  /** Short-lived status line, e.g. after copying the answer. （回答のコピー後などに出す、短時間だけの状態表示行。） */
  notice?: { text: string; isError?: boolean };
}

export type HistoryItemBtw = HistoryItemBase & {
  type: 'btw';
  btw: BtwProps;
};

/**
 * Independent second-opinion review rendered by `/advisor`. `text` is the
 * reviewer's markdown; `model` is the resolved model id that produced it,
 * shown in the header. An unknown `advisorModel` is passed to the provider
 * as-is and surfaces as an error if rejected; only unresolvable alias
 * selectors fall back to the main model. Configured model fallbacks are not
 * used for advisor requests.
 *
 * 日本語
 * `/advisor` が描画する、独立したセカンドオピニオンのレビュー。`text` はレビュー担当の Markdown、`model` は
 * それを生成した解決済みのモデル ID で、見出しに表示される。未知の `advisorModel` はそのままプロバイダーに
 * 渡され、拒否されればエラーとして表に出る。解決できない別名のセレクターだけがメインのモデルに戻る。
 * 設定済みのモデルのフォールバックは advisor のリクエストには使わない。
 */
export type HistoryItemAdvisor = HistoryItemBase & {
  type: 'advisor';
  text: string;
  model: string;
};

/**
 * Away-summary recap shown when the user returns to the session after a
 * period of inactivity (or via /recap). Rendered inline as a regular
 * history item (matching Claude Code's away_summary message); scrolls
 * with the conversation, no sticky pinning.
 *
 * 日本語
 * しばらく操作が無かった後にユーザーがセッションに戻ったとき（または /recap 実行時）に表示する、不在中の
 * まとめ（recap）。通常の履歴項目として行内に描画され（Claude Code の away_summary メッセージに合わせている）、
 * 会話と一緒にスクロールし、画面上部に固定はしない。
 */
export type HistoryItemAwayRecap = HistoryItemBase & {
  type: 'away_recap';
  text: string;
};

/**
 * UserPromptSubmit hook blocked event.
 * Displayed when a UserPromptSubmit hook blocks the user's prompt.
 *
 * 日本語
 * UserPromptSubmit フックによるブロックのイベント。
 * UserPromptSubmit フック（プロンプト送信時にユーザー定義のスクリプトを実行する仕組み）がユーザーの
 * プロンプトをブロックしたときに表示する。
 */
export type HistoryItemUserPromptSubmitBlocked = HistoryItemBase & {
  type: 'user_prompt_submit_blocked';
  reason: string;
  originalPrompt: string;
};

/**
 * Stop hook loop event.
 * Displayed when Stop hooks create a loop, forcing the agent to continue.
 *
 * 日本語
 * Stop フックのループのイベント。
 * Stop フック（エージェントが応答を終えるときに実行されるフック）がループを作り、エージェントに処理の継続を
 * 強制したときに表示する。
 */
export type HistoryItemStopHookLoop = HistoryItemBase & {
  type: 'stop_hook_loop';
  iterationCount: number;
  reasons: string[];
  stopHookCount: number;
};

/**
 * Stop hook system message.
 * Displayed when Stop hooks return a systemMessage to show to the user.
 *
 * 日本語
 * Stop フックのシステムメッセージ。
 * Stop フックがユーザーに見せる systemMessage を返したときに表示する。
 */
export type HistoryItemStopHookSystemMessage = HistoryItemBase & {
  type: 'stop_hook_system_message';
  message: string;
};

// --- Doctor diagnostics types ---
// --- /doctor（環境診断）コマンドの型 ---

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckResult {
  category: string;
  name: string;
  status: DoctorCheckStatus;
  message: string;
  detail?: string;
}

export type HistoryItemDoctor = HistoryItemBase & {
  type: 'doctor';
  checks: DoctorCheckResult[];
  summary: { pass: number; warn: number; fail: number };
};

// 【補足】/goal（達成条件を設定してエージェントに繰り返し作業させる機能【推測】）の状態の種類。
export type GoalStatusKind =
  | 'set'
  | 'achieved'
  | 'cleared'
  | 'failed'
  | 'aborted'
  | 'paused'
  | 'checking';

// 【補足】型と同じ値を実行時の配列としても持つ。`as const` で要素をリテラル型の読み取り専用タプルにし、
// `satisfies readonly GoalStatusKind[]` で「すべての要素が GoalStatusKind であること」をコンパイル時に検査する
// （satisfies は型を変えずに検査だけ行う。型注釈 `: T` と違い、推論されたリテラル型が保たれる）。
export const GOAL_STATUS_KINDS = [
  'set',
  'achieved',
  'cleared',
  'failed',
  'aborted',
  'paused',
  'checking',
] as const satisfies readonly GoalStatusKind[];

// 【補足】戻り値の型 `value is GoalStatusKind` は型ガード（type guard）。true を返した if 文の中では
// value が GoalStatusKind 型として扱われる（Java の instanceof パターンマッチに近い）。
/** Narrows an untrusted value (e.g. a persisted transcript field). （信頼できない値（例: 永続化された会話記録のフィールド）の型を絞り込む。） */
export function isGoalStatusKind(value: unknown): value is GoalStatusKind {
  return (
    typeof value === 'string' &&
    (GOAL_STATUS_KINDS as readonly string[]).includes(value)
  );
}

// 【補足】終端（それ以上遷移しない）状態。`(typeof X)[number]` は配列 X の要素型（ここでは
// 'achieved' | 'aborted' | 'failed'）を取り出す書き方。
export const TERMINAL_GOAL_STATUS_KINDS = [
  'achieved',
  'aborted',
  'failed',
] as const satisfies readonly GoalStatusKind[];

export function isTerminalGoalStatusKind(
  kind: GoalStatusKind,
): kind is (typeof TERMINAL_GOAL_STATUS_KINDS)[number] {
  return TERMINAL_GOAL_STATUS_KINDS.includes(
    kind as (typeof TERMINAL_GOAL_STATUS_KINDS)[number],
  );
}

export type HistoryItemGoalStatus = HistoryItemBase & {
  type: 'goal_status';
  kind: GoalStatusKind;
  condition: string;
  /** Set for active, progress, and terminal goal states. （有効中・進行中・終端のゴール状態で設定される。） */
  iterations?: number;
  setAt?: number;
  durationMs?: number;
  lastReason?: string;
};

export type HistoryItemGoalState = HistoryItemBase & {
  type: 'goal_state';
  snapshot: GoalSnapshotV2;
  cause?: GoalStateCause;
};

// Using Omit<HistoryItem, 'id'> seems to have some issues with typescript's
// type inference e.g. historyItem.type === 'tool_group' isn't auto-inferring that
// 'tools' in historyItem.
// Individually exported types extending HistoryItemBase
//
// 日本語
// Omit<HistoryItem, 'id'> を使うと TypeScript の型推論に問題があるようだ。例えば
// historyItem.type === 'tool_group' と判定しても、historyItem に 'tools' があると自動的に推論されない。
// HistoryItemBase を拡張し、個別にエクスポートする型。
// 【補足】Omit はユニオン型の各メンバーではなく全体に効くため、判別可能ユニオンとしての絞り込みが壊れる。
// そこで id を持たないユニオンを先に定義し、HistoryItem = HistoryItemWithoutId & { id } としている。
// 新しい履歴項目の型を追加したら、このユニオンにも加える必要がある。
// 【注意: 実装との差異】下のユニオンには HistoryItemCompression が 2 回現れている（動作上の害はない）。
export type HistoryItemWithoutId =
  | HistoryItemUser
  | HistoryItemNotification
  | HistoryItemUserShell
  | HistoryItemLlm
  | HistoryItemLlmContent
  | HistoryItemLlmThought
  | HistoryItemLlmThoughtContent
  | HistoryItemInfo
  | HistoryItemError
  | HistoryItemWarning
  | HistoryItemSuccess
  | HistoryItemRetryCountdown
  | HistoryItemVisionNotice
  | HistoryItemAbout
  | HistoryItemHelp
  | HistoryItemToolGroup
  | HistoryItemToolUseSummary
  | HistoryItemStats
  | HistoryItemModelStats
  | HistoryItemToolStats
  | HistoryItemSkillStats
  | HistoryItemQuit
  | HistoryItemCompression
  | HistoryItemSummary
  | HistoryItemCompression
  | HistoryItemExtensionsList
  | HistoryItemToolsList
  | HistoryItemSkillsList
  | HistoryItemMcpStatus
  | HistoryItemContextUsage
  | HistoryItemArenaAgentComplete
  | HistoryItemArenaSessionComplete
  | HistoryItemInsightProgress
  | HistoryItemBtw
  | HistoryItemAdvisor
  | HistoryItemMemorySaved
  | HistoryItemAwayRecap
  | HistoryItemUserPromptSubmitBlocked
  | HistoryItemStopHookLoop
  | HistoryItemStopHookSystemMessage
  | HistoryItemDoctor
  | HistoryItemDiffStats
  | HistoryItemGoalStatus
  | HistoryItemGoalState;

// 【補足】履歴項目の完全な型。id は履歴内での一意の番号（React の key などに使う）。
export type HistoryItem = HistoryItemWithoutId & { id: number };

/**
 * Shared visibility predicate: an item collapsed on session resume
 * (`ui.history.collapseOnResume`) sets `display.suppressOnRestore` and is
 * represented only by its collapse-summary row. Both the main view
 * (MainContent) and the Ctrl+O transcript (AppContainer's freeze snapshot)
 * filter on this, so keep the single source of truth here to prevent the two
 * surfaces from diverging.
 *
 * 日本語
 * 共有の表示判定関数。セッション再開時に折りたたまれた項目（`ui.history.collapseOnResume`）は
 * `display.suppressOnRestore` が設定され、折りたたみの要約行だけで表される。メインの表示（MainContent）と
 * Ctrl+O の会話記録（AppContainer の固定スナップショット）の両方がこれで絞り込むので、2 つの表示がずれない
 * よう、唯一の判定基準（single source of truth）をここに置く。
 */
export const isHistoryItemVisibleAfterRestore = (
  item: Pick<HistoryItem, 'display'>,
): boolean => !item.display?.suppressOnRestore;

// Message types used by internal command feedback (subset of HistoryItem types)
//
// 日本語
// 内部コマンドの結果通知に使うメッセージ型。HistoryItem の型の一部。
// 【補足】値の文字列は対応する HistoryItem の `type` と同じ（例: MessageType.INFO = 'info'）。
// スラッシュコマンドが context.ui.addItem({ type: MessageType.INFO, text }, Date.now()) のように使う。
export enum MessageType {
  INFO = 'info',
  SUCCESS = 'success',
  ERROR = 'error',
  WARNING = 'warning',
  USER = 'user',
  ABOUT = 'about',
  HELP = 'help',
  STATS = 'stats',
  MODEL_STATS = 'model_stats',
  TOOL_STATS = 'tool_stats',
  SKILL_STATS = 'skill_stats',
  QUIT = 'quit',
  GEMINI = 'gemini',
  COMPRESSION = 'compression',
  SUMMARY = 'summary',
  EXTENSIONS_LIST = 'extensions_list',
  TOOLS_LIST = 'tools_list',
  SKILLS_LIST = 'skills_list',
  MCP_STATUS = 'mcp_status',
  CONTEXT_USAGE = 'context_usage',
  ARENA_AGENT_COMPLETE = 'arena_agent_complete',
  ARENA_SESSION_COMPLETE = 'arena_session_complete',
  INSIGHT_PROGRESS = 'insight_progress',
  BTW = 'btw',
  ADVISOR = 'advisor',
  NOTIFICATION = 'notification',
  DIFF_STATS = 'diff_stats',
  GOAL_STATUS = 'goal_status',
  GOAL_STATE = 'goal_state',
  VISION_NOTICE = 'vision_notice',
}

// 【補足】Insight の進捗。stage は現在の段階名、progress は進捗率（0〜100 の百分率。InsightProgressMessage.tsx が /100 して進捗バーの長さに使う）。
export interface InsightProgressProps {
  stage: string;
  progress: number;
  detail?: string;
  isComplete?: boolean;
  error?: string;
}

// Simplified message structure for internal feedback
//
// 日本語
// 内部の結果通知用に簡略化したメッセージの構造。
// 【補足】HistoryItem と違い、本文は text ではなく content、時刻 timestamp を持つ。type ごとに持つ
// プロパティが異なる判別可能ユニオン。
export type Message =
  | {
      type:
        | MessageType.INFO
        | MessageType.WARNING
        | MessageType.ERROR
        | MessageType.USER;
      content: string; // Renamed from text for clarity in this context（この文脈で用途が分かるよう、text から改名した。）
      timestamp: Date;
    }
  | {
      type: MessageType.ABOUT;
      timestamp: Date;
      systemInfo: {
        cliVersion: string;
        osPlatform: string;
        osArch: string;
        osRelease: string;
        nodeVersion: string;
        npmVersion: string;
        sandboxEnv: string;
        modelVersion: string;
        selectedAuthType: string;
        ideClient: string;
        sessionId: string;
        memoryUsage: string;
        baseUrl?: string;
        gitCommit?: string;
        lspStatus?: string;
      };
      content?: string; // Optional content, not really used for ABOUT（任意の内容。ABOUT ではほとんど使わない。）
    }
  | {
      type: MessageType.HELP;
      timestamp: Date;
      content?: string; // Optional content, not really used for HELP（任意の内容。HELP ではほとんど使わない。）
    }
  | {
      type: MessageType.STATS;
      timestamp: Date;
      duration: string;
      content?: string;
    }
  | {
      type: MessageType.MODEL_STATS;
      timestamp: Date;
      content?: string;
    }
  | {
      type: MessageType.TOOL_STATS;
      timestamp: Date;
      content?: string;
    }
  | {
      type: MessageType.SKILL_STATS;
      timestamp: Date;
      content?: string;
    }
  | {
      type: MessageType.QUIT;
      timestamp: Date;
      duration: string;
      content?: string;
    }
  | {
      type: MessageType.COMPRESSION;
      compression: CompressionProps;
      timestamp: Date;
    }
  | {
      type: MessageType.SUMMARY;
      summary: SummaryProps;
      timestamp: Date;
    }
  | {
      type: MessageType.INSIGHT_PROGRESS;
      progress: InsightProgressProps;
      timestamp: Date;
    };

// 【補足】console.log などの出力を捕捉してデバッグコンソールに表示するときの 1 項目。
// count は同じ内容が連続した回数（重複をまとめて表示するため）【推測】。
export interface ConsoleMessageItem {
  type: 'log' | 'warn' | 'error' | 'debug' | 'info';
  content: string;
  count: number;
}

/**
 * Result type for a slash command that should immediately result in a prompt
 * being submitted to the model.
 *
 * 日本語
 * 直ちにモデルへプロンプトを送るスラッシュコマンドの結果型。
 * 【補足】content の PartListUnion は @google/genai の型で、文字列や Part（テキスト・画像など）の配列を表す。
 */
export interface SubmitPromptResult {
  type: 'submit_prompt';
  content: PartListUnion;
  /** Optional callback invoked after the agent turn completes successfully. （エージェントのターンが正常に完了した後に呼ばれる任意のコールバック。） */
  onComplete?: () => Promise<void>;
  /** Refresh context-file-backed instructions after this prompt writes them. （このプロンプトがコンテキストファイル由来の指示を書き込んだ後、それを再読み込みする。） */
  refreshContextFilesOnWrite?: boolean;
  /**
   * Optional per-turn model id. Applies to this submitted prompt (and its
   * tool-call continuations) only — no session change, no persistence.
   *
   * 日本語
   * ターン単位の任意のモデル ID。この送信したプロンプト（とその後のツール呼び出しの続き）にだけ適用され、
   * セッションの設定は変えず、永続化もしない。
   */
  modelOverride?: string;
}

/**
 * Defines the result of the slash command processor for its consumer (useLlmStream).
 *
 * 日本語
 * スラッシュコマンド処理（slashCommandProcessor）の結果を、利用側（useLlmStream）向けに定義する。
 * 【補足】3 通り: 'schedule_tool'（指定のツールを実行する）、'handled'（処理済みで何もしない）、
 * 'submit_prompt'（プロンプトとしてモデルに送る）。
 */
export type SlashCommandProcessorResult =
  | {
      type: 'schedule_tool';
      toolName: string;
      toolArgs: Record<string, unknown>;
      restoreResponseBinding?: RestoreToolResponseBinding;
    }
  | {
      type: 'handled'; // Indicates the command was processed and no further action is needed.（コマンドの処理が済み、追加操作が不要であることを示す。）
    }
  | SubmitPromptResult;

// 【補足】以下は、UI にダイアログを出してユーザーの応答を待つための要求オブジェクトの型。
// 呼び出し側が onConfirm / onSubmit などのコールバックを渡し、ダイアログでの選択結果がそれに渡される
// （Promise ではなくコールバック方式）。
// - ShellConfirmationRequest: シェルコマンドの実行確認（承認したコマンドの一覧を返せる）
// - ConfirmationRequest: 汎用の Yes/No 確認。signal で中断、isCurrent で古い要求かどうかを判定【推測】
// - SettingInputRequest: 設定値の入力（sensitive なら入力を伏せ字にする【推測】）
// - PluginChoiceRequest: マーケットプレイスからのプラグイン選択
export interface ShellConfirmationRequest {
  commands: string[];
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    approvedCommands?: string[],
  ) => void;
}

export interface ConfirmationRequest {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  prompt: ReactNode;
  allowHistoryScroll?: boolean;
  onConfirm: (confirm: boolean) => void;
}

export interface SettingInputRequest {
  settingName: string;
  settingDescription: string;
  sensitive: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

export interface PluginChoice {
  name: string;
  description?: string;
}

export interface PluginChoiceRequest {
  marketplaceName: string;
  plugins: PluginChoice[];
  onSelect: (pluginName: string) => void;
  onCancel: () => void;
}
