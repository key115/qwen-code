/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 作成ウィザードの最終ステップ（確認と保存）。入力・生成された名前/説明/システムプロンプト/ツール/色を
//   一覧表示し、Enter または s で保存、e で保存後にエディタで開く。
// - 保存は packages/core/src/subagents/subagent-manager.ts の SubagentManager.createSubagent() に委譲し、
//   選んだレベル（project / user）の agents ディレクトリに Markdown ファイルとして書き出される。
// - 表示時に名前の重複（上書き・優先順位）や長すぎる説明/プロンプトを非同期でチェックし、警告として表示する。
// - create/AgentCreationWizard.tsx の renderStepContent() で FINAL ステップのときに描画される。

import { useCallback, useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import type { WizardStepProps } from '../types.js';
import type { SubagentManager } from '@qwen-code/qwen-code-core/subagents/subagent-manager.js';
import type { SubagentConfig } from '@qwen-code/qwen-code-core/subagents/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { theme } from '../../../semantic-colors.js';
import { shouldShowColor, getColorForDisplay } from '../utils.js';
import { useLaunchEditor } from '../../../hooks/useLaunchEditor.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { t } from '../../../../i18n/index.js';

const debugLogger = createDebugLogger('SUBAGENT_CREATION_SUMMARY');

/**
 * Step 6: Final confirmation and actions.
 * （ステップ 6: 最終確認と操作。）
 * 【注意: 実装との差異】「Step 6」は Qwen 生成モードでの番号。手動作成モードではこのステップは 8 番目になる
 * （../utils.ts の getStepKind() 参照）。
 */
export function CreationSummary({
  state,
  onPrevious: _onPrevious,
  onCancel,
  config,
}: WizardStepProps) {
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);

  const launchEditor = useLaunchEditor();

  // 【補足】長い説明・プロンプトを確認画面用に maxLength 文字（末尾 "..." 込み）に切り詰める。
  const truncateText = (text: string, maxLength: number): string => {
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength - 3) + '...';
  };

  // Check for warnings
  // 警告をチェックする。
  // 【補足】useEffect 内で async 関数を定義して呼ぶ（useEffect のコールバック自体は async にできないため）。
  // 名前・説明・プロンプト・保存先が変わるたびに再チェックする。
  useEffect(() => {
    const checkWarnings = async () => {
      if (!config || !state.generatedName) return;

      const allWarnings: string[] = [];

      try {
        // Get project root from config
        // config からプロジェクトルートを取得する。
        // 【注意: 実装との差異】実際に取得しているのはプロジェクトルートではなく SubagentManager。
        const subagentManager = config.getSubagentManager();

        // Check for name conflicts
        // 名前の衝突をチェックする。
        // 【補足】既存エージェントが見つかった場合の警告は 3 通り:
        //   1. 同じレベルに存在 → 上書きされる
        //   2. user に存在し、今回 project に保存 → project 側が優先される
        //   3. project に存在し、今回 user に保存 → 既存（project 側）が優先される
        //   project 以外のレベル（builtin 等）はすべて 'user' 扱いで比較している。
        const isAvailable = await subagentManager.isNameAvailable(
          state.generatedName,
        );
        if (!isAvailable) {
          const existing = await subagentManager.loadSubagent(
            state.generatedName,
          );
          if (existing) {
            const conflictLevel =
              existing.level === 'project' ? 'project' : 'user';
            const targetLevel = state.location;

            if (conflictLevel === targetLevel) {
              allWarnings.push(
                t(
                  'Name "{{name}}" already exists at {{level}} level - will overwrite existing subagent',
                  { name: state.generatedName, level: conflictLevel },
                ),
              );
            } else if (targetLevel === 'project') {
              allWarnings.push(
                t(
                  'Name "{{name}}" exists at user level - project level will take precedence',
                  { name: state.generatedName },
                ),
              );
            } else {
              allWarnings.push(
                t(
                  'Name "{{name}}" exists at project level - existing subagent will take precedence',
                  { name: state.generatedName },
                ),
              );
            }
          }
        }
      } catch (error) {
        // Silently handle errors in warning checks
        // 警告チェック中のエラーは黙って処理する（デバッグログにだけ残し、UI には出さない）。
        debugLogger.warn('Error checking subagent name availability:', error);
      }

      // Check length warnings
      // 長さに関する警告をチェックする（説明は 1000 文字、システムプロンプトは 10000 文字を超えると警告）。
      if (state.generatedDescription.length > 1000) {
        allWarnings.push(
          t('Description is over {{length}} characters', {
            length: state.generatedDescription.length.toString(),
          }),
        );
      }
      if (state.generatedSystemPrompt.length > 10000) {
        allWarnings.push(
          t('System prompt is over {{length}} characters', {
            length: state.generatedSystemPrompt.length.toString(),
          }),
        );
      }

      setWarnings(allWarnings);
    };

    checkWarnings();
  }, [
    config,
    state.generatedName,
    state.generatedDescription,
    state.generatedSystemPrompt,
    state.location,
  ]);

  // If no tools explicitly selected, it means "all tools" for this agent
  // ツールが明示的に選ばれていなければ、このエージェントは「すべてのツール」を使えるという意味になる。
  const toolsDisplay =
    state.selectedTools.length === 0 ? '*' : state.selectedTools.join(', ');

  // Common method to save subagent configuration
  // サブエージェント設定を保存する共通処理（handleSave と handleEdit の両方から使う）。
  // 【補足】戻り値として SubagentManager を返すのは、handleEdit が保存先パスを取得するため。
  const saveSubagent = useCallback(async (): Promise<SubagentManager> => {
    // Create SubagentManager instance
    // SubagentManager のインスタンスを作成する。
    // 【注意: 実装との差異】新規作成ではなく、config が保持する既存インスタンスを取得している。
    if (!config) {
      throw new Error('Configuration not available');
    }
    const subagentManager = config.getSubagentManager();

    // Build subagent configuration
    // サブエージェントの設定オブジェクトを組み立てる。
    const subagentConfig: SubagentConfig = {
      name: state.generatedName,
      description: state.generatedDescription,
      systemPrompt: state.generatedSystemPrompt,
      level: state.location,
      filePath: '', // Will be set by manager （SubagentManager 側で設定される）
      tools: Array.isArray(state.selectedTools)
        ? state.selectedTools
        : undefined,
      color: state.color,
    };

    // Create the subagent
    // サブエージェントを作成する。
    // 【補足】overwrite: true なので、同名ファイルが既にあれば上書きする（上の警告で事前に知らせている）。
    await subagentManager.createSubagent(subagentConfig, {
      level: state.location,
      overwrite: true,
    });

    return subagentManager;
  }, [state, config]);

  // Common method to show success and auto-close
  // 成功を表示して自動で閉じる共通処理。
  const showSuccessAndClose = useCallback(() => {
    setSaveSuccess(true);
    // Auto-close after successful save
    // 保存成功後、2 秒経ったら自動で閉じる。
    // 【補足】onCancel は親（AgentCreationWizard）の handleCancel で、状態をリセットしてダイアログを閉じる。
    setTimeout(() => {
      onCancel();
    }, 2000);
  }, [onCancel]);

  const handleSave = useCallback(async () => {
    setSaveError(null);

    try {
      await saveSubagent();
      showSuccessAndClose();
    } catch (error) {
      setSaveError(
        error instanceof Error ? error.message : 'Unknown error occurred',
      );
    }
  }, [saveSubagent, showSuccessAndClose]);

  const handleEdit = useCallback(async () => {
    // Clear any previous error messages
    // 以前のエラーメッセージを消す。
    setSaveError(null);

    try {
      // Save the subagent to file first using shared logic
      // まず共通処理でサブエージェントをファイルに保存する。
      const subagentManager = await saveSubagent();

      // Get the file path of the created subagent
      // 作成したサブエージェントのファイルパスを取得する。
      const subagentFilePath = subagentManager.getSubagentPath(
        state.generatedName,
        state.location,
      );

      // Launch editor with the actual subagent file
      // 実際のサブエージェントファイルを外部エディタで開く。
      // 【補足】useLaunchEditor（hooks/useLaunchEditor.ts）は設定の preferredEditor を起動し、終了まで待つ。
      await launchEditor(subagentFilePath);

      // Show success UI and auto-close after successful edit
      // 編集が成功したら成功表示をして自動で閉じる。
      showSuccessAndClose();
    } catch (error) {
      setSaveError(
        t('Failed to save and edit subagent: {{error}}', {
          error: error instanceof Error ? error.message : 'Unknown error',
        }),
      );
    }
  }, [
    saveSubagent,
    showSuccessAndClose,
    state.generatedName,
    state.location,
    launchEditor,
  ]);

  // Handle keyboard input
  // キーボード入力を処理する（Enter / s で保存、e で保存して編集）。保存成功後は入力を無視する。
  // 【補足】Esc（前のステップに戻る）は親の AgentCreationWizard が集中管理している。
  useKeypress(
    (key) => {
      if (saveSuccess) return;

      if (key.name === 'return' || key.sequence === 's') {
        handleSave();
        return;
      }

      if (key.sequence === 'e') {
        handleEdit();
        return;
      }
    },
    { isActive: true },
  );

  if (saveSuccess) {
    return (
      <Box flexDirection="column" gap={1}>
        <Box>
          <Text bold color={theme.status.success}>
            {t('✓ Subagent Created Successfully!')}
          </Text>
        </Box>
        <Box>
          <Text>
            {t('Subagent "{{name}}" has been saved to {{level}} level.', {
              name: state.generatedName,
              level: state.location,
            })}
          </Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Box>
          <Text color={theme.text.primary}>{t('Name: ')}</Text>
          <Text color={getColorForDisplay(state.color)}>
            {state.generatedName}
          </Text>
        </Box>

        <Box>
          <Text color={theme.text.primary}>{t('Location: ')}</Text>
          <Text>
            {state.location === 'project'
              ? t('Project Level (.qwen/agents/)')
              : t('User Level (~/.qwen/agents/)')}
          </Text>
        </Box>

        <Box>
          <Text color={theme.text.primary}>{t('Tools: ')}</Text>
          <Text>{toolsDisplay}</Text>
        </Box>

        {shouldShowColor(state.color) && (
          <Box>
            <Text color={theme.text.primary}>{t('Color: ')}</Text>
            <Text color={getColorForDisplay(state.color)}>{state.color}</Text>
          </Box>
        )}

        <Box marginTop={1}>
          <Text color={theme.text.primary}>{t('Description:')}</Text>
        </Box>
        <Box padding={1} paddingBottom={0}>
          <Text wrap="wrap">
            {truncateText(state.generatedDescription, 250)}
          </Text>
        </Box>

        <Box marginTop={1}>
          <Text color={theme.text.primary}>{t('System Prompt:')}</Text>
        </Box>
        <Box padding={1} paddingBottom={0}>
          <Text wrap="wrap">
            {truncateText(state.generatedSystemPrompt, 250)}
          </Text>
        </Box>
      </Box>

      {saveError && (
        <Box flexDirection="column">
          <Text bold color={theme.status.error}>
            {t('✗ Error saving subagent:')}
          </Text>
          <Box flexDirection="column" padding={1} paddingBottom={0}>
            <Text color={theme.status.error} wrap="wrap">
              {saveError}
            </Text>
          </Box>
        </Box>
      )}

      {warnings.length > 0 && (
        <Box flexDirection="column">
          <Text bold color={theme.status.warning}>
            {t('Warnings:')}
          </Text>
          <Box flexDirection="column" padding={1} paddingBottom={0}>
            {warnings.map((warning, index) => (
              <Text key={index} color={theme.status.warning} wrap="wrap">
                • {warning}
              </Text>
            ))}
          </Box>
        </Box>
      )}
    </Box>
  );
}
