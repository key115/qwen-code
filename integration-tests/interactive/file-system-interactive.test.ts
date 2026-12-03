/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, describe, it, beforeEach, afterEach } from 'vitest';
import {
  startFakeOpenAIServer,
  fakeToolCall,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  TestRig,
  type,
  printDebugInfo,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
} from '../test-helper.js';

// 【補足】このファイルの役割:
// 対話モードで「ファイルを読む → 内容を書き換える」という複数ターンの操作が、実際のツール実行
// （read_file / write_file）とファイル変更まで含めて正しく動くことを確認する E2E テスト。
// LLM の代わりに偽の OpenAI 互換サーバー（../fake-openai-server.ts）を使い、何番目のリクエストに
// 何を返すか（ツール呼び出しかテキストか）を台本として固定している。
// ツール呼び出しの検出は TestRig のテレメトリーログ読み取り（waitForToolCall 等、../test-helper.ts）で行う。

describe('Interactive file system', () => {
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer | undefined;
  let restoreNoProxy: () => void;

  beforeEach(() => {
    rig = new TestRig();
    restoreNoProxy = applyContainerSandboxNoProxy();
  });

  afterEach(async () => {
    await fakeServer?.close();
    fakeServer = undefined;
    restoreNoProxy();
    await rig.cleanup();
  });

  it.skipIf(process.platform === 'win32')(
    'should perform a read-then-write sequence in interactive mode',
    async () => {
      const fileName = 'version.txt';

      // Drive the conversation with a deterministic fake model instead of a
      // live LLM. A real model made this multi-turn test flaky: the cited CI
      // failure was the second turn stalling mid-stream until the poll timed
      // out, and a live model can also pick a different tool or phrase the
      // read result without the literal version. The fake model scripts the
      // exact read-then-write turn sequence so the interactive mechanics
      // (typed input, tool execution, file mutation) are what get tested.
      //
      // 日本語
      // 本物の LLM ではなく、決まった応答を返す偽モデルで会話を進める。本物のモデルではこの複数ターンの
      // テストが不安定だった。CI で報告された失敗は 2 ターン目がストリーミング途中で止まり、ポーリングが
      // タイムアウトしたもの。さらに本物のモデルは別のツールを選んだり、読んだ結果をバージョン番号の
      // 文字列そのままで返さなかったりもする。偽モデルで「読む→書く」のターン順を正確に台本化することで、
      // 対話モードの仕組み（入力・ツール実行・ファイル変更）そのものをテストできる。
      //
      // 【補足】台本（requestIndex ごとの応答）:
      //   0: read_file ツール呼び出し → 1: 読んだ結果を伝えるテキスト
      //   2: write_file ツール呼び出し（1.0.1 を書く）→ 3: 完了メッセージ
      // filePath は rig.setup() 後に決まるので、クロージャから後で参照できるよう let で先に宣言している。
      let filePath = '';
      fakeServer = await startFakeOpenAIServer(({ requestIndex }) => {
        if (requestIndex === 0) {
          return {
            toolCalls: [fakeToolCall('read_file', { file_path: filePath })],
          };
        }
        if (requestIndex === 1) {
          return { content: 'The current version is 1.0.0.' };
        }
        if (requestIndex === 2) {
          return {
            toolCalls: [
              fakeToolCall('write_file', {
                file_path: filePath,
                content: '1.0.1',
              }),
            ],
          };
        }
        return { content: 'Done. The version is now 1.0.1.' };
      }, fakeServerHostOptions());

      await rig.setup('interactive-read-then-write', {
        settings: {
          memory: {
            enableManagedAutoMemory: false,
            enableManagedAutoDream: false,
          },
          ui: {
            enableFollowupSuggestions: false,
          },
          security: {
            auth: {
              selectedType: 'openai',
            },
          },
        },
      });
      filePath = rig.createFile(fileName, '1.0.0');

      const { ptyProcess, promise } = rig.runInteractive(
        '--auth-type',
        'openai',
        '--openai-api-key',
        'fake-key',
        '--openai-base-url',
        fakeServer.baseUrl,
        '--model',
        'fake-model',
      );

      try {
        // Wait for the app to be ready
        // アプリの準備完了を待つ。
        const isReady = await rig.waitForText('Type your message');
        expect(
          isReady,
          'CLI did not start up in interactive mode correctly',
        ).toBe(true);

        // Step 1: Read the file
        // ステップ 1: ファイルを読む。
        // 【補足】失敗時は printDebugInfo で画面出力などをログに出し、原因調査をしやすくしている。
        const readPrompt = `Read the version from ${fileName}`;
        await type(ptyProcess, readPrompt);
        await type(ptyProcess, '\r');

        const readCall = await rig.waitForToolCall('read_file');
        if (!readCall) {
          printDebugInfo(rig, rig._interactiveOutput, { readCall });
        }
        expect(readCall, 'Expected to find a read_file tool call').toBe(true);

        // The interactive UI renders a successful read_file as a one-line
        // summary, not its content, so the rendered '1.0.0' matches the fake
        // model's scripted echo (requestIndex 1), not the read result. Assert
        // the read result directly via the tool result the CLI sent back in
        // the next request, so this still observes the real file content; the
        // write-side poll below grounds the test in the real filesystem.
        //
        // 日本語
        // 対話 UI は read_file の成功を 1 行の要約として表示し、ファイルの中身は表示しない。そのため画面上の
        // '1.0.0' は読み取り結果ではなく、偽モデルの台本どおりの応答（requestIndex 1）に一致しているだけである。
        // そこで、CLI が次のリクエストで送り返したツール結果を直接検査し、実際のファイル内容を観測できている
        // ことを確かめる。下の書き込み側のポーリングで、実ファイルシステム上の変化も確認する。
        const containsExpectedVersion = await rig.waitForText('1.0.0');
        if (!containsExpectedVersion) {
          printDebugInfo(rig, rig._interactiveOutput, {
            containsExpectedVersion,
          });
        }
        expect(
          containsExpectedVersion,
          'Expected to see version "1.0.0" in output',
        ).toBe(true);
        expect(JSON.stringify(fakeServer.requests[1]!.body)).toContain('1.0.0');

        // Step 2: Write the file
        // ステップ 2: ファイルに書き込む。
        // 【補足】write_file と edit のどちらのツールでも可としている（台本は write_file を返す）。
        const writePrompt = `now change the version to 1.0.1 in the file`;
        await type(ptyProcess, writePrompt);
        await type(ptyProcess, '\r');

        const toolCall = await rig.waitForAnyToolCall(['write_file', 'edit']);

        if (!toolCall) {
          printDebugInfo(rig, rig._interactiveOutput, {
            toolCall,
          });
        }

        expect(
          toolCall,
          'Expected to find a write_file or edit tool call',
        ).toBe(true);

        const updated = await rig.poll(
          () => rig.readFile(fileName).includes('1.0.1'),
          rig.getDefaultTimeout(),
          200,
        );
        if (!updated) {
          printDebugInfo(rig, rig._interactiveOutput, { toolCall });
        }
        expect(updated, 'Expected file content to contain 1.0.1').toBe(true);

        // The file is mutated before the final model turn (requestIndex 3)
        // completes, so wait for that turn's rendered text before counting
        // requests. The exact count catches a spurious extra request that
        // would otherwise silently shift the requestIndex-based dispatch.
        //
        // 日本語
        // ファイルは最後のモデルのターン（requestIndex 3）が終わる前に書き換わるので、リクエスト数を数える前に
        // そのターンの表示テキストを待つ。リクエスト数をちょうど 4 と確認することで、余計なリクエストが
        // 紛れ込んで requestIndex に基づく台本の割り当てが黙ってずれる事態を検出できる。
        const done = await rig.waitForText('Done. The version is now 1.0.1.');
        expect(done, 'Expected final assistant message to render').toBe(true);
        expect(fakeServer.requests).toHaveLength(4);
      } finally {
        // 【補足】成否に関わらず CLI を終了させ、プロセスの終了を待つ。
        ptyProcess.kill();
        await promise;
      }
    },
  );
});
