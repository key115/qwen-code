/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: インストール済み拡張機能（extension）の一覧を描画する Ink コンポーネント。
// - 履歴アイテム type 'extensions_list' のとき components/HistoryItemDisplay.tsx から props なしで描画される。
// - 拡張機能の一覧は props ではなく UIStateContext（useUIState()）経由で Config.getExtensions() から直接読み、
//   各拡張機能の有効/無効、更新状態（ExtensionUpdateState）、解決済み設定値を表示する。
// - 更新状態ごとに色分けする（確認中/更新中=シアン、要再起動など=黄、エラー=赤、最新=緑）。
// 【補足】ui/opentui/item-projection.ts の projectExtensionsList() がこの表示と同等のテキスト版を持つ。
import { Box, Text } from 'ink';
import { useUIState } from '../../contexts/UIStateContext.js';
import { ExtensionUpdateState } from '../../state/extensions.js';
import { getExtensionDisplayName } from '@qwen-code/qwen-code-core/extension/i18n.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { getCurrentLanguage } from '../../../i18n/index.js';

const debugLogger = createDebugLogger('EXTENSIONS_LIST');

// 【補足】getExtensionDisplayName() は現在の UI 言語（getCurrentLanguage()）に応じた拡張機能の表示名を返す。
// 想定外の更新状態が来た場合は表示を止めずにデバッグログにエラーを記録するだけにしている。
export const ExtensionsList = () => {
  const { extensionsUpdateState, commandContext } = useUIState();
  const extensions = commandContext.services.config?.getExtensions() || [];

  if (extensions.length === 0) {
    return <Text>No extensions installed.</Text>;
  }

  return (
    <Box flexDirection="column" marginTop={1} marginBottom={1}>
      <Text>Installed extensions:</Text>
      <Box flexDirection="column" paddingLeft={2}>
        {extensions.map((ext) => {
          const state = extensionsUpdateState.get(ext.name);
          const isActive = ext.isActive;
          const activeString = isActive ? 'active' : 'disabled';
          const activeColor = isActive ? 'green' : 'grey';

          let stateColor = 'gray';
          const stateText = state || 'unknown state';

          switch (state) {
            case ExtensionUpdateState.CHECKING_FOR_UPDATES:
            case ExtensionUpdateState.UPDATING:
              stateColor = 'cyan';
              break;
            case ExtensionUpdateState.UPDATE_AVAILABLE:
            case ExtensionUpdateState.UPDATED_NEEDS_RESTART:
            case ExtensionUpdateState.UPDATED_WITH_WARNINGS:
              stateColor = 'yellow';
              break;
            case ExtensionUpdateState.ERROR:
              stateColor = 'red';
              break;
            case ExtensionUpdateState.UP_TO_DATE:
            case ExtensionUpdateState.NOT_UPDATABLE:
            case ExtensionUpdateState.UPDATED:
              stateColor = 'green';
              break;
            default:
              debugLogger.error(`Unhandled ExtensionUpdateState ${state}`);
              break;
          }

          return (
            <Box key={ext.name} flexDirection="column" marginBottom={1}>
              <Text>
                <Text color="cyan">{`${getExtensionDisplayName(ext, getCurrentLanguage())} (v${ext.version})`}</Text>
                <Text color={activeColor}>{` - ${activeString}`}</Text>
                {<Text color={stateColor}>{` (${stateText})`}</Text>}
              </Text>
              {ext.resolvedSettings && ext.resolvedSettings.length > 0 && (
                <Box flexDirection="column" paddingLeft={2}>
                  <Text>settings:</Text>
                  {ext.resolvedSettings.map((setting) => (
                    <Text key={setting.name}>
                      - {setting.name}: {setting.value}
                    </Text>
                  ))}
                </Box>
              )}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
};
