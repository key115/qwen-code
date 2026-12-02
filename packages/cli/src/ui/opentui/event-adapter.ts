/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * P1d integration seam: maps qwen-code's real agent-loop stream events
 * (`ServerGeminiStreamEvent`, packages/core) onto the framework-neutral
 * `StreamEvent` consumed by the OpenTUI backend / `ui/model/streaming-model`.
 *
 * Pure + framework-agnostic (no UI-framework imports); unit-testable without
 * a renderer. The OpenTUI backend drains these into the neutral model; the
 * ink path keeps using `useGeminiStream` unchanged.
 *
 * Lossless tool mapping: tool args, result content (resultDisplay) and
 * confirmation requests are carried through as the `tool-args` / `tool-result`
 * / `confirm` events (the neutral model's union is extended locally because
 * this slice may only touch opentui/**).
 *
 * 日本語
 * P1d 統合の継ぎ目（integration seam）: qwen-code の実際のエージェントループの
 * ストリームイベント（`ServerGeminiStreamEvent`、packages/core）を、OpenTUI バックエンド /
 * `ui/model/streaming-model` が消費するフレームワーク非依存の `StreamEvent` へ変換する。
 *
 * 純粋関数中心でフレームワーク非依存（UI フレームワークを import しない）なので、
 * レンダラー無しで単体テストできる。OpenTUI バックエンドはこれらを中立モデルへ
 * 流し込み、ink 側の経路は従来どおり `useGeminiStream` を使う。
 *
 * ツール情報を欠落なく変換する: ツール引数、結果内容（resultDisplay）、確認要求は
 * `tool-args` / `tool-result` / `confirm` イベントとして運ばれる（この作業範囲では
 * opentui/** しか触れないため、中立モデルのユニオン型をここでローカルに拡張している）。
 */

// 【補足】このファイルの役割: core の ServerGeminiStreamEvent → OpenTUI 用 OpenTuiStreamEvent の
// 変換表（createEventMapper）と、ツール結果表示（resultDisplay）を文字列・構造化データに
// 変換するヘルパー群（renderResultDisplay / toolResultEvent / extractStructuredResult 等）を提供する。
// 主な呼び出し元: live-session.ts（createEventMapper でライブのターンを変換、toolResultEvent で
// ツール結果を変換）、item-projection.ts / transcript-adapter.ts / client-tool-run.ts（履歴の再生や
// クライアント側ツール実行の結果変換）。ink 版の useGeminiStream が行っている通知文言と
// 同等（parity）になるよう、各 case のコメントに ink 側の対応関数名が書かれている。

import {
  isAdvisorDisplay,
  formatAdvisorDisplay,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { GoalSnapshotLike } from '../utils/goal-card-view.js';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { t } from '../../i18n/index.js';
import type {
  AnsiToken,
  ChatCompressionInfo,
  GoalStateCause,
  GoalSnapshotV2,
  RetryInfo,
  ServerGeminiStreamEvent,
} from '@qwen-code/qwen-code-core';
import type { StreamEvent } from '../model/streaming-model.js';
import type { TodoItem } from '../components/TodoDisplay.js';
import type {
  ArenaAgentCardData,
  CompressionProps,
  HistoryItemInfo,
  HistoryItemBase,
  HistoryItem,
} from '../types.js';
import { sanitizeSensitiveText } from '../utils/textUtils.js';
import { AGENT_TOOL_NAMES } from '../utils/agent-tool-names.js';
import { formatDuration, formatTokenCount } from '../utils/formatters.js';
import { sanitizeDisplayText } from '../../utils/extension-mention.js';
import { allocateCanonicalHistoryId } from './live-session-model.js';
import { shouldDisplayGoalStateCause } from '../utils/goal-runtime.js';
import { formatInteractiveLoopDetectedMessage } from '../../utils/loop-detected-message.js';
import type { LoopStop } from '../../utils/loop-detected-message.js';

/**
 * Neutral-model union extension: tool detail events the backend folds into
 * tool cards (args preview, result content, approval state), plus turn
 * segmentation and inline images.
 *
 * 日本語
 * 中立モデルのユニオン型の拡張: バックエンドがツールカードに畳み込むツール詳細
 * イベント（引数プレビュー、結果内容、承認状態）に加え、ターンの区切りと
 * インライン画像のイベントを追加する。
 * 【補足】判別可能ユニオン（discriminated union）: `type` プロパティの文字列で
 * どの形かを区別する。switch (ev.type) で分岐すると TS が各分岐内の型を自動で絞り込む
 * （Java の sealed interface + パターンマッチに近い）。Exclude<...> は元の StreamEvent から
 * 'text' と 'user' を除外し、以下で拡張版を定義し直している。Extract<...> は逆に条件に合う型だけを取り出す。
 */
type OpenTuiStreamEventData =
  | Exclude<StreamEvent, { type: 'text' | 'user' }>
  | { type: 'history-expanded' }
  | {
      type: 'tool-history';
      item: Extract<HistoryItem, { type: 'tool_group' }>;
      pending: boolean;
    }
  | { type: 'canonical-history' }
  | {
      type: 'canonical-history-replace';
      item: HistoryItem;
      events: OpenTuiStreamEvent[];
    }
  | (Extract<StreamEvent, { type: 'user' }> & {
      recallText?: string;
    })
  /** Widened over the neutral `text` event: a replayed assistant record
   * carries its own recorded time, which ink stamps on the first display run
   * of that record. Live deltas leave it unset and fold as "now". */
  // 中立モデルの `text` イベントを拡張したもの: 再生（replay）されたアシスタント記録は
  // 自身の記録時刻を持ち、ink はその記録の最初の表示部分にその時刻を付ける。
  // ライブの差分（delta）では未設定のままで、「現在時刻」として畳み込まれる。
  | { type: 'text'; delta: string; timestamp?: number }
  | { type: 'tool-args'; id: string; args: string }
  /** Real invocation description (live sessions only): the scheduler's
   * tracked call carries the invocation object, so the card title is the
   * tool's own `getDescription()` (ink mapToDisplay parity) instead of a
   * hand-rolled args guess. Yields after `tool-start` once the scheduler
   * builds the invocation. */
  // 実際の呼び出し説明（ライブセッションのみ）: スケジューラーが追跡する呼び出しは
  // invocation オブジェクトを持つため、カードのタイトルは引数から推測した文字列ではなく
  // ツール自身の `getDescription()` になる（ink の mapToDisplay と同等）。
  // スケジューラーが invocation を構築した後、`tool-start` の後に発行される。
  | { type: 'tool-description'; id: string; description: string }
  | {
      type: 'tool-result';
      id: string;
      display: string;
      detailedDisplay?: string;
      /** Structured FileDiff payload: rendered as colored diff lines in the
       * tool card instead of the flattened `display` text (ink
       * DiffResultRenderer parity). */
      // 構造化された FileDiff ペイロード: 平坦化した `display` テキストの代わりに、
      // ツールカード内で色付き diff 行として描画される（ink の DiffResultRenderer と同等）。
      diff?: { fileDiff: string; fileName: string };
      /** Structured TodoWrite payload: rendered as a status-icon list in the
       * tool card (ink TodoDisplay parity) instead of the flattened text. */
      // 構造化された TodoWrite ペイロード: 平坦化テキストの代わりに、ツールカード内で
      // 状態アイコン付きの一覧として描画される（ink の TodoDisplay と同等）。
      todos?: TodoItem[];
      /** Structured AnsiOutputDisplay payload: rendered as a styled token
       * grid in the tool card (ink AnsiOutputText parity) instead of the
       * flattened, color-stripped text. */
      // 構造化された AnsiOutputDisplay ペイロード: 色を落として平坦化したテキストの代わりに、
      // ツールカード内でスタイル付きトークンの格子（grid）として描画される（ink の AnsiOutputText と同等）。
      ansi?: {
        grid: AnsiToken[][];
        totalLines?: number;
        totalBytes?: number;
      };
      /** Structured subagent summary: rendered as ink's three coloured runs
       * (SubagentScrollbackSummary parity) instead of the flattened text. */
      // 構造化されたサブエージェント要約: 平坦化テキストの代わりに、ink と同じ 3 つの
      // 色付き部分として描画される（SubagentScrollbackSummary と同等）。
      subagentSummary?: SubagentSummary;
      /** Vision-bridge egress disclosure (ink ToolMessage renders the notice
       * under the result): tells the user their image/prompt left the
       * machine via the vision model. */
      // ビジョンブリッジ（vision bridge）の外部送信の開示（ink の ToolMessage は結果の下に
      // この通知を出す）: 画像やプロンプトがビジョンモデル経由でマシン外へ送られたことを利用者に伝える。
      visionBridgeNotice?: string;
    }
  | { type: 'confirm'; id: string; tool: string; title: string }
  /** The call left awaiting_approval (approved, declined, or bounced):
   * releases the transcript card's pending marker and records how it left
   * — 'rejected' when the scheduler cancelled the call (No/Esc), otherwise
   * 'approved' (running means someone approved it). */
  // 呼び出しが承認待ち（awaiting_approval）状態を抜けた（承認・拒否・差し戻しのいずれか）:
  // トランスクリプトのカードの保留マーカーを外し、どう抜けたかを記録する。スケジューラーが
  // 呼び出しをキャンセルした（No/Esc）場合は 'rejected'、それ以外は 'approved'
  // （実行中になったのは誰かが承認したことを意味する）。
  | {
      type: 'confirm-resolved';
      id: string;
      outcome: 'approved' | 'rejected';
    }
  /** The tracked call's own scheduler status: `queued` is true while it sits
   * in 'scheduled' — approved, but not started because the batch still holds
   * another approval. ink reads this status off the same update and draws
   * TOOL_STATUS.PENDING for it. */
  // 追跡中の呼び出し自身のスケジューラー状態: 'scheduled' に留まっている間 `queued` が true。
  // つまり承認済みだが、同じバッチ内に別の承認待ちが残っているため開始されていない状態。
  // ink は同じ更新からこの状態を読み取り、TOOL_STATUS.PENDING として描画する。
  | { type: 'tool-queued'; id: string; queued: boolean }
  /** Structured compression item (/compress command): rendered as the ink
   * CompressionMessage row (spinner/diamond + token counts) instead of the
   * flattened text projection. */
  // 構造化された圧縮項目（/compress コマンド）: 平坦化したテキスト表現ではなく、
  // ink の CompressionMessage 行（スピナー/ひし形 + トークン数）として描画される。
  | { type: 'compaction'; compression: CompressionProps }
  /** Info notice row (ink `addItem({type: INFO})` → InfoMessage): `●` prefix
   * + primary-colored text, e.g. the auto-compact `chat_compressed` notice. */
  // 情報通知の行（ink の `addItem({type: INFO})` → InfoMessage）: `●` 接頭辞 +
  // 主色（primary）のテキスト。例: 自動圧縮時の `chat_compressed` 通知。
  | {
      type: 'info';
      text: string;
      historyIsSynthetic?: false;
      presentation?: HistoryItemInfo['presentation'];
    }
  /** Error notice row (ink `type: 'error'` → ErrorMessage): `✕` prefix +
   * error-colored text with an optional inline hint. */
  // エラー通知の行（ink の `type: 'error'` → ErrorMessage）: `✕` 接頭辞 +
  // エラー色のテキストと、任意のインラインヒント。
  | { type: 'error'; text: string; hint?: string }
  /** Warning block (ink user_prompt_submit_blocked): no prefix, whole block
   * in the warning color. */
  // 警告ブロック（ink の user_prompt_submit_blocked）: 接頭辞なしで、ブロック全体を警告色で表示。
  | { type: 'warning'; text: string }
  /** Retry countdown (ink startRetryCountdown): drives the two pending
   * rows — the retry error line and the `↻` countdown — updated every
   * second until the delay elapses. `message` mirrors RetryInfo.message;
   * `skipDelay` resolves the core delay promise early (Ctrl+Y, ink
   * skipRetryDelayRef); `isContinuation` keeps the failed attempt's
   * streamed content instead of discarding it (ink continuation retries). */
  // 再試行のカウントダウン（ink の startRetryCountdown）: 2 つの保留行（再試行エラーの行と
  // `↻` カウントダウン）を駆動し、待ち時間が経過するまで毎秒更新する。`message` は
  // RetryInfo.message の写し。`skipDelay` は core 側の待機 Promise を早期に解決する
  // （Ctrl+Y、ink の skipRetryDelayRef）。`isContinuation` は失敗した試行で既に
  // ストリームされた内容を捨てずに残す（ink の継続型リトライ）。
  | {
      type: 'retry-countdown';
      attempt: number;
      maxRetries: number;
      delayMs: number;
      message?: string;
      skipDelay?: () => void;
      isContinuation?: boolean;
    }
  /** Retry without retryInfo: the attempt is starting now, so any prior
   * retry UI is stale (ink clearRetryCountdown). `isContinuation` carries
   * the keep/discard signal core's continuation retries set without a
   * retryInfo, so the backend keeps already-streamed text like ink does. */
  // retryInfo の無い再試行: その試行が今まさに始まるので、以前の再試行 UI は古くなっている
  // （ink の clearRetryCountdown）。`isContinuation` は、core の継続型リトライが retryInfo 無しで
  // 設定する「残す/捨てる」の合図を運び、バックエンドが ink と同様に既出のテキストを残せるようにする。
  | { type: 'retry-countdown-clear'; isContinuation?: boolean }
  /** Stop-hook system message (ink stop_hook_system_message):
   * `⎿ Stop says:` header + indented markdown body. */
  // Stop フックのシステムメッセージ（ink の stop_hook_system_message）:
  // `⎿ Stop says:` ヘッダー + インデントされた markdown 本文。
  | { type: 'stop-hook-message'; message: string }
  /** Goal lifecycle card (ink goal_state → GoalStatusMessage/GoalStateCard):
   * carries the v2 snapshot + display cause. */
  // ゴールのライフサイクルカード（ink の goal_state → GoalStatusMessage/GoalStateCard）:
  // v2 のスナップショットと表示用の原因（cause）を運ぶ。
  | { type: 'goal'; snapshot: GoalSnapshotLike; cause?: string }
  /** Legacy goal card (ink goal_status → GoalStatusMessage kind form, the
   * /goal command path): carried structurally instead of the text
   * projection so the renderer can apply lifecycle colors. */
  // 旧形式のゴールカード（ink の goal_status → GoalStatusMessage の kind 形式、/goal コマンド経路）:
  // テキスト表現ではなく構造のまま運び、描画側がライフサイクルに応じた色を付けられるようにする。
  | {
      type: 'goal-legacy';
      kind: string;
      condition: string;
      iterations?: number;
      durationMs?: number;
      lastReason?: string;
    }
  /** Away-summary recap (ink away_recap → AwayRecapMessage): `※` gutter +
   * bold "recap:" label, all secondary-colored. */
  // 離席中の要約（ink の away_recap → AwayRecapMessage）: `※` のガター + 太字の
  // "recap:" ラベル。全体を副次色（secondary）で表示する。
  | { type: 'away-recap'; text: string }
  /** User `!`-shell command row (ink user_shell → UserShellMessage):
   * `$ ` prefix + the command text. */
  // 利用者が `!` で実行したシェルコマンドの行（ink の user_shell → UserShellMessage）:
  // `$ ` 接頭辞 + コマンド文字列。
  | { type: 'user-shell'; text: string }
  /** Advisor review card (ink advisor → AdvisorMessage): header with the
   * resolved model + the review body as markdown. */
  // アドバイザーのレビューカード（ink の advisor → AdvisorMessage）: 解決済みモデル名を
  // 含むヘッダー + markdown のレビュー本文。
  | { type: 'advisor'; text: string; model: string }
  /** Arena agent card (ink arena_agent_complete → ArenaAgentCard):
   * structured agent result carried so the row can color the status. */
  // Arena のエージェントカード（ink の arena_agent_complete → ArenaAgentCard）:
  // 行が状態に色を付けられるよう、エージェントの結果を構造のまま運ぶ。
  | { type: 'arena-agent'; agent: ArenaAgentCardData }
  /** Arena session summary card (ink arena_session_complete →
   * ArenaSessionCard): structured cross-agent comparison. */
  // Arena セッションの要約カード（ink の arena_session_complete → ArenaSessionCard）:
  // 複数エージェント間の比較を構造化して運ぶ。
  | {
      type: 'arena-session';
      sessionStatus: string;
      task: string;
      totalDurationMs: number;
      agents: ArenaAgentCardData[];
    }
  /**
   * Turn segmentation marker (core `finished` / one-shot notices): closes
   * the streaming assistant block WITHOUT settling tool cards or dropping
   * the streaming state. `done` remains the only turn-end event.
   *
   * 日本語
   * ターン区切りのマーカー（core の `finished` や単発の通知）: ストリーミング中の
   * アシスタントブロックを閉じるが、ツールカードを確定させたりストリーミング状態を
   * 解除したりはしない。ターン終了を表すイベントは引き続き `done` だけである。
   */
  | { type: 'segment-end' }
  /** Inline image from model content (`inlineData` part). （モデル出力に含まれるインライン画像。`inlineData` パート由来） */
  | { type: 'image'; mimeType: string; data: string };

// 【補足】上記ユニオンの全メンバーに共通の付加情報を交差型（&）で足したもの。
// historyId / canonicalHistoryItem は履歴（HistoryItem）との対応付けに使われる
// （live-session-model.ts の allocateCanonicalHistoryId() で採番）。
export type OpenTuiStreamEvent = OpenTuiStreamEventData & {
  historyId?: number;
  canonicalHistoryItem?: HistoryItem;
  historyDisplay?: HistoryItemBase['display'];
};

/**
 * Optional runtime context for notices that need config-derived values.
 * All fields are optional so the mapper stays usable without a Config
 * (scripted streams, tests).
 *
 * 日本語
 * 設定由来の値が必要な通知のための任意の実行時コンテキスト。
 * すべてのフィールドが任意なので、Config が無くても（スクリプト化されたストリームや
 * テストでも）このマッパーを使える。
 * 【補足】live-session.ts が createEventMapper({...}) に Config 由来の関数を渡している。
 */

export interface EventMapperContext {
  /**
   * Formats an `error` event payload for display (ink parity:
   * parseAndFormatApiError + auth-type hints). Falls back to the raw
   * error message when absent.
   *
   * 日本語
   * `error` イベントのペイロードを表示用に整形する（ink と同等: parseAndFormatApiError +
   * 認証方式ごとのヒント）。未指定なら生のエラーメッセージを使う。
   */
  formatError?: (error: unknown) => string;
  /** Active model name for the chat-compression notice (ink parity:
   * `modelOverrideRef.current ?? config.getModel()`). */
  // チャット圧縮通知に出す現在のモデル名（ink と同等: `modelOverrideRef.current ?? config.getModel()`）。
  getModelName?: () => string;
  /** Configured max session turns for the MaxSessionTurns notice. （MaxSessionTurns 通知に出す、設定された最大ターン数） */
  getMaxSessionTurns?: () => number;
  /**
   * ink parity of the `showCitations(settings)` gate in
   * handleCitationEvent; absent means citations are shown.
   *
   * 日本語
   * ink の handleCitationEvent にある `showCitations(settings)` 判定と同等のもの。
   * 未指定なら引用（citation）を表示する。
   */
  showCitations?: () => boolean;
}

/**
 * Shared with the item projector (item-projection.ts) so the stream mapper
 * and the host-history projection render one identical row shape.
 *
 * 日本語
 * アイテム射影（item-projection.ts）と共有し、ストリームのマッパーとホスト履歴の
 * 射影が完全に同じ形の行を描画するようにする。
 * 【補足】Stop フックが繰り返し失敗した（stop_hook_loop）ときの表示文言。最後の理由だけを出す。
 */
export function formatStopHookLoopText(
  stopHookCount: number,
  reasons: string[],
): string {
  return (
    `Ran ${stopHookCount} stop hooks\n` +
    `  ⎿  Stop hook error: ${reasons[reasons.length - 1] ?? ''}`
  );
}

/** Shared with the item projector — ink redacts the echoed prompt. （アイテム射影と共有。ink は表示し直すプロンプトを伏せ字化する） */
// 【補足】UserPromptSubmit フックが送信をブロックしたときの文言。元のプロンプトは
// sanitizeSensitiveText() で機密らしきパターンをマスクしてから表示する。
export function formatUserPromptSubmitBlocked(
  reason: string,
  originalPrompt: string,
): string {
  return (
    `✕ UserPromptSubmit operation blocked by hook:\n${reason}\n\n` +
    `Original prompt: ${sanitizeSensitiveText(originalPrompt)}`
  );
}

/** One-line compact JSON for tool-call args (empty object → undefined). （ツール呼び出し引数を 1 行の簡潔な JSON にする。空オブジェクトなら undefined） */
export function formatToolArgs(
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!args || Object.keys(args).length === 0) return undefined;
  return JSON.stringify(args);
}

/** Narrows a ToolResultDisplay to its FileDiff shape, if it is one. （ToolResultDisplay が FileDiff の形ならその形に絞り込む） */
// 【補足】引数を unknown で受け、typeof と null チェックで実行時に形を確かめてから取り出す。
// TS の型は実行時に消えるため（Java のような instanceof による型情報が無い）、外部由来の値は
// このように手動で検査する。以下の extract* 系関数も同じパターン。
export function extractFileDiff(
  display: unknown,
): { fileDiff: string; fileName: string } | null {
  if (typeof display !== 'object' || display === null) return null;
  const o = display as Record<string, unknown>;
  if (typeof o['fileDiff'] !== 'string') return null;
  return {
    fileDiff: o['fileDiff'],
    fileName: typeof o['fileName'] === 'string' ? o['fileName'] : '',
  };
}

/** Extracts the structured TodoWrite payload (`type: 'todo_list'`). （構造化された TodoWrite のペイロード `type: 'todo_list'` を取り出す） */
// 【補足】filter のコールバックの戻り値型 `t is TodoItem` は型ガード（type guard）で、
// true を返した要素は TodoItem 型として扱われる。形の崩れた要素は黙って除外される。
export function extractTodos(display: unknown): TodoItem[] | null {
  if (typeof display !== 'object' || display === null) return null;
  const o = display as Record<string, unknown>;
  if (o['type'] !== 'todo_list' || !Array.isArray(o['todos'])) return null;
  return (o['todos'] as unknown[]).filter(
    (t): t is TodoItem =>
      typeof t === 'object' &&
      t !== null &&
      typeof (t as TodoItem).id === 'string' &&
      typeof (t as TodoItem).content === 'string' &&
      typeof (t as TodoItem).status === 'string',
  );
}

/** Extracts the AnsiOutputDisplay token grid (live shell output). （AnsiOutputDisplay のトークン格子を取り出す。シェルのライブ出力） */
export function extractAnsiOutput(
  display: unknown,
): { grid: AnsiToken[][]; totalLines?: number; totalBytes?: number } | null {
  if (typeof display !== 'object' || display === null) return null;
  const o = display as Record<string, unknown>;
  if (!Array.isArray(o['ansiOutput'])) return null;
  const grid = (o['ansiOutput'] as unknown[])
    .filter((line): line is unknown[] => Array.isArray(line))
    .map((line) =>
      line.filter(
        (t): t is AnsiToken =>
          typeof t === 'object' &&
          t !== null &&
          typeof (t as AnsiToken).text === 'string',
      ),
    );
  const totalLines =
    typeof o['totalLines'] === 'number' ? o['totalLines'] : undefined;
  const totalBytes =
    typeof o['totalBytes'] === 'number' ? o['totalBytes'] : undefined;
  return { grid, totalLines, totalBytes };
}

/** Stringifies a ToolResultDisplay (string | FileDiff | structured) losslessly. （ToolResultDisplay（文字列 | FileDiff | 構造化データ）を情報を落とさず文字列化する） */
// 【補足】判定の優先順位: サブスクリプション残量表示 → アドバイザー表示 → null/文字列 →
// FileDiff → ANSI 出力 → 各種 type 別の構造化表示 → summary/message → 最後の手段として JSON 文字列。
// 構造化表示を持つもの（diff/todo/ansi/サブエージェント）は toolResultEvent() 側で先に拾われ、
// ここはテキストしか扱えない経路（ログや平坦化表示）のためのフォールバックとして使われる。
export function renderResultDisplay(display: unknown): string {
  const quota = formatSubscriptionQuotaDisplay(display, t);
  if (quota) return quota;
  if (isAdvisorDisplay(display)) return formatAdvisorDisplay(display);
  if (display == null) return '';
  if (typeof display === 'string') return display;
  if (typeof display === 'object') {
    const o = display as Record<string, unknown>;
    if (typeof o['fileDiff'] === 'string') {
      const name =
        typeof o['fileName'] === 'string' && o['fileName']
          ? `${o['fileName']}\n`
          : '';
      return name + o['fileDiff'];
    }
    // AnsiOutputDisplay (live shell output): flatten the token grid to text.
    // AnsiOutputDisplay（シェルのライブ出力）: トークン格子を平坦化してテキストにする。
    if (Array.isArray(o['ansiOutput'])) {
      return (o['ansiOutput'] as Array<Array<{ text?: string }>>)
        .map((line) => line.map((t) => t.text ?? '').join(''))
        .join('\n');
    }
    if (
      (o['type'] === 'ask_user_question_answers' ||
        o['type'] === 'shell_result') &&
      typeof o['text'] === 'string'
    ) {
      return o['text'];
    }
    // Structured displays ink's classifyDisplay handles individually.
    // ink の classifyDisplay が個別に扱っている構造化表示。
    if (o['type'] === 'plan_summary') {
      const message = typeof o['message'] === 'string' ? o['message'] : '';
      const plan = typeof o['plan'] === 'string' ? o['plan'] : '';
      return [message, plan].filter(Boolean).join('\n');
    }
    // team_result/task_list are covered by their tools' returnDisplay text;
    // ink renders nothing for the structured object (classifyDisplay none).
    // team_result/task_list は各ツールの returnDisplay テキストで既に表されている。
    // ink は構造化オブジェクト側には何も描画しない（classifyDisplay が none）。
    if (o['type'] === 'team_result' || o['type'] === 'task_list') {
      return '';
    }
    if (o['type'] === 'mcp_tool_progress') {
      const msg =
        typeof o['message'] === 'string'
          ? o['message']
          : `Progress: ${o['progress']}`;
      const totalStr = o['total'] != null ? `/${o['total']}` : '';
      return `◌ [${o['progress']}${totalStr}] ${msg}`;
    }
    // mcp_app renders only its fallbackText in ink — the embedded HTML must
    // never reach output, including the (currently unreachable) case where
    // the field is absent: the JSON dump would expose the raw HTML.
    // ink では mcp_app は fallbackText だけを描画する。埋め込み HTML は決して出力に
    // 出してはならず、それはこのフィールドが無い（現状は到達しない）場合も同じ:
    // JSON ダンプにすると生の HTML が露出してしまうため空文字を返す。
    if (o['type'] === 'mcp_app') {
      return typeof o['fallbackText'] === 'string' ? o['fallbackText'] : '';
    }
    // vision_bridge_notice renders summary\nnotice (ink's
    // formatVisionBridgeNoticeDisplay); the generic summary branch below
    // would drop the notice body.
    // vision_bridge_notice は「summary 改行 notice」として描画する（ink の
    // formatVisionBridgeNoticeDisplay）。下の汎用 summary 分岐に任せると通知本文が落ちる。
    if (o['type'] === 'vision_bridge_notice') {
      const summary = typeof o['summary'] === 'string' ? o['summary'] : '';
      const notice = typeof o['notice'] === 'string' ? o['notice'] : '';
      return [summary, notice].filter(Boolean).join('\n');
    }
    // task_execution: ink renders exactly one summary line once the subagent
    // reaches a terminal state, and nothing at all while it runs (the running
    // phase belongs to the bottom-of-screen roster). The raw `result` field is
    // the child's whole answer, so inlining it under the parent's tool card
    // dumps an entire sub-transcript into the parent's scrollback.
    // task_execution: ink はサブエージェントが終了状態に達した時点で要約を 1 行だけ描画し、
    // 実行中は何も描画しない（実行中の表示は画面下部のロスター（roster）の担当）。
    // 生の `result` フィールドは子エージェントの回答全体なので、親のツールカード下に
    // 展開すると子のトランスクリプト丸ごとが親のスクロールバックに流れ込んでしまう。
    if (o['type'] === 'task_execution') {
      return subagentSummaryLine(o);
    }
    // findings_list: count + optional severity summary; the raw fallback
    // dumps every finding object.
    // findings_list: 件数 + 任意の重大度（severity）の要約。生のフォールバックだと
    // 指摘オブジェクトをすべてダンプしてしまう。
    if (o['type'] === 'findings_list') {
      const findings = Array.isArray(o['findings'])
        ? (o['findings'] as unknown[])
        : [];
      const level = typeof o['level'] === 'string' ? ` (${o['level']})` : '';
      const omitted =
        typeof o['omittedFindings'] === 'number' && o['omittedFindings'] > 0
          ? `\n${o['omittedFindings']} additional finding(s) were omitted.`
          : '';
      return `${findings.length} finding(s)${level}${omitted}`;
    }
    // terminal_image: file-path note instead of the multi-MB binary payload
    // (ink renders the image inline; transcripts keep the path reference).
    // terminal_image: 数 MB になり得るバイナリではなく、ファイルパスの注記を返す
    // （ink は画像をインライン描画し、トランスクリプトはパス参照だけを保持する）。
    if (o['type'] === 'terminal_image') {
      const filePath = typeof o['filePath'] === 'string' ? o['filePath'] : '';
      return filePath ? `[terminal image] ${filePath}` : '';
    }
    if (typeof o['summary'] === 'string') return o['summary'];
    if (typeof o['message'] === 'string') return o['message'];
  }
  return JSON.stringify(display, null, 2);
}

/**
 * ink's SubagentScrollbackSummary row as its three coloured runs: the status
 * glyph, the bold `name: ` prefix, and the secondary description/tail/reason.
 *
 * 日本語
 * ink の SubagentScrollbackSummary の行を 3 つの色付き部分で表したもの: 状態記号（glyph）、
 * 太字の `name: ` 接頭辞、副次色の説明/末尾情報/理由。
 */
export interface SubagentSummary {
  glyph: string;
  /** ink's glyph colour: success / error / warning by terminal status. （ink の記号の色。終了状態に応じて success / error / warning） */
  tone: 'success' | 'error' | 'warning';
  prefix: string;
  rest: string;
}

/**
 * One summary per subagent that has reached a terminal state, `null` while it
 * still runs.
 *
 * 日本語
 * 終了状態に達したサブエージェントごとに 1 つの要約を返し、まだ実行中なら `null` を返す。
 * 【補足】終了状態は completed / failed / cancelled の 3 種。末尾情報（tail）には
 * ツール呼び出し数・起動した子エージェント数・所要時間・出力トークン数を ' · ' 区切りで並べ、
 * completed 以外なら終了理由（terminateReason）を付ける。
 */
export function extractSubagentSummary(
  display: unknown,
): SubagentSummary | null {
  if (typeof display !== 'object' || display === null) return null;
  const o = display as Record<string, unknown>;
  if (o['type'] !== 'task_execution') return null;
  const status = typeof o['status'] === 'string' ? o['status'] : '';
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') {
    return null;
  }
  const summary =
    typeof o['executionSummary'] === 'object' && o['executionSummary'] !== null
      ? (o['executionSummary'] as Record<string, unknown>)
      : {};
  const parts: string[] = [];
  const totalToolCalls = summary['totalToolCalls'];
  if (typeof totalToolCalls === 'number') {
    parts.push(`${totalToolCalls} tool${totalToolCalls === 1 ? '' : 's'}`);
  }
  // Direct children this agent spawned = its successful AgentTool calls.
  // Tool-usage stats key on the raw request name, so every alias counts.
  // このエージェントが直接起動した子 = 成功した AgentTool 呼び出しの数。
  // ツール使用統計は生のリクエスト名をキーにしているので、別名（alias）もすべて数える。
  const toolUsage = Array.isArray(summary['toolUsage'])
    ? (summary['toolUsage'] as Array<Record<string, unknown>>)
    : [];
  const spawns = toolUsage
    .filter(
      (tu) =>
        typeof tu['name'] === 'string' && AGENT_TOOL_NAMES.has(tu['name']),
    )
    .reduce(
      (sum, tu) =>
        sum + (typeof tu['success'] === 'number' ? tu['success'] : 0),
      0,
    );
  if (spawns > 0) {
    parts.push(`${spawns} sub-agent${spawns === 1 ? '' : 's'}`);
  }
  const totalDurationMs = summary['totalDurationMs'];
  if (typeof totalDurationMs === 'number') {
    parts.push(formatDuration(totalDurationMs, { hideTrailingZeros: true }));
  }
  const outputTokens = summary['outputTokens'];
  if (typeof outputTokens === 'number' && outputTokens > 0) {
    parts.push(`${formatTokenCount(outputTokens)} tokens`);
  }
  const tail = parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
  const subagent =
    typeof o['subagentName'] === 'string' ? o['subagentName'] : '';
  const description =
    typeof o['taskDescription'] === 'string' ? o['taskDescription'] : '';
  const terminateReason =
    typeof o['terminateReason'] === 'string' ? o['terminateReason'] : '';
  const reason =
    status !== 'completed' && terminateReason ? ` · ${terminateReason}` : '';
  return {
    glyph: status === 'completed' ? '✔' : '✖',
    tone:
      status === 'completed'
        ? 'success'
        : status === 'failed'
          ? 'error'
          : 'warning',
    prefix: subagent ? `${subagent}: ` : '',
    rest: `${description}${tail}${reason}`,
  };
}

/**
 * The same row as plain text, for the consumers that keep the flattened
 * display. Derived from the segments so the two forms cannot drift.
 *
 * 日本語
 * 同じ行をプレーンテキストにしたもので、平坦化した表示を保持する利用側向け。
 * 構造化された各部分から導出するので、2 つの形式がずれることはない。
 */
function subagentSummaryLine(o: Record<string, unknown>): string {
  const summary = extractSubagentSummary(o);
  // The leading space is ink's own: its summary sits in a box that adds one
  // column of padding on top of the card body's indent.
  // 先頭の空白は ink 由来: ink の要約はカード本文のインデントに加えて
  // 1 桁分のパディングを持つボックス内に置かれているため。
  return summary ? ` ${summary.glyph} ${summary.prefix}${summary.rest}` : '';
}

/**
 * The structured payload a result display carries, if any. The tool card has an
 * ink-parity renderer for each of a file diff, a todo list and an ANSI grid,
 * and `renderResultDisplay` would reduce any of them to text — a todo list to
 * its raw JSON. Split out from {@link toolResultEvent} because the live-chunk
 * and resume paths emit an incremental `tool-output` for the flattened text and
 * only want the structured half shared.
 *
 * 日本語
 * 結果表示が持つ構造化ペイロード（あれば）。ツールカードには、ファイル diff・
 * Todo リスト・ANSI 格子それぞれについて ink と同等の描画器があり、
 * `renderResultDisplay` に通すとどれもテキストに落ちてしまう（Todo リストなら生の JSON）。
 * {@link toolResultEvent} から切り出しているのは、ライブのチャンク経路と再開（resume）経路が
 * 平坦化テキストについては差分の `tool-output` を発行するため、構造化部分だけを共有したいから。
 * 【補足】戻り値型の Partial<Pick<Extract<...>, ...>> は「tool-result イベント型から
 * diff/todos/ansi/subagentSummary だけを取り出し、すべて任意にした型」。
 * 優先順位は diff → todos → ansi → subagentSummary で、最初に見つかった 1 種類だけを返す。
 * live-session.ts と transcript-adapter.ts から直接呼ばれる。
 */
export function extractStructuredResult(
  display: unknown,
): Partial<
  Pick<
    Extract<OpenTuiStreamEvent, { type: 'tool-result' }>,
    'diff' | 'todos' | 'ansi' | 'subagentSummary'
  >
> | null {
  const diff = extractFileDiff(display);
  if (diff) return { diff };
  const todos = extractTodos(display);
  if (todos) return { todos };
  const ansi = extractAnsiOutput(display);
  if (ansi) return { ansi };
  const subagentSummary = extractSubagentSummary(display);
  if (subagentSummary) return { subagentSummary };
  return null;
}

/**
 * The tool-result event one result display expands to, or `null` when it
 * carries nothing renderable. Every path that turns a completed or replayed
 * display into events goes through here so the precedence cannot drift between
 * them.
 *
 * 日本語
 * 1 つの結果表示から展開される tool-result イベント。描画できるものが無ければ `null`。
 * 完了した、または再生された表示をイベントに変換するすべての経路がここを通るので、
 * 経路間で優先順位がずれることはない。
 * 【補足】構造化ペイロードがあれば display は空文字にして構造化側を使い、無ければ
 * renderResultDisplay() のテキストを使う。スプレッド構文 `...structured` / `...notice` は
 * オブジェクトのプロパティを展開してマージする記法（notice が空オブジェクトなら何も足さない）。
 */
export function toolResultEvent(
  id: string,
  display: unknown,
  visionBridgeNotice?: string,
): OpenTuiStreamEvent | null {
  const notice = visionBridgeNotice ? { visionBridgeNotice } : {};
  const structured = extractStructuredResult(display);
  if (structured)
    return { type: 'tool-result', id, display: '', ...structured, ...notice };
  const text = renderResultDisplay(display);
  return text ? { type: 'tool-result', id, display: text, ...notice } : null;
}

/**
 * Non-STOP finish reasons → user-facing notice (ink useGeminiStream
 * handleFinishedEvent parity; FINISH_REASON_UNSPECIFIED and STOP are
 * silent).
 *
 * 日本語
 * STOP 以外の終了理由（finish reason）→ 利用者向け通知文（ink の useGeminiStream の
 * handleFinishedEvent と同等。FINISH_REASON_UNSPECIFIED と STOP は通知しない）。
 * 【補足】キーは LLM プロバイダーが返す終了理由の列挙値。値が undefined を許すのは、
 * 未知のキーを引いたときに undefined が返ることを型で表すため。
 */
const FINISH_REASON_NOTICES: Record<string, string | undefined> = {
  MAX_TOKENS: 'Response truncated due to token limits.',
  SAFETY: 'Response stopped due to safety reasons.',
  RECITATION: 'Response stopped due to recitation policy.',
  LANGUAGE: 'Response stopped due to unsupported language.',
  BLOCKLIST: 'Response stopped due to forbidden terms.',
  PROHIBITED_CONTENT: 'Response stopped due to prohibited content.',
  SPII: 'Response stopped due to sensitive personally identifiable information.',
  OTHER: 'Response stopped for other reasons.',
  MALFORMED_FUNCTION_CALL: 'Response stopped due to malformed function call.',
  IMAGE_SAFETY: 'Response stopped due to image safety violations.',
  IMAGE_PROHIBITED_CONTENT: 'Response stopped due to image prohibited content.',
  IMAGE_RECITATION: 'Response stopped due to image recitation policy.',
  IMAGE_OTHER: 'Response stopped due to other image-related reasons.',
  NO_IMAGE: 'Response stopped due to no image.',
  UNEXPECTED_TOOL_CALL: 'Response stopped due to unexpected tool call.',
};

/**
 * Stateful mapper: one server event may yield 0..n neutral events. Tracks the
 * thinking→content transition so the model collapses the thought block before
 * the answer starts streaming.
 *
 * 日本語
 * 状態を持つマッパー: 1 つのサーバーイベントから 0〜n 個の中立イベントが生まれ得る。
 * 思考（thinking）→ 本文（content）への切り替わりを追跡し、回答のストリーミングが
 * 始まる前にモデルが思考ブロックを折りたためるようにする。
 * 【補足】クロージャ（closure）で状態を保持する: sawThought / thoughtClosed / toolSeq は
 * 返される関数だけが参照できる変数で、Java でいう「private フィールドを持つ 1 メソッドの
 * オブジェクト」に相当する。1 ターン（または 1 ストリーム）ごとに新しいマッパーを作る前提。
 * 主な呼び出し元: live-session.ts（Config 由来のコンテキスト付き）、pumpServerStream()。
 * 多くの case で closeThought() を最初に呼び、思考ブロックを確実に閉じてから通知を出す。
 */
export function createEventMapper(
  context?: EventMapperContext,
): (ev: ServerGeminiStreamEvent) => OpenTuiStreamEvent[] {
  let sawThought = false;
  let thoughtClosed = false;
  let toolSeq = 0;

  return (ev: ServerGeminiStreamEvent): OpenTuiStreamEvent[] => {
    const out: OpenTuiStreamEvent[] = [];
    const closeThought = () => {
      if (sawThought && !thoughtClosed) {
        out.push({ type: 'thinking-end' });
        thoughtClosed = true;
      }
    };

    switch (ev.type) {
      case 'thought': {
        const v = ev.value as { subject?: string; description?: string };
        const delta = v.description ?? '';
        if (delta) {
          sawThought = true;
          thoughtClosed = false;
          out.push({ type: 'thinking', delta });
        }
        break;
      }
      case 'content': {
        closeThought();
        const parts = (
          ev as {
            parts?: Array<{
              text?: string;
              inlineData?: { data?: string; mimeType?: string };
            }>;
          }
        ).parts;
        if (parts) {
          for (const p of parts) {
            if (p.text && p.text.length > 0) {
              out.push({ type: 'text', delta: p.text });
            } else if (p.inlineData?.data) {
              out.push({
                type: 'image',
                mimeType: p.inlineData.mimeType ?? 'image/png',
                data: p.inlineData.data,
              });
            }
          }
        } else {
          const value = ev.value as string;
          if (value) out.push({ type: 'text', delta: value });
        }
        break;
      }
      case 'tool_call_request': {
        closeThought();
        const v = ev.value as {
          callId: string;
          name: string;
          args?: Record<string, unknown>;
        };
        const id = v.callId ?? `tool-${++toolSeq}`;
        out.push({ type: 'tool-start', id, tool: v.name, title: v.name });
        const args = formatToolArgs(v.args);
        if (args) out.push({ type: 'tool-args', id, args });
        break;
      }
      case 'tool_call_confirmation': {
        closeThought();
        const v = ev.value as {
          request: {
            callId: string;
            name: string;
            args?: Record<string, unknown>;
          };
          details: { title?: string };
        };
        const id = v.request.callId ?? `tool-${++toolSeq}`;
        out.push({
          type: 'confirm',
          id,
          tool: v.request.name,
          title: v.details.title ?? v.request.name,
        });
        const args = formatToolArgs(v.request.args);
        if (args) out.push({ type: 'tool-args', id, args });
        break;
      }
      case 'tool_call_response': {
        const v = ev.value as {
          callId: string;
          error?: unknown;
          resultDisplay?: unknown;
          executionStatus?: string;
          visionBridgeNotice?: string;
        };
        // ink parity: the egress disclosure rides the tool card whenever a
        // response bridged images (ToolMessage renders it under the result).
        // ink と同等: 応答が画像をブリッジした場合は常に外部送信の開示をツールカードに載せる
        // （ToolMessage は結果の下にそれを描画する）。
        const visionBridgeNotice =
          typeof v.visionBridgeNotice === 'string' && v.visionBridgeNotice
            ? v.visionBridgeNotice
            : undefined;
        const result = toolResultEvent(
          v.callId,
          v.resultDisplay,
          visionBridgeNotice,
        );
        if (result) out.push(result);
        const cancelled = v.executionStatus === 'cancelled';
        const failed = v.error !== undefined || v.executionStatus === 'error';
        out.push({
          type: 'tool-end',
          id: v.callId,
          success: !failed && !cancelled,
          summary: failed ? 'error' : cancelled ? 'cancelled' : 'ok',
        });
        break;
      }
      case 'user_cancelled': {
        closeThought();
        // ink parity: handleUserCancelledEvent clears the retry countdown
        // (stale after the cancel) before adding the info notice.
        // ink と同等: handleUserCancelledEvent は情報通知を追加する前に、再試行の
        // カウントダウン（キャンセル後は古い情報）を消す。
        out.push({ type: 'retry-countdown-clear' });
        out.push({ type: 'info', text: 'User cancelled the request.' });
        break;
      }
      case 'error': {
        closeThought();
        // ink parity: handleErrorEvent clears the retry countdown
        // unconditionally before adding the pending error item.
        // ink と同等: handleErrorEvent は保留中のエラー項目を追加する前に、無条件で
        // 再試行のカウントダウンを消す。
        out.push({ type: 'retry-countdown-clear' });
        // ink parity: handleErrorEvent sets a pending error item rendered by
        // ErrorMessage (`✕` + error color) with the retry hint inline.
        // ink と同等: handleErrorEvent は ErrorMessage（`✕` + エラー色）で描画される
        // 保留エラー項目を設定し、再試行のヒントをインラインで添える。
        // 【補足】context.formatError があれば API エラーの整形（認証ヒント等）を使い、
        // 無ければ error.message をそのまま使う。空文字なら何も出さない。
        const v = ev.value as { error?: unknown };
        const message = context?.formatError
          ? context.formatError(v.error)
          : String(
              (v.error as { message?: string } | undefined)?.message ?? '',
            );
        if (message)
          out.push({
            type: 'error',
            text: message,
            hint: 'Press Ctrl+Y to retry',
          });
        break;
      }
      case 'chat_compressed': {
        // ink parity: useGeminiStream's handleChatCompressionEvent adds a
        // `type: 'info'` history item (InfoMessage row) with this text; a
        // pending retry countdown is stale once the context is swapped.
        // ink と同等: useGeminiStream の handleChatCompressionEvent は、この文言の
        // `type: 'info'` 履歴項目（InfoMessage 行）を追加する。コンテキストが差し替わった
        // 時点で、保留中の再試行カウントダウンは古くなる。
        // 【補足】chat_compressed は、会話履歴がモデルの入力トークン上限（コンテキストウィンドウ）に
        // 近づいた、またはスクリーンショット画像が溜まったために core が履歴を要約・圧縮したことを示す。
        closeThought();
        out.push({ type: 'retry-countdown-clear' });
        const v = ev.value as ChatCompressionInfo | null;
        const model = context?.getModelName?.() ?? 'the model';
        const reasonClause =
          v?.triggerReason === 'image_overflow'
            ? `accumulated enough tool screenshots to trigger compaction for ${model}`
            : `approached the input token limit for ${model}`;
        // ink's formatCount (useGeminiStream): estimated counts carry a '~'
        // prefix so locally-measured figures don't read as API-reported ones.
        // ink の formatCount（useGeminiStream）: 推定値には '~' を前置し、ローカルで
        // 見積もった数値が API の報告値に見えないようにする。
        const formatCount = (count?: number, isEstimated?: boolean) =>
          count === undefined
            ? 'unknown'
            : isEstimated
              ? `~${count}`
              : String(count);
        const warningSuffix = v?.warning ? `\n⚠️ ${v.warning}` : '';
        out.push({
          type: 'info',
          text:
            `IMPORTANT: This conversation ${reasonClause}. ` +
            `A compressed context will be sent for future messages (compressed from: ` +
            `${formatCount(v?.originalTokenCount, v?.originalTokenCountIsEstimated)} to ` +
            `${formatCount(v?.newTokenCount, v?.newTokenCountIsEstimated)} tokens).` +
            warningSuffix,
        });
        break;
      }
      case 'max_session_turns': {
        closeThought();
        // ink parity: handleMaxSessionTurnsEvent adds `{type: 'info'}`.
        // ink と同等: handleMaxSessionTurnsEvent は `{type: 'info'}` を追加する。
        const turns = context?.getMaxSessionTurns?.();
        out.push({
          type: 'info',
          text:
            `The session has reached the maximum number of turns: ` +
            `${turns ?? 'the configured limit'}. ` +
            `Please update this limit in your setting.json file.`,
        });
        break;
      }
      case 'session_token_limit_exceeded': {
        closeThought();
        // ink parity: handleSessionTokenLimitExceededEvent adds `{type:
        // 'error'}` with a `✗` glyph in the text.
        // ink と同等: handleSessionTokenLimitExceededEvent は本文に `✗` 記号を含む
        // `{type: 'error'}` を追加する。
        const v = ev.value as { currentTokens: number; limit: number };
        out.push({
          type: 'error',
          text:
            `✗ Session token limit exceeded: ` +
            `${v.currentTokens.toLocaleString()} tokens > ` +
            `${v.limit.toLocaleString()} limit.\n\n` +
            `★ Solutions:\n` +
            `   • Start a new session: Use /clear command\n` +
            `   • Increase limit: Add "sessionTokenLimit": (e.g., 128000) to your settings.json\n` +
            `   • Compress history: Use /compress command to compress history`,
        });
        break;
      }
      case 'loop_detected': {
        closeThought();
        // ink parity: the halt is an `{type: 'info'}` item.
        // ink と同等: ループ検出による停止は `{type: 'info'}` 項目になる。
        // 【補足】loop_detected は、モデルが同じツール呼び出しや同じ出力を繰り返していると
        // core のループ検出が判断し、ターンを打ち切ったことを示す。
        out.push({
          type: 'info',
          text: formatInteractiveLoopDetectedMessage(
            ev.value as LoopStop | undefined,
          ),
        });
        break;
      }
      case 'citation': {
        closeThought();
        // ink parity: handleCitationEvent adds `{type: 'info'}` (the core
        // already builds the display string) but early-returns when the
        // user disabled `ui.showCitations`.
        // ink と同等: handleCitationEvent は `{type: 'info'}` を追加する（表示文字列は
        // core 側で組み立て済み）が、利用者が `ui.showCitations` を無効にしていれば早期 return する。
        if (context?.showCitations && !context.showCitations()) break;
        const text = ev.value as string;
        if (text) out.push({ type: 'info', text });
        break;
      }
      case 'retry': {
        closeThought();
        // ink parity: retryInfo → startRetryCountdown (restarts the two
        // pending rows every second); no retryInfo → clearRetryCountdown
        // (the attempt is starting now, so any prior retry UI is stale).
        // ink と同等: retryInfo あり → startRetryCountdown（2 つの保留行を毎秒更新）。
        // retryInfo なし → clearRetryCountdown（試行が今始まるので以前の再試行 UI は古い）。
        const info = (ev as { retryInfo?: RetryInfo }).retryInfo;
        if (info) {
          out.push({
            type: 'retry-countdown',
            attempt: info.attempt,
            maxRetries: info.maxRetries,
            delayMs: info.delayMs,
            message: info.message,
            skipDelay: info.skipDelay,
            isContinuation: (ev as { isContinuation?: boolean }).isContinuation,
          });
        } else {
          out.push({
            type: 'retry-countdown-clear',
            isContinuation: (ev as { isContinuation?: boolean }).isContinuation,
          });
        }
        break;
      }
      case 'model_fallback': {
        closeThought();
        // ink parity: the model_fallback branch clears the retry countdown
        // (the retry chain died with the primary model) before the notice.
        // ink と同等: model_fallback 分岐は通知の前に再試行カウントダウンを消す
        // （再試行の連鎖は主モデルとともに終わったため）。
        out.push({ type: 'retry-countdown-clear' });
        const v = ev as { fromModel?: string; toModel?: string };
        // ink parity: model names pass through sanitizeDisplayText before
        // reaching the notice (useGeminiStream).
        // ink と同等: モデル名は通知に出す前に sanitizeDisplayText を通す（useGeminiStream）。
        const fromModel = sanitizeDisplayText(v.fromModel ?? '') ?? '(unknown)';
        const toModel = sanitizeDisplayText(v.toModel ?? '') ?? '(unknown)';
        out.push({
          type: 'info',
          text: `Model ${fromModel} unavailable, falling back to ${toModel}`,
        });
        break;
      }
      case 'hook_system_message': {
        closeThought();
        // ink parity: stop_hook_system_message renders `⎿ Stop says:` +
        // an indented markdown body.
        // ink と同等: stop_hook_system_message は `⎿ Stop says:` + インデントされた
        // markdown 本文として描画される。
        out.push({ type: 'stop-hook-message', message: ev.value as string });
        break;
      }
      case 'goal_settlement_failed': {
        closeThought();
        out.push({ type: 'warning', text: ev.value as string });
        break;
      }
      case 'user_prompt_submit_blocked': {
        closeThought();
        const v = ev.value as { reason: string; originalPrompt: string };
        out.push({
          type: 'warning',
          // ink redacts the echoed prompt (HistoryItemDisplay): sensitive
          // patterns masked and the text capped at 200 chars.
          // ink は表示し直すプロンプトを伏せ字化する（HistoryItemDisplay）: 機密パターンを
          // マスクし、テキストを 200 文字に切り詰める。
          text: formatUserPromptSubmitBlocked(v.reason, v.originalPrompt),
          canonicalHistoryItem: {
            id: allocateCanonicalHistoryId(),
            type: 'user_prompt_submit_blocked',
            reason: v.reason,
            originalPrompt: v.originalPrompt,
          },
        });
        break;
      }
      case 'stop_hook_loop': {
        closeThought();
        // ink parity: the stop_hook_loop item renders via InfoMessage.
        // ink と同等: stop_hook_loop 項目は InfoMessage で描画される。
        const v = ev.value as {
          iterationCount: number;
          reasons: string[];
          stopHookCount: number;
        };
        out.push({
          type: 'info',
          text: formatStopHookLoopText(v.stopHookCount, v.reasons),
          canonicalHistoryItem: {
            id: allocateCanonicalHistoryId(),
            type: 'stop_hook_loop',
            iterationCount: v.iterationCount,
            reasons: v.reasons,
            stopHookCount: v.stopHookCount,
          },
        });
        break;
      }
      case 'goal_state': {
        closeThought();
        const v = ev as {
          value: GoalSnapshotV2;
          cause?: GoalStateCause;
        };
        // ink gates on `event.cause && shouldDisplayGoalStateCause(cause)`;
        // the shared predicate keeps the exhaustive-switch guard.
        // ink は `event.cause && shouldDisplayGoalStateCause(cause)` で表示可否を判定する。
        // 共有の判定関数を使うことで、網羅的 switch のガードもそちらに保たれる。
        const cause = v.cause;
        if (!cause || !shouldDisplayGoalStateCause(cause as GoalStateCause)) {
          break;
        }
        // ink parity: addItem({type: 'goal_state', snapshot, cause}) renders
        // via GoalStatusMessage (GoalStateCard).
        // ink と同等: addItem({type: 'goal_state', snapshot, cause}) は
        // GoalStatusMessage（GoalStateCard）で描画される。
        out.push({
          type: 'goal',
          snapshot: v.value,
          cause,
          canonicalHistoryItem: {
            id: allocateCanonicalHistoryId(),
            type: 'goal_state',
            snapshot: v.value,
            cause,
          },
        });
        break;
      }
      case 'finished': {
        closeThought();
        // ink parity: handleFinishedEvent clears an active auto-retry
        // countdown BEFORE adding the finish-reason notice — the fold
        // only pops when the last item is the retry row, so clearing
        // first (like every other terminal case) is required.
        // ink と同等: handleFinishedEvent は終了理由の通知を追加する「前に」動作中の
        // 自動再試行カウントダウンを消す。畳み込み処理は最後の項目が再試行行のときにしか
        // それを取り除かないので、（他の終端系 case と同様に）先に消すことが必須。
        out.push({ type: 'retry-countdown-clear' });
        // ink parity: handleFinishedEvent adds `{type: 'info'}` for
        // non-STOP finish reasons.
        // ink と同等: handleFinishedEvent は STOP 以外の終了理由について `{type: 'info'}` を追加する。
        const value = ev.value as
          | { reason?: string; finishMessage?: string }
          | undefined;
        const reason = value?.reason;
        // `finishMessage` is provider-authored free text; only the safety path
        // curates it (Anthropic refusal details), so other reasons keep their
        // maintained notice even if a provider fills the field (#9005).
        // `finishMessage` はプロバイダーが書く自由記述のテキスト。内容を整えているのは
        // 安全性（SAFETY）の経路（Anthropic の拒否詳細）だけなので、他の理由ではプロバイダーが
        // このフィールドを埋めていても、こちらで管理している通知文を使い続ける（#9005）。
        const message =
          (reason === 'SAFETY' ? value?.finishMessage : undefined) ??
          (reason ? FINISH_REASON_NOTICES[reason] : undefined);
        if (message) out.push({ type: 'info', text: `⚠  ${message}` });
        // Segment marker only — the turn settles when the live generator
        // returns (backend emits `done`), NOT here: `finished` arrives
        // before tool execution, so mapping it to `done` flashed a fake
        // "✗ skipped" on every running tool card.
        // ここでは区切りマーカーのみを出す。ターンが確定するのはライブのジェネレーターが
        // return したとき（バックエンドが `done` を発行）であり、ここではない: `finished` は
        // ツール実行より前に届くため、これを `done` に変換すると実行中のすべてのツールカードに
        // 偽の "✗ skipped" が一瞬表示されてしまった。
        out.push({ type: 'segment-end' });
        break;
      }
      default:
        break;
    }
    return out;
  };
}

export type { GoalSnapshotLike };

/** Drains a real agent stream into a neutral-event sink. （実際のエージェントのストリームを最後まで読み、中立イベントの受け口（sink）へ流す） */
// 【補足】`for await ... of` は AsyncIterable（非同期イテレーター）を 1 要素ずつ await しながら
// 回す構文。ストリームが終わる（ジェネレーターが return する）と Promise が解決する。
// コンテキスト無しの createEventMapper() を使うため、エラー整形などは既定動作になる。
export async function pumpServerStream(
  stream: AsyncIterable<ServerGeminiStreamEvent>,
  sink: (ev: OpenTuiStreamEvent) => void,
): Promise<void> {
  const map = createEventMapper();
  for await (const ev of stream) {
    for (const neutral of map(ev)) sink(neutral);
  }
}
