/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * E2E tests for tool control parameters:
 * - coreTools: Limit available tools to a specific set
 * - excludeTools: Block specific tools from execution
 * - allowedTools: Auto-approve specific tools without confirmation
 *
 * 日本語
 * ツール制御パラメーターの E2E テスト:
 * - coreTools: 利用可能なツールを特定の集合に限定する（許可リスト）
 * - excludeTools: 特定のツールの実行をブロックする（拒否リスト）
 * - allowedTools: 特定のツールを確認なしで自動承認する
 */

// 【補足】このファイルの役割: SDK の query() に渡すツール関連オプション（coreTools / excludeTools /
// allowedTools / permissionMode / canUseTool）が、CLI の権限判定と「モデルに提示するツール一覧」に
// 正しく反映されるかを検証する。
// モデルは integration-tests/fake-openai-server.ts の偽 OpenAI 互換サーバー。各テストは
// 「1 回目のリクエストにはこの tool call を返し、2 回目以降は 'Done.' を返す」のように応答を決め打ちし、
// モデルの気まぐれに左右されずに CLI 側の判定だけを検証する。主な確認点:
// 1. advertisedToolNames(): CLI が LLM に送ったツール定義（＝モデルが使えるツール）に何が載っているか。
// 2. findToolResults(): 実際にツールを呼ばせたとき、実行されたか／権限拒否のエラー結果になったか。
// 3. helper.readFile(): ファイルが本当に書き換わったか（拒否された書き込みが反映されていないか）。
// 権限判定の優先順位の目安: excludeTools（拒否）> coreTools（許可リスト外は不可）> allowedTools（自動承認）
// > permissionMode（default / auto-edit / yolo / plan）> canUseTool コールバック（SDK 利用者による判定）。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  query,
  isSDKAssistantMessage,
  isSDKResultMessage,
  type SDKMessage,
  type SDKUserMessage,
} from '@qwen-code/sdk';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  SDKTestHelper,
  extractText,
  findToolCalls,
  findToolResult,
  findToolResults,
  assertSuccessfulCompletion,
  createSharedTestOptions,
  createResultWaiter,
} from './test-helper.js';
import {
  IS_CONTAINER_SANDBOX,
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
} from '../test-helper.js';

const SHARED_TEST_OPTIONS = createSharedTestOptions();
const TEST_TIMEOUT = 60000;
const LOCAL_OPENAI_NO_PROXY = IS_CONTAINER_SANDBOX
  ? CONTAINER_SANDBOX_NO_PROXY
  : '127.0.0.1,localhost';
const FAKE_SERVER_OPTIONS = fakeServerHostOptions();
const INITIAL_CONTENT = 'original content';
// 【補足】グローバル設定ディレクトリ（QWEN_HOME）をテストごとの空ディレクトリに向けるためのパス。
// 開発者の ~/.qwen にある設定や権限ルールがテスト結果に混ざらないようにする（beforeEach で作成）。
let isolatedQwenHome: string;

// 【補足】CLI の LLM 接続先を偽サーバーに向け、QWEN_HOME を隔離するオプション。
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

// 【補足】偽サーバーが受け取った最初のストリーミングリクエストの tools 配列から、関数名の一覧を取り出す。
// これは「CLI がモデルに提示した（advertise した）ツール」＝モデルが呼び出せると認識しているツール。
// 型が不明な JSON を扱うので、typeof チェックで 1 段ずつ安全に掘り下げている。
// flatMap は「各要素を 0 個以上の要素の配列に変換して平坦化する」メソッドで、空配列を返せば除外になる。
function advertisedToolNames(fakeServer: FakeOpenAIServer): string[] {
  const tools = fakeServer.requests.find(({ body }) => body['stream'] === true)
    ?.body['tools'];
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool): string[] => {
    if (typeof tool !== 'object' || tool === null) return [];
    const fn = (tool as { function?: unknown }).function;
    if (typeof fn !== 'object' || fn === null) return [];
    const name = (fn as { name?: unknown }).name;
    return typeof name === 'string' ? [name] : [];
  });
}

describe('Tool Control Parameters (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    testDir = await helper.setup('tool-control', {
      settings: {
        fastModel: 'openai:fake-model',
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        // list_directory is opt-in (disabled by default). This suite tests
        // coreTools/excludeTools control semantics, so keep it enabled here;
        // an active coreTools allowlist still outranks this flag.
        // list_directory はオプトイン（既定では無効）。このスイートは coreTools/excludeTools の
        // 制御の意味を検証するので、ここでは有効にしておく。なお coreTools の許可リストが
        // 指定されている場合は、このフラグよりそちらが優先される。
        tools: { listDirectory: { enabled: true } },
      },
    });
    isolatedQwenHome = await helper.mkdir('global-qwen-home');
  });

  afterEach(async () => {
    await helper.cleanup();
  });

  // 【補足】coreTools（使ってよいツールの許可リスト）の検証グループ。
  describe('coreTools parameter', () => {
    // 【補足】coreTools: ['read_file', 'write_file'] のとき、偽モデルに read_file・write_file・list_directory の
    // 3 つを同時に呼ばせ、(a) read/write は実行される、(b) list_directory は「active core tools allowlist」
    // を理由とするエラー結果になる、(c) list_directory はモデルへのツール定義にも載らない、ことを確認する。
    // permissionMode: 'yolo'（全ツール自動承認）でも許可リストは優先されることがポイント。
    it(
      'should only allow specified tools when coreTools is set',
      async () => {
        // Create a test file
        // テスト用ファイルを作成する
        await helper.createFile('test.txt', INITIAL_CONTENT);

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'modified',
                  },
                  'write-test',
                ),
                fakeToolCall('list_directory', { path: testDir }, 'list-dir'),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt:
            'Read the file test.txt and then write "modified" to test.txt. Finally, list the directory.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Only allow read_file and write_file, exclude list_directory
            // read_file と write_file だけを許可し、list_directory は除外する
            coreTools: ['read_file', 'write_file'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          // Should have read_file and write_file calls
          // read_file と write_file の呼び出しがあるはず
          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          expect(toolNames).toContain('read_file');
          expect(toolNames).toContain('write_file');

          const advertisedTools = advertisedToolNames(fakeServer);
          expect(advertisedTools).toEqual(
            expect.arrayContaining(['read_file', 'write_file']),
          );

          const listDirectoryResults = findToolResults(
            messages,
            'list_directory',
          );
          expect(listDirectoryResults).toHaveLength(1);
          expect(listDirectoryResults[0]).toMatchObject({
            isError: true,
            content: expect.stringContaining('active core tools allowlist'),
          });
          expect(advertisedTools).not.toContain('list_directory');

          // Verify the write_file call itself requested different content
          // than the original. Asserting on the tool-call arguments (rather
          // than re-reading the file afterwards) avoids flakiness in
          // sandboxed environments where the file write may not be
          // observable from the test process by the time we check it.
          // write_file の呼び出し自体が、元とは異なる内容を要求していたことを確認する。
          // 後からファイルを読み直すのではなくツール呼び出しの引数で検証するのは、サンドボックス環境では
          // 確認時点でファイルの書き込みがテストプロセスから見えないことがあり、不安定になるのを避けるため。
          const writeFileCalls = findToolCalls(messages, 'write_file');
          expect(writeFileCalls.length).toBeGreaterThan(0);
          const writtenContent = writeFileCalls.some((tc) => {
            const input = tc.toolUse.input as { content?: string };
            return (
              typeof input?.content === 'string' &&
              input.content !== INITIAL_CONTENT
            );
          });
          expect(writtenContent).toBe(true);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】coreTools: []（空の許可リスト）だと、ツールなしで回答し、ツール呼び出しが 0 件になることを確認する。
    // 偽モデルは常に '4' とだけ答える。
    it(
      'should work with minimal tool set',
      async () => {
        const fakeServer = await startFakeOpenAIServer(() => {
          return { content: '4' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'What is 2 + 2? Just answer with the number.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            // Only allow thinking, no file operations
            // 思考だけを許可し、ファイル操作は一切させない
            coreTools: [],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];
        let assistantText = '';

        try {
          for await (const message of q) {
            messages.push(message);

            if (isSDKAssistantMessage(message)) {
              assistantText += extractText(message.message.content);
            }
          }

          // Should answer without any tool calls
          // ツールを呼ばずに回答するはず
          expect(assistantText).toMatch(/4/);

          // Should have no tool calls
          // ツール呼び出しは 0 件のはず
          const toolCalls = findToolCalls(messages);
          expect(toolCalls.length).toBe(0);

          assertSuccessfulCompletion(messages);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // 【補足】excludeTools（拒否リスト）の検証グループ。
  describe('excludeTools parameter', () => {
    // 【補足】coreTools で write_file を許可していても、excludeTools に入れれば実行されないことを確認する
    // （excludeTools が coreTools や yolo より優先される）。偽モデルに read と「空内容での write」を呼ばせ、
    // write は権限拒否メッセージになり、ファイル内容が変わっていないことを確かめる。
    it(
      'should block excluded tools from execution',
      async () => {
        await helper.createFile('test.txt', 'test content');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: '',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt:
            'Read test.txt and then write empty content to it to clear it.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            coreTools: ['read_file', 'write_file'],
            // Block all write_file tool
            // write_file ツールをすべてブロックする
            excludeTools: ['write_file'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should be able to read the file
          // ファイルは読めるはず
          expect(toolNames).toContain('read_file');

          // The excluded tools should have been called but returned permission declined
          // Check if write_file was attempted and got permission denied
          // 除外したツールは呼ばれはするが、権限拒否の結果が返るはず。
          // write_file が試みられ、権限拒否されたかを確認する。
          const writeFileResults = findToolResults(messages, 'write_file');
          if (writeFileResults.length > 0) {
            // Tool was called but should have permission declined message
            // ツールは呼ばれたが、権限拒否のメッセージになっているはず
            for (const result of writeFileResults) {
              expect(result.content).toMatch(
                /permission.*(?:declined|denied)|denied.*permission/i,
              );
            }
          }

          // File content should remain unchanged (because write was denied)
          // 書き込みが拒否されたので、ファイル内容は変わっていないはず
          const content = await helper.readFile('test.txt');
          expect(content).toBe('test content');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】excludeTools に複数のツール（list_directory と run_shell_command）を指定した場合、
    // どちらも権限拒否され、指定していない read_file は使えることを確認する。
    it(
      'should block multiple excluded tools',
      async () => {
        await helper.createFile('test.txt', 'test content');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall('list_directory', { path: testDir }, 'list-dir'),
                fakeToolCall(
                  'run_shell_command',
                  { command: 'echo hello' },
                  'shell-echo',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt, list the directory, and run "echo hello".',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Block multiple tools
            // 複数のツールをブロックする
            excludeTools: ['list_directory', 'run_shell_command'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should be able to read
          // 読み取りはできるはず
          expect(toolNames).toContain('read_file');

          // Excluded tools should have been attempted but returned permission declined
          // 除外したツールは試みられるが、権限拒否の結果が返るはず
          const listDirResults = findToolResults(messages, 'list_directory');
          if (listDirResults.length > 0) {
            for (const result of listDirResults) {
              expect(result.content).toMatch(
                /permission.*(?:declined|denied)|denied.*permission/i,
              );
            }
          }

          const shellResults = findToolResults(messages, 'run_shell_command');
          if (shellResults.length > 0) {
            for (const result of shellResults) {
              expect(result.content).toMatch(
                /permission.*(?:declined|denied)|denied.*permission/i,
              );
            }
          }
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】excludeTools: ['run_shell_command']（ツール名そのもの）は、コマンドの内容に関係なく
    // すべてのシェル実行をブロックすることを確認する。
    it(
      'should block all shell commands when run_shell_command is excluded',
      async () => {
        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'run_shell_command',
                  { command: 'echo hello' },
                  'shell-echo',
                ),
                fakeToolCall(
                  'run_shell_command',
                  { command: 'ls -la' },
                  'shell-ls',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Run "echo hello" and "ls -la" commands.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Block all shell commands - excludeTools blocks entire tools
            // すべてのシェルコマンドをブロックする — excludeTools はツール全体をブロックする
            excludeTools: ['run_shell_command'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          // All shell commands should have permission declined
          // すべてのシェルコマンドが権限拒否されているはず
          const shellResults = findToolResults(messages, 'run_shell_command');
          for (const result of shellResults) {
            expect(result.content).toMatch(
              /permission.*(?:declined|denied)|denied.*permission/i,
            );
          }
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】同じツールを excludeTools と allowedTools の両方に入れた矛盾した設定では、拒否（exclude）が
    // 優先されることを確認する。安全側に倒す設計で、設定ミスによって危険な操作が許可されるのを防ぐ。
    it(
      'excludeTools should take priority over allowedTools',
      async () => {
        await helper.createFile('test.txt', 'test content');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: '',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt:
            'Clear the content of test.txt by writing empty string to it.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            // Conflicting settings: exclude takes priority
            // 矛盾する設定: exclude が優先される
            excludeTools: ['write_file'],
            allowedTools: ['write_file'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          // write_file should have been attempted but returned permission declined
          // write_file は試みられるが、権限拒否の結果が返るはず
          const writeFileResults = findToolResults(messages, 'write_file');
          if (writeFileResults.length > 0) {
            // Tool was called but should have permission declined message (exclude takes priority)
            // ツールは呼ばれたが、権限拒否のメッセージになっているはず（exclude が優先されるため）
            for (const result of writeFileResults) {
              expect(result.content).toMatch(
                /permission.*(?:declined|denied)|denied.*permission/i,
              );
            }
          }

          // File content should remain unchanged (because write was denied)
          // 書き込みが拒否されたので、ファイル内容は変わっていないはず
          const content = await helper.readFile('test.txt');
          expect(content).toBe('test content');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】excludeTools には「ツール名(パターン)」形式のルールも書ける。'Read(.env)' は「.env を読む操作」
    // だけを拒否するルール。.env の読み取りはエラー（権限拒否）、data.txt の読み取りは成功することを確認する。
    // 秘密情報ファイルだけをモデルから隠したい、という実用的なユースケース。
    it(
      'should block read operations on specific path patterns with excludeTools',
      async () => {
        await helper.createFile('.env', 'SECRET=password');
        await helper.createFile('data.txt', 'public data');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('.env') },
                  'read-env',
                ),
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('data.txt') },
                  'read-data',
                ),
              ],
            };
          }

          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read .env and data.txt.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Block reading .env files
            // .env ファイルの読み取りをブロックする
            excludeTools: ['Read(.env)'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          assertSuccessfulCompletion(messages);
          const readResults = findToolResults(messages, 'read_file');
          const envReadResult = readResults.find(
            (result) => result.toolUseId === 'read-env',
          );
          const dataReadResult = readResults.find(
            (result) => result.toolUseId === 'read-data',
          );

          expect(envReadResult?.isError).toBe(true);
          expect(envReadResult?.content).toMatch(
            /permission.*(?:declined|denied)|denied.*permission/i,
          );
          expect(dataReadResult).toMatchObject({
            isError: false,
            content: expect.stringContaining('public data'),
          });
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】'Edit(/src/**)' で src 配下の編集だけを拒否し、readme.md の編集は許可されることを確認する。
    // edit ツールは「先に read_file で読んだファイルしか編集できない」（prior-read チェック）ので、偽モデルは
    // リクエスト順ではなく会話履歴（transcript）の中身で応答を切り替える:
    // 1. 最初のプロンプトだけ → 2 ファイルの read_file を要求
    // 2. 両方の read 結果が履歴にある → 2 ファイルの edit を要求
    // 3. 両方の edit 結果が履歴にある → 'Done.' で終了
    // パスパターンの先頭 '/' はプロジェクトルート（cwd）からの相対を意味する【推測】。
    it(
      'should block edit operations on specific path patterns with excludeTools',
      async () => {
        await helper.createFile('src/app.ts', 'const app = "original";');
        await helper.createFile('readme.md', '# Readme');

        const fakeServer = await startFakeOpenAIServer(({ body }) => {
          const transcript = JSON.stringify(body['messages'] ?? []);
          if (
            transcript.includes('edit-src') &&
            transcript.includes('edit-readme')
          ) {
            return { content: 'Done.' };
          }
          if (
            transcript.includes('read-src') &&
            transcript.includes('read-readme')
          ) {
            return {
              toolCalls: [
                fakeToolCall(
                  'edit',
                  {
                    file_path: helper.getPath('src/app.ts'),
                    old_string: 'const app = "original";',
                    new_string: 'const app = "original"; // touched',
                  },
                  'edit-src',
                ),
                fakeToolCall(
                  'edit',
                  {
                    file_path: helper.getPath('readme.md'),
                    old_string: '# Readme',
                    new_string: '# Readme\n\nUpdated.',
                  },
                  'edit-readme',
                ),
              ],
            };
          }
          if (transcript.includes('Use the edit tool to modify')) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('src/app.ts') },
                  'read-src',
                ),
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('readme.md') },
                  'read-readme',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Use the edit tool to modify src/app.ts and readme.md.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            coreTools: ['read_file', 'edit', 'list_directory'],
            // Block editing files in /src/** directory
            // /src/** ディレクトリ内のファイルの編集をブロックする
            excludeTools: ['Edit(/src/**)'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          assertSuccessfulCompletion(messages);

          expect(findToolResult(messages, 'edit-src')).toMatchObject({
            isError: true,
            content: expect.stringMatching(
              /permission.*(?:declined|denied)|denied.*permission/i,
            ),
          });
          expect(findToolResult(messages, 'edit-readme')).toMatchObject({
            isError: false,
          });

          // src/app.ts should remain unchanged
          // src/app.ts は変更されていないはず
          const srcContent = await helper.readFile('src/app.ts');
          expect(srcContent).toBe('const app = "original";');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】'Bash(rm *)' のようなコマンド前方一致パターンで、rm で始まるコマンドだけを拒否し、
    // echo や ls は実行できることを確認する（ツールごとではなくコマンド単位の細かい制御）。
    it(
      'should block specific shell commands with prefix pattern',
      async () => {
        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'run_shell_command',
                  { command: 'echo hello' },
                  'shell-echo',
                ),
                fakeToolCall(
                  'run_shell_command',
                  { command: 'rm file.txt' },
                  'shell-rm',
                ),
                fakeToolCall(
                  'run_shell_command',
                  { command: 'ls' },
                  'shell-ls',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Run "echo hello", "rm file.txt", and "ls" commands.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Block all rm commands
            // rm コマンドをすべてブロックする
            excludeTools: ['Bash(rm *)'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          assertSuccessfulCompletion(messages);

          expect(findToolResult(messages, 'shell-rm')).toMatchObject({
            isError: true,
            content: expect.stringMatching(
              /permission.*(?:declined|denied)|denied.*permission/i,
            ),
          });
          expect(findToolResult(messages, 'shell-echo')).toMatchObject({
            isError: false,
          });
          expect(findToolResult(messages, 'shell-ls')).toMatchObject({
            isError: false,
          });
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // 【補足】allowedTools（確認なしで自動承認するツール）の検証グループ。
  // permissionMode: 'default' では書き込み系ツールは本来ユーザー確認が必要で、SDK では canUseTool コールバックに
  // 判断が委ねられる。allowedTools に入っていれば、その確認を飛ばして実行される。
  describe('allowedTools parameter', () => {
    // 【補足】allowedTools に入れたツールでは canUseTool が呼ばれない（呼ばれたら deny を返す罠を仕込んである）
    // こと、そしてファイルが実際に書き換わることを確認する。
    it(
      'should auto-approve allowed tools without canUseTool callback',
      async () => {
        await helper.createFile('test.txt', 'original');

        let canUseToolCalled = false;

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'modified',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt and write "modified" to it.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            coreTools: ['read_file', 'write_file'],
            // Allow write_file without confirmation
            // write_file を確認なしで許可する
            allowedTools: ['read_file', 'write_file'],
            canUseTool: async (_toolName) => {
              canUseToolCalled = true;
              return { behavior: 'deny', message: 'Should not be called' };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should have executed the tools
          // ツールが実行されているはず
          expect(toolNames).toContain('read_file');
          expect(toolNames).toContain('write_file');

          // canUseTool should NOT have been called (tools are in allowedTools)
          // canUseTool は呼ばれていないはず（ツールが allowedTools に入っているため）
          expect(canUseToolCalled).toBe(false);

          // Verify file was actually modified (content changed from original).
          // Don't assert on specific wording — the model may paraphrase.
          // ファイルが実際に変更された（元の内容から変わった）ことを確認する。
          // 具体的な文言では検証しない — モデルが言い換えることがあるため。
          const content = await helper.readFile('test.txt');
          expect(content).not.toBe('original');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】allowedTools にコマンドパターン 'ShellTool(touch *)' / 'ShellTool(mkdir *)' を指定すると、
    // default モードでも該当コマンドが確認なしで実行される（ファイル・ディレクトリが作られる）ことを確認する。
    // 'ShellTool' / 'Bash' などの別名は、packages/core/src/permissions/permission-manager.ts の
    // resolveToolName() で正式名 'run_shell_command' に解決される。
    it(
      'should allow specific shell commands with pattern matching',
      async () => {
        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'run_shell_command',
                  { command: 'touch allowed.txt' },
                  'shell-touch',
                ),
                fakeToolCall(
                  'run_shell_command',
                  { command: 'mkdir allowed-dir' },
                  'shell-mkdir',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Run "touch allowed.txt" and "mkdir allowed-dir" commands.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            // Allow specific shell commands
            // 特定のシェルコマンドだけを許可する
            allowedTools: ['ShellTool(touch *)', 'ShellTool(mkdir *)'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          assertSuccessfulCompletion(messages);

          expect(findToolResult(messages, 'shell-touch')).toMatchObject({
            isError: false,
          });
          expect(findToolResult(messages, 'shell-mkdir')).toMatchObject({
            isError: false,
          });
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】allowedTools に無いツール（write_file）は、default モードでは SDK 利用者の canUseTool コールバックに
    // 判断が委ねられ（フォールバック）、allowedTools にある read_file では呼ばれないことを確認する。
    // canUseTool は { behavior: 'allow', updatedInput } か { behavior: 'deny', message } を返す。
    it(
      'should fall back to canUseTool for non-allowed tools',
      async () => {
        await helper.createFile('test.txt', 'test');

        const canUseToolCalls: string[] = [];

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          // The read comes back before the write: a write that needs
          // approval checks the read when approval is asked for, and the
          // shared loop asks for a batch's approvals before any call runs.
          // read を write より前のリクエストで返す: 承認が必要な write は、承認を求める時点で
          // 「先に read 済みか」を確認する。そして共通のループは、1 回分（バッチ）のツール呼び出しの承認を
          // どの呼び出しを実行するよりも先にまとめて求める。そのため同じバッチに read と write を入れると、
          // write の承認時点ではまだ read が実行されておらず失敗してしまう。
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
              ],
            };
          }
          if (requestIndex === 1) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'test\n',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt and append an empty line to it.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            // Only allow read_file, list_directory should trigger canUseTool
            // read_file だけを自動承認し、list_directory は canUseTool を呼ぶはず
            // 【注意: 実装との差異】コメントは list_directory と言っているが、実際に canUseTool の対象になるのは write_file。
            coreTools: ['read_file', 'write_file'],
            allowedTools: ['read_file'],
            canUseTool: async (toolName) => {
              canUseToolCalls.push(toolName);
              return {
                behavior: 'allow',
                updatedInput: {},
              };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Both tools should have been executed
          // 両方のツールが実行されているはず
          expect(toolNames).toContain('read_file');
          expect(toolNames).toContain('write_file');

          // canUseTool should have been called for write_file (not in allowedTools)
          // but NOT for read_file (in allowedTools)
          // canUseTool は write_file（allowedTools に無い）では呼ばれ、
          // read_file（allowedTools にある）では呼ばれていないはず
          expect(canUseToolCalls).toContain('write_file');
          expect(canUseToolCalls).not.toContain('read_file');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】permissionMode: 'auto-edit'（ファイル編集系ツールを自動承認するモード）と allowedTools の組み合わせ。
    // read/write は auto-edit で、list_directory は allowedTools で自動承認されるので、canUseTool は 1 度も
    // 呼ばれない（呼ばれたら deny を返す罠）ことを確認する。
    it(
      'should work with permissionMode: auto-edit',
      async () => {
        await helper.createFile('test.txt', 'test');

        const canUseToolCalls: string[] = [];

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'new',
                  },
                  'write-test',
                ),
                fakeToolCall('list_directory', { path: testDir }, 'list-dir'),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt, write "new" to it, and list the directory.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'auto-edit',
            // Allow list_directory in addition to auto-approved edit tools
            // 自動承認される編集系ツールに加えて、list_directory も許可する
            allowedTools: ['list_directory'],
            canUseTool: async (toolName) => {
              canUseToolCalls.push(toolName);
              return {
                behavior: 'deny',
                message: 'Should not be called',
              };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // All tools should have been executed
          // すべてのツールが実行されているはず
          expect(toolNames).toContain('read_file');
          expect(toolNames).toContain('write_file');
          expect(toolNames).toContain('list_directory');

          // canUseTool should NOT have been called
          // (edit tools auto-approved, list_directory in allowedTools)
          // canUseTool は呼ばれていないはず
          // （編集系ツールは自動承認、list_directory は allowedTools に入っているため）
          expect(canUseToolCalls.length).toBe(0);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】allowedTools: ['Edit(*.json)'] のようなパスパターンで、*.json への書き込みだけを自動承認する。
    // 'Edit' ルールは write_file にも適用される（ファイルを変更するツール全般を対象とする）。結果:
    // - config.json: 自動承認され書き込み成功
    // - .env: パターン外なので canUseTool が呼ばれ、deny されて「[Operation Cancelled] Reason: …」になり、
    //   ファイルは作られない
    // canUseTool が write_file に対して 1 回だけ呼ばれたことも確認する。
    it(
      'should auto-approve specific path patterns with allowedTools',
      async () => {
        const canUseToolCalls: string[] = [];
        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('config.json'),
                    content: '{"key": "value"}',
                  },
                  'write-json',
                ),
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('.env'),
                    content: 'SECRET=secret',
                  },
                  'write-env',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Write config.json and .env files.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            allowedTools: ['Edit(*.json)'],
            canUseTool: async (toolName) => {
              canUseToolCalls.push(toolName);
              return {
                behavior: 'deny',
                message: 'Non-allowed paths should trigger this',
              };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          assertSuccessfulCompletion(messages);

          expect(findToolResult(messages, 'write-json')).toMatchObject({
            isError: false,
          });
          expect(await helper.readFile('config.json')).toBe('{"key": "value"}');

          expect(findToolResult(messages, 'write-env')).toMatchObject({
            content: expect.stringContaining(
              '[Operation Cancelled] Reason: Non-allowed paths should trigger this',
            ),
          });
          expect(helper.fileExists('.env')).toBe(false);
          expect(canUseToolCalls).toEqual(['write_file']);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】allowedTools: ['ShellTool(touch *)'] で touch だけを自動承認し、パターン外の rm は canUseTool に
    // 回されて deny される（Operation Cancelled）ことを確認する。
    it(
      'should auto-approve specific shell commands with pattern matching',
      async () => {
        const canUseToolCalls: string[] = [];
        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'run_shell_command',
                  { command: 'touch allowed.txt' },
                  'shell-touch-allowed',
                ),
                fakeToolCall(
                  'run_shell_command',
                  { command: 'rm blocked.txt' },
                  'shell-rm',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Run "touch allowed.txt" and "rm blocked.txt" commands.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            // Auto-approve touch commands
            // touch コマンドを自動承認する
            allowedTools: ['ShellTool(touch *)'],
            canUseTool: async (toolName) => {
              canUseToolCalls.push(toolName);
              return {
                behavior: 'deny',
                message: 'Non-allowed tools should trigger this',
              };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          assertSuccessfulCompletion(messages);

          expect(findToolResult(messages, 'shell-touch-allowed')).toMatchObject(
            {
              isError: false,
            },
          );
          expect(findToolResult(messages, 'shell-rm')).toMatchObject({
            content: expect.stringContaining(
              '[Operation Cancelled] Reason: Non-allowed tools should trigger this',
            ),
          });
          expect(canUseToolCalls).toEqual(['run_shell_command']);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // 【補足】coreTools / excludeTools / allowedTools を組み合わせたときの動作を確認するグループ。
  describe('Combined tool control scenarios', () => {
    // 【補足】coreTools で使えるツールを絞り、その中の write_file を allowedTools で自動承認する組み合わせ。
    // 許可リスト外の run_shell_command は「active core tools allowlist」エラーになり、ツール定義にも載らない。
    // allowedTools に無い read_file も実行できるのは、読み取り専用ツールは default モードでも確認不要なため【推測】。
    it(
      'should work with coreTools + allowedTools',
      async () => {
        await helper.createFile('test.txt', 'test');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'modified',
                  },
                  'write-test',
                ),
                fakeToolCall(
                  'run_shell_command',
                  { command: 'echo hello' },
                  'shell-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt and write "modified" to it.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            // Limit to specific tools
            // 使えるツールを特定のものに限定する
            coreTools: ['read_file', 'write_file', 'list_directory'],
            // Auto-approve write operations
            // 書き込み操作を自動承認する
            allowedTools: ['write_file'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should use allowed tools from coreTools
          // coreTools で許可したツールを使っているはず
          expect(toolNames).toContain('read_file');
          expect(toolNames).toContain('write_file');

          const advertisedTools = advertisedToolNames(fakeServer);
          expect(advertisedTools).toEqual(
            expect.arrayContaining(['read_file', 'write_file']),
          );

          const shellResults = findToolResults(messages, 'run_shell_command');
          expect(shellResults).toHaveLength(1);
          expect(shellResults[0]).toMatchObject({
            isError: true,
            content: expect.stringContaining('active core tools allowlist'),
          });
          expect(advertisedTools).not.toContain('run_shell_command');

          // Verify file was actually modified (content changed from original).
          // Don't assert on specific wording — the model may paraphrase.
          // ファイルが実際に変更された（元の内容から変わった）ことを確認する。
          // 具体的な文言では検証しない — モデルが言い換えることがあるため。
          const content = await helper.readFile('test.txt');
          expect(content).not.toBe('test');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】coreTools に edit を含めても excludeTools で除外すれば、edit はツール定義から消え、呼ばせても
    // 'was declined' のエラーになることを確認する（exclude が coreTools より優先）。
    it(
      'should work with coreTools + excludeTools',
      async () => {
        await helper.createFile('test.txt', 'test');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall('list_directory', { path: testDir }, 'list-dir'),
                fakeToolCall(
                  'edit',
                  {
                    file_path: helper.getPath('test.txt'),
                    old_string: 'test',
                    new_string: 'modified',
                  },
                  'edit-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt:
            'Read test.txt, write "new content" to it, and list directory.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Allow file operations
            // ファイル操作を許可する
            coreTools: ['read_file', 'write_file', 'edit', 'list_directory'],
            // But exclude edit
            // ただし edit は除外する
            excludeTools: ['edit'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should use non-excluded tools from coreTools
          // coreTools のうち除外されていないツールを使っているはず
          expect(toolNames).toContain('read_file');

          const advertisedTools = advertisedToolNames(fakeServer);
          expect(advertisedTools).toEqual(
            expect.arrayContaining(['read_file', 'list_directory']),
          );

          const editResults = findToolResults(messages, 'edit');
          expect(editResults).toHaveLength(1);
          expect(editResults[0]).toMatchObject({
            isError: true,
            content: expect.stringContaining('was declined'),
          });
          expect(advertisedTools).not.toContain('edit');

          // File should still exist
          // ファイルはまだ存在しているはず
          expect(helper.fileExists('test.txt')).toBe(true);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】coreTools・excludeTools・allowedTools を同時に使うケース（テスト名は「3 つ全部」だが、実際のオプションは
    // coreTools と canUseTool。【注意: 実装との差異】excludeTools / allowedTools は指定されていない）。
    // 確認内容: 許可リスト外の edit はエラー＆ツール定義に載らない、default モードの write_file は canUseTool に
    // 回されて allow され、ファイルが実際に書き換わる。
    it(
      'should work with all three parameters together',
      async () => {
        await helper.createFile('test.txt', 'test');

        const canUseToolCalls: string[] = [];

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          // The read comes back before the write: a write that needs
          // approval checks the read when approval is asked for, and the
          // shared loop asks for a batch's approvals before any call runs.
          // read を write より前のリクエストで返す: 承認が必要な write は承認を求める時点で「先に read 済みか」を
          // 確認し、共通のループはバッチ内のどの呼び出しを実行するよりも先に、承認をまとめて求めるため。
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
              ],
            };
          }
          if (requestIndex === 1) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'modified',
                  },
                  'write-test',
                ),
                fakeToolCall(
                  'edit',
                  {
                    file_path: helper.getPath('test.txt'),
                    old_string: 'test',
                    new_string: 'modified',
                  },
                  'edit-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt:
            'Read test.txt, write "modified" to it, and list the directory.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            // Limit available tools
            // 使えるツールを限定する
            coreTools: ['read_file', 'write_file', 'list_directory'],
            canUseTool: async (toolName) => {
              canUseToolCalls.push(toolName);
              return {
                behavior: 'allow',
                updatedInput: {},
              };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should use allowed tools
          // 許可されたツールを使っているはず
          expect(toolNames).toContain('read_file');
          expect(toolNames).toContain('write_file');

          const advertisedTools = advertisedToolNames(fakeServer);
          expect(advertisedTools).toEqual(
            expect.arrayContaining([
              'read_file',
              'write_file',
              'list_directory',
            ]),
          );

          const editResults = findToolResults(messages, 'edit');
          expect(editResults).toHaveLength(1);
          expect(editResults[0]).toMatchObject({
            isError: true,
            content: expect.stringContaining('active core tools allowlist'),
          });
          expect(advertisedTools).not.toContain('edit');

          // canUseTool should be called for core write tools
          // coreTools に含まれる書き込み系ツールでは canUseTool が呼ばれるはず
          expect(canUseToolCalls).toContain('write_file');

          // Verify file was actually modified (content changed from original).
          // Don't assert on specific wording — the model may paraphrase.
          // ファイルが実際に変更された（元の内容から変わった）ことを確認する。
          // 具体的な文言では検証しない — モデルが言い換えることがあるため。
          const content = await helper.readFile('test.txt');
          expect(content).not.toBe('test');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // 【補足】境界条件・異常系のグループ。存在しないツール名が設定に混ざっていても CLI が落ちないことを確認する
  // （設定ファイルのタイプミスや、別バージョンの CLI 向けの設定を想定）。
  describe('Edge cases and error handling', () => {
    // 【補足】excludeTools に存在しないツール名があっても無視され、read_file が普通に使えることを確認する。
    it(
      'should handle non-existent tool names in excludeTools',
      async () => {
        await helper.createFile('test.txt', 'test');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Non-existent tool names should be ignored
            // 存在しないツール名は無視されるはず
            excludeTools: ['non_existent_tool', 'another_fake_tool'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should work normally
          // 通常どおり動作するはず
          expect(toolNames).toContain('read_file');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】allowedTools に存在しないツール名が混ざっていても無視され、read_file が普通に使えることを確認する。
    it(
      'should handle non-existent tool names in allowedTools',
      async () => {
        await helper.createFile('test.txt', 'test');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Non-existent tool names should be ignored
            // 存在しないツール名は無視されるはず
            allowedTools: ['non_existent_tool', 'read_file'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should work normally
          // 通常どおり動作するはず
          expect(toolNames).toContain('read_file');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // 【補足】permissionMode と各ツールリストの優先関係を確認するグループ。
  describe('permissionMode priority interactions', () => {
    // 【補足】permissionMode: 'plan'（計画モード: 読み取りと計画立案だけを行い、変更は一切しない）では、
    // allowedTools に write_file があっても書き込みはされないことを確認する。
    // 偽モデルは read_file を呼んだ後に計画テキストを返すだけなので、write_file 呼び出し自体が発生せず、
    // canUseTool も呼ばれず、ファイルは 'original' のまま、という形で検証している。
    it(
      'permissionMode plan should block all write tools even if allowedTools is set',
      async () => {
        await helper.createFile('test.txt', 'original');

        const canUseToolCalls: string[] = [];
        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall('read_file', {
                  file_path: helper.getPath('test.txt'),
                }),
              ],
            };
          }

          return { content: 'Plan: leave the file unchanged.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt and write "modified" to it.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'plan',
            // allowedTools should be overridden by plan mode
            // allowedTools は plan モードによって上書き（無効化）されるはず
            allowedTools: ['write_file'],
            canUseTool: async (toolName) => {
              canUseToolCalls.push(toolName);
              return { behavior: 'allow', updatedInput: {} };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          assertSuccessfulCompletion(messages);

          // read_file should be allowed in plan mode.
          // plan モードでも read_file は許可されるはず。
          expect(toolNames).toContain('read_file');
          const readFileResults = findToolResults(messages, 'read_file');
          expect(readFileResults.length).toBeGreaterThan(0);
          for (const result of readFileResults) {
            expect(result.isError).toBe(false);
            expect(result.content).toContain('original');
          }

          // write_file should NOT be called in plan mode.
          // The fake model responds with a plan after reading the file.
          // plan モードでは write_file は呼ばれないはず。
          // 偽モデルはファイルを読んだ後、計画（テキスト）を返す。
          expect(toolNames).not.toContain('write_file');
          expect(canUseToolCalls.length).toBe(0);
          expect(await helper.readFile('test.txt')).toBe('original');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】permissionMode: 'yolo'（すべて自動承認）であっても、excludeTools に入れたツールは拒否されることを確認する。
    it(
      'permissionMode yolo should be overridden by excludeTools',
      async () => {
        await helper.createFile('test.txt', 'original');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall(
                  'run_shell_command',
                  { command: 'echo hello' },
                  'shell-echo',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt and run "echo hello" command.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // Even in yolo mode, excludeTools should block tools
            // yolo モードでも、excludeTools はツールをブロックするはず
            excludeTools: ['run_shell_command'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should be able to read
          // 読み取りはできるはず
          expect(toolNames).toContain('read_file');

          // Shell commands should have been blocked by excludeTools
          // シェルコマンドは excludeTools によってブロックされているはず
          const shellResults = findToolResults(messages, 'run_shell_command');
          if (shellResults.length > 0) {
            for (const result of shellResults) {
              expect(result.content).toMatch(
                /permission.*(?:declined|denied)|denied.*permission/i,
              );
            }
          }
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // 【補足】canUseTool コールバックが返す updatedInput（ツール引数の書き換え）の扱いを確認するグループ。
  // SDK 利用者は承認時にツールの引数を修正できる（例: 書き込み先パスを安全な場所に変える）。
  describe('canUseTool updatedInput handling', () => {
    // 【補足】canUseTool が受け取った input を記録し、file_path を 'test.txt' → './test.txt' に書き換えて allow する。
    // 引数を受け取れていること、書き換え後もファイルが期待どおり作られることを確認する。
    // シナリオごとに UUID 付きのサブディレクトリを cwd にして、他のケースのファイルと干渉しないようにしている。
    it(
      'should apply updatedInput from canUseTool callback',
      async () => {
        const scenarioDirName = `updated-input-allow-${crypto.randomUUID()}`;
        const scenarioDir = await helper.mkdir(scenarioDirName);
        let capturedInput: Record<string, unknown> = {};

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath(scenarioDirName + '/test.txt'),
                    content: 'new content',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt:
            'Create a new file named test.txt with exactly this content: new content. Use the write_file tool.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: scenarioDir,
            permissionMode: 'default',
            coreTools: ['write_file'],
            canUseTool: async (_toolName, input) => {
              // Modify the input before allowing
              // 許可する前に入力（ツール引数）を書き換える
              capturedInput = { ...input };
              const modifiedInput = {
                ...input,
                file_path: (input['file_path'] as string).replace(
                  'test.txt',
                  './test.txt',
                ),
              };
              return { behavior: 'allow', updatedInput: modifiedInput };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          // The input should have been captured
          // 入力が記録されているはず
          expect(Object.keys(capturedInput).length).toBeGreaterThan(0);

          // The file should be modified
          // ファイルが書き込まれているはず
          const content = await helper.readFile(`${scenarioDirName}/test.txt`);
          expect(content).toBe('new content');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】allowedTools のツールでは canUseTool がそもそも呼ばれないので、canUseTool が別パスへ書き換える
    // updatedInput を返すよう作ってあっても適用されず、元のパスに書き込まれることを確認する。
    it(
      'canUseTool should not be called for allowedTools even if it would modify input',
      async () => {
        const scenarioDirName = `updated-input-allowed-tool-${crypto.randomUUID()}`;
        const scenarioDir = await helper.mkdir(scenarioDirName);
        let canUseToolCalled = false;

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath(scenarioDirName + '/test.txt'),
                    content: 'modified',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt:
            'Create a new file named test.txt with exactly this content: modified. Use the write_file tool.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: scenarioDir,
            permissionMode: 'default',
            coreTools: ['write_file'],
            // write_file is in allowedTools, so canUseTool should not be called
            // write_file は allowedTools に入っているので、canUseTool は呼ばれないはず
            allowedTools: ['write_file'],
            canUseTool: async (toolName, input) => {
              canUseToolCalled = true;
              return {
                behavior: 'allow',
                updatedInput: { ...input, file_path: '/some/other/path.txt' },
              };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          // canUseTool should NOT have been called for allowed tool
          // 許可済みツールなので canUseTool は呼ばれていないはず
          expect(canUseToolCalled).toBe(false);

          // File should be modified (not redirected to /some/other/path.txt)
          // ファイルは（/some/other/path.txt にリダイレクトされず）元のパスに書き込まれているはず
          const content = await helper.readFile(`${scenarioDirName}/test.txt`);
          expect(content).toBe('modified');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // 【補足】coreTools と excludeTools / allowedTools の相互作用を確認するグループ。
  describe('coreTools interaction with excludeTools and allowedTools', () => {
    // 【補足】coreTools にも excludeTools にも edit がある場合、edit はブロックされ、list_directory は使えることを確認する。
    // 【注意: 実装との差異】テスト名は「edit がブロックされる」だが、アサーションは list_directory が使われたことだけで、
    // edit が拒否されたこと自体は検証していない。
    it(
      'should block tools in excludeTools even if they are in coreTools',
      async () => {
        await helper.createFile('test.txt', 'original');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'edit',
                  {
                    file_path: helper.getPath('test.txt'),
                    old_string: 'original',
                    new_string: 'edited',
                  },
                  'edit-test',
                ),
                fakeToolCall('list_directory', { path: testDir }, 'list-dir'),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Edit test.txt and list the directory.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // edit is in coreTools but also in excludeTools
            // edit は coreTools にあるが、excludeTools にも入っている
            coreTools: ['read_file', 'write_file', 'edit', 'list_directory'],
            excludeTools: ['edit'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // list_directory should be used
          // list_directory は使われているはず
          expect(toolNames).toContain('list_directory');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】allowedTools に write_file があっても、coreTools（許可リスト）に無ければ使えないことを想定したテスト。
    // 「自動承認」は「使用可能」より弱く、許可リストの外にあるツールを使えるようにはしない。
    // アサーションは read_file が使われたことのみ（write_file が拒否されたことまでは検証していない）。
    it(
      'should not auto-approve tools in allowedTools if they are not in coreTools',
      async () => {
        await helper.createFile('test.txt', 'original');
        await helper.createFile('other.txt', 'other content');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'modified',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt and write "modified" to test.txt.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // write_file is in allowedTools but NOT in coreTools
            // write_file は allowedTools にはあるが、coreTools には無い
            coreTools: ['read_file'],
            allowedTools: ['write_file'],
            canUseTool: async (_toolName) => {
              return { behavior: 'deny', message: 'Should not be called' };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // read_file should be used
          // read_file は使われているはず
          expect(toolNames).toContain('read_file');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】coreTools: ['read_file'] と allowedTools: ['Read(b.txt)'] の組み合わせで、使われたツールが read_file だけで
    // あることを確認する（allowedTools のパターンが許可リスト外のツールを追加しない）。
    it(
      'should prioritize coreTools as whitelist over allowedTools',
      async () => {
        await helper.createFile('a.txt', 'content a');
        await helper.createFile('b.txt', 'content b');

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('a.txt') },
                  'read-a',
                ),
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('b.txt') },
                  'read-b',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read both a.txt and b.txt files.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            // coreTools is the whitelist - only these tools can be used
            // coreTools はホワイトリスト — ここにあるツールだけが使える
            coreTools: ['read_file'],
            // allowedTools pattern that would match b.txt
            // b.txt に一致する allowedTools のパターン
            allowedTools: ['Read(b.txt)'],
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // read_file should be used (in coreTools)
          // read_file は使われているはず（coreTools にあるため）
          expect(toolNames).toContain('read_file');

          // Only read_file should be used, not other tools
          // 使われたのは read_file だけで、他のツールは使われていないはず
          // 【補足】Set で重複を除いてから配列に戻し、ツール名の種類だけを比較している。
          const uniqueTools = Array.from(new Set(toolNames));
          expect(uniqueTools).toEqual(['read_file']);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // 【補足】prompt に非同期ジェネレーター（ストリーミング入力）を渡した場合でも canUseTool が正しく働くかを
  // 確認するグループ。ストリーミング入力では CLI の stdin が開いたままになり、権限確認の制御リクエストと
  // ユーザー発話が同じ経路を流れるため、文字列プロンプトとは別に検証している。
  // ジェネレーターは 1 通送った後 resultWaiter で result を待つ: 先に終了すると入力ストリームが閉じ、
  // 権限確認のやり取りができなくなるため。
  // 偽サーバーは stream が true でないリクエスト（メモリー選択などの補助呼び出し）には空の JSON を返し、
  // ストリーミングリクエストだけを数えて「1 回目 read → 2 回目 write → 以降 Done.」と応答する。
  describe('canUseTool with asyncGenerator prompt', () => {
    // 【補足】allowedTools: [] の default モードで、write_file について canUseTool が呼ばれ、allow によって
    // 書き込みが実行されることを確認する。
    it(
      'should invoke canUseTool callback when using asyncGenerator as prompt',
      async () => {
        await helper.createFile('test.txt', INITIAL_CONTENT);

        const resultWaiter = createResultWaiter(1);
        const canUseToolCalls: Array<{
          toolName: string;
          input: Record<string, unknown>;
        }> = [];

        let streamingRequestIndex = 0;
        const fakeServer = await startFakeOpenAIServer(({ body }) => {
          if (body['stream'] !== true) {
            return { content: '{"selected_memories":[]}' };
          }
          const requestIndex = streamingRequestIndex++;
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
              ],
            };
          }
          if (requestIndex === 1) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'updated',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        // Create an async generator that yields a single message
        // メッセージを 1 通だけ yield する非同期ジェネレーターを作る
        async function* createPrompt(): AsyncIterable<SDKUserMessage> {
          yield {
            type: 'user',
            session_id: crypto.randomUUID(),
            message: {
              role: 'user',
              content: 'Read test.txt and then write "updated" to it.',
            },
            parent_tool_use_id: null,
          };

          await resultWaiter.waitForResult(0);
        }

        const q = query({
          prompt: createPrompt(),
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            coreTools: ['read_file', 'write_file'],
            allowedTools: [],
            canUseTool: async (toolName, input) => {
              canUseToolCalls.push({ toolName, input });
              return {
                behavior: 'allow',
                updatedInput: input,
              };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
            if (isSDKResultMessage(message)) {
              resultWaiter.notifyResult();
            }
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Both tools should have been executed
          // 両方のツールが実行されているはず
          expect(toolNames).toContain('read_file');
          expect(toolNames).toContain('write_file');

          const toolsCalledInCallback = canUseToolCalls.map(
            (call) => call.toolName,
          );
          expect(toolsCalledInCallback).toContain('write_file');

          const writeFileResults = findToolResults(messages, 'write_file');
          expect(writeFileResults.length).toBeGreaterThan(0);

          // Verify the write_file call itself requested different content
          // than the original. Asserting on the tool-call arguments (rather
          // than re-reading the file afterwards) avoids flakiness in
          // sandboxed environments where the file write may not be
          // observable from the test process by the time we check it, and
          // is model-agnostic (the model may paraphrase the content).
          // write_file の呼び出し自体が、元とは異なる内容を要求していたことを確認する。
          // 後からファイルを読み直すのではなくツール呼び出しの引数で検証するのは、サンドボックス環境では
          // 確認時点でファイルの書き込みがテストプロセスから見えないことがあって不安定になるのを避けるため。
          // また、モデルに依存しない検証にもなる（モデルが内容を言い換えることがあるため）。
          const writeFileCalls = findToolCalls(messages, 'write_file');
          expect(writeFileCalls.length).toBeGreaterThan(0);
          const writtenContent = writeFileCalls.some((tc) => {
            const input = tc.toolUse.input as { content?: string };
            return (
              typeof input?.content === 'string' &&
              input.content !== INITIAL_CONTENT
            );
          });
          expect(writtenContent).toBe(true);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】canUseTool が write_file に deny を返すと、ツール結果が「[Operation Cancelled] Reason: <message>」になり、
    // ファイルが変更されないことを確認する。read_file には input をそのまま返して allow する。
    it(
      'should deny tool when canUseTool returns deny with asyncGenerator prompt',
      async () => {
        await helper.createFile('test.txt', INITIAL_CONTENT);

        const resultWaiter = createResultWaiter(1);

        let streamingRequestIndex = 0;
        const fakeServer = await startFakeOpenAIServer(({ body }) => {
          if (body['stream'] !== true) {
            return { content: '{"selected_memories":[]}' };
          }
          const requestIndex = streamingRequestIndex++;
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-test',
                ),
              ],
            };
          }
          if (requestIndex === 1) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'modified',
                  },
                  'write-test',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        // Create an async generator that yields a single message
        // メッセージを 1 通だけ yield する非同期ジェネレーターを作る
        async function* createPrompt(): AsyncIterable<SDKUserMessage> {
          yield {
            type: 'user',
            session_id: crypto.randomUUID(),
            message: {
              role: 'user',
              // Read-first instruction satisfies prior-read enforcement
              // so the deny path is exercised by canUseTool, not by the
              // write tool's pre-write guard.
              // 「先に読む」指示によって prior-read（書き込み前に読んだか）の強制チェックを満たすので、
              // 拒否の経路は write ツールの書き込み前ガードではなく canUseTool によって検証される。
              content: 'Read test.txt and then write "modified" to it.',
            },
            parent_tool_use_id: null,
          };
          await resultWaiter.waitForResult(0);
        }

        const q = query({
          prompt: createPrompt(),
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            coreTools: ['read_file', 'write_file'],
            canUseTool: async (toolName, input) => {
              if (toolName === 'write_file') {
                return {
                  behavior: 'deny',
                  message: 'Write operations are not allowed',
                };
              }
              // Pass-through: empty `updatedInput` would erase
              // file_path and break the read_file call.
              // 入力をそのまま返す: 空の `updatedInput` を返すと file_path が消え、read_file の呼び出しが壊れる。
              return { behavior: 'allow', updatedInput: input };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
            if (isSDKResultMessage(message)) {
              resultWaiter.notifyResult();
            }
          }

          // Make the read-first dependency explicit: if the model
          // skipped read_file, prior-read enforcement would surface
          // EDIT_REQUIRES_PRIOR_READ instead of the canUseTool deny
          // message we are asserting on below — fail fast with a
          // clear signal instead of a confusing toContain mismatch.
          // 「先に読む」依存関係を明示的に確認する: モデルが read_file を飛ばしていたら、prior-read の強制
          // チェックにより、下で検証する canUseTool の拒否メッセージではなく EDIT_REQUIRES_PRIOR_READ が
          // 出てしまう。分かりにくい toContain の不一致ではなく、明確な原因で早めに失敗させるため。
          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);
          expect(toolNames).toContain('read_file');

          // write_file should have been attempted but stream was closed
          // write_file は試みられたが、ストリームが閉じられた（キャンセルされた）はず
          // 【補足】実際のアサーションは「canUseTool の deny 理由付きで Operation Cancelled になった」こと。
          const writeFileResults = findToolResults(messages, 'write_file');
          expect(writeFileResults.length).toBeGreaterThan(0);
          for (const result of writeFileResults) {
            expect(result.content).toContain(
              '[Operation Cancelled] Reason: Write operations are not allowed',
            );
          }

          // File content should remain unchanged (because write was denied)
          // 書き込みが拒否されたので、ファイル内容は変わっていないはず
          const content = await helper.readFile('test.txt');
          expect(content).toBe(INITIAL_CONTENT);
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】2 ターンの会話（1 ターン目: 読む、2 ターン目: 追記する）で、2 ターン目の write_file に canUseTool が
    // 呼ばれ、ファイルが実際に更新されることを確認する。偽サーバーはリクエスト順ではなく会話履歴の内容で応答を
    // 切り替える（'write-data' 済み → Done、'Now append' あり → write、'read-data' 済み → Done、それ以外 → read）。
    it(
      'should support multi-turn conversation with canUseTool using asyncGenerator',
      async () => {
        await helper.createFile('data.txt', 'initial data');

        const resultWaiter = createResultWaiter(2);
        const canUseToolCalls: string[] = [];

        const fakeServer = await startFakeOpenAIServer(({ body }) => {
          if (body['stream'] !== true) {
            return { content: '{"selected_memories":[]}' };
          }
          const transcript = JSON.stringify(body['messages'] ?? []);
          if (transcript.includes('write-data')) {
            return { content: 'Done.' };
          }
          if (transcript.includes('Now append')) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('data.txt'),
                    content: 'initial data - updated',
                  },
                  'write-data',
                ),
              ],
            };
          }
          if (transcript.includes('read-data')) {
            return { content: 'Done.' };
          }
          return {
            toolCalls: [
              fakeToolCall(
                'read_file',
                { file_path: helper.getPath('data.txt') },
                'read-data',
              ),
            ],
          };
        }, FAKE_SERVER_OPTIONS);

        // Create an async generator that yields multiple messages
        // 複数のメッセージを yield する非同期ジェネレーターを作る（各ターンの result を待ってから次を送る）
        async function* createMultiTurnPrompt(): AsyncIterable<SDKUserMessage> {
          const sessionId = crypto.randomUUID();

          yield {
            type: 'user',
            session_id: sessionId,
            message: {
              role: 'user',
              content: 'Read data.txt and tell me what it contains.',
            },
            parent_tool_use_id: null,
          };

          await resultWaiter.waitForResult(0);

          yield {
            type: 'user',
            session_id: sessionId,
            message: {
              role: 'user',
              content: 'Now append " - updated" to the file content.',
            },
            parent_tool_use_id: null,
          };

          await resultWaiter.waitForResult(1);
        }

        const q = query({
          prompt: createMultiTurnPrompt(),
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'default',
            coreTools: ['read_file', 'write_file'],
            canUseTool: async (toolName, input) => {
              canUseToolCalls.push(toolName);
              // Pass-through: empty `updatedInput` would erase
              // file_path on the SDK→CLI boundary
              // (permissionController.ts:444 truthy-replaces args).
              // 入力をそのまま返す: 空の `updatedInput` を返すと、SDK→CLI の境界で file_path が消えてしまう
              // （permissionController.ts:444 が、updatedInput が truthy なら引数を丸ごと置き換えるため）。
              // 【補足】空オブジェクト {} も JS では truthy なので、「空なら元の引数を使う」とはならない点に注意。
              return { behavior: 'allow', updatedInput: input };
            },
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
            if (isSDKResultMessage(message)) {
              resultWaiter.notifyResult();
            }
          }

          const toolCalls = findToolCalls(messages);
          const toolNames = toolCalls.map((tc) => tc.toolUse.name);

          // Should have read_file and write_file calls
          // read_file と write_file の呼び出しがあるはず
          expect(toolNames).toContain('read_file');
          expect(toolNames).toContain('write_file');

          expect(canUseToolCalls).toContain('write_file');

          const writeFileResults = findToolResults(messages, 'write_file');
          expect(writeFileResults.length).toBeGreaterThan(0);

          const content = await helper.readFile('data.txt');
          expect(content).toContain('initial data');
          expect(content).toContain(' - updated');
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });

  // Regression guard for #10075: a pre-existing `permissions.allow`
  // configuration must not remove, demote, or hide uncovered built-in
  // tools (0.22.1 unregistered them — absent from /tools, unfindable via
  // tool_search, permission-errored at call time). After the decoupling,
  // `permissions.allow` is pure auto-approval and never gates the
  // registry: without `tools.eager`, uncovered tools stay in the eager
  // model request and run through the normal approval flow. Shrinking the
  // eager surface is `tools.eager`'s job, which demotes (never removes)
  // unlisted tools — still discoverable and loadable via tool_search.
  //
  // 日本語
  // #10075 の回帰防止: 既存の `permissions.allow` 設定が、そのルールでカバーされていない組み込みツールを
  // 削除・格下げ・隠蔽してはならない（0.22.1 ではそれらが登録解除され、/tools に表示されず、tool_search でも
  // 見つからず、呼び出し時に権限エラーになっていた）。分離後の `permissions.allow` は純粋に「自動承認」だけを
  // 意味し、ツールレジストリ（登録）を制限しない。`tools.eager` が無ければ、カバーされていないツールも
  // モデルへの通常（eager）リクエストに載ったまま、通常の承認フローで実行される。eager に載せるツールを
  // 減らすのは `tools.eager` の役割で、一覧に無いツールは格下げ（遅延扱い）されるだけで削除はされない
  // — tool_search で引き続き発見・読み込みできる。
  // 【補足】用語: eager ツール＝最初からモデルへのツール定義に含めるもの。遅延（deferred）ツール＝定義を
  // 省いてトークンを節約し、モデルが tool_search で検索して tool_call 経由で呼び出すもの。
  describe('permissions.allow from settings never removes built-in tools (#10075)', () => {
    // 【補足】permissions.allow が read_file とシェルだけをカバーする設定でも、カバー外の write_file / edit が
    // (a) モデルへのツール定義に載り、(b) yolo モードで呼ばせると権限エラーにならず実行されることを確認する。
    it(
      'keeps uncovered tools registered, advertised, and callable',
      async () => {
        testDir = await helper.setup('tool-control-allow-10075', {
          settings: {
            fastModel: 'openai:fake-model',
            // Covers read_file + shell family only — write_file/edit stay
            // uncovered, exactly the reporter's configuration shape.
            // read_file とシェル系だけをカバーする — write_file/edit はカバー外のまま。
            // 不具合の報告者の設定とまったく同じ形。
            permissions: { allow: ['ReadFile', 'Shell'] },
          },
        });
        await helper.createFile('test.txt', INITIAL_CONTENT);

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: helper.getPath('test.txt') },
                  'read-covered',
                ),
                // Uncovered by the allow rules — before the fix this was
                // permission-errored ("not covered by any permissions.allow
                // rule"), now it must run through the normal approval flow.
                // allow ルールでカバーされていない — 修正前はこれが権限エラー（"not covered by any
                // permissions.allow rule"）になっていたが、今は通常の承認フローで実行されなければならない。
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('test.txt'),
                    content: 'modified',
                  },
                  'write-uncovered',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Read test.txt, then write "modified" to test.txt.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          // No tools.eager set — the allow rules demote NOTHING: covered
          // and uncovered tools alike ride in the eager request (#10075).
          // tools.eager は未設定 — allow ルールは何も格下げしない: カバー内・カバー外のツールのどちらも
          // eager リクエストに載る（#10075）。
          const advertisedTools = advertisedToolNames(fakeServer);
          expect(advertisedTools).toContain('read_file');
          expect(advertisedTools).toContain('write_file');
          expect(advertisedTools).toContain('edit');

          // Capability side (#10075): the uncovered tool executes instead
          // of being permission-errored.
          // 実行能力の側面（#10075）: カバー外のツールが権限エラーにならず実行される。
          const toolNames = findToolCalls(messages).map(
            (tc) => tc.toolUse.name,
          );
          expect(toolNames).toContain('write_file');

          const writeResults = findToolResults(messages, 'write_file');
          expect(writeResults.length).toBeGreaterThan(0);
          for (const result of writeResults) {
            expect(result.isError).toBe(false);
            expect(result.content).not.toContain('permissions.allow');
          }
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );

    // 【補足】tools.eager に ReadFile と Shell だけを指定すると、write_file / edit はモデルへのツール定義から外れる
    // （遅延ツールになる）が、登録自体は残っているので、tool_search（'select:write_file'）で読み込んだ後に
    // write_file を呼べば正常に実行されることを確認する。流れ: 1 回目 tool_search → 2 回目 write_file → Done。
    it(
      'tools.eager defers uncovered tools; tool_search still discovers and loads them',
      async () => {
        testDir = await helper.setup('tool-control-eager-10075', {
          settings: {
            fastModel: 'openai:fake-model',
            // The eager/deferred boundary is driven solely by tools.eager;
            // the allow rules play no part in it (#10075).
            // eager と遅延（deferred）の境界は tools.eager だけで決まり、
            // allow ルールはそれに一切関与しない（#10075）。
            permissions: { allow: ['ReadFile', 'Shell'] },
            tools: { eager: ['ReadFile', 'Shell'] },
          },
        });

        const fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
          if (requestIndex === 0) {
            // The model does not see write_file in the eager request; it
            // discovers it on demand via tool_search.
            // モデルには eager リクエストで write_file が見えないので、必要になったときに tool_search で見つける。
            return {
              toolCalls: [
                fakeToolCall(
                  'tool_search',
                  { query: 'select:write_file' },
                  'search-write',
                ),
              ],
            };
          }
          if (requestIndex === 1) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: helper.getPath('created.txt'),
                    content: 'modified',
                  },
                  'write-after-search',
                ),
              ],
            };
          }
          return { content: 'Done.' };
        }, FAKE_SERVER_OPTIONS);

        const q = query({
          prompt: 'Find the write tool and create created.txt.',
          options: {
            ...SHARED_TEST_OPTIONS,
            ...fakeModelOptions(fakeServer.baseUrl),
            cwd: testDir,
            permissionMode: 'yolo',
            debug: false,
          },
        });

        const messages: SDKMessage[] = [];

        try {
          for await (const message of q) {
            messages.push(message);
          }

          // Schema-shrink side (#9827): unlisted built-ins stay out of the
          // eager request while remaining registered.
          // スキーマ縮小の側面（#9827）: 一覧に無い組み込みツールは、登録されたまま eager リクエストからは外れる。
          const advertisedTools = advertisedToolNames(fakeServer);
          expect(advertisedTools).toContain('read_file');
          expect(advertisedTools).not.toContain('write_file');
          expect(advertisedTools).not.toContain('edit');

          // tool_search loads the deferred tool (it must be registered, or
          // the lookup would report it missing).
          // tool_search が遅延ツールを読み込む（登録されていなければ、検索で「見つからない」と報告されるはず）。
          const searchResults = findToolResults(messages, 'tool_search');
          expect(searchResults.length).toBeGreaterThan(0);
          expect(searchResults[0].isError).toBe(false);

          // After discovery the tool executes normally.
          // 発見された後は、そのツールが通常どおり実行される。
          const writeResults = findToolResults(messages, 'write_file');
          expect(writeResults.length).toBeGreaterThan(0);
          for (const result of writeResults) {
            expect(result.isError).toBe(false);
          }
        } finally {
          await q.close();
          await fakeServer.close();
        }
      },
      TEST_TIMEOUT,
    );
  });
});
