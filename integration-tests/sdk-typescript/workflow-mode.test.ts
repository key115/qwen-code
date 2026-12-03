/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: TypeScript SDK（@qwen-code/sdk の query()）から使う「セッション単位の
// Workflow モード」の統合テスト（テスト ID: DW04）。
// - Workflow モード: 有効にすると、モデルへのリクエストに <system-reminder> で「Workflow 機能を
//   積極的に使え」という案内を差し込む機能（packages/core/src/core/workflow-mode.ts の WorkflowModeContext）。
//   案内は最初のターンで入り、その後は約 10 ターンごとに再注入（refresh）され、OFF にすると「off」の案内が 1 回入る。
// - 本物の LLM の代わりに fake-openai-server.js（OpenAI 互換の偽サーバー）を立て、CLI が送った
//   リクエスト本文（server.requests）を検査して、案内文がどのターンに入ったかを確認する。
// - legacy（従来のエージェントループ）と shared（統合エージェントループ）の両方の実装で同じ挙動になるかを
//   describe.each で検証する。
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { query, isSDKResultMessage, type SDKUserMessage } from '@qwen-code/sdk';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  fakeServerHostOptions,
  headlessLoopPaths,
  readDebugLogs,
  sharedLoopRoundCount,
} from '../test-helper.js';
import {
  SDKTestHelper,
  createResultWaiter,
  createSharedTestOptions,
} from './test-helper.js';

// 【補足】リクエスト本文の messages から、marker を含む最後の user メッセージ以降の user メッセージを
// 連結して返す。つまり「今回のターンでモデルに送られた user 側の内容」（system-reminder を含む）を取り出す。
// 前のターンの履歴に含まれる案内文を誤って数えないために、marker で今回のターンの開始位置を特定している。
type WireMessage = { role: string; content?: unknown };
function currentText(body: Record<string, unknown>, marker: string): string {
  const messages = body['messages'] as WireMessage[];
  const index = messages.findLastIndex(
    (message) =>
      message.role === 'user' &&
      JSON.stringify(message.content).includes(marker),
  );
  expect(index).toBeGreaterThanOrEqual(0);
  return messages
    .slice(index)
    .filter((message) => message.role === 'user')
    .map((message) => JSON.stringify(message.content))
    .join('\n');
}

// 【補足】loop: 'legacy' / 'shared' の 2 通りで同じテスト群を実行する（$loop がテスト名に埋め込まれる）。
describe.each([
  { loop: 'legacy', shared: false },
  { loop: 'shared', shared: true },
])('DW04: native SDK session Workflow mode ($loop)', ({ shared }) => {
  let helper: SDKTestHelper;
  let server: FakeOpenAIServer;
  let cwd: string;
  let home: string;
  // 【補足】各テストの前に、隔離した HOME（isolated-home）と settings.json を用意し、偽 OpenAI サーバーを起動する。
  // settings では workflowsEnabled を ON にし、自動メモリや自動更新・テレメトリなど結果に影響しうる機能を OFF にする。
  // 偽サーバーはどのリクエストにも 'DW04_DONE' と答えるだけ。
  beforeEach(async () => {
    helper = new SDKTestHelper();
    cwd = await helper.setup('dw04-sdk', { chatRecording: true });
    home = await helper.mkdir('isolated-home');
    await helper.createFile(
      'isolated-home/settings.json',
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        tools: { workflowsEnabled: true },
        experimental: { unifiedAgentLoop: shared, eventBusAgentLoop: false },
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        general: { enableAutoUpdate: false },
        telemetry: { enabled: false },
        model: { skipNextSpeakerCheck: true },
      }),
    );
    await helper.createFile('system.json', '{}');
    server = await startFakeOpenAIServer(
      () => ({ content: 'DW04_DONE' }),
      fakeServerHostOptions(),
    );
  });
  afterEach(async () => {
    await server?.close();
    await helper?.cleanup();
  });
  // 【補足】query() に渡す共通オプション。env で HOME などを隔離ディレクトリに向け、利用者の実環境の設定や
  // プロキシ設定がテストに影響しないようにしている（OPENAI_BASE_URL は偽サーバーを指す）。
  const options = () => ({
    ...createSharedTestOptions(),
    cwd,
    permissionMode: 'yolo' as const,
    authType: 'openai' as const,
    model: 'fake-model',
    env: {
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: home,
      QWEN_RUNTIME_DIR: join(home, 'runtime'),
      QWEN_CODE_SYSTEM_SETTINGS_PATH: join(cwd, 'system.json'),
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(cwd, 'system.json'),
      QWEN_CODE_DISABLE_WORKFLOWS: '0',
      // Arm-dependent: an unconditional '0' would force the shared arm onto
      // the legacy loop now that the env override beats the setting.
      // 日本語: arm（legacy/shared のどちらの系統か）に応じて変える。無条件に '0' にすると、
      // 環境変数の上書きが設定より優先されるようになった現在、shared 側まで legacy ループに強制されてしまう。
      QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: shared ? '1' : '0',
      // Both arms stay off the kernel, so the shared arm runs the shared
      // loop's procedural path even where the kernel is on by default.
      // 日本語: どちらの arm でもカーネル（event bus 版ループ）は使わない。これにより、カーネルが既定で
      // 有効な環境でも shared 側は shared ループの手続き的な経路を通る。
      QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP: '0',
      QWEN_DEBUG_LOG_FILE: '1',
      QWEN_CODE_DISABLE_CRON: '1',
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: server.baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      http_proxy: '',
      https_proxy: '',
    },
  });

  // 【補足】12 ターンの連続対話で以下を検証する:
  //   1. 1 ターン目（index 0）に「Workflow mode is enabled」の案内が入る
  //   2. 途中で effort を変更しても（index 2）モードは維持される（getWorkflowMode が effective: true）
  //   3. 2〜10 ターン目（index 1〜9）には案内が入らない（毎ターン入れるとトークンの無駄）
  //   4. 11 ターン目（index 10）に案内が再注入される（refresh）
  //   5. 12 ターン目の直前に setWorkflowMode(false) すると「off」の案内が入る
  //   6. ユーザー入力由来のキーワード案内（"The user's message includes the"）は一度も出ない
  // "unknown-origin turns" は SDK 経由で来た、発生元が特定されない通常のユーザーターンを指す【推測】。
  it('keeps mode across unknown-origin turns and effort changes, refreshes at 1/11, then exits', async () => {
    // 【補足】input() は非同期ジェネレーター（async function*）で、yield するたびに SDK へ 1 通のユーザー
    // メッセージを渡す。waiter.waitForResult(index) で前のターンの結果が返るまで次の yield を待つので、
    // 12 ターンが順番に処理される（Java の BlockingQueue で 1 件ずつ流すイメージ）。
    const waiter = createResultWaiter(12);
    async function* input(): AsyncIterable<SDKUserMessage> {
      // 【補足】session は下で const 宣言されるが、ジェネレーターの本体は query() が消費を始めてから動くので、
      // この時点では初期化済み。await Promise.resolve() で 1 tick 遅らせて確実にする意図【推測】。
      await Promise.resolve();
      const session_id = crypto.randomUUID();
      for (let index = 0; index < 12; index++) {
        if (index === 2) {
          await session.setEffort('low');
          expect(await session.getWorkflowMode()).toMatchObject({
            requested: true,
            available: true,
            effective: true,
          });
        }
        if (index === 11) {
          expect(await session.setWorkflowMode(false)).toMatchObject({
            requested: false,
            effective: false,
          });
        }
        yield {
          type: 'user',
          session_id,
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: `DW04_SDK_${index}_MARK ordinary task`,
          },
        };
        await waiter.waitForResult(index);
      }
    }
    const session = query({
      prompt: input(),
      options: { ...options(), workflowMode: true },
    });
    let results = 0;
    try {
      for await (const message of session) {
        if (isSDKResultMessage(message)) {
          expect(message.subtype).toBe('success');
          results++;
          waiter.notifyResult();
        }
      }
    } finally {
      await session.close();
    }
    expect(results).toBe(12);
    // 【補足】stream: true のリクエスト = モデル呼び出し本体。補助的な非ストリーミング呼び出しは除外する。
    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(requests).toHaveLength(12);
    const current = requests.map(({ body }, index) =>
      currentText(body, `DW04_SDK_${index}_MARK`),
    );
    expect(current[0]).toContain('Workflow mode is enabled for this session.');
    expect(
      current.slice(1, 10).every((text) => !text.includes('Workflow mode')),
    ).toBe(true);
    expect(current[10]).toContain('Workflow mode');
    expect(current[11]).toContain('Workflow mode is off for this session.');
    expect(
      current.every(
        (text) => !text.includes("The user's message includes the"),
      ),
    ).toBe(true);
    // The arm label must be real: the shared arm runs the shared loop, the
    // legacy arm never calls runModelRound.
    // 日本語: arm のラベルが実態と一致していることも確かめる: shared 側は shared ループを実行し、
    // legacy 側は runModelRound を一度も呼ばない（デバッグログの記録で判定する）。
    expect(sharedLoopRoundCount(join(home, 'runtime')) > 0).toBe(shared);
    expect([
      ...new Set(headlessLoopPaths(readDebugLogs(join(home, 'runtime')))),
    ]).toEqual([shared ? 'shared' : 'legacy']);
  }, 120_000);

  // 【補足】セッションの再開（resume）時の優先順位を検証する:
  //   0 回目: workflowMode: true で新規作成 → 有効の案内
  //   1 回目: 保存済みは ON だが、明示的に workflowMode: false で resume → 「off」の案内（明示指定が優先）
  //   2 回目: workflowMode 未指定で resume → 直前の false が保存されて引き継がれ、再び「off」の案内
  it('honors explicit initial false over saved on and preserves it on the next resume', async () => {
    const sessionId = crypto.randomUUID();
    for (const [index, setup] of [
      { sessionId, workflowMode: true },
      { resume: sessionId, workflowMode: false },
      { resume: sessionId },
    ].entries()) {
      const session = query({
        prompt: `DW04_RESUME_${index}_MARK ordinary input`,
        options: { ...options(), ...setup },
      });
      let completed = 0;
      try {
        for await (const message of session) {
          if (isSDKResultMessage(message)) {
            expect(message.subtype).toBe('success');
            completed++;
          }
        }
      } finally {
        await session.close();
      }
      expect(completed).toBe(1);
    }
    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(requests).toHaveLength(3);
    expect(currentText(requests[0].body, 'DW04_RESUME_0_MARK')).toContain(
      'Workflow mode is enabled for this session.',
    );
    for (const index of [1, 2])
      expect(
        currentText(requests[index].body, `DW04_RESUME_${index}_MARK`),
      ).toContain('Workflow mode is off for this session.');
  }, 100_000);

  // 【補足】Workflow 機能自体が無効（QWEN_CODE_DISABLE_WORKFLOWS=1）なのに workflowMode: true を要求した場合、
  // モデルへのリクエストを送る前（dispatch 前）に getWorkflowMode() がエラーになることを確認する。
  // "staged on" は「ON を要求として保留している状態」の意味【推測】。
  it('fails staged on before dispatch when Workflow is unavailable', async () => {
    const opts = options();
    const session = query({
      prompt: 'DW04_UNAVAILABLE_MARK ordinary input',
      options: {
        ...opts,
        workflowMode: true,
        env: { ...opts.env, QWEN_CODE_DISABLE_WORKFLOWS: '1' },
      },
    });
    try {
      await expect(session.getWorkflowMode()).rejects.toThrow(/unavailable/i);
      expect(server.requests).toHaveLength(0);
    } finally {
      await session.close();
    }
  }, 45_000);
});

// 【補足】Workflow モードの機能（capability）を持たない古い CLI と組み合わせたときの、SDK の初期化と
// プロセス後片付けを検証する。
describe('DW04: SDK initialization process cleanup', () => {
  let helper: SDKTestHelper;
  let cwd: string;
  beforeEach(async () => {
    helper = new SDKTestHelper();
    cwd = await helper.setup('dw04-sdk-init-cleanup');
  });
  afterEach(async () => {
    await helper?.cleanup();
  });

  // 【補足】it.each で workflowMode が undefined / true / false の 3 通りを試す。
  // 1. older-cli.mjs: 初期化の control_request に「capabilities が空」で応答する古い CLI の偽物。
  //    受け取った行はすべて requests.jsonl に記録する。
  // 2. sdk-host.mjs: SDK の query() を呼ぶ別プロセス。結果またはエラーを JSON で標準出力に出す。
  // 3. 期待結果: workflowMode 未指定なら通常どおり成功。指定ありなら「CLI が非対応」のエラーになり、
  //    user メッセージは送られない。いずれの場合も呼び出し側が close() しなくてもプロセスが終了すること。
  it.each([undefined, true, false])(
    'exits without caller cleanup when an older CLI omits the capability (workflowMode=%s)',
    async (workflowMode) => {
      const requestsPath = await helper.createFile('requests.jsonl', '');
      const cliPath = await helper.createFile(
        'older-cli.mjs',
        `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(requestsPath)}, line + '\\n');
  if (message.type === 'control_request') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id,
        response: { capabilities: {} } },
    }) + '\\n');
  } else if (message.type === 'user') {
    process.stdout.write(JSON.stringify({
      type: 'result', subtype: 'success', session_id: message.session_id,
      uuid: 'fixture-result', result: 'OK', is_error: false,
      duration_ms: 0, duration_api_ms: 0, num_turns: 1,
      usage: { input_tokens: 0, output_tokens: 0 }, permission_denials: [],
    }) + '\\n');
  }
});
`,
      );
      const sdkUrl = new URL(
        '../../packages/sdk-typescript/dist/index.mjs',
        import.meta.url,
      ).href;
      const hostPath = await helper.createFile(
        'sdk-host.mjs',
        `import { query } from ${JSON.stringify(sdkUrl)};
const session = query({
  prompt: 'ordinary prompt',
  options: ${JSON.stringify({ pathToQwenExecutable: cliPath, cwd, workflowMode })},
});
try {
  for await (const message of session) {
    if (message.type === 'result') console.log(JSON.stringify({ result: message.result }));
  }
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
}
`,
      );
      // A leaked CLI keeps this host alive after its iterator has settled. （CLI プロセスがリークすると、イテレーターが完了した後もこのホストプロセスが終了しない）
      // 【補足】そのため timeout: 10 秒で終わらなければ execFile が失敗し、テストも失敗する。
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [hostPath],
        {
          cwd,
          timeout: 10_000,
        },
      );
      expect(JSON.parse(stdout.trim())).toEqual(
        workflowMode === undefined
          ? { result: 'OK' }
          : { error: 'The CLI does not support session Workflow mode' },
      );
      const requests = (await helper.readFile('requests.jsonl'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { type: string });
      expect(requests.map(({ type }) => type)).toEqual(
        workflowMode === undefined
          ? ['control_request', 'user']
          : ['control_request'],
      );
    },
  );
});
