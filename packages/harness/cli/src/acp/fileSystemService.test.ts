/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mocked,
} from 'vitest';
import { AcpFileSystemService } from './fileSystemService.js';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import {
  CONFIG_DIR,
  Storage,
  type FileSystemService,
} from '@qwen-code/core';
import os from 'node:os';

// 【補足】このファイルの役割: fileSystemService.ts の AcpFileSystemService のユニットテスト。
// このクラスはファイル読み書きを「IDE（ACP クライアント）経由」と「OS のファイルシステム直接（fallback）」の
// どちらで行うかを振り分ける。IDE 経由にすると未保存のエディタバッファを読めたり、書き込みが IDE の差分表示に
// 反映されたりする。振り分け規則（各テストで確認）:
//   1. クライアントがその操作の能力（capabilities.readTextFile / writeTextFile）を宣言していなければ fallback。
//   2. 対象パスが現在のプロジェクトルート（getRuntimeRoot()）の外なら fallback。
//   3. グローバル設定ディレクトリ（~/<CONFIG_DIR>、エージェント自身の一時ファイル等）配下は、ルートと重なっていても fallback。
//   4. それ以外は ACP 接続（connection.readTextFile / writeTextFile）経由。
// IDE が返す「Resource not found」エラーは、Node の ENOENT（ファイル無し）に正規化されることも確認する。

// 【補足】node:os を部分モックし、homedir() を固定値 '/home/user' にする（テスト環境のホームに依存しないため）。
// `import os from 'node:os'`（default import）と名前付き import の両方で同じモックが返るよう、default にも入れている。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = vi.fn(() => '/home/user');
  return {
    ...actual,
    homedir,
    default: {
      ...actual,
      homedir,
    },
  };
});

describe('AcpFileSystemService', () => {
  let mockConnection: Mocked<AgentSideConnection>;
  let mockFallback: Mocked<FileSystemService>;
  let service: AcpFileSystemService;

  // 【補足】各テストの前に、ACP 接続と fallback（ローカル FS）を vi.fn だけのモックで作り直し、
  // グローバル設定ディレクトリを '/home/user/<CONFIG_DIR>' に固定する。`Mocked<T>` は T の全メソッドを
  // モック関数型にした型で、mockResolvedValue などを型安全に呼べる。
  beforeEach(() => {
    mockConnection = {
      requestPermission: vi.fn(),
      sessionUpdate: vi.fn(),
      writeTextFile: vi.fn(),
      readTextFile: vi.fn(),
    } as unknown as Mocked<AgentSideConnection>;
    mockFallback = {
      readTextFile: vi.fn(),
      writeTextFile: vi.fn(),
    };
    vi.mocked(os.homedir).mockReturnValue('/home/user');
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(
      `/home/user/${CONFIG_DIR}`,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('readTextFile', () => {
    // 【補足】ルートは生成時の値ではなく、読み取り時点の getRuntimeRoot() で判定されること。
    // セッション途中で git worktree（別ディレクトリの作業ツリー）に移動した後も、その中のファイルが IDE 経由で読まれる。
    it('routes files in a worktree entered after construction through the ACP connection', async () => {
      let runtimeRoot = '/path/to';
      service = new AcpFileSystemService(
        mockConnection,
        'session-1',
        { readTextFile: true, writeTextFile: true },
        mockFallback,
        () => runtimeRoot,
      );
      runtimeRoot = '/external/worktree';
      mockConnection.readTextFile.mockResolvedValue({ content: 'content' });

      await expect(
        service.readTextFile('/external/worktree/src/file.ts'),
      ).resolves.toBe('content');

      expect(mockConnection.readTextFile).toHaveBeenCalledWith({
        path: '/external/worktree/src/file.ts',
        sessionId: 'session-1',
      });
      expect(mockFallback.readTextFile).not.toHaveBeenCalled();
    });

    // 【補足】同じ worktree 移動後でも、クライアントが fs 能力を持たなければローカル FS で読むこと。
    it('reads worktree files through the local fallback when the host lacks file capabilities', async () => {
      let runtimeRoot = '/path/to';
      mockFallback.readTextFile.mockResolvedValue('worktree content');
      service = new AcpFileSystemService(
        mockConnection,
        'session-1',
        { readTextFile: false, writeTextFile: false },
        mockFallback,
        () => runtimeRoot,
      );
      runtimeRoot = '/external/worktree';

      await expect(
        service.readTextFile('/external/worktree/src/file.ts'),
      ).resolves.toBe('worktree content');

      expect(mockFallback.readTextFile).toHaveBeenCalledWith(
        '/external/worktree/src/file.ts',
      );
      expect(mockConnection.readTextFile).not.toHaveBeenCalled();
    });

    // 【補足】振り分け規則 4 パターンを表形式（it.each にオブジェクト配列）で検証する。
    // 各ケース: capability=能力の有無、path=対象パス、root=プロジェクトルート（省略時 '/path/to'）、
    // setup=どちらのモックに戻り値を設定するか、verify=どちらが呼ばれどちらが呼ばれないか。
    // テスト名の $desc は各ケースの desc プロパティに置き換わる。
    // 4 つ目の「global gemini dir」はグローバル設定ディレクトリ（旧名の名残）のことで、ホーム全体がルートでも fallback になる。
    it.each([
      {
        capability: true,
        path: '/path/to/file',
        desc: 'connection if capability exists and file is inside root',
        setup: () => {
          mockConnection.readTextFile.mockResolvedValue({ content: 'content' });
        },
        verify: () => {
          expect(mockConnection.readTextFile).toHaveBeenCalledWith({
            path: '/path/to/file',
            sessionId: 'session-1',
          });
          expect(mockFallback.readTextFile).not.toHaveBeenCalled();
        },
      },
      {
        capability: false,
        path: '/path/to/file',
        desc: 'fallback if capability missing',
        setup: () => {
          mockFallback.readTextFile.mockResolvedValue('content');
        },
        verify: () => {
          expect(mockFallback.readTextFile).toHaveBeenCalledWith(
            '/path/to/file',
          );
          expect(mockConnection.readTextFile).not.toHaveBeenCalled();
        },
      },
      {
        capability: true,
        path: '/outside/file',
        desc: 'fallback if capability exists but file is outside root',
        setup: () => {
          mockFallback.readTextFile.mockResolvedValue('content');
        },
        verify: () => {
          expect(mockFallback.readTextFile).toHaveBeenCalledWith(
            '/outside/file',
          );
          expect(mockConnection.readTextFile).not.toHaveBeenCalled();
        },
      },
      {
        capability: true,
        path: `/home/user/${CONFIG_DIR}/tmp/file.md`,
        root: '/home/user',
        desc: 'fallback if file is inside global gemini dir, even if root overlaps',
        setup: () => {
          mockFallback.readTextFile.mockResolvedValue('content');
        },
        verify: () => {
          expect(mockFallback.readTextFile).toHaveBeenCalledWith(
            `/home/user/${CONFIG_DIR}/tmp/file.md`,
          );
          expect(mockConnection.readTextFile).not.toHaveBeenCalled();
        },
      },
    ])(
      'should use $desc',
      async ({ capability, path, root, setup, verify }) => {
        service = new AcpFileSystemService(
          mockConnection,
          'session-1',
          { readTextFile: capability, writeTextFile: true },
          mockFallback,
          () => root || '/path/to',
        );
        setup();

        const result = await service.readTextFile(path);

        expect(result).toBe('content');
        verify();
      },
    );

    // 【補足】IDE が「Resource not found ...」で失敗した場合、code: 'ENOENT' 付きのエラーに正規化して投げること。
    // Core のツールは ENOENT を見て「ファイルが存在しない」と判断するため、ローカル FS と同じ形にそろえる必要がある。
    it('should throw normalized ENOENT error when readTextFile encounters "Resource not found"', async () => {
      service = new AcpFileSystemService(
        mockConnection,
        'session-1',
        { readTextFile: true, writeTextFile: true },
        mockFallback,
        () => '/path/to',
      );
      mockConnection.readTextFile.mockRejectedValue(
        new Error('Resource not found for document'),
      );

      await expect(
        service.readTextFile('/path/to/missing'),
      ).rejects.toMatchObject({
        code: 'ENOENT',
        message: 'Resource not found for document',
      });
    });
  });

  // 【補足】書き込み側も読み取りと同じ振り分け規則・エラー正規化になることを確認する。
  describe('writeTextFile', () => {
    it.each([
      {
        capability: true,
        path: '/path/to/file',
        desc: 'connection if capability exists and file is inside root',
        verify: () => {
          expect(mockConnection.writeTextFile).toHaveBeenCalledWith({
            path: '/path/to/file',
            content: 'content',
            sessionId: 'session-1',
          });
          expect(mockFallback.writeTextFile).not.toHaveBeenCalled();
        },
      },
      {
        capability: false,
        path: '/path/to/file',
        desc: 'fallback if capability missing',
        verify: () => {
          expect(mockFallback.writeTextFile).toHaveBeenCalledWith(
            '/path/to/file',
            'content',
          );
          expect(mockConnection.writeTextFile).not.toHaveBeenCalled();
        },
      },
      {
        capability: true,
        path: '/outside/file',
        desc: 'fallback if capability exists but file is outside root',
        verify: () => {
          expect(mockFallback.writeTextFile).toHaveBeenCalledWith(
            '/outside/file',
            'content',
          );
          expect(mockConnection.writeTextFile).not.toHaveBeenCalled();
        },
      },
      {
        capability: true,
        path: `/home/user/${CONFIG_DIR}/tmp/file.md`,
        root: '/home/user',
        desc: 'fallback if file is inside global gemini dir, even if root overlaps',
        verify: () => {
          expect(mockFallback.writeTextFile).toHaveBeenCalledWith(
            `/home/user/${CONFIG_DIR}/tmp/file.md`,
            'content',
          );
          expect(mockConnection.writeTextFile).not.toHaveBeenCalled();
        },
      },
    ])('should use $desc', async ({ capability, path, root, verify }) => {
      service = new AcpFileSystemService(
        mockConnection,
        'session-1',
        { writeTextFile: capability, readTextFile: true },
        mockFallback,
        () => root || '/path/to',
      );

      await service.writeTextFile(path, 'content');

      verify();
    });

    it('should throw normalized ENOENT error when writeTextFile encounters "Resource not found"', async () => {
      service = new AcpFileSystemService(
        mockConnection,
        'session-1',
        { readTextFile: true, writeTextFile: true },
        mockFallback,
        () => '/path/to',
      );
      mockConnection.writeTextFile.mockRejectedValue(
        new Error('Resource not found for directory'),
      );

      await expect(
        service.writeTextFile('/path/to/missing', 'content'),
      ).rejects.toMatchObject({
        code: 'ENOENT',
        message: 'Resource not found for directory',
      });
    });
  });
});
