/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsFileSource } from '@qwen-code/resource';
import { expect, it, vi } from 'vitest';
import { loadSettings } from '../test-utils/resolveSettings.js';

// 【補足】このファイルの役割: テスト用ヘルパー ../test-utils/resolveSettings.ts の loadSettings() 自体を
// 検証するテスト。このヘルパーは多数の設定系テストから使われるため、ヘルパーの誤動作が
// 他のテストの結果を静かに歪めないよう、契約（受け付ける入力・読み込みの挙動）をここで固定する。

// 【補足】ヘルパーは差し替え可能なファイルソースとして user だけを受け付ける。project / local を渡したら
// 黙って実ディスクを読むのではなく、即座に例外を投げ、read() も一度も呼ばないことを確認する。
// `sources as never` は型チェックをわざと回避して「型上は渡せない値」を渡すためのキャスト。
it.each(['project', 'local'] as const)('rejects unsupported %s test sources instead of reading disk', (scope) => {
  const read = vi.fn();
  const sources = { [scope]: { path: '/unused/settings.json', read } };
  expect(() => loadSettings('/unused', [], sources as never)).toThrow(
    'loadSettings test helper only supports a user file source',
  );
  expect(read).not.toHaveBeenCalled();
});


// 【補足】独自の user 設定ソースを渡したとき、
//   1. 初回の解決（resolve）でそのソースの read() 結果（model.name = first）が使われ、
//   2. 中身を変えて reload() すると invalidate()（キャッシュ破棄）→ 再 read() で second に変わる
// ことを確認する。ヘルパー内部では SettingsService の user ソースの read/invalidate を
// 渡されたソースのメソッドに付け替えているため、その付け替えが reload 時にも効いているかを見ている。
it('reads and reloads a custom user source before binding the factory root', () => {
  const source = new SettingsFileSource(join(tmpdir(), 'qwen-custom-test-source', 'custom.json'));
  let text = JSON.stringify({ model: { name: 'first' } });
  const read = vi.spyOn(source, 'read').mockImplementation(() => text);
  const invalidate = vi.spyOn(source, 'invalidate');
  try {
    const settings = loadSettings(tmpdir(), ['user'], { user: source });
    expect(settings.user.path).toBe(source.path);
    expect(settings.merged.model.name).toBe('first');
    text = JSON.stringify({ model: { name: 'second' } });
    settings.reload();
    expect(settings.merged.model.name).toBe('second');
    expect(read).toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalled();
  } finally { vi.restoreAllMocks(); }
});
