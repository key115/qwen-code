/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  TestRig,
  type,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
} from '../test-helper.js';

// 【補足】このファイルの役割:
// UserPromptSubmit フック（ユーザーがプロンプトを送信したときに走るフック）に渡される入力 JSON の
// 「出所（provenance）」に関する E2E テスト。フック入力には 2 種類のプロンプトが入る:
// - prompt: @ファイル参照などを展開した後の、実際にモデルへ送る内容
// - submitted_prompt: ユーザーが入力したままの文（展開前）
// 外部連携（例: integrations/external-context の auto-recall）は submitted_prompt を検索クエリに使うので、
// そこにファイルの中身が混ざると外部へ漏れてしまう。また、ツール実行後の続きのリクエストは新しい
// ユーザー入力ではないため、フックは 1 回のユーザー入力につき 1 回だけ実行されるべき。この 2 点を確かめる。

// 【補足】フックが受け取った入力のうち、このテストで検査するフィールド。値の型は検証しないので unknown。
interface CapturedHookInput {
  hook_event_name?: unknown;
  prompt?: unknown;
  submitted_prompt?: unknown;
}

describe('submitted prompt provenance', () => {
  let fakeServer: FakeOpenAIServer | undefined;
  let rig: TestRig;
  let savedQwenHome: string | undefined;
  let savedTrustedFoldersPath: string | undefined;
  let restoreNoProxy: () => void;

  // 【補足】テスト中に書き換える環境変数（QWEN_HOME と信頼済みフォルダー設定の場所）を保存し、afterEach で戻す。
  beforeEach(() => {
    rig = new TestRig();
    savedQwenHome = process.env['QWEN_HOME'];
    savedTrustedFoldersPath = process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    restoreNoProxy = applyContainerSandboxNoProxy();
  });

  afterEach(async () => {
    await fakeServer?.close();
    fakeServer = undefined;
    restoreNoProxy();
    await rig.cleanup();
    if (savedQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = savedQwenHome;
    }
    if (savedTrustedFoldersPath === undefined) {
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    } else {
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = savedTrustedFoldersPath;
    }
  });

  // 【補足】テストの流れ:
  // 1. テスト用 QWEN_HOME の settings.json に、UserPromptSubmit フックとして capture-hook-input.mjs を登録する
  //    （trustedFolders.json でテストディレクトリを信頼済みにしないとフックは実行されない）。
  // 2. capture-hook-input.mjs は stdin で受け取ったフック入力を hook-inputs.jsonl に追記し、'{}'（何も変更しない）を返す。
  // 3. 偽モデルは 1 回目に read_file ツール呼び出しを返し、2 回目（ツール結果を受けた続き）で完了の目印を返す。
  // 4. "@context.txt ..." を送信し、フック入力の記録を検査する。
  it('keeps expanded file content out of submitted_prompt and runs once per user message', async () => {
    const submittedPrompt = '@context.txt Inspect this context.';
    const fileCanary = 'EXPANDED_FILE_CANARY_7585';

    await rig.setup('submitted-prompt-provenance', {
      settings: {
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        security: {
          auth: {
            selectedType: 'openai',
          },
        },
      },
    });
    const qwenHome = join(rig.testDir!, '.qwen-home');
    const trustedFoldersPath = join(qwenHome, 'trustedFolders.json');
    rig.mkdir('.qwen-home');
    rig.createFile(
      '.qwen-home/settings.json',
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node capture-hook-input.mjs',
                },
              ],
            },
          ],
        },
      }),
    );
    rig.createFile(
      '.qwen-home/trustedFolders.json',
      JSON.stringify({ [rig.testDir!]: 'TRUST_FOLDER' }),
    );
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
    rig.createFile('context.txt', fileCanary);
    const toolFile = rig.createFile('tool-result.txt', 'tool result');
    rig.createFile(
      'capture-hook-input.mjs',
      [
        "import { appendFileSync } from 'node:fs';",
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        'for await (const chunk of process.stdin) input += chunk;',
        "appendFileSync('hook-inputs.jsonl', `${input.trimEnd()}\\n`);",
        "process.stdout.write('{}');",
      ].join('\n'),
    );

    fakeServer = await startFakeOpenAIServer(
      ({ requestIndex }) =>
        requestIndex === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  { file_path: toolFile },
                  'call_submitted_prompt_e2e',
                ),
              ],
            }
          : { content: 'PROVENANCE_E2E_DONE' },
      fakeServerHostOptions(),
    );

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
      const isReady = await rig.waitForText('Type your message', 30_000);
      expect(isReady, 'CLI did not start in interactive mode').toBe(true);

      await type(ptyProcess, submittedPrompt);
      await type(ptyProcess, '\r');

      const completed = await rig.waitForText('PROVENANCE_E2E_DONE', 30_000);
      expect(completed, 'Fake model turn did not complete').toBe(true);

      // 【補足】フックは別プロセスで動くので、記録ファイルに中身が書かれるまで最大 15 秒待つ
      // （ファイルがまだ無い間は readFile が例外を投げるので false 扱い）。
      const capturedPrompt = await rig.poll(
        () => {
          try {
            return rig.readFile('hook-inputs.jsonl').trim().length > 0;
          } catch {
            return false;
          }
        },
        15_000,
        200,
      );
      expect(capturedPrompt, 'Expected the user prompt hook to run').toBe(true);

      const inputs = rig
        .readFile('hook-inputs.jsonl')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CapturedHookInput);

      // The tool continuation is not a fresh user message, so the hook runs
      // once for this turn.
      // ツール実行後の続きのリクエストは新しいユーザーメッセージではないので、このターンでフックは 1 回だけ実行される。
      // 【補足】続く検査: submitted_prompt は入力したままの文と一致し、prompt 側には展開されたファイル内容
      // （fileCanary）が含まれるが、submitted_prompt 側には含まれない。
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: submittedPrompt,
      });
      expect(inputs[0]?.prompt).toEqual(expect.stringContaining(fileCanary));
      expect(inputs[0]?.submitted_prompt).not.toEqual(
        expect.stringContaining(fileCanary),
      );
    } finally {
      ptyProcess.kill();
      await promise;
    }
  });
});
