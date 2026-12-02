/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サイドバーのワークスペースに表示名（別名）を付ける/外すためのダイアログ。
// WebShellSidebar.tsx がワークスペースメニュー（WorkspaceMenu.tsx）の「名前を変更」から開き、
// onSubmit で受け取った名前をデーモンに保存する。空欄で保存すると表示名を消し、フォルダ名表示に戻る。
// 入力検証（長さ・制御文字）はデーモン側の制約を複製しており、保存前にクライアントで弾く。
import { useState } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import { Field, FieldGroup, FieldLabel } from '../ui/field';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { workspaceBasename } from '../../utils/workspace';
import styles from './WebShellSidebar.module.css';

/** Mirrors MAX_WORKSPACE_DISPLAY_NAME_LENGTH in the daemon's registration store. （デーモンの登録ストアにある MAX_WORKSPACE_DISPLAY_NAME_LENGTH と同じ値） */
export const WORKSPACE_DISPLAY_NAME_MAX_LENGTH = 256;

/**
 * Mirrors the daemon's rejection of control characters (code points
 * 0x00–0x1f and 0x7f); a pasted terminal escape would otherwise round-trip
 * to a generic failure on every save.
 *
 * 日本語
 * デーモンが制御文字（コードポイント 0x00〜0x1f と 0x7f）を拒否するのと同じ判定をする。
 * これが無いと、貼り付けられた端末のエスケープシーケンスが保存のたびにサーバーまで往復し、
 * 汎用的なエラーになってしまう。
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

// 【補足】表示名が制御文字を含まなければ有効（このダイアログ内の入力検証で使う。export はテスト用）。
export function isWorkspaceDisplayNameValid(name: string): boolean {
  return !CONTROL_CHARACTERS.test(name);
}

interface WorkspaceRenameDialogProps {
  workspace: DaemonWorkspaceCapability;
  busy: boolean;
  /** `null` clears the display name so the folder name shows again. （`null` を渡すと表示名を消し、フォルダ名が再び表示される） */
  onSubmit: (displayName: string | null) => void;
  onClose: () => void;
}

export function WorkspaceRenameDialog({
  workspace,
  busy,
  onSubmit,
  onClose,
}: WorkspaceRenameDialogProps) {
  // 【補足】unchanged = 既存の表示名から変わっていない、invalid = 制御文字を含む。どちらかなら保存ボタンを無効にする。
  // busy（保存中）の間は閉じる操作も入力も受け付けない。
  const { t } = useI18n();
  const [name, setName] = useState(workspace.displayName ?? '');
  const trimmed = name.trim();
  const unchanged = trimmed === (workspace.displayName?.trim() ?? '');
  const invalid = !isWorkspaceDisplayNameValid(trimmed);
  return (
    <DialogShell
      title={t('sidebar.renameWorkspaceTitle')}
      subtitle={workspace.cwd}
      size="sm"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        className={styles.confirmContent}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || unchanged || invalid) return;
          onSubmit(trimmed === '' ? null : trimmed);
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="workspace-display-name">
              {t('sidebar.workspaceNamePrompt')}
            </FieldLabel>
            <Input
              id="workspace-display-name"
              value={name}
              autoFocus
              maxLength={WORKSPACE_DISPLAY_NAME_MAX_LENGTH}
              placeholder={workspaceBasename(workspace.cwd)}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        </FieldGroup>
        <p
          className={styles.confirmDescription}
          role={invalid ? 'alert' : undefined}
        >
          {invalid
            ? t('sidebar.workspaceNameInvalid')
            : t('sidebar.workspaceNameHint')}
        </p>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onClose}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={busy || unchanged || invalid}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
