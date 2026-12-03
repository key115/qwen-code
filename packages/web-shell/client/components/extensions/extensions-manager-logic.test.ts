// 【補足】このファイルの役割: 拡張機能管理画面（ExtensionsManagerPage.tsx）の UI から切り出した純粋ロジック
// extensions-manager-logic.ts の単体テスト（DOM 不要）。検索フィルタ filterExtensions と、
// 一覧更新後も選択中の拡張名を維持してよいか判定する preserveSelectedExtensionName を検証する。
import { describe, expect, it } from 'vitest';
import type { DaemonExtensionEntry } from '@qwen-code/sdk/daemon';
import {
  filterExtensions,
  preserveSelectedExtensionName,
} from './extensions-manager-logic';

// 【補足】テスト用の拡張エントリ（DaemonExtensionEntry 型）を名前・表示名・説明から組み立てるファクトリ。
// `displayName?: string` の `?` は省略可能な引数（未指定なら undefined）。
function extension(
  name: string,
  displayName?: string,
  description?: string,
): DaemonExtensionEntry {
  return {
    kind: 'extension',
    id: name,
    name,
    displayName,
    description,
    version: '1.0.0',
    isActive: true,
    path: `/tmp/${name}`,
    capabilities: {
      mcpServerCount: 0,
      skillCount: 0,
      agentCount: 0,
      hookCount: 0,
      commandCount: 0,
      contextFileCount: 0,
      channelCount: 0,
      hasSettings: false,
    },
  };
}

describe('extensions manager logic', () => {
  const extensions = [
    extension('gsd-core', 'GSD Core', 'Spec-driven development'),
    extension('browser-tools', 'Browser Tools', 'Browser automation'),
  ];

  // 【補足】検索語が名前・表示名・説明のいずれかに含まれていればヒットすることを検証。
  it('filters by name, display name, and description', () => {
    expect(filterExtensions(extensions, 'gsd-core')).toEqual([extensions[0]]);
    expect(filterExtensions(extensions, 'Core')).toEqual([extensions[0]]);
    expect(filterExtensions(extensions, 'automation')).toEqual([extensions[1]]);
  });

  // 【補足】検索語が空なら全件を返すことを検証。
  it('returns all extensions for an empty query', () => {
    expect(filterExtensions(extensions, '')).toEqual(extensions);
  });

  // 【補足】選択中の拡張がまだインストールされていれば名前を維持し、削除済み・未選択なら null を返すことを検証
  // （アンインストール後に存在しない詳細画面を表示し続けないため）。
  it('keeps a selected extension only while it remains installed', () => {
    expect(preserveSelectedExtensionName('gsd-core', extensions)).toBe(
      'gsd-core',
    );
    expect(preserveSelectedExtensionName('removed', extensions)).toBeNull();
    expect(preserveSelectedExtensionName(null, extensions)).toBeNull();
  });
});
