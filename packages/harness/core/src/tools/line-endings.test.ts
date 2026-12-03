/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ファイルを書き換えるツール（WriteFileTool / EditTool）が
// 既存ファイルの改行コード（CRLF = Windows 形式 `\r\n` / LF = Unix 形式 `\n`）を保つかを検証する。
// LLM は通常 LF で内容を生成するため、そのまま書き込むと CRLF のファイルが LF に化け、
// git 上で全行が差分になってしまう。これを防ぐ処理（utils/textUtils.ts の detectLineEnding 等）の確認。
// 実際の一時ディレクトリにファイルを書いて中身を読み戻す結合テスト寄りの単体テスト。

// 【補足】fileReadState は「エージェントが直近に読んだファイルの内容と時刻」のキャッシュ。
// Write/Edit ツールは「読んでいないファイル」や「読んだ後に外部で変更されたファイル」への
// 上書きを拒否する安全機構を持つため、テストでは seedFileStateCache で「読んだこと」にしておく。
import { createToolFileStateCache } from '../utils/fileStateCache.js';
const fileReadState = createToolFileStateCache();
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';
import { detectLineEnding } from '../utils/textUtils.js';
import { WriteFileTool } from './write-file.js';
import { EditTool } from './edit.js';
import type { Config } from '../config/config.js';

import type { ToolRegistry } from './tool-registry.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';

const rootDir = path.resolve(os.tmpdir(), 'gemini-cli-line-ending-test-root');

// --- MOCKS ---
// --- モック定義 ---
// 【補足】JIT コンテキスト探索（ファイルアクセス時に QWEN.md やスキルを追加読み込みする処理）は
// このテストの関心外なので、何もしないモックに置き換える。
vi.mock('./jit-context.js', () => ({
  activateConditionalSkillsForPath: vi.fn(),
  discoverJitContext: vi.fn().mockResolvedValue(undefined),
}));

// Mock Config
// Config のモック
// 【補足】ファイル入出力は本物の StandardFileSystemService を使い、それ以外（モデル名、権限モード、
// フックなど）はツールが参照する最小限の値を返すだけのスタブ。validatePathAccess は常に null（許可）。
const fsService = new StandardFileSystemService();
const mockConfigInternal = {
  fileReadState,
  getTargetDir: () => rootDir,
  getPermissionMode: vi.fn(() => 'default'),
  setPermissionMode: vi.fn(),
  getFileSystemService: () => fsService,
  getWorkspaceContext: () => new WorkspaceContext(rootDir),
  getApiKey: () => 'test-key',
  getModel: () => 'test-model',
  getDebugMode: () => false,
  getQuestion: () => undefined,
  getMcpServerCommand: () => undefined,
  getMcpServers: () => undefined,
  getUserAgent: () => 'test-agent',
  getUserMemory: () => '',
  getMemoryMdFileCount: () => 0,
  getActiveModel: () => 'test-model',
  validatePathAccess: vi.fn().mockReturnValue(null),
  validateSettingsContent: vi.fn(() => null),
  getToolRegistry: () =>
    ({
      registerTool: vi.fn(),
      discoverTools: vi.fn(),
    }) as unknown as ToolRegistry,
  isInteractive: () => false,
  isAutoMemoryUserScopeEnabled: () => false,
  isAutoMemoryProjectScopeEnabled: () => false,
  isPlanMode: () => false,
  getHookSystem: () => undefined,
  storage: {
    getPlansDir: () => '/tmp/plans',
    getProjectMemoryTempDir: () => path.join(rootDir, 'memory'),
  },
};
const mockConfig = mockConfigInternal as unknown as Config;

// --- END MOCKS ---
// --- モック定義ここまで ---

// 【補足】指定ファイルを「エージェントが content を読んだ状態」としてキャッシュに登録するヘルパー。
// timestamp に実ファイルの mtime を使うので、Write/Edit 時の「外部で変更されていないか」チェックも通る。
function seedFileStateCache(filePath: string, content: string): void {
  const fileStat = fs.statSync(filePath);
  fileReadState.set(filePath, {
    content,
    timestamp: Math.floor(fileStat.mtimeMs),
    offset: undefined,
    limit: undefined,
  });
}

describe('Line Ending Preservation', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'line-ending-test-external-'),
    );
    if (!fs.existsSync(rootDir)) {
      fs.mkdirSync(rootDir, { recursive: true });
    }

    fileReadState.clear();
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    if (fs.existsSync(rootDir)) {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  describe('detectLineEnding', () => {
    it('should detect CRLF', () => {
      expect(detectLineEnding('line1\r\nline2')).toBe('\r\n');
      expect(detectLineEnding('line1\r\n')).toBe('\r\n');
    });

    it('should detect LF', () => {
      expect(detectLineEnding('line1\nline2')).toBe('\n');
      expect(detectLineEnding('line1\n')).toBe('\n');
      expect(detectLineEnding('line1')).toBe('\n'); // Default to LF if no newline （改行が無ければ LF を既定とする）
    });
  });

  describe('WriteFileTool', () => {
    let tool: WriteFileTool;
    const abortSignal = new AbortController().signal;

    beforeEach(() => {
      tool = new WriteFileTool(mockConfig);
    });

    it('should preserve CRLF when overwriting an existing file', async () => {
      const filePath = path.join(rootDir, 'crlf_file.txt');
      const originalContent = 'line1\r\nline2\r\n';
      fs.writeFileSync(filePath, originalContent); // Write with CRLF (or however Node writes binary buffer) （CRLF で書き込む。Node がバイト列をどう書くかに依存）
      // Ensure strictly CRLF
      // 確実に CRLF にするため、Buffer（バイト列）で書き直す
      fs.writeFileSync(filePath, Buffer.from('line1\r\nline2\r\n'));
      seedFileStateCache(filePath, originalContent);

      // Proposed content from LLM (usually LF)
      // LLM が提案した内容（通常は LF）
      const proposedContent = 'line1\nline2\nline3\n';

      const params = { file_path: filePath, content: proposedContent };
      const invocation = tool.build(params);

      await invocation.execute(abortSignal);

      const writtenContent = fs.readFileSync(filePath, 'utf8');
      // Expect all newlines to be CRLF
      // 追加された行も含め、すべての改行が CRLF になっていること
      expect(writtenContent).toBe('line1\r\nline2\r\nline3\r\n');
    });

    // 【補足】新規ファイルには合わせるべき既存の改行コードが無いので、OS 標準の改行（os.EOL）を使う。
    // Windows なら CRLF、Linux/macOS なら LF になるため、期待値を実行環境で分岐している。
    it('should use OS EOL for new files', async () => {
      const filePath = path.join(rootDir, 'new_os_eol_file.txt');
      const proposedContent = 'line1\nline2\n';

      const params = { file_path: filePath, content: proposedContent };
      const invocation = tool.build(params);

      await invocation.execute(abortSignal);

      const writtenContent = fs.readFileSync(filePath, 'utf8');

      if (os.EOL === '\r\n') {
        expect(writtenContent).toBe('line1\r\nline2\r\n');
      } else {
        expect(writtenContent).toBe('line1\nline2\n');
      }
    });
  });

  describe('EditTool', () => {
    let tool: EditTool;
    const abortSignal = new AbortController().signal;

    beforeEach(() => {
      tool = new EditTool(mockConfig);
    });

    // 【補足】EditTool は old_string → new_string の置換。LLM が LF 前提で文字列を渡しても、
    // 置換後のファイル全体が元の CRLF のまま保たれることを確認する。
    it('should preserve CRLF when editing a file', async () => {
      const filePath = path.join(rootDir, 'edit_crlf.txt');
      const originalContent = 'line1\r\nline2\r\nline3\r\n';
      fs.writeFileSync(filePath, Buffer.from(originalContent));
      seedFileStateCache(filePath, originalContent);

      const oldString = 'line2';
      const newString = 'modified';

      const params = {
        file_path: filePath,
        old_string: oldString,
        new_string: newString,
      };
      const invocation = tool.build(params);

      await invocation.execute(abortSignal);

      const writtenContent = fs.readFileSync(filePath, 'utf8');

      expect(writtenContent).toBe('line1\r\nmodified\r\nline3\r\n');
    });
  });
});
