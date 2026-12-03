/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: startupWarnings.ts（起動時警告ファイルの読み取り）のユニットテスト。
// 開発ビルド時に scripts/check-build-status.js が OS の一時ディレクトリへ
// `<slug>-dev-startup-warnings.txt` を書き出し、CLI は起動時にそれを 1 回だけ読んで削除し、
// 画面に警告として表示する。ここでは次を検証する:
//   1. 読み取り → 行分割 → 削除の基本動作と、各種失敗時（不在/読み取り失敗/削除失敗）の戻り値
//   2. prefetchStartupWarnings() による先読み（Promise のメモ化）で読み取りが 1 回に抑えられること
// 実ファイルには触れず、node:fs/promises をモックしてファイル操作を差し替えている。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getPrefetchedStartupWarnings,
  getStartupWarnings,
  prefetchStartupWarnings,
  resetPrefetchedStartupWarningsForTesting,
} from './startupWarnings.js';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getErrorMessage } from '@qwen-code/core';

// 【補足】{ spy: true } は「本物の実装を保ったまま全関数をスパイ化する」指定。
// 各テストで vi.mocked(fs.access).mockResolvedValue() のように戻り値だけ差し替えて使う。
// getErrorMessage もモック化し、エラー文言をテスト側で固定できるようにしている。
vi.mock('node:fs/promises', { spy: true });
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    getErrorMessage: vi.fn(),
  };
});

describe('startupWarnings', () => {
  // 【補足】テスト間でモックの戻り値・呼び出し履歴が漏れないよう毎回リセットする。
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】正常系: ファイルが存在すれば内容を改行で分割して返し、読み終えたら削除する。
  // パスは本体と同じ規則（BRAND_CLI_SLUG 環境変数、なければ 'qwen-code'）で組み立てて照合する。
  it('should return warnings from the file and delete it', async () => {
    const mockWarnings = 'Warning 1\nWarning 2';
    vi.mocked(fs.access).mockResolvedValue();
    vi.mocked(fs.readFile).mockResolvedValue(mockWarnings);
    vi.mocked(fs.unlink).mockResolvedValue();

    const warnings = await getStartupWarnings();

    const slug = process.env['BRAND_CLI_SLUG'] || 'qwen-code';
    const warningsPath = join(tmpdir(), `${slug}-dev-startup-warnings.txt`);
    expect(fs.access).toHaveBeenCalledWith(warningsPath);
    expect(fs.readFile).toHaveBeenCalledWith(warningsPath, 'utf-8');
    expect(fs.unlink).toHaveBeenCalledWith(warningsPath);
    expect(warnings).toEqual(['Warning 1', 'Warning 2']);
  });

  // 【補足】ファイル不在（ENOENT）は「警告なし」の通常状態なので、エラーではなく空配列になること。
  it('should return an empty array if the file does not exist', async () => {
    const error = new Error('File not found');
    (error as Error & { code: string }).code = 'ENOENT';
    vi.mocked(fs.access).mockRejectedValue(error);

    const warnings = await getStartupWarnings();

    expect(warnings).toEqual([]);
  });

  // 【補足】ENOENT 以外の失敗（権限エラー等）は握りつぶさず、利用者に見えるよう
  // エラーメッセージ文字列を警告として 1 件返すこと。
  it('should return an error message if reading the file fails', async () => {
    const error = new Error('Permission denied');
    vi.mocked(fs.access).mockRejectedValue(error);
    vi.mocked(getErrorMessage).mockReturnValue('Permission denied');

    const warnings = await getStartupWarnings();

    expect(warnings).toEqual([
      'Error checking/reading warnings file: Permission denied',
    ]);
  });

  // 【補足】削除に失敗しても読めた警告は返し、加えて「一時ファイルを消せなかった」旨を追記すること。
  // 消せないと次回起動時に同じ警告が再表示されるため、利用者に知らせる意味がある。
  it('should return a warning if deleting the file fails', async () => {
    const mockWarnings = 'Warning 1';
    vi.mocked(fs.access).mockResolvedValue();
    vi.mocked(fs.readFile).mockResolvedValue(mockWarnings);
    vi.mocked(fs.unlink).mockRejectedValue(new Error('Permission denied'));

    const warnings = await getStartupWarnings();

    expect(warnings).toEqual([
      'Warning 1',
      'Warning: Could not delete temporary warnings file.',
    ]);
  });
});

// 【補足】先読み（prefetch）機能のテスト。main() が引数解析前に prefetchStartupWarnings() で
// 読み取りを開始し、後で UI 側が getPrefetchedStartupWarnings() で同じ Promise を受け取る設計。
// モジュール内に Promise がキャッシュされるため、毎回 reset 関数でキャッシュも消してから実行する。
describe('startupWarnings prefetch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetPrefetchedStartupWarningsForTesting();
  });

  // 【補足】先読み後に何度取得しても同じ配列（toBe で同一参照）が返り、読み取り・削除は 1 回だけ。
  // 2 回読むと 1 回目で削除済みのため 2 回目は空になってしまう、という不整合を防ぐ意味がある。
  it('memoizes a single read across prefetch and repeated consumers', async () => {
    vi.mocked(fs.access).mockResolvedValue();
    vi.mocked(fs.readFile).mockResolvedValue('Warning 1');
    vi.mocked(fs.unlink).mockResolvedValue();

    prefetchStartupWarnings();
    const first = await getPrefetchedStartupWarnings();
    const second = await getPrefetchedStartupWarnings();

    expect(first).toEqual(['Warning 1']);
    expect(second).toBe(first);
    expect(fs.readFile).toHaveBeenCalledTimes(1);
    expect(fs.unlink).toHaveBeenCalledTimes(1);
  });

  // 【補足】先読みしていなくても getPrefetchedStartupWarnings() 単独で読み取りが始まること（フォールバック）。
  it('starts a fresh read when consumed without a prefetch', async () => {
    const error = new Error('File not found');
    (error as Error & { code: string }).code = 'ENOENT';
    vi.mocked(fs.access).mockRejectedValue(error);

    const warnings = await getPrefetchedStartupWarnings();

    expect(warnings).toEqual([]);
    expect(fs.access).toHaveBeenCalledTimes(1);
  });

  // 【補足】テスト用リセット関数でキャッシュが消え、次の取得で再読み込みされること。
  // mockResolvedValueOnce を 2 回積み、1 回目と 2 回目で異なる内容が返ることで再読み込みを確認する。
  it('reads again after a test reset', async () => {
    vi.mocked(fs.access).mockResolvedValue();
    vi.mocked(fs.readFile).mockResolvedValueOnce('Warning 1');
    vi.mocked(fs.readFile).mockResolvedValueOnce('Warning 2');
    vi.mocked(fs.unlink).mockResolvedValue();

    prefetchStartupWarnings();
    expect(await getPrefetchedStartupWarnings()).toEqual(['Warning 1']);

    resetPrefetchedStartupWarningsForTesting();
    expect(await getPrefetchedStartupWarnings()).toEqual(['Warning 2']);
  });
});
