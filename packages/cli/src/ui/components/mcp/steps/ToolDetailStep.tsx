/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP ツール 1 件の詳細画面。LLM から呼び出せない無効なツール
// （name または description が欠けている）なら警告と理由を表示し、続いて説明文と、入力スキーマ
// （JSON Schema）から抜き出した引数一覧（名前・必須かどうか・型・説明）を表示する。Esc で一覧に戻る。
// 親: mcp/MCPManagementDialog.tsx（TOOL_DETAIL ステップ）。ツール名とアノテーション
// （destructive / read-only 等）のバッジは親のヘッダー（renderStepHeader）側で表示される。

import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { t } from '../../../../i18n/index.js';
import type { ToolDetailStepProps } from '../types.js';

/**
 * 渲染单个参数
 *
 * 日本語
 * 引数 1 つを描画する。
 * 【補足】JSON Schema のプロパティ定義（param）から type と description を取り出し、
 * 「• 名前[必須]: 型 - 説明」の 1 行にする。type が無ければ 'any' と表示する。
 * 【補足】名前と t('required') の間に区切り文字が無いため、英語 UI では "pathrequired" のように連結して表示される。
 */
const renderParameter = (
  name: string,
  param: Record<string, unknown>,
  isRequired: boolean,
): React.ReactNode => {
  const type = (param['type'] as string) || 'any';
  const description = (param['description'] as string) || '';
  // const defaultValue = param['default'];
  // const enumValues = param['enum'] as string[] | undefined;
  // （訳）既定値（default）と列挙値（enum）の取得。コメントアウトされており、現在は表示に使われていない。
  const text = `• ${name}${isRequired ? t('required') : ''}: ${type} ${description ? `- ${description}` : ''}`;

  return (
    <Box key={name}>
      <Text color={theme.text.secondary} wrap="wrap">
        {text}
      </Text>
    </Box>
  );
};

/**
 * 渲染参数列表
 *
 * 日本語
 * 引数の一覧を描画する。
 * 【補足】required（必須引数名の配列）を Set に変換し、各引数が必須かを O(1) で判定している。
 */
const ParametersList: React.FC<{
  properties: Record<string, unknown>;
  required: string[];
}> = ({ properties, required }) => {
  const requiredSet = new Set(required);

  return (
    <Box flexDirection="column">
      <Text color={theme.text.primary} bold>
        {t('Parameters')}:
      </Text>
      <Box flexDirection="column" marginLeft={1}>
        {Object.entries(properties).map(([name, param]) =>
          renderParameter(
            name,
            param as Record<string, unknown>,
            requiredSet.has(name),
          ),
        )}
      </Box>
    </Box>
  );
};

/**
 * 提取并展示schema的关键信息，使用类似示例的格式
 *
 * 日本語
 * スキーマの重要な情報を抽出し、例示に近い形式で表示する。
 * 【補足】スキーマは object 型で渡されるため、Record<string, unknown> にキャスト（`as`）してから
 * properties / required を取り出している。`unknown` は any と違い、使う前に型の確認やキャストが必要な型。
 */
const SchemaSummary: React.FC<{ schema: object }> = ({ schema }) => {
  const obj = schema as Record<string, unknown>;
  const properties = obj['properties'] as Record<string, unknown> | undefined;
  const required = (obj['required'] as string[]) || [];

  // 【補足】JSX 内コメントの訳:
  // - 参数列表: 引数の一覧。properties が 1 つ以上あるときだけ表示
  return (
    <Box flexDirection="column">
      {/* 参数列表 */}
      {properties && Object.keys(properties).length > 0 && (
        <ParametersList properties={properties} required={required} />
      )}
    </Box>
  );
};

export const ToolDetailStep: React.FC<ToolDetailStepProps> = ({
  tool,
  onBack,
  isActive = true,
}) => {
  // 【補足】Esc で前の画面（ツール一覧）に戻る。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onBack();
      }
    },
    { isActive },
  );

  if (!tool) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No tool selected')}</Text>
      </Box>
    );
  }

  // 【補足】JSX 内コメントの訳:
  // - 无效工具警告: 無効なツールの警告
  // - 工具描述: ツールの説明
  // - Schema: 入力スキーマ
  return (
    <Box flexDirection="column" gap={1}>
      {/* 无效工具警告 */}
      {!tool.isValid && (
        <Box flexDirection="column" marginBottom={1}>
          <Text color={theme.status.error} bold>
            {t('Warning: This tool cannot be called by the LLM')}
          </Text>
          <Text color={theme.status.error}>
            {t('Reason')}: {tool.invalidReason || t('unknown')}
          </Text>
          <Text color={theme.text.secondary}>
            {t(
              'Tools must have both name and description to be used by the LLM.',
            )}
          </Text>
        </Box>
      )}

      {/* 工具描述 */}
      {tool.description && (
        <Box flexDirection="column">
          <Text color={theme.text.primary} bold>
            {t('Description')}:
          </Text>
          <Text wrap="wrap">{tool.description}</Text>
        </Box>
      )}

      {/* Schema */}
      {tool.schema && (
        <Box flexDirection="column">
          <SchemaSummary schema={tool.schema} />
        </Box>
      )}
    </Box>
  );
};
