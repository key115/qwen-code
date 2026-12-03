/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /permissions 画面で「ルールを追加」を選んだときの、ルール文字列の入力サブ画面。
// ルールの書式は「ツール名」または「ツール名(条件)」。例: WebFetch、Bash(npm install:*)、Read(./src/**)。
// 入力中はツールレジストリに登録されたツール名を候補表示し、確定時に既存ルールとの重複を確認してから
// permissionRuleValueFromString で { toolName, ruleContent } に解析して親へ渡す。
// 呼び出し元: PermissionRuleList.tsx。次の画面は AddPermissionRules.tsx（保存先の選択）。
import type React from 'react';
import { useCallback, useMemo, useEffect, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import type {
  PermissionBehavior,
  PermissionRuleValue,
  PermissionRules,
} from '@qwen-code/core';
import {
  permissionRuleValueFromString,
  permissionRuleValueToString,
  getAllowRules,
  getDenyRules,
  getAskRules,
} from '@qwen-code/core';
import { InputField } from '../shared/InputField.js';
import { useSearchBuffer } from '../../hooks/useSearchBuffer.js';
import { useCompletion } from '../../hooks/useCompletion.js';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';
import { SuggestionsDisplay, type Suggestion } from '../SuggestionsDisplay.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { theme } from '../../semantic-colors.js';

// ── Types ────────────────────────────────────────────────────────────────────
// ── 型 ────────────────────────────────────────────────────────────────────

export interface PermissionRuleInputProps {
  onCancel: () => void;
  onSubmit: (
    ruleValue: PermissionRuleValue,
    ruleBehavior: PermissionBehavior,
  ) => void;
  ruleBehavior: PermissionBehavior;
  rules?: PermissionRules;
}

// ── Component ────────────────────────────────────────────────────────────────
// ── コンポーネント ────────────────────────────────────────────────────────────────

/**
 * Sub-screen for entering a new permission rule.
 *
 * Shows a text input where the user types a rule string like "Bash(npm install:*)"
 * or "WebFetch". On submit, parses the rule and calls onSubmit.
 * Displays a filtered list of registered tool names as the user types.
 */
// 新しい権限ルールの入力画面。
// ツール名だけ、または括弧で条件を加えたルールを入力し、確定時に解析して onSubmit に渡す。
// 入力中は登録済みのツール名を絞り込んで候補に出す。
export function PermissionRuleInput({
  onCancel,
  onSubmit,
  ruleBehavior,
  rules,
}: PermissionRuleInputProps): React.JSX.Element {
  const config = useConfig();
  const [duplicateWarning, setDuplicateWarning] = useState<string | null>(null);

  // All registered tool names as suggestion source
  // 登録済みのすべてのツール名を入力候補の元にする。
  const allToolNames = useMemo(
    () => config.getToolRegistry()?.getAllToolNames() ?? [],
    [config],
  );

  // Existing rules for duplicate detection
  // 重複を検出するための既存ルール。
  // 【補足】ruleBehavior（allow / deny / ask）に対応する既存ルールだけを文字列化して Set にする。
  // 同じルールを別の種類（例: allow と deny）に追加するのは重複扱いにしない。
  const existingRuleStrings = useMemo(() => {
    if (!rules) return new Set<string>();
    const getRules =
      ruleBehavior === 'allow'
        ? getAllowRules
        : ruleBehavior === 'deny'
          ? getDenyRules
          : getAskRules;
    return new Set(
      getRules(rules).map((r) =>
        permissionRuleValueToString(r.ruleValue),
      ),
    );
  }, [rules, ruleBehavior]);

  const buffer = useSearchBuffer({
    initialText: '',
    onChange: () => {},
  });

  // Completion state for tool name suggestions
  // ツール名の入力候補と選択状態。
  const completion = useCompletion();

  // The TextInput child consumes Enter before this component's keypress
  // handler can, so the highlighted suggestion must be resolved inside the
  // submit callback — otherwise typing "web" and picking "webSearch" would
  // write the fragment "web" as the rule.
  // 子の TextInput が先に Enter を受け取るため、選択中の候補を送信コールバック内で確定する。
  // そうしないと「web」と入力して「webSearch」を選んでも、未補完の「web」がルールとして保存される。
  // 【補足】useRef に毎回最新の completion を入れ、handleSubmit からは ref 経由で読む。
  // こうすると handleSubmit の依存配列に completion を入れずに済み、かつ古い値（stale closure）を読まない。
  const completionRef = useRef(completion);
  completionRef.current = completion;

  const handleSubmit = useCallback(
    (value: string) => {
      const completionSnapshot = completionRef.current;
      const activeIdx = completionSnapshot.activeSuggestionIndex;
      const picked =
        activeIdx >= 0 && activeIdx < completionSnapshot.suggestions.length
          ? completionSnapshot.suggestions[activeIdx].value
          : value;
      const trimmedValue = picked.trim();
      if (trimmedValue.length === 0) {
        return;
      }
      // Check for duplicate
      // 重複するルールがないか調べる。
      if (existingRuleStrings.has(trimmedValue)) {
        setDuplicateWarning(`Rule already exists: ${trimmedValue}`);
        return;
      }
      setDuplicateWarning(null);
      const ruleValue = permissionRuleValueFromString(trimmedValue);
      onSubmit(ruleValue, ruleBehavior);
    },
    [onSubmit, ruleBehavior, existingRuleStrings],
  );

  // Filter suggestions based on current input
  // 現在の入力に合わせて候補を絞り込む。
  useEffect(() => {
    const input = buffer.text.trim();
    // Don't show suggestions when input is empty or after '(' (specifier phase)
    // 空欄のときや、開き括弧を入力してツールの条件を指定しているときは、ツール名の候補を出さない。
    if (input.length === 0 || input.indexOf('(') >= 0) {
      completion.setSuggestions([]);
      completion.setActiveSuggestionIndex(-1);
      return;
    }

    const lower = input.toLowerCase();
    // 【補足】候補の絞り込み条件（いずれかに当てはまれば候補）: 前方一致 / 大文字の頭文字一致 / 部分一致。
    // アルファベット順に並べて最大 8 件まで表示する。
    const filtered: Suggestion[] = allToolNames
      .filter((name) => {
        // Case-insensitive prefix match
        // 大文字・小文字を区別せずに前方一致を調べる。
        if (name.toLowerCase().startsWith(lower)) return true;
        // Camel-case initials match (e.g. "rf" matches "ReadFile")
        // キャメルケースの各単語の頭文字で照合する。
        // たとえば「rf」は「ReadFile」に一致する。
        const initials = name.replace(/[^A-Z]/g, '').toLowerCase();
        if (initials.startsWith(lower)) return true;
        // Substring match
        // 文字列の途中で一致するかを調べる。
        if (name.toLowerCase().includes(lower)) return true;
        return false;
      })
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 8)
      .map((name) => ({ label: name, value: name }));

    completion.setSuggestions(filtered);
    completion.setActiveSuggestionIndex(-1);
    // The completion object is rebuilt every render, so depending on it would
    // re-run this on every keystroke whether or not the input changed.
    // 補完状態のオブジェクトは描画のたびに作り直される。
    // その参照を依存値にすると、入力内容が変わっていなくても打鍵ごとにこの処理をやり直してしまう。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buffer.text, allToolNames]);

  // Keyboard: ↑↓ navigate suggestions, Tab completes
  // 上下キーで候補を移動し、Tab で補完する。
  useKeypress(
    useCallback(
      (key: Key) => {
        if (completion.suggestions.length === 0) return false;

        if (key.name === 'up') {
          completion.navigateUp();
          return true;
        }
        if (key.name === 'down') {
          completion.navigateDown();
          return true;
        }
        if (key.name === 'tab') {
          const idx = completion.activeSuggestionIndex;
          const targetIdx = idx >= 0 ? idx : 0;
          if (targetIdx < completion.suggestions.length) {
            buffer.setText(completion.suggestions[targetIdx].value);
          }
          return true;
        }
        return false;
      },
      [completion, buffer],
    ),
    { isActive: true },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.ui.active}
      paddingLeft={1}
      paddingRight={1}
    >
      <Box flexDirection="column" marginBottom={1}>
        <Text bold color={theme.ui.active}>
          Add {ruleBehavior} permission rule
        </Text>
      </Box>

      <Box flexDirection="column">
        <Text>
          Permission rules are a tool name, optionally followed by a specifier
          in parentheses.
        </Text>
        <Text>
          e.g., <Text bold>WebFetch</Text> or <Text bold>Bash(ls:*)</Text>
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <InputField
          buffer={buffer}
          placeholder="Enter permission rule…"
          onSubmit={handleSubmit}
          onCancel={onCancel}
        />
      </Box>

      {duplicateWarning && (
        <Box marginTop={1}>
          <Text color={theme.status.warning}>{duplicateWarning}</Text>
        </Box>
      )}

      {completion.suggestions.length > 0 && (
        <Box marginTop={1}>
          <SuggestionsDisplay
            suggestions={completion.suggestions}
            activeIndex={completion.activeSuggestionIndex}
            isLoading={false}
            width={40}
            scrollOffset={completion.visibleStartIndex}
            userInput={buffer.text}
            mode="slash"
          />
        </Box>
      )}

      <Box marginTop={1}>
        <Text dimColor>
          Enter to submit · ↑↓ navigate · Tab to complete · Esc to cancel
        </Text>
      </Box>
    </Box>
  );
}
