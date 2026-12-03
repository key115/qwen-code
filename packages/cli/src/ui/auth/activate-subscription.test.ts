/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: activate-subscription.ts の activateSubscription() の単体テスト。
// この関数は Qwen 購読（Plus / Pro）でサインイン済みのユーザーについて、認証方式を
// 'qwen-subscription' に切り替え、モデルを選んで設定ファイルとランタイム（Config）に反映する。
// 呼び出し元は useAuth.ts（Ink UI の /auth フロー）と opentui/dialogs-auth.tsx。
// 検証している主な観点:
// - 正常系: インストール計画（provider install plan）の内容と、ランタイム切り替えコールバック
// - 会員種別のチェック（plus / pro 以外は拒否）、モデル選択の規則
// - 認証ポリシー・未信頼ワークスペース・途中キャンセル（AbortSignal）時に何も保存しないこと
// - 実際の設定ファイルに書き込む統合寄りのテストで、保存先スコープ（ユーザー / プロジェクト）が正しいこと
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  LoadedSettings,
  type Settings,
  type SettingsFile,
} from '../../config/settings.js';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { activateSubscription } from './activate-subscription.js';

// 【補足】vi.hoisted() で作ったオブジェクトは vi.mock() のファクトリより先に初期化される
// （vi.mock はファイル先頭へ巻き上げられるため、通常の const は参照できない）。
// - userInfo: QwenSubscriptionSession#getUserInfo の代役。サーバーに問い合わせず会員情報を返す。
// - apply: applyProviderInstallPlan（設定書き込み＋ランタイム切り替え）の代役。呼ばれた引数を検査する。
// - createAdapter / adapter: LoadedSettings を設定書き込み用インターフェースに包むアダプターの代役。
const mocks = vi.hoisted(() => ({
  userInfo: vi.fn(),
  apply: vi.fn(),
  adapter: {},
  createAdapter: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getUserInfo = mocks.userInfo;
  },
}));
vi.mock('@qwen-code/qwen-code-core/providers/install.js', () => ({
  applyProviderInstallPlan: mocks.apply,
}));
vi.mock('../../config/loadedSettingsAdapter.js', () => ({
  createLoadedSettingsAdapter: mocks.createAdapter,
}));
// 【補足】最小限の LoadedSettings の偽物。`as unknown as LoadedSettings` は TypeScript の
// 二段キャストで、型を無理やり合わせる（Java の強制キャストに近いが実行時チェックはない）。
const settings = {
  merged: {},
  isTrusted: true,
  workspaceSettingsActive: true,
  setValues: vi.fn(),
} as unknown as LoadedSettings;
// 【補足】Config（ランタイム設定・状態）の偽物を毎回新しく作るファクトリ。
// refreshSubscriptionModels は購読で使えるモデル一覧（ここでは qwen3.8-max のみ）を返す。
function config() {
  return {
    refreshSubscriptionModels: vi
      .fn()
      .mockResolvedValue({ models: ['qwen3.8-max'], cached: false }),
    syncModelSelection: vi.fn(),
    refreshAuth: vi.fn().mockResolvedValue(undefined),
    setSubscriptionPlan: vi.fn(),
  } as unknown as Config;
}
// 【補足】テストごとにモックを初期状態に戻す。DEV 環境変数を消しているのは、
// 開発モードでポリシーチェック等の挙動が変わらないようにするため【推測】。
// 既定では会員種別 'pro' のユーザーとして振る舞う。
beforeEach(() => {
  vi.mocked(settings.setValues).mockClear();
  vi.stubEnv('DEV', false);
  delete process.env['DEV'];
  mocks.userInfo.mockReset().mockResolvedValue({ member_type: 'pro' });
  mocks.apply.mockReset().mockResolvedValue(undefined);
  mocks.createAdapter.mockReset().mockReturnValue(mocks.adapter);
});
afterEach(() => vi.unstubAllEnvs());
// 【補足】正常系。(1) apply に渡されたインストール計画（プロバイダー ID・認証方式・モデル・baseUrl）を確認し、
// (2) 渡されたコールバック syncAuthState / refreshAuth を手で呼んで、それが Config の
// syncModelSelection / refreshAuth に正しく中継されることを確認する。
// settings.setValues が呼ばれていない = 設定の書き込みはアダプター経由（apply 側）に任されていること。
it('installs the subscription and switches the current model', async () => {
  const runtime = config();
  const signal = new AbortController().signal;
  await activateSubscription(settings, runtime, signal);
  const [plan, callbacks] = mocks.apply.mock.calls[0];
  expect(plan).toEqual({
    providerId: 'qwen-subscription',
    authType: 'qwen-subscription',
    modelSelection: {
      modelId: 'qwen3.8-max',
      baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
    },
  });
  expect(callbacks.settings).toBe(mocks.adapter);
  expect(settings.setValues).not.toHaveBeenCalled();
  callbacks.syncAuthState(
    plan.authType,
    plan.modelSelection.modelId,
    plan.modelSelection.baseUrl,
  );
  await callbacks.refreshAuth(plan.authType);
  expect(runtime.syncModelSelection).toHaveBeenCalledWith(
    'qwen-subscription',
    'qwen3.8-max',
    'https://api.qwen.ai/compatible-mode/v1',
  );
  expect(runtime.refreshAuth).toHaveBeenCalledWith('qwen-subscription');
  expect(runtime.setSubscriptionPlan).toHaveBeenCalledWith('pro');
});
// 【補足】サーバーが返す会員種別の大文字小文字は揺れうるので、小文字化して受け付け、
// 名前の対応付け（マッピング）をせずにそのまま Config に記録することを確認する。
it.each(['plus', 'pro', 'PLUS', 'Pro', 'pLuS'])(
  'activates %s membership without mapping its name',
  async (member_type) => {
    mocks.userInfo.mockResolvedValue({ member_type });
    const runtime = config();
    await activateSubscription(settings, runtime, new AbortController().signal);
    expect(runtime.setSubscriptionPlan).toHaveBeenCalledWith(
      member_type.toLowerCase(),
    );
  },
);
// 【補足】ユーザー情報が null、または無料・未知のプランの場合は「Plus or Pro が必要」で拒否し、
// 設定を一切書き換えない（apply が呼ばれない）ことを確認する。
// 'future-plan' を入れているのは、将来プランが増えても勝手に有効化しない（許可リスト方式）ことの確認。
it.each([
  null,
  ...['free', 'lite', 'FREE', 'LITE', 'future-plan'].map((member_type) => ({
    member_type,
  })),
])('rejects a missing paid membership', async (info) => {
  mocks.userInfo.mockResolvedValue(info);
  await expect(
    activateSubscription(settings, config(), new AbortController().signal),
  ).rejects.toThrow('Plus or Pro');
  expect(mocks.apply).not.toHaveBeenCalled();
});

// 【補足】既知でないモデル名ばかりでも、サーバーが返した一覧の先頭を選ぶことを確認する。
it('selects the first served model for an unfamiliar catalog', async () => {
  const runtime = config();
  vi.mocked(runtime.refreshSubscriptionModels).mockResolvedValue({
    models: ['future-model', 'other-model'],
    cached: false,
  });
  await activateSubscription(settings, runtime, new AbortController().signal);
  expect(mocks.apply.mock.calls[0][0].modelSelection.modelId).toBe(
    'future-model',
  );
});

// 【補足】明示的にサインインし直した場合は、以前保存したモデル（一覧にあっても、もう無くても）より
// サーバーが返した一覧の先頭を優先することを確認する。
it.each(['qwen3.8-max', 'removed-model'])(
  'selects the first served model on explicit sign-in instead of the saved model %s',
  async (savedModel) => {
    const runtime = config();
    vi.mocked(runtime.refreshSubscriptionModels).mockResolvedValue({
      models: ['qwen3.8-flash', 'qwen3.8-max'],
      cached: false,
    });
    const existing = {
      ...settings,
      merged: {
        security: { auth: { selectedType: 'qwen-subscription' } },
        model: { name: savedModel },
      },
    } as unknown as LoadedSettings;
    await activateSubscription(existing, runtime, new AbortController().signal);
    expect(mocks.apply.mock.calls[0][0].modelSelection.modelId).toBe(
      'qwen3.8-flash',
    );
  },
);
// 【補足】管理者ポリシー security.auth.enforcedType が別の認証方式（openai）を強制している場合は、
// サーバー問い合わせより前に拒否することを確認する（DEV モードでない通常時）。
it('honors the authentication policy without DEV', async () => {
  const restricted = {
    ...settings,
    merged: { security: { auth: { enforcedType: 'openai' } } },
  } as LoadedSettings;
  await expect(
    activateSubscription(restricted, config(), new AbortController().signal),
  ).rejects.toThrow('policy');
  expect(mocks.apply).not.toHaveBeenCalled();
  expect(mocks.userInfo).not.toHaveBeenCalled();
});
// 【補足】会員情報の取得中にダイアログが閉じられた（AbortController.abort()）ケース。
// getUserInfo の中で abort を発火させ、その後の signal.throwIfAborted() で例外になり、
// 設定が保存されない（apply が呼ばれない）ことを確認する。
it('does not persist after closing during membership validation', async () => {
  const controller = new AbortController();
  mocks.userInfo.mockImplementation(async () => {
    controller.abort();
    return { member_type: 'pro' };
  });
  await expect(
    activateSubscription(settings, config(), controller.signal),
  ).rejects.toThrow();
  expect(mocks.apply).not.toHaveBeenCalled();
});

// 【補足】信頼されていないワークスペースでは即座に拒否する。プロジェクト設定に書けないからといって
// ユーザー設定へ黙って書き込む（フォールバックする）こともしない、という仕様の確認。
it('rejects an untrusted workspace without falling back to user settings', async () => {
  const untrusted = { ...settings, isTrusted: false } as LoadedSettings;
  await expect(
    activateSubscription(untrusted, config(), new AbortController().signal),
  ).rejects.toThrow('not trusted');
  expect(mocks.userInfo).not.toHaveBeenCalled();
  expect(mocks.createAdapter).not.toHaveBeenCalled();
  expect(mocks.apply).not.toHaveBeenCalled();
});

// 【補足】統合寄りのテスト。モックを外して本物の createLoadedSettingsAdapter / applyProviderInstallPlan を
// 使い、一時ディレクトリの実ファイルに書き込ませて保存先スコープを検証する。
// ケースの意味（saveToProject）:
// - プロジェクト設定が空、または API Key 方式の model/auth だけ → ユーザー設定に保存（false）
// - プロジェクト設定に modelProviders がある、または既に qwen-subscription を選択 → プロジェクト設定に保存（true）
// つまり「API Key 設定と同じスコープ規則」で保存先を決めていることを確認している。
// さらに、保存しなかった側のファイルは一切変更されないこと、ユーザー設定の env（API キー）が残ることも確認する。
it.each<{ project: Settings; saveToProject: boolean }>([
  { project: {}, saveToProject: false },
  {
    project: {
      model: { name: 'project-api-model' },
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
    },
    saveToProject: false,
  },
  { project: { modelProviders: {} }, saveToProject: true },
  {
    project: {
      security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
    },
    saveToProject: true,
  },
])(
  'uses the API Key settings scope for project $project',
  async ({ project, saveToProject }) => {
    // 【補足】vi.importActual はモック化されたモジュールの「本物」の実装を取り出す。
    // それを mockImplementation に差し込み、このテストの中だけ本物の挙動に戻している。
    const { createLoadedSettingsAdapter } = await vi.importActual<
      typeof import('../../config/loadedSettingsAdapter.js')
    >('../../config/loadedSettingsAdapter.js');
    const { applyProviderInstallPlan } = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/providers/install.js')
    >('@qwen-code/qwen-code-core/providers/install.js');
    mocks.createAdapter.mockImplementation(createLoadedSettingsAdapter);
    mocks.apply.mockImplementation(applyProviderInstallPlan);
    const directory = mkdtempSync(path.join(tmpdir(), 'subscription-scope-'));
    try {
      // 【補足】settings.json 1 層分（system / system-defaults / user / project）を作るヘルパー。
      // 中身が空でない層だけ実ファイルとして書き出す（下の for ループ）。
      const layer = (name: string, data: Settings = {}): SettingsFile => ({
        path: path.join(directory, name, '.qwen', 'settings.json'),
        settings: structuredClone(data),
        originalSettings: structuredClone(data),
      });
      const user = layer('user', {
        modelProviders: {},
        model: { name: 'user-api-model' },
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
        env: { OPENAI_API_KEY: 'fixture-key' },
      });
      const workspace = layer('project', project);
      const other = saveToProject ? user : workspace;
      const otherBefore = JSON.stringify(other.originalSettings);
      for (const file of [user, workspace]) {
        if (Object.keys(file.settings).length > 0) {
          mkdirSync(path.dirname(file.path), { recursive: true });
          writeFileSync(file.path, JSON.stringify(file.settings));
        }
      }
      const loaded = new LoadedSettings(
        layer('system'),
        layer('system-defaults'),
        user,
        workspace,
        true,
        new Set(),
      );
      const runtime = config();
      await activateSubscription(loaded, runtime, new AbortController().signal);
      const target = saveToProject ? workspace : user;
      expect(JSON.parse(readFileSync(target.path, 'utf8'))).toMatchObject({
        security: { auth: { selectedType: 'qwen-subscription' } },
        model: {
          name: 'qwen3.8-max',
          baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
        },
      });
      if (otherBefore !== '{}') {
        expect(readFileSync(other.path, 'utf8')).toBe(otherBefore);
      } else {
        expect(() => readFileSync(other.path, 'utf8')).toThrow(/ENOENT/);
      }
      expect(JSON.parse(readFileSync(user.path, 'utf8'))).toMatchObject({
        env: { OPENAI_API_KEY: 'fixture-key' },
      });
      expect(runtime.setSubscriptionPlan).toHaveBeenCalledWith('pro');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

// 【補足】設定を書き込んだ後、ランタイム切り替え（refreshAuth）の最中にダイアログが閉じられたケース。
// activate-subscription.ts は設定コミット後は signal を見ずに切り替えを完了させる設計なので、
// - 呼び出しは成功（resolves）し、
// - ディスク上の設定は新しい qwen-subscription / qwen3.8-max のまま、
// - ランタイムの認証方式もディスクと一致し、
// - restore（ロールバック）は呼ばれない
// ことを確認する。ディスクとランタイムが食い違う中途半端な状態を防ぐための回帰テスト。
it('keeps committed disk settings and runtime consistent when the dialog closes during refresh', async () => {
  const { applyProviderInstallPlan } = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core/providers/install.js')
  >('@qwen-code/qwen-code-core/providers/install.js');
  const directory = mkdtempSync(
    path.join(tmpdir(), 'subscription-activation-cancel-'),
  );
  const file = path.join(directory, 'settings.json');
  const before: Record<string, unknown> = {
    'security.auth.selectedType': 'openai',
    'model.name': 'previous-model',
  };
  let persisted = { ...before };
  const write = () => writeFileSync(file, JSON.stringify(persisted));
  write();
  const restore = vi.fn(() => {
    persisted = { ...before };
    write();
  });
  // 【補足】実ファイルに即書き込む簡易アダプター。setValue のたびに persisted を JSON で保存し、
  // restore が呼ばれたら元の値（before）に戻す。restore はスパイ（vi.fn）で呼び出し有無を検査する。
  const adapter = {
    getValue: (key: string) => persisted[key],
    getModelProviders: () => ({}),
    setValue: (key: string, value: unknown) => {
      persisted[key] = value;
      write();
    },
    persist: write,
    restore,
  };
  mocks.createAdapter.mockReturnValue(adapter);
  mocks.apply.mockImplementation(applyProviderInstallPlan);
  const controller = new AbortController();
  const runtime = config();
  let runtimeAuth = 'openai';
  vi.mocked(runtime.syncModelSelection).mockImplementation((authType) => {
    runtimeAuth = authType;
  });
  // 【補足】refreshAuth の最中に abort して「切り替え途中でダイアログを閉じた」状況を再現する。
  vi.mocked(runtime.refreshAuth).mockImplementation(async () => {
    controller.abort();
  });
  try {
    await expect(
      activateSubscription(settings, runtime, controller.signal),
    ).resolves.toEqual({ member_type: 'pro' });
    const disk = JSON.parse(readFileSync(file, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(controller.signal.aborted).toBe(true);
    expect(disk['security.auth.selectedType']).toBe('qwen-subscription');
    expect(disk['model.name']).toBe('qwen3.8-max');
    expect(runtimeAuth).toBe(disk['security.auth.selectedType']);
    expect(restore).not.toHaveBeenCalled();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
