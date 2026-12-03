/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

// 【補足】このファイルの役割: QwenConnectionHandler（qwenConnectionHandler.ts）のユニットテスト。
// QwenConnectionHandler は qwenAgentManager.ts から生成され、CLI を ACP モードの子プロセスとして
// 起動（AcpConnection.connect）し、セッション作成（newSession）まで行う接続手順を担当する。
// ここでは次の 2 点を検証する:
//   1. VS Code の http.proxy 設定が CLI の `--proxy` 引数として渡ること
//   2. 子プロセスの起動失敗時に、指数バックオフで最大 3 回まで再試行すること
// AcpConnection 本体は使わず、connect/newSession/authenticate だけを持つモックで代用する。

// 【補足】vscode.workspace.getConfiguration を空のモック関数にしておき、各テストで
// 返す設定値（プロキシ URL など）を差し替える。
vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: vi.fn(),
  },
}));

import { QwenConnectionHandler } from './qwenConnectionHandler.js';
import type { AcpConnection } from './acpConnection.js';

describe('QwenConnectionHandler', () => {
  let handler: QwenConnectionHandler;
  let mockConnection: AcpConnection;
  let mockGetConfiguration: ReturnType<typeof vi.fn>;

  // 【補足】モック化された 'vscode' を動的 import して getConfiguration のモック関数を取り出す。
  // `as unknown as AcpConnection` は、必要なメソッドだけ持つオブジェクトを
  // 型チェック上は AcpConnection として扱うための二段キャスト（Java のダウンキャストより緩く、
  // 実行時の検査はない）。
  beforeEach(async () => {
    const vscode = await import('vscode');
    mockGetConfiguration = vscode.workspace.getConfiguration as ReturnType<
      typeof vi.fn
    >;
    mockGetConfiguration.mockReset();

    handler = new QwenConnectionHandler();
    mockConnection = {
      connect: vi.fn().mockResolvedValue(undefined),
      newSession: vi.fn().mockResolvedValue({ sessionId: 'test-session' }),
      authenticate: vi.fn().mockResolvedValue({}),
    } as unknown as AcpConnection;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】プロキシ設定の引き継ぎ。社内ネットワークなどでプロキシ必須の環境では、
  // VS Code に設定したプロキシを CLI にも渡さないと LLM API へ接続できない。
  // connect() の第 3 引数（mock.calls[0][2]）が CLI に渡す追加引数の配列。
  // 実装は getConfiguration('http') の get('proxy')（= http.proxy）、なければ
  // get('https.proxy')（= http.https.proxy）を読む。値は `||` で選ぶので空文字も「未設定」扱い。
  describe('proxy configuration', () => {
    it('passes --proxy argument when http.proxy is set', async () => {
      mockGetConfiguration.mockReturnValue({
        get: (key: string) => {
          if (key === 'proxy') {
            return 'http://proxy.example.com:8080';
          }
          return undefined;
        },
      });

      await handler.connect(mockConnection, '/workspace', '/path/to/cli.js');

      expect(mockConnection.connect).toHaveBeenCalled();
      const connectArgs = (mockConnection.connect as ReturnType<typeof vi.fn>)
        .mock.calls[0];
      expect(connectArgs[2]).toContain('--proxy');
      expect(connectArgs[2]).toContain('http://proxy.example.com:8080');
    });

    // 【補足】http.proxy が未設定なら https.proxy を代わりに使う（フォールバック）。
    it('passes --proxy argument when https.proxy is set (fallback)', async () => {
      mockGetConfiguration.mockReturnValue({
        get: (key: string) => {
          if (key === 'proxy') {
            return undefined;
          }
          if (key === 'https.proxy') {
            return 'http://https-proxy.example.com:8080';
          }
          return undefined;
        },
      });

      await handler.connect(mockConnection, '/workspace', '/path/to/cli.js');

      expect(mockConnection.connect).toHaveBeenCalled();
      const connectArgs = (mockConnection.connect as ReturnType<typeof vi.fn>)
        .mock.calls[0];
      expect(connectArgs[2]).toContain('--proxy');
      expect(connectArgs[2]).toContain('http://https-proxy.example.com:8080');
    });

    // 【補足】両方設定されていれば http.proxy が優先され、https.proxy は渡されない。
    it('prefers http.proxy over https.proxy', async () => {
      mockGetConfiguration.mockReturnValue({
        get: (key: string) => {
          if (key === 'proxy') {
            return 'http://http-proxy.example.com:8080';
          }
          if (key === 'https.proxy') {
            return 'http://https-proxy.example.com:8080';
          }
          return undefined;
        },
      });

      await handler.connect(mockConnection, '/workspace', '/path/to/cli.js');

      const connectArgs = (mockConnection.connect as ReturnType<typeof vi.fn>)
        .mock.calls[0];
      expect(connectArgs[2]).toContain('http://http-proxy.example.com:8080');
      expect(connectArgs[2]).not.toContain(
        'http://https-proxy.example.com:8080',
      );
    });

    it('does not pass --proxy argument when no proxy is configured', async () => {
      mockGetConfiguration.mockReturnValue({
        get: () => undefined,
      });

      await handler.connect(mockConnection, '/workspace', '/path/to/cli.js');

      const connectArgs = (mockConnection.connect as ReturnType<typeof vi.fn>)
        .mock.calls[0];
      expect(connectArgs[2]).not.toContain('--proxy');
    });

    // 【補足】空文字は「未設定」とみなし、`--proxy ''` のような不正な引数を渡さない。
    it('does not pass --proxy argument when proxy is empty string', async () => {
      mockGetConfiguration.mockReturnValue({
        get: (key: string) => {
          if (key === 'proxy') {
            return '';
          }
          return undefined;
        },
      });

      await handler.connect(mockConnection, '/workspace', '/path/to/cli.js');

      const connectArgs = (mockConnection.connect as ReturnType<typeof vi.fn>)
        .mock.calls[0];
      expect(connectArgs[2]).not.toContain('--proxy');
    });
  });

  // 【補足】子プロセス起動の再試行ロジック。CLI の起動直後に SIGTERM で落ちるなど一時的な
  // 失敗が起こり得るため、connect() は最大 3 回まで試し、間に 1 秒 → 2 秒と
  // 倍々に増える待ち時間（指数バックオフ）を挟む。実時間で待つとテストが遅くなるので、
  // 偽タイマー（fake timers）で setTimeout を即座に進めている。
  describe('connect retry logic', () => {
    // Advances directly to the next scheduled timer regardless of how many
    // microtask hops connect() took to schedule it. Avoids coupling the test
    // to connect()'s internal async structure. Throws a clear error if no
    // timer is pending.
    //
    // 日本語
    // connect() がタイマーを登録するまでに何回マイクロタスク（await の継続処理）を
    // 経由したかに関係なく、次に予定されているタイマーまで一気に進める。
    // こうすることでテストが connect() 内部の非同期構造に依存しなくなる。
    // 待機中のタイマーが無ければ分かりやすいエラーを投げる。
    const runPendingRetryTimer = async () => {
      await vi.advanceTimersToNextTimerAsync();
    };

    beforeEach(() => {
      mockGetConfiguration.mockReturnValue({
        get: () => undefined,
      });
      // Note: this suite only exercises the connect()-level backoff timer.
      // newSessionWithRetry schedules its own 300ms auth-delay setTimeout
      // (see qwenConnectionHandler.ts), which is currently unreachable
      // because newSession is mocked to succeed on first attempt. If a future
      // test exercises that path, advance its timer with the same helper.
      //
      // 日本語
      // 注意: このスイートが検証するのは connect() レベルのバックオフ用タイマーだけ。
      // newSessionWithRetry は認証待ち用に独自の 300ms の setTimeout を登録する
      // （qwenConnectionHandler.ts 参照）が、newSession は初回で成功するようモックしているので、
      // 現状その経路には到達しない。将来その経路を試すテストを書く場合は、
      // 同じヘルパーでそのタイマーも進めること。
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('succeeds on first attempt without retry', async () => {
      await handler.connect(mockConnection, '/workspace', '/path/to/cli.js');

      expect(mockConnection.connect).toHaveBeenCalledTimes(1);
    });

    // 【補足】1 回目は起動失敗（reject）、2 回目は成功するようにモックし、
    // バックオフ待ちのタイマーを 1 回進めた後に接続が完了してセッションが作られることを確認する。
    // await せずに Promise を変数に受けておくのは、タイマーを進める操作を先に行う必要があるため。
    it('retries connect on spawn failure and succeeds on second attempt', async () => {
      (mockConnection.connect as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(
          new Error(
            'Qwen ACP process failed to start (exit code: null, signal: SIGTERM)',
          ),
        )
        .mockResolvedValueOnce(undefined);

      const connectPromise = handler.connect(
        mockConnection,
        '/workspace',
        '/path/to/cli.js',
      );

      await runPendingRetryTimer();
      await expect(connectPromise).resolves.toMatchObject({
        sessionCreated: true,
      });

      expect(mockConnection.connect).toHaveBeenCalledTimes(2);
    });

    // 【補足】常に失敗する場合、3 回試した後で最後のエラー（同じ Error オブジェクト）を
    // そのまま reject することを確認する。待ちは試行の間の 2 回だけなのでタイマーも 2 回進める。
    it('throws after exhausting all connect retry attempts (3 attempts)', async () => {
      const spawnError = new Error(
        'Qwen ACP process failed to start (exit code: null, signal: SIGTERM)',
      );
      (mockConnection.connect as ReturnType<typeof vi.fn>).mockRejectedValue(
        spawnError,
      );

      const connectPromise = handler.connect(
        mockConnection,
        '/workspace',
        '/path/to/cli.js',
      );
      // Attach a noop catch so the unhandled-rejection guard does not fire
      // while we drive the retry timers. The original promise is still the
      // one we assert on, so a runPendingRetryTimer() throw surfaces as
      // itself rather than being swallowed by .catch(e => e).
      //
      // 日本語
      // 再試行タイマーを進めている間に「未処理の reject（unhandled rejection）」検出が
      // 発火しないよう、何もしない catch を付けておく。検証対象は元の Promise のままなので、
      // runPendingRetryTimer() が投げた例外は .catch(e => e) に飲み込まれず、そのまま表面化する。
      connectPromise.catch(() => {});

      await runPendingRetryTimer();
      await runPendingRetryTimer();
      await expect(connectPromise).rejects.toBe(spawnError);

      expect(mockConnection.connect).toHaveBeenCalledTimes(3);
    });
  });
});
