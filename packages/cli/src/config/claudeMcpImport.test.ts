/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getClaudeDesktopConfigPath,
  importClaudeMcpServers,
  loadClaudeMcpSources,
} from './claudeMcpImport.js';
import { SettingScope, type LoadedSettings } from './settings.js';

// 【補足】このファイルの役割: claudeMcpImport.ts の単体テスト。Claude Code / Claude Desktop の設定ファイルに
// 書かれた MCP（Model Context Protocol）サーバー定義を、Qwen Code の settings.json の mcpServers へ
// 取り込む機能を検証する。呼び出し元は `/import-config` 系のコマンド（packages/cli/src/ui/commands/importConfigCommand.ts）。
// 読み込み元は次の 3 種類:
// 1. ~/.claude.json（ユーザー共通の mcpServers と、projects[<プロジェクトパス>].mcpServers）
// 2. .claude/settings.json（ホーム配下はユーザー用、プロジェクト配下はプロジェクト用）
// 3. Claude Desktop の設定ファイル（OS ごとの場所。getClaudeDesktopConfigPath で求める）
// 各テストは一時ディレクトリに偽のホーム・プロジェクトを作り、実際のユーザー環境を触らずに検証する。
describe('claude MCP import', () => {
  let tmpDir: string;
  let homeDir: string;
  let projectDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-import-'));
    homeDir = path.join(tmpDir, 'home');
    projectDir = path.join(tmpDir, 'project');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】親ディレクトリごと作成して JSON を書き込むテスト用ヘルパー。
  function writeJson(filePath: string, value: unknown) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
  }

  // 【補足】LoadedSettings（ユーザー設定・ワークスペース設定・マージ結果をまとめたオブジェクト）の簡易スタブを作る。
  // - inHome: true のとき、ワークスペース設定のパスがユーザー設定と同じになる（ホームディレクトリで起動した状況を再現）。
  // - setValue はモック関数で、実際に保存せずスコープ別のオブジェクトへ書き込むだけ。テストは
  //   この呼び出し引数を見て「どのスコープに何が保存されたか」を確認する。
  // `...(cond && { key: value })` は条件が真のときだけプロパティを追加する TypeScript/JavaScript の定番イディオム。
  function createSettings(options?: {
    userMcpServers?: Record<string, unknown>;
    workspaceMcpServers?: Record<string, unknown>;
    mergedMcpServers?: Record<string, unknown>;
    inHome?: boolean;
  }): LoadedSettings {
    const userSettings = {
      ...(options?.userMcpServers && {
        mcpServers: options.userMcpServers,
      }),
    };
    const workspaceSettings = {
      ...(options?.workspaceMcpServers && {
        mcpServers: options.workspaceMcpServers,
      }),
    };
    const userFile = path.join(homeDir, '.qwen', 'settings.json');
    const workspaceFile = options?.inHome
      ? userFile
      : path.join(projectDir, '.qwen', 'settings.json');
    const mergedMcpServers =
      options?.mergedMcpServers ??
      (options?.userMcpServers || options?.workspaceMcpServers
        ? {
            ...(options?.userMcpServers ?? {}),
            ...(options?.workspaceMcpServers ?? {}),
          }
        : undefined);

    return {
      merged: {
        ...(mergedMcpServers && { mcpServers: mergedMcpServers }),
      },
      user: { path: userFile, settings: userSettings },
      workspace: { path: workspaceFile, settings: workspaceSettings },
      forScope: vi.fn((scope: SettingScope) =>
        scope === SettingScope.User
          ? { path: userFile, settings: userSettings }
          : { path: workspaceFile, settings: workspaceSettings },
      ),
      setValue: vi.fn((scope: SettingScope, key: string, value: unknown) => {
        const target =
          scope === SettingScope.User ? userSettings : workspaceSettings;
        target[key as keyof typeof target] = value as never;
      }),
    } as unknown as LoadedSettings;
  }

  // 【補足】scope: 'user' ではトップレベルの mcpServers だけを取り込み、プロジェクト別定義（現在・他プロジェクトとも）は対象外。
  it('imports Claude Code user MCP servers from .claude.json', () => {
    writeJson(path.join(homeDir, '.claude.json'), {
      mcpServers: {
        userServer: { command: 'node', args: ['user.js'] },
      },
      projects: {
        [projectDir]: {
          mcpServers: {
            projectServer: { command: 'node', args: ['project.js'] },
          },
        },
        [path.join(tmpDir, 'other')]: {
          mcpServers: {
            otherProjectServer: { command: 'node', args: ['other.js'] },
          },
        },
      },
    });

    const settings = createSettings();
    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      cwd: projectDir,
      homeDir,
    });

    expect(result.imported.map((entry) => entry.name)).toEqual(['userServer']);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      expect.objectContaining({
        userServer: { command: 'node', args: ['user.js'] },
      }),
    );
  });

  // 【補足】Claude と Qwen では MCP サーバーの通信方式（transport）の表し方が違うため、変換規則を確認する。
  it('normalizes Claude transport types into Qwen URL fields', () => {
    writeJson(path.join(homeDir, '.claude.json'), {
      mcpServers: {
        httpServer: { type: 'http', url: 'https://example.com/mcp' },
        sseServer: { type: 'sse', url: 'https://example.com/sse' },
        stdioServer: { type: 'stdio', command: 'node', args: ['s.js'] },
      },
    });

    const settings = createSettings();
    importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      cwd: projectDir,
      homeDir,
    });

    // Claude's `type` discriminator is dropped on every transport (qwen reserves
    // `type` for 'sdk'): http→httpUrl, sse→url, stdio keeps command only.
    //
    // 日本語
    // Claude の判別フィールド `type` は、どのトランスポートでも取り除く。
    // Qwen は `type` を 'sdk' に予約している。http は httpUrl、sse は url にし、stdio は command だけを残す。
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      {
        httpServer: { httpUrl: 'https://example.com/mcp' },
        sseServer: { url: 'https://example.com/sse' },
        stdioServer: { command: 'node', args: ['s.js'] },
      },
    );
  });

  // 【補足】headers / timeout / env など通信方式以外のフィールドは変換後もそのまま残ることを確認する。
  it('preserves non-transport fields through normalization', () => {
    writeJson(path.join(homeDir, '.claude.json'), {
      mcpServers: {
        httpServer: {
          type: 'http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer x' },
          timeout: 5000,
        },
        stdioServer: {
          type: 'stdio',
          command: 'node',
          args: ['s.js'],
          env: { API_KEY: 'secret' },
        },
      },
    });

    const settings = createSettings();
    importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      cwd: projectDir,
      homeDir,
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      {
        httpServer: {
          httpUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer x' },
          timeout: 5000,
        },
        stdioServer: {
          command: 'node',
          args: ['s.js'],
          env: { API_KEY: 'secret' },
        },
      },
    );
  });

  // 【補足】scope: 'project' では ~/.claude.json の projects[現在のプロジェクト] の定義だけをワークスペース設定に入れる。
  it('imports Claude Code current-project MCP servers into project scope', () => {
    writeJson(path.join(homeDir, '.claude.json'), {
      mcpServers: {
        userServer: { command: 'node', args: ['user.js'] },
      },
      projects: {
        [projectDir]: {
          mcpServers: {
            projectServer: { command: 'node', args: ['project.js'] },
          },
        },
      },
    });

    const settings = createSettings();
    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'project',
      settings,
      cwd: projectDir,
      homeDir,
    });

    expect(result.imported.map((entry) => entry.name)).toEqual([
      'projectServer',
    ]);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expect.objectContaining({
        projectServer: { command: 'node', args: ['project.js'] },
      }),
    );
  });

  // 【補足】.claude/settings.json はスコープに合う方だけ読む（user ならホーム側、project ならプロジェクト側）。
  it('imports Claude Code .claude/settings.json files by matching target scope', () => {
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      mcpServers: {
        projectSettingsServer: { command: 'node', args: ['project.js'] },
      },
    });
    writeJson(path.join(homeDir, '.claude', 'settings.json'), {
      mcpServers: {
        globalSettingsServer: { command: 'node', args: ['global.js'] },
      },
    });

    const settings = createSettings();
    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      cwd: projectDir,
      homeDir,
    });

    expect(result.imported.map((entry) => entry.name)).toEqual([
      'globalSettingsServer',
    ]);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      expect.objectContaining({
        globalSettingsServer: { command: 'node', args: ['global.js'] },
      }),
    );
  });

  // 【補足】Claude Desktop の設定は OS 依存の場所にあるため、platform: 'darwin' を指定して macOS のパスで検証する。
  it('imports Claude Desktop MCP servers from the platform config path', () => {
    const desktopPath = getClaudeDesktopConfigPath(homeDir, 'darwin');
    writeJson(desktopPath, {
      mcpServers: {
        desktopServer: {
          command: 'uvx',
          args: ['mcp-server'],
        },
      },
    });

    const settings = createSettings();
    const result = importClaudeMcpServers({
      source: 'claude-desktop',
      scope: 'user',
      settings,
      homeDir,
      platform: 'darwin',
    });

    expect(result.scanned[0]?.path).toBe(desktopPath);
    expect(result.imported).toEqual([
      { name: 'desktopServer', source: 'Claude Desktop' },
    ]);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      expect.objectContaining({
        desktopServer: { command: 'uvx', args: ['mcp-server'] },
      }),
    );
  });

  // 【補足】同名のサーバーが既にあれば上書きせずスキップし、理由 'already-exists' を報告する。既存設定は保持される。
  it('skips existing server names instead of overwriting them', () => {
    writeJson(path.join(homeDir, '.claude.json'), {
      mcpServers: {
        keep: { command: 'new' },
        fresh: { command: 'fresh' },
      },
    });

    const settings = createSettings({
      userMcpServers: {
        keep: { command: 'existing' },
      },
    });
    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      homeDir,
    });

    expect(result.imported).toEqual([{ name: 'fresh', source: 'Claude Code' }]);
    expect(result.skipped).toEqual([
      { name: 'keep', source: 'Claude Code', reason: 'already-exists' },
    ]);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      expect.objectContaining({
        keep: { command: 'existing' },
        fresh: { command: 'fresh' },
      }),
    );
  });

  // 【補足】'__proto__' のような名前はオブジェクトのプロトタイプを書き換える攻撃（プロトタイプ汚染）につながるため、
  // 'reserved-name' としてスキップし、設定を一切書き込まないことを確認する。JSON.stringify では __proto__ キーを
  // 作れないので、生の JSON 文字列を直接書き込んでいる。
  it('skips server names that cannot be persisted safely', () => {
    fs.writeFileSync(
      path.join(homeDir, '.claude.json'),
      '{"mcpServers":{"__proto__":{"command":"node"}}}',
    );

    const settings = createSettings();
    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      homeDir,
    });

    expect(settings.setValue).not.toHaveBeenCalled();
    expect(result.skipped).toEqual([
      {
        name: '__proto__',
        source: 'Claude Code',
        reason: 'reserved-name',
      },
    ]);
  });

  // 【補足】project スコープへの取り込みでも、ユーザー設定側に同名があれば（マージ後の有効設定に存在すれば）スキップする。
  // 保存先スコープだけを見ていると、ユーザー設定とプロジェクト設定で同名サーバーが重複してしまう。
  it('skips names that already exist in the effective settings', () => {
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      mcpServers: {
        keep: { command: 'new' },
        fresh: { command: 'fresh' },
      },
    });

    const settings = createSettings({
      userMcpServers: {
        keep: { command: 'existing-user' },
      },
    });
    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'project',
      settings,
      cwd: projectDir,
      homeDir,
    });

    expect(result.imported).toEqual([
      { name: 'fresh', source: 'Claude Code project settings' },
    ]);
    expect(result.skipped).toEqual([
      {
        name: 'keep',
        source: 'Claude Code project settings',
        reason: 'already-exists',
      },
    ]);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expect.objectContaining({
        fresh: { command: 'fresh' },
      }),
    );
  });

  it('writes to workspace settings when project scope is requested', () => {
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      mcpServers: {
        local: { command: 'node' },
      },
    });

    const settings = createSettings();
    importClaudeMcpServers({
      source: 'claude-code',
      scope: 'project',
      settings,
      cwd: projectDir,
      homeDir,
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expect.objectContaining({
        local: { command: 'node' },
      }),
    );
  });

  // 【補足】ホームディレクトリで起動するとワークスペース設定 = ユーザー設定ファイルになるため、
  // project スコープ指定は誤解を招く。--scope user を使うよう例外で案内することを確認する。
  it('rejects project scope when workspace settings resolve to the user file', () => {
    writeJson(path.join(homeDir, '.claude.json'), {
      mcpServers: {
        local: { command: 'node' },
      },
    });

    expect(() =>
      importClaudeMcpServers({
        source: 'claude-code',
        scope: 'project',
        settings: createSettings({ inHome: true }),
        homeDir,
      }),
    ).toThrow('Please use --scope user');
  });

  // 【補足】ここから 3 件は異常系: 壊れた JSON はパースエラーとして報告、BOM（ファイル先頭の U+FEFF）付き UTF-8 は正しく読める、
  // 読めないパス（ファイルの代わりにディレクトリがある）は「存在しない」ではなく読み取りエラーとして報告する。
  it('reports malformed configs without writing settings', () => {
    fs.writeFileSync(path.join(homeDir, '.claude.json'), '{ nope');
    const settings = createSettings();

    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      homeDir,
    });

    expect(result.errors[0]).toContain('Failed to parse');
    expect(result.imported).toEqual([]);
    expect(settings.setValue).not.toHaveBeenCalled();
  });

  it('imports configs saved with a UTF-8 BOM', () => {
    fs.writeFileSync(
      path.join(homeDir, '.claude.json'),
      '\uFEFF' +
        JSON.stringify({ mcpServers: { bomServer: { command: 'node' } } }),
    );

    const settings = createSettings();
    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      homeDir,
    });

    expect(result.errors).toEqual([]);
    expect(result.imported).toEqual([
      { name: 'bomServer', source: 'Claude Code' },
    ]);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      expect.objectContaining({
        bomServer: { command: 'node' },
      }),
    );
  });

  it('reports unreadable config paths instead of treating them as absent', () => {
    fs.mkdirSync(path.join(homeDir, '.claude.json'));
    const settings = createSettings();

    const result = importClaudeMcpServers({
      source: 'claude-code',
      scope: 'user',
      settings,
      homeDir,
    });

    expect(result.errors[0]).toContain('Failed to read');
    expect(result.imported).toEqual([]);
    expect(settings.setValue).not.toHaveBeenCalled();
  });

  // 【補足】設定が 1 つも無い場合でも、確認した 3 つのパスと found=false を返す（利用者に「どこを探したか」を示すため）。
  it('returns checked source paths when no Claude configs exist', () => {
    const sources = loadClaudeMcpSources({
      source: 'all',
      cwd: projectDir,
      homeDir,
      platform: 'darwin',
    });

    expect(sources.map((source) => source.found)).toEqual([
      false,
      false,
      false,
    ]);
    expect(sources.map((source) => source.path)).toEqual([
      path.join(homeDir, '.claude.json'),
      path.join(homeDir, '.claude', 'settings.json'),
      getClaudeDesktopConfigPath(homeDir, 'darwin'),
    ]);
  });
});
