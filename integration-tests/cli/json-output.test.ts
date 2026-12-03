/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の非対話（ヘッドレス）出力形式 `--output-format json / stream-json` の
// 構造を検証する統合テスト。偽の OpenAI 互換サーバー（../fake-openai-server.ts）が常に「Paris」を
// 2 チャンク（'Par', 'is'）で返すので、実モデルに依存せず出力形式だけを確認できる。
// 出力メッセージの生成側は packages/cli/src/nonInteractive 系（JSON / stream-json の出力アダプター）。
// - json: メッセージの配列を 1 つの JSON として出力し、type: 'result' のメッセージに結果と統計が入る。
// - stream-json: 1 行 1 JSON（JSON Lines）で system → assistant → result の順にメッセージを出す。
// - --include-partial-messages: さらに stream_event（message_start / content_block_delta 等の逐次イベント）を出す。
import { expect, describe, it, beforeEach, afterEach, vi } from 'vitest';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

describe('JSON output', () => {
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer;

  // 【補足】各テストの前に NO_PROXY を設定し、偽サーバーを起動して TestRig を準備する。
  // 偽サーバーは stream=true のリクエストに 'Par' + 'is' を、それ以外（記憶選択などの補助呼び出し）には空の選択結果を返す。
  beforeEach(async () => {
    rig = new TestRig();
    // The spawned CLI routes through any inherited HTTP(S)_PROXY; without a
    // loopback NO_PROXY entry the fake-server POST is tunnelled and these
    // tests hang. Mirrors test-helper.ts:993-995.
    //
    // 日本語
    // 起動される CLI は継承した HTTP(S)_PROXY を経由して通信する。ループバックを NO_PROXY に入れないと
    // 偽サーバーへの POST がプロキシにトンネルされ、テストが固まる。test-helper.ts:993-995 と同じ処理。
    // 【注意: 実装との差異】現在の test-helper.ts で同等の処理は runForcedToolCallScenario() 内（1078 行付近）にあり、
    // コメント中の行番号は古くなっている。
    const noProxy = IS_CONTAINER_SANDBOX
      ? CONTAINER_SANDBOX_NO_PROXY
      : '127.0.0.1,localhost';
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
    fakeServer = await startFakeOpenAIServer(
      ({ body }) =>
        body['stream'] === true
          ? { contentChunks: ['Par', 'is'] }
          : { content: '{"selected_memories":[]}' },
      fakeServerHostOptions(),
    );
    await rig.setup('json-output-test');
  });

  afterEach(async () => {
    await fakeServer?.close();
    vi.unstubAllEnvs();
    await rig.cleanup();
  });

  // 【補足】偽サーバーへ向けるための CLI 引数。明示的な CLI フラグはユーザーの ~/.qwen/settings.json より優先されるため、
  // 開発者の環境設定で実モデルへ送られてしまうのを防げる。関数にしているのは fakeServer.baseUrl が beforeEach で決まるため。
  const fakeModelArgs = () => [
    '--auth-type',
    'openai',
    '--model',
    'fake-model',
    '--openai-base-url',
    fakeServer.baseUrl,
    '--openai-api-key',
    'fake-key',
  ];

  // 【補足】json 形式: 出力全体が配列で、type: 'result' のメッセージが is_error=false と文字列の result（paris を含む）を持つ。
  it('should return a valid JSON array with result message containing response and stats', async () => {
    const result = await rig.run(
      'What is the capital of France?',
      '--output-format',
      'json',
      ...fakeModelArgs(),
    );
    const parsed = JSON.parse(result);

    // The output should be an array of messages
    // 日本語: 出力はメッセージの配列であるべき
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);

    // Find the result message (should be the last message)
    // 日本語: result メッセージを探す（最後のメッセージのはず）
    // 【補足】`'type' in msg` は in 演算子による型ガード。unknown 型を絞り込んで msg.type へ安全にアクセスできるようにする。
    const resultMessage = parsed.find(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'result',
    );

    expect(resultMessage).toBeDefined();
    expect(resultMessage).toHaveProperty('is_error');
    expect(resultMessage.is_error).toBe(false);
    expect(resultMessage).toHaveProperty('result');
    expect(typeof resultMessage.result).toBe('string');
    expect(resultMessage.result.toLowerCase()).toContain('paris');

    // Stats may be present if available
    // 日本語: 統計情報（stats）は取得できる場合のみ含まれる
    if ('stats' in resultMessage) {
      expect(typeof resultMessage.stats).toBe('object');
    }
  });

  // 【補足】stream-json 形式: 各行が JSON として解析でき、system（subtype・session_id 付き）、assistant、
  // 最後に result メッセージが出ることを確認する。
  it('should return line-delimited JSON messages for stream-json output format', async () => {
    const result = await rig.run(
      'What is the capital of France?',
      '--output-format',
      'stream-json',
      ...fakeModelArgs(),
    );

    // Stream-json output is line-delimited JSON (one JSON object per line)
    // 日本語: stream-json の出力は行区切りの JSON（1 行に 1 つの JSON オブジェクト）
    const lines = result
      .trim()
      .split('\n')
      .filter((line) => line.trim());
    expect(lines.length).toBeGreaterThan(0);

    // Parse each line as a JSON object
    // 日本語: 各行を JSON オブジェクトとして解析する
    const messages: unknown[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        messages.push(parsed);
      } catch (parseError) {
        throw new Error(
          `Failed to parse JSON line: ${line}. Error: ${parseError}`,
        );
      }
    }

    // Should have at least system, assistant, and result messages
    // 日本語: 少なくとも system・assistant・result の 3 メッセージがあるはず
    expect(messages.length).toBeGreaterThanOrEqual(3);

    // Find system message
    // 日本語: system メッセージを探す
    const systemMessage = messages.find(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'system',
    );
    expect(systemMessage).toBeDefined();
    expect(systemMessage).toHaveProperty('subtype');
    expect(systemMessage).toHaveProperty('session_id');

    // Find assistant message
    // 日本語: assistant メッセージを探す
    const assistantMessage = messages.find(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'assistant',
    );
    expect(assistantMessage).toBeDefined();
    expect(assistantMessage).toHaveProperty('message');
    expect(assistantMessage).toHaveProperty('session_id');

    // Find result message (should be the last message)
    // 日本語: result メッセージを探す（最後のメッセージのはず）
    const resultMessage = messages[messages.length - 1] as {
      type: string;
      is_error: boolean;
      result: string;
    };
    expect(resultMessage).toBeDefined();
    expect(
      typeof resultMessage === 'object' &&
        resultMessage !== null &&
        'type' in resultMessage &&
        resultMessage.type === 'result',
    ).toBe(true);
    expect(resultMessage).toHaveProperty('is_error');
    expect(resultMessage.is_error).toBe(false);
    expect(resultMessage).toHaveProperty('result');
    expect(typeof resultMessage.result).toBe('string');
    expect(resultMessage.result.toLowerCase()).toContain('paris');
  });

  // 【補足】--include-partial-messages 付きの stream-json では、Anthropic Messages API 風の逐次イベント
  // （message_start → content_block_start → content_block_delta → content_block_stop → message_stop）が
  // stream_event として追加で出力され、それでも完全な assistant メッセージと result メッセージが残ることを確認する。
  it('should include stream events when using stream-json with include-partial-messages', async () => {
    const result = await rig.run(
      'What is the capital of France?',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      ...fakeModelArgs(),
    );

    // Stream-json output is line-delimited JSON (one JSON object per line)
    // 日本語: stream-json の出力は行区切りの JSON（1 行に 1 つの JSON オブジェクト）
    const lines = result
      .trim()
      .split('\n')
      .filter((line) => line.trim());
    expect(lines.length).toBeGreaterThan(0);

    // Parse each line as a JSON object
    // 日本語: 各行を JSON オブジェクトとして解析する
    const messages: unknown[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        messages.push(parsed);
      } catch (parseError) {
        throw new Error(
          `Failed to parse JSON line: ${line}. Error: ${parseError}`,
        );
      }
    }

    // Should have more messages than without include-partial-messages
    // because we're including stream events
    //
    // 日本語
    // stream イベントを含めるので、include-partial-messages なしの場合よりメッセージ数が多いはず
    expect(messages.length).toBeGreaterThan(3);

    // Find stream_event messages
    // 日本語: stream_event メッセージを探す
    const streamEvents = messages.filter(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'stream_event',
    );
    expect(streamEvents.length).toBeGreaterThan(0);

    // Verify stream event structure
    // 日本語: stream イベントの構造を確認する
    const firstStreamEvent = streamEvents[0];
    expect(firstStreamEvent).toHaveProperty('event');
    expect(firstStreamEvent).toHaveProperty('session_id');
    expect(firstStreamEvent).toHaveProperty('uuid');

    // Check for expected stream event types
    // 日本語: 期待する stream イベントの種類があるか確認する
    const eventTypes = streamEvents.map((event: unknown) =>
      typeof event === 'object' &&
      event !== null &&
      'event' in event &&
      typeof event.event === 'object' &&
      event.event !== null &&
      'type' in event.event
        ? event.event.type
        : null,
    );

    // Should have message_start event
    // 日本語: message_start イベントがあるはず
    expect(eventTypes).toContain('message_start');

    // Should have content_block_start event
    // 日本語: content_block_start イベントがあるはず
    expect(eventTypes).toContain('content_block_start');

    // Should have content_block_delta events
    // 日本語: content_block_delta イベントがあるはず
    expect(eventTypes).toContain('content_block_delta');

    // Should have content_block_stop event
    // 日本語: content_block_stop イベントがあるはず
    expect(eventTypes).toContain('content_block_stop');

    // Should have message_stop event
    // 日本語: message_stop イベントがあるはず
    expect(eventTypes).toContain('message_stop');

    // Verify that we still have the complete assistant message
    // 日本語: 完全な assistant メッセージも引き続き存在することを確認する
    const assistantMessage = messages.find(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'assistant',
    );
    expect(assistantMessage).toBeDefined();
    expect(assistantMessage).toHaveProperty('message');

    // Verify that we still have the result message
    // 日本語: result メッセージも引き続き存在することを確認する
    const resultMessage = messages[messages.length - 1] as {
      type: string;
      is_error: boolean;
      result: string;
    };
    expect(resultMessage).toBeDefined();
    expect(
      typeof resultMessage === 'object' &&
        resultMessage !== null &&
        'type' in resultMessage &&
        resultMessage.type === 'result',
    ).toBe(true);
    expect(resultMessage).toHaveProperty('is_error');
    expect(resultMessage.is_error).toBe(false);
    expect(resultMessage).toHaveProperty('result');
    expect(resultMessage.result.toLowerCase()).toContain('paris');
  });

  // 【補足】設定で強制された認証方式（enforcedType: qwen-oauth）と実際の方式（openai）が食い違う場合、
  // モデルを呼ぶ前に CLI がエラー終了し、stdout に is_error=true・subtype=error_during_execution の
  // result メッセージ（両方の認証方式名を含むエラーメッセージ付き）を JSON で出力することを確認する。
  // rig.run() は非 0 終了で例外を投げ、その message に Stdout/Stderr が含まれるので、そこから stdout を取り出す。
  it('should return a JSON error for enforced auth mismatch before running', async () => {
    await rig.setup('json-output-auth-mismatch', {
      settings: {
        security: { auth: { enforcedType: 'qwen-oauth' } },
      },
    });

    let thrown: Error | undefined;
    try {
      await rig.run('Hello', '--output-format', 'json', ...fakeModelArgs());
      expect.fail('Expected process to exit with error');
    } catch (e) {
      thrown = e as Error;
    }

    expect(thrown).toBeDefined();
    const message = (thrown as Error).message;

    // The error JSON is written to stdout as a CLIResultMessageError
    // Extract stdout from the error message
    //
    // 日本語
    // エラーの JSON は CLIResultMessageError として stdout に書かれる。
    // 例外メッセージから stdout 部分を取り出す
    const stdoutMatch = message.match(/Stdout:\n([\s\S]*?)(?:\n\nStderr:|$)/);
    expect(
      stdoutMatch,
      'Expected to find stdout in the error message',
    ).toBeTruthy();

    const stdout = stdoutMatch![1];
    let parsed: unknown[];
    try {
      // Parse the JSON array from stdout
      // 日本語: stdout から JSON 配列を解析する
      parsed = JSON.parse(stdout);
    } catch (parseError) {
      console.error('Failed to parse the following JSON:', stdout);
      throw new Error(
        `Test failed: Could not parse JSON from stdout. Details: ${parseError}`,
      );
    }

    // The output should be an array of messages
    // 日本語: 出力はメッセージの配列であるべき
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);

    // Find the result message with error
    // 日本語: エラーを示す result メッセージを探す
    const resultMessage = parsed.find(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'result' &&
        'is_error' in msg &&
        msg.is_error === true,
    ) as {
      type: string;
      is_error: boolean;
      subtype: string;
      error?: { message: string; type?: string };
    };

    expect(resultMessage).toBeDefined();
    expect(resultMessage.is_error).toBe(true);
    expect(resultMessage).toHaveProperty('subtype');
    expect(resultMessage.subtype).toBe('error_during_execution');
    expect(resultMessage).toHaveProperty('error');
    expect(resultMessage.error).toBeDefined();
    expect(resultMessage.error?.message).toContain(
      'configured auth type is qwen-oauth',
    );
    expect(resultMessage.error?.message).toContain(
      'current auth type is openai',
    );
  });
});
