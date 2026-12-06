/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/mcp/addJson.ts の createAddJsonCommand()
// （`qwen mcp add-json <名前> '<JSON>'`）を検証するユニットテスト。
// サーバー設定を JSON 文字列で丸ごと渡して登録するコマンドで、次を確認する:
//   - JSON がそのまま設定オブジェクトとして upsertMcpServer に渡ること（stdio / http）
//   - 不正 JSON・配列・null を拒否して exit(1) すること
//   - スコープ（local 既定 / user / project）とホームディレクトリでの local/project 拒否
//   - 既存サーバーとの重複時の終了（新規作成のみ）と --client-secret の対話入力
// upsertMcpServer の引数は (名前, 設定, スコープ, cwd, rejectExisting=true, 設定サービス, validator)。
// 第 6 引数はファイル先頭でモックした resolveCommandSettings の戻り値 { merged: {} }。
// 【補足】vi.mock は巻き上げ（hoist）されるため、import より上に書いても下に書いても同じく先に実行される。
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
import { createAddJsonCommand } from './addJson.js';

// 【補足】以下のモック群は add.test.ts と同じ意図: 終了処理・終了理由ロガー・ホームディレクトリを固定化。
vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/core')>()),
  sessionLogger: { setExitContext: vi.fn() },
}));

vi.mock('os', () => {
  const homedir = vi.fn(() => '/home/user');
  return {
    default: {
      homedir,
    },
    homedir,
  };
});

// 【補足】設定ファイルへの書き込み関数群のモック。getMcpServersByScope は常に「登録なし」を返す。
const mockUpsertMcpServer = vi.fn();
const mockGuardHomeDirScope = vi.fn();

vi.mock('../../config/localSettings.js', () => ({
  upsertMcpServer: (...args: unknown[]) => mockUpsertMcpServer(...args),
  getMcpServersByScope: () => ({}),
  guardHomeDirScope: (...args: unknown[]) => mockGuardHomeDirScope(...args),
}));

// 【補足】クライアントシークレットの対話入力をモック化（端末入力を待たないようにする）。
const mockReadClientSecret = vi.fn();
vi.mock('../../utils/clientSecret.js', () => ({
  readClientSecret: (...args: unknown[]) => mockReadClientSecret(...args),
}));

describe('mcp add-json command', () => {
  let parser: ReturnType<typeof createAddJsonCommand>;
  let debugLoggerErrorSpy: MockInstance;
  let debugLoggerLogSpy: MockInstance;

  // 【補足】upsertMcpServer の既定戻り値 false は「既存サーバーは無かった（新規追加できた）」の意味。
  // stderr / stdout の書き込みはスパイで捕捉し、エラーメッセージや完了メッセージの検証に使う。
  beforeEach(() => {
    vi.resetAllMocks();
    mockUpsertMcpServer.mockReturnValue(false);
    parser = createAddJsonCommand();
    debugLoggerErrorSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    debugLoggerLogSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });


  // 【補足】command/args/env を含む JSON が加工されずに stdio サーバー設定として保存されること。
  it('should add a stdio server from JSON to local settings (default scope)', async () => {
    await parser.parseAsync(
      [
        'my-server',
        '{"command":"/path/to/server","args":["arg1","arg2"],"env":{"FOO":"bar"}}',
      ],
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
      true,
      expect.objectContaining({ merged: {} }),
      undefined,
    );
  });

  // 【補足】リモート（HTTP）サーバーの url/type/headers がそのまま保存されること。
  it('should add an http server from JSON with url, type, and headers', async () => {
    await parser.parseAsync(
      [
        'http-server',
        '{"url":"https://example.com/mcp","type":"http","headers":{"Authorization":"Bearer token"}}',
      ],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'http-server',
      {
        url: 'https://example.com/mcp',
        type: 'http',
        headers: { Authorization: 'Bearer token' },
      },
      'local',
      expect.any(String),
      true,
      expect.objectContaining({ merged: {} }),
      undefined,
    );
  });




  // 【補足】JSON.parse に失敗する入力は、分かりやすいエラーを出して終了し、何も書き込まないこと。
  // process.exit は例外を投げるモックにし、テストランナー自体が終了しないようにしている。
  it('should error on invalid JSON string', async () => {
    const mockProcessExit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => {
        throw new Error('process.exit called');
      }) as (code?: number | string | null) => never);

    await expect(
      parser.parseAsync(['my-server', '{invalid json}'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      'Error: Invalid JSON string. Please provide a valid JSON configuration.\n',
    );
    expect(mockProcessExit).toHaveBeenCalledWith(1);
    expect(mockUpsertMcpServer).not.toHaveBeenCalled();
  });

  // 【補足】JavaScript では typeof [] も 'object' になるため、配列は別途検出して拒否する必要がある。
  it('should error when JSON is an array', async () => {
    const mockProcessExit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => {
        throw new Error('process.exit called');
      }) as (code?: number | string | null) => never);

    await expect(
      parser.parseAsync(['my-server', '[1,2,3]'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      'Error: JSON configuration must be an object, not an array.\n',
    );
    expect(mockProcessExit).toHaveBeenCalledWith(1);
    expect(mockUpsertMcpServer).not.toHaveBeenCalled();
  });

  // 【補足】同様に typeof null === 'object' という JavaScript の仕様の罠への対策を確認する。
  it('should error when JSON is null', async () => {
    const mockProcessExit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => {
        throw new Error('process.exit called');
      }) as (code?: number | string | null) => never);

    await expect(
      parser.parseAsync(['my-server', 'null'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      'Error: JSON configuration must be an object, not null.\n',
    );
    expect(mockProcessExit).toHaveBeenCalledWith(1);
    expect(mockUpsertMcpServer).not.toHaveBeenCalled();
  });

  // 【補足】--scope 未指定時は local（<cwd>/.qwen/settings.local.json）に保存されること。
  it('should default to local scope', async () => {
    await parser.parseAsync(['my-server', '{"command":"echo"}'], {
      from: 'user',
    });

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'my-server',
      expect.any(Object),
      'local',
      expect.any(String),
      true,
      expect.objectContaining({ merged: {} }),
      undefined,
    );
  });

  // 【補足】--scope の値がそのまま upsertMcpServer の第 3 引数に渡ること（user / project の 2 件）。
  // 第 5 引数 true は「既存なら書き込まない」（create-only）指定。
  it('should use user scope when --scope=user is used', async () => {
    await parser.parseAsync(
      ['--scope', 'user', 'my-server', '{"command":"echo"}'],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'my-server',
      expect.any(Object),
      'user',
      expect.any(String),
      true,
      expect.objectContaining({ merged: {} }),
      undefined,
    );
  });

  it('should use project scope when --scope=project is used', async () => {
    await parser.parseAsync(
      ['--scope', 'project', 'my-server', '{"command":"echo"}'],
      { from: 'user' },
    );

    expect(mockUpsertMcpServer).toHaveBeenCalledWith(
      'my-server',
      expect.any(Object),
      'project',
      expect.any(String),
      true,
      expect.objectContaining({ merged: {} }),
      undefined,
    );
  });

  // 【補足】新規追加時に標準出力へ「added to local settings」と表示されること。
  it('should log "added" for new servers', async () => {
    await parser.parseAsync(['my-server', '{"command":"echo"}'], {
      from: 'user',
    });

    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      'MCP server "my-server" added to local settings.\n',
    );
  });

  // 【補足】upsertMcpServer が true（既に存在）を返したら、上書きせずエラーで終了すること。
  it('should exit 1 when the server already exists (create-only semantics)', async () => {
    mockUpsertMcpServer.mockReturnValue(true);

    const mockProcessExit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => {
        throw new Error('process.exit called');
      }) as (code?: number | string | null) => never);

    await expect(
      parser.parseAsync(['my-server', '{"command":"echo"}'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('already exists'),
    );
    expect(mockProcessExit).toHaveBeenCalledWith(1);
  });

  // 【補足】--client-secret 指定時にシークレットを対話入力で受け取り、oauth.clientSecret に入れる処理。
  // 入力を求めるのは「HTTP/SSE 系で、かつ JSON に oauth.clientId がある」場合だけ。
  describe('--client-secret support', () => {
    // 【補足】書き込み前に入力を求め、入力値が oauth に合成されて保存されること。
    it('should prompt for the secret before write when config is HTTP with oauth.clientId', async () => {
      mockReadClientSecret.mockResolvedValue('super-secret');

      await parser.parseAsync(
        [
          '--client-secret',
          'http-server',
          '{"type":"http","url":"https://example.com/mcp","oauth":{"clientId":"my-id"}}',
        ],
        { from: 'user' },
      );

      expect(mockReadClientSecret).toHaveBeenCalledTimes(1);
      expect(mockUpsertMcpServer).toHaveBeenCalledWith(
        'http-server',
        expect.objectContaining({
          type: 'http',
          url: 'https://example.com/mcp',
          oauth: { clientId: 'my-id', clientSecret: 'super-secret' },
        }),
        'local',
        expect.any(String),
        true,
        expect.objectContaining({ merged: {} }),
        undefined,
      );
    });

    // 【補足】clientId が無いと OAuth 設定として不完全なので入力を求めない（保存自体は行う）。
    it('should NOT prompt when --client-secret is passed without oauth.clientId', async () => {
      await parser.parseAsync(
        [
          '--client-secret',
          'http-server',
          '{"type":"http","url":"https://example.com/mcp"}',
        ],
        { from: 'user' },
      );

      expect(mockReadClientSecret).not.toHaveBeenCalled();
      expect(mockUpsertMcpServer).toHaveBeenCalled();
    });

    // 【補足】stdio サーバーには OAuth が無関係なので、clientId があっても入力を求めない。
    it('should NOT prompt when the parsed config is stdio', async () => {
      await parser.parseAsync(
        [
          '--client-secret',
          'stdio-server',
          '{"command":"echo","oauth":{"clientId":"my-id"}}',
        ],
        { from: 'user' },
      );

      expect(mockReadClientSecret).not.toHaveBeenCalled();
    });
  });

  // 【補足】ホームディレクトリでは local/project スコープがユーザー設定と混同されるため拒否する。
  // guardHomeDirScope のモックに本物相当の挙動（エラー出力 + exit(1)）を与えて検証する。
  describe('when in the home directory', () => {
    beforeEach(() => {
      // Simulate guardHomeDirScope throwing for local/project scope
      // ローカルまたはプロジェクトのスコープで guardHomeDirScope が例外を投げた場合を再現する。
      mockGuardHomeDirScope.mockImplementation((scope: string) => {
        if (scope === 'local' || scope === 'project') {
          process.stderr.write(
            'Error: Please use --scope user to edit settings in the home directory.\n',
          );
          process.exit(1);
        }
      });
    });

    it('should show an error when --scope=project is used explicitly', async () => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      await expect(
        parser.parseAsync(
          ['--scope', 'project', 'my-server', '{"command":"echo"}'],
          { from: 'user' },
        ),
      ).rejects.toThrow('process.exit called');

      expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
        'Error: Please use --scope user to edit settings in the home directory.\n',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockUpsertMcpServer).not.toHaveBeenCalled();
    });

    it('should show an error when --scope=local is used explicitly', async () => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      await expect(
        parser.parseAsync(
          ['--scope', 'local', 'my-server', '{"command":"echo"}'],
          { from: 'user' },
        ),
      ).rejects.toThrow('process.exit called');

      expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
        'Error: Please use --scope user to edit settings in the home directory.\n',
      );
      expect(mockProcessExit).toHaveBeenCalledWith(1);
      expect(mockUpsertMcpServer).not.toHaveBeenCalled();
    });
  });
});
