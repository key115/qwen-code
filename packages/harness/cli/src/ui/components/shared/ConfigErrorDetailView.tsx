/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { BaseTabDialog } from './BaseTabDialog.js';
import type { ConfigLoadError } from '@qwen-code/core';

// 【補足】このファイルの役割: 読み込みに失敗した設定（エージェント / スキル / フックの定義ファイル）の
// エラー詳細を全画面ダイアログで表示する。
// - 一覧画面（AgentBrowser / SkillBrowser / HooksBrowser）で壊れた項目を選ぶと UI 状態の
//   selectedConfigError がセットされ、../DialogManager.tsx がこのコンポーネントを描画する。
// - 一覧側の「壊れた項目」行の生成は ./configErrorItems.ts が担当する。
// - React/Ink では関数がそのまま画面部品（コンポーネント）になり、戻り値の JSX が端末に描画される。
// ─── Types ───────────────────────────────────────────────────────────────────
// ─── 型 ───────────────────────────────────────────────────────────────────

export interface ConfigErrorDetailViewProps {
  error: ConfigLoadError;
  /** Human-readable label: "agent" | "skill" | "hook" */
  // agent、skill、hook のいずれかを示す、人向けのラベル。
  configLabel: string;
  onClose: () => void;
}

// ─── Main Component ────────────────────────────────────────────────────────
// ─── メインコンポーネント ────────────────────────────────────────────────────────

/**
 * A lightweight detail view that displays full error information for a
 * broken config item (agent, skill, or hook) that failed to load.
 */
// エージェント、スキル、フックの読み込みに失敗した設定項目について、エラー情報を省略せずに表示する簡易な詳細画面。
export function ConfigErrorDetailView({
  error,
  configLabel,
  onClose,
}: ConfigErrorDetailViewProps): React.JSX.Element {
  // Keyboard: Esc-to-close is handled by BaseTabDialog's onClose prop
  // via the Dialog context action handler (dialog:escape → Command.ESCAPE).
  // Esc で閉じる操作はダイアログコンテキストのアクション（dialog:escape から Command.ESCAPE）を経由し、BaseTabDialog の onClose で処理する。

  const displayName =
    error.name || configLabel.charAt(0).toUpperCase() + configLabel.slice(1);
  const title = `${configLabel.charAt(0).toUpperCase() + configLabel.slice(1)}s > ${displayName} > Load Error`;

  // 【補足】タイトルは「Agents > my-agent > Load Error」のようなパンくず形式。
  // name が取れない（ファイルが壊れて名前も読めない）場合は configLabel の先頭大文字版で代用する。
  // 以下の JSX は上から順に Name（名前。あれば）/ File Path（ファイルパス）/ Source（出典。あれば）/
  // Config Type（設定の種類）/ Error Message（エラーメッセージ。折り返して全文表示）を並べる。
  return (
    <BaseTabDialog title={title} onClose={onClose}>
      <Box flexDirection="column" gap={1} paddingLeft={1}>
        {/* Name */}
        {error.name && (
          <Box flexDirection="row">
            <Text color={theme.text.secondary} bold>
              Name:{' '}
            </Text>
            <Text color={theme.text.primary}>{error.name}</Text>
          </Box>
        )}

        {/* File Path */}
        <Box flexDirection="row">
          <Text color={theme.text.secondary} bold>
            File:{' '}
          </Text>
          <Text color={theme.text.primary}>{error.filePath}</Text>
        </Box>

        {/* Source */}
        {error.source && (
          <Box flexDirection="row">
            <Text color={theme.text.secondary} bold>
              Source:{' '}
            </Text>
            <Text color={theme.text.primary}>{error.source}</Text>
          </Box>
        )}

        {/* Config Type */}
        <Box flexDirection="row">
          <Text color={theme.text.secondary} bold>
            Type:{' '}
          </Text>
          <Text color={theme.text.primary}>{error.configType}</Text>
        </Box>

        {/* Error Message (full, wrapped) */}
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.status.warning} bold>
            Error:
          </Text>
          <Box paddingLeft={1}>
            <Text color={theme.status.warning} wrap="wrap">
              {error.message}
            </Text>
          </Box>
        </Box>
      </Box>
    </BaseTabDialog>
  );
}
