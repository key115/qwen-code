/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI footer and responding indicator. Status output comes from the same
 * execution hook as Ink; native text handles the final wrapping and styles.
 *
 * The mode segment is labelled by `formatApprovalModeName`, the mapping the rest
 * of the UI already uses, and carries the mode's indicator colour on the label
 * while its cycle shortcut stays secondary — the split ink's
 * `AutoAcceptIndicator` renders.
 *
 * 日本語
 * OpenTUI のフッターと応答中インジケーター。ステータスの出力は Ink と同じ実行フックから得て、
 * 最終的な折り返しとスタイル付けは OpenTUI のネイティブテキストが行う。
 *
 * モード表示の区画は、UI の他の箇所でも使われている対応表 `formatApprovalModeName` で
 * ラベル付けされ、ラベル部分にはそのモードのインジケーター色を付け、切り替えショートカットの
 * 表記は控えめ（secondary）な色のままにする。これは ink の `AutoAcceptIndicator` と同じ分け方。
 *
 * 【補足】このファイルの役割: 入力欄の下に出るステータス行（OpenTuiFooter）と、入力欄の上に出る
 * 「スピナー + 経過時間 + トークン数 + esc でキャンセル」行（OpenTuiLoadingIndicator）を提供する。
 * どちらも packages/cli/src/ui/opentui/opentui-app-shell.tsx の OpenTuiAppShell から描画される。
 * 承認モード（ApprovalMode: default / plan / auto-edit / auto / yolo）は、ツール実行時に
 * ユーザー確認を求めるかどうかの権限設定で、Shift+Tab で切り替えられる。
 */

import { useEffect, useRef, useState, type RefObject } from 'react';
import wrapAnsi from 'wrap-ansi';
import { useTerminalDimensions } from '@opentui/react';
import { ApprovalMode, type Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type {
  StatusLineState,
  useStatusLineState,
} from '../hooks/useStatusLine.js';
import { t } from '../../i18n/index.js';
import type { VimMode } from '../contexts/VimModeContext.js';
import {
  SPINNER_FRAMES,
  SPINNER_INTERVAL_MS,
  WAITING_SPINNER_FRAME,
} from '../constants.js';
import { useWorkflowMode } from '../hooks/use-workflow-mode.js';
import { useTimer } from '../hooks/useTimer.js';
import { useAnimationFrame } from '../hooks/useAnimationFrame.js';
import { formatApprovalModeName } from '../utils/approvalModeDisplay.js';
import {
  contextUsageLabel,
  formatDuration,
  formatPercentageUsed,
  formatTokenCount,
} from '../utils/formatters.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';
import { getCachedStringWidth, truncateToWidth } from '../utils/textUtils.js';
import { formatExecutionSandbox } from '../utils/execution-sandbox-display.js';
import { C } from './theme.js';
import { statusLineStyledText } from './status-line-text.js';

/** One coloured run of the footer's bottom hint row. （フッター最下段のヒント行のうち、同じ色で塗られた 1 区間） */
interface HintPart {
  text: string;
  color: string;
}

/**
 * ink's `getApprovalModeIndicatorColor` (components/approvalModeVisuals.ts),
 * read off the mapped palette instead of the ink theme: ink returns raw theme
 * strings, and a CSS colour name opentui cannot parse degrades to magenta.
 *
 * 日本語
 * ink の `getApprovalModeIndicatorColor`（components/approvalModeVisuals.ts）に相当するが、
 * ink のテーマではなく対応付け済みのパレット（C）から色を読む。ink はテーマの生の文字列を
 * 返すため、OpenTUI が解釈できない CSS 色名だとマゼンタ表示に劣化してしまうからである。
 */
function approvalModeColor(mode: ApprovalMode): string {
  switch (mode) {
    case ApprovalMode.PLAN:
      return C.green;
    case ApprovalMode.AUTO_EDIT:
      return C.yellow;
    case ApprovalMode.AUTO:
      return C.purple;
    case ApprovalMode.YOLO:
      return C.red;
    default:
      return C.dim;
  }
}

/**
 * Owns its frame timer so the high-frequency tick re-renders ONLY this 1-cell
 * component, not the whole transcript tree. ink's `RespondingSpinner` animates
 * while responding and draws one static frame while a call is parked on a
 * confirmation, so that row emits no bytes at all until the user answers.
 *
 * 日本語
 * フレーム用タイマーを自分で持つことで、高頻度の更新（tick）による再描画をこの 1 セル分の
 * コンポーネントだけに限定し、トランスクリプト全体のツリーを再描画させない。ink の
 * `RespondingSpinner` は応答中はアニメーションし、ツール呼び出しが確認待ちで止まっている間は
 * 静止した 1 フレームを描くので、ユーザーが応答するまでその行は 1 バイトも出力しない。
 *
 * 【補足】useEffect は描画後に副作用（ここでは setInterval）を開始し、返した関数が
 * クリーンアップ（waiting が変わったときやアンマウント時の clearInterval）になる。
 */
function Spinner({ waiting }: { waiting: boolean }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (waiting) return;
    const spin = setInterval(() => setFrame((f) => f + 1), SPINNER_INTERVAL_MS);
    return () => clearInterval(spin);
  }, [waiting]);
  return (
    <box width={2}>
      <text fg={C.dim}>
        {waiting
          ? WAITING_SPINNER_FRAME
          : SPINNER_FRAMES[frame % SPINNER_FRAMES.length]}
      </text>
    </box>
  );
}

export interface OpenTuiLoadingIndicatorProps {
  streaming: boolean;
  /**
   * A tool call is parked on a confirmation. ink swaps the phrase for its
   * waiting text and drops the timer/token/cancel suffix in this state — there
   * is no in-flight request to cancel and no tokens to count.
   *
   * 日本語
   * ツール呼び出しが確認待ちで止まっている状態。ink はこの状態ではフレーズを待機中の文言に
   * 差し替え、タイマー/トークン数/キャンセル表記の接尾辞を外す。キャンセルすべき実行中の
   * リクエストも、数えるべきトークンも無いからである。
   */
  waiting?: boolean;
  /**
   * Live streaming-character count. Animated locally (ink `LoadingIndicator`
   * parity) so the 100ms tick re-renders only this row, never the transcript.
   *
   * 日本語
   * ストリーミング中に受信した文字数（ライブ値）。ローカルでアニメーションさせる
   * （ink の `LoadingIndicator` と同じ）ので、100ms ごとの更新で再描画されるのはこの行だけで、
   * トランスクリプトは決して再描画されない。
   * 【補足】React の state ではなく ref（RefObject）で受け取るのは、文字数が増えるたびに
   * 親コンポーネントを再描画させないため。
   */
  streamingCharsRef?: RefObject<number>;
  /** False while waiting on the API (↑), true once content arrives (↓). （API の応答待ち中は false（↑ 表示）、内容が届き始めたら true（↓ 表示）） */
  isReceivingContent?: boolean;
  screenReader?: boolean;
}

/** Spinner + waiting status / elapsed time + token estimate, above the composer. （入力欄の上に出す、スピナー + 待機状態 / 経過時間 + 推定トークン数） */
export function OpenTuiLoadingIndicator({
  streaming,
  waiting = false,
  streamingCharsRef,
  isReceivingContent = false,
  screenReader = false,
}: OpenTuiLoadingIndicatorProps) {
  const { width } = useTerminalDimensions();
  const phrase = waiting ? t('Waiting for user confirmation...') : '';
  // Paused rather than deactivated while a call is parked: useTimer zeroes its
  // accumulated elapsed on a false-to-true edge, so dropping `waiting` out of
  // `isActive` would restart the counter when the parked call resumes.
  // 呼び出しが確認待ちで止まっている間は、タイマーを無効化せず一時停止にする。useTimer は
  // false→true への変化で累積経過時間を 0 に戻すため、`waiting` を `isActive` 側に含めて
  // しまうと、止まっていた呼び出しが再開したときにカウンターが最初からやり直しになる。
  const elapsedTime = useTimer(!screenReader && streaming, 0, waiting);
  // 【補足】streamingCharsRef が渡されないときの代替 ref（常に 0）。フックは条件分岐の中で
  // 呼べない（React のフックの規則）ため、ref を差し替えて常に useAnimationFrame を呼ぶ。
  // 第 2 引数が null ならアニメーションを止める。
  const fallbackRef = useRef(0);
  const animatedChars = useAnimationFrame(
    streamingCharsRef ?? fallbackRef,
    !screenReader && streamingCharsRef && streaming ? 100 : null,
  );
  if (!streaming && !waiting) return null;
  if (screenReader)
    return (
      <text id="screen-reader-loading">
        {waiting
          ? t('Waiting for confirmation')
          : t('Working. Escape to cancel.')}
      </text>
    );

  const isNarrow = isNarrowWidth(width);
  // 【補足】トークン数は「4 文字 ≒ 1 トークン」の概算。正確なトークナイズは行わない。
  const outputTokens = Math.round(animatedChars / 4);
  const showTokens = !isNarrow && outputTokens > 0;
  // Keep the timer's sub-second precision for the animation, but display only
  // completed whole seconds until the minute format takes over.
  // アニメーション用にはタイマーの 1 秒未満の精度を保ちつつ、表示は分単位の書式に切り替わる
  // までは経過済みの整数秒だけにする。
  const timeStr =
    elapsedTime < 60
      ? `${Math.floor(Math.max(0, elapsedTime))}s`
      : formatDuration(elapsedTime * 1000);
  const suffix = waiting
    ? ''
    : t('({{time}}{{tokens}} · esc to cancel)', {
        time: timeStr,
        tokens: showTokens
          ? ` · ${isReceivingContent ? '↓' : '↑'} ${formatTokenCount(
              outputTokens,
            )} tokens`
          : '',
      });
  // ink truncates the status text (`wrap="truncate-end"`) rather than letting
  // it wrap, so the cancel hint survives a narrow terminal. Budget = width − 2
  // padding − 2 spinner cells − 1 separating space − the suffix (which moves
  // to its own row when narrow, so it costs nothing there).
  // ink はステータス文を折り返させずに切り詰める（`wrap="truncate-end"`）ので、狭い端末でも
  // キャンセルのヒントが残る。予算 = 幅 − パディング 2 − スピナー 2 セル − 区切りの空白 1 −
  // 接尾辞の幅（狭い端末では接尾辞が専用の行へ移るので、その場合はコスト 0）。
  // 【補足】そのため下の式では width - 5 から、狭くない場合だけ接尾辞幅を引いている。
  const phraseBudget = Math.max(
    0,
    width - 5 - (isNarrow ? 0 : getCachedStringWidth(suffix)),
  );
  const phraseText = phrase ? truncateToWidth(phrase, phraseBudget) : '';
  const stackSuffix = isNarrow && Boolean(phraseText);
  const lineText =
    stackSuffix || !suffix
      ? phraseText
      : phraseText
        ? `${phraseText} ${suffix}`
        : suffix;
  return (
    <box paddingLeft={2} flexDirection={isNarrow ? 'column' : 'row'}>
      <box flexDirection="row">
        <Spinner waiting={waiting} />
        <text fg={C.dim}>{lineText}</text>
      </box>
      {stackSuffix && suffix ? <text fg={C.dim}>{suffix}</text> : null}
    </box>
  );
}

export interface OpenTuiFooterProps {
  screenReader?: boolean;
  config: Config;
  settings: LoadedSettings;
  statusLine: ReturnType<typeof useStatusLineState>;
  sessionStats: StatusLineState['sessionStats'];
  activeWorktree: StatusLineState['activeWorktree'];
  streaming: boolean;
  queueLength?: number;
  approvalMode?: ApprovalMode;
  /** `!` shell mode: takes the hint slot over the steer/approval segments. （`!` シェルモード中は、ステアリング/承認モードの区画に代わってヒント欄を占有する） */
  shellModeActive?: boolean;
  vimMode?: VimMode;
  /** Armed two-press quit warning: takes the bottom hint slot and gates the
   * status line off, as it does in ink. （2 回押しで終了する操作の 1 回目が押された後の警告。ink と同様に最下段のヒント欄を占有し、ステータス行を非表示にする） */
  exitHint?: string | null;
}

/** The status line (ink `Footer` parity). （ステータス行。ink の `Footer` と同等） */
// 【補足】描画は 3 通りに分岐する:
//   1. screenReader: 各区画を id 付きの <text> として縦に並べ、読み上げやすくする
//   2. exitHint あり: 黄色の終了警告 1 行（+ キュー件数）だけを表示
//   3. 通常: サンドボックス表示 / ステータス行（最大 2 行）/ worktree / ワークフロー /
//      ヒント行を左に、コンテキスト使用率を右に配置（狭い端末では縦積み）
export function OpenTuiFooter({
  screenReader = false,
  config,
  settings,
  statusLine,
  sessionStats,
  activeWorktree,
  streaming,
  queueLength = 0,
  approvalMode,
  shellModeActive = false,
  vimMode,
  exitHint = null,
}: OpenTuiFooterProps) {
  const workflowMode = useWorkflowMode(config);
  const { width } = useTerminalDimensions();
  const generationConfig = config.getContentGeneratorConfig();
  const promptTokenCount = sessionStats.lastPromptTokenCount;
  const contextWindowSize = generationConfig?.contextWindowSize;
  // Original status-line parity: the context indicator only appears once tokens
  // have been used, never bare.
  // 元のステータス行と同じ挙動: コンテキスト使用率の表示はトークンが使われて初めて現れ、
  // 0% のまま単独で出ることはない。
  // 【補足】lastPromptTokenCount（直近のプロンプトのトークン数）÷ contextWindowSize
  // （モデルのコンテキストウィンドウ上限）で使用率を出す。上限超過時は下の描画で赤色になる。
  const contextLabel =
    contextWindowSize &&
    promptTokenCount > 0 &&
    !statusLine.hideContextIndicator
      ? `${formatPercentageUsed(
          promptTokenCount / contextWindowSize,
        )}${contextUsageLabel(width)}`
      : '';
  const sandboxLabel = formatExecutionSandbox(config);
  // ink's AutoAcceptIndicator prefixes the default mode with a pause glyph,
  // colours the label with the mode's indicator colour and keeps the cycle
  // shortcut in text.secondary; formatApprovalModeName is shared with the
  // dialogs and carries none of the three. Windows gets the bare-Tab wording
  // because some terminals there cannot tell Shift+Tab from Tab.
  // ink の AutoAcceptIndicator は、デフォルトモードの前に一時停止記号を付け、ラベルをモードの
  // インジケーター色で塗り、切り替えショートカットは text.secondary の色のままにする。
  // formatApprovalModeName はダイアログと共用されており、この 3 つのどれも持たない。
  // Windows では Shift+Tab と Tab を区別できない端末があるため、Tab だけの表記にする。
  const cycleText =
    process.platform === 'win32'
      ? t('(tab to cycle)')
      : t('(shift + tab to cycle)');
  const pausePrefix = approvalMode === ApprovalMode.DEFAULT ? '⏸ ' : '';
  // 【補足】ヒント欄の優先順位: Vim モード表示 > シェルモード表示 > 通常（ストリーミング中の
  // 「Enter でステアリング · Ctrl+Q でキュー」+ 承認モード）。`...(cond ? [...] : [])` は
  // 条件付きで配列要素を展開して足し込む、スプレッド構文の定番パターン。
  const modeHint: HintPart[] = vimMode
    ? [{ text: `-- ${vimMode} --`, color: C.dim }]
    : shellModeActive
      ? [{ text: 'shell mode enabled (esc to disable)', color: C.dim }]
      : [
          ...(streaming
            ? [
                { text: t('Enter to steer · Ctrl+Q to queue'), color: C.dim },
                // ink's leftBottomContent puts ' · ' between its own segments,
                // but only where two of them are actually present.
                // ink の leftBottomContent は自身の区画の間に ' · ' を入れるが、
                // 実際に 2 つとも存在する場合に限る。
                ...(approvalMode ? [{ text: ' · ', color: C.dim }] : []),
              ]
            : []),
          ...(approvalMode
            ? [
                {
                  text: `${pausePrefix}${formatApprovalModeName(approvalMode)}`,
                  color: approvalModeColor(approvalMode),
                },
                { text: ` ${cycleText}`, color: C.dim },
              ]
            : []),
        ];
  const queuedLabel =
    queueLength > 0
      ? t('{{count}} queued', { count: String(queueLength) })
      : null;
  const queuedHint = queuedLabel ? `⏳ ${queuedLabel}` : null;
  // ink renders the badge as a sibling text node beginning with a literal
  // space, so it joins the hint with one space.
  // ink はバッジ（キュー件数）を先頭に半角空白を持つ兄弟テキストノードとして描くので、
  // ヒントとは空白 1 つで連結される。
  const hintParts: HintPart[] = [
    ...modeHint,
    ...(queuedHint
      ? [
          ...(modeHint.length > 0 ? [{ text: ' ', color: C.dim }] : []),
          { text: queuedHint, color: C.dim },
        ]
      : []),
  ];

  // ink renders these two rows under different wrap policies: the status line
  // is `wrap="wrap"` inside a two-line `overflow="hidden"` box, so a narrow
  // terminal pushes the model segment onto a second row instead of dropping
  // it; the hint row is `wrap="truncate"`, so it cannot grow the footer
  // mid-turn (#8667/#8666).
  // ink はこの 2 行を異なる折り返し方針で描く。ステータス行は 2 行分の `overflow="hidden"`
  // ボックス内の `wrap="wrap"` なので、狭い端末ではモデル名の区画を捨てずに 2 行目へ送る。
  // ヒント行は `wrap="truncate"` なので、ターンの途中でフッターの高さが伸びることはない
  // （#8667/#8666）。
  // 【補足】rowBudget = 幅 − 左右パディング 2×2。wrapAnsi は ANSI エスケープを壊さずに
  // 折り返すライブラリで、hard: true で長い単語も強制的に分割する。結果の先頭 2 行だけを使う。
  const rowBudget = Math.max(0, width - 4);
  const contextWidth =
    isNarrowWidth(width) || !contextLabel
      ? 0
      : getCachedStringWidth(contextLabel) + 1;
  const statusWidth = Math.max(1, rowBudget - contextWidth);
  const statusLines = wrapAnsi(statusLine.lines.join('\n'), statusWidth, {
    trim: false,
    hard: true,
  })
    .split('\n')
    .slice(0, 2);
  // One truncated line in ink; cut part by part against the remaining budget so
  // the coloured mode label survives narrowing instead of being dropped whole.
  // ink では切り詰められた 1 行。ここでは残りの予算に対して区間ごとに切り詰め、狭くなっても
  // 色付きのモードラベルが丸ごと消えずに残るようにする。
  // 【補足】ある区間が途中で切れた（長さが変わった）時点で、以降の区間は表示しない。
  const hintRow: HintPart[] = [];
  let hintBudget = Math.max(0, rowBudget - contextWidth);
  for (const part of hintParts) {
    if (hintBudget <= 0) break;
    const text = truncateToWidth(part.text, hintBudget);
    if (text) hintRow.push({ text, color: part.color });
    hintBudget -= getCachedStringWidth(text);
    if (text.length !== part.text.length) break;
  }

  // ink gives the armed quit warning the footer's bottom hint slot and gates
  // its status line off while the warning is up, so the warning reads directly
  // under the composer with nothing above it. The queued-message segment sits
  // beside the warning rather than inside the hint it replaces, so it stays.
  // ink は、2 回押し終了の警告にフッター最下段のヒント欄を与え、警告の表示中はステータス行を
  // 非表示にする。そのため警告は入力欄の直下に、上に何も挟まずに表示される。キュー件数の区画は
  // 置き換えられるヒントの内側ではなく警告の横に並ぶので、残したままにする。
  // 【補足】Array<[string, string | null]> はタプル（[キー, 表示テキスト]）の配列型。
  // テキストが空/null の区画は描画しない。
  if (screenReader) {
    const segments: Array<[string, string | null]> = exitHint
      ? [
          ['footer-exit', exitHint],
          ['footer-queue', queuedLabel],
        ]
      : [
          ['footer-sandbox', sandboxLabel ?? ''],
          // The visual two-row clip keeps the footer from growing mid-turn.
          // Speech has no such budget and the writer hard-wraps, so it takes
          // the logical lines whole instead of the clipped display buffer.
          // Command output is opaque and may refresh on a timer, so it rides
          // the live lane instead of appending a scrollback line per tick.
          // 見た目上の 2 行への切り詰めは、ターン途中でフッターが伸びないようにするためのもの。
          // 読み上げにはそうした予算が無く、書き出し側が強制的に折り返すので、切り詰め済みの
          // 表示バッファではなく論理行を丸ごと渡す。コマンド出力は中身が不透明でタイマーで
          // 更新されることもあるため、更新のたびにスクロールバックへ 1 行追記するのではなく、
          // ライブ領域（live レーン）に流す。
          // 【補足】キーの接頭辞 'live' / 'footer' で、読み上げ側の扱い（上書きか追記か）を区別している。
          ...statusLine.lines.map((line, index): [string, string] => [
            `${statusLine.commandSourced ? 'live' : 'footer'}-status-${index}`,
            line,
          ]),
          ['footer-context', contextLabel],
          [
            'footer-worktree',
            activeWorktree && !settings.merged.ui?.hideBuiltinWorktreeIndicator
              ? t('Worktree: {{value}}', {
                  value: `${activeWorktree.branch || 'detached HEAD'} (${activeWorktree.slug})`,
                })
              : '',
          ],
          [
            'footer-workflow',
            workflowMode?.requested
              ? t(
                  workflowMode.effective
                    ? 'Workflow mode: on'
                    : 'Workflow mode: on (unavailable)',
                )
              : '',
          ],
          // The pause glyph is a visual marker; speech takes the mode label.
          // 一時停止記号は視覚的な目印にすぎないので、読み上げにはモードのラベルだけを渡す。
          [
            'footer-mode',
            modeHint
              .map((part) => part.text)
              .join('')
              .replace(pausePrefix, ''),
          ],
          ['footer-queue', queuedLabel],
        ];
    return (
      <box flexDirection="column">
        {segments.map(([key, text]) =>
          text ? (
            <text key={key} id={`screen-reader-${key}`}>
              {text}
            </text>
          ) : null,
        )}
      </box>
    );
  }
  // 【補足】`(segment): segment is string => ...` はユーザー定義の型ガード。filter の後の
  // 配列型を (string | null)[] から string[] に絞り込める（Java には無い仕組み）。
  if (exitHint) {
    const warningLine = [exitHint, queuedHint]
      .filter((segment): segment is string => segment !== null)
      .join(' ');
    return (
      <box
        flexDirection="column"
        paddingLeft={2}
        paddingRight={2}
        flexShrink={0}
      >
        <text fg={C.yellow}>{truncateToWidth(warningLine, rowBudget)}</text>
      </box>
    );
  }

  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} flexShrink={0}>
      {sandboxLabel && <text fg={C.dim}>{sandboxLabel}</text>}
      <box
        flexDirection={isNarrowWidth(width) ? 'column' : 'row'}
        justifyContent="space-between"
      >
        <box flexDirection="column" width={statusWidth}>
          {statusLine.lines.length > 0 &&
            statusLines.map((line, index) => (
              <text
                key={index}
                content={statusLineStyledText(line, {
                  color:
                    !statusLine.respectUserColors && statusLine.useThemeColors
                      ? C.accent
                      : undefined,
                  dim:
                    !statusLine.respectUserColors && !statusLine.useThemeColors,
                })}
              />
            ))}
          {activeWorktree &&
            !settings.merged.ui?.hideBuiltinWorktreeIndicator && (
              <text attributes={2}>
                {truncateToWidth(
                  `⎇ ${activeWorktree.branch || 'detached HEAD'} (${activeWorktree.slug})`,
                  statusWidth,
                )}
              </text>
            )}
          {workflowMode?.requested && (
            <text fg={workflowMode.effective ? C.accent : C.yellow}>
              {truncateToWidth(
                workflowMode.effective
                  ? 'Workflow mode: on'
                  : 'Workflow mode: on (unavailable)',
                statusWidth,
              )}
            </text>
          )}
          {hintRow.length > 0 && (
            <box flexDirection="row">
              {hintRow.map((part, i) => (
                <text key={`${i}`} fg={part.color}>
                  {part.text}
                </text>
              ))}
            </box>
          )}
        </box>
        {contextLabel && (
          <text
            fg={
              promptTokenCount > (contextWindowSize ?? Infinity) ? C.red : C.dim
            }
            flexShrink={0}
          >
            {contextLabel}
          </text>
        )}
      </box>
    </box>
  );
}
