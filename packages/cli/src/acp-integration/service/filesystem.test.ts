/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: service/filesystem.ts の AcpFileSystemService の単体テスト。
// AcpFileSystemService は core の FileSystemService インターフェースを実装し、ファイルの読み書きを
// ACP（Agent Client Protocol）経由でクライアント（IDE などのホスト）に委譲する。
// acpAgent.ts の setupFileSystem() で生成され、config.setFileSystemService() で差し替えられるため、
// ReadFile / WriteFile / Edit などのツールはこのクラス経由でファイルを扱う。
// 主な検証観点:
// - クライアントの能力（capability: readTextFile / writeTextFile）が無効ならローカル実装（fallback）へ回す。
// - ACP のエラー（JSON-RPC のエラーオブジェクト）を Node.js 風の Error に正規化する
//   （-32002 RESOURCE_NOT_FOUND → ENOENT、素のオブジェクト → Error。危険なプロパティはコピーしない）。
// - ホストが「ワークスペース外」として拒否したパスでも、許可されたローカルルート（localReadRoots、
//   例: スキル用ディレクトリ）配下なら realpath で検証したうえでローカル読み込みにフォールバックする。
//   シンボリックリンクでルート外へ逃げるパスは許可しない（セキュリティ上重要）。
// - 書き込み時の BOM 付与と、ツール書き込み元（provenance）メタデータの扱い。
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】デバッグロガーのモック。vi.mock() のファクトリーは import より前に巻き上げ（hoist）られるので、
// そこから参照する値は vi.hoisted() で先に作る。ログ出力内容（warn/debug）を後で検証するために使う。
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));

// 【補足】core モジュールは本物を読み込み（importOriginal）、createDebugLogger だけ差し替える部分モック。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: vi.fn(() => mockDebugLogger),
  };
});

// 【補足】{ spy: true } は本物の実装を保ったまま全エクスポートをスパイ化する指定。
// realpath の呼び出し回数を数えたり、特定テストだけ失敗させたりするために使う。
vi.mock('node:fs/promises', { spy: true });

import type { FileSystemService } from '@qwen-code/qwen-code-core';
import { AcpFileSystemService } from './filesystem.js';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { promises as fs } from 'node:fs';
import type { Stats } from 'node:fs';
import { realpath as fsRealpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 【補足】JSON-RPC のエラーコード。-32002 は ACP の「リソースが見つからない」、-32603 は内部エラー。
const RESOURCE_NOT_FOUND_CODE = -32002;
const INTERNAL_ERROR_CODE = -32603;
type LocalReadFallbackErrorKind = 'path_outside_workspace' | 'symlink_escape';

// 【補足】OS の一時ディレクトリに専用フォルダを作ってコールバックに渡し、終了後（成功・失敗とも）
// finally で再帰削除するヘルパー。ジェネリクス <T> でコールバックの戻り値型をそのまま返す。
async function withTempRoot<T>(
  callback: (tempRoot: string) => Promise<T>,
): Promise<T> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-local-read-'));

  try {
    return await callback(tempRoot);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

// 【補足】ACP ホストが「ワークスペース外のパス」または「シンボリックリンクによる脱出」として
// 読み込みを拒否したときのエラーオブジェクトを再現する。実装は data.errorKind を見て
// ローカル読み込みへのフォールバック可否を判断する。
function createLocalReadFallbackError(
  filePath: string,
  errorKind: LocalReadFallbackErrorKind = 'path_outside_workspace',
) {
  const reason =
    errorKind === 'symlink_escape'
      ? 'path escapes workspace via symlink'
      : 'path escapes workspace';

  return {
    code: INTERNAL_ERROR_CODE,
    message: `${reason}: ${filePath}`,
    data: {
      errorKind,
      status: 400,
    },
  };
}

// 【補足】フォールバック先（ローカルの FileSystemService）のモック。呼ばれたか・どの引数で呼ばれたかを検証する。
const createFallback = (): FileSystemService => ({
  readTextFile: vi.fn().mockResolvedValue({
    content: '',
    _meta: { bom: false, encoding: 'utf-8' },
  }),
  writeTextFile: vi.fn().mockResolvedValue({ _meta: undefined }),
  findFiles: vi.fn().mockReturnValue([]),
});

describe('AcpFileSystemService', () => {
  // 【補足】各テスト前にロガーと realpath スパイの呼び出し履歴をリセットする（テスト間で回数が混ざらないように）。
  beforeEach(() => {
    mockDebugLogger.debug.mockClear();
    mockDebugLogger.warn.mockClear();
    vi.mocked(fsRealpath).mockClear();
  });

  describe('readTextFile', () => {
    // 【補足】読み込み能力が有効なら ACP クライアントの readTextFile にセッション ID 付きで委譲し、
    // 応答をそのまま返すことを検証する。
    it('reads through ACP and returns response', async () => {
      const mockResponse = {
        content: 'hello',
        _meta: { bom: false, encoding: 'utf-8' },
      };
      const client = {
        readTextFile: vi.fn().mockResolvedValue(mockResponse),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-1',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      const result = await svc.readTextFile({ path: '/some/file.txt' });

      expect(result).toEqual(mockResponse);
      expect(client.readTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        sessionId: 'session-1',
      });
    });

    // 【補足】core 専用のパラメーター（maxOutputBytes、signal）は ACP の要求には含めず、
    // 行番号は 0 始まり（core）→ 1 始まり（ACP）に変換される（line: 0 → 1）ことを検証する。
    it('converts core-only read params at the ACP boundary', async () => {
      const mockResponse = {
        content: 'slice',
        _meta: { bom: false, encoding: 'utf-8' },
      };
      const client = {
        readTextFile: vi.fn().mockResolvedValue(mockResponse),
      } as unknown as AgentSideConnection;
      const signal = new AbortController().signal;

      const svc = new AcpFileSystemService(
        client,
        'session-1',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await svc.readTextFile({
        path: '/some/file.txt',
        line: 0,
        limit: 5,
        maxOutputBytes: 1024,
        signal,
      });

      expect(client.readTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        line: 1,
        limit: 5,
        sessionId: 'session-1',
      });
    });

    // 【補足】ACP の RESOURCE_NOT_FOUND（-32002）を Node.js の ENOENT エラー（code / errno / path 付き）に
    // 変換することを検証する。上位のツールは ENOENT で「ファイルが無い」を判定しているため。
    it('converts RESOURCE_NOT_FOUND error to ENOENT', async () => {
      const resourceNotFoundError = {
        code: RESOURCE_NOT_FOUND_CODE,
        message: 'File not found',
      };
      const client = {
        readTextFile: vi.fn().mockRejectedValue(resourceNotFoundError),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-1',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await expect(
        svc.readTextFile({ path: '/some/file.txt' }),
      ).rejects.toMatchObject({
        code: 'ENOENT',
        errno: -2,
        path: '/some/file.txt',
      });
    });

    // 【補足】その他の ACP エラーではメッセージが保たれることを検証する。
    it('preserves message for other read errors', async () => {
      const otherError = {
        code: INTERNAL_ERROR_CODE,
        message: 'Internal error',
      };
      const client = {
        readTextFile: vi.fn().mockRejectedValue(otherError),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-2',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await expect(
        svc.readTextFile({ path: '/some/file.txt' }),
      ).rejects.toMatchObject({
        message: 'Internal error',
      });
    });

    // 【補足】ACP から届く素のオブジェクト（Error インスタンスではない）を Error に包み直し、元の値は cause に
    // 入れることを検証する。数値の JSON-RPC コードを Error.code にコピーしない（Node の文字列コード
    // 'ENOENT' 等と誤認されないように）こと、文字列化で '[object Object]' にならないことも確認する。
    it('normalizes plain object ACP errors without exposing numeric codes as Node error codes', async () => {
      const otherError = {
        code: INTERNAL_ERROR_CODE,
        message: 'Internal error',
      };
      const client = {
        readTextFile: vi.fn().mockRejectedValue(otherError),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-2b',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      const err = await svc
        .readTextFile({ path: '/some/file.txt' })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err).toMatchObject({
        cause: otherError,
        message: 'Internal error',
      });
      expect(Object.prototype.hasOwnProperty.call(err, 'code')).toBe(false);
      expect(String(err)).toContain('Internal error');
      expect(String(err)).not.toContain('[object Object]');
    });

    // 【補足】既に Error インスタンスなら包み直さず同一オブジェクトをそのまま投げることを検証する。
    it('passes Error instances through without wrapping them', async () => {
      const upstreamError = new Error('upstream failure');
      const client = {
        readTextFile: vi.fn().mockRejectedValue(upstreamError),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-2b-error',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await expect(svc.readTextFile({ path: '/some/file.txt' })).rejects.toBe(
        upstreamError,
      );
    });

    // 【補足】セキュリティ観点: リモートから来たエラーオブジェクトの name / stack / code / constructor /
    // toString / valueOf / __proto__ などをローカルの Error にコピーしないことを検証する。
    // __proto__ のコピーはプロトタイプ汚染（prototype pollution）につながるおそれがあり、
    // toString を文字列で上書きされると String(err) が壊れる。
    it('does not copy unsafe properties from plain object ACP errors', async () => {
      const otherError: Record<string, unknown> = {
        code: 'ABORT_ERR',
        message: 'Internal error',
        stack: 'Remote ACP stack',
        name: 'AbortError',
        constructor: 'RemoteConstructor',
        toString: 'not callable',
        valueOf: 'not callable',
      };
      Object.defineProperty(otherError, '__proto__', {
        value: { remotePrototype: true },
        enumerable: true,
      });
      const client = {
        readTextFile: vi.fn().mockRejectedValue(otherError),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-2b-stack',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      const err = await svc
        .readTextFile({ path: '/some/file.txt' })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe('Error');
      expect((err as Error).stack).toContain('Internal error');
      expect(Object.prototype.hasOwnProperty.call(err, 'code')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(err, 'constructor')).toBe(
        false,
      );
      expect(Object.prototype.hasOwnProperty.call(err, 'toString')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(err, 'valueOf')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(err, '__proto__')).toBe(
        false,
      );
      expect(
        (err as Record<string, unknown>)['remotePrototype'],
      ).toBeUndefined();
      expect(String(err)).toContain('Internal error');
    });

    // 【補足】配列がエラーとして届いても、要素（'0' などのインデックス）を Error のプロパティにコピーしないことを検証する。
    it('does not copy array entries onto normalized ACP errors', async () => {
      const client = {
        readTextFile: vi.fn().mockRejectedValue(['Internal error']),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-2b-array',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      const err = await svc
        .readTextFile({ path: '/some/file.txt' })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect(Object.prototype.hasOwnProperty.call(err, '0')).toBe(false);
    });

    // 【補足】エラーオブジェクトに cause（例: ECONNREFUSED）があれば、メッセージに
    // '(cause: ECONNREFUSED)' として含める（getErrorMessage の挙動）ことを検証する。
    it('includes cause details from plain object ACP errors', async () => {
      const otherError = {
        code: INTERNAL_ERROR_CODE,
        message: 'fetch failed',
        cause: { code: 'ECONNREFUSED' },
      };
      const client = {
        readTextFile: vi.fn().mockRejectedValue(otherError),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-2b-cause',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      const err = await svc
        .readTextFile({ path: '/some/file.txt' })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err).toMatchObject({
        cause: otherError,
        message: 'fetch failed (cause: ECONNREFUSED)',
      });
    });

    // 【補足】ACP ホストが path_outside_workspace で拒否しても、ファイルが localReadRoots（ここでは
    // スキル用ディレクトリ）配下にあればローカル fallback で読み込むことを検証する。fallback には
    // realpath で解決済みのパスが渡される（macOS の /tmp → /private/tmp のような違いも吸収）。
    it('falls back to local reads for allowed local roots when ACP rejects them as outside the workspace', async () => {
      await withTempRoot(async (tempRoot) => {
        const skillRoot = path.join(tempRoot, 'skills');
        const filePath = path.join(
          skillRoot,
          'dataworks-di-data-processor',
          'instructions',
          'interaction_norms.md',
        );
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, 'skill instructions', 'utf8');

        const pathOutsideWorkspaceError =
          createLocalReadFallbackError(filePath);
        const client = {
          readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();
        (fallback.readTextFile as ReturnType<typeof vi.fn>).mockResolvedValue({
          content: 'skill instructions',
          _meta: { bom: false, encoding: 'utf-8' },
        });

        const svc = new AcpFileSystemService(
          client,
          'session-2c',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [skillRoot] },
        );

        await expect(svc.readTextFile({ path: filePath })).resolves.toEqual({
          content: 'skill instructions',
          _meta: { bom: false, encoding: 'utf-8' },
        });
        expect(fallback.readTextFile).toHaveBeenCalledWith({
          path: await fs.realpath(filePath),
        });
      });
    });

    // 【補足】シンボリックリンク経由で指定されたパスも、ローカルルート内の実体に解決されれば、
    // リンク先の実パスで fallback に読ませることを検証する。Windows ではシンボリックリンク作成に
    // 権限が要るため it.skipIf でスキップする。
    it.skipIf(process.platform === 'win32')(
      'uses the resolved real path for local read fallback',
      async () => {
        await withTempRoot(async (tempRoot) => {
          const localRoot = path.join(tempRoot, 'skills');
          const realFilePath = path.join(localRoot, 'instructions.md');
          const symlinkPath = path.join(localRoot, 'instructions-link.md');
          await fs.mkdir(localRoot, { recursive: true });
          await fs.writeFile(realFilePath, 'instructions', 'utf8');
          await fs.symlink(realFilePath, symlinkPath);

          const pathOutsideWorkspaceError =
            createLocalReadFallbackError(symlinkPath);
          const client = {
            readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
          } as unknown as AgentSideConnection;
          const fallback = createFallback();
          (fallback.readTextFile as ReturnType<typeof vi.fn>).mockResolvedValue(
            {
              content: 'instructions',
              _meta: { bom: false, encoding: 'utf-8' },
            },
          );

          const svc = new AcpFileSystemService(
            client,
            'session-2c-real-fallback-path',
            { readTextFile: true, writeTextFile: true },
            fallback,
            { localReadRoots: [localRoot] },
          );

          await expect(
            svc.readTextFile({ path: symlinkPath }),
          ).resolves.toEqual({
            content: 'instructions',
            _meta: { bom: false, encoding: 'utf-8' },
          });
          expect(fallback.readTextFile).toHaveBeenCalledWith({
            path: await fs.realpath(realFilePath),
          });
        });
      },
    );

    // 【補足】errorKind はエラーの data 内にあるときだけ信頼し、トップレベルの errorKind では
    // フォールバックしないことを検証する（ACP の構造化エラーの正しい位置だけを見る）。
    it('does not use top-level errorKind fields for local read fallback', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'skills');
        const filePath = path.join(localRoot, 'instructions.md');
        await fs.mkdir(localRoot, { recursive: true });
        await fs.writeFile(filePath, 'instructions', 'utf8');

        const topLevelErrorKindError = {
          code: INTERNAL_ERROR_CODE,
          message: `top-level errorKind only: ${filePath}`,
          errorKind: 'path_outside_workspace',
        };
        const client = {
          readTextFile: vi.fn().mockRejectedValue(topLevelErrorKindError),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();

        const svc = new AcpFileSystemService(
          client,
          'session-2c-top-level-kind',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [localRoot] },
        );

        const err = await svc
          .readTextFile({ path: filePath })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(Error);
        expect(err).toMatchObject({
          cause: topLevelErrorKindError,
          message: `top-level errorKind only: ${filePath}`,
        });
        expect(Object.prototype.hasOwnProperty.call(err, 'code')).toBe(false);
        expect(fallback.readTextFile).not.toHaveBeenCalled();
      });
    });

    // 【補足】セキュリティ観点: ローカルルート内に置かれたシンボリックリンクが、ルート外のファイル
    // （secret.md）を指している場合は fallback しないことを検証する。realpath で実体を解決してから
    // 包含判定（isSubpath）するため、リンクによるディレクトリ脱出（symlink escape）を防げる。
    it.skipIf(process.platform === 'win32')(
      'does not follow symlink paths that resolve outside configured local roots',
      async () => {
        await withTempRoot(async (tempRoot) => {
          const localRoot = path.join(tempRoot, 'allowed');
          const outsideRoot = path.join(tempRoot, 'outside');
          await fs.mkdir(localRoot, { recursive: true });
          await fs.mkdir(outsideRoot, { recursive: true });

          const outsideFile = path.join(outsideRoot, 'secret.md');
          const symlinkPath = path.join(localRoot, 'secret.md');
          await fs.writeFile(outsideFile, 'secret', 'utf8');
          await fs.symlink(outsideFile, symlinkPath);

          const pathOutsideWorkspaceError =
            createLocalReadFallbackError(symlinkPath);
          const client = {
            readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
          } as unknown as AgentSideConnection;
          const fallback = createFallback();

          const svc = new AcpFileSystemService(
            client,
            'session-2d',
            { readTextFile: true, writeTextFile: true },
            fallback,
            { localReadRoots: [localRoot] },
          );

          const err = await svc
            .readTextFile({ path: symlinkPath })
            .catch((e: unknown) => e);

          expect(err).toBeInstanceOf(Error);
          expect(err).toMatchObject({
            cause: pathOutsideWorkspaceError,
            message: `path escapes workspace: ${symlinkPath}`,
          });
          expect(Object.prototype.hasOwnProperty.call(err, 'code')).toBe(false);
          expect(fallback.readTextFile).not.toHaveBeenCalled();
        });
      },
    );

    // 【補足】ローカルルート自体がシンボリックリンク（root-alias → real-root）でも、ルートとファイルの
    // 両方を realpath で解決して比較するため、同じ実ディレクトリ配下なら許可されることを検証する。
    it.skipIf(process.platform === 'win32')(
      'allows local roots and files that resolve to the same real path tree',
      async () => {
        await withTempRoot(async (tempRoot) => {
          const realRoot = path.join(tempRoot, 'real-root');
          const rootAlias = path.join(tempRoot, 'root-alias');
          const filePath = path.join(realRoot, 'instructions.md');
          await fs.mkdir(realRoot, { recursive: true });
          await fs.writeFile(filePath, 'instructions', 'utf8');
          await fs.symlink(realRoot, rootAlias, 'dir');

          const pathOutsideWorkspaceError =
            createLocalReadFallbackError(filePath);
          const client = {
            readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
          } as unknown as AgentSideConnection;
          const fallback = createFallback();
          (fallback.readTextFile as ReturnType<typeof vi.fn>).mockResolvedValue(
            {
              content: 'instructions',
              _meta: { bom: false, encoding: 'utf-8' },
            },
          );

          const svc = new AcpFileSystemService(
            client,
            'session-2d-realpath',
            { readTextFile: true, writeTextFile: true },
            fallback,
            { localReadRoots: [rootAlias] },
          );

          await expect(svc.readTextFile({ path: filePath })).resolves.toEqual({
            content: 'instructions',
            _meta: { bom: false, encoding: 'utf-8' },
          });
          expect(fallback.readTextFile).toHaveBeenCalledWith({
            path: await fs.realpath(filePath),
          });
        });
      },
    );

    // 【補足】errorKind が symlink_escape の場合も、path_outside_workspace と同様にフォールバック対象になることを検証する。
    it('falls back to local reads for allowed local roots when ACP rejects them as symlink escapes', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'skills');
        const filePath = path.join(localRoot, 'instructions.md');
        await fs.mkdir(localRoot, { recursive: true });
        await fs.writeFile(filePath, 'instructions', 'utf8');

        const symlinkEscapeError = createLocalReadFallbackError(
          filePath,
          'symlink_escape',
        );
        const client = {
          readTextFile: vi.fn().mockRejectedValue(symlinkEscapeError),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();
        (fallback.readTextFile as ReturnType<typeof vi.fn>).mockResolvedValue({
          content: 'instructions',
          _meta: { bom: false, encoding: 'utf-8' },
        });

        const svc = new AcpFileSystemService(
          client,
          'session-2d-symlink',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [localRoot] },
        );

        await expect(svc.readTextFile({ path: filePath })).resolves.toEqual({
          content: 'instructions',
          _meta: { bom: false, encoding: 'utf-8' },
        });
        expect(fallback.readTextFile).toHaveBeenCalledWith({
          path: await fs.realpath(filePath),
        });
      });
    });

    // 【補足】fallback の読み込みも失敗した場合、両方のエラーメッセージを含む新しい Error を投げ、
    // cause に { fallbackError, acpError } を保持する（原因調査のため両方残す）ことを検証する。
    it('preserves the original ACP error when local read fallback fails', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'skills');
        const filePath = path.join(localRoot, 'instructions.md');
        await fs.mkdir(localRoot, { recursive: true });
        await fs.writeFile(filePath, 'instructions', 'utf8');

        const pathOutsideWorkspaceError =
          createLocalReadFallbackError(filePath);
        const client = {
          readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();
        const fallbackError = new Error('local read failed');
        (fallback.readTextFile as ReturnType<typeof vi.fn>).mockRejectedValue(
          fallbackError,
        );

        const svc = new AcpFileSystemService(
          client,
          'session-2d-fallback-fail',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [localRoot] },
        );

        const err = await svc
          .readTextFile({ path: filePath })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(Error);
        expect(err).toMatchObject({
          message: `Local fallback read failed for ${filePath}: local read failed (original ACP error: path escapes workspace: ${filePath})`,
          cause: {
            fallbackError,
            acpError: pathOutsideWorkspaceError,
          },
        });
      });
    });

    // 【補足】fallback が ENOENT を投げた場合だけは包まずにそのまま投げ直し、warn ログも出さないことを検証する。
    // 「ファイルが無い」は正常な結果の一種であり、上位が code === 'ENOENT' で判定できる必要があるため。
    it('re-throws ENOENT from local read fallback without wrapping it', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'skills');
        const filePath = path.join(localRoot, 'instructions.md');
        await fs.mkdir(localRoot, { recursive: true });
        await fs.writeFile(filePath, 'instructions', 'utf8');

        const pathOutsideWorkspaceError =
          createLocalReadFallbackError(filePath);
        const client = {
          readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();
        const fallbackError = Object.assign(
          new Error(`File not found: ${filePath}`),
          {
            code: 'ENOENT',
            errno: -2,
            path: filePath,
          },
        );
        (fallback.readTextFile as ReturnType<typeof vi.fn>).mockRejectedValue(
          fallbackError,
        );

        const svc = new AcpFileSystemService(
          client,
          'session-2d-fallback-enoent',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [localRoot] },
        );

        const err = await svc
          .readTextFile({ path: filePath })
          .catch((e: unknown) => e);

        expect(err).toBe(fallbackError);
        expect(err).toMatchObject({
          code: 'ENOENT',
          errno: -2,
          path: filePath,
        });
        expect(fallback.readTextFile).toHaveBeenCalledWith({
          path: await fs.realpath(filePath),
        });
        expect(mockDebugLogger.warn).not.toHaveBeenCalled();
      });
    });

    // 【補足】ローカルルート配下でもファイルが存在しない（realpath が失敗する）場合は fallback せず、
    // 元の ACP エラーを正規化して投げることを検証する。
    it('does not fall back to local reads for missing files under allowed local roots', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'skills');
        const filePath = path.join(localRoot, 'missing.md');
        await fs.mkdir(localRoot, { recursive: true });

        const pathOutsideWorkspaceError =
          createLocalReadFallbackError(filePath);
        const client = {
          readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();

        const svc = new AcpFileSystemService(
          client,
          'session-2d-missing-local-file',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [localRoot] },
        );

        const err = await svc
          .readTextFile({ path: filePath })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(Error);
        expect(err).toMatchObject({
          cause: pathOutsideWorkspaceError,
          message: `path escapes workspace: ${filePath}`,
        });
        expect(fallback.readTextFile).not.toHaveBeenCalled();
      });
    });

    // 【補足】ローカルルート外のファイルは fallback しない（ホストの拒否判断を尊重する）ことを検証する。
    it('does not fall back to local reads outside configured roots', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'allowed');
        const outsideRoot = path.join(tempRoot, 'outside');
        const filePath = path.join(outsideRoot, 'outside-local-root.md');
        await fs.mkdir(localRoot, { recursive: true });
        await fs.mkdir(outsideRoot, { recursive: true });
        await fs.writeFile(filePath, 'outside local root', 'utf8');

        const pathOutsideWorkspaceError =
          createLocalReadFallbackError(filePath);
        const client = {
          readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();

        const svc = new AcpFileSystemService(
          client,
          'session-2e',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [localRoot] },
        );

        const err = await svc
          .readTextFile({ path: filePath })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(Error);
        expect(err).toMatchObject({
          cause: pathOutsideWorkspaceError,
          message: `path escapes workspace: ${filePath}`,
        });
        expect(Object.prototype.hasOwnProperty.call(err, 'code')).toBe(false);
        expect(fallback.readTextFile).not.toHaveBeenCalled();
      });
    });

    // 【補足】エラー種別はフォールバック対象だが安全なローカルパスが無くてスキップした場合に、
    // debug ログ 'Local read fallback skipped - no safe local path' が出ることを検証する（運用時の調査用）。
    it('logs when a local read fallback is eligible but skipped', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'allowed');
        const outsideRoot = path.join(tempRoot, 'outside');
        const filePath = path.join(outsideRoot, 'outside-local-root.md');
        await fs.mkdir(localRoot, { recursive: true });
        await fs.mkdir(outsideRoot, { recursive: true });
        await fs.writeFile(filePath, 'outside local root', 'utf8');

        const pathOutsideWorkspaceError =
          createLocalReadFallbackError(filePath);
        const client = {
          readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
        } as unknown as AgentSideConnection;

        const svc = new AcpFileSystemService(
          client,
          'session-2e-skipped-log',
          { readTextFile: true, writeTextFile: true },
          createFallback(),
          { localReadRoots: [localRoot] },
        );

        await svc.readTextFile({ path: filePath }).catch(() => undefined);

        expect(mockDebugLogger.debug).toHaveBeenCalledWith(
          'Local read fallback skipped - no safe local path',
          {
            path: filePath,
            errorKind: 'path_outside_workspace',
          },
        );
      });
    });

    // 【補足】ローカルルートの realpath 解決結果をキャッシュせず、fallback のたびに解決し直す
    // （2 回読めば 2 回 realpath が呼ばれる）ことを検証する。ルートの作成・差し替えに追従するため。
    it('resolves configured local read roots for each fallback read', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'skills');
        const firstFilePath = path.join(localRoot, 'first.md');
        const secondFilePath = path.join(localRoot, 'second.md');
        await fs.mkdir(localRoot, { recursive: true });
        await fs.writeFile(firstFilePath, 'first', 'utf8');
        await fs.writeFile(secondFilePath, 'second', 'utf8');

        const client = {
          readTextFile: vi
            .fn()
            .mockRejectedValueOnce(createLocalReadFallbackError(firstFilePath))
            .mockRejectedValueOnce(
              createLocalReadFallbackError(secondFilePath),
            ),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();
        (fallback.readTextFile as ReturnType<typeof vi.fn>)
          .mockResolvedValueOnce({
            content: 'first',
            _meta: { bom: false, encoding: 'utf-8' },
          })
          .mockResolvedValueOnce({
            content: 'second',
            _meta: { bom: false, encoding: 'utf-8' },
          });

        const svc = new AcpFileSystemService(
          client,
          'session-2e-root-cache',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [localRoot] },
        );

        await svc.readTextFile({ path: firstFilePath });
        await svc.readTextFile({ path: secondFilePath });

        const resolvedLocalRoot = path.resolve(localRoot);
        const localRootRealpathCalls = vi
          .mocked(fsRealpath)
          .mock.calls.filter(([value]) => value === resolvedLocalRoot);
        expect(localRootRealpathCalls).toHaveLength(2);
      });
    });

    // 【補足】最初の読み込み時点ではローカルルートがまだ存在しなくても、後から作成されれば
    // 次の読み込みでは fallback できることを検証する（キャッシュしない設計の利点）。
    it('allows lazily-created local read roots on later fallback reads', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'skills');
        const firstFilePath = path.join(localRoot, 'missing.md');
        const secondFilePath = path.join(localRoot, 'instructions.md');

        const client = {
          readTextFile: vi
            .fn()
            .mockRejectedValueOnce(createLocalReadFallbackError(firstFilePath))
            .mockRejectedValueOnce(
              createLocalReadFallbackError(secondFilePath),
            ),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();
        (fallback.readTextFile as ReturnType<typeof vi.fn>).mockResolvedValue({
          content: 'instructions',
          _meta: { bom: false, encoding: 'utf-8' },
        });

        const svc = new AcpFileSystemService(
          client,
          'session-2e-lazy-root',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [localRoot] },
        );

        await svc.readTextFile({ path: firstFilePath }).catch(() => undefined);
        expect(fallback.readTextFile).not.toHaveBeenCalled();

        await fs.mkdir(localRoot, { recursive: true });
        await fs.writeFile(secondFilePath, 'instructions', 'utf8');

        await expect(
          svc.readTextFile({ path: secondFilePath }),
        ).resolves.toEqual({
          content: 'instructions',
          _meta: { bom: false, encoding: 'utf-8' },
        });
        expect(fallback.readTextFile).toHaveBeenCalledWith({
          path: await fs.realpath(secondFilePath),
        });
      });
    });

    // 【補足】ルートの realpath が ENOENT 以外（ここでは権限エラー EACCES）で失敗した場合、
    // warn ログを出してそのルートを除外し、fallback しないことを検証する。
    // vi.importActual で本物の realpath を取得し、対象ルート以外は本物に委ねるモック実装にしている。
    // finally の mockRestore でスパイを元に戻し、他テストへの影響を防ぐ。
    it('logs and excludes local read roots when realpath fails with non-ENOENT', async () => {
      await withTempRoot(async (tempRoot) => {
        const localRoot = path.join(tempRoot, 'skills');
        const filePath = path.join(localRoot, 'instructions.md');
        await fs.mkdir(localRoot, { recursive: true });
        await fs.writeFile(filePath, 'instructions', 'utf8');

        const actualFsPromises =
          await vi.importActual<typeof import('node:fs/promises')>(
            'node:fs/promises',
          );
        vi.mocked(fsRealpath).mockImplementation(async (value) => {
          if (value === path.resolve(localRoot)) {
            const err = new Error('permission denied') as NodeJS.ErrnoException;
            err.code = 'EACCES';
            throw err;
          }
          return actualFsPromises.realpath(value);
        });

        try {
          const pathOutsideWorkspaceError =
            createLocalReadFallbackError(filePath);
          const client = {
            readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
          } as unknown as AgentSideConnection;
          const fallback = createFallback();

          const svc = new AcpFileSystemService(
            client,
            'session-2e-root-realpath-failure',
            { readTextFile: true, writeTextFile: true },
            fallback,
            { localReadRoots: [localRoot] },
          );

          const err = await svc
            .readTextFile({ path: filePath })
            .catch((e: unknown) => e);

          expect(err).toBeInstanceOf(Error);
          expect(err).toMatchObject({
            cause: pathOutsideWorkspaceError,
            message: `path escapes workspace: ${filePath}`,
          });
          expect(fallback.readTextFile).not.toHaveBeenCalled();
          expect(mockDebugLogger.warn).toHaveBeenCalledWith(
            'realpath failed during ACP local read fallback check',
            {
              path: localRoot,
              error: 'permission denied',
            },
          );
        } finally {
          vi.mocked(fsRealpath).mockRestore();
        }
      });
    });

    // 【補足】空文字列のルートは無視する（【推測】path.resolve('') がカレントディレクトリになり、
    // 意図せず広い範囲を許可してしまうのを防ぐ）ことを検証する。
    it('ignores empty configured local read roots', async () => {
      await withTempRoot(async (tempRoot) => {
        const filePath = path.join(tempRoot, 'outside-workspace.md');
        await fs.writeFile(filePath, 'outside workspace', 'utf8');

        const pathOutsideWorkspaceError =
          createLocalReadFallbackError(filePath);
        const client = {
          readTextFile: vi.fn().mockRejectedValue(pathOutsideWorkspaceError),
        } as unknown as AgentSideConnection;
        const fallback = createFallback();

        const svc = new AcpFileSystemService(
          client,
          'session-2f',
          { readTextFile: true, writeTextFile: true },
          fallback,
          { localReadRoots: [''] },
        );

        const err = await svc
          .readTextFile({ path: filePath })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(Error);
        expect(err).toMatchObject({
          cause: pathOutsideWorkspaceError,
          message: `path escapes workspace: ${filePath}`,
        });
        expect(Object.prototype.hasOwnProperty.call(err, 'code')).toBe(false);
        expect(fallback.readTextFile).not.toHaveBeenCalled();
      });
    });

    // Split from the write case below on purpose: this half is the one that
    // protects the capability's core behavior, so deleting "the write test"
    // later must not silently drop read coverage with it.
    //
    // 日本語
    // 下の書き込みケースとは意図的に分けている。こちらは能力（capability）の中核的な動作を守る側なので、
    // 後で「書き込みテスト」を削除しても、読み込みの検証まで一緒に黙って失われないようにするため。
    // 【補足】読み込み能力が無効なら ACP を呼ばず、core 専用パラメーター（signal、stats、maxOutputBytes、
    // 0 始まりの line）を変換せずにそのまま fallback へ渡すことを検証する。
    // 【補足】`qwen serve` はこの能力を false として広告するため、デーモン経由の読み込みは常にこの経路になる
    // （filesystem.ts の readTextFile 内コメント参照）。
    it('routes reads to the local fallback when readTextFile capability is disabled', async () => {
      const client = {
        readTextFile: vi.fn(),
        writeTextFile: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;

      const fallback = createFallback();
      const fallbackResponse = {
        content: 'fallback content',
        _meta: { bom: false, encoding: 'utf-8' },
      };
      (fallback.readTextFile as ReturnType<typeof vi.fn>).mockResolvedValue(
        fallbackResponse,
      );

      const svc = new AcpFileSystemService(
        client,
        'session-3',
        { readTextFile: false, writeTextFile: true },
        fallback,
      );

      const signal = new AbortController().signal;
      const stats = {} as Stats;
      const result = await svc.readTextFile({
        path: '/some/file.txt',
        line: 0,
        limit: 7,
        maxOutputBytes: 2048,
        signal,
        stats,
        _meta: { request: 'same-host' },
      });

      expect(result).toEqual(fallbackResponse);
      expect(fallback.readTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        line: 0,
        limit: 7,
        maxOutputBytes: 2048,
        signal,
        stats,
        _meta: { request: 'same-host' },
      });
      expect(client.readTextFile).not.toHaveBeenCalled();
    });

    // 【補足】読み込み能力だけ無効でも、書き込みは ACP へ委譲したままであることを検証する
    // （読み書きの能力は独立して扱う）。
    it('keeps writes delegated when readTextFile capability is disabled', async () => {
      const client = {
        readTextFile: vi.fn(),
        writeTextFile: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;

      const fallback = createFallback();
      const svc = new AcpFileSystemService(
        client,
        'session-3',
        { readTextFile: false, writeTextFile: true },
        fallback,
      );

      // A defined `_meta` round trip: `toEqual` ignores undefined-valued
      // properties, so asserting `{ _meta: undefined }` also passes for `{}`
      // and would not catch the field being dropped. `bom: true` additionally
      // pins the BOM prepend on the delegated content.
      //
      // 日本語
      // 値が定義された `_meta` が往復することを確認する。`toEqual` は値が undefined のプロパティを無視するので、
      // `{ _meta: undefined }` という期待値は `{}` でも通ってしまい、フィールドの欠落を検出できない。
      // さらに `bom: true` により、委譲される内容の先頭に BOM が付くことも固定的に検証する。
      const meta = { bom: true };
      const writeResult = await svc.writeTextFile({
        path: '/some/file.txt',
        content: 'updated content',
        _meta: meta,
      });

      expect(writeResult).toEqual({ _meta: meta });
      expect(client.writeTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        content: '\uFEFFupdated content',
        sessionId: 'session-3',
        _meta: meta,
      });
      expect(fallback.writeTextFile).not.toHaveBeenCalled();
    });
  });

  describe('writeTextFile', () => {
    // 【補足】書き込み能力が有効なら ACP クライアントの writeTextFile にセッション ID 付きで委譲し、
    // _meta を指定しなければ _meta 自体を送らないことを検証する。
    it('writes through ACP with the session id', async () => {
      const client = {
        writeTextFile: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-4',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      const result = await svc.writeTextFile({
        path: '/some/file.txt',
        content: 'hello',
      });

      expect(result).toEqual({ _meta: undefined });
      expect(client.writeTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        content: 'hello',
        sessionId: 'session-4',
      });
    });

    // 【補足】core から渡された信頼できる書き込み元（toolWriteOrigin: 'write_file'）を、
    // ACP の _meta の 'qwen-code/tool-write-origin' キーとして既存の _meta と合わせて送ることを検証する。
    // クライアント（IDE）は、どのツールが書き込んだかを表示・判断に使える。
    it('serializes trusted tool provenance into ACP metadata', async () => {
      const client = {
        writeTextFile: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;
      const svc = new AcpFileSystemService(
        client,
        'session-origin',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await svc.writeTextFile({
        path: '/some/file.txt',
        content: 'hello',
        toolWriteOrigin: 'write_file',
        _meta: { encoding: 'utf-16le' },
      });

      expect(client.writeTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        content: 'hello',
        sessionId: 'session-origin',
        _meta: {
          encoding: 'utf-16le',
          'qwen-code/tool-write-origin': {
            version: 1,
            source: 'write_file',
          },
        },
      });
    });

    // 【補足】セキュリティ観点: 呼び出し側が _meta に直接書き込み元を入れても（toolWriteOrigin 引数なし）、
    // それは信頼できないので取り除くことを検証する。書き込み元の偽装を防ぐ（buildToolWriteOriginMeta の役割）。
    it('strips caller-supplied provenance without a trusted core origin', async () => {
      const client = {
        writeTextFile: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;
      const svc = new AcpFileSystemService(
        client,
        'session-untrusted-origin',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await svc.writeTextFile({
        path: '/some/file.txt',
        content: 'hello',
        _meta: {
          'qwen-code/tool-write-origin': {
            version: 1,
            source: 'write_file',
          },
        },
      });

      expect(client.writeTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        content: 'hello',
        sessionId: 'session-untrusted-origin',
      });
    });

    // 【補足】_meta.bom が true で内容が既に BOM（U+FEFF）で始まる場合、二重に付けないことを検証する。
    it('preserves a UTF-8 BOM without duplicating an existing marker', async () => {
      const client = {
        writeTextFile: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-5',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await svc.writeTextFile({
        path: '/some/file.txt',
        content: '\uFEFFHello',
        _meta: { bom: true },
      });

      expect(client.writeTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        content: '\uFEFFHello',
        _meta: { bom: true },
        sessionId: 'session-5',
      });
    });

    // 【補足】_meta.bom が true で内容に BOM が無い場合、先頭に BOM を付けて送ることを検証する
    // （元ファイルが BOM 付きだった場合に、書き戻しで BOM が消えないようにするため）。
    it('adds a UTF-8 BOM marker when requested and missing', async () => {
      const client = {
        writeTextFile: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-6',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await svc.writeTextFile({
        path: '/some/file.txt',
        content: 'Hello',
        _meta: { bom: true },
      });

      expect(client.writeTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        content: '\uFEFFHello',
        _meta: { bom: true },
        sessionId: 'session-6',
      });
    });

    // 【補足】書き込み能力が無効なら、パラメーターを一切加工せず（toolWriteOrigin も含めて）fallback に渡し、
    // その戻り値を返すことを検証する。
    it('uses fallback when writeTextFile capability is disabled', async () => {
      const client = {
        writeTextFile: vi.fn(),
      } as unknown as AgentSideConnection;
      const fallback = createFallback();
      (fallback.writeTextFile as ReturnType<typeof vi.fn>).mockResolvedValue({
        _meta: { bom: true },
      });

      const svc = new AcpFileSystemService(
        client,
        'session-7',
        { readTextFile: true, writeTextFile: false },
        fallback,
      );

      const result = await svc.writeTextFile({
        path: '/some/file.txt',
        content: '\uFEFFHello',
        toolWriteOrigin: 'edit',
        _meta: { bom: true },
      });

      expect(result).toEqual({ _meta: { bom: true } });
      expect(fallback.writeTextFile).toHaveBeenCalledWith({
        path: '/some/file.txt',
        content: '\uFEFFHello',
        toolWriteOrigin: 'edit',
        _meta: { bom: true },
      });
      expect(client.writeTextFile).not.toHaveBeenCalled();
    });

    // 【補足】書き込みでも、素のオブジェクトのエラーを Error に正規化し、数値コードを code にコピーしないことを検証する。
    it('normalizes plain object ACP write errors without exposing numeric codes as Node error codes', async () => {
      const writeError = {
        code: INTERNAL_ERROR_CODE,
        message: 'Write failed',
      };
      const client = {
        writeTextFile: vi.fn().mockRejectedValue(writeError),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-8',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      const err = await svc
        .writeTextFile({
          path: '/some/file.txt',
          content: 'hello',
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err).toMatchObject({
        cause: writeError,
        message: 'Write failed',
      });
      expect(Object.prototype.hasOwnProperty.call(err, 'code')).toBe(false);
      expect(String(err)).toContain('Write failed');
      expect(String(err)).not.toContain('[object Object]');
    });

    // 【補足】書き込みでも RESOURCE_NOT_FOUND を ENOENT に変換することを検証する。
    it('converts RESOURCE_NOT_FOUND write errors to ENOENT', async () => {
      const resourceNotFoundError = {
        code: RESOURCE_NOT_FOUND_CODE,
        message: 'File not found',
      };
      const client = {
        writeTextFile: vi.fn().mockRejectedValue(resourceNotFoundError),
      } as unknown as AgentSideConnection;

      const svc = new AcpFileSystemService(
        client,
        'session-9',
        { readTextFile: true, writeTextFile: true },
        createFallback(),
      );

      await expect(
        svc.writeTextFile({
          path: '/some/file.txt',
          content: 'hello',
        }),
      ).rejects.toMatchObject({
        code: 'ENOENT',
        errno: -2,
        path: '/some/file.txt',
      });
    });
  });
});
