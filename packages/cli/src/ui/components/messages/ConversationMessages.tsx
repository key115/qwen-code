/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話本体のメッセージ表示コンポーネント群をまとめたもの。
//   - UserMessage / UserShellMessage: ユーザー入力（> 付き）と、! で始まるシェルコマンド入力（$ 付き）
//   - AssistantMessage / AssistantMessageContent: モデル（アシスタント）の応答。Markdown と画像を描画する。
//     *Content の方は、長い応答が複数の履歴アイテムに分割されたときの「続き」部分（行頭記号なしで字下げのみ）
//   - ThinkMessage / ThinkMessageContent: モデルの思考（reasoning / thinking）の折りたたみ表示
// 主な呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx（type が user / user_shell /
// gemini / gemini_content / 思考系の履歴アイテム）。packages/cli/src/ui/components/messages/ToolMessage.tsx は
// toggleKeyHint だけを import している。
// 【補足】Markdown の描画は ../../utils/MarkdownDisplay.js、ターミナル内の画像表示は ../TerminalImage.js に委譲する。
import type React from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import {
  MarkdownDisplay,
  type MarkdownSourceCopyIndexOffsets,
} from '../../utils/MarkdownDisplay.js';
import { theme } from '../../semantic-colors.js';
import {
  SCREEN_READER_MODEL_PREFIX,
  SCREEN_READER_USER_PREFIX,
} from '../../textConstants.js';
import { t } from '../../../i18n/index.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { ErrorBoundary } from '../shared/ErrorBoundary.js';
import { ICON } from '../../constants.js';
import { sanitizeTerminalText } from '../../utils/textUtils.js';
import { formatDuration } from '../../utils/displayUtils.js';
import type { InlineImageData } from '../../types.js';
import { TerminalImage } from '../TerminalImage.js';
import { formatInlineImageOverflow } from '../../utils/inline-image-parts.js';

// 【補足】思考ブロックの描画エラーを記録するデバッグロガー（タグ 'THINK_RENDER'）。
const debugLogger = createDebugLogger('THINK_RENDER');

// 【補足】思考表示の行頭アイコン。完了後は ∴（therefore）、思考中は ∵（because）を使う。
// toggleKeyHint は思考ブロックの展開/折りたたみを切り替えるキー（ヒント文言にも使う）。

export const THINKING_ICON = `${ICON.THEREFORE} `;
export const THINKING_ICON_PENDING = `${ICON.BECAUSE} `;

export const toggleKeyHint = 'ctrl+o';

interface UserMessageProps {
  text: string;
}

interface UserShellMessageProps {
  text: string;
}

interface AssistantMessageProps {
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  sourceCopyText?: string;
}

interface AssistantMessageContentProps {
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  sourceCopyText?: string;
}

interface ThinkMessageProps {
  text: string;
  isPending: boolean;
  /** When committed (not pending), whether to show the full reasoning. （確定後（ペンディングでない）に、思考の全文を表示するかどうか） */
  expanded?: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  durationMs?: number;
  /**
   * VP mode only: the collapsed line is mouse-clickable, so the hint advertises
   * "click" in addition to the keyboard toggle. Non-VP has no click handler.
   *
   * 日本語
   * VP モード（仮想化ビューポート: virtualized viewport）専用: 折りたたまれた行がマウスでクリック可能なので、
   * ヒント文言でキーボードでの切り替えに加えて「click」も案内する。VP 以外にはクリックハンドラーが無い。
   */
  clickable?: boolean;
}

interface ThinkMessageContentProps {
  text: string;
  isPending: boolean;
  expanded?: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
}

interface PrefixedTextMessageProps {
  text: string;
  prefix: string;
  prefixColor: string;
  textColor: string;
  ariaLabel?: string;
  marginTop?: number;
  alignSelf?: 'auto' | 'flex-start' | 'center' | 'flex-end';
}

interface PrefixedMarkdownMessageProps {
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  prefix: string;
  prefixColor: string;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  ariaLabel?: string;
  textColor?: string;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  sourceCopyText?: string;
}

interface ContinuationMarkdownMessageProps {
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  basePrefix: string;
  textColor?: string;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  sourceCopyText?: string;
}

function getPrefixWidth(prefix: string): number {
  // Reserve one extra column so text never touches the prefix glyph.
  // 本文が行頭記号（グリフ）にくっつかないよう、1 列余分に確保する。
  return stringWidth(prefix) + 1;
}

// 【補足】行頭記号 + プレーンテキスト（Markdown 解釈なし）の 1 メッセージ。ユーザー入力系で使う。
// aria-label はスクリーンリーダーで記号の代わりに読み上げられる接頭辞（例: "User: "）。
const PrefixedTextMessage: React.FC<PrefixedTextMessageProps> = ({
  text,
  prefix,
  prefixColor,
  textColor,
  ariaLabel,
  marginTop = 0,
  alignSelf,
}) => {
  const prefixWidth = getPrefixWidth(prefix);

  return (
    <Box
      flexDirection="row"
      paddingY={0}
      marginTop={marginTop}
      alignSelf={alignSelf}
    >
      <Box width={prefixWidth} flexShrink={0}>
        <Text color={prefixColor} aria-label={ariaLabel}>
          {prefix}
        </Text>
      </Box>
      <Box flexGrow={1}>
        <Text wrap="wrap" color={textColor}>
          {text}
        </Text>
      </Box>
    </Box>
  );
};

// 【補足】行頭記号 + Markdown 本文 + インライン画像のメッセージ。アシスタント応答の先頭部分で使う。
// sourceCopyIndexOffsets / sourceCopyText は、コードブロックなどのコピー用ヒントで元テキストの位置を
// 対応付けるための情報（MarkdownDisplay にそのまま渡す）。
const PrefixedMarkdownMessage: React.FC<PrefixedMarkdownMessageProps> = ({
  text,
  images,
  omittedImageCount,
  prefix,
  prefixColor,
  isPending,
  availableTerminalHeight,
  contentWidth,
  ariaLabel,
  textColor,
  sourceCopyIndexOffsets,
  sourceCopyText,
}) => {
  const prefixWidth = getPrefixWidth(prefix);
  // 【補足】画像がある場合、利用可能な高さを「画像の枚数 + 本文（あれば 1）」で等分し、
  // 1 画像あたりの高さ予算とする（最低 1 行）。画像が無ければ高さ予算をそのまま使う。
  const imageHeightBudget =
    availableTerminalHeight !== undefined && images?.length
      ? Math.max(
          1,
          Math.floor(
            availableTerminalHeight /
              (images.length + (text.length > 0 ? 1 : 0)),
          ),
        )
      : availableTerminalHeight;

  return (
    <Box flexDirection="row">
      <Box width={prefixWidth} flexShrink={0}>
        <Text color={prefixColor} aria-label={ariaLabel}>
          {prefix}
        </Text>
      </Box>
      <Box flexGrow={1} flexDirection="column">
        {text.length > 0 && (
          <MarkdownDisplay
            text={text}
            isPending={isPending}
            availableTerminalHeight={availableTerminalHeight}
            contentWidth={contentWidth - prefixWidth}
            textColor={textColor}
            sourceCopyIndexOffsets={sourceCopyIndexOffsets}
            sourceCopyText={sourceCopyText}
          />
        )}
        {images?.map((image, index) => (
          <TerminalImage
            key={index}
            image={image}
            contentWidth={contentWidth - prefixWidth}
            availableTerminalHeight={imageHeightBudget}
          />
        ))}
        {omittedImageCount !== undefined && omittedImageCount > 0 && (
          <Text dimColor>{formatInlineImageOverflow(omittedImageCount)}</Text>
        )}
      </Box>
    </Box>
  );
};

// 【補足】応答の「続き」部分。行頭記号は描画せず、basePrefix と同じ幅だけ左を空けて本文の位置を揃える。
// 長いストリーミング応答は、packages/cli/src/ui/hooks/use-llm-stream.ts で findLastSafeSplitPoint を使って
// 安全な位置で分割され、2 つ目以降のチャンク（type === 'gemini_content'）がこの形で描画される。
const ContinuationMarkdownMessage: React.FC<
  ContinuationMarkdownMessageProps
> = ({
  text,
  images,
  omittedImageCount,
  isPending,
  availableTerminalHeight,
  contentWidth,
  basePrefix,
  textColor,
  sourceCopyIndexOffsets,
  sourceCopyText,
}) => {
  const prefixWidth = getPrefixWidth(basePrefix);
  const imageHeightBudget =
    availableTerminalHeight !== undefined && images?.length
      ? Math.max(
          1,
          Math.floor(
            availableTerminalHeight /
              (images.length + (text.length > 0 ? 1 : 0)),
          ),
        )
      : availableTerminalHeight;

  return (
    <Box flexDirection="column" paddingLeft={prefixWidth}>
      {text.length > 0 && (
        <MarkdownDisplay
          text={text}
          isPending={isPending}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={contentWidth - prefixWidth}
          textColor={textColor}
          sourceCopyIndexOffsets={sourceCopyIndexOffsets}
          sourceCopyText={sourceCopyText}
        />
      )}
      {images?.map((image, index) => (
        <TerminalImage
          key={index}
          image={image}
          contentWidth={contentWidth - prefixWidth}
          availableTerminalHeight={imageHeightBudget}
        />
      ))}
      {omittedImageCount !== undefined && omittedImageCount > 0 && (
        <Text dimColor>{formatInlineImageOverflow(omittedImageCount)}</Text>
      )}
    </Box>
  );
};

export const UserMessage: React.FC<UserMessageProps> = ({ text }) => (
  // The TUI paints no background of its own; user messages render directly on
  // the terminal background so they blend in across terminals and themes.
  // TUI 自体は背景色を塗らない。ユーザーメッセージはターミナルの背景にそのまま描画するので、
  // どのターミナルやテーマでも違和感なく馴染む。
  <PrefixedTextMessage
    text={text}
    prefix=">"
    prefixColor={theme.text.accent}
    textColor={theme.text.accent}
    ariaLabel={SCREEN_READER_USER_PREFIX}
    alignSelf="flex-start"
    marginTop={1}
  />
);

export const UserShellMessage: React.FC<UserShellMessageProps> = ({ text }) => {
  // 【補足】シェルモードの入力は先頭に ! が付くので、表示では取り除いて $ の後ろにコマンドだけを出す。
  const commandToDisplay = text.startsWith('!') ? text.substring(1) : text;

  return (
    <PrefixedTextMessage
      text={commandToDisplay}
      prefix="$"
      prefixColor={theme.text.link}
      textColor={theme.text.primary}
    />
  );
};

export const AssistantMessage: React.FC<AssistantMessageProps> = ({
  text,
  images,
  omittedImageCount,
  isPending,
  availableTerminalHeight,
  contentWidth,
  sourceCopyIndexOffsets,
  sourceCopyText,
}) => (
  <PrefixedMarkdownMessage
    text={text}
    images={images}
    omittedImageCount={omittedImageCount}
    prefix={ICON.DIAMOND}
    prefixColor={theme.text.accent}
    ariaLabel={SCREEN_READER_MODEL_PREFIX}
    isPending={isPending}
    availableTerminalHeight={availableTerminalHeight}
    contentWidth={contentWidth}
    sourceCopyIndexOffsets={sourceCopyIndexOffsets}
    sourceCopyText={sourceCopyText}
  />
);

export const AssistantMessageContent: React.FC<
  AssistantMessageContentProps
> = ({
  text,
  images,
  omittedImageCount,
  isPending,
  availableTerminalHeight,
  contentWidth,
  sourceCopyIndexOffsets,
  sourceCopyText,
}) => (
  <ContinuationMarkdownMessage
    text={text}
    images={images}
    omittedImageCount={omittedImageCount}
    isPending={isPending}
    availableTerminalHeight={availableTerminalHeight}
    contentWidth={contentWidth}
    basePrefix={ICON.DIAMOND}
    sourceCopyIndexOffsets={sourceCopyIndexOffsets}
    sourceCopyText={sourceCopyText}
  />
);

// 【補足】思考時間がこれ（1 秒）未満なら「Thought briefly」と表示する閾値。`1_000` は数値区切り文字（Java と同様）。
const BRIEF_THOUGHT_THRESHOLD_MS = 1_000;

// 【補足】思考の本文。展開時（expanded）のみ描画し、2 列字下げ + セカンダリ色の Markdown で表示する。
// ErrorBoundary で囲み、Markdown 描画で例外が起きても画面全体を落とさず、エラーメッセージを薄く表示して
// デバッグログにスタックを記録する（React の ErrorBoundary は Java の try/catch を描画ツリー単位で行うイメージ）。
const ThinkBody: React.FC<{
  text: string;
  isPending: boolean;
  expanded: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
}> = ({ text, isPending, expanded, availableTerminalHeight, contentWidth }) => {
  if (!expanded) return null;

  return (
    <Box paddingLeft={2} flexDirection="column">
      <ErrorBoundary
        fallback={(err) => (
          <Text color={theme.text.secondary} dimColor>
            {sanitizeTerminalText(err.message)}
          </Text>
        )}
        onError={(error, info) => {
          debugLogger.error(
            `[THINK_RENDER_ERROR] ${error.message}\n${info.componentStack ?? ''}\n${error.stack ?? ''}`,
          );
        }}
      >
        <MarkdownDisplay
          text={text}
          isPending={isPending}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={contentWidth - 2}
          textColor={theme.text.secondary}
          showSourceCopyHints={false}
        />
      </ErrorBoundary>
    </Box>
  );
};

export const ThinkMessage: React.FC<ThinkMessageProps> = ({
  text,
  isPending,
  expanded = false,
  availableTerminalHeight,
  contentWidth,
  durationMs,
  clickable = false,
}) => {
  // 【補足】ラベルの決定:
  //   - 思考時間が分かる場合: 1 秒未満なら「Thought briefly」、それ以上なら「Thought for 3s」など
  //   - 折りたたみ状態（完了済みかつ未展開）: アイコン + ラベル + 展開方法のヒントの 1 行だけを返す
  //   - 思考中: 「Thinking…」+ 経過時間。展開済みの完了状態なら折りたたみ方法のヒントを添える
  const durationSuffix =
    durationMs != null ? ` ${formatDuration(durationMs)}` : '';
  const completedLabel =
    durationMs == null
      ? null
      : durationMs < BRIEF_THOUGHT_THRESHOLD_MS
        ? t('Thought briefly')
        : `${t('Thought for')} ${formatDuration(durationMs)}`;

  if (!isPending && !expanded) {
    const label = completedLabel ?? t('Thinking');
    const hint = clickable
      ? t('(click or {{keyHint}} to expand)', { keyHint: toggleKeyHint })
      : t('({{keyHint}} to expand)', { keyHint: toggleKeyHint });
    return (
      <Text dimColor italic>
        {THINKING_ICON}
        {label} {hint}
      </Text>
    );
  }

  const label = isPending
    ? `${t('Thinking')}…${durationSuffix}`
    : (completedLabel ?? `${t('Thinking')}…`);
  const collapseHint =
    !isPending && expanded
      ? ` ${t('({{keyHint}} to collapse)', { keyHint: toggleKeyHint })}`
      : '';

  return (
    <Box flexDirection="column">
      <Text dimColor italic>
        {isPending ? THINKING_ICON_PENDING : THINKING_ICON}
        {label}
        {collapseHint}
      </Text>
      <ThinkBody
        text={text}
        isPending={isPending}
        expanded={expanded}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={contentWidth}
      />
    </Box>
  );
};

// 【補足】思考の「続き」部分。ヘッダー行（アイコンとラベル）を出さず、本文だけを描画する。
export const ThinkMessageContent: React.FC<ThinkMessageContentProps> = ({
  text,
  isPending,
  expanded = false,
  availableTerminalHeight,
  contentWidth,
}) => (
  <ThinkBody
    text={text}
    isPending={isPending}
    expanded={expanded}
    availableTerminalHeight={availableTerminalHeight}
    contentWidth={contentWidth}
  />
);
