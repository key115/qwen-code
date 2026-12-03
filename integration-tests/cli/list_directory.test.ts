/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: list_directory ツール（packages/core/src/tools/ls.ts 系）が
// 設定 tools.listDirectory.enabled によるオプトイン（既定では無効）であることを、ビルド済み CLI + 偽モデルで検証する統合テスト。
// 偽モデルに list_directory 呼び出しを強制させ（../test-helper.ts の runForcedToolCallScenario()）、
// 2 回目のモデルリクエストに含まれるツール結果（role: 'tool' のメッセージ）の内容で判定する。
import { describe, it, expect, afterEach, vi } from 'vitest';
import { runForcedToolCallScenario, TestRig } from '../test-helper.js';
import { fakeToolCall } from '../fake-openai-server.js';

/**
 * Drives a fake-server round trip whose first model response calls
 * `list_directory` on the rig's test directory, and returns the resulting
 * tool-result content as JSON.
 *
 * 日本語
 * 偽サーバーとの往復を実行する。最初のモデル応答がテストディレクトリに対して `list_directory` を呼び、
 * その結果として得られたツール結果の内容を JSON 文字列で返す。
 * 【補足】runForcedToolCallScenario() はストリーミングリクエストの本文一覧を返すので、その中から
 * tool メッセージを含む（＝ツール実行後の）リクエストを探して内容を取り出す。
 */
async function runListDirectoryScenario(options: {
  rig: TestRig;
  finalResponse: string;
}): Promise<string> {
  const { rig, finalResponse } = options;
  const requests = await runForcedToolCallScenario({
    rig,
    toolCall: fakeToolCall(
      'list_directory',
      { path: rig.testDir! },
      'list-dir',
    ),
    prompt: 'Call the list_directory tool on the current directory.',
    finalResponse,
  });
  const toolResultRequest = requests.find(({ messages }) =>
    Array.isArray(messages)
      ? messages.some(
          (message) =>
            typeof message === 'object' &&
            message !== null &&
            'role' in message &&
            message.role === 'tool',
        )
      : false,
  );
  expect(
    toolResultRequest,
    'Expected a model request containing the list_directory result',
  ).toBeDefined();
  const messages = toolResultRequest?.['messages'] as
    | Array<{ role?: string; content?: unknown }>
    | undefined;
  return JSON.stringify(
    messages?.find((message) => message.role === 'tool')?.content ?? '',
  );
}

describe('list_directory', () => {
  // 【補足】runForcedToolCallScenario() が vi.stubEnv で差し替えた環境変数をテストごとに元へ戻す。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】有効化した場合: ツールが呼ばれ、結果に作成したファイル名とサブディレクトリ名が含まれる。
  it('should be able to list a directory', async () => {
    const rig = new TestRig();
    await rig.setup('should be able to list a directory', {
      // list_directory is opt-in (disabled by default).
      // 日本語: list_directory はオプトイン（既定では無効）。
      settings: { tools: { listDirectory: { enabled: true } } },
    });
    rig.createFile('file1.txt', 'file 1 content');
    rig.mkdir('subdir');

    const toolResultContent = await runListDirectoryScenario({
      rig,
      finalResponse: 'The directory contains file1.txt and subdir.',
    });

    const foundToolCall = await rig.waitForToolCall('list_directory');

    expect(foundToolCall, 'Expected a list_directory tool call').toBe(true);
    expect(toolResultContent).toContain('file1.txt');
    expect(toolResultContent).toContain('subdir');
  });

  // 【補足】有効化しない場合: ツールは登録されず、偽モデルが呼んでも一覧ではなく「既定で無効・有効化方法」を
  // 説明するエラーがツール結果として返る（ファイル一覧は漏れない）。
  it('should not register list_directory when it is not explicitly enabled', async () => {
    const rig = new TestRig();
    // No tools.listDirectory.enabled setting: the tool is opt-in.
    // 日本語: tools.listDirectory.enabled を設定しない。このツールはオプトイン。
    await rig.setup(
      'should not register list_directory when it is not explicitly enabled',
    );
    rig.createFile('file1.txt', 'file 1 content');

    const toolResultContent = await runListDirectoryScenario({
      rig,
      finalResponse: 'Done.',
    });

    // The unregistered tool surfaces an error explaining how to enable it,
    // instead of a listing.
    //
    // 日本語
    // 未登録のツールは、一覧の代わりに有効化方法を説明するエラーを返す。
    expect(toolResultContent).toContain('disabled by default');
    expect(toolResultContent).toContain('tools.listDirectory.enabled');
    expect(toolResultContent).not.toContain('file1.txt');
  });
});
