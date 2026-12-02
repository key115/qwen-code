/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The related command, run for real: npm sets the workspace as cwd, vitest
// resolves the out-of-root path the selection writes, and only the test that
// imports the changed file runs. Every other test of the related run reads
// the command as a string against a fake exec; this one is what reddens if
// either premise moves. Asserted on the files vitest collected, never on the
// exit code: a related run that matches nothing exits 0 too.
// 関連テストのコマンドを実際に実行する。
// npm がワークスペースを作業ディレクトリにし、Vitest が選択処理で指定したルート外のパスを解決し、変更ファイルを読み込むテストだけが走ることを確かめる。
// 他のテストは疑似実行関数に渡された文字列を検査するだけで、こうした前提の変化に気付けない。
// 該当するテストがなくても終了値は 0 なので、Vitest が収集したファイルで判定する。
//
// 【補足】このファイルの役割: build-test.ts の runBuildTest() が生成する
// 「vitest related」コマンド（diff に関係するテストだけを走らせる形）を、モック無しで本当に
// 実行する結合テスト。一時ディレクトリに core / cli の 2 ワークスペースを持つ最小の
// monorepo を作り、core/src/a.ts を変更したという plan.json を渡す。
// 期待: cli 側では a.ts を import する uses-a.test.ts だけが、core 側では a.test.ts が実行される。
// モックだけのテストは build-test.related.test.ts にあり、こちらは npm / vitest の実挙動が
// 前提どおりかを確認する役割。

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolateOperatorReviewSettings } from './lib/test-utils.js';
import { runBuildTest } from './build-test.js';

/** This repo's own installed dependencies, which the fixture borrows. */
// テスト用のリポジトリが借りて使う、このリポジトリにインストール済みの依存関係。
const REPO_NODE_MODULES = fileURLToPath(
  new URL('../../../../../node_modules', import.meta.url),
);

// 【補足】vitest がこのリポジトリにインストールされていない環境（node_modules が無い等）では
// 実行できないので、describe.skipIf でスイートごとスキップする。
describe.skipIf(!existsSync(join(REPO_NODE_MODULES, '.bin', 'vitest')))(
  'runBuildTest: the related command, executed',
  () => {
    let root: string;
    let isolation: ReturnType<typeof isolateOperatorReviewSettings>;
    const write = (file: string, text: string): void => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    };

    // 【補足】各テストの準備:
    // 1. isolateOperatorReviewSettings() で QWEN_HOME を一時ディレクトリに向け、
    //    実行者自身の review 設定が結果に影響しないようにする
    // 2. 一時ルートに本リポジトリの node_modules をシンボリックリンクで借りる（インストール不要にするため）
    // 3. ワークスペース packages/core と、それに依存する packages/cli を作る
    // 4. core/src/a.ts を変更ファイルとする plan.json（diff 計画）を書く
    beforeEach(() => {
      isolation = isolateOperatorReviewSettings();
      root = mkdtempSync(join(tmpdir(), 'bt-related-run-'));
      symlinkSync(REPO_NODE_MODULES, join(root, 'node_modules'), 'dir');
      write(
        'package.json',
        JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
      );
      write(
        'packages/core/package.json',
        JSON.stringify({ name: '@x/core', scripts: { test: 'vitest run' } }),
      );
      write(
        'packages/cli/package.json',
        JSON.stringify({
          name: '@x/cli',
          dependencies: { '@x/core': '*' },
          scripts: { test: 'vitest run' },
        }),
      );
      const test = (body: string) =>
        `import { it, expect } from 'vitest';\n${body}\n`;
      write('packages/core/src/a.ts', 'export const a = 1;\n');
      write(
        'packages/core/src/a.test.ts',
        test("import { a } from './a.js';\nit('a', () => expect(a).toBe(1));"),
      );
      write(
        'packages/cli/src/uses-a.test.ts',
        test(
          "import { a } from '../../core/src/a.js';\nit('uses a', () => expect(a).toBe(1));",
        ),
      );
      write(
        'packages/cli/src/other.test.ts',
        test("it('other', () => expect(2).toBe(2));"),
      );
      write(
        'plan.json',
        JSON.stringify({
          diffPathAbsolute: '/dev/null',
          files: [{ path: 'packages/core/src/a.ts', kind: 'source' }],
        }),
      );
    });
    afterEach(() => {
      isolation.dispose();
      rmSync(root, { recursive: true, force: true });
    });

    // 【補足】ワークスペース境界をまたいで a.ts を import する cli のテストは実行され、
    // 無関係な other.test.ts は実行されないことを、vitest の出力（収集したファイル名）で確かめる。
    // cli のコマンドではパスがワークスペース基準の "../core/src/a.ts" になっている点も検証する
    // （npm exec --workspace は cwd をワークスペースに移すため）。タイムアウトは実行時間を見込んで 180 秒。
    it('runs the importer of the changed file, across the workspace boundary, and nothing else', () => {
      const rep = runBuildTest({
        plan: join(root, 'plan.json'),
        worktree: root,
        timeout: 120,
        install: false,
      });
      expect(rep.relatedTests).toEqual(['packages/cli', 'packages/core']);
      const cli = rep.test.find((t) => t.command.includes('"packages/cli"'));
      const core = rep.test.find((t) => t.command.includes('"packages/core"'));
      expect(cli?.command).toBe(
        'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "../core/src/a.ts"',
      );
      expect(cli?.output).toContain('uses-a.test.ts');
      expect(cli?.output).not.toContain('other.test.ts');
      expect(cli?.exitCode).toBe(0);
      expect(core?.output).toContain('a.test.ts');
    }, 180_000);
  },
);
