/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 権限ルール（例: Bash(npm install:*)）が何を許可・拒否するのかを、
// 人が読める英文 1 行で説明する小さな表示部品。
// 呼び出し元: AddPermissionRules.tsx（保存先選択画面のルール一覧）と RuleDetails.tsx（ルール詳細画面）。
import type React from 'react';
import { Text } from 'ink';
import type { PermissionRuleValue } from '@qwen-code/core';

interface PermissionRuleDescriptionProps {
  ruleValue: PermissionRuleValue;
}

/**
 * Renders a human-readable description for a permission rule value.
 *
 * Examples:
 * - Bash + "npm install:*" → "Any Bash command starting with npm install"
 * - Bash + "npm install" → "The Bash command npm install"
 * - Bash (no content) → "Any Bash command"
 * - Write (no content) → "Any use of the Write tool"
 */
// 権限ルールが対象とする操作を読みやすく説明する。
// Bash のルールでは指定の文字列で始まるコマンド、完全一致するコマンド、すべてのコマンドを区別する。
// Write に条件がなければ、そのツールのすべての使用を指す。
export function PermissionRuleDescription({
  ruleValue,
}: PermissionRuleDescriptionProps): React.JSX.Element | null {
  // 【補足】Bash ルールの書式: 末尾が ":*" なら前方一致（そのコマンドで始まる任意のコマンド）、
  // それ以外は完全一致。slice(0, -2) で末尾 2 文字（:*）を除いて接頭辞を取り出す。
  if (ruleValue.toolName === 'Bash') {
    if (ruleValue.ruleContent) {
      if (ruleValue.ruleContent.endsWith(':*')) {
        const prefix = ruleValue.ruleContent.slice(0, -2);
        return (
          <Text dimColor>
            Any Bash command starting with <Text bold>{prefix}</Text>
          </Text>
        );
      } else {
        return (
          <Text dimColor>
            The Bash command <Text bold>{ruleValue.ruleContent}</Text>
          </Text>
        );
      }
    } else {
      return <Text dimColor>Any Bash command</Text>;
    }
  }

  // For non-Bash tools without ruleContent
  // Bash 以外のツールで、ルールの条件を指定していない場合。
  if (!ruleValue.ruleContent) {
    return (
      <Text dimColor>
        Any use of the <Text bold>{ruleValue.toolName}</Text> tool
      </Text>
    );
  }

  // For non-Bash tools with ruleContent (e.g., Read with path patterns)
  // Bash 以外のツールで条件がある場合。
  // たとえば Read のパスパターン。
  // 【補足】null を返すと何も描画しない（React の慣例）。呼び出し側はルール文字列だけを表示することになる。
  return null;
}
