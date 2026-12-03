/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能マニフェスト（../qwen-extension.json）と、管理者向けの設定例
// （../examples/*.json）が、文書化されたセキュリティ上の前提どおりの内容になっているかを固定するテスト。
// 設定例は管理者がコピーして使うため、例が誤っていると「ツールが広く公開される」「ローカルに会話が保存される」
// などの事故に直結する。JSON の中身を読み込んで期待値と比較するだけで、サーバーの起動はしない
// （一部のテストは loadConfig / createProvider で読み込み可能かも確かめる）。
// 用語: Extension = Qwen Code の拡張機能、MCP サーバー = モデルが呼べるツールを提供する外部プロセス、
// Hook = 特定のイベント（プロンプト送信やツール実行前）で起動される外部コマンド。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { createProvider } from './providers.js';

describe('extension manifest', () => {
  // 【補足】本体の拡張マニフェストは MCP サーバー external-context のツールのうち context_search だけを公開し
  // （includeTools で許可リスト化）、フックは含まない。書き込みツール context_remember やフックは管理者が別途明示的に設定する。
  it('exposes only the retrieval tool', async () => {
    const manifest = JSON.parse(
      await readFile(
        new URL('../qwen-extension.json', import.meta.url),
        'utf8',
      ),
    );

    expect(manifest.mcpServers?.['external-context']?.includeTools).toEqual([
      'context_search',
    ]);
    expect(manifest.hooks).toBeUndefined();
  });

  // 【補足】プロバイダー側が提供する Remote MCP 拡張の例: HTTP の MCP エンドポイントに OAuth で接続し、
  // 検索ツールだけを公開する。マニフェストに認証ヘッダー・トークン・秘密情報・trust（ツール実行の自動承認）などの
  // 文字列が一切含まれないことを正規表現で確認する。
  it('keeps the remote provider Extension OAuth-only and retrieval-only', async () => {
    const manifest = await readJson(
      '../examples/provider-extension-remote/qwen-extension.json',
    );
    const server = manifest.mcpServers?.['provider-context-remote-example'];

    expect(Object.keys(manifest.mcpServers ?? {})).toEqual([
      'provider-context-remote-example',
    ]);
    expect(server).toEqual({
      httpUrl: 'https://context.example.com/mcp',
      timeout: 8000,
      includeTools: ['context_search'],
      oauth: {
        enabled: true,
        scopes: ['context.read'],
        audiences: ['https://context.example.com/mcp'],
      },
    });
    expect(JSON.stringify(manifest)).not.toMatch(
      /authorization|token|secret|api.?key|trust/i,
    );
  });

  // 【補足】ローカル実行型のプロバイダー拡張の例: node で dist/main.js を起動し、接続先と資格情報は
  // `${...}` 形式のプレースホルダーで環境変数から受け取る（Qwen Code が展開する）。
  // settings や trust は持たず、package.json は依存なしの単一バンドル（esbuild の --bundle）でビルドする前提を確認する。
  it('keeps the local provider Extension self-contained and retrieval-only', async () => {
    const manifest = await readJson(
      '../examples/provider-extension-local/qwen-extension.json',
    );
    const server = manifest.mcpServers?.['provider-context-local-example'];
    const packageJson = await readJson(
      '../examples/provider-extension-local/package.json',
    );

    expect(Object.keys(manifest.mcpServers ?? {})).toEqual([
      'provider-context-local-example',
    ]);
    expect(server).toEqual({
      command: 'node',
      args: ['${extensionPath}${/}dist${/}main.js'],
      cwd: '${extensionPath}',
      env: {
        PROVIDER_CONTEXT_BASE_URL: '${PROVIDER_CONTEXT_BASE_URL}',
        PROVIDER_CONTEXT_TOKEN: '${PROVIDER_CONTEXT_TOKEN}',
      },
      timeout: 8000,
      includeTools: ['context_search'],
    });
    expect(manifest.settings).toBeUndefined();
    expect(server?.trust).toBeUndefined();
    expect(packageJson.scripts?.build).toContain('--bundle');
    expect(packageJson.dependencies).toBeUndefined();
  });

  // 【補足】auto-recall 用のユーザー設定例（POSIX / Windows）が、UserPromptSubmit フック 1 つだけを持ち、
  // MCP サーバーを持たないことを確認する。コマンドは node と auto-recall.js を絶対パスで指定（PATH 依存を避ける）、
  // Windows は PowerShell の呼び出し演算子 `&` を使う。timeout は 8 秒（フック内部の制限 6.5 秒より長い）。
  it.each([
    {
      platform: 'posix',
      command:
        "exec '/absolute/path/to/node' '/administrator/path/to/qwen-code/integrations/external-context/dist/auto-recall.js'",
      shell: undefined,
    },
    {
      platform: 'windows',
      command:
        "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\administrator\\qwen-code\\integrations\\external-context\\dist\\auto-recall.js'",
      shell: 'powershell',
    },
  ])(
    'keeps the managed auto-recall $platform profile Hook-only',
    async ({ platform, command, shell }) => {
      const settings = await readJson(
        `../examples/managed-auto-recall-user-settings-${platform}.json`,
      );
      const events = Object.keys(settings.hooks ?? {});
      const groups = settings.hooks?.UserPromptSubmit ?? [];
      const group = groups[0];
      const hooks = group?.hooks ?? [];
      const hook = hooks[0];

      expect(settings.$version).toBe(4);
      expect(settings.mcpServers).toBeUndefined();
      expect(events).toEqual(['UserPromptSubmit']);
      expect(groups).toHaveLength(1);
      expect(group?.matcher).toBe('*');
      expect(hooks).toHaveLength(1);
      // 【補足】`...(shell === undefined ? {} : { shell })` は、shell が未定義ならプロパティ自体を付けない条件付きスプレッド。
      expect(hook).toEqual({
        type: 'command',
        command,
        ...(shell === undefined ? {} : { shell }),
        timeout: 8,
        name: 'external-context-auto-recall',
        statusMessage: 'Retrieving external context',
      });
    },
  );

  // 【補足】auto-recall の設定例は version 2 形式で、リポジトリルートとフック用タイムアウト 1500ms を持つことを確認する。
  it.each(['generic-http', 'mem0'])(
    'uses v2 for the managed auto-recall %s provider',
    async (provider) => {
      const config = await readJson(`../examples/auto-recall-${provider}.json`);

      expect(config).toMatchObject({
        version: 2,
        autoRecall: {
          repositoryRoot: '/absolute/path/to/repository',
          timeoutMs: 1500,
        },
      });
    },
  );

  // 【補足】auto-recall 用のシステム設定例が、会話記録・投機実行（speculation）・ネイティブのメモリー機能・テレメトリーなどの
  // ローカル保存や外部送信をすべて無効にし、メモリー関連のスラッシュコマンドも無効化していることを確認する。
  // 外部コンテキストを使う環境で、社内情報が別経路でローカルや外部に残らないようにするための管理者設定。
  it('disables local persistence and native memory in the auto profile', async () => {
    const settings = await readJson(
      '../examples/managed-auto-recall-system-settings.json',
    );

    expect(settings).toMatchObject({
      $version: 4,
      disableAllHooks: false,
      general: { chatRecording: false },
      ui: { enableSpeculation: false },
      memory: {
        enableManagedAutoMemory: false,
        enableManagedAutoDream: false,
        enableTeamMemory: false,
        enableTeamMemorySync: false,
        enableAutoSkill: false,
      },
      tools: { approvalMode: 'default', autoAccept: false },
      privacy: { usageStatisticsEnabled: false },
      telemetry: {
        enabled: false,
        logPrompts: false,
        includeSensitiveSpanAttributes: false,
      },
    });
    expect(settings.slashCommands?.disabled).toEqual(
      expect.arrayContaining(['memory', 'remember', 'forget', 'dream', 'cd']),
    );
    expect(settings.hooks).toBeUndefined();
  });

  // 【補足】Mem0 書き込み用のユーザー設定例が、PreToolUse フック（ツール実行直前に呼ばれる）1 つだけを持ち、
  // matcher で context_remember ツールに限定して書き込み確認フック（write-confirmation.js）を起動することを確認する。
  it.each([
    {
      platform: 'posix',
      command:
        "exec '/absolute/path/to/node' '/administrator/path/to/qwen-code/integrations/external-context/dist/write-confirmation.js'",
      shell: undefined,
    },
    {
      platform: 'windows',
      command:
        "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\administrator\\qwen-code\\integrations\\external-context\\dist\\write-confirmation.js'",
      shell: 'powershell',
    },
  ])(
    'pins the managed Mem0 write $platform confirmation Hook',
    async ({ platform, command, shell }) => {
      const settings = await readJson(
        `../examples/managed-mem0-write-user-settings-${platform}.json`,
      );
      const events = Object.keys(settings.hooks ?? {});
      const groups = settings.hooks?.PreToolUse ?? [];
      const group = groups[0];
      const hooks = group?.hooks ?? [];
      const hook = hooks[0];

      expect(settings.$version).toBe(4);
      expect(events).toEqual(['PreToolUse']);
      expect(groups).toHaveLength(1);
      expect(group?.matcher).toBe('mcp__external-context__context_remember');
      expect(hooks).toHaveLength(1);
      expect(hook).toEqual({
        type: 'command',
        command,
        ...(shell === undefined ? {} : { shell }),
        timeout: 8,
        name: 'external-context-memory-write-confirmation',
        statusMessage: 'Confirming external memory write',
      });
    },
  );

  // 【補足】書き込み用の管理 MCP 設定例が external-context サーバー 1 つだけで、公開ツールが検索と書き込みの 2 つに限定されることを確認する。
  it('keeps the managed Mem0 write MCP surface narrow', async () => {
    const mcp = await readJson('../examples/managed-mem0-write-mcp.json');
    const server = mcp.mcpServers?.['external-context'];

    expect(Object.keys(mcp.mcpServers ?? {})).toEqual(['external-context']);
    expect(server).toEqual({
      command: '/absolute/path/to/node',
      args: [
        '/administrator/path/to/qwen-code/integrations/external-context/dist/main.js',
      ],
      cwd: '/administrator/path/to/qwen-code/integrations/external-context',
      includeTools: ['context_search', 'context_remember'],
    });
  });

  // 【補足】書き込み用の設定例が厳密にこの内容（v1 + write.enabled + Mem0 Platform V3）であることを確認する。
  it('uses strict v1 Mem0 configuration for managed writes', async () => {
    const config = await readJson('../examples/mem0-write.json');

    expect(config).toEqual({
      version: 1,
      timeoutMs: 5000,
      write: { enabled: true },
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'repository-memory',
      },
    });
  });
  // 【補足】PolarDB Mem0 の設定例について、(1) 内容が期待どおり、(2) `<...>` プレースホルダーを実値に置き換えれば
  // loadConfig で読み込め、createProvider でプロバイダーを生成できる（例として実際に使える）ことを確認する。
  it('keeps the PolarDB Mem0 example loadable after placeholder substitution', async () => {
    const config = await readJson('../examples/polardb-mem0.json');

    expect(config).toEqual({
      version: 1,
      timeoutMs: 5000,
      provider: {
        type: 'mem0',
        preset: 'aliyun-polardb-mysql-2026-08',
        endpoint: {
          origin: 'https://<your-polardb-mem0-endpoint>',
          basePath: '',
        },
        credentialEnv: 'MEM0_API_KEY',
        scope: {
          userId: '<your-user-id>',
          agentId: 'qwen-code',
        },
      },
    });

    const substituted = JSON.parse(
      JSON.stringify(config)
        .replaceAll('<your-polardb-mem0-endpoint>', 'mem0.example.internal')
        .replaceAll('<your-user-id>', 'example-user'),
    );
    const directory = await mkdtemp(
      join(tmpdir(), 'external-context-example-'),
    );
    try {
      const configPath = join(directory, 'config.json');
      await writeFile(configPath, JSON.stringify(substituted));

      const loaded = await loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: configPath,
        MEM0_API_KEY: 'example-key',
      });
      expect(loaded.provider).toMatchObject({
        type: 'mem0',
        preset: 'aliyun-polardb-mysql-2026-08',
        scope: { userId: 'example-user', agentId: 'qwen-code' },
      });
      expect(() => createProvider(loaded.provider)).not.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // The console hands out a plain-HTTP address and port, which the URL policy
  // rejects. This example is the one path that needs no policy opt-in: the
  // relay carries the credential and the memories, and loopback HTTP loads
  // without enabling non-loopback insecure HTTP.
  // 日本語
  // コンソールが払い出すのは平文 HTTP のアドレスとポートで、URL ポリシーはこれを拒否する。この例は
  // ポリシーの明示的な許可（opt-in）を必要としない唯一の経路である: 資格情報と記憶内容は中継（relay）が運び、
  // ループバックの HTTP であれば、ループバック以外への非安全な HTTP を有効にせずに読み込める。
  // 【補足】つまり、ローカルの中継プロセス（127.0.0.1:8080）経由で PolarDB にアクセスする構成なら allowInsecureHttp は不要。
  it('keeps the PolarDB loopback example loadable with no policy opt-in', async () => {
    const config = await readJson('../examples/polardb-mem0-loopback.json');

    expect(config).toEqual({
      version: 1,
      timeoutMs: 5000,
      provider: {
        type: 'mem0',
        preset: 'aliyun-polardb-mysql-2026-08',
        endpoint: { origin: 'http://127.0.0.1:8080', basePath: '' },
        credentialEnv: 'MEM0_API_KEY',
        scope: { userId: '<your-user-id>', agentId: 'qwen-code' },
      },
    });

    const substituted = JSON.parse(
      JSON.stringify(config).replaceAll('<your-user-id>', 'example-user'),
    );
    const directory = await mkdtemp(
      join(tmpdir(), 'external-context-example-'),
    );
    try {
      const configPath = join(directory, 'config.json');
      await writeFile(configPath, JSON.stringify(substituted));

      const loaded = await loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: configPath,
        MEM0_API_KEY: 'example-key',
      });
      expect(loaded.provider).toMatchObject({
        type: 'mem0',
        endpoint: { origin: 'http://127.0.0.1:8080' },
        scope: { userId: 'example-user', agentId: 'qwen-code' },
      });
      expect(() => createProvider(loaded.provider)).not.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】標準の Mem0 OSS REST サーバー向け設定例も、プレースホルダー置換後に読み込み・プロバイダー生成ができることを確認する。
  it('keeps the stock Mem0 REST example loadable', async () => {
    const config = await readJson('../examples/mem0-oss.json');
    const substituted = JSON.parse(
      JSON.stringify(config)
        .replaceAll('<your-mem0-endpoint>', 'mem0.example.internal')
        .replaceAll('<your-user-id>', 'example-user'),
    );
    const directory = await mkdtemp(
      join(tmpdir(), 'external-context-example-'),
    );
    try {
      const configPath = join(directory, 'config.json');
      await writeFile(configPath, JSON.stringify(substituted));

      const loaded = await loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: configPath,
        MEM0_API_KEY: 'example-key',
      });
      expect(loaded.provider).toMatchObject({
        type: 'mem0',
        preset: 'mem0-oss-rest-2026-08',
      });
      expect(() => createProvider(loaded.provider)).not.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】書き込み用のシステム設定例: ローカル保存を無効化しつつ、permissions で検索ツールは自動許可（allow）、
  // 書き込みツールは毎回確認（ask）にすることを確認する。記憶の書き込みはユーザーの承認なしに行わせない設計。
  it('pins write confirmation and disables local persistence', async () => {
    const settings = await readJson(
      '../examples/managed-mem0-write-system-settings.json',
    );

    expect(settings).toMatchObject({
      $version: 4,
      disableAllHooks: false,
      general: { chatRecording: false },
      ui: { enableSpeculation: false },
      memory: {
        enableManagedAutoMemory: false,
        enableManagedAutoDream: false,
        enableTeamMemory: false,
        enableTeamMemorySync: false,
        enableAutoSkill: false,
      },
      tools: { approvalMode: 'default', autoAccept: false },
      permissions: {
        allow: ['mcp__external-context__context_search'],
        ask: ['mcp__external-context__context_remember'],
      },
      privacy: { usageStatisticsEnabled: false },
      telemetry: {
        enabled: false,
        logPrompts: false,
        includeSensitiveSpanAttributes: false,
      },
    });
    expect(settings.slashCommands?.disabled).toEqual(
      expect.arrayContaining(['memory', 'remember', 'forget', 'dream', 'cd']),
    );
    expect(settings.hooks).toBeUndefined();
  });
});

// 【補足】このテストファイルからの相対パスで JSON ファイルを読み込むヘルパー。import.meta.url は現在のモジュールの URL
// （Java のクラスパス相対ではなく、ファイルの場所基準）。
async function readJson(relativePath: string) {
  return JSON.parse(
    await readFile(new URL(relativePath, import.meta.url), 'utf8'),
  );
}
