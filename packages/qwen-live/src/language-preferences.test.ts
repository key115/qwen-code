/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  persistLanguagePreference,
  resolveLiveLanguage,
} from './language-preferences.js';
import { loadConfig } from './config.js';

// 【補足】このファイルの役割: Qwen Live の表示言語設定（language-preferences.ts）のテスト。
// persistLanguagePreference() はデータディレクトリの config.json に language だけを書き足す関数で、
// 「一時ファイルに書いて renameSync で置き換える」アトミック書き込みを行う。
// resolveLiveLanguage() は不正/未指定の値を既定の 'en' に丸める。
// ここでは、既存設定（API キー等）を壊さないこと、権限 0o600、失敗時に元ファイルが残ることを検証する。
// 実ファイルシステム上の一時ディレクトリ（mkdtempSync）を使い、afterEach で削除する。

// 【補足】node:fs を部分モックする。他の関数は本物のままで、renameSync だけを vi.fn で包む
// （既定では本物の renameSync を呼ぶ）。これで特定のテストだけ「rename 失敗」を注入できる。
// vi.mock は import より先に実行される（巻き上げ / hoisting）ため、テスト対象モジュールもこのモックを使う。
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});
const directories: string[] = [];
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'live-language-'));
  directories.push(dir);
  return dir;
}
afterEach(() => {
  vi.mocked(renameSync).mockClear();
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe('Live language preference', () => {
  // 【補足】language を持たない既存の config.json は 'en' として読まれ、
  // persistLanguagePreference で 'zh-CN' を保存すると loadConfig() がそれを読むこと、
  // および未指定値（undefined）は 'en' に解決されることを確認する（旧バージョンからの互換性）。
  it('defaults existing configurations to English and reads an explicit language', () => {
    const dataDir = directory();
    const path = join(dataDir, 'config.json');
    writeFileSync(path, '{"realtimeApiKey":"fixture-key"}');
    expect(loadConfig({ QWEN_LIVE_DATA_DIR: dataDir }).language).toBe('en');
    persistLanguagePreference(dataDir, 'zh-CN');
    expect(loadConfig({ QWEN_LIVE_DATA_DIR: dataDir }).language).toBe('zh-CN');
    expect(resolveLiveLanguage(undefined)).toBe('en');
  });

  // 【補足】language を書き込んでも、API キーや他の設定（未知のキー custom を含む）がそのまま残ること、
  // ファイル権限が 0o600（所有者のみ読み書き。API キーを含むため）であること、
  // 一時ファイルがディレクトリに残っていないこと（config.json だけ）を確認する。
  // Windows は Unix のパーミッションビットを持たないため権限チェックを省く。
  it('atomically merges language without replacing credentials or unrelated preferences', () => {
    const dataDir = directory();
    const path = join(dataDir, 'config.json');
    const raw = {
      realtimeApiKey: 'private-fixture',
      memory: { enabled: false },
      visualInput: { source: 'camera' },
      custom: [1, 2],
    };
    writeFileSync(path, JSON.stringify(raw));
    expect(persistLanguagePreference(dataDir, 'zh-CN')).toBe('zh-CN');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      ...raw,
      language: 'zh-CN',
    });
    if (process.platform !== 'win32')
      expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dataDir)).toEqual(['config.json']);
  });

  // 【補足】2 つの失敗経路を検証する:
  // 1. 不正な言語値（'zh' のような未対応コードや、空文字・null・数値・真偽値）は書き込み前に例外となり、
  //    ファイルは一切変わらない。
  // 2. renameSync が失敗しても（mockImplementationOnce で 1 回だけ例外を投げさせる）、
  //    元の config.json は無傷で、一時ファイルも後始末されて残らない。
  //    アトミック書き込みでないと、書きかけの壊れた設定が残る恐れがあるため重要。
  it('rejects invalid language before writing and preserves config on atomic rename failure', () => {
    const dataDir = directory();
    const path = join(dataDir, 'config.json');
    const raw = '{"realtimeApiKey":"private-fixture","language":"en"}';
    writeFileSync(path, raw);
    for (const value of [undefined, 'zh', '', null, 1, true])
      expect(() => persistLanguagePreference(dataDir, value)).toThrow();
    expect(readFileSync(path, 'utf8')).toBe(raw);
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error('fixture rename failure');
    });
    expect(() => persistLanguagePreference(dataDir, 'zh-CN')).toThrow(
      'fixture rename failure',
    );
    expect(readFileSync(path, 'utf8')).toBe(raw);
    expect(readdirSync(dataDir)).toEqual(['config.json']);
  });
});
