import { describe, expect, it } from 'vitest';
import type { Message } from '../adapters/types';
import { filterModelSwitchMessages } from './modelSwitchMessages';

// 【補足】このファイルの役割: utils/modelSwitchMessages.ts の filterModelSwitchMessages() のテスト。
// モデルを切り替えると、システムメッセージが 2 種類届くことがある:
//   (a) 要約メッセージ（source: 'model_switch_summary'、data.modelId 付き）
//   (b) SDK が出す状態通知テキスト "Model switched: <model>(<authType>)"
// filterModelSwitchMessages は App.tsx でトランスクリプト表示前に呼ばれ、
//   1. 会話開始前（まだユーザー発言等がない）の切り替え通知を隠す
//   2. 要約で同じモデルが報告済みなら (b) の重複ノイズを消す
// という整形をする。下の 3 つのヘルパーはそれぞれ (a)(b) と通常のユーザー発言を作るテスト用ファクトリー。

// 【補足】(a) 要約メッセージを作る。
function modelSwitchSummary(id: string, modelId: string): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    content: `AuthType: openai\nUsing model: ${modelId}`,
    source: 'model_switch_summary',
    data: { modelId },
    timestamp: 1,
  };
}

// 【補足】(b) SDK の状態通知テキストを作る（末尾の "(openai)" は認証種別で、比較時に除去される）。
function modelSwitchStatus(id: string, modelId: string): Message {
  return {
    id,
    role: 'system',
    variant: 'info',
    content: `Model switched: ${modelId}(openai)`,
    timestamp: 2,
  };
}

function userMessage(id: string): Message {
  return {
    id,
    role: 'user',
    content: 'hello',
    timestamp: 3,
  };
}

describe('filterModelSwitchMessages', () => {
  // 【補足】新規セッション冒頭の切り替え通知は「初期設定の表示」でしかないので隠す。
  it('hides model switch messages at the start of a new session', () => {
    expect(
      filterModelSwitchMessages([
        modelSwitchSummary('summary', 'qwen-plus'),
        userMessage('user'),
      ]),
    ).toEqual([userMessage('user')]);
  });

  // 【補足】会話の途中で切り替えた場合は、ユーザーにとって意味のある情報なので残す。
  it('keeps model switch messages after conversation content exists', () => {
    const messages = [
      userMessage('user'),
      modelSwitchSummary('summary', 'qwen-plus'),
    ];
    expect(filterModelSwitchMessages(messages)).toEqual(messages);
  });

  // 【補足】同じモデル（qwen-plus）の要約があれば SDK の状態通知は重複として除去され、
  // さらに両方とも先頭にあるので要約も隠れ、ユーザー発言だけが残る。
  it('deduplicates SDK status noise covered by a summary message', () => {
    expect(
      filterModelSwitchMessages([
        modelSwitchStatus('status', 'qwen-plus'),
        modelSwitchSummary('summary', 'qwen-plus'),
        userMessage('user'),
      ]),
    ).toEqual([userMessage('user')]);
  });
});
