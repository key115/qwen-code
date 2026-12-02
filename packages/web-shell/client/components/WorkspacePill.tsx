/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { FolderIcon } from 'lucide-react';
import styles from './WorkspacePill.module.css';

// 【補足】このファイルの役割: ワークスペース名をフォルダアイコン付きの小さなバッジで表示する。
// 呼び出し元: client/components/dialogs/GoalsDialog.tsx と client/components/dialogs/ScheduledTasksDialog.tsx。
// ホバー時にはネイティブの title 属性で cwd の完全なパスを見せる。

interface WorkspacePillProps {
  /** The workspace cwd, shown as the tooltip. （ワークスペースの cwd。ツールチップとして表示される） */
  cwd: string;
  /** Display label (already disambiguated by the caller when needed). （表示ラベル。必要な場合は呼び出し側で重複しないよう区別済み） */
  label: string;
}

/** Compact workspace badge shared by the Goals and Scheduled Tasks pages. （Goals ページと Scheduled Tasks ページで共用するコンパクトなワークスペースバッジ） */
export function WorkspacePill({ cwd, label }: WorkspacePillProps) {
  return (
    <span className={styles.workspacePill} title={cwd}>
      <span className={styles.workspaceIcon} aria-hidden="true">
        <FolderIcon />
      </span>
      <span className={styles.workspaceName}>{label}</span>
    </span>
  );
}
