/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /settings で開く設定ダイアログ（SettingsDialog.tsx）を、
// 画面の空き高さに合わせて配置し、「再起動が必要な設定」を変えたときの再起動要求を処理するパネル。
// DialogManager.tsx が設定ダイアログ表示中にこのコンポーネントを描画する。
// 実際の設定項目の一覧・編集ロジックは SettingsDialog.tsx 側にある。
import type React from 'react';
import { Box } from 'ink';
import { gracefulExit } from '../../utils/cleanup.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useI18nService } from '../i18n/index.js';
import { SettingsDialog, type SettingChangeGuard } from './SettingsDialog.js';

interface SettingsDialogPanelProps {
  onClose: () => void;
  /** Product rules that block changing particular settings. */
  // 特定の設定の変更を制限する、製品固有のルール。
  settingChangeGuard?: SettingChangeGuard;
}

/**
 * The settings dialog sized to the space below the transcript, exiting the CLI
 * when the user asks to restart after a restart-required change.
 */
// 履歴の下に収まる大きさで設定画面を表示する。
// 再起動が必要な変更についてユーザーが再起動を選んだ場合は、CLI を終了する。
export function SettingsDialogPanel({
  onClose,
  settingChangeGuard,
}: SettingsDialogPanelProps): React.JSX.Element {
  const i18n = useI18nService();
  const { terminalHeight, staticExtraHeight } = useUIState();
  // 【補足】「再起動」を選ばれたら、案内メッセージを標準エラー出力に書き、gracefulExit（utils/cleanup.ts）で
  // 後片付け（セッション保存などの終了処理）を済ませてからプロセスを終了する。CLI 自身は再起動しないので、
  // ユーザーが再度コマンドを実行することで新しい設定が反映される。
  const handleRestart = async () => {
    process.stderr.write(`\n${i18n.get('settings.restartApplyResult')}\n`);
    await gracefulExit(0, { exitReason: 'user_quit' });
  };
  // 【補足】availableTerminalHeight は「端末の高さ − 履歴（Static 領域）が使う高さ」。ダイアログが
  // 画面からはみ出さないよう、残りの行数をダイアログに伝える。
  return (
    <Box flexDirection="column">
      <SettingsDialog
        onSelect={() => onClose()}
        onRestartRequest={handleRestart}
        availableTerminalHeight={terminalHeight - staticExtraHeight}
        settingChangeGuard={settingChangeGuard}
      />
    </Box>
  );
}
