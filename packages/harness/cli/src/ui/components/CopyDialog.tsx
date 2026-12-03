/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /copy コマンドで表示される「何をコピーするか」選択ダイアログ。
// 選択肢（items）は commands/copyCommand.ts が組み立てる（応答全文 'full'、今後は常に全文 'always'、
// 個別のコードブロックは配列の添字 number）。Enter でクリップボードへコピー、W キーでファイルへ書き出し、
// Esc でキャンセル。実際のコピー/書き出し処理はコールバックとして呼び出し側から渡される。
import type React from 'react';
import { useCallback, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from './shared/RadioButtonSelect.js';
import { useRegisterFallbackHandler } from '../contexts/ActionHandlerRegistry.js';
import type { ShortcutHint } from '../hooks/useContainerKeyboard.js';
import { theme } from '../semantic-colors.js';

// 【補足】リテラル型のユニオン（union type）。Java の enum に近いが、number も混在できる点が異なる。
export type CopyDialogSelection = 'full' | 'always' | number;

export interface CopyDialogProps {
  items: Array<RadioSelectItem<CopyDialogSelection>>;
  onCopySelection: (selection: CopyDialogSelection) => Promise<void> | void;
  onWriteSelection: (selection: CopyDialogSelection) => Promise<void> | void;
  onCancel: () => void;
}

export function CopyDialog({
  items,
  onCopySelection,
  onWriteSelection,
  onCancel,
}: CopyDialogProps): React.JSX.Element {
  const [selectedValue, setSelectedValue] = useState<CopyDialogSelection>(
    items[0]?.value ?? 'full',
  );

  // 【補足】W キー（修飾キーなし）で「ファイルへ書き出し」を実行するキーハンドラー。
  // RadioButtonSelect は上下/Enter しか扱わないため、ダイアログ用キーボードコンテキストの
  // フォールバック（どのアクションにも一致しなかったキーの受け皿）として登録する
  // （contexts/ActionHandlerRegistry.tsx）。true を返すとキーを消費済みとして扱う。
  // useCallback は依存配列が変わらない限り同じ関数インスタンスを返し、不要な再登録を防ぐ。
  // 現在ハイライト中の項目（selectedValue）を書き出し対象にする。
  const writeFallback = useCallback(
    (key: import('../contexts/KeypressContext.js').Key) => {
      if (
        (key.name === 'w' || key.sequence === 'w') &&
        !key.ctrl &&
        !key.alt &&
        !key.cmd &&
        !key.shift
      ) {
        void onWriteSelection(selectedValue);
        return true;
      }
      return false;
    },
    [onWriteSelection, selectedValue],
  );

  useRegisterFallbackHandler('Dialog', writeFallback, true);

  // 【補足】ダイアログ下部のショートカット一覧に「W write to file」を追加する。order は並び順。
  const extraHints = useMemo<ShortcutHint[]>(
    () => [{ label: 'W write to file', order: 40 }],
    [],
  );

  // 【補足】選択肢が 8 件を超えると、表示を 8 件に絞ってスクロール矢印を出す。
  // onHighlight でカーソル位置を selectedValue に反映し、W キー時の対象にする。
  return (
    <BaseTabDialog
      title="Copy"
      footer="Enter copy · W write to file · Esc cancel"
      onClose={onCancel}
      borderColor={theme.border.default}
      extraHints={extraHints}
    >
      <Box flexDirection="column">
        <Box marginBottom={1}>
          <Text color={theme.text.secondary}>Select content to copy.</Text>
        </Box>
        <RadioButtonSelect<CopyDialogSelection>
          items={items}
          onHighlight={setSelectedValue}
          onSelect={(value) => {
            void onCopySelection(value);
          }}
          maxItemsToShow={Math.min(items.length, 8)}
          showScrollArrows={items.length > 8}
        />
      </Box>
    </BaseTabDialog>
  );
}
