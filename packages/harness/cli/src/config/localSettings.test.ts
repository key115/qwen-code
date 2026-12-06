/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: localSettings.ts の MCP サーバー設定の書き込み関数
// （upsertMcpServer = 追加/更新、removeMcpServer = 削除、persistentEnable/DisableMcpServer = 永続的な有効化/無効化）
// のテスト。`qwen mcp add/remove` などのサブコマンドから使われる。主な観点:
//   1. 設定ファイルにある未知のフィールド（プロバイダー固有のメタデータ等）を書き換え時に失わないこと
//   2. 実行時の値（settings = 環境変数展開後）ではなく、ディスク上の元の値（originalSettings）を基準に書くこと
//   3. project スコープでは .mcp.json（mcp/projectMcpJson.ts）と旧 settings.json の両方を扱うこと
// 設定サービスは本物を使わず、メモリ上の偽物（configureSettingsScope）で置き換えている。
import type { CommandSettings } from './createCliSettingsService.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  persistentDisableMcpServer,
  persistentEnableMcpServer,
  removeMcpServer,
  upsertMcpServer,
  type McpScope,
} from './localSettings.js';

// 【補足】.mcp.json の読み書き関数のモック。vi.mock のファクトリーから参照するため vi.hoisted で先に作る。
const mocks = vi.hoisted(() => ({
  loadProjectMcpJson: vi.fn(),
  writeProjectMcpJson: vi.fn(),
}));

// 【補足】ホームディレクトリを固定し、sessionLogger をダミーにして、実環境に依存しないようにする。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    homedir: () => '/home/user',
    sessionLogger: { setExitContext: vi.fn() },
  };
});

// 【補足】settings.js は重い依存を多く持つため、localSettings.ts が使う SettingScope の列挙値だけを持つ偽物に差し替える。
vi.mock('./settings.js', () => ({
  SettingScope: {
    User: 'User',
    Project: 'Project',
    Local: 'Local',
  },
}));

// 【補足】.mcp.json の読み書きをモック関数経由にし、テストごとに戻り値や書き込み内容を検査できるようにする。
vi.mock('./mcp/projectMcpJson.js', () => ({
  loadProjectMcpJson: (...args: unknown[]) =>
    mocks.loadProjectMcpJson(...args),
  writeProjectMcpJson: (...args: unknown[]) =>
    mocks.writeProjectMcpJson(...args),
  getProjectMcpJsonPath: () => '/workspace/.mcp.json',
}));

// 【補足】configureSettingsScope() が作る偽の設定オブジェクト。各テストが関数に渡して使う。
let settings: CommandSettings;

type ScopeName = 'User' | 'Project' | 'Local';

// 【補足】指定スコープ（User / Project / Local）だけに MCP サーバー定義を持つ偽の CommandSettings を作るヘルパー。
//   - runtimeServers: 実行時に見える値（settings。環境変数の展開などが済んだもの）
//   - persistedServers: ディスク上の元の値（originalSettings）。書き込みはこちらに対して行われる
// mutateScope / updateValue は本物と同じく「editor（get/set/delete）を受け取るコールバック」形式で、
// ドット区切り文字列またはパス配列でネストした値を読み書きする。戻り値の files で書き込み結果を検査する。
function configureSettingsScope(
  scope: ScopeName,
  runtimeServers: Record<string, unknown>,
  persistedServers: Record<string, unknown>,
): Record<ScopeName, { settings: Record<string, unknown>; originalSettings: Record<string, unknown>; path: string }> {
  const emptyFile = { settings: {}, originalSettings: {}, path: '' };
  const files: Record<ScopeName, typeof emptyFile> = {
    User: emptyFile,
    Project: emptyFile,
    Local: emptyFile,
  };
  files[scope] = {
    settings: { mcpServers: runtimeServers },
    originalSettings: { mcpServers: persistedServers },
    path: '/settings.json',
  };
  const getPath = (root: Record<string, unknown>, path: string | readonly string[]) => {
    const keys = typeof path === 'string' ? path.split('.') : [...path];
    return keys.reduce<unknown>(
      (current, key) =>
        current && typeof current === 'object'
          ? (current as Record<string, unknown>)[key]
          : undefined,
      root,
    );
  };
  const setPath = (
    root: Record<string, unknown>,
    path: string | readonly string[],
    value: unknown,
  ) => {
    const keys = typeof path === 'string' ? path.split('.') : [...path];
    const last = keys.pop();
    if (!last) return false;
    let current = root;
    for (const key of keys) {
      if (!current[key] || typeof current[key] !== 'object') current[key] = {};
      current = current[key] as Record<string, unknown>;
    }
    if (value === undefined) delete current[last];
    else current[last] = value;
    return true;
  };
  const mutateScope = vi.fn(
    (
      requestedScope: ScopeName,
      mutation: (editor: {
        get(path: string | readonly string[]): unknown;
        set(path: string | readonly string[], value: unknown): boolean;
        delete(path: string | readonly string[]): boolean;
      }) => void,
    ) => {
      const root = files[requestedScope].originalSettings;
      mutation({
        get: (path: string | readonly string[]) => getPath(root, path),
        set: (path: string | readonly string[], value: unknown) =>
          setPath(root, path, value),
        delete: (path: string | readonly string[]) =>
          setPath(root, path, undefined),
      });
      return true;
    },
  );
  settings = {
    forScope: (requestedScope: ScopeName) => files[requestedScope],
    mutateScope,
    updateValue: (
      requestedScope: ScopeName,
      path: string | readonly string[],
      updater: (current: unknown) => unknown,
    ) =>
      mutateScope(requestedScope, (editor: {
        get(path: string | readonly string[]): unknown;
        set(path: string | readonly string[], value: unknown): boolean;
      }) => editor.set(path, updater(editor.get(path)))),
  } as unknown as CommandSettings;
  return files;
}

// 【補足】スキーマに無い未知のフィールド（hostEndpoint、oauth.providerSpecificOption）を含むサーバー定義。
// 書き込み処理がこれらを落とさずに保持するかを確認するために使う。
const providerMetadata = {
  hostEndpoint: 'https://mcp.example.com/server',
  type: 'http',
  url: 'https://mcp.example.com',
  oauth: { providerSpecificOption: true },
};

describe('settings-backed MCP writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadProjectMcpJson.mockReturnValue({});
  });

  // 【補足】永続的な有効化/無効化は、cwd に指定した元プロジェクト（/original）の .mcp.json だけを更新し、
  // 同じサーバー名を持つ別の作業ツリー（git worktree を想定した /worktree）には影響しないこと。
  // 有効化すると disabled フィールドは削除され、無効化すると disabled: true が付く。
  // `...(!enabled && { disabled: true })` は条件が偽のとき false を展開（= 何も追加しない）する書き方。
  it.each([true, false])(
    'updates only the original project when enabled=%s',
    async (enabled) => {
      configureSettingsScope('User', {}, {});
      const original = {
        server: { command: 'original-server', disabled: enabled },
      };
      const worktree = {
        server: { command: 'worktree-server', disabled: enabled },
      };
      const projects: Record<string, Record<string, unknown>> = {
        '/original': original,
        '/worktree': worktree,
      };
      mocks.loadProjectMcpJson.mockImplementation((cwd) => projects[cwd] ?? {});
      mocks.writeProjectMcpJson.mockImplementation((cwd, servers) => {
        projects[cwd] = servers;
      });

      if (enabled) {
        await persistentEnableMcpServer('server', '/original', settings);
      } else {
        await persistentDisableMcpServer('server', '/original', settings);
      }

      expect(projects['/original']).toEqual({
        server: {
          command: 'original-server',
          ...(!enabled && { disabled: true }),
        },
      });
      expect(projects['/worktree']).toEqual(worktree);
    },
  );

  it.each([
    ['user', 'User'],
    ['local', 'Local'],
  // 【補足】user / local スコープで新しいサーバーを追加しても、既存サーバーの未知フィールドが残ること
  // （実行時の値ではなくディスク上の値を基準に書き込むため）。
  ] as const)('preserves unknown fields when adding in %s scope', (scope, settingScope) => {
    const files = configureSettingsScope(
      settingScope,
      { existing: { type: 'http', url: 'https://mcp.example.com' } },
      { existing: providerMetadata },
    );

    upsertMcpServer(
      'added',
      { command: 'example' },
      scope as McpScope,
      '/workspace',
      false,
      settings,
    );

    expect(files[settingScope].originalSettings['mcpServers']).toEqual({
      existing: providerMetadata,
      added: { command: 'example' },
    });
  });

  it.each([
    ['user', 'User'],
    ['local', 'Local'],
  // 【補足】削除時も、残すサーバーの未知フィールドが失われないこと。
  ] as const)('preserves unknown fields when removing in %s scope', (scope, settingScope) => {
    const files = configureSettingsScope(
      settingScope,
      {
        keep: { type: 'http', url: 'https://mcp.example.com' },
        remove: { command: 'remove-me' },
      },
      {
        keep: providerMetadata,
        remove: { command: 'remove-me' },
      },
    );

    removeMcpServer('remove', scope as McpScope, '/workspace', settings);

    expect(files[settingScope].originalSettings['mcpServers']).toEqual({
      keep: providerMetadata,
    });
  });

  // 【補足】removeMcpServer は削除したエントリーを返すが、それは実行時の展開済みの値（'a'）ではなく
  // ファイルに書かれていたままの値（'$TENANT'）であること。呼び出し元が表示や復元に使っても秘密値が漏れない。
  it('returns a removed settings entry as written', () => {
    configureSettingsScope(
      'User',
      { svc: { url: 'https://mcp.example.com', headers: { 'X-Tenant': 'a' } } },
      { svc: { url: 'https://mcp.example.com', headers: { 'X-Tenant': '$TENANT' } } },
    );

    expect(removeMcpServer('svc', 'user', '/workspace', settings)).toEqual([
      { url: 'https://mcp.example.com', headers: { 'X-Tenant': '$TENANT' } },
    ]);
  });

  // 【補足】読み込み後に別プロセスがファイルを書き換えた（競合 = race condition）場合でも、
  // 返り値はトランザクション内で実際に削除した値（B）になること。古いキャッシュ（A）を返さない。
  it('returns the entry the transaction actually deleted after a concurrent rewrite', () => {
    // Loaded as A; another process has since rewritten it to B, which is
    // what the delete transaction reads and removes.
    // 最初の読み込み時の値は A だが、その後ほかのプロセスが B に書き換えている。
    // 削除トランザクションが読み込んで削除するのは B。
    const loaded = {
      settings: { mcpServers: { svc: { url: 'https://a.example.com' } } },
      originalSettings: { mcpServers: { svc: { url: 'https://a.example.com' } } },
      path: '',
    };
    const onDisk: Record<string, unknown> = { svc: { url: 'https://b.example.com' } };
    const raced = {
      forScope: () => loaded,
      mutateScope: (
        _scope: unknown,
        mutation: (editor: {
          get(path: readonly string[]): unknown;
          delete(path: readonly string[]): boolean;
        }) => void,
      ) => {
        mutation({
          get: (path) => onDisk[path[1] ?? ''],
          delete: (path) => delete onDisk[path[1] ?? ''],
        });
        return true;
      },
    } as unknown as typeof settings;

    expect(removeMcpServer('svc', 'user', '/workspace', raced)).toEqual([
      { url: 'https://b.example.com' },
    ]);
    expect(onDisk).toEqual({});
  });

  // 【補足】project スコープの追加:
  //   1. rejectExisting（第 5 引数）= true で既存名なら、書き込まずに true（既存あり）を返す
  //   2. 新規名なら旧 settings.json の定義（legacy）と既存の .mcp.json を合わせたものに追加し、.mcp.json に書き出す
  it('keeps the baseline project map write and duplicate check', () => {
    configureSettingsScope('Project', { legacy: { command: 'legacy' } }, {});
    mocks.loadProjectMcpJson.mockReturnValue({
      existing: { command: 'existing' },
    });

    expect(
      upsertMcpServer('existing', { command: 'new' }, 'project', '/workspace', true, settings),
    ).toBe(true);
    expect(mocks.writeProjectMcpJson).not.toHaveBeenCalled();
    expect(
      upsertMcpServer('added', { command: 'added' }, 'project', '/workspace', false, settings),
    ).toBe(false);
    expect(mocks.writeProjectMcpJson).toHaveBeenCalledWith('/workspace', {
      legacy: { command: 'legacy' },
      existing: { command: 'existing' },
      added: { command: 'added' },
    });
  });

  // 【補足】project スコープの削除は .mcp.json と旧 settings.json の両方から同名エントリーを消し、
  // 削除した値を両方とも返す（.mcp.json 側が先）。settings.json 側の他のエントリー（keep）は残る。
  it('removes project and legacy settings entries without reverting the settings transaction', () => {
    const files = configureSettingsScope('Project', {}, {
      remove: { command: 'legacy' },
      keep: { command: 'keep' },
    });
    mocks.loadProjectMcpJson.mockReturnValue({ remove: { command: 'project' } });

    expect(
      removeMcpServer('remove', 'project', '/workspace', settings),
    ).toEqual([{ command: 'project' }, { command: 'legacy' }]);
    expect(mocks.writeProjectMcpJson).toHaveBeenCalledWith('/workspace', {});
    expect(files.Project.originalSettings['mcpServers']).toEqual({
      keep: { command: 'keep' },
    });
  });

  // 【補足】永続的な無効化は disabled: true を足すだけで、他の未知フィールドは保持すること。
  it('preserves unknown fields when persistently disabling', async () => {
    const files = configureSettingsScope(
      'User',
      { existing: { type: 'http', url: 'https://mcp.example.com' } },
      { existing: providerMetadata },
    );

    await persistentDisableMcpServer('existing', process.cwd(), settings);

    expect(files.User.originalSettings['mcpServers']).toEqual({
      existing: { ...providerMetadata, disabled: true },
    });
  });

  // 【補足】永続的な有効化は disabled を取り除くだけで、他の未知フィールドは保持すること。
  it('preserves unknown fields when persistently enabling', async () => {
    const files = configureSettingsScope(
      'User',
      { existing: { type: 'http', url: 'https://mcp.example.com', disabled: true } },
      { existing: { ...providerMetadata, disabled: true } },
    );

    await persistentEnableMcpServer('existing', process.cwd(), settings);

    expect(files.User.originalSettings['mcpServers']).toEqual({
      existing: providerMetadata,
    });
  });
});
