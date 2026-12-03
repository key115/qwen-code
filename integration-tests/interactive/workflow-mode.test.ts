/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TestRig,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
} from '../test-helper.js';
import { pickE2eRenderer } from '../renderer-matrix.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { InteractiveSession } from './interactive-session.js';

// 【補足】このファイルの役割: 受け入れ項目 DW04「セッション単位のワークフローモード」の TUI テスト。
// `/workflows mode on` でモードを有効にすると、以後のターンではキーワードが無くても
// モデル向けに「Workflow mode is enabled for this session.」という案内が付く
// （文面の生成は packages/core/src/core/workflow-mode.ts）。確認すること:
//   1. モードの切り替えは CLI 内のローカル操作で、モデルへの要求を発生させない
//   2. 有効中の新しいターンでは、最後の user メッセージに案内が付き、画面には表示されない
//   3. /clear で会話をリセットするとモードも off に戻る（/workflows mode status で確認）
// 環境構築・後始末は workflow-intent.test.ts とほぼ同じ構成。

const renderer = pickE2eRenderer();

describe(`DW04: ${renderer === 'opentui' ? 'OpenTUI' : 'Ink'} session Workflow mode`, () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  let session: InteractiveSession | undefined;
  let restoreProxy: (() => void) | undefined;

  // 【補足】失敗時の調査用に、モデルへの要求一覧と最終画面を保存してから後始末する。
  afterEach(async () => {
    if (rig?.testDir && server) {
      rig.createFile(
        'provider-requests.json',
        JSON.stringify(server.requests, null, 2),
      );
      if (session) rig.createFile('screen.txt', await session.screen());
    }
    await session?.close();
    session = undefined;
    await server?.close();
    server = undefined;
    await rig?.cleanup();
    restoreProxy?.();
  });

  // 【補足】テスト環境を作り CLI を起動する。フェイクモデルはストリーミング要求ごとに
  // DW04_TUI_DONE_<連番> を返す。vimMode 引数はこのファイルでは使われていない（共通形の名残）【推測】。
  async function start(vimMode = false) {
    restoreProxy = applyContainerSandboxNoProxy();
    rig = new TestRig();
    await rig.setup(`dw04-${renderer}-${crypto.randomUUID().slice(0, 8)}`, {
      settings: { general: { chatRecording: true } },
    });
    rig.mkdir('home');
    rig.createFile('system.json', '{}');
    rig.createFile(
      'home/settings.json',
      JSON.stringify({
        tools: { workflowsEnabled: true },
        security: { auth: { selectedType: 'openai' } },
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        general: { enableAutoUpdate: false },
        ui: { enableFollowupSuggestions: false },
        telemetry: { enabled: false },
        model: { skipNextSpeakerCheck: true },
      }),
    );
    let replies = 0;
    server = await startFakeOpenAIServer(
      ({ body }) => ({
        content: body['stream'] === true ? `DW04_TUI_DONE_${++replies}` : '{}',
      }),
      fakeServerHostOptions(),
    );
    session = await InteractiveSession.start({
      cwd: rig.testDir!,
      rows: 55,
      cols: 160,
      env: {
        QWEN_HOME: join(rig.testDir!, 'home'),
        QWEN_RUNTIME_DIR: join(rig.testDir!, 'runtime'),
        QWEN_CODE_SYSTEM_SETTINGS_PATH: join(rig.testDir!, 'system.json'),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(rig.testDir!, 'system.json'),
        QWEN_CODE_DISABLE_WORKFLOWS: '0',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_LANG: 'en',
      },
      args: [
        '--auth-type',
        'openai',
        '--openai-api-key',
        'fake-key',
        '--openai-base-url',
        server.baseUrl,
        '--model',
        'fake-model',
        '--approval-mode',
        'yolo',
      ],
    });
    await session.idle(500);
    if (vimMode) {
      await session.send('/vim');
      await session.waitForScreen(
        (screen) => screen.includes('-- NORMAL --'),
        'Vim NORMAL mode',
        15_000,
      );
      await session.idle(500);
    }
  }

  // 【補足】モード on → 1 ターン送信して案内付与を確認 → /clear → status で off を確認。
  // 最後にストリーミング要求が 1 件のまま（/clear や status がモデルを呼ばない）ことを確認する。
  it('changes the persistent mode locally, guides a fresh turn, and clears to off', async () => {
    await start();
    await session!.send('/workflows mode on');
    await session!.waitForScreen(
      (screen) => screen.includes('Workflow mode: on'),
      'mode on',
      15_000,
    );
    await session!.idle(500);
    expect(
      server!.requests.filter(({ body }) => body['stream'] === true),
    ).toHaveLength(0);
    await session!.send('DW04_TUI_FIRST inspect the repository');
    await session!.waitForScreen(
      (screen) => screen.includes('DW04_TUI_DONE_1'),
      'first response',
      45_000,
    );
    await session!.idle(500);
    const requests = server!.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(requests).toHaveLength(1);
    const messages = requests[0].body['messages'] as Array<{
      role: string;
      content: unknown;
    }>;
    expect(
      JSON.stringify(
        messages.filter((message) => message.role === 'user').at(-1)?.content,
      ),
    ).toContain('Workflow mode is enabled for this session.');
    expect(await session!.screen()).not.toContain(
      'Workflow mode is enabled for this session.',
    );
    await session!.send('/clear');
    await session!.idle(1_000);
    await session!.send('/workflows mode status');
    await session!.waitForScreen(
      (screen) => screen.includes('Workflow mode: off'),
      'cleared mode off',
      15_000,
    );
    await session!.idle(500);
    expect(
      server!.requests.filter(({ body }) => body['stream'] === true),
    ).toHaveLength(1);
  }, 120_000);
});
