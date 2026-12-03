/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: truncation.ts の出力保存処理が「共有の出力ディレクトリ」で
// シンボリックリンク（symlink）攻撃を受けても、無関係なファイルを書き換えないことを確認するセキュリティテスト。
// 実行環境（サンドボックスのワーカー等）と共有する outputDirectory では、相手側がファイルを
// 別ファイルへの symlink に差し替える可能性がある。差し替えられたリンクを辿って書き込むと
// marker ファイル（= 被害を受けうる任意のファイルの代役）が上書きされてしまう。
// 対象の経路は 3 つ:
//   - primary : persistAndTruncateToolResult() の通常保存（atomicWriteFile 経由）
//   - fallback: 通常保存が失敗し truncateAndSaveToFile() で `.output` に保存する経路
//   - direct  : truncateToolOutput() から直接 `.output` に保存する経路
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import {
  persistAndTruncateToolResult,
  truncateToolOutput,
} from './truncation.js';

// 【補足】モックの意図:
// - atomicWriteFile をモック化し、テストごとに「書き込み直後に一時ファイルを marker への symlink に
//   すり替える」攻撃を再現できるようにする。
// - fs.writeFile は本物の実装をラップした vi.fn にして、`.output` 書き込み直前に symlink を仕込めるようにする。
// - テレメトリのロガーは副作用を避けるため空のモックにする。

vi.mock('../utils/atomicFileWrite.js');
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});
vi.mock('../telemetry/loggers.js', () => ({ logToolOutputTruncated: vi.fn() }));

// 【補足】Windows では symlink 作成に権限が要り、パーミッション（mode）の意味も異なるのでスキップする。
describe.skipIf(process.platform === 'win32')(
  'shared output persistence',
  () => {
    // 【補足】各テスト前にモックを初期化し、writeFile を本物の実装に戻す（前のテストのすり替えを持ち越さない）。
    beforeEach(async () => {
      vi.resetAllMocks();
      const actual = await vi.importActual<typeof fs>('node:fs/promises');
      vi.mocked(fs.writeFile).mockImplementation(actual.writeFile);
    });
    afterEach(() => vi.restoreAllMocks());

    // 【補足】it.each で 3 経路それぞれについて同じ検証を行う（JUnit の @ParameterizedTest に相当）。
    // 検証内容: 保存処理の後も marker の中身（'unchanged'）とパーミッション（0o640）が変わっていないこと。
    it.each(['primary', 'fallback', 'direct'] as const)(
      'does not alter another file when a shared %s entry is replaced',
      async (route) => {
        const root = await fs.mkdtemp(join(tmpdir(), 'qwen-output-entry-'));
        const outputDirectory = join(root, 'output');
        const marker = join(root, 'marker');
        await fs.mkdir(outputDirectory);
        await fs.writeFile(marker, 'unchanged');
        await fs.chmod(marker, 0o640);
        const realFs = await vi.importActual<typeof fs>('node:fs/promises');
        const actual = await vi.importActual<
          typeof import('../utils/atomicFileWrite.js')
        >('../utils/atomicFileWrite.js');
        // 【補足】本物の atomicWriteFile を使いつつ、内部の writeFile を差し替える。一時ファイルを書いた直後に
        // それを削除して marker への symlink に置き換え、「書き込みとリネームの間に攻撃者が割り込む」状況を作る。
        vi.mocked(atomicWriteFile).mockImplementation(
          (file, content, options) =>
            actual.atomicWriteFile(file, content, options, {
              writeFile: async (temporaryFile, data, writeOptions) => {
                await realFs.writeFile(temporaryFile, data, writeOptions);
                await realFs.unlink(String(temporaryFile));
                await realFs.symlink(marker, String(temporaryFile));
              },
            }),
        );
        // 【補足】fallback 経路: 保存先 call.txt をあらかじめ marker への symlink にしておき、
        // さらに最初の atomicWriteFile を失敗させてフォールバック保存へ進ませる。
        if (route === 'fallback') {
          await fs.symlink(marker, join(outputDirectory, 'call.txt'));
          vi.mocked(atomicWriteFile).mockRejectedValueOnce(
            new Error('primary'),
          );
        }
        // 【補足】fallback/direct 経路: `.output` ファイルの書き込み直前に、そのパスへ marker への symlink を仕込む。
        // 実装が symlink を辿らない（新規作成のみ 'wx' 等）なら書き込みは失敗し、marker は守られる。
        if (route !== 'primary') {
          vi.mocked(fs.writeFile).mockImplementation(
            async (file, data, options) => {
              if (String(file).endsWith('.output')) {
                await realFs.symlink(marker, String(file));
              }
              await realFs.writeFile(file, data, options);
            },
          );
        }
        // 【補足】Config は必要なメソッドだけを持つ最小のスタブ。出力ディレクトリを返すことで「共有ディレクトリ」経路に入る。
        // 閾値 100 文字に対して 10,000 文字の内容を渡し、必ず切り詰め＋保存が走るようにする。
        const trackToolResultBytes = vi.fn();
        const config = {
          getExecutionEnvironment: () => ({ outputDirectory }),
          getToolResultBytesWritten: () => 0,
          trackToolResultBytes,
          getTruncateToolOutputThreshold: () => 100,
          getTruncateToolOutputLines: () => 100,
        } as unknown as Config;
        try {
          const content = 'x'.repeat(10_000);
          const result =
            route === 'direct'
              ? await truncateToolOutput(config, 'glob', content)
              : await persistAndTruncateToolResult(
                  'call',
                  'glob',
                  content,
                  config,
                );
          expect(await fs.readFile(marker, 'utf8')).toBe('unchanged');
          expect((await fs.stat(marker)).mode & 0o777).toBe(0o640);
          // 【補足】primary は攻撃を受けても全文を正しく保存できる。それ以外は保存を諦めて
          // 「Could not save full output」の注記付きプレビューを返し、ファイルパスは返さない。
          if (route === 'primary') {
            expect(await fs.readFile(result.outputFile!, 'utf8')).toBe(content);
          } else {
            expect(result.outputFile).toBeUndefined();
            expect(result.content).toContain('Could not save full output');
            // 【補足】fallback では、先に予約したセッション予算（+10,000 バイト）が失敗時に巻き戻される（-10,000）ことも確認する。
            if (route === 'fallback') {
              expect(trackToolResultBytes.mock.calls).toEqual([
                [10_000],
                [-10_000],
              ]);
            }
          }
        } finally {
          vi.restoreAllMocks();
          await fs.rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);
