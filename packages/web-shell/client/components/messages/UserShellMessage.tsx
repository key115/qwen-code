// 【補足】このファイルの役割: ユーザー自身が実行したシェルコマンド（トランスクリプト上の 'user_shell' ブロック）
// を、コマンド名と出力のペアとして表示するメッセージコンポーネント。
// 呼び出し元: components/MessageItem.tsx（メッセージ種別ごとの振り分け）。
// エージェントのツールとしてのシェル実行（run_shell_command）は ToolGroup.tsx 側で別に描画される。
import { memo } from 'react';
import { useI18n } from '../../i18n';
import styles from './UserShellMessage.module.css';

interface UserShellMessageProps {
  command: string;
  output: string;
}

// 【補足】memo() で包むと props（command/output）が変わらない限り再描画を省略する（React の最適化）。
// 関数に名前（UserShellMessage）を付けているのは React DevTools 上で表示名を出すため。
// command・output が空文字の場合はその部分を描画しない（`&&` による条件付き描画）。
export const UserShellMessage = memo(function UserShellMessage({
  command,
  output,
}: UserShellMessageProps) {
  const { t } = useI18n();

  return (
    <div className={styles.message}>
      <div className={styles.header}>
        <span className={styles.status}>✓</span>
        <span className={styles.name}>{t('shell.command')}</span>
        {command && <span className={styles.command}>{command}</span>}
      </div>
      {output && <pre className={styles.output}>{output}</pre>}
    </div>
  );
});
