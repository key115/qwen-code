/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_PLUGIN_MCP_SCHEMA,
  loadAgentPluginMcpServers,
  validateAgentPluginStdioRuntimePaths,
} from './mcp.js';

// 【補足】このファイルの役割: Agent Plugins v1 プラグインが同梱する mcp.json を読み込み、
// Qwen Code の MCP サーバー設定（MCPServerConfig）へ変換する
// packages/core/src/extension/agent-plugins-v1/mcp.ts の単体テスト。
// 第三者プラグインが任意のコマンド・URL を指定できるため、検証の中心はセキュリティ:
//   - stdio の command/cwd がプラグインルート（またはデータルート）外へ出ないこと
//   - 外部ホストへの HTTP は HTTPS 強制、危険なヘッダーの除去、予約環境変数の上書き禁止
//   - 変数展開（${PLUGIN_ROOT}/${PLUGIN_DATA}）が 1 回だけで再帰しないこと
// loadAgentPluginMcpServers() は packages/core/src/extension/extensionManager.ts から、
// validateAgentPluginStdioRuntimePaths() は packages/core/src/tools/mcp-client.ts の起動直前に呼ばれる。

// 【補足】streamable-http 形式の mcp.json エントリ（入力）と、変換後の期待値（出力）を作るヘルパー。
// 変換後は httpUrl に URL が入り、agentPluginV1: true が付く。
const http = (url: string) => ({ type: 'streamable-http', url });
const loadedHttp = (httpUrl: string) => ({ httpUrl, agentPluginV1: true });

describe('Agent Plugins v1 MCP', () => {
  let pluginRoot: string;
  let pluginDataRoot: string;

  // 【補足】一時ディレクトリにプラグインルート（bin/server と work/ を含む）を用意する。
  // データルート（PLUGIN_DATA）は別の一時ディレクトリ配下の未作成パス 'data' とし、
  // createDataDir: true のときに作成されるかを検証できるようにしている。
  beforeEach(() => {
    pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugin-'));
    pluginDataRoot = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugin-data-parent-')),
      'data',
    );
    fs.mkdirSync(path.join(pluginRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(pluginRoot, 'work'), { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, 'bin', 'server'), 'server');
  });

  afterEach(() => {
    fs.rmSync(pluginRoot, { recursive: true, force: true });
    fs.rmSync(path.dirname(pluginDataRoot), { recursive: true, force: true });
  });

  // 【補足】$schema 付きの mcp.json を書き出すヘルパー。file で出力先、extra で追加のトップレベル
  // フィールドを指定できる（分割代入の既定値 `= {}` で省略可能にしている）。
  function writeMcp(
    mcpServers: Record<string, unknown>,
    { file = path.join(pluginRoot, 'mcp.json'), extra = {} } = {},
  ): void {
    fs.writeFileSync(
      file,
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers,
        ...extra,
      }),
    );
  }

  // 【補足】テスト対象 loadAgentPluginMcpServers() の呼び出しを短く書くためのラッパー。
  const load = (
    options?: { createDataDir?: boolean },
    dataRoot = pluginDataRoot,
  ) => loadAgentPluginMcpServers(pluginRoot, dataRoot, options);

  // 【補足】正常系と、エントリ単位でのスキップを同時に検証する。
  //   - local（stdio）: './bin/server' が実パス（realpath）に解決され、args/env/cwd の変数が展開され、
  //     env に PLUGIN_ROOT/PLUGIN_DATA が自動で追加される
  //   - remote（HTTP）: Authorization・Content-Type はクライアント管理ヘッダーとして除去される
  //   - unsupported（sse）と invalid（'../escape'）はそのエントリだけ除外され、他は残る
  //   - createDataDir: true でデータディレクトリが作成される
  // realpathSync.native を使うのは、macOS の /tmp → /private/tmp のようなシンボリックリンクを解決した
  // 実パスで比較するため。
  it('maps valid stdio and Streamable HTTP entries independently', async () => {
    const resolvedPluginRoot = fs.realpathSync.native(pluginRoot);
    const resolvedDataRoot = path.join(
      fs.realpathSync.native(path.dirname(pluginDataRoot)),
      path.basename(pluginDataRoot),
    );
    writeMcp({
      local: {
        type: 'stdio',
        command: './bin/server',
        args: ['${PLUGIN_ROOT}/input', '${PLUGIN_DATA}/state'],
        env: { CACHE: '${PLUGIN_DATA}/cache' },
        cwd: '${PLUGIN_ROOT}/work',
      },
      remote: {
        ...http('https://example.com/mcp'),
        headers: {
          'X-Plugin': 'portable',
          Authorization: 'removed',
          'Content-Type': 'removed',
        },
      },
      unsupported: { type: 'sse', url: 'https://example.com/sse' },
      invalid: { type: 'stdio', command: '../escape' },
    });

    const servers = await load({ createDataDir: true });

    expect(Object.keys(servers)).toEqual(['local', 'remote']);
    expect(servers['local']).toMatchObject({
      command: path.join(resolvedPluginRoot, 'bin', 'server'),
      args: [`${resolvedPluginRoot}/input`, `${resolvedDataRoot}/state`],
      cwd: path.join(resolvedPluginRoot, 'work'),
      agentPluginV1: true,
    });
    expect(servers['local']?.env).toMatchObject({
      PLUGIN_ROOT: resolvedPluginRoot,
      PLUGIN_DATA: resolvedDataRoot,
      CACHE: `${resolvedDataRoot}/cache`,
    });
    expect(servers['remote']).toEqual({
      httpUrl: 'https://example.com/mcp',
      headers: { 'X-Plugin': 'portable' },
      agentPluginV1: true,
    });
    expect(fs.statSync(pluginDataRoot).isDirectory()).toBe(true);
  });

  // 【補足】cwd が PLUGIN_DATA 配下を指す場合、そのディレクトリも作成され、起動直前の再検証も通ること。
  // `server!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える）。
  it('creates stdio cwd directories inside PLUGIN_DATA', async () => {
    writeMcp({
      local: {
        type: 'stdio',
        command: './bin/server',
        cwd: '${PLUGIN_DATA}/work',
      },
    });

    const server = (await load({ createDataDir: true }))['local'];

    expect(server).toBeDefined();
    expect(fs.statSync(server!.cwd!).isDirectory()).toBe(true);
    expect(() => validateAgentPluginStdioRuntimePaths(server!)).not.toThrow();
  });

  // 【補足】トップレベルに未知フィールドがあるなど mcp.json 全体が不正なら、全サーバーを無効化（空）する。
  it('disables all MCP on a top-level error', async () => {
    writeMcp({}, { extra: { unknown: true } });
    expect(await load()).toEqual({});
  });

  // 【補足】外部ホストへの平文 http と、予約環境変数 PLUGIN_ROOT の上書きはエントリごと拒否される。
  // ループバック（127.0.0.1）宛ての http はローカル開発用として許可される。
  it('rejects unsafe HTTP endpoints and reserved environment variables', async () => {
    writeMcp({
      insecure: http('http://example.com/mcp'),
      reserved: {
        type: 'stdio',
        command: 'node',
        env: { PLUGIN_ROOT: 'override' },
      },
      loopback: http('http://127.0.0.1:3000/mcp'),
    });
    expect(await load()).toEqual({
      loopback: loadedHttp('http://127.0.0.1:3000/mcp'),
    });
  });

  // 【補足】変数展開が 1 回だけ（single pass）であることを検証する。データルートのパス自体に
  // '${PLUGIN_ROOT}' という文字列が含まれていても、展開後に再展開されずリテラルのまま残る。
  // 未知の変数 ${UNKNOWN} も展開しない。あわせて、'./../escape'・Windows のドライブ相対 'C:escape'・
  // ルート外を指す cwd を持つエントリは除外されることを確認する。
  it('expands variables once and isolates escaping package paths', async () => {
    const resolvedPluginRoot = fs.realpathSync.native(pluginRoot);
    const literalDataRoot = path.join(
      path.dirname(pluginDataRoot),
      '${PLUGIN_ROOT}',
    );
    const resolvedLiteralDataRoot = path.join(
      fs.realpathSync.native(path.dirname(literalDataRoot)),
      path.basename(literalDataRoot),
    );
    writeMcp({
      singlePass: {
        type: 'stdio',
        command: 'node',
        args: ['${PLUGIN_DATA}'],
        env: { LITERAL: '${PLUGIN_ROOT}/${UNKNOWN}' },
        cwd: '${PLUGIN_DATA}/work',
      },
      badCommand: { type: 'stdio', command: './../escape' },
      driveRelativeCommand: { type: 'stdio', command: 'C:escape' },
      badCwd: { type: 'stdio', command: 'node', cwd: './../escape' },
    });

    const servers = await load(undefined, literalDataRoot);

    expect(Object.keys(servers)).toEqual(['singlePass']);
    expect(servers['singlePass']?.args).toEqual([resolvedLiteralDataRoot]);
    expect(servers['singlePass']?.args?.[0]).toContain('${PLUGIN_ROOT}');
    expect(servers['singlePass']?.env?.['LITERAL']).toBe(
      `${resolvedPluginRoot}/${'${UNKNOWN}'}`,
    );
    expect(servers['singlePass']?.cwd).toBe(
      path.join(resolvedLiteralDataRoot, 'work'),
    );
  });

  // 【補足】データディレクトリの親が通常ファイルで mkdir に失敗する状況を作る。
  // その場合は stdio サーバーだけ除外し、データディレクトリ不要の HTTP サーバーは残すことを確認する。
  it('keeps HTTP servers when the stdio data directory cannot be created', async () => {
    const fileParent = path.join(path.dirname(pluginDataRoot), 'file');
    fs.writeFileSync(fileParent, 'not a directory');
    writeMcp({
      local: { type: 'stdio', command: 'node' },
      remote: http('https://example.com/mcp'),
    });

    expect(
      await load({ createDataDir: true }, path.join(fileParent, 'data')),
    ).toEqual({ remote: loadedHttp('https://example.com/mcp') });
  });

  // 【補足】URL とヘッダーの検証をエントリ単位で行うことを確認する。
  //   - URL にユーザー情報（user@）やフラグメント（#）を含むものは拒否
  //   - 大文字小文字違いの重複ヘッダー、改行を含むヘッダー値（ヘッダーインジェクション）は拒否
  //   - IPv6 ループバック [::1] 宛ての http は許可
  it('validates remote URL and headers per entry', async () => {
    writeMcp({
      credentials: http('https://user@example.com/mcp'),
      fragment: http('https://example.com/mcp#fragment'),
      duplicateHeader: {
        ...http('https://example.com/mcp'),
        headers: { 'X-Test': 'one', 'x-test': 'two' },
      },
      invalidHeader: {
        ...http('https://example.com/mcp'),
        headers: { 'X-Test': 'bad\nvalue' },
      },
      ipv6Loopback: http('http://[::1]:3000/mcp'),
    });

    expect(await load()).toEqual({
      ipv6Loopback: loadedHttp('http://[::1]:3000/mcp'),
    });
  });

  // 【補足】プロトタイプ汚染（prototype pollution）対策の検証。サーバー名やヘッダー名が '__proto__' でも
  // オブジェクトのプロトタイプを書き換えず、通常の自身のプロパティ（own property）として保持される。
  // テスト側でも Object.defineProperty で '__proto__' を通常プロパティとして作って入力している。
  it('retains valid prototype-named servers and headers as own fields', async () => {
    const headers: Record<string, unknown> = {};
    Object.defineProperty(headers, '__proto__', {
      value: 'literal',
      enumerable: true,
    });
    const entries: Record<string, unknown> = {};
    Object.defineProperty(entries, '__proto__', {
      value: { ...http('https://example.com/mcp'), headers },
      enumerable: true,
    });
    writeMcp(entries);

    const servers = await load();

    expect(Object.hasOwn(servers, '__proto__')).toBe(true);
    expect(
      Object.hasOwn(servers['__proto__']?.headers ?? {}, '__proto__'),
    ).toBe(true);
  });

  // 【補足】プラグイン内を指すシンボリックリンクの mcp.json は読み込める（Windows ではスキップ）。
  it.runIf(process.platform !== 'win32')(
    'loads an mcp.json symlink contained in the plugin',
    async () => {
      const inside = path.join(pluginRoot, 'inside-mcp.json');
      writeMcp({ local: { type: 'stdio', command: 'node' } }, { file: inside });
      fs.symlinkSync(inside, path.join(pluginRoot, 'mcp.json'));

      expect(await load()).toMatchObject({
        local: { command: 'node', agentPluginV1: true },
      });
    },
  );

  // 【補足】プラグイン外を指すシンボリックリンクの mcp.json は読まず、MCP 全体を無効化する。
  it.runIf(process.platform !== 'win32')(
    'disables MCP when mcp.json is a symlink escape',
    async () => {
      const outside = `${pluginRoot}-outside-mcp.json`;
      writeMcp({}, { file: outside });
      fs.symlinkSync(outside, path.join(pluginRoot, 'mcp.json'));
      expect(await load()).toEqual({});
      fs.rmSync(outside, { force: true });
    },
  );

  // 【補足】TOCTOU（検査時と使用時の差）対策の検証。読み込み時に検証を通った後で bin/server が
  // プラグイン外を指すシンボリックリンクに差し替えられた場合、起動直前の
  // validateAgentPluginStdioRuntimePaths() が再検証して例外を投げることを確認する。
  it.runIf(process.platform !== 'win32')(
    'revalidates linked stdio paths immediately before launch',
    async () => {
      writeMcp({
        local: {
          type: 'stdio',
          command: './bin/server',
          cwd: '${PLUGIN_ROOT}/work',
        },
      });
      const server = (await load({ createDataDir: true }))['local'];
      expect(server).toBeDefined();
      expect(() => validateAgentPluginStdioRuntimePaths(server!)).not.toThrow();

      const outside = `${pluginRoot}-outside-server`;
      fs.writeFileSync(outside, 'outside');
      fs.rmSync(path.join(pluginRoot, 'bin', 'server'));
      fs.symlinkSync(outside, path.join(pluginRoot, 'bin', 'server'));

      expect(() => validateAgentPluginStdioRuntimePaths(server!)).toThrow(
        'outside plugin root',
      );
      fs.rmSync(outside, { force: true });
    },
  );
});
