/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { BUILT_IN_OUTPUT_STYLES } from '@qwen-code/qwen-code-core/core/output-styles.js';
import type { OutputStyleDefinition } from '@qwen-code/qwen-code-core/core/output-styles.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: /output-style コマンドで開く「出力スタイル（output style）」選択ダイアログ。
// 出力スタイルはシステムプロンプトに追加される応答の書き方の指定で、組み込み（built-in）と
// ユーザー/プロジェクトのカスタムファイルがある。
// 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（uiState.isOutputStyleDialogOpen のとき表示）。
// 選択結果は onSelect 経由で packages/cli/src/ui/hooks/use-output-style-command.ts の
// handleOutputStyleSelect() に渡り、そこで適用・設定への保存が行われる。

interface OutputStyleDialogProps {
  /**
   * Callback when a style is chosen. Receives the style name, `'default'` for
   * no style, or `undefined` when the dialog was cancelled.
   *
   * 日本語
   * スタイルが選ばれたときのコールバック。スタイル名、スタイルなしの場合は `'default'`、
   * ダイアログがキャンセルされた場合は `undefined` を受け取る。
   */
  onSelect: (styleName: string | undefined) => void;

  /** Name of the currently active style, used to pre-select the list. （現在有効なスタイル名。一覧の初期選択位置に使う） */
  currentStyleName?: string;

  /** Selectable styles, built-ins first. Defaults to the built-ins alone. （選択可能なスタイル。組み込みが先頭。省略時は組み込みのみ） */
  styles?: readonly OutputStyleDefinition[];
}

// 【補足】一覧に表示する説明文を作る。カスタムスタイルには出所（source）を括弧書きで付ける。
function describe(style: OutputStyleDefinition): string {
  // Built-in descriptions are translatable; a custom file's is the author's.
  // 組み込みスタイルの説明文は翻訳対象。カスタムファイルの説明文は作者が書いたものをそのまま使う。
  if (style.source === 'built-in') {
    return t(style.description);
  }
  return `${style.description} (${style.source})`;
}

export function OutputStyleDialog({
  onSelect,
  currentStyleName,
  styles = BUILT_IN_OUTPUT_STYLES,
}: OutputStyleDialogProps): React.JSX.Element {
  // 【補足】先頭に「default（スタイルなし）」を置き、その後に各スタイルを並べる。
  // `...styles.map(...)` はスプレッド構文で、配列の要素を展開して連結する。
  const items = [
    {
      label: `default — ${t('The standard prompt, with no extra style')}`,
      value: 'default',
      key: 'default',
    },
    ...styles.map((style) => ({
      label: `${style.name} — ${describe(style)}`,
      value: style.name,
      key: style.name,
    })),
  ];

  // Unlike /effort, "no style configured" genuinely is the first entry
  // (default), so pre-selecting index 0 in that case tells the truth.
  // The name is matched case-insensitively, like every other style lookup:
  // the level that wins can change its casing between startup and open (a
  // project `name: reviewer` over a user-level `Reviewer`), and an exact
  // compare would then mark `default` as active and let one Enter persist it.
  //
  // 日本語
  // /effort とは異なり、「スタイル未設定」は本当に先頭の項目（default）なので、その場合に
  // インデックス 0 を初期選択するのは正しい表示になる。
  // 名前は他のすべてのスタイル検索と同じく大文字小文字を区別せずに照合する。勝つ設定レベルは
  // 起動時からダイアログを開くまでの間に大文字小文字が変わり得る（例: ユーザーレベルの `Reviewer`
  // をプロジェクトの `name: reviewer` が上書き）。完全一致で比較すると `default` が有効と表示され、
  // Enter 1 回でそれが保存されてしまう。
  // 【補足】findIndex は見つからないと -1 を返すため、Math.max(0, …) で 0（default）に丸めている。
  const activeName = currentStyleName?.toLowerCase();
  const initialIndex = Math.max(
    0,
    items.findIndex((item) => item.value.toLowerCase() === activeName),
  );

  // 【補足】Esc で onSelect(undefined) を呼び、キャンセル扱いにする（現在のスタイルは変更されない）。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onSelect(undefined);
      }
    },
    { isActive: true },
  );

  // 【補足】styles が空の間は「読み込み中」を表示する。呼び出し側はカスタムスタイルをディスクから
  // 非同期に読み込む間、空配列を渡している（use-output-style-command.ts の setOutputStyleChoices([])）。
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>
        {'> '}
        {t('Output Style')}{' '}
        <Text color={theme.text.secondary}>
          {t('(applies now and persists to settings)')}
        </Text>
      </Text>
      <Box height={1} />
      {styles.length === 0 ? (
        <Text color={theme.text.secondary}>{t('Loading output styles…')}</Text>
      ) : (
        <RadioButtonSelect
          items={items}
          initialIndex={initialIndex}
          onSelect={onSelect}
          isFocused
          showNumbers
        />
      )}
      <Box marginTop={1}>
        <Text color={theme.text.secondary} wrap="truncate">
          {t('(Use Enter to select, Esc to cancel)')}
        </Text>
      </Box>
    </Box>
  );
}
