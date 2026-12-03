/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄の下のステータス行（StatusRow.tsx）の一部として、1 行の状態表示を切り替えるコンポーネント。
// 表示内容は優先順に次のどれか 1 つ:
// 1. 環境変数 ENV_WRITE_SYSTEM_MD（システムプロンプトをファイルへ書き出すデバッグ用設定）が有効なら警告マーク
// 2. 自動更新中/完了/失敗の情報があれば UpdateStatusBar.tsx
// 3. それ以外はコンテキスト要約（読み込んだ QWEN.md 等の数、MCP サーバー数、スキル数、バックグラウンド処理数）
//    を ContextSummaryDisplay.tsx で表示。設定や props で非表示指定されていれば何も出さない。
import type React from 'react';
import { Text } from 'ink';
import { ENV_WRITE_SYSTEM_MD, isAgentSessionsEnabled } from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import {
  ContextSummaryDisplay,
  buildContextSummaryString,
} from './ContextSummaryDisplay.js';
import { getBackgroundTaskStatusCount } from '../utils/backgroundTaskStatus.js';
import { UpdateStatusBar } from './UpdateStatusBar.js';
import { useI18nService } from '../i18n/index.js';

export interface StatusDisplayProps {
  hideContextSummary: boolean;
}

export const StatusDisplay: React.FC<StatusDisplayProps> = ({
  hideContextSummary,
}) => {
  const i18n = useI18nService();
  const uiState = useUIState();
  const settings = useSettings();
  const config = useConfig();

  const summaryHidden =
    settings.merged.ui.hideContextSummary || hideContextSummary;

  // 【補足】バックグラウンドで動いている処理の数を数える。統合タスク一覧（unifiedTasks: シェル・エージェント・ワークフロー等）
  // があればそこから数え直し（agent sessions 機能が有効なら、別の領域に表示されるエージェントのタスクは除外）、
  // 一覧がまだ空なら、従来から保持している実行中件数 unifiedRunningCount をそのまま使う。
  const projectedBackgroundProcessCount = getBackgroundTaskStatusCount({
    tasks: uiState.unifiedTasks ?? [],
    excludeAgentSessionRailTasks: isAgentSessionsEnabled(),
  });
  const hasTaskProjectionInput = (uiState.unifiedTasks?.length ?? 0) > 0;
  const backgroundProcessCount = hasTaskProjectionInput
    ? projectedBackgroundProcessCount
    : uiState.unifiedRunningCount;

  // 【補足】コンテキスト要約に渡す値。MCP（Model Context Protocol: 外部ツールサーバーとの接続規格）の
  // クライアント管理オブジェクトはまだ作られていない場合があるので、`?.`（オプショナルチェーン: 左辺が
  // null/undefined なら呼ばずに undefined を返す）と `??` で既定値（空・0）に置き換えている。
  const summaryProps = {
    memoryMdFileCount: uiState.memoryMdFileCount,
    contextFileNames: uiState.contextFileNames,
    mcpServers: config.getMcpClientManager()?.getMcpServers() ?? {},
    blockedMcpServers:
      config.getMcpClientManager()?.getBlockedMcpServers() ?? [],
    failedMcpServerCount:
      config.getMcpClientManager()?.getMcpConfigurationErrorCount() ?? 0,
    needsAuthServerCount:
      config.getMcpClientManager()?.getNeedsAuthServerCount() ?? 0,
    skillCount: config.getSkillManager().getDisplayableSkills().length,
    backgroundProcessCount,
  };

  if (process.env[ENV_WRITE_SYSTEM_MD]) {
    return <Text color={theme.status.error}>|⌐■_■|</Text>;
  }
  if (uiState.updateInfo?.status !== undefined) {
    return <UpdateStatusBar />;
  }
  // 【補足】要約が非表示設定、または表示する項目が 1 つもない（文字列が空）なら null を返して何も描画しない。
  if (
    summaryHidden ||
    buildContextSummaryString(summaryProps, i18n.get).length === 0
  ) {
    return null;
  }
  return <ContextSummaryDisplay {...summaryProps} />;
};
