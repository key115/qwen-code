/**
 * E2E tests for system controller features:
 * - setModel API for dynamic model switching
 *
 * 日本語
 * システムコントローラー機能の E2E テスト:
 * - 実行中にモデルを切り替える setModel API
 */

// 【補足】このファイルの役割: SDK の Query オブジェクト（query() の戻り値）が持つ制御用メソッド
// setModel()（会話の途中でモデルを変更）と supportedCommands()（CLI が受け付けるスラッシュコマンド一覧の取得）を
// 検証する。これらは SDK から CLI へ送る「制御リクエスト（control request）」で、通常のユーザー発話とは別経路で
// stdin/stdout の JSON メッセージとしてやり取りされる。
// モデルは fake-openai-server.ts の偽サーバーで、送信されたリクエストの model 名を後から確認できる。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  query,
  isSDKSystemMessage,
  isSDKResultMessage,
  type SDKUserMessage,
} from '@qwen-code/sdk';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  IS_CONTAINER_SANDBOX,
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
} from '../test-helper.js';
import {
  SDKTestHelper,
  createSharedTestOptions,
  createResultWaiter,
} from './test-helper.js';

const SHARED_TEST_OPTIONS = createSharedTestOptions();
const LOCAL_OPENAI_NO_PROXY = IS_CONTAINER_SANDBOX
  ? CONTAINER_SANDBOX_NO_PROXY
  : '127.0.0.1,localhost';
const FAKE_SERVER_OPTIONS = fakeServerHostOptions();
// 【補足】1 ターンの応答を待つ上限。CI は遅いので長めにする。
const RESPONSE_TIMEOUT_MS = process.env['CI'] ? 60000 : 30000;

// 【補足】CLI の LLM 接続先を偽サーバーに向けるオプション（subagents.test.ts などと同じ形）。
function fakeModelOptions(baseUrl: string) {
  return {
    model: 'fake-model',
    authType: 'openai' as const,
    env: {
      NO_PROXY: LOCAL_OPENAI_NO_PROXY,
      no_proxy: LOCAL_OPENAI_NO_PROXY,
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
    },
  };
}

describe('System Control (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    testDir = await helper.setup('system-control');
  });

  afterEach(async () => {
    await helper.cleanup();
  });

  // 【補足】setModel() の動作検証グループ。
  describe('setModel API', () => {
    // 【補足】3 ターンの会話の間に setModel を 2 回呼び、各ターンが新しいモデルで実行されることを確認する。
    // 流れ:
    // 1. ジェネレーターが 1 通目を送り、結果を待つ。テスト本体は 1 ターン目の result を待ってから
    //    setModel('fake-model-2') を呼び、resumeResolve1() でジェネレーターに 2 通目を送らせる。
    // 2. 同様に 2 ターン目の後で setModel('fake-model-3') → 3 通目。
    // 3. 検証: (a) system メッセージの model が順に fake-model → -2 → -3、
    //    (b) 偽サーバーが受け取ったリクエストの model 名も（連続重複を除くと）同じ順序。
    // 「setModel の完了を待ってから次の発話を送る」ように 2 段階で同期しているのは、モデル切替前に
    // 次の発話が処理されて検証が不安定になるのを防ぐため。
    it('should handle multiple model changes in sequence', async () => {
      const fakeServer = await startFakeOpenAIServer(
        () => ({ content: 'Done.' }),
        FAKE_SERVER_OPTIONS,
      );
      const sessionId = crypto.randomUUID();
      const resultWaiter = createResultWaiter(3);
      let resumeResolve1: (() => void) | null = null;
      let resumeResolve2: (() => void) | null = null;
      const resumePromise1 = new Promise<void>((resolve) => {
        resumeResolve1 = resolve;
      });
      const resumePromise2 = new Promise<void>((resolve) => {
        resumeResolve2 = resolve;
      });

      const generator = (async function* () {
        yield {
          type: 'user',
          session_id: sessionId,
          message: { role: 'user', content: 'First message' },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(0);
        await resumePromise1;
        await new Promise((resolve) => setTimeout(resolve, 200));

        yield {
          type: 'user',
          session_id: sessionId,
          message: { role: 'user', content: 'Second message' },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(1);
        await resumePromise2;
        await new Promise((resolve) => setTimeout(resolve, 200));

        yield {
          type: 'user',
          session_id: sessionId,
          message: { role: 'user', content: 'Third message' },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(2);
      })();

      const q = query({
        prompt: generator,
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          debug: false,
        },
      });

      try {
        const systemMessages: Array<{ model?: string }> = [];
        let turnCount = 0;
        const resolvers: Array<() => void> = [];
        const responsePromises = [
          new Promise<void>((resolve) => resolvers.push(resolve)),
          new Promise<void>((resolve) => resolvers.push(resolve)),
          new Promise<void>((resolve) => resolvers.push(resolve)),
        ];

        // 【補足】メッセージの読み取りは別の非同期タスク（即時実行 async 関数）で並行して回し、
        // テスト本体はその間に setModel などの制御を行う。Java でいう別スレッドの消費者ループに近いが、
        // JS はシングルスレッドのイベントループ上で await ごとに処理が切り替わる。
        const messageConsumer = (async () => {
          for await (const message of q) {
            if (isSDKSystemMessage(message)) {
              systemMessages.push({ model: message.model });
            }
            if (isSDKResultMessage(message)) {
              resultWaiter.notifyResult();
              // Resolve on result (one per turn), not assistant message
              // (which may fire multiple times per turn: thinking + text)
              // assistant メッセージではなく result（1 ターンに 1 回）で解決する
              // （assistant メッセージは思考 + テキストのように 1 ターンに複数回届くことがあるため）
              if (turnCount < resolvers.length) {
                resolvers[turnCount]?.();
                turnCount++;
              }
            }
          }
        })();

        // Wait for first response
        // 1 回目の応答を待つ
        // 【補足】Promise.race は先に決着した方を採用する。応答とタイムアウト用の reject を競わせ、
        // 応答が来なければ 'Timeout 1' で失敗させる（無限待ちを防ぐ）。
        await Promise.race([
          responsePromises[0],
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout 1')),
              RESPONSE_TIMEOUT_MS,
            ),
          ),
        ]);
        // First model change
        // 1 回目のモデル変更（完了を待ってから、ジェネレーターに 2 通目の送信を許可する）
        await q.setModel('fake-model-2');
        resumeResolve1!();

        // Wait for second response
        // 2 回目の応答を待つ
        await Promise.race([
          responsePromises[1],
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout 2')),
              RESPONSE_TIMEOUT_MS,
            ),
          ),
        ]);

        // Second model change
        // 2 回目のモデル変更
        await q.setModel('fake-model-3');
        resumeResolve2!();

        // Wait for third response
        // 3 回目の応答を待つ
        await Promise.race([
          responsePromises[2],
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout 3')),
              RESPONSE_TIMEOUT_MS,
            ),
          ),
        ]);
        await messageConsumer;

        // Verify we received system messages for each model
        // 各モデルについて system メッセージを受け取ったことを確認する
        expect(systemMessages.length).toBeGreaterThanOrEqual(3);
        expect(systemMessages[0].model).toBe('fake-model');
        expect(systemMessages[1].model).toBe('fake-model-2');
        expect(systemMessages[2].model).toBe('fake-model-3');
        // 【補足】偽サーバー側でも、実際に LLM へ送られた model 名を確認する。1 ターンで複数リクエストが
        // 飛ぶこともあるため、「直前と同じ値」を filter で除いて（連続重複の除去）切替の順序だけを比べる。
        const requestModels = fakeServer.requests
          .filter(({ body }) => body['stream'] === true)
          .map(({ body }) => body['model']);
        expect(
          requestModels.filter(
            (model, index) => index === 0 || model !== requestModels[index - 1],
          ),
        ).toEqual(['fake-model', 'fake-model-2', 'fake-model-3']);
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });

    // 【補足】close() 済みの Query に setModel を呼ぶと 'Query is closed' で reject されることを確認する
    // （終了した CLI プロセスへ制御リクエストを送って固まらないことの保証）。
    it('should throw error when setModel is called on closed query', async () => {
      const fakeServer = await startFakeOpenAIServer(
        () => ({ content: 'Done.' }),
        FAKE_SERVER_OPTIONS,
      );
      try {
        const q = query({
          prompt: 'Hello',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
          },
        });

        await q.close();

        await expect(q.setModel('fake-model-2')).rejects.toThrow(
          'Query is closed',
        );
      } finally {
        await fakeServer.close();
      }
    });
  });

  // 【補足】supportedCommands() の動作検証グループ。
  describe('supportedCommands API', () => {
    // 【補足】CLI が SDK（非対話モード）で使えるスラッシュコマンド一覧を返すことを確認する。
    // 検証内容: commands 配列があること、既定で許可される init / summary / compress を含むこと、
    // ソート済みであること、すべて空でない文字列であること。
    it('should return list of supported slash commands', async () => {
      const fakeServer = await startFakeOpenAIServer(
        () => ({ content: 'Done.' }),
        FAKE_SERVER_OPTIONS,
      );
      const sessionId = crypto.randomUUID();
      const resultWaiter = createResultWaiter(1);
      const generator = (async function* () {
        yield {
          type: 'user',
          session_id: sessionId,
          message: { role: 'user', content: 'Hello' },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(0);
      })();

      const q = query({
        prompt: generator,
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          debug: false,
        },
      });

      try {
        const result = await q.supportedCommands();
        // Start consuming messages to trigger initialization
        // 初期化を進めるため、メッセージの読み取りを開始する
        // 【補足】出力を読み続けないと、ターンが完了せずジェネレーターも終わらないため、結果は使わず読み捨てる。
        const messageConsumer = (async () => {
          try {
            for await (const _message of q) {
              if (isSDKResultMessage(_message)) {
                resultWaiter.notifyResult();
              }
              // Just consume messages
              // メッセージを読み捨てるだけ
            }
          } catch (error) {
            // Ignore errors from query being closed
            // Query が閉じられたことによるエラーは無視する（それ以外は再送出）
            if (error instanceof Error && error.message !== 'Query is closed') {
              throw error;
            }
          }
        })();

        // Verify result structure
        // 結果の構造を確認する
        expect(result).toBeDefined();
        expect(result).toHaveProperty('commands');
        expect(Array.isArray(result?.['commands'])).toBe(true);

        const commands = result?.['commands'] as string[];

        // Verify default allowed built-in commands are present
        // 既定で許可されている組み込みコマンドが含まれていることを確認する
        expect(commands).toContain('init');
        expect(commands).toContain('summary');
        expect(commands).toContain('compress');

        // Verify commands are sorted
        // コマンドがソート済みであることを確認する（コピーをソートして元と比較）
        const sortedCommands = [...commands].sort();
        expect(commands).toEqual(sortedCommands);

        // Verify all commands are strings
        // すべてのコマンドが空でない文字列であることを確認する
        commands.forEach((cmd) => {
          expect(typeof cmd).toBe('string');
          expect(cmd.length).toBeGreaterThan(0);
        });

        await q.close();
        await messageConsumer;
      } catch (error) {
        await q.close();
        throw error;
      } finally {
        await fakeServer.close();
      }
    });

    // 【補足】close() 済みの Query に supportedCommands を呼ぶと 'Query is closed' で reject されることを確認する。
    it('should throw error when supportedCommands is called on closed query', async () => {
      const fakeServer = await startFakeOpenAIServer(
        () => ({ content: 'Done.' }),
        FAKE_SERVER_OPTIONS,
      );
      try {
        const q = query({
          prompt: 'Hello',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
          },
        });

        await q.close();

        await expect(q.supportedCommands()).rejects.toThrow('Query is closed');
      } finally {
        await fakeServer.close();
      }
    });
  });
});
