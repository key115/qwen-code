/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 履歴に表示される「ステータス系」メッセージ（情報・成功・警告・エラー・
// リトライのカウントダウン・ビジョン通知・離席中の要約 recap）の描画コンポーネント群。
// 共通部分は StatusMessage（行頭の記号＝prefix と、折り返し可能な本文）にまとめ、各バリアントは
// 記号と色だけを変えている。本文は RenderInline でインライン Markdown（太字・コードなど）を解釈する。
// 呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx（info / success / warning / error /
// リトライ / ビジョン通知 / recap などの履歴アイテム）。
import type React from 'react';
import { Box, Text } from 'ink';
import Link from 'ink-link';
import stringWidth from 'string-width';
import { theme } from '../../semantic-colors.js';
import type { HistoryItemInfo } from '../../types.js';
import { ICON } from '../../constants.js';
import { RenderInline } from '../../utils/InlineMarkdownRenderer.js';
import { t } from '../../../i18n/index.js';

interface StatusMessageProps {
  text: string;
  prefix: string;
  prefixColor: string;
  textColor: string;
  children?: React.ReactNode;
  footer?: React.ReactNode;
}

interface StatusTextProps {
  presentation?: HistoryItemInfo['presentation'];
  text: string;
  linkUrl?: string;
  linkText?: string;
}

/**
 * Shared renderer for status-like history messages (info/warning/error/retry).
 * Keeps prefix spacing and wrapping behavior consistent across variants.
 *
 * 日本語
 * ステータス系の履歴メッセージ（info/warning/error/retry）共通の描画部品。
 * 各バリアント間で prefix（行頭記号）の間隔と折り返しの挙動を揃える。
 */
export const StatusMessage: React.FC<StatusMessageProps> = ({
  text,
  prefix,
  prefixColor,
  textColor,
  children,
  footer,
}) => {
  // 【補足】本文が空（空白のみ）で footer も無ければ何も描画しない（空行が履歴に残るのを防ぐ）。
  if ((!text || text.trim() === '') && !footer) {
    return null;
  }

  // 【補足】記号の表示幅 + 1 列の空白を固定幅の「溝（gutter）」とし、本文の折り返し行も揃えて字下げされる。
  const prefixWidth = stringWidth(prefix) + 1;

  return (
    <Box flexDirection="row">
      <Box width={prefixWidth} flexShrink={0}>
        <Text color={prefixColor}>{prefix}</Text>
      </Box>
      <Box flexGrow={1} flexDirection="column">
        {text && text.trim() !== '' && (
          <Text wrap="wrap" color={textColor}>
            <RenderInline text={text} />
            {children}
          </Text>
        )}
        {footer}
      </Box>
    </Box>
  );
};

// 【補足】情報メッセージ。presentation === 'subscription-success'（Qwen サブスクリプションでのサインイン成功。
// packages/cli/src/ui/auth/useAuth.ts が発行）のときだけ
// 特別なレイアウト: 先頭 2 行は ✓ 付き（各行の先頭 2 文字を slice(2) で除去して ✓ に置き換え）、
// 3 行目以降は字下げした薄い色の補足行として描画する。それ以外は通常の StatusMessage で、
// linkUrl があれば ink-link によるクリック可能なリンク（対応ターミナルのみ）を footer に出す。
export const InfoMessage: React.FC<StatusTextProps> = ({
  text,
  linkUrl,
  linkText,
  presentation,
}) =>
  presentation === 'subscription-success' ? (
    <Box flexDirection="column">
      {text.split('\n').map((line, index) =>
        index < 2 ? (
          <Box key={index} flexDirection="row">
            <Box width={2} flexShrink={0}>
              <Text color={theme.status.success}>✓</Text>
            </Box>
            <Text color={theme.text.primary}>{line.slice(2)}</Text>
          </Box>
        ) : (
          <Box key={index} paddingLeft={2}>
            <Text color={theme.text.secondary}>{line.trimStart()}</Text>
          </Box>
        ),
      )}
    </Box>
  ) : (
    <StatusMessage
      text={text}
      prefix={ICON.CIRCLE_FILLED}
      prefixColor={theme.text.primary}
      textColor={theme.text.primary}
      footer={
        linkUrl && (
          <Link url={linkUrl}>
            <Text color={theme.text.link} underline>
              {linkText ?? linkUrl}
            </Text>
          </Link>
        )
      }
    />
  );

export const SuccessMessage: React.FC<StatusTextProps> = ({ text }) => (
  <StatusMessage
    text={text}
    prefix="✓"
    prefixColor={theme.status.success}
    textColor={theme.status.success}
  />
);

export const WarningMessage: React.FC<StatusTextProps> = ({ text }) => (
  <StatusMessage
    text={text}
    prefix={ICON.TRIANGLE}
    prefixColor={theme.status.warning}
    textColor={theme.status.warning}
  />
);

// 【補足】エラーメッセージ。`StatusTextProps & { hint?: string }` は交差型（intersection type）で、
// 既存の props 型に hint プロパティを足した型になる。
// 認証切れの定型文だけは t() で翻訳して表示する（他のエラー文はそのまま）。hint は括弧付きで薄く添える。
export const ErrorMessage: React.FC<StatusTextProps & { hint?: string }> = ({
  text,
  hint,
}) => (
  <StatusMessage
    text={
      text ===
      'Your login credentials are no longer valid. Run /auth to sign in again.'
        ? t(text)
        : text
    }
    prefix="✕"
    prefixColor={theme.status.error}
    textColor={theme.status.error}
  >
    {hint && <Text color={theme.text.secondary}> ({hint})</Text>}
  </StatusMessage>
);

export const RetryCountdownMessage: React.FC<StatusTextProps> = ({ text }) => (
  <StatusMessage
    text={text}
    prefix="↻"
    prefixColor={theme.text.secondary}
    textColor={theme.text.secondary}
  />
);

// Dim, tip-style notice for the vision bridge. The ◎ sits in the gutter as the
// sole prefix (the message text no longer carries its own glyph), and the body
// is rendered in secondary color so the disclosure reads as a hint rather than
// a primary INFO line.
// ビジョンブリッジ（vision bridge）用の、薄い色のヒント風通知。◎ は溝（gutter）に置く唯一の接頭記号であり
// （メッセージ本文自体はもう記号を含まない）、本文はセカンダリ色で描画するので、
// この開示文は主要な INFO 行ではなくヒントとして読める。
// 【推測】ビジョンブリッジは、画像入力を現在のモデルでなく画像対応モデル側で変換して扱う仕組み
// （packages/cli/src/ui/hooks/use-llm-stream.ts の shouldRunVisionBridge 周辺）。
export const VisionNoticeMessage: React.FC<StatusTextProps> = ({ text }) => (
  <StatusMessage
    text={text}
    prefix={ICON.BULLSEYE}
    prefixColor={theme.text.secondary}
    textColor={theme.text.secondary}
  />
);

// Mirrors Claude Code's away-summary rendering: a `※` prefix in a fixed
// 2-column gutter, then bold "recap: " label and italic content, all
// dim-colored. Rendered as a regular history item so it scrolls with
// the conversation instead of pinning above the input.
// Claude Code の away-summary（離席中の要約）表示を模している: 固定 2 列の溝に `※` を置き、
// 続けて太字の "recap: " ラベルと斜体の本文を、すべて薄い色で描画する。
// 入力欄の上に固定表示するのではなく、通常の履歴アイテムとして描画するので会話と一緒にスクロールする。
export const AwayRecapMessage: React.FC<StatusTextProps> = ({ text }) => (
  <Box flexDirection="row">
    <Box width={2} flexShrink={0}>
      <Text color={theme.text.secondary}>{ICON.REFERENCE}</Text>
    </Box>
    <Text wrap="wrap">
      <Text color={theme.text.secondary} bold>
        recap:{' '}
      </Text>
      <Text color={theme.text.secondary} italic>
        {text}
      </Text>
    </Text>
  </Box>
);
