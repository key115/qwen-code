/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LiveAgentPanel（入力欄の下に出る実行中サブエージェント一覧）の
// 「どの行を表示するか」「何行まで表示するか」「パネルの高さが変わったか」を判定する純粋関数・定数群。
// 描画側とキーボード操作側で同じ判定を共有しないと、選択インデックスが画面上の行とずれるため、
// ここに一元化されている。主な利用箇所:
//   - packages/cli/src/ui/components/background-view/LiveAgentPanel.tsx（行の表示判定・最大行数）
//   - packages/cli/src/ui/components/InputPrompt.tsx（パネルフォーカス時のキーボード選択対象）
//   - packages/cli/src/ui/layouts/DefaultAppLayout.tsx（VP モードの maxRows）
//   - packages/cli/src/ui/AppContainer.tsx（getLiveAgentPanelLayoutKey で高さ再計測のトリガー）
//   - packages/cli/src/ui/components/agent-view/AgentTabBar.tsx（パネル表示中かどうかの判定）

// 【補足】`import type` は型情報だけを取り込む構文で、コンパイル後の JS からは消える
// （実行時の依存にならない）。Java の import と違い、値の import と型の import を区別できる。
import type {
  AgentDialogEntry,
  DialogEntry,
} from '../../hooks/useBackgroundTaskView.js';

// Keep this shared with keyboard focus gates: anything counted here
// must be something the live panel can actually render.
//
// 日本語
// キーボードフォーカスの判定（focus gate）と共有し続けること。ここで数えるものは、
// ライブパネルが実際に描画できるものでなければならない。
// 【補足】終了したエージェントの行を、終了時刻（endTime）から何ミリ秒（8 秒）表示し続けるか。
export const TERMINAL_VISIBLE_MS = 8000;

// Row budget the panel renders (it windows to the LAST rows of its
// display-ordered list when the roster outgrows this). Shared with the
// composer's panel-focus keyboard handler, which slices its candidate
// list by the same amount so `livePanelSelectedIndex` always addresses
// a row that is actually on screen. No caller overrides the panel's
// `maxRows` prop today; if one ever does, it must thread the same value
// to the keyboard handler.
//
// 日本語
// パネルが描画する行数の上限（一覧がこれを超えると、表示順に並べたリストの「末尾」の行だけを
// 表示するウィンドウ処理をする）。コンポーザー（入力欄）のパネルフォーカス用キーボードハンドラとも
// 共有しており、そちらも候補リストを同じ数で切り出すので、`livePanelSelectedIndex` は常に
// 実際に画面に出ている行を指す。現在、パネルの `maxRows` prop を上書きする呼び出し元は無い。
// もし上書きするなら、同じ値をキーボードハンドラにも渡さなければならない。
export const LIVE_AGENT_PANEL_MAX_ROWS = 12;

// VP (virtualized-viewport) mode shares the terminal height with the
// conversation, so the panel uses a height-aware cap (tighter than the
// non-VP budget) to leave room for history. Referenced by both
// DefaultAppLayout (the rendered `maxRows`) and InputPrompt (the keyboard
// candidate window) so the two stay in lockstep — see
// LIVE_AGENT_PANEL_MAX_ROWS's note on the shared-window contract.
//
// Clamped to [3, 5]: at least 3 rows so the panel is useful on short
// terminals, at most 5 on tall ones.
//
// 日本語
// VP（virtualized-viewport、仮想化ビューポート）モードではターミナルの高さを会話履歴と共有するので、
// パネルは高さに応じた上限（非 VP 時の上限より厳しい）を使い、履歴の表示領域を残す。
// DefaultAppLayout（描画する `maxRows`）と InputPrompt（キーボードの候補ウィンドウ）の両方から
// 参照され、両者が常に一致するようにしている。ウィンドウ共有の約束事については
// LIVE_AGENT_PANEL_MAX_ROWS の注記を参照。
//
// [3, 5] の範囲に収める: 低いターミナルでもパネルが役立つよう最低 3 行、高いターミナルでも最大 5 行。
// 【補足】ターミナル 10 行ごとにパネル 1 行を割り当てる（例: 高さ 40 → 4 行、高さ 20 → 3 行）。
const LIVE_AGENT_PANEL_VP_ROWS_PER_ROW = 10;
const LIVE_AGENT_PANEL_VP_MIN_ROWS = 3;
const LIVE_AGENT_PANEL_VP_MAX_ROWS_CAP = 5;

// 【補足】VP モード時のパネル最大行数を計算する。高さが NaN/Infinity/0 以下など不正な値なら
// 最小値 3 を返す。DefaultAppLayout.tsx と InputPrompt.tsx から呼ばれる。
export function getLiveAgentPanelVpMaxRows(terminalHeight: number): number {
  if (!Number.isFinite(terminalHeight) || terminalHeight <= 0) {
    return LIVE_AGENT_PANEL_VP_MIN_ROWS;
  }
  return Math.max(
    LIVE_AGENT_PANEL_VP_MIN_ROWS,
    Math.min(
      LIVE_AGENT_PANEL_VP_MAX_ROWS_CAP,
      Math.floor(terminalHeight / LIVE_AGENT_PANEL_VP_ROWS_PER_ROW),
    ),
  );
}

// 【補足】エントリがライブパネルに表示されるべきかを判定する型ガード（type guard）。
// 条件: kind が 'agent' で、実行中（running）か一時停止（paused）なら常に表示。
// 終了済みなら endTime から TERMINAL_VISIBLE_MS 以内の間だけ表示（endTime 不明なら非表示）。
// 戻り値型 `entry is AgentDialogEntry` により、true のとき呼び出し側で entry を
// AgentDialogEntry として扱える（filter に渡すと結果配列の型も絞り込まれる）。
export function isLiveAgentPanelVisibleEntry(
  entry: DialogEntry,
  nowMs: number,
): entry is AgentDialogEntry {
  if (entry.kind !== 'agent') return false;
  if (entry.status === 'running' || entry.status === 'paused') return true;
  if (entry.endTime === undefined) return false;
  return nowMs - entry.endTime <= TERMINAL_VISIBLE_MS;
}

/**
 * A stable signature of everything that changes the LiveAgentPanel's
 * **height** (and therefore the controls footprint that AppContainer reserves
 * via `availableTerminalHeight`).
 *
 * The panel renders only agent-kind entries; their count and status
 * (running / paused / terminal) drive the row count + the "N more above"
 * overflow line, and the focus flag adds a navigation-hint row. Crucially the
 * panel's per-second elapsed-time tick (`LiveAgentPanel`'s internal `setNow`)
 * does NOT flow through the roster, so this key stays stable across those
 * ticks — only genuine roster growth/shrink or focus changes alter it.
 *
 * AppContainer feeds this key into its `controlsHeight` measurement effect so
 * the footer is re-measured exactly when the panel can grow. Without it, an
 * agent launching grows the panel below the composer but `controlsHeight`
 * stays stale, `availableTerminalHeight` is left too large, the pending region
 * overflows the terminal, and (in non-VP mode) every repaint forces the
 * terminal back to the bottom with a flicker.
 *
 * Time-based eviction (a finished agent's row disappearing after 8s) only
 * SHRINKS the panel and is intentionally not captured here — a stale, slightly
 * too-large reservation over-clips the pending region, which is the safe
 * direction (no overflow).
 *
 * 日本語
 * LiveAgentPanel の **高さ**（したがって AppContainer が `availableTerminalHeight` 経由で
 * 確保する操作領域の大きさ）を変えるすべての要素を表す、安定したシグネチャ文字列。
 *
 * パネルは kind が agent のエントリだけを描画する。その件数とステータス
 * （running / paused / 終了済み）が行数と「N more above」のはみ出し行を決め、フォーカスフラグは
 * 操作ヒントの行を 1 行追加する。重要なのは、パネルの毎秒の経過時間更新（`LiveAgentPanel` 内部の
 * `setNow`）は一覧（roster）を経由しないので、このキーはその更新をまたいでも変わらないこと。
 * キーが変わるのは、一覧が実際に増減したときかフォーカスが変わったときだけ。
 *
 * AppContainer はこのキーを `controlsHeight` の計測 effect に渡し、パネルが大きくなり得る
 * タイミングでちょうどフッターを再計測する。これが無いと、エージェント起動でコンポーザーの下の
 * パネルが伸びても `controlsHeight` が古いままで、`availableTerminalHeight` が大きすぎる値に
 * 残り、保留中（pending）領域がターミナルからはみ出し、（非 VP モードでは）再描画のたびに
 * ターミナルが最下部へ戻されてちらつく。
 *
 * 時間経過による削除（終了したエージェントの行が 8 秒後に消える）はパネルを「縮める」だけなので、
 * 意図的にここでは扱わない。古くてやや大きすぎる確保は保留中領域を余分に切り詰めるだけで、
 * これは安全な側（はみ出さない）の誤差である。
 *
 * 【補足】例: フォーカス中で 2 エージェントなら 'f|id1:running|id2:completed' のような文字列になる。
 * AppContainer.tsx の useLayoutEffect の依存配列に文字列を渡すことで、配列やオブジェクトの参照が毎回変わっても
 * 中身が同じなら effect が再実行されないようにしている。
 */
export function getLiveAgentPanelLayoutKey(
  entries: readonly DialogEntry[],
  livePanelFocused: boolean,
): string {
  let key = livePanelFocused ? 'f' : '_';
  for (const entry of entries) {
    if (entry.kind !== 'agent') continue;
    // `id` is the canonical registry key; `agentId` is a @deprecated synonym.
    // `id` がレジストリの正式なキー。`agentId` は非推奨（@deprecated）の別名。
    key += `|${entry.id}:${entry.status}`;
  }
  return key;
}
