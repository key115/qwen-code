/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use（ブラウザ操作スキル）の実行時ファイルを、ビルド時に
// バンドル済みスキルのディレクトリへコピーするスクリプト群のテスト。対象は
// scripts/copy-browser-use-assets.js（copyBrowserUseAssets）、scripts/copy_bundle_assets.js、
// scripts/copy_files.js。一時ディレクトリに packages/browser-use の dist や node_modules/playwright-core を
// 模したファイルを作り、必要なファイルだけが正しくコピーされるか、古い生成物が残らないかを検証する。
// 後半は package.json / pnpm-lock.yaml / リリース用ワークフローを読み、依存のピン留めやビルド順序が
// 守られているかを確かめるメタテストになっている。
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import semver from 'semver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { copyBrowserUseAssets } from '../copy-browser-use-assets.js';
import { copyBundleAssets } from '../copy_bundle_assets.js';
import { copyFiles } from '../copy_files.js';
import { getWorkflowJob } from './workflow-helpers.js';

// 【補足】コピー先になるバンドル済みスキルのパスと、実行時に必須の 3 ファイル、
// browser-use パッケージ専用の playwright-core の場所（ホイストされたルート node_modules ではない）。
const skillPath = 'packages/core/src/skills/bundled/browser-use';
const runtimeFiles = [
  'index.js',
  'native-host.js',
  'scripts/native-host-setup.js',
];
const playwrightPath = 'packages/browser-use/node_modules/playwright-core';
// GHSA-mrhx-c7xc-m3w5 (high) affects zod < 4.6.6; the pin below must not
// resolve, or declare a range that starts, below this floor.
//
// 日本語
// GHSA-mrhx-c7xc-m3w5（深刻度 high）は zod < 4.6.6 に影響する。下のピン留めは、この下限より低い
// バージョンに解決されたり、この下限より低い値から始まる範囲を宣言したりしてはならない。
const zodAdvisoryFloor = '4.6.6';
const browserUseManifest = JSON.parse(
  fs.readFileSync(
    new URL('../../packages/browser-use/package.json', import.meta.url),
    'utf8',
  ),
);
const workspaceLock = parse(
  fs.readFileSync(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8'),
);

// 【補足】一時ディレクトリ上に「隔離されたフィクスチャ」を作ってコピー処理を検証するテスト群。
describe('isolated browser runtime fixtures', () => {
  let root;

  // 【補足】各テストの前に、本物のリポジトリ構成を最小限まねたファイル群を root 以下に作る。
  // コピー処理が出すログで出力が汚れないよう console.log / console.warn をモックで黙らせている。
  // dist/index.d.ts や dist/scripts/smoke.js、playwright-core の型定義などは「コピーされてもされなくてもよい/
  // されるべきでない」ファイルの見本として置いている。
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'qwen-browser-use-assets-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    write(`${skillPath}/SKILL.md`, '# Browser use\n');
    write(
      'packages/browser-use/package.json',
      JSON.stringify({
        name: '@qwen-code/browser-use',
        dependencies: { 'playwright-core': '1.2.3' },
      }),
    );
    write('packages/browser-use/NOTICE', 'Browser use notice\n');
    for (const file of runtimeFiles) {
      write(`packages/browser-use/dist/${file}`, `// ${file}\n`);
    }
    write('packages/browser-use/dist/index.d.ts', 'export {};\n');
    write(
      'packages/browser-use/dist/scripts/smoke.js',
      '// development only\n',
    );
    write(
      `${playwrightPath}/package.json`,
      JSON.stringify({
        name: 'playwright-core',
        version: '1.2.3',
      }),
    );
    write(`${playwrightPath}/lib/server/injected.js`, '// runtime asset\n');
    write(`${playwrightPath}/LICENSE`, 'Apache-2.0\n');
    write(`${playwrightPath}/NOTICE`, 'Playwright notice\n');
    write(`${playwrightPath}/types/types.d.ts`, 'export {};\n');
    write(`${playwrightPath}/bin/install.sh`, '#!/bin/sh\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { force: true, recursive: true });
  });

  // 【補足】コピー結果に必要なファイル（実行ファイル 3 つ、NOTICE、playwright-core 一式）だけが入り、
  // コピー先に以前から残っていた古いファイル（stale.json）が消えていることを確認する。
  // 型定義（index.d.ts）や開発用スクリプト（smoke.js）はコピーされない。
  it('copies an isolated runtime fixture and removes stale generated files', () => {
    const target = 'isolated-fixture';
    write(`${target}/runtime/stale.json`, '{}\n');
    copyBrowserUseAssets(root, path.join(root, target));

    const runtimeDir = path.join(root, target, 'runtime');
    expect(fs.readdirSync(runtimeDir).sort()).toEqual([
      'NOTICE',
      'index.js',
      'native-host.js',
      'node_modules',
      'scripts',
    ]);
    expect(fs.readdirSync(path.join(runtimeDir, 'scripts'))).toEqual([
      'native-host-setup.js',
    ]);
    for (const file of runtimeFiles) {
      expect(fs.readFileSync(path.join(runtimeDir, file), 'utf8')).toBe(
        `// ${file}\n`,
      );
    }
    for (const file of [
      'package.json',
      'lib/server/injected.js',
      'LICENSE',
      'NOTICE',
      'types/types.d.ts',
      'bin/install.sh',
    ]) {
      expect(
        fs.readFileSync(
          path.join(runtimeDir, 'node_modules/playwright-core', file),
        ),
      ).toEqual(fs.readFileSync(path.join(root, playwrightPath, file)));
    }
    expect(fs.readFileSync(path.join(runtimeDir, 'NOTICE'), 'utf8')).toBe(
      'Browser use notice\n',
    );
  });

  // 【補足】廃止されたスキル（browser-use, computer-use）は、ソース側や出力先に古いファイルが残っていても、
  // core 用コピー（copyFiles）とバンドル用コピー（copyBundleAssets）のどちらでも出力から除外されること。
  // 現役のスキル（current）は通常どおりコピーされる。
  it.each(['core', 'bundle'])(
    'excludes retired skills from %s even with stale source and output assets',
    (mode) => {
      const target =
        mode === 'core'
          ? 'packages/core/dist/src/skills/bundled'
          : 'dist/bundled';
      for (const name of ['browser-use', 'computer-use']) {
        write(
          `packages/core/src/skills/bundled/${name}/SKILL.md`,
          '# Retired\n',
        );
        write(
          `packages/core/src/skills/bundled/${name}/runtime/stale.json`,
          '{}\n',
        );
        write(`${target}/${name}/SKILL.md`, '# Stale output\n');
      }
      write('packages/core/src/skills/bundled/current/SKILL.md', '# Current\n');
      fs.rmSync(path.join(root, 'packages/browser-use/dist'), {
        recursive: true,
      });
      if (mode === 'core')
        copyFiles({ root: path.join(root, 'packages/core') });
      else copyBundleAssets({ root });
      for (const name of ['browser-use', 'computer-use']) {
        expect(fs.existsSync(path.join(root, target, name))).toBe(false);
      }
      expect(
        fs.readFileSync(path.join(root, target, 'current/SKILL.md'), 'utf8'),
      ).toBe('# Current\n');
    },
  );

  // 【補足】実行時に必須のファイルが欠けている場合、どのコマンドでビルドすればよいかを示す
  // エラーメッセージで失敗すること（開発者が原因を自力で特定できるようにするため）。
  it.each(runtimeFiles)(
    'fails with build advice when %s is missing',
    (file) => {
      fs.rmSync(path.join(root, 'packages/browser-use/dist', file));

      expect(() =>
        copyBrowserUseAssets(root, path.join(root, skillPath)),
      ).toThrow('npm run build --workspace=@qwen-code/browser-use');
    },
  );

  // 【補足】ルートの node_modules にホイストされた別バージョン（9.9.9）があっても、
  // browser-use パッケージがピン留めしたローカルの playwright-core（1.2.3）をコピーすること。
  it('uses the SDK-local pinned Playwright instead of the hoisted version', () => {
    write(
      'node_modules/playwright-core/package.json',
      JSON.stringify({
        name: 'playwright-core',
        version: '9.9.9',
      }),
    );

    copyBrowserUseAssets(root, path.join(root, skillPath));

    const copied = JSON.parse(
      fs.readFileSync(
        path.join(
          root,
          skillPath,
          'runtime/node_modules/playwright-core/package.json',
        ),
        'utf8',
      ),
    );
    expect(copied.version).toBe('1.2.3');
  });

  // 【補足】実際に解決された playwright-core のバージョンがピン留めと異なれば、エラーで止めること。
  it('rejects a resolved Playwright version different from the SDK pin', () => {
    write(
      `${playwrightPath}/package.json`,
      JSON.stringify({
        name: 'playwright-core',
        version: '9.9.9',
      }),
    );

    expect(() =>
      copyBrowserUseAssets(root, path.join(root, skillPath)),
    ).toThrow('Browser-use requires playwright-core 1.2.3, but resolved 9.9.9');
  });

  // 【補足】core が browser-use に依存していると package.json で宣言されていること。これにより
  // ワークスペースの再帰ビルド（pnpm -r）で browser-use が core より先にビルドされる。
  it('declares the browser-use build dependency for recursive scheduling', () => {
    const core = JSON.parse(
      fs.readFileSync(
        new URL('../../packages/core/package.json', import.meta.url),
        'utf8',
      ),
    );
    expect(
      core.devDependencies?.['@qwen-code/browser-use'] ??
        core.dependencies?.['@qwen-code/browser-use'],
    ).toBe('file:../browser-use');
  });

  // 【補足】Live Host のリリース用ワークフローでも、browser-use を core より前にビルドしていること
  // （順序が逆だと core のコピー処理が browser-use の dist を見つけられない）。
  it('builds browser-use before core when publishing Live Host', () => {
    const publish = getWorkflowJob(
      fs.readFileSync(
        new URL(
          '../../.github/workflows/live-host-release.yml',
          import.meta.url,
        ),
        'utf8',
      ),
      'publish',
    );
    const browserUseIndex = publish.indexOf(
      'npm run build --workspace @qwen-code/browser-use',
    );
    expect(browserUseIndex).toBeGreaterThanOrEqual(0);
    expect(browserUseIndex).toBeLessThan(
      publish.indexOf('npm run build --workspace @qwen-code/qwen-code-core'),
    );
  });

  // 【補足】playwright-core が厳密なバージョン（^ や ~ なし）で指定され、lockfile の内容と一致し、
  // bundledDependencies を使わずに通常のワークスペース依存としてインストールできること。
  it('keeps the pinned Playwright installable as a workspace dependency', () => {
    const manifest = browserUseManifest;
    const lock = workspaceLock;
    const playwright =
      lock.importers['packages/browser-use'].dependencies['playwright-core'];

    expect(manifest.dependencies['playwright-core']).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.bundledDependencies).toBeUndefined();
    expect(manifest.bundleDependencies).toBeUndefined();
    expect(playwright.specifier).toBe(manifest.dependencies['playwright-core']);
    expect(playwright.version).toBe(manifest.dependencies['playwright-core']);
    expect(
      lock.packages[`playwright-core@${playwright.version}`],
    ).toBeDefined();
  });

  // The SDK bundles zod into dist/index.js and imports it from production
  // source while declaring it as a devDependency, so the copy its tests and
  // build resolve comes from the hoisted tree. Pin the major and the advisory
  // floor here: a root bump alone must not move this package back onto a zod
  // whose recursive locator schema hangs on the second parse (#16816).
  //
  // 日本語
  // SDK は zod を dist/index.js にバンドルし、本番用ソースから import しているのに devDependency として
  // 宣言している。そのため、テストやビルドが解決する zod はホイストされた依存ツリーから来る。
  // ここでメジャーバージョンと脆弱性の下限を固定しておく: ルート側のバージョン変更だけで、
  // 再帰的なロケータースキーマが 2 回目の parse でハングする zod に戻ってしまってはならない（#16816）。
  it('resolves the browser-use zod to a major-4 release above the advisory floor', () => {
    const manifest = browserUseManifest;
    const lock = workspaceLock;
    const importer = lock.importers['packages/browser-use'];
    const declared =
      manifest.devDependencies?.zod ?? manifest.dependencies?.zod;
    const zod = importer.devDependencies?.zod ?? importer.dependencies?.zod;

    expect(declared ?? '').toMatch(/^\^4\./);
    expect(zod?.specifier).toBe(declared);
    expect(zod?.version ?? '').toMatch(/^4\./);
    // GHSA-mrhx-c7xc-m3w5 affects zod < 4.6.6, so the major check alone would
    // pass a `^4.0.0` range and a 4.0.0 resolve that both reopen the advisory.
    //
    // 日本語
    // GHSA-mrhx-c7xc-m3w5 は zod < 4.6.6 に影響するので、メジャーバージョンの確認だけでは、
    // `^4.0.0` という範囲指定や 4.0.0 への解決が通ってしまい、どちらも脆弱性を再発させる。
    // 【補足】semver.minVersion で範囲指定の下限を求め、それと実際のバージョンの両方を下限と比較している。
    expect(semver.gte(semver.minVersion(declared), zodAdvisoryFloor)).toBe(
      true,
    );
    expect(semver.gte(zod.version, zodAdvisoryFloor)).toBe(true);
    expect(lock.packages[`zod@${zod.version}`]).toBeDefined();
  });

  // 【補足】root からの相対パスにファイルを書く（中間ディレクトリも作成する）ヘルパー。
  // 関数宣言は巻き上げ（hoisting）されるので、beforeEach など定義より上の位置からも呼べる。
  function write(relativePath, contents) {
    const file = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
});
