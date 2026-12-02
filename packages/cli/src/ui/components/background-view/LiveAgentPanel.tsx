/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * LiveAgentPanel — always-on bottom-of-screen roster of running subagents.
 *
 * Mirrors Claude Code's CoordinatorTaskPanel ("Renders below the prompt
 * input footer whenever local_agent tasks exist") — borderless rows of
 * `status · name · activity · elapsed` so the panel sits lightly above
 * the composer rather than competing with it for vertical space. The
 * heavier bordered look stays with `BackgroundTasksDialog`, the
 * Down-arrow detail view that handles selection, cancel, and resume.
 *
 * Replaces the inline `AgentExecutionDisplay` frame for live updates —
 * that frame mutated on every tool-call and caused scrollback repaint
 * flicker once the tool list grew past the terminal height. The panel
 * sits outside `<Static>` so updates never disturb committed history,
 * and the same per-agent registry already powers the footer pill and
 * the dialog, so the three views never drift.
 *
 * Scope: read-only display. Cancel / detail / approval routing all stay
 * with the existing pill+dialog (Down arrow → BackgroundTasksDialog) so
 * this panel never competes for keyboard input.
 *
 * 日本語
 * LiveAgentPanel — 画面下部に常時表示される、実行中サブエージェント（subagent）の一覧。
 *
 * Claude Code の CoordinatorTaskPanel（「local_agent タスクがあればプロンプト入力欄のフッターの
 * 下に描画する」）を模したもので、`ステータス · 名前 · 現在の活動 · 経過時間` を枠線なしの行で
 * 並べる。これによりパネルはコンポーザー（入力欄）の上に軽く乗る形になり、縦方向のスペースを
 * 奪い合わない。枠線付きの重い見た目は、選択・キャンセル・再開を扱う ↓ キーの詳細ビュー
 * `BackgroundTasksDialog` 側に残している。
 *
 * ライブ更新用だったインラインの `AgentExecutionDisplay` 枠を置き換える。あの枠はツール呼び出し
 * のたびに内容が変わり、ツール一覧がターミナルの高さを超えるとスクロールバックの再描画で
 * ちらつきが起きていた。このパネルは `<Static>` の外に置かれるので、更新が確定済みの履歴を
 * 乱すことはない。また、フッターの pill とダイアログを動かしているのと同じエージェント単位の
 * レジストリを使うので、3 つの表示が食い違うことはない。
 *
 * 範囲: 読み取り専用の表示。キャンセル / 詳細 / 承認の振り分けはすべて既存の pill + ダイアログ
 * （↓ キー → BackgroundTasksDialog）に任せ、このパネルがキーボード入力を奪い合わないようにしている。
 *
 * 【補足】このファイルの役割: 上記パネルの React（Ink）コンポーネント。
 * packages/cli/src/ui/layouts/DefaultAppLayout.tsx から描画される。
 * 【注意: 実装との差異】「読み取り専用」「キーボード入力を奪い合わない」とあるが、現在は
 * livePanelFocused / livePanelSelectedIndex による行選択表示（▸）と操作ヒントの行を持つ。
 * ただしキー入力の処理自体はこのファイルではなく InputPrompt.tsx 側で行われている。
 */

import type React from 'react';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import { DEFAULT_BUILTIN_SUBAGENT_TYPE as CORE_DEFAULT_SUBAGENT_TYPE } from '@qwen-code/qwen-code-core/subagents/builtin-agents.js';
import { localizeToolDisplayName, t } from '../../../i18n/index.js';
import {
  useBackgroundTaskViewActions,
  useBackgroundTaskViewState,
} from '../../contexts/BackgroundTaskViewContext.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { theme } from '../../semantic-colors.js';
import { formatDuration, formatTokenCount } from '../../utils/formatters.js';
import {
  escapeAnsiCtrlCodes,
  sanitizeMultilineForDisplay,
} from '../../utils/textUtils.js';
import { TOOL_DISPLAY_BY_NAME } from '../../utils/tool-display-map.js';
import type {
  AgentDialogEntry,
  DialogEntry,
} from '../../hooks/useBackgroundTaskView.js';
import {
  isLiveAgentPanelVisibleEntry,
  LIVE_AGENT_PANEL_MAX_ROWS,
} from './liveAgentPanelVisibility.js';
import {
  type AgentTreeInfo,
  computeAgentTreeInfo,
  panelDisplayOrder,
  statusGlyph,
  treeRowPrefix,
} from './agent-forest.js';

interface LiveAgentPanelProps {
  /**
   * Maximum agent rows to render. The panel windows from the most recent
   * launches downward when the list outgrows the budget — matches the
   * BackgroundTasksDialog list-mode windowing convention.
   *
   * 日本語
   * 描画するエージェント行の最大数。一覧がこの上限を超えると、直近に起動したものから下方向に
   * 窓（ウィンドウ）を切って表示する。BackgroundTasksDialog の一覧モードのウィンドウ処理と同じ慣例。
   * 【補足】実装上は表示順（古い順）リストの末尾 maxRows 件、つまり新しい方を表示する。
   */
  maxRows?: number;
  /**
   * Outer width budget so the panel respects the layout's main-area
   * width when the terminal is narrow. Optional — caller defaults to
   * the layout width when omitted.
   *
   * 日本語
   * 外側の幅の上限。ターミナルが狭いときに、パネルがレイアウトのメイン領域の幅に収まるようにする。
   * 省略可能で、省略時は呼び出し元がレイアウト幅を既定値として使う。
   */
  width?: number;
}

// Sourced from liveAgentPanelVisibility so the composer's panel-focus
// keyboard handler windows its candidate list identically — see the
// constant's doc for the lockstep contract.
// liveAgentPanelVisibility から取得しているので、コンポーザーのパネルフォーカス用キーボード
// ハンドラも候補リストを同じように切り出す。常に一致させる約束事については定数の説明を参照。
const DEFAULT_MAX_ROWS = LIVE_AGENT_PANEL_MAX_ROWS;
// Re-export under a panel-local alias so the source of truth stays
// in `subagents/builtin-agents.ts` (a backend rename of the default
// type would otherwise silently re-introduce the redundant
// `general-purpose:` prefix on every row). Specialized subagents
// (other builtins or user-authored types) still get their type
// rendered as a bold anchor.
//
// 日本語
// パネル内で使う別名として再エクスポートし、正（source of truth）は
// `subagents/builtin-agents.ts` に置いたままにする（そうしないと、バックエンド側で既定タイプの
// 名前が変わったときに、すべての行に冗長な `general-purpose:` プレフィックスが黙って復活してしまう）。
// 特化したサブエージェント（他の組み込みタイプやユーザー定義タイプ）は、引き続きタイプ名が太字で表示される。
// 【補足】実際には export していない（モジュール内の定数として別名を付けているだけ）。
const DEFAULT_SUBAGENT_TYPE = CORE_DEFAULT_SUBAGENT_TYPE;

// 【補足】パネル内部で使う行データの型。AgentDialogEntry に expired / synthesized を足した
// 交差型（intersection type、`A & B`）。Java の継承に近いが、型を合成するだけで実体のクラスは無い。
type LivePanelEntry = AgentDialogEntry & {
  /** True when the row is past its terminal-visibility window. （終了後の表示期間を過ぎた行なら true） */
  expired: boolean;
  /**
   * True when the row was synthesized because the registry forgot
   * the entry — we know the agent is no longer running but NOT
   * whether it succeeded, failed, or was cancelled (foreground
   * subagents don't transition through `complete`/`fail`/`cancel`
   * before `unregisterForeground`). Renders with a neutral glyph
   * and color so the panel never claims a green ✔ on a run that
   * the user just saw fail in the inline tool result.
   *
   * 日本語
   * レジストリがエントリを忘れた（削除した）ために合成された行なら true。エージェントがもう
   * 実行中でないことは分かるが、成功・失敗・キャンセルのどれだったかは分からない（フォアグラウンドの
   * サブエージェントは `unregisterForeground` の前に `complete`/`fail`/`cancel` を経由しない）。
   * 中立的なグリフと色で描画し、ユーザーがインラインのツール結果で失敗を見たばかりの実行に
   * 対して、パネルが緑の ✔ を表示してしまうことがないようにする。
   */
  synthesized?: boolean;
};

// 【補足】DialogEntry（agent/shell/monitor/workflow/dream のユニオン型）から agent だけを取り出す型ガード。
function isAgentEntry(entry: DialogEntry): entry is AgentDialogEntry {
  return entry.kind === 'agent';
}

// Glyph vocabulary lives in agent-forest's statusGlyph (shared with the
// dialog's Sub-agents roster so the two surfaces can't drift); this adds
// the panel's color mapping plus the synthesized-row special case on top.
//
// 日本語
// グリフ（記号）の対応は agent-forest の statusGlyph にある（ダイアログの Sub-agents 一覧と
// 共有し、2 つの表示が食い違わないようにするため）。ここではその上に、パネル用の色の対応と、
// 合成された行（synthesized）の特別扱いを追加する。
function statusIcon(entry: AgentDialogEntry & { synthesized?: boolean }): {
  glyph: string;
  color: string;
} {
  if (entry.synthesized) {
    // Outcome unknown — registry forgot the entry without going
    // through complete / fail / cancel. Use a neutral marker so
    // we don't lie about success.
    // 結果は不明 — レジストリが complete / fail / cancel を経ずにエントリを忘れた。
    // 成功と偽らないよう中立的なマーカーを使う。
    return { glyph: '·', color: theme.text.secondary };
  }
  const glyph = statusGlyph(entry.status);
  switch (entry.status) {
    case 'running':
    case 'paused':
    case 'cancelled':
      return { glyph, color: theme.status.warning };
    case 'completed':
      return { glyph, color: theme.status.success };
    case 'failed':
      return { glyph, color: theme.status.error };
    default:
      return { glyph, color: theme.text.secondary };
  }
}

// 【補足】ツール呼び出しの表示ラベルを作る。内部ツール名を表示名（TOOL_DISPLAY_BY_NAME）に
// 変換・多言語化し、説明文の改行を空白 1 つにまとめて「表示名 説明」の形にする。
function toolCallLabel(call: { name: string; description?: string }): string {
  const display = localizeToolDisplayName(
    TOOL_DISPLAY_BY_NAME[call.name] ?? call.name,
  );
  const desc = call.description?.replace(/\s*\n\s*/g, ' ').trim();
  return desc ? `${display} ${desc}` : display;
}

/**
 * The call an agent is waiting on for approval: the newest inline prompt
 * of a foreground agent, or the oldest parked background approval, which
 * the detail dialog presents first. The last activity is not necessarily
 * that call — a parallel batch keeps starting calls after the one that asked.
 *
 * 日本語
 * エージェントが承認を待っている呼び出し: フォアグラウンドのエージェントならインライン確認の
 * 最新のもの、バックグラウンドなら保留中の承認のうち最も古いもの（詳細ダイアログが最初に提示するもの）。
 * 最後の活動（recentActivities の末尾）がその呼び出しとは限らない。並列実行のバッチでは、
 * 承認を求めた呼び出しの後にも別の呼び出しが開始され続けるため。
 * 【補足】実行中（running）以外では undefined を返す。`.at(-1)` は配列の末尾要素を取る ES2022 のメソッド。
 */
function awaitingApproval(
  entry: AgentDialogEntry,
): { name: string; description?: string } | undefined {
  if (entry.status !== 'running') return undefined;
  return entry.inlineApprovals?.at(-1) ?? entry.pendingApprovals?.[0];
}

function activityLabel(entry: AgentDialogEntry): string {
  const last = entry.recentActivities?.at(-1);
  return last ? toolCallLabel(last) : '';
}

/**
 * Strip the leading `subagentType:` prefix from `entry.description` if
 * present so the row doesn't render `editor · editor: tighten…`. We
 * intentionally do NOT call `buildBackgroundEntryLabel` here: the shared
 * helper also caps at 40 chars + appends `…`, which then collides with
 * the row-level `truncate-end` and produces a double-ellipsis on narrow
 * terminals (e.g. `… FIXME ……`). The row's own truncation has the full
 * width budget and is the right place to decide where to cut.
 *
 * 日本語
 * `entry.description` の先頭に `subagentType:` プレフィックスがあれば取り除き、行が
 * `editor · editor: tighten…` のように表示されないようにする。ここでは意図的に
 * `buildBackgroundEntryLabel` を呼ばない。この共通ヘルパーは 40 文字で切って `…` を付けるので、
 * 行単位の `truncate-end` と重なり、狭いターミナルでは省略記号が二重になる（例: `… FIXME ……`）。
 * 行自身の切り詰め処理は幅をすべて把握しているので、どこで切るかを決めるのに適した場所である。
 * 【補足】プレフィックスの比較は大文字小文字を区別しない。
 */
function descriptionWithoutPrefix(entry: AgentDialogEntry): string {
  const raw = entry.description ?? '';
  if (!entry.subagentType) return raw;
  const lowerRaw = raw.toLowerCase();
  const prefix = entry.subagentType.toLowerCase() + ':';
  if (lowerRaw.startsWith(prefix)) {
    return raw.slice(prefix.length).trimStart();
  }
  return raw;
}

function elapsedLabel(entry: AgentDialogEntry, now: number): string {
  const startedAt = entry.startTime;
  const endedAt = entry.endTime ?? now;
  const ms = Math.max(0, endedAt - startedAt);
  // Whole-second precision keeps the row stable between paint frames —
  // a stopwatch ticking sub-seconds in a footer panel is a distraction.
  // 秒単位の精度にして描画フレーム間で行を安定させる。フッターのパネルで 1 秒未満まで
  // 刻むストップウォッチは気が散るだけなので。
  const wholeSeconds = Math.floor(ms / 1000);
  return formatDuration(wholeSeconds * 1000, { hideTrailingZeros: true });
}

export const LiveAgentPanel: React.FC<LiveAgentPanelProps> = ({
  maxRows = DEFAULT_MAX_ROWS,
  width,
}) => {
  const { entries, dialogOpen, livePanelFocused, livePanelSelectedIndex } =
    useBackgroundTaskViewState();
  const { setLivePanelFocused } = useBackgroundTaskViewActions();
  // Reach for Config via the raw context (NOT useConfig) so the panel
  // can degrade to snapshot-only when no provider is mounted — e.g.
  // unit tests that render the component in isolation. useConfig
  // throws in that case, which would force every consumer to provide
  // a stub Config just to satisfy the panel's "live registry re-pull".
  //
  // 日本語
  // Config は useConfig ではなく生のコンテキスト経由で取得する。そうすれば Provider が
  // マウントされていない場合（例: コンポーネント単体を描画する単体テスト）にパネルはスナップショット
  // のみの表示に縮退できる。useConfig はその場合に例外を投げるので、パネルの「ライブ
  // レジストリからの再取得」のためだけに、利用側すべてがスタブの Config を用意する羽目になる。
  // 【補足】useContext は Provider が無いとき既定値（ここでは undefined）を返す。
  const config = useContext(ConfigContext);

  // Wall-clock tick. Drives elapsed-time refresh, terminal-row eviction,
  // AND the live registry re-pull below. The gate must consider:
  //   - `dialogOpen` — when the bg-tasks dialog is up, the panel
  //     renders null (`if (dialogOpen) return null` below), so any
  //     ticks the interval fires are wasted re-renders.
  //   - live agents (running / paused) — always need elapsed updates.
  //   - terminal agents still inside the 8s visibility window — need
  //     ticks to drive their eviction.
  // `BackgroundTaskRegistry.getAll()` retains terminal entries up to
  // its cap (MAX_RETAINED_TERMINAL_AGENTS), so a naive
  // `entries.some(isAgentEntry)` gate would keep ticking until those
  // older entries finally evict — far longer than the panel actually
  // needs to render them. The `dialogOpen` arm closes the
  // corresponding gap on the dialog side.
  //
  // 日本語
  // 実時間（wall-clock）のタイマー。経過時間の更新、終了した行の削除、そして下にあるライブ
  // レジストリからの再取得を駆動する。タイマーを動かすかの判定は次を考慮する必要がある:
  //   - `dialogOpen` — バックグラウンドタスクのダイアログが開いている間、パネルは null を描画する
  //     （下の `if (dialogOpen) return null`）ので、その間のタイマー発火は無駄な再描画になる。
  //   - 実行中のエージェント（running / paused）— 常に経過時間の更新が必要。
  //   - 8 秒の表示期間内にある終了済みエージェント — 削除のためにタイマーが必要。
  // `BackgroundTaskRegistry.getAll()` は終了済みエントリを上限（MAX_RETAINED_TERMINAL_AGENTS）まで
  // 保持するので、単純な `entries.some(isAgentEntry)` で判定すると、古いエントリがようやく削除される
  // まで（パネルが実際に描画する必要がある期間よりずっと長く）タイマーが動き続けてしまう。
  // `dialogOpen` の条件は、ダイアログ側の同様の抜けを塞ぐもの。
  //
  // 【補足】useEffect の中で setInterval を開始し、クリーンアップ関数（return () => clearInterval(id)）
  // で停止する。entries か dialogOpen が変わるたびに古いタイマーを止めて張り直す。
  // 表示すべき行が無くなったらタイマー自身が clearInterval して止まる。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (dialogOpen) return;
    const needsTick = (whenMs: number) =>
      entries.some((e) => isLiveAgentPanelVisibleEntry(e, whenMs));
    if (!needsTick(Date.now())) return;
    const id = setInterval(() => {
      const wallNow = Date.now();
      // Always advance `now` first so the final render reflects the
      // latest expiry state; THEN check if there's still work to do
      // and clear the interval if not. Without the up-front update
      // the row that just expired would linger one extra second.
      // 常に先に `now` を進めて最後の描画が最新の期限切れ状態を反映するようにし、その後で
      // まだやることがあるかを確認し、無ければタイマーを止める。先に更新しないと、
      // 期限切れになったばかりの行が 1 秒余分に残ってしまう。
      setNow(wallNow);
      if (!needsTick(wallNow)) clearInterval(id);
    }, 1000);
    return () => clearInterval(id);
  }, [entries, dialogOpen]);

  // Re-pull each agent from the live registry on every tick so the row
  // shows the latest `recentActivities` — `useBackgroundTaskView`
  // intentionally only refreshes its snapshot on `statusChange` to keep
  // the footer pill / AppContainer quiet under heavy tool traffic, but
  // a glance roster MUST surface "what is this agent doing right now"
  // or it stops being a glance surface. Mirrors the pattern in
  // BackgroundTasksDialog's detail body, which re-reads the registry
  // on its own activity tick.
  //
  // Four reconciliation paths between the snapshot and the registry:
  //   1. Both agree → use live (newest `recentActivities`).
  //   2. Snap says still-live (running / paused) but registry forgot
  //      → most commonly a foreground subagent that finished:
  //      `unregisterForeground` fires `emitStatusChange(entry)` BEFORE
  //      it deletes the entry, so the snapshot captures the old
  //      "still running" state and the next render's `registry.get`
  //      returns undefined. Synthesize a terminal version with
  //      `endTime = first-seen-missing` (pinned so subsequent ticks
  //      don't re-stamp it) and `synthesized: true` so the 8s
  //      visibility window gives the user a "the agent finished"
  //      beat without claiming a green ✔ on a run we can't
  //      actually verify (foreground subagents don't transition
  //      through complete / fail / cancel before unregister, so the
  //      true outcome is unknowable here).
  //   3. Snap is already terminal AND has `endTime` → keep the snap
  //      as-is. Canonical case: a foreground subagent that was
  //      cancelled / failed (which stamps `endTime` and emits
  //      statusChange) and then `unregisterForeground`'d. The snap
  //      carries the real terminal state and timestamp, so the row
  //      reads accurately; the visibleAgents filter evicts it once
  //      `now - endTime > TERMINAL_VISIBLE_MS` like any other
  //      terminal entry.
  //   4. Snap is terminal but has NO `endTime` → drop. This is an
  //      upstream invariant violation (`complete`/`fail`/`cancel`
  //      always stamp endTime); rendering would leave a row the
  //      visibility window has no way to evict.
  //
  // When `config` itself is undefined (test fixtures that render
  // without ConfigContext) the panel degrades to snapshot-only —
  // there's no live source of truth to reconcile against.
  //
  // NOTE: this useMemo MUST come before the `if (dialogOpen) return null`
  // early-return below — React's rules of hooks require hook calls in
  // identical order each render, so a conditional early-return that
  // skips a subsequent hook is a violation.
  // First-seen-missing timestamps for synthesized terminal entries.
  // We need this to survive across useMemo recomputes — without it,
  // each tick would re-synthesize the entry with a fresh `now` as
  // `endTime`, the visibility-window check (`now - endTime > 8000`)
  // would always evaluate to 0, and the row would never expire. The
  // ref outlives both the snapshot and the tick state.
  //
  // 日本語
  // タイマーの毎回の発火で、各エージェントをライブレジストリから取得し直し、行に最新の
  // `recentActivities` を表示する。`useBackgroundTaskView` は、ツール呼び出しが多いときにフッターの
  // pill や AppContainer を静かに保つため、意図的に `statusChange` のときしかスナップショットを
  // 更新しない。しかし一目で見る一覧は「このエージェントが今何をしているか」を必ず見せなければ、
  // 一目で見る表示としての意味を失う。BackgroundTasksDialog の詳細本体が自身の活動タイマーで
  // レジストリを読み直しているのと同じパターン。
  //
  // スナップショットとレジストリの突き合わせ（reconciliation）には 4 つの経路がある:
  //   1. 両方にある → ライブ側（最新の `recentActivities`）を使う。
  //   2. スナップショットでは実行中（running / paused）だがレジストリが忘れている
  //      → 最も多いのは、完了したフォアグラウンドのサブエージェント: `unregisterForeground` は
  //      エントリを削除する「前」に `emitStatusChange(entry)` を発火するので、スナップショットは
  //      古い「まだ実行中」の状態を捕まえ、次の描画の `registry.get` は undefined を返す。
  //      `endTime = 最初に消えたのを見た時刻`（後続のタイマーで打ち直さないよう固定）と
  //      `synthesized: true` を付けた終了状態版を合成する。これで 8 秒の表示期間の間、ユーザーに
  //      「エージェントが終わった」ことを見せつつ、検証できない実行に緑の ✔ を付けずに済む
  //      （フォアグラウンドのサブエージェントは unregister 前に complete / fail / cancel を経由しないので、
  //      本当の結果はここでは知りようがない）。
  //   3. スナップショットが既に終了状態で `endTime` もある → スナップショットをそのまま使う。
  //      典型例: キャンセル / 失敗した（`endTime` を記録し statusChange を発火した）後に
  //      `unregisterForeground` されたフォアグラウンドのサブエージェント。スナップショットに本当の
  //      終了状態と時刻があるので行は正確に表示され、他の終了済みエントリと同様に
  //      `now - endTime > TERMINAL_VISIBLE_MS` になった時点で visibleAgents のフィルタが除外する。
  //   4. スナップショットが終了状態なのに `endTime` が無い → 捨てる。これは上流の不変条件
  //      （`complete`/`fail`/`cancel` は必ず endTime を記録する）の違反で、描画すると表示期間の
  //      仕組みでは削除できない行が残ってしまう。
  //
  // `config` 自体が undefined のとき（ConfigContext なしで描画するテスト用フィクスチャ）は、
  // 突き合わせる相手となるライブの情報源が無いので、パネルはスナップショットのみの表示に縮退する。
  //
  // 注意: この useMemo は下の `if (dialogOpen) return null` の早期リターンより「前」に置かなければ
  // ならない。React のフックのルール（rules of hooks）では毎回の描画で同じ順序でフックを呼ぶ必要が
  // あり、後続のフックをスキップする条件付き早期リターンはルール違反になる。
  // 合成した終了エントリ用の「最初に消えたのを見た時刻」の記録。
  // useMemo の再計算をまたいで残す必要がある。これが無いと、タイマーのたびに新しい `now` を
  // `endTime` としてエントリを合成し直すことになり、表示期間の判定（`now - endTime > 8000`）が
  // 常に 0 と評価され、行がいつまでも期限切れにならない。ref はスナップショットとタイマーの状態の
  // どちらよりも長く生き続ける。
  // 【補足】useRef は再描画をまたいで値を保持する箱（.current）で、値を書き換えても再描画は起きない。
  // Java でいえばコンポーネントインスタンスのフィールドに近い。
  const missingSinceRef = useRef<Map<string, number>>(new Map());

  const liveAgentSnapshots: AgentDialogEntry[] = useMemo(() => {
    const snapshots = entries.filter(isAgentEntry);
    if (!config) return snapshots;
    const registry = config.getBackgroundTaskRegistry();
    // `now` participates in the dependency array so the memo recomputes
    // each tick and picks up `recentActivities` the registry mutated in
    // place via appendActivity. Reading it here makes the dependency
    // semantically honest — without this read a future "remove dead
    // dep" cleanup would silently freeze the panel on the first
    // tool-call after a snapshot refresh.
    // `now` は依存配列に含まれているので、memo はタイマーのたびに再計算され、レジストリが
    // appendActivity でその場で書き換えた（in-place mutation）`recentActivities` を拾える。ここで
    // `now` を読むことで依存関係が意味的にも正直になる。この読み取りが無いと、将来の「使われていない
    // 依存を削除する」整理で、スナップショット更新後の最初のツール呼び出しでパネルが黙って
    // 固まってしまう。
    const reconcileAt = now;
    const seenIds = new Set<string>();
    const next = snapshots
      .map((snap) => {
        seenIds.add(snap.agentId);
        const live = registry.get(snap.agentId);
        if (live) {
          // Recovered (or never went missing) — drop any stale
          // missing-since record so a future re-disappearance
          // gets a fresh timestamp.
          // 復活した（または一度も消えていない）— 古い「消えた時刻」の記録を削除し、
          // 将来また消えたときに新しい時刻が記録されるようにする。
          missingSinceRef.current.delete(snap.agentId);
          return { ...live, kind: 'agent' as const };
        }
        if (snap.status === 'running' || snap.status === 'paused') {
          // Pin the disappearance time on first observation so
          // subsequent ticks don't keep resetting endTime to `now`.
          // 消えた時刻を最初に観測した時点で固定し、後続のタイマーで endTime が `now` に
          // リセットされ続けないようにする。
          let missingSince = missingSinceRef.current.get(snap.agentId);
          if (missingSince === undefined) {
            missingSince = reconcileAt;
            missingSinceRef.current.set(snap.agentId, missingSince);
          }
          // Mark synthesized so the row renders with a neutral glyph
          // — we know the agent is no longer running but cannot tell
          // whether it succeeded, failed, or was cancelled (foreground
          // subagents are unregistered without transitioning through
          // complete / fail / cancel on the registry). Status stays
          // `'completed'` purely so the visibility-window filter
          // treats the row as terminal; `synthesized` overrides the
          // glyph + color in `statusIcon`.
          // synthesized を付けて中立的なグリフで描画させる。エージェントがもう実行中でないことは
          // 分かるが、成功・失敗・キャンセルのどれかは分からない（フォアグラウンドのサブエージェントは
          // レジストリ上で complete / fail / cancel を経ずに登録解除される）。status を `'completed'`
          // にしているのは、表示期間のフィルタに終了状態として扱わせるためだけで、グリフと色は
          // `statusIcon` で `synthesized` が上書きする。
          return {
            ...snap,
            status: 'completed' as const,
            endTime: snap.endTime ?? missingSince,
            synthesized: true,
          } as AgentDialogEntry;
        }
        // Snap is already terminal but the registry forgot. Canonical
        // case: a foreground subagent that was cancelled / failed
        // (`cancel` / `fail` set `endTime` and emit statusChange) and
        // then `unregisterForeground`'d. The snap carries the real
        // `endTime`, so keep showing it — the visibleAgents filter
        // below evicts it once `now - endTime > TERMINAL_VISIBLE_MS`.
        // Without this branch cancelled / failed foreground tasks
        // would disappear instantly, contradicting the panel's "brief
        // terminal visibility" contract the synthesized-completion
        // path relies on.
        // スナップショットは既に終了状態だが、レジストリが忘れている。典型例: キャンセル / 失敗した
        // （`cancel` / `fail` が `endTime` を記録して statusChange を発火した）後に
        // `unregisterForeground` されたフォアグラウンドのサブエージェント。スナップショットに本当の
        // `endTime` があるので表示し続ける。下の visibleAgents のフィルタが
        // `now - endTime > TERMINAL_VISIBLE_MS` になった時点で除外する。この分岐が無いと、
        // キャンセル / 失敗したフォアグラウンドタスクが即座に消えてしまい、合成完了の経路が前提と
        // している「終了後しばらく表示する」というパネルの約束と矛盾する。
        if (snap.endTime !== undefined) return snap;
        // Defensive fallback: terminal snap with no endTime is an
        // invariant violation upstream (complete / fail / cancel
        // always stamp endTime). Drop rather than render an entry
        // the visibility window has no way to evict.
        // 防御的なフォールバック: endTime の無い終了状態のスナップショットは上流の不変条件違反
        // （complete / fail / cancel は必ず endTime を記録する）。表示期間の仕組みで削除できない
        // エントリを描画するより、捨てる方を選ぶ。
        return null;
      })
      .filter((e): e is AgentDialogEntry => e !== null);
    // GC: drop missing-since records for agents that are no longer
    // even in the snapshot (e.g. statusChange refreshed and the
    // entry left useBackgroundTaskView's view entirely).
    // GC（後片付け）: スナップショットにすら存在しなくなったエージェントの「消えた時刻」の記録を
    // 削除する（例: statusChange で更新され、エントリが useBackgroundTaskView の表示から完全に消えた）。
    for (const id of missingSinceRef.current.keys()) {
      if (!seenIds.has(id)) missingSinceRef.current.delete(id);
    }
    return next;
  }, [entries, config, now]);

  const hasVisibleAgent = liveAgentSnapshots.some((entry) =>
    isLiveAgentPanelVisibleEntry(entry, now),
  );

  // 【補足】パネルにフォーカスがあるのに表示すべき行が無くなった（全行が期限切れ等）場合、
  // フォーカスを解除して、キー入力が見えないパネルに吸われ続けないようにする。
  useEffect(() => {
    if (livePanelFocused && !hasVisibleAgent) {
      setLivePanelFocused(false);
    }
  }, [hasVisibleAgent, livePanelFocused, setLivePanelFocused]);

  // Defense in depth: don't compete with the dialog. Under
  // DefaultAppLayout this branch is unreachable because the layout
  // already gates the panel on `!uiState.dialogsVisible` (which folds
  // in `bgTasksDialogOpen`), but we keep the internal gate so callers
  // mounting the panel outside that layout still get the right
  // behavior.
  //
  // The early-return is the LAST statement of this component on
  // purpose — pure rendering moves to LiveAgentPanelBody so that
  // future refactors which add a hook can't accidentally drop it
  // below the `dialogOpen` guard (`Rendered fewer hooks than
  // expected` is the canonical bug shape this guards against).
  //
  // 日本語
  // 多層防御: ダイアログと競合しない。DefaultAppLayout の下では、レイアウトが既に
  // `!uiState.dialogsVisible`（`bgTasksDialogOpen` を含む）でパネルの表示を制御しているので
  // この分岐には到達しないが、そのレイアウト以外でパネルをマウントする呼び出し元でも正しく
  // 動くよう、内部の判定を残している。
  //
  // この早期リターンは意図的にこのコンポーネントの「最後の」文にしている。純粋な描画処理は
  // LiveAgentPanelBody に移してあるので、将来フックを追加するリファクタリングで、うっかり
  // フックを `dialogOpen` の判定より下に置いてしまうことがない（これが防ぐ典型的なバグは
  // `Rendered fewer hooks than expected` エラー）。
  if (dialogOpen) return null;
  return (
    <LiveAgentPanelBody
      snapshots={liveAgentSnapshots}
      now={now}
      maxRows={maxRows}
      width={width}
      focused={livePanelFocused}
      selectedIndex={livePanelSelectedIndex}
    />
  );
};

// 【補足】パネルの描画専用コンポーネント（フックを持たない）。表示期間内の行だけに絞り、
// 表示順に並べ、ツリー情報を計算し、maxRows を超えた分は「^ N more above」として省略する。
// 先頭行は「main」（メインセッション）で、選択インデックス 0 がこの行、1 以降がエージェント行に対応する。
const LiveAgentPanelBody: React.FC<{
  snapshots: AgentDialogEntry[];
  now: number;
  maxRows: number;
  width: number | undefined;
  focused: boolean;
  selectedIndex: number;
}> = ({ snapshots, now, maxRows, width, focused, selectedIndex }) => {
  const visibleAgents: LivePanelEntry[] = snapshots
    .map((entry) => ({
      ...entry,
      expired: !isLiveAgentPanelVisibleEntry(entry, now),
    }))
    .filter((entry) => !entry.expired);

  if (visibleAgents.length === 0) return null;

  // Snapshot order is newest-first (dialog convention); panelDisplayOrder
  // renders oldest-first with each nested agent grouped under its parent
  // (and keeps the composer's panel-focus keyboard handler in lockstep).
  // Tree metadata is computed on the full visible set (not the maxRows
  // window) so a row's indent doesn't shift when the window scrolls past
  // its parent.
  //
  // 日本語
  // スナップショットは新しい順（ダイアログの慣例）。panelDisplayOrder は古い順に並べ、ネストした
  // エージェントを親の下にまとめる（そしてコンポーザーのパネルフォーカス用キーボードハンドラと
  // 常に一致させる）。ツリー情報は maxRows のウィンドウではなく表示対象全体で計算するので、
  // ウィンドウが親の位置を過ぎてスクロールしても行のインデントがずれない。
  const visibleAgentsAsc = panelDisplayOrder(visibleAgents);
  const treeInfo = computeAgentTreeInfo(visibleAgentsAsc);
  const overflow = Math.max(0, visibleAgentsAsc.length - maxRows);
  const visible =
    overflow > 0 ? visibleAgentsAsc.slice(-maxRows) : visibleAgentsAsc;

  const totalItems = 1 + visible.length;
  const clampedIndex = Math.min(selectedIndex, totalItems - 1);

  return (
    <Box flexDirection="column" marginTop={1} width={width} paddingX={2}>
      <Box>
        <Text color={focused ? theme.text.accent : theme.text.secondary}>
          {focused && clampedIndex === 0 ? '▸ ' : '  '}
        </Text>
        <Text bold color={theme.text.accent}>
          main
        </Text>
      </Box>
      {overflow > 0 && (
        <Box>
          <Text
            color={theme.text.secondary}
          >{`    ^ ${overflow} more above (↓ to view all)`}</Text>
        </Box>
      )}
      {visible.map((entry, idx) => (
        <AgentRow
          key={entry.agentId}
          entry={entry}
          now={now}
          selected={focused && clampedIndex === idx + 1}
          tree={treeInfo.get(entry.agentId)}
        />
      ))}
      {focused && (
        <Box>
          <Text color={theme.text.secondary}>
            {'  ↑↓ navigate · Enter detail · Esc back'}
          </Text>
        </Box>
      )}
    </Box>
  );
};

// 【補足】エージェント 1 行分の描画。左側（伸縮・末尾切り詰め）にツリー余白・グリフ・承認待ち警告・
// タイプ名・説明・現在の活動・孤児注記を、右側（固定幅）に経過時間とトークン数を置く。
const AgentRow: React.FC<{
  entry: AgentDialogEntry;
  now: number;
  selected?: boolean;
  tree?: AgentTreeInfo;
}> = ({ entry, now, selected = false, tree }) => {
  const { glyph, color } = statusIcon(entry);
  // ANSI sanitize every user-controlled string before it reaches Ink.
  // `subagentType` comes from subagent config (user-authored or model-
  // chosen) and `recentActivities[].description` is LLM-generated;
  // both can carry terminal control sequences that would otherwise
  // bleed through Ink's `<Text>` and corrupt the panel chrome.
  // `sanitizeMultilineForDisplay` (not just `escapeAnsiCtrlCodes`): the
  // task description is model-generated and bare C0 controls (\r, BS, BEL)
  // pass through the ANSI-sequence escape — matches the `activity` line
  // below and the hardened dialog Progress rows.
  //
  // 日本語
  // ユーザーが制御できる文字列は、Ink に渡す前にすべて ANSI 無害化（sanitize）する。
  // `subagentType` はサブエージェント設定（ユーザー作成またはモデルが選択）由来、
  // `recentActivities[].description` は LLM が生成したもので、どちらもターミナル制御シーケンスを
  // 含み得る。無害化しないと Ink の `<Text>` を素通りしてパネルの枠表示を壊してしまう。
  // `escapeAnsiCtrlCodes` だけでなく `sanitizeMultilineForDisplay` を使う: タスクの説明はモデル生成で、
  // 裸の C0 制御文字（\r, BS, BEL）は ANSI シーケンスのエスケープを素通りするため。
  // 下の `activity` 行や、堅牢化済みのダイアログの Progress 行と同じ扱い。
  const label = sanitizeMultilineForDisplay(descriptionWithoutPrefix(entry));
  // Note: foreground vs background is intentionally not surfaced here.
  // BackgroundTasksDialog tags foreground rows with `[blocking]`
  // (formerly `[in turn]`) to warn that cancelling will end the
  // current turn — useful in the dialog where `x` triggers a real
  // cancel. The glance panel has no cancel surface, so the marker
  // reads as ambient noise. Keep the dialog as the place that
  // surfaces the flavor distinction.
  // `sanitizeMultilineForDisplay` (not just `escapeAnsiCtrlCodes`): the
  // activity description is LLM-generated and bare C0 controls (\r, BS,
  // BEL) pass through the ANSI-sequence escape — matches the hardened
  // dialog Progress rows and ToolMessage approval context.
  //
  // 日本語
  // 注記: フォアグラウンドかバックグラウンドかは、ここでは意図的に表示しない。
  // BackgroundTasksDialog はフォアグラウンドの行に `[blocking]`（以前は `[in turn]`）を付けて、
  // キャンセルすると現在のターンが終わることを警告する。これは `x` で実際にキャンセルできる
  // ダイアログでは有用だが、一目で見るパネルにはキャンセル操作が無いので、マーカーはただの雑音になる。
  // この種別の違いを示す場所はダイアログに任せる。
  // `escapeAnsiCtrlCodes` だけでなく `sanitizeMultilineForDisplay` を使う: 活動の説明は LLM 生成で、
  // 裸の C0 制御文字（\r, BS, BEL）は ANSI シーケンスのエスケープを素通りするため。堅牢化済みの
  // ダイアログの Progress 行や ToolMessage の承認コンテキストと同じ扱い。
  // 【補足】承認待ちの呼び出しがあればそれを、無ければ最新の活動を「(…)」内に表示する。
  const waitingCall = awaitingApproval(entry);
  const activity = sanitizeMultilineForDisplay(
    waitingCall ? toolCallLabel(waitingCall) : activityLabel(entry),
  );
  const elapsed = elapsedLabel(entry, now);
  const showType =
    entry.subagentType !== undefined &&
    entry.subagentType !== DEFAULT_SUBAGENT_TYPE;
  const safeSubagentType = showType
    ? escapeAnsiCtrlCodes(entry.subagentType ?? '')
    : '';
  const tokenSuffix =
    entry.stats?.outputTokens && entry.stats.outputTokens > 0
      ? ` · ${formatTokenCount(entry.stats.outputTokens)} tokens`
      : '';

  // Layout (Claude Code's CoordinatorTaskPanel visual + our
  // right-pin to keep elapsed / tokens from being clipped):
  //
  //   [○ type: desc (activity)]   [▶ 13s · 2.4k tokens]
  //         ^ flex-shrink:1              ^ flex-shrink:0
  //         truncate-end                 always intact
  //
  // - Status glyph at the left (`○` for live slots, ✔/✖/⏸ for
  //   terminal — see `statusIcon`).
  // - `type:` prefix when not the default `general-purpose`.
  // - Activity wrapped in parentheses so it reads as an annotation
  //   on the description rather than a sibling field.
  // - `▶` separates the description from elapsed / tokens, mirroring
  //   the leaked CoordinatorTaskPanel pattern (`PLAY_ICON`).
  // - The left column has flex-shrink:1 (no flex-grow) so the two
  //   columns sit side by side at intrinsic widths; empty slack
  //   falls off the row tail rather than opening a visual gap
  //   between the description and the right-pinned elapsed.
  //
  // 日本語
  // レイアウト（Claude Code の CoordinatorTaskPanel の見た目 + 経過時間 / トークン数が
  // 切れないよう右端に固定する独自の工夫）:
  //
  //   [○ type: desc (activity)]   [▶ 13s · 2.4k tokens]
  //         ^ flex-shrink:1              ^ flex-shrink:0
  //         末尾を切り詰め                 常にそのまま表示
  //
  // - 左端にステータスグリフ（実行中の枠は `○`、終了状態は ✔/✖/⏸ — `statusIcon` を参照）。
  // - 既定の `general-purpose` でなければ `type:` プレフィックスを付ける。
  // - 活動は括弧で囲み、別のフィールドではなく説明への注釈として読めるようにする。
  // - `▶` で説明と経過時間 / トークン数を区切る。流出した CoordinatorTaskPanel のパターン
  //   （`PLAY_ICON`）に倣ったもの。
  // - 左の列は flex-shrink:1（flex-grow なし）なので、2 つの列は本来の幅で横に並ぶ。
  //   余った空白は行の末尾に落ち、説明と右端固定の経過時間の間に見た目の隙間ができない。
  // 【補足】⏸ は paused（一時停止）で、終了状態ではない（agent-forest.ts の statusGlyph を参照）。
  const tail = ` ▶ ${elapsed}${tokenSuffix}`;
  const prefix = selected ? '▸ ' : '  ';
  // Tree gutter (indent + ↳) comes from the shared agent-forest helper so
  // the panel and the dialog list can't drift; the orphan additionally
  // says who launched it.
  // ツリーの余白（インデント + ↳）は共通の agent-forest ヘルパーから取得するので、パネルと
  // ダイアログの一覧が食い違わない。孤児の行には、誰が起動したかの注記も追加する。
  const treePrefix = treeRowPrefix(entry, tree);
  const orphanNote = tree?.orphaned
    ? entry.parentName
      ? ` · from ${escapeAnsiCtrlCodes(entry.parentName)}`
      : ' · nested'
    : '';
  return (
    <Box flexDirection="row">
      <Box flexShrink={0}>
        <Text color={selected ? theme.text.accent : theme.text.secondary}>
          {prefix}
        </Text>
      </Box>
      <Box flexShrink={1}>
        <Text wrap="truncate-end">
          {treePrefix !== '' && (
            <Text color={theme.text.secondary}>{treePrefix}</Text>
          )}
          <Text color={color}>{`${glyph} `}</Text>
          {waitingCall && (
            <Text color={theme.status.warning}>
              {`⚠ ${t('needs approval')} · `}
            </Text>
          )}
          {showType && (
            <>
              <Text bold>{safeSubagentType}</Text>
              <Text color={theme.text.secondary}>{': '}</Text>
            </>
          )}
          <Text color={theme.text.secondary}>{label}</Text>
          {activity && (
            <Text color={theme.text.secondary}>{` (${activity})`}</Text>
          )}
          {orphanNote && <Text color={theme.text.secondary}>{orphanNote}</Text>}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text color={theme.text.secondary}>{tail}</Text>
      </Box>
    </Box>
  );
};
