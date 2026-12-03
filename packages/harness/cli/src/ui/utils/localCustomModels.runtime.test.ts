/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: localCustomModels.ts の「実行中のセッションでの動作」を確かめる結合寄りのテスト。
// /model 画面からユーザー独自のプロバイダー（BYOK = Bring Your Own Key: 自前の API キーとエンドポイントで使う
// OpenAI 互換モデル）を追加・編集・削除したとき、CLI を再起動しなくても、同じセッションの次のリクエストから
// その変更が反映されることを確認する。
// 本物の Config、CustomProviderManager、ModelProviderManager、Chat Completions 形式の通信処理を使い、
// モックにするのは「設定ファイルの読み書き（メモリ上の変数で代替）」と「HTTP 送信（HttpTransport.invoke）」だけ。
// 同じ機能の単体テストは localCustomModels.test.ts にある。
import { afterEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import {
  Config,
  CustomProviderManager,
  createCustomModelProviders,
  ModelTransportManager,
  ChatCompletionsTransport,
  runLogger,
} from '@qwen-code/core';
import {
  resolveEnvVarsInObject,
  SettingsService,
  type MergedSettings,
  type Settings,
} from '@qwen-code/resource';
import { createEmptyLoadedSettings } from '../../../../core/src/test-utils/config.js';
import { HttpTransport } from '../../../../core/src/client/transport/httpTransport.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { modelCommand } from '../commands/modelCommand.js';
import {
  createLocalProviderFromTui,
  deleteLocalProviderFromTui,
  getLocalModelEdit,
  refreshLocalProvidersFromTui,
  updateLocalModelFromTui,
} from './localCustomModels.js';

// 【補足】テストで使う OpenAI 互換プロバイダー設定の例。プロバイダー ID "gateway" と組み合わせると、
// モデルのキーは "gateway/main"（プロバイダー ID/モデル名）になる。contextWindow はコンテキストウィンドウのトークン数。
const gateway = {
  baseUrl: 'https://original.example/v1',
  apiKey: 'original-secret',
  model: 'main',
  models: [{ model: 'main', contextWindow: 128000 }],
};
// 【補足】作った Config を記録し、afterEach でまとめて dispose（後始末）する。splice(0) は配列を空にしつつ中身を取り出す書き方。
// vi.unstubAllEnvs は vi.stubEnv で差し替えた環境変数を戻す。
const configs: Config[] = [];

afterEach(async () => {
  await Promise.all(configs.splice(0).map((config) => config.dispose()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Keep persistence in memory; exercise the real Config, CRUD, providers and SSE path. */
// 永続化の部分はメモリ内に保ち、Config、作成・取得・更新・削除、プロバイダー、SSE の経路には実際のものを使う。
// 【補足】テスト環境を組み立てるヘルパー。引数はユーザー設定・プロジェクト設定・ローカル設定の初期値。
// 1. ログ出力（runLogger）を黙らせる。
// 2. ユーザー設定ファイルを変数 disk で代替する。read で JSON を返し、mutate で変更関数が true を返したら置き換える。
//    structuredClone は深いコピーを作る標準関数で、呼び出し側のオブジェクトを書き換えないようにする。
// 3. SettingsService の読み書き元をこの偽の source に差し替える。
// 4. 読み込み済み設定（LoadedSettings）を作り、reload で disk の内容（環境変数を展開済み）を反映する。
//    merged（マージ済み設定）では providers を「ユーザー < プロジェクト < ローカル」の順に上書きする。
// 5. 本物の Config を作り、プロバイダーの生成関数として createCustomModelProviders を渡す。
// 6. HttpTransport.prototype.invoke を spyOn し、実際に通信する代わりに SSE（Server-Sent Events: "data: ..." 形式の
//    ストリーミング応答）で "hello" を返す。送られたリクエスト（URL、ヘッダー、本文）は wire.mock.calls で検査できる。
async function setup(
  initial: Settings = {},
  projectSettings: Settings = {},
  localSettings: Settings = {},
) {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(runLogger, level).mockImplementation(() => {});
  }
  let disk = structuredClone(initial);
  const project = structuredClone(projectSettings);
  const local = structuredClone(localSettings);
  const source = {
    read: () => JSON.stringify(disk),
    invalidate: vi.fn(),
    mutate: (mutation: (value: Record<string, unknown>) => boolean) => {
      const next = structuredClone(disk);
      if (mutation(next)) disk = next;
    },
  };
  const settingsService = new SettingsService();
  vi.spyOn(settingsService, 'peekUserSettingsSource').mockReturnValue(
    source as never,
  );
  vi.spyOn(settingsService, 'getProjectSettingsSources').mockReturnValue({
    project: { read: () => JSON.stringify(project) },
    local: { read: () => JSON.stringify(local) },
  } as never);
  const loaded = createEmptyLoadedSettings();
  loaded.user.readOnly = false;
  loaded.isTrusted = true;
  loaded.project.settings = project;
  loaded.local.settings = local;
  const reload = () => {
    loaded.user.settings = resolveEnvVarsInObject(structuredClone(disk));
  };
  reload();
  vi.spyOn(loaded, 'reload').mockImplementation(reload);
  vi.spyOn(loaded, 'merged', 'get').mockImplementation(
    () =>
      ({
        ...loaded.user.settings,
        providers: {
          ...loaded.user.settings.providers,
          ...project.providers,
          ...local.providers,
        },
      }) as MergedSettings,
  );
  const transports = new ModelTransportManager([
    new ChatCompletionsTransport(),
  ]);
  const config = new Config({
    loadedSettings: loaded,
    settingsService,
    customProviderManager: new CustomProviderManager(settingsService),
    modelTransportManager: transports,
    modelProviderFactory: () =>
      createCustomModelProviders(
        loaded.user.settings.providers,
        transports,
        settingsService,
        'user',
      ),
    customProviderSettings: loaded.merged.providers,
    customProviderAccessMode: 'local',
    sessionId: 'local-custom-runtime',
    model: '',
    targetDir: process.cwd(),
    cwd: process.cwd(),
    debugMode: false,
  });
  configs.push(config);
  const wire = vi
    .spyOn(HttpTransport.prototype, 'invoke')
    .mockImplementation(async (request, response) => {
      const body = JSON.parse(request.body as string);
      const chunk = (choices: unknown[]) =>
        `data: ${JSON.stringify({
          id: 'test-response',
          model: body.model,
          choices,
        })}\n\n`;
      response.raw = new Response(
        chunk([
          {
            index: 0,
            delta: { role: 'assistant', content: 'hello' },
            finish_reason: null,
          },
        ]) +
          chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]) +
          'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
  await config.getModelProviderManager().start();
  await config.initializeCustomProviders();
  return { config, wire, disk: () => disk, project, local };
}

// 【補足】メインモデルを選んで推論を 1 回実行し、ストリーミングのイベントを最後まで読み切るヘルパー。
// `for await` は非同期イテレーターを 1 件ずつ待ちながら回す構文。応答本文が "hello" で、
// 完了イベント（message_complete）が届くことを確認し、選ばれたモデル情報（resolution）を返す。
async function infer(config: Config) {
  const manager = config.getModelProviderManager();
  const resolution = await manager.select({ purpose: 'main' });
  const response = await manager.inference({
    resolution,
    prompt: { messages: [{ role: 'user', content: 'hello' }] },
  });
  const events = [];
  for await (const event of response.events) events.push(event);
  expect(await response.completed).toMatchObject({
    blocks: [{ type: 'text', text: 'hello' }],
  });
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'message_complete' }),
  );
  return resolution;
}

describe('local Custom Provider save in the running session', () => {
  // 【補足】プロバイダーが 1 つもない状態から追加した場合。
  // 保存時には通信しない（wire 未呼び出し）、設定ファイルに書き込まれる、ModelProviderManager は作り直されず同じインスタンスのまま、
  // そしてすぐに "gateway/main" を選んで推論でき、設定どおりの URL と Authorization ヘッダー（Bearer + API キー）で送信されることを確認する。
  it('adds the first BYOK and immediately selects and infers through the same manager', async () => {
    const { config, wire, disk } = await setup();
    const manager = config.getModelProviderManager();
    expect(config.hasModelProviderManager()).toBe(false);
    await expect(
      createLocalProviderFromTui(config, { providerId: 'gateway', ...gateway }),
    ).resolves.toEqual({
      modelKey: 'gateway/main',
      applied: true,
    });
    expect(wire).not.toHaveBeenCalled();
    expect(disk().providers?.['gateway']).toBeDefined();
    expect(config.getModelProviderManager()).toBe(manager);
    expect(config.hasModelProviderManager()).toBe(true);
    await config.setModel('gateway/main');
    expect((await infer(config)).model.key).toBe('gateway/main');
    expect(wire.mock.calls[0]?.[0].url).toBe(
      'https://original.example/v1/chat/completions',
    );
    expect(wire.mock.calls[0]?.[0].headers['Authorization']).toBe(
      'Bearer original-secret',
    );
  });

  // 【補足】モデルを編集した場合。エンドポイント・API キー・コンテキストウィンドウの変更が次のリクエストに反映される一方、
  // セッション内で設定したサンプリング設定（temperature 0.3）は失われずに引き継がれることを確認する。
  // `!` は非 null アサーション（null でないと TypeScript に伝える記号）。
  it('uses the edited endpoint, key and capacity on the next request while retaining session preferences', async () => {
    const { config, wire } = await setup({ providers: { gateway } });
    const manager = config.getModelProviderManager();
    await config.setModel('gateway/main');
    const before = await manager.getMainModel();
    manager.setModelConfig(before, { sampling: { temperature: 0.3 } });
    await infer(config);
    const original = getLocalModelEdit(config, 'gateway/main')!;
    await expect(
      updateLocalModelFromTui(config, original, {
        baseUrl: 'https://updated.example/v1',
        apiKey: 'updated-secret',
        model: { ...original.model, contextWindow: 256000 },
      }),
    ).resolves.toEqual({ modelKey: 'gateway/main', applied: true });
    expect(wire).toHaveBeenCalledOnce();
    expect(config.getModelProviderManager()).toBe(manager);
    const selected = await infer(config);
    expect(selected.model.limits.maxContextTokens).toBe(256000);
    expect(selected.config.sampling?.temperature).toBe(0.3);
    const sent = wire.mock.calls[1]![0];
    expect(sent.url).toBe('https://updated.example/v1/chat/completions');
    expect(sent.headers['Authorization']).toBe('Bearer updated-secret');
    expect(JSON.parse(sent.body as string)).toMatchObject({
      model: 'main',
      temperature: 0.3,
    });
  });

  // 【補足】使用中のモデルを削除した場合。推論の候補からは消えるが、メインモデルの設定を勝手に別のモデルへ切り替えない
  // （ユーザーの知らないうちに別モデルで課金・応答されるのを防ぐ）。そのため次の選択は失敗する。
  it('removes a deleted BYOK from inference without silently switching the main model', async () => {
    const { config } = await setup({ providers: { gateway } });
    await config.setModel('gateway/main');
    await deleteLocalProviderFromTui(config, 'gateway/main');
    expect(config.hasModelProviderManager()).toBe(false);
    expect(
      await config.getModelProviderManager().getModel('gateway/main'),
    ).toBeUndefined();
    expect(config.getModel()).toBe('gateway/main');
    await expect(
      config.getModelProviderManager().select({ purpose: 'main' }),
    ).rejects.toThrow();
  });

  // 【補足】/model ダイアログを実際に描画（renderWithProviders）し、キー入力で操作する画面テスト。
  // 手順: 1) Custom (2) の一覧が出るまで待つ。2) 下矢印（\u001b[B）2 回で削除対象のモデルを選ぶ。
  // 3) 'd' で削除確認を開き、下矢印 + Enter（\r）で削除する。
  // 期待: 一覧が Custom (1) になり、残ったモデル（Context: 128K）が表示され、ダイアログは閉じない
  // （removeComponent が呼ばれない）。メインモデルも変わらない。最後に ESC（\u001b）で閉じたときだけ removeComponent が呼ばれる。
  // 削除したモデルが推論の強さ（effort）やコンテキスト設定を持っていても画面が壊れないことの回帰テスト。
  // act() は React の状態更新を確定させてから次に進むためのラッパー。
  it('keeps /model open after deleting a vision model with effort and context settings', async () => {
    const key = 'remove/reasoning';
    const { config, disk } = await setup({
      providers: {
        keep: gateway,
        remove: {
          ...gateway,
          protocol: 'openai',
          model: 'reasoning',
          models: [
            {
              model: 'reasoning',
              displayName: 'Vision model',
              contextWindow: 256000,
              capabilities: {
                vision: true,
                thinking: {
                  modes: ['enabled'],
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'high'],
                },
              },
            },
          ],
        },
      },
    });
    const manager = config.getModelProviderManager();
    manager.setModelConfig((await manager.getModel(key))!, {
      reasoning: { effort: 'high' },
      context: { contextWindow: 256000 },
    });
    await config.setModel('keep/main');
    const setModel = vi.spyOn(config, 'setModel');
    const context = createMockCommandContext();
    context.services.agentContext = { config } as never;
    context.ui.removeComponent = vi.fn();
    const result = await modelCommand.action!(context, '');
    if (result?.type !== 'custom_dialog' || !React.isValidElement(result.component))
      throw new Error('Model selector did not open');
    const rendered = await renderWithProviders(result.component, {
      width: 120,
      config,
    });
    const press = async (key: string) => {
      await act(async () => {
        rendered.stdin.write(key);
      });
      await rendered.waitUntilReady();
    };
    try {
      await waitFor(() => expect(rendered.lastFrame()).toContain('Custom (2)'));
      await rendered.waitUntilReady();
      await press('\u001b[B');
      await press('\u001b[B');
      await press('d');
      await waitFor(() => expect(rendered.lastFrame()).toContain('Delete'));
      expect(rendered.lastFrame()).toContain('Vision model');
      await press('\u001b[B');
      await press('\r');
      await waitFor(() => expect(rendered.lastFrame()).toContain('Custom (1)'));
      expect(rendered.lastFrame()).toContain('Context: 128K');
      expect(rendered.lastFrame()).not.toContain('Vision model');
      expect(disk().providers?.['remove']).toBeUndefined();
      expect(await manager.getModel(key)).toBeUndefined();
      expect(config.getModel()).toBe('keep/main');
      expect(setModel).not.toHaveBeenCalled();
      expect(context.ui.removeComponent).not.toHaveBeenCalled();
      await press('\u001b');
      expect(context.ui.removeComponent).toHaveBeenCalledOnce();
    } finally {
      rendered.unmount();
    }
  });

  // 【補足】プロバイダーがプロジェクト設定とローカル設定にだけある（ユーザー設定にはない）場合でも認識され、
  // 再読み込み後も「ローカル設定 > プロジェクト設定」の優先順位が保たれて、ローカル側の URL に送信されることを確認する。
  it('recognizes project-only BYOK and keeps project/local precedence after refresh', async () => {
    const { config, wire } = await setup(
      {},
      {
        providers: {
          gateway: { ...gateway, baseUrl: 'https://project.example/v1' },
        },
      },
      {
        providers: {
          gateway: { ...gateway, baseUrl: 'https://local.example/v1' },
        },
      },
    );
    expect(config.hasModelProviderManager()).toBe(true);
    await refreshLocalProvidersFromTui(config);
    await config.setModel('gateway/main');
    await infer(config);
    expect(wire.mock.calls[0]![0].url).toBe(
      'https://local.example/v1/chat/completions',
    );
  });
});
