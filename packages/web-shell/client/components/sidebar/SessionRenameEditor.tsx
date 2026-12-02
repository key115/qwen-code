/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サイドバーのセッション行に表示する「名前変更」用のインライン入力欄。
// WebShellSidebar.tsx がセッション行の編集中にこのコンポーネントを描画する。
// Enter（フォーム送信）で onCommit、Escape またはフォーカス喪失（blur）で onCancel を呼ぶ。
import { useState } from 'react';
import { useI18n } from '../../i18n';
import styles from './WebShellSidebar.module.css';

export interface SessionRenameEditorProps {
  label: string;
  /** Restores an in-progress draft after the row moves or remounts. （行が移動・再マウントされた後に、編集途中の下書きを復元するための初期値） */
  initialName?: string;
  /** Records the draft outside the editor so a remount cannot lose it. （再マウントで消えないよう、下書きをエディタ外部に記録するコールバック） */
  onDraftChange?: (displayName: string) => void;
  onCommit: (displayName: string) => void;
  onCancel: () => void;
}

/**
 * Keeps the draft local to the input. Lifting it into WebShellSidebar made
 * every keystroke rebuild the whole (fully expanded) session list, because
 * the row renderer depends on the sidebar's editing state.
 *
 * 日本語
 * 下書きは入力欄のローカル状態に保持する。以前は WebShellSidebar に持ち上げて（lift して）いたが、
 * 行の描画関数がサイドバーの編集状態に依存しているため、1 文字入力するごとに
 * （全展開された）セッション一覧全体が再構築されてしまっていた。
 * 【補足】ただし行の移動・再マウントで下書きが失われないよう、onDraftChange で外部にも記録し、
 * initialName で復元できるようにしている。
 */
export function SessionRenameEditor({
  label,
  initialName,
  onDraftChange,
  onCommit,
  onCancel,
}: SessionRenameEditorProps) {
  const { t } = useI18n();
  const [name, setName] = useState(initialName ?? label);
  // 【補足】クリック・キー入力・ダブルクリックを stopPropagation で親（セッション行）へ伝播させない。
  // 伝播すると行の選択（セッションを開く）や、ダブルクリックでの編集開始などが誤発火するため。
  // maxLength={256} は表示名の長さ上限。
  return (
    <form
      className={styles.renameForm}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onSubmit={(event) => {
        event.preventDefault();
        onCommit(name);
      }}
    >
      <input
        autoFocus
        aria-label={`${t('sidebar.rename')}: ${label}`}
        className={styles.renameInput}
        maxLength={256}
        value={name}
        onChange={(event) => {
          setName(event.target.value);
          onDraftChange?.(event.target.value);
        }}
        onBlur={onCancel}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
        }}
      />
    </form>
  );
}
