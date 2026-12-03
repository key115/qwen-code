// 【補足】このファイルの役割: ユーザーが手で入力したのではなく、スケジュール（cron）や
// ループ（/loop）によって自動投入されたプロンプトを判別するヘルパー。
// 主な呼び出し元: components/MessageList.tsx、components/messages/UserMessage.tsx、
// utils/taskActivity.ts（自動投入メッセージを専用の見た目で表示するため）。

// 【補足】戻り値型 `source is 'cron' | 'loop'` は TypeScript の「型ガード（type guard）」。
// true が返った分岐内では、コンパイラが source を 'cron' | 'loop' に絞り込んで扱う
// （Java の instanceof 後のキャスト不要化に近い）。
export function isAutomaticTriggerSource(
  source?: string,
): source is 'cron' | 'loop' {
  return source === 'cron' || source === 'loop';
}

// 【補足】自動投入メッセージの本文が「中身のない定型ラベル」だけかを判定する。
// true のときは UI 側で本文表示を省略し、「自動実行された」ことだけを示す。
export function isDetailFreeAutomaticEcho(content: string): boolean {
  // Unknown shapes keep their full display text; only echo-only runtime labels are suppressed.
  // 形が分からない本文は全文をそのまま表示し、ランタイムが付けるだけの定型ラベル
  // （例: "Autonomous loop tick"、"Loop tick — loop.md temporarily unavailable"）だけを非表示にする。
  return /^(Autonomous loop tick|Loop tick — tasks from (project|home) loop\.md|Loop tick — loop\.md temporarily unavailable)$/.test(
    content.trim(),
  );
}
