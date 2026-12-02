/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { useState } from 'react';
import { theme } from '../semantic-colors.js';
import { TextInput } from './shared/TextInput.js';
import { t } from '../../i18n/index.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';
import { renderSoftwareCursor } from '../utils/software-cursor.js';

// 【補足】このファイルの役割: 拡張機能（extension）などが必要とする設定値（API キーや
// 環境変数など）を、1 項目ずつユーザーに入力してもらうプロンプト。
// sensitive（機密）な値なら入力をアスタリスクで隠す PasswordInput、そうでなければ
// 共通の TextInput を使う。
// 主な呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（uiState.settingInputRequests の
// 先頭要求を表示）と packages/cli/src/ui/components/extensions/ExtensionsManagerDialog.tsx。

// 【補足】sensitive: true ならパスワード入力のように値を伏せ字にする。
// onSubmit / onCancel: 確定・キャンセル時に呼び出し元へ結果を返すコールバック。
type SettingInputPromptProps = {
  settingName: string;
  settingDescription: string;
  sensitive: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
  terminalWidth: number;
};

// 【補足】文字コード 32（空白）〜126（~）の印字可能な ASCII 文字かを判定する。
// 制御文字やエスケープシーケンスが機密値に混入しないようにするためのフィルター。
const isPrintableAscii = (character: string) => {
  const charCode = character.charCodeAt(0);
  return charCode >= 32 && charCode <= 126;
};

/**
 * A simple password input component that masks the input with asterisks.
 *
 * 日本語
 * 入力をアスタリスク（*）で伏せ字にする簡易パスワード入力コンポーネント。
 * 【補足】TextInput を使わず useKeypress で 1 キーずつ自前処理している。表示は伏せ字だが、
 * value 自体は平文のまま親（SettingInputPrompt）の state に保持される。
 */
const PasswordInput = ({
  value,
  onChange,
  onSubmit,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder: string;
}) => {
  useKeypress(
    (key: Key) => {
      // 【補足】ペースト（bracketed paste）時は sequence に貼り付け文字列全体が入るので、
      // 印字可能文字だけを残して末尾に追加する。
      if (key.paste) {
        const pastedValue = key.sequence
          .split('')
          .filter(isPrintableAscii)
          .join('');
        if (pastedValue) {
          onChange(value + pastedValue);
        }
        return;
      }

      // Handle submit
      // 確定（Enter）の処理
      if (key.name === 'return') {
        onSubmit();
        return;
      }

      // Handle backspace
      // バックスペースの処理（カーソル移動は無いので常に末尾 1 文字を削除）
      if (key.name === 'backspace' || key.name === 'delete') {
        onChange(value.slice(0, -1));
        return;
      }

      // Handle clear (Ctrl+U)
      // 全消去（Ctrl+U）の処理
      if (key.ctrl && key.name === 'u') {
        onChange('');
        return;
      }

      // Handle printable characters
      // 印字可能文字の処理（Ctrl/Meta 修飾なしの 1 文字入力のみ受け付ける）
      if (key.sequence && !key.ctrl && !key.meta && key.sequence.length === 1) {
        if (isPrintableAscii(key.sequence)) {
          onChange(value + key.sequence);
        }
      }
    },
    { isActive: true },
  );

  const maskedValue = '*'.repeat(value.length);
  const displayValue = maskedValue || '';
  const cursorChar = renderSoftwareCursor(' ');

  return (
    <Box>
      <Text color={theme.text.accent}>{'> '}</Text>
      {value.length === 0 ? (
        <Text>
          {cursorChar}
          <Text dimColor>{placeholder.slice(1)}</Text>
        </Text>
      ) : (
        <Text>
          {displayValue}
          {cursorChar}
        </Text>
      )}
    </Box>
  );
};

export const SettingInputPrompt = (props: SettingInputPromptProps) => {
  const {
    settingName,
    settingDescription,
    sensitive,
    onSubmit,
    onCancel,
    terminalWidth,
  } = props;

  const [value, setValue] = useState('');

  // 【補足】Esc でキャンセル。PasswordInput / TextInput 側のキーハンドラーとは別に登録しており、
  // どちらの入力モードでも Esc が効くようにしている。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onCancel();
      }
    },
    { isActive: true },
  );

  // 【補足】空白だけの値は送信しない（Enter を押しても何も起きない）。送信値自体は trim しない。
  const handleSubmit = () => {
    if (value.trim()) {
      onSubmit(value);
    }
  };

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingY={1}
      paddingX={2}
    >
      <Text bold color={theme.text.accent}>
        {settingName}
      </Text>
      <Box marginTop={1}>
        <Text>{settingDescription}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {sensitive ? (
          <PasswordInput
            value={value}
            onChange={setValue}
            onSubmit={handleSubmit}
            placeholder={t('Enter sensitive value...')}
          />
        ) : (
          <TextInput
            value={value}
            onChange={setValue}
            onSubmit={handleSubmit}
            placeholder={t('Enter value...')}
            inputWidth={Math.min(terminalWidth - 10, 60)}
            isActive={true}
          />
        )}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>{t('Press Enter to submit, Escape to cancel')}</Text>
      </Box>
    </Box>
  );
};
