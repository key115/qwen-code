/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { exportCommand } from './exportCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import type { Part, Content } from '@google/genai';
import {
  collectSessionData,
  normalizeSessionData,
  toMarkdown,
  toHtml,
  toJson,
  toJsonl,
} from '../utils/export/index.js';
import { generateExportFilename } from '../utils/export/utils.js';

// 【補足】このファイルの役割: スラッシュコマンド `/export`（exportCommand.ts）の単体テスト。
// `/export <html|md|json|jsonl> [出力ディレクトリ]` は現在のセッションの会話履歴をファイルに書き出す。処理の流れ:
// 1. 出力先ディレクトリを検証（作業ディレクトリ cwd の外、シンボリックリンク経由で外に出る場所は拒否）。
// 2. SessionService.loadSession() でセッションを読み込み、collectSessionData() → normalizeSessionData() で整形用データに変換。
// 3. toMarkdown / toHtml / toJson / toJsonl で文字列を生成し、書き込み直前に出力先を再検証してから
//    fs.writeFile（権限 0o600 = 所有者のみ読み書き）で保存する。
// 4. ACP モードでは書き出したファイルを「成果物（artifacts）」としてクライアントに通知する。
// モック方針: コア（SessionService など）・エクスポート整形関数・ファイル名生成・node:fs/promises をすべて差し替え、
// 実ファイルを書かずに「どの関数がどの引数で呼ばれたか」と返すメッセージを検証する。
// 特に fs.realpath のモックで「シンボリックリンクが外を指す」状況を作り、パストラバーサル対策を検証している。
const mockSessionServiceMocks = vi.hoisted(() => ({
  loadSession: vi.fn(),
}));

// 【補足】コアパッケージ全体をこのファクトリーの戻り値で置き換える（importOriginal を使わない完全モック）。
// SessionService は loadSession だけを持つ偽クラス、isSubpath（child が parent 配下かの判定）は本物と同等の実装を用意している。
vi.mock('@qwen-code/qwen-code-core', () => {
  class SessionService {
    constructor(_cwd: string) {}
    async loadSession(_sessionId: string) {
      return mockSessionServiceMocks.loadSession();
    }
  }

  return {
    createDebugLogger: () => ({
      debug: () => {},
      error: () => {},
      info: () => {},
      warn: () => {},
    }),
    isSubpath: (parentPath: string, childPath: string) => {
      const relativePath = path.relative(parentPath, childPath);
      return (
        relativePath === '' ||
        (relativePath !== '..' &&
          !relativePath.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativePath))
      );
    },
    SessionService,
  };
});

vi.mock('../utils/export/index.js', () => ({
  collectSessionData: vi.fn(),
  normalizeSessionData: vi.fn(),
  toMarkdown: vi.fn(),
  toHtml: vi.fn(),
  toJson: vi.fn(),
  toJsonl: vi.fn(),
}));

vi.mock('../utils/export/utils.js', () => ({
  generateExportFilename: vi.fn(),
}));

// 【補足】ファイルシステム操作（node:fs/promises）をモック化し、実際のディスクに書き込まないようにする。
vi.mock('node:fs/promises', () => ({
  chmod: vi.fn(),
  mkdir: vi.fn(),
  realpath: vi.fn(),
  writeFile: vi.fn(),
}));

describe('exportCommand', () => {
  // 【補足】loadSession() が返すセッションデータのサンプル（ユーザーの発言 1 件）。
  const mockSessionData = {
    conversation: {
      sessionId: 'test-session-id',
      startTime: '2025-01-01T00:00:00Z',
      messages: [
        {
          type: 'user',
          message: {
            parts: [{ text: 'Hello' }] as Part[],
          } as Content,
        },
      ] as ChatRecord[],
    },
  };

  // 【補足】path.resolve で OS に応じた絶対パスにする（Windows ではドライブレター付きになる）。
  const mockWorkingDir = path.resolve('/test/dir');
  const mockProjectRoot = path.resolve('/test/project');

  let mockContext: ReturnType<typeof createMockCommandContext>;

  beforeEach(() => {
    // 【補足】各テスト共通の既定値: セッション読み込み成功、各整形関数は固定文字列を返す、
    // ファイル名は固定のタイムスタンプ形式、fs.realpath はパスをそのまま返す（＝シンボリックリンクなし）。
    vi.clearAllMocks();

    mockSessionServiceMocks.loadSession.mockResolvedValue(mockSessionData);

    mockContext = createMockCommandContext({
      services: {
        config: {
          getWorkingDir: vi.fn().mockReturnValue(mockWorkingDir),
          getTargetDir: vi.fn().mockReturnValue(mockWorkingDir),
          getProjectRoot: vi.fn().mockReturnValue(mockProjectRoot),
          getSessionId: vi.fn().mockReturnValue('test-session-id'),
        },
      },
    });

    vi.mocked(collectSessionData).mockResolvedValue({
      sessionId: 'test-session-id',
      startTime: '2025-01-01T00:00:00Z',
      messages: [],
    });
    vi.mocked(normalizeSessionData).mockImplementation((data) => data);
    vi.mocked(toMarkdown).mockReturnValue('# Test Markdown');
    vi.mocked(toHtml).mockReturnValue(
      '<html><script id="chat-data" type="application/json">{"data": "test"}</script></html>',
    );
    vi.mocked(toJson).mockReturnValue('{"messages":[]}');
    vi.mocked(toJsonl).mockReturnValue('{"type":"session_metadata"}');
    vi.mocked(generateExportFilename).mockImplementation(
      (ext: string) => `export-2025-01-01T00-00-00-000Z.${ext}`,
    );
    vi.mocked(fs.chmod).mockResolvedValue(undefined);
    vi.mocked(fs.realpath).mockImplementation(async (p) => p.toString());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】ACP（エディター等の外部クライアント連携）モードで、書き出したファイルを成果物（artifacts）として返すことのテスト群。
  // 成果物にはワークスペース相対パス・種別（html は 'html'、それ以外は 'file'）・MIME タイプ・バイト数が入る。
  describe('ACP artifacts', () => {
    it.each([
      ['md', 'text/markdown; charset=utf-8', 'file'],
      ['html', 'text/html; charset=utf-8', 'html'],
      ['json', 'application/json; charset=utf-8', 'file'],
      ['jsonl', 'application/jsonl; charset=utf-8', 'file'],
    ])(
      'reports the written %s file in the workspace namespace',
      async (format, mimeType, kind) => {
        // 【補足】.mock.calls[0] は「1 回目の呼び出しの引数配列」。分割代入でパス・内容・オプションを取り出している。
        mockContext.executionMode = 'acp';
        const filename = `export-2025-01-01T00-00-00-000Z.${format}`;
        const result = await exportCommand.subCommands!.find(
          (command) => command.name === format,
        )!.action!(mockContext, './logs');
        const [writtenPath, content, options] = vi.mocked(fs.writeFile).mock
          .calls[0];
        expect(writtenPath).toBe(path.join(mockWorkingDir, 'logs', filename));
        expect(options).toEqual({ encoding: 'utf-8', mode: 0o600 });
        expect(result).toMatchObject({
          type: 'message',
          messageType: 'info',
          artifacts: [
            {
              title: filename,
              workspacePath: `logs/${filename}`,
              kind,
              storage: 'workspace',
              mimeType,
              sizeBytes: Buffer.byteLength(String(content), 'utf-8'),
            },
          ],
        });
      },
    );

    // 【補足】対話・非対話モードでは従来どおりの結果（artifacts なしのメッセージ）を返し、
    // ACP 専用のワークスペース判定（getTargetDir）も呼ばないことを確認する。
    it.each(['interactive', 'non_interactive'] as const)(
      'keeps %s CLI results unchanged',
      async (executionMode) => {
        mockContext.executionMode = executionMode;
        const result = await exportCommand.subCommands!.find(
          (command) => command.name === 'md',
        )!.action!(mockContext, '');
        expect(result).toEqual({
          type: 'message',
          messageType: 'info',
          content:
            'Session exported to markdown: export-2025-01-01T00-00-00-000Z.md',
        });
        expect(
          mockContext.services.config!.getTargetDir,
        ).not.toHaveBeenCalled();
      },
    );

    // 【補足】作業ディレクトリが git worktree（.qwen/worktrees/ 配下）の場合でも、成果物のパスは
    // クライアントが紐づけているワークスペースのルート（プロジェクトルート）からの相対パスで表すことを確認する。
    it('maps worktree files to the bound workspace root', async () => {
      mockContext.executionMode = 'acp';
      const worktree = path.join(
        mockProjectRoot,
        '.qwen/worktrees/export-check',
      );
      vi.mocked(mockContext.services.config!.getWorkingDir).mockReturnValue(
        worktree,
      );
      vi.mocked(mockContext.services.config!.getTargetDir).mockReturnValue(
        worktree,
      );
      const result = await exportCommand.subCommands!.find(
        (command) => command.name === 'md',
      )!.action!(mockContext, '');
      expect(result).toMatchObject({
        artifacts: [
          expect.objectContaining({
            workspacePath:
              '.qwen/worktrees/export-check/export-2025-01-01T00-00-00-000Z.md',
          }),
        ],
      });
    });

    // 【補足】書き出し先がクライアントの紐づけたワークスペース（getTargetDir）の外なら、ファイルは書くが
    // 成果物としては通知しない（クライアントがアクセスできないパスを知らせない）ことを確認する。
    it('does not advertise files outside the bound workspace', async () => {
      mockContext.executionMode = 'acp';
      vi.mocked(mockContext.services.config!.getTargetDir).mockReturnValue(
        mockProjectRoot,
      );
      const result = await exportCommand.subCommands!.find(
        (command) => command.name === 'md',
      )!.action!(mockContext, '');
      expect(result).toMatchObject({ type: 'message', messageType: 'info' });
      expect(result).not.toHaveProperty('artifacts');
      expect(fs.writeFile).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】コマンドの構造（名前・説明・4 つのサブコマンド）を確認するテスト群。
  describe('command structure', () => {
    it('should have correct name and description', () => {
      expect(exportCommand.name).toBe('export');
      expect(exportCommand.description).toBe(
        'Export current session message history to a file',
      );
    });

    it('should have html, md, json, and jsonl subcommands', () => {
      expect(exportCommand.subCommands).toHaveLength(4);
      expect(exportCommand.subCommands?.map((c) => c.name)).toEqual([
        'html',
        'md',
        'json',
        'jsonl',
      ]);
    });
  });

  // 【補足】Markdown 形式でのエクスポート（`/export md`）を中心に、共通の検証・エラー処理を確かめるテスト群。
  describe('exportMarkdownAction', () => {
    // 【補足】正常系: 読み込み → 収集 → 正規化 → Markdown 生成 → 書き込みの順に呼ばれ、
    // ディレクトリ未指定なら mkdir せずに cwd へ権限 0o600 で書き込むことを確認する。
    it('should export session to markdown file', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const result = await mdCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('export-2025-01-01T00-00-00-000Z.md'),
      });

      expect(mockSessionServiceMocks.loadSession).toHaveBeenCalled();
      expect(collectSessionData).toHaveBeenCalledWith(
        mockSessionData.conversation,
        expect.anything(),
      );
      expect(normalizeSessionData).toHaveBeenCalled();
      expect(toMarkdown).toHaveBeenCalled();
      expect(generateExportFilename).toHaveBeenCalledWith('md');
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('export-2025-01-01T00-00-00-000Z.md'),
        '# Test Markdown',
        { encoding: 'utf-8', mode: 0o600 },
      );
    });

    // 【補足】相対パスの出力ディレクトリを指定すると、cwd 基準で解決し、0o700（所有者のみ）で mkdir してから書き込むことを確認する。
    it('should export markdown to a relative custom directory', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const result = await mdCommand.action(mockContext, './logs');
      const outputDir = path.resolve(mockWorkingDir, './logs');
      const filepath = path.join(
        outputDir,
        'export-2025-01-01T00-00-00-000Z.md',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          path.join('./logs', 'export-2025-01-01T00-00-00-000Z.md'),
        ),
      });
      expect(fs.mkdir).toHaveBeenCalledWith(outputDir, {
        recursive: true,
        mode: 0o700,
      });
      expect(fs.writeFile).toHaveBeenCalledWith(filepath, '# Test Markdown', {
        encoding: 'utf-8',
        mode: 0o600,
      });
    });

    // 【補足】'.'（cwd と同じ）を指定した場合は、メッセージにディレクトリを付けず簡潔にし、mkdir もしないことを確認する。
    it('should keep cwd-equivalent directory output concise', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const result = await mdCommand.action(mockContext, '.');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Session exported to markdown: export-2025-01-01T00-00-00-000Z.md',
      });
      expect(fs.mkdir).not.toHaveBeenCalled();
    });

    // 【補足】Config が無ければエラーを返すことを確認する。
    it('should return error when config is not available', async () => {
      const contextWithoutConfig = createMockCommandContext({
        services: {
          config: null,
        },
      });

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(contextWithoutConfig, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Configuration not available.',
      });
    });

    // 【補足】作業ディレクトリもプロジェクトルートも取得できなければエラーを返すことを確認する。
    it('should return error when working directory cannot be determined', async () => {
      const contextWithoutCwd = createMockCommandContext({
        services: {
          config: {
            getWorkingDir: vi.fn().mockReturnValue(null),
            getProjectRoot: vi.fn().mockReturnValue(null),
          },
        },
      });

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand || !mdCommand.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(contextWithoutCwd, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Could not determine current working directory.',
      });
    });

    // 【補足】セッションが見つからなければエラーを返すことを確認する。
    it('should return error when no session is found', async () => {
      mockSessionServiceMocks.loadSession.mockResolvedValue(undefined);

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'No active session found to export.',
      });
    });

    // 【補足】書き込みに失敗した場合、原因と「どの markdown ファイルに書こうとしたか（target）」を含むエラーを返すことを確認する。
    it('should handle errors during export', async () => {
      const error = new Error('File write failed');
      vi.mocked(fs.writeFile).mockRejectedValue(error);

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Failed to export session:'),
      });
      if (!result || result.type !== 'message') {
        throw new Error('expected message result');
      }
      expect(result.content).toContain('File write failed');
      expect(result.content).toContain('markdown target:');
    });

    // 【補足】Markdown 生成で失敗した場合は、まだ書き込み先は関係ないので target 情報を付けず、書き込みもしないことを確認する。
    it('should handle errors during markdown generation', async () => {
      const error = new Error('Failed to generate markdown');
      vi.mocked(toMarkdown).mockImplementation(() => {
        throw error;
      });

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Failed to export session:'),
      });
      if (!result || result.type !== 'message') {
        throw new Error('expected message result');
      }
      expect(result.content).toContain('Failed to generate markdown');
      expect(result.content).not.toContain('markdown target:');
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】セッション読み込みの失敗: 原因と形式名（markdown）を含むエラーを返し、後続処理を行わないことを確認する。
    it('should handle session load errors', async () => {
      mockSessionServiceMocks.loadSession.mockRejectedValue(
        new Error('EIO: failed to read session'),
      );

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          'Failed to export session: EIO: failed to read session (markdown)',
      });
      expect(collectSessionData).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】セッションデータの収集に失敗した場合も、変換・書き込みに進まないことを確認する。
    it('should handle session collection errors', async () => {
      vi.mocked(collectSessionData).mockRejectedValue(
        new Error('Failed to collect session data'),
      );

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          'Failed to export session: Failed to collect session data (markdown)',
      });
      expect(toMarkdown).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】正規化に失敗した場合も、変換・書き込みに進まないことを確認する。
    it('should handle session normalization errors', async () => {
      vi.mocked(normalizeSessionData).mockImplementation(() => {
        throw new Error('Failed to normalize session data');
      });

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          'Failed to export session: Failed to normalize session data (markdown)',
      });
      expect(toMarkdown).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】作業ディレクトリが取れないときはプロジェクトルートを出力先の基準にすることを確認する。
    it('should use project root when working dir is not available', async () => {
      const contextWithProjectRoot = createMockCommandContext({
        services: {
          config: {
            getWorkingDir: vi.fn().mockReturnValue(null),
            getProjectRoot: vi.fn().mockReturnValue(mockProjectRoot),
            getSessionId: vi.fn().mockReturnValue('test-session-id'),
          },
        },
      });

      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }
      const result = await mdCommand.action(contextWithProjectRoot, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('export-2025-01-01T00-00-00-000Z.md'),
      });
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining(`${path.sep}test${path.sep}project`),
        '# Test Markdown',
        { encoding: 'utf-8', mode: 0o600 },
      );
    });

    // 【補足】セキュリティ: `../outside` のように cwd の外へ出るディレクトリは拒否し、セッション読み込みも
    // ディレクトリ作成も書き込みも行わないことを確認する（パストラバーサル対策）。
    it('should reject output directories outside the working directory', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const result = await mdCommand.action(mockContext, '../outside');
      const outputDir = path.resolve(mockWorkingDir, '../outside');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          `Export directory must be within the project working directory. ` +
          `(target path is outside cwd; target: "${outputDir}", cwd: "${mockWorkingDir}")`,
      });
      expect(mockSessionServiceMocks.loadSession).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】cwd の外を指す絶対パス（/tmp/exports）も同様に拒否することを確認する。
    it('should reject absolute output directories outside the working directory', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const result = await mdCommand.action(mockContext, '/tmp/exports');
      const outputDir = path.resolve(mockWorkingDir, '/tmp/exports');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          `Export directory must be within the project working directory. ` +
          `(target path is outside cwd; target: "${outputDir}", cwd: "${mockWorkingDir}")`,
      });
      expect(mockSessionServiceMocks.loadSession).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】既定の出力先（cwd）の実パス（realpath）が取得できない（存在しない）場合、アクセス不可のエラーを返すことを確認する。
    // NodeJS.ErrnoException は code プロパティ（'ENOENT' など）を持つ Node.js のエラー型。
    it('should report default directory realpath validation failures', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      vi.mocked(fs.realpath).mockImplementation(async (p) => {
        if (p.toString() === mockWorkingDir) {
          const err = new Error('ENOENT: no such file or directory');
          (err as NodeJS.ErrnoException).code = 'ENOENT';
          throw err;
        }
        return p.toString();
      });

      const result = await mdCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          `Export target directory is not accessible (path does not exist; ` +
          `target: "${mockWorkingDir}", cwd: "${mockWorkingDir}").`,
      });
      expect(mockSessionServiceMocks.loadSession).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】`./logs` 自体は cwd 内に見えるが、実体がシンボリックリンクで cwd の外（/outside/logs）を指している場合は拒否する。
    it('should reject symlinked output directories outside the working directory', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const outputDir = path.resolve(mockWorkingDir, './logs');
      vi.mocked(fs.realpath).mockImplementation(async (p) =>
        p.toString() === outputDir
          ? path.resolve('/outside/logs')
          : p.toString(),
      );

      const result = await mdCommand.action(mockContext, './logs');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          `Export directory must be within the project working directory. ` +
          `(parent path resolves outside cwd via symlink; target: "${outputDir}", cwd: "${mockWorkingDir}")`,
      });
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】まだ存在しないディレクトリ（logs/nested）の場合は、存在する最も近い親（logs）の実パスで判定する。
    // その親が外を指していれば、mkdir で外側にディレクトリを作ってしまう前に拒否することを確認する。
    it('should not create directories when the nearest existing parent resolves outside cwd', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const missingOutputDir = path.resolve(mockWorkingDir, './logs/nested');
      const symlinkParent = path.resolve(mockWorkingDir, './logs');
      vi.mocked(fs.realpath).mockImplementation(async (p) => {
        const pathStr = p.toString();
        if (pathStr === missingOutputDir) {
          const err = new Error('ENOENT: no such file or directory');
          (err as NodeJS.ErrnoException).code = 'ENOENT';
          throw err;
        }
        if (pathStr === symlinkParent) {
          return path.resolve('/outside/logs');
        }
        return pathStr;
      });

      const result = await mdCommand.action(mockContext, './logs/nested');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          `Export directory must be within the project working directory. ` +
          `(parent path resolves outside cwd via symlink; target: "${missingOutputDir}", cwd: "${mockWorkingDir}")`,
      });
      expect(mockSessionServiceMocks.loadSession).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】どの祖先ディレクトリも実パスを解決できない（cwd 自体が削除された・アンマウントされた等）場合に、
    // 原因の推測を含む分かりやすいエラーを返すことを確認する。
    it('should explain when no existing export ancestor can be resolved', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      vi.mocked(fs.realpath).mockImplementation(async () => {
        const err = new Error('ENOENT: no such file or directory');
        (err as NodeJS.ErrnoException).code = 'ENOENT';
        throw err;
      });

      const result = await mdCommand.action(mockContext, './missing/nested');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          `Failed to export session: Cannot resolve any existing ancestor ` +
          `within cwd: ${mockWorkingDir}. This usually means the project ` +
          `working directory has been deleted or is on an unmounted filesystem. (markdown)`,
      });
      expect(mockSessionServiceMocks.loadSession).not.toHaveBeenCalled();
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】TOCTOU（検査と使用の間の競合）対策: 最初の検証後、内容の生成中に出力ディレクトリがシンボリックリンクに
    // 差し替えられるケースを再現する。contentFormatted フラグで「生成後だけ realpath が外を返す」ようにし、
    // 書き込み直前の再検証で拒否され、writeFile が呼ばれないことを確認する。
    it('should revalidate the output directory before writing', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const outputDir = path.resolve(mockWorkingDir, './logs');
      let contentFormatted = false;
      vi.mocked(toMarkdown).mockImplementation(() => {
        contentFormatted = true;
        return '# Test Markdown';
      });
      vi.mocked(fs.realpath).mockImplementation(async (p) => {
        const pathStr = p.toString();
        if (pathStr === outputDir && contentFormatted) {
          return path.resolve('/outside/logs');
        }
        return pathStr;
      });

      const result = await mdCommand.action(mockContext, './logs');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          `Export directory must be within the project working directory. ` +
          `(target path resolves outside cwd via symlink; target: "${outputDir}", cwd: "${mockWorkingDir}")`,
      });
      expect(fs.mkdir).toHaveBeenCalledWith(outputDir, {
        recursive: true,
        mode: 0o700,
      });
      expect(toMarkdown).toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】書き込み直前の再検証でディレクトリが消えていた（ENOENT）場合、アクセス不可のエラーを返すことを確認する。
    it('should report inaccessible target directories during write revalidation', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const outputDir = path.resolve(mockWorkingDir, './logs');
      let contentFormatted = false;
      vi.mocked(toMarkdown).mockImplementation(() => {
        contentFormatted = true;
        return '# Test Markdown';
      });
      vi.mocked(fs.realpath).mockImplementation(async (p) => {
        const pathStr = p.toString();
        if (pathStr === outputDir && contentFormatted) {
          const err = new Error('ENOENT: no such file or directory');
          (err as NodeJS.ErrnoException).code = 'ENOENT';
          throw err;
        }
        return pathStr;
      });

      const result = await mdCommand.action(mockContext, './logs');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          `Export target directory is not accessible (path does not exist; ` +
          `target: "${outputDir}", cwd: "${mockWorkingDir}").`,
      });
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】再検証中に想定外の例外（ESTALE など）が出た場合、「パス検証に失敗」と原因・書き込み先を含めて返すことを確認する。
    it('should include target context when write revalidation throws', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const outputDir = path.resolve(mockWorkingDir, './logs');
      let contentFormatted = false;
      vi.mocked(toMarkdown).mockImplementation(() => {
        contentFormatted = true;
        return '# Test Markdown';
      });
      vi.mocked(fs.realpath).mockImplementation(async (p) => {
        const pathStr = p.toString();
        if (pathStr === outputDir && contentFormatted) {
          throw new Error('ESTALE: stale file handle');
        }
        return pathStr;
      });

      const result = await mdCommand.action(mockContext, './logs');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Export path validation failed:'),
      });
      if (!result || result.type !== 'message') {
        throw new Error('expected message result');
      }
      expect(result.content).toContain('ESTALE: stale file handle');
      expect(result.content).toContain('markdown target:');
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】`..backup` のように「..」で始まる普通のディレクトリ名を、親ディレクトリへの移動（..）と誤判定しないことを確認する。
    it('should allow output directories with names beginning with two dots', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const result = await mdCommand.action(mockContext, './..backup');
      const outputDir = path.resolve(mockWorkingDir, './..backup');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          path.join('./..backup', 'export-2025-01-01T00-00-00-000Z.md'),
        ),
      });
      expect(fs.mkdir).toHaveBeenCalledWith(outputDir, {
        recursive: true,
        mode: 0o700,
      });
      expect(fs.writeFile).toHaveBeenCalled();
    });

    // 【補足】まだ存在しない入れ子のディレクトリ（nonexistent/logs）でも、存在する最も近い親（cwd）で検証して許可し、
    // mkdir 後に書き込めることを確認する。outputDirCreated フラグで「mkdir 前は存在しない、後は存在する」状態を再現している。
    it('should validate the nearest existing parent for fresh nested directories', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      let outputDirCreated = false;
      vi.mocked(fs.mkdir).mockImplementation(async () => {
        outputDirCreated = true;
        return undefined;
      });
      vi.mocked(fs.realpath).mockImplementation(async (p) => {
        const pathStr = p.toString();
        if (pathStr.includes(`${path.sep}nonexistent`) && !outputDirCreated) {
          const err = new Error('ENOENT: no such file or directory');
          (err as NodeJS.ErrnoException).code = 'ENOENT';
          throw err;
        }
        return pathStr;
      });

      const result = await mdCommand.action(mockContext, './nonexistent/logs');
      const outputDir = path.resolve(mockWorkingDir, './nonexistent/logs');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          path.join('./nonexistent/logs', 'export-2025-01-01T00-00-00-000Z.md'),
        ),
      });
      expect(fs.mkdir).toHaveBeenCalledWith(outputDir, {
        recursive: true,
        mode: 0o700,
      });
      expect(fs.writeFile).toHaveBeenCalled();
    });

    // 【補足】親をたどる際、「存在しない（ENOENT）」以外のエラー（権限なし EACCES）は無視せずエラーとして返し、
    // ディレクトリ作成も書き込みもしないことを確認する（検証できない場所に書き込まないため）。
    it('should not ignore non-missing realpath errors while checking parents', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const missingOutputDir = path.resolve(mockWorkingDir, './blocked/logs');
      const blockedParent = path.resolve(mockWorkingDir, './blocked');
      vi.mocked(fs.realpath).mockImplementation(async (p) => {
        const pathStr = p.toString();
        if (pathStr === missingOutputDir) {
          const err = new Error('ENOENT: no such file or directory');
          (err as NodeJS.ErrnoException).code = 'ENOENT';
          throw err;
        }
        if (pathStr === blockedParent) {
          const err = new Error('EACCES: permission denied');
          (err as NodeJS.ErrnoException).code = 'EACCES';
          throw err;
        }
        return pathStr;
      });

      const result = await mdCommand.action(mockContext, './blocked/logs');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          'Failed to export session: EACCES: permission denied (markdown)',
      });
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】出力ディレクトリの作成（mkdir）に失敗した場合、どのパスで失敗したかを含むエラーを返すことを確認する。
    // ディレクトリ作成は内容生成の後に行われるため、collectSessionData と toMarkdown は呼ばれている。
    it('should report custom directory creation failures with path context', async () => {
      const mdCommand = exportCommand.subCommands?.find((c) => c.name === 'md');
      if (!mdCommand?.action) {
        throw new Error('md command not found');
      }

      const error = new Error('EACCES: permission denied, mkdir');
      vi.mocked(fs.mkdir).mockRejectedValue(error);

      const result = await mdCommand.action(mockContext, './logs');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: `Failed to create export directory "${path.resolve(
          mockWorkingDir,
          './logs',
        )}": EACCES: permission denied, mkdir`,
      });
      expect(collectSessionData).toHaveBeenCalled();
      expect(toMarkdown).toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });
  });

  // 【補足】HTML 形式（`/export html`）のテスト群。HTML は会話データを埋め込んだ単体で閲覧できるページを生成する。
  describe('exportHtmlAction', () => {
    // 【補足】正常系: toHtml() に正規化済みセッションデータとメッセージ配列が渡され、生成された HTML が書き込まれることを確認する。
    it('should export session to HTML file', async () => {
      const htmlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'html',
      );
      if (!htmlCommand?.action) {
        throw new Error('html command not found');
      }

      const result = await htmlCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          'export-2025-01-01T00-00-00-000Z.html',
        ),
      });

      expect(mockSessionServiceMocks.loadSession).toHaveBeenCalled();
      expect(collectSessionData).toHaveBeenCalledWith(
        mockSessionData.conversation,
        expect.anything(),
      );
      expect(normalizeSessionData).toHaveBeenCalled();
      expect(toHtml).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'test-session-id' }),
        mockSessionData.conversation.messages,
      );
      expect(generateExportFilename).toHaveBeenCalledWith('html');
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('export-2025-01-01T00-00-00-000Z.html'),
        expect.stringContaining('{"data": "test"}'),
        { encoding: 'utf-8', mode: 0o600 },
      );
    });

    // 【補足】サブコマンドなしの `/export <dir>` は既定で HTML 形式として書き出すことを確認する。
    it('should export default HTML to a relative custom directory', async () => {
      if (!exportCommand.action) {
        throw new Error('export command action not found');
      }

      const result = await exportCommand.action(mockContext, './logs');
      const outputDir = path.resolve(mockWorkingDir, './logs');
      const filepath = path.join(
        outputDir,
        'export-2025-01-01T00-00-00-000Z.html',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          path.join('./logs', 'export-2025-01-01T00-00-00-000Z.html'),
        ),
      });
      expect(fs.mkdir).toHaveBeenCalledWith(outputDir, {
        recursive: true,
        mode: 0o700,
      });
      expect(fs.writeFile).toHaveBeenCalledWith(
        filepath,
        expect.stringContaining('{"data": "test"}'),
        { encoding: 'utf-8', mode: 0o600 },
      );
    });

    // 【補足】Config が無ければエラーを返すことを確認する。
    it('should return error when config is not available', async () => {
      const contextWithoutConfig = createMockCommandContext({
        services: {
          config: null,
        },
      });

      const htmlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'html',
      );
      if (!htmlCommand?.action) {
        throw new Error('html command not found');
      }
      const result = await htmlCommand.action(contextWithoutConfig, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Configuration not available.',
      });
    });

    // 【補足】作業ディレクトリが分からなければエラーを返すことを確認する。
    it('should return error when working directory cannot be determined', async () => {
      const contextWithoutCwd = createMockCommandContext({
        services: {
          config: {
            getWorkingDir: vi.fn().mockReturnValue(null),
            getProjectRoot: vi.fn().mockReturnValue(null),
          },
        },
      });

      const htmlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'html',
      );
      if (!htmlCommand || !htmlCommand.action) {
        throw new Error('html command not found');
      }
      const result = await htmlCommand.action(contextWithoutCwd, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Could not determine current working directory.',
      });
    });

    // 【補足】セッションが見つからなければエラーを返すことを確認する。
    it('should return error when no session is found', async () => {
      mockSessionServiceMocks.loadSession.mockResolvedValue(undefined);

      const htmlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'html',
      );
      if (!htmlCommand?.action) {
        throw new Error('html command not found');
      }
      const result = await htmlCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'No active session found to export.',
      });
    });

    // 【補足】HTML 生成で失敗した場合は、書き込み先（target）情報を付けずに原因を返すことを確認する。
    it('should handle errors during HTML generation', async () => {
      const error = new Error('Failed to generate HTML');
      vi.mocked(toHtml).mockImplementation(() => {
        throw error;
      });

      const htmlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'html',
      );
      if (!htmlCommand?.action) {
        throw new Error('html command not found');
      }
      const result = await htmlCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Failed to export session:'),
      });
      if (!result || result.type !== 'message') {
        throw new Error('expected message result');
      }
      expect(result.content).toContain('Failed to generate HTML');
      expect(result.content).not.toContain('HTML target:');
    });

    // 【補足】書き込みに失敗した場合は、書き込み先（HTML target）情報を付けて原因を返すことを確認する。
    it('should handle errors during file write', async () => {
      const error = new Error('File write failed');
      vi.mocked(fs.writeFile).mockRejectedValue(error);

      const htmlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'html',
      );
      if (!htmlCommand?.action) {
        throw new Error('html command not found');
      }
      const result = await htmlCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Failed to export session:'),
      });
      if (!result || result.type !== 'message') {
        throw new Error('expected message result');
      }
      expect(result.content).toContain('File write failed');
      expect(result.content).toContain('HTML target:');
    });
  });

  // 【補足】JSON 形式（`/export json`）のテスト群。
  describe('exportJsonAction', () => {
    // 【補足】正常系: toJson() の結果が cwd に権限 0o600 で書き込まれることを確認する。
    it('should export session to JSON file', async () => {
      const jsonCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'json',
      );
      if (!jsonCommand?.action) {
        throw new Error('json command not found');
      }

      const result = await jsonCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          'export-2025-01-01T00-00-00-000Z.json',
        ),
      });

      expect(mockSessionServiceMocks.loadSession).toHaveBeenCalled();
      expect(collectSessionData).toHaveBeenCalledWith(
        mockSessionData.conversation,
        expect.anything(),
      );
      expect(normalizeSessionData).toHaveBeenCalled();
      expect(toJson).toHaveBeenCalled();
      expect(generateExportFilename).toHaveBeenCalledWith('json');
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('export-2025-01-01T00-00-00-000Z.json'),
        '{"messages":[]}',
        { encoding: 'utf-8', mode: 0o600 },
      );
    });

    // 【補足】相対パスの出力ディレクトリを 0o700 で作成して書き込むことを確認する。
    it('should export JSON to a relative custom directory', async () => {
      const jsonCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'json',
      );
      if (!jsonCommand?.action) {
        throw new Error('json command not found');
      }

      const result = await jsonCommand.action(mockContext, './logs');
      const outputDir = path.resolve(mockWorkingDir, './logs');
      const filepath = path.join(
        outputDir,
        'export-2025-01-01T00-00-00-000Z.json',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          path.join('./logs', 'export-2025-01-01T00-00-00-000Z.json'),
        ),
      });
      expect(fs.mkdir).toHaveBeenCalledWith(outputDir, {
        recursive: true,
        mode: 0o700,
      });
      expect(fs.writeFile).toHaveBeenCalledWith(filepath, '{"messages":[]}', {
        encoding: 'utf-8',
        mode: 0o600,
      });
    });

    // 【補足】JSON 生成で失敗した場合、target 情報なしのエラーを返し、書き込まないことを確認する。
    it('should handle errors during JSON generation', async () => {
      const error = new Error('Failed to generate JSON');
      vi.mocked(toJson).mockImplementation(() => {
        throw error;
      });

      const jsonCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'json',
      );
      if (!jsonCommand?.action) {
        throw new Error('json command not found');
      }
      const result = await jsonCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Failed to export session:'),
      });
      if (!result || result.type !== 'message') {
        throw new Error('expected message result');
      }
      expect(result.content).toContain('Failed to generate JSON');
      expect(result.content).not.toContain('JSON target:');
      expect(fs.writeFile).not.toHaveBeenCalled();
    });
  });

  // 【補足】JSONL 形式（`/export jsonl`。1 行 1 JSON オブジェクトの形式）のテスト群。
  describe('exportJsonlAction', () => {
    // 【補足】正常系: toJsonl() の結果が cwd に書き込まれることを確認する。
    it('should export session to JSONL file', async () => {
      const jsonlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'jsonl',
      );
      if (!jsonlCommand?.action) {
        throw new Error('jsonl command not found');
      }

      const result = await jsonlCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          'export-2025-01-01T00-00-00-000Z.jsonl',
        ),
      });

      expect(mockSessionServiceMocks.loadSession).toHaveBeenCalled();
      expect(collectSessionData).toHaveBeenCalledWith(
        mockSessionData.conversation,
        expect.anything(),
      );
      expect(normalizeSessionData).toHaveBeenCalled();
      expect(toJsonl).toHaveBeenCalled();
      expect(generateExportFilename).toHaveBeenCalledWith('jsonl');
      expect(fs.mkdir).not.toHaveBeenCalled();
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('export-2025-01-01T00-00-00-000Z.jsonl'),
        '{"type":"session_metadata"}',
        { encoding: 'utf-8', mode: 0o600 },
      );
    });

    // 【補足】相対パスの出力ディレクトリを 0o700 で作成して書き込むことを確認する。
    it('should export JSONL to a relative custom directory', async () => {
      const jsonlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'jsonl',
      );
      if (!jsonlCommand?.action) {
        throw new Error('jsonl command not found');
      }

      const result = await jsonlCommand.action(mockContext, './logs');
      const outputDir = path.resolve(mockWorkingDir, './logs');
      const filepath = path.join(
        outputDir,
        'export-2025-01-01T00-00-00-000Z.jsonl',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          path.join('./logs', 'export-2025-01-01T00-00-00-000Z.jsonl'),
        ),
      });
      expect(fs.mkdir).toHaveBeenCalledWith(outputDir, {
        recursive: true,
        mode: 0o700,
      });
      expect(fs.writeFile).toHaveBeenCalledWith(
        filepath,
        '{"type":"session_metadata"}',
        { encoding: 'utf-8', mode: 0o600 },
      );
    });

    // 【補足】JSONL 生成で失敗した場合、target 情報なしのエラーを返し、書き込まないことを確認する。
    it('should handle errors during JSONL generation', async () => {
      const error = new Error('Failed to generate JSONL');
      vi.mocked(toJsonl).mockImplementation(() => {
        throw error;
      });

      const jsonlCommand = exportCommand.subCommands?.find(
        (c) => c.name === 'jsonl',
      );
      if (!jsonlCommand?.action) {
        throw new Error('jsonl command not found');
      }
      const result = await jsonlCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Failed to export session:'),
      });
      if (!result || result.type !== 'message') {
        throw new Error('expected message result');
      }
      expect(result.content).toContain('Failed to generate JSONL');
      expect(result.content).not.toContain('JSONL target:');
      expect(fs.writeFile).not.toHaveBeenCalled();
    });
  });
});
