/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /import-config コマンド（importConfigCommand.ts）の単体テスト。
// /import-config は Claude Code / Claude Desktop の設定ファイルに書かれた MCP サーバー定義を
// Qwen Code の設定（user または project スコープ）へ取り込むコマンド。
// ここでは引数の解析、取り込み元の決定、実行可否の判定、結果メッセージの整形を検証する。
// 実際の取り込み処理 importClaudeMcpServers（config/claudeMcpImport.ts）はモックにしている。
import { describe, expect, it, vi } from 'vitest';
import { SettingScope } from '../../config/settings.js';
import {
  formatClaudeMcpImportResult,
  importConfigCommand,
  parseImportConfigArgs,
  resolveImportSourceForScope,
} from './importConfigCommand.js';
import { CommandKind } from './types.js';
import type { ClaudeMcpImportResult } from '../../config/claudeMcpImport.js';
import { importClaudeMcpServers } from '../../config/claudeMcpImport.js';

// 【補足】実ファイルを読み書きしないよう、取り込み本体の関数だけをモックに差し替える。
vi.mock('../../config/claudeMcpImport.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/claudeMcpImport.js')>();
  return {
    ...actual,
    importClaudeMcpServers: vi.fn(),
  };
});

describe('importConfigCommand', () => {
  // 組み込みコマンドで、3 つの実行モードすべてで使えること。
  it('is a built-in command available in all execution modes', () => {
    expect(importConfigCommand.name).toBe('import-config');
    expect(importConfigCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(importConfigCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  // 引数なしの既定値: 取り込み元は all（すべて）、スコープは user。
  it('parses default arguments', () => {
    expect(parseImportConfigArgs('')).toEqual({
      source: 'all',
      sourceExplicit: false,
      scope: 'user',
      help: false,
    });
  });

  // 【補足】取り込み元とスコープの指定。--from=desktop のような別名や -s の短縮形も解釈できること。
  // sourceExplicit は「取り込み元を明示したか」で、後の resolveImportSourceForScope() の判断に使われる。
  it('parses source and scope arguments', () => {
    expect(parseImportConfigArgs('claude-code --scope project')).toEqual({
      source: 'claude-code',
      sourceExplicit: true,
      scope: 'project',
      help: false,
    });
    expect(parseImportConfigArgs('--from=desktop -s user')).toEqual({
      source: 'claude-desktop',
      sourceExplicit: true,
      scope: 'user',
      help: false,
    });
  });

  // 不正なスコープ（system）はエラーとして報告すること。
  it('reports invalid arguments', () => {
    const result = parseImportConfigArgs('claude-code --scope system');
    expect(result.error).toContain('--scope');
  });

  // 【補足】project スコープへの取り込みで取り込み元を明示していない場合は、プロジェクト単位の設定を持つ
  // Claude Code の設定だけを使うこと（Claude Desktop の設定はユーザー全体のものなので）【推測】。
  it('uses project Claude Code configs for default project-scope imports', () => {
    expect(resolveImportSourceForScope('all', 'project', false)).toBe(
      'claude-code',
    );
  });

  // 明示的に all を指定した場合は、project スコープでもそのまま all を使うこと。
  it('keeps an explicit all source when importing to project scope', () => {
    expect(resolveImportSourceForScope('all', 'project', true)).toBe('all');
  });

  // 【補足】ワークスペース設定への書き込みが禁止されている実行ポリシー（executionPolicy）の下では、
  // 設定を読み書きする前に project スコープの取り込みを拒否すること。管理された子セッション等を想定。
  it('rejects project imports before reading or writing config', async () => {
    const action = importConfigCommand.action;
    if (!action) throw new Error('Expected import-config action.');

    const result = await action(
      {
        executionPolicy: {
          allowSessionReset: false,
          allowWorkspaceSettingsWrite: false,
          persistModelSelection: false,
          blockedBuiltinCommandNames: [],
        },
        services: {
          settings: {} as never,
          config: { getTargetDir: vi.fn(() => '/managed/child') } as never,
          logger: null,
        },
      } as never,
      '--scope project',
    );

    expect(importClaudeMcpServers).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      messageType: 'error',
      content: expect.stringContaining('not available'),
    });
  });

  // 【補足】取り込んだサーバーとスキップしたサーバーがあるとき、結果を 1 つのメッセージにまとめること。
  // スキップがあるため種別は warning になる。`satisfies` は「型に適合するか検査するが、推論された型は保ったまま」にする TypeScript の構文。
  it('formats imported and skipped servers', () => {
    const message = formatClaudeMcpImportResult({
      scope: 'user',
      settingScope: SettingScope.User,
      scanned: [],
      imported: [
        { name: 'filesystem', source: 'Claude Code' },
        { name: 'github', source: 'Claude Desktop' },
      ],
      skipped: [
        {
          name: 'context7',
          source: 'Claude Code',
          reason: 'already-exists',
        },
      ],
      errors: [],
    } satisfies ClaudeMcpImportResult);

    expect(message.messageType).toBe('warning');
    expect(message.content).toContain('Imported 2 MCP server(s)');
    expect(message.content).toContain('filesystem, github');
    expect(message.content).toContain('Skipped existing server(s): context7');
  });

  // 何も取り込めなかった場合は、確認したパスを一覧して info で知らせること。
  it('lists checked paths when nothing was imported', () => {
    const message = formatClaudeMcpImportResult({
      scope: 'user',
      settingScope: SettingScope.User,
      scanned: [
        {
          source: 'claude-code',
          label: 'Claude Code',
          path: '/home/u/.claude.json',
          servers: {},
          errors: [],
          found: false,
        },
      ],
      imported: [],
      skipped: [],
      errors: [],
    } satisfies ClaudeMcpImportResult);

    expect(message.messageType).toBe('info');
    expect(message.content).toContain('No new Claude MCP servers imported');
    expect(message.content).toContain('/home/u/.claude.json');
  });

  // 取り込み 0 件でも、取り込み元に警告がある場合は warning として扱うこと。
  it('keeps no-op imports with source warnings as warnings', () => {
    const message = formatClaudeMcpImportResult({
      scope: 'user',
      settingScope: SettingScope.User,
      scanned: [],
      imported: [],
      skipped: [
        {
          name: 'filesystem',
          source: 'Claude Code',
          reason: 'already-exists',
        },
      ],
      errors: [
        '/home/u/.claude.json: server "broken" is not an object - skipped',
      ],
    } satisfies ClaudeMcpImportResult);

    expect(message.messageType).toBe('warning');
    expect(message.content).toContain('No new Claude MCP servers imported');
    expect(message.content).toContain('Skipped existing server(s): filesystem');
    expect(message.content).toContain('Warnings:');
  });
});
