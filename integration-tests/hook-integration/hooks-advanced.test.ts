// 【補足】このファイルの役割: フック（hooks）機能の発展的な統合テスト。実際の CLI を
// 非対話モード（TestRig.run() = `qwen --yolo --prompt ...` 相当）で起動し、プロジェクトの
// .qwen/settings.json に書いたフック設定が各イベントで動くかを確かめる。
//   - HTTP フック（type: 'http'）: 同じディレクトリの mockHttpServer.ts（MockHttpServer）が
//     フックの送信先となり、受け取ったリクエストを記録して用意した応答（HttpHookResponses）を返す。
//     本体側の実装は packages/core/src/hooks/httpHookRunner.ts と urlValidator.ts / ssrfGuard.ts。
//   - 非同期フック（type: 'command' + async: true）: バックグラウンド実行され、ツール実行を待たせない。
//     本体側は packages/core/src/hooks/asyncHookRegistry.ts。
// 【補足】テスト環境について: TestRig（integration-tests/test-helper.ts）は偽モデルサーバーを使わず、
// 環境変数で指定された実際の LLM に問い合わせる。そのためモデルが期待どおりのツールを呼ぶとは
// 限らず、多くのテストは「リクエストが記録されていれば URL / イベント名を確認する」という
// 緩い条件分岐（if (requestLogs.length > 0)）になっている。
// また integration-tests/vitest.config.ts の exclude に '**/hook-integration/**' があるため、
// 通常の統合テスト実行には含まれない（個別に指定して実行する想定）。
// 【補足】import は ESM 形式。'../test-helper.js' のように .ts ソースでも .js 拡張子で書く。
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  beforeAll,
  afterAll,
} from 'vitest';
import { TestRig } from '../test-helper.js';
import { MockHttpServer, HttpHookResponses } from './mockHttpServer.js';

/**
 * Advanced Hooks System Integration Tests
 *
 * Tests for HTTP Hooks, Async Hooks, and Function Hooks
 * covering various events and scenarios
 *
 * 日本語
 * フックシステムの発展的な統合テスト。
 *
 * HTTP フック、非同期フック、関数フック（Function Hooks）について、
 * さまざまなイベントとシナリオを検証する。
 * 【注意: 実装との差異】このファイルには関数フック（Function Hooks）のテストは存在しない。
 * 実際に含まれるのは HTTP フックと非同期コマンドフックのテストのみ。
 */

// 【補足】HTTP フックのテスト群。MockHttpServer はこの describe 全体で 1 つだけ起動し（beforeAll）、
// 各テストの前に記録済みリクエストをクリアする（beforeEach）。TestRig はテストごとに作り直し、
// afterEach で一時ディレクトリなどを片付ける。
describe('HTTP Hooks Integration', () => {
  let rig: TestRig;
  let mockServer: MockHttpServer;
  let serverUrl: string;

  // 【補足】ポート 0 で listen して OS に空きポートを割り当てさせ、そのベース URL
  // （http://127.0.0.1:<port>）を各フック設定の url に使う。
  beforeAll(async () => {
    mockServer = new MockHttpServer();
    await mockServer.start();
    serverUrl = mockServer.getUrl();
    console.log(`Mock HTTP Server started at: ${serverUrl}`);
  });

  afterAll(async () => {
    await mockServer.stop();
  });

  beforeEach(() => {
    rig = new TestRig();
    mockServer.clearRequestLogs();
  });

  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
  });

  // ==========================================================================
  // HTTP Hook - PreToolUse Events
  // HTTP フック - PreToolUse（ツール実行前）イベント
  // ==========================================================================
  // 【補足】PreToolUse はツール実行の直前に発火するイベント。フックは許可/拒否の判定
  // （permissionDecision）や追加コンテキスト（additionalContext）を返せる。
  // matcher: '*' はすべてのツール名に一致させる指定。
  describe('PreToolUse HTTP Hooks', () => {
    describe('Allow Decision', () => {
      // 【補足】HTTP フックが permissionDecision: 'allow' を返したとき、write_file ツールが
      // 実際に実行されファイルが作られることを検証する（フックがツール実行を妨げないこと）。
      // timeout はフック設定では「秒」単位（httpHookRunner.ts でミリ秒に変換される）。
      it('should allow tool execution when HTTP hook returns allow', async () => {
        mockServer.setResponse(
          '/pretooluse-allow',
          HttpHookResponses.preToolUseAllow,
        );

        await rig.setup('http-pretooluse-allow', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'http',
                      url: `${serverUrl}/pretooluse-allow`,
                      name: 'http-allow-hook',
                      timeout: 10,
                    },
                  ],
                },
              ],
            },
          },
        });

        await rig.run('Create a file test.txt with content "hello"');

        // 【補足】waitForToolCall はテレメトリログ（telemetry.log）をポーリングし、
        // 指定ツールの呼び出し記録が現れるまで待つ（test-helper.ts）。
        const foundToolCall = await rig.waitForToolCall('write_file');
        expect(foundToolCall).toBeTruthy();

        const fileContent = rig.readFile('test.txt');
        expect(fileContent).toContain('hello');

        // 【補足】モックサーバーにリクエストが届いていれば、その送信先パスが設定どおりかを確認する。
        // 届いていない場合は検証をスキップする（モデルの振る舞いに依存するための緩い条件）。
        const requestLogs = mockServer.getRequestLogs();
        if (requestLogs.length > 0) {
          expect(requestLogs[0].url).toBe('/pretooluse-allow');
        }
      });

      // 【補足】ワイルドカード matcher '*' のフックがあっても、ツールを使わない単純な質問が
      // 問題なく処理されることを確認する。ツールが呼ばれなければ PreToolUse は発火しないため、
      // リクエストが記録された場合のみ URL を確認する。
      it('should allow multiple tools with wildcard matcher', async () => {
        mockServer.setResponse(
          '/pretooluse-wildcard',
          HttpHookResponses.preToolUseAllow,
        );

        await rig.setup('http-pretooluse-wildcard', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'http',
                      url: `${serverUrl}/pretooluse-wildcard`,
                      name: 'http-wildcard-hook',
                      timeout: 10,
                    },
                  ],
                },
              ],
            },
          },
        });

        await rig.run('What is 1+1?');

        const requestLogs = mockServer.getRequestLogs();
        if (requestLogs.length > 0) {
          expect(requestLogs[0].url).toBe('/pretooluse-wildcard');
        }
      });
    });

    describe('Additional Context', () => {
      // 【補足】HTTP フックが hookSpecificOutput.additionalContext を返すケース。追加コンテキストは
      // モデルへの入力に差し込まれる想定だが、このテストではその内容までは検証せず、
      // CLI が正常に結果を返すこととフックの呼び出し先 URL のみを確認している。
      it('should include additional context from HTTP hook response', async () => {
        mockServer.setResponse(
          '/pretooluse-context',
          HttpHookResponses.withContext('HTTP hook additional context'),
        );

        await rig.setup('http-pretooluse-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'http',
                      url: `${serverUrl}/pretooluse-context`,
                      name: 'http-context-hook',
                      timeout: 10,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Create a file context.txt with "test"');
        expect(result).toBeDefined();

        const requestLogs = mockServer.getRequestLogs();
        if (requestLogs.length > 0) {
          expect(requestLogs[0].url).toBe('/pretooluse-context');
        }
      });
    });

    describe('Timeout Handling', () => {
      // 【補足】タイムアウト 1 秒の HTTP フックがあっても CLI の実行が継続することを検証する意図のテスト。
      // 【注意: 実装との差異】MockHttpServer には応答を遅らせる機能が無く、'/pretooluse-slow' も
      // 即座に { continue: true } を返すため、実際にはタイムアウトは発生していない。
      // 検証しているのは「タイムアウト設定付きでも正常に完了する」ことだけである。
      it('should continue execution when HTTP hook times out (non-blocking)', async () => {
        mockServer.setResponse('/pretooluse-slow', { continue: true });

        await rig.setup('http-pretooluse-timeout', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'http',
                      url: `${serverUrl}/pretooluse-slow`,
                      name: 'http-slow-hook',
                      timeout: 1,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Create a file timeout.txt with "test"');
        expect(result).toBeDefined();
      });
    });

    describe('Error Handling', () => {
      // 【補足】HTTP フックがエラー応答を返しても CLI の実行が止まらない（フックの失敗は
      // 非ブロッキング）ことを検証する意図のテスト。
      // 【注意: 実装との差異】MockHttpServer は未登録のパスにも 200 と { continue: true } を返す
      // （mockHttpServer.ts の handleRequest() の既定応答）ため、'/nonexistent-endpoint' でも
      // 非 2xx ステータスは実際には発生しない。
      it('should continue execution when HTTP hook returns non-2xx status', async () => {
        await rig.setup('http-pretooluse-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'http',
                      url: `${serverUrl}/nonexistent-endpoint`,
                      name: 'http-error-hook',
                      timeout: 5,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Create a file error.txt with "test"');
        expect(result).toBeDefined();
      });
    });

    // 【補足】HTTP フックの送信先 URL 検証（SSRF 対策）のテスト。SSRF（Server-Side Request Forgery）は
    // 外部から設定された URL を使って内部ネットワークへ要求を送らせる攻撃。
    // packages/core/src/hooks/urlValidator.ts と ssrfGuard.ts が、プライベート IP（10.0.0.0/8 等）を
    // 拒否し、ループバック（127.0.0.0/8）はローカル開発用に意図的に許可している。
    describe('URL Validation', () => {
      // 【補足】プライベート IP 宛ての HTTP フックが拒否されても、CLI 自体はクラッシュせず
      // 結果を返すことを確認する（拒否の詳細までは検証していない）。
      it('should reject HTTP hook with blocked private IP', async () => {
        await rig.setup('http-blocked-private-ip', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'http',
                      url: 'http://10.0.0.1:8080/hook',
                      name: 'http-private-ip-hook',
                      timeout: 5,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Create a file blocked.txt with "test"');
        expect(result).toBeDefined();
      });

      // 【補足】ループバックアドレス（127.0.0.1）宛ての HTTP フックは許可され、実際に
      // モックサーバーへリクエストが届くことを確認する（MockHttpServer 自体が 127.0.0.1 で待ち受ける）。
      it('should allow HTTP hook with loopback address (127.0.0.1)', async () => {
        mockServer.setResponse('/loopback', HttpHookResponses.preToolUseAllow);

        await rig.setup('http-allow-loopback', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'http',
                      url: `${serverUrl}/loopback`,
                      name: 'http-loopback-hook',
                      timeout: 10,
                    },
                  ],
                },
              ],
            },
          },
        });

        await rig.run('Create a file loopback.txt with "test"');

        const requestLogs = mockServer.getRequestLogs();
        if (requestLogs.length > 0) {
          expect(requestLogs[0].url).toBe('/loopback');
        }
      });
    });
  });

  // ==========================================================================
  // HTTP Hook - UserPromptSubmit Events
  // HTTP フック - UserPromptSubmit（ユーザー入力送信時）イベント
  // ==========================================================================
  // 【補足】UserPromptSubmit はユーザーのプロンプトがモデルへ送られる前に発火する。
  // ツール名とは無関係なイベントなので matcher は指定していない。
  describe('UserPromptSubmit HTTP Hooks', () => {
    // 【補足】フックが allow を返したときにプロンプトが通常どおり処理され、空でない応答が
    // 返ることを確認する。リクエストが届いていれば、本文（body）の hook_event_name が
    // 'UserPromptSubmit' であること（フックへ送られる入力 JSON の形）も確認する。
    it('should process prompt through HTTP hook and allow', async () => {
      mockServer.setResponse('/userprompt-allow', HttpHookResponses.allow);

      await rig.setup('http-userprompt-allow', {
        settings: {
          disableAllHooks: false,
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'http',
                    url: `${serverUrl}/userprompt-allow`,
                    name: 'http-ups-allow',
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        },
      });

      const result = await rig.run('Say hello');
      expect(result).toBeDefined();
      expect(result.length).toBeGreaterThan(0);

      const requestLogs = mockServer.getRequestLogs();
      if (requestLogs.length > 0) {
        expect(requestLogs[0].body.hook_event_name).toBe('UserPromptSubmit');
      }
    });

    // 【補足】フックが追加コンテキストを返すケースで、CLI が正常に完了しフックの URL が
    // 正しいことを確認する（コンテキストがプロンプトに反映されたかまでは検証していない）。
    it('should add additional context from HTTP hook to prompt', async () => {
      mockServer.setResponse(
        '/userprompt-context',
        HttpHookResponses.userPromptSubmitContext(
          'Extra context from HTTP hook',
        ),
      );

      await rig.setup('http-userprompt-context', {
        settings: {
          disableAllHooks: false,
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'http',
                    url: `${serverUrl}/userprompt-context`,
                    name: 'http-ups-context',
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        },
      });

      const result = await rig.run('What is 2+2?');
      expect(result).toBeDefined();

      const requestLogs = mockServer.getRequestLogs();
      if (requestLogs.length > 0) {
        expect(requestLogs[0].url).toBe('/userprompt-context');
      }
    });
  });

  // ==========================================================================
  // HTTP Hook - PostToolUse Events
  // HTTP フック - PostToolUse（ツール実行後）イベント
  // ==========================================================================
  describe('PostToolUse HTTP Hooks', () => {
    // 【補足】ツール（write_file）が成功した後に PostToolUse の HTTP フックが呼ばれることを確認する。
    // リクエストが届いていれば、送られた入力の hook_event_name が 'PostToolUse' であることを検証する。
    it('should call HTTP hook after successful tool execution', async () => {
      mockServer.setResponse(
        '/posttooluse',
        HttpHookResponses.postToolUseContext(
          'Post-execution context from HTTP hook',
        ),
      );

      await rig.setup('http-posttooluse', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PostToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'http',
                    url: `${serverUrl}/posttooluse`,
                    name: 'http-post-hook',
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        },
      });

      await rig.run('Create a file post.txt with "test"');

      const foundToolCall = await rig.waitForToolCall('write_file');
      expect(foundToolCall).toBeTruthy();

      const requestLogs = mockServer.getRequestLogs();
      if (requestLogs.length > 0) {
        expect(requestLogs[0].body.hook_event_name).toBe('PostToolUse');
      }
    });
  });

  // ==========================================================================
  // HTTP Hook - SessionStart Events
  // HTTP フック - SessionStart（セッション開始）イベント
  // ==========================================================================
  describe('SessionStart HTTP Hooks', () => {
    // 【補足】セッション開始時に SessionStart の HTTP フックが呼ばれることを確認する。
    // ここでは HttpHookResponses の定義済み応答ではなく、その場で応答オブジェクトを組み立てている。
    it('should call HTTP hook on session start', async () => {
      mockServer.setResponse('/sessionstart', {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: 'Session initialization context',
        },
      });

      await rig.setup('http-sessionstart', {
        settings: {
          disableAllHooks: false,
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: 'http',
                    url: `${serverUrl}/sessionstart`,
                    name: 'http-session-start',
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        },
      });

      const result = await rig.run('Say hello');
      expect(result).toBeDefined();

      const requestLogs = mockServer.getRequestLogs();
      if (requestLogs.length > 0) {
        expect(requestLogs[0].body.hook_event_name).toBe('SessionStart');
      }
    });
  });

  // ==========================================================================
  // HTTP Hook - Multiple Hooks
  // HTTP フック - 複数フック
  // ==========================================================================
  describe('Multiple HTTP Hooks', () => {
    // 【補足】同じ matcher に 2 つの HTTP フックを登録し、どちらも実行されても CLI が正常に
    // 完了することを確認する意図のテスト。
    // 【注意: 実装との差異】最後の expect（length >= 0）は常に真なので、並列実行やリクエスト数は
    // 実質的に検証されていない（クラッシュしないことの確認にとどまる）。
    it('should execute multiple HTTP hooks in parallel', async () => {
      mockServer.setResponse('/hook1', HttpHookResponses.preToolUseAllow);
      mockServer.setResponse('/hook2', HttpHookResponses.preToolUseAllow);

      await rig.setup('http-multiple-parallel', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'http',
                    url: `${serverUrl}/hook1`,
                    name: 'http-hook-1',
                    timeout: 10,
                  },
                  {
                    type: 'http',
                    url: `${serverUrl}/hook2`,
                    name: 'http-hook-2',
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        },
      });

      await rig.run('Create a file multi.txt with "test"');

      const requestLogs = mockServer.getRequestLogs();
      expect(requestLogs.length).toBeGreaterThanOrEqual(0);
    });

    // 【補足】HTTP フック（type: 'http'）とコマンドフック（type: 'command'、シェルで echo した
    // JSON を stdout から判定結果として読む）を同じ matcher に混在させても動くことを確認する。
    it('should execute HTTP hooks with command hooks together', async () => {
      mockServer.setResponse('/mixed-http', HttpHookResponses.preToolUseAllow);

      await rig.setup('http-mixed-hooks', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'http',
                    url: `${serverUrl}/mixed-http`,
                    name: 'mixed-http-hook',
                    timeout: 10,
                  },
                  {
                    type: 'command',
                    command: 'echo \'{"decision": "allow"}\'',
                    name: 'mixed-command-hook',
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        },
      });

      await rig.run('Create a file mixed.txt with "test"');

      const requestLogs = mockServer.getRequestLogs();
      if (requestLogs.length > 0) {
        expect(requestLogs[0].url).toBe('/mixed-http');
      }
    });
  });

  // ==========================================================================
  // HTTP Hook - Once Flag
  // HTTP フック - once フラグ
  // ==========================================================================
  describe('HTTP Hook Once Flag', () => {
    // 【補足】once: true の HTTP フックは、ツールが複数回呼ばれても 1 回しか実行されないことを検証する。
    // 2 ファイルを作らせて write_file を 2 回呼ばせる狙いで、リクエスト数が 1 以下であることを確認する。
    // 実装は packages/core/src/hooks/httpHookRunner.ts（実行済みの once フックを集合で記録して再実行を防ぐ）。
    // なお hookRegistry.ts では、once は http 型でのみ警告なしに受け付けられる。
    it('should only execute once when once flag is set', async () => {
      mockServer.setResponse('/once-hook', HttpHookResponses.preToolUseAllow);

      await rig.setup('http-once-flag', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'http',
                    url: `${serverUrl}/once-hook`,
                    name: 'once-http-hook',
                    timeout: 10,
                    once: true,
                  },
                ],
              },
            ],
          },
        },
      });

      await rig.run('Create file1.txt with "a" and file2.txt with "b"');

      const requestLogs = mockServer.getRequestLogs();
      expect(requestLogs.length).toBeLessThanOrEqual(1);
    });
  });
});

// ==========================================================================
// Async Hooks Integration Tests
// 非同期フックの統合テスト
// ==========================================================================
// 【補足】async: true のコマンドフックはバックグラウンドで起動され、CLI はその完了を待たずに
// 処理を続ける（packages/core/src/hooks/asyncHookRegistry.ts が実行中フックを管理し、
// 同時実行数の上限 DEFAULT_MAX_CONCURRENT_HOOKS = 10 を持つ）。
// このグループでは HTTP サーバーは使わないため、モックサーバーの起動処理は無い。
describe('Async Hooks Integration', () => {
  let rig: TestRig;

  beforeEach(() => {
    rig = new TestRig();
  });

  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
  });

  // ==========================================================================
  // Async Command Hooks - PreToolUse Events
  // 非同期コマンドフック - PreToolUse イベント
  // ==========================================================================
  describe('Async PreToolUse Hooks', () => {
    // 【補足】2 秒 sleep する非同期フックがあっても、write_file が実行されファイル内容が
    // 正しく書き込まれることを確認する（フックの完了待ちでツールが止まらないこと）。
    it('should execute async hook in background without blocking tool execution', async () => {
      // Async hook runs in background, tool execution continues immediately
      // 非同期フックはバックグラウンドで動き、ツール実行はすぐに続行される
      const asyncHookScript = `
        sleep 2
        echo '{"async": true, "hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": "Async hook completed"}}' >> async_output.txt
      `;

      await rig.setup('async-pretooluse-background', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: asyncHookScript,
                    name: 'async-bg-hook',
                    timeout: 30,
                    async: true,
                  },
                ],
              },
            ],
          },
        },
      });

      // Tool should execute immediately without waiting for async hook
      // ツールは非同期フックを待たずにすぐ実行されるはず
      await rig.run('Create a file async_test.txt with "hello"');

      const foundToolCall = await rig.waitForToolCall('write_file');
      expect(foundToolCall).toBeTruthy();

      const fileContent = rig.readFile('async_test.txt');
      expect(fileContent).toContain('hello');
    });

    // 【補足】2 つの非同期フックを同時に登録しても、ツール実行がブロックされないことを確認する。
    it('should run multiple async hooks concurrently without blocking', async () => {
      const asyncHook1 = `sleep 1 && echo 'hook1_done' >> async_multi.txt`;
      const asyncHook2 = `sleep 1 && echo 'hook2_done' >> async_multi.txt`;

      await rig.setup('async-pretooluse-concurrent', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: asyncHook1,
                    name: 'async-hook-1',
                    timeout: 30,
                    async: true,
                  },
                  {
                    type: 'command',
                    command: asyncHook2,
                    name: 'async-hook-2',
                    timeout: 30,
                    async: true,
                  },
                ],
              },
            ],
          },
        },
      });

      await rig.run('Create a file concurrent.txt with "test"');

      // Tool should execute immediately
      // ツールはすぐに実行されるはず
      const foundToolCall = await rig.waitForToolCall('write_file');
      expect(foundToolCall).toBeTruthy();
    });

    // 【補足】非同期フックと同期フック（async 指定なし。完了を待ち、stdout の判定 JSON を使う）を
    // 同じ matcher に混在させても、ツールが実行されることを確認する。
    it('should allow sync hook to run alongside async hook', async () => {
      const asyncHook = `sleep 2 && echo 'async_complete' >> async_sync_mix.txt`;
      const syncHook = `echo '{"decision": "allow"}'`;

      await rig.setup('async-with-sync', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: asyncHook,
                    name: 'async-mixed-hook',
                    timeout: 30,
                    async: true,
                  },
                  {
                    type: 'command',
                    command: syncHook,
                    name: 'sync-mixed-hook',
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        },
      });

      await rig.run('Create a file mixed_async_sync.txt with "test"');

      // Sync hook should complete, async hook runs in background
      // 同期フックは完了し、非同期フックはバックグラウンドで動き続ける
      const foundToolCall = await rig.waitForToolCall('write_file');
      expect(foundToolCall).toBeTruthy();
    });
  });

  // ==========================================================================
  // Async Command Hooks - PostToolUse Events
  // 非同期コマンドフック - PostToolUse イベント
  // ==========================================================================
  describe('Async PostToolUse Hooks', () => {
    // 【補足】ツール完了後に走る非同期フックがあっても、ツール呼び出し自体が記録される
    // （＝処理がブロックされない）ことを確認する。フックの出力ファイルは検証していない。
    it('should execute async hook after tool completion without blocking', async () => {
      const asyncPostHook = `
        sleep 1
        echo 'post_async_done' >> post_async_log.txt
      `;

      await rig.setup('async-posttooluse', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PostToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: asyncPostHook,
                    name: 'async-post-hook',
                    timeout: 30,
                    async: true,
                  },
                ],
              },
            ],
          },
        },
      });

      await rig.run('Create a file post_async.txt with "content"');

      const foundToolCall = await rig.waitForToolCall('write_file');
      expect(foundToolCall).toBeTruthy();
    });

    // 【補足】監査ログ（audit log）用途の非同期フックの例。ツール名と時刻を audit.log に追記する
    // シェルスクリプトを登録し、ツール実行が妨げられないことを確認する。
    // 【推測】$TOOL_NAME という環境変数がフックに渡されることを前提にしているが、
    // packages/core/src/hooks には TOOL_NAME を設定する処理が見当たらず（フックへの入力は stdin の JSON）、
    // 空文字になる可能性が高い。ただしログ内容はこのテストでは検証していない。
    it('should run async audit logging after tool execution', async () => {
      const auditHook = `
        echo '{"tool_name": "'$TOOL_NAME'", "timestamp": "'$(date -Iseconds)'"}' >> audit.log
      `;

      await rig.setup('async-posttooluse-audit', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PostToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: auditHook,
                    name: 'async-audit-hook',
                    timeout: 30,
                    async: true,
                  },
                ],
              },
            ],
          },
        },
      });

      await rig.run('Create a file audited.txt with "test"');

      const foundToolCall = await rig.waitForToolCall('write_file');
      expect(foundToolCall).toBeTruthy();
    });
  });

  // ==========================================================================
  // Async Command Hooks - SessionEnd Events
  // 非同期コマンドフック - SessionEnd（セッション終了）イベント
  // ==========================================================================
  describe('Async SessionEnd Hooks', () => {
    // 【補足】セッション終了時の後片付け（cleanup）用の非同期フックを登録しても、
    // CLI が正常に結果を返して終了できることを確認する（cleanup.log の内容は検証していない）。
    it('should execute async cleanup hook on session end', async () => {
      const cleanupHook = `echo 'session_ended' >> cleanup.log`;

      await rig.setup('async-sessionend-cleanup', {
        settings: {
          disableAllHooks: false,
          hooks: {
            SessionEnd: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: cleanupHook,
                    name: 'async-cleanup-hook',
                    timeout: 5,
                    async: true,
                  },
                ],
              },
            ],
          },
        },
      });

      const result = await rig.run('Say goodbye');
      expect(result).toBeDefined();
    });
  });

  // ==========================================================================
  // Async Command Hooks - Timeout Handling
  // 非同期コマンドフック - タイムアウト処理
  // ==========================================================================
  describe('Async Hook Timeout', () => {
    // 【補足】60 秒 sleep するフックにタイムアウト 2 秒を設定し、フックがタイムアウトしても
    // ツール実行が妨げられないことを確認する（タイムアウトしたフックは asyncHookRegistry 側で打ち切られる想定）。
    it('should handle async hook timeout gracefully without blocking', async () => {
      const longRunningHook = `sleep 60 && echo 'finally_done' >> timeout_test.txt`;

      await rig.setup('async-hook-timeout', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: longRunningHook,
                    name: 'async-long-hook',
                    timeout: 2, // 2 second timeout - hook won't finish （タイムアウト 2 秒。フックは完了しない）
                    async: true,
                  },
                ],
              },
            ],
          },
        },
      });

      // Execution should not be blocked by timeout
      // タイムアウトによって実行がブロックされてはならない
      await rig.run('Create a file timeout_async.txt with "test"');

      const foundToolCall = await rig.waitForToolCall('write_file');
      expect(foundToolCall).toBeTruthy();
    });
  });

  // ==========================================================================
  // Async Command Hooks - Error Handling
  // 非同期コマンドフック - エラー処理
  // ==========================================================================
  describe('Async Hook Error Handling', () => {
    // 【補足】終了コード 1 で失敗する非同期フックがあっても、CLI の処理が継続することを確認する。
    // `exit 1 && ...` なので && 以降は実行されない。
    it('should continue execution when async hook fails', async () => {
      const failingAsyncHook = `exit 1 && echo 'should_not_see_this' >> async_fail.txt`;

      await rig.setup('async-hook-failure', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: failingAsyncHook,
                    name: 'async-failing-hook',
                    timeout: 5,
                    async: true,
                  },
                ],
              },
            ],
          },
        },
      });

      // Async hook failure should not block execution
      // 非同期フックの失敗が実行をブロックしてはならない
      const result = await rig.run(
        'Create a file async_fail_test.txt with "test"',
      );
      expect(result).toBeDefined();
    });

    // 【補足】存在しないコマンドを指定した非同期フック（起動失敗）でも、CLI が継続することを確認する。
    it('should continue when async hook command does not exist', async () => {
      await rig.setup('async-hook-missing-command', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: '/nonexistent/async/command',
                    name: 'async-missing-hook',
                    timeout: 5,
                    async: true,
                  },
                ],
              },
            ],
          },
        },
      });

      const result = await rig.run(
        'Create a file async_missing.txt with "test"',
      );
      expect(result).toBeDefined();
    });
  });

  // ==========================================================================
  // Async Command Hooks - Concurrency Limits
  // 非同期コマンドフック - 同時実行数の上限
  // ==========================================================================
  describe('Async Hook Concurrency', () => {
    // 【補足】同時実行上限（既定 10）以内の 5 個の非同期フックを登録して CLI が動くことを確認する意図のテスト。
    it('should handle multiple async hooks within concurrency limit', async () => {
      // 【補足】Array(5).fill(null).map(...) で 5 個のフック設定オブジェクトを生成する
      // （Array(5) だけだと空スロットで map が呼ばれないため、fill(null) で要素を埋めている）。
      const hooks = Array(5)
        .fill(null)
        .map((_, i) => ({
          type: 'command',
          command: `sleep 1 && echo 'hook${i}_done' >> concurrent_limit.txt`,
          name: `async-concurrent-hook-${i}`,
          timeout: 30,
          async: true,
        }));

      await rig.setup('async-concurrency-limit', {
        settings: {
          disableAllHooks: false,
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: hooks,
              },
            ],
          },
        },
      });

      await rig.run('Say concurrency test');

      // All hooks should be registered (within default limit of 10)
      // すべてのフックが登録されるはず（既定の上限 10 以内）
      // 【注意: 実装との差異】expect(true) は常に成功するため、フックが実際に登録・実行されたかは
      // 検証されていない。確かめているのは rig.run() が例外を投げないことだけである。
      expect(true).toBeTruthy();
    });
  });
});

// ==========================================================================
// HTTP Hook - Stop Events
// HTTP フック - Stop（応答終了）イベント
// ==========================================================================
// 【補足】以下の 3 つの describe（Stop / Notification / PreCompact）は、それぞれ独自に
// MockHttpServer を起動・停止する。構成は先頭の 'HTTP Hooks Integration' と同じ。
describe('Stop HTTP Hooks Integration', () => {
  let rig: TestRig;
  let mockServer: MockHttpServer;
  let serverUrl: string;

  beforeAll(async () => {
    mockServer = new MockHttpServer();
    await mockServer.start();
    serverUrl = mockServer.getUrl();
  });

  afterAll(async () => {
    await mockServer.stop();
  });

  beforeEach(() => {
    rig = new TestRig();
    mockServer.clearRequestLogs();
  });

  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
  });

  // 【補足】Stop イベントの HTTP フックを設定した状態で CLI が正常に完了することを確認する。
  // フック呼び出しの有無やモックサーバーのリクエストは検証していない。
  it('should call HTTP hook when stop event is triggered', async () => {
    mockServer.setResponse(
      '/stop',
      HttpHookResponses.stopWithReason('Stop hook feedback from HTTP'),
    );

    await rig.setup('http-stop', {
      settings: {
        disableAllHooks: false,
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: 'http',
                  url: `${serverUrl}/stop`,
                  name: 'http-stop-hook',
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
    });

    // Note: Stop hook requires explicit /stop command, which may not be triggered
    // in --prompt mode (rig.run). This test verifies the setup is valid.
    //
    // 日本語
    // 注: Stop フックは明示的な /stop コマンドを必要とし、--prompt モード（rig.run）では
    // 発火しない可能性がある。このテストは設定が有効であることを確認する。
    // 【注意: 実装との差異】packages/core/src/core/client.ts では、モデルの応答が終わり
    // 保留中のツール呼び出しが無いときに（hasHooksForEvent('Stop') が真なら）Stop フックを
    // MessageBus 経由で発火しており、/stop コマンドは前提になっていない。
    const result = await rig.run('Say hello');
    expect(result).toBeDefined();

    // Stop hook may not be triggered in --prompt mode as it requires /stop command
    // This is expected behavior - we just verify the test doesn't crash
    //
    // 日本語
    // Stop フックは /stop コマンドを必要とするため --prompt モードでは発火しないかもしれない。
    // これは想定どおりの動作であり、ここではテストがクラッシュしないことだけを確認する。
  });
});

// ==========================================================================
// HTTP Hook - Notification Events
// HTTP フック - Notification（通知）イベント
// ==========================================================================
describe('Notification HTTP Hooks Integration', () => {
  let rig: TestRig;
  let mockServer: MockHttpServer;
  let serverUrl: string;

  beforeAll(async () => {
    mockServer = new MockHttpServer();
    await mockServer.start();
    serverUrl = mockServer.getUrl();
  });

  afterAll(async () => {
    await mockServer.stop();
  });

  beforeEach(() => {
    rig = new TestRig();
    mockServer.clearRequestLogs();
  });

  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
  });

  // 【補足】Notification イベントの HTTP フックを設定した状態で CLI が正常に完了することを確認する。
  // --yolo の非対話実行では通知（権限確認待ちなど）が発生しにくく、フックの呼び出しは検証していない。
  it('should call HTTP hook when notification is sent', async () => {
    mockServer.setResponse('/notification', {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'Notification',
        additionalContext: 'Notification processed by HTTP hook',
      },
    });

    await rig.setup('http-notification', {
      settings: {
        disableAllHooks: false,
        hooks: {
          Notification: [
            {
              hooks: [
                {
                  type: 'http',
                  url: `${serverUrl}/notification`,
                  name: 'http-notification-hook',
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
    });

    const result = await rig.run('Say notification test');
    expect(result).toBeDefined();
  });
});

// ==========================================================================
// HTTP Hook - PreCompact Events
// HTTP フック - PreCompact（会話圧縮の前）イベント
// ==========================================================================
describe('PreCompact HTTP Hooks Integration', () => {
  let rig: TestRig;
  let mockServer: MockHttpServer;
  let serverUrl: string;

  beforeAll(async () => {
    mockServer = new MockHttpServer();
    await mockServer.start();
    serverUrl = mockServer.getUrl();
  });

  afterAll(async () => {
    await mockServer.stop();
  });

  beforeEach(() => {
    rig = new TestRig();
    mockServer.clearRequestLogs();
  });

  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
  });

  // 【補足】PreCompact は会話履歴をコンテキストウィンドウに収めるために圧縮（compaction）する直前に
  // 発火するイベント。短いプロンプトでは圧縮は起きないため、ここでも CLI が正常に完了することのみを確認している。
  it('should call HTTP hook before conversation compaction', async () => {
    mockServer.setResponse('/precompact', {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreCompact',
        additionalContext: 'Pre-compact context from HTTP hook',
      },
    });

    await rig.setup('http-precompact', {
      settings: {
        disableAllHooks: false,
        hooks: {
          PreCompact: [
            {
              hooks: [
                {
                  type: 'http',
                  url: `${serverUrl}/precompact`,
                  name: 'http-precompact-hook',
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
    });

    const result = await rig.run('Say precompact test');
    expect(result).toBeDefined();
  });
});
