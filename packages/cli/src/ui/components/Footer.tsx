/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { formatExecutionSandbox } from '../utils/execution-sandbox-display.js';
import type React from 'react';
import { type RefObject, useRef } from 'react';
import { type DOMElement, Box, Text, useBoxMetrics } from 'ink';
import { theme } from '../semantic-colors.js';
import { ContextUsageDisplay } from './ContextUsageDisplay.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useWorkflowMode } from '../hooks/use-workflow-mode.js';
import { AutoAcceptIndicator } from './AutoAcceptIndicator.js';
import { ShellModeIndicator } from './ShellModeIndicator.js';
import { BackgroundTasksPill } from './background-view/BackgroundTasksPill.js';
import { MCPHealthPill } from './mcp/MCPHealthPill.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';

import { MAX_STATUS_LINES } from '../hooks/useStatusLine.js';
import { useStatusLine } from '../hooks/use-ink-status-line.js';
import { useConfigInitMessage } from '../hooks/useConfigInitMessage.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useVimModeState } from '../contexts/VimModeContext.js';
import { Spinner } from './RespondingSpinner.js';
import {
  GoalPill,
  isLiveGoalSnapshot,
  useFooterGoalState,
} from './GoalPill.js';
import { CronPill, useFooterCronTaskCount } from './CronPill.js';
import { t } from '../../i18n/index.js';
import { useKeypressContext } from '../contexts/KeypressContext.js';
import { StreamingState } from '../types.js';

import type { PasteProgress } from '../contexts/KeypressContext.js';

// 【補足】このファイルの役割: 入力欄の下に表示するフッター（ステータスバー）。
// - 左列: ユーザー定義のステータスライン（ui.statusLine のスクリプト出力）、実行サンドボックス表示、
//   worktree / workflow モードの表示、そして 1 行の「状態ヒント」（leftBottomContent）と各種ピル
//   （バックグラウンドタスク、MCP の状態、キュー件数、レビュー待ちスキル）
// - 右列: サンドボックス種別、Safe Mode、Debug Mode、コンテキスト使用率、goal、cron タスク数を「 | 」区切りで並べる
// 狭い端末（isNarrowWidth）では左右を縦積みにする。
// 主な呼び出し元: components/Composer.tsx（ショートカット一覧や補完候補の表示中、スクリーンリーダー有効時は描画しない）、
// layouts/ScreenReaderAppLayout.tsx（スクリーンリーダー有効時はこちらが直接描画する）。

// 【補足】大きなテキストを貼り付け中（ブラケットペーストの受信中）に「Pasting… 120 KB」と進捗を出す小部品。
const PasteProgressBar: React.FC<{ progress: PasteProgress }> = ({
  progress,
}) => {
  const { receivedBytes } = progress;
  const kb = receivedBytes / 1024;
  const label = kb >= 1 ? `${kb.toFixed(0)} KB` : `${receivedBytes} B`;

  return (
    <Text dimColor>
      {t('Pasting…')} {label}
    </Text>
  );
};

interface FooterProps {
  containerRef?: RefObject<DOMElement | null>;
}

export const Footer: React.FC<FooterProps> = ({ containerRef }) => {
  const uiState = useUIState();
  const config = useConfig();
  const workflowMode = useWorkflowMode(config);
  const settings = useSettings();
  const { vimEnabled, vimMode } = useVimModeState();
  const { columns: terminalWidth } = useTerminalSize();
  const isNarrow = isNarrowWidth(terminalWidth);
  const statusLineRef = useRef<DOMElement>(null);
  const { width: statusLineWidth, hasMeasured: hasMeasuredStatusLine } =
    useBoxMetrics(statusLineRef);
  // 【補足】useBoxMetrics で左列の実測幅を取り、ステータスラインのスクリプトに渡す幅にする
  // （計測前は undefined を渡す）。useStatusLine はユーザー定義コマンドを実行してその出力行を返すフック。
  const { pasteProgress } = useKeypressContext();
  const {
    lines: statusLineLines,
    useThemeColors,
    respectUserColors,
    hideContextIndicator,
  } = useStatusLine(
    isNarrow,
    hasMeasuredStatusLine ? statusLineWidth : undefined,
  );
  const configInitMessage = useConfigInitMessage(uiState.isConfigInitialized);

  // 【補足】オブジェクトリテラルをその場で分割代入しているだけで、2 つの const を宣言するのと同じ。
  const { promptTokenCount, showAutoAcceptIndicator } = {
    promptTokenCount: uiState.sessionStats.lastPromptTokenCount,
    showAutoAcceptIndicator: uiState.showAutoAcceptIndicator,
  };

  const executionSandbox = formatExecutionSandbox(config);
  // Legacy whole-CLI backends still use their inherited marker.
  // CLI 全体をサンドボックス内で動かす従来方式のバックエンドは、引き継いだ目印（環境変数 SANDBOX）を今も使う。
  // 【補足】SANDBOX='sandbox-exec' は macOS の Seatbelt、'qwen-code...' で始まればコンテナ（docker/podman）。
  // ツール単位の実行サンドボックス（executionSandbox）が有効な場合はそちらを左列に表示し、こちらは出さない。
  const sandboxEnv = process.env['SANDBOX'];
  const sandboxInfo =
    !executionSandbox && sandboxEnv
      ? sandboxEnv === 'sandbox-exec'
        ? 'seatbelt'
        : sandboxEnv.startsWith('qwen-code')
          ? 'docker'
          : sandboxEnv
      : null;

  // Check if debug mode is enabled
  // デバッグモードが有効かを確認する
  const debugMode = config.getDebugMode();

  const contextWindowSize =
    config.getContentGeneratorConfig()?.contextWindowSize;

  // Hide "? for shortcuts" when a custom status line is active (it already
  // occupies the footer, so the hint is redundant). Matches upstream behavior.
  // カスタムのステータスラインが有効なときは "? for shortcuts" を隠す（それがフッターを占めるので
  // ヒントは冗長）。上流（upstream）の挙動に合わせている。
  const suppressHint = statusLineLines.length > 0;

  // MCP init progress lives in this row (not a standalone component above the
  // input) so the live area's height is constant in the default case, avoiding
  // the residual-blank-line artifact left behind when a separate block unmounts.
  // When a custom status line is active, the row shrinks by 1 on transition to
  // ready — a one-time, small regression preferred over hiding init progress.
  //
  // `configInitMessage` is placed ahead of `showAutoAcceptIndicator` so users
  // launched with YOLO / auto-accept-edits still see the ~1s startup progress;
  // the approval-mode indicator takes over as soon as init finishes.
  //
  // 日本語
  // MCP 初期化の進捗は（入力欄の上の独立したコンポーネントではなく）この行に表示する。これにより既定の場合は
  // ライブ領域の高さが一定になり、別ブロックがアンマウントされた後に空行が残る表示崩れを避けられる。
  // カスタムのステータスラインが有効な場合は、準備完了に切り替わる際にこの行が 1 行縮む — 初期化の進捗を
  // 隠すよりは、一度きりの小さな後退のほうを選んだ。
  //
  // `configInitMessage` は `showAutoAcceptIndicator` より前に置き、YOLO / auto-accept-edits で起動した
  // ユーザーにも約 1 秒の起動進捗が見えるようにする。初期化が終わるとすぐに承認モード表示に切り替わる。
  // 【補足】ネストした三項演算子で「上にあるものほど優先」の 1 つを選ぶ。優先順位:
  //   終了確認(Ctrl+C/D) > Esc でクリア確認 > 貼り付け進捗 > 巻き戻し確認 > vim モード > シェルモード >
  //   初期化進捗 > IDE 接続中/失敗 > 応答中の操作案内 > 承認モード > "? for shortcuts"
  const leftBottomContent = uiState.ctrlCPressedOnce ? (
    <Text color={theme.status.warning}>{t('Press Ctrl+C again to exit.')}</Text>
  ) : uiState.ctrlDPressedOnce ? (
    <Text color={theme.status.warning}>{t('Press Ctrl+D again to exit.')}</Text>
  ) : uiState.showEscapePrompt ? (
    <Text color={theme.text.secondary}>{t('Press Esc again to clear.')}</Text>
  ) : pasteProgress.active ? (
    <PasteProgressBar progress={pasteProgress} />
  ) : uiState.rewindEscPending ? (
    <Text color={theme.text.secondary}>
      {t('Press Esc again to rewind conversation.')}
    </Text>
  ) : vimEnabled && vimMode === 'INSERT' ? (
    <Text color={theme.text.secondary}>-- INSERT --</Text>
  ) : vimEnabled && vimMode === 'NORMAL' ? (
    <Text color={theme.text.secondary}>-- NORMAL --</Text>
  ) : uiState.shellModeActive ? (
    <ShellModeIndicator />
  ) : configInitMessage ? (
    <Text color={theme.text.secondary}>
      <Spinner /> {configInitMessage}
    </Text>
  ) : uiState.startupIdeConnectionStatus.state === 'connecting' ? (
    <Text color={theme.text.secondary}>
      <Spinner /> {t('IDE connecting... context may be unavailable')}
    </Text>
  ) : uiState.startupIdeConnectionStatus.state === 'failed' ? (
    <Text color={theme.status.warning}>
      {t('IDE connection unavailable: {{message}}', {
        message: uiState.startupIdeConnectionStatus.message,
      })}
    </Text>
  ) : uiState.streamingState === StreamingState.Responding ? (
    <Text color={theme.text.secondary}>
      {t('Enter to steer · Ctrl+Q to queue')}
      {showAutoAcceptIndicator !== undefined && (
        <>
          {' · '}
          <AutoAcceptIndicator approvalMode={showAutoAcceptIndicator} />
        </>
      )}
    </Text>
  ) : showAutoAcceptIndicator !== undefined ? (
    <AutoAcceptIndicator approvalMode={showAutoAcceptIndicator} />
  ) : suppressHint ? null : (
    <Text color={theme.text.secondary}>{t('? for shortcuts')}</Text>
  );

  // 【補足】右列に並べる項目。条件を満たすものだけを順に push し、描画時に " | " で区切る。
  const rightItems: Array<{ key: string; node: React.ReactNode }> = [];
  if (sandboxInfo) {
    rightItems.push({
      key: 'sandbox',
      node: <Text color={theme.status.success}>{sandboxInfo}</Text>,
    });
  }
  if (config.isSafeMode()) {
    rightItems.push({
      key: 'safe-mode',
      node: <Text color={theme.status.warning}>⚠ Safe Mode</Text>,
    });
  }
  if (debugMode) {
    rightItems.push({
      key: 'debug',
      node: <Text color={theme.status.warning}>Debug Mode</Text>,
    });
  }
  // Dream tasks now surface via the BackgroundTasksPill (e.g. "1 dream")
  // alongside the other background-task kinds. The previous `◆ dreaming`
  // right-column indicator was removed to avoid two simultaneous signals
  // for the same underlying state.
  //
  // 日本語
  // Dream タスクは現在、他の種類のバックグラウンドタスクと並んで BackgroundTasksPill（例: "1 dream"）に表示される。
  // 以前の右列の `◆ dreaming` 表示は、同じ状態に対して 2 つの表示が同時に出るのを避けるため削除した。
  if (promptTokenCount > 0 && contextWindowSize && !hideContextIndicator) {
    rightItems.push({
      key: 'context',
      node: (
        <Text color={theme.text.accent}>
          <ContextUsageDisplay
            promptTokenCount={promptTokenCount}
            terminalWidth={terminalWidth}
            contextWindowSize={contextWindowSize}
          />
        </Text>
      ),
    });
  }
  // Goal pill: only present in `rightItems` when a goal is active so the
  // divider chain stays tight; the pill itself does the live elapsed-time
  // refresh internally.
  // Goal ピル: goal が有効なときだけ `rightItems` に入れ、区切りの連なりを詰めたままにする。
  // 経過時間のライブ更新はピル自身が内部で行う。
  // 【補足】useFooterGoalState / useFooterCronTaskCount はフック呼び出しなので、条件分岐の中ではなく
  // 毎回必ず呼ぶ必要がある（React のフックの規則）。ここでは呼んだ後に結果で分岐している。
  const goalState = useFooterGoalState();
  if (isLiveGoalSnapshot(goalState)) {
    rightItems.push({
      key: 'goal',
      node: <GoalPill snapshot={goalState} />,
    });
  }
  const cronTaskCount = useFooterCronTaskCount();
  if (cronTaskCount > 0) {
    rightItems.push({ key: 'cron', node: <CronPill count={cronTaskCount} /> });
  }

  // Layout matches upstream: left column has status line (top) + hints/mode
  // (bottom), right section has indicators. Status line and hints coexist.
  // レイアウトは上流に合わせる: 左列にステータスライン（上）とヒント/モード（下）、右側にインジケーター。
  // ステータスラインとヒントは共存する。
  //
  // 【補足】JSX 内の既存コメントの訳:
  // (1) 左列 — 上にステータスライン、下にヒント/モード。
  // (2) 組み込みの worktree 表示。worktree が有効な間は既定で常に表示し、カスタムのステータスラインが設定されて
  //     いてもユーザーが必ず UI 上で気付けるようにする — そのスクリプトは `payload.worktree` を描画しないかもしれず
  //     （Phase C より前に書かれた、意図的に無視している、一部のフィールドしか描画しない等）、表示を黙って隠すと
  //     ユーザーが誤ったカレントディレクトリで作業しかねない。抑制したいユーザー（ステータスラインが既に worktree を
  //     描画している等）は `ui.hideBuiltinWorktreeIndicator` 設定でオプトインできる。
  //     Ctrl による終了警告の間は隠し、警告を優先する。（PR #4174 レビュー #3256241831。）
  // (3) P7-trigger: 現在のターンは `workflow` キーワードによって Workflow ツールへ誘導された。
  //     Ctrl による終了警告の間は隠し、警告を優先する（上の worktree 表示と同じ）。
  // (4) この縮小可能な行の子はすべて wrap="truncate" を保つこと。さもないと行がはみ出した時点で
  //     ターンの途中にフッターの高さが伸びてしまう（#8667/#8666）。
  // (5) 右側 — 決して縮めず、上揃えにする。左側の複数行ステータスラインがインジケーターを中央に押しやらないように。
  // 【補足】`uiState.skillReviewPending!` の `!` は、直前の条件で存在確認済みのため付けた非 null アサーション。
  return (
    <Box
      ref={containerRef}
      flexDirection={isNarrow ? 'column' : 'row'}
      justifyContent={isNarrow ? 'flex-start' : 'space-between'}
      width="100%"
      paddingX={2}
      gap={isNarrow ? 0 : 1}
    >
      {/* Left column — status line on top, hints/mode on bottom */}
      <Box
        ref={statusLineRef}
        flexDirection="column"
        flexGrow={1}
        flexShrink={isNarrow ? 0 : 1}
        minWidth={0}
      >
        {executionSandbox && (
          <Text color={theme.text.secondary} wrap="wrap">
            {executionSandbox}
          </Text>
        )}
        {statusLineLines.length > 0 &&
          !uiState.ctrlCPressedOnce &&
          !uiState.ctrlDPressedOnce && (
            <Box
              flexDirection="column"
              maxHeight={MAX_STATUS_LINES}
              overflow="hidden"
              width="100%"
            >
              <Text
                color={
                  respectUserColors
                    ? undefined
                    : useThemeColors
                      ? theme.text.accent
                      : undefined
                }
                dimColor={respectUserColors ? false : !useThemeColors}
                wrap="wrap"
              >
                {statusLineLines.join('\n')}
              </Text>
            </Box>
          )}
        {/* Built-in worktree indicator. Shown by default whenever a
            worktree is active so the user always has a UI affordance,
            even when a custom statusline is configured — their script
            may not render `payload.worktree` (written before Phase C,
            ignored by choice, or only rendering some fields), and
            silently hiding the indicator could let the user operate
            in the wrong cwd. Users who want the suppression behaviour
            (e.g. their statusline already renders worktree) can opt
            in via the `ui.hideBuiltinWorktreeIndicator` setting.
            Hidden during ctrl-quit warnings so they take precedence.
            (PR #4174 review #3256241831.) */}
        {uiState.activeWorktree &&
          !settings.merged.ui?.hideBuiltinWorktreeIndicator &&
          !uiState.ctrlCPressedOnce &&
          !uiState.ctrlDPressedOnce && (
            <Text dimColor wrap="truncate">
              {`⎇ ${uiState.activeWorktree.branch || 'detached HEAD'} (${uiState.activeWorktree.slug})`}
            </Text>
          )}
        {workflowMode?.requested &&
          !uiState.ctrlCPressedOnce &&
          !uiState.ctrlDPressedOnce && (
            <Text
              color={
                workflowMode.effective
                  ? theme.text.accent
                  : theme.status.warning
              }
              wrap="truncate"
            >
              {workflowMode.effective
                ? 'Workflow mode: on'
                : 'Workflow mode: on (unavailable)'}
            </Text>
          )}
        {/* P7-trigger: the current turn was steered toward the Workflow tool
            by the `workflow` keyword. Hidden during ctrl-quit warnings so they
            take precedence (matches the worktree indicator above). */}
        {uiState.workflowKeywordActive &&
          !uiState.ctrlCPressedOnce &&
          !uiState.ctrlDPressedOnce && (
            <Text color={theme.text.accent} wrap="truncate">
              {`▷ ${t('workflow active')}`}
            </Text>
          )}
        <Box flexDirection="row" flexShrink={1}>
          {/* Every child of this shrinkable row must keep wrap="truncate", or
              the footer grows mid-turn once the row overflows (#8667/#8666). */}
          <Text wrap="truncate">{leftBottomContent}</Text>
          <BackgroundTasksPill />
          <MCPHealthPill />
          {uiState.messageQueue.length > 0 && (
            <Text color={theme.text.secondary} wrap="truncate">
              {` ⏳ ${t('{{count}} queued', {
                count: String(uiState.messageQueue.length),
              })}`}
            </Text>
          )}
          {!uiState.isSkillReviewDialogOpen &&
            (uiState.skillReviewPending?.skills.length ?? 0) > 0 && (
              <Text color={theme.status.warning} wrap="truncate">
                {` ⚠ ${t('{{count}} skill(s) pending review', {
                  count: String(uiState.skillReviewPending!.skills.length),
                })}`}
              </Text>
            )}
        </Box>
      </Box>

      {/* Right Section — never compressed, aligns to top so multi-line
          status lines on the left don't push the indicators to the center. */}
      <Box flexShrink={0} gap={1} alignItems="flex-start">
        {rightItems.map(({ key, node }, index) => (
          <Box key={key} alignItems="center">
            {index > 0 && <Text color={theme.text.secondary}> | </Text>}
            {node}
          </Box>
        ))}
      </Box>
    </Box>
  );
};
