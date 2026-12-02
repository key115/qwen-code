/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つのツール呼び出し（Read、Edit、Shell、MCP、サブエージェントなど）を
// 会話履歴に表示するコンポーネント ToolMessage。見出し行（状態記号・ツール名・説明・経過時間）と、
// ツール結果（resultDisplay）の種類に応じた本文（Markdown/プレーンテキスト、diff、ANSI のシェル出力、
// TODO リスト、プラン、サブエージェントの承認待ち・完了サマリー、画像など）を描画する。
// 主な利用元: messages/ToolGroupMessage.tsx（ツール呼び出しのグループ表示から 1 件ずつ描画）。
// formatInlineToolArgsJson は ui/opentui/transcript-view.tsx からも使われる。
// 端末に出す文字列のうち、モデルやツール由来の信頼できないもの（ファイル内容、サブエージェント名、
// 引数 JSON など）は sanitizeTerminalText / escapeAnsiCtrlCodes で制御文字を無害化してから表示する。
import React from 'react';
import { Box, Text } from 'ink';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ToolCallStatus } from '../../types.js';
import { DiffRenderer } from './DiffRenderer.js';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import { AnsiOutputText, ShellStatsBar } from '../AnsiOutput.js';
import type { ShellStatsBarProps } from '../AnsiOutput.js';
import { MaxSizedBox, MINIMUM_MAX_HEIGHT } from '../shared/MaxSizedBox.js';
import { TodoDisplay } from '../TodoDisplay.js';
import { FindingsDisplay } from '../FindingsDisplay.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  TodoResultDisplay,
  FindingsResultDisplay,
  AgentResultDisplay,
  PlanResultDisplay,
  AnsiOutputDisplay,
  AdvisorDisplay,
  McpToolProgressData,
  FileDiff,
  TerminalImageDisplay,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { AnsiOutput } from '@qwen-code/qwen-code-core/utils/terminalSerializer.js';
import {
  formatVisionBridgeNoticeDisplay,
  isVisionBridgeNoticeDisplay,
} from '@qwen-code/qwen-code-core/services/visionBridge/vision-bridge-service.js';
import { AGENT_TOOL_NAMES } from '../../utils/agent-tool-names.js';
import {
  formatAdvisorDisplay,
  isAdvisorDisplay,
  isTerminalImageDisplay,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { ToolConfirmationMessage } from './ToolConfirmationMessage.js';
import { PlanSummaryDisplay } from '../PlanSummaryDisplay.js';
import { ShellInputPrompt } from '../ShellInputPrompt.js';
import { SHELL_COMMAND_NAME, SHELL_NAME, ICON } from '../../constants.js';
import { isCollapsibleTool } from '../../utils/tool-group-summary.js';
import { t, localizeToolDisplayName } from '../../../i18n/index.js';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { formatDuration, formatTokenCount } from '../../utils/formatters.js';
import { theme } from '../../semantic-colors.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../../config/settings.js';

import {
  escapeAnsiCtrlCodes,
  sanitizeTerminalText,
  getCachedStringWidth,
  sanitizeMultilineForDisplay,
  toCodePoints,
} from '../../utils/textUtils.js';
import { TOOL_DISPLAY_BY_NAME } from '../../utils/tool-display-map.js';
import { toggleKeyHint } from './ConversationMessages.js';

import {
  ToolStatusIndicator,
  STATUS_INDICATOR_WIDTH,
} from '../shared/ToolStatusIndicator.js';
import { ToolElapsedTime } from '../shared/ToolElapsedTime.js';
import { TerminalImage } from '../TerminalImage.js';
import { formatInlineImageOverflow } from '../../utils/inline-image-parts.js';
import { AdvisorMessage } from './AdvisorMessage.js';

// How many of the subagent's prior tool calls to list above an approval
// prompt — enough to show what led up to the request without pushing the
// confirmation itself off-screen.
// （承認プロンプトの上に、サブエージェントの直前のツール呼び出しを何件まで並べるか。
// 要求に至った経緯を見せるには十分で、確認そのものを画面外へ押し出さない程度の件数。）
const APPROVAL_CONTEXT_CALLS = 3;

// 【補足】高さ計算用の定数。availableTerminalHeight から見出し等の分を差し引いて本文の高さを決める。
const STATIC_HEIGHT = 1;
const RESERVED_LINE_COUNT = 5; // for tool name, status, padding etc. （ツール名・状態・余白などの分）
const MIN_LINES_SHOWN = 2; // show at least this many lines （最低でもこの行数は表示する）
const DEFAULT_SHELL_OUTPUT_MAX_LINES = 5;

// Large threshold to ensure we don't cause performance issues for very large
// outputs that will get truncated further MaxSizedBox anyway.
// （どうせ MaxSizedBox でさらに切り詰められる非常に大きな出力で、性能問題を起こさないための大きめの閾値。）
const MAXIMUM_RESULT_DISPLAY_CHARACTERS = 1000000;

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
export type TextEmphasis = 'high' | 'medium' | 'low';
// 【補足】Pick<型, キー> は既存の型から指定したプロパティだけを抜き出した新しい型を作るユーティリティ型。
type DiffResultDisplay = Pick<
  FileDiff,
  | 'fileDiff'
  | 'fileName'
  | 'truncatedForSession'
  | 'fileDiffLength'
  | 'fileDiffTruncated'
>;

// 【補足】プレーンテキストを maxHeight 行に収まるよう、末尾側の表示行だけを残して切り出す。
// MaxSizedBox に巨大な文字列をそのまま渡すと全行を折り返し計算して重いため、先に軽量に切っておく【推測】。
// 手順:
//   1. コードポイント単位で走査し、表示幅（全角は 2）を足し込んで maxWidth で折り返し行を作る
//   2. 各表示行の後ろが本物の改行（hard）か折り返し（soft）かを記録する
//   3. 直近 visibleContentHeight 行だけを保持（古い行は shift で捨てる）
//   4. 収まるなら元の文字列をそのまま、収まらないなら残した行・隠れた行数・境界情報を返す
// 返り値の hiddenLinesCount は MaxSizedBox の additionalHiddenLinesCount、sourceBoundaries は
// MaxSizedBox の sourceBoundaries（コピー時の行連結情報）として渡される（StringResultRenderer）。
function sliceTextForMaxHeight(
  text: string,
  maxHeight: number | undefined,
  maxWidth: number,
): {
  text: string;
  hiddenLinesCount: number;
  sourceBoundaries?: Array<{ kind: 'soft' | 'hard'; joiner: string }>;
} {
  if (maxHeight === undefined) {
    return { text, hiddenLinesCount: 0 };
  }

  const targetMaxHeight = Math.max(Math.round(maxHeight), MINIMUM_MAX_HEIGHT);
  const visibleContentHeight = targetMaxHeight - 1;
  const visualWidth = Math.max(1, Math.floor(maxWidth));
  const visibleLines: Array<{
    text: string;
    breakAfter: { kind: 'soft' | 'hard'; joiner: string } | null;
  }> = [];
  let visualLineCount = 0;
  let currentLine = '';
  let currentLineWidth = 0;

  const appendVisibleLine = (
    line: string,
    breakAfter: { kind: 'soft' | 'hard'; joiner: string } | null,
  ) => {
    visualLineCount += 1;
    visibleLines.push({ text: line, breakAfter });
    if (visibleLines.length > visibleContentHeight) {
      visibleLines.shift();
    }
  };

  const flushCurrentLine = (
    breakAfter: { kind: 'soft' | 'hard'; joiner: string } | null,
  ) => {
    appendVisibleLine(currentLine, breakAfter);
    currentLine = '';
    currentLineWidth = 0;
  };

  for (const char of toCodePoints(text)) {
    if (char === '\n') {
      flushCurrentLine({ kind: 'hard', joiner: '\n' });
      continue;
    }

    const charWidth = Math.max(getCachedStringWidth(char), 1);
    if (currentLineWidth > 0 && currentLineWidth + charWidth > visualWidth) {
      flushCurrentLine({ kind: 'soft', joiner: '' });
    }

    currentLine += char;
    currentLineWidth += charWidth;
  }

  flushCurrentLine(null);

  if (visualLineCount <= targetMaxHeight) {
    return { text, hiddenLinesCount: 0 };
  }

  const hiddenLinesCount = visualLineCount - visibleContentHeight;
  return {
    text: visibleLines.map((line) => line.text).join('\n'),
    hiddenLinesCount,
    sourceBoundaries: visibleLines
      .slice(0, -1)
      .map((line) => line.breakAfter ?? { kind: 'hard', joiner: '\n' }),
  };
}

// 【補足】判別可能なユニオン型（discriminated union）。type フィールドの値で data の型が決まり、
// `if (r.type === 'diff')` と書くと TypeScript がその分岐内で data を自動的に絞り込む。
// Java ならインターフェース＋サブクラス群＋instanceof で表現するところ。
type DisplayRendererResult =
  | { type: 'none' }
  | { type: 'todo'; data: TodoResultDisplay }
  | { type: 'findings'; data: FindingsResultDisplay }
  | { type: 'plan'; data: PlanResultDisplay }
  | { type: 'advisor'; data: AdvisorDisplay }
  | { type: 'string'; data: string }
  | { type: 'diff'; data: { fileDiff: string; fileName: string } }
  | { type: 'task'; data: AgentResultDisplay }
  | { type: 'image'; data: TerminalImageDisplay }
  | { type: 'ansi'; data: AnsiOutput; stats?: ShellStatsBarProps };

/**
 * Custom hook to determine the type of result display and return appropriate rendering info
 *
 * 日本語
 * 結果表示（resultDisplay）の種類を判定し、適切な描画情報を返すカスタムフック。
 *
 * 【補足】resultDisplay は core 側の各ツールが返す表示用データ（packages/core/src/tools/tools.ts の
 * ToolResultDisplay 系）で、文字列またはさまざまな形のオブジェクト。unknown として受け取り、
 * 型ガード関数や `'type' in x` によるプロパティ検査で順に判定する。どれにも当たらなければ
 * 文字列（オブジェクトなら JSON 文字列化）として扱う。
 */
const useResultDisplayRenderer = (
  resultDisplay: unknown,
): DisplayRendererResult =>
  React.useMemo(() => {
    if (!resultDisplay) {
      return { type: 'none' };
    }

    if (isTerminalImageDisplay(resultDisplay)) {
      return { type: 'image', data: resultDisplay };
    }

    if (isAdvisorDisplay(resultDisplay)) {
      return {
        type: 'advisor',
        data: resultDisplay,
      };
    }

    // Check for TodoResultDisplay
    // TodoResultDisplay かどうかを確認する。
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'todo_list'
    ) {
      return {
        type: 'todo',
        data: resultDisplay as TodoResultDisplay,
      };
    }

    // Check for FindingsResultDisplay
    // FindingsResultDisplay かどうかを確認する。
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'findings_list'
    ) {
      return {
        type: 'findings',
        data: resultDisplay as FindingsResultDisplay,
      };
    }

    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'plan_summary'
    ) {
      return {
        type: 'plan',
        data: resultDisplay as PlanResultDisplay,
      };
    }

    // Check for SubagentExecutionResultDisplay (for non-task tools)
    // SubagentExecutionResultDisplay（task 以外のツール向け）かどうかを確認する。
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'task_execution'
    ) {
      return {
        type: 'task',
        data: resultDisplay as AgentResultDisplay,
      };
    }

    // Check for FileDiff
    // FileDiff（ファイル差分）かどうかを確認する。
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'fileDiff' in resultDisplay
    ) {
      return {
        type: 'diff',
        data: resultDisplay as DiffResultDisplay,
      };
    }

    // Check for McpToolProgressData
    // McpToolProgressData（MCP ツールの進捗通知）かどうかを確認する。進捗は 1 行の文字列に整形する。
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'mcp_tool_progress'
    ) {
      const progress = resultDisplay as McpToolProgressData;
      const msg = progress.message ?? `Progress: ${progress.progress}`;
      const totalStr = progress.total != null ? `/${progress.total}` : '';
      return {
        type: 'string',
        data: `◌ [${progress.progress}${totalStr}] ${msg}`,
      };
    }

    // Check for AnsiOutput
    // AnsiOutput（シェルの色付き出力）かどうかを確認する。総行数・総バイト数は統計バー用。
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'ansiOutput' in resultDisplay
    ) {
      const display = resultDisplay as AnsiOutputDisplay;
      return {
        type: 'ansi',
        data: display.ansiOutput,
        stats: {
          totalLines: display.totalLines,
          totalBytes: display.totalBytes,
        },
      };
    }

    // TeamResultDisplay / TaskListResultDisplay — handled by their tools'
    // returnDisplay text; don't render the structured object inline.
    // （TeamResultDisplay / TaskListResultDisplay は各ツールの returnDisplay テキストで扱うので、
    // 構造化オブジェクトをここでインライン描画しない。）
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      (resultDisplay.type === 'team_result' ||
        resultDisplay.type === 'task_list')
    ) {
      return { type: 'none' };
    }

    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'mcp_app' &&
      'fallbackText' in resultDisplay &&
      typeof resultDisplay.fallbackText === 'string'
    ) {
      return {
        type: 'string',
        data: resultDisplay.fallbackText,
      };
    }

    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      (resultDisplay.type === 'ask_user_question_answers' ||
        resultDisplay.type === 'shell_result') &&
      'text' in resultDisplay &&
      typeof resultDisplay.text === 'string'
    ) {
      return { type: 'string', data: resultDisplay.text };
    }

    // Default to string — safeguard against non-string objects
    // 既定は文字列として扱う。文字列でないオブジェクトに対する安全策（JSON 文字列化する）。
    return {
      type: 'string',
      data:
        typeof resultDisplay === 'string'
          ? resultDisplay
          : JSON.stringify(resultDisplay),
    };
  }, [resultDisplay]);

/**
 * Component to render todo list results
 * （TODO リストの結果を描画するコンポーネント。変更が無い場合は何も表示しない）
 */
const TodoResultRenderer: React.FC<{ data: TodoResultDisplay }> = ({
  data,
}) => {
  if (data.unchanged) {
    return null;
  }
  return <TodoDisplay todos={data.todos} />;
};

const PlanResultRenderer: React.FC<{
  data: PlanResultDisplay;
  availableHeight?: number;
  childWidth: number;
}> = ({ data, availableHeight, childWidth }) => (
  <PlanSummaryDisplay
    data={data}
    availableHeight={availableHeight}
    childWidth={childWidth}
  />
);

/**
 * The subagent's most recent tool calls that lead up to a parked
 * permission request (excluding the call awaiting approval itself,
 * newest last, capped at `APPROVAL_CONTEXT_CALLS`). Each renders as one
 * line above the confirmation prompt, so the caller also uses the count
 * to reserve height for the confirmation.
 *
 * 日本語
 * 保留中の権限要求に至るまでの、サブエージェントの直近のツール呼び出し（承認待ちの呼び出し自体は除き、
 * 新しいものが最後、最大 `APPROVAL_CONTEXT_CALLS` 件）。各呼び出しは確認プロンプトの上に 1 行で
 * 描画されるので、呼び出し元はこの件数を使って確認プロンプト用の高さも確保する。
 */
const priorApprovalCalls = (
  data: AgentResultDisplay,
): NonNullable<AgentResultDisplay['toolCalls']> =>
  (data.toolCalls ?? [])
    .filter((call) => call.status !== 'awaiting_approval')
    .slice(-APPROVAL_CONTEXT_CALLS);

/**
 * The last few tool calls the subagent made before parking a permission
 * request — rendered between the "Approval requested by" header and the
 * confirmation prompt so the user can judge WHY the agent wants to run
 * this call instead of approving an isolated command blind (the
 * permission-context ask of issue #6569).
 *
 * 日本語
 * サブエージェントが権限要求を保留する前に行った直近の数件のツール呼び出し。
 * 「Approval requested by」の見出しと確認プロンプトの間に描画され、ユーザーが文脈の無い
 * 単独のコマンドを盲目的に承認するのではなく、エージェントが「なぜ」この呼び出しを実行したいのかを
 * 判断できるようにする（issue #6569 の権限コンテキストの要望）。
 */
const SubagentApprovalContext: React.FC<{
  data: AgentResultDisplay;
}> = ({ data }) => {
  const priorCalls = priorApprovalCalls(data);
  if (priorCalls.length === 0) return null;
  return (
    <Box flexDirection="column">
      {priorCalls.map((call) => {
        const glyph =
          call.status === 'failed'
            ? '✖'
            : call.status === 'success'
              ? '✔'
              : ICON.CIRCLE_EMPTY;
        const displayName = localizeToolDisplayName(
          TOOL_DISPLAY_BY_NAME[call.name] ?? call.name,
        );
        const desc = (call.description ?? '').replace(/\s*\n\s*/g, ' ').trim();
        const label = desc ? `${displayName} ${desc}` : displayName;
        // 【補足】下の JSX コメントの訳: sanitizeMultilineForDisplay を使う理由は、素の C0 制御文字
        // （\r、BS、BEL）が ANSI シーケンスのエスケープ処理をすり抜けるうえ、この行が許可／拒否の
        // 判断材料になるため。
        return (
          <Box key={call.callId}>
            <Text color={theme.text.secondary} wrap="truncate-end">
              {/* sanitizeMultilineForDisplay: bare C0 controls (\r, BS,
                  BEL) pass through the ANSI-sequence escape and this
                  line informs an allow/deny decision. */}
              {`  ${glyph} ${sanitizeMultilineForDisplay(label)}`}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
};

/**
 * Component to render subagent execution results.
 *
 * The verbose inline frame has been retired. Three surfaces remain:
 *
 * - **Running**: nothing inline — `LiveAgentPanel` (the always-on
 *   bottom roster) and `BackgroundTasksDialog` (Down-arrow detail
 *   view) own progress reporting. `ToolGroupMessage` filters
 *   running task entries out of the live phase entirely so the
 *   group container doesn't even attempt to render this renderer.
 * - **Approval prompt (focus-locked)**: full inline approval banner
 *   so the user can answer without context-switching into the dialog;
 *   sibling subagents render a queued marker.
 * - **Terminal (completed / failed / cancelled)**: a single-line
 *   scrollback summary so the conversation history retains a
 *   permanent record after the panel evicts. Fires regardless of
 *   `isPending` — `unregisterForeground`'s post-delete emit drops
 *   the panel snapshot row immediately, so the inline summary is
 *   the only surface that bridges the moment a foreground subagent
 *   finishes mid-parent-turn until the parent commits.
 *   Format: `<icon> <type>: <description> · N tools · Xs · Yk tokens`.
 *
 * `isPending` is no longer used as a render gate here; the live-phase
 * filter in `ToolGroupMessage` handles the running case before this
 * renderer is reached. The prop is kept on the signature for future
 * needs and parity with sibling renderers.
 *
 * 日本語
 * サブエージェントの実行結果を描画するコンポーネント。
 *
 * 冗長なインラインの枠表示は廃止された。残っている表示面は 3 つ:
 *
 * - **実行中**: インラインには何も出さない。`LiveAgentPanel`（常時表示の下部一覧）と
 *   `BackgroundTasksDialog`（↓キーで開く詳細表示）が進捗の報告を担う。`ToolGroupMessage` は
 *   実行中の task エントリーをライブフェーズから完全に除外するので、グループのコンテナはこの
 *   レンダラーを描画しようとすらしない。
 * - **承認プロンプト（フォーカス固定）**: ダイアログへ切り替えずに回答できるよう、インラインで
 *   承認バナー全体を表示する。兄弟のサブエージェントは「待機中」の目印を表示する。
 * - **終了状態（completed / failed / cancelled）**: パネルから消えた後も会話履歴に恒久的な記録が
 *   残るよう、スクロールバックに 1 行のサマリーを出す。`isPending` に関係なく出す。
 *   `unregisterForeground` の削除後の通知でパネルのスナップショット行がすぐ消えるので、
 *   フォアグラウンドのサブエージェントが親ターンの途中で終わってから親がコミットするまでの間を
 *   つなぐのは、このインラインのサマリーだけ。
 *   形式: `<アイコン> <種類>: <説明> · N tools · Xs · Yk tokens`。
 *
 * `isPending` はここではもう描画の条件に使っていない。実行中のケースは、このレンダラーに
 * 到達する前に `ToolGroupMessage` のライブフェーズ用フィルターが処理する。このプロパティは
 * 将来の必要性と兄弟レンダラーとの対称性のためにシグネチャに残している。
 */
const SubagentExecutionRenderer: React.FC<{
  data: AgentResultDisplay;
  availableHeight?: number;
  childWidth: number;
  config: Config;
  isFocused?: boolean;
  isPending?: boolean;
  // `isPending` stays on the prop signature for parity with sibling
  // renderers and possible future gating, but isn't read here — the
  // live-phase filter in `ToolGroupMessage` already keeps running
  // entries from reaching this renderer (so the terminal-summary path
  // is the only thing left to gate, and it should fire in both phases).
  // （`isPending` は兄弟レンダラーとの対称性と将来の条件分岐の可能性のためにプロパティの
  // シグネチャに残しているが、ここでは読まない。`ToolGroupMessage` のライブフェーズ用フィルターが
  // すでに実行中のエントリーをこのレンダラーに届かないようにしている（なので条件分岐が必要なのは
  // 終了時サマリーの経路だけで、それは両方のフェーズで発火すべき）。）
}> = ({ data, availableHeight, childWidth, config, isFocused }) => {
  // 【補足】分岐は 3 つ: (1) 承認待ち＋フォーカスあり → 承認 UI を表示、(2) 承認待ちだが
  // フォーカスなし → 「Queued approval」の目印のみ、(3) 終了状態 → 1 行サマリー。それ以外は何も出さない。
  if (data.pendingConfirmation && isFocused) {
    // `subagentName` is user-authored / model-chosen and may carry
    // ANSI control sequences; escape before rendering into Ink Text
    // (matches LiveAgentPanel + SubagentScrollbackSummary).
    // （`subagentName` はユーザーが書いたものかモデルが選んだもので、ANSI 制御シーケンスを
    // 含むことがある。Ink の Text に描画する前にエスケープする（LiveAgentPanel と
    // SubagentScrollbackSummary に合わせている）。）
    const agentLabel = escapeAnsiCtrlCodes(data.subagentName || 'agent');
    // Reserve height for everything this component renders above the
    // confirmation prompt — the "Approval requested by" header (1 line)
    // plus one sibling line per prior call — out of the confirmation's
    // budget, so the question and its options never get clipped off-screen
    // in a short terminal. Approving blind is the exact failure this context
    // is meant to prevent, so the confirmation prompt must always win.
    //
    // 日本語
    // このコンポーネントが確認プロンプトの上に描画するすべてのもの（「Approval requested by」の
    // 見出し 1 行と、直前の呼び出し 1 件につき 1 行）の高さを、確認プロンプトの予算から差し引いて
    // 確保する。そうすれば短い端末でも質問とその選択肢が画面外に切り取られない。盲目的な承認こそ
    // この文脈表示が防ごうとしている失敗そのものなので、確認プロンプトが常に優先されなければならない。
    const HEADER_LINES = 1;
    const contextLines = priorApprovalCalls(data).length;
    const confirmationHeight =
      availableHeight !== undefined
        ? Math.max(
            MINIMUM_MAX_HEIGHT,
            availableHeight - contextLines - HEADER_LINES,
          )
        : availableHeight;
    return (
      <Box flexDirection="column" paddingLeft={1}>
        <Box>
          <Text color={theme.text.secondary}>Approval requested by </Text>
          <Text bold color={theme.text.accent}>
            {agentLabel}
          </Text>
          <Text color={theme.text.secondary}>:</Text>
        </Box>
        <SubagentApprovalContext data={data} />
        <ToolConfirmationMessage
          confirmationDetails={data.pendingConfirmation}
          isFocused={isFocused}
          availableTerminalHeight={confirmationHeight}
          contentWidth={childWidth - 2}
          compactMode={true}
          config={config}
        />
      </Box>
    );
  }
  if (data.pendingConfirmation) {
    // `subagentName` is user-authored / model-chosen and may carry
    // ANSI control sequences; escape before rendering into Ink Text
    // (matches LiveAgentPanel + SubagentScrollbackSummary).
    // （上と同じ理由で、サブエージェント名は描画前にエスケープする。）
    const agentLabel = escapeAnsiCtrlCodes(data.subagentName || 'agent');
    return (
      <Box paddingLeft={1}>
        <Text color={theme.text.secondary} dimColor>
          ◌ Queued approval:{' '}
        </Text>
        <Text dimColor>{agentLabel}</Text>
      </Box>
    );
  }
  // Terminal phase: render a single-line scrollback summary so the
  // conversation history keeps a permanent record. Fires in BOTH
  // live and committed phases — `unregisterForeground`'s post-delete
  // emit drops the panel snapshot row immediately, so without an
  // inline render here a foreground subagent that finishes
  // mid-parent-turn would simply disappear from screen until commit.
  // No duplication risk because the panel never re-resurrects a
  // dropped foreground entry. Skip `running` / `background` since the
  // panel + dialog cover those.
  //
  // 日本語
  // 終了フェーズ: 会話履歴に恒久的な記録が残るよう、スクロールバックに 1 行のサマリーを描画する。
  // ライブと確定済みの「両方」のフェーズで発火する。`unregisterForeground` の削除後の通知で
  // パネルのスナップショット行がすぐ消えるので、ここでインライン描画しないと、親ターンの途中で
  // 終わったフォアグラウンドのサブエージェントは確定まで画面から単に消えてしまう。パネルが
  // 一度消えたフォアグラウンドのエントリーを復活させることはないので、二重表示の心配は無い。
  // `running` / `background` はパネルとダイアログが扱うので飛ばす。
  if (
    data.status === 'completed' ||
    data.status === 'failed' ||
    data.status === 'cancelled'
  ) {
    return <SubagentScrollbackSummary data={data} />;
  }
  return null;
};

/**
 * One-line summary that lands in scrollback when a subagent reaches a
 * terminal state. The verbose 15-row frame is retired (it caused
 * scrollback flicker); this single line preserves the persistent
 * record without re-introducing the flicker.
 *
 *   ✔ researcher: investigate import order · 5 tools · 12s · 2.4k tokens
 *
 * 日本語
 * サブエージェントが終了状態に達したときにスクロールバックに残る 1 行のサマリー。冗長な 15 行の
 * 枠表示は（スクロールバックのちらつきを起こしたため）廃止された。この 1 行は、ちらつきを
 * 再発させずに恒久的な記録を残す。（表示例は上の英語のとおり）
 */
const SubagentScrollbackSummary: React.FC<{
  data: AgentResultDisplay;
}> = ({ data }) => {
  // 【補足】即時実行関数（IIFE）で switch の結果を分割代入している。式の中で switch を使うための書き方。
  const { glyph, color } = (() => {
    switch (data.status) {
      case 'completed':
        return { glyph: '✔', color: theme.status.success };
      case 'failed':
        return { glyph: '✖', color: theme.status.error };
      case 'cancelled':
        return { glyph: '✖', color: theme.status.warning };
      default:
        return { glyph: '·', color: theme.text.secondary };
    }
  })();
  const stats = data.executionSummary;
  const parts: string[] = [];
  if (stats?.totalToolCalls !== undefined) {
    parts.push(
      `${stats.totalToolCalls} tool${stats.totalToolCalls === 1 ? '' : 's'}`,
    );
  }
  // Direct children this agent spawned = its successful AgentTool calls
  // (per-tool usage already rides in executionSummary — no extra
  // plumbing). Blocked spawns (depth/fork guards) return an error result
  // and land in `failure`, so they don't count.
  // （このエージェントが生成した直接の子＝成功した AgentTool 呼び出しの数（ツールごとの使用状況は
  // すでに executionSummary に載っているので、追加の受け渡しは不要）。ブロックされた生成
  // （深さ／fork のガード）はエラー結果を返して `failure` 側に入るので、数に含まれない。）
  const subagentSpawns = (stats?.toolUsage ?? [])
    .filter((tu) => AGENT_TOOL_NAMES.has(tu.name))
    .reduce((sum, tu) => sum + tu.success, 0);
  if (subagentSpawns > 0) {
    parts.push(`${subagentSpawns} sub-agent${subagentSpawns === 1 ? '' : 's'}`);
  }
  if (stats?.totalDurationMs !== undefined) {
    parts.push(
      formatDuration(stats.totalDurationMs, { hideTrailingZeros: true }),
    );
  }
  if (stats?.outputTokens && stats.outputTokens > 0) {
    parts.push(`${formatTokenCount(stats.outputTokens)} tokens`);
  }
  // Sanitize every user/LLM-controlled string before it reaches Ink.
  // `subagentName` is subagent config (user-authored or model-chosen),
  // `taskDescription` is LLM-generated, `terminateReason` is whatever
  // the agent emitted on failure. All can carry terminal control
  // sequences that would otherwise bleed through Ink's `<Text>` and
  // corrupt scrollback chrome — same threat model as the panel rows
  // and HistoryItemDisplay's user-facing content.
  //
  // 日本語
  // ユーザーや LLM が制御できる文字列は、Ink に届く前にすべて無害化する。`subagentName` は
  // サブエージェント設定（ユーザーが書いたかモデルが選んだもの）、`taskDescription` は LLM が生成したもの、
  // `terminateReason` は失敗時にエージェントが出したものなら何でも入る。いずれも端末制御シーケンスを
  // 含みうるもので、放置すると Ink の `<Text>` を突き抜けてスクロールバックの表示を壊す。
  // パネルの行や HistoryItemDisplay のユーザー向け内容と同じ脅威モデル。
  const tail = parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
  const typePrefix = data.subagentName
    ? `${escapeAnsiCtrlCodes(data.subagentName)}: `
    : '';
  const safeDescription = escapeAnsiCtrlCodes(data.taskDescription ?? '');
  const reason =
    data.status !== 'completed' && data.terminateReason
      ? ` · ${escapeAnsiCtrlCodes(data.terminateReason)}`
      : '';
  return (
    <Box paddingLeft={1}>
      <Text wrap="truncate-end">
        <Text color={color}>{`${glyph} `}</Text>
        <Text bold>{typePrefix}</Text>
        <Text color={theme.text.secondary}>{safeDescription}</Text>
        <Text color={theme.text.secondary}>{tail}</Text>
        <Text color={theme.text.secondary}>{reason}</Text>
      </Text>
    </Box>
  );
};

/**
 * Component to render string results (markdown or plain text)
 * （文字列の結果（Markdown またはプレーンテキスト）を描画するコンポーネント。
 * Markdown なら MarkdownDisplay、プレーンテキストなら sliceTextForMaxHeight で先に切ってから MaxSizedBox で描画する）
 */
const StringResultRenderer: React.FC<{
  data: string;
  renderAsMarkdown: boolean;
  availableHeight?: number;
  childWidth: number;
  registerOverflow?: boolean;
}> = ({
  data,
  renderAsMarkdown,
  availableHeight,
  childWidth,
  registerOverflow,
}) => {
  let displayData = data;

  // Truncate if too long
  // 長すぎる場合は切り詰める（末尾側を残し、先頭に '...' を付ける）。
  if (displayData.length > MAXIMUM_RESULT_DISPLAY_CHARACTERS) {
    displayData = '...' + displayData.slice(-MAXIMUM_RESULT_DISPLAY_CHARACTERS);
  }

  if (renderAsMarkdown) {
    return (
      <Box flexDirection="column">
        <MarkdownDisplay
          text={displayData}
          isPending={false}
          availableTerminalHeight={availableHeight}
          contentWidth={childWidth}
        />
      </Box>
    );
  }

  const sliced = sliceTextForMaxHeight(
    displayData,
    availableHeight,
    childWidth,
  );

  return (
    <MaxSizedBox
      maxHeight={availableHeight}
      maxWidth={childWidth}
      additionalHiddenLinesCount={sliced.hiddenLinesCount}
      sourceBoundaries={sliced.sourceBoundaries}
      registerOverflow={registerOverflow}
    >
      <Box>
        <Text wrap="wrap" color={theme.text.primary}>
          {sliced.text}
        </Text>
      </Box>
    </MaxSizedBox>
  );
};

/**
 * Component to render diff results
 * （差分の結果を描画するコンポーネント。保存済みセッションから復元され内容が切り詰められている
 * 場合（truncatedForSession）は、その旨の警告を 1 行出して diff の高さを 1 行減らす）
 */
const DiffResultRenderer: React.FC<{
  data: DiffResultDisplay;
  availableHeight?: number;
  childWidth: number;
  settings?: LoadedSettings;
}> = ({ data, availableHeight, childWidth, settings }) => {
  const diffHeight =
    data.truncatedForSession && availableHeight !== undefined
      ? Math.max(1, availableHeight - 1)
      : availableHeight;

  return (
    <Box flexDirection="column">
      {data.truncatedForSession && (
        <Text color={theme.status.warning} wrap="wrap">
          {data.fileDiffTruncated
            ? 'Saved session preview only; full diff omitted from JSONL'
            : 'Saved session preview only; full file contents truncated in JSONL'}
          {data.fileDiffTruncated && typeof data.fileDiffLength === 'number'
            ? ` (${data.fileDiffLength} chars).`
            : '.'}
        </Text>
      )}
      <DiffRenderer
        diffContent={data.fileDiff}
        filename={data.fileName}
        availableTerminalHeight={diffHeight}
        contentWidth={childWidth}
        settings={settings}
      />
    </Box>
  );
};

// 【補足】IndividualToolCallDisplay（ui/types.ts。name・status・resultDisplay・args など 1 件の
// ツール呼び出しの表示情報）を継承し、描画用のプロパティを追加したもの。
export interface ToolMessageProps extends IndividualToolCallDisplay {
  availableTerminalHeight?: number;
  contentWidth: number;
  emphasis?: TextEmphasis;
  renderOutputAsMarkdown?: boolean;
  activeShellPtyId?: number | null;
  embeddedShellFocused?: boolean;
  config?: Config;
  forceShowResult?: boolean;
  /**
   * Transcript (Ctrl+O) full-detail mode. When true AND this is a collapsible
   * tool (read/search/list) that carries a `detailedDisplay`, the renderer
   * switches its DATA SOURCE from the summary `resultDisplay` to the full
   * `detailedDisplay` (§4.9). Kept separate from `forceShowResult`, which only
   * controls unfold/height — so main-view force scenarios (user-initiated,
   * error, confirming) still render the summary, never the full output.
   *
   * 日本語
   * トランスクリプト（Ctrl+O）の完全詳細モード。true で、かつ `detailedDisplay` を持つ
   * 折りたたみ可能なツール（read/search/list）の場合、レンダラーはデータソースを要約の
   * `resultDisplay` から完全な `detailedDisplay` に切り替える（§4.9）。展開と高さだけを制御する
   * `forceShowResult` とは分けてある。そのため、メインビューの強制表示の場面（ユーザー操作、
   * エラー、確認中）では引き続き要約を描画し、完全な出力を描画することはない。
   */
  fullDetail?: boolean;
  /**
   * `ui.showToolCallArgs`. When true, an extra row under the tool header
   * prints the raw `args` JSON, recovering parameters that
   * `invocation.getDescription()` summarizes away (Edit shows only the
   * filename, Read only the path). Independent of `fullDetail`, which owns
   * result-output expansion; this one only ever adds the args row.
   *
   * 日本語
   * `ui.showToolCallArgs` 設定。true のとき、ツール見出しの下に生の `args` JSON を表示する行を追加し、
   * `invocation.getDescription()` の要約で省かれる引数（Edit はファイル名だけ、Read はパスだけを示す）を
   * 見られるようにする。結果出力の展開を担う `fullDetail` とは独立しており、こちらは引数の行を
   * 追加するだけ。
   */
  showToolCallArgs?: boolean;
  /**
   * Whether this subagent owns keyboard input for the inline approval
   * surface — when true the focus-holder banner renders and the
   * underlying ToolConfirmationMessage receives keystrokes; when false
   * sibling subagents render a dim "Queued approval" marker instead.
   *
   * 日本語
   * このサブエージェントがインライン承認 UI のキーボード入力を所有しているか。true のとき
   * フォーカス保持者のバナーが描画され、内側の ToolConfirmationMessage がキー入力を受け取る。
   * false のとき、兄弟のサブエージェントは代わりに薄い「Queued approval」の目印を描画する。
   */
  isFocused?: boolean;
  /**
   * True while the tool message is rendered inside `pendingHistoryItems`
   * (live area), false (or omitted — undefined is treated as false)
   * once committed to `<Static>`. Forwarded for parity with sibling
   * renderers and possible future gating; currently inert inside this
   * component. The live-phase filter for panel-owned subagent entries
   * lives in `ToolGroupMessage` (the only call site), and the terminal
   * `SubagentScrollbackSummary` fires regardless of `isPending` so the
   * inline path can bridge the gap between `unregisterForeground`'s
   * post-delete panel-snapshot drop and the parent turn committing.
   *
   * 日本語
   * ツールメッセージが `pendingHistoryItems`（ライブ領域）の中で描画されている間は true、
   * `<Static>` に確定した後は false（省略時の undefined も false 扱い）。兄弟レンダラーとの対称性と
   * 将来の条件分岐の可能性のために転送しているが、現在このコンポーネント内では何の効果も無い。
   * パネルが所有するサブエージェントのエントリー用のライブフェーズのフィルターは `ToolGroupMessage`
   * （唯一の呼び出し元）にあり、終了時の `SubagentScrollbackSummary` は `isPending` に関係なく発火する。
   * そうすることで、`unregisterForeground` の削除後にパネルのスナップショットが消えてから親ターンが
   * 確定するまでの隙間を、インラインの経路で埋められる。
   * 【注意: 実装との差異】「このコンポーネント内では何の効果も無い（currently inert）」とあるが、
   * 実際には isPending は AdvisorMessage にも渡され、AdvisorMessage.tsx ではその値で
   * 高さ予算を強制するか（enforceHeightBudget）を切り替えている（SubagentExecutionRenderer 側では読まれない）。
   */
  isPending?: boolean;
}

export const ToolMessage: React.FC<ToolMessageProps> = ({
  name,
  description,
  resultDisplay,
  confirmationDetails,
  images,
  omittedImageCount,
  visionBridgeNotice,
  detailedDisplay,
  status,
  availableTerminalHeight,
  contentWidth,
  emphasis = 'medium',
  renderOutputAsMarkdown = true,
  activeShellPtyId,
  embeddedShellFocused,
  ptyId,
  config,
  forceShowResult,
  fullDetail,
  showToolCallArgs,
  args,
  isFocused,
  isPending,
  executionStartTime,
}) => {
  const settings = useSettings();
  // 【補足】このツールが「実行中のシェル」で、かつユーザーが埋め込みシェル（PTY）にフォーカスして
  // 直接キー入力している状態か。true ならシェル出力の行数上限を外し、下に入力プロンプトを出す。
  const isThisShellFocused =
    (name === SHELL_COMMAND_NAME || name === SHELL_NAME) &&
    status === ToolCallStatus.Executing &&
    ptyId === activeShellPtyId &&
    embeddedShellFocused;

  const [lastUpdateTime, setLastUpdateTime] = React.useState<Date | null>(null);
  const [userHasFocused, setUserHasFocused] = React.useState(false);
  const [showFocusHint, setShowFocusHint] = React.useState(false);

  // 【補足】出力が更新されるたびに時刻を記録し、最後の更新から 5 秒間出力が止まると
  // 「(ctrl+f to focus)」のヒントを出す（下の useEffect。更新のたびにタイマーは張り直される）。長く走るシェルに対話入力が必要そうな場面を想定している【推測】。
  React.useEffect(() => {
    if (resultDisplay) {
      setLastUpdateTime(new Date());
    }
  }, [resultDisplay]);

  // Shell tools surface their configured timeout via AnsiOutputDisplay as
  // soon as streaming starts. Feed it into ToolElapsedTime so the budget is
  // shown inline (`(elapsed · timeout N)`) instead of in a separate stats
  // row.
  // （シェルツールは、ストリーミングが始まるとすぐに AnsiOutputDisplay 経由で設定済みの
  // タイムアウトを知らせる。それを ToolElapsedTime に渡し、予算を別の統計行ではなく
  // インライン（`(経過 · timeout N)`）で表示する。）
  const shellTimeoutMs = React.useMemo(() => {
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'ansiOutput' in resultDisplay
    ) {
      return (resultDisplay as AnsiOutputDisplay).timeoutMs;
    }
    return undefined;
  }, [resultDisplay]);

  React.useEffect(() => {
    if (!lastUpdateTime) {
      return;
    }

    const timer = setTimeout(() => {
      setShowFocusHint(true);
    }, 5000);

    return () => clearTimeout(timer);
  }, [lastUpdateTime]);

  React.useEffect(() => {
    if (isThisShellFocused) {
      setUserHasFocused(true);
    }
  }, [isThisShellFocused]);

  const isThisShellFocusable =
    (name === SHELL_COMMAND_NAME || name === SHELL_NAME) &&
    status === ToolCallStatus.Executing &&
    config?.getShouldUseNodePtyShell();

  const shouldShowFocusHint =
    isThisShellFocusable && (showFocusHint || userHasFocused);

  // 【補足】本文に使える高さ = 端末で使える高さ - 見出し等の固定分（最低 MIN_LINES_SHOWN + 1 行）。
  // availableTerminalHeight が未指定（高さ制限なし、例: ctrl+s 押下後やトランスクリプト）なら undefined。
  // 画像がある場合は、本文と画像で高さを等分する（inlineImageHeight）。
  const availableHeight = availableTerminalHeight
    ? Math.max(
        availableTerminalHeight - STATIC_HEIGHT - RESERVED_LINE_COUNT,
        MIN_LINES_SHOWN + 1, // enforce minimum lines shown （最低表示行数を強制する）
      )
    : undefined;
  const inlineImageHeight =
    availableHeight !== undefined && images?.length
      ? Math.max(1, Math.floor(availableHeight / (images.length + 1)))
      : availableHeight;
  // Cap inline shell output. Applies to both the streaming ANSI display and
  // the completed string display (shell.ts emits the final result as a plain
  // string via `returnDisplayMessage = result.output`). ShellStatsBar surfaces
  // hidden lines via `+N lines` for ANSI; MaxSizedBox handles overflow for string.
  //
  // 日本語
  // インラインのシェル出力に上限を設ける。ストリーミング中の ANSI 表示と、完了後の文字列表示
  // （shell.ts は `returnDisplayMessage = result.output` で最終結果をプレーン文字列として出す）の
  // 両方に適用する。ANSI では ShellStatsBar が隠れた行を `+N lines` で示し、文字列では
  // MaxSizedBox がはみ出しを処理する。
  const isShellTool = name === SHELL_COMMAND_NAME || name === SHELL_NAME;
  const rawShellCap =
    settings.merged.ui?.shellOutputMaxLines ?? DEFAULT_SHELL_OUTPUT_MAX_LINES;
  // Defensive: clamp non-negative integers; treat negatives / NaN / fractions
  // as the user's clear intent (0 = disable, otherwise floor to whole rows).
  // （防御的に非負の整数へ丸める。負数・NaN・小数もユーザーの明確な意図として扱う
  // （0 = 無効、それ以外は小数点以下を切り捨てて行数にする）。）
  const shellOutputMaxLines = Math.max(0, Math.floor(rawShellCap || 0));
  const isCappingShell =
    isShellTool &&
    shellOutputMaxLines > 0 &&
    !forceShowResult &&
    !isThisShellFocused;
  const shellCapHeight = isCappingShell
    ? Math.min(availableHeight ?? shellOutputMaxLines, shellOutputMaxLines)
    : availableHeight;
  // String path: MaxSizedBox reserves one row for its overflow banner when
  // content overflows (see MaxSizedBox.tsx visibleContentHeight = max - 1),
  // so passing the bare cap shows N-1 content rows. ANSI pre-slices to N
  // (no MaxSizedBox overflow) and renders N rows + the ShellStatsBar line.
  // +1 keeps the two paths visually symmetric at N visible content rows.
  //
  // 日本語
  // 文字列の経路: 内容がはみ出すと MaxSizedBox は省略バナー用に 1 行を確保する
  // （MaxSizedBox.tsx の visibleContentHeight = max - 1 を参照）ので、上限値をそのまま渡すと
  // 内容は N-1 行しか見えない。ANSI は事前に N 行へ切り出し（MaxSizedBox のはみ出し処理なし）、
  // N 行＋ShellStatsBar の行を描画する。+1 することで、両経路とも見える内容が N 行になり見た目が揃う。
  const shellStringCapHeight =
    isCappingShell && shellCapHeight !== undefined
      ? shellCapHeight + 1
      : availableHeight;
  // Ctrl+s ("show more lines") lifts height clamps but not the
  // ui.shellOutputMaxLines cap (#10640): when the shell cap is what hides
  // lines, keep them out of the overflow state so the ctrl+s hint does not
  // advertise lines that pressing ctrl+s cannot reveal.
  // （Ctrl+s（「もっと表示」）は高さの制限を外すが、ui.shellOutputMaxLines の上限は外さない（#10640）。
  // 行を隠しているのがシェルの上限であるときは、その行をオーバーフロー状態に含めず、
  // ctrl+s を押しても表示できない行があると ctrl+s のヒントが宣伝しないようにする。）
  const shellCapIgnoresShowMore =
    isCappingShell && shellCapHeight === shellOutputMaxLines;
  const innerWidth = contentWidth - STATUS_INDICATOR_WIDTH;

  // Long tool call response in MarkdownDisplay doesn't respect availableTerminalHeight properly,
  // we're forcing it to not render as markdown when the response is too long, it will fallback
  // to render as plain text, which is contained within the terminal using MaxSizedBox.
  // `isCappingShell` keeps the cap honest when ctrl+s has been pressed
  // (#10640): constrainHeight=false drops the height budget (availableHeight
  // above is undefined) but the ui.shellOutputMaxLines cap still binds.
  // Resumed sessions rebuild tool displays without renderOutputAsMarkdown
  // (default true), so without this the capped shell output would escape
  // through the markdown branch, which MaxSizedBox does not contain.
  //
  // 日本語
  // MarkdownDisplay では長いツール応答が availableTerminalHeight を正しく守らないので、応答が
  // 長すぎるときは Markdown として描画しないよう強制する。その場合はプレーンテキストの描画に
  // フォールバックし、MaxSizedBox によって端末内に収められる。
  // `isCappingShell` は ctrl+s が押されたときにも上限を守らせる（#10640）。constrainHeight=false は
  // 高さの予算を外す（上の availableHeight が undefined になる）が、ui.shellOutputMaxLines の上限は
  // 引き続き効く。再開したセッションは renderOutputAsMarkdown なし（既定は true）でツール表示を
  // 再構築するので、これが無いと上限付きのシェル出力が、MaxSizedBox が抑えない Markdown 分岐から
  // 漏れ出してしまう。
  if (availableHeight || isCappingShell) {
    renderOutputAsMarkdown = false;
  }

  // §4.9: in full-detail mode, collapsible tools (read/search/list)
  // swap the summary `resultDisplay` for the complete `detailedDisplay` derived
  // from the persisted functionResponse. Only a non-empty string detail
  // qualifies; everything else (and all main-view rendering) keeps the summary.
  // （§4.9: 完全詳細モードでは、折りたたみ可能なツール（read/search/list）は要約の `resultDisplay` を、
  // 保存された functionResponse から導いた完全な `detailedDisplay` に差し替える。対象になるのは
  // 空でない文字列の詳細だけで、それ以外（およびメインビューの描画すべて）は要約のまま。）
  const usingDetailedDisplay =
    fullDetail &&
    isCollapsibleTool(name) &&
    typeof detailedDisplay === 'string' &&
    detailedDisplay.length > 0;
  // `detailedDisplay` is RAW, un-sanitized tool output (file contents, grep
  // hits, directory listings). A malicious repo could embed terminal control
  // codes that execute when the transcript renders the full content unfiltered.
  // Run it through the shared `sanitizeTerminalText` pipeline (ANSI escape + C0
  // strip + bidi strip), memoized since the content can be ~25K chars and this
  // runs on every render.
  //
  // 日本語
  // `detailedDisplay` は生の、無害化されていないツール出力（ファイル内容、grep の一致、ディレクトリ一覧）。
  // 悪意のあるリポジトリが端末制御コードを埋め込み、トランスクリプトが完全な内容をフィルターせずに
  // 描画したときにそれが実行される恐れがある。共通の `sanitizeTerminalText` パイプライン
  // （ANSI エスケープ＋C0 制御文字の除去＋双方向（bidi）制御文字の除去）に通す。内容は約 25K 文字に
  // なりうるうえ毎回の描画で実行されるので、useMemo でメモ化する。
  const sanitizedDetailedDisplay = React.useMemo(
    () =>
      usingDetailedDisplay && typeof detailedDisplay === 'string'
        ? sanitizeTerminalText(detailedDisplay)
        : detailedDisplay,
    [detailedDisplay, usingDetailedDisplay],
  );
  // 【補足】画像を直接扱えないモデル向けの「vision bridge」の通知を、resultDisplay 由来と
  // visionBridgeNotice プロパティ由来の両方から集め、無害化して 1 つの文字列にする。
  // `filter((notice): notice is string => ...)` は型述語（type predicate）付きの filter で、
  // 結果の配列型を (string | undefined)[] から string[] に絞り込む。
  const visionBridgeNoticeDisplay = isVisionBridgeNoticeDisplay(resultDisplay)
    ? resultDisplay
    : undefined;
  const visionBridgeNoticeText = [
    visionBridgeNoticeDisplay
      ? formatVisionBridgeNoticeDisplay(visionBridgeNoticeDisplay)
      : undefined,
    visionBridgeNotice,
  ]
    .filter((notice): notice is string => notice !== undefined)
    .map((notice) => sanitizeTerminalText(notice))
    .join('\n');
  // 【補足】実際に描画する結果データの選択: 完全詳細なら無害化済みの detailedDisplay、
  // vision bridge の通知そのものなら本文なし（通知は別枠で表示）、エラー時はサブスクリプションの
  // 利用枠（quota）超過メッセージに整形できればそれ、それ以外は元の resultDisplay。
  const effectiveResultDisplay = usingDetailedDisplay
    ? sanitizedDetailedDisplay
    : visionBridgeNoticeDisplay
      ? undefined
      : ((status === ToolCallStatus.Error
          ? formatSubscriptionQuotaDisplay(resultDisplay, t)
          : undefined) ?? resultDisplay);

  // detailedDisplay is RAW tool output (file content, grep hits, directory
  // listings). Render it as plain text — Markdown formatting would turn the
  // file's own `#`/`*`/`-`/`>` characters into headings/bold/lists. The usual
  // markdown-suppression guard above doesn't catch this because fullDetail
  // lifts the height cap (availableTerminalHeight is undefined in transcript).
  //
  // 日本語
  // detailedDisplay は生のツール出力（ファイル内容、grep の一致、ディレクトリ一覧）。プレーンテキストとして
  // 描画する。Markdown として整形すると、ファイル自身の `#`/`*`/`-`/`>` の文字が見出し・太字・リストに
  // 変わってしまう。上にある通常の Markdown 抑止のガードでは捕まえられない。fullDetail は高さの上限を
  // 外す（トランスクリプトでは availableTerminalHeight が undefined）ため。
  if (usingDetailedDisplay) {
    renderOutputAsMarkdown = false;
  }

  const effectiveDisplayRenderer = useResultDisplayRenderer(
    effectiveResultDisplay,
  );

  // Collapse text/ANSI output for completed collapsible tools (read/search/list)
  // to reduce scrollback noise. Non-collapsible tools (command/edit/agent/MCP/etc.)
  // always show results — their output IS the answer. Canceled tools keep partial
  // output visible. Diff, plan, todo, task results always render regardless.
  //
  // 日本語
  // 完了した折りたたみ可能なツール（read/search/list）のテキスト／ANSI 出力は、スクロールバックの
  // ノイズを減らすために折りたたむ。折りたたみ不可のツール（command/edit/agent/MCP など）は常に
  // 結果を表示する。それらの出力こそが答えだから。キャンセルされたツールは途中までの出力を表示したまま。
  // diff、plan、todo、task の結果は常に描画する。
  const shouldCollapseResult =
    !forceShowResult &&
    status === ToolCallStatus.Success &&
    isCollapsibleTool(name) &&
    (effectiveDisplayRenderer.type === 'string' ||
      effectiveDisplayRenderer.type === 'ansi');

  const inlineToolArgs = React.useMemo(
    () =>
      showToolCallArgs
        ? formatInlineToolArgs(
            args,
            description,
            fullDetail === true,
            // The row renders at `innerWidth` (the header's status-indicator
            // gutter is padding, not content), so that is the width the
            // line cap has to reason about.
            // （この行は `innerWidth` で描画される（見出しの状態インジケーター分の溝は余白であって
            // 内容ではない）ので、行数の上限計算に使うべき幅はそれになる。）
            innerWidth > 0 ? innerWidth : undefined,
          )
        : undefined,
    [showToolCallArgs, args, description, fullDetail, innerWidth],
  );

  // 【補足】描画の構成（上から順に）:
  //   1. 見出し行: 状態記号 / ツール名＋説明 / フォーカスのヒント / 経過時間 / 強調時の「←」
  //   2. 引数 JSON の行（ui.showToolCallArgs 有効時）
  //   3. vision bridge の通知
  //   4. 結果本文（種類ごとのレンダラー。折りたたみ対象なら出さない）
  //   5. インライン画像（多すぎて省略した枚数の表示を含む）
  //   6. フォーカス中の埋め込みシェルの入力プロンプト
  return (
    <Box paddingY={0} flexDirection="column">
      <Box minHeight={1}>
        <ToolStatusIndicator status={status} name={name} />
        <ToolInfo
          name={name}
          status={status}
          description={description}
          emphasis={emphasis}
          hideDescription={
            status === ToolCallStatus.Confirming &&
            confirmationDetails?.type === 'info' &&
            confirmationDetails.renderPromptAsPlainText === true &&
            isDescriptionRepeatedInPrompt(
              description,
              confirmationDetails.prompt,
            )
          }
        />
        {shouldShowFocusHint && (
          <Box marginLeft={1} flexShrink={0}>
            <Text color={theme.text.accent}>
              {isThisShellFocused ? '(Focused)' : '(ctrl+f to focus)'}
            </Text>
          </Box>
        )}
        <ToolElapsedTime
          status={status}
          executionStartTime={executionStartTime}
          timeoutMs={shellTimeoutMs}
        />
        {emphasis === 'high' && <TrailingIndicator />}
      </Box>
      {inlineToolArgs !== undefined && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} width="100%">
          <Text color={theme.text.secondary} wrap="wrap">
            {inlineToolArgs}
          </Text>
        </Box>
      )}
      {visionBridgeNoticeText && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} width="100%">
          <StringResultRenderer
            data={visionBridgeNoticeText}
            renderAsMarkdown={false}
            childWidth={innerWidth}
          />
        </Box>
      )}
      {effectiveDisplayRenderer.type !== 'none' && !shouldCollapseResult && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} width="100%">
          <Box flexDirection="column">
            {effectiveDisplayRenderer.type === 'todo' && (
              <TodoResultRenderer data={effectiveDisplayRenderer.data} />
            )}
            {effectiveDisplayRenderer.type === 'findings' && (
              <FindingsDisplay data={effectiveDisplayRenderer.data} />
            )}
            {effectiveDisplayRenderer.type === 'plan' && (
              <PlanResultRenderer
                data={effectiveDisplayRenderer.data}
                availableHeight={availableHeight}
                childWidth={innerWidth}
              />
            )}
            {effectiveDisplayRenderer.type === 'advisor' && (
              <AdvisorMessage
                text={formatAdvisorDisplay(effectiveDisplayRenderer.data)}
                model={effectiveDisplayRenderer.data.model ?? description}
                containerWidth={innerWidth}
                availableTerminalHeight={availableHeight}
                isPending={isPending}
              />
            )}
            {effectiveDisplayRenderer.type === 'task' && config && (
              <SubagentExecutionRenderer
                data={effectiveDisplayRenderer.data}
                availableHeight={availableHeight}
                childWidth={innerWidth}
                config={config}
                isFocused={isFocused}
                isPending={isPending}
              />
            )}
            {effectiveDisplayRenderer.type === 'diff' && (
              <DiffResultRenderer
                data={effectiveDisplayRenderer.data}
                availableHeight={availableHeight}
                childWidth={innerWidth}
                settings={settings}
              />
            )}
            {effectiveDisplayRenderer.type === 'ansi' && (
              <>
                <AnsiOutputText
                  data={effectiveDisplayRenderer.data}
                  availableTerminalHeight={shellCapHeight}
                  maxWidth={innerWidth}
                />
                {effectiveDisplayRenderer.stats && (
                  <ShellStatsBar
                    {...effectiveDisplayRenderer.stats}
                    displayHeight={shellCapHeight}
                  />
                )}
              </>
            )}
            {effectiveDisplayRenderer.type === 'image' && config && (
              <TerminalImage
                data={effectiveDisplayRenderer.data}
                config={config}
                contentWidth={innerWidth}
                availableTerminalHeight={availableHeight}
              />
            )}
            {effectiveDisplayRenderer.type === 'string' && (
              <StringResultRenderer
                data={effectiveDisplayRenderer.data}
                renderAsMarkdown={renderOutputAsMarkdown}
                availableHeight={shellStringCapHeight}
                childWidth={innerWidth}
                registerOverflow={!shellCapIgnoresShowMore}
              />
            )}
          </Box>
        </Box>
      )}
      {((images?.length ?? 0) > 0 ||
        (omittedImageCount !== undefined && omittedImageCount > 0)) && (
        <Box
          paddingLeft={STATUS_INDICATOR_WIDTH}
          width="100%"
          flexDirection="column"
        >
          {images?.map((image, index) => (
            <TerminalImage
              key={index}
              image={image}
              contentWidth={innerWidth}
              availableTerminalHeight={inlineImageHeight}
            />
          ))}
          {omittedImageCount !== undefined && omittedImageCount > 0 && (
            <Text dimColor>{formatInlineImageOverflow(omittedImageCount)}</Text>
          )}
        </Box>
      )}
      {isThisShellFocused && config && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} marginTop={1}>
          <ShellInputPrompt
            activeShellPtyId={activeShellPtyId ?? null}
            focus={embeddedShellFocused}
          />
        </Box>
      )}
    </Box>
  );
};

/**
 * Absolute column cap for the inline args row in the main view. Generous enough
 * for a real MCP payload, small enough that a WriteFile `content` arg cannot
 * bury the conversation. Applies when the row width is unknown; otherwise
 * whichever of this and `TOOL_ARGS_INLINE_MAX_LINES` is tighter wins. Lifted in
 * full-detail mode — `ui.showToolCallArgs` gives you the args, Ctrl+O gives you
 * everything.
 *
 * 日本語
 * メインビューでの引数行の、列数（文字数）による絶対的な上限。実際の MCP ペイロードには十分な大きさで、
 * かつ WriteFile の `content` 引数が会話を埋もれさせない程度の小ささ。行の幅が不明なときに適用され、
 * 幅が分かるときはこれと `TOOL_ARGS_INLINE_MAX_LINES` のうち厳しい方が勝つ。完全詳細モードでは
 * 解除される。`ui.showToolCallArgs` で引数が、Ctrl+O ですべてが見られる。
 */
const TOOL_ARGS_INLINE_MAX_CHARS = 1000;

/**
 * Wrapped-row cap for the inline args row.
 *
 * `ToolGroupMessage` budgets terminal height per tool from
 * `availableTerminalHeight - staticHeight - countOneLineToolCalls`, and that
 * budget only ever reaches the result-output renderers — a tool with no
 * `resultDisplay` is counted as exactly one line. The args row sits outside
 * both, so a character-only cap let a single pending batch draw far past the
 * viewport (six calls at the 1000-char cap measured ~72 rows into a 20-row
 * frame). Once the live, non-`<Static>` frame exceeds the terminal height,
 * ink's `shouldClearTerminalForFrame` wipes scrollback on every repaint —
 * exactly the #5798 condition the parallel-agent hand-off above exists to
 * avoid. Bounding the row in *rows* keeps a group's live frame proportional to
 * its tool count; Ctrl+O remains the release valve.
 *
 * 日本語
 * 引数行の、折り返し後の行数による上限。
 *
 * `ToolGroupMessage` は `availableTerminalHeight - staticHeight - countOneLineToolCalls` から
 * ツールごとに端末の高さの予算を割り当て、その予算は結果出力のレンダラーにしか届かない。
 * `resultDisplay` の無いツールはちょうど 1 行として数えられる。引数行はそのどちらにも含まれないので、
 * 文字数だけの上限では、保留中の 1 バッチがビューポートを大きく超えて描画されてしまった
 * （1000 文字上限で 6 件の呼び出しを、20 行のフレームに対して計測すると約 72 行になった）。
 * ライブの（`<Static>` でない）フレームが端末の高さを超えると、ink の `shouldClearTerminalForFrame` が
 * 再描画のたびにスクロールバックを消去する。これはまさに、上にある並列エージェントの受け渡し処理が
 * 避けるために存在する #5798 の状態。行を「行数」で制限すれば、グループのライブフレームの高さは
 * ツール数に比例する範囲に収まる。Ctrl+O は引き続き逃し弁として機能する。
 *
 * 【補足】「上にある並列エージェントの受け渡し（the parallel-agent hand-off above）」はこのファイルには無く、
 * messages/ToolGroupMessage.tsx 側の LiveAgentPanel への受け渡し処理（#5798 に言及するコメント付近）を
 * 指していると思われる【推測】。ToolGroupMessage はこの定数を import して引数行の高さを見積もる。
 */
export const TOOL_ARGS_INLINE_MAX_LINES = 2;

/**
 * One-line JSON for the `ui.showToolCallArgs` row, or undefined when there is
 * nothing worth adding. Serializes `args`, then defers to
 * {@link formatInlineToolArgsJson} for the row itself.
 *
 * 日本語
 * `ui.showToolCallArgs` の行に出す 1 行の JSON。追加する価値のあるものが無ければ undefined。
 * `args` をシリアライズし、行そのものの組み立ては {@link formatInlineToolArgsJson} に任せる。
 */
export function formatInlineToolArgs(
  args: Record<string, unknown> | undefined,
  description: string,
  uncapped: boolean,
  rowWidth?: number,
): string | undefined {
  if (!args || Object.keys(args).length === 0) {
    return undefined;
  }

  let json: string;
  try {
    json = JSON.stringify(args);
  } catch {
    // Circular or otherwise unserializable args — the header line is all we
    // can honestly show.
    // （循環参照などでシリアライズできない引数。正直に表示できるのは見出し行だけ。）
    return undefined;
  }

  return formatInlineToolArgsJson(json, description, uncapped, rowWidth);
}

/**
 * The `ui.showToolCallArgs` row over an already-serialized `json`, so a renderer
 * that carries the call's arguments as text (OpenTUI's `tool-args` event) draws
 * the same row as this one rather than keeping a second copy of the policy.
 *
 * Skipped when `description` already IS the args JSON: MCP invocations return
 * `safeJsonStringify(params)` from `getDescription()`, so rendering both would
 * print the same payload twice.
 *
 * The result is model- and MCP-controlled text, so it goes through the same
 * `sanitizeTerminalText` pipeline as the other untrusted renders in this
 * component (`detailedDisplay`, the vision-bridge notice). `JSON.stringify`
 * escapes C0 controls and `escapeAnsiCtrlCodes` neutralizes ESC-prefixed
 * sequences, but neither touches Unicode bidi overrides — which would let a
 * malicious arg visually reorder the very payload this row exists to expose
 * (Trojan Source, CVE-2021-42572).
 *
 * Sanitization runs last, on the returned string: the dedup comparison and the
 * `+N chars` accounting below both read the raw `json`, so the hidden-character
 * count stays honest about the actual arguments.
 *
 * `rowWidth` is the width in columns the row renders at (`innerWidth` in the
 * component). When given, the row is bounded to `TOOL_ARGS_INLINE_MAX_LINES`
 * wrapped rows rather than by character count alone — see that constant.
 *
 * 日本語
 * すでにシリアライズ済みの `json` に対する `ui.showToolCallArgs` の行。呼び出しの引数をテキストとして
 * 持っているレンダラー（OpenTUI の `tool-args` イベント）が、方針のコピーを別に持たずに、
 * これと同じ行を描画できるようにするため。
 *
 * `description` がすでに引数の JSON そのものである場合は省略する。MCP の呼び出しは
 * `getDescription()` から `safeJsonStringify(params)` を返すので、両方を描画すると同じペイロードが
 * 2 回表示されてしまう。
 *
 * 結果はモデルや MCP が制御するテキストなので、このコンポーネントの他の信頼できない描画
 * （`detailedDisplay`、vision bridge の通知）と同じ `sanitizeTerminalText` パイプラインに通す。
 * `JSON.stringify` は C0 制御文字をエスケープし、`escapeAnsiCtrlCodes` は ESC で始まるシーケンスを
 * 無力化するが、どちらも Unicode の双方向（bidi）上書き文字には手を付けない。それが残ると、悪意ある
 * 引数が、まさにこの行が暴くために存在するペイロードの見た目の順序を入れ替えられてしまう
 * （Trojan Source、CVE-2021-42572）。
 *
 * 無害化は最後に、返す文字列に対して行う。下の重複判定と `+N chars` の計算はどちらも生の `json` を
 * 読むので、隠れた文字数は実際の引数に対して正直なままになる。
 *
 * `rowWidth` はこの行が描画される幅（列数。コンポーネントでは `innerWidth`）。指定されると、
 * 文字数だけでなく、折り返し後 `TOOL_ARGS_INLINE_MAX_LINES` 行に収まるよう制限する（その定数を参照）。
 */
export function formatInlineToolArgsJson(
  json: string,
  description: string,
  uncapped: boolean,
  rowWidth?: number,
): string | undefined {
  const trimmedDescription = description.trim();
  if (trimmedDescription.startsWith('{')) {
    try {
      if (
        JSON.stringify(JSON.parse(trimmedDescription) as unknown) === json ||
        trimmedDescription === json
      ) {
        return undefined;
      }
    } catch {
      // Only looks like JSON — fall through and render the args row.
      // （JSON に見えるだけだった。処理を続けて引数行を描画する。）
    }
  }

  if (uncapped) {
    return sanitizeTerminalText(json);
  }

  // Whichever bound is tighter. Without a known row width the column cap is all
  // we have; with one, `TOOL_ARGS_INLINE_MAX_LINES` rows is the real ceiling.
  // （厳しい方の上限を使う。行の幅が分からなければ列数の上限しか無く、分かれば
  // `TOOL_ARGS_INLINE_MAX_LINES` 行が本当の上限になる。）
  const budget =
    rowWidth !== undefined && rowWidth > 0
      ? Math.min(
          TOOL_ARGS_INLINE_MAX_CHARS,
          Math.floor(rowWidth) * TOOL_ARGS_INLINE_MAX_LINES,
        )
      : TOOL_ARGS_INLINE_MAX_CHARS;

  // Reserve the marker's own columns inside the budget — otherwise the
  // `+N chars` tail is precisely what spills onto the row after the last one we
  // are allowed to draw. `json.length` is an upper bound on the digit count.
  // （目印自体の列数を予算内に確保しておく。そうしないと、描画を許された最後の行の次の行に
  // はみ出すのがまさに `+N chars` の末尾になってしまう。`json.length` は桁数の上限値として使う。）
  const markerWidth = `… +${json.length} chars (${toggleKeyHint})`.length;
  const headBudget = Math.max(1, budget - markerWidth);

  // Walk code points, measuring columns. Two reasons not to `slice` code units:
  // a raw cut can land between the halves of a surrogate pair (an emoji or a
  // supplementary-plane CJK char in an argument) and leave an orphan the
  // terminal draws as a replacement glyph; and columns, not code units, are
  // what decide where ink wraps — a full-width CJK argument fills the row in
  // half the characters.
  //
  // 日本語
  // コードポイントを順にたどりながら列数を測る。コード単位で `slice` しない理由は 2 つ:
  // 生のまま切ると、サロゲートペア（引数内の絵文字や補助面の CJK 文字）の片割れの間で切れてしまい、
  // 端末が置換文字として描く孤立した片割れが残ることがある。また、ink がどこで折り返すかを決めるのは
  // コード単位ではなく列数であり、全角の CJK 引数は半分の文字数で行を埋めてしまう。
  // 【補足】0xD800〜0xDBFF は UTF-16 の上位サロゲート。これが来たら次のコード単位と合わせて 1 文字（size=2）。
  let columns = 0;
  let cut = -1;
  for (let i = 0; i < json.length; ) {
    const unit = json.charCodeAt(i);
    const size =
      unit >= 0xd800 && unit <= 0xdbff && i + 1 < json.length ? 2 : 1;
    const width = Math.max(getCachedStringWidth(json.slice(i, i + size)), 1);
    if (columns + width > headBudget) {
      cut = i;
      break;
    }
    columns += width;
    i += size;
  }

  if (cut < 0) {
    return sanitizeTerminalText(json);
  }

  // `+N chars` counts code points, matching the rest of this file's
  // `toCodePoints` accounting: a code-unit count over-reports by one per astral
  // character, so a payload of emoji would advertise twice what Ctrl+O reveals.
  // （`+N chars` はコードポイント数で数え、このファイルの他の `toCodePoints` による計算と揃える。
  // コード単位で数えると補助面の文字 1 つにつき 1 多く報告してしまい、絵文字だらけのペイロードでは
  // Ctrl+O で実際に見られる量の 2 倍を表示することになる。）
  let hidden = 0;
  for (let i = cut; i < json.length; ) {
    const unit = json.charCodeAt(i);
    i += unit >= 0xd800 && unit <= 0xdbff && i + 1 < json.length ? 2 : 1;
    hidden++;
  }
  return sanitizeTerminalText(
    `${json.slice(0, cut)}… +${hidden} chars (${toggleKeyHint})`,
  );
}

// 【補足】確認プロンプト（info 型、プレーンテキスト表示）に、説明（JSON オブジェクト）の値が
// すべて含まれているかを判定する。含まれていれば見出しの説明を隠し、同じ内容の二重表示を避ける。
// 説明が「値がすべて文字列の空でない JSON オブジェクト」であり、その値のすべてが、プロンプトの行のうち
// JSON 文字列として解析できたものの中に見つかる場合だけ true。それ以外（解析失敗含む）は false。
function isDescriptionRepeatedInPrompt(
  description: string,
  prompt: string,
): boolean {
  try {
    const parsed: unknown = JSON.parse(description);
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return false;
    }
    const values = Object.values(parsed);
    if (
      values.length === 0 ||
      !values.every((value): value is string => typeof value === 'string')
    ) {
      return false;
    }
    const promptValues = prompt.split('\n').flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line);
        return typeof value === 'string' ? [value] : [];
      } catch {
        return [];
      }
    });
    return values.every((value) => promptValues.includes(value));
  } catch {
    return false;
  }
}

type ToolInfo = {
  name: string;
  description: string;
  status: ToolCallStatus;
  emphasis: TextEmphasis;
  hideDescription?: boolean;
};
// 【補足】見出し行のツール名＋説明。キャンセル時は取り消し線を付ける。
// 型 ToolInfo と同名の値（コンポーネント）ToolInfo が共存できるのは、TypeScript では型と値の
// 名前空間が別だから（Java には無い仕組み）。
const ToolInfo: React.FC<ToolInfo> = ({
  name,
  description,
  status,
  emphasis,
  hideDescription,
}) => {
  const nameColor = React.useMemo<string>(() => {
    switch (emphasis) {
      case 'high':
        return theme.text.primary;
      case 'medium':
        return theme.text.primary;
      case 'low':
        return theme.text.secondary;
      default: {
        // 【補足】網羅性チェック（exhaustive check）。TextEmphasis に値が追加されて case が漏れると、
        // ここで never 型への代入がコンパイルエラーになり、修正漏れに気付ける。
        const exhaustiveCheck: never = emphasis;
        return exhaustiveCheck;
      }
    }
  }, [emphasis]);
  return (
    <Box flexGrow={1}>
      <Text wrap="wrap" strikethrough={status === ToolCallStatus.Canceled}>
        <Text color={nameColor} bold>
          {localizeToolDisplayName(name)}
        </Text>
        {!hideDescription && (
          <>
            {' '}
            <Text color={theme.text.secondary}>{description}</Text>
          </>
        )}
      </Text>
    </Box>
  );
};

// 【補足】emphasis === 'high' のツール行の末尾に付ける「←」の目印。
const TrailingIndicator: React.FC = () => (
  <Text color={theme.text.primary} wrap="truncate">
    {' '}
    ←
  </Text>
);
