// 【補足】このファイルの役割: 経過時間（ミリ秒）を "42s" / "3m 5s" / "2h 10m" の短い表記に整形する。
// 主な呼び出し元: components/ComposerTaskChips.tsx（実行中タスクの経過時間）、
// components/GoalStatusStrip.tsx、components/workflows/WorkflowRunsPage.tsx など。
// 表記ルール: 1 分未満は秒のみ、1 時間未満は分+秒、1 時間以上は時+分（秒は省略）。
// 負の値は 0 秒として扱う（時計のずれ等で開始時刻が未来になっても "-1s" を出さないため）。
export function formatRuntime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes === 0) return `${seconds}s`;
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  if (hours === 0) return `${minutes}m ${seconds}s`;
  return `${hours}h ${minutes}m`;
}
