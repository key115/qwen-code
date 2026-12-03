/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RipGrepTool } from './ripGrep.js';
import { GlobTool } from './glob.js';
import {
  runWithCwdOverride,
  setCwd,
  resetForTest as resetShellCwd,
} from '../utils/Shell.js';
import type { Config } from '../config/config.js';
import { setTestSessionPermission } from '../test-utils/config.js';
import { PermissionModes, rulesForToolName } from '../permissions/manager/decision/index.js';
import { createGlobToolChecker } from './tool-checkers/checkers/glob-checker.js';

// 【補足】このファイルの役割: 検索系ツール RipGrepTool（Grep、内部で ripgrep = rg を起動）と
// GlobTool（ファイル名パターン検索）の「実行時の約束事（契約）」を、実際の rg プロセスと
// 一時ディレクトリ上の実ファイルで検証する統合寄りのテスト。ファイル名の parity は
// 「2 つのツールの振る舞いを揃える」ことを指すと思われる【推測】。
// 主な観点: 権限チェック済みのルートを使うこと / ページング（head_limit・offset）/
// エージェントごとの作業ディレクトリ（CWD）の分離 / 不正な正規表現などのエラー報告 /
// 特殊なファイル名の保持 / Read 拒否ルールでの事前フィルタ。
// runWithCwdOverride は AsyncLocalStorage（非同期処理の流れごとに値を持てる仕組み。Java の
// ThreadLocal に近い）で「この非同期処理の中だけの CWD」を設定する utils/Shell.ts の関数。

// Exercise the actual rg protocol and process exit codes, not canned search results.
// （用意済みの検索結果ではなく、実際の rg の出力プロトコルとプロセス終了コードで動作を確かめる）
describe('search tool execution contracts', () => {
  let root: string;
  let config: Config;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'search-contract-'));
    resetShellCwd(root);
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src/a.ts'), 'needle one\nneedle two\n');
    await writeFile(path.join(root, 'src/b.ts'), 'needle three\n');
    // 【補足】ワークスペースのディレクトリに存在しないパス '/not-a-search-root' を混ぜ、
    // 既定の検索対象が全ワークスペースではなく現在の CWD であることを間接的に確かめている【推測】。
    config = {
      getTargetDir: () => root,
      getWorkspaceContext: () => ({
        getDirectories: () => [root, '/not-a-search-root'],
      }),
      getDebugMode: () => false,
      getCustomExcludes: () => [],
    } as unknown as Config;
  });
  afterEach(async () => {
    resetShellCwd();
    await rm(root, { recursive: true, force: true });
  });
  const signal = () => new AbortController().signal;

  // Windows does not support the two distinct directory names used by this fixture.
  // （このテストで使う 2 つの異なるディレクトリ名（末尾空白の有無だけが違う）を Windows は扱えない）
  // 【補足】"src" と "src "（末尾に空白）という別ディレクトリを作る。権限チェッカーが末尾空白を
  // 削って "src" として許可したのに、実行時は "src " を検索してしまうと、許可していない場所を
  // 読めてしまう（権限チェックのすり抜け）。実行時も権限チェックと同じルートを使うことを確認する。
  it.skipIf(process.platform === 'win32')(
    'uses the permission-checked root when an absolute glob directory ends in whitespace',
    async () => {
      const allowed = path.join(root, 'src');
      const outside = allowed + ' ';
      await mkdir(outside);
      await writeFile(path.join(allowed, 'allowed.match'), 'allowed');
      await writeFile(path.join(outside, 'outside.match'), 'outside');
      const input = { pattern: `${outside}/*.match`, path: `${outside}/` };
      const rules = { allow: {}, deny: {}, ask: {} };
      const decision = await createGlobToolChecker(() => allowed).check(input, {
        mode: PermissionModes.Default,
        rules,
        cwd: allowed,
        additionalDirectories: [],
        rulesForTool: rulesForToolName(rules, 'Glob'),
        toolUseId: 'glob-whitespace',
      });
      expect(decision.kind).toBe('allow');
      const result = await new GlobTool(config).build(input).execute(signal());
      expect(result.error).toBeUndefined();
      expect(result.toolUseResult).toMatchObject({
        filenames: ['src/allowed.match'],
      });
    },
  );

  // 【補足】15 万行にまたがる 1 つの複数行マッチを、rg の JSON 出力から復元する際に
  // スタックオーバーフロー（巨大配列のスプレッドなどで起きる）にならず、head_limit で
  // 先頭 10 行だけを返し、全体の行数（totalLines）も正しく報告することを確認する。
  it('paginates a large multiline match without overflowing the decoder stack', async () => {
    const file = path.join(root, 'large.txt');
    await writeFile(file, 'start\n' + 'x\n'.repeat(150000) + 'end\n');
    const result = await new RipGrepTool(config)
      .build({
        pattern: 'start.*end',
        path: file,
        multiline: true,
        output_mode: 'content',
        head_limit: 10,
      })
      .execute(signal());
    expect(result.error).toBeUndefined();
    expect(result.toolUseResult).toMatchObject({
      numLines: 10,
      totalLines: 150002,
      appliedLimit: 10,
      content: [
        '1:start',
        ...Array.from({ length: 9 }, (_, i) => `${i + 2}:x`),
      ].join('\n'),
    });
  });

  // 【補足】複数のエージェント（サブエージェント）が別々の CWD で同時に検索しても、互いの結果が
  // 混ざらないことを Promise.all で並行実行して確認する。path を明示した場合はその CWD に関係なく
  // 指定ルートを検索する。どの場合も Config の targetDir（プロジェクトルート）は書き換わらない。
  it('isolates concurrent agent searches and honours an explicit fixed root', async () => {
    await mkdir(path.join(root, 'other'));
    await writeFile(path.join(root, 'other/c.ts'), 'needle other');
    await runWithCwdOverride(root, async () => {
      await Promise.all(
        ['src', 'other'].map((directory) =>
          runWithCwdOverride(path.join(root, directory), async () => {
            const grep = new RipGrepTool(config);
            const glob = new GlobTool(config);
            for (const result of [
              await grep.build({ pattern: 'needle' }).execute(signal()),
              await glob.build({ pattern: '**/*.ts' }).execute(signal()),
            ]) {
              expect(result.error).toBeUndefined();
              expect(result.llmContent).toContain(
                directory === 'src' ? 'src/a.ts' : 'other/c.ts',
              );
              expect(result.llmContent).not.toContain(
                directory === 'src' ? 'other/c.ts' : 'src/a.ts',
              );
            }
            for (const result of [
              await grep
                .build({ pattern: 'needle', path: root })
                .execute(signal()),
              await glob
                .build({ pattern: '**/*.ts', path: root })
                .execute(signal()),
            ]) {
              expect(result.error).toBeUndefined();
              expect(result.llmContent).toContain('src/a.ts');
              expect(result.llmContent).toContain('other/c.ts');
            }
          }),
        ),
      );
      expect(config.getTargetDir()).toBe(root);
    });
  });

  // 【補足】シェルの cd などで変わったセッションの CWD（setCwd）に検索が従うこと、それが
  // 並列ツールストリーミング（複数ツール呼び出しの並行実行）設定の有無に左右されないことを確認する。
  it.each([true, false])(
    'follows session CWD independently of parallel streaming (%s)',
    async (parallel) => {
      config.isParallelToolStreamingEnabled = () => parallel;
      await writeFile(path.join(root, 'root.txt'), 'needle root');
      await runWithCwdOverride(root, async () => {
        setCwd(path.join(root, 'src'));
        const grep = await new RipGrepTool(config)
          .build({ pattern: 'needle' })
          .execute(signal());
        const glob = await new GlobTool(config)
          .build({ pattern: '**/*' })
          .execute(signal());
        for (const result of [grep, glob]) {
          expect(result.error).toBeUndefined();
          expect(String(result.llmContent)).not.toContain('root.txt');
          expect(result.llmContent).toContain('src/a.ts');
        }
        expect(config.getTargetDir()).toBe(root);
      });
    },
  );

  // 【補足】offset が結果件数を超えたとき「該当なし（No matches found）」と返すと、モデルが
  // 「検索語が存在しない」と誤解する。「このオフセットにはもう項目がない」と区別して伝え、
  // 全体件数（totalFiles など）も返すことを 3 つの出力モードそれぞれで確認する。
  it.each(['files_with_matches', 'content', 'count'] as const)(
    'distinguishes an exhausted page from no matches in %s mode',
    async (output_mode) => {
      const grep = new RipGrepTool(config);
      const page = await grep
        .build({ pattern: 'needle', output_mode, offset: 100 })
        .execute(signal());
      expect(page.error).toBeUndefined();
      expect(page.llmContent).toContain('No entries at this offset');
      expect(page.llmContent).not.toContain('No matches found');
      if (output_mode === 'files_with_matches')
        expect(page.toolUseResult).toMatchObject({
          totalFiles: 2,
          numFiles: 0,
        });
      if (output_mode === 'content')
        expect(page.toolUseResult).toMatchObject({
          totalLines: 3,
          numLines: 0,
        });
      if (output_mode === 'count')
        expect(page.toolUseResult).toMatchObject({
          numMatches: 3,
          numFiles: 2,
        });
      const empty = await grep
        .build({ pattern: 'absent', output_mode, offset: 100 })
        .execute(signal());
      expect(empty.llmContent).toBe(
        output_mode === 'files_with_matches'
          ? 'No files found'
          : 'No matches found',
      );
    },
  );

  // 【補足】(?i) のような rg のインラインフラグは使える一方、rg が対応しない先読み (?=...) や
  // 存在しないファイル種別、不正な glob は「該当なし」ではなくエラーとして報告する
  // （rg は不正入力でも exit code 2 を返すため、exit 1 の「一致なし」と区別する必要がある）。
  it('accepts ripgrep flags and reports invalid regex/type/glob as errors', async () => {
    const grep = new RipGrepTool(config);
    const result = await grep
      .build({ pattern: '(?i)NEEDLE', output_mode: 'content' })
      .execute(signal());
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('src/a.ts:1:needle one');
    for (const input of [
      { pattern: '(?=needle)' },
      { pattern: 'needle', type: 'not_a_real_file_type' },
    ]) {
      const invalid = await grep.build(input).execute(signal());
      expect(invalid.error).toBeDefined();
      expect(invalid.llmContent).not.toBe('No matches found');
    }
    expect(
      (await new GlobTool(config).build({ pattern: '[' }).execute(signal()))
        .error,
    ).toBeDefined();
  });

  // 【補足】count モード: 単一ファイル指定でも「ファイル名:件数」形式になること、
  // head_limit でページを絞っても合計（全ファイルの合計件数）は全体の値を示すことを確認する。
  it('counts single files and preserves the global total across pagination', async () => {
    const grep = new RipGrepTool(config);
    const single = await grep
      .build({
        pattern: 'needle',
        path: path.join(root, 'src/a.ts'),
        output_mode: 'count',
      })
      .execute(signal());
    expect(single.llmContent).toContain('src/a.ts:2');
    expect(single.llmContent).toContain(
      'Found 2 total occurrences across 1 file.',
    );
    const page = await grep
      .build({
        pattern: 'needle',
        path: path.join(root, 'src'),
        output_mode: 'count',
        head_limit: 1,
      })
      .execute(signal());
    expect(page.llmContent).toContain(
      'Found 3 total occurrences across 2 files.',
    );
  });

  // 【補足】'-o'（一致部分のみ出力）と '-n': false（行番号なし）の組み合わせ、および引数検証
  // （head_limit は整数のみ、offset は負数不可、スキーマにないフィールドは拒否）を確認する。
  // `as never` は型エラーをわざと黙らせて未知フィールドを渡すためのキャスト。
  it('supports match-only output and rejects fractional limits and unknown fields', async () => {
    const grep = new RipGrepTool(config);
    const result = await grep
      .build({
        pattern: 'needle',
        path: path.join(root, 'src/a.ts'),
        output_mode: 'content',
        '-o': true,
        '-n': false,
      })
      .execute(signal());
    expect(result.llmContent).toBe('needle\nneedle');
    expect(() => grep.build({ pattern: '.', head_limit: 1.5 })).toThrow(
      /whole number/,
    );
    expect(() => grep.build({ pattern: '.', offset: -1 })).toThrow();
    expect(() =>
      grep.build({ pattern: '.', unknown: true } as never),
    ).toThrow();
  });

  // 【補足】モデルは path に src を指定しつつ pattern にも src/ を重ねて書きがち（src/src/... を探して
  // 0 件になる）。GlobTool はこの重複を補正するが、src/src が本当に存在する場合は補正せず
  // 実在のネストしたディレクトリを正しく検索することを確認する。
  it('corrects duplicate glob prefixes without hiding actual nested directories', async () => {
    const glob = new GlobTool(config);
    const input = { pattern: 'src/**/*.ts', path: path.join(root, 'src') };
    expect((await glob.build(input).execute(signal())).llmContent).toContain(
      'src/a.ts',
    );
    await mkdir(path.join(root, 'src/src'));
    await writeFile(path.join(root, 'src/src/nested.ts'), 'nested');
    const nested = await glob.build(input).execute(signal());
    expect(nested.llmContent).toBe(path.join('src', 'src', 'nested.ts'));
  });

  // 【補足】"--" や "-x" で始まるファイル名をそのまま rg に渡すとオプションと解釈されてしまう
  // （引数インジェクション）。パスとして扱われることを確認する。
  it('treats a dash-prefixed single file as a path, not an option', async () => {
    await writeFile(path.join(root, '--'), 'needle');
    const result = await new RipGrepTool(config)
      .build({ pattern: 'needle', path: path.join(root, '--') })
      .execute(signal());
    expect(result.error).toBeUndefined();
    expect(result.toolUseResult).toMatchObject({
      filenames: ['--'],
      numFiles: 1,
    });
  });

  // 【補足】node_modules は既定では除外せず検索対象に含めるが、ユーザーがカスタム除外
  // （getCustomExcludes）を設定すれば Glob・Grep の両方で除外されることを確認する。
  it('searches dependencies by default while preserving custom exclusions', async () => {
    await mkdir(path.join(root, 'node_modules'));
    await writeFile(path.join(root, 'node_modules/dependency.ts'), 'needle');
    expect(
      (
        await new GlobTool(config)
          .build({ pattern: '**/*.ts' })
          .execute(signal())
      ).llmContent,
    ).toContain('node_modules/dependency.ts');
    config.getCustomExcludes = () => ['**/node_modules/**'];
    expect(
      (
        await new GlobTool(config)
          .build({ pattern: '**/*.ts' })
          .execute(signal())
      ).llmContent,
    ).not.toContain('dependency');
    expect(
      (
        await new RipGrepTool(config)
          .build({ pattern: 'needle' })
          .execute(signal())
      ).llmContent,
    ).not.toContain('dependency');
  });

  // 【補足】コロンや改行を含むファイル名、行頭・行末の空白、空行のコンテキスト行（-A 1 で
  // "ファイル名-2-" 形式になる）が rg の構造化（JSON）出力を経ても崩れないことを確認する。
  // テキスト出力を ":" で分割する方式だと、こうしたファイル名で壊れてしまう。
  it('preserves unusual file names and whitespace through structured output', async () => {
    const filename = 'odd:name\npart.ts';
    await writeFile(path.join(root, filename), '  needle  \n\ntrailing\n');
    const glob = await new GlobTool(config)
      .build({ pattern: 'odd*' })
      .execute(signal());
    expect(glob.toolUseResult).toMatchObject({
      numFiles: 1,
      filenames: [filename],
    });
    const grep = new RipGrepTool(config);
    const content = await grep
      .build({
        pattern: 'needle',
        glob: 'odd*',
        output_mode: 'content',
        '-A': 1,
      })
      .execute(signal());
    expect(content.llmContent).toContain(`${filename}:1:  needle  `);
    expect(content.llmContent).toContain(`${filename}-2-`);
    const count = await grep
      .build({ pattern: 'needle', glob: 'odd*', output_mode: 'count' })
      .execute(signal());
    expect(count.llmContent).toContain(`${filename}:1`);
  });

  // 【補足】権限設定で Read が拒否されたファイル（src/a.ts）の内容は検索結果に出してはいけない。
  // しかもページング（head_limit: 1）の「前」に除外しないと、1 件目が拒否ファイルで消えて
  // 結果が空になってしまうため、除外後の 1 件目（src/b.ts）が返ることを確認する。
  it('filters Read-denied files before paginating search results', async () => {
    setTestSessionPermission(
      config,
      {
        getRules: () => ({
          allow: {},
          ask: {},
          deny: { projectSettings: [`Read(/src/a.ts)`] },
        }),
        getAdditionalDirectories: () => [],
      } as unknown as Config['permission'],
    );
    const result = await new RipGrepTool(config)
      .build({ pattern: 'needle', output_mode: 'content', head_limit: 1 })
      .execute(signal());
    expect(result.llmContent).not.toContain('a.ts');
    expect(result.llmContent).toContain('src/b.ts');
  });
});
