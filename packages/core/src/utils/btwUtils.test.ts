/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { buildBtwCacheSafeParams } from './btwUtils.js';

// 【補足】このファイルの役割: btwUtils.ts の buildBtwCacheSafeParams() の単体テスト。
// 「/btw」（by the way = 本題の合間のついでの質問）機能では、メイン会話の履歴をコピーして別リクエストを送る。
// 既定では履歴の末尾 40 件だけを複製し（巨大な履歴を丸ごとコピーするコストを避ける）、
// fullHistory: true のときだけ全履歴を複製する。どちらの取得メソッドが呼ばれたかで分岐を確認している。

// 【補足】テスト用の最小限の Config モック。本物の Config は依存が多いため、
// buildBtwCacheSafeParams() が実際に使うメソッド（getModel / getLlmClient().getChat()）だけを用意し、
// `as unknown as Config` で型を合わせている（TypeScript の型アサーション。Java のキャストに近いが実行時チェックはない）。
// getHistory と getHistoryTail を vi.fn() にして、どちらが何の引数で呼ばれたかを検証できるようにしている。

function configWithChat() {
  const chat = {
    getGenerationConfig: () => ({}),
    getHistory: vi.fn(() => [{ role: 'user', parts: [{ text: 'all' }] }]),
    getHistoryTail: vi.fn(() => [{ role: 'user', parts: [{ text: 'tail' }] }]),
  };
  const config = {
    getModel: () => 'qwen',
    getLlmClient: () => ({ getChat: () => chat }),
  } as unknown as Config;
  return { config, chat };
}

describe('buildBtwCacheSafeParams', () => {
  // 【補足】既定動作: getHistoryTail(40, true) だけが呼ばれ、全履歴取得（getHistory）は呼ばれないこと。
  it('clones only the 40-entry tail by default', () => {
    const { config, chat } = configWithChat();

    const params = buildBtwCacheSafeParams(config);

    expect(chat.getHistoryTail).toHaveBeenCalledWith(40, true);
    expect(chat.getHistory).not.toHaveBeenCalled();
    expect(params?.history).toEqual([
      { role: 'user', parts: [{ text: 'tail' }] },
    ]);
  });

  // 【補足】fullHistory 指定時: 全履歴を取得し、さらに過去の btw のやりとり（question/response）が
  // user/model の組として末尾に追加されることを確認する。
  it('clones the whole curated history when fullHistory is set', () => {
    const { config, chat } = configWithChat();

    const params = buildBtwCacheSafeParams(
      config,
      [{ question: 'q', response: 'a' }],
      { fullHistory: true },
    );

    expect(chat.getHistory).toHaveBeenCalledWith(true);
    expect(chat.getHistoryTail).not.toHaveBeenCalled();
    expect(params?.history).toEqual([
      { role: 'user', parts: [{ text: 'all' }] },
      { role: 'user', parts: [{ text: 'q' }] },
      { role: 'model', parts: [{ text: 'a' }] },
    ]);
  });
});
