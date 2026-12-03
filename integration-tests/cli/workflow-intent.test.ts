/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ヘッドレス実行（-p やパイプした stdin）で入力されたプロンプトは、人間が直接入力したもの
// （human provenance）と推定されず「unknown」のまま扱われることを検証する統合テスト（DW03）。
// 対話入力に「workflow」「ultracode」などのキーワードが含まれると、packages/core/src/core/workflow-intent.ts の
// buildWorkflowSteeringNotice() が「The user's message includes the "…" keyword.」で始まる案内をモデルに注入するが、
// ヘッドレス入力ではこの案内を出してはいけない（スクリプトや他システムの出力を人の意図と誤認しないため【推測】）。
// 偽 OpenAI サーバーが受け取ったリクエストを調べて判定する。
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TestRig,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
} from '../test-helper.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

describe('DW03: headless prompts remain unknown', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer;
  let restoreProxy: () => void;

  // 【補足】各テストの準備: 一時的な QWEN_HOME に workflowsEnabled: true などのユーザー設定を書き、
  // システム設定・システム既定値のパスを空の JSON に向けてホスト環境の影響を排除する。
  // QWEN_CODE_DISABLE_WORKFLOWS=0 でワークフロー機能を有効にし、偽サーバーは常に固定文言を返す。
  beforeEach(async () => {
    restoreProxy = applyContainerSandboxNoProxy();
    rig = new TestRig();
    await rig.setup('dw03-headless');
    rig.mkdir('home');
    rig.createFile(
      'home/settings.json',
      JSON.stringify({
        tools: { workflowsEnabled: true },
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
    server = await startFakeOpenAIServer(
      () => ({ content: 'DW03_HEADLESS_DONE' }),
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

  // 【補足】共通の検証: ストリーミング要求はちょうど 1 回で、その messages にプロンプト本文は含まれるが
  // キーワード案内文は含まれないこと。また workflow ツールは関数宣言（tools）には直接含まれず、
  // messages 内の一覧（`- "workflow":` の行。遅延ツールの一覧と思われる【推測】）にだけ現れることを確認する。
  const assertNoNotice = () => {
    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(requests).toHaveLength(1);
    const body = JSON.stringify(requests[0].body['messages']);
    expect(body).toContain('workflow ultracode');
    expect(body).not.toContain("The user's message includes the");
    expect(body).toContain('- \\"workflow\\":');
    expect(requests[0].body['tools']).not.toContainEqual(
      expect.objectContaining({
        function: expect.objectContaining({ name: 'workflow' }),
      }),
    );
  };

  // 【補足】-p（--prompt）で渡す場合、出力形式（text / json / stream-json）のいずれでも人間の入力とは推定しないことを検証する。
  // `%s` は it.each の各値（format）で置換される。第 3 引数 45_000 はタイムアウト（ミリ秒、`_` は数値の区切り）。
  it.each(['text', 'json', 'stream-json'])(
    'does not infer human from -p or output format %s',
    async (format) => {
      const output = await rig.run(
        'workflow ultracode: inspect',
        '--output-format',
        format,
        '--auth-type',
        'openai',
        '--model',
        'fake-model',
      );
      expect(output).toContain('DW03_HEADLESS_DONE');
      assertNoNotice();
    },
    45_000,
  );

  // 【補足】パイプした stdin でプロンプトを渡した場合も、人間の入力とは推定しないことを検証する。
  it('does not infer human from plain stdin', async () => {
    const output = await rig.run(
      { stdin: 'workflow ultracode: inspect\n' },
      '--auth-type',
      'openai',
      '--model',
      'fake-model',
    );
    expect(output).toContain('DW03_HEADLESS_DONE');
    assertNoNotice();
  }, 45_000);
});
