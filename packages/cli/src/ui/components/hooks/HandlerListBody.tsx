/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック（hooks）管理ダイアログで、あるイベント（またはマッチャー）に
// 設定されたフック一覧の本体部分を描画する表示専用コンポーネント。
// - 呼び出し元: HookEventHandlerListStep.tsx（マッチャー非対応イベント）と HookMatcherDetailStep.tsx（マッチャー詳細）。
// - 各行は「番号. [種類] ハンドラー説明」と、右側に設定元（User / Project / Extension など）を表示する。
//   選択行には ❯ を付け、承認されていないプロジェクトフックは「disabled」と併記する。
// - フックとは、ツール実行前後などのイベントで外部コマンド・HTTP・プロンプト等を実行する仕組み（core の hooks/ 参照）。
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { hasUnsupportedCommandHookArgs } from '@qwen-code/qwen-code-core/hooks/hookRegistry.js';
import {
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfigDisplayInfo } from './types.js';
import { getConfigSourceDisplay } from './sourceLabels.js';
import { t } from '../../../i18n/index.js';

interface HandlerListBodyProps {
  configs: HookConfigDisplayInfo[];
  selectedIndex: number;
}

// 【補足】configs は表示するフック設定の配列、selectedIndex は現在カーソルがある行のインデックス。
// 列幅は端末幅から比率で計算する（コマンド列 65%、設定元列 30%）。
export function HandlerListBody({
  configs,
  selectedIndex,
}: HandlerListBodyProps): React.JSX.Element {
  const { columns: terminalWidth } = useTerminalSize();
  const commandWidth = Math.floor(terminalWidth * 0.65);
  const sourceWidth = Math.floor(terminalWidth * 0.3);

  return (
    <>
      <Text bold color={theme.text.primary}>
        {t('Configured hooks:')}
      </Text>
      {configs.map((config, index) => {
        const isSelected = index === selectedIndex;
        // Only project hooks withheld by the approval gate are listed disabled.
        // 日本語: 無効として表示されるのは、承認ゲートで保留されたプロジェクトフックだけである。
        // 【補足】拒否済みなら「disabled (rejected)」、未承認なら「disabled (not approved)」と表示する。
        const sourceDisplay = config.enabled
          ? getConfigSourceDisplay(config)
          : `${getConfigSourceDisplay(config)} · ${config.rejected ? t('disabled (rejected)') : t('disabled (not approved)')}`;
        const hookDisplay = describeHook(config);
        const typeDisplay = formatTypeDisplay(config);
        // 【補足】`args` フィールドを持つ command フックは Qwen Code がまだ対応しておらず、
        // core の hookRegistry.ts で登録時にスキップされる。そのことを一覧上でも「skipped」と明示する。
        // セッションフックはレジストリを経由しないため対象外。
        const skippedLabel =
          config.enabled &&
          config.source !== HooksConfigSource.Session &&
          hasUnsupportedCommandHookArgs({ ...config.config })
            ? `${t('skipped (unsupported args)')} · `
            : '';

        return (
          <Box key={index}>
            <Box width={commandWidth}>
              <Box minWidth={2}>
                <Text
                  color={isSelected ? theme.text.accent : theme.text.primary}
                >
                  {isSelected ? '❯' : ' '}
                </Text>
              </Box>
              <Text
                color={isSelected ? theme.text.accent : theme.text.primary}
                bold={isSelected}
                wrap="wrap"
              >
                {`${index + 1}. [${typeDisplay}] ${skippedLabel}${hookDisplay}`}
              </Text>
            </Box>
            <Box width={2} />
            <Box width={sourceWidth}>
              <Text color={theme.text.secondary} wrap="wrap">
                {sourceDisplay}
              </Text>
            </Box>
          </Box>
        );
      })}
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('Enter to select · Esc to go back')}
        </Text>
      </Box>
    </>
  );
}

// 【補足】フックの種類ごとに一覧に出す説明文を決める。prompt 型は名前が無ければ本文を 50 文字で切り詰める。
// default 節の `const _exhaustive: never = config` は網羅性チェック: HookType に新しい種類が追加されて
// ここで処理し忘れると、config が never 型にならずコンパイルエラーになる（Java の sealed + switch の網羅性に近い）。
function describeHook(info: HookConfigDisplayInfo): string {
  const { config } = info;
  switch (config.type) {
    case HookType.Command:
      return config.command || '';
    case HookType.Http:
      return config.name || config.url || '';
    case HookType.Function:
      return config.name || config.id || 'function-hook';
    case HookType.Prompt: {
      const promptText = config.prompt || '';
      const maxLength = 50;
      return (
        config.name ||
        (promptText.length > maxLength
          ? promptText.slice(0, maxLength) + '...'
          : promptText)
      );
    }
    default: {
      const _exhaustive: never = config;
      void _exhaustive;
      return '';
    }
  }
}

// 【補足】[種類] 欄の表示。非同期実行（async: true）の command フックは「command async」と表示する。
function formatTypeDisplay(info: HookConfigDisplayInfo): string {
  const { config } = info;
  const isAsync = config.type === HookType.Command && config.async === true;
  return isAsync ? `${config.type} async` : String(config.type);
}
