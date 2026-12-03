/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログ（MCPManagementDialog.tsx と steps/*）が使う
// 表示用ユーティリティ（utils.ts）の単体テスト。
// - サーバーを設定元（user / project / workspace / system / extension）ごとにまとめる処理
// - 接続状態に応じた色・アイコン、長い文字列の省略、サーバー起動方法の表示文字列
// - MCP ツール定義の妥当性チェック（name と description が必須）
// いずれも純粋関数なので、React を描画せず入出力だけを確認している。
import { describe, it, expect } from 'vitest';
import {
  groupServersBySource,
  getStatusColor,
  getStatusIcon,
  truncateText,
  formatServerCommand,
  isToolValid,
  getToolInvalidReasons,
} from './utils.js';
import type { MCPServerDisplayInfo } from './types.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core';

describe('MCP utils', () => {
  describe('groupServersBySource', () => {
    // 【補足】入力順（user, extension, project, workspace, system）に関係なく、
    // 出力は user → project → workspace → system → extension の固定順に並び、
    // 各グループに見出し用の displayName が付くことを確認する。
    it('should group servers by source', () => {
      const servers: MCPServerDisplayInfo[] = [
        {
          name: 'server1',
          status: MCPServerStatus.CONNECTED,
          source: 'user',
          config: { command: 'cmd1' },
          toolCount: 1,
          promptCount: 0,
          resourceCount: 0,
          isDisabled: false,
        },
        {
          name: 'server2',
          status: MCPServerStatus.CONNECTED,
          source: 'extension',
          config: { command: 'cmd2' },
          toolCount: 2,
          promptCount: 0,
          resourceCount: 0,
          isDisabled: false,
        },
        {
          name: 'server3',
          status: MCPServerStatus.CONNECTED,
          source: 'project',
          config: { command: 'cmd3' },
          toolCount: 3,
          promptCount: 0,
          resourceCount: 0,
          isDisabled: false,
        },
        {
          name: 'server4',
          status: MCPServerStatus.CONNECTED,
          source: 'workspace',
          config: { command: 'cmd4' },
          toolCount: 4,
          promptCount: 0,
          resourceCount: 0,
          isDisabled: false,
        },
        {
          name: 'server5',
          status: MCPServerStatus.CONNECTED,
          source: 'system',
          config: { command: 'cmd5' },
          toolCount: 5,
          promptCount: 0,
          resourceCount: 0,
          isDisabled: false,
        },
      ];

      const result = groupServersBySource(servers);

      expect(result).toHaveLength(5);
      expect(result[0].source).toBe('user');
      expect(result[0].servers).toHaveLength(1);
      expect(result[1]).toMatchObject({
        source: 'project',
        displayName: 'Project MCPs',
      });
      expect(result[2]).toMatchObject({
        source: 'workspace',
        displayName: 'Workspace Settings',
      });
      expect(result[3]).toMatchObject({
        source: 'system',
        displayName: 'System Settings',
      });
      expect(result[4].source).toBe('extension');
    });
  });

  describe('getStatusColor', () => {
    it('should return correct colors for each status', () => {
      expect(getStatusColor(MCPServerStatus.CONNECTED)).toBe('green');
      expect(getStatusColor(MCPServerStatus.CONNECTING)).toBe('yellow');
      expect(getStatusColor(MCPServerStatus.DISCONNECTED)).toBe('red');
      // 【補足】想定外の値は既定値（gray）にフォールバックすることを確認。`as` で enum 外の値を無理やり渡している。
      expect(getStatusColor('unknown' as MCPServerStatus)).toBe('gray');
    });
  });

  describe('getStatusIcon', () => {
    it('should return correct icons for each status', () => {
      expect(getStatusIcon(MCPServerStatus.CONNECTED)).toBe('✓');
      expect(getStatusIcon(MCPServerStatus.CONNECTING)).toBe('…');
      expect(getStatusIcon(MCPServerStatus.DISCONNECTED)).toBe('✗');
      expect(getStatusIcon('unknown' as MCPServerStatus)).toBe('?');
    });
  });

  describe('truncateText', () => {
    // 【補足】省略記号 '...' を含めて maxLength 文字に収める（'hello world' → 'hello...' で 8 文字）。
    it('should truncate text longer than maxLength', () => {
      expect(truncateText('hello world', 8)).toBe('hello...');
    });

    it('should not truncate text shorter than maxLength', () => {
      expect(truncateText('hello', 10)).toBe('hello');
    });
  });

  describe('formatServerCommand', () => {
    // 【補足】HTTP 接続のサーバーは URL と (http)、ローカルプロセスとして起動するサーバーは
    // コマンド + 引数と (stdio) を表示する。どちらの設定もなければ 'Unknown'。
    it('should format http URL', () => {
      const server = {
        config: { httpUrl: 'http://localhost:3000' },
      } as MCPServerDisplayInfo;
      expect(formatServerCommand(server)).toBe('http://localhost:3000 (http)');
    });

    it('should format stdio command', () => {
      const server = {
        config: { command: 'node', args: ['server.js'] },
      } as MCPServerDisplayInfo;
      expect(formatServerCommand(server)).toBe('node server.js (stdio)');
    });

    it('should return Unknown for empty config', () => {
      const server = { config: {} } as MCPServerDisplayInfo;
      expect(formatServerCommand(server)).toBe('Unknown');
    });
  });

  // 【補足】name か description が欠けた MCP ツールは LLM に正しく渡せないため「無効」として扱われ、
  // 一覧で警告表示される。空文字も undefined と同様に欠落とみなすことを確認する。
  describe('isToolValid', () => {
    it('should return true for valid tool with name and description', () => {
      expect(isToolValid('toolName', 'A description')).toBe(true);
    });

    it('should return false for tool without name', () => {
      expect(isToolValid(undefined, 'A description')).toBe(false);
      expect(isToolValid('', 'A description')).toBe(false);
    });

    it('should return false for tool without description', () => {
      expect(isToolValid('toolName', undefined)).toBe(false);
      expect(isToolValid('toolName', '')).toBe(false);
    });

    it('should return false for tool without both name and description', () => {
      expect(isToolValid(undefined, undefined)).toBe(false);
      expect(isToolValid('', '')).toBe(false);
    });
  });

  // 【補足】無効な理由を配列で返す関数。UI ではこの理由文字列がそのままユーザーに表示される。
  describe('getToolInvalidReasons', () => {
    it('should return empty array for valid tool', () => {
      expect(getToolInvalidReasons('toolName', 'A description')).toEqual([]);
    });

    it('should return missing name reason', () => {
      expect(getToolInvalidReasons(undefined, 'A description')).toEqual([
        'missing name',
      ]);
      expect(getToolInvalidReasons('', 'A description')).toEqual([
        'missing name',
      ]);
    });

    it('should return missing description reason', () => {
      expect(getToolInvalidReasons('toolName', undefined)).toEqual([
        'missing description',
      ]);
      expect(getToolInvalidReasons('toolName', '')).toEqual([
        'missing description',
      ]);
    });

    it('should return both reasons when both are missing', () => {
      expect(getToolInvalidReasons(undefined, undefined)).toEqual([
        'missing name',
        'missing description',
      ]);
      expect(getToolInvalidReasons('', '')).toEqual([
        'missing name',
        'missing description',
      ]);
    });
  });
});
