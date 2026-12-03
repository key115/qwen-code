/**
 * Precise timestamp for hover details: a session from the current calendar
 * day shows the local wall-clock time `HH:mm:ss`; anything older shows the
 * calendar date `yyyy-MM-dd`. Calendar days — not elapsed milliseconds — so
 * yesterday 08:01 can never masquerade as today 08:01 across midnight.
 *
 * 日本語
 * ホバー時の詳細表示用の正確なタイムスタンプ。今日（ローカル時刻の暦日）のセッションなら
 * `HH:mm:ss` の時刻を、それより前なら `yyyy-MM-dd` の日付を表示する。
 * 判定は経過ミリ秒ではなく「暦日が同じか」で行うので、日付をまたいだときに
 * 昨日の 08:01 が今日の 08:01 に見えてしまうことはない。
 * 【補足】now 引数はテストで現在時刻を固定するためのもの（既定値は Date.now()）。
 * 主な呼び出し元: components/sidebar/WebShellSidebar.tsx、components/sidebar/WorkspaceSection.tsx 等。
 */
export function formatDateTime(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (date.toDateString() === new Date(now).toDateString()) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
      date.getSeconds(),
    )}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}`;
}
