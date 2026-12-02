import { CircleXIcon } from 'lucide-react';
import styles from './ToolChrome.module.css';
import { useI18n } from '../../../i18n';
// 【補足】このファイルの役割: ツール呼び出し表示で共通に使う小さな部品と時間整形関数の置き場。
// - StatusIcon: 失敗系ステータスのときだけ×アイコンを出す
// - formatElapsed / formatDurationMs / formatLiveElapsed: 経過時間を "12s" / "1m 5s" 形式に整形
// - 呼び出し元: messages/ToolGroup.tsx、tools/SubAgentPanel.tsx、tools/ParallelAgentsGroup.tsx、
//   tools/ShellToolOutput.tsx、artifacts/TurnCallsPanel.tsx など。
// 下の export { ... } from は toolFormatting.ts の関数を再エクスポート（re-export）して、
// 呼び出し側がこのファイルだけ import すれば済むようにしている。
export {
  formatToolDisplayName,
  localizeToolDisplayName,
  truncateText,
} from '../toolFormatting';

// 【補足】成功・実行中は何も出さず（スピナー等は別コンポーネントが担当）、失敗/エラー/キャンセル
// （英米両方の綴り 'cancelled' / 'canceled' を許容）のときだけアクセシブルな×アイコンを返す。
export function StatusIcon({ status }: { status: string }) {
  const { t } = useI18n();
  switch (status) {
    case 'completed':
    case 'success':
      return null;
    case 'failed':
    case 'error':
    case 'cancelled':
    case 'canceled':
      return (
        <span
          className={`${styles.icon} ${styles.iconError}`}
          role="img"
          aria-label={t('tool.status.failed')}
          title={t('tool.status.failed')}
        >
          <CircleXIcon size={14} strokeWidth={1.25} aria-hidden="true" />
        </span>
      );
    case 'in_progress':
    case 'running':
      return null;
    default:
      return null;
  }
}

// 【補足】開始・終了時刻（エポックミリ秒）から経過時間を整形する。end 未指定なら現在時刻まで。
// 3 秒未満は表示がちらつくだけなので空文字を返す。
export function formatElapsed(start?: number, end?: number): string {
  if (!start) return '';
  const seconds = Math.round(((end || Date.now()) - start) / 1000);
  if (seconds < 3) return '';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}

// 【補足】所要時間（ミリ秒）を整形する。0 / undefined は空文字。formatElapsed と違い 3 秒未満も表示する。
export function formatDurationMs(ms?: number): string {
  if (!ms) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}

// 【補足】実行中の経過時間表示用。切り上げ（ceil）かつ最低 1 秒にして "0s" を出さない。
// 端数秒が 0 のときは "2m" のように分だけを表示する。
export function formatLiveElapsed(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return remainingSeconds > 0
    ? `${minutes}m ${remainingSeconds}s`
    : `${minutes}m`;
}
