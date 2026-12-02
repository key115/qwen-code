/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import yargs from 'yargs';
import type { Argv } from 'yargs';
import { addCommand } from './add.js';
import { loadSettings, SettingScope } from '../../config/settings.js';
import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】このファイルの役割: `qwen mcp add` サブコマンド（packages/cli/src/commands/mcp/add.ts の addCommand）の
// ユニットテスト。実際に yargs で引数文字列をパースし、最終的に settings.setValue(scope, 'mcpServers', {...})
// へ渡される MCP サーバー設定オブジェクトの形を検証する。
// 検証範囲: stdio/sse/http のトランスポート判定、-e/-H の解析、`--` 以降や未知オプションの扱い、
// --include-tools/--exclude-tools のカンマ分割、--scope とホームディレクトリ判定、既存サーバーの上書き、OAuth 設定。
// 設定ファイルへの実書き込みは行わず、loadSettings をモックして setValue の呼び出し引数だけを見る。

// 【補足】vi.hoisted() は vi.mock() の巻き上げ（hoisting）より前に値を作るための仕組み。
// vi.mock のファクトリはモジュール読み込み時（import より先）に実行されるため、通常の const は参照できない。
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
  clearScreen: vi.fn(),
}));

// 【補足】fs/promises と os をモックし、実ファイルシステムやユーザーのホームディレクトリに触れないようにする。
// importOriginal で本物を取り込み、必要な関数だけ差し替える（部分モック）。
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(),
    writeFile: vi.fn(),
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = vi.fn(() => '/home/user');
  return {
    ...actual,
    default: {
      ...actual,
      homedir,
    },
    homedir,
  };
});

// 【補足】loadSettings だけを差し替え、SettingScope などの他の export は本物を使う。
vi.mock('../../config/settings.js', async () => {
  const actual = await vi.importActual('../../config/settings.js');
  return {
    ...actual,
    loadSettings: vi.fn(),
  };
});

const mockedLoadSettings = loadSettings as Mock;

describe('mcp add command', () => {
  let parser: Argv;
  let mockSetValue: Mock;

  // 【補足】各テスト前に、addCommand だけを登録した新しい yargs パーサーを作り、
  // loadSettings が「設定が空のワークスペース /path/to/project」を返すようにする。
  // setValue の呼び出しが、add が書き込もうとした内容そのものになる。
  beforeEach(() => {
    vi.resetAllMocks();
    const yargsInstance = yargs([]).command(addCommand);
    parser = yargsInstance;
    mockSetValue = vi.fn();
    mockWriteStderrLine.mockClear();
    mockedLoadSettings.mockReturnValue({
      forScope: () => ({ settings: {} }),
      setValue: mockSetValue,
      workspace: { path: '/path/to/project' },
      user: { path: '/home/user' },
    });
  });

  // 【補足】URL でない第 2 引数はコマンドとみなされ stdio 型になる。既定スコープは User。
  it('should add a stdio server to user settings by default', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server arg1 arg2 -e FOO=bar',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': {
        command: '/path/to/server',
        args: ['arg1', 'arg2'],
        env: { FOO: 'bar' },
      },
    });
  });

  // 【補足】-e KEY=VALUE は最初の '=' だけで分割する（値の中の '=' を保持する）ことを確認する。
  it('should preserve equals signs in env values', async () => {
    await parser.parseAsync('add my-server /path/to/server -e TOKEN=a=b=c');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        command: '/path/to/server',
        env: { TOKEN: 'a=b=c' },
      }),
    });
  });

  // 【補足】以下 3 件は、--transport 省略時に http(s):// で始まる引数を自動で http 型（httpUrl）にする判定の検証。
  // スキームの大文字小文字は区別しない。
  it('should auto-detect http transport when commandOrUrl is an https URL', async () => {
    await parser.parseAsync('add http-server https://example.com/mcp');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'http-server': {
        httpUrl: 'https://example.com/mcp',
      },
    });
  });

  it('should auto-detect http transport when commandOrUrl is an http URL', async () => {
    await parser.parseAsync('add http-server http://localhost:8080/mcp');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'http-server': {
        httpUrl: 'http://localhost:8080/mcp',
      },
    });
  });

  it('should auto-detect http transport when commandOrUrl uses an uppercase URL scheme', async () => {
    await parser.parseAsync('add http-server HTTPS://example.com/mcp');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'http-server': {
        httpUrl: 'HTTPS://example.com/mcp',
      },
    });
  });

  // 【補足】--transport を明示した場合は自動判定より優先される（sse は url フィールドに保存される）。
  it('should respect explicit transport even when commandOrUrl is a URL', async () => {
    await parser.parseAsync(
      'add --transport sse sse-server https://example.com/sse-endpoint',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'sse-server': {
        url: 'https://example.com/sse-endpoint',
      },
    });
  });

  // 【補足】-H "Name: value" 形式のヘッダーが headers オブジェクトに変換されることを確認する。
  it('should add an sse server to user settings', async () => {
    await parser.parseAsync(
      'add --transport sse sse-server https://example.com/sse-endpoint --scope user -H "X-API-Key: your-key"',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'sse-server': {
        url: 'https://example.com/sse-endpoint',
        headers: { 'X-API-Key': 'your-key' },
      },
    });
  });

  it('should add an http server to user settings by default', async () => {
    await parser.parseAsync(
      'add --transport http http-server https://example.com/mcp -H "Authorization: Bearer your-token"',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'http-server': {
        httpUrl: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer your-token' },
      },
    });
  });

  // 【補足】`--` 以降や add 自身が知らないオプション（-y など）は、MCP サーバー側コマンドの引数（args）として扱われる。
  it('should handle MCP server args with -- separator', async () => {
    await parser.parseAsync(
      'add my-server npx -- -y http://example.com/some-package',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': {
        command: 'npx',
        args: ['-y', 'http://example.com/some-package'],
      },
    });
  });

  it('should handle unknown options as MCP server args', async () => {
    await parser.parseAsync(
      'add test-server npx -y http://example.com/some-package',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'test-server': {
        command: 'npx',
        args: ['-y', 'http://example.com/some-package'],
      },
    });
  });

  it('should keep dash-prefixed server args in the add tail', async () => {
    // `unknown-options-as-args` means the server command's own flags belong in
    // `args` rather than being claimed by this command's options.
    // unknown-options-as-args により、サーバーのコマンドが受け取るフラグは、このコマンド自身のオプションとして消費されず args に渡る。
    await parser.parseAsync('add my-server node server.js --inspect');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': {
        command: 'node',
        args: ['server.js', '--inspect'],
      },
    });
  });

  it('should keep a -v token in the add tail when this parser is reached', async () => {
    // Parser-level only: a real `qwen mcp add my-server node server.js -v`
    // never gets here. resolveBootstrapRoute intercepts every exact version
    // token before `--` and prints the version instead (base parity — see the
    // version intercept in cli.ts and its cli.test.ts coverage). Pinned so the
    // tail's behavior is already known if that intercept is ever narrowed.
    // ここで調べるのはパーサー単体の動作。
    // 実際に qwen mcp add my-server node server.js -v を実行すると、resolveBootstrapRoute が -- より前にあるバージョン指定と完全一致する引数を先に処理し、バージョンを表示する。
    // cli.ts と cli.test.ts にある従来の動作を踏まえ、将来その先取りの対象が狭まっても残りの引数の扱いが分かるようにしておく。
    await parser.parseAsync('add my-server node server.js -v');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': {
        command: 'node',
        args: ['server.js', '-v'],
      },
    });
  });

  // 【補足】ここから --include-tools/--exclude-tools（サーバーが公開するツールの許可/除外リスト）の解析を検証する。
  // add.ts の splitCommaList() が、カンマ分割・trim・空要素除去・否定形（--no-...）の扱いを担う。
  it('should split comma-separated include and exclude tools', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server ' +
        '--include-tools "read_text_file, list_directory" ' +
        '--exclude-tools write_file,edit_file',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        includeTools: ['read_text_file', 'list_directory'],
        excludeTools: ['write_file', 'edit_file'],
      }),
    });
  });

  it('should keep accepting repeated include-tools flags', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server ' +
        '--include-tools read_text_file --include-tools list_directory',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        includeTools: ['read_text_file', 'list_directory'],
      }),
    });
  });

  it('should split comma-separated values given across repeated flags', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server ' +
        '--exclude-tools write_file,edit_file --exclude-tools move_file',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        excludeTools: ['write_file', 'edit_file', 'move_file'],
      }),
    });
  });

  // 【補足】--no-include-tools は yargs により [false] になる。未設定扱いになり、フィールド自体が保存されないこと。
  it('should treat negated tool flags as unset instead of crashing', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server --no-include-tools --no-exclude-tools',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.not.objectContaining({
        includeTools: expect.anything(),
      }),
    });
    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.not.objectContaining({
        excludeTools: expect.anything(),
      }),
    });
  });

  it.each([
    '--include-tools a --no-include-tools',
    '--no-include-tools --include-tools a',
  ])(
    'should keep values given alongside a negated tool flag (%s)',
    async (flags) => {
      await parser.parseAsync(`add my-server /path/to/server ${flags}`);

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        { 'my-server': expect.objectContaining({ includeTools: ['a'] }) },
      );
    },
  );

  it('should drop empty segments from comma-separated tool lists', async () => {
    await parser.parseAsync(
      'add my-server /path/to/server --include-tools "a,,b" --exclude-tools write_file,',
    );

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({
        includeTools: ['a', 'b'],
        excludeTools: ['write_file'],
      }),
    });
  });

  // 【補足】空文字や値なし指定は「未設定」ではなく「空リスト」として保存される点が、否定形との違い。
  it('should keep a present-but-empty tool list as an empty array', async () => {
    await parser.parseAsync('add my-server /path/to/server --include-tools ""');

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.User, 'mcpServers', {
      'my-server': expect.objectContaining({ includeTools: [] }),
    });
  });

  it.each(['--include-tools', '--include-tools='])(
    'should keep a valueless %s as an empty array',
    async (flag) => {
      await parser.parseAsync(`add my-server /path/to/server ${flag}`);

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        { 'my-server': expect.objectContaining({ includeTools: [] }) },
      );
    },
  );

  // 【補足】カレントディレクトリとワークスペースの位置関係ごとに、保存先スコープを検証する。
  // add.ts は workspace.path === user.path（ホームディレクトリで実行）のとき --scope project をエラーにする。
  // ホームでプロジェクト設定を書くとユーザー設定と同じ場所を指してしまうため。
  describe('when handling scope and directory', () => {
    const serverName = 'test-server';
    const command = 'echo';

    const setupMocks = (cwd: string, workspacePath: string) => {
      vi.spyOn(process, 'cwd').mockReturnValue(cwd);
      mockedLoadSettings.mockReturnValue({
        forScope: () => ({ settings: {} }),
        setValue: mockSetValue,
        workspace: { path: workspacePath },
        user: { path: '/home/user' },
      });
    };

    describe('when in a project directory', () => {
      beforeEach(() => {
        setupMocks('/path/to/project', '/path/to/project');
      });

      it('should use user scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });

      it('should use project scope when --scope=project is used', async () => {
        await parser.parseAsync(`add --scope project ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.Workspace,
          'mcpServers',
          expect.any(Object),
        );
      });

      it('should use user scope when --scope=user is used', async () => {
        await parser.parseAsync(`add --scope user ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });
    });

    describe('when in a subdirectory of a project', () => {
      beforeEach(() => {
        setupMocks('/path/to/project/subdir', '/path/to/project');
      });

      it('should use user scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });
    });

    describe('when in the home directory', () => {
      beforeEach(() => {
        setupMocks('/home/user', '/home/user');
      });

      it('should use user scope by default without error', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
        expect(mockWriteStderrLine).not.toHaveBeenCalled();
      });

      // 【補足】process.exit を例外を投げるモックに置き換え、テストプロセスを終了させずに
      // 「エラーメッセージを出して終了コード 1 で終わる」ことと、設定が書き込まれないことを検証する。
      it('should show an error when --scope=project is used explicitly', async () => {
        const mockProcessExit = vi
          .spyOn(process, 'exit')
          .mockImplementation((() => {
            throw new Error('process.exit called');
          }) as typeof process.exit);

        await expect(
          parser.parseAsync(`add --scope project ${serverName} ${command}`),
        ).rejects.toThrow('process.exit called');

        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          'Error: Please use --scope user to edit settings in the home directory.',
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      });

      it('should use user scope when --scope=user is used', async () => {
        await parser.parseAsync(`add --scope user ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
        expect(mockWriteStderrLine).not.toHaveBeenCalled();
      });
    });

    describe('when in a subdirectory of home (not a project)', () => {
      beforeEach(() => {
        setupMocks('/home/user/some/dir', '/home/user/some/dir');
      });

      it('should use user scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });

      it('should write to the USER scope by default', async () => {
        await parser.parseAsync(`add my-new-server echo`);

        // We expect setValue to be called once.
        // setValue が1回だけ呼ばれることを確認する。
        expect(mockSetValue).toHaveBeenCalledTimes(1);

        // We get the scope that setValue was called with.
        // setValue の呼び出しに渡されたスコープを取り出す。
        const calledScope = mockSetValue.mock.calls[0][0];

        // We assert that the scope was User by default.
        // 既定のスコープが User であることを確認する。
        expect(calledScope).toBe(SettingScope.User);
      });
    });

    describe('when outside of home (not a project)', () => {
      beforeEach(() => {
        setupMocks('/tmp/foo', '/tmp/foo');
      });

      it('should use user scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
        );
      });
    });
  });

  // 【補足】同名のサーバーが既に設定にある場合、add はエラーにせず新しい内容で上書きすることを確認する。
  describe('when updating an existing server', () => {
    const serverName = 'existing-server';
    const initialCommand = 'echo old';
    const updatedCommand = 'echo';
    const updatedArgs = ['new'];

    beforeEach(() => {
      mockedLoadSettings.mockReturnValue({
        forScope: () => ({
          settings: {
            mcpServers: {
              [serverName]: {
                command: initialCommand,
              },
            },
          },
        }),
        setValue: mockSetValue,
        workspace: { path: '/path/to/project' },
        user: { path: '/home/user' },
      });
    });

    it('should update the existing server in the user scope by default', async () => {
      await parser.parseAsync(
        `add ${serverName} ${updatedCommand} ${updatedArgs.join(' ')}`,
      );
      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          [serverName]: expect.objectContaining({
            command: updatedCommand,
            args: updatedArgs,
          }),
        }),
      );
    });

    it('should update the existing server in the user scope', async () => {
      await parser.parseAsync(
        `add --scope user ${serverName} ${updatedCommand} ${updatedArgs.join(' ')}`,
      );
      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          [serverName]: expect.objectContaining({
            command: updatedCommand,
            args: updatedArgs,
          }),
        }),
      );
    });
  });

  // 【補足】--oauth-* オプションから MCPOAuthConfig（enabled: true と指定された項目だけ）を組み立てる処理の検証。
  // OAuth はリモート（sse/http）通信専用なので、stdio と組み合わせるとエラー終了する。
  describe('OAuth configuration', () => {
    it('should add OAuth config when OAuth options are provided', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http ' +
          '--oauth-client-id test-client-id ' +
          '--oauth-client-secret test-client-secret ' +
          '--oauth-redirect-uri https://example.com/oauth/callback ' +
          '--oauth-authorization-url https://provider.example.com/authorize ' +
          '--oauth-token-url https://provider.example.com/token ' +
          '--oauth-scopes read,write',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            httpUrl: 'https://example.com/mcp',
            oauth: {
              enabled: true,
              clientId: 'test-client-id',
              clientSecret: 'test-client-secret',
              redirectUri: 'https://example.com/oauth/callback',
              authorizationUrl: 'https://provider.example.com/authorize',
              tokenUrl: 'https://provider.example.com/token',
              scopes: ['read', 'write'],
            },
          }),
        }),
      );
    });

    it('should add OAuth config with only redirect URI', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport sse ' +
          '--oauth-redirect-uri https://example.com/oauth/callback',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            url: 'https://example.com/mcp',
            oauth: {
              enabled: true,
              redirectUri: 'https://example.com/oauth/callback',
            },
          }),
        }),
      );
    });

    it('should not include oauth field when no OAuth options are provided', async () => {
      await parser.parseAsync(
        'add my-server https://example.com/mcp --transport http',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'my-server': expect.objectContaining({
            httpUrl: 'https://example.com/mcp',
          }),
        }),
      );
    });

    it('should reject OAuth options when transport is stdio', async () => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as typeof process.exit);

      await expect(
        parser.parseAsync(
          'add stdio-server /usr/bin/my-server --transport stdio ' +
            '--oauth-client-id id',
        ),
      ).rejects.toThrow('process.exit called');

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        expect.stringContaining(
          'OAuth options (--oauth-*) are only supported with --transport sse or --transport http.',
        ),
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockSetValue).not.toHaveBeenCalled();
    });

    it('should split comma-separated scopes and trim whitespace', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http ' +
          '--oauth-scopes "read, write , admin"',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.objectContaining({
          'oauth-server': expect.objectContaining({
            oauth: expect.objectContaining({
              scopes: ['read', 'write', 'admin'],
            }),
          }),
        }),
      );
    });

    it('should treat --no-oauth-scopes as unset instead of crashing', async () => {
      await parser.parseAsync(
        'add oauth-server https://example.com/mcp --transport http --no-oauth-scopes',
      );

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        {
          'oauth-server': expect.not.objectContaining({
            oauth: expect.anything(),
          }),
        },
      );
    });
  });
});
