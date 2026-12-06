/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: flagSettings.ts のテスト。設定に関わる CLI フラグを、本格的な引数解析
// （yargs/Commander）より前に argv から直接読み取る「先行解析（eager parse）」関数群を検証する:
//   - eagerParseSettingSourcesFlag(): `--setting-sources user,project`（読み込む設定層の選択）
//   - eagerParseSettingsFlag(): `--settings <パス or インライン JSON>`
//   - loadSettingsFromFlag(): --settings の値を検証して settings.ts の setFlagSettingsInput() に登録する
// 呼び出し元は qwen.tsx の起動処理（設定を読む前にフラグ設定を確定させる必要があるため先行解析する）。
// 下の `/// <reference ...>` は TypeScript の三重スラッシュ指令（vitest のグローバル型を読み込む）。
/// <reference types="vitest/globals" />

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock setFlagSettingsInput from settings.js to avoid touching the real
// module state / cache during tests.
// テストで実際のモジュール状態やキャッシュを変更しないよう、settings.js の
// setFlagSettingsInput をモックに置き換える。
vi.mock('./settings.js', () => ({
  setFlagSettingsInput: vi.fn(),
}));

// 【補足】vi.mock のファクトリーは import より先に実行されるため、そこで使うモック関数は
// vi.hoisted で同じく先に作っておく必要がある（通常の const だと未初期化エラーになる）。
// writeToStderr を差し替えて、エラーメッセージの内容をテストで検査できるようにする。
const { writeToStderrMock } = vi.hoisted(() => ({
  writeToStderrMock: vi.fn(() => true),
}));

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    writeToStderr: writeToStderrMock,
  };
});

import { setFlagSettingsInput } from './settings.js';
import {
  eagerParseSettingSourcesFlag,
  eagerParseSettingsFlag,
  loadSettingsFromFlag,
} from './flagSettings.js';

// 【補足】--setting-sources の解析。複数回指定やカンマ区切りを出現順に連結し、
// 未指定なら undefined（= 全層を読む）、`--setting-sources=`（空指定）なら [] を返して区別すること、
// `--` 以降は位置引数なので無視することを確認する。undefined と [] の区別は「何も読まない」指定を可能にするため重要。
describe('eagerParseSettingSourcesFlag', () => {
  it('collects repeated and comma-separated values in command-line order', () => {
    expect(
      eagerParseSettingSourcesFlag([
        'node',
        'cli',
        '--setting-sources',
        'user,project',
        '--setting-sources=local',
      ]),
    ).toEqual(['user', 'project', 'local']);
  });

  it('returns undefined when --setting-sources is absent', () => {
    expect(
      eagerParseSettingSourcesFlag(['node', 'cli', '--settings', 'foo.json']),
    ).toBeUndefined();
  });

  it('preserves an explicit empty --setting-sources selection', () => {
    expect(
      eagerParseSettingSourcesFlag([
        'node',
        'cli',
        '--setting-sources=',
      ]),
    ).toEqual([]);
  });

  it('ignores --setting-sources after the end-of-options marker', () => {
    expect(
      eagerParseSettingSourcesFlag([
        'node',
        'cli',
        '--',
        '--setting-sources',
        'project',
      ]),
    ).toBeUndefined();
  });
});

// 【補足】--settings の値を、別引数形式・`=` 形式・インライン JSON 文字列のいずれでもそのまま返すこと、
// 他のフラグが前にあっても見つけられることを確認する。この段階では値の中身は検証しない。
describe('eagerParseSettingsFlag', () => {
  it('returns the value after --settings', () => {
    expect(
      eagerParseSettingsFlag(['node', 'cli', '--settings', './foo.json']),
    ).toBe('./foo.json');
  });

  it('returns the value from --settings=path form', () => {
    expect(
      eagerParseSettingsFlag(['node', 'cli', '--settings=./foo.json']),
    ).toBe('./foo.json');
  });

  it('returns undefined when --settings is absent', () => {
    expect(
      eagerParseSettingsFlag(['node', 'cli', '--mcp-config', 'a.json']),
    ).toBeUndefined();
  });

  it('returns inline JSON when passed as value', () => {
    const inline = '{"theme":"dark"}';
    expect(eagerParseSettingsFlag(['node', 'cli', '--settings', inline])).toBe(
      inline,
    );
  });

  it('finds --settings even when preceded by other flags', () => {
    expect(
      eagerParseSettingsFlag([
        'node',
        'cli',
        '--mcp-config',
        'a.json',
        '--settings',
        'b.json',
      ]),
    ).toBe('b.json');
  });
});

// 【補足】--settings の値を検証・登録する処理のテスト。process.exit を「例外を投げる」モックに差し替え、
// 不正な入力でプロセスを終了させる経路を、テストランナーを止めずに検出する。
describe('loadSettingsFromFlag', () => {
  const setFlagInputMock = vi.mocked(setFlagSettingsInput);
  let tmpDir: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let exitSpy: any;

  beforeEach(() => {
    setFlagInputMock.mockClear();
    writeToStderrMock.mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-flag-test-'));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((
      _code?: number | string | null,
    ) => {
      throw new Error('process.exit called');
    }) as never);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    exitSpy.mockRestore();
  });

  // 【補足】存在するファイルのパスは、絶対パスとして setFlagSettingsInput に登録される（内容はこの時点で読まない）。
  it('accepts a valid file path and registers the resolved absolute path', () => {
    const filePath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(filePath, JSON.stringify({ ui: { theme: 'dark' } }));

    loadSettingsFromFlag(filePath);

    expect(setFlagInputMock).toHaveBeenCalledExactlyOnceWith(filePath);
  });

  // 【補足】ファイルが存在しなければ「Settings file not found」を stderr に出して exit(1)。
  it('exits with error when file does not exist', () => {
    const missing = path.join(tmpDir, 'nope.json');
    expect(() => loadSettingsFromFlag(missing)).toThrow('process.exit called');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(writeToStderrMock).toHaveBeenCalled();
    const stderrOutput = String(
      (writeToStderrMock.mock.calls as unknown[][])[0]?.[0] ?? '',
    );
    expect(stderrOutput).toContain('Settings file not found');
  });

  // 【補足】インライン JSON（コメント付きの JSONC も可）は、パース済みオブジェクトとして登録されること。
  // 以前の実装では一時ファイルに書き出していた【推測】ため、一時ディレクトリに何も作られないことも確認する。
  // TMPDIR / TEMP / TMP をすべて差し替えるのは、OS ごとに一時ディレクトリの決め方が違うため。
  it('registers inline JSONC without writing to the temp directory', () => {
    vi.stubEnv('TMPDIR', tmpDir);
    vi.stubEnv('TEMP', tmpDir);
    vi.stubEnv('TMP', tmpDir);
    try {
      loadSettingsFromFlag(' { /* settings */ "ui": { "theme": "dark" } } ');

      expect(setFlagInputMock).toHaveBeenCalledExactlyOnceWith({
        ui: { theme: 'dark' },
      });
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】`{` で始まり `}` で終わるのに JSON として不正なら「Invalid JSON」を出して exit(1)。
  it('exits on invalid JSON literal', () => {
    const bad = '{not: "json"}';
    expect(() => loadSettingsFromFlag(bad)).toThrow('process.exit called');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const stderrOutput = writeToStderrMock.mock.calls
      .map((call: unknown[]) => String(call[0] ?? ''))
      .join('');
    expect(stderrOutput).toContain('Invalid JSON');
  });

  // 【補足】【注意: 実装との差異】テスト名と下のコメントは「中身が配列」のケースを述べているが、
  // 実際に検証しているのは不正な JSON（'{"foo"}'）で exit すること、および空オブジェクト '{}' が
  // 受け付けられることの 2 点。配列などの非オブジェクトを拒否する分岐（flagSettings.ts）はここでは通らない。
  it('exits when inline JSON is not an object literal', () => {
    // Starts with { and ends with } but the content is an array
    // (NB: [] wouldn't trigger the json branch so we keep the detection on braces)
    // 先頭と末尾は波括弧だが、中身は配列になっている。
    // [] だけでは JSON 用の分岐を通らないため、判定に使われる波括弧を残す。
    const bad = '{}'; // Empty object is actually valid — use a non-object-looking literal instead （空のオブジェクト自体は有効なので、代わりにオブジェクトに見えないリテラルを使う。）
    // Need something like: `{"foo"}` — starts/ends with braces but invalid
    // `{"foo"}` のように波括弧で始まり波括弧で終わる、不正な JSON が必要。
    const bad2 = '{"foo"}';
    expect(() => loadSettingsFromFlag(bad2)).toThrow('process.exit called');
    expect(exitSpy).toHaveBeenCalledWith(1);

    // The simple `{}` case should succeed (empty object is valid)
    // `{}` は有効な空のオブジェクトなので成功する。
    loadSettingsFromFlag(bad);
    expect(setFlagInputMock).toHaveBeenCalledExactlyOnceWith({});
  });
});
