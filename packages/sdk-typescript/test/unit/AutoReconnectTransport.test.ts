/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { AutoReconnectTransport } from '../../src/daemon/AutoReconnectTransport.js';
import {
  DaemonTransportClosedError,
  type DaemonTransport,
  type DaemonTransportType,
} from '../../src/daemon/DaemonTransport.js';
import type { DaemonEvent } from '../../src/daemon/types.js';

// 【補足】このファイルの役割: src/daemon/AutoReconnectTransport.ts のユニットテスト。
// AutoReconnectTransport は内側のトランスポート（REST+SSE / ACP WS / ACP HTTP）を包む
// デコレーターで、内側が DaemonTransportClosedError（接続が閉じた）を投げたら、
// factory で新しいトランスポートを作り直して 1 回だけ再試行する（factory が無い/失敗したら REST に
// フォールバック）。ここでは次を検証する:
//   - 通常時は内側へそのまま委譲すること
//   - 再接続の条件（接続断エラーのときだけ）と、同時再接続を 1 回にまとめる排他制御（mutex）
//   - dispose（破棄）と再接続が競合したとき、閉じた状態を保ち、遅れて届いた代替トランスポートを
//     確実に破棄すること（リソースリーク防止）
//   - supportsReplay（リプレイ対応可否）が再接続後の内側に追従すること

// ---------------------------------------------------------------------------
// Mock transport helper
// モックトランスポートを作るヘルパー
// ---------------------------------------------------------------------------

// 【補足】既定では「fetch は 200 を返し、subscribeEvents はイベントを 1 件出す REST 風」の偽物を作る。
// overrides で一部のメンバーだけ差し替えられる。Partial<T> は「T の全プロパティを省略可能にした型」。

function createMockTransport(
  overrides?: Partial<DaemonTransport> & { connected?: boolean },
): DaemonTransport {
  const base: DaemonTransport = {
    type: 'rest' as DaemonTransportType,
    supportsReplay: true,
    get connected() {
      return true;
    },
    fetch: vi.fn(async () => new Response('{}', { status: 200 })),
    subscribeEvents: vi.fn(async function* () {
      yield { type: 'test', data: {}, id: 1, v: 1 } as DaemonEvent;
    }),
    dispose: vi.fn(),
  };

  if (overrides) {
    // Use Object.defineProperty for getters and direct assignment for others
    // getter には Object.defineProperty を使い、それ以外は直接代入する
    // 【補足】実際にはすべてプロパティ記述子（descriptor）ごとコピーしている。こうすると getter も
    // 値として評価されずに getter のまま移せる。
    for (const key of Object.keys(overrides) as (keyof typeof overrides)[]) {
      if (key === 'connected') {
        // Skip — connected is handled separately when provided as a getter
        // スキップ — connected は getter として渡されたときに別途扱う
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(overrides, key);
      if (descriptor) {
        Object.defineProperty(base, key, descriptor);
      }
    }
  }

  return base;
}

// 【補足】外から resolve/reject できる Promise を作るヘルパー（いわゆる Deferred）。
// テストで「factory の完了をわざと保留し、好きなタイミングで完了させる」のに使い、
// dispose と再接続の競合タイミングを再現する。`let resolve!:` の `!` は
// 「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Tests
// テスト本体
// ---------------------------------------------------------------------------

describe('AutoReconnectTransport', () => {
  // ---- Delegation to inner transport ------------------------------------
  // ---- 内側のトランスポートへの委譲 ----

  describe('delegation', () => {
    // 【補足】restFetch は REST 専用 API 呼び出しに使う素の fetch。包んだ後もそれをそのまま公開すること。
    it('preserves the initial transport native fetch for REST-only calls', () => {
      const restFetch = vi.fn() as unknown as typeof globalThis.fetch;
      const inner = createMockTransport({ restFetch });
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });

      expect(transport.restFetch).toBe(restFetch);
      transport.dispose();
    });

    it('type delegates to inner transport', () => {
      const inner = createMockTransport({ type: 'acp-ws' });
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });
      expect(transport.type).toBe('acp-ws');
      transport.dispose();
    });

    it('connected delegates to inner transport', () => {
      let isConnected = true;
      const inner = createMockTransport();
      // Override connected with a dynamic getter
      // connected を動的な getter で上書きする（変数 isConnected の変化が反映される）
      Object.defineProperty(inner, 'connected', {
        get: () => isConnected,
        configurable: true,
      });

      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });
      expect(transport.connected).toBe(true);

      isConnected = false;
      expect(transport.connected).toBe(false);

      transport.dispose();
    });

    it('fetch delegates to inner transport', async () => {
      const mockResponse = new Response('{"ok":true}', { status: 200 });
      const inner = createMockTransport({
        fetch: vi.fn(async () => mockResponse),
      });
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });

      const res = await transport.fetch('http://d/health', { method: 'GET' });
      expect(res).toBe(mockResponse);
      expect(inner.fetch).toHaveBeenCalledTimes(1);

      transport.dispose();
    });

    it('subscribeEvents delegates to inner transport', async () => {
      const inner = createMockTransport();
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });

      const events: DaemonEvent[] = [];
      for await (const event of transport.subscribeEvents('s1')) {
        events.push(event);
      }
      expect(events).toHaveLength(1);
      expect(inner.subscribeEvents).toHaveBeenCalledTimes(1);

      transport.dispose();
    });
  });

  // ---- Reconnect on DaemonTransportClosedError --------------------------
  // ---- DaemonTransportClosedError 発生時の再接続 ----

  describe('reconnect', () => {
    it('reconnects on DaemonTransportClosedError from fetch', async () => {
      const failingInner = createMockTransport({
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError('closed');
        }),
      });

      // Provide a mock fetch so the fallback RestSseTransport uses it
      // instead of the real globalThis.fetch.
      // フォールバック先の RestSseTransport が本物の globalThis.fetch ではなく
      // これを使うよう、モックの fetch を渡す。
      const mockFetch = vi.fn(
        async () => new Response('{"ok":true}', { status: 200 }),
      ) as unknown as typeof globalThis.fetch;

      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: failingInner,
        fetch: mockFetch,
      });

      // Should succeed after reconnect (inner replaced by RestSseTransport)
      // 再接続後は成功するはず（内側が RestSseTransport に置き換わる）
      const res = await transport.fetch('http://d/health', { method: 'GET' });
      expect(res.status).toBe(200);
      expect(transport.type).toBe('rest');

      transport.dispose();
    });

    // 【補足】接続断以外のエラー（通常のネットワークエラー等）では再接続せず、そのまま呼び出し元へ投げる。
    // 何でも再接続すると、本当のエラー原因が隠れたり無駄な再接続が起きたりするため。
    it('propagates non-transport errors without reconnecting', async () => {
      const inner = createMockTransport({
        fetch: vi.fn(async () => {
          throw new Error('network error');
        }),
      });

      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });

      await expect(
        transport.fetch('http://d/health', { method: 'GET' }),
      ).rejects.toThrow('network error');

      transport.dispose();
    });

    // 【補足】factory があれば preferredType（ここでは acp-ws）を指定して新しいトランスポートを作る。
    // dispose 時には、その作り直したトランスポートも破棄されること。
    it('uses factory for reconnect when available', async () => {
      const failingInner = createMockTransport({
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError();
        }),
      });

      const newTransport = createMockTransport({
        type: 'acp-ws',
        fetch: vi.fn(async () => new Response('{"ws":true}', { status: 200 })),
      });

      const factory = vi.fn(async (_type: DaemonTransportType) => {
        return newTransport;
      });

      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: failingInner,
        factory,
        preferredType: 'acp-ws',
      });

      const res = await transport.fetch('http://d/health', { method: 'GET' });
      expect(res.status).toBe(200);
      expect(factory).toHaveBeenCalledWith('acp-ws');

      transport.dispose();
      expect(newTransport.dispose).toHaveBeenCalledTimes(1);
    });

    it('falls back to REST when factory fails', async () => {
      const failingInner = createMockTransport({
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError();
        }),
      });

      const factory = vi.fn(async () => {
        throw new Error('factory failed');
      });

      const mockFetch = vi.fn(
        async () => new Response('{"rest":true}', { status: 200 }),
      ) as unknown as typeof globalThis.fetch;

      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: failingInner,
        factory,
        fetch: mockFetch,
      });

      const res = await transport.fetch('http://d/health', { method: 'GET' });
      expect(res.status).toBe(200);
      // After reconnect, the inner should be a RestSseTransport
      // 再接続後、内側は RestSseTransport になっているはず
      expect(transport.type).toBe('rest');

      transport.dispose();
    });
  });

  // ---- Reconnect mutex --------------------------------------------------
  // ---- 再接続の排他制御（mutex） ----
  // 【補足】複数の呼び出しが同時に接続断を検出しても、作り直しは 1 回だけにする。
  // そうしないとトランスポートが複数作られ、片方がリークする。

  describe('reconnect mutex', () => {
    it('prevents concurrent reconnects', async () => {
      const failingInner = createMockTransport({
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError();
        }),
      });

      const factory = vi.fn(async () => {
        // Simulate async factory work
        // 非同期の factory 処理を模擬する（10ms 待つ）
        await new Promise((resolve) => setTimeout(resolve, 10));
        return createMockTransport({
          fetch: vi.fn(async () => new Response('ok', { status: 200 })),
        });
      });

      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: failingInner,
        factory,
      });

      // Fire two concurrent fetches that both trigger reconnect
      // どちらも再接続を起こす fetch を 2 つ同時に投げる
      const [res1, res2] = await Promise.all([
        transport.fetch('http://d/health', { method: 'GET' }),
        transport.fetch('http://d/status', { method: 'GET' }),
      ]);

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      // Factory should only be called once due to mutex
      // 排他制御により factory は 1 回しか呼ばれないはず
      expect(factory).toHaveBeenCalledTimes(1);

      transport.dispose();
    });
  });

  // ---- dispose() --------------------------------------------------------
  // ---- dispose()（破棄） ----
  // 【補足】ここが最も繊細な部分。factory の完了を deferred で保留している間に dispose し、
  // その後 factory を完了させて、「破棄済みなのに代替トランスポートを使ってしまう」
  // 「代替トランスポートを破棄し忘れる」といった競合バグが無いことを確認する。

  describe('dispose()', () => {
    // 【補足】最初の next() で DaemonTransportClosedError を投げる購読（接続断を模擬）。
    const closedSubscription = async function* (): AsyncGenerator<DaemonEvent> {
      yield await Promise.reject(new DaemonTransportClosedError());
    };

    // 【補足】遅れて届いた代替トランスポートの dispose() が例外を投げても、呼び出し元には
    // 本来の DaemonTransportClosedError が返り（後片付けの例外で上書きされない）、
    // 代替トランスポートは一度も使われないこと。
    it('preserves closure errors when late replacement cleanup throws', async () => {
      const entered = deferred<void>();
      const pendingFactory = deferred<DaemonTransport>();
      const cleanupError = new Error('replacement cleanup failed');
      const replacement = createMockTransport({
        dispose: vi.fn(() => {
          throw cleanupError;
        }),
      });
      const initial = createMockTransport({
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError();
        }),
        subscribeEvents: vi.fn(closedSubscription),
      });
      const restFetch = vi.fn(async () => new Response('unexpected'));
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial,
        fetch: restFetch,
        factory: () => {
          entered.resolve();
          return pendingFactory.promise;
        },
      });
      const settled = Promise.allSettled([
        transport.fetch('http://d/health', {}),
        transport.subscribeEvents('s1').next(),
      ]);

      await entered.promise;
      transport.dispose();
      pendingFactory.resolve(replacement);
      const results = await settled;
      transport.dispose();

      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(DaemonTransportClosedError);
        }
      }
      expect(replacement.dispose).toHaveBeenCalledTimes(1);
      expect(replacement.fetch).not.toHaveBeenCalled();
      expect(replacement.subscribeEvents).not.toHaveBeenCalled();
    });

    // 【補足】describe.each / it.each で、fetch と購読の 2 操作 × factory の成功/失敗 の組み合わせを
    // 同じ手順で検証する。%s にはパラメータの値が埋め込まれてテスト名になる。
    describe.each(['fetch', 'subscription'] as const)(
      '%s reconnect',
      (operation) => {
        it.each(['resolves', 'rejects'] as const)(
          'stays closed when the pending factory %s after disposal',
          async (outcome) => {
            const entered = deferred<void>();
            const pendingFactory = deferred<DaemonTransport>();
            const replacement = createMockTransport({ type: 'acp-ws' });
            const initial = createMockTransport({
              type: 'acp-http',
              fetch: vi.fn(async () => {
                throw new DaemonTransportClosedError();
              }),
              subscribeEvents: vi.fn(closedSubscription),
            });
            const restFetch = vi.fn(async () => new Response('unexpected'));
            const transport = new AutoReconnectTransport({
              baseUrl: 'http://d',
              initial,
              fetch: restFetch,
              factory: () => {
                entered.resolve();
                return pendingFactory.promise;
              },
            });
            const pending =
              operation === 'fetch'
                ? transport.fetch('http://d/health', {})
                : transport.subscribeEvents('s1').next();

            await entered.promise;
            transport.dispose();
            if (outcome === 'resolves') {
              pendingFactory.resolve(replacement);
            } else {
              pendingFactory.reject(new Error('factory failed'));
            }
            await expect(pending).rejects.toThrow(DaemonTransportClosedError);
            transport.dispose();

            expect(transport.type).toBe('acp-http');
            if (outcome === 'resolves') {
              expect(replacement.dispose).toHaveBeenCalledTimes(1);
              expect(replacement.fetch).not.toHaveBeenCalled();
              expect(replacement.subscribeEvents).not.toHaveBeenCalled();
            }
            expect(restFetch).not.toHaveBeenCalled();
          },
        );

        it('does not retry if disposed after the replacement is installed', async () => {
          const entered = deferred<void>();
          const pendingFactory = deferred<DaemonTransport>();
          const replacement = createMockTransport({ type: 'acp-ws' });
          const initial = createMockTransport({
            type: 'acp-http',
            fetch: vi.fn(async () => {
              throw new DaemonTransportClosedError();
            }),
            subscribeEvents: vi.fn(closedSubscription),
          });
          const transport = new AutoReconnectTransport({
            baseUrl: 'http://d',
            initial,
            factory: () => {
              entered.resolve();
              return pendingFactory.promise;
            },
          });
          const pending =
            operation === 'fetch'
              ? transport.fetch('http://d/health', {})
              : transport.subscribeEvents('s1').next();

          await entered.promise;
          pendingFactory.resolve(replacement);
          let typeAtDisposal: DaemonTransportType | undefined;
          // The factory continuation installs the replacement before this queued
          // microtask, and retry continuations resume afterward. An extra await
          // before installation moves disposal earlier and fails the type check.
          // factory の後続処理は、ここで積むマイクロタスクより先に代替トランスポートを
          // 組み込み、再試行の後続処理はその後に再開する。もし組み込み前に余計な await が
          // あると、破棄のタイミングが早まり、type の検査（acp-ws になっているか）が失敗する。
          // 【補足】つまり「代替が組み込まれた直後・再試行が走る前」に dispose したとき、
          // 再試行せずに閉じたエラーを返し、代替も破棄されることを確認している。
          const disposed = new Promise<void>((resolve) => {
            queueMicrotask(() => {
              typeAtDisposal = transport.type;
              transport.dispose();
              resolve();
            });
          });
          await expect(pending).rejects.toThrow(DaemonTransportClosedError);
          await disposed;
          transport.dispose();

          expect(typeAtDisposal).toBe('acp-ws');
          expect(replacement.dispose).toHaveBeenCalledTimes(1);
          expect(replacement.fetch).not.toHaveBeenCalled();
          expect(replacement.subscribeEvents).not.toHaveBeenCalled();
        });
      },
    );

    // 【補足】再接続待ちの呼び出しが複数（fetch 2 つ + 購読 1 つ）あっても、dispose 後は全員が
    // DaemonTransportClosedError で reject され、遅れて届いた代替は 1 回だけ破棄されること。
    it('rejects all reconnect waiters and releases a late replacement once', async () => {
      const entered = deferred<void>();
      const pendingFactory = deferred<DaemonTransport>();
      const replacement = createMockTransport();
      const initial = createMockTransport({
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError();
        }),
        subscribeEvents: vi.fn(closedSubscription),
      });
      const factory = vi.fn(() => {
        entered.resolve();
        return pendingFactory.promise;
      });
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial,
        factory,
      });
      const settled = Promise.allSettled([
        transport.fetch('http://d/health', {}),
        transport.fetch('http://d/status', {}),
        transport.subscribeEvents('s1').next(),
      ]);

      await entered.promise;
      transport.dispose();
      pendingFactory.resolve(replacement);
      const results = await settled;
      transport.dispose();

      expect(factory).toHaveBeenCalledTimes(1);
      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(DaemonTransportClosedError);
        }
      }
      expect(replacement.dispose).toHaveBeenCalledTimes(1);
      expect(replacement.fetch).not.toHaveBeenCalled();
      expect(replacement.subscribeEvents).not.toHaveBeenCalled();
    });

    it('disposes inner transport', () => {
      const inner = createMockTransport();
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });
      transport.dispose();
      expect(inner.dispose).toHaveBeenCalledTimes(1);
    });

    it('is idempotent', () => {
      const inner = createMockTransport();
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });
      transport.dispose();
      expect(() => transport.dispose()).not.toThrow();
    });

    it('fetch throws after dispose', async () => {
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
      });
      transport.dispose();
      await expect(
        transport.fetch('http://d/health', { method: 'GET' }),
      ).rejects.toThrow(DaemonTransportClosedError);
    });

    it('subscribeEvents throws after dispose', async () => {
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
      });
      transport.dispose();
      const gen = transport.subscribeEvents('s1');
      await expect(gen.next()).rejects.toThrow(DaemonTransportClosedError);
    });

    // 【補足】破棄済みなら、接続断エラーが起きても再接続を試みない。
    it('does not reconnect after dispose', async () => {
      const failingInner = createMockTransport({
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError();
        }),
      });

      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: failingInner,
      });

      transport.dispose();

      await expect(
        transport.fetch('http://d/health', { method: 'GET' }),
      ).rejects.toThrow(DaemonTransportClosedError);
    });
  });

  // ---- supportsReplay from inner ----------------------------------------
  // ---- supportsReplay は内側のトランスポートに従う ----
  // 【補足】リプレイ（切断中のイベント再送）可否は、再接続でトランスポートの種類が変わると
  // 変わり得る。固定値をキャッシュせず、常に現在の内側を見ていることを確認する。

  describe('supportsReplay', () => {
    it.each([
      {
        initialType: 'acp-ws',
        initialReplay: false,
        nextType: 'rest',
        nextReplay: true,
      },
      {
        initialType: 'rest',
        initialReplay: true,
        nextType: 'acp-ws',
        nextReplay: false,
      },
    ] as const)(
      'tracks replay support after reconnecting from $initialType to $nextType',
      async ({ initialType, initialReplay, nextType, nextReplay }) => {
        const initial = createMockTransport({
          type: initialType,
          supportsReplay: initialReplay,
          fetch: vi.fn(async () => {
            throw new DaemonTransportClosedError();
          }),
        });
        const replacement = createMockTransport({
          type: nextType,
          supportsReplay: nextReplay,
        });
        const transport = new AutoReconnectTransport({
          baseUrl: 'http://d',
          initial,
          factory: () => replacement,
        });

        expect(transport.supportsReplay).toBe(initialReplay);
        await transport.fetch('http://d/health', { method: 'GET' });
        expect(transport.type).toBe(nextType);
        expect(transport.supportsReplay).toBe(nextReplay);
        transport.dispose();
      },
    );

    // 【補足】WebSocket の再作成に失敗して REST にフォールバックした場合、リプレイ可能（true）に変わる。
    it('reports replay support after falling back from WebSocket to REST', async () => {
      const initial = createMockTransport({
        type: 'acp-ws',
        supportsReplay: false,
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError();
        }),
      });
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial,
        factory: async () => {
          throw new Error('WebSocket unavailable');
        },
        fetch: async () => new Response('{}'),
      });

      expect(transport.supportsReplay).toBe(false);
      await transport.fetch('http://d/health', { method: 'GET' });
      expect(transport.type).toBe('rest');
      expect(transport.supportsReplay).toBe(true);
      transport.dispose();
    });

    it('reflects inner transport supportsReplay=true', () => {
      const inner = createMockTransport({ supportsReplay: true });
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });
      expect(transport.supportsReplay).toBe(true);
      transport.dispose();
    });

    it('reflects inner transport supportsReplay=false', () => {
      const inner = createMockTransport({ supportsReplay: false });
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: inner,
      });
      expect(transport.supportsReplay).toBe(false);
      transport.dispose();
    });
  });

  // ---- Default behavior -------------------------------------------------
  // ---- 既定の動作 ----

  describe('defaults', () => {
    it('creates RestSseTransport as default inner when no initial given', () => {
      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
      });
      expect(transport.type).toBe('rest');
      transport.dispose();
    });

    it('preferredType defaults to rest', () => {
      const failingInner = createMockTransport({
        fetch: vi.fn(async () => {
          throw new DaemonTransportClosedError();
        }),
      });

      const mockFetch = vi.fn(
        async () => new Response('ok', { status: 200 }),
      ) as unknown as typeof globalThis.fetch;

      const transport = new AutoReconnectTransport({
        baseUrl: 'http://d',
        initial: failingInner,
        fetch: mockFetch,
      });

      // After a reconnect (no factory), it creates a REST transport
      // (can't easily verify preferredType directly, but we verify
      // the fallback behavior results in a REST transport)
      // （factory なしで）再接続すると REST トランスポートを作る。
      // （preferredType を直接確認するのは難しいので、フォールバックの結果が REST になることを確認する）
      // 【注意: 実装との差異】このテストは実際には fetch を呼んでおらず再接続は起きていない。
      // 確認しているのは初期モックの type（'rest'）だけで、preferredType の既定値は検証できていない。
      expect(transport.type).toBe('rest'); // from initial mock （初期モック由来の値）
      transport.dispose();
    });
  });
});
