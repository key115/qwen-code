/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - サブエージェントが使えるツールの範囲を、個別ではなく「カテゴリ」単位で選ぶステップ。
//   作成ウィザード（create/AgentCreationWizard.tsx の TOOLS ステップ）と、
//   管理ダイアログのツール編集（manage/AgentsManagerDialog.tsx の EDIT_TOOLS ステップ）から使われる。
// - カテゴリはツールレジストリ（config.getToolRegistry()）の全ツールを Kind（ツール種別、
//   packages/core/src/tools/tools.ts の enum）で分類して動的に作る:
//     全ツール / 読み取り専用 / 読み取り+編集 / 読み取り+編集+実行
// - onSelect に渡すのはツールの displayName の配列。空配列は「全ツール（MCP ツールを含む）」を意味する。
//   Agent / Other 種別（readOnlyHint の無い MCP ツール等。mcp-tool.ts 参照）はどの個別カテゴリにも入らず、
//   「全ツール」でのみ使える。

import { useState, useMemo, useEffect } from 'react';
import { Box, Text } from 'ink';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import type { ToolCategory } from '../types.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Kind } from '@qwen-code/qwen-code-core/tools/tools.js';
import { theme } from '../../../semantic-colors.js';
import { t } from '../../../../i18n/index.js';

interface ToolOption {
  label: string;
  value: string;
  category: ToolCategory;
}

interface ToolSelectorProps {
  tools?: string[];
  onSelect: (tools: string[]) => void;
  config: Config | null;
}

/**
 * Tool selection with categories.
 * （カテゴリ単位でのツール選択。）
 */
export function ToolSelector({
  tools = [],
  onSelect,
  config,
}: ToolSelectorProps) {
  // Generate tool categories from actual tool registry
  // 実際のツールレジストリからツールカテゴリを生成する。
  // 【補足】useMemo で計算結果を config と tools が変わるまでキャッシュする。戻り値のオブジェクトを
  // 分割代入で 5 つの変数に取り出している。
  const {
    toolCategories,
    readTools,
    editTools,
    executeTools,
    initialCategory,
  } = useMemo(() => {
    if (!config) {
      // Fallback categories if config not available
      // config が使えない場合のフォールバック（「全ツール」だけ）。
      return {
        toolCategories: [
          {
            id: 'all',
            name: t('All Tools (Default)'),
            tools: [],
          },
        ],
        readTools: [],
        editTools: [],
        executeTools: [],
        initialCategory: 'all',
      };
    }

    const toolRegistry = config.getToolRegistry();
    const allTools = toolRegistry.getAllTools();

    // Categorize tools by Kind
    // ツールを Kind（種別）で分類する。
    // 読み取り系 = Read / Search / Fetch / Think、編集系 = Edit / Delete / Move、実行系 = Execute。
    const readTools = allTools
      .filter(
        (tool) =>
          tool.kind === Kind.Read ||
          tool.kind === Kind.Search ||
          tool.kind === Kind.Fetch ||
          tool.kind === Kind.Think,
      )
      .map((tool) => tool.displayName)
      .sort();

    const editTools = allTools
      .filter(
        (tool) =>
          tool.kind === Kind.Edit ||
          tool.kind === Kind.Delete ||
          tool.kind === Kind.Move,
      )
      .map((tool) => tool.displayName)
      .sort();

    const executeTools = allTools
      .filter((tool) => tool.kind === Kind.Execute)
      .map((tool) => tool.displayName)
      .sort();

    // 【補足】上位カテゴリは下位カテゴリのツールを含む累積構成。ツールが 1 つも無いカテゴリは 'all' 以外除外する。
    const toolCategories = [
      {
        id: 'all',
        name: t('All Tools'),
        tools: [],
      },
      {
        id: 'read',
        name: t('Read-only Tools'),
        tools: readTools,
      },
      {
        id: 'edit',
        name: t('Read & Edit Tools'),
        tools: [...readTools, ...editTools],
      },
      {
        id: 'execute',
        name: t('Read & Edit & Execution Tools'),
        tools: [...readTools, ...editTools, ...executeTools],
      },
    ].filter((category) => category.id === 'all' || category.tools.length > 0);

    // Determine initial category based on tools prop
    // props の tools から初期カテゴリを決める（既存エージェントの編集時に、現在の設定に一致するカテゴリを選択状態にする）。
    let initialCategory = 'all'; // default to first option （既定は先頭の選択肢）

    if (tools.length === 0) {
      // Empty array represents all tools
      // 空配列は全ツールを表す。
      initialCategory = 'all';
    } else {
      // Try to match tools array to a category
      // tools 配列に一致するカテゴリを探す。
      const matchingCategory = toolCategories.find((category) => {
        if (category.id === 'all') return false;

        // Check if the tools array exactly matches this category's tools
        // tools 配列がこのカテゴリのツールと完全に一致するか（順序を無視した集合の等価性）を確認する。
        const categoryToolsSet = new Set(category.tools);
        const inputToolsSet = new Set(tools);

        return (
          categoryToolsSet.size === inputToolsSet.size &&
          [...categoryToolsSet].every((tool) => inputToolsSet.has(tool))
        );
      });

      if (matchingCategory) {
        initialCategory = matchingCategory.id;
      }
      // If no exact match found, keep default 'all'
      // 完全一致が無ければ既定の 'all' のままにする。
      // 【補足】そのため手書きで個別ツールを指定したエージェントを編集すると、初期表示は「全ツール」になる。
    }

    return {
      toolCategories,
      readTools,
      editTools,
      executeTools,
      initialCategory,
    };
  }, [config, tools]);

  const [selectedCategory, setSelectedCategory] =
    useState<string>(initialCategory);

  // Update selected category when initialCategory changes (when tools prop changes)
  // initialCategory が変わったら（= props の tools が変わったら）選択中カテゴリも更新する。
  useEffect(() => {
    setSelectedCategory(initialCategory);
  }, [initialCategory]);

  const toolOptions: ToolOption[] = toolCategories.map((category) => ({
    label: category.name,
    value: category.id,
    category,
  }));

  // 【補足】ハイライト（カーソル移動）時は下部の「選択されるツール」表示だけを更新し、確定（Enter）時に onSelect を呼ぶ。
  const handleHighlight = (selectedValue: string) => {
    setSelectedCategory(selectedValue);
  };

  const handleSelect = (selectedValue: string) => {
    const category = toolCategories.find((cat) => cat.id === selectedValue);
    if (category) {
      if (category.id === 'all') {
        onSelect([]); // Empty array for 'all' （'all' は空配列で表す）
      } else {
        onSelect(category.tools);
      }
    }
  };

  // Get the currently selected category for displaying tools
  // ツール一覧の表示用に、現在選択中のカテゴリを取得する。
  const currentCategory = toolCategories.find(
    (cat) => cat.id === selectedCategory,
  );

  // 【補足】下の JSX 内コメント（Show help information or tools for selected category）の訳:
  // 選択中カテゴリの説明、またはそのカテゴリのツール一覧を表示する。
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <RadioButtonSelect
          items={toolOptions.map((option) => ({
            key: option.value,
            label: option.label,
            value: option.value,
          }))}
          initialIndex={toolOptions.findIndex(
            (opt) => opt.value === selectedCategory,
          )}
          onSelect={handleSelect}
          onHighlight={handleHighlight}
          isFocused={true}
        />
      </Box>

      {/* Show help information or tools for selected category */}
      {currentCategory && (
        <Box flexDirection="column">
          {currentCategory.id === 'all' ? (
            <Text color={theme.text.secondary}>
              {t('All tools selected, including MCP tools')}
            </Text>
          ) : currentCategory.tools.length > 0 ? (
            <>
              <Text color={theme.text.secondary}>{t('Selected tools:')}</Text>
              <Box flexDirection="column" marginLeft={2}>
                {(() => {
                  // Filter the already categorized tools to show only those in current category
                  // 分類済みのツールを、現在のカテゴリに含まれるものだけに絞り込んで種別ごとに表示する。
                  const categoryReadTools = currentCategory.tools.filter(
                    (tool) => readTools.includes(tool),
                  );
                  const categoryEditTools = currentCategory.tools.filter(
                    (tool) => editTools.includes(tool),
                  );
                  const categoryExecuteTools = currentCategory.tools.filter(
                    (tool) => executeTools.includes(tool),
                  );

                  return (
                    <>
                      {categoryReadTools.length > 0 && (
                        <Text color={theme.text.secondary}>
                          • {t('Read-only tools:')}{' '}
                          {categoryReadTools.join(', ')}
                        </Text>
                      )}
                      {categoryEditTools.length > 0 && (
                        <Text color={theme.text.secondary}>
                          • {t('Edit tools:')} {categoryEditTools.join(', ')}
                        </Text>
                      )}
                      {categoryExecuteTools.length > 0 && (
                        <Text color={theme.text.secondary}>
                          • {t('Execution tools:')}{' '}
                          {categoryExecuteTools.join(', ')}
                        </Text>
                      )}
                    </>
                  );
                })()}
              </Box>
            </>
          ) : null}
        </Box>
      )}
    </Box>
  );
}
