/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type MockInstance,
} from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { quarantineCorruptFile } from './corruptFile.js';

// 【補足】このファイルの役割: 壊れた拡張状態ファイルを `<パス>.corrupted` へ退避する
// packages/core/src/extension/corruptFile.ts の quarantineCorruptFile() の単体テスト。
// 本番では packages/core/src/extension/extensionPreferences.ts と sourceRegistry.ts が
// JSON パース失敗時に呼び、空のデフォルト値で上書きされてユーザーデータが消えるのを防ぐ。

describe('quarantineCorruptFile', () => {
  let testDir: string;
  let stderrSpy: MockInstance<(...args: unknown[]) => unknown>;

  // 【補足】一時ディレクトリを作り、process.stderr.write をスパイ（spy）して出力を抑止しつつ
  // 呼び出し内容を検証できるようにする。spyOn の戻り値の型が汎用の MockInstance と合わないため
  // `as unknown as` で型を変換している。
  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corrupt-file-'));
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true) as unknown as MockInstance<
      (...args: unknown[]) => unknown
    >;
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  // 【補足】正常系: 元ファイルが消え、同じ内容が .corrupted に残り、stderr に退避の通知が出ること。
  it('renames the file aside to ${path}.corrupted, preserving its bytes', () => {
    const filePath = path.join(testDir, 'prefs.json');
    fs.writeFileSync(filePath, '{ broken json', 'utf-8');

    quarantineCorruptFile(filePath);

    // Original is gone; the bytes are preserved in the .corrupted sibling.
    // 元ファイルは消え、内容はそのまま隣の .corrupted ファイルに保存されている。
    expect(fs.existsSync(filePath)).toBe(false);
    const quarantined = `${filePath}.corrupted`;
    expect(fs.existsSync(quarantined)).toBe(true);
    expect(fs.readFileSync(quarantined, 'utf-8')).toBe('{ broken json');
    // The quarantine event is surfaced on stderr (debug log is gated off).
    // 退避したことは stderr に出力される（デバッグログは既定で無効なため）。
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('moved aside'),
    );
  });

  // 【補足】異常系: リネームに失敗しても例外を呼び出し元へ伝播させない（ベストエフォート）こと。
  it('does not throw when the file cannot be moved aside', () => {
    // Renaming a non-existent file throws ENOENT inside the helper; it must be
    // swallowed (best-effort) and reported on stderr rather than propagated.
    //
    // 日本語
    // 存在しないファイルのリネームはヘルパー内部で ENOENT を投げるが、それは握りつぶし
    // （ベストエフォート）、呼び出し元へ伝播させずに stderr へ報告しなければならない。
    const missing = path.join(testDir, 'does-not-exist.json');

    expect(() => quarantineCorruptFile(missing)).not.toThrow();
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not be moved aside'),
    );
  });
});
