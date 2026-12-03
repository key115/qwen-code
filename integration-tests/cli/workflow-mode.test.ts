/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ヘッドレス実行の `--workflow-mode on|off` が、セッションに永続化され
// `--resume` で再開したときにも引き継がれることを検証する統合テスト（DW04）。モード有効時は
// packages/core/src/core/workflow-mode.ts が「Workflow mode is enabled for this session.」等の文をユーザーメッセージに付加する。
// describe.each で旧来のエージェントループ（legacy）と共有エージェントループ（shared）の 2 系統それぞれで実行し、
// デバッグログ（readDebugLogs / sharedLoopRoundCount / headlessLoopPaths は integration-tests/test-helper.ts）から
// 実際にどちらのループで動いたかも確認する。
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TestRig,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
  headlessLoopPaths,
  readDebugLogs,
  sharedLoopRoundCount,
} from '../test-helper.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

describe.each([
  { loop: 'legacy', shared: false },
  { loop: 'shared', shared: true },
])('DW04: persistent headless Workflow mode ($loop)', ({ shared }) => {
  let rig: TestRig;
  let server: FakeOpenAIServer;
  let restoreProxy: () => void;

  // 【補足】各テストの準備: 隔離した QWEN_HOME・システム設定、ワークフロー機能の有効化、ループ系統の切り替え、
  // デバッグログのファイル出力（QWEN_DEBUG_LOG_FILE）、常に固定文言を返す偽 OpenAI サーバーを用意する。
  beforeEach(async () => {
    restoreProxy = applyContainerSandboxNoProxy();
    rig = new TestRig();
    await rig.setup('dw04-headless');
    rig.mkdir('home');
    rig.createFile(
      'home/settings.json',
      JSON.stringify({
        tools: { workflowsEnabled: true },
        experimental: { unifiedAgentLoop: shared, eventBusAgentLoop: false },
        security: { auth: { selectedType: 'openai' } },
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        model: { skipNextSpeakerCheck: true },
        general: { enableAutoUpdate: false },
        telemetry: { enabled: false },
      }),
    );
    rig.createFile('system.json', '{}');
    vi.stubEnv('QWEN_HOME', join(rig.testDir!, 'home'));
    vi.stubEnv('QWEN_RUNTIME_DIR', join(rig.testDir!, 'runtime'));
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      join(rig.testDir!, 'system.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      join(rig.testDir!, 'system.json'),
    );
    vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', '0');
    // Arm-dependent: an unconditional '0' would force the shared arm onto the
    // legacy loop now that the env override beats the setting.
    // 日本語
    // 系統（arm）ごとに値を変える: 環境変数による上書きが設定より優先されるようになったため、
    // 無条件に '0' にすると shared 系統まで旧来のループに強制されてしまう。
    vi.stubEnv('QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP', shared ? '1' : '0');
    // Both arms stay off the kernel, so the shared arm runs the shared loop's
    // procedural path even where the kernel is on by default.
    // 日本語
    // どちらの系統もカーネル（イベントバス型ループ）は使わない。これにより、カーネルが既定で有効な環境でも
    // shared 系統は共有ループの手続き的（procedural）経路を通る。
    vi.stubEnv('QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP', '0');
    vi.stubEnv('QWEN_DEBUG_LOG_FILE', '1');
    server = await startFakeOpenAIServer(
      () => ({ content: 'DW04_HEADLESS_DONE' }),
      fakeServerHostOptions(),
    );
    vi.stubEnv('OPENAI_API_KEY', 'fake-key');
    vi.stubEnv('OPENAI_BASE_URL', server.baseUrl);
    vi.stubEnv('OPENAI_MODEL', 'fake-model');
    vi.stubEnv('QWEN_MODEL', 'fake-model');
  });

  afterEach(async () => {
    await server?.close();
    await rig?.cleanup();
    vi.unstubAllEnvs();
    restoreProxy();
  });

  // 【補足】直近の実行で送られたストリーミング要求（1 回のはず）から、最後の user メッセージの content を JSON 文字列で返す。
  const current = () => {
    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(requests).toHaveLength(1);
    const messages = requests[0].body['messages'] as Array<{
      role: string;
      content: unknown;
    }>;
    return JSON.stringify(
      messages.filter((message) => message.role === 'user').at(-1)?.content,
    );
  };
  // 【補足】全実行で共通の CLI 引数。--chat-recording で会話を記録し、--resume による再開を可能にする。
  const args = [
    '--auth-type',
    'openai',
    '--model',
    'fake-model',
    '--chat-recording',
  ];

  it('persists on, resumes it, overrides with off, and resumes saved off', async () => {
    // 【補足】モードの永続化と上書きを 4 段階で検証する:
    // 1. --workflow-mode on で開始 → 有効の文が付く（キーワード案内は付かない）。
    // 2. --resume で再開 → 保存された on が引き継がれる。
    // 3. --resume と --workflow-mode off → off で上書きされる。
    // 4. もう一度 --resume → 保存された off が引き継がれる。
    // server.requests.splice(0) は記録済みリクエストを空にして次の実行の検証に備える処理。
    const id = randomUUID();
    await rig.run(
      'DW04_START ordinary input',
      ...args,
      '--session-id',
      id,
      '--workflow-mode',
      'on',
    );
    expect(current()).toContain('Workflow mode is enabled for this session.');
    expect(current()).not.toContain("The user's message includes the");
    server.requests.splice(0);
    await rig.run('DW04_RESUME ordinary input', ...args, '--resume', id);
    expect(current()).toContain('Workflow mode is enabled for this session.');
    server.requests.splice(0);
    await rig.run(
      'DW04_OFF ordinary input',
      ...args,
      '--resume',
      id,
      '--workflow-mode',
      'off',
    );
    expect(current()).toContain('Workflow mode is off for this session.');
    server.requests.splice(0);
    await rig.run('DW04_OFF_RESUME ordinary input', ...args, '--resume', id);
    expect(current()).toContain('Workflow mode is off for this session.');
    // The arm label must be real: the shared arm runs the shared loop, the
    // legacy arm never calls runModelRound.
    // 日本語
    // 系統のラベルが本物であることを確かめる: shared 系統は共有ループで動き、legacy 系統は runModelRound を一切呼ばない。
    expect(sharedLoopRoundCount(join(rig.testDir!, 'runtime')) > 0).toBe(
      shared,
    );
    expect([
      ...new Set(
        headlessLoopPaths(readDebugLogs(join(rig.testDir!, 'runtime'))),
      ),
    ]).toEqual([shared ? 'shared' : 'legacy']);
  }, 150_000);

  it('leaves absent mode off without inventing keyword provenance', async () => {
    // 【補足】モード指定が無い場合、プロンプトにキーワード（workflow ultracode）が含まれていても
    // モードの文もキーワード案内も付かない（ヘッドレス入力に人間由来の出自を捏造しない）ことを検証する。
    await rig.run('DW04_DEFAULT workflow ultracode: inspect', ...args);
    expect(current()).not.toContain('Workflow mode is');
    expect(current()).not.toContain("The user's message includes the");
  }, 45_000);

  it('applies explicit mode to stdin without human provenance', async () => {
    // 【補足】stdin から入力した場合でも、明示的な --workflow-mode on は適用されることを検証する。
    await rig.run(
      { stdin: 'DW04_STDIN inspect\n' },
      ...args,
      '--workflow-mode',
      'on',
    );
    expect(current()).toContain('Workflow mode is enabled for this session.');
  }, 45_000);

  it('rejects unavailable on before any provider request', async () => {
    // 【補足】ワークフロー機能が無効（QWEN_CODE_DISABLE_WORKFLOWS=1）な状態で --workflow-mode on を指定すると、
    // プロバイダー（モデル API）への要求を一切送る前に「unavailable」エラーで失敗することを検証する。
    vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', '1');
    await expect(
      rig.run('DW04_UNAVAILABLE inspect', ...args, '--workflow-mode', 'on'),
    ).rejects.toThrow(/unavailable/i);
    expect(server.requests).toHaveLength(0);
  }, 45_000);
});
