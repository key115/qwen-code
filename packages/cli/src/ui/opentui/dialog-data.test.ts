/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Backend-facing integration tests for the dialog data/result wiring (R2):
 * model entries + selection persistence, theme application, permissions data
 * + mutations, and the MCP/extension feeds for the mounted dialogs.
 *
 * 日本語
 * ダイアログのデータ供給・結果処理の配線（R2）に対する、バックエンド寄りの結合テスト:
 * モデル一覧のエントリと選択結果の永続化、テーマの適用、権限データとその変更、
 * そしてマウントされたダイアログ向けの MCP / 拡張機能（extension）の一覧データを検証する。
 */

// 【補足】このファイルの役割:
// dialog-data.ts（OpenTUI ダイアログの「データ組み立て」と「選択結果の反映」を担う関数群）のテスト。
// ダイアログの見た目は描画せず、関数に Config / LoadedSettings のスタブを渡して、
//  - 一覧に何が並ぶか（buildModelEntries / buildMcpServers / buildExtensionRows など）
//  - ユーザーの選択で Config のどのメソッドが呼ばれ、settings のどのキー・スコープに何が書かれるか
//    （applyModelSelection / applyThemeSelection / addPermissionRule など）
// を確認する。実際の呼び出し元は opentui-dialog-mount.tsx。
// 多くのテストは「ink 版（ModelDialog.tsx など）と同じ挙動か」を基準にしている。
// 共通パターン: Config は必要なメソッドだけを持つオブジェクトを型キャストして作り（stubConfig）、
// 呼び出しは vi.fn()（Mockito の mock に近い呼び出し記録付き関数）で検証する。

import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';

// 【補足】サブスクリプションのセッションを常に「サインイン済み」とみなすモック。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に適用される。
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => true;
  },
}));

// theme.ts (via the dialog modules) builds a SyntaxStyle at module scope,
// which needs the OpenTUI native FFI — unavailable in the test runtime. Stub
// the graphics surface like the other dialog tests do.
// theme.ts（ダイアログモジュール経由で読み込まれる）はモジュール読み込み時に SyntaxStyle を生成し、
// それには OpenTUI のネイティブ FFI（Foreign Function Interface: ネイティブライブラリ呼び出し）が必要だが、
// テスト実行環境では使えない。他のダイアログテストと同様に描画まわりをスタブ化する。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  AuthType,
  MCPServerStatus,
  type AvailableModel,
  type Config,
  type OAuthToken,
} from '@qwen-code/qwen-code-core';
import { SettingScope } from '../../config/settings.js';
import type { LoadedSettings, Settings } from '../../config/settings.js';
import { themeManager } from '../themes/theme-manager.js';
import {
  addPermissionRule,
  applyExtensionFavorite,
  applyExtensionScopeChange,
  applyExtensionToggle,
  applyExtensionUninstall,
  applyExtensionUpdateCheck,
  applyMcpServerAction,
  applyModelSelection,
  applyThemeSelection,
  buildExtensionRows,
  buildMcpServers,
  buildModelEntries,
  buildPermissionsData,
  computeModelDialogInitialKey,
  deletePermissionRule,
  enrichMcpOAuthState,
  getMcpServerResources,
  getMcpServerTools,
} from './dialog-data.js';
import type { McpServerInfo } from './dialogs-mcp.js';
import {
  buildModelSelectionKey,
  type OpenTuiModelEntry,
} from './dialogs-model.js';

// 【補足】settings.setValue で書き込まれた 1 件分の記録（どのスコープの、どのキーに、何を書いたか）。
// テストはこの配列を見て「どこへ永続化されたか」を検証する。
interface WrittenValue {
  scope: SettingScope;
  key: string;
  value: unknown;
}

interface FakeSettings {
  settings: LoadedSettings;
  written: WrittenValue[];
}

// 【補足】LoadedSettings（ユーザー設定/ワークスペース設定/マージ結果を束ねるクラス）の偽物を作る。
//  - user / workspace: スコープごとの生の設定オブジェクト
//  - merged: 実際のコードが読む「マージ後のビュー」。getter にして毎回最新を返す
//  - setValue: 書き込みを written に記録し、テーマ（ui.theme）と権限（permissions.*）だけは
//    merged と各スコープにも反映して、本物の LoadedSettings の挙動を最小限に再現する
//  - isTrusted: ワークスペースが信頼済みか（未信頼なら workspace スコープへ書けない）
// 戻り値の written を使って、テスト側で書き込み内容を検証できる。
function createFakeSettings(options?: {
  isTrusted?: boolean;
  user?: Settings;
  workspace?: Settings;
}): FakeSettings {
  const written: WrittenValue[] = [];
  const user = options?.user ?? {};
  const workspace = options?.workspace ?? {};
  const merged: Record<string, unknown> = {};
  const settings = {
    user: { settings: user },
    workspace: { settings: workspace },
    get merged() {
      return merged as Settings;
    },
    isTrusted: options?.isTrusted ?? false,
    setValue: (scope: SettingScope, key: string, value: unknown) => {
      written.push({ scope, key, value });
      if (key === 'ui.theme') {
        const ui = (merged['ui'] ?? {}) as Record<string, unknown>;
        ui['theme'] = value;
        const customThemes: Record<string, unknown> = {};
        for (const scopeSettings of [user, workspace]) {
          const uiCustomThemes = ((
            (scopeSettings.ui ?? {}) as Record<string, unknown>
          )['customThemes'] ?? {}) as Record<string, unknown>;
          Object.assign(customThemes, uiCustomThemes);
        }
        if (Object.keys(customThemes).length > 0) {
          ui['customThemes'] = customThemes;
        }
        merged['ui'] = ui;
      }
      if (key.startsWith('permissions.')) {
        const type = key.split('.')[1] as string;
        const permissions = (merged['permissions'] ?? {}) as Record<
          string,
          string[]
        >;
        permissions[type] = value as string[];
        merged['permissions'] = permissions;
        const target =
          scope === SettingScope.User
            ? user
            : scope === SettingScope.Workspace
              ? workspace
              : null;
        if (target) {
          (target as Record<string, unknown>)['permissions'] = permissions;
        }
      }
    },
    forScope: (scope: SettingScope) =>
      scope === SettingScope.User
        ? { settings: user }
        : { settings: workspace },
  } as unknown as LoadedSettings;
  return { settings, written };
}

// 【補足】Partial<Config>（全プロパティを省略可能にした型）を Config として扱う簡易スタブ生成。
// テストで必要なメソッドだけを渡せばよい。未定義メソッドが呼ばれると実行時エラーになる。
function stubConfig(overrides: Partial<Config>): Config {
  return overrides as Config;
}

// 【補足】モデル選択ダイアログに並べる行（エントリ）の組み立てを検証する。
// モード（primary=メインモデル / fast / image / vision など）ごとに表示対象のモデルが絞り込まれる。
describe('buildModelEntries', () => {
  // 【補足】メインモデル選択（primary）では、サブスクリプション（QWEN_SUBSCRIPTION）のモデルが
  // ゲートウェイの返した順序のまま先頭に並び、その後に他プロバイダーのモデルが続くことを確認。
  // fast モードでは並び替えず、カタログ順のままであることも確認している。
  it('keeps subscription models in gateway order in the primary picker', () => {
    const catalog = [
      { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
      { id: 'qwen4', label: 'Qwen4', authType: AuthType.QWEN_SUBSCRIPTION },
      {
        id: 'qwen3.8-flash',
        label: 'Flash',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
      { id: 'qwen3.8-max', label: 'Max', authType: AuthType.QWEN_SUBSCRIPTION },
      { id: 'qwen3.8-max', label: 'API Max', authType: AuthType.USE_OPENAI },
    ];
    const config = stubConfig({
      getAuthType: () => AuthType.USE_OPENAI,
      getAllConfiguredModels: () => catalog,
    });
    expect(
      buildModelEntries(config, 'primary').map(({ label }) => label),
    ).toEqual(['Qwen4', 'Flash', 'Max', 'API', 'API Max']);
    expect(buildModelEntries(config, 'fast').map(({ label }) => label)).toEqual(
      catalog.map(({ label }) => label),
    );
  });

  // 【補足】以降のテストで共有するモデルカタログ。各フラグの意味:
  //  fastOnly=fast モード専用 / imageOnly=画像生成専用 / visionOnly=画像理解専用 /
  //  supportsImageGeneration=画像生成も可能 / isRuntimeModel=実行時に追加されたモデル（runtimeSnapshotId で識別）
  const models = [
    {
      id: 'm1',
      label: 'M1',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://provider.example',
      contextWindowSize: 8192,
    },
    {
      id: 'fast1',
      label: 'Fast',
      authType: AuthType.USE_OPENAI,
      fastOnly: true,
    },
    {
      id: 'img1',
      label: 'Image',
      authType: AuthType.USE_OPENAI,
      imageOnly: true,
    },
    {
      id: 'dual1',
      label: 'Dual vision/image',
      authType: AuthType.USE_OPENAI,
      visionOnly: true,
      supportsImageGeneration: true,
    },
    {
      id: 'oauth1',
      label: 'OAuth',
      authType: AuthType.QWEN_OAUTH,
    },
    {
      id: 'rt1',
      label: 'Runtime',
      authType: AuthType.USE_OPENAI,
      isRuntimeModel: true,
      runtimeSnapshotId: '$runtime|openai|rt1',
    },
  ];

  // 【補足】primary モードでは fast 専用・画像専用・vision 専用・（現在の認証方式と異なる）OAuth モデルが除外され、
  // 通常モデル m1 と実行時モデル rt1 だけが残ることを確認。行のキーは「認証方式 + モデル ID + baseUrl」で作られる。
  // `(() => models) as Config['getAllConfiguredModels']` は、関数の型を Config 側の宣言に合わせるためのキャスト。
  it('lists registry + runtime models for the primary selector', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
    } as Partial<Config>);
    const entries = buildModelEntries(config, 'primary');
    const ids = entries.map((entry) => entry.modelId);
    expect(ids).toEqual(['m1', 'rt1']);
    expect(entries[0]?.key).toBe(
      buildModelSelectionKey(
        String(AuthType.USE_OPENAI),
        'm1',
        'https://provider.example',
      ),
    );
  });

  // 【補足】fast 専用モデル（fast1）は fast モードの一覧にだけ現れることを確認。
  it('includes fast-only entries only in fast mode', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
    } as Partial<Config>);
    expect(
      buildModelEntries(config, 'fast').map((entry) => entry.modelId),
    ).toEqual(['m1', 'fast1', 'rt1']);
  });

  // 【補足】image モードでは画像生成モデルだけが並ぶ。resolveImageGenerationModel が
  // 解決できたモデル（img1 / dual1）だけが残る点もあわせて検証している。
  it('lists only image models in image mode', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
      resolveImageGenerationModel: ((selector: string) =>
        selector.includes('img1') || selector.includes('dual1')
          ? { model: 'img1', baseUrl: 'https://img.example', apiKeyEnv: 'K' }
          : undefined) as Config['resolveImageGenerationModel'],
    } as Partial<Config>);
    // dual1 is visionOnly AND image-capable: ink keeps it in the image
    // selector (isVisionModelMode || isImageModelMode || !m.visionOnly).
    // dual1 は visionOnly かつ画像生成も可能: ink 版は画像モデル選択にこれを残す
    // （条件式 isVisionModelMode || isImageModelMode || !m.visionOnly のとおり）。
    expect(
      buildModelEntries(config, 'image').map((entry) => entry.modelId),
    ).toEqual(['img1', 'dual1']);
  });

  // 【補足】QWEN_OAUTH（旧 Qwen OAuth 認証）のモデルは、現在の認証方式が QWEN_OAUTH のときだけ表示されることを確認。
  it('shows QWEN_OAUTH models only under that auth type', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.QWEN_OAUTH,
    } as Partial<Config>);
    expect(
      buildModelEntries(config, 'primary').map((entry) => entry.modelId),
    ).toContain('oauth1');
  });

  // 【補足】実行時モデルの行は runtimeSnapshotId をキーとし、選択処理で使う元のモデル情報（model）を保持していることを確認。
  it('keys runtime rows by their snapshot id and carries the raw model', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
    } as Partial<Config>);
    const entries = buildModelEntries(config, 'primary');
    const runtime = entries.find((entry) => entry.modelId === 'rt1');
    expect(runtime?.key).toBe('$runtime|openai|rt1');
    expect(runtime?.model?.id).toBe('rt1');
  });

  // 【補足】行タイトルの下に出す説明文（description）が ink 版と同じルールで合成されることを確認。
  // 実行時モデルには「Runtime」表記、OAuth モデルには提供終了の案内が付く。
  it('synthesizes the row description ink folds the markers into', () => {
    const config = stubConfig({
      getAllConfiguredModels: (() => [
        { id: 'bare', label: 'Bare', authType: AuthType.USE_OPENAI },
        {
          id: 'rt',
          label: 'Rt',
          authType: AuthType.USE_OPENAI,
          isRuntimeModel: true,
          runtimeSnapshotId: '$runtime|openai|rt',
        },
        {
          id: 'rt2',
          label: 'Rt2',
          authType: AuthType.USE_OPENAI,
          description: 'Served live',
          isRuntimeModel: true,
          runtimeSnapshotId: '$runtime|openai|rt2',
        },
        { id: 'oa', label: 'Oa', authType: AuthType.QWEN_OAUTH },
      ]) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.QWEN_OAUTH,
    } as Partial<Config>);
    const byId = new Map(
      buildModelEntries(config, 'primary').map((entry) => [
        entry.modelId,
        entry.description,
      ]),
    );
    // 通常の行はタイトルの下に説明行を持たない…
    // A plain row keeps no line under its title…
    expect(byId.get('bare')).toBeUndefined();
    // …実行時モデルの行には必ず説明が付き、OAuth の行には「乗り換えてください」という案内が付く。
    // …a runtime row always gets one, and an OAuth row the switch-away notice.
    expect(byId.get('rt')).toBe('Runtime model');
    expect(byId.get('rt2')).toBe('Served live (Runtime)');
    expect(byId.get('oa')).toBe(
      'Discontinued — switch to Coding Plan or API Key',
    );
  });

  // 【補足】画像生成モデルの解決関数が無い、または解決に失敗する場合は、選べない行を出さず空一覧になることを確認。
  // 選択後にエラーになる行を見せないための安全策。
  it('drops image rows the runtime cannot resolve', () => {
    const noResolver = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
    } as Partial<Config>);
    expect(buildModelEntries(noResolver, 'image')).toEqual([]);

    const rejectingResolver = stubConfig({
      getAllConfiguredModels: (() =>
        models) as Config['getAllConfiguredModels'],
      getAuthType: () => AuthType.USE_OPENAI,
      resolveImageGenerationModel: (() =>
        undefined) as Config['resolveImageGenerationModel'],
    } as Partial<Config>);
    expect(buildModelEntries(rejectingResolver, 'image')).toEqual([]);
  });

  // 【補足】Config がまだ無い（起動途中など）場合でも例外にせず空配列を返すことを確認。
  it('returns no entries without a config', () => {
    expect(buildModelEntries(undefined, 'primary')).toEqual([]);
  });
});

// 【補足】モデル選択ダイアログで行を選んだ後の処理（applyModelSelection）を検証する。
// 処理の流れ（dialog-data.ts 側）:
//   1. selectionKey から選ばれた行を特定し、モードごとの妥当性チェック（提供終了・画像生成可否など）を行う
//   2. ランタイム（実行中の Config）へ反映する（primary は switchModel、他は setFastModel などの setter）
//   3. ランタイム反映が成功した場合のみ settings へ永続化する（失敗時は何も書かない）
//   4. { ok: true, message } または { ok: false, error } を返し、ダイアログ側が表示や閉じる判断に使う
describe('applyModelSelection', () => {
  // 【補足】テスト用にモデル選択ダイアログの 1 行（OpenTuiModelEntry）を作るヘルパー。
  // キーは本物と同じ buildModelSelectionKey（認証方式 + ID + baseUrl）で生成し、実装との整合を保つ。
  function modelRow(
    model: Partial<AvailableModel> & { id: string },
  ): OpenTuiModelEntry {
    const full: AvailableModel = {
      label: model.id,
      authType: AuthType.USE_OPENAI,
      ...model,
    };
    const key = buildModelSelectionKey(
      String(full.authType),
      full.id,
      full.baseUrl,
    );
    return {
      key,
      value: key,
      authType: String(full.authType),
      label: full.label,
      modelId: full.id,
      model: full,
    };
  }

  // 【補足】現在の接続先（OpenAI 互換・モデル m2）が解決済みの Config スタブ。
  // テストごとに switchModel や setFastModel などを overrides で差し替える（後勝ちのスプレッド）。
  function resolvedConfig(overrides: Partial<Config>): Config {
    return stubConfig({
      getAuthType: () => AuthType.USE_OPENAI,
      getContentGeneratorConfig: (() => ({
        authType: AuthType.USE_OPENAI,
        model: 'm2',
        baseUrl: 'https://provider.example',
        apiKey: 'sk-1234567',
      })) as Config['getContentGeneratorConfig'],
      getUsageStatisticsEnabled: (() =>
        false) as Config['getUsageStatisticsEnabled'],
      ...overrides,
    } as Partial<Config>);
  }

  // 【補足】buildModelEntries の第 3 引数（サブスクリプションにサインイン済みか）が false のとき、
  // サブスクリプションのモデルだけを隠し、同じ ID の API キー版モデルは残すことを確認。
  // 一覧の組み立てが Config の現在値（getModel / getAuthType）を書き換えない副作用なしの処理であることも確認している。
  it('hides signed-out subscription entries while retaining an API-key model with the same id', () => {
    const config = resolvedConfig({
      getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
      getModel: () => 'qwen3.8-max',
      getAllConfiguredModels: () => [
        {
          id: 'qwen3.8-max',
          label: 'Subscription',
          authType: AuthType.QWEN_SUBSCRIPTION,
        },
        {
          id: 'qwen3.8-max',
          label: 'API key model',
          authType: AuthType.USE_OPENAI,
        },
      ],
    });
    expect(
      buildModelEntries(config, 'primary', false).map(
        ({ authType }) => authType,
      ),
    ).toEqual([AuthType.USE_OPENAI]);
    expect(
      buildModelEntries(config, 'primary', true).map(
        ({ authType }) => authType,
      ),
    ).toEqual([AuthType.QWEN_SUBSCRIPTION, AuthType.USE_OPENAI]);
    expect(config.getModel()).toBe('qwen3.8-max');
    expect(config.getAuthType()).toBe(AuthType.QWEN_SUBSCRIPTION);
  });

  // 【補足】メインモデル（primary）の選択。switchModel でランタイムを切り替え、model.name 等を永続化する。
  describe('primary mode (default selection)', () => {
    // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。%s に引数が入る。
    // 保存スコープ未指定/workspace/user それぞれで、メッセージの接尾辞と書き込み先スコープが正しいことを確認。
    // 未指定のときは user スコープ（グローバル設定）に保存される。
    it.each([undefined, 'workspace', 'user'] as const)(
      'shows only the subscription model selection with scope %s',
      async (persistScope) => {
        const switchModel = vi.fn(async () => {});
        const config = resolvedConfig({
          switchModel,
          getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
          getContentGeneratorConfig: () => ({
            authType: AuthType.QWEN_SUBSCRIPTION,
            model: 'qwen3.8-max',
            baseUrl: 'https://gateway.example/v1',
            apiKey: 'SUBSCRIPTION_TOKEN',
          }),
        });
        const { settings, written } = createFakeSettings({ isTrusted: true });
        const entry = modelRow({
          id: 'qwen3.8-max',
          authType: AuthType.QWEN_SUBSCRIPTION,
        });
        const outcome = await applyModelSelection({
          config,
          settings,
          entries: [entry],
          mode: 'primary',
          selectionKey: entry.key,
          persistScope,
        });
        const suffix =
          persistScope === 'workspace'
            ? ' (this project)'
            : persistScope === 'user'
              ? ' (global)'
              : '';
        expect(outcome).toEqual({
          ok: true,
          message: `Model: qwen3.8-max${suffix}`,
        });
        expect(switchModel).toHaveBeenCalled();
        expect(written).toContainEqual({
          scope:
            persistScope === 'workspace'
              ? SettingScope.Workspace
              : SettingScope.User,
          key: 'model.name',
          value: 'qwen3.8-max',
        });
      },
    );

    // 【補足】switchModel が正しい引数（認証方式・モデル ID・baseUrl・初期化フラグ）で呼ばれ、
    // その後 model.name / model.baseUrl / security.auth.selectedType の 3 キーが保存されることを確認。
    // expect.objectContaining は「少なくともこのプロパティを含む」部分一致のマッチャー。
    it('switches the runtime model before persisting model.name', async () => {
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({ id: 'm2', baseUrl: 'https://provider.example' }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });

      expect(switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'm2',
        expect.objectContaining({
          baseUrl: 'https://provider.example',
          initializeIfNeeded: true,
        }),
      );
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'model.name',
        value: 'm2',
      });
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'model.baseUrl',
        value: 'https://provider.example',
      });
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'security.auth.selectedType',
        value: AuthType.USE_OPENAI,
      });
      // ランタイムの切り替えが完了した後にのみ永続化され、その結果が返ることを確認する。
      // Persisted only after the runtime switch resolved, with its outcome.
      expect(
        written.findIndex((write) => write.key === 'model.name'),
      ).toBeGreaterThan(-1);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toContain('Using model: m2');
      }
    });

    // 【補足】switchModel 実行中の時点で書き込み件数が 0 件だったことを記録して、「切り替え完了前に保存しない」順序を保証する。
    // 先に保存してから切り替えに失敗すると、次回起動時に使えないモデルが設定に残ってしまうため。
    it('does not persist before the switch resolves', async () => {
      const writesSeenDuringSwitch: number[] = [];
      const { settings, written } = createFakeSettings();
      const switchModel = vi.fn(async () => {
        writesSeenDuringSwitch.push(written.length);
      });
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const entries = [modelRow({ id: 'm2' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });

      expect(outcome.ok).toBe(true);
      expect(writesSeenDuringSwitch).toEqual([0]);
    });

    // 【補足】切り替え失敗（ネットワーク断など）では設定を一切書かず、ok:false とエラー文を返すことを確認。
    // ok:false の場合はダイアログを閉じずにエラーを表示する。
    // `if (!outcome.ok)` は判別可能ユニオンの型の絞り込みで、この中では outcome.error にアクセスできる。
    it('keeps the dialog open and settings untouched when switchModel fails', async () => {
      const switchModel = vi.fn(async () => {
        throw new Error('network down');
      });
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'm2' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });

      expect(switchModel).toHaveBeenCalled();
      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain("Failed to switch model to 'm2'.");
        expect(outcome.error).toContain('network down');
      }
    });

    // 【補足】サブスクリプションの認証が失効（SubscriptionOAuthError）した場合、/auth での再ログインを促す
    // 分かりやすいメッセージを返し、それでも別プロバイダーのモデルには切り替えられることを確認。
    it('explains expired subscription selection and still permits another provider', async () => {
      const config = resolvedConfig({
        getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
        switchModel: vi.fn(async (authType: AuthType) => {
          if (authType === AuthType.QWEN_SUBSCRIPTION)
            throw new SubscriptionOAuthError('session_changed');
        }),
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({ id: 'qwen3.8-flash', authType: AuthType.QWEN_SUBSCRIPTION }),
        modelRow({ id: 'm2' }),
      ];
      const failed = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });
      expect(failed).toEqual({
        ok: false,
        error:
          'Your login credentials are no longer valid. Run /auth to sign in again.',
      });
      expect(written).toEqual([]);
      const switched = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[1].key,
      });
      expect(switched.ok).toBe(true);
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'model.name',
        value: 'm2',
      });
    });

    // 【補足】workspace スコープ指定は、ワークスペースが信頼済み（isTrusted）なら workspace へ保存し、
    // 未信頼なら user スコープへフォールバックすることを確認。
    // 未信頼のフォルダ（例: 第三者のリポジトリ）の設定ファイルに書き込まないためのセキュリティ上の配慮。
    it('honors an explicit persist scope and falls back for untrusted workspaces', async () => {
      const trusted = createFakeSettings({ isTrusted: true });
      await applyModelSelection({
        config: resolvedConfig({
          switchModel: (async () => {}) as Config['switchModel'],
        }),
        settings: trusted.settings,
        entries: [modelRow({ id: 'm2' })],
        mode: 'primary',
        selectionKey: buildModelSelectionKey(String(AuthType.USE_OPENAI), 'm2'),
        persistScope: 'workspace',
      });
      expect(
        trusted.written.every(
          (write) => write.scope === SettingScope.Workspace,
        ),
      ).toBe(true);

      const untrusted = createFakeSettings({ isTrusted: false });
      await applyModelSelection({
        config: resolvedConfig({
          switchModel: (async () => {}) as Config['switchModel'],
        }),
        settings: untrusted.settings,
        entries: [modelRow({ id: 'm2' })],
        mode: 'primary',
        selectionKey: buildModelSelectionKey(String(AuthType.USE_OPENAI), 'm2'),
        persistScope: 'workspace',
      });
      expect(
        untrusted.written.every((write) => write.scope === SettingScope.User),
      ).toBe(true);
    });

    // 【補足】提供終了した QWEN_OAUTH のモデルを選ぶと、切り替えも保存もせずにエラーを返すことを確認。
    it('blocks discontinued qwen-oauth selections without switching', async () => {
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({ id: 'old-model', authType: AuthType.QWEN_OAUTH }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'primary',
        selectionKey: entries[0].key,
      });

      expect(switchModel).not.toHaveBeenCalled();
      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('discontinued');
      }
    });

    // 【補足】実行時モデルの選択キー（$runtime|<認証方式>|<モデル>）は、一覧に行が無くても
    // そのまま switchModel にモデル指定として渡されることを確認。
    it('passes runtime snapshot ids straight to switchModel', async () => {
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings } = createFakeSettings();
      const snapshotId = `$runtime|${AuthType.USE_OPENAI}|rt-model`;

      const outcome = await applyModelSelection({
        config,
        settings,
        entries: [],
        mode: 'primary',
        selectionKey: snapshotId,
      });

      expect(outcome.ok).toBe(true);
      expect(switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        snapshotId,
        expect.objectContaining({ baseUrl: undefined }),
      );
    });
  });

  // 【補足】メイン以外の補助モデル（fast / vision / compaction / image / voice）の選択。
  // これらは switchModel を呼ばず、専用 setter でランタイムに反映し、専用キー（fastModel など）へ保存する。
  // 保存値は "認証方式:モデルID" 形式のセレクターで、同じ ID が複数エンドポイントにある場合は
  // "\0"（NUL 文字）区切りで baseUrl を付けて区別する（disambiguator: 曖昧さ回避子）。
  describe('mode-specific selections', () => {
    // 【補足】fast モデル選択で setFastModel と fastModel キーへの保存が行われ、メインモデルは変わらないことを確認。
    it('fast mode writes fastModel and syncs Config.setFastModel', async () => {
      const setFastModel = vi.fn();
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'fast1' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[0].key,
      });

      expect(setFastModel).toHaveBeenCalledWith('openai:fast1');
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'fastModel',
        value: 'openai:fast1',
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toContain('Fast Model: openai:fast1');
      }
    });

    // 【補足】同じ ID が 2 つのエンドポイントにある場合、選んだ方の baseUrl を "\0" 付きで保存することを確認（Issue #12760）。
    // ユーザー向けメッセージには内部区切りの "\0" を出さないことも検証している。
    it('fast mode keeps the endpoint disambiguator in the persisted selector (#12760)', async () => {
      const setFastModel = vi.fn();
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({ id: 'shared-fast', baseUrl: 'https://a.example/v1' }),
        modelRow({ id: 'shared-fast', baseUrl: 'https://b.example/v1' }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[1].key,
      });

      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://b.example/v1',
      );
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'fastModel',
        value: 'openai:shared-fast\0https://b.example/v1',
      });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toContain('Fast Model: openai:shared-fast');
        expect(outcome.message).not.toContain('\0');
      }
    });

    // 【補足】baseUrl に認証情報（user:token@）が含まれる場合、共有されうるワークスペース設定には
    // baseUrl を保存せず、素のセレクターだけを書く。秘密情報の漏えい防止のため。
    // ただし現在のセッション内（メモリ上）では選んだエンドポイントを使い続ける。
    it('fast mode keeps a credential endpoint out of workspace-scope settings', async () => {
      const setFastModel = vi.fn();
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({
          id: 'shared-fast',
          baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
        }),
        modelRow({ id: 'shared-fast', baseUrl: 'https://b.example/v1' }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[0].key,
        persistScope: 'workspace',
      });

      // 共有可能な .qwen/settings.json には、エンドポイントなしの素のセレクターだけが書かれる。
      // The shareable .qwen/settings.json only gets the bare selector.
      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'openai:shared-fast',
      });
      expect(
        written.find((write) => write.key === 'fastModel')?.value,
      ).not.toContain('\0');
      // このセッションのメモリ上の固定指定（pin）は、引き続きユーザーが選んだ行に紐づいている。
      // This session's in-memory pin still binds the row the user picked.
      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toBe(
          'Fast Model: openai:shared-fast (this project) (endpoint not saved: project settings are shared)',
        );
      }
    });

    // 【補足】認証情報を含まない公開 URL なら、ワークスペース設定にもエンドポイント付きで保存してよいことを確認。
    it('fast mode keeps a public endpoint disambiguator in workspace-scope settings', async () => {
      const config = resolvedConfig({
        setFastModel: vi.fn() as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({ id: 'shared-fast', baseUrl: 'https://a.example/v1' }),
        modelRow({ id: 'shared-fast', baseUrl: 'https://b.example/v1' }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[1].key,
        persistScope: 'workspace',
      });

      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'openai:shared-fast\0https://b.example/v1',
      });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toBe(
          'Fast Model: openai:shared-fast (this project)',
        );
      }
    });

    // 【補足】クエリ文字列に秘密情報（?key=...）を含む URL も、ワークスペース設定へは保存しないことを確認。
    it('fast mode keeps a query-secret endpoint out of workspace-scope settings', async () => {
      const config = resolvedConfig({
        setFastModel: vi.fn() as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({
          id: 'shared-fast',
          baseUrl: 'https://gw.example/v1?key=sk-1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[0].key,
        persistScope: 'workspace',
      });

      // Fail closed: the userinfo-stripping predicate alone would call this URL
      // clean and copy the query secret into the shared file.
      // 安全側に倒す（fail closed）: userinfo（user:pass@）を除去するだけの判定では、この URL を
      // 「安全」とみなしてしまい、クエリ内の秘密情報を共有ファイルへコピーしてしまう。
      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'fastModel',
        value: 'openai:shared-fast',
      });
      expect(outcome.ok).toBe(true);
    });

    // 【補足】個人用の user スコープなら、認証情報入りの URL もそのまま（1 バイトも変えずに）保存することを確認。
    it('fast mode keeps a credential endpoint byte-identical at user scope', async () => {
      const setFastModel = vi.fn();
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'shared-fast',
          baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'fast',
        selectionKey: entries[0].key,
        persistScope: 'user',
      });

      // Config.pinnedAuxEndpoint resolves the pin by exact compare, so the
      // private user file keeps the suffix untouched.
      // Config.pinnedAuxEndpoint は完全一致比較で固定指定を解決するため、
      // 個人用の user 設定ファイルでは接尾辞（エンドポイント部分）を手を加えずに保持する。
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'fastModel',
        value: 'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      });
      expect(setFastModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toBe('Fast Model: openai:shared-fast (global)');
      }
    });

    // 【補足】compaction（会話履歴の圧縮に使うモデル）でも fast と同じ秘密情報保護ルールが適用されることを確認。
    it('compaction mode keeps a credential endpoint out of workspace-scope settings', async () => {
      const setCompactionModel = vi.fn();
      const config = resolvedConfig({
        setCompactionModel: setCompactionModel as Config['setCompactionModel'],
      });
      const { settings, written } = createFakeSettings({ isTrusted: true });
      const entries = [
        modelRow({
          id: 'shared-fast',
          baseUrl: 'https://user:tok3n@proxy.corp.example/v1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'compaction',
        selectionKey: entries[0].key,
        persistScope: 'workspace',
      });

      expect(written).toContainEqual({
        scope: SettingScope.Workspace,
        key: 'compactionModel',
        value: 'openai:shared-fast',
      });
      expect(setCompactionModel).toHaveBeenCalledWith(
        'openai:shared-fast\0https://user:tok3n@proxy.corp.example/v1',
      );
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.message).toBe(
          'Compaction Model: openai:shared-fast (this project) (endpoint not saved: project settings are shared)',
        );
      }
    });

    // 【補足】vision（画像理解）モデル選択で setVisionModel と visionModel キーへの保存が行われることを確認。
    it('vision mode writes visionModel and syncs Config.setVisionModel', async () => {
      const setVisionModel = vi.fn();
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setVisionModel: setVisionModel as Config['setVisionModel'],
        isCurrentPrimaryModel: (() => false) as Config['isCurrentPrimaryModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'qv',
          baseUrl: 'https://v.example',
          modalities: { image: true },
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'vision',
        selectionKey: entries[0].key,
      });

      expect(setVisionModel).toHaveBeenCalledWith(
        'openai:qv\0https://v.example',
      );
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'visionModel',
        value: 'openai:qv\0https://v.example',
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
    });

    // 【補足】現在のメインモデルを vision モデルに指定することは拒否されることを確認（無意味な重複設定の防止）。
    it('vision mode rejects pinning the current primary model', async () => {
      const setVisionModel = vi.fn();
      const config = resolvedConfig({
        setVisionModel: setVisionModel as Config['setVisionModel'],
        isCurrentPrimaryModel: (() => true) as Config['isCurrentPrimaryModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'qv' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'vision',
        selectionKey: entries[0].key,
      });

      expect(setVisionModel).not.toHaveBeenCalled();
      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('current primary model');
      }
    });

    // 【補足】compaction モデル選択で setCompactionModel と compactionModel キーへの保存が行われることを確認。
    it('compaction mode writes compactionModel and syncs Config.setCompactionModel', async () => {
      const setCompactionModel = vi.fn();
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setCompactionModel: setCompactionModel as Config['setCompactionModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'compact1' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'compaction',
        selectionKey: entries[0].key,
      });

      expect(setCompactionModel).toHaveBeenCalledWith('openai:compact1');
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'compactionModel',
        value: 'openai:compact1',
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
    });

    // 【補足】画像生成モデルは resolveImageGenerationModel で解決できることを確認した上で setImageModel を呼び、
    // その後 imageModel キーへ保存することを確認。
    it('image mode applies the runtime image model before persisting imageModel', async () => {
      const setImageModel = vi.fn(async () => {});
      const switchModel = vi.fn(async () => {});
      const baseUrl = 'https://img.example/v1';
      const selector = `openai:img-gen\0${baseUrl}`;
      const config = resolvedConfig({
        setImageModel: setImageModel as Config['setImageModel'],
        resolveImageGenerationModel: ((candidate: string) =>
          candidate === selector
            ? { model: 'img-gen', baseUrl, apiKeyEnv: 'IMG_KEY' }
            : undefined) as Config['resolveImageGenerationModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'img-gen', baseUrl, imageOnly: true })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'image',
        selectionKey: entries[0].key,
      });

      expect(setImageModel).toHaveBeenCalledWith(selector);
      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'imageModel',
        value: selector,
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
    });

    // 【補足】解決できない（有効な HTTPS baseUrl が無いなど）画像モデルは拒否し、何も保存しないことを確認。
    it('image mode rejects models the runtime cannot resolve', async () => {
      const setImageModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setImageModel: setImageModel as Config['setImageModel'],
        resolveImageGenerationModel: (() =>
          undefined) as Config['resolveImageGenerationModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'img-gen', imageOnly: true })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'image',
        selectionKey: entries[0].key,
      });

      expect(setImageModel).not.toHaveBeenCalled();
      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('valid HTTPS baseUrl');
      }
    });

    // 【補足】音声入力用の ASR（自動音声認識）モデルを選ぶと voiceModel キーにモデル ID が保存され、
    // メインモデルや fast モデルには影響しないことを確認。
    it('voice mode writes voiceModel for a selectable ASR model', async () => {
      const setFastModel = vi.fn();
      const switchModel = vi.fn(async () => {});
      const config = resolvedConfig({
        setFastModel: setFastModel as Config['setFastModel'],
        switchModel: switchModel as Config['switchModel'],
      });
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'qwen3-asr-flash',
          baseUrl: 'https://asr.example/v1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'voice',
        selectionKey: entries[0].key,
      });

      expect(written).toContainEqual({
        scope: SettingScope.User,
        key: 'voiceModel',
        value: 'qwen3-asr-flash',
      });
      expect(
        written.find((write) => write.key === 'model.name'),
      ).toBeUndefined();
      expect(switchModel).not.toHaveBeenCalled();
      expect(setFastModel).not.toHaveBeenCalled();
      expect(outcome.ok).toBe(true);
    });

    // 【補足】文字起こし（transcription）に対応しないモデルは voice モデルに選べないことを確認。
    it('voice mode rejects models without transcription support', async () => {
      const config = resolvedConfig({});
      const { settings, written } = createFakeSettings();
      const entries = [modelRow({ id: 'qwen3-coder' })];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'voice',
        selectionKey: entries[0].key,
      });

      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('cannot be used for transcription');
      }
    });

    // 【補足】voiceModel はモデル ID だけで保存するため、同じ ID が複数プロバイダーにあると特定できず拒否されることを確認。
    it('voice mode rejects duplicate model ids across providers', async () => {
      const config = resolvedConfig({});
      const { settings, written } = createFakeSettings();
      const entries = [
        modelRow({
          id: 'qwen3-asr-flash',
          baseUrl: 'https://asr-one.example/v1',
        }),
        modelRow({
          id: 'qwen3-asr-flash',
          baseUrl: 'https://asr-two.example/v1',
        }),
      ];

      const outcome = await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'voice',
        selectionKey: entries[0].key,
      });

      expect(written).toEqual([]);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('configured more than once');
      }
    });
  });
});

// 【補足】テーマ選択ダイアログの結果反映（applyThemeSelection）を検証する。ink 版 useThemeCommand と同等の挙動。
// themeManager はアプリ全体で共有されるシングルトンなので、vi.spyOn で一時的に差し替え、
// afterEach の vi.restoreAllMocks() で元に戻してテスト間の影響を防いでいる。
describe('applyThemeSelection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】テーマ未選択（Esc でキャンセル等）は何も書かず、空オブジェクトを返すことを確認。
  it('cancels silently for an undefined theme', () => {
    const { settings, written } = createFakeSettings();
    expect(applyThemeSelection(settings, undefined, SettingScope.User)).toEqual(
      {},
    );
    expect(written).toEqual([]);
  });

  // 【補足】有効なテーマは ui.theme に保存され、themeManager.setActiveTheme で即座に画面へ適用されることを確認。
  it('persists and applies a valid theme', () => {
    const setActiveTheme = vi
      .spyOn(themeManager, 'setActiveTheme')
      .mockReturnValue(true);
    const { settings, written } = createFakeSettings();
    const result = applyThemeSelection(settings, 'Default', SettingScope.User);
    expect(result).toEqual({ applied: 'Default' });
    expect(written).toContainEqual({
      scope: SettingScope.User,
      key: 'ui.theme',
      value: 'Default',
    });
    expect(setActiveTheme).toHaveBeenCalledWith('Default');
  });

  // 【補足】設定ファイルに定義されたカスタムテーマは、まず loadCustomThemes で読み込まれてから適用されることを確認。
  it('applies a scope-local custom theme', () => {
    const setActiveTheme = vi
      .spyOn(themeManager, 'setActiveTheme')
      .mockReturnValue(true);
    const loadCustomThemes = vi
      .spyOn(themeManager, 'loadCustomThemes')
      .mockImplementation(() => {});
    const { settings } = createFakeSettings({
      user: {
        ui: { customThemes: { mytheme: { name: 'mytheme' } } },
      } as unknown as Settings,
    });
    const result = applyThemeSelection(settings, 'mytheme', SettingScope.User);
    expect(result).toEqual({ applied: 'mytheme' });
    expect(loadCustomThemes).toHaveBeenCalled();
    expect(setActiveTheme).toHaveBeenCalledWith('mytheme');
  });

  // 【補足】存在しないテーマ名は適用されず、テーマ名入りのエラーメッセージを返すことを確認。
  it('rejects themes unknown to the selected scope', () => {
    vi.spyOn(themeManager, 'setActiveTheme').mockReturnValue(false);
    const { settings } = createFakeSettings();
    const result = applyThemeSelection(
      settings,
      'no-such-theme',
      SettingScope.User,
    );
    expect(result.applied).toBeUndefined();
    expect(result.error).toContain('no-such-theme');
  });
});

// 【補足】権限ダイアログ（/permissions）向けのデータ取得とルール追加・削除を検証する。
// 権限ルールは「Bash(git *)」のような形式で、ツール実行を allow（許可）/ deny（拒否）する設定。
// PermissionManager（実行時のルール管理）とワークスペースのディレクトリ一覧をスタブにしている。
describe('permissions data and mutations', () => {
  const addPersistentRule = vi.fn();
  const removePersistentRule = vi.fn();
  const config = stubConfig({
    getPermissionManager: (() => ({
      listRules: () => [
        {
          rule: { raw: 'Bash(git *)', toolName: 'Bash' },
          type: 'allow',
          scope: 'user',
        },
        {
          rule: { raw: 'Write', toolName: 'Write' },
          type: 'deny',
          scope: 'session',
        },
      ],
      addPersistentRule,
      removePersistentRule,
    })) as unknown as Config['getPermissionManager'],
    getWorkspaceContext: (() => ({
      getDirectories: () => ['/workspace/a'],
      getInitialDirectories: () => ['/workspace/a'],
    })) as unknown as Config['getWorkspaceContext'],
  } as Partial<Config>);

  // 【補足】モック関数はこの describe 内で共有しているため、呼び出し履歴をテストごとにリセットする。
  afterEach(() => {
    addPersistentRule.mockClear();
    removePersistentRule.mockClear();
  });

  // 【補足】PermissionManager のルール（ネストした rule.raw など）を、ダイアログ表示用の平らな形に変換できることを確認。
  it('maps PermissionManager rules and workspace directories', () => {
    const data = buildPermissionsData(config);
    expect(data.rules).toEqual([
      { raw: 'Bash(git *)', toolName: 'Bash', type: 'allow', scope: 'user' },
      { raw: 'Write', toolName: 'Write', type: 'deny', scope: 'session' },
    ]);
    expect(data.directories).toEqual(['/workspace/a']);
    expect(data.initialDirectories).toEqual(['/workspace/a']);
  });

  // 【補足】ルール追加は「実行時のマネージャーへの反映」と「選んだスコープの設定ファイルへの保存」の両方を行うことを確認。
  it('adds a rule to the manager and persists it to the chosen scope', () => {
    const { settings, written } = createFakeSettings();
    addPermissionRule(
      config,
      settings,
      'Read(./src/**)',
      'allow',
      SettingScope.Workspace,
    );
    expect(addPersistentRule).toHaveBeenCalledWith('Read(./src/**)', 'allow');
    expect(written).toContainEqual({
      scope: SettingScope.Workspace,
      key: 'permissions.allow',
      value: ['Read(./src/**)'],
    });
  });

  // 【補足】既に存在するルールを追加しても、設定を書き換えない（重複させない）ことを確認。
  it('does not duplicate an already-present rule', () => {
    const { settings, written } = createFakeSettings({
      user: { permissions: { allow: ['Bash(git *)'] } } as Settings,
    });
    // 実装が読むマージ後のビュー（merged）にも既存ルールを反映しておく。
    // Reflect the existing rule in the merged view the code reads.
    (settings.merged as Record<string, unknown>)['permissions'] = {
      allow: ['Bash(git *)'],
    };
    addPermissionRule(
      config,
      settings,
      'Bash(git *)',
      'allow',
      SettingScope.User,
    );
    expect(written).toEqual([]);
  });

  // 【補足】ルール削除は、マネージャーから外し、そのルールを保存しているスコープ（ここでは user）からも取り除くことを確認。
  it('deletes a rule from the manager and the persisting scope', () => {
    const { settings, written } = createFakeSettings({
      user: { permissions: { allow: ['Bash(git *)'] } } as Settings,
    });
    deletePermissionRule(config, settings, 'Bash(git *)', 'allow');
    expect(removePersistentRule).toHaveBeenCalledWith('Bash(git *)', 'allow');
    expect(written).toContainEqual({
      scope: SettingScope.User,
      key: 'permissions.allow',
      value: [],
    });
  });
});

// 【補足】MCP（Model Context Protocol: 外部ツールサーバーを LLM に接続する仕組み）ダイアログと
// 拡張機能（extension）ダイアログに渡す一覧データの組み立てを検証する。
// Config のスタブには、MCP サーバー設定・ツール/プロンプト/リソースのレジストリ（登録簿）を持たせている。
describe('mcp and extension feeds', () => {
  const config = stubConfig({
    getMcpServers: (() => ({
      docs: { command: 'npx docs-mcp', scope: 'project' },
      legacy: {},
    })) as unknown as Config['getMcpServers'],
    getToolRegistry: (() => ({
      getAllTools: () => [
        { serverName: 'docs', name: 'search', description: 'Search docs' },
        { serverName: 'docs', name: 'broken' },
        {
          serverName: 'docs',
          name: 'annotated',
          description: 'Annotated',
          annotations: { readOnlyHint: true },
        },
        { serverName: 'other', name: 'unrelated' },
      ],
    })) as unknown as Config['getToolRegistry'],
    getPromptRegistry: (() => ({
      getAllPrompts: () => [],
    })) as unknown as Config['getPromptRegistry'],
    getResourceRegistry: (() => ({
      getResourcesByServer: () => [],
    })) as unknown as Config['getResourceRegistry'],
    isMcpServerDisabled: ((name: string) =>
      name === 'legacy') as Config['isMcpServerDisabled'],
  } as Partial<Config>);

  // 【補足】サーバー一覧に、提供元（project/user）、ツール数、説明の無い無効ツール数、無効化状態などが入ることを確認。
  // scope 指定の無いサーバー（legacy）は user 扱いになる。toMatchObject は指定プロパティだけの部分一致比較。
  it('builds the MCP server inventory from config + registries', () => {
    const servers = buildMcpServers(config);
    expect(servers).toHaveLength(2);
    const docs = servers.find((server) => server.name === 'docs');
    expect(docs).toMatchObject({
      source: 'project',
      toolCount: 3,
      invalidToolCount: 1,
      isDisabled: false,
      command: 'npx docs-mcp',
    });
    expect(docs?.status).toBeTruthy();
    const legacy = servers.find((server) => server.name === 'legacy');
    expect(legacy).toMatchObject({ source: 'user', isDisabled: true });
  });

  // 【補足】指定サーバーのツールだけを抽出し、説明が無いツールは isValid:false と理由付きになることを確認。
  // annotations（readOnlyHint など、ツールの性質を示すメタ情報）も引き継がれる。
  it('feeds the tool list with validity, invalidReason and annotations', () => {
    const tools = getMcpServerTools(config, 'docs');
    expect(tools).toEqual([
      { name: 'search', description: 'Search docs', isValid: true },
      {
        name: 'broken',
        isValid: false,
        invalidReason: 'missing description',
      },
      {
        name: 'annotated',
        description: 'Annotated',
        annotations: { readOnlyHint: true },
        isValid: true,
      },
    ]);
  });

  // 【補足】読み込み済み拡張機能から、名前・パス・有効状態を持つ表示行が作られることを確認。
  it('builds extension rows from the loaded extensions', () => {
    const rows = buildExtensionRows(
      stubConfig({
        getExtensions: (() => [
          { name: 'ext-one', path: '/x/ext-one', isActive: true },
          { name: 'ext-two', path: '/x/ext-two', isActive: false },
        ]) as unknown as Config['getExtensions'],
      } as Partial<Config>),
    );
    expect(rows).toMatchObject([
      { key: 'ext-one', label: 'ext-one', meta: '/x/ext-one', enabled: true },
      { key: 'ext-two', label: 'ext-two', meta: '/x/ext-two', enabled: false },
    ]);
  });

  // 【補足】拡張機能マネージャーがあれば、お気に入り・スコープ・バージョン・入手元・同梱物（MCP/スキル/ワークフロー数）を
  // 行に付け加えることを確認。同梱物が無ければ 'None' と表示される。
  it('enriches extension rows with favorites, scopes and components', () => {
    const manager = {
      getFavorites: () => ['fav-ext'],
      getExtensionScopes: () => ({ 'proj-ext': 'project' }),
    };
    const rows = buildExtensionRows(
      stubConfig({
        getExtensionManager: (() =>
          manager) as unknown as Config['getExtensionManager'],
        getExtensions: (() => [
          {
            name: 'fav-ext',
            path: '/x/fav',
            isActive: true,
            version: '1.2.3',
            installMetadata: {
              source: 'https://github.com/a/b',
              originSource: 'GitHub',
            },
            mcpServers: { a: {}, b: {} },
            skills: [{}],
            workflows: [{}, {}],
          },
          {
            name: 'proj-ext',
            path: '/x/proj',
            isActive: false,
          },
        ]) as unknown as Config['getExtensions'],
      } as Partial<Config>),
    );
    expect(rows[0]).toMatchObject({
      favorite: true,
      scope: 'user',
      version: '1.2.3',
      source: 'https://github.com/a/b',
      origin: 'GitHub',
      components: '2 MCP · 1 Skills · 2 Workflows',
    });
    expect(rows[1]).toMatchObject({
      favorite: false,
      scope: 'project',
      components: 'None',
    });
  });

  // 【補足】MCP リソース（サーバーが公開するファイル等のデータ）を、指定サーバー分だけ返すことを確認。
  it('feeds the resource list for one server', () => {
    const config = stubConfig({
      getResourceRegistry: (() => ({
        getResourcesByServer: (name: string) =>
          name === 'docs'
            ? [{ uri: 'file:///a.md', name: 'a', title: 'Doc A' }]
            : [],
      })) as unknown as Config['getResourceRegistry'],
    } as Partial<Config>);
    expect(getMcpServerResources(config, 'docs')).toEqual([
      { uri: 'file:///a.md', name: 'a', title: 'Doc A' },
    ]);
    expect(getMcpServerResources(config, 'other')).toEqual([]);
  });
});

// 【補足】MCP サーバー一覧に OAuth 認証の状態を付け加える処理（enrichMcpOAuthState）を検証する。
// トークン保存先（MCPOAuthTokenStorage）は本物のクラスのプロトタイプを vi.spyOn で差し替え、
// 実際のファイルやキーチェーンにはアクセスしない。
describe('MCP OAuth enrichment (real token state)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function serverInfo(name: string): McpServerInfo {
    return {
      name,
      status: MCPServerStatus.DISCONNECTED,
      source: 'user',
      toolCount: 0,
      invalidToolCount: 0,
      promptCount: 0,
      resourceCount: 0,
      isDisabled: false,
      hasOAuthTokens: false,
      requiresAuth: false,
    };
  }

  // 【補足】3 パターンを確認:
  //   1. OAuth 有効 + トークンあり → hasOAuthTokens:true, requiresAuth:false
  //   2. OAuth 有効 + トークンなし → requiresAuth:true（ダイアログで「認証が必要」と表示される）
  //   3. OAuth 設定なし → どちらも false
  // `await import(...)` は動的 import。ここではモック適用後の同じモジュールインスタンスを取り出すために使っている。
  it('reads hasOAuthTokens from the token storage and derives requiresAuth', async () => {
    const { MCPOAuthTokenStorage } = await import('@qwen-code/qwen-code-core');
    vi.spyOn(
      MCPOAuthTokenStorage.prototype,
      'getCredentials',
    ).mockImplementation(async (name: string) =>
      name === 'with-token' ? ({} as never) : null,
    );
    const config = stubConfig({
      getMcpServers: (() => ({
        'with-token': { oauth: { enabled: true } },
        'no-token-oauth': { oauth: { enabled: true } },
        plain: {},
      })) as unknown as Config['getMcpServers'],
    } as Partial<Config>);
    const enriched = await enrichMcpOAuthState(config, [
      serverInfo('with-token'),
      serverInfo('no-token-oauth'),
      serverInfo('plain'),
    ]);
    expect(enriched[0]).toMatchObject({
      hasOAuthTokens: true,
      requiresAuth: false,
    });
    expect(enriched[1]).toMatchObject({
      hasOAuthTokens: false,
      requiresAuth: true,
    });
    expect(enriched[2]).toMatchObject({
      hasOAuthTokens: false,
      requiresAuth: false,
    });
  });

  // 【補足】プロジェクト設定由来の MCP サーバーは、ユーザーの承認が必要（gated）なので承認状態（approvalState）を持ち、
  // ユーザー設定のサーバーは承認不要なので approvalState が付かないことを確認。
  // 'pending' という値は、下の vi.mock で mcpApprovals.js をモックしていることによる。
  it('carries approvalState for gated scopes, unset otherwise', async () => {
    const { MCPOAuthTokenStorage } = await import('@qwen-code/qwen-code-core');
    vi.spyOn(
      MCPOAuthTokenStorage.prototype,
      'getCredentials',
    ).mockResolvedValue(null);
    const config = stubConfig({
      getMcpServers: (() => ({
        'gated-srv': { scope: 'project' },
        'user-srv': {},
      })) as unknown as Config['getMcpServers'],
      getWorkingDir: (() => '/proj') as Config['getWorkingDir'],
    } as Partial<Config>);
    const enriched = await enrichMcpOAuthState(config, [
      serverInfo('gated-srv'),
      serverInfo('user-srv'),
    ]);
    expect(enriched[0].approvalState).toBe('pending');
    expect(enriched[1].approvalState).toBeUndefined();
  });
});

// 【補足】MCP サーバーの承認状態ストアのモック。常に 'pending'（承認待ち）を返す。
// vi.mock はファイルのどこに書いても先頭へ巻き上げられるため、上の describe でも有効になる。
// 承認状態は、他人が用意したプロジェクトの MCP サーバーを勝手に起動しないためのセキュリティ機構。
vi.mock('../../config/mcpApprovals.js', () => ({
  loadMcpApprovals: () => ({
    setState: vi.fn(),
    getState: vi.fn(() => 'pending'),
  }),
}));

// 【補足】MCP ダイアログでの操作（再接続・無効化/有効化・認証・認証解除）が、
// ツールレジストリや設定に正しく反映されることを検証する。
describe('applyMcpServerAction (real server actions)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function serverInfo(overrides: Partial<McpServerInfo>): McpServerInfo {
    return {
      name: 'srv',
      status: MCPServerStatus.DISCONNECTED,
      source: 'user',
      toolCount: 0,
      invalidToolCount: 0,
      promptCount: 0,
      resourceCount: 0,
      isDisabled: false,
      hasOAuthTokens: false,
      requiresAuth: false,
      ...overrides,
    };
  }

  // 【補足】再接続はツールの再検出（discoverToolsForServer）として実装されていることを確認。
  it('reconnect rediscovers the server tools', async () => {
    const discoverToolsForServer = vi.fn(async () => {});
    const config = stubConfig({
      getToolRegistry: (() => ({
        discoverToolsForServer,
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({}),
      'reconnect',
    );
    expect(discoverToolsForServer).toHaveBeenCalledWith('srv');
    expect(result.changed).toBe(true);
  });

  // 【補足】無効化は、設定の除外リスト mcp.excluded にサーバー名を追加し（次回起動時にも効くよう永続化）、
  // 実行中のサーバーも停止することを確認。
  it('disable writes mcp.excluded to the user scope and disables the server', async () => {
    const disableMcpServer = vi.fn(async () => {});
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {},
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        disableMcpServer,
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings, written } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({}),
      'toggle-disable',
    );
    expect(disableMcpServer).toHaveBeenCalledWith('srv');
    expect(written).toContainEqual({
      scope: SettingScope.User,
      key: 'mcp.excluded',
      value: ['srv'],
    });
    expect(result.message).toContain('Disabled');
  });

  // 【補足】プロジェクト由来のサーバーの無効化は、ワークスペース設定（.qwen/settings.json）に保存されることを確認。
  it('project-scoped servers disable into the workspace scope', async () => {
    const disableMcpServer = vi.fn(async () => {});
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: { scope: 'project' },
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        disableMcpServer,
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings, written } = createFakeSettings();
    await applyMcpServerAction(
      config,
      settings,
      serverInfo({ source: 'project' }),
      'toggle-disable',
    );
    expect(
      written.some(
        (w) => w.scope === SettingScope.Workspace && w.key === 'mcp.excluded',
      ),
    ).toBe(true);
  });

  // 【補足】有効化は、除外リストからサーバー名を取り除いて保存し、Config の実行時除外リストも更新し、ツールを再検出することを確認。
  it('enable removes the exclusion and rediscovers', async () => {
    const discoverToolsForServer = vi.fn(async () => {});
    const setExcludedMcpServers = vi.fn();
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {},
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        discoverToolsForServer,
      })) as unknown as Config['getToolRegistry'],
      getExcludedMcpServers: (() => [
        'srv',
      ]) as unknown as Config['getExcludedMcpServers'],
      setExcludedMcpServers,
    } as Partial<Config>);
    const { settings, written } = createFakeSettings({
      user: { mcp: { excluded: ['srv'] } } as Settings,
    });
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({ isDisabled: true }),
      'toggle-disable',
    );
    expect(discoverToolsForServer).toHaveBeenCalledWith('srv');
    expect(setExcludedMcpServers).toHaveBeenCalledWith([]);
    expect(
      written.some(
        (w) => w.key === 'mcp.excluded' && (w.value as string[]).length === 0,
      ),
    ).toBe(true);
    expect(result.message).toContain('Enabled');
  });

  // 【補足】認証解除は、保存済み OAuth トークンを削除し、サーバーとの接続を切ることを確認。
  it('clear-auth deletes stored tokens and disconnects', async () => {
    const { MCPOAuthTokenStorage } = await import('@qwen-code/qwen-code-core');
    const deleteCredentials = vi
      .spyOn(MCPOAuthTokenStorage.prototype, 'deleteCredentials')
      .mockResolvedValue(undefined);
    const disconnectServer = vi.fn(async () => {});
    const config = stubConfig({
      getToolRegistry: (() => ({
        disconnectServer,
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({ hasOAuthTokens: true }),
      'clear-auth',
    );
    expect(deleteCredentials).toHaveBeenCalledWith('srv');
    expect(disconnectServer).toHaveBeenCalledWith('srv');
    expect(result.changed).toBe(true);
  });

  // 【補足】OAuth 認証時の接続先 URL は、Streamable HTTP の httpUrl があればそれを、無ければ SSE の url を使うことを確認。
  // OAuth 設定の無いサーバーには { enabled: false } が渡される。EventEmitter は認証の進行状況通知用。
  it('authenticate passes httpUrl ahead of the SSE url', async () => {
    const { MCPOAuthProvider } = await import('@qwen-code/qwen-code-core');
    const authenticate = vi
      .spyOn(MCPOAuthProvider.prototype, 'authenticate')
      .mockResolvedValue({} as OAuthToken);
    const config = stubConfig({
      getMcpServers: (() => ({
        srv: {
          oauth: { enabled: true },
          httpUrl: 'https://mcp.example/mcp',
          url: 'https://mcp.example/sse',
        },
        'sse-only': { url: 'https://mcp.example/sse' },
      })) as unknown as Config['getMcpServers'],
      getToolRegistry: (() => ({
        discoverToolsForServer: vi.fn(async () => {}),
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    await applyMcpServerAction(
      config,
      settings,
      serverInfo({ name: 'srv', hasOAuthTokens: true }),
      'authenticate',
    );
    expect(authenticate).toHaveBeenCalledWith(
      'srv',
      { enabled: true },
      'https://mcp.example/mcp',
      expect.any(EventEmitter),
    );
    await applyMcpServerAction(
      config,
      settings,
      serverInfo({ name: 'sse-only' }),
      'authenticate',
    );
    expect(authenticate).toHaveBeenLastCalledWith(
      'sse-only',
      { enabled: false },
      'https://mcp.example/sse',
      expect.any(EventEmitter),
    );
  });

  // 【補足】操作が失敗しても例外を投げず、エラー内容をメッセージとして返すことを確認（ダイアログを落とさないため）。
  it('reports failures instead of throwing', async () => {
    const config = stubConfig({
      getToolRegistry: (() => ({
        discoverToolsForServer: async () => {
          throw new Error('boom');
        },
      })) as unknown as Config['getToolRegistry'],
    } as Partial<Config>);
    const { settings } = createFakeSettings();
    const result = await applyMcpServerAction(
      config,
      settings,
      serverInfo({}),
      'reconnect',
    );
    expect(result.message).toContain('boom');
  });
});

// 【補足】/model ダイアログを開いたとき、どの行にカーソルを合わせておくか（現在使用中のモデルの行）を決める処理を検証する。
// 優先順位: 実行時モデルのスナップショット ID → 認証方式+モデル ID+baseUrl の完全一致 → 同じモデル ID の行 → 見つからなければ undefined。
describe('computeModelDialogInitialKey (/model opens on the current model)', () => {
  function entry(overrides: Partial<OpenTuiModelEntry>): OpenTuiModelEntry {
    return {
      key: overrides.key ?? 'key',
      value: overrides.key ?? 'key',
      authType: 'api_key',
      label: overrides.label ?? 'Model',
      modelId: overrides.modelId ?? overrides.model?.id ?? 'model',
      ...overrides,
    } as OpenTuiModelEntry;
  }

  const baseEntries = [
    entry({
      key: buildModelSelectionKey(
        AuthType.USE_OPENAI,
        'm1',
        'https://provider.example',
      ),
      authType: AuthType.USE_OPENAI,
      modelId: 'm1',
    }),
    entry({
      key: buildModelSelectionKey(AuthType.USE_OPENAI, 'm2'),
      authType: AuthType.USE_OPENAI,
      modelId: 'm2',
    }),
  ];

  // 【補足】認証方式・モデル ID・baseUrl がすべて一致する行が選ばれることを確認。
  it('highlights the exact current auth/model/baseUrl row in primary mode', () => {
    const { settings } = createFakeSettings();
    const key = computeModelDialogInitialKey({
      config: stubConfig({
        getModel: () => 'm1',
        getAuthType: () => AuthType.USE_OPENAI,
        getContentGeneratorConfig: (() => ({
          baseUrl: 'https://provider.example',
        })) as Config['getContentGeneratorConfig'],
      } as Partial<Config>),
      settings,
      entries: baseEntries,
      mode: 'primary',
    });
    expect(key).toBe(baseEntries[0].key);
  });

  // 【補足】baseUrl が変わっていて完全一致しない場合でも、同じモデル ID の行にフォールバックすることを確認。
  it('falls back to the same-id row when the baseUrl drifted', () => {
    const { settings } = createFakeSettings();
    const key = computeModelDialogInitialKey({
      config: stubConfig({
        getModel: () => 'm2',
        getAuthType: () => AuthType.USE_OPENAI,
        getContentGeneratorConfig: (() => ({
          baseUrl: 'https://moved.example',
        })) as Config['getContentGeneratorConfig'],
      } as Partial<Config>),
      settings,
      entries: baseEntries,
      mode: 'primary',
    });
    expect(key).toBe(baseEntries[1].key);
  });

  // 【補足】実行時モデルが有効な場合、getModel の値より実行時スナップショット ID の行を優先することを確認。
  it('prefers the active runtime snapshot id when present', () => {
    const { settings } = createFakeSettings();
    const snapshotEntry = entry({ key: '$runtime|api_key|m1', modelId: 'm1' });
    const key = computeModelDialogInitialKey({
      config: stubConfig({
        getModel: () => 'm2',
        getAuthType: () => AuthType.USE_OPENAI,
        getActiveRuntimeModelSnapshot: (() => ({
          id: '$runtime|api_key|m1',
        })) as Config['getActiveRuntimeModelSnapshot'],
      } as Partial<Config>),
      settings,
      entries: [...baseEntries, snapshotEntry],
      mode: 'primary',
    });
    expect(key).toBe('$runtime|api_key|m1');
  });

  // 【補足】fast などの補助モデルモードでは、設定に保存されたセレクター（"openai:m1"）を持つ行が選ばれることを確認。
  it('highlights the entry owning the persisted aux selector', () => {
    const settings = {
      merged: { fastModel: `${AuthType.USE_OPENAI}:m1` },
    } as unknown as LoadedSettings;
    const key = computeModelDialogInitialKey({
      config: stubConfig({}),
      settings,
      entries: baseEntries,
      mode: 'fast',
    });
    expect(key).toBe(baseEntries[0].key);
  });

  // 【補足】"gpt-4o:online" のようにモデル ID 自体にコロンを含む場合、"gpt-4o" を認証方式と誤解して分割しないことを確認。
  it('does not split a colon-bearing model id that is not an authType prefix', () => {
    const settings = {
      merged: { fastModel: 'gpt-4o:online' },
    } as unknown as LoadedSettings;
    const colonEntry = entry({
      key: buildModelSelectionKey(AuthType.USE_OPENAI, 'gpt-4o:online'),
      authType: AuthType.USE_OPENAI,
      modelId: 'gpt-4o:online',
    });
    const key = computeModelDialogInitialKey({
      config: stubConfig({}),
      settings,
      entries: [...baseEntries, colonEntry],
      mode: 'fast',
    });
    expect(key).toBe(colonEntry.key);
  });

  // 【補足】一致する行が無い・一覧が空の場合は undefined を返し、ダイアログは先頭行から始まることを確認。
  it('returns undefined without a current model (dialog starts on row 1)', () => {
    const { settings } = createFakeSettings();
    const key = computeModelDialogInitialKey({
      config: stubConfig({ getModel: () => 'unknown-model' }),
      settings,
      entries: baseEntries,
      mode: 'primary',
    });
    expect(key).toBeUndefined();
    expect(
      computeModelDialogInitialKey({
        config: stubConfig({}),
        settings,
        entries: [],
        mode: 'primary',
      }),
    ).toBeUndefined();
  });
});

// 【補足】拡張機能ダイアログでの操作（有効/無効切り替え・お気に入り・アンインストール・スコープ変更・更新確認）を検証する。
// "audit 01 G-4" は社内の機能差分監査項目の番号【推測】。
// 各操作は例外を投げず { message, changed, level } を返し、ダイアログはそれを通知表示に使う。
describe('extension management actions (audit 01 G-4)', () => {
  // 【補足】ExtensionManager（拡張機能の導入・有効化・設定を管理するクラス）の偽物。
  // 全メソッドを vi.fn で用意し、overrides で特定メソッドだけ失敗・警告させられるようにしている。
  function createFakeManager(overrides: Record<string, unknown> = {}) {
    return {
      getExtensionScope: vi.fn(() => 'user' as const),
      getExtensionScopes: vi.fn(() => ({})),
      getFavorites: vi.fn(() => [] as string[]),
      toggleFavorite: vi.fn(() => true),
      enableExtension: vi.fn(async () => ({ warnings: [] })),
      disableExtension: vi.fn(async () => ({ warnings: [] })),
      refreshCache: vi.fn(async () => {}),
      uninstallExtension: vi.fn(async () => ({ warnings: [] })),
      setExtensionActivationScope: vi.fn(async () => ({ warnings: [] })),
      setExtensionScope: vi.fn(() => {}),
      updateExtension: vi.fn(async () => ({ warnings: [] })),
      ...overrides,
    };
  }

  // 【補足】上の偽マネージャーと拡張機能一覧（既定は有効な ext-a 1 件）を返す Config スタブ。
  function extensionConfig(
    manager: unknown,
    extensions: Array<Record<string, unknown>> = [
      { name: 'ext-a', id: 'id-a', path: '/x/a', isActive: true },
    ],
  ): Config {
    return stubConfig({
      getExtensionManager: (() =>
        manager) as unknown as Config['getExtensionManager'],
      getExtensions: (() => extensions) as unknown as Config['getExtensions'],
    } as Partial<Config>);
  }

  // 【補足】有効な拡張機能を切り替えると、そのスコープ（User）で disableExtension が呼ばれ、キャッシュが再読み込みされることを確認。
  it('toggles an active extension off through disableExtension', async () => {
    const manager = createFakeManager();
    const result = await applyExtensionToggle(
      extensionConfig(manager),
      'ext-a',
      true,
    );
    expect(manager.disableExtension).toHaveBeenCalledWith('ext-a', 'User');
    expect(manager.refreshCache).toHaveBeenCalled();
    expect(result).toEqual({
      message: '"ext-a" disabled.',
      changed: true,
      level: 'success',
    });
  });

  // 【補足】プロジェクトスコープの拡張機能は、Workspace スコープで有効化されることを確認（スコープ名の変換 project → Workspace）。
  it('toggles a project-scoped extension on through enableExtension(Workspace)', async () => {
    const manager = createFakeManager({
      getExtensionScope: vi.fn(() => 'project' as const),
    });
    const result = await applyExtensionToggle(
      extensionConfig(manager),
      'ext-a',
      false,
    );
    expect(manager.enableExtension).toHaveBeenCalledWith('ext-a', 'Workspace');
    expect(result).toMatchObject({ changed: true, level: 'success' });
    expect(result.message).toContain('enabled');
  });

  // 【補足】マネージャーが返した警告は level:'warning' で、例外は level:'error'（changed:false）でメッセージに表れることを確認。
  it('surfaces manager warnings and failures on toggle', async () => {
    const warnManager = createFakeManager({
      disableExtension: vi.fn(async () => ({
        warnings: [{ error: 'stale cache' }],
      })),
    });
    const warned = await applyExtensionToggle(
      extensionConfig(warnManager),
      'ext-a',
      true,
    );
    expect(warned.level).toBe('warning');
    expect(warned.message).toContain('stale cache');

    const failing = createFakeManager({
      disableExtension: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const errored = await applyExtensionToggle(
      extensionConfig(failing),
      'ext-a',
      true,
    );
    expect(errored).toMatchObject({ changed: false, level: 'error' });
    expect(errored.message).toContain('boom');
  });

  // 【補足】お気に入りの切り替え結果（ここでは解除）に応じたメッセージを返すことを確認。
  it('toggles the favorite preference and reports the new state', () => {
    const manager = createFakeManager({
      toggleFavorite: vi.fn(() => false),
    });
    const result = applyExtensionFavorite(extensionConfig(manager), 'ext-a');
    expect(manager.toggleFavorite).toHaveBeenCalledWith('ext-a');
    expect(result).toEqual({
      message: 'Removed "ext-a" from favorites.',
      changed: true,
      level: 'info',
    });
  });

  // 【補足】アンインストール後にキャッシュを再読み込みし、一覧が更新されることを確認。
  it('uninstalls an extension and reloads the cache', async () => {
    const manager = createFakeManager();
    const result = await applyExtensionUninstall(
      extensionConfig(manager),
      'ext-a',
    );
    expect(manager.uninstallExtension).toHaveBeenCalledWith('ext-a', false);
    expect(manager.refreshCache).toHaveBeenCalled();
    expect(result).toMatchObject({ changed: true, level: 'success' });
    expect(result.message).toContain('Uninstalled');
  });

  // 【補足】スコープ変更では、拡張機能の有効化スコープ（id と現在のワークスペースパスで指定）と、
  // 表示用のスコープ設定の 2 か所を更新することを確認。process.cwd() は現在の作業ディレクトリ。
  it('changes the scope with both activation-scope and preference writes', async () => {
    const manager = createFakeManager();
    const result = await applyExtensionScopeChange(
      extensionConfig(manager),
      'ext-a',
      'project',
    );
    expect(manager.setExtensionActivationScope).toHaveBeenCalledWith('id-a', {
      scope: 'workspace',
      workspacePath: process.cwd(),
    });
    expect(manager.setExtensionScope).toHaveBeenCalledWith('ext-a', 'project');
    expect(result).toMatchObject({ changed: true, level: 'success' });
    expect(result.message).toContain('Project');
  });

  // 【補足】スコープ設定の書き込みに失敗しても致命的エラーにせず、警告として報告することを確認。
  it('reports a preference-write failure as a scope warning', async () => {
    const manager = createFakeManager({
      setExtensionScope: vi.fn(() => {
        throw new Error('pref locked');
      }),
    });
    const result = await applyExtensionScopeChange(
      extensionConfig(manager),
      'ext-a',
      'user',
    );
    expect(result.level).toBe('warning');
    expect(result.message).toContain('pref locked');
  });

  // 【補足】ローカルからアップロードされた拡張機能は更新確認ができないため、'not-updatable' 状態と説明文を返すことを確認。
  it('maps the update check onto dialog states (not updatable path)', async () => {
    const config = extensionConfig(createFakeManager(), [
      {
        name: 'ext-a',
        id: 'id-a',
        path: '/x/a',
        isActive: true,
        installMetadata: { type: 'local', source: 'upload:foo' },
      },
    ]);
    const result = await applyExtensionUpdateCheck(config, 'ext-a');
    expect(result.state).toBe('not-updatable');
    expect(result.message).toContain('does not support update checks');
  });

  // 【補足】拡張機能マネージャーが無い環境では、成功したふりをせず error を返すことを確認（"honestly" の意味）。
  it('degrades honestly without an extension manager', async () => {
    const config = stubConfig({} as Partial<Config>);
    expect(await applyExtensionToggle(config, 'ext-a', true)).toMatchObject({
      changed: false,
      level: 'error',
    });
    expect(applyExtensionFavorite(config, 'ext-a')).toMatchObject({
      changed: false,
      level: 'error',
    });
    expect(await applyExtensionUninstall(config, 'ext-a')).toMatchObject({
      changed: false,
      level: 'error',
    });
  });
});

// 【補足】Advisor（実行役モデルとは別に助言を返す補助モデル）の選択を検証する。
// advisor モードの一覧は先頭に「Off（無効）」行（キー '$advisor-off'）が必ず入る。
// メインモデルは切り替えないので switchModel は呼ばれない。
describe('Advisor model selection', () => {
  // 【補足】モデルが 1 つも無くても Off 行は選べ、Off を選ぶと setAdvisorModel(undefined) と advisorModel='' の保存が行われることを確認。
  it('keeps Off available without models and disables without switching the executor', async () => {
    const setAdvisorModel = vi.fn().mockResolvedValue(true);
    const switchModel = vi.fn();
    const config = stubConfig({
      getAllConfiguredModels: () => [],
      setAdvisorModel,
      switchModel,
    });
    const { settings, written } = createFakeSettings();
    const entries = buildModelEntries(config, 'advisor');
    expect(entries.map((entry) => entry.key)).toEqual(['$advisor-off']);
    expect(
      await applyModelSelection({
        config,
        settings,
        entries,
        mode: 'advisor',
        selectionKey: '$advisor-off',
      }),
    ).toMatchObject({ ok: true });
    expect(setAdvisorModel).toHaveBeenCalledWith(undefined);
    expect(written).toEqual([
      { scope: SettingScope.User, key: 'advisorModel', value: '' },
    ]);
    expect(switchModel).not.toHaveBeenCalled();
  });

  // 【補足】同じ ID のモデルがあっても、レジストリ上の baseUrl（registryBaseUrl）を "\0" 付きで含めたキーで区別することを確認。
  // 手順:
  //   1. 一覧は Off・registryBaseUrl なし・registryBaseUrl ありの 3 行（visionOnly は除外）
  //   2. 現在の advisor 設定に一致する行が初期選択される
  //   3. setAdvisorModel が false（拒否）を返すと ok:false で何も保存しない
  //   4. true（受理）を返したときだけ advisorModel に保存する
  it('pins and highlights the selected registry endpoint, persisting only after acceptance', async () => {
    const models: AvailableModel[] = [
      {
        id: 'shared',
        label: 'Default',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://api.openai.com/v1',
      },
      {
        id: 'shared',
        label: 'Explicit',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://api.openai.com/v1',
        registryBaseUrl: 'https://api.openai.com/v1',
      },
      {
        id: 'vision',
        label: 'Vision',
        authType: AuthType.USE_OPENAI,
        visionOnly: true,
      },
    ];
    const selector = `${AuthType.USE_OPENAI}:shared\0https://api.openai.com/v1`;
    const setAdvisorModel = vi.fn().mockResolvedValue(false);
    const switchModel = vi.fn();
    const config = stubConfig({
      getAllConfiguredModels: () => models,
      getAdvisorModel: () => selector,
      setAdvisorModel,
      switchModel,
    });
    const { settings, written } = createFakeSettings();
    const entries = buildModelEntries(config, 'advisor');
    expect(entries.map((entry) => entry.key)).toEqual([
      '$advisor-off',
      `${AuthType.USE_OPENAI}:shared\0`,
      selector,
    ]);
    expect(
      computeModelDialogInitialKey({
        config,
        settings,
        entries,
        mode: 'advisor',
      }),
    ).toBe(selector);
    const params = {
      config,
      settings,
      entries,
      mode: 'advisor' as const,
      selectionKey: selector,
    };
    expect(await applyModelSelection(params)).toMatchObject({ ok: false });
    expect(written).toEqual([]);
    setAdvisorModel.mockResolvedValue(true);
    expect(await applyModelSelection(params)).toMatchObject({ ok: true });
    expect(setAdvisorModel).toHaveBeenLastCalledWith(selector);
    expect(written).toEqual([
      { scope: SettingScope.User, key: 'advisorModel', value: selector },
    ]);
    expect(switchModel).not.toHaveBeenCalled();
  });
});
