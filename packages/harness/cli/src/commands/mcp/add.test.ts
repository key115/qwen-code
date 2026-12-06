/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/mcp/add.ts の createAddCommand()（`qwen mcp add`）を検証する。
// MCP（Model Context Protocol）サーバーを設定に登録するコマンドで、主に次を確認する:
//   - 引数・オプション（-e 環境変数、-H ヘッダー、--transport、--scope、-- 区切り）の解釈
//   - 生成されるサーバー設定オブジェクト（stdio なら command/args、http/sse なら url/type/headers）
//   - スコープ（local 既定 / project / user）と、ホームディレクトリでの local/project 禁止
//   - 既存サーバー名との重複時の終了、URL 指定時の transport 既定値、OAuth 関連フラグ
// 書き込み先（config/localSettings.ts の upsertMcpServer）はモックし、渡された引数で結果を判定する。
// スコープと保存先: user → ~/.qwen/settings.json、local → <cwd>/.qwen/settings.local.json、
// project → <cwd>/.mcp.json。
vi.mock('../../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: vi.fn(() => ({ merged: {} })),
}));
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  type MockInstance,
} from 'vitest';
import { createAddCommand } from './add.js';

// 【補足】プロセス終了を伴う exitCli は呼び出し記録だけのモックにする。
vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

// 【補足】core は本物を使いつつ、終了理由を記録する sessionLogger だけを差し替える部分モック。
// importOriginal は本物のモジュールを返す関数（ジェネリクスで型を指定している）。
vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/core')>()),
  sessionLogger: { setExitContext: vi.fn() },
}));

// 【補足】ホームディレクトリを '/home/user' に固定する。ESM では default import（os.homedir）と
// 名前付き import（{ homedir }）の両方の経路があるため、両方に同じモック関数を返している。
vi.mock('os', () => {
  const homedir = vi.fn(() => '/home/user');
  return {
    default: {
      homedir,
    },
    homedir,
  };
});

// 【補足】localSettings.js のモック関数群。upsertMcpServer は全引数を mockUpsertMcpServerArgs に
// 記録した上で、先頭 4 引数（名前・設定・スコープ・cwd）だけを mockUpsertMcpServer に渡す。
// こうすると toHaveBeenCalledWith を 4 引数で書け、5 番目以降（rejectExisting や settings）は
// 必要なテストだけ mockUpsertMcpServerArgs から個別に確認できる。
// 【補足】vi.mock のファクトリー内で外側の変数を参照しているが、参照は関数呼び出し時（遅延）なので
// 巻き上げ後でも問題なく動く（ファクトリー評価時に直接値を読むと未初期化エラーになる）。
const mockUpsertMcpServer = vi.fn();
const mockUpsertMcpServerArgs: unknown[][] = [];
const mockGetMcpServersByScope = vi.fn().mockReturnValue({});
const mockGuardHomeDirScope = vi.fn();

vi.mock('../../config/localSettings.js', () => ({
  upsertMcpServer: (...args: unknown[]) => {
    mockUpsertMcpServerArgs.push(args);
    return mockUpsertMcpServer(...args.slice(0, 4));
  },
  getMcpServersByScope: (...args: unknown[]) =>
    mockGetMcpServersByScope(...args),
  guardHomeDirScope: (...args: unknown[]) => mockGuardHomeDirScope(...args),
}));

// 【補足】OAuth のクライアントシークレットを対話入力で読む関数のモック。実際の端末入力を避ける。
const mockReadClientSecret = vi.fn();
vi.mock('../../utils/clientSecret.js', () => ({
  readClientSecret: (...args: unknown[]) => mockReadClientSecret(...args),
}));

describe('mcp add command', () => {
  let parser: ReturnType<typeof createAddCommand>;
  let debugLoggerErrorSpy: MockInstance;

  // 【補足】各テスト前に記録配列とモックをリセットし、新しいコマンドを生成する。
  // stderr / stdout への書き込みはスパイで握りつぶし、stderr の内容はエラーメッセージ検証に使う
  // （変数名は debugLoggerErrorSpy だが実体は process.stderr.write のスパイ）。
  beforeEach(() => {
    mockUpsertMcpServerArgs.length = 0;
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    mockGetMcpServersByScope.mockReturnValue({});
    parser = createAddCommand();
    debugLoggerErrorSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  // 【補足】`qwen mcp add my-server /path/to/server arg1 arg2 -e FOO=bar` の基本形。
  // URL でない第 2 引数は stdio（子プロセス起動）サーバーのコマンドと解釈され、スコープは既定の local。
  it('should add a stdio server to local settings by default', async () => {
    await parser.parseAsync(
      ['my-server', '/path/to/server', 'arg1', 'arg2', '-e', 'FOO=bar'],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'my-server',
      {
        command: '/path/to/server',
        args: ['arg1', 'arg2'],
        env: { FOO: 'bar' },
      },
      'local',
      expect.any(String),
    );
  });

  // 【補足】-e を複数回指定すると env オブジェクトにまとめられること。
  it('should handle multiple env vars', async () => {
    await parser.parseAsync(
      ['my-server', '/path/to/server', '-e', 'FOO=bar', '-e', 'BAZ=qux'],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'my-server',
      {
        command: '/path/to/server',
        args: [],
        env: { FOO: 'bar', BAZ: 'qux' },
      },
      'local',
      expect.any(String),
    );
  });

  // 【補足】--transport sse と -H ヘッダー指定。"Key: Value" 形式が headers オブジェクトに変換される。
  it('should add an sse server to user settings', async () => {
    await parser.parseAsync(
      [
        'sse-server',
        'https://example.com/sse-endpoint',
        '--transport',
        'sse',
        '--scope',
        'user',
        '-H',
        'X-API-Key: your-key',
      ],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'sse-server',
      {
        url: 'https://example.com/sse-endpoint',
        type: 'sse',
        headers: { 'X-API-Key': 'your-key' },
      },
      'user',
      expect.any(String),
    );
  });

  // 【補足】テスト名は user だが --scope を付けていないため、実際の期待スコープは既定の local。
  it('should add an http server to user settings', async () => {
    await parser.parseAsync(
      [
        'http-server',
        'https://example.com/mcp',
        '--transport',
        'http',
        '-H',
        'Authorization: Bearer your-token',
      ],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'http-server',
      {
        url: 'https://example.com/mcp',
        type: 'http',
        headers: { Authorization: 'Bearer your-token' },
      },
      'local',
      expect.any(String),
    );
  });

  // 【補足】【注意: 実装との差異】テスト名は --type 別名を使うとあるが、実際の引数は --transport を使っている。
  it('should add an sse server using --type alias', async () => {
    await parser.parseAsync(
      [
        'sse-server',
        'https://example.com/sse',
        '--transport',
        'sse',
        '--scope',
        'user',
        '-H',
        'X-API-Key: your-key',
      ],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'sse-server',
      {
        url: 'https://example.com/sse',
        type: 'sse',
        headers: { 'X-API-Key': 'your-key' },
      },
      'user',
      expect.any(String),
    );
  });

  // 【補足】`--` 以降はこの CLI のオプションとして解釈せず、MCP サーバーの引数（-y など）としてそのまま渡すこと。
  it('should handle MCP server args with -- separator', async () => {
    await parser.parseAsync(
      ['my-server', 'npx', '--', '-y', 'http://example.com/some-package'],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'my-server',
      {
        command: 'npx',
        args: ['-y', 'http://example.com/some-package'],
      },
      'local',
      expect.any(String),
    );
  });

  // 【補足】上と同様に、サーバー側の引数がこの CLI の未知オプション扱いでエラーにならないこと。
  it('should handle unknown options as MCP server args', async () => {
    await parser.parseAsync(
      ['test-server', 'npx', '--', '-y', 'http://example.com/some-package'],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'test-server',
      {
        command: 'npx',
        args: ['-y', 'http://example.com/some-package'],
      },
      'local',
      expect.any(String),
    );
  });

  // 【補足】スコープとカレントディレクトリの組み合わせの検証。
  describe('when handling scope and directory', () => {
    const serverName = 'test-server';
    const command = 'echo';

    // 【補足】通常のプロジェクトディレクトリでは、3 種類のスコープすべてが指定どおり使われる。
    describe('when in a project directory', () => {
      beforeEach(() => {
        vi.spyOn(process, 'cwd').mockReturnValue('/path/to/project');
      });

      it('should use local scope by default', async () => {
        await parser.parseAsync([serverName, command], { from: 'user' });
        expect(mockUpsertMcpServer).toHaveBeenCalledWith(
          serverName,
          expect.any(Object),
          'local',
          '/path/to/project',
        );
      });

      it('should use project scope when --scope=project is used', async () => {
        await parser.parseAsync(['--scope', 'project', serverName, command], {
          from: 'user',
        });
        expect(mockUpsertMcpServer).toHaveBeenCalledWith(
          serverName,
          expect.any(Object),
          'project',
          '/path/to/project',
        );
      });

      it('should use user scope when --scope=user is used', async () => {
        await parser.parseAsync(['--scope', 'user', serverName, command], {
          from: 'user',
        });
        expect(mockUpsertMcpServer).toHaveBeenCalledWith(
          serverName,
          expect.any(Object),
          'user',
          '/path/to/project',
        );
      });
    });

    // 【補足】ホームディレクトリでは local/project を使うと ~/.qwen/settings.json（ユーザー設定）と
    // 衝突・混同するため、guardHomeDirScope が拒否する仕様。
    describe('when in the home directory', () => {
      beforeEach(() => {
        vi.spyOn(process, 'cwd').mockReturnValue('/home/user');
      });

      // 【補足】ここでは guardHomeDirScope がモック（何もしない）なので、呼ばれたこと自体を確認する。
      it('should use local scope by default (no error)', async () => {
        await parser.parseAsync([serverName, command], { from: 'user' });
        expect(mockUpsertMcpServer).toHaveBeenCalledWith(
          serverName,
          expect.any(Object),
          'local',
          '/home/user',
        );
        expect(mockGuardHomeDirScope).toHaveBeenCalledWith(
          'local',
          '/home/user',
        );
      });

      // 【補足】guardHomeDirScope に本物相当の挙動（エラー出力 + process.exit(1)）を持たせる。
      // process.exit は例外を投げるモックにして、テストプロセスが本当に終了するのを防ぎつつ
      // 「そこで処理が打ち切られた」ことを rejects.toThrow で確認する。書き込みが行われないことも検証。
      it('should call guardHomeDirScope when --scope=project is used', async () => {
        mockGuardHomeDirScope.mockImplementation((scope: string) => {
          if (scope === 'local' || scope === 'project') {
            process.stderr.write(
              'Error: Please use --scope user to edit settings in the home directory.\n',
            );
            process.exit(1);
          }
        });

        const mockProcessExit = vi
          .spyOn(process, 'exit')
          .mockImplementation((() => {
            throw new Error('process.exit called');
          }) as (code?: number | string | null) => never);

        await expect(
          parser.parseAsync(['--scope', 'project', serverName, command], {
            from: 'user',
          }),
        ).rejects.toThrow('process.exit called');

        expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
          'Error: Please use --scope user to edit settings in the home directory.\n',
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockUpsertMcpServer).not.toHaveBeenCalled();
      });
    });
  });

  // 【補足】add は「新規作成のみ」で、同名サーバーが既にあれば上書きしない。
  // 存在確認を事前に別途行うと、確認と書き込みの間に他プロセスが書く競合（TOCTOU）が起こりうるため、
  // upsertMcpServer の第 5 引数 rejectExisting=true で「書き込みトランザクション内で」確認させる。
  // mockReturnValueOnce(true) は「既に存在していた」ことを表す戻り値。
  describe('when the server already exists (create-only semantics)', () => {
    it('checks inside the upsert transaction and exits when it already exists', async () => {
      mockUpsertMcpServer.mockReturnValueOnce(true);

      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      await expect(
        parser.parseAsync(['my-server', '/path/to/server'], { from: 'user' }),
      ).rejects.toThrow('process.exit called');

      expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('already exists'),
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockUpsertMcpServerArgs[0]?.[4]).toBe(true);
    });
  });

  // 【補足】transport 未指定時の既定値を Claude Code（cc）の挙動に合わせるための検証。
  // URL を渡したら http、明示指定があればそれを尊重（stdio を指定すれば URL もコマンド扱い）。
  describe('transport defaulting (cc alignment)', () => {
    it('should default to http when a URL is passed without --transport', async () => {
      await parser.parseAsync(['my-server', 'https://example.com/mcp'], {
        from: 'user',
      });

      expect(mockUpsertMcpServer).toHaveBeenCalledWith(
        'my-server',
        {
          url: 'https://example.com/mcp',
          type: 'http',
        },
        'local',
        expect.any(String),
      );
    });

    // 【補足】--transport を明示した場合は利用者の意図が明確なので、
    // 「引数が URL に見える」という stderr への警告（looks like a URL）を出さないこと。
    it('should not warn about URL shape when --transport is explicit', async () => {
      const writeSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      await parser.parseAsync(
        ['--transport', 'http', 'my-server', 'https://example.com/mcp'],
        { from: 'user' },
      );

      const writtenCalls = writeSpy.mock.calls.map((c) => String(c[0]));
      expect(writtenCalls.some((s) => s.includes('looks like a URL'))).toBe(
        false,
      );
    });

    it('should respect explicit --transport sse for URL', async () => {
      await parser.parseAsync(
        ['--transport', 'sse', 'my-server', 'https://example.com/sse'],
        { from: 'user' },
      );

      expect(mockUpsertMcpServer).toHaveBeenCalledWith(
        'my-server',
        {
          url: 'https://example.com/sse',
          type: 'sse',
        },
        'local',
        expect.any(String),
      );
    });

    it('should respect explicit --transport stdio even for URL', async () => {
      await parser.parseAsync(
        ['--transport', 'stdio', 'my-server', 'https://example.com/mcp'],
        { from: 'user' },
      );

      expect(mockUpsertMcpServer).toHaveBeenCalledWith(
        'my-server',
        {
          command: 'https://example.com/mcp',
          args: [],
        },
        'local',
        expect.any(String),
      );
    });
  });

  // 【補足】リモート（HTTP/SSE）MCP サーバーの OAuth 認証設定フラグの検証。
  describe('OAuth flags', () => {
    // 【補足】--client-id と --callback-port（認可後のリダイレクトを受けるローカルポート）が
    // oauth オブジェクトに入り、ポートは数値に変換されること。
    it('should attach oauth.clientId / callbackPort on an HTTP server', async () => {
      await parser.parseAsync(
        [
          '--transport',
          'http',
          '--client-id',
          'my-id',
          '--callback-port',
          '9876',
          'my-server',
          'https://example.com/mcp',
        ],
        { from: 'user' },
      );

      expect(mockUpsertMcpServer).toHaveBeenCalledWith(
        'my-server',
        {
          url: 'https://example.com/mcp',
          type: 'http',
          oauth: { clientId: 'my-id', callbackPort: 9876 },
        },
        'local',
        expect.any(String),
      );
    });

    // 【補足】--client-secret は値を取らないフラグで、シークレットはコマンドライン引数ではなく
    // 対話入力（readClientSecret）で受け取る。シェル履歴やプロセス一覧に秘密が残らないようにするため。
    it('should prompt for the client secret via readClientSecret when --client-secret is passed with --client-id', async () => {
      mockReadClientSecret.mockResolvedValue('super-secret');

      await parser.parseAsync(
        [
          '--transport',
          'http',
          '--client-id',
          'my-id',
          '--client-secret',
          'my-server',
          'https://example.com/mcp',
        ],
        { from: 'user' },
      );

      expect(mockReadClientSecret).toHaveBeenCalledTimes(1);
      expect(mockUpsertMcpServer).toHaveBeenCalledWith(
        'my-server',
        {
          url: 'https://example.com/mcp',
          type: 'http',
          oauth: { clientId: 'my-id', clientSecret: 'super-secret' },
        },
        'local',
        expect.any(String),
      );
    });

    // 【補足】stdio サーバーには OAuth が意味を持たないため、警告を出してフラグを無視すること。
    it('should warn and ignore OAuth flags when transport is stdio', async () => {
      const writeSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      await parser.parseAsync(
        ['--client-id', 'my-id', 'my-server', '/path/to/server'],
        { from: 'user' },
      );

      const writtenCalls = writeSpy.mock.calls.map((c) => String(c[0]));
      expect(
        writtenCalls.some((s) =>
          s.includes('only supported for HTTP/SSE transports'),
        ),
      ).toBe(true);

      // No oauth field in the stdio config written
      // 書き出した stdio の設定に oauth フィールドはない。
      expect(mockUpsertMcpServer).toHaveBeenCalledWith(
        'my-server',
        {
          command: '/path/to/server',
          args: [],
        },
        'local',
        expect.any(String),
      );
    });
  });
});
