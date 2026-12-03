/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { SettingsService } from '@qwen-code/resource';
import { ModelConfigStore } from './modelConfigStore.js';
import type { ModelPreferenceEntry } from '../../config/config.js';

// 【補足】このファイルの役割:
// ModelConfigStore（modelConfigStore.ts）のテスト。モデルごとのユーザー設定（温度・最大出力トークン・
// コンテキストウィンドウ・思考（reasoning）の強さなど）を、settings.json の model.preferences から読み込み、
// メモリ上で保持・更新し、必要に応じてファイルへ書き戻すクラス。
// 主な仕様:
//   - キーは「<providerId>/<モデル名>」（例: 'qoder/auto'）。load('auto') のような裸の名前も受け付ける
//   - save(key, patch) はメモリ（セッション内）だけ更新。第 3 引数 true でディスクにも永続化する
//   - パッチ内の値 undefined は「その設定を消す（既定値に戻す）」意味
//   - ディスク上は平たい形式（temperature, maxTokens, contextWindow …）、メモリ上は
//     sampling / context / reasoning にグループ化された ModelConfig 形式で、相互変換する
// テスト名は中国語なので、各テストの上に日本語の意味を書いている。

// 【補足】preference(): 偽ファイルの現在のディスク内容から指定キーの設定を取り出すヘルパー。
// source(): settings.json の読み書き口（read / mutate）を模した偽物。mutate はコールバックが true を
//   返したときだけ変更を「ディスク」に反映する（実物の SettingsSource と同じ契約）。text を渡すと
//   read() はその生文字列を返す（JSONC や壊れた JSON の読み込みテスト用）。
// setup(): user スコープの 'qoder' プロバイダー用ストアを作って start() する。
function preference(
  file: ReturnType<typeof source>,
  key = 'qoder/auto',
): ModelPreferenceEntry {
  return (
    file.disk()['model'] as {
      preferences: Record<string, ModelPreferenceEntry>;
    }
  ).preferences[key]!;
}

function source(initial: Record<string, unknown>, text?: string) {
  let disk = structuredClone(initial);
  return {
    read: () => text ?? JSON.stringify(disk),
    mutate: vi.fn((mutation: (value: Record<string, unknown>) => boolean) => {
      const next = structuredClone(disk);
      if (mutation(next)) disk = next;
    }),
    disk: () => disk,
  };
}
function setup(initial: Record<string, unknown>, text?: string) {
  const file = source(initial, text);
  const settingsService = {
    peekUserSettingsSource: () => file,
  } as unknown as SettingsService;
  const store = new ModelConfigStore({
    providerId: 'qoder',
    scope: 'user',
    settingsService,
  });
  store.start();
  return { store, file };
}

describe('ModelConfigStore', () => {
  // 【補足】テスト名の意味: start 前に書き込むと先にディスクから読み込み（hydration）が行われ、
  // セッション内の上書き（contextWindow=128000）は後の start() で上書きされない。
  it('start 前写入先 hydration，会话覆盖不会被后续 start 覆盖', () => {
    const file = source({
      model: {
        preferences: {
          'qoder/auto': { temperature: 0.2, contextWindow: 64000 },
        },
      },
    });
    const store = new ModelConfigStore({
      providerId: 'qoder',
      scope: 'user',
      settingsService: {
        peekUserSettingsSource: () => file,
      } as unknown as SettingsService,
    });
    store.save('auto', { context: { contextWindow: 128000 } });
    store.start();
    expect(store.load('auto')).toEqual({
      sampling: { temperature: 0.2 },
      context: { contextWindow: 128000 },
    });
  });

  // 【補足】テスト名の意味: すでにプロバイダー接頭辞の付いたキーには二重に接頭辞を付けず、
  // ディスク上の元の位置（'qoder/auto'）に書き込む（'qoder/qoder/auto' を作らない）。
  it('已带 provider 前缀的 key 不重复加前缀，沿用原磁盘位置', () => {
    const { store, file } = setup({
      model: { preferences: { 'qoder/auto': { contextWindow: 64000 } } },
    });
    expect(store.load('qoder/auto')).toEqual(store.load('auto'));
    store.save('qoder/auto', { context: { contextWindow: 128000 } }, true);
    expect(preference(file).contextWindow).toBe(128000);
    expect(
      (file.disk()['model'] as { preferences: object }).preferences,
    ).not.toHaveProperty('qoder/qoder/auto');
  });

  // 【補足】テスト名の意味: 明示的な undefined で指定した設定だけを消去し、同じグループ内の他の値
  // （topP、preserve）は残す。メモリの状態と、ディスクから読み直した状態が一致することも確認する。
  // グループごと undefined にすればグループ全体が消える。
  it('显式 undefined 清除指定偏好，内存与重新加载一致，保留兄弟字段', () => {
    const { store, file } = setup({
      model: {
        preferences: {
          'qoder/auto': {
            temperature: 0.2,
            topP: 0.8,
            maxTokens: 4096,
            contextWindow: 64000,
            reasoning: { effort: 'high', preserve: true },
          },
        },
      },
    });
    store.save(
      'auto',
      {
        reasoning: { effort: undefined },
        sampling: { temperature: undefined },
        context: { contextWindow: undefined, maxOutputTokens: undefined },
      },
      true,
    );
    expect(store.load('auto')).toEqual({
      reasoning: { preserve: true },
      sampling: { topP: 0.8 },
    });
    expect(preference(file)).toEqual({
      topP: 0.8,
      reasoning: { preserve: true },
    });
    store.stop();
    store.start();
    expect(store.load('auto')).toEqual({
      reasoning: { preserve: true },
      sampling: { topP: 0.8 },
    });
    store.save('auto', { reasoning: undefined, sampling: undefined }, true);
    store.stop();
    store.start();
    expect(store.load('auto')).toEqual({});
  });

  // 【補足】テスト名の意味: context の一部のフィールドを既定値に戻して永続化しても、兄弟フィールドに影響しない。
  // 注意点: 1 回目の save（maxOutputTokens=4096）は永続化しないのでディスクは 8192 のまま。
  // 再起動（stop/start）後はディスクの 8192 が読まれる。
  it('context 子字段恢复默认与持久化不影响兄弟字段', () => {
    const { store, file } = setup({
      model: {
        preferences: {
          'qoder/auto': { contextWindow: 64000, maxTokens: 8192 },
        },
      },
    });
    store.save('auto', { context: { maxOutputTokens: 4096 } });
    store.save('auto', { context: { contextWindow: undefined } }, true);
    expect(store.load('auto')).toEqual({ context: { maxOutputTokens: 4096 } });
    expect(preference(file)).toEqual({ maxTokens: 8192 });
    store.stop();
    store.start();
    expect(store.load('auto')).toEqual({ context: { maxOutputTokens: 8192 } });
    store.save('auto', { context: undefined }, true);
    expect(store.load('auto')).toEqual({});
    expect(preference(file)).toEqual({});
  });

  // 【補足】テスト名の意味: 思考設定を Default（既定）に戻すときは古い disabled 状態を消し、
  // 強さ（effort）を変えても、既に消去した思考予算（budgetTokens）を復活させない。
  it('恢复 Default 时清除旧 disabled，改档位时不复活被清除的思考预算', () => {
    const { store } = setup({
      model: {
        preferences: {
          'qoder/auto': {
            reasoning: {
              thinking: { type: 'enabled', budgetTokens: 4096 },
              preserve: true,
            },
          },
        },
      },
    });
    store.save('auto', { reasoning: { effort: 'low', thinking: undefined } });
    expect(store.load('auto')).toEqual({
      reasoning: { effort: 'low', preserve: true },
    });
    store.save('auto', { reasoning: { effort: 'none' } });
    store.save('auto', {
      reasoning: { effort: undefined, thinking: undefined },
    });
    expect(store.load('auto')).toEqual({ reasoning: { preserve: true } });
  });

  // 【補足】テスト名の意味: 設定サービスが読み込み元の取得に失敗したら空の設定として扱い（例外で落ちない）、
  // 保存に失敗しても false を返しつつメモリ上の値は保持する。
  it('settings 服务本身读取源失败时退化空表，保存失败保留内存', () => {
    const settingsService = {
      peekUserSettingsSource: () => {
        throw new Error('source unavailable');
      },
    } as unknown as SettingsService;
    const store = new ModelConfigStore({
      providerId: 'qoder',
      scope: 'user',
      settingsService,
    });
    expect(store.load('auto')).toBeUndefined();
    expect(store.save('auto', { context: { contextWindow: 64000 } }, true)).toBe(false);
    expect(store.load('auto')).toEqual({ context: { contextWindow: 64000 } });
  });
  // 【補足】テスト名の意味: コメント付き JSON（JSONC）や先頭の BOM（\uFEFF）付きファイルも読め、
  // 「providerId/」接頭辞で自分のプロバイダーの設定だけを拾う（'local/x' は対象外）。
  // ディスク形式の reasoning.enabled=false はメモリ上では effort: 'none' に変換される。
  it('读取 JSONC/BOM，按 providerId/ 前缀过滤归属', () => {
    const { store } = setup(
      {},
      '\uFEFF{ // 偏好\n "model": {"preferences": {"qoder/auto": {"reasoning": {"enabled": false}}, "local/x": {"contextWindow": 32000}, "qoder/x": {"contextWindow": 64000}}}}',
    );
    expect(store.load('auto')).toEqual({ reasoning: { effort: 'none' } });
    expect(store.load('x')).toEqual({ context: { contextWindow: 64000 } });
    expect(store.load('local/x')).toBeUndefined();
  });

  // 【補足】テスト名の意味: 初期の接頭辞なしキー（'auto'）とも互換性を保つが、接頭辞付きキーがあればそちらを優先する。
  it('兼容早期无前缀的裸模型 key，新前缀 key 优先', () => {
    const { store } = setup({
      model: {
        preferences: {
          auto: { contextWindow: 1000000 },
          other: { reasoning: { effort: 'high' } },
          'qoder/auto': { contextWindow: 400000 },
        },
      },
    });
    expect(store.load('auto')).toEqual({ context: { contextWindow: 400000 } });
    expect(store.load('other')).toEqual({ reasoning: { effort: 'high' } });
  });

  // 【補足】テスト名の意味: 接頭辞なしキーは歴史的経緯で qoder のものとみなし、カスタムプロバイダー（local）は読まない。
  it('裸 key 只归 qoder，custom provider 不认领', () => {
    const file = source({
      model: { preferences: { auto: { contextWindow: 1000000 } } },
    });
    const store = new ModelConfigStore({
      providerId: 'local',
      scope: 'user',
      settingsService: {
        peekUserSettingsSource: () => file,
      } as unknown as SettingsService,
    });
    store.start();
    expect(store.load('auto')).toBeUndefined();
  });

  // 【補足】テスト名の意味: effort 'none'（思考オフ）と実際の強さ（'high' 等）の切り替えでは、
  // 正規化された thinking 設定と連動させ、温度など他のパラメータは残す。
  // 'none' で保存するとディスク上は enabled: false になり effort/thinking は消え、'high' に戻すと enabled: true になる。
  it('none 与真实 effort 复用 canonical thinking 耦合，保留其他参数', () => {
    const { store, file } = setup({
      model: {
        preferences: {
          'qoder/auto': {
            temperature: 0.2,
            reasoning: {
              thinking: 'enabled',
              effort: 'high',
              budgetTokens: 123,
            },
          },
        },
      },
    });
    expect(store.save('auto', { reasoning: { effort: 'none' } }, true)).toBe(
      true,
    );
    const disabled = preference(file);
    expect(disabled.temperature).toBe(0.2);
    expect(disabled.reasoning?.enabled).toBe(false);
    expect(disabled.reasoning?.effort).toBeUndefined();
    expect(disabled.reasoning?.thinking).toBeUndefined();
    expect(store.save('auto', { reasoning: { effort: 'high' } }, true)).toBe(
      true,
    );
    expect(preference(file).reasoning).toMatchObject({
      enabled: true,
      effort: 'high',
    });
  });

  // 【補足】テスト名の意味: thinking と preserve を読み出し、強さを変えるときはメモリとディスクで同じ
  // 正規化（折りたたみ）ルールを使う。thinking.type は 'enabled'（予算付き）/'disabled'/'adaptive' の 3 種類。
  it('读出 thinking 与 preserve，改档位时内存与落盘同一套折叠', () => {
    const { store, file } = setup({
      model: {
        preferences: {
          'qoder/budget': {
            reasoning: {
              thinking: { type: 'enabled', budgetTokens: 4096 },
              preserve: true,
            },
          },
          'qoder/off': { reasoning: { thinking: { type: 'disabled' } } },
          'qoder/adaptive': {
            reasoning: { thinking: { type: 'adaptive' }, effort: 'low' },
          },
        },
      },
    });
    expect(store.load('budget')).toEqual({
      reasoning: {
        thinking: { type: 'enabled', budgetTokens: 4096 },
        preserve: true,
      },
    });
    expect(store.load('off')).toEqual({
      reasoning: { effort: 'none', thinking: { type: 'disabled' } },
    });

    // 关闭态改真实档位：思考重新打开，显式 disabled 被清掉。
    // 思考オフの状態から実際の強さに変更: 思考が再び有効になり、明示的な disabled は消える。
    store.save('off', { reasoning: { effort: 'high' } }, true);
    expect(store.load('off')).toEqual({ reasoning: { effort: 'high' } });
    expect(preference(file, 'qoder/off').reasoning).toEqual({
      enabled: true,
      effort: 'high',
    });

    // 开启态改档位：保留 thinking 模式。
    // 思考オンの状態で強さを変更: thinking のモード（adaptive）は保持する。
    store.save('adaptive', { reasoning: { effort: 'xhigh' } });
    expect(store.load('adaptive')).toEqual({
      reasoning: { effort: 'xhigh', thinking: { type: 'adaptive' } },
    });

    // none 关闭思考，预算一并清除，preserve 保留。
    // none で思考をオフにすると予算も一緒に消えるが、preserve は残す。
    store.save('budget', { reasoning: { effort: 'none' } });
    expect(store.load('budget')).toEqual({
      reasoning: { effort: 'none', preserve: true },
    });
  });

  // 【補足】テスト名の意味: 永続化するのは今回明示したパッチだけで、それ以前のセッション限定の変更
  // （contextWindow=128000）はディスクに持ち込まない。設定ファイル内の他の項目（theme）も壊さない。
  it('只持久化显式 patch，不把先前 session-only 字段带到盘上', () => {
    const { store, file } = setup({
      theme: 'x',
      model: {
        preferences: {
          'qoder/auto': { contextWindow: 64000, reasoning: { effort: 'low' } },
          other: { contextWindow: 32000 },
        },
      },
    });
    store.save('auto', { context: { contextWindow: 128000 } });
    store.save('auto', { reasoning: { effort: 'high' } }, true);
    expect(preference(file)).toEqual({
      contextWindow: 64000,
      reasoning: { enabled: true, effort: 'high' },
    });
    expect(store.load('auto')?.context?.contextWindow).toBe(128000);
    expect(file.disk()['theme']).toBe('x');
  });

  // 【補足】テスト名の意味: project スコープではプロジェクト設定（共有用）とローカル設定（個人用）を
  // フィールド単位でマージして読むが、書き込みは常にプロジェクト設定側に行う。
  it('project/local 字段合并，写入仍落 project', () => {
    const project = source({
      model: {
        preferences: {
          'local/x': {
            reasoning: { effort: 'high' },
          },
        },
      },
    });
    const local = source({
      model: {
        preferences: {
          'local/x': { contextWindow: 64000 },
        },
      },
    });
    const settingsService = {
      getProjectSettingsSources: () => ({ project, local }),
    } as unknown as SettingsService;
    const store = new ModelConfigStore({
      providerId: 'local',
      scope: 'project',
      cwd: '/model-test',
      settingsService,
    });
    store.start();
    expect(store.load('x')).toEqual({
      reasoning: { effort: 'high' },
      context: { contextWindow: 64000 },
    });
    store.save('x', { context: { contextWindow: 128000 } }, true);
    expect(project.mutate).toHaveBeenCalledOnce();
    expect(local.mutate).not.toHaveBeenCalled();
  });

  // 【補足】テスト名の意味: グループ化された設定はメモリ上で深くマージ（deep merge）されるが、永続化では
  // 今回のパッチ（topK, maxTokens）だけを書き、ディスク上の元の形式と値（temperature 0.2 等）は保つ。
  // 再起動後はディスクの値に戻る（セッション限定の temperature 0 は消える）。
  it('分组配置深合并，持久化仅保存本次 patch 并保留原磁盘格式', () => {
    const { store, file } = setup({
      model: {
        preferences: {
          'qoder/auto': {
            temperature: 0.2,
            topP: 0.8,
            maxTokens: 8192,
            reasoning: { effort: 'high', preserve: true },
          },
        },
      },
    });
    store.save('auto', {
      sampling: { temperature: 0 },
      reasoning: { preserve: false },
    });
    store.save('auto', { sampling: { topK: 20 }, context: { maxOutputTokens: 4096 } }, true);
    expect(store.load('auto')).toEqual({
      reasoning: { effort: 'high', preserve: false },
      sampling: { temperature: 0, topP: 0.8, topK: 20 },
      context: { maxOutputTokens: 4096 },
    });
    expect(preference(file)).toEqual({
      temperature: 0.2,
      topP: 0.8,
      topK: 20,
      maxTokens: 4096,
      reasoning: { effort: 'high', preserve: true },
    });
    store.stop();
    store.start();
    expect(store.load('auto')?.sampling).toEqual({
      temperature: 0.2,
      topP: 0.8,
      topK: 20,
    });
  });

  // 【補足】テスト名の意味: プロジェクト設定ファイルが壊れていても、ローカル設定の読み込みは妨げない。
  it('坏 project 不阻断 local 偏好读取', () => {
    const project = source({}, '{broken');
    const local = source({
      model: { preferences: { 'local/x': { contextWindow: 64000 } } },
    });
    const settingsService = {
      getProjectSettingsSources: () => ({ project, local }),
    } as unknown as SettingsService;
    const store = new ModelConfigStore({
      providerId: 'local',
      scope: 'project',
      cwd: '/model-test',
      settingsService,
    });
    store.start();
    expect(store.load('x')).toEqual({ context: { contextWindow: 64000 } });
  });

  // 【補足】テスト名の意味: 設定ファイルに紐づいていない、または書き込みに失敗した場合は false を返すが、
  // 既に適用したメモリ上の状態は保持する（UI 上の設定変更はそのセッション中は有効なまま）。
  it('未绑定或写盘失败返回 false，保留已应用内存态', () => {
    const store = new ModelConfigStore({
      providerId: 'qoder',
      scope: 'user',
      settingsService: {
        peekUserSettingsSource: () => undefined,
      } as unknown as SettingsService,
    });
    expect(store.save('auto', { reasoning: { effort: 'none' } }, true)).toBe(
      false,
    );
    expect(store.load('auto')).toEqual({ reasoning: { effort: 'none' } });
    const { store: failing, file } = setup({});
    file.mutate.mockImplementation(() => {
      throw new Error('read only');
    });
    expect(failing.save('auto', { context: { contextWindow: 64000 } }, true)).toBe(false);
    expect(failing.load('auto')?.context?.contextWindow).toBe(64000);
  });
});
