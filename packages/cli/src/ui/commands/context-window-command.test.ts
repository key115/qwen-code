/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ModelPreferences } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadedSettings, type Settings } from '../../config/settings.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { contextWindowCommand } from './context-window-command.js';

// 【補足】このファイルの役割: `/context-window <tokens|default>` コマンド
// （context-window-command.ts）の単体テスト。このコマンドは現在のモデルの
// コンテキストウィンドウ上書き値を settings の model.preferences.<modelKey>.contextWindow に保存する。
// 保存処理（packages/cli/src/config/model-preferences.ts の saveModelPreference）は
// モックせず、一時ディレクトリに実際の設定ファイル（system/defaults/user/workspace の 4 スコープ）を
// 書いて本物の LoadedSettings を使う。これにより「どのスコープのファイルに何が書かれたか」まで検証できる。
// Config 側（実行中のモデル情報）だけをモックしている。

describe('contextWindowCommand', () => {
  let directory: string;
  // 【補足】モデル設定のキー（"<プロバイダー>/<モデル名>"）。ドットを含む名前でも
  // ネストしたキーとして誤分割されず、1 つのキーのまま保存されることを確かめる意図がある【推測】。
  const route = 'openai/model.v2';
  // 【補足】モデル本来のコンテキスト上限（getModelPreferenceContextLimit の戻り値）。
  // 数値リテラルの `_` は桁区切りで、128_000 は 128000（Java と同じ書き方）。
  const baseline = 128_000;

  // 【補足】テストごとに OS の一時ディレクトリ配下に専用フォルダを作り、終了後に再帰削除する。
  // テスト間で設定ファイルが混ざらないようにするため。
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'qwen-context-window-'));
  });

  afterEach(() => {
    rmSync(directory, { force: true, recursive: true });
  });

  // 【補足】テスト環境を組み立てるヘルパー。手順:
  //   1. 4 スコープ分の JSON ファイルを書く（system/defaults は空、user/workspace は引数の内容）
  //   2. それらを読む本物の LoadedSettings を作る
  //   3. Config のモックを作る。setModelPreferences が呼ばれたら、渡された設定から
  //      contextWindowSize を更新し、getContentGeneratorConfig() の戻り値に反映させる
  //      （＝実際の Config が設定変更をすぐ適用する挙動を模擬）
  //   4. context・モック・ファイルを読み直す関数を返す
  // readUserPreferences / readWorkspacePreferences は保存後のファイル内容を直接読むので、
  // メモリ上だけでなくディスクに書かれたことを確認できる。
  function setup(user: Settings, workspace: Settings = {}) {
    const files = ['system', 'defaults', 'user', 'workspace'].map((name) =>
      join(directory, `${name}.json`),
    );
    const [systemFile, defaultsFile, userFile, workspaceFile] = files.map(
      (path, index) => {
        const settings = [undefined, undefined, user, workspace][index] ?? {};
        writeFileSync(path, JSON.stringify(settings));
        return { path, settings, originalSettings: structuredClone(settings) };
      },
    );
    const settings = new LoadedSettings(
      systemFile!,
      defaultsFile!,
      userFile!,
      workspaceFile!,
      true,
      new Set(),
    );
    let contextWindowSize = baseline;
    const setModelPreferences = vi.fn((preferences: ModelPreferences) => {
      contextWindowSize = preferences[route]?.contextWindow ?? baseline;
    });
    const context = createMockCommandContext({
      services: {
        config: {
          getModel: () => 'model.v2',
          getModelPreferenceKey: () => route,
          getModelPreferenceContextLimit: () => baseline,
          getContentGeneratorConfig: () => ({ contextWindowSize }),
          setModelPreferences,
        } as unknown as Config,
      },
    });
    context.services.settings = settings;
    return {
      context,
      setModelPreferences,
      readUserPreferences: () =>
        JSON.parse(readFileSync(userFile!.path, 'utf8')).model.preferences,
      readWorkspacePreferences: () =>
        JSON.parse(readFileSync(workspaceFile!.path, 'utf8')).model.preferences,
    };
  }

  // 【補足】`/context-window 64000` で、現在のモデルのキーの contextWindow だけが追加され、
  // 同じキーの既存設定（reasoning）や別モデルの設定（other）は保たれること。
  // さらに実行中の Config にも setModelPreferences(全設定, 'contextWindow') で反映されること。
  it('persists only the window on the literal model route', async () => {
    const other = { contextWindow: 40_000 };
    const reasoning = { effort: 'high' as const };
    const { context, setModelPreferences, readUserPreferences } = setup({
      model: { preferences: { [route]: { reasoning }, other } },
    });

    const result = await contextWindowCommand.action!(context, '64000');

    const expected = { [route]: { reasoning, contextWindow: 64_000 }, other };
    expect(result).toMatchObject({ messageType: 'info' });
    expect(readUserPreferences()).toEqual(expected);
    expect(setModelPreferences).toHaveBeenCalledWith(expected, 'contextWindow');
  });

  // 【補足】ユーザー設定（32000）とワークスペース設定（64000）の両方に値がある状態で
  // `/context-window default` を実行した場合:
  //   - 値が入っているスコープ（優先されるワークスペース）から contextWindow が削除される
  //     （reasoning は残る）
  //   - マージ後の設定ではユーザー設定の 32000 が見えるようになり、それが即座に Config に渡される
  // 「default = 上書き解除」が、一段下のスコープの値に戻ることを意味する点を検証している。
  it('clears the workspace override and immediately reveals the user preference', async () => {
    const userPreference = { contextWindow: 32_000 };
    const reasoning = { effort: 'low' as const };
    const { context, setModelPreferences, readWorkspacePreferences } = setup(
      { model: { preferences: { [route]: userPreference } } },
      {
        model: {
          preferences: { [route]: { reasoning, contextWindow: 64_000 } },
        },
      },
    );

    await contextWindowCommand.action!(context, 'default');

    expect(readWorkspacePreferences()).toEqual({ [route]: { reasoning } });
    expect(setModelPreferences).toHaveBeenCalledWith(
      { [route]: { ...userPreference, reasoning } },
      'contextWindow',
    );
  });

  // 【補足】不正な値はエラーにし、設定を一切変更しないこと:
  //   '0'      → 1 未満
  //   '1e4'    → Number() では 10000 になるが、数字のみではない指数表記なので拒否
  //   '128001' → モデル本来の上限（baseline = 128000）を超える
  it.each(['0', '1e4', '128001'])(
    'rejects the invalid window %s',
    async (value) => {
      const { context, setModelPreferences } = setup({});
      const result = await contextWindowCommand.action!(context, value);
      expect(result).toMatchObject({ messageType: 'error' });
      expect(setModelPreferences).not.toHaveBeenCalled();
    },
  );
});
