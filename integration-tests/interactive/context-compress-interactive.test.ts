/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, describe, it, beforeEach, afterEach } from 'vitest';
import {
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
// 対話モードで `/compress` コマンドを実行したとき、会話履歴の圧縮（chat compression: 古い履歴を
// LLM に要約させ、コンテキストウィンドウのトークン数を減らす機能）が実際に動くことを確認する E2E テスト。
// 1. 偽の OpenAI 互換サーバー（../fake-openai-server.ts）を立て、1 回目のリクエストには長い応答を、
//    2 回目（圧縮用の side-query）には <state_snapshot> 形式の短い要約を返させる。
// 2. CLI を TestRig.runInteractive()（../test-helper.ts）で起動し、長い応答で履歴を作ってから /compress を送る。
// 3. テレメトリーログの chat_compression イベントで「圧縮前より後のトークン数が少ない」ことを確かめる。

// Keep fake-server request indexes structural: seed request 0 is followed by
// the /compress side-query at request 1, without a memory extractor in between.
//
// 日本語
// 偽サーバーが受け取るリクエストの番号（requestIndex）を構造的に固定しておくための設定。
// 0 番目が履歴の種（seed）となる通常の応答、1 番目が /compress の side-query（本会話とは別に投げる
// 補助的な問い合わせ）となるようにし、間に自動メモリ抽出のリクエストが割り込まないよう無効化している。
const SUITE_SETTINGS = {
  memory: {
    enableManagedAutoMemory: false,
  },
  security: {
    auth: {
      selectedType: 'openai',
    },
  },
};

describe('Interactive Mode', () => {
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

  // 【補足】偽モデルを起動し、CLI をその偽サーバーに向けて対話モードで起動するヘルパー。
  async function runInteractiveWithFakeModel() {
    // The seed must fit the 80x30 pty viewport: under the OpenTUI renderer
    // off-screen rows never reach the pty stream waitForText polls, so a
    // seed longer than the viewport hides its own end marker (#11191).
    //
    // 日本語
    // 種となる応答は 80x30 の pty 画面に収まる長さでなければならない。OpenTUI レンダラーでは
    // 画面外の行が pty の出力ストリームに流れてこない（waitForText はこのストリームを見ている）ため、
    // 画面より長い応答だと末尾の目印 "Einstein" が見えなくなってしまう（#11191）。
    fakeServer = await startFakeOpenAIServer(
      ({ requestIndex }) => ({
        content:
          requestIndex === 0
            ? `${'history '.repeat(100)} Einstein`
            : '<state_snapshot>Compressed history focused on Einstein.</state_snapshot>',
      }),
      fakeServerHostOptions(),
    );
    return rig.runInteractive(
      '--auth-type',
      'openai',
      '--openai-api-key',
      'fake-key',
      '--openai-base-url',
      fakeServer.baseUrl,
      '--model',
      'fake-model',
    );
  }

  // 【補足】テレメトリーの chat_compression イベントを読み、tokens_before > tokens_after
  // （圧縮で実際にトークンが減った）ことを検証する。失敗時に原因を追えるよう、出力トークン数や
  // キャッシュ共有の有無もメッセージに含めている。
  function expectSuccessfulCompression() {
    const compressionEvent = rig.readTelemetryEvent('chat_compression');
    const tokensBefore = compressionEvent?.attributes?.['tokens_before'];
    const tokensAfter = compressionEvent?.attributes?.['tokens_after'];
    const outputTokens =
      compressionEvent?.attributes?.['compression_output_token_count'];
    const cacheSharing = compressionEvent?.attributes?.['cache_sharing_used'];

    expect(
      typeof tokensBefore === 'number' &&
        typeof tokensAfter === 'number' &&
        tokensBefore > tokensAfter,
      'chat_compression event recorded no token reduction: ' +
        `tokens_before=${String(tokensBefore)}, ` +
        `tokens_after=${String(tokensAfter)}, ` +
        `output=${String(outputTokens)}, ` +
        `cache_sharing=${String(cacheSharing)}`,
    ).toBe(true);
  }

  // 【補足】基本ケース: 履歴を作ってから /compress を送り、圧縮イベントが記録されトークンが減ることを確認する。
  // `it.skipIf(条件)` は条件が真のときだけスキップする vitest の書き方（ここでは Windows を除外）。
  it.skipIf(process.platform === 'win32')(
    'should trigger chat compression with /compress command',
    async () => {
      await rig.setup('interactive-compress-test', {
        settings: SUITE_SETTINGS,
      });

      const { ptyProcess } = await runInteractiveWithFakeModel();

      let fullOutput = '';
      ptyProcess.onData((data: string) => (fullOutput += data));

      // Wait for the app to be ready
      // アプリの準備完了を待つ。
      const isReady = await rig.waitForText(
        'Type your message',
        rig.getDefaultTimeout(),
      );
      expect(
        isReady,
        'CLI did not start up in interactive mode correctly',
      ).toBe(true);

      const longPrompt =
        'Dont do anything except returning a 1000 token long paragragh with the <name of the scientist who discovered theory of relativity> at the end to indicate end of response. This is a moderately long sentence.';

      // 【補足】プロンプト文の内容は実モデル用の名残で、実際の応答は偽サーバーが決める
      // （"history " の繰り返し + Einstein）。type() は 1 文字ずつ入力するヘルパー。
      await type(ptyProcess, longPrompt);
      await type(ptyProcess, '\r');

      // 【補足】応答末尾の目印が見えたら、圧縮対象となる履歴ができたと判断する（大文字小文字は区別しない）。
      const seedCompleted = await rig.waitForText('einstein');
      expect(seedCompleted, 'seed response did not complete').toBe(true);

      await type(ptyProcess, '/compress');
      // A small delay to allow React to re-render the command list.
      // React（Ink）がコマンド候補一覧を再描画できるよう、少しだけ待つ。
      await new Promise((resolve) => setTimeout(resolve, 100));
      await type(ptyProcess, '\r');

      const foundEvent = await rig.waitForTelemetryEvent(
        'chat_compression',
        90000,
      );
      expect(foundEvent, 'chat_compression telemetry event was not found').toBe(
        true,
      );
      expectSuccessfulCompression();
    },
  );

  // 【補足】（現在スキップ中）履歴が空のまま /compress すると、圧縮で逆にトークンが増える（token inflation）
  // ため圧縮されず「Nothing to compress.」と表示されることを確認するケース。偽サーバーを使っていない。
  it.skip('should handle compression failure on token inflation', async () => {
    await rig.setup('interactive-compress-test', {
      settings: SUITE_SETTINGS,
    });

    const { ptyProcess } = rig.runInteractive();

    let fullOutput = '';
    ptyProcess.onData((data: string) => (fullOutput += data));

    // Wait for the app to be ready
    // アプリの準備完了を待つ。
    const isReady = await rig.waitForText('Type your message', 25000);
    expect(isReady, 'CLI did not start up in interactive mode correctly').toBe(
      true,
    );

    await type(ptyProcess, '/compress');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await type(ptyProcess, '\r');

    const foundEvent = await rig.waitForTelemetryEvent(
      'chat_compression',
      90000,
    );
    expect(foundEvent).toBe(true);

    const compressionFailed = await rig.waitForText(
      'Nothing to compress.',
      25000,
    );

    expect(compressionFailed).toBe(true);
  });

  // 【補足】`/compress <追加指示>` の引数が、圧縮用 side-query までエンドツーエンドで届き、
  // 圧縮が成功することを確認する。
  it.skipIf(process.platform === 'win32')(
    'should forward /compress instructions through to the side-query',
    async () => {
      await rig.setup('interactive-compress-instructions-test', {
        settings: SUITE_SETTINGS,
      });

      const { ptyProcess } = await runInteractiveWithFakeModel();

      let fullOutput = '';
      ptyProcess.onData((data: string) => (fullOutput += data));

      const isReady = await rig.waitForText(
        'Type your message',
        rig.getDefaultTimeout(),
      );
      expect(
        isReady,
        'CLI did not start up in interactive mode correctly',
      ).toBe(true);

      // Seed history so /compress has material to summarize.
      // /compress が要約する材料となる履歴を作っておく。
      const seedPrompt =
        'Dont do anything except returning a 1000 token long paragragh with the <name of the scientist who discovered theory of relativity> at the end to indicate end of response. This is a moderately long sentence.';

      await type(ptyProcess, seedPrompt);
      await type(ptyProcess, '\r');

      const seedCompleted = await rig.waitForText('einstein');
      expect(seedCompleted, 'seed response did not complete').toBe(true);

      // Fire /compress with a trailing instruction. We do not assert summary
      // content, but do require the deterministic fixture to reduce tokens.
      // Earlier unit tests cover prompt composition; this pins the end-to-end
      // argument path and a successful compression result.
      //
      // 日本語
      // 後ろに追加指示を付けて /compress を実行する。要約の中身は検証しないが、決まった応答を返す
      // テスト用フィクスチャでトークンが減ることは必須とする。プロンプトの組み立てはユニットテストで
      // 検証済みなので、ここでは「引数がエンドツーエンドで渡る経路」と「圧縮が成功する結果」を押さえる。
      // 【補足】偽サーバーは引数の有無に関係なく同じ要約を返すため、このテストは「引数付きでも
      // コマンドが壊れず圧縮まで到達する」ことの確認であり、引数の中身が届いたかまでは検査していない。
      await type(ptyProcess, '/compress focus on the scientist mentioned');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await type(ptyProcess, '\r');

      const foundEvent = await rig.waitForTelemetryEvent(
        'chat_compression',
        90000,
      );
      expect(foundEvent, 'chat_compression telemetry event was not found').toBe(
        true,
      );
      expectSuccessfulCompression();
    },
  );
});
