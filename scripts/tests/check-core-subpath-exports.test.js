/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: scripts/check-core-subpath-exports.mjs のテスト。
// cli（と実行時依存の acp-bridge, sdk-typescript）のソースは
// `@qwen-code/qwen-code-core/config/storage.js` のような「パッケージのサブパス」で core を import する。
// リポジトリ内では tsconfig の paths や vitest のエイリアスで解決されるが、npm 公開後は
// core の package.json の `exports` マップだけが頼り。そこが壊れても通常のテストは全部通ってしまうため、
// このスクリプトが Node 本物のリゾルバ（import.meta.resolve）でビルド済み core に対して解決を試す。
// テストでは一時ディレクトリに「core パッケージ + 各パッケージの src + node_modules のシンボリックリンク」
// の最小リポジトリを作り、そこにスクリプトのコピーを置いて実行する。
// 【補足】Java で言えば、モジュールの exports（module-info.java の exports 宣言）漏れを検出するゲートに近い。
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptPath = join(root, 'scripts', 'check-core-subpath-exports.mjs');

// The intact exports map mirrors packages/core/package.json: a named entry
// only a runtime dependency names (./goalWire, compare ./transcriptRecords),
// the ./* catch-all that carries the cli's path-style specifiers, and the
// ./src/* entry that routes to files the published package does not ship.
//
// 日本語
// 正常な exports マップ。packages/core/package.json を模している:
//   - 実行時依存だけが参照する名前付きエントリ（./goalWire。実リポジトリの ./transcriptRecords に相当）
//   - cli のパス形式のサブパス指定子を受け持つ ./* の包括（catch-all）エントリ
//   - 公開パッケージには同梱されないファイルを指す ./src/* エントリ
// 【補足】キーは import 時のサブパス、値は実ファイル。types は型定義（.d.ts）、import は ESM 実行時の解決先。
const INTACT_EXPORTS = {
  './noFollowOpen': {
    types: './dist/src/utils/no-follow-open.d.ts',
    import: './dist/src/utils/no-follow-open.js',
  },
  './goalWire': {
    types: './dist/src/goals/goal-wire.d.ts',
    import: './dist/src/goals/goal-wire.js',
  },
  './package.json': './package.json',
  './*': './dist/src/*',
  './src/*': './src/*',
};

describe('scripts/check-core-subpath-exports.mjs', () => {
  let cwd;

  afterEach(() => {
    if (cwd) {
      rmSync(cwd, { recursive: true, force: true });
      cwd = undefined;
    }
  });

  // 【補足】テスト用の最小リポジトリを作る。各オプション:
  //   coreExports: core の package.json に書く exports マップ
  //   cliSpecifiers / acpBridgeSpecifiers / sdkSpecifiers: 各パッケージの src/entry.ts に書く import 先
  //   distOverrides: dist 配下のファイル内容の上書き（export 名を欠けさせる等）
  //   withUnpublishedSrcTarget: true なら公開されない src/config/storage.ts も作る
  function createFixture({
    coreExports = INTACT_EXPORTS,
    cliSpecifiers = ['@qwen-code/qwen-code-core/config/storage.js'],
    acpBridgeSpecifiers = ['@qwen-code/qwen-code-core/goalWire'],
    sdkSpecifiers = ['@qwen-code/qwen-code-core/version.js'],
    distOverrides = {},
    withUnpublishedSrcTarget = false,
  } = {}) {
    cwd = mkdtempSync(join(tmpdir(), 'qwen-core-subpath-check-'));

    // The check derives its repo root from its own location and resolves
    // specifiers with import.meta.resolve against that root, so run a copy of
    // the real script inside the fixture tree.
    //
    // 日本語
    // スクリプトは自身の場所からリポジトリルートを決め、そのルートを基準に
    // import.meta.resolve で指定子を解決する。そのため本物のスクリプトのコピーを fixture 内で実行する。
    mkdirSync(join(cwd, 'scripts'), { recursive: true });
    writeFileSync(
      join(cwd, 'scripts', 'check-core-subpath-exports.mjs'),
      readFileSync(scriptPath, 'utf8'),
    );

    const coreDir = join(cwd, 'packages', 'core');
    const distFiles = {
      // The four EXPORT_PROBES targets the script always resolves and imports.
      // スクリプトが常に解決・import する 4 つの EXPORT_PROBES（export 名まで確認する検査対象）。
      'dist/src/config/storage.js': 'export function Storage() {}',
      'dist/src/utils/debugLogger.js': 'export function createDebugLogger() {}',
      'dist/src/utils/errors.js': 'export function getErrorMessage() {}',
      'dist/src/utils/no-follow-open.js':
        'export function openSyncNoFollow() {}',
      // Named-entry and catch-all targets named only by fixture sources.
      // fixture のソースだけが参照する、名前付きエントリと包括エントリの解決先。
      'dist/src/goals/goal-wire.js': 'export const goalWire = {};',
      'dist/src/version.js': "export const version = 'fixture';",
      // Entries here replace the defaults above (e.g. a probe target that
      // exists but lacks the export the script probes for).
      // ここに指定したエントリは上の既定値を置き換える（例: ファイルは存在するが、
      // スクリプトが確かめる export を持たない検査対象）。
      ...distOverrides,
    };
    for (const [relativePath, source] of Object.entries(distFiles)) {
      const filePath = join(coreDir, relativePath);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, `${source}\n`);
    }
    if (withUnpublishedSrcTarget) {
      // Exists in the repo tree, absent from the published artifact.
      // リポジトリ内には存在するが、公開される成果物（npm パッケージ）には含まれないファイル。
      const srcFile = join(coreDir, 'src', 'config', 'storage.ts');
      mkdirSync(dirname(srcFile), { recursive: true });
      writeFileSync(srcFile, 'export type Storage = unknown;\n');
    }
    writeFileSync(
      join(coreDir, 'package.json'),
      `${JSON.stringify(
        {
          name: '@qwen-code/qwen-code-core',
          version: '0.0.0-fixture',
          type: 'module',
          files: ['dist', 'vendor', 'scripts/postinstall.js'],
          exports: coreExports,
        },
        null,
        2,
      )}\n`,
    );

    const sources = {
      cli: cliSpecifiers,
      'acp-bridge': acpBridgeSpecifiers,
      'sdk-typescript': sdkSpecifiers,
    };
    for (const [packageName, specifiers] of Object.entries(sources)) {
      const sourceDir = join(cwd, 'packages', packageName, 'src');
      mkdirSync(sourceDir, { recursive: true });
      const source = specifiers
        .map((specifier, index) => `import { v${index} } from '${specifier}';`)
        .join('\n');
      writeFileSync(join(sourceDir, 'entry.ts'), `${source}\n`);
    }

    // Node finds core through the workspace symlink, just like the repo.
    // 実リポジトリと同様、Node は workspace のシンボリックリンク（node_modules/@qwen-code/qwen-code-core）
    // 経由で core を見つける。Windows ではディレクトリのシンボリックリンクの代わりに junction を使う。
    const linkParent = join(cwd, 'node_modules', '@qwen-code');
    mkdirSync(linkParent, { recursive: true });
    symlinkSync(
      join(coreDir),
      join(linkParent, 'qwen-code-core'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    return cwd;
  }

  function runCheck() {
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [join(cwd, 'scripts', 'check-core-subpath-exports.mjs')],
        { cwd },
        (err, stdout, stderr) => {
          // A non-zero exit is the verdict under test; only a spawn failure
          // (string code) must reject.
          //
          // 日本語
          // 非 0 終了こそが検証対象の判定結果。起動の失敗（err.code が文字列）だけを reject する。
          if (err && typeof err.code === 'string') reject(err);
          else resolve({ status: err ? err.code : 0, stdout, stderr });
        },
      );
    });
  }

  it('resolves specifiers named only by the scanned runtime dependencies', async () => {
    // Pins the acp-bridge/sdk-typescript source scan: goalWire is named by no
    // cli source, exactly like ./transcriptRecords and ./subSessionConstants
    // in the repo. Reverting the scan to cli/src alone drops these specifiers
    // from the collected set and this assertion fails.
    //
    // 日本語
    // acp-bridge / sdk-typescript のソースも走査していることを固定する。goalWire は cli のどの
    // ソースからも参照されない（実リポジトリの ./transcriptRecords や ./subSessionConstants と同じ）。
    // 走査対象を cli/src だけに戻すと、これらの指定子が収集されずこの検証が失敗する。
    createFixture();
    const { status, stdout } = await runCheck();
    expect(status).toBe(0);
    expect(stdout).toContain('✓ @qwen-code/qwen-code-core/goalWire');
    expect(stdout).toContain('✓ @qwen-code/qwen-code-core/version.js');
    expect(stdout).toContain(
      'core subpath specifiers resolve through the package exports map.',
    );
  });

  it('fails when a dep-only exports entry is removed', async () => {
    // Mutation witness for the finding above: with the ./goalWire entry gone,
    // only the dep scan keeps this red — nothing in cli/src names it.
    //
    // 日本語
    // 上記の変異テスト（mutation witness: 実装を壊したら必ず失敗することを示すテスト）。
    // ./goalWire エントリを消したとき、これを赤（失敗）にできるのは依存パッケージの走査だけ
    // ——cli/src のどこもそれを参照していないため。
    const mutatedExports = { ...INTACT_EXPORTS };
    delete mutatedExports['./goalWire'];
    createFixture({ coreExports: mutatedExports });
    const { status, stderr } = await runCheck();
    expect(status).toBe(1);
    expect(stderr).toContain('@qwen-code/qwen-code-core/goalWire');
    expect(stderr).toContain(
      'core subpath specifiers do not resolve through the package exports map.',
    );
  });

  it('fails when a specifier routes through the unpublished ./src/* entry', async () => {
    // The ./src/* exports entry resolves to a real in-repo file, so a bare
    // existsSync passes; the dist-containment guard is what rejects it, and
    // removing that guard turns this green and the test red.
    //
    // 日本語
    // ./src/* エントリはリポジトリ内に実在するファイルへ解決されるので、単純な existsSync では通ってしまう。
    // これを弾くのは「解決先が dist 配下か」のガード。ガードを外すとチェックが通り（緑）、このテストが失敗する。
    createFixture({
      cliSpecifiers: [
        '@qwen-code/qwen-code-core/config/storage.js',
        '@qwen-code/qwen-code-core/src/config/storage.ts',
      ],
      withUnpublishedSrcTarget: true,
    });
    const { status, stderr } = await runCheck();
    expect(status).toBe(1);
    expect(stderr).toContain('@qwen-code/qwen-code-core/src/config/storage.ts');
    expect(stderr).toContain('resolved target is not published');
  });

  it('passes for the deliberately published ./package.json specifier', async () => {
    // core's exports map carries "./package.json": "./package.json" and npm
    // ships package.json regardless of "files", so the dist-containment
    // guard must allow it. Removing the allow-clause from the script turns
    // this red while the unpublished ./src/* test above stays red.
    //
    // 日本語
    // core の exports には "./package.json": "./package.json" があり、npm は "files" の指定に
    // かかわらず package.json を必ず同梱する。よって dist 配下限定のガードもこれは許可しなければならない。
    // スクリプトからこの許可条件を消すとこのテストが失敗し、上の ./src/* のテストは失敗検出のまま変わらない。
    createFixture({
      cliSpecifiers: [
        '@qwen-code/qwen-code-core/config/storage.js',
        '@qwen-code/qwen-code-core/package.json',
      ],
    });
    const { status, stdout } = await runCheck();
    expect(status).toBe(0);
    expect(stdout).toContain('✓ @qwen-code/qwen-code-core/package.json');
  });

  it('fails when a probe target exists but lacks the probed export', async () => {
    // Witnesses the named-export probe stage: an exports edit retargeting a
    // probed specifier at an existing dist module without the export must
    // fail. Removing the probe import and the export-name check from the
    // script turns this green.
    //
    // 日本語
    // 名前付き export の検査段階を確かめる。exports の編集で、検査対象の指定子が
    // 「存在はするが該当 export を持たない dist モジュール」を指すように変わったら失敗しなければならない。
    // スクリプトから検査用の import と export 名チェックを消すと、このケースが通ってしまう。
    createFixture({
      distOverrides: {
        'dist/src/config/storage.js': 'export const notStorage = 1;',
      },
    });
    const { status, stderr } = await runCheck();
    expect(status).toBe(1);
    expect(stderr).toContain('@qwen-code/qwen-code-core/config/storage.js');
    expect(stderr).toContain('Storage is undefined');
  });

  it('fails when the ./* catch-all is missing from the exports map', async () => {
    // Drives path-style specifiers into the resolve-failure branch: without
    // the ./* catch-all, import.meta.resolve throws ERR_PACKAGE_PATH_NOT_EXPORTED.
    // Removing failed++ from the script's resolve catch turns this green.
    //
    // 日本語
    // パス形式の指定子を「解決失敗」の分岐へ導く。./* の包括エントリが無いと、
    // import.meta.resolve は ERR_PACKAGE_PATH_NOT_EXPORTED を投げる。
    // スクリプトの解決時 catch から failed++ を消すと、このケースが通ってしまう。
    const mutatedExports = { ...INTACT_EXPORTS };
    delete mutatedExports['./*'];
    createFixture({ coreExports: mutatedExports });
    const { status, stderr } = await runCheck();
    expect(status).toBe(1);
    expect(stderr).toContain('@qwen-code/qwen-code-core/config/storage.js');
    expect(stderr).toContain(
      'core subpath specifiers do not resolve through the package exports map.',
    );
  });
});
