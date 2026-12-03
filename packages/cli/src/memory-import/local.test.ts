/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ./local.ts の createLocalMemoryImportService()（`qwen memory import --apply`
// 用のサービス生成ファクトリ）を検証するユニットテスト。
// 検証の観点は主に 2 つ:
//   1. Config 生成時のオプション（LSP 無効化など）が正しく渡されること
//   2. 認証方式の解決・検証が「モデル呼び出し（課金）より前」に行われ、問題があれば refreshAuth を
//      呼ばずに例外で止まること
// settings / config / auth / modelConfigUtils はすべてモック化し、実ファイルや実 API に触れずに
// 認証まわりの分岐だけを切り出して確認している。
import { beforeEach, expect, it, vi } from 'vitest';

interface MockAuthSettings {
  security?: { auth?: { selectedType?: string; enforcedType?: string } };
}
// 【補足】vi.hoisted() はこのブロックを vi.mock() より先（ファイル先頭相当）に評価させる仕組み。
// vi.mock() のファクトリはモジュール読み込み時に実行されるため、そこで参照する共有状態は
// hoisted で作っておく必要がある（通常の const だと未初期化エラーになる）。
// 各テストは mocks.settings / currentAuthType / envAuthType を書き換えて認証方式の解決順を操作する。
const mocks = vi.hoisted(() => ({
  refreshAuth: vi.fn(async () => undefined),
  loadCliConfig: vi.fn(),
  settings: {
    merged: { security: { auth: { selectedType: 'gemini' } } },
  } as { merged: MockAuthSettings },
  currentAuthType: undefined as string | undefined,
  envAuthType: undefined as string | undefined,
}));
// 【補足】loadSettings() のモック。hook 関連のゲッターは getSeparatedHookSettings() が呼ぶので
// undefined を返すダミーを置き、merged（統合済み設定）だけテストごとに差し替えられるようにしている。
vi.mock('../config/settings.js', () => ({
  loadSettings: () => ({
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
    ...mocks.settings,
  }),
}));
vi.mock('../config/config.js', () => ({
  loadCliConfig: mocks.loadCliConfig,
}));
vi.mock('../utils/modelConfigUtils.js', () => ({
  getAuthTypeFromEnv: () => mocks.envAuthType,
}));
// 【補足】validateAuthMethod の簡易モック。実装の判定ロジックの代わりに、
// 'qwen-oauth'（提供終了した無料枠）と 'openai'（API キー未設定）のときだけ本物と同じ
// エラーメッセージを返し、それ以外は null（問題なし）とする。
vi.mock('../config/auth.js', () => ({
  validateAuthMethod: (authType: string) =>
    authType === 'qwen-oauth'
      ? 'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.'
      : authType === 'openai'
        ? "Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the 'OPENAI_API_KEY' environment variable."
        : null,
}));

// 【補足】各テストの前にモックの呼び出し履歴と共有状態を初期値に戻す。
// loadCliConfig は「信頼済みフォルダー・managed memory 有効」な最小の Config 風オブジェクトを返す。
beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings = {
    merged: { security: { auth: { selectedType: 'gemini' } } },
  };
  mocks.currentAuthType = undefined;
  mocks.envAuthType = undefined;
  mocks.loadCliConfig.mockImplementation(async () => ({
    isTrustedFolder: () => true,
    isManagedMemoryAvailable: () => true,
    getProjectRoot: () => '/project',
    getModelsConfig: () => ({
      getCurrentAuthType: () => mocks.currentAuthType,
    }),
    refreshAuth: mocks.refreshAuth,
  }));
});

// 【補足】loadCliConfig の 10 番目の引数（index 9 = hostPolicy）に { lspDisabled: true } が渡ることを確認。
// インポート処理は LSP を使わないので、無駄な言語サーバー起動を防ぐ意図。
// テスト内で `await import('./local.js')` しているのは、vi.mock 適用後にモジュールを読み込むため。
it('refuses LSP for the import Config, which never uses it', async () => {
  const { createLocalMemoryImportService } = await import('./local.js');
  await createLocalMemoryImportService();
  expect(mocks.loadCliConfig.mock.calls[0]?.[9]).toEqual({
    lspDisabled: true,
  });
});

// 【補足】refreshAuth の第 2 引数 true は「キャッシュ済み資格情報のみ使う」指定。
// CLI のバッチ処理中にブラウザ OAuth などの対話フローが起動しないことを保証する。
it('authenticates with cached credentials only, never an interactive flow', async () => {
  const { createLocalMemoryImportService } = await import('./local.js');
  await createLocalMemoryImportService();
  expect(mocks.refreshAuth).toHaveBeenCalledWith('gemini', true);
});

// 【補足】提供終了した認証方式（qwen-oauth）は validateAuthMethod で弾かれ、
// refreshAuth（＝モデル接続の初期化）まで進まないことを確認する。
it('rejects a discontinued auth type before any model spend', async () => {
  mocks.settings = {
    merged: { security: { auth: { selectedType: 'qwen-oauth' } } },
  };
  const { createLocalMemoryImportService } = await import('./local.js');
  await expect(createLocalMemoryImportService()).rejects.toThrow(
    'Qwen OAuth free tier was discontinued on 2026-04-15.',
  );
  expect(mocks.refreshAuth).not.toHaveBeenCalled();
});

// 【補足】OpenAI 互換認証で API キーが無いケースも同様に、事前検証で止まることを確認する。
it('rejects a missing OpenAI-compatible key before any model spend', async () => {
  mocks.settings = {
    merged: { security: { auth: { selectedType: 'openai' } } },
  };
  const { createLocalMemoryImportService } = await import('./local.js');
  await expect(createLocalMemoryImportService()).rejects.toThrow(
    'Missing API key for OpenAI-compatible auth.',
  );
  expect(mocks.refreshAuth).not.toHaveBeenCalled();
});

// 【補足】環境変数から推定される認証方式（use-openai）よりも settings の selectedType（gemini）が
// 優先されることを確認。local.ts の `??` チェーンで環境変数が最後のフォールバックであることの回帰テスト。
it('prefers the configured auth type over provider environment variables', async () => {
  mocks.envAuthType = 'use-openai';
  const { createLocalMemoryImportService } = await import('./local.js');
  await createLocalMemoryImportService();
  expect(mocks.refreshAuth).toHaveBeenCalledWith('gemini', true);
});

// 【補足】enforcedType（管理者などが強制する認証方式）と実際の認証方式が食い違う場合、
// 認証前にエラーになることを確認する。
it('refuses a non-enforced auth type before any model spend', async () => {
  mocks.settings = {
    merged: {
      security: {
        auth: { selectedType: 'qwen-oauth', enforcedType: 'use-openai' },
      },
    },
  };
  const { createLocalMemoryImportService } = await import('./local.js');
  await expect(createLocalMemoryImportService()).rejects.toThrow(
    'The configured auth type is use-openai, but the current auth type is qwen-oauth.',
  );
  expect(mocks.refreshAuth).not.toHaveBeenCalled();
});

// 【補足】enforcedType と解決された認証方式が一致する正常系では、そのまま認証に進むことを確認する。
it('authenticates when the resolved auth type matches the enforced type', async () => {
  mocks.settings = {
    merged: {
      security: {
        auth: { selectedType: 'gemini', enforcedType: 'gemini' },
      },
    },
  };
  const { createLocalMemoryImportService } = await import('./local.js');
  await createLocalMemoryImportService();
  expect(mocks.refreshAuth).toHaveBeenCalledWith('gemini', true);
});
