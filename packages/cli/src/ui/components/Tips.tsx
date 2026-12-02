/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { t } from '../../i18n/index.js';
import {
  getTipHistory,
  selectTip,
  tipRegistry,
  type TipContext,
} from '../../services/tips/index.js';

// 【補足】このファイルの役割: 起動時のヘッダー下に「Tips: …」として使い方のヒントを 1 つ表示する。
// - 呼び出し元: packages/cli/src/ui/components/AppHeader.tsx（設定 ui.hideTips が無効、かつ
//   スクリーンリーダー非使用、かつ Qwen サブスクリプション認証以外のとき）。
// - ヒントの候補・選択ロジック・表示履歴は packages/cli/src/services/tips/ にある
//   （tipRegistry = 候補一覧、selectTip() = 選択、getTipHistory() = 表示履歴の永続化）。

/**
 * Select a startup tip. Extracted as a standalone function for clarity.
 * Called once via useMemo([], ...) — recordShown writes to disk.
 *
 * 日本語
 * 起動時のヒントを 1 つ選ぶ。わかりやすさのために独立した関数として切り出している。
 * useMemo([], ...) 経由で 1 回だけ呼ばれる（recordShown がディスクに書き込むため）。
 * 【補足】selectTip() は trigger が 'startup' で、関連性があり（isRelevant）、クールダウンが明けた候補のうち、
 * 優先度が高く、最後に表示されたのが最も古い（LRU）ものを選ぶ。起動時点ではまだプロンプトを送っていないので、
 * トークン数・プロンプト数などのコンテキスト値は 0 を渡している。
 */
function pickStartupTip(): string {
  const history = getTipHistory();
  const context: TipContext = {
    lastPromptTokenCount: 0,
    contextWindowSize: 0,
    sessionPromptCount: 0,
    sessionCount: history.sessionCount,
    platform: process.platform,
  };

  const tip = selectTip('startup', context, tipRegistry, history);
  if (tip) {
    history.recordShown(tip.id, 0);
    return tip.content;
  }

  // Fallback — should not happen with the current registry
  // フォールバック。現在の候補一覧（registry）では起こらないはず。
  return 'Type / to see all available commands.';
}

// 【補足】useMemo の依存配列が空（[]）なので、マウント時に 1 回だけヒントを選ぶ。再描画のたびに
// 選び直すと表示が変わり、さらに表示履歴がディスクへ何度も書き込まれてしまうのを防ぐ。
// 表示時に t() で現在の言語に翻訳する（ヒント本文自体が翻訳キーになっている）。
export const Tips: React.FC = () => {
  const selectedTip = useMemo(() => pickStartupTip(), []);

  return (
    <Box marginLeft={2} marginRight={2}>
      <Text color={theme.text.secondary}>
        {t('Tips:')} {t(selectedTip)}
      </Text>
    </Box>
  );
};
