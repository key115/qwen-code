// 【補足】このファイルの役割: サイドバー内のセクション見出し（例: 「プロジェクト」「アクティビティ」）を描画する
// 小さな共通コンポーネント。WebShellSidebar.tsx と ActivityView.tsx から使われる。
// - onToggle を渡すと折りたたみボタン（aria-expanded とシェブロン矢印付き）、渡さなければ単なる <h3> 見出しになる。
// - action には右側に置く操作ボタン群（ReactNode = 任意の描画可能要素）を渡せる。
import type { ReactNode } from 'react';
import styles from './WebShellSidebar.module.css';

export function SidebarSectionHeader({
  label,
  expanded,
  onToggle,
  action,
}: {
  label: string;
  expanded?: boolean;
  onToggle?: () => void;
  action?: ReactNode;
}) {
  return (
    <div className={`relative ${styles.projectsHeader}`}>
      {onToggle ? (
        <button
          className={styles.projectsHeaderToggle}
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <span>{label}</span>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {expanded ? <path d="m6 9 6 6 6-6" /> : <path d="m9 6 6 6-6 6" />}
          </svg>
        </button>
      ) : (
        <h3
          className={styles.projectsHeaderToggle}
          style={{ margin: 0, cursor: 'default' }}
        >
          {label}
        </h3>
      )}
      {action && <div className={styles.workspaceHeaderActions}>{action}</div>}
    </div>
  );
}
