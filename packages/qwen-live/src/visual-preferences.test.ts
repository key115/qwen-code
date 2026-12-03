/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { persistScreenDisplayPreference } from './visual-preferences.js';

// 【補足】このファイルの役割: src/visual-preferences.ts の persistScreenDisplayPreference() のテスト。
// この関数はユーザーが映像入力に使う画面（ディスプレイ）を切り替えたとき（daemon.ts から呼ばれる）、
// config.json の visualInput.screenDisplayId だけをアトミック（一時ファイル → rename）に書き換える。
// 実ファイルシステム上の一時ディレクトリを使い、既存設定の保持・壊れた設定の保護・新規作成を検証する。

// 【補足】テストごとに一時ディレクトリを作り、afterEach で削除する。
const directories: string[] = [];
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'qwen-live-display-preference-'));
  directories.push(path);
  return path;
}
afterEach(async () => {
  for (const path of directories.splice(0))
    await rm(path, { recursive: true, force: true });
});

describe('persistScreenDisplayPreference', () => {
  // 【補足】既存 config の他の項目（API キー・言語・visualInput の他フィールド、将来追加の未知フィールド含む）を
  // 保ったまま screenDisplayId だけを追加し、ID は小文字に正規化して返すこと。
  // 保存後のディレクトリに config.json しか無い＝一時ファイルが残っていないことも確認する。
  it('atomically saves only the display selection, preserving config and visual fields', async () => {
    const dataDir = await directory();
    const config = {
      realtimeApiKey: 'fixture',
      language: 'zh-CN',
      visualInput: {
        source: 'camera',
        mode: 'on-demand',
        fps: 2,
        futureField: 1,
      },
    };
    await writeFile(join(dataDir, 'config.json'), JSON.stringify(config));
    const id = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
    expect(persistScreenDisplayPreference(dataDir, id)).toBe(id.toLowerCase());
    expect(
      JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')),
    ).toEqual({
      ...config,
      visualInput: { ...config.visualInput, screenDisplayId: id.toLowerCase() },
    });
    expect(await readdir(dataDir)).toEqual(['config.json']);
  });

  // 【補足】config.json が壊れた JSON なら例外にし、ファイルを上書きしない（ユーザーの手書き設定を失わせない）。
  it('fails without overwriting malformed config', async () => {
    const dataDir = await directory();
    await writeFile(join(dataDir, 'config.json'), '{bad');
    expect(() => persistScreenDisplayPreference(dataDir, 'primary')).toThrow();
    expect(await readFile(join(dataDir, 'config.json'), 'utf8')).toBe('{bad');
  });

  // 【補足】ディスプレイ ID として不正な値（'monitor-2'）は拒否し、config.json が無い状態なら
  // visualInput.screenDisplayId だけを持つ最小の設定ファイルを新規作成する。
  it('creates a minimal config when absent and rejects non-display IDs', async () => {
    const dataDir = await directory();
    expect(() => persistScreenDisplayPreference(dataDir, 'monitor-2')).toThrow(
      'Invalid screen display ID',
    );
    expect(persistScreenDisplayPreference(dataDir, 'primary')).toBe('primary');
    expect(
      JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')),
    ).toEqual({ visualInput: { screenDisplayId: 'primary' } });
  });
});
