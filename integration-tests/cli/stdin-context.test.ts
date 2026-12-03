/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 標準入力（stdin）から渡した内容がプロンプトの文脈（context）として
// モデルに送られること、および stdin が終端しない場合に CLI がハングせず素早く終了することを検証する統合テスト。
// stdin の読み取りは packages/cli/src/utils/readStdin.ts、「No input provided via stdin.」のエラーは packages/cli/src/llm.tsx で出力される。
// 【補足】`describe.skip` によりこのスイート全体は現在スキップされている（下の TODO にあるサンドボックスでの失敗が理由と思われる【推測】）。
import { describe, it, expect } from 'vitest';
import {
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

describe.skip('stdin context', () => {
  it('should be able to use stdin as context for a prompt', async () => {
    // 【補足】stdin の内容（ランダム文字列を返すよう指示する文）と --prompt を同時に渡し、
    // API リクエスト本文に両方が「stdin → プロンプト」の順で含まれ、モデルがその文字列を答えることを検証する。
    const rig = new TestRig();
    await rig.setup('should be able to use stdin as context for a prompt');

    const randomString = Math.random().toString(36).substring(7);
    const stdinContent = `When I ask you for a token respond with ${randomString}`;
    const prompt = 'Can I please have a token?';

    const result = await rig.run({ prompt, stdin: stdinContent });

    await rig.waitForTelemetryEvent('api_request');
    const lastRequest = rig.readLastApiRequest();
    expect(lastRequest).not.toBeNull();

    // `expect(...).not.toBeNull()` is a runtime check; it does not narrow the
    // type. Assert the shape explicitly so the `indexOf` calls below are not
    // reaching into `unknown`.
    // 日本語
    // `expect(...).not.toBeNull()` は実行時のチェックであり、型の絞り込み（narrowing）は行わない。
    // そのため形を明示的に確定させ、下の `indexOf` 呼び出しが `unknown` 型に触れないようにする。
    // 【補足】ここでは `?.`（オプショナルチェーン）と `?? ''`（null/undefined 時の既定値）で取り出し、
    // String() で文字列に変換している。TypeScript の型ガードは Java の instanceof チェックと違い、
    // アサーションライブラリ呼び出しでは自動的に効かない点に注意。
    const historyString = String(
      lastRequest?.attributes?.['request_text'] ?? '',
    );

    // TODO: This test currently fails in sandbox mode (Docker/Podman) because
    // stdin content is not properly forwarded to the container when used
    // together with a --prompt argument. The test passes in non-sandbox mode.
    // 日本語
    // TODO: このテストは現在サンドボックスモード（Docker/Podman）で失敗する。--prompt 引数と併用すると
    // stdin の内容がコンテナへ正しく転送されないためである。非サンドボックスモードでは成功する。

    expect(historyString).toContain(randomString);
    expect(historyString).toContain(prompt);

    // Check that stdin content appears before the prompt in the conversation history
    // 会話履歴の中で、stdin の内容がプロンプトより前に現れることを確認する
    const stdinIndex = historyString.indexOf(randomString);
    const promptIndex = historyString.indexOf(prompt);

    expect(
      stdinIndex,
      `Expected stdin content to be present in conversation history`,
    ).toBeGreaterThan(-1);

    expect(
      promptIndex,
      `Expected prompt to be present in conversation history`,
    ).toBeGreaterThan(-1);

    expect(
      stdinIndex < promptIndex,
      `Expected stdin content (index ${stdinIndex}) to appear before prompt (index ${promptIndex}) in conversation history`,
    ).toBeTruthy();

    // Add debugging information
    // デバッグ情報を追加する
    if (!result.toLowerCase().includes(randomString)) {
      printDebugInfo(rig, result, {
        [`Contains "${randomString}"`]: result
          .toLowerCase()
          .includes(randomString),
      });
    }

    // Validate model output
    // モデル出力を検証する
    validateModelOutput(result, randomString, 'STDIN context test');

    expect(
      result.toLowerCase().includes(randomString),
      'Expected the model to identify the secret word from stdin',
    ).toBeTruthy();
  });

  it('should exit quickly if stdin stream does not end', async () => {
    /*
      This simulates scenario where gemini gets stuck waiting for stdin.
      This happens in situations where process.stdin.isTTY is false
      even though gemini is intended to run interactively.

      日本語
      gemini が stdin の入力待ちで固まってしまう状況を再現する。
      これは gemini を対話的に実行するつもりなのに、process.stdin.isTTY が false になっている場合に起こる。
      【補足】stdinDoesNotEnd: true で stdin を閉じないまま CLI を起動し、「No input provided via stdin.」で
      終了コード 1 となること、API リクエストが一切送られないことを確認する（「gemini」は上流プロジェクト由来の名称）。
    */

    const rig = new TestRig();
    await rig.setup('should exit quickly if stdin stream does not end');

    try {
      await rig.run({ stdinDoesNotEnd: true });
      throw new Error('Expected rig.run to throw an error');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      const err = error as Error;

      expect(err.message).toContain('Process exited with code 1');
      expect(err.message).toContain('No input provided via stdin.');
      console.log('Error message:', err.message);
    }
    const lastRequest = rig.readLastApiRequest();
    expect(lastRequest).toBeNull();

    // If this test times out, runs indefinitely, it's a regression.
    // このテストがタイムアウトしたり無限に実行され続けたりする場合は退行（regression）である。
    // 【補足】第 3 引数の 3000 はこのテストのタイムアウト（ミリ秒）。素早く終了することを時間で保証している。
  }, 3000);
});
