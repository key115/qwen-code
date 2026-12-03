/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core の Config クラスと CLI のコマンドツリー（commands/index.ts の
// createCommand()）を組み合わせた結合テスト（integration test）。次を検証する:
//   - ファイルフィルタリング（.gitignore を尊重するか）・チェックポイント設定が Config に反映されるか
//   - --help / --version / サブコマンドではルートの起動処理と起動テレメトリーが走らないか
//   - --permission-mode / --yolo などの権限モード指定が正しく解析・正規化されるか
// msw（Mock Service Worker）で HTTP 通信を横取りし、外部ネットワークへ出ないようにしている。
import { createEmptyLoadedSettings } from '@qwen-code/core';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import type { ConfigParameters } from '@qwen-code/core';
import { Config, DEFAULT_FILE_FILTERING_OPTIONS } from '@qwen-code/core';
import { setupServer } from 'msw/node';

// 【補足】msw のサーバー。ハンドラーを登録していないので、テスト中の HTTP リクエストは
// 実ネットワークに出ず msw に捕捉される（未登録リクエストは警告扱い）。
export const server = setupServer();

// TODO(richieforeman): Consider moving this to test setup globally.
// TODO(richieforeman): 共通のテスト初期化に移すことを検討する。
beforeAll(() => {
  server.listen({});
});

afterEach(() => {
  server.resetHandlers();
});

afterAll(() => {
  server.close();
});

// Parsing a matched command runs it, and for the root command that means the
// whole startup tail. These tests only exercise argv parsing, so the root
// command's body is stubbed out.
// コマンドの解析は一致したコマンドの実行まで行う。ルートでは残りの
// 起動処理がすべて走るため、引数の解析だけを調べるこのテストではルートコマンドの
// 本体をスタブにする。
vi.mock('../startup/rootCommandHandler.js', () => ({
  handleRootCommand: vi.fn(),
}));

// Mock file discovery service and tool registry
// ファイル探索サービスとツールのレジストリをモックに置き換える。
vi.mock('@qwen-code/core', async () => {
  const actual = await vi.importActual('@qwen-code/core');
  return {
    ...actual,
    reportCliStartedEvent: vi.fn(() => false),
    FileDiscoveryService: vi.fn().mockImplementation(() => ({
      initialize: vi.fn(),
    })),
    createToolRegistry: vi.fn().mockResolvedValue({}),
  };
});

// 【補足】テストごとに一時ディレクトリ（targetDir 用）を作り、API キーをダミー値で環境変数に設定する。
// vi.stubEnv は process.env を一時的に書き換え、vi.unstubAllEnvs で元に戻す仕組み。
describe('Configuration Integration Tests', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(tmpdir(), 'gemini-cli-test-'));
    vi.stubEnv('GEMINI_API_KEY', 'test-api-key');
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true });
    }
  });

  // 【補足】ConfigParameters.fileFiltering の有無・内容に応じて、getFileFilteringRespectGitIgnore()
  // が既定値（DEFAULT_FILE_FILTERING_OPTIONS）または指定値を返すこと。
  // この値は、ファイル検索系ツールが .gitignore に書かれたファイルを除外するかどうかに影響する。
  // it.each に渡したオブジェクトの description が '$description' でテスト名に埋め込まれる。
  describe('File Filtering and Configuration', () => {
    it.each([
      {
        description:
          'should load default file filtering settings when fileFiltering is missing',
        fileFiltering: undefined,
        expected: DEFAULT_FILE_FILTERING_OPTIONS.respectGitIgnore,
      },
      {
        description:
          'should load custom file filtering settings from configuration',
        fileFiltering: { respectGitIgnore: false },
        expected: false,
      },
      {
        description:
          'should respect file filtering settings from configuration',
        fileFiltering: { respectGitIgnore: true },
        expected: true,
      },
      {
        description:
          'should handle empty fileFiltering object gracefully and use defaults',
        fileFiltering: {},
        expected: DEFAULT_FILE_FILTERING_OPTIONS.respectGitIgnore,
      },
    ])('$description', async ({ fileFiltering, expected }) => {
      const configParams: ConfigParameters = {
        loadedSettings: createEmptyLoadedSettings(),
        sessionId: 'test-session',
        cwd: '/tmp',
        model: 'test-model',
        embeddingModel: 'test-embedding-model',
        targetDir: tempDir,
        debugMode: false,
        fileFiltering,
      };

      const config = new Config(configParams);

      expect(config.getFileFilteringRespectGitIgnore()).toBe(expected);
    });
  });

  // 【補足】セキュリティ重視（.gitignore を尊重）と CI/CD（尊重しない）という現実的な 2 パターンで、
  // 指定値がそのまま反映されることを確認する。
  describe('Real-world Configuration Scenarios', () => {
    it.each([
      {
        description: 'should handle a security-focused configuration',
        respectGitIgnore: true,
      },
      {
        description: 'should handle a CI/CD environment configuration',
        respectGitIgnore: false,
      },
    ])('$description', async ({ respectGitIgnore }) => {
      const configParams: ConfigParameters = {
        loadedSettings: createEmptyLoadedSettings(),
        sessionId: 'test-session',
        cwd: '/tmp',
        model: 'test-model',
        embeddingModel: 'test-embedding-model',
        targetDir: tempDir,
        debugMode: false,
        fileFiltering: {
          respectGitIgnore,
        },
      };

      const config = new Config(configParams);

      expect(config.getFileFilteringRespectGitIgnore()).toBe(respectGitIgnore);
    });
  });

  // 【補足】fileCheckpointing: true を渡すと、ファイル編集前のチェックポイント（復元用スナップショット）
  // 機能が有効になることを確認する。
  describe('File Checkpointing Configuration', () => {
    it('should enable file checkpointing when the setting is true', async () => {
      const configParams: ConfigParameters = {
        loadedSettings: createEmptyLoadedSettings(),
        sessionId: 'test-session',
        cwd: '/tmp',
        model: 'test-model',
        embeddingModel: 'test-embedding-model',
        targetDir: tempDir,
        debugMode: false,
        fileCheckpointing: true,
      };

      const config = new Config(configParams);

      expect(config.getFileCheckpointingEnabled()).toBe(true);
    });
  });

  // 【補足】describe 名（中国語）の意味: 「匿名の起動ルート分離」。テスト名「非 root 路由不触发启动上报」は
  // 「root 以外のルートでは起動レポートを送らない」の意味。
  // --help / --version / `mcp --help` / 独自に追加した startup-probe サブコマンドを実行したとき、
  //   1. ルートコマンド本体（handleRootCommand = 対話セッション起動処理）が呼ばれない
  //   2. 起動イベントのテレメトリー送信（reportCliStartedEvent）が呼ばれない
  //   3. startup-probe の場合だけ、そのアクションが 1 回呼ばれる
  // ことを確認する。--help 等は Commander が exitCode 0 の例外を投げて終了するため、catch で受けている。
  // configureOutput で出力を捨て、テストログがヘルプ文で埋まらないようにしている。
  describe('匿名启动路由隔离', () => {
    it.each([['--help'], ['--version'], ['mcp', '--help'], ['startup-probe']])(
      '非 root 路由不触发启动上报：%j',
      async (...args) => {
        const originalArgv = process.argv;
        const { createCommand } = await import('../commands/index.js');
        const { handleRootCommand } = await import(
          '../startup/rootCommandHandler.js'
        );
        const { reportCliStartedEvent } = await import('@qwen-code/core');
        const report = vi.mocked(reportCliStartedEvent);
        report.mockClear();
        const action = vi.fn();
        try {
          process.argv = ['node', 'script.js', ...args];
          const program = await createCommand();
          program.command('startup-probe').action(action);
          program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
          vi.mocked(handleRootCommand).mockClear();
          try {
            await program.parseAsync(process.argv);
          } catch (error) {
            expect(error).toMatchObject({ exitCode: 0 });
          }
          expect(handleRootCommand).not.toHaveBeenCalled();
          expect(report).not.toHaveBeenCalled();
          expect(action).toHaveBeenCalledTimes(
            args[0] === 'startup-probe' ? 1 : 0,
          );
        } finally {
          process.argv = originalArgv;
        }
      },
    );
  });

  // 【補足】権限モード（ツール実行時にユーザー確認を求めるかどうかの方針）を指定する CLI 引数の解析テスト。
  // キャメルケース（acceptEdits / bypassPermissions / dontAsk）もスネークケースに正規化されること、
  // --yolo と --dangerously-skip-permissions が bypass_permissions の別名として扱われること、
  // 不正な値はエラーで拒否されることを確認する。
  describe('Permission Mode Integration Tests', () => {
    let createCommand: typeof import('../commands/index.js').createCommand;
    // 【補足】typeof import('...').X は「そのモジュールの X の型」を取り出す TypeScript の書き方。
    // 実体は beforeEach で動的 import して代入する（vi.mock の適用後のモジュールを取得するため）。
    let handleRootCommand: typeof import('../startup/rootCommandHandler.js').handleRootCommand;

    beforeEach(async () => {
      // Import the command tree builder for integration testing
      // 結合テストで使うコマンドツリー生成関数を読み込む。
      ({ createCommand } = await import('../commands/index.js'));
      ({ handleRootCommand } = await import(
        '../startup/rootCommandHandler.js'
      ));
    });

    /** Runs process.argv through the real command tree, the way main() does. */
    // main() と同じく、実際のコマンドツリーで process.argv を解析する。
    async function runCommandTree(): Promise<void> {
      const program = await createCommand();
      await program.parseAsync(process.argv);
    }

    /**
     * The command tree hands the parsed argv to the matched command's action
     * rather than returning it, so the stubbed root command is where the argv
     * is read back from.
     */
    // コマンドツリーは解析済み argv を戻り値にせず、一致したコマンドの
    // アクションに渡す。そのため、テストではスタブにしたルートコマンドから
    // argv を取得する。
    async function parseArgsForRootCommand() {
      vi.mocked(handleRootCommand).mockClear();
      await runCommandTree();
      const call = vi.mocked(handleRootCommand).mock.calls.at(-1);
      if (!call) {
        throw new Error('argv did not route to the root command');
      }
      return call[0];
    }

    // 【補足】各ケースで process.argv を差し替えてコマンドツリーを実行し、スタブ化した
    // handleRootCommand に渡された解析結果の permissionMode と prompt（-p の値）を検証する。
    // finally で argv を必ず元に戻し、他のテストへ影響させない。
    it.each([
      {
        description: 'should parse --permission-mode=accept_edits correctly',
        argv: [
          'node',
          'script.js',
          '--permission-mode',
          'accept_edits',
          '-p',
          'test',
        ],
        expected: { permissionMode: 'accept_edits', prompt: 'test' },
      },
      {
        description:
          'should parse --permission-mode=bypass_permissions correctly',
        argv: [
          'node',
          'script.js',
          '--permission-mode',
          'bypass_permissions',
          '-p',
          'test',
        ],
        expected: { permissionMode: 'bypass_permissions', prompt: 'test' },
      },
      {
        description: 'should parse --permission-mode=default correctly',
        argv: [
          'node',
          'script.js',
          '--permission-mode',
          'default',
          '-p',
          'test',
        ],
        expected: { permissionMode: 'default', prompt: 'test' },
      },
      {
        description: 'should parse --permission-mode=acceptEdits correctly',
        argv: [
          'node',
          'script.js',
          '--permission-mode',
          'acceptEdits',
          '-p',
          'test',
        ],
        expected: { permissionMode: 'accept_edits', prompt: 'test' },
      },
      {
        description:
          'should parse --permission-mode=bypassPermissions correctly',
        argv: [
          'node',
          'script.js',
          '--permission-mode',
          'bypassPermissions',
          '-p',
          'test',
        ],
        expected: { permissionMode: 'bypass_permissions', prompt: 'test' },
      },
      {
        description: 'should parse --permission-mode=dontAsk correctly',
        argv: [
          'node',
          'script.js',
          '--permission-mode',
          'dontAsk',
          '-p',
          'test',
        ],
        expected: { permissionMode: 'dont_ask', prompt: 'test' },
      },
      {
        description: 'should handle no permission mode arguments',
        argv: ['node', 'script.js', '-p', 'test'],
        expected: { permissionMode: undefined, prompt: 'test' },
      },
      {
        description: 'should parse --yolo as bypass_permissions',
        argv: ['node', 'script.js', '--yolo', '-p', 'test'],
        expected: { permissionMode: 'bypass_permissions', prompt: 'test' },
      },
      {
        description:
          'should parse --dangerously-skip-permissions as bypass_permissions',
        argv: [
          'node',
          'script.js',
          '--dangerously-skip-permissions',
          '-p',
          'test',
        ],
        expected: { permissionMode: 'bypass_permissions', prompt: 'test' },
      },
    ])('$description', async ({ argv, expected }) => {
      const originalArgv = process.argv;
      try {
        process.argv = argv;
        const parsedArgs = await parseArgsForRootCommand();
        expect(parsedArgs.permissionMode).toBe(expected.permissionMode);
        expect(parsedArgs.prompt).toBe(expected.prompt);
      } finally {
        process.argv = originalArgv;
      }
    });

    // 【補足】不正な --permission-mode の値では、解析（runCommandTree）が例外で失敗すること。
    it.each([
      {
        description: 'should reject invalid permission mode values',
        argv: ['node', 'script.js', '--permission-mode', 'invalid_mode'],
      },
    ])('$description', async ({ argv }) => {
      const originalArgv = process.argv;
      try {
        process.argv = argv;
        await expect(runCommandTree()).rejects.toThrow();
      } finally {
        process.argv = originalArgv;
      }
    });
  });
});
