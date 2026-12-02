/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * History fold for the OpenTUI backend: reduces neutral stream events (the
 * `ui/model/streaming-model` union plus the local lossless extensions
 * `tool-args` / `tool-result` / `confirm` / `segment-end` / `image`) into
 * render-ready history items. Tool cards additionally carry args text and
 * the approval state (pending → approved/rejected).
 *
 * 日本語
 * OpenTUI バックエンド用の履歴畳み込み（fold）。中立なストリームイベント
 * （`ui/model/streaming-model` のユニオン型に、ローカルで追加した情報欠落の無い拡張
 * `tool-args` / `tool-result` / `confirm` / `segment-end` / `image` を加えたもの）を、
 * そのまま描画できる履歴アイテムへと集約（reduce）する。ツールカードはさらに引数テキストと
 * 承認状態（pending → approved/rejected）も保持する。
 *
 * 【補足】このファイルの役割:
 * - event-adapter.ts が core のストリームを OpenTuiStreamEvent に変換し、
 *   live-turn.ts（runTurn 内の `itemsRef.current = foldLiveEvent(...)`）や
 *   session-picker.tsx（セッション再開時のリプレイ）が foldLiveEvent() で 1 イベントずつ
 *   LiveHistoryItem[] に畳み込む。React の useReducer の reducer に近い純粋関数。
 * - 画面表示用の「ライブ」アイテムとは別に、ink 版 UI と共通の「正規（canonical）履歴」
 *   アイテム（../types.js の HistoryItem）も各アイテムに紐づけて保持する。これは
 *   チェックポイント保存（snapshotCanonicalHistory）や巻き戻し（rewindBoundaryHistory）、
 *   セッション再開で使われる。
 * - 主な公開関数: foldLiveEvent / settleOpenTools / rewindBoundaryHistory /
 *   snapshotCanonicalHistory / allocateCanonicalHistoryId。
 */

import type { HistoryItem } from '../model/streaming-model.js';
import type {
  GoalSnapshotLike,
  OpenTuiStreamEvent,
  SubagentSummary,
} from './event-adapter.js';
import type { TodoItem } from '../components/TodoDisplay.js';
import type { GoalLegacyCardData } from '../utils/goal-card-view.js';
import { MAX_INLINE_IMAGES_PER_ITEM } from '../utils/inline-image-parts.js';
import { stripSuppressOnRestore } from '../utils/resumeHistoryUtils.js';
import { isSyntheticHistoryItem } from '../utils/historyUtils.js';
import { ToolCallStatus } from '../types.js';
import type { AnsiToken } from '@qwen-code/qwen-code-core';
import type {
  ArenaAgentCardData,
  CompressionProps,
  HistoryItemInfo,
  HistoryItem as CanonicalHistoryItem,
  HistoryItemWithoutId as CanonicalHistoryItemWithoutId,
} from '../types.js';

// 【補足】ツール実行の承認状態。TypeScript の文字列リテラルのユニオン型で、
// Java の enum に近いが実体は単なる文字列。
export type ToolConfirmState = 'pending' | 'approved' | 'rejected';

// 【補足】Extract<HistoryItem, { kind: 'tool' }> は判別可能ユニオン（discriminated union）
// から kind が 'tool' の型だけを取り出すユーティリティ型。`&` で OpenTUI 固有の
// 追加フィールドを交差型（intersection）として足している（Java の継承に近い使い方）。
export type LiveToolItem = Extract<HistoryItem, { kind: 'tool' }> & {
  renderId?: string;
  args?: string;
  /** Real invocation description (scheduler's getDescription, ink
   * mapToDisplay parity) — takes precedence over the args-based fallback.
   * （実際の呼び出し説明。スケジューラの getDescription の結果で、ink の mapToDisplay と
   * 同等。引数ベースのフォールバック表示より優先される） */
  description?: string;
  detailedDisplay?: string;
  confirm?: ToolConfirmState;
  /** The scheduler reports the call as 'scheduled' — approved, but not
   * started because the batch still holds another approval. ink reads the
   * same status and draws its pending glyph instead of the executing one.
   * （スケジューラがこの呼び出しを 'scheduled' と報告している状態。承認済みだが、バッチ内に
   * まだ別の承認待ちがあるため開始されていない。ink も同じステータスを読み、実行中ではなく
   * 待機中のグリフを描く） */
  queued?: boolean;
  /** Structured FileDiff result: the card renders colored diff lines inline
   * (ink DiffResultRenderer parity) instead of the flattened output text.
   * （構造化された FileDiff 結果。カードは平坦化された出力テキストではなく、色付きの差分行を
   * インラインで描画する。ink の DiffResultRenderer と同等） */
  diff?: { fileDiff: string; fileName: string };
  /** Structured TodoWrite result: the card renders the status-icon list
   * (ink TodoDisplay parity) instead of the flattened output text.
   * （構造化された TodoWrite 結果。カードは平坦化された出力テキストではなく、ステータス
   * アイコン付きのリストを描画する。ink の TodoDisplay と同等） */
  todos?: TodoItem[];
  /** Structured AnsiOutputDisplay result: the card renders the styled token
   * grid (ink AnsiOutputText parity) instead of the color-stripped output.
   * （構造化された AnsiOutputDisplay 結果。カードは色を除去した出力ではなく、スタイル付き
   * トークンのグリッドを描画する。ink の AnsiOutputText と同等） */
  ansi?: {
    grid: AnsiToken[][];
    totalLines?: number;
    totalBytes?: number;
  };
  /** Structured subagent summary: the card renders ink's three coloured runs
   * (SubagentScrollbackSummary parity) instead of the flattened output.
   * （構造化されたサブエージェント要約。カードは平坦化された出力ではなく、ink と同じ 3 色の
   * 文字列の並びを描画する。SubagentScrollbackSummary と同等） */
  subagentSummary?: SubagentSummary;
  /** Vision-bridge egress disclosure (ink ToolMessage renders the notice
   * under the result): tells the user their image/prompt left the machine
   * via the vision model.
   * （Vision ブリッジによる外部送信の開示。ink の ToolMessage は結果の下にこの通知を描く。
   * ユーザーの画像/プロンプトが Vision モデル経由でマシンの外へ送られたことを伝える） */
  visionBridgeNotice?: string;
};

// 【補足】思考（thinking）ブロック。startedAt/durationMs は「Thought for Ns」のような
// 所要時間表示に使う（thinking-end イベントで durationMs を確定する）。
export type LiveThinkingItem = Extract<HistoryItem, { kind: 'thinking' }> & {
  startedAt?: number;
  durationMs?: number;
};

/** Inline image returned by the model (content part `inlineData`). （モデルが返したインライン画像。コンテンツパートの `inlineData`） */
export type LiveImageItem = {
  kind: 'image';
  id: string;
  mimeType: string;
  data: string;
};

/** Compression history row (ink HistoryItemCompression + CompressionMessage). （コンテキスト圧縮の履歴行。ink の HistoryItemCompression + CompressionMessage に相当） */
export type LiveCompactionItem = {
  kind: 'compaction';
  id: string;
  compression: CompressionProps;
};

/** Info notice row (ink HistoryItemInfo + InfoMessage: `●` + primary text). （情報通知の行。ink の HistoryItemInfo + InfoMessage に相当し、`●` + 主要色のテキスト） */
export type LiveInfoItem = {
  kind: 'info';
  id: string;
  text: string;
  presentation?: HistoryItemInfo['presentation'];
  historyIsSynthetic?: false;
};

/** Error notice row (ink HistoryItemError + ErrorMessage: `✕` + error color,
 * optional inline hint).
 * （エラー通知の行。ink の HistoryItemError + ErrorMessage に相当し、`✕` + エラー色、
 * 任意でインラインのヒント付き） */
export type LiveErrorItem = {
  kind: 'error';
  id: string;
  text: string;
  hint?: string;
};

/** Warning block (ink user_prompt_submit_blocked: no prefix, warning color). （警告ブロック。ink の user_prompt_submit_blocked に相当し、接頭辞なし・警告色） */
export type LiveWarningItem = {
  kind: 'warning';
  id: string;
  text: string;
};

/** Retry countdown (ink startRetryCountdown): two rows — the retry error
 * line (with the short-format countdown hint) and the `↻` countdown — both
 * recomputed from `startedAt`/`delayMs` every second until the delay
 * elapses.
 *
 * 日本語
 * リトライのカウントダウン（ink の startRetryCountdown）。2 行構成で、リトライのエラー行
 * （短い形式のカウントダウンのヒント付き）と `↻` のカウントダウン行。どちらも待ち時間が
 * 経過するまで毎秒 `startedAt`/`delayMs` から再計算される。
 * 【補足】LLM API がレート制限等で失敗したとき、core 側のリトライ処理が
 * retry-countdown イベントを送ってくる。 */
export type LiveRetryItem = {
  kind: 'retry';
  id: string;
  attempt: number;
  maxRetries: number;
  delayMs: number;
  startedAt: number;
  message?: string;
  /** Resolves the core delay promise early (ink skipRetryDelayRef). （core 側の待機 Promise を早期に解決する。ink の skipRetryDelayRef に相当） */
  skipDelay?: () => void;
  /** Continuation retries keep the failed attempt's streamed content. （継続リトライでは、失敗した試行でストリームされた内容を保持する） */
  isContinuation?: boolean;
};

/** Stop-hook system message (ink stop_hook_system_message:
 * `⎿ Stop says:` header + indented markdown body).
 * （Stop フックのシステムメッセージ。ink の stop_hook_system_message に相当し、
 * `⎿ Stop says:` の見出し + インデントされた Markdown 本文） */
export type LiveStopHookItem = {
  kind: 'stop-hook';
  id: string;
  message: string;
};

/** Away-summary recap (ink away_recap → AwayRecapMessage). （離席中の要約の振り返り。ink の away_recap → AwayRecapMessage に相当） */
export type LiveAwayRecapItem = {
  kind: 'away-recap';
  id: string;
  text: string;
};

/** User `!`-shell command row (ink user_shell → UserShellMessage). （ユーザーが `!` で実行したシェルコマンドの行。ink の user_shell → UserShellMessage に相当） */
export type LiveUserShellItem = {
  kind: 'user-shell';
  id: string;
  text: string;
};

/** Advisor review card (ink advisor → AdvisorMessage). （アドバイザーのレビューカード。ink の advisor → AdvisorMessage に相当） */
export type LiveAdvisorItem = {
  kind: 'advisor';
  id: string;
  text: string;
  model: string;
};

/** Arena agent card (ink arena_agent_complete → ArenaAgentCard). （Arena のエージェントカード。ink の arena_agent_complete → ArenaAgentCard に相当） */
export type LiveArenaAgentItem = {
  kind: 'arena-agent';
  id: string;
  agent: ArenaAgentCardData;
};

/** Arena session summary card (ink arena_session_complete →
 * ArenaSessionCard).
 * （Arena セッションの要約カード。ink の arena_session_complete → ArenaSessionCard に相当） */
export type LiveArenaSessionItem = {
  kind: 'arena-session';
  id: string;
  sessionStatus: string;
  task: string;
  totalDurationMs: number;
  agents: ArenaAgentCardData[];
};

/** Goal lifecycle card (ink goal_state → GoalStatusMessage/GoalStateCard).
 * `snapshot` is the v2 stream form; `legacy` is the /goal command's
 * goal_status kind form — both render through the describe* helpers.
 * （ゴールのライフサイクルカード。ink の goal_state → GoalStatusMessage/GoalStateCard に相当。
 * `snapshot` は v2 のストリーム形式、`legacy` は /goal コマンドの goal_status 種別の形式。
 * どちらも describe* ヘルパー経由で描画される） */
export type LiveGoalItem = {
  kind: 'goal';
  id: string;
  snapshot?: GoalSnapshotLike;
  cause?: string;
  legacy?: LiveGoalLegacyData;
};

/** Fields of an ink goal_status history item (kind form). （ink の goal_status 履歴アイテムのフィールド（kind 形式）） */
export type LiveGoalLegacyData = GoalLegacyCardData;

export type LiveAssistantItem = Extract<HistoryItem, { kind: 'assistant' }> & {
  /** When the block opened: the record's own time on a resume replay, the fold
   * time live. Rendered by `output.showTimestamps`.
   * （ブロックが開いた時刻。再開時のリプレイではレコード自身の時刻、ライブでは fold 時の時刻。
   * `output.showTimestamps` 設定で表示される） */
  timestamp?: number;
};

// 【補足】ライブ履歴アイテムの本体部分のユニオン型。共通の HistoryItem から
// tool/thinking/assistant/user を Exclude で除き、それぞれ OpenTUI 拡張版に差し替えた上で、
// OpenTUI 独自の種類（image, compaction, info, …）を追加している。
// kind フィールドで判別するので、switch (item.kind) で型が自動的に絞り込まれる。
type LiveHistoryItemData =
  | Exclude<
      HistoryItem,
      | { kind: 'tool' }
      | { kind: 'thinking' }
      | { kind: 'assistant' }
      | { kind: 'user' }
    >
  | (Extract<HistoryItem, { kind: 'user' }> & {
      recallText?: string;
    })
  | LiveAssistantItem
  | LiveThinkingItem
  | LiveToolItem
  | LiveImageItem
  | LiveCompactionItem
  | LiveInfoItem
  | LiveErrorItem
  | LiveWarningItem
  | LiveRetryItem
  | LiveStopHookItem
  | LiveAwayRecapItem
  | LiveUserShellItem
  | LiveAdvisorItem
  | LiveArenaAgentItem
  | LiveArenaSessionItem
  | LiveGoalItem;

// 【補足】全ライブ履歴アイテムに共通の「正規（canonical）履歴」関連フィールド:
// - historyId: 正規履歴アイテムの ID
// - canonicalHistoryItem: このライブ行に対応する ink 互換の正規履歴アイテム
// - canonicalOnly: 画面上は何も描かない、正規履歴保持専用のプレースホルダー行
// - canonicalPending: 正規アイテムがまだストリーム途中で確定していない
// - canonicalResponseEnded: segment-end でモデル応答の区切りが付いた最後の行
// - display: 再開時の折りたたみ表示などの表示制御情報
export type LiveHistoryItem = LiveHistoryItemData & {
  historyId?: number;
  canonicalHistoryItem?: CanonicalHistoryItem;
  canonicalOnly?: true;
  canonicalPending?: boolean;
  canonicalResponseEnded?: true;
  display?: CanonicalHistoryItem['display'];
};

// 【補足】ライブアイテムの一意 ID 生成用のモジュールスコープのカウンタ。
// nid('u') → 'u1', 'u2' … のように接頭辞付きの ID を返す。
let uid = 0;
const nid = (p: string) => `${p}${++uid}`;

// 【補足】同じ id のツールアイテムを末尾から探す（同じ callId が再表示される場合に
// 最新のカードを更新するため findLastIndex を使う）。
function findToolIndex(items: readonly LiveHistoryItem[], id: string): number {
  return items.findLastIndex((it) => it.kind === 'tool' && it.id === id);
}

/**
 * Pure fold: returns the next items array for one event (input is never
 * mutated). Unknown tool ids are ignored.
 *
 * 日本語
 * 純粋な畳み込み: 1 つのイベントに対して次の items 配列を返す（入力は決して変更しない）。
 * 未知のツール ID は無視される。
 *
 * 【補足】基本パターン:
 * - 先頭で `[...prev]` と浅いコピーを作り、要素を差し替えるときは
 *   `{ ...last, streaming: false }` のようにスプレッド構文で新しいオブジェクトを作る
 *   （イミュータブル更新。React が参照の変化で再描画を判断するため）。
 * - 「最後の要素がストリーミング中のアシスタント発話なら確定させてから新しい行を積む」
 *   処理が多くの case で繰り返される。
 * - 変化が無い場合は prev をそのまま返すことがあり、呼び出し側は参照比較で無変更を判定できる。
 * 正規履歴への反映は foldLiveEvent() → retainNativeCanonicalHistory() 側で行う。
 */
function foldLiveEventData(
  prev: readonly LiveHistoryItem[],
  ev: OpenTuiStreamEvent,
): readonly LiveHistoryItem[] {
  const items = [...prev];
  const last = items[items.length - 1];

  switch (ev.type) {
    // 【補足】ev.type による switch。OpenTuiStreamEvent は判別可能ユニオンなので、
    // 各 case の中では ev がその種類の型に絞り込まれる（Java の instanceof パターンに近い）。
    // 【補足】折りたたまれた履歴を展開する: 折りたたみ要約行を除き、
    // 「復元時に非表示」フラグを外す。
    case 'history-expanded':
      return items
        .filter((item) => item.display?.kind !== 'collapse-summary')
        .map(stripSuppressOnRestore);
    // 【補足】ユーザー発話。historyId が付いていれば同じ ID の既存行を更新（上書き）する。
    case 'user': {
      if (ev.historyId !== undefined) {
        const index = items.findIndex(
          (item) => item.kind === 'user' && item.historyId === ev.historyId,
        );
        const existing = items[index];
        if (existing?.kind === 'user') {
          items[index] = {
            ...existing,
            text: ev.text,
            recallText: ev.recallText,
            promptId: ev.promptId,
            sentToModel: ev.sentToModel,
          };
          return items;
        }
      }
      // Repeated echoes can collapse; distinct identified turns cannot.
      // 同じ内容のエコーが繰り返された場合はまとめてよいが、識別済みの別々のターンはまとめない。
      if (
        last?.kind === 'user' &&
        last.text === ev.text &&
        last.recallText === ev.recallText &&
        last.promptId === ev.promptId &&
        last.historyId === ev.historyId
      ) {
        return prev;
      }
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({
        kind: 'user',
        id: nid('u'),
        text: ev.text,
        ...(ev.recallText === undefined ? {} : { recallText: ev.recallText }),
        promptId: ev.promptId,
        sentToModel: ev.sentToModel,
        ...(ev.historyId === undefined ? {} : { historyId: ev.historyId }),
      });
      return items;
    }
    // 【補足】思考（thinking）のストリーム差分。未完了の thinking 行があれば追記し、
    // 無ければ新しい thinking 行を作る。
    case 'thinking': {
      if (last?.kind === 'thinking' && !last.done) {
        items[items.length - 1] = { ...last, text: last.text + ev.delta };
      } else {
        // A second thought burst after streamed content (the adapter resets
        // thoughtClosed for exactly this interleaving) settles the trailing
        // streaming assistant like every other push branch — `done` only
        // settles the last item, so the earlier block would stream forever.
        //
        // ストリームされた内容の後に来た 2 回目の思考の塊（アダプタはまさにこの交互の
        // 出現のために thoughtClosed をリセットする）は、他の push 分岐と同様に末尾の
        // ストリーミング中アシスタント行を確定させる。`done` は最後のアイテムしか
        // 確定させないため、そうしないと手前のブロックが永遠にストリーミング中のままになる。
        if (last?.kind === 'assistant' && last.streaming)
          items[items.length - 1] = { ...last, streaming: false };
        items.push({
          kind: 'thinking',
          id: nid('th'),
          text: ev.delta,
          done: false,
          startedAt: Date.now(),
        });
      }
      return items;
    }
    case 'thinking-end': {
      if (last?.kind === 'thinking' && !last.done)
        items[items.length - 1] = {
          ...last,
          done: true,
          durationMs: Date.now() - (last.startedAt ?? Date.now()),
        };
      return items;
    }
    // 【補足】アシスタント本文のストリーム差分（delta）。ストリーミング中の行に連結し、
    // 無ければ streaming: true の新しい行を作る。
    case 'text': {
      if (last?.kind === 'assistant' && last.streaming) {
        items[items.length - 1] = { ...last, text: last.text + ev.delta };
      } else {
        items.push({
          kind: 'assistant',
          id: nid('as'),
          text: ev.delta,
          streaming: true,
          timestamp: ev.timestamp ?? Date.now(),
        });
      }
      return items;
    }
    // 【補足】ツール実行開始。既に確認（confirm）カードがあればそれを再利用し、
    // 無ければ新しいツールカードを積む。同じ id の完了済みカードがある場合は
    // renderId を別に振り、React の key 衝突を避ける。
    case 'tool-start': {
      const i = findToolIndex(items, ev.id);
      if (i >= 0 && !(items[i] as LiveToolItem).done) {
        // A confirmation card for this call already exists → approved.
        // この呼び出しの確認カードが既に存在する → 承認されたとみなす。
        const t = items[i] as LiveToolItem;
        items[i] = {
          ...t,
          tool: ev.tool,
          title: ev.title,
          confirm: t.confirm === 'pending' ? 'approved' : t.confirm,
        };
        return items;
      }
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({
        kind: 'tool',
        id: ev.id,
        ...(i >= 0 ? { renderId: nid('tool-card') } : {}),
        tool: ev.tool,
        title: ev.title,
        output: '',
        done: false,
      });
      return items;
    }
    case 'tool-args': {
      const i = findToolIndex(items, ev.id);
      if (i >= 0) {
        const t = items[i] as LiveToolItem;
        items[i] = { ...t, args: ev.args };
      }
      return items;
    }
    case 'tool-description': {
      const i = findToolIndex(items, ev.id);
      if (i >= 0) {
        const t = items[i] as LiveToolItem;
        items[i] = { ...t, description: ev.description };
      }
      return items;
    }
    case 'tool-output':
    case 'tool-result': {
      const i = findToolIndex(items, ev.id);
      if (i >= 0) {
        const t = items[i] as LiveToolItem;
        const structured = ev.type === 'tool-result' ? ev : undefined;
        // Both events carry the whole display, so the card replaces rather than
        // accumulates — appending would paint the streamed snapshot twice. The
        // structured payloads replace for the same reason, and clearing them
        // matters: ToolCardBody prefers them over the text unconditionally, so
        // a shell run that streams ANSI and then trips binary detection would
        // otherwise freeze on the stale grid and never show the plain-text
        // notice that replaced it.
        //
        // どちらのイベントも表示内容の全体を運ぶので、カードは追記ではなく置換する。
        // 追記するとストリームされたスナップショットが二重に描かれる。構造化ペイロードも
        // 同じ理由で置換し、それらをクリアすることが重要である。ToolCardBody は無条件に
        // テキストよりそれらを優先するため、ANSI をストリームした後でバイナリ検出に
        // 引っかかったシェル実行は、クリアしないと古いグリッドのまま固まり、それに代わる
        // プレーンテキストの通知が表示されなくなる。
        const next: LiveToolItem = {
          ...t,
          output: ev.type === 'tool-output' ? ev.output : ev.display,
          diff: structured?.diff,
          todos: structured?.todos,
          ansi: structured?.ansi,
          subagentSummary: structured?.subagentSummary,
          detailedDisplay: structured?.detailedDisplay,
        };
        if (ev.type === 'tool-result' && ev.visionBridgeNotice) {
          next.visionBridgeNotice = ev.visionBridgeNotice;
        }
        items[i] = next;
      }
      return items;
    }
    // 【補足】ツール完了。成功/失敗と 1 行要約を記録する。
    case 'tool-end': {
      const i = findToolIndex(items, ev.id);
      if (i >= 0) {
        const t = items[i] as LiveToolItem;
        items[i] = {
          ...t,
          done: true,
          success: ev.success,
          summary: ev.summary,
        };
      }
      return items;
    }
    // 【補足】ツール実行の確認（承認）要求。既存カードがあれば pending にし、
    // 無ければ pending 状態の新しいカードを積む。
    case 'confirm': {
      const i = findToolIndex(items, ev.id);
      if (i >= 0 && !(items[i] as LiveToolItem).done) {
        const t = items[i] as LiveToolItem;
        items[i] = { ...t, title: ev.title, confirm: 'pending' };
        return items;
      }
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({
        kind: 'tool',
        id: ev.id,
        ...(i >= 0 ? { renderId: nid('tool-card') } : {}),
        tool: ev.tool,
        title: ev.title,
        output: '',
        done: false,
        confirm: 'pending',
      });
      return items;
    }
    case 'confirm-resolved': {
      const i = findToolIndex(items, ev.id);
      if (i >= 0) {
        const t = items[i] as LiveToolItem;
        // Every resolution clears 'pending' (transcript-view gates the
        // awaiting marker on it); the outcome only picks the recorded state.
        //
        // どの解決結果でも 'pending' を解除する（transcript-view は承認待ちマーカーの表示を
        // これで判定している）。結果はどの状態を記録するかを選ぶだけである。
        if (t.confirm === 'pending') {
          items[i] = { ...t, confirm: ev.outcome };
        }
      }
      return items;
    }
    case 'tool-queued': {
      const i = findToolIndex(items, ev.id);
      if (i >= 0) {
        const t = items[i] as LiveToolItem;
        items[i] = { ...t, queued: ev.queued };
      }
      return items;
    }
    // 【補足】バックグラウンドタスク（サブエージェント等）の進捗行。
    // task-progress では直近 3 行だけを保持する（slice(-2) + 新しい行）。
    case 'task-start':
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({
        kind: 'task',
        id: ev.id,
        name: ev.name,
        description: ev.description,
        progress: [],
      });
      return items;
    case 'task-progress': {
      const i = items.findIndex((it) => it.kind === 'task' && it.id === ev.id);
      if (i >= 0 && items[i].kind === 'task') {
        const t = items[i] as Extract<HistoryItem, { kind: 'task' }>;
        items[i] = { ...t, progress: [...t.progress.slice(-2), ev.line] };
      }
      return items;
    }
    case 'task-end': {
      // ink drops the roster row the moment a subagent turns terminal; the
      // tool card's own one-line summary is the only record left, so keeping
      // this card would print the same stats twice.
      //
      // ink はサブエージェントが終了状態になった瞬間に一覧の行を消す。残る記録はツールカード
      // 自身の 1 行要約だけなので、このカードを残すと同じ統計が二重に表示される。
      const i = items.findIndex((it) => it.kind === 'task' && it.id === ev.id);
      if (i >= 0) items.splice(i, 1);
      return items;
    }
    case 'image': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({
        kind: 'image',
        id: nid('img'),
        mimeType: ev.mimeType,
        data: ev.data,
      });
      return items;
    }
    case 'compaction': {
      items.push({
        kind: 'compaction',
        id: nid('cmp'),
        compression: ev.compression,
      });
      return items;
    }
    case 'info': {
      // ink parity: handleChatCompressionEvent flushes the buffered stream
      // content before addItem — settle a still-streaming assistant block.
      //
      // ink と同等の動作: handleChatCompressionEvent は addItem の前にバッファ済みの
      // ストリーム内容をフラッシュする。まだストリーミング中のアシスタントブロックを確定させる。
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({
        kind: 'info',
        id: nid('info'),
        text: ev.text,
        ...(ev.presentation ? { presentation: ev.presentation } : {}),
        ...(ev.historyIsSynthetic !== undefined
          ? { historyIsSynthetic: ev.historyIsSynthetic }
          : {}),
      });
      return items;
    }
    case 'error': {
      // ink handleErrorEvent clears the retry countdown before showing the
      // error item.
      //
      // ink の handleErrorEvent はエラーアイテムを表示する前にリトライのカウントダウンを消す。
      if (last?.kind === 'retry') items.pop();
      const afterRetry = items[items.length - 1];
      if (afterRetry?.kind === 'assistant' && afterRetry.streaming)
        items[items.length - 1] = { ...afterRetry, streaming: false };
      items.push({
        kind: 'error',
        id: nid('err'),
        text: ev.text,
        hint: ev.hint,
      });
      return items;
    }
    case 'warning': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({ kind: 'warning', id: nid('warn'), text: ev.text });
      return items;
    }
    case 'retry-countdown': {
      // ink parity: a fresh (non-continuation) retry discards the failed
      // attempt's pending content (discardBufferedStreamEvents +
      // setPendingAssistantItems([])); a continuation keeps it and appends.
      //
      // ink と同等の動作: 新規の（継続ではない）リトライは、失敗した試行の保留中の内容を破棄する
      // （discardBufferedStreamEvents + setPendingAssistantItems([])）。継続リトライは
      // それを保持して追記する。
      // 【補足】末尾から、ストリーミング中のアシスタント行と未完了のツール行を取り除く。
      if (!ev.isContinuation) {
        while (items.length > 0) {
          const tail = items[items.length - 1];
          if (tail?.kind === 'assistant' && tail.streaming) {
            items.pop();
            continue;
          }
          if (tail?.kind === 'tool' && !tail.done) {
            items.pop();
            continue;
          }
          break;
        }
      }
      // ink parity: startRetryCountdown overwrites the pending error item,
      // so the countdown's own error row supersedes a just-pushed error.
      //
      // ink と同等の動作: startRetryCountdown は保留中のエラーアイテムを上書きするので、
      // カウントダウン自身のエラー行が直前に積まれたエラーに取って代わる。
      if (items[items.length - 1]?.kind === 'error') items.pop();
      // ink startRetryCountdown restarts the countdown in place; the two
      // rows recompute from startedAt/delayMs on every render.
      //
      // ink の startRetryCountdown はカウントダウンをその場で再開する。2 つの行は
      // 描画のたびに startedAt/delayMs から再計算される。
      const retryLast = items[items.length - 1];
      if (retryLast?.kind === 'retry') {
        items[items.length - 1] = {
          ...retryLast,
          attempt: ev.attempt,
          maxRetries: ev.maxRetries,
          delayMs: ev.delayMs,
          message: ev.message,
          skipDelay: ev.skipDelay,
          isContinuation: ev.isContinuation,
          startedAt: Date.now(),
        };
        return items;
      }
      if (retryLast?.kind === 'assistant' && retryLast.streaming)
        items[items.length - 1] = { ...retryLast, streaming: false };
      items.push({
        kind: 'retry',
        id: nid('rtry'),
        attempt: ev.attempt,
        maxRetries: ev.maxRetries,
        delayMs: ev.delayMs,
        message: ev.message,
        skipDelay: ev.skipDelay,
        isContinuation: ev.isContinuation,
        startedAt: Date.now(),
      });
      return items;
    }
    case 'retry-countdown-clear': {
      // ink clearRetryCountdown: the retry attempt is starting now, so any
      // prior retry UI is stale.
      //
      // ink の clearRetryCountdown: リトライの試行が今まさに始まるので、それ以前の
      // リトライ UI は古くなっている。
      if (last?.kind === 'retry') items.pop();
      return items;
    }
    // 【補足】ゴール（/goal）カード。v2 のストリーム形式（goal）と、旧来の
    // goal_status 形式（goal-legacy）のどちらも kind: 'goal' の行として積む。
    case 'goal':
    case 'goal-legacy': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push(
        ev.type === 'goal'
          ? {
              kind: 'goal',
              id: nid('goal'),
              snapshot: ev.snapshot,
              cause: ev.cause,
            }
          : {
              kind: 'goal',
              id: nid('goal'),
              legacy: {
                kind: ev.kind,
                condition: ev.condition,
                iterations: ev.iterations,
                durationMs: ev.durationMs,
                lastReason: ev.lastReason,
              },
            },
      );
      return items;
    }
    case 'stop-hook-message': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({ kind: 'stop-hook', id: nid('shk'), message: ev.message });
      return items;
    }
    case 'away-recap': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({ kind: 'away-recap', id: nid('recap'), text: ev.text });
      return items;
    }
    case 'user-shell': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({ kind: 'user-shell', id: nid('ushl'), text: ev.text });
      return items;
    }
    case 'advisor': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({
        kind: 'advisor',
        id: nid('advisor'),
        text: ev.text,
        model: ev.model,
      });
      return items;
    }
    case 'arena-agent': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({ kind: 'arena-agent', id: nid('arena'), agent: ev.agent });
      return items;
    }
    case 'arena-session': {
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      items.push({
        kind: 'arena-session',
        id: nid('arena'),
        sessionStatus: ev.sessionStatus,
        task: ev.task,
        totalDurationMs: ev.totalDurationMs,
        agents: ev.agents,
      });
      return items;
    }
    case 'segment-end': {
      // Close the streaming assistant block only — tools keep running and
      // the turn stays in flight (`done` is the sole turn-end event).
      //
      // ストリーミング中のアシスタントブロックだけを閉じる。ツールは実行を続け、ターンも
      // 継続中のまま（ターン終了を表すイベントは `done` だけ）。
      if (last?.kind === 'assistant' && last.streaming)
        items[items.length - 1] = { ...last, streaming: false };
      return items;
    }
    case 'done': {
      // ink clears the retry countdown UI when the stream ends.
      // ink はストリーム終了時にリトライのカウントダウン UI を消す。
      // 【補足】ターン終了。未完了のツールを 'skipped' として確定させる。
      if (last?.kind === 'retry') items.pop();
      const afterRetry = items[items.length - 1];
      if (afterRetry?.kind === 'assistant' && afterRetry.streaming)
        items[items.length - 1] = { ...afterRetry, streaming: false };
      return settleOpenTools(items, 'skipped');
    }
    default:
      return items;
  }
}

/**
 * Closes anything still open: running tools and unresolved approvals cannot
 * outlive the stream that produced them (turn end, Esc interrupt, error).
 *
 * 日本語
 * まだ開いているものをすべて閉じる。実行中のツールや未解決の承認は、それを生んだ
 * ストリーム（ターン終了、Esc による中断、エラー）より長く残ってはならない。
 * 【補足】未完了のツールは完了扱いにし、success/summary が未設定なら false と引数 summary を入れ、
 * pending の承認は 'rejected' にする。変化が無ければ prev をそのまま返す（参照が同じ
 * なので React の再描画を避けられる）。fold の 'done'（summary = 'skipped'）のほか、
 * live-turn.ts の catch 節で Esc 中断（abort.signal.aborted）時にも
 * summary = 'interrupted' で呼ばれる。
 */
export function settleOpenTools(
  prev: LiveHistoryItem[],
  summary: string,
): LiveHistoryItem[] {
  let changed = false;
  const items = prev.map((it): LiveHistoryItem => {
    if (it.kind !== 'tool') return it;
    const t = it as LiveToolItem;
    if (t.done && t.confirm !== 'pending') return it;
    changed = true;
    return {
      ...t,
      done: true,
      success: t.success ?? false,
      summary: t.summary ?? summary,
      confirm: t.confirm === 'pending' ? 'rejected' : t.confirm,
    };
  });
  return changed ? items : prev;
}

// 【補足】ゴールカードの表示用ヘルパーを再エクスポートしている（呼び出し側が
// このモジュールからまとめて import できるようにするため）。`type` 付きの指定は
// 型のみのエクスポートで、実行時の JS には残らない。
export {
  describeGoalCard,
  describeLegacyGoalCard,
  type GoalCardColor,
  type GoalCardView,
  type LegacyGoalCardView,
} from '../utils/goal-card-view.js';

/** Snapshot-only rewind boundary: IDs remain positions in the full live list. （スナップショット専用の巻き戻し境界。ID はライブリスト全体での位置のまま） */
// 【補足】/rewind 用に、ライブ履歴から user 行と compaction 行だけを正規履歴形式に変換する。
// id には配列のインデックスを使う。opentui-app-shell.tsx の巻き戻し処理から呼ばれる。
// flatMap で「残す要素は 1 要素の配列、捨てる要素は空配列」を返してフィルタと変換を同時に行う。
export function rewindBoundaryHistory(
  items: readonly LiveHistoryItem[],
): CanonicalHistoryItem[] {
  return items.flatMap((item, id): CanonicalHistoryItem[] => {
    if (item.kind === 'user')
      return [
        {
          id,
          type: 'user',
          text: item.text,
          promptId: item.promptId,
          ...(item.canonicalHistoryItem?.type === 'user' &&
          item.canonicalHistoryItem.rewindId
            ? { rewindId: item.canonicalHistoryItem.rewindId }
            : {}),
          sentToModel: item.sentToModel,
          display: item.display,
        },
      ];
    if (item.kind === 'compaction')
      return [
        {
          id,
          type: 'compression',
          compression: item.compression,
          display: item.display,
        },
      ];
    return [];
  });
}

// 【補足】公開される fold の入口。live-turn.ts / session-picker.tsx から呼ばれる。
// 処理の分岐:
//   1. tool-history: core から届いた tool_group 正規アイテムを、callId が一致する
//      ツール行に紐づける。
//   2. canonical-history-replace: 同じ正規 ID に属する行をすべて取り除き、
//      event.events を再度 fold した結果で同じ位置に差し替える（再帰呼び出し）。
//   3. canonicalHistoryItem 付きのイベント（再開時のリプレイなど）: その正規アイテムに
//      属するブロックだけを fold し直して、元の位置に戻す。
//   4. それ以外（通常のライブストリーム）: foldLiveEventData() で表示を更新し、
//      retainNativeCanonicalHistory() で正規履歴アイテムを生成・更新する。
export function foldLiveEvent(
  prev: readonly LiveHistoryItem[],
  event: OpenTuiStreamEvent,
): readonly LiveHistoryItem[] {
  if (event.type === 'tool-history') {
    const callIds = new Set(event.item.tools.map((tool) => tool.callId));
    return prev.map((item) =>
      item.kind === 'tool' &&
      callIds.has(item.id) &&
      (!item.canonicalHistoryItem ||
        item.canonicalHistoryItem.id === event.item.id)
        ? {
            ...item,
            historyId: event.item.id,
            canonicalHistoryItem: event.item,
            canonicalPending: event.pending,
          }
        : item,
    );
  }
  if (event.type === 'canonical-history-replace') {
    const first = prev.findIndex(
      (item) => item.canonicalHistoryItem?.id === event.item.id,
    );
    const retained = prev.filter(
      (item) => item.canonicalHistoryItem?.id !== event.item.id,
    );
    let replacement: readonly LiveHistoryItem[] = [];
    for (const projected of event.events)
      replacement = foldLiveEvent(replacement, {
        ...projected,
        historyId: event.item.id,
        canonicalHistoryItem: event.item,
      });
    if (replacement.length === 0)
      replacement = foldLiveEvent([], {
        type: 'canonical-history',
        historyId: event.item.id,
        canonicalHistoryItem: event.item,
      });
    const index = first < 0 ? retained.length : first;
    return [
      ...retained.slice(0, index),
      ...replacement,
      ...retained.slice(index),
    ];
  }
  // 【補足】ここから分岐 3。外部から与えられた正規 ID と、ローカル採番（負の数）が
  // 衝突しないよう nextCanonicalId を調整する。直前のブロックと別の正規アイテムなら、
  // 先にストリーミング中の発話と思考を確定（segment-end / thinking-end）させてから扱う。
  const source = event.canonicalHistoryItem;
  if (source) {
    if (source.id <= nextCanonicalId) nextCanonicalId = source.id - 1;
    const previous =
      prev.at(-1)?.canonicalHistoryItem?.id === source.id
        ? prev
        : foldLiveEventData(foldLiveEventData(prev, { type: 'segment-end' }), {
            type: 'thinking-end',
          });
    const first = previous.findIndex(
      (item) => item.canonicalHistoryItem?.id === source.id,
    );
    const block = previous.filter(
      (item) => item.canonicalHistoryItem?.id === source.id,
    );
    const retained = previous.filter(
      (item) => item.canonicalHistoryItem?.id !== source.id,
    );
    const next =
      event.type === 'canonical-history'
        ? block.length
          ? block
          : [
              {
                kind: 'info' as const,
                id: nid('canonical'),
                text: '',
                canonicalOnly: true as const,
                ...(isSyntheticHistoryItem(source)
                  ? {}
                  : { historyIsSynthetic: false as const }),
              },
            ]
        : foldLiveEventData(block, event);
    const captured = next.map((item) => ({
      ...item,
      ...(item.kind === 'tool'
        ? { renderId: item.renderId ?? `history-${source.id}` }
        : {}),
      historyId: source.id,
      canonicalHistoryItem: source,
      ...(event.historyDisplay ? { display: event.historyDisplay } : {}),
    }));
    const index = first < 0 ? retained.length : first;
    return [...retained.slice(0, index), ...captured, ...retained.slice(index)];
  }
  // 【補足】ここから分岐 4。history-expanded の場合は、正規アイテム側からも
  // 「復元時に非表示」フラグを外す。historyId 付きイベントなら、変化した最後の行に
  // historyId と表示情報を付与する。
  const next = retainNativeCanonicalHistory(
    prev,
    foldLiveEventData(prev, event),
    event,
  );
  if (event.type === 'history-expanded')
    return next.map((item) => {
      const source = item.canonicalHistoryItem;
      if (!source) return item;
      const expanded = stripSuppressOnRestore(source);
      return expanded === source
        ? item
        : { ...item, canonicalHistoryItem: expanded };
    });
  if (event.historyId === undefined) return next;
  const changed = next.findLastIndex((item, index) => item !== prev[index]);
  if (changed < 0) return next;
  return next.map((item, index) =>
    index === changed
      ? {
          ...item,
          historyId: event.historyId,
          ...(event.historyDisplay ? { display: event.historyDisplay } : {}),
        }
      : item,
  );
}

// 【補足】チェックポイント（セッション保存）用に、ライブ履歴から正規履歴アイテムを
// 重複なく取り出す。正規アイテムを持たない行があれば例外にする（保存漏れを防ぐため）。
// live-turn.ts から呼ばれる。
export function snapshotCanonicalHistory(
  items: readonly LiveHistoryItem[],
): CanonicalHistoryItem[] {
  const seen = new Set<number>();
  const history: CanonicalHistoryItem[] = [];
  for (const item of items) {
    // Countdown and running background-task cards are not committed history.
    // カウントダウンや実行中のバックグラウンドタスクのカードは、確定した履歴ではない。
    if (item.kind === 'retry' || item.kind === 'task') continue;
    const source = item.canonicalHistoryItem;
    if (!source)
      throw new Error(`Checkpoint history missing canonical ${item.kind}`);
    if (seen.has(source.id)) continue;
    seen.add(source.id);
    history.push(source);
  }
  return history;
}

// 【補足】ローカルで採番する正規履歴 ID。0 から負の方向に -1, -2, … と減らしていくことで、
// core / 再開データ由来の正の ID と衝突しないようにしている。
let nextCanonicalId = 0;

// 【補足】新しい正規履歴 ID を払い出す。items 内に既存の ID があれば、それより小さい値に
// なるよう調整してから 1 つ減らした値を返す。live-session.ts / event-adapter.ts /
// live-turn.ts から呼ばれる。
export function allocateCanonicalHistoryId(
  items: readonly LiveHistoryItem[] = [],
): number {
  for (const item of items) {
    const id = item.canonicalHistoryItem?.id ?? item.historyId;
    if (id !== undefined && id <= nextCanonicalId) nextCanonicalId = id - 1;
  }
  return --nextCanonicalId;
}

// 【補足】通常のライブイベントに対して、変化した行（targetIndex）に対応する ink 互換の
// 正規履歴アイテムを生成・更新する。
// - stamp(): 既存の ID、イベントの historyId、新規採番の順で ID を決めて付与する。
// - continuation: 現在のターン内で既にモデルの本文/画像が出ていれば、続きの本文は
//   'gemini_content'（続き）型、そうでなければ 'gemini'（先頭）型にする。
// - pending: ストリーミング途中で正規アイテムがまだ確定していないことを示す。
// 最後に、全行を走査して正規アイテムの差し替えと canonicalPending の解除を行う。
// segment-end のときは最後の行に canonicalResponseEnded を立て、次の応答を新しい
// ターンの先頭として扱えるようにする。
function retainNativeCanonicalHistory(
  prev: readonly LiveHistoryItem[],
  next: readonly LiveHistoryItem[],
  event: OpenTuiStreamEvent,
): readonly LiveHistoryItem[] {
  if (next === prev) return prev;
  const targetIndex = next.findLastIndex((item, index) => item !== prev[index]);
  let source: CanonicalHistoryItem | undefined;
  let pending = false;
  const target = next[targetIndex];
  const existing = target?.canonicalHistoryItem;
  const stamp = (
    item: CanonicalHistoryItemWithoutId,
  ): CanonicalHistoryItem => ({
    ...item,
    id: existing?.id ?? event.historyId ?? allocateCanonicalHistoryId(next),
  });
  const turnStart = prev.findLastIndex((item) => item.kind === 'user');
  const responseEnd = prev.findLastIndex((item) => item.canonicalResponseEnded);
  const turn = prev.slice(Math.max(0, turnStart, responseEnd + 1));
  const continuation = turn.some((item) => {
    const source = item.canonicalHistoryItem;
    return (
      (source?.type === 'gemini' || source?.type === 'gemini_content') &&
      Boolean(
        source.text.trim() || source.images?.length || source.omittedImageCount,
      )
    );
  });
  switch (event.type) {
    case 'user':
      source = stamp({
        type: 'user',
        text: event.text,
        promptId: event.promptId,
        sentToModel: event.sentToModel,
      });
      break;
    case 'text': {
      if (target?.kind !== 'assistant') break;
      const previousText =
        existing?.type === 'gemini' || existing?.type === 'gemini_content'
          ? existing.text
          : '';
      // 【補足】先頭の空行は正規履歴に残さない。
      const text = (previousText + event.delta).replace(
        /^(?:[ \t]*\r?\n)+/,
        '',
      );
      const type =
        existing?.type === 'gemini' || existing?.type === 'gemini_content'
          ? existing.type
          : continuation
            ? 'gemini_content'
            : 'gemini';
      source = stamp(
        type === 'gemini'
          ? {
              type,
              text,
              timestamp:
                existing?.type === 'gemini'
                  ? existing.timestamp
                  : target.timestamp,
            }
          : { type, text },
      );
      pending = true;
      break;
    }
    case 'thinking': {
      if (target?.kind !== 'thinking') break;
      const text = (
        (existing?.type === 'gemini_thought' ? existing.text : '') + event.delta
      ).replace(/^(?:[ \t]*\r?\n)+/, '');
      source = stamp({ type: 'gemini_thought', text, durationMs: 0 });
      pending = true;
      break;
    }
    case 'thinking-end':
      if (target?.kind === 'thinking' && existing?.type === 'gemini_thought') {
        source = { ...existing, durationMs: target.durationMs };
      }
      break;
    case 'tool-end': {
      if (
        target?.kind !== 'tool' ||
        !target.canonicalPending ||
        existing?.type !== 'tool_group'
      )
        break;
      // 【補足】tool_group 内の該当ツールの状態を成功/取り消し/エラーに更新し、
      // 全ツールが終端状態になるまで pending を維持する。
      const terminal = [
        ToolCallStatus.Success,
        ToolCallStatus.Error,
        ToolCallStatus.Canceled,
      ];
      const tools = existing.tools.map((tool) =>
        tool.callId !== event.id || terminal.includes(tool.status)
          ? tool
          : {
              ...tool,
              status: event.success
                ? ToolCallStatus.Success
                : event.summary === 'cancelled'
                  ? ToolCallStatus.Canceled
                  : ToolCallStatus.Error,
            },
      );
      source = { ...existing, tools };
      pending = tools.some((tool) => !terminal.includes(tool.status));
      break;
    }
    case 'image': {
      // 【補足】1 アイテムあたりのインライン画像数の上限（MAX_INLINE_IMAGES_PER_ITEM）を
      // 超えた分は画像本体を保持せず、omittedImageCount（省略枚数）として数えるだけにする。
      const seen = new Set<number>();
      let displayed = 0;
      for (const item of turn) {
        const source = item.canonicalHistoryItem;
        if (!source || seen.has(source.id)) continue;
        seen.add(source.id);
        if (source.type === 'gemini' || source.type === 'gemini_content')
          displayed += source.images?.length ?? 0;
      }
      const previous = prev.at(-1)?.canonicalHistoryItem;
      if (
        displayed >= MAX_INLINE_IMAGES_PER_ITEM &&
        (previous?.type === 'gemini' || previous?.type === 'gemini_content') &&
        previous.omittedImageCount &&
        !previous.text &&
        !previous.images?.length
      ) {
        source = {
          ...previous,
          omittedImageCount: previous.omittedImageCount + 1,
        };
      } else {
        const body =
          displayed < MAX_INLINE_IMAGES_PER_ITEM
            ? { images: [{ mimeType: event.mimeType, data: event.data }] }
            : { omittedImageCount: 1 };
        source = stamp(
          continuation
            ? { type: 'gemini_content', text: '', ...body }
            : { type: 'gemini', text: '', timestamp: Date.now(), ...body },
        );
      }
      pending = true;
      break;
    }
    case 'info':
      source = stamp({ type: 'info', text: event.text });
      break;
    case 'error':
      source = stamp({ type: 'error', text: event.text, hint: event.hint });
      break;
    case 'warning':
      source = stamp({ type: 'warning', text: event.text });
      break;
    case 'compaction':
      source = stamp({ type: 'compression', compression: event.compression });
      break;
    case 'stop-hook-message':
      source = stamp({
        type: 'stop_hook_system_message',
        message: event.message,
      });
      break;
    case 'away-recap':
      source = stamp({ type: 'away_recap', text: event.text });
      break;
    case 'user-shell':
      source = stamp({ type: 'user_shell', text: event.text });
      break;
    case 'advisor':
      source = stamp({ type: 'advisor', text: event.text, model: event.model });
      break;
    case 'arena-agent':
      source = stamp({ type: 'arena_agent_complete', agent: event.agent });
      break;
    case 'arena-session':
      source = stamp({
        type: 'arena_session_complete',
        sessionStatus: event.sessionStatus,
        task: event.task,
        totalDurationMs: event.totalDurationMs,
        agents: event.agents,
      });
      break;
    default:
      break;
  }
  const retained = next.map((item, index) => {
    const sameSource = source && item.canonicalHistoryItem?.id === source.id;
    if (source && (index === targetIndex || sameSource)) {
      return {
        ...item,
        canonicalHistoryItem: source,
        canonicalPending: pending,
      };
    }
    const canonical = item.canonicalHistoryItem;
    if (
      item.canonicalPending &&
      (canonical?.type === 'gemini' || canonical?.type === 'gemini_content') &&
      !canonical.text.trim() &&
      !canonical.images?.length &&
      !canonical.omittedImageCount
    )
      return { ...item, canonicalPending: true };
    if (
      item.canonicalPending &&
      item.kind === 'thinking' &&
      item.done &&
      canonical?.type === 'gemini_thought'
    )
      return {
        ...item,
        canonicalHistoryItem: { ...canonical, durationMs: item.durationMs },
        canonicalPending: false,
      };
    if (
      item.canonicalPending &&
      ((item.kind === 'assistant' && !item.streaming) ||
        (item.kind === 'thinking' && item.done) ||
        (item.kind === 'image' && event.type !== 'image'))
    )
      return { ...item, canonicalPending: false };
    return item;
  });
  if (event.type === 'segment-end' && retained.length > 0)
    return retained.map((item, index) =>
      index === retained.length - 1
        ? { ...item, canonicalResponseEnded: true }
        : item,
    );
  return retained;
}
