/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック管理ダイアログの各詳細画面の上部に共通で表示するヘッダー部品。
// タイトル（イベント名など）、イベントの説明、終了コード（exit code）ごとの意味の一覧を表示する。
// - 呼び出し元: HookEventHandlerListStep.tsx / HookEventMatcherListStep.tsx / HookMatcherDetailStep.tsx。
// - 説明文や終了コードの内容は constants.ts（getHookEventDescription など）で定義されたものが渡される。
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import type { HookEventDisplayInfo } from './types.js';
import { t } from '../../../i18n/index.js';

// 【補足】`HookEventDisplayInfo['exitCodes']` はインデックスアクセス型。既存の型からプロパティの型だけを取り出して再利用する。
interface HookEventHeaderProps {
  title: string;
  description: string;
  exitCodes: HookEventDisplayInfo['exitCodes'];
}

export function HookEventHeader({
  title,
  description,
  exitCodes,
}: HookEventHeaderProps): React.JSX.Element {
  return (
    <>
      <Box marginBottom={1}>
        <Text bold color={theme.text.primary}>
          {title}
        </Text>
      </Box>

      {description && (
        <Box marginBottom={1}>
          <Text color={theme.text.secondary}>{description}</Text>
        </Box>
      )}

      <ExitCodesBlock exitCodes={exitCodes} />
    </>
  );
}

// 【補足】終了コードの説明ブロック。code が数値なら「Exit code N」、文字列（'Other' 等）なら「その他の終了コード」と表示。
// 一覧が空なら null を返して何も描画しない（React では null を返すと非表示になる）。
function ExitCodesBlock({
  exitCodes,
}: {
  exitCodes: HookEventDisplayInfo['exitCodes'];
}): React.JSX.Element | null {
  if (exitCodes.length === 0) return null;
  return (
    <Box flexDirection="column" marginBottom={1}>
      {exitCodes.map((ec, index) => {
        const label =
          typeof ec.code === 'number'
            ? `${t('Exit code')} ${ec.code}`
            : `${t('Other exit codes')}`;
        return (
          <Box key={index}>
            <Text color={theme.text.secondary}>
              {label} - {ec.description}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
