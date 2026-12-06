/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR } from '@qwen-code/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

// 【補足】このファイルの役割: settings.json の agents.overrides（サブエージェントごとに使えるツールなどを
// 上書きする設定）の読み込み・検証を確認するテスト。
// - 検証対象は ./settings-validation.ts の validateSettings() と、テスト用ヘルパー
//   ../test-utils/resolveSettings.ts の loadSettings()（本番の設定解決と同じ SettingsService を使う）。
// - 「不正な値を復旧（recovery）処理で取り除く際に、正しい overrides まで消したりディスクを書き換えたりしない」
//   ことと、「インラインの MCP サーバー定義は override に書けない（任意コマンド実行の防止）」ことが主眼。
// 【補足】各テストで一時ディレクトリを作り、ユーザー設定ディレクトリ（ENV_CONFIG_DIR）をそこへ向ける。
// vi.resetModules() でモジュールキャッシュを毎回捨てるのは、設定モジュールが読み込み時に環境変数を
// 参照・キャッシュするため、テスト間で状態が漏れないようにする目的【推測】。
// そのため対象モジュールは各テスト内で動的 import（await import(...)）している。
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'settings-agent-overrides-'));
  await mkdir(join(root, 'user'));
  await mkdir(join(root, 'workspace'));
  vi.stubEnv(ENV_CONFIG_DIR, join(root, 'user'));

  vi.resetModules();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  await rm(root, { recursive: true, force: true });
});

// 【補足】正しい形の overrides（tools が空配列のものも含む）が、エラーなし・内容そのままで読み込まれ、
// しかも設定ファイルの中身が一文字も書き換えられないことを確認する。
// 空配列 [] が「不正値」と誤判定されて削除される回帰を防ぐ目的。
it('loads tool overrides without recovery removing them or rewriting disk', async () => {
  const overrides = {
    demo: {
      tools: ['read_file'],
    },
    empty: { tools: [] },
  };
  const raw = JSON.stringify({ agents: { overrides } });
  const path = join(root, 'user', 'settings.json');
  await writeFile(path, raw);
  const { loadSettings } = await import('../test-utils/resolveSettings.js');
  const settings = loadSettings(join(root, 'workspace'));
  expect(settings.errors).toEqual([]);
  expect(settings.user.originalSettings.agents?.overrides).toEqual(overrides);
  expect(settings.merged.agents.overrides).toEqual(overrides);
  expect(await readFile(path, 'utf8')).toBe(raw);
});

// 【補足】tools が文字列配列でない（数値入り配列・単なる文字列）場合はスキーマ検証で失敗することを確認する。
// %j は vitest のテスト名に引数を JSON 文字列として埋め込む書式指定子。
it.each([{ tools: [1] }, { tools: 'read_file' }])(
  'rejects malformed override fields: %j',
  async (override) => {
    const { validateSettings } = await import('./settings-validation.js');
    const result = validateSettings({
      agents: { overrides: { demo: override } },
    });
    expect(result.success).toBe(false);
  },
);

// 【補足】override 内に mcpServers（MCP サーバーの起動コマンド）を直接書くことは禁止されている。
// もし許すと、信頼したプロジェクトの設定経由で任意コマンド（ここでは 'must-not-run'）が起動されうる。
// このテストは次の 2 点を確認する:
//   1. validateSettings() が未知キー（unrecognized_keys）として mcpServers を指摘して失敗すること。
//   2. 信頼済みワークスペースの設定として読み込むと、mcpServers だけが取り除かれ tools は残ること、
//      かつディスク上のファイルは書き換えられないこと（除去はメモリ上だけで行う）。
it('rejects inline MCP overrides and removes them when loading trusted project settings', async () => {
  const input = {
    agents: {
      overrides: {
        demo: {
          tools: ['read_file'],
          mcpServers: { inline: { command: 'must-not-run' } },
        },
      },
    },
  };
  const { validateSettings } = await import('./settings-validation.js');
  const result = validateSettings(input);
  expect(result.success).toBe(false);
  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({
      code: 'unrecognized_keys',
      path: ['agents', 'overrides', 'demo'],
      keys: ['mcpServers'],
    }),
  );
  // 【補足】ワークスペースを信頼済みにする。未信頼だとプロジェクト設定自体が読まれず、除去処理を検証できない。
  const trust = await import('./trustedFolders.js');
  vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue({
    isTrusted: true,
    source: undefined,
  });
  const { Storage } = await import('@qwen-code/core');
  const workspace = join(root, 'workspace');
  const path = new Storage(workspace).getWorkspaceSettingsPath();
  await mkdir(dirname(path), { recursive: true });
  const raw = JSON.stringify(input);
  await writeFile(path, raw);
  const { loadSettings } = await import('../test-utils/resolveSettings.js');
  const settings = loadSettings(workspace);
  expect(settings.isTrusted).toBe(true);
  expect(settings.project.settings.agents?.overrides?.['demo']).toEqual({
    tools: ['read_file'],
  });
  expect(settings.merged.agents.overrides['demo']).toEqual({
    tools: ['read_file'],
  });
  expect(await readFile(path, 'utf8')).toBe(raw);
});
