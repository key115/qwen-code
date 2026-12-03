// 【補足】このファイルの役割: 会話履歴に出る「モデル切り替え」のシステムメッセージを間引く。
// モデルを切り替えると "Model switched: xxx" という状態メッセージと、まとめ（summary）メッセージの
// 両方が出ることがあり、そのまま表示すると重複して見づらい。そこで:
// 1. まとめメッセージがあるモデルについては、同じモデルの "Model switched:" 状態メッセージを除く。
// 2. 会話の先頭に並ぶモデル切り替えメッセージ（本文がまだ始まる前のもの）を除く。
// 主な呼び出し元: App.tsx（表示用メッセージ一覧の加工）。
import type { Message, SystemMessage } from '../adapters/types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// 【補足】"Model switched: qwen3(openai)" のような文から、末尾の "(authType)" を除いたモデル名を取り出す。
// 該当しない文なら null。
export function parseModelSwitchStatusModel(content: string): string | null {
  const prefix = 'Model switched: ';
  if (!content.startsWith(prefix)) return null;
  const rawModel = content.slice(prefix.length).trim();
  return rawModel.replace(/\([^()]+\)$/, '');
}

export function isModelSwitchSummaryMessage(
  message: Message,
): message is SystemMessage {
  return (
    message.role === 'system' &&
    message.variant === 'info' &&
    message.source === 'model_switch_summary'
  );
}

function getModelSwitchSummaryMessageModel(message: Message): string | null {
  if (!isModelSwitchSummaryMessage(message) || !isRecord(message.data)) {
    return null;
  }
  const modelId = message.data['modelId'];
  return typeof modelId === 'string' && modelId ? modelId : null;
}

// 【補足】まず全メッセージを走査してまとめメッセージに現れるモデル名を Set に集め、
// 次にそのモデルの "Model switched:" 状態メッセージを除外する（2 パス処理）。
function filterDuplicateModelSwitchMessages(
  messages: readonly Message[],
): Message[] {
  const summarizedModels = new Set<string>();
  for (const message of messages) {
    if (!isModelSwitchSummaryMessage(message)) continue;
    const model = getModelSwitchSummaryMessageModel(message);
    if (model) summarizedModels.add(model);
  }
  if (summarizedModels.size === 0) return [...messages];
  return messages.filter((message) => {
    if (message.role !== 'system' || message.variant !== 'info') return true;
    const statusModel = parseModelSwitchStatusModel(message.content);
    return !statusModel || !summarizedModels.has(statusModel);
  });
}

function isModelSwitchMessage(message: Message): boolean {
  if (message.role !== 'system' || message.variant !== 'info') return false;
  return (
    parseModelSwitchStatusModel(message.content) !== null ||
    isModelSwitchSummaryMessage(message)
  );
}

// 【補足】最初の「モデル切り替え以外」のメッセージより前を切り捨てる。
// 全部がモデル切り替えなら空配列を返す（新規セッションに切り替え通知だけが表示されるのを防ぐ）。
function filterLeadingModelSwitchMessages(
  messages: readonly Message[],
): Message[] {
  const firstContentIndex = messages.findIndex(
    (message) => !isModelSwitchMessage(message),
  );
  return firstContentIndex < 0 ? [] : messages.slice(firstContentIndex);
}

export function filterModelSwitchMessages(
  messages: readonly Message[],
): Message[] {
  return filterLeadingModelSwitchMessages(
    filterDuplicateModelSwitchMessages(messages),
  );
}
