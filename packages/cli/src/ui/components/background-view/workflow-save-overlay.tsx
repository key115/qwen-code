/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview P7b-A3: the "save this run as a reusable workflow" overlay
 * shown inside the `/workflows` detail view. The user names the workflow,
 * toggles project/user scope, and the run's verbatim script is written to
 * `.qwen/workflows/<name>.js`. A name collision prompts for overwrite.
 *
 * Self-contained: it owns a single `useKeypress` (a minimal inline name
 * editor — workflow names are short kebab-case strings, so the full readline
 * machinery of `TextInput` is unnecessary and would fight this overlay for
 * keys). The parent dialog yields all keys to this overlay while it is active.
 *
 * 日本語
 * P7b-A3: `/workflows` の詳細ビュー内に表示する「この実行を再利用可能なワークフローとして保存」
 * オーバーレイ。ユーザーがワークフロー名を入力し、project/user のスコープを切り替えると、
 * その実行のスクリプトがそのまま `.qwen/workflows/<name>.js` に書き出される。
 * 名前が衝突した場合は上書きするかを確認する。
 *
 * 自己完結型: `useKeypress` を 1 つだけ持つ（最小限のインライン名前エディタ。ワークフロー名は
 * 短い kebab-case の文字列なので `TextInput` の完全な readline 機構は不要で、むしろこの
 * オーバーレイとキー入力を奪い合ってしまう）。親ダイアログは、このオーバーレイが有効な間は
 * すべてのキー入力をこちらに譲る。
 */

// 【補足】このファイルの役割: 完了したワークフロー実行のスクリプトを保存するための小さな入力 UI。
// 呼び出し元は packages/cli/src/ui/components/background-view/BackgroundTasksDialog.tsx
// （ワークフロー詳細ビューで保存操作をしたときに表示）。実際のファイル書き込み・名前検証は
// packages/core/src/agents/runtime/workflow-saved.ts の saveWorkflowScript() /
// validateWorkflowName() が行う（user スコープは ~/.qwen/workflows/<name>.js に保存）。
// 状態遷移: edit →(Enter)→ saving → saved / overwrite（既存あり）/ error、
// overwrite →(Enter/y)→ saving（上書き保存）、その他のキーで edit に戻る。

import type React from 'react';
import { useState } from 'react';
import { Box, Text } from 'ink';
import {
  type Config,
  type SavedWorkflowScope,
  saveWorkflowScript,
  validateWorkflowName,
} from '@qwen-code/qwen-code-core';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';
import { theme } from '../../semantic-colors.js';
import { t } from '../../../i18n/index.js';

interface WorkflowSaveOverlayProps {
  /** The completed run's script source; written verbatim on save. （完了した実行のスクリプトソース。保存時にそのまま書き出される） */
  script: string;
  /** Pre-fill the name field (e.g. from the run's `meta.name`). （名前欄の初期値。例: 実行の `meta.name` から） */
  initialName?: string;
  config: Config;
  isActive: boolean;
  /** Closes the overlay; `savedName` is set only on a successful save. （オーバーレイを閉じる。`savedName` は保存成功時のみ渡される） */
  onClose: (savedName?: string) => void;
}

// 【補足】オーバーレイの画面状態。文字列リテラルのユニオン型（Java の enum に相当する使い方）。
//   edit: 名前・スコープを編集中 / overwrite: 同名ファイルがあり上書き確認中 /
//   saving: 書き込み中 / saved: 保存完了 / error: 名前不正などのエラー表示中
type Phase = 'edit' | 'overwrite' | 'saving' | 'saved' | 'error';

export const WorkflowSaveOverlay: React.FC<WorkflowSaveOverlayProps> = ({
  script,
  initialName = '',
  config,
  isActive,
  onClose,
}) => {
  const [name, setName] = useState(initialName);
  const [scope, setScope] = useState<SavedWorkflowScope>('project');
  const [phase, setPhase] = useState<Phase>('edit');
  const [message, setMessage] = useState<string>('');

  // Live (non-blocking) name validation, shown under the field while editing.
  // 入力中にリアルタイムで行う（保存を妨げない）名前の検証。編集中は入力欄の下に表示する。
  const liveNameError = name.length > 0 ? validateWorkflowName(name) : null;

  // 【補足】保存処理本体。saveWorkflowScript は想定内の失敗（名前不正・空スクリプト・既存ファイル）を
  // 例外ではなく status 付きの結果オブジェクト（判別可能なユニオン型）で返すので、switch で画面状態に
  // 振り分ける。シンボリックリンクや I/O エラーなど想定外の失敗は例外になるため catch でエラー表示にする。
  // 'exists' のときは overwrite フェーズに移り、ユーザーが確認したら doSave(true) で再試行する。
  const doSave = async (overwrite: boolean) => {
    setPhase('saving');
    try {
      const result = await saveWorkflowScript(config, {
        name,
        scope,
        script,
        overwrite,
      });
      switch (result.status) {
        case 'saved':
          setMessage(result.path);
          setPhase('saved');
          break;
        case 'exists':
          setMessage(result.path);
          setPhase('overwrite');
          break;
        case 'invalid-name':
        case 'empty-script':
          setMessage(result.error);
          setPhase('error');
          break;
        default:
          break;
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
      setPhase('error');
    }
  };

  useKeypress(
    (key: Key) => {
      if (phase === 'saving') return; // ignore keystrokes mid-write （書き込み中のキー入力は無視する）

      if (phase === 'saved') {
        onClose(name); // any key dismisses; tell the parent what was saved （どのキーでも閉じ、保存した名前を親に伝える）
        return;
      }
      if (phase === 'error') {
        setPhase('edit'); // any key returns to editing to fix the name （どのキーでも編集に戻り、名前を直せるようにする）
        setMessage('');
        return;
      }
      if (phase === 'overwrite') {
        if (key.name === 'return' || key.sequence === 'y') {
          void doSave(true);
          return;
        }
        setPhase('edit'); // Esc / n / anything else backs out （Esc / n / その他のキーは上書きを取りやめる）
        return;
      }

      // phase === 'edit'
      // （ここに来るのは編集フェーズのとき）
      if (key.name === 'escape') {
        onClose();
        return;
      }
      if (key.name === 'return') {
        const err = !name
          ? 'Workflow name is required.'
          : validateWorkflowName(name);
        if (err) {
          setMessage(err);
          setPhase('error');
          return;
        }
        void doSave(false);
        return;
      }
      if (key.name === 'tab') {
        setScope((s) => (s === 'project' ? 'user' : 'project'));
        return;
      }
      if (key.name === 'backspace' || key.name === 'delete') {
        setName((n) => n.slice(0, -1));
        return;
      }
      if (key.ctrl && key.name === 'u') {
        setName('');
        return;
      }
      // Printable single char → append. Out-of-range chars are accepted but
      // surface the live validation hint; submission re-validates.
      // 表示可能な 1 文字なら末尾に追加する。使用できない文字も受け付けるが、
      // リアルタイム検証のヒントが表示され、送信（Enter）時に再検証される。
      if (
        !key.ctrl &&
        !key.meta &&
        key.sequence.length === 1 &&
        key.sequence >= ' '
      ) {
        setName((n) => n + key.sequence);
      }
    },
    { isActive },
  );

  return (
    <Box flexDirection="column" marginTop={1} paddingX={1}>
      <Text bold color={theme.text.accent}>
        {t('Save workflow')}
      </Text>

      {phase === 'overwrite' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.status.warning}>
            {t('{{name}}.js already exists in {{scope}} scope.', {
              name,
              scope,
            })}
          </Text>
          <Text color={theme.text.secondary}>
            {t('Overwrite? Enter / y to confirm · any other key cancels')}
          </Text>
        </Box>
      ) : phase === 'saved' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.status.success}>
            {t('Saved to {{path}}', { path: message })}
          </Text>
          <Text color={theme.text.secondary}>
            {t('Available as /{{name}} on the next session · press any key', {
              name,
            })}
          </Text>
        </Box>
      ) : phase === 'error' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.status.error}>{message}</Text>
          <Text color={theme.text.secondary}>
            {t('Press any key to edit the name')}
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            {t('name')}
            {'  : '}
            {name}
            <Text color={theme.text.accent}>{'█'}</Text>
            {!name && (
              <Text color={theme.text.secondary}>{t('(type a name)')}</Text>
            )}
          </Text>
          <Text>
            {t('scope')}
            {' : '}
            <Text
              bold={scope === 'project'}
              color={
                scope === 'project' ? theme.text.accent : theme.text.secondary
              }
            >
              {t('project')}
            </Text>
            {'   '}
            <Text
              bold={scope === 'user'}
              color={
                scope === 'user' ? theme.text.accent : theme.text.secondary
              }
            >
              {t('user')}
            </Text>
          </Text>
          {liveNameError && (
            <Text color={theme.status.error}>{liveNameError}</Text>
          )}
          <Text color={theme.text.secondary}>
            {t('Enter save · Tab scope · Esc cancel')}
          </Text>
        </Box>
      )}
    </Box>
  );
};
