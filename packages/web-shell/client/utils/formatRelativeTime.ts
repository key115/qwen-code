import type { useI18n } from '../i18n';

// 【補足】このファイルの役割: ISO 形式の日時を「たった今」「5 分前」「3 日前」のような
// 相対時刻の文字列に変換する（文言は i18n の翻訳関数 t で多言語化）。
// 主な呼び出し元: components/dialogs/SessionRow.tsx、components/SessionOverviewPanel.tsx、
// components/workspaces/WorkspacesOverviewPanel.tsx など一覧表示。
// 7 日以上前は相対表記をやめ、ブラウザのロケールに従った日付表示に切り替える。

// 【補足】useI18n フックが返すオブジェクトの t プロパティの型を取り出している。
// `ReturnType<typeof f>['t']` は「関数 f の戻り値型の t プロパティの型」という型演算。
type Translate = ReturnType<typeof useI18n>['t'];

export function formatRelativeTime(iso: string, t: Translate): string {
  const timestamp = Date.parse(iso);
  // 【補足】日時として解釈できない文字列（Date.parse が NaN）なら何も表示しない。
  if (!Number.isFinite(timestamp)) return '';
  const diff = Date.now() - timestamp;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t('time.justNow');
  if (mins < 60) return t('time.minutesAgo', { count: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('time.hoursAgo', { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t('time.daysAgo', { count: days });
  return new Date(timestamp).toLocaleDateString();
}
