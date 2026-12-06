/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp/projectMcpJson.ts のテスト。プロジェクト直下の .mcp.json
// （プロジェクト共有の MCP サーバー定義ファイル）の読み込み・キャッシュ・書き込みを検証する。
// loadProjectMcpJson() には任意で validator（製品ごとの検証ポリシー）を渡せ、検証に失敗した
// サーバーを除外した「製品向けビュー」を返す。未検証の「生（raw）ビュー」とはキャッシュが別管理になっている。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearProjectMcpJsonCache,
  loadProjectMcpJson,
  writeProjectMcpJson,
} from './projectMcpJson.js';

// 【補足】キャッシュはモジュール内の状態なので、各テスト後に clearProjectMcpJsonCache() で必ず消す。
describe('project MCP configuration', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'project-mcp-vpc-'));
  });

  afterEach(() => {
    clearProjectMcpJsonCache();
    rmSync(directory, { recursive: true, force: true });
  });

  // 【補足】1 回読んだ内容はキャッシュされ、ファイルを外部から書き換えても clearProjectMcpJsonCache() するまで
  // 古い内容を返すこと（毎回ディスクを読まないための仕組み）。validator なしでは不正な定義もそのまま返る。
  it('caches raw server configuration until invalidated', () => {
    const ordinary = { command: 'node', args: ['server.js'] };
    const invalid = {
      url: 'https://provider.example/mcp',
      description: 'reject',
    };
    writeFileSync(
      join(directory, '.mcp.json'),
      JSON.stringify({ mcpServers: { ordinary, invalid } }),
    );
    expect(loadProjectMcpJson(directory)).toEqual({ ordinary, invalid });
    writeFileSync(
      join(directory, '.mcp.json'),
      JSON.stringify({ mcpServers: { ordinary } }),
    );
    expect(loadProjectMcpJson(directory)).toEqual({ ordinary, invalid });
    clearProjectMcpJsonCache();
    expect(loadProjectMcpJson(directory)).toEqual({ ordinary });
  });

  // 【補足】validator 付きの読み込みは検証に失敗した 'invalid' を除外するが、それが raw ビューのキャッシュを
  // 汚さないこと。writeProjectMcpJson() で書き込むと両方のキャッシュが無効化され、新しい内容が反映されること。
  it('keeps raw and product views independent and invalidates both on writes', () => {
    const ordinary = { command: 'node' };
    const invalid = {
      url: 'https://provider.example/mcp',
      description: 'reject',
    };
    writeProjectMcpJson(directory, { ordinary, invalid });
    const validator = {
      validateServerConfig(config: { description?: string }) {
        if (config.description === 'reject')
          throw new Error('invalid product endpoint');
      },
    };
    expect(loadProjectMcpJson(directory)).toEqual({ ordinary, invalid });
    expect(loadProjectMcpJson(directory, validator)).toEqual({ ordinary });
    expect(loadProjectMcpJson(directory)).toHaveProperty('invalid');
    writeProjectMcpJson(directory, { invalid });
    expect(loadProjectMcpJson(directory, validator)).toEqual({});
    expect(loadProjectMcpJson(directory)).toEqual({ invalid });
  });

  // 【補足】validator（ポリシー）ごとに結果を別々にキャッシュすること。拒否ポリシーの結果が、
  // 受理ポリシーや raw ビューの結果で上書きされない（逆も同様）ことを確認する。
  it('does not let one product policy replace another policy or its cached result', () => {
    writeProjectMcpJson(directory, { server: { command: 'node' } });
    const reject = {
      validateServerConfig() {
        throw new Error('rejected');
      },
    };
    const accept = { validateServerConfig() {} };
    expect(loadProjectMcpJson(directory, reject)).toEqual({});
    expect(loadProjectMcpJson(directory, accept)).toHaveProperty('server');
    expect(loadProjectMcpJson(directory, reject)).toEqual({});
    expect(loadProjectMcpJson(directory)).toHaveProperty('server');
  });


});
