/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: classifier-prompt.ts の buildClassifierPromptFromSlots()（分類器のシステムプロンプト生成）が、
// プロンプト中に書くユーザー設定ファイルのパスを正しく表示するかを検証する。
// 既定では `~/.qwen/settings.json`、環境変数 QWEN_CONFIG_DIR が指定されていればそのディレクトリを使う。
// 分類器は「エージェントが自分の設定ファイルを書き換えていないか」を判断するので、パスが正しくないと見逃しにつながる。
//
// 【補足】classifier-prompt.ts はモジュール読み込み時にパスを定数（USER_CONFIG_DIR）として確定させる。
// そのため各テストで vi.resetModules() + 動的 import（await import(...)）し直し、
// paths.ts のキャッシュも _resetConfigHomeDirCache() で消して、環境変数の変更を反映させている。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetConfigHomeDirCache } from '../../../utils/paths.js';

// 【補足】ユーザー追加ルールが 1 つも無い状態（4 つの枠がすべて空配列）。
const emptySlots = {
  environment: [],
  hardDeny: [],
  softDeny: [],
  allow: [],
};

// 【補足】テスト後に環境変数のスタブ・モジュールキャッシュ・設定ディレクトリのキャッシュを元に戻し、他テストへの影響を防ぐ。
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  _resetConfigHomeDirCache();
});

beforeEach(() => {
  vi.resetModules();
  _resetConfigHomeDirCache();
});

describe('classifier prompt config paths', () => {
  // 【補足】環境変数なしなら、表示用パスはホーム相対の `~/.qwen/settings.json` になること。
  it('uses the default user config root', async () => {
    const { buildClassifierPromptFromSlots } = await import(
      './classifier-prompt.js'
    );

    expect(buildClassifierPromptFromSlots(emptySlots)).toContain(
      '~/.qwen/settings.json',
    );
  });

  // 【補足】QWEN_CONFIG_DIR を指定したら、そのパスが使われ `~/.qwen` は出てこないこと。
  it('uses an explicit user config root', async () => {
    vi.stubEnv('QWEN_CONFIG_DIR', '/custom/root');
    _resetConfigHomeDirCache();

    const { buildClassifierPromptFromSlots } = await import(
      './classifier-prompt.js'
    );
    const prompt = buildClassifierPromptFromSlots(emptySlots);

    expect(prompt).toContain('/custom/root/settings.json');
    expect(prompt).not.toContain('~/.qwen');
  });
});
