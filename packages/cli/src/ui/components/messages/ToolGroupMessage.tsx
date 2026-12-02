/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回のモデル応答で発行されたツール呼び出しのまとまり（ツールグループ）を描画する
// 中心的なコンポーネント。状況に応じて次の表示形態を選ぶ:
//   1) hideDetails: 状態・ツール名/件数・経過時間・展開ヒントだけの 1 行（HiddenToolDetailsSummary）
//   2) 2 つ以上のサブエージェントだけの並列実行: InlineParallelAgentsDisplay（高密度パネル）
//   3) 記憶（memory）操作だけで全て成功: 「Recalled/Wrote N memories」のバッジ
//   4) 読み取り/検索/一覧だけ: CompactToolGroupDisplay の 1 行要約
//   5) それ以外: 折りたたみ可能なものは要約 1 行、残りは ToolMessage で 1 件ずつ展開し、
//      承認待ちのツールには ToolConfirmationMessage（承認ダイアログ）を表示
// また、限られたターミナル高さを各ツールの結果表示に配分する計算もここで行う。
// 呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx（type === 'tool_group' の履歴アイテム）。
// 【補足】「ライブ（pending）フェーズ」は実行中で毎フレーム再描画される領域、「確定（committed）フェーズ」は
// Ink の <Static>（一度描画したら再描画しない履歴領域）に移った後を指す。
import type React from 'react';
import { isSubagentToolEntry } from '../../utils/tool-group-summary.js';
import { Box, Text } from 'ink';
import type { DOMElement } from 'ink';
import { useMemo, useRef } from 'react';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ToolCallStatus } from '../../types.js';
import { TOOL_ARGS_INLINE_MAX_LINES, ToolMessage } from './ToolMessage.js';
import { ToolConfirmationMessage } from './ToolConfirmationMessage.js';
import {
  CompactToolGroupDisplay,
  estimateCompactToolGroupHeight,
  getOverallStatus,
  isCollapsibleTool,
} from './CompactToolGroupDisplay.js';
import { InlineParallelAgentsDisplay } from './InlineParallelAgentsDisplay.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { useShowToolCallArgs } from '../../hooks/use-show-tool-call-args.js';
import { ICON } from '../../constants.js';
import type { AgentResultDisplay } from '@qwen-code/qwen-code-core';
import { ToolStatusIndicator } from '../shared/ToolStatusIndicator.js';
import { ToolElapsedTime } from '../shared/ToolElapsedTime.js';
import { localizeToolDisplayName } from '../../../i18n/index.js';

// 【補足】以下 3 つは型ガード / 判定関数。resultDisplay がサブエージェント実行結果（type === 'task_execution'）で、
//   - isAgentWithPendingConfirmation: サブエージェント内でツール承認待ち（pendingConfirmation あり）
//   - isRunningAgent               : 実行中（status === 'running'）
// かどうかを判定する。hasInlineImageOutput はツール結果にインライン画像が含まれるか（あれば折りたたまない）。
function isAgentWithPendingConfirmation(
  rd: IndividualToolCallDisplay['resultDisplay'],
): rd is AgentResultDisplay {
  return (
    typeof rd === 'object' &&
    rd !== null &&
    'type' in rd &&
    (rd as AgentResultDisplay).type === 'task_execution' &&
    (rd as AgentResultDisplay).pendingConfirmation !== undefined
  );
}

function isRunningAgent(
  rd: IndividualToolCallDisplay['resultDisplay'],
): rd is AgentResultDisplay {
  return (
    typeof rd === 'object' &&
    rd !== null &&
    'type' in rd &&
    (rd as AgentResultDisplay).type === 'task_execution' &&
    (rd as AgentResultDisplay).status === 'running'
  );
}

function hasInlineImageOutput(tool: IndividualToolCallDisplay): boolean {
  return Boolean(tool.images?.length || tool.omittedImageCount);
}

/**
 * Predicate: subagent tool entry whose live UI is owned by
 * `LiveAgentPanel`. Only running / background entries should be
 * hidden during the live phase — terminal entries (the subagent
 * already finished while the parent turn is still running) are NOT
 * panel-owned: the panel snapshot drops them on
 * `unregisterForeground`'s post-delete emit, so the inline path
 * needs to render `SubagentScrollbackSummary` immediately so the
 * user keeps a record of the run instead of seeing nothing.
 *
 * Note: `AgentResultDisplay.status` does NOT carry `'paused'` — that
 * status lives on the registry-side `BackgroundTaskStatus` and is
 * surfaced through the panel directly, never through a tool-result
 * `task_execution` payload. So this predicate has no `paused` arm.
 *
 * 日本語
 * 判定関数: ライブ UI を `LiveAgentPanel` が担当しているサブエージェントのツールエントリかどうか。
 * ライブフェーズで隠すべきなのは実行中 / バックグラウンドのエントリだけ — 終了状態のエントリ（親のターンが
 * まだ実行中なのにサブエージェントは既に終わったもの）はパネルの担当ではない: パネルのスナップショットは
 * `unregisterForeground` の削除後の通知でそれらを落とすので、インライン経路で `SubagentScrollbackSummary` を
 * 直ちに描画しないと、ユーザーには何も見えず実行の記録が残らない。
 *
 * 注意: `AgentResultDisplay.status` は `'paused'` を持たない — その状態はレジストリ側の
 * `BackgroundTaskStatus` にあり、ツール結果の `task_execution` ペイロード経由ではなく、パネルを通じて直接表示される。
 * そのため、この判定関数には `paused` の分岐が無い。
 */
function isPanelOwnedSubagentTool(tool: IndividualToolCallDisplay): boolean {
  if (!isSubagentToolEntry(tool)) return false;
  const status = (tool.resultDisplay as AgentResultDisplay).status;
  return status === 'running' || status === 'background';
}

/**
 * Predicate: this whole group is a parallel fan-out of ≥2 agent
 * invocations and nothing else. Triggers the dense inline panel
 * (`InlineParallelAgentsDisplay`) instead of letting the legacy path
 * collapse the batch into `Agent × N / <last name>`. Mixed groups
 * (e.g. a sibling shell call landed in the same response) deliberately
 * fall through so the non-agent tools stay visible.
 *
 * 日本語
 * 判定関数: このグループ全体が 2 つ以上のエージェント呼び出しの並列展開（fan-out）だけで構成されているか。
 * true なら、旧来の経路でバッチを `Agent × N / <最後の名前>` に潰す代わりに、高密度のインラインパネル
 * （`InlineParallelAgentsDisplay`）を使う。混在グループ（例: 同じ応答に兄弟の shell 呼び出しが入った場合）は
 * エージェント以外のツールが見えるよう、意図的に通常の経路へ流す。
 */
function isPureParallelAgentGroup(
  toolCalls: readonly IndividualToolCallDisplay[],
): boolean {
  return toolCalls.length >= 2 && toolCalls.every(isSubagentToolEntry);
}

/**
 * Predicate: tool entry whose subagent has reached a terminal state
 * (`completed` / `failed` / `cancelled`). Used to force-expand the
 * group + force the inner ToolMessage to render its result block in
 * compact mode, so `SubagentScrollbackSummary` actually lands.
 *
 * 日本語
 * 判定関数: サブエージェントが終了状態（`completed` / `failed` / `cancelled`）に達したツールエントリかどうか。
 * グループを強制展開し、さらに内側の ToolMessage に compact モードでも結果ブロックを描画させるために使う。
 * これにより `SubagentScrollbackSummary` が確実に表示される。
 */
function isTerminalSubagentTool(tool: IndividualToolCallDisplay): boolean {
  if (!isSubagentToolEntry(tool)) return false;
  const status = (tool.resultDisplay as AgentResultDisplay).status;
  return (
    status === 'completed' || status === 'failed' || status === 'cancelled'
  );
}

interface ToolGroupMessageProps {
  groupId: number;
  toolCalls: IndividualToolCallDisplay[];
  availableTerminalHeight?: number;
  contentWidth: number;
  isFocused?: boolean;
  /**
   * True when this tool group is being rendered live (in
   * `pendingHistoryItems`). False once it commits to Ink's `<Static>`.
   *
   * Read by the group body to:
   *   1. Build `inlineToolCalls` — drop panel-owned subagent entries
   *      (running / background `task_execution` without pending
   *      approval) so LiveAgentPanel below the composer is the single
   *      source of truth for in-flight subagents. Mixed groups still
   *      render their non-subagent siblings; pure-panel-owned groups
   *      collapse to nothing and the whole bordered container is
   *      hidden. Terminal subagents (completed / failed / cancelled)
   *      pass through because `unregisterForeground`'s post-delete
   *      emit already drops them from the panel snapshot, and the
   *      inline path must render `SubagentScrollbackSummary`
   *      immediately so the user keeps a record of the run.
   *   2. Force-expand all tools individually when committed AND
   *      carrying a terminal subagent, so `SubagentScrollbackSummary`
   *      actually lands in the persistent record.
   *   3. Forward to `ToolMessage` for parity with sibling renderers
   *      and possible future gating; the prop is currently inert at
   *      that layer (the live-phase filter at #1 already prevents
   *      panel-owned entries from reaching the renderer, and the
   *      terminal scrollback summary fires in BOTH live and committed
   *      phases to bridge `unregisterForeground` → parent commit).
   *
   * 日本語
   * このツールグループがライブで（`pendingHistoryItems` 内で）描画されているとき true。
   * Ink の `<Static>` に確定した後は false。
   *
   * グループ本体はこの値を次の用途で読む:
   *   1. `inlineToolCalls` の構築 — パネル担当のサブエージェントのエントリ（承認待ちでない実行中 /
   *      バックグラウンドの `task_execution`）を落とし、入力欄の下の LiveAgentPanel を実行中サブエージェントの
   *      唯一の情報源にする。混在グループではサブエージェント以外の兄弟は引き続き描画し、全てがパネル担当の
   *      グループは何も残らず、枠付きコンテナ全体が隠れる。終了状態のサブエージェント（completed / failed /
   *      cancelled）は通過させる。`unregisterForeground` の削除後の通知で既にパネルのスナップショットから
   *      落ちているので、インライン経路で `SubagentScrollbackSummary` を直ちに描画し、実行の記録を残す必要があるため。
   *   2. 確定済み、かつ終了状態のサブエージェントを含む場合に、全ツールを個別に強制展開し、
   *      `SubagentScrollbackSummary` が永続的な記録に確実に残るようにする。
   *   3. 兄弟のレンダラーとの対称性と将来の制御のために `ToolMessage` へ転送する。この層では現在この prop は
   *      何も作用しない（#1 のライブフェーズのフィルタが、パネル担当のエントリがレンダラーに届くのを既に防いでおり、
   *      終了時のスクロールバック要約は `unregisterForeground` → 親の確定 の間をつなぐため、ライブと確定の
   *      両フェーズで発火する）。
   */
  isPending?: boolean;
  activeShellPtyId?: number | null;
  embeddedShellFocused?: boolean;
  onShellInputSubmit?: (input: string) => void;
  /** Pre-computed count of write ops to managed-auto-memory files. （自動管理の記憶ファイルへの書き込み操作の事前集計数） */
  memoryWriteCount?: number;
  /** Pre-computed count of read ops from managed-auto-memory files. （自動管理の記憶ファイルからの読み取り操作の事前集計数） */
  memoryReadCount?: number;
  isUserInitiated?: boolean;
  /**
   * Full-detail mode (Ctrl+O). When true, force `forceExpandAll`
   * (skip the type-based partition so every tool renders individually), pass
   * `forceShowResult=true` to each `ToolMessage`, and lift the per-tool
   * terminal-height truncation. Default false (main view keeps the #5661
   * type-based partition baseline).
   *
   * 日本語
   * 完全詳細モード（Ctrl+O）。true のとき `forceExpandAll` を強制し（種類による分割を飛ばして全ツールを個別に描画）、
   * 各 `ToolMessage` に `forceShowResult=true` を渡し、ツールごとのターミナル高さによる切り詰めを解除する。
   * 既定は false（メインビューは #5661 の種類による分割を基準とする）。
   */
  fullDetail?: boolean;
  /** Render only status, tool name/count, elapsed time, and an expand hint. （状態・ツール名/件数・経過時間・展開ヒントだけを描画する） */
  hideDetails?: boolean;
  expandHint?: string;
  summaryRef?: React.Ref<DOMElement>;
}

// 【補足】hideDetails 用の 1 行要約。アクティブなツールは 確認待ち > 実行中 > 保留 > 最後 の順で選ぶ。
// ラベルは 1 件ならツール名、同一ツールの複数呼び出しなら「Read × 3」、異なるツールなら「A, B · N tool calls」。
// Set で重複を除いた表示名の一覧を作っている（Array.from(new Set(...)) は JS での重複除去の定番）。
const HiddenToolDetailsSummary: React.FC<{
  toolCalls: IndividualToolCallDisplay[];
  contentWidth: number;
  expandHint?: string;
  summaryRef?: React.Ref<DOMElement>;
}> = ({ toolCalls, contentWidth, expandHint, summaryRef }) => {
  if (toolCalls.length === 0) return null;

  const status = getOverallStatus(toolCalls);
  const activeTool =
    toolCalls.find((tool) => tool.status === ToolCallStatus.Confirming) ??
    toolCalls.find((tool) => tool.status === ToolCallStatus.Executing) ??
    toolCalls.find((tool) => tool.status === ToolCallStatus.Pending) ??
    toolCalls[toolCalls.length - 1];
  const names = Array.from(
    new Set(toolCalls.map((tool) => localizeToolDisplayName(tool.name))),
  );
  const label =
    toolCalls.length === 1
      ? names[0]
      : names.length === 1
        ? `${names[0]} × ${toolCalls.length}`
        : `${names.join(', ')} · ${toolCalls.length} tool calls`;

  return (
    <Box ref={summaryRef} flexDirection="row" width={contentWidth}>
      <ToolStatusIndicator status={status} name={activeTool.name} />
      <Box flexGrow={1}>
        <Text bold wrap="truncate-end">
          {label}
          {expandHint && (
            <Text bold={false} dimColor>
              {' '}
              · {expandHint}
            </Text>
          )}
        </Text>
      </Box>
      <ToolElapsedTime
        status={status}
        executionStartTime={activeTool.executionStartTime}
      />
    </Box>
  );
};

// Main component maps the tools using ToolMessage
// メインのコンポーネント。ToolMessage を使って各ツールを描画する
export const ToolGroupMessage: React.FC<ToolGroupMessageProps> = ({
  toolCalls,
  availableTerminalHeight,
  contentWidth,
  isFocused = true,
  isPending = false,
  activeShellPtyId,
  embeddedShellFocused,
  memoryWriteCount,
  memoryReadCount,
  isUserInitiated,
  fullDetail = false,
  hideDetails = false,
  expandHint,
  summaryRef,
}) => {
  const config = useConfig();
  const showToolCallArgs = useShowToolCallArgs();

  const hasConfirmingTool = toolCalls.some(
    (t) => t.status === ToolCallStatus.Confirming,
  );
  const hasErrorTool = toolCalls.some((t) => t.status === ToolCallStatus.Error);
  const isEmbeddedShellFocused =
    embeddedShellFocused &&
    toolCalls.some(
      (t) =>
        t.ptyId === activeShellPtyId && t.status === ToolCallStatus.Executing,
    );

  // useMemo must be called unconditionally (Rules of Hooks) — before any early return
  // only prompt for tool approval on the first 'confirming' tool in the list
  // note, after the CTA, this automatically moves over to the next 'confirming' tool
  // useMemo は（フックの規則 Rules of Hooks により）無条件に呼ぶ必要がある — 早期 return より前に置くこと。
  // ツール承認のプロンプトは、一覧中の最初の 'confirming'（確認待ち）ツールに対してだけ表示する。
  // なお、ユーザーが応答（CTA）した後は、自動的に次の 'confirming' ツールへ移る。
  // 【補足】React のフックは毎回同じ順序・回数で呼ばれる必要があるため、条件分岐や早期 return の後ろに置けない。
  const toolAwaitingApproval = useMemo(
    () => toolCalls.find((tc) => tc.status === ToolCallStatus.Confirming),
    [toolCalls],
  );

  // Detect if this is a "memory-only" group (all tool calls are memory ops)
  // このグループが「記憶操作のみ」（全ツール呼び出しが記憶操作）かどうかを検出する
  const isMemoryOnlyGroup = useMemo(
    () => toolCalls.length > 0 && toolCalls.every((t) => t.isMemoryOp != null),
    [toolCalls],
  );

  // Live-phase panel-ownership filter applied ONCE so every downstream
  // decision (summary, sizing, render map) sees the same list.
  // Without this, mixed live groups (running subagent + sibling tool)
  // could leak the panel-owned subagent into the collapsed summary's
  // count / active-tool selection, reintroducing the duplicate UI the
  // LiveAgentPanel hand-off was designed to prevent. Pending-approval
  // subagents pass through (the inline banner / queued marker is the
  // only surface that lets users answer the prompt).
  // ライブフェーズでのパネル担当フィルタを 1 回だけ適用し、以降のすべての判断（要約、サイズ計算、描画の map）が
  // 同じ一覧を見るようにする。これが無いと、混在したライブグループ（実行中のサブエージェント + 兄弟ツール）で、
  // パネル担当のサブエージェントが折りたたみ要約の件数 / アクティブツールの選択に漏れ出し、LiveAgentPanel への
  // 受け渡しが防ぐはずだった UI の重複が再発しうる。承認待ちのサブエージェントは通過させる（インラインのバナー /
  // 待ち行列の目印が、ユーザーがプロンプトに応答できる唯一の場所であるため）。
  const inlineToolCalls = useMemo(
    () =>
      isPending
        ? toolCalls.filter(
            (tool) =>
              !isPanelOwnedSubagentTool(tool) ||
              isAgentWithPendingConfirmation(tool.resultDisplay),
          )
        : toolCalls,
    [isPending, toolCalls],
  );

  // `ui.showToolCallArgs` may only tear down the compact partition when this
  // group can actually pay for it with an args row — otherwise a `Read 3 files`
  // fold expands into three rows carrying nothing, a noisier transcript that
  // reads as "these tools were called with no arguments".
  //
  // The live path is where that bites: a batch invoked with `{}`. Daemon-built
  // groups carry no args across the boundary either (see
  // `daemon-tui-adapter.ts`), but they never reach this fold anyway —
  // `isCollapsibleTool` keys on display names ('ReadFile') while the adapter
  // fills `name` from the ACP kind ('read_file'), so an attached session is
  // already one row per call, with or without this setting.
  //
  // 日本語
  // `ui.showToolCallArgs`（ツール呼び出しの引数を表示する設定）がコンパクトな分割を解除してよいのは、このグループが
  // 引数の行でそれに見合う情報を出せる場合だけ — そうでないと `Read 3 files` の折りたたみが何も載せていない
  // 3 行に展開され、「これらのツールは引数なしで呼ばれた」と読める、より騒がしいトランスクリプトになる。
  //
  // それが問題になるのはライブ経路で、`{}` で呼ばれたバッチの場合。デーモンが構築したグループも境界を越えて
  // 引数を運ばない（`daemon-tui-adapter.ts` 参照）が、そもそもこの折りたたみには到達しない —
  // `isCollapsibleTool` は表示名（'ReadFile'）をキーにしているのに対し、アダプターは `name` を ACP の kind
  // （'read_file'）から埋めるため、接続されたセッションはこの設定の有無にかかわらず既に 1 呼び出し 1 行になっている。
  const hasRenderableToolCallArgs = useMemo(
    () =>
      showToolCallArgs &&
      inlineToolCalls.some(
        (t) => t.args != null && Object.keys(t.args).length > 0,
      ),
    [showToolCallArgs, inlineToolCalls],
  );

  // Determine which subagent tools currently have a pending confirmation.
  // Must be called unconditionally (Rules of Hooks) — before any early return.
  // 現在どのサブエージェントのツールが承認待ちかを判定する。
  // （フックの規則により）無条件に呼ぶ必要がある — 早期 return より前に置くこと。
  const subagentsAwaitingApproval = useMemo(
    () =>
      toolCalls.filter((tc) =>
        isAgentWithPendingConfirmation(tc.resultDisplay),
      ),
    [toolCalls],
  );

  // "First-come, first-served" focus lock: once a subagent's confirmation
  // appears, it keeps keyboard focus until the user resolves it. Only then
  // does focus move to the next pending subagent. This prevents the jarring
  // experience of focus jumping away while the user is mid-selection.
  // 「早い者勝ち」のフォーカスロック: あるサブエージェントの確認が表示されたら、ユーザーがそれを解決するまで
  // キーボードフォーカスを保持し続ける。解決されて初めて、次の承認待ちサブエージェントへフォーカスが移る。
  // これにより、ユーザーが選択している途中でフォーカスが飛んでいく不快な体験を防ぐ。
  // 【補足】useRef の値は再描画をまたいで保持され、変更しても再描画を起こさない（インスタンス変数に近い）。
  const focusedSubagentRef = useRef<string | null>(null);

  const stillPending = subagentsAwaitingApproval.some(
    (tc) => tc.callId === focusedSubagentRef.current,
  );
  if (!stillPending) {
    // Release stale lock and promote the next pending subagent (if any).
    // 古くなったロックを解放し、次の承認待ちサブエージェントがあれば昇格させる。
    focusedSubagentRef.current = subagentsAwaitingApproval[0]?.callId ?? null;
  }

  const focusedSubagentCallId = focusedSubagentRef.current;
  // When no subagent has a pending confirmation, fall back to the *first*
  // running subagent for keyboard focus. "First" (array order) is the
  // oldest — the one most likely to be the focal subagent. The legacy
  // Ctrl+E / Ctrl+F display shortcuts retired with the inline frame, so
  // the fallback is now mostly inert; it stays here so a future
  // re-introduction of inline keyboard surfaces has a focus target.
  // Note: during the live phase running subagent entries are filtered
  // out of `inlineToolCalls` (LiveAgentPanel owns those rows), so this
  // id can point at a tool that won't be rendered. That's harmless —
  // `isSubagentFocused` is only consumed inside the `inlineToolCalls`
  // map iteration; the hidden entry is never iterated, so no focus
  // prop ever reaches a missing DOM node.
  // 承認待ちのサブエージェントが無い場合は、キーボードフォーカスの代替として *最初の* 実行中サブエージェントを使う。
  // 「最初」（配列順）は最も古いもの — 注目されている可能性が最も高いサブエージェント。旧来の Ctrl+E / Ctrl+F の
  // 表示ショートカットはインラインフレームと共に廃止されたので、この代替は現在ほぼ作用しない。将来インラインの
  // キーボード操作面が再導入されたときのフォーカス先として残している。
  // 注意: ライブフェーズでは実行中サブエージェントのエントリは `inlineToolCalls` から除外される（LiveAgentPanel が
  // それらの行を担当）ので、この ID は描画されないツールを指すことがある。それは無害 — `isSubagentFocused` は
  // `inlineToolCalls` の map の反復内でのみ使われ、隠れたエントリは反復されないので、存在しない DOM ノードに
  // フォーカスの prop が届くことは無い。
  const runningSubagentCallId = useMemo(
    () =>
      toolCalls.find((tc) => isRunningAgent(tc.resultDisplay))?.callId ?? null,
    [toolCalls],
  );
  // Pending confirmation takes strict priority over running fallback.
  // 承認待ちは、実行中による代替より厳密に優先される。
  const keyboardFocusedSubagentCallId =
    focusedSubagentCallId ?? runningSubagentCallId;

  const hasSubagentPendingConfirmation = subagentsAwaitingApproval.length > 0;

  if (hideDetails) {
    if (isPending && inlineToolCalls.length === 0) return null;
    return (
      <HiddenToolDetailsSummary
        toolCalls={inlineToolCalls}
        contentWidth={contentWidth}
        expandHint={expandHint}
        summaryRef={summaryRef}
      />
    );
  }

  // Pure parallel agent group (≥2 agents, nothing else).
  //
  // Render through the SAME `inlineToolCalls` hand-off as every other group:
  // during the live phase, running / background subagents are owned by
  // LiveAgentPanel below the composer, so rendering them here too duplicated a
  // full agent roster inside the non-`<Static>` live frame. Once that frame
  // exceeds the terminal height, ink clears the whole screen (incl. scrollback)
  // on every repaint — the per-second elapsed/token ticks then make it fire
  // continuously, so scroll-up snaps straight back to the bottom (#5798, the
  // `shouldClearTerminalForFrame` path in ink). Showing only the agents the
  // panel is NOT displaying (terminal rows en route to `<Static>`) halves the
  // live frame and keeps it under the viewport. `totalAgentCount` keeps the
  // header's "N · done/N" honest, and `availableTerminalHeight` is a hard cap
  // backstop for degenerate cases (many agents finishing at once).
  //
  // Skipped in full-detail mode (fullDetail) so every agent
  // falls through to its own full ToolMessage instead of the dense panel.
  //
  // 日本語
  // 純粋な並列エージェントグループ（2 つ以上のエージェントのみ）。
  //
  // 他のすべてのグループと「同じ」`inlineToolCalls` の受け渡しを通して描画する: ライブフェーズでは、実行中 /
  // バックグラウンドのサブエージェントは入力欄の下の LiveAgentPanel が担当するので、ここでも描画すると
  // `<Static>` でないライブフレームの中にエージェント一覧全体が重複していた。そのフレームがターミナルの高さを
  // 超えると、ink は再描画のたびに（スクロールバックも含めて）画面全体をクリアする — 毎秒の経過時間/トークンの
  // 更新でそれが連続して起こり、上にスクロールしてもすぐ最下部へ戻されてしまう（#5798、ink の
  // `shouldClearTerminalForFrame` の経路）。パネルが表示して *いない* エージェント（`<Static>` へ向かう途中の
  // 終了済みの行）だけを表示することで、ライブフレームが半減しビューポート内に収まる。`totalAgentCount` により
  // ヘッダーの「N · done/N」を正しく保ち、`availableTerminalHeight` は極端なケース（多数のエージェントが同時に
  // 終了した場合）のための厳格な上限の安全策となる。
  //
  // 完全詳細モード（fullDetail）ではスキップし、各エージェントを高密度パネルではなく個別の完全な
  // ToolMessage として描画させる。
  if (
    !fullDetail &&
    isPureParallelAgentGroup(toolCalls) &&
    !hasSubagentPendingConfirmation
  ) {
    // `isPureParallelAgentGroup` already guarantees every entry is a subagent,
    // so `inlineToolCalls` (a subset) and `toolCalls.length` need no further
    // `isSubagentToolEntry` filtering here.
    // `isPureParallelAgentGroup` が全エントリがサブエージェントであることを既に保証しているので、
    // `inlineToolCalls`（その部分集合）と `toolCalls.length` に対して、ここで `isSubagentToolEntry` による
    // 追加のフィルタは不要。
    if (inlineToolCalls.length === 0) {
      return null;
    }
    return (
      <InlineParallelAgentsDisplay
        toolCalls={inlineToolCalls}
        contentWidth={contentWidth}
        totalAgentCount={toolCalls.length}
        // The height backstop guards only the live, non-`<Static>` frame. Once
        // committed (`isPending=false`) the rows live in `<Static>` with no
        // snap-back risk, and MainContent passes `staticAreaMaxItemHeight`
        // (>=100) here — forwarding that would let the cap fire on scrollback
        // and permanently hide completed agents behind "+N more". Pass
        // undefined (no cap) when committed, per the component's contract.
        // 高さの安全策は、ライブ（`<Static>` でない）フレームだけを守るためのもの。確定後（`isPending=false`）は
        // 行が `<Static>` 内にあり巻き戻りの危険が無く、さらに MainContent はここに `staticAreaMaxItemHeight`
        // （100 以上）を渡す — それを転送すると、スクロールバック上で上限が発動し、完了したエージェントが
        // 「+N more」の陰に恒久的に隠れてしまう。コンポーネントの契約どおり、確定後は undefined（上限なし）を渡す。
        availableTerminalHeight={
          isPending ? availableTerminalHeight : undefined
        }
      />
    );
  }

  // Hide the entire group when the live-phase filter leaves nothing
  // inline to render — i.e. a pure-running-subagent batch with no
  // pending approval. LiveAgentPanel below the composer is the
  // single source of truth for those rows; an empty
  // container floating above the panel would just be noise.
  // Terminal subagents (completed / failed / cancelled)
  // pass through `inlineToolCalls` because `unregisterForeground`'s
  // post-delete emit already dropped them from the panel snapshot,
  // and the inline path must render `SubagentScrollbackSummary`
  // immediately so the user keeps a record of the run.
  // (Gate on `isPending` so a degenerate empty `toolCalls=[]` in the
  // committed phase falls through to the expanded path harmlessly.)
  //
  // 日本語
  // ライブフェーズのフィルタの結果、インラインで描画するものが何も残らない場合はグループ全体を隠す —
  // つまり承認待ちの無い、実行中サブエージェントだけのバッチ。入力欄の下の LiveAgentPanel がそれらの行の
  // 唯一の情報源であり、パネルの上に浮かぶ空のコンテナはノイズにしかならない。
  // 終了状態のサブエージェント（completed / failed / cancelled）は `inlineToolCalls` を通過する。
  // `unregisterForeground` の削除後の通知で既にパネルのスナップショットから落ちており、インライン経路で
  // `SubagentScrollbackSummary` を直ちに描画して実行の記録を残す必要があるため。
  // （`isPending` を条件にしているので、確定フェーズで退化した空の `toolCalls=[]` は無害に展開経路へ流れる。）
  if (isPending && inlineToolCalls.length === 0) {
    return null;
  }

  // Memory-only groups get their own compact rendering with read/write
  // counts. Check BEFORE the partition logic so they aren't routed through
  // the collapsible/non-collapsible split. Skipped in full-detail
  // mode (fullDetail), and under `ui.showToolCallArgs`, so each memory op
  // renders as its own full ToolMessage — otherwise "Wrote 1 memory" would
  // hide the very parameters the setting exists to surface — rather than
  // collapsing to the "Recalled/Wrote N memories" badge.
  //
  // 日本語
  // 記憶操作だけのグループは、読み取り/書き込みの件数付きの専用のコンパクト表示にする。分割ロジックより *前* に
  // 判定し、折りたたみ可能/不可の振り分けを通らないようにする。完全詳細モード（fullDetail）と
  // `ui.showToolCallArgs` の下ではスキップし、各記憶操作を個別の完全な ToolMessage として描画する —
  // そうしないと「Wrote 1 memory」が、その設定が表に出すためにある引数そのものを隠してしまう —
  // 「Recalled/Wrote N memories」のバッジに潰すのではなく。
  const allMemOpsComplete =
    !fullDetail &&
    !hasRenderableToolCallArgs &&
    isMemoryOnlyGroup &&
    !hasErrorTool &&
    toolCalls.every((t) => t.status === ToolCallStatus.Success);
  if (allMemOpsComplete) {
    const readCount = memoryReadCount ?? 0;
    const writeCount = memoryWriteCount ?? 0;
    return (
      <Box flexDirection="column" width={contentWidth}>
        {readCount > 0 && (
          <Box paddingLeft={1}>
            <Text dimColor>
              {ICON.CIRCLE_FILLED + ' '}
              Recalled {readCount} {readCount === 1 ? 'memory' : 'memories'}
            </Text>
          </Box>
        )}
        {writeCount > 0 && (
          <Box paddingLeft={1}>
            <Text dimColor>
              {ICON.CIRCLE_FILLED + ' '}
              Wrote {writeCount} {writeCount === 1 ? 'memory' : 'memories'}
            </Text>
          </Box>
        )}
      </Box>
    );
  }

  // Force-expand ALL tools individually when the user must interact or
  // must see full details: confirmation prompts, errors, user-initiated
  // batches, focused shells, terminal subagents. Full-detail
  // mode (fullDetail) also forces it so every tool renders individually
  // instead of collapsing read/search into a partition summary, as does
  // `ui.showToolCallArgs` — an args row is meaningless on a batch that
  // collapsed its calls into a single "Read 3 files" line.
  //
  // 日本語
  // ユーザーが操作する必要がある、または詳細全体を見る必要がある場合は、全ツールを個別に強制展開する:
  // 確認プロンプト、エラー、ユーザーが起動したバッチ、フォーカス中のシェル、終了状態のサブエージェント。
  // 完全詳細モード（fullDetail）も、読み取り/検索を分割要約に潰さずに全ツールを個別に描画させるために強制展開し、
  // `ui.showToolCallArgs` も同様 — 呼び出しを 1 行の「Read 3 files」に潰したバッチでは、引数の行は意味をなさない。
  const hasTerminalSubagent = inlineToolCalls.some(isTerminalSubagentTool);
  const forceExpandAll =
    fullDetail ||
    hasRenderableToolCallArgs ||
    hasConfirmingTool ||
    hasSubagentPendingConfirmation ||
    hasErrorTool ||
    isEmbeddedShellFocused ||
    isUserInitiated ||
    hasTerminalSubagent;

  // Partition tools into collapsible (read/search/list → summary line)
  // and non-collapsible (edit/write/command/agent → individual display).
  // Matches Claude Code's `collapseReadSearchGroups` philosophy.
  // Canceled tools always render individually so partial output stays visible.
  // ツールを、折りたたみ可能（読み取り/検索/一覧 → 要約行）と折りたたみ不可（編集/書き込み/コマンド/エージェント →
  // 個別表示）に分割する。Claude Code の `collapseReadSearchGroups` の考え方に合わせている。
  // キャンセルされたツールは、途中までの出力が見えるよう常に個別に描画する。
  // 【補足】インライン画像を出力したツールも、画像を見せるために常に個別表示する。
  const collapsibleTools = forceExpandAll
    ? []
    : inlineToolCalls.filter(
        (t) =>
          isCollapsibleTool(t.name) &&
          t.status !== ToolCallStatus.Canceled &&
          !hasInlineImageOutput(t),
      );
  const nonCollapsibleTools = forceExpandAll
    ? inlineToolCalls
    : inlineToolCalls.filter(
        (t) =>
          !isCollapsibleTool(t.name) ||
          t.status === ToolCallStatus.Canceled ||
          hasInlineImageOutput(t),
      );

  // Memory badge — shared between all-collapsible and mixed paths.
  // In the all-collapsible path only read counts are reachable (write ops
  // use non-collapsible tools like WriteFile/Edit).
  // 記憶バッジ — 全て折りたたみ可能な経路と混在経路で共有する。
  // 全て折りたたみ可能な経路では読み取り件数だけが該当しうる（書き込み操作は WriteFile/Edit のような
  // 折りたたみ不可のツールを使うため）。
  const hasMemoryBadge =
    !isMemoryOnlyGroup &&
    ((memoryWriteCount ?? 0) > 0 || (memoryReadCount ?? 0) > 0);
  const memoryBadge = hasMemoryBadge ? (
    <Box paddingLeft={1}>
      <Text dimColor>
        {ICON.CIRCLE_FILLED + ' '}
        {[
          (memoryReadCount ?? 0) > 0 &&
            `Recalled ${memoryReadCount} ${memoryReadCount === 1 ? 'memory' : 'memories'}`,
          (memoryWriteCount ?? 0) > 0 &&
            `Wrote ${memoryWriteCount} ${memoryWriteCount === 1 ? 'memory' : 'memories'}`,
        ]
          .filter(Boolean)
          .join(', ')}
      </Text>
    </Box>
  ) : null;

  // When all tools are collapsible (pure read/search/list batch),
  // render summary line + memory badge if applicable.
  // すべてのツールが折りたたみ可能な場合（純粋な読み取り/検索/一覧のバッチ）は、
  // 要約行 + 該当すれば記憶バッジを描画する。
  if (collapsibleTools.length > 0 && nonCollapsibleTools.length === 0) {
    return (
      <Box flexDirection="column" width={contentWidth}>
        <CompactToolGroupDisplay
          toolCalls={collapsibleTools}
          contentWidth={contentWidth}
        />
        {memoryBadge}
      </Box>
    );
  }

  // Full expanded view for non-collapsible tools
  // 折りたたみ不可のツール向けの完全な展開表示
  // 【補足】ここから高さの配分計算:
  //   staticHeight = 下マージン 1 + 折りたたみ要約の行数 + 記憶バッジ 1 + 引数行の分
  //   結果を持つツール 1 件あたりの高さ = (全体 - staticHeight - 結果を持たない 1 行ツールの数) ÷ 結果を持つツール数
  //   （最低 1 行。fullDetail なら上限なし）
  const collapsibleSummaryHeight = estimateCompactToolGroupHeight(
    collapsibleTools,
    contentWidth,
  );
  const memoryBadgeHeight = hasMemoryBadge ? 1 : 0;
  // `ui.showToolCallArgs` draws an args row under each tool header. That row is
  // bounded to `TOOL_ARGS_INLINE_MAX_LINES` wrapped rows (ToolMessage.tsx), but
  // it renders outside `availableTerminalHeightPerToolMessage` (which only
  // reaches the result renderers) and outside `countOneLineToolCalls` (which
  // still counts a result-less tool as one line). Reserve it here, the way
  // `collapsibleSummaryHeight` is reserved, so the per-tool result budget below
  // does not hand out height the args rows have already spent.
  // `ui.showToolCallArgs` は各ツールの見出しの下に引数の行を描く。その行は折り返し後 `TOOL_ARGS_INLINE_MAX_LINES` 行に
  // 制限される（ToolMessage.tsx）が、`availableTerminalHeightPerToolMessage`（結果のレンダラーにしか届かない）の外側、
  // かつ `countOneLineToolCalls`（結果の無いツールを依然 1 行と数える）の外側に描画される。`collapsibleSummaryHeight` を
  // 確保するのと同じようにここで確保し、下のツールごとの結果の予算が、引数の行が既に使った高さを配ってしまわないようにする。
  const inlineArgsHeight = showToolCallArgs
    ? nonCollapsibleTools.filter(
        (t) => t.args != null && Object.keys(t.args).length > 0,
      ).length * TOOL_ARGS_INLINE_MAX_LINES
    : 0;
  // 【補足】`/* marginBottom */ 1` はコンテナの下マージン 1 行分を表す。
  const staticHeight =
    /* marginBottom */ 1 +
    collapsibleSummaryHeight +
    memoryBadgeHeight +
    inlineArgsHeight;
  // ToolConfirmationMessage still has its own padding={1}, so it needs
  // the -2 reservation. ToolMessage no longer pads itself (paddingX was
  // removed in the icon-alignment PR), so it gets the full contentWidth.
  // ToolConfirmationMessage は依然として自前の padding={1} を持つので、-2 の確保が必要。ToolMessage はもう自分で
  // パディングしない（アイコン位置揃えの PR で paddingX が削除された）ので、contentWidth 全体を受け取る。
  const confirmationInnerWidth = contentWidth - 2;

  let countToolCallsWithResults = 0;
  for (const tool of nonCollapsibleTools) {
    if (
      (tool.resultDisplay !== undefined && tool.resultDisplay !== '') ||
      hasInlineImageOutput(tool)
    ) {
      countToolCallsWithResults++;
    }
  }
  const countOneLineToolCalls =
    nonCollapsibleTools.length - countToolCallsWithResults;
  // In full-detail mode, lift the per-tool height truncation so
  // each tool's output renders in full (combined with forceShowResult below).
  // 完全詳細モードでは、ツールごとの高さの切り詰めを解除し、各ツールの出力を全文描画する
  // （下の forceShowResult と組み合わせて使う）。
  const availableTerminalHeightPerToolMessage = fullDetail
    ? undefined
    : availableTerminalHeight
      ? Math.max(
          Math.floor(
            (availableTerminalHeight - staticHeight - countOneLineToolCalls) /
              Math.max(1, countToolCallsWithResults),
          ),
          1,
        )
      : undefined;

  // 【補足】JSX 内の英語コメント「Summary line for collapsible tools」の訳: 折りたたみ可能なツール
  // （読み取り/検索/一覧）の要約行。
  return (
    <Box flexDirection="column" width={contentWidth} gap={0}>
      {/* Summary line for collapsible tools (read/search/list) */}
      {collapsibleTools.length > 0 && (
        <CompactToolGroupDisplay
          toolCalls={collapsibleTools}
          contentWidth={contentWidth}
        />
      )}
      {memoryBadge}
      {nonCollapsibleTools.map((tool) => {
        // 【補足】emphasis（強調度）: 承認待ちのツールは high、他に承認待ちがあれば low（目立たせない）、それ以外は medium。
        // forceShowResult: 完全詳細・ユーザー起動・確認待ち・エラー・サブエージェント承認待ち・終了済みサブエージェントのときは
        // 結果ブロックを必ず表示する。承認ダイアログ（ToolConfirmationMessage）は、最初の確認待ちツールの直下にだけ出す。
        const isConfirming = toolAwaitingApproval?.callId === tool.callId;
        const isSubagentFocused =
          isFocused &&
          !toolAwaitingApproval &&
          keyboardFocusedSubagentCallId === tool.callId;
        return (
          <Box key={tool.callId} flexDirection="column" minHeight={1}>
            <Box flexDirection="row" alignItems="center">
              <ToolMessage
                {...tool}
                availableTerminalHeight={availableTerminalHeightPerToolMessage}
                contentWidth={contentWidth}
                emphasis={
                  isConfirming
                    ? 'high'
                    : toolAwaitingApproval
                      ? 'low'
                      : 'medium'
                }
                activeShellPtyId={activeShellPtyId}
                embeddedShellFocused={embeddedShellFocused}
                config={config}
                fullDetail={fullDetail}
                showToolCallArgs={showToolCallArgs}
                forceShowResult={
                  fullDetail ||
                  isUserInitiated ||
                  tool.status === ToolCallStatus.Confirming ||
                  tool.status === ToolCallStatus.Error ||
                  isAgentWithPendingConfirmation(tool.resultDisplay) ||
                  isTerminalSubagentTool(tool)
                }
                isFocused={isSubagentFocused}
                isPending={isPending}
              />
            </Box>
            {tool.status === ToolCallStatus.Confirming &&
              isConfirming &&
              tool.confirmationDetails && (
                <ToolConfirmationMessage
                  confirmationDetails={tool.confirmationDetails}
                  config={config}
                  isFocused={isFocused}
                  availableTerminalHeight={
                    availableTerminalHeightPerToolMessage
                  }
                  contentWidth={confirmationInnerWidth}
                />
              )}
          </Box>
        );
      })}
    </Box>
  );
};
