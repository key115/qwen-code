// 【補足】このファイルの役割: 1 ターン（ユーザー入力からエージェント応答完了まで）の所要時間を
// 「12s」「3m 5s」のような短い表記に整形する。
// 呼び出し元: components/MessageList.tsx、components/messages/SystemMessage.tsx。
// ミリ秒は切り上げで秒にする（0.2 秒でも 1s と表示）。負の値は 0 として扱う。
export function formatTurnDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  return `${minutes}m ${seconds}s`;
}
