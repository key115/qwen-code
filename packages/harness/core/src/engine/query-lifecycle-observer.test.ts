/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: query-lifecycle-observer.ts の QueryLifecycleRunner（クエリの開始・終了・
// エラー・業務コンテキスト確定のタイミングで、登録済みオブザーバー（Observer パターン）を呼び出す仕組み）のテスト。
// 本体のクエリ処理を守るための約束を中心に検証する:
//   - すべてのオブザーバーが呼ばれる（1 つが同期/非同期で失敗しても残りは呼ばれる）
//   - オブザーバーの例外は呼び出し元へ伝播せず、logger.warn に記録されるだけ
//   - timeoutMs を超えたオブザーバーは打ち切られる（ハングがクエリを止めない）
//   - notifyBusinessContextReady だけは同期で配送する（await の境目を挟まない）
// 実運用の呼び出し元は event-bus/conversation/submit.ts など。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  QueryLifecycleRunner,
  type QueryLifecycleContext,
  type QueryLifecycleObserver,
} from './query-lifecycle-observer.js';
import type { QueryBusinessContext } from '../core/query-business-context.js';
import type { Terminal } from '../core/query-event.js';

// 【補足】テスト用のファクトリー群。`Partial<T>` で一部だけ上書きでき、残りは既定値で埋まる。
// createCtx: オブザーバーに渡すクエリ情報、createBusinessCtx: 業務コンテキスト、
// createTerminal: クエリ終了情報（終了理由・ターン数・トークン使用量など）。
function createCtx(
  overrides?: Partial<QueryLifecycleContext>,
): QueryLifecycleContext {
  return {
    sessionId: 'session-1',
    promptId: 'prompt-1',
    requestSetId: 'request-set-1',
    model: 'test-model',
    workspacePath: '/workspace',
    isInteractive: false,
    ...overrides,
  };
}

function createBusinessCtx(
  overrides?: Partial<QueryBusinessContext>,
): QueryBusinessContext {
  return {
    sessionId: 'session-1',
    requestSetId: 'request-set-1',
    businessId: 'business-1',
    ...overrides,
  };
}

function createTerminal(overrides?: Partial<Terminal>): Terminal {
  return {
    reason: 'end_turn',
    numTurns: 1,
    // 【補足】usage は他にも多くの必須項目を持つ型なので、`as Terminal['usage']`（インデックスアクセス型
    // でプロパティの型を取り出してキャスト）でテストに必要な項目だけで済ませている。
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    } as Terminal['usage'],
    durationMs: 1000,
    ...overrides,
  };
}

describe('QueryLifecycleRunner', () => {
  // 【補足】warn/debug を受け取る偽ロガー。失敗時に warn が呼ばれるか／呼ばれないかの観測に使う。
  // `ReturnType<typeof vi.fn>` は vi.fn() が返すモック関数の型。
  let logger: {
    debug: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    };
  });

  // 【補足】クエリ終了通知 notifyQueryEnd の基本動作。
  describe('notifyQueryEnd', () => {
    // 【補足】全オブザーバーに同じ terminal と ctx がそのまま渡されることを確認。
    it('calls onQueryEnd on all observers', async () => {
      const obs1: QueryLifecycleObserver = { onQueryEnd: vi.fn() };
      const obs2: QueryLifecycleObserver = { onQueryEnd: vi.fn() };
      const runner = new QueryLifecycleRunner([obs1, obs2], { logger });
      const terminal = createTerminal();
      const ctx = createCtx();

      await runner.notifyQueryEnd(terminal, ctx);

      expect(obs1.onQueryEnd).toHaveBeenCalledWith(terminal, ctx);
      expect(obs2.onQueryEnd).toHaveBeenCalledWith(terminal, ctx);
    });

    // 【補足】終了理由（正常終了・最大ターン到達・中断・エラー）のどれでもオブザーバーが呼ばれる。
    // `as const` を付けると配列要素がリテラル型（'end_turn' 等）として扱われ、reason の型に合う。
    it('calls observers for all terminal reasons', async () => {
      for (const reason of [
        'end_turn',
        'max_turns',
        'abort',
        'error',
      ] as const) {
        const obs: QueryLifecycleObserver = { onQueryEnd: vi.fn() };
        const runner = new QueryLifecycleRunner([obs], { logger });
        const terminal = createTerminal({ reason });

        await runner.notifyQueryEnd(terminal, createCtx());

        expect(obs.onQueryEnd).toHaveBeenCalledWith(
          expect.objectContaining({ reason }),
          expect.anything(),
        );
      }
    });

    // 【補足】メソッドはすべて任意（optional）なので、onQueryEnd が無いオブザーバーは単に飛ばされ、
    // 警告も出ないことを確認。
    it('gracefully handles observer with undefined onQueryEnd', async () => {
      const obs: QueryLifecycleObserver = {}; // no methods defined （メソッドを 1 つも定義していない）
      const runner = new QueryLifecycleRunner([obs], { logger });

      await expect(
        runner.notifyQueryEnd(createTerminal(), createCtx()),
      ).resolves.not.toThrow();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  // 【補足】クエリ開始通知 notifyQueryStart も全オブザーバーへ配送される。
  describe('notifyQueryStart', () => {
    it('calls onQueryStart on all observers', async () => {
      const obs1: QueryLifecycleObserver = { onQueryStart: vi.fn() };
      const obs2: QueryLifecycleObserver = { onQueryStart: vi.fn() };
      const runner = new QueryLifecycleRunner([obs1, obs2], { logger });
      const ctx = createCtx();

      await runner.notifyQueryStart(ctx);

      expect(obs1.onQueryStart).toHaveBeenCalledWith(ctx);
      expect(obs2.onQueryStart).toHaveBeenCalledWith(ctx);
    });
  });

  // 【補足】業務コンテキスト（businessId など）確定の通知。他の通知と違い同期メソッドである。
  describe('notifyBusinessContextReady', () => {
    // 【補足】戻り値が Promise ではなく undefined であること（= await の境目を作らない）と、
    // 呼び出しが戻った時点で全オブザーバーが既に呼ばれていることを確認。
    // 非同期にすると、通知前に後続処理が進んでしまう順序の問題が起こりうるため【推測】。
    it('dispatches synchronously without adding an await boundary', () => {
      const obs1: QueryLifecycleObserver = {
        onBusinessContextReady: vi.fn(),
      };
      const obs2: QueryLifecycleObserver = {
        onBusinessContextReady: vi.fn(),
      };
      const runner = new QueryLifecycleRunner([obs1, obs2], { logger });
      const ctx = createBusinessCtx();

      expect(runner.notifyBusinessContextReady(ctx)).toBeUndefined();
      expect(obs1.onBusinessContextReady).toHaveBeenCalledWith(ctx);
      expect(obs2.onBusinessContextReady).toHaveBeenCalledWith(ctx);
    });

    // 【補足】同期配送でも、1 つのオブザーバーの例外は握りつぶして warn に記録し、次のオブザーバーへ進む。
    it('isolates failures and continues dispatching', () => {
      const success = vi.fn();
      const runner = new QueryLifecycleRunner(
        [
          {
            onBusinessContextReady: () => {
              throw new Error('sync failure');
            },
          },
          { onBusinessContextReady: success },
        ],
        { logger },
      );

      expect(() =>
        runner.notifyBusinessContextReady(createBusinessCtx()),
      ).not.toThrow();
      expect(success).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('onBusinessContextReady failed'),
        expect.any(Error),
      );
    });
  });

  // 【補足】エラー通知 notifyQueryError も error と ctx をそのまま渡す。
  describe('notifyQueryError', () => {
    it('calls onQueryError on all observers', async () => {
      const obs: QueryLifecycleObserver = { onQueryError: vi.fn() };
      const runner = new QueryLifecycleRunner([obs], { logger });
      const error = new Error('test error');
      const ctx = createCtx();

      await runner.notifyQueryError(error, ctx);

      expect(obs.onQueryError).toHaveBeenCalledWith(error, ctx);
    });
  });

  // 【補足】オブザーバーの失敗を隔離（isolation）できているかの検証。
  describe('error isolation', () => {
    // 【補足】同期的に throw するオブザーバーがいても notifyQueryEnd は正常に resolve し、
    // 他のオブザーバーは呼ばれ、失敗は warn に記録される。
    it('does not propagate synchronous observer errors', async () => {
      const failingObs: QueryLifecycleObserver = {
        onQueryEnd: () => {
          throw new Error('sync failure');
        },
      };
      const successObs: QueryLifecycleObserver = { onQueryEnd: vi.fn() };
      const runner = new QueryLifecycleRunner([failingObs, successObs], {
        logger,
      });

      await expect(
        runner.notifyQueryEnd(createTerminal(), createCtx()),
      ).resolves.not.toThrow();
      expect(successObs.onQueryEnd).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('failed'),
        expect.any(Error),
      );
    });

    // 【補足】async 関数内の throw は「reject された Promise」になる。それも同様に隔離されることを確認。
    it('does not propagate asynchronous observer errors', async () => {
      const failingObs: QueryLifecycleObserver = {
        onQueryEnd: async () => {
          throw new Error('async failure');
        },
      };
      const successObs: QueryLifecycleObserver = { onQueryEnd: vi.fn() };
      const runner = new QueryLifecycleRunner([failingObs, successObs], {
        logger,
      });

      await expect(
        runner.notifyQueryEnd(createTerminal(), createCtx()),
      ).resolves.not.toThrow();
      expect(successObs.onQueryEnd).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('failed'),
        expect.any(Error),
      );
    });

    // 【補足】失敗したオブザーバーの後ろに並ぶものも、登録順どおりすべて呼ばれる。
    it('continues calling remaining observers after one fails', async () => {
      const calls: string[] = [];
      const obs1: QueryLifecycleObserver = {
        onQueryEnd: () => {
          calls.push('obs1');
          throw new Error('obs1 failed');
        },
      };
      const obs2: QueryLifecycleObserver = {
        onQueryEnd: () => {
          calls.push('obs2');
        },
      };
      const obs3: QueryLifecycleObserver = {
        onQueryEnd: () => {
          calls.push('obs3');
        },
      };
      const runner = new QueryLifecycleRunner([obs1, obs2, obs3], { logger });

      await runner.notifyQueryEnd(createTerminal(), createCtx());

      expect(calls).toEqual(['obs1', 'obs2', 'obs3']);
    });
  });

  // 【補足】タイムアウト（オブザーバーのハング対策）の検証。
  describe('timeout', () => {
    // 【補足】5 秒かかるオブザーバーに 50ms のタイムアウトを設定すると、打ち切られて 'timed out' を
    // 含むエラーが warn に記録され、他のオブザーバーも呼ばれる。実時間で 50ms 待つテスト。
    it('rejects observer that exceeds timeout', async () => {
      const slowObs: QueryLifecycleObserver = {
        onQueryEnd: () => new Promise((resolve) => setTimeout(resolve, 5000)),
      };
      const fastObs: QueryLifecycleObserver = { onQueryEnd: vi.fn() };
      const runner = new QueryLifecycleRunner([slowObs, fastObs], {
        timeoutMs: 50,
        logger,
      });

      await runner.notifyQueryEnd(createTerminal(), createCtx());

      expect(fastObs.onQueryEnd).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('failed'),
        expect.objectContaining({
          message: expect.stringContaining('timed out'),
        }),
      );
    });

    // 【補足】options を渡さない（timeoutMs が undefined）場合はタイムアウトなしで待つ。
    // logger も省略できることを兼ねて確認している。
    it('does not timeout when timeoutMs is undefined', async () => {
      const obs: QueryLifecycleObserver = {
        onQueryEnd: vi.fn().mockResolvedValue(undefined),
      };
      const runner = new QueryLifecycleRunner([obs]); // no options （オプションなし）

      await runner.notifyQueryEnd(createTerminal(), createCtx());

      expect(obs.onQueryEnd).toHaveBeenCalled();
    });
  });

  // 【補足】オブザーバーが 0 件でも、3 種類の通知がすべて例外なく完了する。
  describe('no observers', () => {
    it('handles empty observer list gracefully', async () => {
      const runner = new QueryLifecycleRunner([], { logger });

      await expect(
        runner.notifyQueryEnd(createTerminal(), createCtx()),
      ).resolves.not.toThrow();
      await expect(runner.notifyQueryStart(createCtx())).resolves.not.toThrow();
      await expect(
        runner.notifyQueryError(new Error(), createCtx()),
      ).resolves.not.toThrow();
    });
  });
});
