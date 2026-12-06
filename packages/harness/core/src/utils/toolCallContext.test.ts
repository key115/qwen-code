/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  runWithToolCallContext,
  getToolCallContext,
} from './toolCallContext.js';

// 【補足】このファイルの役割: ./toolCallContext.ts の単体テスト。
// toolCallContext は Node.js の AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。
// Java の ThreadLocal に近いが、スレッドではなく async 呼び出しの連鎖単位で値が分離される）を使い、
// 「いま実行中のツール呼び出しの ID（callId）や親呼び出し ID」を引数で受け渡さずに参照できるようにする。
// 主な利用元: packages/harness/core/src/tool-executor/streaming/streaming-tool-executor.ts、pre-execution-gate.ts。

describe('toolCallContext', () => {
  it('should store and retrieve tool call context', () => {
    const context = {
      callId: 'test-call-id',
      toolCallScopeId: 'test-scheduler-id',
    };

    runWithToolCallContext(context, () => {
      const storedContext = getToolCallContext();
      expect(storedContext).toEqual(context);
    });
  });

  it('should return undefined when no context is set', () => {
    expect(getToolCallContext()).toBeUndefined();
  });

  // 【補足】入れ子（サブエージェントが親ツール呼び出しの中でさらにツールを呼ぶ場面を想定）では内側の値が見え、
  // 内側を抜けると外側の値に戻ることを確認する。
  it('should support nested contexts', () => {
    const parentContext = {
      callId: 'parent-call-id',
      toolCallScopeId: 'parent-scheduler-id',
    };

    const childContext = {
      callId: 'child-call-id',
      toolCallScopeId: 'child-scheduler-id',
      parentCallId: 'parent-call-id',
    };

    runWithToolCallContext(parentContext, () => {
      expect(getToolCallContext()).toEqual(parentContext);

      runWithToolCallContext(childContext, () => {
        expect(getToolCallContext()).toEqual(childContext);
      });

      expect(getToolCallContext()).toEqual(parentContext);
    });
  });

  // 【補足】並行実行の分離の確認。2 つのコンテキストでそれぞれ setTimeout を仕掛け、完了順を逆にしても
  // （10ms と 5ms）各コールバック内では自分のコンテキストが見えることを確認する。グローバル変数で実装すると
  // 後から設定した値で上書きされてしまうが、AsyncLocalStorage なら非同期の継続ごとに値が保たれる。
  it('should maintain isolation between parallel executions', async () => {
    const context1 = {
      callId: 'call-1',
      toolCallScopeId: 'scheduler-1',
    };

    const context2 = {
      callId: 'call-2',
      toolCallScopeId: 'scheduler-2',
    };

    const promise1 = new Promise<void>((resolve) => {
      runWithToolCallContext(context1, () => {
        setTimeout(() => {
          expect(getToolCallContext()).toEqual(context1);
          resolve();
        }, 10);
      });
    });

    const promise2 = new Promise<void>((resolve) => {
      runWithToolCallContext(context2, () => {
        setTimeout(() => {
          expect(getToolCallContext()).toEqual(context2);
          resolve();
        }, 5);
      });
    });

    await Promise.all([promise1, promise2]);
  });
});
