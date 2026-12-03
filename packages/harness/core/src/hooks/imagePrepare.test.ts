/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '@qwen-code/resource';
import { createCustomModelProviders } from '../provider/impl/customModelProviderFactory.js';
import { ModelTransportManager } from '../provider/transport/modelTransportManager.js';
import { ChatCompletionsTransport } from '../provider/transport/impl/chatCompletionsTransport.js';
import { Config } from '../config/config.js';
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import type { BuiltinPluginContributions } from '../builtin-plugins/registry.js';
import type { BuiltinRuntimeHookDefinition } from '../builtin-plugins/types.js';
import type { ModelImageBlock } from '../provider/modelStreamRequest.js';
import { HookSystem } from './hookSystem.js';
import { HookPlanner } from './hookPlanner.js';
import { prepareImageBlocks, validatePreparedImages } from './imagePrepare.js';

// 【補足】このファイルの役割: ImagePrepare フック（画像をモデルへ送る前・履歴に保存する前に、
// プラグインが base64 画像を外部へアップロードして URL に差し替える仕組み）を検証する。
// 対象は hooks/imagePrepare.ts の prepareImageBlocks() / validatePreparedImages() と、
// その内部で呼ばれる hookEventHandler.ts の fireImagePrepareEvent()。
// 主な観点:
//   - フックへ渡す imageModel（どのプロバイダー＝source の、どのモデル＝key 向けの画像か）の解決が正しいか
//   - フック入力に API キーなどの資格情報（credentials）を漏らさないか
//   - タイムアウト・失敗・キャンセル時に 'keep'（元画像のまま続行）/'throw'（例外）が正しく分かれるか
//   - フックの戻り値（差し替え後の画像）が不正なら拒否されるか
//
// 【補足】テスト用の画像ブロック。image は base64 埋め込み（'aGVsbG8=' は "hello"）、
// uploaded はアップロード後を想定した URL 参照。フックが image → uploaded に置き換える想定で使う。
const image: ModelImageBlock = {
  type: 'image',
  source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' },
};
const uploaded: ModelImageBlock = {
  type: 'image',
  source: { type: 'url', url: 'https://images.example/a.png' },
};
// 【補足】各テストで生成した HookSystem を記録し、afterEach でまとめて dispose する
// （タイマーやリスナーがテスト間に残らないようにするため）。splice(0) は配列を空にしつつ中身を取り出す。
const systems: HookSystem[] = [];
afterEach(() => {
  for (const system of systems.splice(0)) system.dispose();
  vi.restoreAllMocks();
});

// 【補足】テスト用の Config と HookSystem を組み立てるヘルパー。
//   - actions: ImagePrepare イベントで呼ばれる組み込み（builtin）ランタイムフックの処理本体。
//     builtinPlugins をスタブ化し、getHooks() が actions を internal なフック定義として返すようにする。
//   - hookOptions: timeout など各フック定義に共通で足すオプション。
// さらに config.getModel() を 'main' に固定し、getModelProviderManager() を
// 「渡された key をそのまま返し、apiKey: 'secret' を含むモデル」を返すモックに差し替える。
// apiKey を含めておくことで、それがフック入力に漏れないことを後続テストで確認できる。
// `as unknown as X` / `as never` は型チェックを意図的に回避するキャスト（テスト用の部分的スタブのため）。
async function setup(
  actions: Array<BuiltinRuntimeHookDefinition['action']> = [],
  hookOptions: Pick<BuiltinRuntimeHookDefinition, 'timeout'> = {},
) {
  const config = new Config({
    loadedSettings: createEmptyLoadedSettings(),
    targetDir: process.cwd(),
    cwd: process.cwd(),
    sessionId: 'image-test',
    debugMode: false,
    model: 'main',
    builtinPlugins: {
      isReady: () => true,
      getHooks: () =>
        actions.map((action, index) => ({
          event: 'ImagePrepare',
          type: 'runtime',
          internal: true,
          name: `image-${index}`,
          action,
          ...hookOptions,
        })),
    } as unknown as BuiltinPluginContributions,
  });
  vi.spyOn(config, 'getModel').mockReturnValue('main');
  const hooks = new HookSystem(config);
  systems.push(hooks);
  await hooks.initialize();
  vi.spyOn(config, 'getHookSystem').mockReturnValue(hooks);
  vi.spyOn(config, 'getModelProviderManager').mockReturnValue({
    getModel: async (key: string) => ({
      source: 'qwen-provider',
      key,
      apiKey: 'secret',
    }),
  } as never);
  return { config, hooks };
}

describe('ImagePrepare runtime hook', () => {
  // 【補足】modelKey を明示しない場合は、Config 生成時の model（'main'）ではなく、
  // 呼び出し時点の現在のセッションモデル config.getModel() を使ってモデルを解決することを確認する。
  // 途中でモデルを 'changed-model' に切り替えても、次の呼び出しで新しい値が使われる（古い値を覚えていない）。
  it('uses the current session model instead of the stale main model anchor', async () => {
    const action = vi.fn().mockResolvedValue(undefined);
    const { config } = await setup([action]);
    const manager = config.getModelProviderManager();
    const lookup = vi.spyOn(manager, 'getModel');
    vi.spyOn(config, 'getModel').mockReturnValue('auto');
    await prepareImageBlocks([image], { config });
    expect(lookup).toHaveBeenCalledWith('auto');
    expect(action.mock.calls[0][0].imageModel).toEqual({ source: 'qwen-provider', key: 'auto' });
    vi.mocked(config.getModel).mockReturnValue('changed-model');
    await prepareImageBlocks([image], { config });
    expect(lookup).toHaveBeenLastCalledWith('changed-model');
  });

  // 【補足】サブエージェント等が modelKey を明示した場合は、セッションモデルではなくその値を使う。
  it('preserves an explicit agent model override', async () => {
    const action = vi.fn().mockResolvedValue(undefined);
    const { config } = await setup([action]);
    await prepareImageBlocks([image], { config, modelKey: 'agent-model' });
    expect(action.mock.calls[0][0].imageModel).toEqual({ source: 'qwen-provider', key: 'agent-model' });
  });

  // 【補足】ユーザー独自のカスタムプロバイダー（ここでは 'local'）に属するモデル 'local/vision' は、
  // CustomProviderRegistry の記述子（descriptor）から所有者を決め、メインの ModelProviderManager に
  // 問い合わせないことを確認する。また、レジストリに登録した apiKey 'secret' がフック入力に
  // 含まれないこと（JSON 文字列化して検索）も検証する。資格情報をプラグインへ渡さないための重要な確認。
  it('resolves local ownership from the registry without consulting the main provider', async () => {
    const action = vi.fn().mockResolvedValue(undefined);
    const { config } = await setup([action]);
    config.getCustomProviderRegistry().replace({
      local: { baseUrl: 'https://models.example/v1', apiKey: 'secret', model: 'vision' },
    });
    vi.mocked(config.getModelProviderManager).mockClear();
    vi.spyOn(config, 'getModel').mockReturnValue('local/vision');
    expect(await prepareImageBlocks([image], { config })).toEqual([image]);
    expect(action.mock.calls[0][0].imageModel).toEqual({ source: 'local', key: 'local/vision' });
    expect(config.getModelProviderManager).not.toHaveBeenCalled();
    expect(JSON.stringify(action.mock.calls[0][0])).not.toContain('secret');
    vi.mocked(config.getModel).mockReturnValue('auto');
    await prepareImageBlocks([image], { config, modelKey: 'local/vision' });
    expect(action.mock.calls[1][0].imageModel).toEqual({ source: 'local', key: 'local/vision' });
    expect(config.getModelProviderManager).not.toHaveBeenCalled();
  });

  // 【補足】it.each は同じテストを引数を変えて複数回実行する（JUnit の @ParameterizedTest に相当）。
  // BYOK（Bring Your Own Key: ユーザーが自分の API キーで設定したモデル）が、旧来のレジストリ初期化
  // 前でも ModelProviderManager 経由で解決でき、vision 能力の有無に関わらず ImagePrepare フックに
  // source: 'local' として渡されることを確認する。ここではモックせず、実際の
  // createCustomModelProviders / ChatCompletionsTransport を使って本物に近い Config を組み立てている。
  it.each([true, false])(
    'uses a configured BYOK model before legacy registry initialization (vision=%s)',
    async (vision) => {
      const settings = {
        local: {
          baseUrl: 'https://models.example/v1',
          apiKey: 'test-secret',
          model: 'custom-model',
          models: [{ model: 'custom-model', capabilities: { vision } }],
        },
      };
      const settingsService = new SettingsService();
      const modelTransportManager = new ModelTransportManager([
        new ChatCompletionsTransport(),
      ]);
      const action = vi.fn().mockResolvedValue(undefined);
      const config = new Config({
        loadedSettings: createEmptyLoadedSettings(),
        targetDir: process.cwd(),
        cwd: process.cwd(),
        sessionId: 'byok-image-test',
        model: 'local/custom-model',
        debugMode: false,
        customProviderSettings: settings,
        settingsService,
        modelTransportManager,
        modelProviderFactory: () =>
          createCustomModelProviders(
            settings,
            modelTransportManager,
            settingsService,
            'user',
          ),
        builtinPlugins: {
          isReady: () => true,
          getHooks: () => [
            {
              event: 'ImagePrepare',
              type: 'runtime',
              internal: true,
              name: 'image',
              action,
            },
          ],
        } as unknown as BuiltinPluginContributions,
      });
      const key = 'local/custom-model';
      expect(
        config.getCustomProviderRegistry().getModelDescriptor(key),
      ).toBeUndefined();
      const model = await config.getModelProviderManager().getModel(key);
      expect(model).toMatchObject({ source: 'local', key, capabilities: { vision } });
      expect(config.isConfiguredCustomProviderModelKey(key, model)).toBe(true);
      const hooks = new HookSystem(config);
      systems.push(hooks);
      await hooks.initialize();
      expect(
        await hooks.fireImagePrepareEvent({
          images: [image],
          modelKey: key,
          failureMode: 'throw',
        }),
      ).toEqual([image]);
      expect(action.mock.calls[0][0].imageModel).toEqual({ source: 'local', key });
    },
  );

  // 【補足】モデルが解決できない（undefined）場合は、画像をアップロードする前にエラーにする。
  // 行き先のモデルが不明なまま外部へ画像を送ってしまうのを防ぐため。
  it('rejects unavailable models before upload', async () => {
    const action = vi.fn();
    const { config } = await setup([action]);
    vi.spyOn(config.getModelProviderManager(), 'getModel').mockResolvedValue(undefined);
    await expect(prepareImageBlocks([image], { config, modelKey: 'local/vision' }))
      .rejects.toThrow('ImagePrepare model is not available');
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】'gateway/model' のように「プロバイダー名/モデル名」形式でも、カスタムプロバイダーとして
  // 登録されていなければ、プラットフォーム側（qwen-provider）の所有として扱う。
  it('uses platform ownership for a provider-prefixed key', async () => {
    const action = vi.fn();
    const { config } = await setup([action]);
    vi.spyOn(config, 'getModel').mockReturnValue('gateway/model');
    await prepareImageBlocks([image], { config });
    expect(action.mock.calls[0][0].imageModel).toEqual({ source: 'qwen-provider', key: 'gateway/model' });
  });

  // 【補足】モデル解決（非同期）の最中にセッションモデルが別のものへ切り替わった場合の競合（race）を検証する。
  // getModel のモック内で config.getModel() の戻り値を 'other' に変えて切り替えを再現し、
  // 「Session model changed」で中断されること、フックは呼ばれないことを確認する。
  // 古いモデル向けに画像を準備してしまう不整合を防ぐための保護。
  it('rejects a session model change while resolving image ownership', async () => {
    const action = vi.fn();
    const { config } = await setup([action]);
    vi.spyOn(config.getModelProviderManager(), 'getModel').mockImplementation(async () => {
      vi.mocked(config.getModel).mockReturnValue('other');
      return undefined;
    });
    await expect(prepareImageBlocks([image], { config })).rejects.toThrow('Session model changed');
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーが「全フック無効」にしていても、internal: true の組み込みフックによる画像準備は動く。
  // 画像アップロードは機能上必須の内部処理であり、ユーザー定義フックの無効化設定とは切り離されている。
  it('keeps internal image preparation enabled when ordinary hooks are disabled', async () => {
    const action = vi.fn().mockResolvedValue({ hookSpecificOutput: { images: [uploaded] } });
    const { config } = await setup([action]);
    vi.spyOn(config, 'isAllHooksDisabled').mockReturnValue(true);
    expect(await prepareImageBlocks([image], { config })).toEqual([uploaded]);
    expect(action).toHaveBeenCalledOnce();
  });

  // 【補足】永遠に解決しない Promise を返すフックに timeout: 0.01（秒）を設定し、共通のタイムアウト処理が
  // 効くことを確認する。既定の 'keep' では元画像のまま続行し、'throw' では例外になる。
  it('uses the common runtime timeout and preserves both failure modes', async () => {
    const { config } = await setup([async () => new Promise(() => {})], { timeout: 0.01 });
    expect(await prepareImageBlocks([image], { config })).toEqual([image]);
    await expect(prepareImageBlocks([image], { config, failureMode: 'throw' })).rejects.toThrow();
  });

  // 【補足】フックが空配列を返す（画像数が変わる）と、validatePreparedImages() で
  // 「preserve image count」エラーになる。複数フックの結果を集約した後に検証されることの確認。
  it('validates the result after common aggregation', async () => {
    const { config } = await setup([async () => ({ hookSpecificOutput: { images: [] } })]);
    await expect(prepareImageBlocks([image], { config })).rejects.toThrow('preserve image count');
  });
  // 【補足】ImagePrepare フックが 1 つも登録されていない（オープンソース版の通常状態）場合は、
  // 入力をそのまま返す。ただしモデル解決と実行計画（HookPlanner.createExecutionPlan）は 1 回ずつ行われる。
  it('preserves open-source input when no plugin is registered', async () => {
    const { config } = await setup();
    const plan = vi.spyOn(HookPlanner.prototype, 'createExecutionPlan');
    const blocks = [image];
    expect(await prepareImageBlocks(blocks, { config })).toEqual(blocks);
    expect(config.getModelProviderManager).toHaveBeenCalledOnce();
    expect(plan).toHaveBeenCalledOnce();
  });

  // 【補足】正常系: テキストと画像が混在する入力で、画像だけがフックの結果に置き換わり、
  // テキストブロックと順序は保たれることを確認する。imageModel は source と key だけ（apiKey を含まない）。
  // 元の image オブジェクトは書き換えられない（base64 のまま＝イミュータブルに扱われる）ことも確認している。
  it('uses the registered runtime handler, preserves text/order and excludes model credentials', async () => {
    const action = vi
      .fn()
      .mockResolvedValue({ hookSpecificOutput: { images: [uploaded] } });
    const { config } = await setup([action]);
    const plan = vi.spyOn(HookPlanner.prototype, 'createExecutionPlan');
    const text = { type: 'text' as const, text: 'describe' };
    expect(await prepareImageBlocks([text, image], { config })).toEqual([
      text,
      uploaded,
    ]);
    expect(action.mock.calls[0][0].imageModel).toEqual({
      source: 'qwen-provider',
      key: 'main',
    });
    expect(image.source.type).toBe('base64');
    expect(plan).toHaveBeenCalledOnce();
    expect(config.getModelProviderManager).toHaveBeenCalledOnce();
  });

  // 【補足】フックが undefined を返す＝「処理しない」を選んだ場合、元画像がそのまま使われる。
  it('allows a handler to decline without replacing images', async () => {
    const { config } = await setup([async () => undefined]);
    expect(await prepareImageBlocks([image], { config })).toEqual([image]);
  });

  // 【補足】複数のフックがそれぞれ画像を返した場合、通常のフック集約ルールに従い後のフック（second）の結果が採用される。
  // 両方のフックが 1 回ずつ呼ばれ、モデル解決は 1 回だけであることも確認する。
  it('uses ordinary aggregation when multiple handlers return images', async () => {
    const secondImage: ModelImageBlock = {
      type: 'image', source: { type: 'url', url: 'https://images.example/second.png' },
    };
    const first = vi.fn().mockResolvedValue({ hookSpecificOutput: { images: [uploaded] } });
    const second = vi.fn().mockResolvedValue({ hookSpecificOutput: { images: [secondImage] } });
    const { config } = await setup([first, second]);
    expect(await prepareImageBlocks([image], { config })).toEqual([secondImage]);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(config.getModelProviderManager).toHaveBeenCalledOnce();
  });

  // 【補足】モデル解決自体の失敗（ModelProviderManager が使えない等）は、アップロード失敗のように
  // 'keep' で握りつぶさず、そのまま呼び出し元へ例外として伝える。設定ミスなどを隠さないため。
  it('propagates model resolution errors instead of treating them as upload failures', async () => {
    const action = vi.fn();
    const { config } = await setup([action]);
    vi.mocked(config.getModelProviderManager).mockImplementation(() => {
      throw new Error('Model manager is unavailable');
    });
    await expect(prepareImageBlocks([image], { config })).rejects.toThrow('Model manager is unavailable');
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】明示された modelKey を、イベント発火前に ModelProviderManager で解決し、
  // その結果の source（'custom'）と key をフックへ渡すことを確認する（apiKey は渡さない）。
  it('resolves an explicit model key before dispatching the event', async () => {
    const action = vi.fn().mockResolvedValue({ hookSpecificOutput: { images: [uploaded] } });
    const { config } = await setup([action]);
    const getModel = vi.fn().mockResolvedValue({ source: 'custom', key: 'override', apiKey: 'secret' });
    vi.mocked(config.getModelProviderManager).mockReturnValue({ getModel } as never);
    await prepareImageBlocks([image], { config, modelKey: 'override' });
    expect(getModel).toHaveBeenCalledWith('override');
    expect(action.mock.calls[0][0].imageModel).toEqual({ source: 'custom', key: 'override' });
  });

  // 【補足】フックの実行計画の作成に失敗した場合も、通常のフックエラーと同じ扱いになる:
  // 'keep' なら元画像を返し、'throw' なら例外を伝える。フック本体は呼ばれない。
  it('uses ordinary hook error handling when execution planning fails', async () => {
    const action = vi.fn();
    const { config } = await setup([action]);
    vi.spyOn(HookPlanner.prototype, 'createExecutionPlan').mockImplementation(() => {
      throw new Error('planning failed');
    });
    expect(await prepareImageBlocks([image], { config })).toEqual([image]);
    await expect(
      prepareImageBlocks([image], { config, failureMode: 'throw' }),
    ).rejects.toThrow('planning failed');
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】アップロード失敗時の 2 つのモード:
  //   - 通常入力（'keep'）: 元画像のまま送信を続ける
  //   - キューに積まれた入力（'throw'）: 例外を返し、呼び出し側が画像をテキストに格下げ（degradation）できるようにする
  it('keeps ordinary input on failure but exposes failure to queue degradation', async () => {
    const { config } = await setup([
      async () => {
        throw new Error('upload failed');
      },
    ]);
    expect(await prepareImageBlocks([image], { config })).toEqual([image]);
    await expect(
      prepareImageBlocks([image], { config, failureMode: 'throw' }),
    ).rejects.toThrow('upload failed');
  });

  // 【補足】フック実行中に AbortController で中断された場合、失敗扱いで握りつぶさず、
  // 中断理由（'cancel'）の例外を呼び出し元に伝える。ユーザーの Esc 等によるキャンセルを確実に反映するため。
  it('propagates cancellation', async () => {
    const controller = new AbortController();
    const { config } = await setup([
      async () => {
        controller.abort(new Error('cancel'));
      },
    ]);
    await expect(
      prepareImageBlocks([image], { config, signal: controller.signal }),
    ).rejects.toThrow('cancel');
  });

  // 【補足】validatePreparedImages() 単体の検証。次をすべて例外にする:
  //   - 空配列（件数が変わる）、null 要素（画像でない）
  //   - file:// URL への差し替え（http/https 以外。ローカルファイルを読ませる攻撃を防ぐ）
  //   - 元が URL 画像なのに base64 画像へ差し替える（許可されるのは base64 → http(s) URL の方向だけ）
  it('rejects invalid replacements and changed image counts', () => {
    for (const value of [
      [],
      [null],
      [{ type: 'image', source: { type: 'url', url: 'file:///tmp/private' } }],
    ]) {
      expect(() => validatePreparedImages(value, [image])).toThrow();
    }
    expect(() => validatePreparedImages([image], [uploaded])).toThrow();
  });
});
