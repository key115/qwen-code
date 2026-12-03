/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import { Storage, type Config } from '@qwen-code/qwen-code-core';
import { StaticInsightGenerator } from './StaticInsightGenerator.js';

// 【補足】このファイルの役割: StaticInsightGenerator（./StaticInsightGenerator.ts）の単体テスト。
// /insight コマンド（packages/cli/src/ui/commands/insightCommand.ts）から呼ばれる generateStaticInsight() が、
// 出力ディレクトリ作成 → DataProcessor での集計 → TemplateRenderer での HTML 化 → ファイル書き出し、
// という一連の流れを正しいパスで行うかを検証する。実ファイルシステムには一切書き込まない。
//
// 【補足】fs/promises をモジュールごとモックし、mkdir/writeFile などを「呼ばれたか・どんな引数か」だけ
// 記録する偽関数（vi.fn()）に置き換える。Java でいう Mockito の mock() に相当する。

vi.mock('fs/promises', () => ({
  default: {
    mkdir: vi.fn(),
    access: vi.fn(),
    writeFile: vi.fn(),
    unlink: vi.fn(),
    symlink: vi.fn(),
    copyFile: vi.fn(),
  },
}));

describe('StaticInsightGenerator', () => {
  const mockedFs = vi.mocked(fs);
  const mockConfig = {} as Config;

  // 【補足】各テストの前準備:
  // 1. 偽タイマーで現在時刻を 2026-03-05 に固定（出力ファイル名 insight-YYYY-MM-DD.html を予測可能にするため）
  // 2. Storage のランタイム基準ディレクトリをテスト用パスに切り替える（ユーザーの実ディレクトリを汚さない）
  // 3. fs の各関数の戻り値を設定。access/unlink を「not found」で失敗させるのは、
  //    「同名ファイルはまだ無い」「古いシンボリックリンクも無い」という最も単純な状況を再現するため。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-05T12:34:56.000Z'));
    Storage.setRuntimeBaseDir(path.resolve('runtime-output'));
    vi.clearAllMocks();

    mockedFs.mkdir.mockResolvedValue(undefined);
    mockedFs.access.mockRejectedValue(new Error('not found'));
    mockedFs.writeFile.mockResolvedValue(undefined);
    mockedFs.unlink.mockRejectedValue(new Error('not found'));
    mockedFs.symlink.mockResolvedValue(undefined);
    mockedFs.copyFile.mockResolvedValue(undefined);
  });

  // 【補足】グローバルな状態（Storage の基準ディレクトリ・偽タイマー・モック）を元に戻し、他のテストへの影響を防ぐ。
  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('writes insights under runtime output directory', async () => {
    const generator = new StaticInsightGenerator(mockConfig);
    const generateInsights = vi.fn().mockResolvedValue({});
    const renderInsightHTML = vi.fn().mockResolvedValue('<html>ok</html>');

    // 【補足】private フィールド dataProcessor / templateRenderer を偽物に差し替える。
    // TypeScript の private はコンパイル時だけのチェックなので、`as unknown as {...}` で型を付け替えれば
    // テストから代入できる（Java のリフレクションで private フィールドを書き換えるのに近い）。
    // これにより、重いセッション集計や LLM 呼び出しをせずに、オーケストレーション部分だけを検証できる。

    (
      generator as unknown as {
        dataProcessor: { generateInsights: typeof generateInsights };
      }
    ).dataProcessor = { generateInsights };
    (
      generator as unknown as {
        templateRenderer: { renderInsightHTML: typeof renderInsightHTML };
      }
    ).templateRenderer = { renderInsightHTML };

    const projectsDir = path.resolve(
      'workspace',
      'project-a',
      '.qwen',
      'projects',
    );
    const outputDir = path.join(Storage.getRuntimeBaseDir(), 'insights');
    const facetsDir = path.join(outputDir, 'facets');
    const expectedOutputPath = path.join(outputDir, 'insight-2026-03-05.html');

    const outputPath = await generator.generateStaticInsight(projectsDir);

    // 【補足】期待すること: insights/ と facets/（LLM 分析結果のキャッシュ置き場）を作成し、
    // 集計には projectsDir と facetsDir を渡し、生成された HTML を日付入りファイル名で UTF-8 で書き出して、
    // そのパスを返すこと。

    expect(mockedFs.mkdir).toHaveBeenCalledWith(outputDir, { recursive: true });
    expect(mockedFs.mkdir).toHaveBeenCalledWith(facetsDir, { recursive: true });
    expect(generateInsights).toHaveBeenCalledWith(
      projectsDir,
      facetsDir,
      undefined,
    );
    expect(renderInsightHTML).toHaveBeenCalledWith({});
    expect(mockedFs.writeFile).toHaveBeenCalledWith(
      expectedOutputPath,
      '<html>ok</html>',
      'utf-8',
    );
    expect(outputPath).toBe(expectedOutputPath);
  });
});
