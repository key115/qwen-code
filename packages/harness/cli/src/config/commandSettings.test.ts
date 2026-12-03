/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: resolveCommandSettings()（createCliSettingsService.ts）が返す
// 「単発コマンド用の設定ビュー（CommandSettings）」の振る舞いを検証するテスト。
// `qwen mcp add` や `qwen plugins` のように、対話セッションを起動せずに設定を読み書きする
// サブコマンドが使う経路で、次の点を確認する:
//   1. 信頼されていない（untrusted）プロジェクトの設定は読み取り上は隠すが、明示的な書き込みは許す
//   2. 旧来のローダー loadSettings()（test-utils/resolveSettings.ts）に頼らず Service 経由で動く
//   3. --setting-sources による読み込み元の絞り込み、非推奨フィールドの移行、.env の扱い
//   4. プロジェクト MCP サーバーの承認状態が保存され、再起動後も保たれる
// 一時ディレクトリに user（~/.qwen）と project を作り、実ファイルを読み書きして検証する。
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage, coreEvents } from '@qwen-code/core';
import * as legacy from '../test-utils/resolveSettings.js';
import {
  createCliSettingsService,
  resolveCommandSettings,
} from './createCliSettingsService.js';
import {
  upsertMcpServer,
  removeMcpServer,
  persistentDisableMcpServer,
} from './localSettings.js';

// 【補足】core モジュールの実装はそのまま使い、isHeadlessMode だけを false に固定する。
// vi.mock のファクトリーで original()（本物のモジュール）を展開し一部だけ上書きする書き方で、
// Java の Mockito でいう spy に近い。ヘッドレス（非対話）判定に左右されず結果を安定させる。
vi.mock('@qwen-code/core', async (original) => ({
  ...(await original<typeof import('@qwen-code/core')>()),
  isHeadlessMode: () => false,
}));
// 【補足】各テストで作り直す一時ディレクトリのパス。root の下に
// home/.qwen（ユーザー設定 = user）と project（プロジェクト）を置く。
let root: string;
let user: string;
let project: string;
// 【補足】テスト中に process.argv へ --setting-sources を追加するので、元の値を退避しておく。
const argv = process.argv;
// 【補足】各テストの前処理:
//   1. パスに日本語（中文）・空白を含む一時ディレクトリを作る（パス処理の文字化け・エスケープ不備の検出用）
//   2. Storage.getGlobalConfigDir（ユーザー設定ディレクトリ）と process.cwd をテスト用パスに差し替える
//   3. 旧来の loadSettings を「呼ばれたら例外」にして、コマンド経路が旧ローダーに戻らないことを保証する
//   4. --flag-settings のパスと argv を初期化する
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'command-settings-中文 空格-'));
  user = join(root, 'home', '.qwen');
  project = join(root, 'project');
  mkdirSync(user, { recursive: true });
  mkdirSync(join(project, '.qwen'), { recursive: true });
  vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(user);
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  vi.spyOn(legacy, 'loadSettings').mockImplementation(() => {
    throw new Error('Command must not call legacy loadSettings');
  });
  legacy.setFlagSettingsPath(undefined);
  process.argv = ['node', 'qwen'];
});
// 【補足】argv・モックを元に戻し、一時ディレクトリを削除して、テスト間の干渉を防ぐ。
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
// 【補足】オブジェクトを JSON として設定ファイルに書き出す小さなヘルパー。
function write(file: string, data: unknown) {
  writeFileSync(file, JSON.stringify(data));
}

// 【補足】フォルダー信頼（folderTrust）を有効にした状態では、未信頼プロジェクトの
// .qwen/settings.json は読み取り結果から隠される（{} に見える）が、local（settings.local.json）は見える。
// 一方、コマンドが Project スコープへ明示的に書き込むことは許され、ファイルには反映される。
// ただし merged（マージ後の実効値）には未信頼の値が混ざらないことも確認している。
// これが崩れると、悪意あるリポジトリの設定が勝手に効いてしまう（セキュリティ上の境界）。
it('keeps legacy untrusted scope reads while allowing explicit project writes', async () => {
  write(join(user, 'settings.json'), {
    security: { folderTrust: { enabled: true } },
  });
  write(join(project, '.qwen/settings.json'), {
    enabledPlugins: { project: true },
  });
  write(join(project, '.qwen/settings.local.json'), {
    enabledPlugins: { local: true },
  });
  const settings = await resolveCommandSettings(project);
  expect(settings.isTrusted).toBe(false);
  expect(settings.forScope(legacy.SettingScope.Project).settings).toEqual({});
  expect(
    settings.forScope(legacy.SettingScope.Local).settings.enabledPlugins,
  ).toEqual({ local: true });
  expect(settings.merged.enabledPlugins).toEqual({});
  expect(
    settings.setValue(
      legacy.SettingScope.Project,
      ['enabledPlugins', 'written'],
      true,
    ),
  ).toBe(true);
  expect(
    JSON.parse(readFileSync(join(project, '.qwen/settings.json'), 'utf8'))
      .enabledPlugins,
  ).toEqual({ project: true, written: true });
  expect(settings.merged.enabledPlugins).toEqual({});
});

// 【補足】localSettings.ts の MCP ヘルパー（upsertMcpServer / persistentDisableMcpServer /
// removeMcpServer）に settings を渡したとき、旧ローダーを呼ばずにその settings だけで読み書きすること。
// upsertMcpServer の戻り値は「同名サーバーが既に存在したか」で、false は新規追加を意味する。
// 最後の expect(legacy.loadSettings).not.toHaveBeenCalled() が本テストの主目的。
it('passes settings through MCP helpers without falling back to the legacy loader', async () => {
  write(join(user, 'settings.json'), {
    security: { folderTrust: { enabled: false } },
  });
  const settings = await resolveCommandSettings(project);
  expect(
    upsertMcpServer(
      'a.b',
      { command: 'node' },
      'user',
      project,
      false,
      settings,
    ),
  ).toBe(false);
  await persistentDisableMcpServer('a.b', project, settings);
  expect(
    settings.forScope(legacy.SettingScope.User).settings.mcpServers?.['a.b']
      .disabled,
  ).toBe(true);
  expect(
    removeMcpServer('a.b', 'user', project, settings)[0]?.command,
  ).toBe('node');
  expect(settings.merged.mcpServers).toEqual({});
  expect(legacy.loadSettings).not.toHaveBeenCalled();
});

// 【補足】2 つの挙動を確認する:
//   - 非推奨フィールド general.disableAutoUpdate: true が読み込み時に
//     enableAutoUpdate: false へ移行され、ファイルにも書き戻される（migration）
//   - --setting-sources user で読み込み元を user に絞ると Local スコープは readOnly 扱いになるが、
//     setValue による明示的な書き込み自体は成功する
it('retains source filtering for writes and performs deprecated-field migrations', async () => {
  write(join(user, 'settings.json'), { general: { disableAutoUpdate: true } });
  process.argv.push('--setting-sources', 'user');
  const settings = await resolveCommandSettings(project);
  expect(
    JSON.parse(readFileSync(join(user, 'settings.json'), 'utf8')).general,
  ).toEqual({ enableAutoUpdate: false });
  expect(settings.forScope(legacy.SettingScope.Local).readOnly).toBe(true);
  expect(
    settings.setValue(
      legacy.SettingScope.Local,
      ['enabledPlugins', 'memory'],
      true,
    ),
  ).toBe(true);
  expect(legacy.loadSettings).not.toHaveBeenCalled();
});

// 【補足】書き込み先の settings.local.json が壊れた JSON のとき、setValue は false を返し、
// coreEvents.emitFeedback で旧実装と同じ文言のエラー通知を出すこと。
// UI はこのイベントでユーザーにエラーを表示するため、文言の互換性も検証対象になっている。
it('preserves the legacy filesystem error feedback when writing fails', async () => {
  const settings = await resolveCommandSettings(project);
  writeFileSync(join(project, '.qwen/settings.local.json'), '{broken');
  const feedback = vi
    .spyOn(coreEvents, 'emitFeedback')
    .mockImplementation(() => {});
  expect(
    settings.setValue(legacy.SettingScope.Local, 'skills.disabled', ['demo']),
  ).toBe(false);
  expect(feedback).toHaveBeenCalledWith(
    'error',
    'Failed to save settings: Settings file contains invalid JSON. (EINVAL)',
    expect.any(Error),
  );
});

// 【補足】User / Project / Local の各スコープについて、Service 経由の書き込み（deleteValue / setValue）
// の後で loadSettings() を呼ぶと、キャッシュではなく新しい結果オブジェクトが返ること（not.toBe = 参照が別）。
// it.each は JUnit の @ParameterizedTest に相当し、配列の各要素で同じテストを繰り返す。%s に値が入る。
// このテストだけは本物の loadSettings を使うため、beforeEach の例外モックを mockRestore() で解除している。
it.each([legacy.SettingScope.User, legacy.SettingScope.Project, legacy.SettingScope.Local] as const)(
  'updates future projections after a Service write to %s',
  async (scope) => {
    vi.mocked(legacy.loadSettings).mockRestore();
    legacy.clearSettingsCache();
    write(join(user, 'settings.json'), {
      security: { folderTrust: { enabled: false } },
    });
    const before = legacy.loadSettings(project);
    const settings = await resolveCommandSettings(project);
    expect(settings.deleteValue(scope, ['enabledPlugins', 'absent'])).toBe(
      true,
    );
    expect(legacy.loadSettings(project)).not.toBe(before);
    expect(settings.setValue(scope, ['enabledPlugins', 'written'], true)).toBe(
      true,
    );
    const after = legacy.loadSettings(project);
    expect(after).not.toBe(before);
    // Every resolution is independent; persisted writes reach future readers.
    // 設定の解決は呼び出しごとに独立する。保存した変更は以降の読み込みに反映される。
    expect(settings.forScope(scope).settings.enabledPlugins?.['written']).toBe(true);
    legacy.clearSettingsCache();
  },
);

// 【補足】プロジェクトの MCP サーバー（.mcp.json 等で定義されたもの）を使ってよいかの承認・拒否・
// 全承認・リセットが、mcp/projectMcpApproval.ts の関数経由でユーザー設定に保存されること。
// 名前の大文字小文字（'server' と 'SERVER'）を区別せず同一サーバーとして扱い、
// 承認すると拒否リストから外れ、拒否すると承認リストから外れる、という相互排他も確認している。
// await import(...) は動的 import（実行時にモジュールを読み込む ESM の構文）。
it('persists project MCP approval decisions through the Service snapshot', async () => {
  const {
    approveProjectMcpServer,
    rejectProjectMcpServer,
    approveAllProjectMcpServers,
    resetProjectMcpChoices,
  } = await import('./mcp/projectMcpApproval.js');
  write(join(user, 'settings.json'), {
    mcp: {
      enabledProjectMcpServers: ['keep'],
      disabledProjectMcpServers: ['SERVER'],
    },
  });
  const settings = await resolveCommandSettings(project);
  expect(approveProjectMcpServer('server', settings)).toBe(true);
  expect(settings.merged.mcp.enabledProjectMcpServers).toEqual([
    'keep',
    'server',
  ]);
  expect(settings.merged.mcp.disabledProjectMcpServers).toEqual([]);
  expect(rejectProjectMcpServer('SERVER', settings)).toBe(true);
  expect(settings.merged.mcp.enabledProjectMcpServers).toEqual(['keep']);
  expect(settings.merged.mcp.disabledProjectMcpServers).toEqual(['SERVER']);
  expect(approveAllProjectMcpServers(settings)).toBe(true);
  expect(settings.merged.mcp.enableAllProjectMcpServers).toBe(true);
  expect(resetProjectMcpChoices(settings)).toBe(true);
  expect(
    JSON.parse(readFileSync(join(user, 'settings.json'), 'utf8')).mcp,
  ).toEqual({
    enabledProjectMcpServers: [],
    disabledProjectMcpServers: [],
    enableAllProjectMcpServers: false,
  });
  expect(legacy.loadSettings).not.toHaveBeenCalled();
});

// 【補足】秘密情報の漏えい防止テスト。プロジェクト設定の MCP ヘッダーに ${CMD_ENV_SECRET} という
// プレースホルダーがあり、.qwen/.env に実際の値がある状況で:
//   1. resolveCommandSettings により .env が process.env に読み込まれる
//   2. しかしスコープ別の設定値はプレースホルダーのまま（展開済みの値にならない）
//   3. upsertMcpServer で .mcp.json に書き出しても、秘密の実値はファイルに書かれない
// 展開後の値を書き戻すと、リポジトリにトークンがコミットされる事故につながるため重要。
it('keeps placeholders when project settings are copied into .mcp.json', async () => {
  const secret = 'secret-value-should-stay-out-of-the-file';
  write(join(user, 'settings.json'), {
    security: { folderTrust: { enabled: false } },
  });
  const configDir = new Storage(project).getConfigDir();
  mkdirSync(configDir, { recursive: true });
  write(join(configDir, 'settings.json'), {
    mcpServers: {
      svc: {
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer ${CMD_ENV_SECRET}' },
      },
    },
  });
  writeFileSync(join(configDir, '.env'), `CMD_ENV_SECRET=${secret}\n`);
  delete process.env['CMD_ENV_SECRET'];
  try {
    const settings = await resolveCommandSettings(project);
    expect(process.env['CMD_ENV_SECRET']).toBe(secret);
    // Loading .env must not retroactively expand the snapshot copied to disk.
    // .env を後から読み込んでも、すでにディスクにコピーしたスナップショットの値が遡って展開されることはない。
    expect(
      settings.forScope(legacy.SettingScope.Project).settings.mcpServers?.[
        'svc'
      ]?.headers,
    ).toEqual({ Authorization: 'Bearer ${CMD_ENV_SECRET}' });

    upsertMcpServer(
      'added',
      { type: 'http', url: 'https://added.example.com/mcp' },
      'project',
      project,
      false,
      settings,
    );
    const written = readFileSync(join(project, '.mcp.json'), 'utf8');
    expect(written).toContain('Bearer ${CMD_ENV_SECRET}');
    expect(written).not.toContain(secret);
  } finally {
    delete process.env['CMD_ENV_SECRET'];
  }
});

// 【補足】--setting-sources user でプロジェクト由来の設定を除外した場合、プロジェクトの .env も
// 読み込まれない（process.env に入らず、URL の $CMD_ENV_TENANT も展開されない）こと。
it('does not read the project .env when the project sources are excluded', async () => {
  write(join(user, 'settings.json'), {
    security: { folderTrust: { enabled: false } },
    mcpServers: {
      svc: { type: 'http', url: 'https://$CMD_ENV_TENANT.example.com/mcp' },
    },
  });
  const configDir = new Storage(project).getConfigDir();
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, '.env'), 'CMD_ENV_TENANT=acme\n');
  delete process.env['CMD_ENV_TENANT'];
  process.argv.push('--setting-sources', 'user');
  try {
    const settings = await resolveCommandSettings(project);
    expect(process.env['CMD_ENV_TENANT']).toBeUndefined();
    expect(
      settings.forScope(legacy.SettingScope.User).settings.mcpServers?.['svc']
        ?.url,
    ).toBe('https://$CMD_ENV_TENANT.example.com/mcp');
  } finally {
    delete process.env['CMD_ENV_TENANT'];
  }
});

// 【補足】フォルダー信頼が有効でプロジェクトが未信頼なら、そのプロジェクトの .env も読まない。
// 未信頼リポジトリの .env が環境変数を汚染するのを防ぐセキュリティ上の確認。
it('does not read an untrusted project .env', async () => {
  write(join(user, 'settings.json'), {
    security: { folderTrust: { enabled: true } },
  });
  const configDir = new Storage(project).getConfigDir();
  mkdirSync(configDir, { recursive: true });
  write(join(configDir, 'settings.json'), {});
  writeFileSync(join(configDir, '.env'), 'CMD_ENV_TRUST=acme\n');
  delete process.env['CMD_ENV_TRUST'];
  try {
    const settings = await resolveCommandSettings(project);
    expect(settings.isTrusted).toBe(false);
    expect(process.env['CMD_ENV_TRUST']).toBeUndefined();
  } finally {
    delete process.env['CMD_ENV_TRUST'];
  }
});

// 【補足】.mcp.json の alpha / beta は最初「保留（pending = 未承認）」として列挙されるが、
// 全承認した後に設定を作り直す（= 再起動を模擬する）と保留が空になることを確認する。
// 承認状態がメモリ上だけでなくファイルに永続化されていることの検証。
it('keeps project MCP approvals across a restart', async () => {
  const { getPendingProjectMcpServers } = await import('./config.js');
  const { approveAllProjectMcpServers } = await import(
    './mcp/projectMcpApproval.js'
  );
  write(join(user, 'settings.json'), {
    security: { folderTrust: { enabled: true } },
  });
  write(join(project, '.mcp.json'), {
    mcpServers: {
      alpha: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
      beta: { command: 'node', args: ['-e', ''] },
    },
  });

  // Same projection the app passes around; resolveCommandSettings narrows the
  // same resolved object to CommandSettings, which the pending check cannot use.
  // アプリ内で共有するものと同じ設定ビュー。resolveCommandSettings は
  // 同じオブジェクトを CommandSettings 型に絞るが、保留状態の判定にはその型を使えない。
  const resolveLoaded = () =>
    createCliSettingsService({ hideUntrustedProject: true }).resolve({
      projectPath: project,
    });

  const first = resolveLoaded();
  expect(
    Object.keys(getPendingProjectMcpServers(first, project)).sort(),
  ).toEqual(['alpha', 'beta']);
  expect(approveAllProjectMcpServers(first)).toBe(true);

  // A restart resolves a fresh settings projection from the same files.
  // 再起動すると、同じファイルから新しい設定ビューを作る。
  const second = resolveLoaded();
  expect(getPendingProjectMcpServers(second, project)).toEqual({});
});
