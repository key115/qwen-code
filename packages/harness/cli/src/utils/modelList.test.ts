/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import type { Model } from '@qwen-code/core';

// 【補足】このファイルの役割: modelList.ts（`--list-models` 相当の起動オプションで利用可能な
// モデル一覧を表示する処理。startup/options/modelList.ts から動的 import で呼ばれる）のテスト。
// vi.hoisted() でモック関数を先に作るのは、vi.mock() のファクトリがファイル先頭へ巻き上げられ
// （hoist）、通常の const より先に実行されるため。exitCli をモックするのは本当にプロセスを
// 終了させないため。

const mocks = vi.hoisted(() => ({
  exitCli: vi.fn(),
  listModels: vi.fn(),
}));

vi.mock('./exitCli.js', () => ({ exitCli: mocks.exitCli }));

import { formatModelListText, runModelListCommand } from './modelList.js';

const model = (source: string, key: string, displayName: string): Model =>
  ({ source, key, displayName, enabled: true }) as unknown as Model;

// 【補足】Config の代わりに、モデルプロバイダーマネージャーの listModels だけを持つ最小オブジェクト。
const config = {
  getModelProviderManager: () => ({ listModels: mocks.listModels }),
};

describe('open-source model list', () => {
  let stdout: MockInstance<typeof process.stdout.write>;
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeEach(() => {
    // 【補足】stdout / stderr への書き込みを spy で横取りし、出力内容を検証できるようにする
    // （画面に実際に出さない）。afterEach で元に戻す。
    vi.clearAllMocks();
    mocks.exitCli.mockResolvedValue(undefined);
    stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stdout.mockRestore();
    stderr.mockRestore();
  });

  it('formats built-in and custom model rows', () => {
    // 【補足】ヘッダー「MODEL」と「表示名 (キー)」形式の行が、組み込み/カスタムの区別なく並ぶことを確認。
    expect(
      formatModelListText([
        model('qwen-provider', 'qwen-max', 'Qwen Max'),
        model('custom', 'custom-key', 'Custom'),
      ]),
    ).toBe('MODEL\nQwen Max (qwen-max)\nCustom (custom-key)\n');
  });

  it('lists models from the provider manager without auth', async () => {
    // 【補足】認証（ログイン）なしでもプロバイダーマネージャーから一覧を取得して表示し、
    // 終了コード 0 で終わることを確認。
    mocks.listModels.mockResolvedValue([model('custom', 'custom-key', 'Custom')]);

    await runModelListCommand({ config: config as never });

    expect(mocks.listModels).toHaveBeenCalledOnce();
    expect(stdout).toHaveBeenCalledWith('MODEL\nCustom (custom-key)\n');
    expect(mocks.exitCli).toHaveBeenCalledWith(0);
  });

  it('warns on an empty list', async () => {
    // 【補足】モデルが 0 件なら stderr に警告を出すが、エラーではないので終了コードは 0。
    mocks.listModels.mockResolvedValue([]);

    await runModelListCommand({ config: config as never });

    expect(stderr).toHaveBeenCalledWith('Warning: no models available.\n');
    expect(mocks.exitCli).toHaveBeenCalledWith(0);
  });

  it('reports a provider failure', async () => {
    // 【補足】一覧取得が失敗したらエラーメッセージを stderr に出し、終了コード 1 で終わる。
    mocks.listModels.mockRejectedValue(new Error('catalog unavailable'));

    await runModelListCommand({ config: config as never });

    expect(stderr).toHaveBeenCalledWith(
      'Failed to fetch model list: catalog unavailable\n',
    );
    expect(mocks.exitCli).toHaveBeenCalledWith(1);
  });
});
