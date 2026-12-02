/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * InlineParallelAgentsDisplay — dense inline panel for a tool group
 * that launched ≥2 `task_execution` subagents in one response (e.g.
 * `/review`'s 9-agent fan-out). Replaces the `Agent × 9 / <last name>`
 * one-liner from `CompactToolGroupDisplay`, which collapsed all useful
 * progress information into a count.
 *
 * Each row shows: status glyph · agent name · elapsed · tokens.
 * Rendered in BOTH phases via `ToolGroupMessage`'s `inlineToolCalls`
 * hand-off. During the live phase only terminal (completed / failed /
 * cancelled) agents render here — running / background ones are owned by
 * `LiveAgentPanel` below the composer — and an `availableTerminalHeight`
 * windowing backstop caps the panel height so the non-`<Static>` live
 * frame can't overflow and trigger ink's scroll snap-back. In the
 * committed phase the full roster renders with no cap, as the persistent
 * scrollback record. `totalAgentCount` keeps the header tally honest when
 * the rendered rows are a live-phase subset. Elapsed and token data fall
 * back to `AgentResultDisplay.executionSummary` when the registry entry
 * has been unregistered.
 *
 * 日本語
 * InlineParallelAgentsDisplay — 1 回の応答で 2 つ以上の `task_execution` サブエージェントを起動した
 * ツールグループ（例: `/review` の 9 エージェント並列実行（fan-out））向けの、情報密度の高いインライン
 * パネル。`CompactToolGroupDisplay` の `Agent × 9 / <最後の名前>` という 1 行表示（有用な進捗情報を
 * すべて件数に潰してしまう）を置き換える。
 *
 * 各行の表示: 状態記号 · エージェント名 · 経過時間 · トークン数。
 * `ToolGroupMessage` の `inlineToolCalls` 受け渡しにより、両方のフェーズで描画される。
 * ライブ（実行中）フェーズでは、終了状態（completed / failed / cancelled）のエージェントだけを
 * ここに描画する — 実行中 / バックグラウンドのものは入力欄（composer）の下の `LiveAgentPanel` が担当する —
 * また、`availableTerminalHeight` による表示範囲の切り詰め（windowing）を最後の安全策として
 * パネルの高さに上限をかけ、`<Static>` でないライブフレームがはみ出して ink のスクロールの巻き戻り
 * （snap-back）を引き起こさないようにする。確定（committed）フェーズでは、永続的なスクロールバックの記録として
 * 全エージェントを上限なしで描画する。描画される行がライブフェーズの部分集合であっても、
 * `totalAgentCount` によりヘッダーの集計を正しく保つ。レジストリのエントリが登録解除済みの場合、
 * 経過時間とトークンのデータは `AgentResultDisplay.executionSummary` にフォールバックする。
 *
 * 【補足】Ink の `<Static>` は一度描画したら再描画しない領域（確定済み履歴）。それ以外の「ライブフレーム」は
 * 毎回再描画されるため、ターミナル高さを超えると画面全体のクリアが発生しちらつく。
 * 呼び出し元: packages/cli/src/ui/components/messages/ToolGroupMessage.tsx。
 */

import type React from 'react';
import { useContext, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { type AgentResultDisplay } from '@qwen-code/qwen-code-core';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { theme } from '../../semantic-colors.js';
import { formatDuration, formatTokenCount } from '../../utils/formatters.js';
import {
  escapeAnsiCtrlCodes,
  sanitizeMultilineForDisplay,
} from '../../utils/textUtils.js';
import { TOOL_DISPLAY_BY_NAME } from '../../utils/tool-display-map.js';
import { localizeToolDisplayName } from '../../../i18n/index.js';
import { ICON } from '../../constants.js';

interface InlineParallelAgentsDisplayProps {
  toolCalls: readonly IndividualToolCallDisplay[];
  contentWidth: number;
  /**
   * Total agent count for the header when `toolCalls` is a subset
   * (e.g. only terminal agents during the live phase). When omitted,
   * defaults to the number of agent entries in `toolCalls`.
   *
   * 日本語
   * `toolCalls` が部分集合のとき（例: ライブフェーズ中の終了済みエージェントのみ）に、ヘッダーへ表示する
   * エージェントの総数。省略時は `toolCalls` 内のエージェント件数になる。
   */
  totalAgentCount?: number;
  /**
   * Hard cap on the panel's rendered height (rows). The panel renders
   * inside the non-`<Static>` live frame; if that frame exceeds the
   * terminal height, ink clears the whole screen on every repaint
   * (scroll snap-back / flicker — see ink `shouldClearTerminalForFrame`).
   * When set, the agent list windows to the most recent rows that fit,
   * leaving a "+N more" indicator. Omitted → no cap (committed phase,
   * where the row already lives in `<Static>`).
   *
   * 日本語
   * パネルの描画高さ（行数）の厳格な上限。パネルは `<Static>` でないライブフレーム内に描画される。
   * そのフレームがターミナルの高さを超えると、ink は再描画のたびに画面全体をクリアする
   * （スクロールの巻き戻り / ちらつき — ink の `shouldClearTerminalForFrame` を参照）。
   * 指定された場合、エージェント一覧は収まる範囲で最新の行だけを表示し、「+N more」の表示を残す。
   * 省略 → 上限なし（確定フェーズ。行は既に `<Static>` 内にある）。
   */
  availableTerminalHeight?: number;
}

/**
 * `agentId` in the registry is `${subagentName}-${parentToolCallId}` —
 * see `AgentTool.executeImpl` in core/src/tools/agent/agent.ts where the
 * id is constructed as `${subagentConfig.name}-${this.callId}`.
 * Reconstructing it here is the cheapest way to correlate a
 * `IndividualToolCallDisplay` with its live registry entry without
 * having to thread the id through the tool-result pipeline.
 *
 * 日本語
 * レジストリ上の `agentId` は `${subagentName}-${parentToolCallId}` である —
 * core/src/tools/agent/agent.ts の `AgentTool.executeImpl` で ID が
 * `${subagentConfig.name}-${this.callId}` として組み立てられている箇所を参照。
 * ここで ID を再構築するのが、ツール結果のパイプラインに ID を通さずに
 * `IndividualToolCallDisplay` と実行中のレジストリエントリを対応付ける最も安上がりな方法である。
 * 【補足】core 側の ID 組み立て形式が変わると、ここでの対応付けが静かに失敗する（経過時間などが出なくなる）点に注意。
 * 【注意: 実装との差異】現在の core では `AgentTool.executeImpl` というメソッドは無く、ID は
 * agent.ts の `AgentToolInvocation.execute()` 内で `${subagentConfig.name}-${this.callId ?? randomUUID().slice(0, 8)}`
 * として組み立てられている（形式自体は一致）。
 */
function deriveAgentId(
  toolCall: IndividualToolCallDisplay,
  resultDisplay: AgentResultDisplay,
): string {
  return `${resultDisplay.subagentName}-${toolCall.callId}`;
}

// 【補足】型ガード（type guard）関数。戻り値型 `rd is AgentResultDisplay` により、true を返した後の
// 呼び出し側では rd が AgentResultDisplay 型として扱われる（Java の instanceof + キャストを 1 つにしたもの）。
// resultDisplay の type が 'task_execution'（サブエージェント実行結果）かどうかで判定する。
function isAgentResult(
  rd: IndividualToolCallDisplay['resultDisplay'],
): rd is AgentResultDisplay {
  return (
    typeof rd === 'object' &&
    rd !== null &&
    'type' in rd &&
    (rd as AgentResultDisplay).type === 'task_execution'
  );
}

// 【補足】1 行分の表示データ。静的なツール呼び出しのスナップショットと、ライブのレジストリ情報を合成したもの。
interface RowData {
  agentId: string;
  callId: string;
  name: string;
  status: AgentResultDisplay['status'];
  /** Set when registry has a live entry — drives activity + elapsed. （レジストリに実行中エントリがあるときに設定される。直近の活動と経過時間の表示に使う） */
  startTime?: number;
  endTime?: number;
  /**
   * Fallback total duration for terminal rows whose registry entry has
   * been unregistered (foreground subagents drop from the registry on
   * `unregisterForeground`, so `startTime`/`endTime` go undefined).
   * Sourced from `AgentResultDisplay.executionSummary.totalDurationMs`.
   *
   * 日本語
   * レジストリのエントリが登録解除された終了済みの行向けの、合計所要時間のフォールバック値
   * （フォアグラウンドのサブエージェントは `unregisterForeground` でレジストリから外れるため、
   * `startTime`/`endTime` が undefined になる）。値は `AgentResultDisplay.executionSummary.totalDurationMs` から取る。
   */
  fallbackElapsedMs?: number;
  recentActivity?: { name: string; description?: string };
  tokenCount?: number;
}

function activityLabel(row: RowData): string {
  // `row.recentActivity` was snapshotted in the rows useMemo by reading
  // `registry.get(agentId).recentActivities.at(-1)`. The registry
  // intentionally mutates that array in place via `appendActivity`,
  // not by replacing the reference — the rows memo's `now`-keyed
  // re-read is what surfaces the latest entry on each tick. Treat the
  // value here as a tick-snapshot only; do NOT close over the
  // registry's live array.
  // `row.recentActivity` は、rows の useMemo 内で `registry.get(agentId).recentActivities.at(-1)` を読んで
  // スナップショットしたもの。レジストリは `appendActivity` でその配列を（参照を差し替えるのではなく）
  // 意図的にその場で変更（mutate）する — 各ティックで最新のエントリを表に出しているのは、
  // rows のメモが `now` をキーにして読み直しているから。ここでの値はティック時点のスナップショットとしてのみ扱い、
  // レジストリの生きた配列をクロージャで捕捉しないこと。
  const last = row.recentActivity;
  if (!last) return '';
  const display = localizeToolDisplayName(
    TOOL_DISPLAY_BY_NAME[last.name] ?? last.name,
  );
  // 【補足】説明文中の改行（前後の空白ごと）を半角スペース 1 つにまとめ、1 行に収める。
  const desc = last.description?.replace(/\s*\n\s*/g, ' ').trim();
  return desc ? `${display} ${desc}` : display;
}

// 【補足】状態 → 行頭記号と色の対応。実行中/バックグラウンドは ○（警告色）、完了は ✔（成功色）、
// 失敗は ✖（エラー色）、キャンセルは ✖（警告色）。
function statusGlyph(status: AgentResultDisplay['status']): {
  glyph: string;
  color: string;
} {
  switch (status) {
    case 'running':
    case 'background':
      return { glyph: ICON.CIRCLE_EMPTY, color: theme.status.warning };
    case 'completed':
      return { glyph: '✔', color: theme.status.success };
    case 'failed':
      return { glyph: '✖', color: theme.status.error };
    case 'cancelled':
      return { glyph: '✖', color: theme.status.warning };
    default:
      return { glyph: '·', color: theme.text.secondary };
  }
}

function elapsedLabel(row: RowData, now: number): string {
  // Prefer live registry timing while the agent is still tracked, fall
  // back to the terminal `executionSummary.totalDurationMs` so the
  // elapsed column survives `unregisterForeground` (otherwise completed
  // rows lose their duration the moment they finish — visible as the
  // "✔ Agent 2: Security review  8.1k tok" gap in real runs).
  // エージェントがまだ追跡されている間はレジストリのライブ計時を優先し、無ければ終了時の
  // `executionSummary.totalDurationMs` にフォールバックする。これにより経過時間の列が
  // `unregisterForeground` 後も残る（そうしないと完了した行は終了した瞬間に所要時間を失い、
  // 実際の実行では「✔ Agent 2: Security review  8.1k tok」のように時間が抜けて見える）。
  // 【補足】表示は秒単位に切り捨て（Math.floor(ms / 1000) * 1000）、末尾のゼロ単位は省く。
  let ms: number | undefined;
  if (row.startTime !== undefined) {
    const end = row.endTime ?? now;
    ms = Math.max(0, end - row.startTime);
  } else if (row.fallbackElapsedMs !== undefined) {
    ms = Math.max(0, row.fallbackElapsedMs);
  }
  if (ms === undefined) return '';
  return formatDuration(Math.floor(ms / 1000) * 1000, {
    hideTrailingZeros: true,
  });
}

// Width budget for the agent-name column. Sized to fit /review's
// labels like `Agent 6c: Maintainer` and `Agent 7: Build & Test` at
// their full length while leaving room for the activity column on a
// typical 100-col content width. Names longer than this truncate in
// the middle (`Agent 1: Corr…tness review`) so both the agent number
// and the trailing suffix stay readable.
// エージェント名の列の幅。/review のラベル（`Agent 6c: Maintainer` や `Agent 7: Build & Test` など）を
// 全長のまま収めつつ、一般的な 100 列の本文幅で活動内容の列の余地を残せる大きさにしている。
// これより長い名前は中央を省略する（`Agent 1: Corr…tness review`）ので、エージェント番号と末尾の両方が読める。
const NAME_COL_WIDTH = 26;

// 【補足】max 文字を超える文字列の中央を「…」で省略する。前半に ceil、後半に floor の文字数を割り当てる。
// 例: truncateMiddle('abcdefghij', 5) → 'ab…ij'
function truncateMiddle(input: string, max: number): string {
  if (input.length <= max) return input;
  if (max <= 1) return input.slice(0, max);
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return `${input.slice(0, head)}…${input.slice(input.length - tail)}`;
}

export const InlineParallelAgentsDisplay: React.FC<
  InlineParallelAgentsDisplayProps
> = ({ toolCalls, contentWidth, totalAgentCount, availableTerminalHeight }) => {
  // 【補足】useContext で React Context から Config（CLI 全体の設定・サービスの集約オブジェクト）を取得する。
  // ここではバックグラウンドタスクのレジストリ（実行中サブエージェントの情報）を引くために使う。
  const config = useContext(ConfigContext);

  // Static slice of agent calls for this group. The caller already
  // determined this group qualifies, but we re-filter defensively so
  // the component is robust to mixed groups (e.g. a sibling Shell call
  // accidentally landing in the same toolCalls payload).
  // このグループのエージェント呼び出しの静的な切り出し。呼び出し元で既に対象グループと判定済みだが、
  // 混在グループ（例: 兄弟の Shell 呼び出しが誤って同じ toolCalls に入った場合）にも耐えられるよう、
  // 防御的にもう一度フィルタする。
  const agentEntries = useMemo(() => {
    const out: Array<{
      toolCall: IndividualToolCallDisplay;
      result: AgentResultDisplay;
    }> = [];
    for (const tc of toolCalls) {
      if (isAgentResult(tc.resultDisplay)) {
        out.push({ toolCall: tc, result: tc.resultDisplay });
      }
    }
    return out;
  }, [toolCalls]);

  // 1s wall-clock tick to refresh elapsed / activity columns while
  // any agent in the batch is still live. Gating prevents the
  // interval from firing forever after the batch settles.
  // バッチ内のいずれかのエージェントがまだ実行中の間、経過時間 / 活動内容の列を更新するための
  // 1 秒ごとの壁時計ティック。条件付きにすることで、バッチが落ち着いた後もインターバルが永遠に動き続けるのを防ぐ。
  const [now, setNow] = useState(() => Date.now());
  // `AgentResultDisplay.status` is exhaustively
  // `'running' | 'completed' | 'failed' | 'cancelled' | 'background'`
  // (see core/src/tools/tools.ts). The two arms below cover every
  // non-terminal value; the remaining three are terminal and don't
  // need a tick. If a new non-terminal status is ever added upstream,
  // the interval will stop early and elapsed/activity will freeze for
  // that row — add the new value here to keep the tick alive.
  // `AgentResultDisplay.status` は網羅的に `'running' | 'completed' | 'failed' | 'cancelled' | 'background'`
  // である（core/src/tools/tools.ts 参照）。下の 2 つの分岐が非終了状態のすべてを網羅し、残り 3 つは終了状態で
  // ティックが不要。上流で新しい非終了状態が追加された場合、インターバルが早く止まり、その行の経過時間/活動内容が
  // 固まってしまう — ティックを維持するにはここに新しい値を追加すること。
  const hasLiveAgent = useMemo(
    () =>
      agentEntries.some(
        (e) =>
          e.result.status === 'running' || e.result.status === 'background',
      ),
    [agentEntries],
  );
  // 【補足】useEffect の戻り値（クリーンアップ関数）で clearInterval する。hasLiveAgent が false に変わるか
  // コンポーネントがアンマウントされるとタイマーが解除される（タイマーのリーク防止）。
  useEffect(() => {
    if (!hasLiveAgent) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasLiveAgent]);

  // Reconcile static toolCall snapshot with live registry data so
  // activity / elapsed / tokens stay fresh. `now` participates in the
  // dependency so each tick re-reads the registry — `appendActivity`
  // mutates `recentActivities` in place, so without a tick the
  // component would freeze on the first row of activity.
  // 静的なツール呼び出しのスナップショットとライブのレジストリデータを突き合わせ、活動内容 / 経過時間 /
  // トークン数を最新に保つ。`now` を依存配列に含めているので、ティックごとにレジストリを読み直す —
  // `appendActivity` は `recentActivities` をその場で変更するので、ティックが無いと
  // コンポーネントは最初の活動内容のまま固まってしまう。
  const rows: RowData[] = useMemo(() => {
    const registry = config?.getBackgroundTaskRegistry();
    // Touch `now` so a future "remove dead dep" cleanup can't silently
    // freeze the panel — the registry mutates in place and we need to
    // re-read on every tick to surface fresh activity.
    // `now` に触れておくことで、将来の「使われていない依存を削除する」整理で静かにパネルが固まるのを防ぐ —
    // レジストリはその場で変更されるので、新しい活動内容を出すにはティックごとに読み直す必要がある。
    void now;
    return agentEntries.map(({ toolCall, result }) => {
      const agentId = deriveAgentId(toolCall, result);
      const live = registry?.get(agentId);
      const recent = live?.recentActivities?.at(-1);
      return {
        agentId,
        callId: toolCall.callId,
        name: result.taskDescription || result.subagentName,
        status: result.status,
        startTime: live?.startTime,
        endTime: live?.endTime,
        fallbackElapsedMs: result.executionSummary?.totalDurationMs,
        recentActivity: recent
          ? { name: recent.name, description: recent.description }
          : undefined,
        // 【補足】トークン数の優先順位: ツール結果の tokenCount → ライブの出力トークン数 → 実行サマリーの出力トークン数。
        tokenCount:
          result.tokenCount ??
          live?.stats?.outputTokens ??
          result.executionSummary?.outputTokens,
      };
    });
  }, [agentEntries, config, now]);

  if (rows.length === 0) return null;

  const doneCount = rows.filter(
    (r) =>
      r.status === 'completed' ||
      r.status === 'failed' ||
      r.status === 'cancelled',
  ).length;
  const total = totalAgentCount ?? rows.length;
  const headerLabel = `Parallel agents · ${total} · ${doneCount}/${total} done`;

  // Height backstop: the panel lives in the non-`<Static>` live frame, so its
  // total height must stay within budget or ink clears the whole terminal on
  // every repaint (scroll snap-back). The header always costs 1 row; when rows
  // overflow, the "+N more" indicator costs another. Window to the most recent
  // rows that still fit AFTER reserving those lines, so the rendered height
  // (header + optional indicator + visibleRows) never exceeds the budget — even
  // at degenerate budgets ≤ 2, where we drop all rows (and at a budget of 1 the
  // indicator too, leaving just the header whose label still states the total).
  // A budget ≤ 0 / undefined means "no cap" (committed phase — already in
  // `<Static>`).
  // 高さの安全策: パネルは `<Static>` でないライブフレーム内にあるので、合計の高さを予算内に収めないと、
  // ink が再描画のたびにターミナル全体をクリアする（スクロールの巻き戻り）。ヘッダーは常に 1 行を使い、
  // 行があふれた場合は「+N more」表示がさらに 1 行を使う。それらの行を確保した *後で* なお収まる最新の行だけを
  // 表示するので、描画の高さ（ヘッダー + 任意の表示 + visibleRows）は予算を決して超えない — 予算が 2 以下の
  // 極端な場合も同様で、そのときはすべての行を落とす（予算 1 では「+N more」表示も落とし、総数を示すラベル付きの
  // ヘッダーだけを残す）。予算が 0 以下 / undefined は「上限なし」を意味する（確定フェーズ — 既に `<Static>` 内）。
  // 【補足】具体例: 予算 5・行 10 件 → rowsFit = 3、末尾 3 件を表示し「… +7 more agents」。
  const hasBudget =
    availableTerminalHeight != null && availableTerminalHeight > 0;
  let overflowCount = 0;
  let visibleRows = rows;
  if (hasBudget && rows.length + 1 > availableTerminalHeight) {
    // header (1) + all rows would exceed the budget → window.
    // ヘッダー(1) + 全行 が予算を超える → 表示範囲を切り詰める。
    if (availableTerminalHeight >= 2) {
      // Reserve 1 row for the header and 1 for the "+N more" indicator; the
      // remainder is for rows.
      // ヘッダー用に 1 行、「+N more」表示用に 1 行を確保し、残りを行に使う。
      const rowsFit = availableTerminalHeight - 2;
      overflowCount = rows.length - rowsFit;
      visibleRows = rowsFit > 0 ? rows.slice(rows.length - rowsFit) : [];
    } else {
      // Budget of 1: only the header fits — drop every row and the indicator
      // too. The header label still states the total agent count.
      // 予算 1: ヘッダーしか収まらない — すべての行と「+N more」表示も落とす。
      // ヘッダーのラベルにはエージェントの総数が引き続き表示される。
      visibleRows = [];
    }
  }

  // 【補足】以下の JSX 内にある英語コメントの訳:
  // - ヘッダー: truncate-end でヘッダーを 1 行に保つ — 高さの安全策はこれを 1 行として計上しており、
  //   これが無いと狭いターミナルで折り返されてはみ出してしまう。
  // - 「+N more」表示: 同様に 1 行。安全策はこの表示用に 1 行だけ確保している。
  // - 不変条件（INVARIANT）: ヘッダー(1) + 任意の「+N more」表示(1) + 各 AgentRow(1) は、それぞれちょうど 1 行で
  //   描画されなければならない。上の高さの安全策（rowsFit = 予算 - 2）はそれぞれを 1 行として数えている。
  //   どれかが複数行になるとフレームが予算を超え、ここで防いでいる shouldClearTerminalForFrame による
  //   巻き戻りが再発する。ここと AgentRow のすべての Text に wrap="truncate-end" を付けることで担保している。
  return (
    <Box flexDirection="column" width={contentWidth} paddingX={1}>
      <Box>
        {/* truncate-end keeps the header to 1 line — the backstop budgets it as
            one row; without it a narrow terminal would wrap it and overflow. */}
        <Text bold color={theme.text.accent} wrap="truncate-end">
          {headerLabel}
        </Text>
      </Box>
      {overflowCount > 0 && (
        <Box>
          {/* Likewise 1 line: the backstop reserves a single row for this. */}
          <Text color={theme.text.secondary} wrap="truncate-end">
            … +{overflowCount} more {overflowCount === 1 ? 'agent' : 'agents'}
          </Text>
        </Box>
      )}
      {/* INVARIANT: header (1) + optional overflow indicator (1) + each AgentRow
          (1) must each render exactly 1 terminal line. The height backstop above
          (rowsFit = budget - 2) counts one line apiece; if any grows to multiple
          lines the frame would exceed the budget and re-trigger the
          shouldClearTerminalForFrame snap-back this guards against. Enforced by
          wrap="truncate-end" on every Text here and in AgentRow. */}
      {visibleRows.map((row) => (
        <AgentRow key={row.agentId} row={row} now={now} />
      ))}
    </Box>
  );
};

// INVARIANT: must render exactly ONE terminal line. The parent's height
// backstop (rowsFit = availableTerminalHeight - 2) assumes one line per row;
// all Text elements below use wrap="truncate-end" to hold that. Do not add
// wrapping/multi-line content here without revisiting that windowing math.
// 不変条件: ちょうど 1 行で描画しなければならない。親の高さの安全策（rowsFit = availableTerminalHeight - 2）は
// 1 行につき 1 エージェントを前提としており、下のすべての Text 要素は wrap="truncate-end" でそれを守っている。
// 表示範囲の計算を見直さずに、折り返しや複数行の内容をここへ追加しないこと。
const AgentRow: React.FC<{ row: RowData; now: number }> = ({ row, now }) => {
  const { glyph, color } = statusGlyph(row.status);
  const safeName = escapeAnsiCtrlCodes(row.name);
  const displayName = truncateMiddle(safeName, NAME_COL_WIDTH);
  // sanitizeMultilineForDisplay: LLM-generated descriptions can carry bare
  // C0 controls that escapeAnsiCtrlCodes passes through — matches the
  // hardened dialog Progress rows and ToolMessage approval context.
  // sanitizeMultilineForDisplay: LLM が生成した説明文には、escapeAnsiCtrlCodes が素通りさせる
  // 生の C0 制御文字が含まれることがある — 堅牢化済みのダイアログの Progress 行や、ToolMessage の承認コンテキストと
  // 同じ処理に揃えている。
  const activity = sanitizeMultilineForDisplay(activityLabel(row));
  const elapsed = elapsedLabel(row, now);
  const tokens =
    row.tokenCount && row.tokenCount > 0
      ? formatTokenCount(row.tokenCount)
      : '';
  const trailingParts: string[] = [];
  if (elapsed) trailingParts.push(elapsed);
  if (tokens) trailingParts.push(`${tokens} tok`);
  const trailing = trailingParts.join(' · ');

  // Right-align `trailing` (elapsed · tokens) by giving the activity
  // column flexGrow:1 — it consumes all remaining horizontal space,
  // pinning the trailing column to the right edge. Without flexGrow
  // the trailing column hugs the activity text, so each row's
  // trailing sits at a different x position and the panel reads as
  // visually noisy.
  // 活動内容の列に flexGrow:1 を与えて残りの横幅をすべて使わせることで、`trailing`（経過時間 · トークン数）を
  // 右端に寄せる。flexGrow が無いと trailing の列が活動内容のテキストに密着し、行ごとに trailing の x 位置が
  // ばらばらになってパネルが雑然と見える。
  return (
    <Box flexDirection="row">
      <Box flexShrink={0} marginRight={1}>
        <Text color={color} wrap="truncate-end">
          {glyph}
        </Text>
      </Box>
      <Box flexShrink={0} marginRight={1} width={NAME_COL_WIDTH}>
        <Text wrap="truncate-end">{displayName}</Text>
      </Box>
      <Box flexShrink={1} flexGrow={1} marginRight={1}>
        <Text color={theme.text.secondary} wrap="truncate-end">
          {activity}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text color={theme.text.secondary} wrap="truncate-end">
          {trailing}
        </Text>
      </Box>
    </Box>
  );
};
