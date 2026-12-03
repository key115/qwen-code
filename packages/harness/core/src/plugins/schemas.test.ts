/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import {
  PluginIdSchema,
  InstalledPluginsFileSchemaV2,
  PluginManifestSchema,
  PluginMarketplaceSchema,
  RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS,
} from './schemas.js';

// 【補足】このファイルの役割: schemas.ts の zod スキーマ（プラグイン関連 JSON の形の定義と検証）のテスト。
// zod の safeParse() は例外を投げずに { success, data/error } を返し、parse() は不正なら例外を投げる。
// Java の Bean Validation に近いが、型定義と検証ルールを 1 か所に書ける点が違う。

// 【補足】プラグイン ID は「プラグイン名@マーケットプレイス名」の形式。英数字と -._ のみ許可され、
// マーケットプレイス名に '/'（GitHub の owner/repo 形式など）は含められない。
describe('PluginIdSchema', () => {
  it('accepts plain plugin@marketplace ids', () => {
    expect(PluginIdSchema.safeParse('my-plugin@my-marketplace').success).toBe(
      true,
    );
  });

  it("rejects marketplace segments containing '/'", () => {
    expect(
      PluginIdSchema.safeParse('claude-mem@thedotmack/claude-mem').success,
    ).toBe(false);
  });

  it('rejects malformed ids', () => {
    expect(PluginIdSchema.safeParse('no-marketplace').success).toBe(false);
    expect(PluginIdSchema.safeParse('@marketplace-only').success).toBe(false);
    expect(PluginIdSchema.safeParse('has space@mp').success).toBe(false);
    expect(PluginIdSchema.safeParse('plugin@/leading-slash').success).toBe(
      false,
    );
    expect(PluginIdSchema.safeParse('plugin@trailing/').success).toBe(false);
  });
});

// 【補足】古いバージョンでは 'claude-mem@thedotmack/claude-mem' のように '/' を含む ID で保存されていた。
// 新規の ID としては拒否するが、保存済みファイル（installed_plugins_v2.json）を読む時だけは受け入れ、
// アップデート後に既存のインストール情報が読めなくなるのを防ぐ。
describe('InstalledPluginsFileSchemaV2 legacy read compatibility', () => {
  it('accepts a source-shaped marketplace alias only in persisted state', () => {
    expect(
      InstalledPluginsFileSchemaV2.safeParse({
        version: 2,
        plugins: {
          'claude-mem@thedotmack/claude-mem': [
            {
              scope: 'user',
              installPath: '/cache/claude-mem',
              version: '1.0.0',
            },
          ],
        },
      }).success,
    ).toBe(true);
  });
});

// 【補足】lspServers・channels は他製品のプラグイン形式にあるフィールドで、本製品では「認識はするが未実装」。
// 不明なフィールドとしてエラーにせず、そのまま保持する（他製品向けプラグインを読み込めるようにするため）。
describe('RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS', () => {
  it('contains lspServers and channels', () => {
    expect(RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS.has('lspServers')).toBe(true);
    expect(RECOGNIZED_BUT_UNIMPLEMENTED_FIELDS.has('channels')).toBe(true);
  });
});

describe('PluginManifestSchema — recognized but unimplemented fields', () => {
  it('accepts and preserves lspServers as unknown shape', () => {
    const parsed = PluginManifestSchema.parse({
      name: 'test-plugin',
      lspServers: { ts: { command: 'tsserver', args: ['--stdio'] } },
    });
    expect(parsed['lspServers']).toEqual({
      ts: { command: 'tsserver', args: ['--stdio'] },
    });
  });

  it('accepts and preserves channels as unknown shape', () => {
    const parsed = PluginManifestSchema.parse({
      name: 'test-plugin',
      channels: [{ server: 'chat-server', displayName: 'Chat' }],
    });
    expect(parsed['channels']).toEqual([
      { server: 'chat-server', displayName: 'Chat' },
    ]);
  });

  it('accepts both fields together', () => {
    const parsed = PluginManifestSchema.parse({
      name: 'test-plugin',
      lspServers: { foo: 'bar' },
      channels: [{ server: 'x' }],
    });
    expect(parsed['lspServers']).toEqual({ foo: 'bar' });
    expect(parsed['channels']).toEqual([{ server: 'x' }]);
  });

  // 【補足】フィールドが無いマニフェストに勝手に値（空オブジェクト等）を補わないことの確認。
  it('accepts manifests without these fields (no false positives)', () => {
    const parsed = PluginManifestSchema.parse({
      name: 'test-plugin',
      version: '1.0.0',
    });
    expect(parsed['lspServers']).toBeUndefined();
    expect(parsed['channels']).toBeUndefined();
  });
});

// 【補足】マーケットプレイスの各プラグインエントリでも同じフィールドが保持されること。
describe('PluginMarketplaceSchema — recognized but unimplemented fields in entries', () => {
  it('accepts marketplace entries containing lspServers and channels', () => {
    const parsed = PluginMarketplaceSchema.parse({
      name: 'test-marketplace',
      owner: { name: 'Test' },
      plugins: [
        {
          name: 'p1',
          source: './p1',
          lspServers: { rust: { command: 'rust-analyzer' } },
          channels: [{ server: 'team-chat' }],
        },
      ],
    });
    const entry = parsed.plugins[0] as Record<string, unknown>;
    expect(entry['lspServers']).toEqual({
      rust: { command: 'rust-analyzer' },
    });
    expect(entry['channels']).toEqual([{ server: 'team-chat' }]);
  });
});

// 【補足】displayName は UI 表示用の任意の名前。マーケットプレイスのエントリはマニフェストの
// フィールドを継承しているため、エントリ側でも displayName が使えることを確認する。
describe('PluginManifestSchema — displayName', () => {
  it('parses displayName as an optional top-level field', () => {
    const parsed = PluginManifestSchema.parse({
      name: 'test-plugin',
      version: '1.0.0',
      displayName: 'Test Plugin',
    });
    expect(parsed.displayName).toBe('Test Plugin');
  });

  it('leaves displayName undefined when not provided', () => {
    const parsed = PluginManifestSchema.parse({
      name: 'test-plugin',
      version: '1.0.0',
    });
    expect(parsed.displayName).toBeUndefined();
  });

  it('surfaces displayName on marketplace entries via inherited fields', () => {
    const parsed = PluginMarketplaceSchema.parse({
      name: 'test-marketplace',
      owner: { name: 'Test' },
      plugins: [
        {
          name: 'p1',
          source: './p1',
          displayName: 'Fancy P1',
        },
      ],
    });
    expect(parsed.plugins[0].displayName).toBe('Fancy P1');
  });
});
