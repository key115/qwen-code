/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 複数のサブコマンドが「設定を読む経路（settings reader）」を正しく使っているかを
// まとめて検証する結合寄りのテスト。一時ディレクトリに実際の設定ファイルを書いて、本物の設定サービスで読ませる。
// 対象: `mcp get`（commands/mcp/get.ts）、`plugins marketplace list`（plugins/marketplace/list.ts）、
// `plugins list`（plugins/list.ts）。確認する性質:
//   - --scope 指定時のスコープ別の検索結果と、--json 出力の形
//   - 親コマンドの --setting-sources（読み込む設定層の選択）が各サブコマンドへ正しく伝わること
//   - プロジェクト共有の .mcp.json は --setting-sources の絞り込みとは独立して読まれること
//   - --settings（フラグ層）の上書きが、スコープを指定した検索結果を置き換えないこと
// 旧来の loadSettings を呼んだら例外にするモックで、新しい設定サービス経由であることを強制している。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Command, type CommandUnknownOpts } from '@commander-js/extra-typings';
import { CONFIG_DIR, Storage } from '@qwen-code/core';
import {
  listKnownMarketplaces,
  loadKnownMarketplacesConfig,
} from '../../../core/src/plugins/management/marketplaceManager.js';
import { createListCommand as createPluginListCommand } from './plugins/list.js';
import { createGetCommand, resolveMcpServerForCommand } from './mcp/get.js';
import { createMarketplaceListCommand } from './plugins/marketplace/list.js';
import { setFlagSettingsPath } from '../config/settings.js';
import { loadSettingsFromFlag } from '../config/flagSettings.js';

// 【補足】exitCli はプロセスを終了させないモックにする。
vi.mock('../utils/exitCli.js', () => ({ exitCli: vi.fn() }));
// 【補足】settings.js は本物を使い、旧 API の loadSettings だけ「呼ばれたら失敗」にする。
vi.mock('../config/settings.js', async (original) => ({
  ...(await original<typeof import('../config/settings.js')>()),
  loadSettings: () => {
    throw new Error('Reader must not use legacy loadSettings');
  },
}));
// 【補足】ヘッドレス（非対話）モード判定を常に false にし、出力形式を固定する。
vi.mock('@qwen-code/core', async (original) => ({
  ...(await original<typeof import('@qwen-code/core')>()),
  isHeadlessMode: () => false,
}));
// 【補足】既知のマーケットプレイス（プラグイン配布元）一覧を 3 件に固定するモック。
// どれが表示されるかは設定の blockedMarketplaces（ブロック対象）で決まり、それを下のテストで検証する。
vi.mock('../../../core/src/plugins/management/marketplaceManager.js', async (original) => ({
  ...(await original<typeof import('../../../core/src/plugins/management/marketplaceManager.js')>()),
  listKnownMarketplaces: vi.fn(() => [
    'user-market',
    'project-market',
    'visible',
  ]),
  loadKnownMarketplacesConfig: vi.fn(() => ({})),
}));
// 【補足】テストごとに作る一時ディレクトリと、捕捉した標準出力。
// write は JSON 設定ファイルを書くヘルパー、server は「名前の代わりに command で出どころが分かる」
// MCP サーバー設定を作るヘルパー（disabled: true なので get が実際に接続しに行かない）。
let root: string;
let project: string;
let user: string;
let output: string;
const write = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value));
const server = (command: string) => ({ command, disabled: true });
// 【補足】本物の CLI と同じく「親プログラム → サブコマンド」の構造を作って実行するヘルパー。
// 親に --setting-sources を定義し（複数回指定を配列に蓄積）、enablePositionalOptions() で
// 「サブコマンド名より前のオプションは親のもの」として解釈させる。
function run(command: CommandUnknownOpts, args: string[]) {
  const program = new Command()
    .enablePositionalOptions()
    .option(
      '--setting-sources <source>',
      '',
      (value, previous: string[] = []) => [...previous, value],
    );
  program.addCommand(command);
  return program.parseAsync(args, { from: 'user' });
}
// 【補足】一時ディレクトリに次の 4 つの設定ファイルを用意し、同名サーバー 'target' を各層に置く:
//   ユーザー層 settings.json（command 'user'、プロジェクトを信頼済みに登録、user-market をブロック）
//   プロジェクト層 .qwen/settings.json（command 'project'、project-market をブロック）
//   ローカル層 .qwen/settings.local.json（command 'local'）
//   プロジェクト共有 .mcp.json（command 'mcp-json'）
// cwd とグローバル設定ディレクトリを spyOn で一時ディレクトリに向け、実環境の設定に触れないようにする。
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'settings-readers-'));
  project = join(root, 'project');
  user = join(root, 'user');
  mkdirSync(join(project, CONFIG_DIR), { recursive: true });
  mkdirSync(user);
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(user);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  output = '';
  write(join(user, 'settings.json'), {
    permissions: { trustDirectories: [project] },
    mcpServers: { target: server('user') },
    blockedMarketplaces: ['user-market'],
  });
  write(join(project, CONFIG_DIR, 'settings.json'), {
    mcpServers: { target: server('project') },
    blockedMarketplaces: ['project-market'],
  });
  write(join(project, CONFIG_DIR, 'settings.local.json'), {
    mcpServers: { target: server('local') },
  });
  write(join(project, '.mcp.json'), {
    mcpServers: { target: server('mcp-json') },
  });
});
// 【補足】--settings で登録したフラグ設定パスを解除し、モックと一時ディレクトリを片付ける。
afterEach(() => {
  setFlagSettingsPath(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

// 【補足】`mcp get target --json` のスコープ別結果。スコープ未指定なら local が最初に見つかり、
// project は（旧形式の settings.json より）.mcp.json が優先、user はユーザー層の値になる。
// --json では「Status:」などの接続状態表示を含めず、設定だけを出すことも確認する。
it.each([
  [[], 'local'],
  [['--scope', 'project'], 'mcp-json'],
  [['--scope', 'user'], 'user'],
] as const)(
  'preserves scope lookup and JSON output: %j',
  async (options, expected) => {
    await run(createGetCommand(), ['get', 'target', '--json', ...options]);
    expect(output).toContain(`"command": "${expected}"`);
    expect(output).not.toContain('Status:');
  },
);
// 【補足】--setting-sources user で local / project 層の設定を外しても、.mcp.json は独立して読まれるため、
// スコープ未指定の検索は .mcp.json の値を返す。一方 --scope local を明示すると、
// local 層が読み込み対象外なので「見つからない」になる。
it('passes global sources explicitly and keeps project MCP JSON independent', async () => {
  await run(createGetCommand(), [
    '--setting-sources',
    'user',
    'get',
    'target',
    '--json',
  ]);
  expect(output).toContain('"command": "mcp-json"');
  output = '';
  await run(createGetCommand(), [
    '--setting-sources',
    'user',
    'get',
    'target',
    '--scope',
    'local',
  ]);
  expect(output).toContain('not found in local settings');
});
// 【補足】--settings（フラグ層）で同名サーバーを定義しても、--scope user の検索結果はユーザー層の値のまま。
// スコープ指定は「そのファイルに何が書かれているか」を見る操作なので、上書き層を混ぜてはいけない。
it('does not replace the scoped JSON server with flag overrides', async () => {
  const flag = join(root, 'flags.json');
  write(flag, { mcpServers: { target: server('flag') } });
  setFlagSettingsPath(flag);
  await run(createGetCommand(), ['get', 'target', '--scope', 'user', '--json']);
  expect(output).toContain('"command": "user"');
});

// 【補足】インライン JSON の --settings を読ませた場合、resolveMcpServerForCommand の結果は
// server（スコープ別の値 = 'user'）と settings（マージ済み設定 = フラグ層が勝って 'inline'）の
// 両方を持ち、それぞれ正しい値になること。
it('keeps inline flags in merged settings for a scoped MCP lookup', async () => {
  loadSettingsFromFlag(
    JSON.stringify({ mcpServers: { target: server('inline') } }),
  );
  const resolved = await resolveMcpServerForCommand('target', {
    scope: 'user',
  });
  expect(resolved?.server.command).toBe('user');
  expect(resolved?.settings.mcpServers?.['target']?.command).toBe('inline');
});
// 【補足】`plugins marketplace list --json` がブロック設定を選択中の設定層だけから集めること。
//   - 指定なし: ユーザー層とプロジェクト層の両方のブロックが効き、'visible' だけ表示
//   - --setting-sources user: ユーザー層のブロック（user-market）だけ効く
//   - --setting-sources=（空）: どの層も読まないのでブロックなし、全件表示
it.each([
  [[], ['visible']],
  [
    ['--setting-sources', 'user'],
    ['project-market', 'visible'],
  ],
  [['--setting-sources='], ['project-market', 'user-market', 'visible']],
] as const)(
  'filters marketplace list with selected settings: %j',
  async (flags, names) => {
    await run(createMarketplaceListCommand(), [...flags, 'list', '--json']);
    expect(
      JSON.parse(output).map((entry: { name: string }) => entry.name),
    ).toEqual(names);
    expect(listKnownMarketplaces).toHaveBeenCalled();
    expect(loadKnownMarketplacesConfig).toHaveBeenCalled();
  },
);

// 【補足】`plugins list` が core の listPluginsForCommand に渡す設定を検証する。
// ユーザー層では demo@mp を有効、プロジェクト層では無効にしておき:
//   1. --setting-sources user → マージ結果は有効（プロジェクト層が読まれない）
//   2. 指定なし → プロジェクト層の無効が勝ち、project 層の内容も渡される
// listPluginsForCommand は動的 import したモジュールに spyOn して、受け取った引数だけを見る。
it('loads plugins list through SettingsService with explicit source selection', async () => {
  const adapter = vi
    .spyOn(
      await import('@qwen-code/core/plugin-management'),
      'listPluginsForCommand',
    )
    .mockResolvedValue('plugins');
  write(join(user, 'settings.json'), {
    permissions: { trustDirectories: [project] },
    enabledPlugins: { 'demo@mp': true },
  });
  write(join(project, CONFIG_DIR, 'settings.json'), {
    enabledPlugins: { 'demo@mp': false },
  });
  await run(createPluginListCommand(), ['--setting-sources', 'user', 'list']);
  expect(adapter).toHaveBeenLastCalledWith(
    expect.objectContaining({
      settings: expect.objectContaining({
        merged: expect.objectContaining({
          enabledPlugins: { 'demo@mp': true },
        }),
      }),
    }),
  );
  adapter.mockClear();
  await run(createPluginListCommand(), ['list']);
  expect(adapter).toHaveBeenLastCalledWith(
    expect.objectContaining({
      settings: expect.objectContaining({
        project: expect.objectContaining({
          settings: expect.objectContaining({
            enabledPlugins: { 'demo@mp': false },
          }),
        }),
        merged: expect.objectContaining({
          enabledPlugins: { 'demo@mp': false },
        }),
      }),
    }),
  );
});
