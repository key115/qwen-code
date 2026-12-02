/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionGroupPresetColor } from '@qwen-code/sdk/daemon';
import styles from './ChatEditor.module.css';
import accentStyles from './WorkspaceAccent.module.css';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

// 【補足】このファイルの役割: 入力欄（composer）のツールバーに表示する「どのワークスペース宛てか」を示す
// 小さなチップ。呼び出し元は client/components/ChatEditor.tsx（ツールバーの `workspace` アクション）。
// 色分けには WorkspaceAccent.module.css のプリセット色クラスを使う。

// 【補足】チップ内に表示するフォルダのインライン SVG アイコン。
function WorkspaceFolderIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2h7A1.5 1.5 0 0 1 19 8.5v8A1.5 1.5 0 0 1 17.5 18h-13A1.5 1.5 0 0 1 3 16.5Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A compact, non-interactive chip naming the workspace a split-view pane's
 * session belongs to. Mirrors {@link GitBranchIndicator}; both sit in the
 * composer toolbar. Shown only on a multi-workspace daemon (the pane composer
 * opts into the `workspace` toolbar action) so it's clear which workspace a
 * message goes to. The full cwd stays in a hover tooltip — matching the git
 * branch chip — so it's still discoverable once the name ellipsizes or
 * collapses to an icon on a narrow (split-screen / mobile) composer.
 *
 * A stable per-workspace `color` (same palette as the pane header and the
 * sidebar session-group dots) tints the folder icon and the chip background, so
 * the chip stays distinguishable from other panes' chips even in the icon-only
 * compact state — where every workspace would otherwise show the same folder.
 *
 * 日本語
 * 分割ビュー（split view）の各ペインのセッションがどのワークスペースに属するかを示す、
 * 操作できない小さなチップ。{@link GitBranchIndicator} と対になる表示で、どちらも入力欄の
 * ツールバーに並ぶ。複数ワークスペースを扱うデーモンでのみ表示され（ペインの入力欄が `workspace`
 * ツールバーアクションを有効にする）、メッセージがどのワークスペースに送られるかを明確にする。
 * cwd の完全なパスは（git ブランチのチップと同様に）ホバー時のツールチップに出すので、
 * 名前が省略表示（…）になったり、狭い入力欄（画面分割・モバイル）でアイコンだけに縮んだりしても確認できる。
 *
 * ワークスペースごとに固定の `color`（ペインヘッダーやサイドバーのセッショングループの点と同じパレット）で
 * フォルダアイコンとチップ背景を色付けする。これにより、アイコンだけのコンパクト表示でも
 * 他のペインのチップと見分けられる（色が無ければどのワークスペースも同じフォルダに見えてしまう）。
 *
 * 【補足】引数: name=表示名、title=ツールチップに出す完全な cwd、ariaLabel=読み上げ用ラベル、
 * color=アクセント色（任意）、compact=アイコンのみ表示にするか。
 */
export function WorkspaceIndicator({
  name,
  title,
  ariaLabel,
  color,
  compact = false,
}: {
  name: string;
  title: string;
  ariaLabel: string;
  color?: DaemonSessionGroupPresetColor;
  compact?: boolean;
}) {
  // 【補足】条件付きのクラス名を配列に並べ、filter(Boolean) で空文字を除いてから空白で連結する定番パターン。
  const className = [
    styles.workspaceChip,
    compact ? styles.workspaceChipCompact : '',
    color ? accentStyles[color] : '',
    color ? styles.workspaceChipAccented : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <output
            className={className}
            aria-label={ariaLabel}
            data-web-shell-workspace
            data-web-shell-workspace-title={title}
          >
            <span className={styles.workspaceChipIcon}>
              <WorkspaceFolderIcon />
            </span>
            <span className={styles.workspaceChipText}>{name}</span>
          </output>
        </TooltipTrigger>
        <TooltipContent side="top">{title}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
