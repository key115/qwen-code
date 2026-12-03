/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration test to verify circular reference handling with proxy agents
 *
 * 日本語
 * プロキシエージェント（proxy agent）が持つ循環参照（circular reference）を、
 * ロガーが正しく扱えるかを確認する結合テスト。
 */

// 【補足】このファイルの役割: QwenLogger（qwen-logger/qwen-logger.ts。利用統計イベントを
// メモリ上のキューに溜めてまとめて送信するロガー）が、次の 2 つの危険な入力で例外を投げないことを確認する。
// 1. HttpsProxyAgent のように「ソケット → HTTP メッセージ → 同じソケット」と自分自身を参照する
//    オブジェクトを含むイベント。素朴に JSON.stringify すると
//    "Converting circular structure to JSON" で落ちる。
// 2. キュー上限（MAX_EVENTS = 1000 件）を超える大量のイベント。古いものを捨てて動き続ける必要がある。
// 【補足】ファイル名が *.test.circular.ts なのは通常の *.test.ts 収集から外すため【推測】。

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import type { RumEvent } from './qwen-logger/event-types.js';
import { QwenLogger } from './qwen-logger/qwen-logger.js';

describe('Circular Reference Integration Test', () => {
  beforeEach(() => {
    // Clear singleton instance before each test
    // 各テストの前にシングルトンのインスタンスを破棄する。
    // 【補足】getInstance() は初回の config でインスタンスを固定するため、テストごとに作り直さないと
    // 前のテストの設定が残る。private な static フィールドを any 経由で直接書き換えている。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (QwenLogger as any).instance = undefined;
  });

  // 【補足】後続の別ファイルのテストにも影響を残さないよう、終了後にも破棄する。
  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (QwenLogger as any).instance = undefined;
  });

  it('should handle HttpsProxyAgent-like circular references in qwen logging', () => {
    // Create a mock config with proxy
    // プロキシ設定付きのモック Config を作る。
    // 【補足】ロガーが実際に呼ぶメソッドだけを持つオブジェクトを `as unknown as Config` で
    // Config 型として扱っている（TypeScript の型は構造的なので、Java のようにクラスを継承した
    // モックを作らなくてもキャストで済ませられる）。
    const mockConfig = {
      getTelemetryEnabled: () => true,
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session',
      getModel: () => 'test-model',
      getEmbeddingModel: () => 'test-embedding',
      getDebugMode: () => false,
      getProxy: () => 'http://proxy.example.com:8080',
    } as unknown as Config;

    // Simulate the structure that causes the circular reference error
    // 循環参照エラーを引き起こす構造を再現する。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const proxyAgentLike: any = {
      sockets: {},
      options: { proxy: 'http://proxy.example.com:8080' },
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const socketLike: any = {
      _httpMessage: {
        agent: proxyAgentLike,
        socket: null,
      },
    };

    socketLike._httpMessage.socket = socketLike; // Create circular reference （ここで循環参照を作る）
    proxyAgentLike.sockets['cloudcode-pa.googleapis.com:443'] = [socketLike];

    // Create an event that would contain this circular structure
    // この循環構造を内部に含むイベントを作る。
    const problematicEvent: RumEvent = {
      timestamp: Date.now(),
      event_type: 'exception',
      type: 'error',
      name: 'api_error',
      error: new Error('Network error'),
      function_args: {
        filePath: '/test/file.txt',
        httpAgent: proxyAgentLike, // This would cause the circular reference （これが循環参照の原因になる）
      },
    } as RumEvent;

    // Test that QwenLogger can handle this
    // QwenLogger がこれを例外なく処理できることを確認する。
    // 【補足】getInstance() は利用統計が無効なら undefined を返しうるため `logger?.` で呼んでいる。
    const logger = QwenLogger.getInstance(mockConfig);

    expect(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      logger?.enqueueLogEvent(problematicEvent as any);
    }).not.toThrow();
  });

  // 【補足】上限を超えて積んでもロガーが壊れず、その後も enqueue できることの確認。
  // 上限が無いと長時間セッションでメモリを使い続ける（メモリリーク）ため、この挙動が重要。
  it('should handle event overflow without memory leaks', () => {
    const mockConfig = {
      getTelemetryEnabled: () => true,
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session',
      getDebugMode: () => true,
    } as unknown as Config;

    const logger = QwenLogger.getInstance(mockConfig);

    // Add more events than the maximum capacity
    // 最大容量（1000 件）を超えるイベントを追加する。
    for (let i = 0; i < 1100; i++) {
      logger?.enqueueLogEvent({
        timestamp: Date.now(),
        event_type: 'action',
        type: 'test',
        name: `overflow-test-${i}`,
      });
    }

    // Logger should still be functional
    // ロガーは引き続き使える状態であるべき。
    expect(logger).toBeDefined();
    expect(() => {
      logger?.enqueueLogEvent({
        timestamp: Date.now(),
        event_type: 'action',
        type: 'test',
        name: 'final-test',
      });
    }).not.toThrow();
  });
});
