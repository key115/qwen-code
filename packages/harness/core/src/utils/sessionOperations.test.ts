/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import * as os from 'node:os';
import {
  deleteSessionArtifactsAsync,
  deleteSubagentTranscriptDirAndArtifactsAsync,
  validateAndSanitizeSessionId,
} from './sessionOperations.js';
import { getSubagentTranscriptDir } from '../services/subagent-transcript.js';
import { runLogger } from './runLogger.js';
import { setConfigHomeDirOverride } from './paths.js';

// 【補足】このファイルの役割: sessionOperations.ts のテスト。セッション削除時の後片付けを担う関数群:
//   - validateAndSanitizeSessionId(): セッション ID をファイル名として安全な形にする（'/' → '_'、'.' '..' は拒否）
//   - deleteSessionArtifactsAsync(): セッションに付随するログ・ツール出力・セッションディレクトリを削除
//   - deleteSubagentTranscriptDirAndArtifactsAsync(): サブエージェントの会話記録ディレクトリと、
//     各サブエージェントの付随ファイルをまとめて削除
// 戻り値 { failed: N } は削除に失敗した件数。呼び出し元は harness/cli/src/utils/sessionCleanup.ts
// （古いセッションの自動掃除）や harness/cli/src/acp/acpServer.ts（セッション削除要求）。
// 実ファイルシステム上の一時ディレクトリで、本当に作成・削除して検証する。
describe('sessionOperations', () => {
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Create a real temporary directory for each test
    // （訳）テストごとに本物の一時ディレクトリを作る
    // 【補足】設定ホームディレクトリと HOME も一時ディレクトリへ向け、実ユーザーのファイルを消さないようにする。
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-ops-test-'));
    setConfigHomeDirOverride(tempDir);
    vi.stubEnv('HOME', tempDir);
    projectRoot = '/workspace/demo';
    vi.spyOn(runLogger, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    setConfigHomeDirOverride(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // Clean up the temporary directory
    // （訳）一時ディレクトリを後片付けする
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  describe('validateAndSanitizeSessionId', () => {
    // 【補足】'.' や '..' をパスに使うとカレント／親ディレクトリを指してしまい、
    // 削除処理が意図しない場所に及ぶ（パストラバーサル）ため拒否する。
    it('should throw for empty or dangerous IDs', () => {
      expect(() => validateAndSanitizeSessionId('')).toThrow(
        'Invalid sessionId',
      );
      expect(() => validateAndSanitizeSessionId('.')).toThrow(
        'Invalid sessionId',
      );
      expect(() => validateAndSanitizeSessionId('..')).toThrow(
        'Invalid sessionId',
      );
    });

    it('should sanitize valid IDs', () => {
      expect(validateAndSanitizeSessionId('abc/def')).toBe('abc_def');
      expect(validateAndSanitizeSessionId('valid-id')).toBe('valid-id');
    });
  });

  describe('deleteSessionArtifactsAsync', () => {
    it('should delete logs and tool outputs', async () => {
      const sessionId = 'test-session';
      const logsDir = path.join(tempDir, 'logs');
      const toolOutputsDir = path.join(
        tempDir,
        'tool-outputs',
        `session-${sessionId}`,
      );
      const sessionDir = path.join(tempDir, sessionId);

      await fs.mkdir(logsDir, { recursive: true });
      await fs.mkdir(toolOutputsDir, { recursive: true });
      await fs.mkdir(sessionDir, { recursive: true });

      const logFile = path.join(logsDir, `session-${sessionId}.jsonl`);
      await fs.writeFile(logFile, '{}');

      // Verify files exist before call
      // （訳）呼び出し前にファイルが存在することを確認
      expect(await fs.stat(logFile)).toBeTruthy();
      expect(await fs.stat(toolOutputsDir)).toBeTruthy();
      expect(await fs.stat(sessionDir)).toBeTruthy();

      const result = await deleteSessionArtifactsAsync(sessionId, tempDir);

      // Verify files are deleted
      // （訳）ファイルが削除されたことを確認（stat が失敗＝存在しない）
      expect(result).toEqual({ failed: 0 });
      await expect(fs.stat(logFile)).rejects.toThrow();
      await expect(fs.stat(toolOutputsDir)).rejects.toThrow();
      await expect(fs.stat(sessionDir)).rejects.toThrow();
    });

    it('should ignore ENOENT errors during deletion', async () => {
      // Don't create any files. Calling delete on non-existent files should not throw.
      // （訳）ファイルは作らない。存在しないファイルの削除を呼んでも例外にならず、失敗件数にも数えない。
      await expect(
        deleteSessionArtifactsAsync('non-existent', tempDir),
      ).resolves.toEqual({ failed: 0 });
    });

    // 【補足】ログファイルのパスに同名の「ディレクトリ」を作っておくと、ファイル削除（unlink 相当）が失敗する。
    // この方法で削除失敗を人工的に起こし、例外ではなく failed: 1 として報告されることを確認する。
    it('should report a failed artifact deletion', async () => {
      const sessionId = 'blocked-session';
      const logPath = path.join(
        tempDir,
        'logs',
        `session-${sessionId}.jsonl`,
      );
      await fs.mkdir(logPath, { recursive: true });

      const result = await deleteSessionArtifactsAsync(sessionId, tempDir);

      expect(result).toEqual({ failed: 1 });
      await expect(fs.stat(logPath)).resolves.toBeDefined();
    });
  });

  describe('deleteSubagentTranscriptDirAndArtifactsAsync', () => {
    // 【補足】サブエージェントの会話記録は agent-<id>.jsonl という名前で保存される。ファイル名から <id> を取り出し、
    // それぞれの付随ファイル（logs/session-<id>.jsonl）を削除した後、ディレクトリごと削除する。
    it('should iterate subagent files and delete their artifacts', async () => {
      const parentSessionId = 'parent-123';
      const subDir = getSubagentTranscriptDir(projectRoot, parentSessionId);
      await fs.mkdir(subDir, { recursive: true });

      await fs.writeFile(path.join(subDir, 'agent-sub1.jsonl'), '{}');
      await fs.writeFile(path.join(subDir, 'agent-sub2.jsonl'), '{}');

      const logsDir = path.join(tempDir, 'logs');
      await fs.mkdir(logsDir, { recursive: true });
      await fs.writeFile(path.join(logsDir, 'session-sub1.jsonl'), '{}');
      await fs.writeFile(path.join(logsDir, 'session-sub2.jsonl'), '{}');

      const result = await deleteSubagentTranscriptDirAndArtifactsAsync(
        projectRoot,
        parentSessionId,
        tempDir,
      );

      // Verify subagent directory is deleted
      // （訳）サブエージェントのディレクトリが削除されたことを確認
      expect(result).toEqual({ failed: 0 });
      await expect(fs.stat(subDir)).rejects.toThrow();

      // Verify artifacts are deleted
      // （訳）付随ファイルが削除されたことを確認
      await expect(
        fs.stat(path.join(logsDir, 'session-sub1.jsonl')),
      ).rejects.toThrow();
      await expect(
        fs.stat(path.join(logsDir, 'session-sub2.jsonl')),
      ).rejects.toThrow();
    });

    it('should resolve for safe path even if input contains traversals (due to sanitization)', async () => {
      // Should sanitize '../unsafe' to '.._unsafe' and resolve (directory won't exist, so readdir returns [] naturally)
      // （訳）'../unsafe' は '.._unsafe' に無害化されて正常終了するはず（そのディレクトリは存在しないので、
      // readdir は自然に空として扱われる）。親ディレクトリへ抜け出して削除することは無い。
      await expect(
        deleteSubagentTranscriptDirAndArtifactsAsync(
          projectRoot,
          '../unsafe',
          tempDir,
        ),
      ).resolves.toEqual({ failed: 0 });
    });

    it('should handle ENOENT for readdir gracefully', async () => {
      // Non-existent directory should not throw
      // （訳）存在しないディレクトリでも例外を投げないこと
      await expect(
        deleteSubagentTranscriptDirAndArtifactsAsync(
          projectRoot,
          'non-existent-parent',
          tempDir,
        ),
      ).resolves.toEqual({ failed: 0 });
    });

    // 【補足】付随ファイルの削除に 1 件でも失敗したら、会話記録ディレクトリは消さずに残す。
    // 先に記録を消すと、どの付随ファイルが残っているか後から辿れなくなり、再試行で掃除できなくなるため。
    it('should preserve subagent transcripts when artifact cleanup fails', async () => {
      const parentSessionId = 'parent-with-failure';
      const subDir = getSubagentTranscriptDir(projectRoot, parentSessionId);
      await fs.mkdir(subDir, { recursive: true });
      await fs.writeFile(path.join(subDir, 'agent-blocked.jsonl'), '{}');

      const blockedLogPath = path.join(
        tempDir,
        'logs',
        'session-blocked.jsonl',
      );
      await fs.mkdir(blockedLogPath, { recursive: true });

      const result = await deleteSubagentTranscriptDirAndArtifactsAsync(
        projectRoot,
        parentSessionId,
        tempDir,
      );

      expect(result).toEqual({ failed: 1 });
      await expect(fs.stat(subDir)).resolves.toBeDefined();
    });
  });
});
