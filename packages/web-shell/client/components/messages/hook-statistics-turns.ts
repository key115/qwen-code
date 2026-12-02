import type { Message } from '../../adapters/types';
import { isTurnCallsPrompt } from '../../turnCallsContext';
import type { HookStatisticsTurn } from './hook-statistics-context';

// 【補足】このファイルの役割: 会話メッセージ列を 1 回走査し、「フック統計を表示すべきメッセージ ID」→
// 「そのターンの識別情報（HookStatisticsTurn）」の対応表を作る。
// 呼び出し元: ../MessageList.tsx の hookTurns（useMemo）。ドキュメント表示モード以外でのみ使われる。
// 統計はターンの最後の表示位置（アシスタントの最終応答、またはエラー/キャンセル行）に付ける。

// 【補足】アルゴリズム（状態機械として読むとわかりやすい）:
// 1. ターン開始となるユーザー入力を見つけたら、前のターンを確定（finish）し、head=その入力、target=その入力 ID とする。
// 2. ユーザーのシェル実行（user_shell）は統計対象外のターンなので、前を確定して状態をリセットする。
// 3. ターン中で、バックグラウンド由来でないメッセージのうち
//    - 本文が空でない通常のアシスタント応答 → target をそこへ移す（最後のものが残る）。
//    - アシスタント応答がまだ無い状態でのターンエラー / キャンセル通知 → target をそこへ移す。
// 4. 走査終了時に最後のターンを確定する。
// 戻り値の型 ReadonlyMap は読み取り専用ビューの型（Java の Collections.unmodifiableMap に近いが、実体は通常の Map）。
export function collectHookStatisticsTurns(
  messages: readonly Message[],
  sessionId: string,
): ReadonlyMap<string, HookStatisticsTurn> {
  const turns = new Map<string, HookStatisticsTurn>();
  let head: Message | undefined;
  let target: string | undefined;
  let hasAssistant = false;
  // 【補足】現在のターンを対応表に登録するクロージャ（外側の let 変数を参照する）。
  // recordId は sourceRecordIds の先頭要素。`?.[0]` は配列が undefined なら undefined を返すオプショナルチェーン。
  const finish = () => {
    if (head && target)
      turns.set(target, {
        sessionId,
        promptId: head.promptId,
        recordId: head.sourceRecordIds?.[0],
      });
  };
  for (const message of messages) {
    // 【補足】ターン開始の判定: 他エージェント宛て（agentMessage.sentTo）でないユーザー発言で、
    // かつ isTurnCallsPrompt()（../../turnCallsContext.tsx）がバックグラウンド通知・目標制御などの
    // 自動投入メッセージではないと判定したもの。
    if (
      message.role === 'user' &&
      !message.agentMessage?.sentTo &&
      isTurnCallsPrompt(message.source, message.content)
    ) {
      finish();
      head = message;
      target = message.id;
      hasAssistant = false;
    } else if (message.role === 'user_shell') {
      finish();
      head = undefined;
      target = undefined;
      hasAssistant = false;
    } else if (head && !message.backgroundTurn) {
      if (
        message.role === 'assistant' &&
        !message.agentMessage &&
        !!message.content &&
        message.content.trim()
      ) {
        target = message.id;
        hasAssistant = true;
      } else if (
        !hasAssistant &&
        message.role === 'system' &&
        (message.source === 'turn_error' ||
          message.source === 'prompt_cancelled')
      ) {
        target = message.id;
      }
    }
  }
  finish();
  return turns;
}
