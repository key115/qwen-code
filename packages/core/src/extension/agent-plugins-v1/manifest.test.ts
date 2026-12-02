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
  AGENT_PLUGIN_SCHEMA,
  getAgentPluginSchemaStatus,
  loadAgentPluginManifest,
} from './manifest.js';

// 【補足】このファイルの役割: Agent Plugins v1 仕様のルートマニフェスト（plugin.json）を扱う
// packages/core/src/extension/agent-plugins-v1/manifest.ts の単体テスト。
//   - getAgentPluginSchemaStatus(): plugin.json の $schema から 'supported' / 'unsupported' / 'unrelated' を判定
//   - loadAgentPluginManifest(): 検証して Qwen Code の拡張設定（name/version/displayName/description）へ変換
// これらは packages/core/src/extension/extensionManager.ts の loadExtensionManifest() や
// extension-converter.ts から呼ばれ、拡張の形式判定・読み込みに使われる。
// 各テストは一時ディレクトリ（os.tmpdir() 配下）に plugin.json を実際に書き出して検証する。

describe('Agent Plugins v1 manifest', () => {
  let pluginRoot: string;

  // 【補足】テストごとに空の一時ディレクトリをプラグインルートとして作成し、afterEach で削除する。
  beforeEach(() => {
    pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugin-'));
  });

  afterEach(() => {
    fs.rmSync(pluginRoot, { recursive: true, force: true });
  });

  // 【補足】version が空白だけなら既定値 '1.0.0' になること、description が trim されること、
  // displayName が name で補われること、未知フィールド（unknown）や extensions は無視されること
  // （エラーにならない）を確認する。
  it('maps portable metadata without requiring a version', () => {
    writeManifest({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: 'portable.tools',
      version: '  ',
      description: '  Portable tools  ',
      unknown: true,
      extensions: { 'com.example': 'ignored' },
    });

    expect(getAgentPluginSchemaStatus(pluginRoot)).toBe('supported');
    expect(loadAgentPluginManifest(pluginRoot)).toEqual({
      name: 'portable.tools',
      version: '1.0.0',
      displayName: 'portable.tools',
      description: 'Portable tools',
    });
  });

  // 【補足】agent-plugins.org の別バージョン（2.0.0）のスキーマは 'unsupported' で、読み込むと例外。
  // 無関係な URL の $schema は 'unrelated'（Agent Plugin ではない＝他の形式として扱う）になる。
  it('distinguishes unsupported and unrelated schemas', () => {
    writeManifest({
      $schema: 'https://agent-plugins.org/schemas/2.0.0/plugin.schema.json',
      name: 'future-plugin',
    });
    expect(getAgentPluginSchemaStatus(pluginRoot)).toBe('unsupported');
    expect(() => loadAgentPluginManifest(pluginRoot)).toThrow(
      'Unsupported Agent Plugins schema',
    );

    writeManifest({ $schema: 'https://example.com/plugin.schema.json' });
    expect(getAgentPluginSchemaStatus(pluginRoot)).toBe('unrelated');
  });

  // 【補足】Windows のエディタ等が付ける先頭の BOM（\uFEFF）があっても JSON.parse が失敗しないよう
  // 除去してから読むことを確認する。
  it('reads a root manifest saved with a UTF-8 BOM', () => {
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      '\uFEFF' +
        JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'portable' }),
    );

    expect(getAgentPluginSchemaStatus(pluginRoot)).toBe('supported');
    expect(loadAgentPluginManifest(pluginRoot)).toMatchObject({
      name: 'portable',
    });
  });

  // 【補足】plugin.json がディレクトリ（通常ファイルではない）なら Agent Plugin とみなさない。
  it('does not read a non-regular root manifest', () => {
    fs.mkdirSync(path.join(pluginRoot, 'plugin.json'));

    expect(getAgentPluginSchemaStatus(pluginRoot)).toBe('unrelated');
  });

  // 【補足】name の命名規則違反（大文字）や keywords の要素型違反（数値混入）は例外になる。
  // 未知フィールドは無視するが、既知フィールドの型・形式は厳密に検証する方針。
  it('rejects invalid portable fields', () => {
    writeManifest({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: 'UPPERCASE',
    });
    expect(() => loadAgentPluginManifest(pluginRoot)).toThrow(
      'Agent Plugins name',
    );

    writeManifest({
      $schema: AGENT_PLUGIN_SCHEMA,
      name: 'portable',
      keywords: ['valid', 1],
    });
    expect(() => loadAgentPluginManifest(pluginRoot)).toThrow('keywords');
  });

  // 【補足】シンボリックリンク作成に権限が要る Windows ではスキップ（it.runIf）。
  // リンク先がプラグインルート内に収まっていれば plugin.json がシンボリックリンクでも読み込める。
  it.runIf(process.platform !== 'win32')(
    'loads a root manifest symlink contained in the plugin',
    () => {
      const inside = path.join(pluginRoot, 'inside-plugin.json');
      fs.writeFileSync(
        inside,
        JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'portable' }),
      );
      fs.symlinkSync(inside, path.join(pluginRoot, 'plugin.json'));

      expect(loadAgentPluginManifest(pluginRoot)).toMatchObject({
        name: 'portable',
        version: '1.0.0',
      });
    },
  );

  // 【補足】セキュリティ上の検証: プラグイン外のファイルを指すシンボリックリンクは読み込みを拒否する
  // （'outside plugin root'）。一方、形式判定（getAgentPluginSchemaStatus）は解決に失敗した場合に
  // 'supported' を返し、後段の読み込みで明示的なエラーを出させる設計になっている。
  it.runIf(process.platform !== 'win32')(
    'rejects a root manifest symlink that escapes the plugin',
    () => {
      const outside = `${pluginRoot}-outside.json`;
      fs.writeFileSync(
        outside,
        JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'portable' }),
      );
      fs.symlinkSync(outside, path.join(pluginRoot, 'plugin.json'));
      expect(getAgentPluginSchemaStatus(pluginRoot)).toBe('supported');
      expect(() => loadAgentPluginManifest(pluginRoot)).toThrow(
        'outside plugin root',
      );
      fs.rmSync(outside, { force: true });
    },
  );

  // 【補足】任意の値を JSON にしてプラグインルートの plugin.json に書き出すヘルパー。
  function writeManifest(value: unknown): void {
    fs.writeFileSync(
      path.join(pluginRoot, 'plugin.json'),
      JSON.stringify(value),
    );
  }
});
