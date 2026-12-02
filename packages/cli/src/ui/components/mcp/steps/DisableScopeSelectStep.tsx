/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログで「サーバーを無効化」を選んだ後に表示される
// スコープ選択画面。除外リスト（exclude list）への追加先を「ユーザー設定（全プロジェクト共通）」か
// 「ワークスペース設定（このプロジェクトのみ）」から選ばせる。
// 親の MCPManagementDialog.tsx が MCP_MANAGEMENT_STEPS.DISABLE_SCOPE_SELECT のときに描画し、
// onSelectScope で選ばれたスコープを受け取って設定ファイルを書き換える（handleSelectDisableScope）。
// 【推測】現在の MCPManagementDialog.tsx の handleDisable() はサーバーの出所からスコープを自動決定して
// 即座に無効化するため、DISABLE_SCOPE_SELECT へ遷移するコードは見当たらない。描画分岐だけが残っており、
// この画面は実質的に使われていない可能性が高い。

import { useState } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { t } from '../../../../i18n/index.js';
import type { DisableScopeSelectStepProps } from '../types.js';

export const DisableScopeSelectStep: React.FC<DisableScopeSelectStepProps> = ({
  server,
  onSelectScope,
  onBack,
}) => {
  // 【補足】現在ハイライトされているスコープ。Enter キー処理（下の useKeypress）で使う。
  // useState は React の状態フックで、[現在値, 更新関数] の組を返す（分割代入で受け取っている）。
  const [selectedScope, setSelectedScope] = useState<'user' | 'workspace'>(
    'user',
  );

  // 【補足】label を getter（get label()）にしているのは、参照されるたびに t() を呼び、
  // 現在の UI 言語での文言を返すため（言語切り替えに追従させる意図と思われる【推測】）。
  // `'user' as const` は値の型を string ではなくリテラル型 'user' に固定する。

  const scopes = [
    {
      key: 'user',
      get label() {
        return t('User Settings (global)');
      },
      value: 'user' as const,
    },
    {
      key: 'workspace',
      get label() {
        return t('Workspace Settings (project-specific)');
      },
      value: 'workspace' as const,
    },
  ];

  // 【補足】Esc で前の画面へ戻り、Enter でハイライト中のスコープを確定する。
  // 【推測】RadioButtonSelect 自身も Enter で onSelect を呼ぶため、Enter 1 回で onSelectScope が
  // 2 回呼ばれる可能性がある（呼び出し側の処理が冪等であれば実害は無い）。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onBack();
      } else if (key.name === 'return') {
        onSelectScope(selectedScope);
      }
    },
    { isActive: true },
  );

  // 【補足】サーバー未選択（null）の場合はエラー表示だけ行う。フックは条件分岐の前に呼ぶ必要が
  // あるため（React の「フックのルール」）、この早期 return は useKeypress の後に置かれている。

  if (!server) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No server selected')}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text color={theme.text.primary}>
          {t('Disable server:')} {server.name}
        </Text>
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t('Select where to add the server to the exclude list:')}
          </Text>
        </Box>
      </Box>

      <Box marginTop={1}>
        <RadioButtonSelect<'user' | 'workspace'>
          items={scopes}
          onHighlight={(value: 'user' | 'workspace') => setSelectedScope(value)}
          onSelect={(value: 'user' | 'workspace') => onSelectScope(value)}
        />
      </Box>

      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('Press Enter to confirm, Esc to cancel')}
        </Text>
      </Box>
    </Box>
  );
};
