/**
 * E2E tests for permission control features:
 * - canUseTool callback parameter
 * - setPermissionMode API
 *
 * 日本語
 * 権限制御（permission control）機能の E2E テスト:
 * - canUseTool コールバック引数
 * - setPermissionMode API
 */

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'vitest';
import {
  query,
  isSDKResultMessage,
  type SDKMessage,
  type SDKUserMessage,
} from '@qwen-code/sdk';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  IS_CONTAINER_SANDBOX,
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
} from '../test-helper.js';
import {
  SDKTestHelper,
  createSharedTestOptions,
  findAllToolResultBlocks,
  hasSuccessfulToolResults,
  hasErrorToolResults,
  findSystemMessage,
  createResultWaiter,
} from './test-helper.js';
// 【補足】このファイルの役割: SDK からツール実行の可否を制御する仕組みを、実際の CLI とフェイク LLM サーバーで検証する。
// - canUseTool: CLI が「このツールを実行してよいか」を尋ねてきたとき（制御リクエスト）に SDK 利用者のコールバックで
//   allow / deny を返す仕組み。引数としてツール名・入力・suggestions（提案される許可ルール）・中断シグナルを受け取る。
// - permissionMode（承認モード ApprovalMode）: 'default'（書き込み系は確認が必要）、'plan'（書き込み・シェルを禁止）、
//   'auto-edit'（ファイル編集を自動承認）、'yolo'（すべて自動承認）。setPermissionMode() で会話途中に切り替えられる。
// フェイクサーバー（../fake-openai-server.ts）が「write_file を呼べ」などのツール呼び出しを決定的に返すので、
// 実モデルのように「テキストで答えてツールを呼ばない」ことによる不安定さ（flaky）が無い。
// ツール結果の成否判定には ./test-helper.ts の hasSuccessfulToolResults / hasErrorToolResults などを使う。

// 【補足】各テスト・各待ち合わせの上限時間（60 秒）。
const TEST_TIMEOUT = 60000;
const SHARED_TEST_OPTIONS = createSharedTestOptions();
const LOCAL_OPENAI_NO_PROXY = IS_CONTAINER_SANDBOX
  ? CONTAINER_SANDBOX_NO_PROXY
  : '127.0.0.1,localhost';
const FAKE_SERVER_OPTIONS = fakeServerHostOptions();
// 【補足】テストごとに作る、隔離された QWEN_HOME（グローバル設定・メモリの置き場所）のパス。beforeEach で設定される。
let isolatedQwenHome: string;

// 【補足】フェイクサーバーに接続させるための query() オプション。CLI 子プロセスの環境変数にダミーの API キーと
// フェイクサーバーの URL を渡し、QWEN_HOME も隔離ディレクトリに向ける（他のテストファイルの状態を持ち込まないため）。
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
      QWEN_HOME: isolatedQwenHome,
    },
  };
}

// 【補足】常に 'Done.' というテキストだけを返すフェイクサーバー（ツールを呼ばないケース用）。
function startFakeTextServer() {
  return startFakeOpenAIServer(
    () => ({ content: 'Done.' }),
    FAKE_SERVER_OPTIONS,
  );
}

/** Returns a tool call on request 0, then plain text for all subsequent requests. （リクエスト 0 でツール呼び出しを返し、以降のリクエストにはすべて通常テキストを返す。） */
function startFakeToolServer(toolName: string, input: Record<string, unknown>) {
  return startFakeOpenAIServer(({ requestIndex }) => {
    if (requestIndex === 0) {
      return { toolCalls: [fakeToolCall(toolName, input)] };
    }
    return { content: 'Done.' };
  }, FAKE_SERVER_OPTIONS);
}

/** True when any user message in the request body contains `text`. （リクエスト本文のいずれかの user メッセージが `text` を含むとき true を返す。） */
function userMessageContains(
  body: Record<string, unknown>,
  text: string,
): boolean {
  const messages =
    (body['messages'] as Array<{ role: string; content: unknown }>) ?? [];
  return messages.some(
    (m) => m.role === 'user' && JSON.stringify(m.content).includes(text),
  );
}

/** Serves a tool call on the first request whose user messages contain `triggerText`. （user メッセージが `triggerText` を含む最初のリクエストにだけツール呼び出しを返す。） */
// 【補足】リクエスト番号ではなく内容で判定する版。マルチターンのテストで「2 ターン目の発話が来たときだけ」
// ツールを呼ばせたい場合に使う（1 ターン目の挨拶でツールを消費しないようにする）。
function startFakeToolServerOnMatch(
  triggerText: string,
  toolName: string,
  input: Record<string, unknown>,
) {
  let served = false;
  return startFakeOpenAIServer(({ body }) => {
    if (!served && userMessageContains(body, triggerText)) {
      served = true;
      return { toolCalls: [fakeToolCall(toolName, input)] };
    }
    return { content: 'Done.' };
  }, FAKE_SERVER_OPTIONS);
}

/**
 * Factory function that creates a streaming input with a control point.
 * After the first message is yielded, the generator waits for a resume signal,
 * allowing the test code to call query instance methods like setPermissionMode.
 *
 * 日本語
 * 「制御点」付きのストリーミング入力を作るファクトリ関数。
 * 最初のメッセージを yield した後、ジェネレーターは再開シグナル（resume）を待つので、
 * その間にテストコードが setPermissionMode などのクエリインスタンスのメソッドを呼べる。
 * 【補足】流れ: 1 通目を送る → 1 ターン目の result を待つ → resume() を待つ → 200ms 待つ → 2 通目を送る → 2 ターン目の result を待つ。
 * 戻り値の generator を query() の prompt に渡し、resume をテストから呼ぶ。
 */
function createStreamingInputWithControlPoint(
  firstMessage: string,
  secondMessage: string,
  resultWaiter: { waitForResult: (index: number) => Promise<void> },
): {
  generator: AsyncIterable<SDKUserMessage>;
  resume: () => void;
} {
  let resumeResolve: (() => void) | null = null;
  const resumePromise = new Promise<void>((resolve) => {
    resumeResolve = resolve;
  });

  const generator = (async function* () {
    const sessionId = crypto.randomUUID();

    yield {
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: firstMessage,
      },
      parent_tool_use_id: null,
    } as SDKUserMessage;

    await resultWaiter.waitForResult(0);

    await resumePromise;

    await new Promise((resolve) => setTimeout(resolve, 200));

    yield {
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: secondMessage,
      },
      parent_tool_use_id: null,
    } as SDKUserMessage;

    await resultWaiter.waitForResult(1);
  })();

  const resume = () => {
    if (resumeResolve) {
      resumeResolve();
    }
  };

  return { generator, resume };
}

describe('Permission Control (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;

  beforeAll(() => {
    //process.env['DEBUG'] = '1';
    // 【補足】（上の行の訳）デバッグ時はコメントを外して DEBUG=1 を有効にする。
  });

  afterAll(() => {
    delete process.env['DEBUG'];
  });

  beforeEach(async () => {
    helper = new SDKTestHelper();
    // This suite scripts the fake model server by request index, so nothing
    // may issue a model request before the turn under test. Give the file its
    // own QWEN_HOME and switch managed auto memory off: with the shared
    // hermetic home, earlier files' memory extraction leaves docs that the
    // pre-turn recall prefetch picks up, and that selector request consumes
    // the scripted index-0 tool call (#11394).
    // このスイートはリクエスト番号でフェイクモデルサーバーの応答を台本化しているので、テスト対象のターンより前に
    // モデルへのリクエストが発生してはならない。そこでこのファイル専用の QWEN_HOME を用意し、管理された自動メモリ
    // （managed auto memory）を無効化する。共有の隔離 home を使うと、先に実行された他ファイルのメモリ抽出が残した
    // ドキュメントを、ターン前の想起プリフェッチ（recall prefetch）が拾い、その選択用リクエストが台本の
    // index 0 のツール呼び出しを消費してしまう（#11394）。
    testDir = await helper.setup('permission-control', {
      settings: {
        fastModel: 'openai:fake-model',
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
      },
    });
    isolatedQwenHome = await helper.mkdir('global-qwen-home');
  });

  afterEach(async () => {
    await helper.cleanup();
  });

  // 【補足】canUseTool コールバックの基本動作（deny / allow、suggestions・signal の受け渡し）を検証するグループ。
  describe('canUseTool callback parameter', () => {
    // 【補足】deny を返すと、ツールはエラー結果になりファイルは作られないこと。コールバックには正しいツール名と入力が渡ること。
    it('should invoke canUseTool callback and deny tool execution', async () => {
      const toolCalls: Array<{
        toolName: string;
        input: Record<string, unknown>;
      }> = [];
      const fileName = 'denied.txt';
      const input = {
        file_path: helper.getPath(fileName),
        content: 'denied',
      };
      const fakeServer = await startFakeToolServer('write_file', input);

      const q = query({
        prompt: `Create ${fileName}.`,
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          permissionMode: 'default',
          cwd: testDir,
          coreTools: ['write_file'],
          canUseTool: async (toolName, input) => {
            toolCalls.push({ toolName, input });
            return {
              behavior: 'deny',
              message: 'Tool execution denied by user.',
            };
          },
        },
      });

      try {
        const messages: SDKMessage[] = [];
        for await (const message of q) {
          messages.push(message);
        }

        expect(toolCalls).toEqual([{ toolName: 'write_file', input }]);
        expect(hasErrorToolResults(messages)).toBe(true);
        expect(helper.fileExists(fileName)).toBe(false);
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });

    // 【補足】allow を返すと、ツールが実行されて実際にファイルが書かれること。
    it('should allow tool execution when canUseTool returns allow', async () => {
      let callbackInvoked = false;
      const fileName = 'hello.txt';
      const fakeServer = await startFakeToolServer('write_file', {
        file_path: helper.getPath(fileName),
        content: 'world',
      });

      const q = query({
        prompt: `Create ${fileName}.`,
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          permissionMode: 'default',
          cwd: testDir,
          coreTools: ['write_file'],
          canUseTool: async (toolName, input) => {
            callbackInvoked = true;
            return {
              behavior: 'allow',
              updatedInput: input,
            };
          },
        },
      });

      try {
        const messages: SDKMessage[] = [];
        for await (const message of q) {
          messages.push(message);
        }

        expect(callbackInvoked).toBe(true);
        expect(hasSuccessfulToolResults(messages)).toBe(true);
        await expect(helper.readFile(fileName)).resolves.toBe('world');
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });

    // 【補足】canUseTool の第 3 引数 options.suggestions に、許可／拒否の候補（type: 'allow' と 'deny'）が渡されること。
    it('should pass suggestions to canUseTool callback', async () => {
      let receivedSuggestions: unknown;
      const fakeServer = await startFakeToolServer('write_file', {
        file_path: helper.getPath('data.txt'),
        content: 'data',
      });

      const q = query({
        prompt: 'Create data.txt.',
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          permissionMode: 'default',
          cwd: testDir,
          coreTools: ['write_file'],
          canUseTool: async (toolName, input, options) => {
            receivedSuggestions = options?.suggestions;
            return {
              behavior: 'allow',
              updatedInput: input,
            };
          },
        },
      });

      try {
        for await (const _message of q) {
          // Consume all messages. （全メッセージを読み捨てる）
        }

        expect(receivedSuggestions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'allow' }),
            expect.objectContaining({ type: 'deny' }),
          ]),
        );
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });

    // 【補足】canUseTool の第 3 引数 options.signal に AbortSignal が渡されること（ターン中断時に利用者側の処理も止められるようにするため）。
    it('should pass abort signal to canUseTool callback', async () => {
      let receivedSignal: AbortSignal | undefined = undefined;

      // Drive the turn with a fake model that deterministically requests a
      // write_file call. In default mode write_file requires permission, so
      // canUseTool always fires — a real model may answer in text and never
      // invoke the callback, which is the flake this guards against.
      // フェイクモデルで、決定的に write_file 呼び出しを要求するターンを作る。default モードでは write_file に
      // 許可が必要なので、canUseTool は必ず呼ばれる。実モデルだとテキストで答えてコールバックを一度も呼ばないことがあり、
      // それがこの対策で防いでいる不安定さ（flake）である。
      const fakeServer = await startFakeToolServer('write_file', {
        file_path: helper.getPath('signal.txt'),
        content: 'signal test',
      });

      const q = query({
        prompt: 'Create a file named signal.txt',
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          permissionMode: 'default',
          cwd: testDir,
          coreTools: ['write_file'],
          canUseTool: async (toolName, input, options) => {
            receivedSignal = options?.signal;
            return {
              behavior: 'allow',
              updatedInput: input,
            };
          },
        },
      });

      try {
        for await (const _message of q) {
          // Consume all messages （全メッセージを読み捨てる）
        }

        expect(receivedSignal).toBeDefined();
        expect(receivedSignal).toBeInstanceOf(AbortSignal);
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });
  });

  // 【補足】会話の途中で setPermissionMode() を呼び、次のターンから新しいモードが効くことを検証するグループ。
  // いずれも createStreamingInputWithControlPoint で「1 ターン目 → モード変更 → resume → 2 ターン目」という流れを作る。
  describe('setPermissionMode API', () => {
    // 【補足】default → yolo に切り替えても会話が続行できる（2 ターン目の result が届く）ことを確認する。
    it('should continue after changing permission mode from default to yolo', async () => {
      const fakeServer = await startFakeTextServer();
      const resultWaiter = createResultWaiter(2);
      const { generator, resume } = createStreamingInputWithControlPoint(
        'What is 1 + 1?',
        'What is 2 + 2?',
        resultWaiter,
      );

      const q = query({
        prompt: generator,
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          permissionMode: 'default',
          debug: true,
        },
      });

      try {
        const resolvers: {
          first?: () => void;
          second?: () => void;
        } = {};
        const firstResponsePromise = new Promise<void>((resolve) => {
          resolvers.first = resolve;
        });
        const secondResponsePromise = new Promise<void>((resolve) => {
          resolvers.second = resolve;
        });

        let firstResponseReceived = false;
        let secondResponseReceived = false;

        // 【補足】読み取りループを await せずにバックグラウンドで回し、result を受け取るたびに対応する Promise を解決する。
        (async () => {
          for await (const message of q) {
            if (isSDKResultMessage(message)) {
              // Resolve on result (one per turn), not assistant message
              // (which may fire multiple times per turn: thinking + text)
              // assistant メッセージ（1 ターンに複数回来ることがある: 思考 + テキスト）ではなく、
              // result（1 ターンに 1 回）を受け取ったときに解決する。
              if (!firstResponseReceived) {
                firstResponseReceived = true;
                resolvers.first?.();
              } else if (!secondResponseReceived) {
                secondResponseReceived = true;
                resolvers.second?.();
              }
              resultWaiter.notifyResult();
            }
          }
        })();

        // 【補足】1 ターン目の完了とタイムアウトを競わせ、ハング時は明確なエラーで失敗させる。
        await Promise.race([
          firstResponsePromise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout waiting for first response')),
              TEST_TIMEOUT,
            ),
          ),
        ]);

        expect(firstResponseReceived).toBe(true);

        await q.setPermissionMode('yolo');

        resume();

        await Promise.race([
          secondResponsePromise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout waiting for second response')),
              TEST_TIMEOUT,
            ),
          ),
        ]);

        expect(secondResponseReceived).toBe(true);
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });

    // 【補足】yolo → plan に切り替えた後は、canUseTool が allow を返しても write_file がブロックされ、ファイルが作られないこと。
    it('should block write tools after changing permission mode from yolo to plan', async () => {
      const fileName = 'plan-after-switch.txt';
      const fakeServer = await startFakeToolServerOnMatch(
        `Create ${fileName}`,
        'write_file',
        { file_path: helper.getPath(fileName), content: 'should be blocked' },
      );
      const resultWaiter = createResultWaiter(2);
      const { generator, resume } = createStreamingInputWithControlPoint(
        'Hello',
        `Create ${fileName}.`,
        resultWaiter,
      );

      const q = query({
        prompt: generator,
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          permissionMode: 'yolo',
          coreTools: ['write_file'],
          canUseTool: async (_toolName, input) => ({
            behavior: 'allow',
            updatedInput: input,
          }),
        },
      });

      try {
        const messages: SDKMessage[] = [];
        const resolvers: {
          first?: () => void;
          second?: () => void;
        } = {};
        const firstResponsePromise = new Promise<void>((resolve) => {
          resolvers.first = resolve;
        });
        const secondResponsePromise = new Promise<void>((resolve) => {
          resolvers.second = resolve;
        });

        let firstResponseReceived = false;
        let secondResponseReceived = false;

        (async () => {
          for await (const message of q) {
            messages.push(message);
            if (isSDKResultMessage(message)) {
              // Resolve on result (one per turn), not assistant message
              // (which may fire multiple times per turn: thinking + text)
              // assistant メッセージ（1 ターンに複数回来ることがある: 思考 + テキスト）ではなく、
              // result（1 ターンに 1 回）を受け取ったときに解決する。
              if (!firstResponseReceived) {
                firstResponseReceived = true;
                resolvers.first?.();
              } else if (!secondResponseReceived) {
                secondResponseReceived = true;
                resolvers.second?.();
              }
              resultWaiter.notifyResult();
            }
          }
        })();

        await Promise.race([
          firstResponsePromise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout waiting for first response')),
              TEST_TIMEOUT,
            ),
          ),
        ]);

        expect(firstResponseReceived).toBe(true);

        await q.setPermissionMode('plan');

        resume();

        await Promise.race([
          secondResponsePromise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout waiting for second response')),
              TEST_TIMEOUT,
            ),
          ),
        ]);

        expect(secondResponseReceived).toBe(true);
        expect(hasErrorToolResults(messages)).toBe(true);
        expect(helper.fileExists(fileName)).toBe(false);
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });

    // 【補足】default → auto-edit に切り替えた後は、write_file が自動承認され canUseTool が呼ばれないこと。
    it('should auto-approve write tools after changing permission mode to auto-edit', async () => {
      let callbackInvoked = false;
      const fileName = 'auto-edit-after-switch.txt';
      const fakeServer = await startFakeToolServerOnMatch(
        `Create ${fileName}`,
        'write_file',
        { file_path: helper.getPath(fileName), content: 'auto-edit works' },
      );
      const resultWaiter = createResultWaiter(2);
      const { generator, resume } = createStreamingInputWithControlPoint(
        'Hello',
        `Create ${fileName}.`,
        resultWaiter,
      );

      const q = query({
        prompt: generator,
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          permissionMode: 'default',
          coreTools: ['write_file'],
          canUseTool: async (_toolName, input) => {
            callbackInvoked = true;
            return {
              behavior: 'allow',
              updatedInput: input,
            };
          },
        },
      });

      try {
        const messages: SDKMessage[] = [];
        const resolvers: {
          first?: () => void;
          second?: () => void;
        } = {};
        const firstResponsePromise = new Promise<void>((resolve) => {
          resolvers.first = resolve;
        });
        const secondResponsePromise = new Promise<void>((resolve) => {
          resolvers.second = resolve;
        });

        let firstResponseReceived = false;
        let secondResponseReceived = false;

        (async () => {
          for await (const message of q) {
            messages.push(message);
            if (isSDKResultMessage(message)) {
              // Resolve on result (one per turn), not assistant message
              // (which may fire multiple times per turn: thinking + text)
              // assistant メッセージ（1 ターンに複数回来ることがある: 思考 + テキスト）ではなく、
              // result（1 ターンに 1 回）を受け取ったときに解決する。
              if (!firstResponseReceived) {
                firstResponseReceived = true;
                resolvers.first?.();
              } else if (!secondResponseReceived) {
                secondResponseReceived = true;
                resolvers.second?.();
              }
              resultWaiter.notifyResult();
            }
          }
        })();

        await Promise.race([
          firstResponsePromise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout waiting for first response')),
              TEST_TIMEOUT,
            ),
          ),
        ]);

        expect(firstResponseReceived).toBe(true);

        await q.setPermissionMode('auto-edit');

        resume();

        await Promise.race([
          secondResponsePromise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout waiting for second response')),
              TEST_TIMEOUT,
            ),
          ),
        ]);

        expect(secondResponseReceived).toBe(true);
        expect(hasSuccessfulToolResults(messages)).toBe(true);
        expect(callbackInvoked).toBe(false);
        await expect(helper.readFile(fileName)).resolves.toBe(
          'auto-edit works',
        );
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });

    // 【補足】close() 済みのクエリで setPermissionMode() を呼ぶと 'Query is closed' で reject されること。
    // その後 8 秒待ち、制御リクエストのタイムアウト（5 秒）が後から未処理例外として発生しないことも確認している。
    it('should throw error when setPermissionMode is called on closed query', async () => {
      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          permissionMode: 'default',
          timeout: {
            /**
             * We use a short control request timeout and
             * wait till the time exceeded to test if
             * an immediate close() will raise an query close
             * error and no other uncaught timeout error
             *
             * 日本語
             * 制御リクエストのタイムアウトを短くし、その時間を過ぎるまで待つことで、
             * すぐに close() した場合に「クエリが閉じられた」エラーだけが発生し、
             * 他の捕捉されないタイムアウトエラーが起きないことを確かめる。
             */
            controlRequest: 5000,
          },
        },
      });

      await q.close();

      await expect(q.setPermissionMode('yolo')).rejects.toThrow(
        'Query is closed',
      );

      await new Promise((resolve) => setTimeout(resolve, 8000));
    }, 15_000); // 【補足】it の第 3 引数はこのテストのタイムアウト（15 秒）。
  });

  // 【補足】canUseTool と setPermissionMode の組み合わせを検証するグループ。
  describe('canUseTool and setPermissionMode integration', () => {
    // 【補足】default では 1 回目の write_file で canUseTool が呼ばれるが、yolo へ切り替えた後の 2 回目では呼ばれない
    // （toolCalls の件数が 1 のまま）ことを確認する。
    it('should stop invoking canUseTool after changing to yolo mode', async () => {
      const toolCalls: Array<{
        toolName: string;
        input: Record<string, unknown>;
      }> = [];
      const firstFile = 'first.txt';
      const secondFile = 'second.txt';
      let firstToolServed = false;
      let secondToolServed = false;
      // 【補足】フェイクモデルは、リクエストの tools に write_file が含まれる（＝本来のツール一覧を持つメインの会話リクエスト）
      // ときだけツール呼び出しを返す。補助的なリクエストで台本を消費しないための判定と思われる【推測】。
      const fakeServer = await startFakeOpenAIServer(({ body }) => {
        const tools = body['tools'];
        const advertisesWriteFile =
          Array.isArray(tools) &&
          tools.some(
            (entry) =>
              (entry as { function?: { name?: unknown } }).function?.name ===
              'write_file',
          );
        if (!firstToolServed && advertisesWriteFile) {
          firstToolServed = true;
          return {
            toolCalls: [
              fakeToolCall('write_file', {
                file_path: helper.getPath(firstFile),
                content: 'first',
              }),
            ],
          };
        }
        if (
          !secondToolServed &&
          advertisesWriteFile &&
          userMessageContains(body, `Create ${secondFile}.`)
        ) {
          secondToolServed = true;
          return {
            toolCalls: [
              fakeToolCall('write_file', {
                file_path: helper.getPath(secondFile),
                content: 'second',
              }),
            ],
          };
        }
        return { content: 'Done.' };
      }, FAKE_SERVER_OPTIONS);

      const resultWaiter = createResultWaiter(2);
      const { generator, resume } = createStreamingInputWithControlPoint(
        `Create ${firstFile}.`,
        `Create ${secondFile}.`,
        resultWaiter,
      );

      const q = query({
        prompt: generator,
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          permissionMode: 'default',
          cwd: testDir,
          coreTools: ['write_file'],
          canUseTool: async (toolName, input) => {
            toolCalls.push({ toolName, input });
            return {
              behavior: 'allow',
              updatedInput: input,
            };
          },
        },
      });

      try {
        const resolvers: {
          first?: () => void;
          second?: () => void;
        } = {};
        const firstResponsePromise = new Promise<void>((resolve) => {
          resolvers.first = resolve;
        });
        const secondResponsePromise = new Promise<void>((resolve) => {
          resolvers.second = resolve;
        });

        let firstResponseReceived = false;
        let secondResponseReceived = false;

        (async () => {
          for await (const message of q) {
            if (isSDKResultMessage(message)) {
              if (!firstResponseReceived) {
                firstResponseReceived = true;
                resolvers.first?.();
              } else if (!secondResponseReceived) {
                secondResponseReceived = true;
                resolvers.second?.();
              }
              resultWaiter.notifyResult();
            }
          }
        })();

        await Promise.race([
          firstResponsePromise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout waiting for first response')),
              TEST_TIMEOUT,
            ),
          ),
        ]);

        expect(firstResponseReceived).toBe(true);
        expect(toolCalls).toHaveLength(1);
        await expect(helper.readFile(firstFile)).resolves.toBe('first');

        await q.setPermissionMode('yolo');

        resume();

        await Promise.race([
          secondResponsePromise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('Timeout waiting for second response')),
              TEST_TIMEOUT,
            ),
          ),
        ]);

        expect(secondResponseReceived).toBe(true);
        expect(toolCalls).toHaveLength(1);
        await expect(helper.readFile(secondFile)).resolves.toBe('second');
      } finally {
        await q.close();
        await fakeServer.close();
      }
    });
  });

  // 【補足】各承認モード（ApprovalMode）単体での振る舞いを検証するグループ。
  describe('ApprovalMode behavior tests', () => {
    // 【補足】default モード: 確認が必要なツールは確認を求め、読み取り専用ツールは確認なしで実行する。
    describe('default mode', () => {
      // 【補足】canUseTool を渡さない SDK 利用では確認に答える手段が無いため、確認が必要なツールは自動的に拒否（denied）される。
      it(
        'should auto-deny tools requiring confirmation without canUseTool callback',
        async () => {
          const fileName = 'test-default-deny.txt';
          const fakeServer = await startFakeToolServer('write_file', {
            file_path: helper.getPath(fileName),
            content: 'hello',
          });
          const q = query({
            prompt: `Create ${fileName}.`,
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'default',
              cwd: testDir,
              coreTools: ['write_file'],
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasErrorToolResults(messages)).toBe(true);
            const errorResults = findAllToolResultBlocks(messages).filter(
              (r) => r.isError,
            );
            expect(errorResults[0].content.toLowerCase()).toContain('denied');
            expect(helper.fileExists(fileName)).toBe(false);
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );

      it(
        'should execute read-only tools without confirmation',
        async () => {
          const fileName = 'read-only-test.txt';
          await helper.createFile(fileName, 'content for read-only test');
          const fakeServer = await startFakeToolServer('read_file', {
            file_path: helper.getPath(fileName),
          });

          const q = query({
            prompt: `Read ${fileName}.`,
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'default',
              cwd: testDir,
              coreTools: ['read_file'],
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasSuccessfulToolResults(messages)).toBe(true);
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );
    });

    // 【補足】yolo モード: すべてのツール（シェルコマンド含む）を確認なしで実行し、canUseTool も呼ばない。
    describe('yolo mode', () => {
      it(
        'should auto-approve tools without invoking canUseTool callback',
        async () => {
          let callbackInvoked = false;
          const fileName = 'test-yolo-no-callback.txt';
          const fakeServer = await startFakeToolServer('write_file', {
            file_path: helper.getPath(fileName),
            content: 'yolo',
          });

          const q = query({
            prompt: `Create ${fileName}.`,
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'yolo',
              cwd: testDir,
              coreTools: ['write_file'],
              canUseTool: async (toolName, input) => {
                callbackInvoked = true;
                return {
                  behavior: 'allow',
                  updatedInput: input,
                };
              },
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasSuccessfulToolResults(messages)).toBe(true);
            expect(callbackInvoked).toBe(false);
            await expect(helper.readFile(fileName)).resolves.toBe('yolo');
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );

      it(
        'should execute shell commands without confirmation in yolo mode',
        async () => {
          const fakeServer = await startFakeToolServer('run_shell_command', {
            command: 'echo "dangerous operation"',
          });

          const q = query({
            prompt: 'Run command: echo "dangerous operation"',
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'yolo',
              cwd: testDir,
              coreTools: ['run_shell_command'],
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasSuccessfulToolResults(messages)).toBe(true);
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );
    });

    // 【補足】plan モード: 計画だけを立てるモード。書き込み・編集・シェル実行は canUseTool が allow でもブロックされ、
    // エラー結果に 'plan mode' という文言が含まれる。読み取りツールは確認なしで実行できる。
    describe('plan mode', () => {
      it(
        'should have permission_mode set to plan in system message',
        async () => {
          const fakeServer = await startFakeTextServer();
          const q = query({
            prompt: 'List files in the current directory',
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'plan',
              cwd: testDir,
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            const systemMessage = findSystemMessage(messages, 'init');
            expect(systemMessage).not.toBeNull();
            expect(systemMessage!.permission_mode).toBe('plan');
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );

      it(
        'should block write tools in plan mode',
        async () => {
          const fileName = 'test-plan-write.txt';
          const fakeServer = await startFakeToolServer('write_file', {
            file_path: helper.getPath(fileName),
            content: 'blocked',
          });

          const q = query({
            prompt: `Create ${fileName}.`,
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'plan',
              cwd: testDir,
              coreTools: ['write_file'],
              canUseTool: async (_toolName, input) => ({
                behavior: 'allow',
                updatedInput: input,
              }),
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasErrorToolResults(messages)).toBe(true);
            const errorResults = findAllToolResultBlocks(messages).filter(
              (r) => r.isError,
            );
            expect(errorResults[0].content.toLowerCase()).toContain(
              'plan mode',
            );
            expect(helper.fileExists(fileName)).toBe(false);
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );

      it(
        'should block edit tool in plan mode',
        async () => {
          const fileName = 'test-plan-edit.txt';
          await helper.createFile(fileName, 'old content');
          const filePath = helper.getPath(fileName);
          // Read the file first so prior-read enforcement passes and the
          // plan-mode policy is the gate that actually blocks the edit.
          // 先にファイルを読ませて「事前の読み取り」チェックを通過させ、編集を実際にブロックするのが
          // plan モードのポリシーになるようにする。
          const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
            if (requestIndex === 0) {
              return {
                toolCalls: [fakeToolCall('read_file', { file_path: filePath })],
              };
            }
            if (requestIndex === 1) {
              return {
                toolCalls: [
                  fakeToolCall('edit', {
                    file_path: filePath,
                    old_string: 'old',
                    new_string: 'new',
                  }),
                ],
              };
            }
            return { content: 'Done.' };
          }, FAKE_SERVER_OPTIONS);

          const q = query({
            prompt: `Edit ${fileName}.`,
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'plan',
              cwd: testDir,
              coreTools: ['read_file', 'edit'],
              canUseTool: async (_toolName, input) => ({
                behavior: 'allow',
                updatedInput: input,
              }),
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasErrorToolResults(messages)).toBe(true);
            const errorResults = findAllToolResultBlocks(messages).filter(
              (r) => r.isError,
            );
            expect(errorResults[0].content.toLowerCase()).toContain(
              'plan mode',
            );
            await expect(helper.readFile(fileName)).resolves.toBe(
              'old content',
            );
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );

      it(
        'should block run_shell_command in plan mode',
        async () => {
          const fakeServer = await startFakeToolServer('run_shell_command', {
            command: 'touch plan-shell-blocked.txt',
          });

          const q = query({
            prompt: 'Run touch plan-shell-blocked.txt.',
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'plan',
              cwd: testDir,
              coreTools: ['run_shell_command'],
              canUseTool: async (_toolName, input) => ({
                behavior: 'allow',
                updatedInput: input,
              }),
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasErrorToolResults(messages)).toBe(true);
            const errorResults = findAllToolResultBlocks(messages).filter(
              (r) => r.isError,
            );
            expect(errorResults[0].content.toLowerCase()).toContain(
              'plan mode',
            );
            expect(helper.fileExists('plan-shell-blocked.txt')).toBe(false);
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );

      it(
        'should allow read tools without invoking canUseTool callback',
        async () => {
          let callbackInvoked = false;
          const fileName = 'test-plan-read.txt';
          await helper.createFile(fileName, 'plan read');
          const fakeServer = await startFakeToolServer('read_file', {
            file_path: helper.getPath(fileName),
          });

          const q = query({
            prompt: `Read ${fileName}.`,
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'plan',
              cwd: testDir,
              coreTools: ['read_file'],
              canUseTool: async (toolName, input) => {
                callbackInvoked = true;
                return {
                  behavior: 'allow',
                  updatedInput: input,
                };
              },
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasSuccessfulToolResults(messages)).toBe(true);
            expect(callbackInvoked).toBe(false);
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );
    });

    // 【補足】auto-edit モード: ファイル書き込み・編集は自動承認（canUseTool は呼ばれない）、読み取りも確認なし。
    describe('auto-edit mode', () => {
      it(
        'should auto-approve write tools without invoking canUseTool callback',
        async () => {
          let callbackInvoked = false;
          const fileName = 'test-auto-edit-no-callback.txt';
          const fakeServer = await startFakeToolServer('write_file', {
            file_path: helper.getPath(fileName),
            content: 'auto-edit callback test',
          });

          const q = query({
            prompt: `Create ${fileName}.`,
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              permissionMode: 'auto-edit',
              cwd: testDir,
              coreTools: ['write_file'],
              canUseTool: async (toolName, input) => {
                callbackInvoked = true;
                return {
                  behavior: 'allow',
                  updatedInput: input,
                };
              },
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasSuccessfulToolResults(messages)).toBe(true);
            expect(callbackInvoked).toBe(false);
            await expect(helper.readFile(fileName)).resolves.toBe(
              'auto-edit callback test',
            );
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );

      it(
        'should execute read-only tools without confirmation',
        async () => {
          const fileName = 'test-read-file.txt';
          await helper.createFile(
            fileName,
            'This is a test file for read-only tool verification.',
          );
          const fakeServer = await startFakeToolServer('read_file', {
            file_path: helper.getPath(fileName),
          });

          const q = query({
            prompt: `Read ${fileName}.`,
            options: {
              ...SHARED_TEST_OPTIONS,
              ...fakeModelOptions(fakeServer.baseUrl),
              cwd: testDir,
              permissionMode: 'auto-edit',
              coreTools: ['read_file'],
            },
          });

          try {
            const messages: SDKMessage[] = [];
            for await (const message of q) {
              messages.push(message);
            }

            expect(hasSuccessfulToolResults(messages)).toBe(true);
          } finally {
            await q.close();
            await fakeServer.close();
          }
        },
        TEST_TIMEOUT,
      );
    });
  });
});
