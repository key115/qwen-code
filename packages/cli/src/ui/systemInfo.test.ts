/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  getSystemInfo,
  getExtendedSystemInfo,
  getNpmVersion,
  getSandboxEnv,
  getIdeClientName,
} from './systemInfo.js';
import type { CommandContext } from './commands/types.js';
import { createMockCommandContext } from '../test-utils/mockCommandContext.js';
import type * as child_process from 'node:child_process';
import os from 'node:os';
import { IdeClient } from '@qwen-code/qwen-code-core';
import * as versionUtils from '../utils/version.js';

// 【補足】このファイルの役割: systemInfo.ts（/about・/status・/bug・/settings の Status タブが
// 表示する「CLI バージョン / OS / Node / npm / サンドボックス / モデル / 認証方式 / IDE / LSP 状態 /
// エージェントループ経路」などの環境情報を集める関数群）の単体テスト。
// 実機の環境に依存しないよう、外部コマンド実行（child_process.execFile）、OS 情報（os.release）、
// CLI バージョン取得、IdeClient、TUI レンダラー記録をすべてモックに差し替え、
// process.platform / arch / version も Object.defineProperty で偽の値に書き換えて検証している。

// `getNpmVersion` / `getGitVersion` use `execFile` callback-style. Mock
// the named export via `vi.hoisted` so the spy reference is the same one
// the module imports — the synchronous factory return ensures the mock is
// applied before `systemInfo.ts` evaluates its imports.
//
// 日本語
// `getNpmVersion` / `getGitVersion` はコールバック形式の `execFile` を使う。
// `vi.hoisted` で名前付きエクスポートをモックし、テスト側が持つスパイ参照と
// モジュールが import する参照を同一にする。ファクトリが同期的に値を返すので、
// `systemInfo.ts` が import を評価する前にモックが適用されることが保証される。
// 【補足】vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// 通常の const 変数はまだ初期化されておらず参照できない。vi.hoisted() で作った値だけは
// 巻き上げ後のモックファクトリから参照できる（Java の static 初期化順序の問題に近い）。
const { mockedExecFile } = vi.hoisted(() => ({
  mockedExecFile: vi.fn(),
}));
vi.mock('node:child_process', async () => {
  const actual =
    await vi.importActual<typeof import('node:child_process')>(
      'node:child_process',
    );
  return {
    ...actual,
    default: { ...actual, execFile: mockedExecFile },
    execFile: mockedExecFile,
  };
});

// 【補足】execFile のコールバック型と、モックの振る舞いを切り替えるヘルパー。
// setExecFileStdout は「コマンド成功・標準出力 stdout を返す」、setExecFileError は
// 「コマンド失敗（npm が無い等）」を再現する。戻り値 {} は ChildProcess の代わりのダミー。
type ExecFileCb = (err: Error | null, stdout: string, stderr: string) => void;
const setExecFileStdout = (stdout: string) => {
  mockedExecFile.mockImplementation(((
    _file: string,
    _args: readonly string[],
    _options: object,
    callback: ExecFileCb,
  ) => {
    callback(null, stdout, '');
    return {};
  }) as unknown as typeof child_process.execFile);
};
const setExecFileError = (err: Error) => {
  mockedExecFile.mockImplementation(((
    _file: string,
    _args: readonly string[],
    _options: object,
    callback: ExecFileCb,
  ) => {
    callback(err, '', '');
    return {};
  }) as unknown as typeof child_process.execFile);
};

// 【補足】os.release() だけをモック化（default エクスポート経由で使われるため default 側を差し替え）。
// CLI バージョン取得と IdeClient.getInstance も各テストで戻り値を制御できるようモック化する。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: {
      ...actual,
      release: vi.fn(),
    },
  };
});

vi.mock('../utils/version.js', () => ({
  getCliVersion: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    IdeClient: {
      getInstance: vi.fn(),
    },
  };
});

// 【補足】「実際に起動した TUI レンダラー（ink / opentui）」の記録を返す関数のモック。
// agentLoop 行のテストで、記録あり／なしを切り替えるために使う。
const { mockGetTuiRendererOfRecord } = vi.hoisted(() => ({
  mockGetTuiRendererOfRecord: vi.fn(
    (): 'ink' | 'opentui' | undefined => undefined,
  ),
}));
vi.mock('./tui-renderer-of-record.js', () => ({
  getTuiRendererOfRecord: mockGetTuiRendererOfRecord,
}));

describe('systemInfo', () => {
  let mockContext: CommandContext;
  const originalPlatform = process.platform;
  const originalArch = process.arch;
  const originalVersion = process.version;
  const originalEnv = { ...process.env };

  // 【補足】各テスト前に、モデル名・IDE モード・セッション ID・認証方式などを返す偽の Config と
  // Settings を持つ CommandContext を作り、プロセス情報も固定値に書き換える。
  // afterEach で元の値へ戻し、テスト間で状態が漏れないようにしている。
  beforeEach(() => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getModel: vi.fn().mockReturnValue('test-model'),
          getIdeMode: vi.fn().mockReturnValue(true),
          getSessionId: vi.fn().mockReturnValue('test-session-id'),
          getAuthType: vi.fn().mockReturnValue('test-auth'),
          getProxy: vi.fn().mockReturnValue(undefined),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            baseUrl: 'https://api.openai.com',
          }),
        },
        settings: {
          merged: {
            security: {
              auth: {
                selectedType: 'test-auth',
              },
            },
          },
        },
      },
    } as unknown as CommandContext);

    vi.mocked(versionUtils.getCliVersion).mockResolvedValue('test-version');
    setExecFileStdout('10.0.0');
    vi.mocked(os.release).mockReturnValue('22.0.0');
    process.env['GOOGLE_CLOUD_PROJECT'] = 'test-gcp-project';
    Object.defineProperty(process, 'platform', {
      value: 'test-os',
    });
    Object.defineProperty(process, 'arch', {
      value: 'x64',
    });
    Object.defineProperty(process, 'version', {
      value: 'v20.0.0',
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
    });
    Object.defineProperty(process, 'arch', {
      value: originalArch,
    });
    Object.defineProperty(process, 'version', {
      value: originalVersion,
    });
    process.env = originalEnv;
    vi.clearAllMocks();
    vi.resetAllMocks();
  });

  // 【補足】npm --version の出力をトリム（末尾改行除去）して返すこと、失敗時は例外を投げずに
  // 'unknown' にフォールバックすることを検証する。
  describe('getNpmVersion', () => {
    it('should return npm version when available', async () => {
      setExecFileStdout('10.0.0\n');
      const version = await getNpmVersion();
      expect(version).toBe('10.0.0');
    });

    it('should return unknown when npm command fails', async () => {
      setExecFileError(new Error('npm not found'));
      const version = await getNpmVersion();
      expect(version).toBe('unknown');
    });
  });

  // 【補足】環境変数 SANDBOX からサンドボックス種別の表示文字列を作る処理の検証。
  // macOS の sandbox-exec ではプロファイル名（SEATBELT_PROFILE）を括弧で付け、
  // コンテナ名では stripPrefix=true のとき 'qwen-code-' / 'qwen-' 接頭辞を除去する。
  describe('getSandboxEnv', () => {
    it('should return "no sandbox" when SANDBOX is not set', () => {
      delete process.env['SANDBOX'];
      expect(getSandboxEnv()).toBe('no sandbox');
    });

    it('should return sandbox-exec info when SANDBOX is sandbox-exec', () => {
      process.env['SANDBOX'] = 'sandbox-exec';
      process.env['SEATBELT_PROFILE'] = 'test-profile';
      expect(getSandboxEnv()).toBe('sandbox-exec (test-profile)');
    });

    it('should return sandbox name without prefix when stripPrefix is true', () => {
      process.env['SANDBOX'] = 'qwen-code-test-sandbox';
      expect(getSandboxEnv(true)).toBe('test-sandbox');
    });

    it('should return sandbox name with prefix when stripPrefix is false', () => {
      process.env['SANDBOX'] = 'qwen-code-test-sandbox';
      expect(getSandboxEnv(false)).toBe('qwen-code-test-sandbox');
    });

    it('should handle qwen- prefix removal', () => {
      process.env['SANDBOX'] = 'qwen-custom-sandbox';
      expect(getSandboxEnv(true)).toBe('custom-sandbox');
    });
  });

  // 【補足】IDE 連携モード時に接続中 IDE の表示名を返す処理。IDE モード無効時や
  // IdeClient 取得が失敗（reject）した時は空文字を返し、/about 等の表示全体を壊さないことを確認する。
  describe('getIdeClientName', () => {
    it('should return IDE client name when IDE mode is enabled', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('test-ide'),
      } as unknown as IdeClient);

      const ideClient = await getIdeClientName(mockContext);
      expect(ideClient).toBe('test-ide');
    });

    it('should return empty string when IDE mode is disabled', async () => {
      vi.mocked(mockContext.services.config!.getIdeMode).mockReturnValue(false);

      const ideClient = await getIdeClientName(mockContext);
      expect(ideClient).toBe('');
    });

    it('should return empty string when IDE client detection fails', async () => {
      vi.mocked(IdeClient.getInstance).mockRejectedValue(
        new Error('IDE client error'),
      );

      const ideClient = await getIdeClientName(mockContext);
      expect(ideClient).toBe('');
    });
  });

  describe('getSystemInfo', () => {
    // 【補足】ツール実行サンドボックス（bwrap 等）が有効なときは、その設定（要求/実効バックエンド、
    // 強制レベル、ファイルシステム、ネットワーク）を 1 行にまとめて表示し、ホスト上で npm などの
    // バイナリを実行して調べる処理（execFile）を行わないことを検証する。
    // サンドボックス下でホストのコマンドを勝手に実行しないためのガード。
    it('reports the Config policy and skips host binary probes', async () => {
      mockContext.services.config!.getShellExecutionSandbox = vi
        .fn()
        .mockReturnValue({
          requestedBackend: 'bwrap',
          effectiveBackend: 'bwrap',
          enforcement: 'full',
          filesystem: 'read-only',
          network: 'closed',
        });
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.sandboxEnv).toBe(
        'tools / bwrap → bwrap (full) / read-only / command network: closed',
      );
      expect(info.npmVersion).toBe(
        'not probed (tool execution sandbox active)',
      );
      expect(mockedExecFile).not.toHaveBeenCalled();
    });

    it('should collect all system information', async () => {
      // Ensure SANDBOX is not set for this test
      // このテストでは SANDBOX が未設定であることを保証する
      delete process.env['SANDBOX'];
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('test-ide'),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const systemInfo = await getSystemInfo(mockContext);

      expect(systemInfo).toEqual({
        cliVersion: 'test-version',
        osPlatform: 'test-os',
        osArch: 'x64',
        osRelease: '22.0.0',
        nodeVersion: 'v20.0.0',
        npmVersion: '10.0.0',
        sandboxEnv: 'no sandbox',
        modelVersion: 'test-model',
        selectedAuthType: 'test-auth',
        ideClient: 'test-ide',
        sessionId: 'test-session-id',
        proxy: undefined,
      });
    });

    // 【補足】Config がまだ無い（null）状態でも例外にせず 'Unknown' / 'unknown' で埋めることの確認。
    it('should handle missing config gracefully', async () => {
      mockContext.services.config = null;
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);

      const systemInfo = await getSystemInfo(mockContext);

      expect(systemInfo.modelVersion).toBe('Unknown');
      expect(systemInfo.sessionId).toBe('unknown');
    });
  });

  // 【補足】getExtendedSystemInfo は getSystemInfo に加えてメモリ使用量・ベース URL・
  // fastModel・LSP 状態・agentLoop などを含む拡張情報を返す。
  describe('getExtendedSystemInfo', () => {
    // 【補足】設定の fastModel は「authType:モデルID\0ベースURL」形式で保存される。
    // URL に user:password（ここでは API キー sk-secret）が含まれていても、表示用文字列からは
    // 除去（redact）されることを検証する。/bug レポートなどへ秘密情報が漏れるのを防ぐため。
    it('should redact userinfo from the persisted fast model selector', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      (mockContext.services.settings.merged as Record<string, unknown>)[
        'fastModel'
      ] = 'openai:fast\0https://user:sk-secret@fast.example/v1';

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.fastModel).toBe(
        'openai:fast (https://fast.example/v1)',
      );
      expect(JSON.stringify(extendedInfo)).not.toContain('sk-secret');
    });

    it('should resolve a non-string fast model setting instead of rejecting', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      // Settings get no type validation on load, so a workspace-scope
      // settings.json can carry a number here. `getExtendedSystemInfo` has no
      // enclosing try, so this used to reject the whole promise — taking out
      // `/status`, `/about`, `/bug` and both `/settings` Status tabs.
      //
      // 日本語
      // 設定は読み込み時に型検証されないため、ワークスペース単位の settings.json に
      // ここで数値が入っていることがありうる。`getExtendedSystemInfo` には外側の try が無いので、
      // 以前はこれで Promise 全体が reject され、`/status`・`/about`・`/bug`・
      // 両方の `/settings` Status タブが表示できなくなっていた。
      (mockContext.services.settings.merged as Record<string, unknown>)[
        'fastModel'
      ] = 42;

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.fastModel).toBe('42');
    });

    it('should include memory usage and base URL', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('test-ide'),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const { AuthType } = await import('@qwen-code/qwen-code-core');
      // Update the mock context to use OpenAI auth
      // モックのコンテキストを OpenAI 認証に切り替える
      // 【補足】ベース URL は OpenAI 互換系の認証でのみ表示されるため、認証方式を変えている。
      mockContext.services.settings.merged.security!.auth!.selectedType =
        AuthType.USE_OPENAI;
      vi.mocked(mockContext.services.config!.getAuthType).mockReturnValue(
        AuthType.USE_OPENAI,
      );

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.memoryUsage).toBeDefined();
      expect(extendedInfo.memoryUsage).toMatch(/\d+\.\d+ (KB|MB|GB)/);
      expect(extendedInfo.baseUrl).toBe('https://api.openai.com');
    });

    it('renders a pinned fast model without the raw endpoint disambiguator (#12760)', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      // The picker persists `authType:id\0<baseUrl>`; every display surface
      // (/about, /status, /bug, settings) consumes ExtendedSystemInfo, so the
      // scrub-aware rendering happens here at the producer.
      //
      // 日本語
      // モデル選択ピッカーは `authType:id\0<baseUrl>` の形で保存する。表示面
      // （/about, /status, /bug, settings）はすべて ExtendedSystemInfo を使うので、
      // 秘密情報除去を考慮した表示用整形はデータを作る側（ここ）で一度だけ行う。
      // 【補足】区切り文字の NUL（\0）がそのまま画面に出ないよう「id (URL)」形式に変換されることを確認。
      (mockContext.services.settings.merged as Record<string, unknown>)[
        'fastModel'
      ] = 'openai:shared-fast\0https://free-quota.example.com/v1';

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.fastModel).toBe(
        'openai:shared-fast (https://free-quota.example.com/v1)',
      );
      expect(extendedInfo.fastModel).not.toContain('\0');
    });

    it('should include provider diagnostics for OpenAI Responses auth', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('test-ide'),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const { AuthType } = await import('@qwen-code/qwen-code-core');
      vi.mocked(mockContext.services.config!.getAuthType).mockReturnValue(
        AuthType.USE_OPENAI_RESPONSES,
      );
      vi.mocked(
        mockContext.services.config!.getContentGeneratorConfig,
      ).mockReturnValue({
        model: 'gpt-5',
        baseUrl: 'https://api.example.com',
        apiKeyEnvKey: 'OPENAI_API_KEY',
      });

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.baseUrl).toBe('https://api.example.com');
      expect(extendedInfo.apiKeyEnvKey).toBe('OPENAI_API_KEY');
    });

    // 【補足】拡張情報（バグ報告用）ではサンドボックス名の 'qwen-code-' 接頭辞を除いて短く表示する。
    it('should use sandbox env without prefix for bug reports', async () => {
      process.env['SANDBOX'] = 'qwen-code-test-sandbox';
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.sandboxEnv).toBe('test-sandbox');
    });

    it('should not include base URL for non-OpenAI auth', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.baseUrl).toBeUndefined();
    });

    // 【補足】以下の LSP（Language Server Protocol）関連テストは、Config.getLspStatusSnapshot()
    // が返すサーバー状態の集計を「enabled, 1/2 ready (1 failed)」のような 1 行文字列に整形する処理を検証する。
    // 状態取得不可・例外発生時・無効・初期化失敗・サーバー未設定・起動中など各ケースを網羅している。
    // 取得時に例外が出ても lspStatus を省略するだけで全体は失敗させない点が重要。
    it('should include formatted LSP status when config exposes it', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      const getLspStatusSnapshot = vi.fn().mockReturnValue({
        enabled: true,
        configuredServers: 2,
        readyServers: 1,
        failedServers: 1,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [
          {
            name: 'clangd',
            status: 'READY',
            languages: ['cpp'],
            transport: 'stdio',
          },
          {
            name: 'pyright',
            status: 'FAILED',
            languages: ['python'],
            transport: 'stdio',
            error: 'startup failed',
          },
        ],
      });
      mockContext.services.config = {
        ...(mockContext.services.config ?? {}),
        getLspStatusSnapshot,
        getDebugMode: vi.fn().mockReturnValue(false),
      } as unknown as CommandContext['services']['config'];

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(getLspStatusSnapshot).toHaveBeenCalledTimes(1);
      expect(extendedInfo.lspStatus).toBe('enabled, 1/2 ready (1 failed)');
    });

    it('should report unavailable LSP status distinctly', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      mockContext.services.config = {
        ...(mockContext.services.config ?? {}),
        getLspStatusSnapshot: vi.fn().mockReturnValue({
          enabled: true,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
          statusUnavailable: true,
        }),
        getDebugMode: vi.fn().mockReturnValue(false),
      } as unknown as CommandContext['services']['config'];

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.lspStatus).toBe('enabled, status unavailable');
    });

    it('should omit LSP status when the status snapshot throws', async () => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      mockContext.services.config = {
        ...(mockContext.services.config ?? {}),
        getLspStatusSnapshot: vi.fn(() => {
          throw new Error('snapshot failed');
        }),
        getDebugMode: vi.fn().mockReturnValue(false),
      } as unknown as CommandContext['services']['config'];

      const extendedInfo = await getExtendedSystemInfo(mockContext);

      expect(extendedInfo.lspStatus).toBeUndefined();
    });

    it.each([
      [
        'disabled',
        {
          enabled: false,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
        },
        'disabled',
      ],
      [
        'initialization failed',
        {
          enabled: true,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
          initializationError: 'discovery failed',
        },
        'enabled, initialization failed: discovery failed',
      ],
      [
        'no servers configured',
        {
          enabled: true,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
        },
        'enabled, no servers configured',
      ],
      [
        'starting and not-started servers',
        {
          enabled: true,
          configuredServers: 3,
          readyServers: 1,
          failedServers: 0,
          inProgressServers: 1,
          notStartedServers: 1,
          servers: [],
        },
        'enabled, 1/3 ready (1 starting, 1 not started)',
      ],
    ])(
      'should format LSP status when %s',
      async (_name, snapshot, expected) => {
        vi.mocked(IdeClient.getInstance).mockResolvedValue({
          getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
        } as unknown as IdeClient);
        mockContext.services.config = {
          ...(mockContext.services.config ?? {}),
          getLspStatusSnapshot: vi.fn().mockReturnValue(snapshot),
          getDebugMode: vi.fn().mockReturnValue(false),
        } as unknown as CommandContext['services']['config'];

        const extendedInfo = await getExtendedSystemInfo(mockContext);

        expect(extendedInfo.lspStatus).toBe(expected);
      },
    );
  });

  // 【補足】agentLoop 行は「実行面: エージェントループ経路」（例: 'headless: legacy'）を表示する。
  // 実行面は executionMode（non_interactive→headless、acp→acp、interactive→記録された TUI レンダラー名）
  // から決まり、経路は Config.getAgentLoopPath(実行面) が返す 'legacy' / 'kernel'。
  describe('agentLoop line', () => {
    beforeEach(() => {
      vi.mocked(IdeClient.getInstance).mockResolvedValue({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue(''),
      } as unknown as IdeClient);
      setExecFileStdout('10.0.0');
      mockGetTuiRendererOfRecord.mockReturnValue(undefined);
      mockContext.services.config = {
        ...(mockContext.services.config ?? {}),
        getScreenReader: vi.fn().mockReturnValue(false),
        getAgentLoopPath: vi.fn().mockReturnValue('legacy'),
      } as unknown as CommandContext['services']['config'];
    });

    it('reports headless for non_interactive mode', async () => {
      mockContext.executionMode = 'non_interactive';
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('headless: legacy');
    });

    it('reports acp for acp mode', async () => {
      mockContext.executionMode = 'acp';
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('acp: legacy');
    });

    it('reports the renderer of record for interactive mode', async () => {
      mockContext.executionMode = 'interactive';
      mockGetTuiRendererOfRecord.mockReturnValue('opentui');
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('opentui: legacy');
    });

    it('omits the line when no renderer has been recorded', async () => {
      // The entry records the renderer on both the OpenTUI success path and
      // the ink fallback; with nothing recorded the line is omitted rather
      // than re-deriving the selection gate.
      //
      // 日本語
      // エントリーポイントは OpenTUI 起動成功時と ink へのフォールバック時の両方でレンダラーを記録する。
      // 何も記録されていなければ、選択条件（ゲート）を再計算して推測するのではなく、行自体を省略する。
      mockContext.executionMode = 'interactive';
      mockGetTuiRendererOfRecord.mockReturnValue(undefined);
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBeUndefined();
    });

    it('reports the mounted renderer after an OpenTUI-to-ink boot fallback', async () => {
      // A requested OpenTUI failed to boot and ink is serving; the per-surface
      // switches differ, so re-deriving the gate would name the wrong renderer
      // and the wrong loop. The recorded renderer (ink) must win.
      //
      // 日本語
      // OpenTUI を要求したが起動に失敗し、ink が動いている状況。実行面ごとの切り替え設定が異なるため、
      // ゲートを再計算すると間違ったレンダラー名と間違ったループ経路を表示してしまう。
      // 記録されたレンダラー（ink）を優先しなければならない。
      // 【補足】ここでは getAgentLoopPath を「ink なら legacy、それ以外なら kernel」と返すよう差し替え、
      // 記録値 ink が使われていることを 'ink: legacy' で確認している。
      mockContext.executionMode = 'interactive';
      mockGetTuiRendererOfRecord.mockReturnValue('ink');
      (mockContext.services.config as unknown as Record<string, unknown>)[
        'getAgentLoopPath'
      ] = vi.fn((surface: string) => (surface === 'ink' ? 'legacy' : 'kernel'));
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('ink: legacy');
    });

    it('reflects the resolved path', async () => {
      mockContext.executionMode = 'non_interactive';
      (mockContext.services.config as unknown as Record<string, unknown>)[
        'getAgentLoopPath'
      ] = vi.fn().mockReturnValue('kernel');
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBe('headless: kernel');
    });

    // 【補足】Settings ダイアログから呼ばれる場合は executionMode が無いので行を出さない。
    // また古い/テスト用 Config に getAgentLoopPath が無い場合も、例外にせず省略する。
    it('omits the line when there is no execution mode (Settings dialog)', async () => {
      mockContext.executionMode = undefined;
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBeUndefined();
    });

    it('omits the line when config lacks getAgentLoopPath', async () => {
      mockContext.executionMode = 'non_interactive';
      delete (
        mockContext.services.config as unknown as Record<string, unknown>
      )['getAgentLoopPath'];
      const info = await getExtendedSystemInfo(mockContext);
      expect(info.agentLoop).toBeUndefined();
    });
  });
});
