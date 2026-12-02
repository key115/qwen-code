/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /btw（by the way。メインの会話を中断せずに「ついでの質問」をする機能）の
// 質問と回答を、黄色の角丸枠のパネルで表示するコンポーネント。
// - 回答待ち（isPending）中: ストリーミング中の回答の末尾だけを表示し、「Answering...」とキャンセル方法を出す。
// - 回答後: maxAnswerRows が指定されていればスクロール可能なビュー（ScrollableList）で、無ければ全文を表示。
// - 過去の回答の閲覧（←/→）、コピー、履歴クリアなどの操作ヒントをフッターに出す。
// 主な呼び出し元: packages/cli/src/ui/layouts/DefaultAppLayout.tsx（入力欄の上のサイドパネル、maxAnswerRows 付き）、
// packages/cli/src/ui/layouts/ScreenReaderAppLayout.tsx、packages/cli/src/ui/components/HistoryItemDisplay.tsx。
// コマンド本体は packages/cli/src/ui/commands/btwCommand.ts、回答の生成は core の agents/btw-session.ts。
import React, { useCallback, useMemo } from 'react';
import { Box, Text } from 'ink';
import type { BtwProps } from '../../types.js';
import { Colors } from '../../colors.js';
import { t } from '../../../i18n/index.js';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { ScrollableList } from '../shared/ScrollableList.js';

export interface BtwDisplayProps {
  btw: BtwProps;
  /** Width of the parent container. Used to compute Markdown content width.
   *  Falls back to terminal width when not provided.
   *  （親コンテナの幅。Markdown の本文幅の計算に使う。未指定ならターミナル幅を使う） */
  containerWidth?: number;
  /** Rows the answer area may occupy before it starts scrolling. Omit to
   *  render the whole answer (screen-reader and transcript replay paths).
   *  （回答領域がスクロールを始めるまでに占有できる行数。省略すると回答全体を描画する
   *  （スクリーンリーダー表示やトランスクリプト再生の経路）） */
  maxAnswerRows?: number;
}

// border(1)*2 + paddingX(1)*2 = 4
// 枠線(1)×左右2 + 横パディング(1)×左右2 = 4 列（本文幅から差し引く装飾分）。
const BTW_SELF_CHROME = 4;
// The scroll viewport reserves one column for its scrollbar so a long answer
// never reflows (and never clips at the right edge) when the bar appears.
// スクロールビューはスクロールバー用に 1 列を予約しておく。こうすることで、バーが現れたときに
// 長い回答が再折り返し（リフロー）されたり、右端で切れたりすることがない。
const BTW_SCROLLBAR_COLUMN = 1;

// 【補足】ScrollableList は配列データを前提とした汎用リストなので、回答全体を 1 要素の配列として渡すための型。
interface BtwAnswerItem {
  text: string;
}

/**
 * Ensure code fences (``` or ~~~) start on their own line so that
 * MarkdownDisplay's line-based parser can detect them.  Models sometimes
 * emit the opening fence right after prose text without a preceding newline.
 *
 * 日本語
 * コードフェンス（``` または ~~~）が必ず行頭から始まるようにし、MarkdownDisplay の行単位パーサーが
 * 検出できるようにする。モデルは、文章の直後に改行なしで開始フェンスを出力することがあるため。
 * 【補足】正規表現 /([^\n])(```|~~~)/g は「改行以外の文字の直後に続くフェンス」を探し、間に改行を挿入する。
 */
function normalizeCodeFences(text: string): string {
  return text.replace(/([^\n])(```|~~~)/g, '$1\n$2');
}

/** Keeps a streaming answer inside the viewport by showing its last lines. （ストリーミング中の回答の最後の rows 行だけを返し、表示領域内に収める） */
function streamingTail(text: string, rows: number): string {
  const lines = text.split('\n');
  return lines.length > rows ? lines.slice(-rows).join('\n') : text;
}

// 【補足】状態に応じたフッターの操作ヒントを「 · 」区切りで組み立てる。
// 閲覧履歴があれば ←/→、閲覧中（エラー以外）ならコピー、閲覧中で履歴があれば履歴クリア、
// 最後に自分のリクエストが処理中かどうかでキャンセル/閉じる方法を案内する。
function footerHint(btw: BtwProps): string {
  const hints: string[] = [];
  if (btw.historyCount) hints.push(t('←/→ browse earlier answers'));
  if (btw.browsing && !btw.isError) hints.push(t('c copy'));
  if (btw.browsing && btw.historyCount) hints.push(t('x clear history'));
  hints.push(
    btw.ownRequestPending
      ? t('Press Escape, Ctrl+C, or Ctrl+D to cancel')
      : t('Press Space, Enter, or Escape to dismiss'),
  );
  return hints.join(' · ');
}

const BtwMessageInternal: React.FC<BtwDisplayProps> = ({
  btw,
  containerWidth,
  maxAnswerRows,
}) => {
  const { columns: terminalWidth } = useTerminalSize();
  const baseWidth = containerWidth ?? terminalWidth;
  // A pending answer has no content to scroll yet, so the viewport (and its
  // reserved scrollbar column) only exists once the answer arrives.
  // 回答待ちの間はまだスクロールすべき内容が無いので、スクロールビュー（と予約されたスクロールバー列）は
  // 回答が届いてから初めて存在する。
  const scrollable = maxAnswerRows !== undefined && !btw.isPending;
  const contentWidth = Math.max(
    2,
    baseWidth - BTW_SELF_CHROME - (scrollable ? BTW_SCROLLBAR_COLUMN : 0),
  );

  // 【補足】useMemo / useCallback は依存配列の値が変わらない限り同じ値・同じ関数インスタンスを返す React フック。
  // ScrollableList に渡す props の参照が毎回変わると不要な再計算・再描画が起きるため、メモ化している。
  const answerItems = useMemo<BtwAnswerItem[]>(
    () => [{ text: normalizeCodeFences(btw.answer) }],
    [btw.answer],
  );
  const answerKeyExtractor = useCallback(() => 'btw-answer', []);
  const answerEstimatedHeight = useCallback(
    (_index: number) => {
      if (maxAnswerRows === undefined) {
        return 1;
      }
      // Wrap adds lines we cannot predict, so the source line count is a
      // lower bound; it only drives the first frame before measurement.
      // 折り返しで増える行数は予測できないので、元テキストの行数は下限値にすぎない。
      // この値は実測前の最初のフレームにだけ使われる。
      const sourceLines = answerItems[0]?.text.split('\n').length ?? 1;
      return Math.max(1, Math.min(maxAnswerRows, sourceLines));
    },
    [answerItems, maxAnswerRows],
  );
  const renderAnswer = useCallback(
    ({ item }: { item: BtwAnswerItem }) =>
      btw.isError ? (
        <Text color={Colors.AccentRed} wrap="wrap">
          {item.text}
        </Text>
      ) : (
        <MarkdownDisplay
          text={item.text}
          isPending={false}
          contentWidth={contentWidth}
        />
      ),
    [btw.isError, contentWidth],
  );

  // 【補足】描画構成: 1) ヘッダー（/btw + 質問文 + 閲覧位置 (n/m)）
  // 2) 回答待ちなら: ストリーミング中の回答の末尾 + 「Answering...」（リトライ中はその状態）+ キャンセル案内
  // 3) 回答後なら: スクロールビュー / エラー表示（赤） / Markdown 全文 のいずれか + 通知（コピー結果など）+ フッターヒント
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={Colors.AccentYellow}
      paddingX={1}
      width="100%"
    >
      <Box flexDirection="row">
        <Text color={Colors.AccentYellow} bold>
          {'/btw '}
        </Text>
        <Text wrap="wrap" color={Colors.AccentYellow}>
          {btw.question}
        </Text>
        {btw.browsePosition !== undefined && btw.historyCount ? (
          <Text dimColor>{` (${btw.browsePosition}/${btw.historyCount})`}</Text>
        ) : null}
      </Box>
      {btw.isPending ? (
        <Box flexDirection="column" marginTop={1}>
          {btw.answer ? (
            <MarkdownDisplay
              text={normalizeCodeFences(
                maxAnswerRows === undefined
                  ? btw.answer
                  : streamingTail(btw.answer, maxAnswerRows),
              )}
              isPending={true}
              contentWidth={contentWidth}
            />
          ) : null}
          <Box>
            <Text color={Colors.AccentYellow}>{'+ '}</Text>
            <Text color={Colors.AccentYellow}>
              {btw.retryStatus ?? t('Answering...')}
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text dimColor>
              {t('Press Escape, Ctrl+C, or Ctrl+D to cancel')}
            </Text>
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {scrollable ? (
            <ScrollableList<BtwAnswerItem>
              hasFocus
              data={answerItems}
              renderItem={renderAnswer}
              estimatedItemHeight={answerEstimatedHeight}
              keyExtractor={answerKeyExtractor}
              containerHeight={maxAnswerRows}
              // Anchor the panel to the top of the answer. The transcript list
              // follows its tail; a side answer must open on its first line.
              // パネルを回答の先頭に固定する。会話のトランスクリプト一覧は末尾に追従するが、
              // 脇に出す回答は 1 行目から開かなければならない。
              stickToBottom={false}
              // With no fade-out the bar advertises that the answer continues
              // below — this panel has no other scroll affordance.
              // 自動で消えない（フェードアウトしない）スクロールバーで、回答が下に続いていることを示す。
              // このパネルには他にスクロールできることを示す手がかりが無いため。
              scrollbarAutoHide={false}
            />
          ) : btw.isError ? (
            <Text color={Colors.AccentRed} wrap="wrap">
              {btw.answer}
            </Text>
          ) : (
            <MarkdownDisplay
              text={normalizeCodeFences(btw.answer)}
              isPending={false}
              contentWidth={contentWidth}
            />
          )}
          <Box marginTop={1} flexDirection="column">
            {btw.notice ? (
              <Text
                color={
                  btw.notice.isError ? Colors.AccentRed : Colors.AccentGreen
                }
              >
                {btw.notice.text}
              </Text>
            ) : null}
            <Text dimColor>{footerHint(btw)}</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
};

// 【補足】React.memo で props が浅い比較で同じなら再描画をスキップする。
export const BtwMessage = React.memo(BtwMessageInternal);
