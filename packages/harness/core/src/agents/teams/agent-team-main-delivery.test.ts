/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-team-main-delivery.ts のテスト。
//   - enqueueTeammateMessageForMain(): チームメイトからメインエージェント（リーダー）宛てのメッセージを
//     グローバルなコマンドキュー（services/messageQueueManager.ts）に積む処理
//   - deriveTeammateIdleSummary(): チームメイトのトランスクリプトから「アイドル通知」に添える要約を作る処理
// 要約は「直近のターンで、誰に何を SendMessage したか」をリーダーに伝えるためのもの。
import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '../../config/config.js';
import type { Message } from '../../protocol/transcript/message.js';
import { cloneUsage } from '../../protocol/provider/empty-usage.js';
import {
  _resetQueueForTest,
  getCommandQueueSnapshot,
} from '../../services/messageQueueManager.js';
import {
  deriveTeammateIdleSummary,
  enqueueTeammateMessageForMain,
} from './agent-team-main-delivery.js';

// 【補足】SendMessage ツールを 1 回呼び出した assistant メッセージ（トランスクリプトの 1 件分）を作るヘルパー。
// content 内の tool_use ブロックが「モデルが SendMessage ツールを呼んだ」ことを表す。
// input にツール引数（宛先 to・要約 summary・本文 message）を渡して、要約生成のパターンを試す。
// usage（トークン使用量）などは型を満たすためのダミー値。
function assistantWithSendMessage(input: Record<string, unknown>): Message {
  return {
    type: 'assistant',
    uuid: 'assistant-1',
    timestamp: '2026-08-03T00:00:00.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: 'message-1',

      model: 'test-model',
      content: [
        {
          type: 'tool_use',
          id: 'tool-1',
          name: 'SendMessage',
          input,
        },
      ],
      stop_reason: 'tool_use',

      usage: {
        ...cloneUsage(),
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  };
}

// 【補足】コマンドキューはモジュールレベルの共有状態なので、テストごとに空に戻す。
afterEach(() => {
  _resetQueueForTest();
});

describe('enqueueTeammateMessageForMain', () => {
  // 【補足】チームメイトのターンに紐づく customContext（呼び出し元が付けた任意のキー/値情報）が、
  // メインエージェントへの継続メッセージにも引き継がれることを検証する。
  // 引き継がれないと、メイン側の次のターンでテナント等の文脈情報が失われてしまう。
  // Object.freeze で凍結したオブジェクトでも問題なく扱える（同じ内容で積まれる）ことも確認している。
  it('carries the teammate turn customContext into the main-thread continuation', () => {
    const customContext = Object.freeze({ tenant: 'alpha' });
    enqueueTeammateMessageForMain({
      config: { getSessionId: () => 'session-1' } as unknown as Config,
      from: 'reviewer',
      text: 'done',
      customContext,
    });

    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        commandMode: 'prompt',
        sessionId: 'session-1',
        customContext,
      }),
    ]);
  });
});

describe('deriveTeammateIdleSummary', () => {
  // 【補足】宛先がメイン（'main'）で summary があれば、`[to 宛先] 要約` 形式の文字列を返すことを検証する。
  it('uses the last SendMessage summary from the current teammate turn', () => {
    expect(
      deriveTeammateIdleSummary([
        assistantWithSendMessage({
          to: 'main',
          summary: 'Sending computed sum result',
          message: 'The result is 42.',
        }),
      ]),
    ).toBe('[to main] Sending computed sum result');
  });

  // 【補足】summary が無い場合は本文の先頭 80 文字を使うことを検証する（120 文字の本文 → 80 文字に切り詰め）。
  // 通知が長くなりすぎてリーダーのコンテキストを圧迫しないための制限。
  it('falls back to the message prefix and applies the detail limit', () => {
    expect(
      deriveTeammateIdleSummary([
        assistantWithSendMessage({
          to: 'reviewer',
          message: 'x'.repeat(120),
        }),
      ]),
    ).toBe(`[to reviewer] ${'x'.repeat(80)}`);
  });

  // 【補足】トランスクリプトを末尾から遡る際、文字列の user メッセージ（＝新しいターンの入力）に
  // 当たったらそこで打ち切ることを検証する。
  // ここでは SendMessage の後にユーザー入力 'Continue.' があるので、その SendMessage は「前のターン」のもの。
  // 古いターンの要約を流用すると、今回のターンで何をしたかを誤って報告してしまう。
  it('does not reuse a SendMessage from an earlier user turn', () => {
    const userMessage = {
      type: 'user',
      uuid: 'user-1',
      timestamp: '2026-08-03T00:00:01.000Z',
      message: { role: 'user', content: 'Continue.' },
    } as Message;
    expect(
      deriveTeammateIdleSummary([
        assistantWithSendMessage({
          to: 'main',
          summary: 'Old summary',
          message: 'Old message',
        }),
        userMessage,
      ]),
    ).toBeUndefined();
  });

  // 【補足】リーダー（team-lead）宛ての SendMessage は要約に使わないことを検証する。
  // リーダーはそのメッセージ自体を直接受け取るので、アイドル通知で重ねて伝える必要がないため。
  it('does not summarize an ordinary update addressed to team-lead', () => {
    expect(
      deriveTeammateIdleSummary([
        assistantWithSendMessage({
          to: 'team-lead',
          summary: 'Direct lead update',
          message: 'Done.',
        }),
      ]),
    ).toBeUndefined();
  });
});
