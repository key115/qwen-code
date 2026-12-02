/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { convertCompatibleExtension } from './extension-converter.js';
import {
  AGENT_PLUGIN_SCHEMA,
  AGENT_PLUGIN_SCHEMA_PREFIX,
} from './agent-plugins-v1/index.js';

// 【補足】このファイルの役割: インストール対象ディレクトリの形式判定と変換を行う
// packages/core/src/extension/extension-converter.ts の convertCompatibleExtension() のうち、
// Agent Plugins v1 形式（ルートの plugin.json）に関わる優先順位を検証する単体テスト。
// convertCompatibleExtension() は packages/core/src/extension/extensionManager.ts（インストール/更新）
// と github.ts（GitHub からの取得）から呼ばれる。戻り値の originSource が後続の読み込み方法を決める。

describe('Agent Plugins extension conversion', () => {
  let pluginRoot: string;

  beforeEach(() => {
    pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugin-'));
  });

  afterEach(() => {
    fs.rmSync(pluginRoot, { recursive: true, force: true });
  });

  // 【補足】対応版スキーマの plugin.json があれば変換せずそのまま採用し（originSource='AgentPlugins'）、
  // plugin.json を書き換えず、qwen-extension.json も生成しないことを確認する。
  it('selects a supported Agent Plugin without converting it', async () => {
    const manifest = JSON.stringify({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: 'portable-plugin',
    });
    fs.writeFileSync(path.join(pluginRoot, 'plugin.json'), manifest);

    await expect(convertCompatibleExtension(pluginRoot)).resolves.toEqual({
      extensionDir: pluginRoot,
      originSource: 'AgentPlugins',
      externalContent: false,
    });
    expect(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8')).toBe(
      manifest,
    );
    expect(fs.existsSync(path.join(pluginRoot, 'qwen-extension.json'))).toBe(
      false,
    );
  });

  // 【補足】未対応バージョン（2.0.0）の Agent Plugins スキーマがあれば、qwen-extension.json が
  // 同居していても Qwen 形式へフォールバックせずエラーにする。作者の意図（新しい仕様で書いた）を
  // 無視して別形式として黙って読み込まないため。
  it('gives an unsupported Agent Plugins schema priority over Qwen format', async () => {
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({
        $schema: `${AGENT_PLUGIN_SCHEMA_PREFIX}2.0.0/plugin.schema.json`,
        name: 'future-plugin',
      }),
    );
    fs.writeFileSync(
      path.join(pluginRoot, 'qwen-extension.json'),
      JSON.stringify({ name: 'qwen-fallback', version: '1.0.0' }),
    );

    await expect(convertCompatibleExtension(pluginRoot)).rejects.toThrow(
      'Unsupported Agent Plugins schema',
    );
  });

  // 【補足】Agent Plugins と無関係な $schema の plugin.json は判定に影響せず、
  // qwen-extension.json によりネイティブ形式（'QwenCode'）として扱われる。
  it('leaves an unrelated plugin.json out of format detection', async () => {
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({ $schema: 'https://example.com/plugin.schema.json' }),
    );
    fs.writeFileSync(
      path.join(pluginRoot, 'qwen-extension.json'),
      JSON.stringify({ name: 'qwen-extension', version: '1.0.0' }),
    );

    await expect(convertCompatibleExtension(pluginRoot)).resolves.toEqual({
      extensionDir: pluginRoot,
      originSource: 'QwenCode',
      externalContent: false,
    });
  });

  // 【補足】プラグイン名を明示指定した場合（Claude マーケットプレイスからの選択）は、ルートに
  // Agent Plugins マニフェストがあっても Claude プラグインとして変換する（originSource='Claude'）。
  // 前半は対応版スキーマ、後半は未対応版スキーマで同じことを確認し、どちらの場合も
  // 変換結果に持ち込まれた plugin.json が削除されている（後段で agent-plugins-v1 と誤判定されない）ことを検証する。
  // 変換結果は一時ディレクトリに作られるため、テスト内で都度削除している。
  it('honors an explicit marketplace selection over a root Agent Plugin manifest', async () => {
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA,
        name: 'root-agent-plugin',
      }),
    );
    fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        name: 'sample-marketplace',
        owner: { name: 'Test Owner', email: 'owner@example.com' },
        plugins: [
          {
            name: 'requested-plugin',
            version: '2.0.0',
            source: './plugin-src',
          },
        ],
      }),
    );
    const selectedRoot = path.join(pluginRoot, 'plugin-src');
    fs.mkdirSync(path.join(selectedRoot, '.claude-plugin'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(selectedRoot, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'requested-plugin', version: '2.0.0' }),
    );
    fs.writeFileSync(
      path.join(selectedRoot, 'plugin.json'),
      JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA,
        name: 'carried-agent-plugin',
      }),
    );

    const selected = await convertCompatibleExtension(
      pluginRoot,
      'requested-plugin',
    );
    expect(selected.originSource).toBe('Claude');
    const selectedConfig = JSON.parse(
      fs.readFileSync(
        path.join(selected.extensionDir, 'qwen-extension.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(selectedConfig['name']).toBe('requested-plugin');
    expect(fs.existsSync(path.join(selected.extensionDir, 'plugin.json'))).toBe(
      false,
    );
    fs.rmSync(selected.extensionDir, { recursive: true, force: true });

    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify({
        $schema: `${AGENT_PLUGIN_SCHEMA_PREFIX}2.0.0/plugin.schema.json`,
        name: 'future-root-agent-plugin',
      }),
    );
    fs.writeFileSync(
      path.join(selectedRoot, 'plugin.json'),
      JSON.stringify({
        $schema: `${AGENT_PLUGIN_SCHEMA_PREFIX}2.0.0/plugin.schema.json`,
        name: 'future-carried-agent-plugin',
      }),
    );
    const selectedWithFutureRoot = await convertCompatibleExtension(
      pluginRoot,
      'requested-plugin',
    );
    expect(selectedWithFutureRoot.originSource).toBe('Claude');
    expect(
      fs.existsSync(
        path.join(selectedWithFutureRoot.extensionDir, 'plugin.json'),
      ),
    ).toBe(false);
    fs.rmSync(selectedWithFutureRoot.extensionDir, {
      recursive: true,
      force: true,
    });
  });
});
