/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

import { hooks as pnpmHooks, workspacePackageNames } from '../../.pnpmfile.mjs';
import { checkReleaseTarballExecBits } from '../check-release-tarball-exec-bits.mjs';
import { getPinnedPnpmPackage } from '../pnpm-package.js';
import { getTestCiWorkspacePackageJsonPaths } from '../workspaces.js';
import { INDEPENDENT_PACKAGES } from '../release-packages.mjs';
import { arePermissionBitsEnforced } from '../../packages/cli/src/test-utils/permission-bits.js';

import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

// 【補足】このファイルの役割: リポジトリのビルド・依存関係・CI/リリース周りの「約束事」をまとめて検証する
// 大規模なメタテスト。対象は主に次のとおり:
//   - ルート package.json の scripts（build / prepare / test:ci など）とヒープ上限などの設定
//   - pnpm 関連（packageManager の固定、.pnpmfile.mjs の workspace:* 書き換え、pnpm-workspace.yaml、
//     pnpm-lock.yaml の検査スクリプト scripts/check-lockfile.js）
//   - Git worktree 初期化スクリプト scripts/setup-worktree.js と husky（Git フック）の導入条件
//   - .github/workflows/*.yml（ci.yml / release.yml / autofix 系など）のステップ構成
//   - npm 公開時の実行ビット（ripgrep 等の同梱バイナリ）保持など
// 多くは実ファイルを文字列や YAML として読み込んで検証し、一部はスタブ（偽コマンド）を PATH に置いて
// 実スクリプトを子プロセスで実行する。AGENTS.md の「ワークフローを変えたら scripts/tests を更新」の対象。

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');
// 【補足】子プロセスに渡す husky 用の環境変数。GIT_CONFIG_COUNT/KEY/VALUE は git の設定を環境変数で
// 一時的に注入する仕組みで、ここでは core.hooksPath=.husky/_（husky 導入済みの状態）を再現する。
const huskyTestEnv = {
  HUSKY: '1',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '.husky/_',
};

function readPackageJson() {
  return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
}

function readWorkflow(relativePath) {
  return readFileSync(path.join(root, relativePath), 'utf8');
}

// 【補足】NODE_OPTIONS 等の文字列から `--max-old-space-size=<MB>`（Node のヒープ上限）の数値部分を取り出す。
// 無ければ undefined（`?.` で途中が null/undefined なら undefined を返す）。
const heapCap = (value) => value?.match(/--max-old-space-size=(\d+)/)?.[1];

/**
 * Writes a throwaway package shaped like the generated CLI for the
 * vendored-binary packing cases: `vendor/ripgrep/<platform>/rg` (or `rg.exe`
 * for a `-win32` platform) at the given modes, the manifest entry that makes
 * a packer pick the tree up, and optionally
 * `vendor/landlock-run/<platform>/qwen-landlock-run` binaries.
 *
 * 日本語
 * 同梱バイナリ（vendored binary）のパッキング検証用に、生成される CLI パッケージと同じ形の
 * 使い捨てパッケージを書き出す: 指定したモード（権限ビット）の `vendor/ripgrep/<platform>/rg`
 * （`-win32` プラットフォームなら `rg.exe`）、パッカーがそのツリーを拾うための manifest の記載（files）、
 * そして必要なら `vendor/landlock-run/<platform>/qwen-landlock-run` バイナリ。
 * 【補足】platforms / landlock は { プラットフォーム名: モード（例 0o755） } のオブジェクト。
 */
function writeVendoredBinaryFixture(directory, platforms, landlock = {}) {
  writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name: 'vendored-binary-fixture',
      version: '1.0.0',
      files: ['vendor'],
    }),
  );
  const binaries = [];
  for (const [platform, mode] of Object.entries(platforms)) {
    binaries.push([
      `vendor/ripgrep/${platform}/${platform.endsWith('-win32') ? 'rg.exe' : 'rg'}`,
      mode,
    ]);
  }
  for (const [platform, mode] of Object.entries(landlock)) {
    binaries.push([`vendor/landlock-run/${platform}/qwen-landlock-run`, mode]);
  }
  for (const [relative, mode] of binaries) {
    const binary = path.join(directory, relative);
    mkdirSync(path.dirname(binary), { recursive: true });
    writeFileSync(binary, '#!/bin/sh\n');
    chmodSync(binary, mode);
  }
  return directory;
}

const releaseStepScript = readWorkflow('.github/scripts/run-release-step.sh');

describe('package scripts', () => {
  // 【補足】docs/developers/development/ci-variables.md の表に書かれた CI 変数（QWEN_*）の既定値・使用ファイルが、
  // ci.yml / release.yml 内の `vars.QWEN_X || '既定値'` と一致することを双方向に確認する（ドキュメントの陳腐化防止）。
  it('keeps documented CI variable defaults in sync with workflows', () => {
    const guide = readWorkflow('docs/developers/development/ci-variables.md');
    const docRows = new Map(
      [
        ...guide.matchAll(
          /^\|\s*`(QWEN_\w+)`\s*\|\s*`([^`]+)`\s*\|\s*([^|]+)\s*\|/gm,
        ),
      ].map(([, name, value, usedIn]) => [
        name,
        {
          defaultVal: value,
          files: [...usedIn.matchAll(/`([^`]+\.yml)`/g)].map(([, f]) => f),
        },
      ]),
    );

    // These variables are documented below the test-execution table.
    // これらの変数はテスト実行の表ではなく、その下で別途説明されている。
    const excludedNonTestVariables = new Set([
      'QWEN_RELEASE_STATIC_TIMEOUT_MINUTES',
      'QWEN_RELEASE_BUILD_TIMEOUT_MINUTES',
    ]);
    const relatedRows = new Map(
      [...guide.matchAll(/`(QWEN_RELEASE_\w+)` \(default `([^`]+)`/g)].map(
        ([, name, value]) => [name, value],
      ),
    );

    const workflowFiles = ['ci.yml', 'release.yml'];
    const workflowVars = new Map();

    for (const file of workflowFiles) {
      const workflow = readWorkflow(`.github/workflows/${file}`);
      for (const [, name] of workflow.matchAll(/vars\.(QWEN_\w+)/g)) {
        if (!workflowVars.has(name)) {
          workflowVars.set(name, { fallbacks: new Set(), files: new Set() });
        }
        const entry = workflowVars.get(name);
        entry.files.add(file);
      }
      for (const [, name, fallback] of workflow.matchAll(
        /vars\.(QWEN_\w+)\s*\|\|\s*'([^']+)'/g,
      )) {
        workflowVars.get(name).fallbacks.add(fallback);
      }
    }

    // Every workflow variable must have a known fallback and a matching doc.
    // ワークフローで使う変数はすべて、既定値（fallback）が 1 つに定まり、対応するドキュメント行がなければならない。
    for (const [name, info] of workflowVars.entries()) {
      expect(info.fallbacks.size, `No fallback found for ${name}`).toBe(1);
      const [fallback] = info.fallbacks;
      if (excludedNonTestVariables.has(name)) {
        expect(info.files, `Unexpected workflow for ${name}`).toEqual(
          new Set(['release.yml']),
        );
        expect(relatedRows.get(name), `Related variable ${name} drifted`).toBe(
          fallback,
        );
        expect(docRows.has(name), `${name} is outside the test table`).toBe(
          false,
        );
        continue;
      }
      const docEntry = docRows.get(name);
      expect(
        docEntry,
        `Workflow variable ${name} missing from docs`,
      ).toBeDefined();
      expect(docEntry.defaultVal, `Default mismatch for ${name}`).toBe(
        fallback,
      );
      expect(new Set(docEntry.files), `Used-in mismatch for ${name}`).toEqual(
        info.files,
      );
    }

    // A deleted workflow variable must not linger in the documentation.
    // ワークフローから削除された変数がドキュメントに残り続けてはならない。
    for (const [name, docEntry] of docRows.entries()) {
      expect(
        workflowVars.has(name),
        `Documented variable ${name} not found in test workflows`,
      ).toBe(true);
      expect(
        docEntry.files.length,
        `No workflow listed for ${name}`,
      ).toBeGreaterThan(0);
    }
    for (const name of excludedNonTestVariables) {
      expect(workflowVars.has(name), `Missing related variable ${name}`).toBe(
        true,
      );
    }
  });

  // 【補足】package.json の packageManager は pnpm の厳密なバージョン（任意で sha512 ハッシュ付き）のみ許可し、
  // `pnpm@latest` のような曖昧な指定は scripts/pnpm-package.js の getPinnedPnpmPackage() が拒否すること。
  it('accepts only an exact pnpm package-manager version', () => {
    expect(getPinnedPnpmPackage({ packageManager: 'pnpm@11.24.0' })).toBe(
      'pnpm@11.24.0',
    );
    // `corepack use pnpm@x.y.z` appends the tarball's integrity hash; the
    // bootstrap must accept the string corepack itself writes.
    // `corepack use pnpm@x.y.z` は tarball の完全性ハッシュを末尾に付け足すので、
    // 初期化処理は corepack 自身が書くその文字列を受け付けなければならない。
    const hashed =
      'pnpm@11.24.0+sha512.bd27e345e976dcb0be0b7a1228217b049a817e21b1f355c90dbe7dc46671895a8bc1e6d06c24554505ea93ea0b45f489a27ec1bfbc8de6a9659fca0f16fa0000';
    expect(getPinnedPnpmPackage({ packageManager: hashed })).toBe(hashed);
    expect(() =>
      getPinnedPnpmPackage({ packageManager: 'pnpm@latest' }),
    ).toThrow('packageManager must pin an exact pnpm version');
    expect(() =>
      getPinnedPnpmPackage({
        packageManager: 'pnpm@11.24.0+sha512.not-hex',
      }),
    ).toThrow('packageManager must pin an exact pnpm version');
  });

  // 【補足】実際の package.json の packageManager がハッシュ付きで固定されていること（改ざんされた pnpm の取得防止）。
  it('pins pnpm with the corepack integrity hash', () => {
    expect(readPackageJson().packageManager).toMatch(
      /^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/,
    );
  });

  // 【補足】.pnpmfile.mjs の readPackage フックが、内部パッケージ（@qwen-code/*）への依存指定を
  // バージョン番号や file: 指定から `workspace:*` に書き換え、外部（fixture）の file: 指定は残すこと。
  // これによりリリースでバージョンを上げても pnpm-lock.yaml が古くならない。
  it('keeps internal pnpm workspaces independent of manifest versions', () => {
    const packageJson = {
      dependencies: {
        '@qwen-code/qwen-code-core': 'file:../core',
        '@qwen-code/channel-base': '0.22.4',
        fixture: 'file:../fixture',
      },
      devDependencies: {
        '@qwen-code/acp-bridge': 'file:../acp-bridge',
      },
      optionalDependencies: {
        '@qwen-code/sdk': '0.22.4',
      },
    };

    expect(pnpmHooks.readPackage(packageJson)).toEqual({
      dependencies: {
        '@qwen-code/qwen-code-core': 'workspace:*',
        '@qwen-code/channel-base': 'workspace:*',
        fixture: 'file:../fixture',
      },
      devDependencies: {
        '@qwen-code/acp-bridge': 'workspace:*',
      },
      optionalDependencies: {
        '@qwen-code/sdk': 'workspace:*',
      },
    });
  });

  // 【補足】書き換え対象の名前集合（workspacePackageNames）が、package.json の workspaces から実際に列挙した
  // パッケージ名と完全一致すること。'!' で始まる除外パターンと 'dir/*' のワイルドカードを展開して求める。
  it('keeps the pnpm rewrite set in sync with the workspace manifests', () => {
    const { workspaces } = readPackageJson();
    const negated = workspaces
      .filter((entry) => entry.startsWith('!'))
      .map((entry) => entry.slice(1));
    const directories = [];
    for (const pattern of workspaces) {
      if (pattern.startsWith('!')) continue;
      if (pattern.endsWith('/*')) {
        const parent = pattern.slice(0, -2);
        for (const entry of readdirSync(path.join(root, parent))) {
          directories.push(`${parent}/${entry}`);
        }
      } else {
        directories.push(pattern);
      }
    }
    const names = directories
      .filter((directory) => !negated.includes(directory))
      .map((directory) => {
        const manifestPath = path.join(root, directory, 'package.json');
        if (!existsSync(manifestPath)) return undefined;
        return JSON.parse(readFileSync(manifestPath, 'utf8')).name;
      })
      .filter((name) => name !== undefined);

    // A member missing from the set keeps its release version or file:
    // specifier under pnpm, which is exactly the lockfile staleness the
    // rewrite exists to prevent.
    // 集合から漏れたメンバーは pnpm 下でもリリースバージョンや file: 指定のままになり、
    // それこそがこの書き換えで防ぎたい lockfile の陳腐化そのものだ。
    expect([...workspacePackageNames].sort()).toEqual(
      [...new Set(names)].sort(),
    );
  });

  // 【補足】npm（package.json の workspaces）と pnpm（pnpm-workspace.yaml の packages）でワークスペース範囲が同じこと。
  it('mirrors the npm workspace boundaries in pnpm-workspace.yaml', () => {
    const workspace = parse(readWorkflow('pnpm-workspace.yaml'));

    expect([...workspace.packages].sort()).toEqual(
      [...readPackageJson().workspaces].sort(),
    );
  });

  // 【補足】依存バージョンの強制上書き（overrides）も npm と pnpm で揃っていること。npm のネスト形式
  // `cliui: { 'wrap-ansi': ... }` は pnpm では `'cliui>wrap-ansi'` という書き方になる。
  it('mirrors npm overrides in pnpm-workspace.yaml', () => {
    const workspace = parse(readWorkflow('pnpm-workspace.yaml'));
    const { cliui, ...npmOverrides } = readPackageJson().overrides;

    expect(workspace.overrides).toMatchObject({
      ...npmOverrides,
      'cliui>wrap-ansi': cliui['wrap-ansi'],
    });
  });

  // 【補足】レジストリ取得の再試行回数・待ち時間・タイムアウト設定が pnpm でも維持されていること（不安定なネットワーク対策）。
  it('preserves the registry retry policy under pnpm', () => {
    const workspace = parse(readWorkflow('pnpm-workspace.yaml'));

    expect(workspace).toMatchObject({
      fetchRetries: 5,
      fetchRetryMintimeout: 20000,
      fetchRetryMaxtimeout: 120000,
      fetchTimeout: 300000,
    });
  });

  // 【補足】実リポジトリに対して scripts/check-lockfile.js を実行し、lockfile 検査と Playwright のバージョン整合検査が通ること。
  it('checks the pnpm lockfile for integrity and Playwright parity', () => {
    const result = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/check-lockfile.js')],
      { cwd: root, encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pnpm lockfile check passed.');
    // Pins the Playwright parity block's existence and happy path: deleting it,
    // or returning before it, goes red here. Its drift arms live in
    // check-lockfile.test.js, which runs the script against perturbed fixtures.
    // Playwright 整合チェックの存在と正常系を固定する: そのブロックを削除したり、手前で return したりすると
    // ここで失敗する。ずれを検出する側の分岐は check-lockfile.test.js にあり、改変したフィクスチャで検証している。
    expect(result.stdout).toContain('Playwright parity check passed.');
  });

  describe('check-lockfile failure branches', () => {
    // Each case runs the real script against a temp root holding copies of
    // the committed lockfiles with one mutation, so the detectors — not
    // today's lockfile data — are what the assertions pin.
    // 日本語
    // 各ケースは、コミット済み lockfile のコピーに 1 か所だけ手を加えた一時ルートに対して本物のスクリプトを
    // 実行する。こうすることで、検証が固定するのは「今日の lockfile の中身」ではなく「検出ロジック」になる。
    // 【補足】CHECK_LOCKFILE_ROOT 環境変数で検査対象のルートを一時ディレクトリに切り替えている。
    function runCheckLockfile(mutate) {
      const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'check-lockfile-'));
      try {
        // The Playwright parity section reads the pinned manifests as
        // well as the lockfiles, so the fixture carries them too: without
        // them the run dies on a missing package.json before reaching the
        // branch under test.
        // Playwright 整合チェックは lockfile だけでなく固定済みの manifest も読むので、フィクスチャにも含める。
        // 無いと、検証したい分岐に到達する前に package.json が無いエラーで終わってしまう。
        for (const file of [
          'pnpm-lock.yaml',
          'pnpm-workspace.yaml',
          'package.json',
          'packages/web-shell/package.json',
        ]) {
          const to = path.join(fixtureRoot, file);
          mkdirSync(path.dirname(to), { recursive: true });
          copyFileSync(path.join(root, file), to);
        }
        mutate(fixtureRoot);
        return spawnSync(
          process.execPath,
          [path.join(root, 'scripts/check-lockfile.js')],
          {
            encoding: 'utf8',
            env: { ...process.env, CHECK_LOCKFILE_ROOT: fixtureRoot },
          },
        );
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    }

    // 【補足】フィクスチャの pnpm-lock.yaml を YAML として読み込み、mutate で書き換えてから書き戻すヘルパー。
    function mutatePnpmLock(fixtureRoot, mutate) {
      const file = path.join(fixtureRoot, 'pnpm-lock.yaml');
      const lock = parse(readFileSync(file, 'utf8'));
      mutate(lock);
      writeFileSync(file, stringify(lock));
    }

    // 【補足】packages セクションが無い lockfile は「検査対象なし＝合格」ではなく失敗にすること（fail closed）。
    it('fails closed when pnpm-lock.yaml has no packages section', () => {
      const result = runCheckLockfile((fixtureRoot) => {
        writeFileSync(
          path.join(fixtureRoot, 'pnpm-lock.yaml'),
          "lockfileVersion: '9.0'\n",
        );
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('has no packages section');
    });

    // 【補足】git 依存は pnpm がバージョンではなく取得元 URL をキーにし、integrity ハッシュも持たないため、正当なものとして許容すること。
    it('accepts a git dependency pnpm keys by source instead of version', () => {
      const resolved = 'git+https://github.com/example/git-dep.git#7ae66ab2';
      const result = runCheckLockfile((fixtureRoot) =>
        mutatePnpmLock(fixtureRoot, (lock) => {
          lock.packages[`git-dep@${resolved}`] = {
            resolution: { type: 'git' },
          };
        }),
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('pnpm lockfile check passed.');
    });

    // 【補足】レジストリ由来のパッケージに integrity ハッシュが無い場合は失敗し、該当パッケージ名を表示すること。
    it('fails when a registry package loses its integrity hash', () => {
      const result = runCheckLockfile((fixtureRoot) =>
        mutatePnpmLock(fixtureRoot, (lock) => {
          lock.packages['left-pad@1.3.0'] = { resolution: {} };
        }),
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('missing "resolution.integrity"');
      expect(result.stderr).toContain('- left-pad@1.3.0');
    });
  });

  it('checks undeclared imports in web-shell shipped sources', () => {
    // web-shell is published and keeps its shipped sources in client/, so the
    // src/ globs reach none of it. Pinning the glob inside this block keeps a
    // published package from silently dropping out of the check.
    // 日本語
    // web-shell は公開パッケージで、出荷するソースを client/ に置いているため、src/ 向けの glob では一切拾われない。
    // eslint.config.js の該当ブロック内にその glob があることを固定し、公開パッケージが検査から黙って外れるのを防ぐ。
    // 【補足】「未宣言の import」= package.json の dependencies に書かずに import しているパッケージ。
    const config = readFileSync(path.join(root, 'eslint.config.js'), 'utf8');
    const start = config.indexOf(
      'A package must declare what its own sources import',
    );
    const end = config.indexOf('export-html and insight carry', start);

    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(config.slice(start, end)).toContain(
      "'packages/web-shell/client/**/*.{ts,tsx}'",
    );
  });

  // 【補足】minimumReleaseAgeExclude（公開直後のパッケージを一定期間使わない pnpm の安全機能の例外）に、
  // 自前の内部パッケージだけがバージョン指定なしで載っていること。
  it('keeps the internal release-age exception independent of the version', () => {
    const workspace = parse(
      readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
    );

    expect(workspace.minimumReleaseAgeExclude).toEqual([
      '@qwen-code/channel-base',
    ]);
  });

  it('imports packages without hard links so patch-package cannot corrupt the store', () => {
    const workspace = parse(
      readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
    );

    // The root postinstall rewrites node_modules files in place. Under
    // 'auto' or 'hardlink' those files are hard links into the
    // content-addressable store, so the rewrite corrupts the store entry and
    // every later worktree misses its --offline stage.
    // 日本語
    // ルートの postinstall（patch-package）は node_modules 内のファイルをその場で書き換える。
    // packageImportMethod が 'auto' や 'hardlink' だと、それらのファイルはコンテンツアドレス型ストア（共有キャッシュ）への
    // ハードリンクなので、書き換えがストアの実体を壊し、以降のすべての worktree で --offline インストールが失敗する。
    expect(readPackageJson().scripts.postinstall).toBe('patch-package');
    expect(['clone-or-copy', 'copy', 'clone']).toContain(
      workspace.packageImportMethod,
    );
  });

  // 【補足】pnpm-lock.yaml は pnpm が書く形式のままにするため、prettier の対象外（.prettierignore）であること。
  it('keeps the pnpm lockfile out of prettier so formatting cannot fight pnpm', () => {
    const ignored = readFileSync(path.join(root, '.prettierignore'), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));

    expect(ignored).toContain('pnpm-lock.yaml');
  });

  // 【補足】実際の pnpm-lock.yaml で、@qwen-code/channel-base への依存指定がすべて `workspace:*` になっていること。
  it('keeps channel workspace lock entries independent of release versions', () => {
    const lockfile = parse(
      readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'),
    );
    const specifiers = Object.values(lockfile.importers).flatMap((importer) =>
      ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap(
        (field) => {
          const entry = importer[field]?.['@qwen-code/channel-base'];
          return entry ? [entry.specifier] : [];
        },
      ),
    );

    expect(specifiers.length).toBeGreaterThan(0);
    expect(new Set(specifiers)).toEqual(new Set(['workspace:*']));
  });

  // 【補足】scripts/setup-worktree.js を偽の corepack（呼び出し引数をログに書くだけのスタブ）の下で実行し、
  //   1. 通常は `pnpm install --frozen-lockfile --offline` の後に `pnpm exec husky`（Git フック導入）を行う
  //   2. HUSKY=0 や独自の core.hooksPath が設定されていれば husky を実行しない（利用者の設定を尊重）
  //   3. HUSKY が未設定（現実の多くの環境）でも husky が実行される
  // ことを確認する。ログ行頭の「1 1」は QWEN_SKIP_PREPARE と QWEN_SKIP_NOTICE_GENERATION が 1 であること（prepare ビルドを省略）。
  it('bootstraps worktrees and preserves explicit hook settings', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-setup-'));
    const commandDir = path.join(binDir, 'runner bin');
    const logFile = path.join(binDir, 'corepack.log');
    mkdirSync(commandDir);
    // The stub husky has to leave the wrapper the bootstrap verifies. It is
    // confined to `.husky/_` and removed again unless a real Husky install
    // already put one there.
    // スタブの husky は、初期化処理が確認するラッパー（.husky/_/pre-commit）を残す必要がある。書き込み先は
    // `.husky/_` に限定し、本物の Husky インストールが既に置いていた場合を除いて後で削除する。
    const stubHooksDir = path.join(root, '.husky', '_');
    const hadStubHooksDir = existsSync(stubHooksDir);

    const runSetup = (envOverride = {}) => {
      writeFileSync(logFile, '');
      return spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            ...huskyTestEnv,
            ...envOverride,
            PATH: `${commandDir}${path.delimiter}${process.env.PATH ?? ''}`,
            WORKTREE_SETUP_LOG: logFile,
          },
        },
      );
    };

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(commandDir, 'corepack.cmd'),
          '@echo %QWEN_SKIP_PREPARE% %QWEN_SKIP_NOTICE_GENERATION% %*>>"%WORKTREE_SETUP_LOG%"\r\n@if not "%2"=="exec" exit /b 0\r\n@if exist ".husky\\_\\pre-commit" exit /b 0\r\n@if not exist ".husky\\_" mkdir ".husky\\_"\r\n@type nul > ".husky\\_\\pre-commit"\r\n',
        );
      } else {
        writeFileSync(
          path.join(commandDir, 'corepack'),
          '#!/bin/sh\necho "$QWEN_SKIP_PREPARE $QWEN_SKIP_NOTICE_GENERATION $*" >> "$WORKTREE_SETUP_LOG"\n[ "$2" = "exec" ] || exit 0\n[ -e .husky/_/pre-commit ] && exit 0\nmkdir -p .husky/_\n: > .husky/_/pre-commit\n',
        );
        chmodSync(path.join(commandDir, 'corepack'), 0o755);
      }

      const result = runSetup();

      expect(result.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        '1 1 pnpm install --frozen-lockfile --offline',
        '1 1 pnpm exec husky',
      ]);
      expect(runSetup({ HUSKY: '0' }).status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim()).toBe(
        '1 1 pnpm install --frozen-lockfile --offline',
      );
      expect(runSetup({ GIT_CONFIG_VALUE_0: '/custom/hooks' }).status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim()).toBe(
        '1 1 pnpm install --frozen-lockfile --offline',
      );

      // The pin above proves an explicit HUSKY value is honoured, but the
      // state every real shell and CI job is in is unset. Deleting the key
      // must still reach husky, so a gate that treats unset as disabled
      // (e.g. `!== '1'`) goes red on the missing exec line.
      // 日本語
      // 上の固定は HUSKY を明示した値が尊重されることを証明するが、現実のシェルや CI ジョブはほぼ「未設定」の状態だ。
      // キーを削除しても husky まで到達しなければならない。未設定を無効扱いする判定（例: `!== '1'`）だと、
      // exec 行が欠けてここで失敗する。
      // 【補足】Windows では環境変数名の大文字小文字が区別されないため、toUpperCase() で比較して削除している。
      const unsetEnv = {
        ...process.env,
        ...huskyTestEnv,
        PATH: `${commandDir}${path.delimiter}${process.env.PATH ?? ''}`,
        WORKTREE_SETUP_LOG: logFile,
      };
      for (const key of Object.keys(unsetEnv)) {
        if (key.toUpperCase() === 'HUSKY') delete unsetEnv[key];
      }
      writeFileSync(logFile, '');
      const unsetResult = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        { cwd: root, encoding: 'utf8', env: unsetEnv },
      );
      expect(unsetResult.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        '1 1 pnpm install --frozen-lockfile --offline',
        '1 1 pnpm exec husky',
      ]);
    } finally {
      if (!hadStubHooksDir) {
        rmSync(stubHooksDir, { recursive: true, force: true });
      }
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  /**
   * The hook logic reads `core.hooksPath` from git and asks git which root owns
   * the config husky would write. Neither is reachable from the injected
   * `GIT_CONFIG_*` constant above: it pins the value for the child's whole
   * lifetime, so the unset state — the only one where husky is asked to write —
   * cannot come from it, and ownership comes from `git rev-parse`, which
   * answers only for a real layout. These cases build throwaway trees with real
   * git commands instead: a primary checkout (`.git` directory), a linked
   * worktree and a `--separate-git-dir` clone (both `.git` files, only the
   * clone owning its config), and a directory with no repository at all. The
   * stub husky lets each case choose what husky writes and what it exits with.
   *
   * 日本語
   * フックの処理は git から `core.hooksPath` を読み、husky が書き込む設定をどのルートが所有しているかを
   * git に問い合わせる。どちらも上で注入した `GIT_CONFIG_*` 定数からは再現できない: それは子プロセスの
   * 生存期間中ずっと値を固定するので、husky に書き込みを頼む唯一の状態である「未設定」を作れないし、
   * 所有者は `git rev-parse` が実際のディレクトリ構成に対してしか答えない。そこで各ケースは本物の git コマンドで
   * 使い捨てのツリーを作る: 通常のチェックアウト（`.git` ディレクトリ）、リンクされた worktree と
   * `--separate-git-dir` のクローン（どちらも `.git` ファイルだが、設定を所有するのはクローンだけ）、
   * そしてリポジトリが無いディレクトリ。スタブの husky により、各ケースで husky が何を書き、どの終了コードで
   * 終わるかを選べる。
   * 【補足】要点: worktree では設定（.git/config）が本体リポジトリと共有なので、そこから husky を実行すると
   * 本体の core.hooksPath を勝手に書き換えてしまう。それを避けるため「設定を所有する場合だけ」フックを入れる。
   */
  it('installs hooks only where the checkout owns the repository config', () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-hooks-'));
    const commandDir = path.join(sandbox, 'bin');
    const primary = path.join(sandbox, 'primary');
    const linked = path.join(sandbox, 'linked');
    const separate = path.join(sandbox, 'separate');
    const separateGitDir = path.join(sandbox, 'separate-git');
    const noRepo = path.join(sandbox, 'no-repo');
    const logFile = path.join(sandbox, 'corepack.log');
    const emptyConfig = path.join(sandbox, 'empty-config');
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_COUNT: '0',
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_SYSTEM: emptyConfig,
    };
    const installLine = '1 1 pnpm install --frozen-lockfile --offline';
    const huskyLine = '1 1 pnpm exec husky';

    try {
      mkdirSync(commandDir, { recursive: true });
      writeFileSync(emptyConfig, '');

      // Stands in for husky: logs the invocation like the neighbouring stubs,
      // then writes what husky writes and exits as the case asks.
      // husky の代役: 隣のスタブと同様に呼び出しをログに記録し、husky が書くものを書いて、ケースの指定どおりに終了する。
      // 【補足】STUB_HUSKY_EXIT（終了コード）、STUB_HUSKY_SETS_HOOKS_PATH（core.hooksPath を設定するか）、
      // STUB_HUSKY_WRITES_HOOKS（フックファイルを書くか）の環境変数で挙動を切り替える。
      const stub =
        process.platform === 'win32'
          ? '@echo %QWEN_SKIP_PREPARE% %QWEN_SKIP_NOTICE_GENERATION% %*>>"%WORKTREE_SETUP_LOG%"\r\n@if not "%2"=="exec" exit /b 0\r\n@if not "%STUB_HUSKY_EXIT%"=="" exit /b %STUB_HUSKY_EXIT%\r\n@if "%STUB_HUSKY_SETS_HOOKS_PATH%"=="1" git config core.hooksPath .husky/_\r\n@if not "%STUB_HUSKY_WRITES_HOOKS%"=="1" exit /b 0\r\n@if not exist ".husky\\_" mkdir ".husky\\_"\r\n@type nul > ".husky\\_\\pre-commit"\r\n'
          : '#!/bin/sh\necho "$QWEN_SKIP_PREPARE $QWEN_SKIP_NOTICE_GENERATION $*" >> "$WORKTREE_SETUP_LOG"\n[ "$2" = "exec" ] || exit 0\n[ -z "$STUB_HUSKY_EXIT" ] || exit "$STUB_HUSKY_EXIT"\n[ "$STUB_HUSKY_SETS_HOOKS_PATH" = "1" ] && git config core.hooksPath .husky/_\n[ "$STUB_HUSKY_WRITES_HOOKS" = "1" ] && mkdir -p .husky/_ && : > .husky/_/pre-commit\nexit 0\n';
      writeFileSync(
        path.join(
          commandDir,
          process.platform === 'win32' ? 'corepack.cmd' : 'corepack',
        ),
        stub,
      );
      if (process.platform !== 'win32') {
        chmodSync(path.join(commandDir, 'corepack'), 0o755);
      }

      // 【補足】seedCheckout: 最小限の package.json と本物の setup-worktree.js / pnpm-package.js をコピーし、
      // 各フィクスチャをリポジトリのように見せる。git: 空の設定ファイルを使う git 実行ヘルパー。
      // 以下で 4 種類のツリー（primary / linked worktree / separate-git-dir クローン / リポジトリなし）を作る。
      const seedCheckout = (checkout) => {
        mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
        writeFileSync(
          path.join(checkout, 'package.json'),
          `${JSON.stringify({ packageManager: 'pnpm@11.24.0' }, null, 2)}\n`,
        );
        for (const script of ['setup-worktree.js', 'pnpm-package.js']) {
          writeFileSync(
            path.join(checkout, 'scripts', script),
            readFileSync(path.join(root, 'scripts', script), 'utf8'),
          );
        }
      };
      const git = (args, cwd) =>
        spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv });
      const identity = [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.com',
      ];

      seedCheckout(primary);
      expect(git(['init', '--quiet', primary], sandbox).status).toBe(0);
      expect(git(['add', '--all'], primary).status).toBe(0);
      expect(
        git([...identity, 'commit', '--quiet', '-m', 'fixture'], primary)
          .status,
      ).toBe(0);
      expect(
        git(['worktree', 'add', '--quiet', '--detach', linked], primary).status,
      ).toBe(0);
      expect(
        git(
          [
            'clone',
            '--quiet',
            '--separate-git-dir',
            separateGitDir,
            primary,
            separate,
          ],
          sandbox,
        ).status,
      ).toBe(0);
      seedCheckout(noRepo);

      const runSetup = (checkout, huskyStub = {}) => {
        writeFileSync(logFile, '');
        return spawnSync(
          process.execPath,
          [path.join(checkout, 'scripts', 'setup-worktree.js')],
          {
            cwd: checkout,
            encoding: 'utf8',
            env: {
              ...process.env,
              HUSKY: '1',
              STUB_HUSKY_SETS_HOOKS_PATH: huskyStub.setsHooksPath ? '1' : '0',
              STUB_HUSKY_WRITES_HOOKS: huskyStub.writesHooks ? '1' : '0',
              STUB_HUSKY_EXIT: huskyStub.exit ?? '',
              PATH: `${commandDir}${path.delimiter}${process.env.PATH ?? ''}`,
              WORKTREE_SETUP_LOG: logFile,
              // Read and write the throwaway trees' own config rather than the
              // host checkout's, which already carries `core.hooksPath`.
              // 既に `core.hooksPath` を持つホスト側チェックアウトの設定ではなく、使い捨てツリー自身の設定を読み書きさせる。
              GIT_CONFIG_COUNT: '0',
              GIT_CONFIG_GLOBAL: emptyConfig,
              GIT_CONFIG_SYSTEM: emptyConfig,
            },
          },
        );
      };
      const hooksPathIsSet = (checkout) =>
        git(['config', '--get', 'core.hooksPath'], checkout).status === 0;
      const resetPrimaryHooks = () => {
        git(['config', '--unset', 'core.hooksPath'], primary);
        rmSync(path.join(primary, '.husky'), { recursive: true, force: true });
      };

      // A linked worktree with the key unset must not let husky add it to the
      // config every worktree of the repository shares.
      // キーが未設定のリンク worktree では、リポジトリの全 worktree が共有する設定に husky がキーを追加してはならない。
      const linkedRun = runSetup(linked, {
        setsHooksPath: true,
        writesHooks: true,
      });
      expect(linkedRun.status).toBe(0);
      expect(linkedRun.stdout).toContain('skipping Husky');
      // The skip leaves the worktree hook-less until it is re-run after the
      // primary installs, so the notice must carry that recovery path.
      // スキップすると、本体チェックアウトでフックを入れた後に再実行するまでこの worktree にはフックが無いので、
      // 通知メッセージにはその復旧手順を含めなければならない。
      expect(linkedRun.stdout).toContain(
        'Re-run this script here once hooks are installed in the primary checkout.',
      );
      expect(readFileSync(logFile, 'utf8').trim()).toBe(installLine);
      expect(hooksPathIsSet(primary)).toBe(false);
      expect(existsSync(path.join(linked, '.husky'))).toBe(false);

      // The primary checkout owns the config husky writes, so the same unset
      // key installs hooks there.
      // 本体チェックアウトは husky が書く設定を所有しているので、同じ未設定状態ならそこではフックを入れる。
      const primaryRun = runSetup(primary, {
        setsHooksPath: true,
        writesHooks: true,
      });
      expect(primaryRun.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        installLine,
        huskyLine,
      ]);
      expect(hooksPathIsSet(primary)).toBe(true);
      expect(existsSync(path.join(primary, '.husky', '_', 'pre-commit'))).toBe(
        true,
      );

      // A `.git` file does not by itself mean another root owns the config: a
      // `--separate-git-dir` clone owns its own, so hooks install there.
      // `.git` が「ファイル」であること自体は、別のルートが設定を所有していることを意味しない:
      // `--separate-git-dir` のクローンは自分の設定を所有しているので、そこにはフックを入れる。
      const separateRun = runSetup(separate, {
        setsHooksPath: true,
        writesHooks: true,
      });
      expect(separateRun.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        installLine,
        huskyLine,
      ]);
      expect(hooksPathIsSet(separate)).toBe(true);

      // With no repository at all there is no config to write, so husky is
      // skipped rather than run into its `.git can't be found` soft failure.
      // リポジトリが無ければ書く設定も無いので、husky を実行して `.git can't be found` の軽い失敗をさせるのではなく、スキップする。
      const noRepoRun = runSetup(noRepo, {
        setsHooksPath: true,
        writesHooks: true,
      });
      expect(noRepoRun.status).toBe(0);
      expect(noRepoRun.stdout).toContain('skipping Husky');
      expect(readFileSync(logFile, 'utf8').trim()).toBe(installLine);
      expect(existsSync(path.join(noRepo, '.husky'))).toBe(false);

      // A husky that configures the hooks path but writes no wrappers still
      // ships a hook-less checkout, so the on-disk half fires on its own.
      // フックパスは設定したがラッパーを書かなかった husky では、結局フックの無いチェックアウトになるので、
      // ディスク上のファイル確認の側だけで失敗を検出する。
      resetPrimaryHooks();
      const configOnly = runSetup(primary, { setsHooksPath: true });
      expect(configOnly.status).toBe(1);
      expect(configOnly.stderr).toContain('Husky did not install hooks');

      // A husky that exits 0 having written nothing fails closed too.
      // 何も書かずに 0 で終了した husky も同様に失敗扱い（fail closed）にする。
      resetPrimaryHooks();
      const hookless = runSetup(primary);
      expect(hookless.status).toBe(1);
      expect(hookless.stderr).toContain('Husky did not install hooks');

      // A husky that fails outright decides the exit code, not the install
      // result that preceded it.
      // husky 自体が失敗した場合は、その前のインストール結果ではなく husky の終了コードがスクリプトの終了コードになる。
      const failing = runSetup(primary, { exit: '7' });
      expect(failing.status).toBe(7);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        installLine,
        huskyLine,
      ]);

      // A git that answers but refuses to read the config (a shared pool's
      // dubious-ownership exit 128, a config error) is not "key unset": the
      // read failure must surface rather than land on a skip branch with a
      // green exit. A script stub cannot shadow git.exe on Windows.
      // 日本語
      // 応答はするが設定の読み取りを拒否する git（共有プールでの所有者不審エラー exit 128 や設定エラー）は
      // 「キー未設定」ではない: 読み取り失敗はスキップ分岐で成功終了するのではなく、表に出さなければならない。
      // Windows ではスクリプトのスタブで git.exe を上書きできないので、このケースは Windows 以外のみ。
      if (process.platform !== 'win32') {
        writeFileSync(path.join(commandDir, 'git'), '#!/bin/sh\nexit 128\n');
        chmodSync(path.join(commandDir, 'git'), 0o755);
        const unreadable = runSetup(primary, {
          setsHooksPath: true,
          writesHooks: true,
        });
        expect(unreadable.status).toBe(1);
        expect(unreadable.stdout).not.toContain('skipping Husky');
        expect(unreadable.stderr).toContain('could not read core.hooksPath');
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    // 【補足】Windows 専用: PATH 環境変数が `Path` という大文字小文字で存在する場合も正しく読むこと。
    'resolves the path variable under its native Windows casing',
    () => {
      const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-path-'));
      const commandDir = path.join(binDir, 'runner bin');
      const logFile = path.join(binDir, 'corepack.log');
      mkdirSync(commandDir);

      try {
        writeFileSync(
          path.join(commandDir, 'corepack.cmd'),
          '@echo %QWEN_SKIP_PREPARE% %QWEN_SKIP_NOTICE_GENERATION% %*>>"%WORKTREE_SETUP_LOG%"\r\n',
        );

        // Native shells expose the path variable as `Path`; a case-sensitive
        // `env.PATH` read on the spread object would miss it and report
        // Corepack unavailable.
        // ネイティブのシェルはパス変数を `Path` として公開する。スプレッドしたオブジェクトで大文字小文字を区別して
        // `env.PATH` を読むと見落とし、Corepack が無いと誤報告してしまう。
        // 【補足】process.env は大文字小文字を区別しないが、`{ ...process.env }` でコピーした普通のオブジェクトは区別する。
        const env = {
          ...process.env,
          ...huskyTestEnv,
          WORKTREE_SETUP_LOG: logFile,
        };
        delete env.PATH;
        delete env.Path;
        delete env.HUSKY;
        env.Path = `${commandDir}${path.delimiter}${process.env.Path ?? process.env.PATH ?? ''}`;
        env.Husky = '0';

        const result = spawnSync(
          process.execPath,
          [path.join(root, 'scripts/setup-worktree.js')],
          {
            cwd: root,
            encoding: 'utf8',
            env,
          },
        );

        expect(result.status).toBe(0);
        expect(readFileSync(logFile, 'utf8').trim()).toBe(
          '1 1 pnpm install --frozen-lockfile --offline',
        );
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】PATH に corepack が無ければ、分かりやすいメッセージ「Corepack is required」で終了コード 1 になること。
  it('fails closed when Corepack is unavailable', () => {
    const binDir = mkdtempSync(
      path.join(tmpdir(), 'qwen-worktree-no-corepack-'),
    );
    const env = { ...process.env, PATH: binDir };
    for (const name of Object.keys(env)) {
      if (name !== 'PATH' && name.toUpperCase() === 'PATH') delete env[name];
    }

    try {
      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        { cwd: root, encoding: 'utf8', env },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Corepack is required');
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】実行ビットの無い corepack が PATH にあっても選ばず、同じく「Corepack is required」で失敗すること。
    'ignores a PATH entry that cannot be executed',
    () => {
      // A `corepack` left without its exec bit by a half-removed toolchain
      // used to be chosen anyway, and the spawn then died with EACCES instead
      // of the actionable message below.
      // 中途半端に削除されたツールチェーンが残した、実行ビットの無い `corepack` が以前はそのまま選ばれ、
      // 下の対処法付きメッセージではなく EACCES（権限エラー）で起動に失敗していた。
      const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-noexec-'));
      const env = { ...process.env, PATH: binDir };

      try {
        writeFileSync(path.join(binDir, 'corepack'), '#!/bin/sh\nexit 0\n');
        chmodSync(path.join(binDir, 'corepack'), 0o644);

        const result = spawnSync(
          process.execPath,
          [path.join(root, 'scripts/setup-worktree.js')],
          { cwd: root, encoding: 'utf8', env },
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Corepack is required');
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ローカルの pnpm ストアに必要なパッケージが揃っておらず `--offline` インストールが失敗したら、
  // `--prefer-offline`（キャッシュ優先で、足りない分だけレジストリから取得）で再試行すること。
  // スタブの corepack は 4 番目の引数が --offline のときだけ失敗する。
  it('falls back to registry access when the pnpm store is incomplete', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-fallback-'));
    const logFile = path.join(binDir, 'corepack.log');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'corepack.cmd'),
          '@echo %QWEN_SKIP_PREPARE% %QWEN_SKIP_NOTICE_GENERATION% %*>>"%WORKTREE_SETUP_LOG%"\r\n@if "%4"=="--offline" exit /b 1\r\n',
        );
      } else {
        writeFileSync(
          path.join(binDir, 'corepack'),
          '#!/bin/sh\necho "$QWEN_SKIP_PREPARE $QWEN_SKIP_NOTICE_GENERATION $*" >> "$WORKTREE_SETUP_LOG"\n[ "$4" != "--offline" ]\n',
        );
        chmodSync(path.join(binDir, 'corepack'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        {
          cwd: root,
          encoding: 'utf8',
          // `PATH` holds only the stub directory, so the fallback stays pinned
          // as needing no ambient tooling: with no git to resolve a repository
          // the hook step reports itself skipped rather than failing an install
          // that succeeded.
          // `PATH` にはスタブのディレクトリしか入れないので、このフォールバックは周囲のツールに依存しないことが固定される:
          // リポジトリを解決する git が無ければ、フックの手順は自分をスキップ扱いと報告し、成功したインストールを失敗させない。
          env: {
            ...process.env,
            HUSKY: '1',
            PATH: binDir,
            WORKTREE_SETUP_LOG: logFile,
          },
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('skipping Husky');
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        '1 1 pnpm install --frozen-lockfile --offline',
        '1 1 pnpm install --frozen-lockfile --prefer-offline',
      ]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  // 【補足】corepack が Ctrl+C（SIGINT）で中断されたら、setup-worktree.js も 130（128+SIGINT の番号 2）で終了し、
  // 中断を呼び出し元（シェルや CI）に正しく伝えること。成功（0）や一般エラー（1）に化けないことの確認。
  it('preserves a worktree bootstrap interrupt status', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-worktree-signal-'));
    const logFile = path.join(binDir, 'corepack.log');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'corepack.cmd'),
          '@echo called>>"%WORKTREE_SETUP_LOG%"\r\n@exit /b 130\r\n',
        );
      } else {
        writeFileSync(
          path.join(binDir, 'corepack'),
          '#!/bin/sh\necho called >> "$WORKTREE_SETUP_LOG"\nkill -INT $$\n',
        );
        chmodSync(path.join(binDir, 'corepack'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/setup-worktree.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            WORKTREE_SETUP_LOG: logFile,
          },
        },
      );

      expect(result.status).toBe(130);
      expect(readFileSync(logFile, 'utf8').trim()).toBe('called');
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  // 【補足】@qwen-code/node-repl-mcp は独立してバージョン管理するパッケージ（INDEPENDENT_PACKAGES）であり、
  // scripts/version.js がリリース時の一括バージョン更新から除外していること。
  it('does not couple Node REPL to Qwen release versions', () => {
    const versionScript = readFileSync(
      path.join(root, 'scripts/version.js'),
      'utf8',
    );

    expect(versionScript).toContain('INDEPENDENT_PACKAGES.map((name)');
    expect(INDEPENDENT_PACKAGES).toContain('@qwen-code/node-repl-mcp');
  });

  // 【補足】.github/workflows/pnpm-worktree-smoke.yml が Linux/macOS/Windows の 3 OS で実際に
  // setup-worktree.js を実行し、ワークスペースリンクの解決・作業ツリーが汚れないことを順番どおり確認していること。
  it('smoke-tests the real worktree bootstrap on every supported host', () => {
    const workflow = parse(
      readWorkflow('.github/workflows/pnpm-worktree-smoke.yml'),
    );
    const job = workflow.jobs.install;

    expect(job.strategy.matrix.os).toEqual([
      'ubuntu-latest',
      'macos-latest',
      'windows-latest',
    ]);
    expect(job.strategy['fail-fast']).toBe(false);
    expect(
      job.steps.find(
        (step) => step.name === 'Install frozen pnpm worktree dependencies',
      )?.run,
    ).toBe('node scripts/setup-worktree.js');

    // The pnpm linker only materializes declared dependencies, so a
    // workspace import that npm's hoisting hides breaks typecheck and tests
    // in the bootstrapped tree; resolve one through the worst offender.
    // pnpm のリンカーは宣言された依存だけを配置するので、npm の巻き上げ（hoisting）で隠れていた
    // ワークスペースの import は、初期化したツリーで型チェックやテストを壊す。最も問題を起こしやすい
    // パッケージ（vscode-ide-companion）から 1 つ解決してみる。
    const resolveCheck = job.steps.find(
      (step) => step.name === 'Verify workspace links resolve',
    );
    expect(resolveCheck?.run).toContain(
      '@qwen-code/qwen-code-core/package.json',
    );
    expect(resolveCheck?.run).toContain('packages/vscode-ide-companion');

    // `git diff --exit-code` misses untracked files; the install must leave
    // the porcelain output empty on every host, including Windows (hence
    // the explicit POSIX shell).
    // `git diff --exit-code` は未追跡ファイルを見逃す。インストール後は、Windows を含むすべてのホストで
    // porcelain 出力が空でなければならない（だから明示的に POSIX シェル bash を指定している）。
    const cleanCheck = job.steps.find(
      (step) => step.name === 'Ensure bootstrap keeps the worktree clean',
    );
    expect(cleanCheck?.shell).toBe('bash');
    expect(cleanCheck?.run).toContain('git status --porcelain');

    // The checks only mean anything after the install; pin the order.
    // 確認はインストールの後でなければ意味が無いので、ステップの順序を固定する。
    const stepNames = job.steps.map((step) => step.name);
    expect(
      stepNames.indexOf('Install frozen pnpm worktree dependencies'),
    ).toBeLessThan(stepNames.indexOf('Verify workspace links resolve'));
    expect(stepNames.indexOf('Verify workspace links resolve')).toBeLessThan(
      stepNames.indexOf('Ensure bootstrap keeps the worktree clean'),
    );

    // A post-merge run is the only witness of a regression on main, so
    // consecutive merges must not cancel each other.
    // main での退行を目撃できるのはマージ後の実行だけなので、連続したマージ同士でキャンセルし合ってはならない
    // （PR のときだけ cancel-in-progress を有効にする）。
    expect(workflow.concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );

    // Substring check on the raw job text: an exact `step.run` match is
    // bypassed by any other spelling of a build step (block scalar,
    // compound command).
    // ジョブの生テキストに対して部分文字列で確認する: `step.run` の完全一致だと、ビルドステップを
    // 別の書き方（ブロックスカラーや複合コマンド）で書かれたときにすり抜けられるため。
    // 【補足】このスモークテストは prepare ビルドなしで動くことの確認なので、ビルドを含めてはいけない。
    const installJob = getWorkflowJob(
      readWorkflow('.github/workflows/pnpm-worktree-smoke.yml'),
      'install',
    );
    expect(installJob).not.toContain('npm run build');
    expect(installJob).not.toContain('node scripts/build.js');
  });

  // 【補足】依存関係に影響しうるファイルが変わったときに、スモークワークフローが起動する paths 設定になっていること。
  it('runs the pnpm smoke workflow when a dependency input changes', () => {
    const workflow = parse(
      readWorkflow('.github/workflows/pnpm-worktree-smoke.yml'),
    );
    // The install validates pnpm-lock.yaml against the workspace manifests,
    // so these are the inputs that can change its result.
    // インストールは pnpm-lock.yaml をワークスペースの manifest と照合するので、結果を変えうる入力はこれらのファイルだ。
    const expectedPaths = [
      '.github/workflows/pnpm-worktree-smoke.yml',
      '.npmrc',
      '.pnpmfile.mjs',
      'package.json',
      'packages/*/package.json',
      '!packages/desktop/package.json',
      '!packages/live-host/package.json',
      '!packages/mobile-shell/package.json',
      'packages/channels/*/package.json',
      'integrations/*/package.json',
      'patches/**',
      'packages/audio-capture/install.js',
      'packages/core/scripts/postinstall.js',
      'packages/vscode-ide-companion/scripts/generate-notices.js',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'scripts/generate-git-commit-info.js',
      'scripts/prepare.js',
      'scripts/pnpm-package.js',
      'scripts/setup-worktree.js',
    ];

    expect(workflow.on.pull_request.paths).toEqual(expectedPaths);
    expect(workflow.on.push.paths).toEqual(expectedPaths);
  });

  // 【補足】scripts/build.js の再帰ビルド（pnpm -r）が qwen-live デーモンを除外していないこと。
  it('includes the standalone qwen-live daemon in recursive root builds', () => {
    const buildScript = readFileSync(
      path.join(root, 'scripts/build.js'),
      'utf8',
    );

    expect(buildScript).toContain('corepack pnpm -r');
    expect(buildScript).not.toContain('!@qwen-code/qwen-live');
    expect(readPackageJson().workspaces).toContain('packages/*');
  });

  // 【補足】scripts/build.js は patches/ink+*.patch（patch-package による ink ライブラリの修正）が未適用かどうかを、
  // 「パッチが新規作成するファイル（sentinel）」の有無で判定し、無ければ postinstall を実行する。
  // その sentinel が本当にパッチで新規作成されるファイルであることを確認する。
  it('detects an unapplied ink patch by a file the patch creates', () => {
    const buildScript = readFileSync(
      path.join(root, 'scripts/build.js'),
      'utf8',
    );
    const sentinel = buildScript.match(
      /'node_modules\/ink\/build\/([^']+)'/,
    )?.[1];
    expect(sentinel).toBeDefined();
    expect(buildScript).toContain('npm run postinstall');

    const inkPatch = readdirSync(path.join(root, 'patches')).find((name) =>
      name.startsWith('ink+'),
    );
    expect(inkPatch).toBeDefined();
    const created = readFileSync(path.join(root, 'patches', inkPatch), 'utf8')
      .split(/^diff --git /m)
      .find((file) =>
        file.startsWith(`a/node_modules/ink/build/${sentinel} b/node_modules/`),
      );
    // The sentinel only proves the patch is missing if no published ink ships
    // it, i.e. the patch must create the file rather than edit an existing one.
    // sentinel が「パッチ未適用」の証拠になるのは、公開版の ink がそのファイルを含まない場合だけ。
    // つまりパッチは既存ファイルの編集ではなく、そのファイルの新規作成でなければならない。
    expect(created).toContain('new file mode');
  });

  // 【補足】ルートの build スクリプトの Node ヒープ上限（--max-old-space-size）が 6144MB 以上であること。
  it('keeps the root build above the heap ceiling that broke the CLI compile', () => {
    const { build } = readPackageJson().scripts;
    const cap = heapCap(build);
    expect(cap).toBeDefined();
    // The CLI's TypeScript compile crossed the previous 4 GiB ceiling on the
    // shared pool and failed the Java daemon E2E leg before any test ran
    // (#14835). Keep the build-time cap at or above the 6144 MB that fixed it.
    // CLI の TypeScript コンパイルが共有プール上で以前の上限 4 GiB を超え、テストが 1 つも走る前に
    // Java デーモンの E2E レーンを失敗させた（#14835）。ビルド時の上限は、それを直した 6144 MB 以上に保つ。
    expect(Number(cap)).toBeGreaterThanOrEqual(6144);
  });

  // 【補足】pnpm-workspace.yaml の nodeOptions（pnpm 経由のスクリプト実行時のヒープ上限）も 6144MB 以上で、
  // かつルート build の上限以上であること。
  it('keeps the pnpm prepare build above the heap ceiling and the root build cap', () => {
    const { nodeOptions } = parse(readWorkflow('pnpm-workspace.yaml'));
    const pnpmCap = heapCap(nodeOptions);
    const buildCap = heapCap(readPackageJson().scripts.build);
    expect(pnpmCap).toBeDefined();
    expect(buildCap).toBeDefined();
    // The pnpm prepare path compiles the same CLI project that crossed the
    // 4 GiB ceiling in #14823; #14827 raised this cap, so pin it beside the
    // root build script instead of leaving one half of the fix unguarded.
    // pnpm の prepare 経路は、#14823 で 4 GiB を超えたのと同じ CLI プロジェクトをコンパイルする。#14827 で
    // この上限を引き上げたので、修正の片方を無防備にしないよう、ルートの build スクリプトと並べて固定する。
    expect(Number(pnpmCap)).toBeGreaterThanOrEqual(6144);
    // pnpm replaces NODE_OPTIONS for every package script, so this cap — not
    // the root build script's — governs `tsc --build` on both the explicit
    // and install-time paths. A raise on the root entry point intended for
    // that compile must be mirrored here.
    // pnpm はすべてのパッケージスクリプトで NODE_OPTIONS を置き換えるので、明示的なビルドとインストール時の
    // どちらの経路でも `tsc --build` を支配するのは、ルート build スクリプトではなくこの上限だ。
    // そのコンパイルのためにルート側を引き上げたら、ここにも反映しなければならない。
    expect(Number(pnpmCap)).toBeGreaterThanOrEqual(Number(buildCap));
  });

  // 【補足】packages/web-shell の build スクリプトが、ヒープ上限 4096MB 以上を「ビルド全体」に適用していること。
  it('keeps the web-shell build heap cap wrapping the whole build chain', () => {
    const webshellPkg = JSON.parse(
      readFileSync(
        path.join(root, 'packages/web-shell', 'package.json'),
        'utf8',
      ),
    );
    const { build } = webshellPkg.scripts;
    const cap = heapCap(build);
    expect(cap).toBeDefined();
    // #16859: the v0.27.2 VSCode companion release OOMed on both macOS legs
    // (run 42884546167) — V8's default heap is 2 GiB on runners below 15 GB
    // of RAM, while the web-shell build peaks at ~2.05-2.25 GB. Repro
    // bracketed the minimum viable cap in (2048, 2176] MB; 4096 gives ~2x
    // headroom.
    // #16859: v0.27.2 の VSCode companion リリースが macOS の両レーンでメモリ不足（OOM）になった
    // （run 42884546167）。RAM 15 GB 未満のランナーでは V8 の既定ヒープは 2 GiB だが、web-shell のビルドは
    // ピーク時に約 2.05〜2.25 GB 使う。再現実験で最低限必要な上限は (2048, 2176] MB の範囲と分かった。
    // 4096 なら約 2 倍の余裕がある。
    expect(Number(cap)).toBeGreaterThanOrEqual(4096);
    // The cap must wrap the whole chain: cross-env only on the head of an
    // `a && b` script drops every later step back to the default heap, so
    // build must be exactly cross-env wrapping the build:steps delegate —
    // any inserted or appended step would escape the raised cap.
    // 上限はチェーン全体を包まなければならない: `a && b` 形式のスクリプトの先頭だけに cross-env を付けると、
    // 後続のステップはすべて既定のヒープに戻ってしまう。だから build は「cross-env で build:steps への委譲を
    // 包むだけ」と完全一致させる——途中や末尾にステップを足すと、引き上げた上限から漏れてしまう。
    expect(build).toMatch(
      /^cross-env NODE_OPTIONS="--max-old-space-size=\d+" npm run build:steps$/,
    );
    expect(webshellPkg.scripts['build:steps']).toBeDefined();
  });

  // 【補足】scripts/build.js の pnpm --filter セレクター（CLI とその依存パッケージだけを選ぶ）を実際に
  // `pnpm list` で評価し、必要なパッケージを含み、同名のルート（パス ''）や無関係なパッケージを含まないこと。
  it('selects the CLI dependency closure without selecting the same-named root', () => {
    const buildScript = readFileSync(
      path.join(root, 'scripts/build.js'),
      'utf8',
    );
    const selector = buildScript.match(/\? '--filter "([^"]+)"/)?.[1];
    expect(selector).toBeDefined();
    const result = spawnSync(
      'corepack',
      ['pnpm', '--filter', selector, 'list', '--depth', '-1', '--json'],
      { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' },
    );
    expect(result.status, result.stderr).toBe(0);
    const paths = JSON.parse(result.stdout).map((pkg) =>
      path.relative(root, pkg.path).replaceAll('\\', '/'),
    );
    expect(paths).toEqual(
      expect.arrayContaining([
        'packages/cli',
        'packages/core',
        'packages/browser-use',
        'packages/sdk-typescript',
        'packages/web-shell',
        'packages/web-templates',
      ]),
    );
    expect(paths).not.toContain('');
    expect(paths).not.toContain('packages/mobile-mcp');
    expect(paths).not.toContain('packages/vscode-ide-companion');
  });

  // 【補足】scripts/version.js がリリース時に Mem0 / Teams 拡張の qwen-extension.json の version も更新し、
  // prettier で整形していること。
  it('keeps the Mem0 and Teams extension manifests aligned with release versions', () => {
    const versionScript = readFileSync(
      path.join(root, 'scripts/version.js'),
      'utf8',
    );

    expect(versionScript).toContain(
      "'integrations/external-context-mem0/qwen-extension.json'",
    );
    expect(versionScript).toContain(
      "'packages/channels/msteams/qwen-extension.json'",
    );
    expect(versionScript).toContain('for (const manifestPath of [');
    expect(versionScript).toContain('const manifest = readJson(manifestPath);');
    expect(versionScript).toContain('manifest.version = newVersion');
    expect(versionScript).toContain('writeJson(manifestPath, manifest);');
    expect(versionScript).toContain(
      'run(`npx prettier --experimental-cli --write ${manifestPath}`);',
    );
  });

  // 【補足】CI のユニットテストレーン（ci.yml の test ジョブ → .github/scripts/ci/run-unit-test-lanes.sh）が
  // Vitest の --retry とワーカー RPC タイムアウト時のスイート再実行を正しく配線していることを確認する。
  // 混雑したホストでの偶発的な失敗（flaky）を再試行で吸収しつつ、本当の故障は毎回失敗させるため。
  it('lets the CI unit lane retry a contended attempt', () => {
    // Identical work measures 6.7min or 36min on this fleet depending only on
    // which host the job lands on, and the same commit run three times failed
    // three disjoint test sets (#10490). A retry lets that pass; a real break
    // still fails every attempt. The release lane already runs this way.
    // 日本語
    // 同じ処理でも、このランナー群ではジョブがどのホストに載るかだけで 6.7 分にも 36 分にもなり、同じコミットを
    // 3 回実行したら互いに重ならない 3 つのテスト集合が失敗した（#10490）。再試行すればそれは通るし、
    // 本当の故障はすべての試行で失敗する。リリースレーンは既にこの方式で動いている。
    const packageJson = readPackageJson();
    // `test:ci` ends in `&&`, so args appended to it would reach only
    // `test:scripts`. The workspaces half is its own script, ending in `--`,
    // so a flag appended to it reaches every workspace's vitest.
    // `test:ci` は `&&` で終わるので、末尾に足した引数は `test:scripts` にしか届かない。ワークスペース側は
    // 末尾が `--` の独立したスクリプトなので、そこに足したフラグは各ワークスペースの vitest に届く。
    expect(packageJson.scripts['test:ci:workspaces']).toMatch(/--$/);
    expect(packageJson.scripts['test:ci:workspaces']).toContain(
      'npm run test:ci --workspaces --if-present',
    );
    expect(packageJson.scripts['test:ci']).toBe(
      'npm run test:ci:workspaces && npm run test:scripts',
    );
    // test:scripts passes its args on to the scripts/tests Vitest run, which
    // CI's side lane runs as its own script.
    // test:scripts は引数を scripts/tests の Vitest 実行に渡す。CI のサイドレーンはそれを独立したスクリプトとして実行する。
    expect(packageJson.scripts['test:scripts']).toBe(
      'npm run test:standalone:runtimes:ci && npm run test:scripts:unit --',
    );
    expect(packageJson.scripts['test:scripts:unit']).toBe(
      'vitest run --config ./scripts/tests/vitest.config.ts',
    );

    const step = getWorkflowStep(
      getWorkflowJob(readWorkflow('.github/workflows/ci.yml'), 'test'),
      'Run tests and generate reports',
    );
    expect(step).toContain(
      'VITEST_RETRY: "${{ vars.QWEN_CI_VITEST_RETRY || \'2\' }}"',
    );
    // The lane's own retry is a separate lever from --retry above: it re-runs
    // a whole workspace suite whose every test passed and whose only unhandled
    // error was Vitest's worker RPC budget. The lane script's tests prove the
    // script obeys the knob; nothing else proves CI sets it, so dropping this
    // line while resolving a conflict silently pins the default forever.
    // 日本語
    // レーン自身の再試行は上の --retry とは別の仕組みだ: 全テストが成功し、未処理エラーが Vitest のワーカー RPC の
    // 時間切れだけだったワークスペースのスイートを丸ごと再実行する。レーンスクリプトのテストはスクリプトが
    // この設定に従うことを証明するが、CI がそれを設定していることは他の何も証明しない。コンフリクト解消中に
    // この行を落とすと、既定値が黙って永久に固定されてしまう。
    expect(step).toContain(
      'QWEN_CI_RPC_RETRY: "${{ vars.QWEN_CI_RPC_RETRY || \'1\' }}"',
    );
    // 'off' must omit the flag rather than pass --retry=0, which would
    // outrank a workspace's own config-level retry (sdk-typescript).
    // 'off' のときは --retry=0 を渡すのではなくフラグ自体を省くこと。--retry=0 だとワークスペース独自の
    // 設定レベルの retry（sdk-typescript）より優先されてしまう。
    expect(step).toContain('[ "${VITEST_RETRY}" != \'off\' ]');
    expect(step).toContain(
      'retry_arg=(--shard="${UNIT_TEST_SHARD}" --passWithNoTests)',
    );
    expect(step).toContain('retry_arg+=(--retry="${VITEST_RETRY}")');
    // The standalone runtime regression is the one suite that must run on
    // exactly one shard. The lane script's own test injects the variable into
    // its stub env, so it proves the script obeys it and nothing else proves
    // CI sets it: flipping this to a constant, inverting it, or dropping it
    // while resolving a conflict runs the regression on one wrong shard or
    // nowhere, and the only CI coverage of that suite goes with it.
    // 日本語
    // スタンドアロンランタイムの退行テストは、ちょうど 1 つのシャードだけで実行すべき唯一のスイートだ。
    // レーンスクリプトのテストはスタブ環境にこの変数を注入するので、スクリプトが従うことは証明できるが、
    // CI が設定していることは他の何も証明しない。定数に変えたり、条件を反転したり、コンフリクト解消中に
    // 落としたりすると、退行テストが間違った 1 シャードで走るかどこでも走らなくなり、そのスイートの唯一の
    // CI カバレッジも失われる。
    // 【補足】`matrix.shard != 1 && '1' || ''` は「シャード 1 以外ならスキップ（'1'）」の意味。
    expect(step).toContain(
      "QWEN_CI_SKIP_STANDALONE_RUNTIMES: \"${{ matrix.shard != 1 && '1' || '' }}\"",
    );
    // The step hands the shard and the retry to the lane script, which
    // passes them to all three of its Vitest runs: the CLI and core suites in the main lane, and
    // the other workspaces and scripts/tests in the side lane.
    // ステップはシャードと再試行をレーンスクリプトに渡し、スクリプトはそれを 3 つの Vitest 実行すべてに渡す:
    // メインレーンの CLI と core のスイート、サイドレーンのその他のワークスペースと scripts/tests。
    expect(step).toContain(
      '.github/scripts/ci/run-unit-test-lanes.sh "${retry_arg[@]}"',
    );
    const lanes = readWorkflow('.github/scripts/ci/run-unit-test-lanes.sh');
    // Both lanes hand their workspace list to run_lane_suites, which makes
    // npm's own batched call and re-runs only the workspaces whose report was
    // all-green but for the worker RPC timeout. The batching is unchanged; the
    // wrapper is what carries the shard and retry through to every call,
    // including the retry of a single workspace.
    // 日本語
    // どちらのレーンもワークスペース一覧を run_lane_suites に渡す。これは npm 自身のまとめた呼び出しを行い、
    // レポートが「ワーカー RPC タイムアウト以外は全部成功」だったワークスペースだけを再実行する。
    // まとめ方は変わらない。シャードと再試行を（単一ワークスペースの再実行も含め）すべての呼び出しに
    // 運ぶのはこのラッパーだ。
    expect(lanes).toContain(
      'run_lane_suites "${main_workspaces[@]/#/--workspace=}"',
    );
    expect(lanes).toContain('run_lane_suites "${side_workspaces[@]}"');
    expect(lanes).toContain(
      'npm run test:ci "$@" -- "${suite_args[@]}" 2>&1 | tee "$log"',
    );
    expect(lanes).toContain(
      'npm run test:ci "--workspace=${name}" -- "${suite_args[@]}"',
    );
    expect(lanes).toContain(
      'run_suite npm run test:scripts:unit -- "${suite_args[@]}"',
    );
    // The args reach every command through one array, so a suite cannot be
    // re-run with a different shard than it first ran.
    // 引数は 1 つの配列を通じてすべてのコマンドに届くので、スイートが最初と違うシャードで再実行されることはない。
    expect(lanes).toContain('suite_args=("$@")');
  });

  // 【補足】テストステップがタイムアウトやキャンセルで強制終了されても、サイドレーンのログが失われず
  // 次のステップ（failure() || cancelled() のときだけ動く）で表示されることを確認する。
  it('prints the side lane of a test step killed before its replay', () => {
    // The lane script replays the side lane only after the main lane ends,
    // so a timeout or a cancel would lose every suite but the CLI and core
    // ones. The step names the log outside the TMPDIR it removes, and the
    // next step prints whatever is left of it.
    // 日本語
    // レーンスクリプトはメインレーンが終わってからサイドレーンのログを再表示（replay）するので、タイムアウトや
    // キャンセルが起きると CLI と core 以外のすべてのスイートの出力が失われてしまう。そこでステップは
    // 削除される TMPDIR の外にログの場所を指定し、次のステップがその残りを表示する。
    const job = getWorkflowJob(
      readWorkflow('.github/workflows/ci.yml'),
      'test',
    );
    const log = '${{ runner.temp }}/side-lane-tests.log';
    expect(getWorkflowStep(job, 'Run tests and generate reports')).toContain(
      `SIDE_LANE_LOG: '${log}'`,
    );
    const print = getWorkflowStep(
      job,
      'Print the side lane of a killed test step',
    );
    expect(print).toContain("if: '${{ failure() || cancelled() }}'");
    expect(print).toContain('side_log="${RUNNER_TEMP}/side-lane-tests.log"');
    expect(print).toContain('cat "${side_log}"');
    // The script removes the log after every replay it reaches, so on an
    // ordinary red test job the guard is what keeps this step quiet.
    // スクリプトは再表示が済むたびにログを削除するので、通常のテスト失敗ジョブではこのガードによって
    // このステップは何も出力しない。
    expect(print).toContain('if [ -f "${side_log}" ]; then');
    expect(
      job.indexOf("- name: 'Run tests and generate reports'"),
    ).toBeLessThan(
      job.indexOf("- name: 'Print the side lane of a killed test step'"),
    );
  });

  // 【補足】root で動く CI では、ファイル権限チェックを無視できる Linux ケーパビリティ（CAP_DAC_OVERRIDE /
  // CAP_DAC_READ_SEARCH）を setpriv で落としてからテストを実行すること。そうしないと「権限ビットで
  // 読み書きが拒否されること」を確かめるテストが root では常にスキップされ、検証されないままになる。
  it('drops DAC capabilities for root unit tests on every CI command', () => {
    // The permission-bit probes in the workspaces and scripts/tests ask the
    // kernel, so on a root lane that keeps these capabilities every case
    // they gate skips, without failing.
    // ワークスペースと scripts/tests にある権限ビットの判定処理（probe）はカーネルに問い合わせるので、
    // これらのケーパビリティを持ったままの root レーンでは、それに依存するケースが失敗もせずにすべてスキップされる。
    const step = getWorkflowStep(
      getWorkflowJob(readWorkflow('.github/workflows/ci.yml'), 'test'),
      'Run tests and generate reports',
    );
    // The step's code, one command per entry: indentation, blank lines and
    // comments do not change what runs, a commented-out line does.
    // ステップのコードを 1 コマンド 1 要素にする: インデント・空行・コメントは実行内容を変えないが、
    // コメントアウトされた行は実行内容を変える（だから # 行は除外して比較する）。
    const code = step
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    const setpriv =
      "test_runner=(setpriv '--bounding-set=-dac_override,-dac_read_search' '--inh-caps=-dac_override,-dac_read_search')";
    const branch = code.indexOf('if [ "$(id -u)" -eq 0 ]; then');
    expect(branch).toBeGreaterThan(0);
    expect(code.slice(branch - 1, branch + 5)).toEqual([
      'test_runner=()',
      'if [ "$(id -u)" -eq 0 ]; then',
      'chown -R 0 "$GITHUB_WORKSPACE" "$HOME"',
      "echo 'Dropping DAC override capabilities for root unit tests'",
      setpriv,
      'fi',
    ]);
    // Nothing else touches it (no unset, read or reset), and the lane script
    // runs under it, so every test command it starts inherits the dropped
    // capabilities; no test command runs beside it unwrapped.
    // これ（test_runner）に触れるもの（unset・読み取り・再設定）は他に無く、レーンスクリプトはその下で動くので、
    // スクリプトが起動するテストコマンドはすべて落とされたケーパビリティを引き継ぐ。包まれずに横で走るテストコマンドも無い。
    expect(code.filter((line) => /\btest_runner\b/.test(line))).toEqual([
      'test_runner=()',
      setpriv,
      '"${test_runner[@]}" .github/scripts/ci/run-unit-test-lanes.sh "${retry_arg[@]}"',
    ]);
    expect(code.filter((line) => /\bnpm run test:/.test(line))).toEqual([]);
  });

  // `tail --pid` is GNU; the script runs only in the Linux test job.
  // `tail --pid` は GNU 版の機能で、このスクリプトは Linux のテストジョブでしか動かない（だから Linux 限定）。
  // 【補足】run-unit-test-lanes.sh を偽の npm スタブの下で実行し、メインレーン（CLI・core）とサイドレーン
  // （その他のワークスペース・スタンドアロン回帰・scripts/tests）の並列実行、失敗の伝播、ログの再表示、
  // ワーカー数の配分、異常なワークスペース一覧への対処などを多数のシナリオで検証する大きなテスト。
  it.runIf(process.platform === 'linux')(
    'runs every other suite beside the CLI and core suites',
    () => {
      // The CLI and core suites keep their workers busy for most of the
      // step, while the other suites are small or wait on a few files and the
      // standalone regression starts one runtime at a time, so the lane
      // script runs all of those beside the CLI and core suites. Run it
      // against a stub npm: each lane runs what it should, beside the other,
      // every failure reaches the exit code, and the side lane's log comes
      // out whole after the main lane's.
      // 日本語
      // CLI と core のスイートはステップの大半でワーカーを使い切る一方、他のスイートは小さいか少数のファイルを
      // 待つだけで、スタンドアロン回帰は 1 回に 1 ランタイムしか起動しない。だからレーンスクリプトはそれらを
      // すべて CLI と core のスイートと並行して走らせる。偽の npm を相手に実行し、各レーンが正しいものを
      // 互いに並行して実行すること、すべての失敗が終了コードに反映されること、サイドレーンのログが
      // メインレーンの後に欠けずに出力されることを確認する。
      const lanes = path.join(
        root,
        '.github/scripts/ci/run-unit-test-lanes.sh',
      );
      const heap = heapCap(readPackageJson().scripts['test:ci:workspaces']);
      expect(heap).toBe('3072');

      const realNpm = spawnSync('sh', ['-c', 'command -v npm'], {
        encoding: 'utf8',
      }).stdout.trim();
      expect(realNpm).not.toBe('');

      const dir = mkdtempSync(path.join(tmpdir(), 'ci-side-lane-'));
      try {
        const bin = path.join(dir, 'bin');
        mkdirSync(bin);
        writeFileSync(
          path.join(bin, 'npm'),
          [
            '#!/bin/sh',
            'if [ "$1 $2" = "pkg get" ]; then',
            '  if [ -n "$STUB_REAL_NPM" ]; then exec "$STUB_REAL_NPM" "$@"; fi',
            '  printf "%s" "$STUB_WORKSPACES"; exit "$STUB_PKG_GET_RC"',
            'fi',
            'echo "npm $* heap=$NODE_OPTIONS workers=$VITEST_MAX_FORKS/$VITEST_MAX_THREADS" >> "$STUB_CALLS"',
            // The main lane's suites and the side lane's workspaces each wait
            // for the other to start, so a side lane run before or after the
            // main lane, rather than beside it, fails here.
            // メインレーンのスイートとサイドレーンのワークスペースは互いに相手の開始を待つ（meet 関数）。
            // サイドレーンがメインレーンと並行ではなく前後に走ると、ここで失敗する。
            'meet() {',
            '  touch "$STUB_CALLS.$1"; i=0',
            '  while [ ! -e "$STUB_CALLS.$2" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done',
            '  [ -e "$STUB_CALLS.$2" ] || { echo "$1 lane ran alone"; exit 9; }',
            '}',
            'case "$*" in',
            '  *--workspace=@qwen-code/qwen-code-core*) meet main side ;;',
            '  *--workspace=@qwen-code/web-shell*) meet side main ;;',
            'esac',
            'echo "output of npm $*"',
            // A suite can be told to emit a real Vitest report shape and a
            // matching npm failure line, so the retry's evidence rules are
            // exercised against the text CI actually produces rather than a
            // paraphrase of it. STUB_REPORT_ONCE makes only the first attempt
            // report that way, which is how a contention flake behaves.
            // スイートに本物の Vitest レポート形式と、それに対応する npm の失敗行を出させることができる。これにより
            // 再試行の判定規則を、言い換えではなく CI が実際に出す文面に対して検証できる。STUB_REPORT_ONCE を
            // 付けると最初の試行だけがそう報告する——混雑による偶発的失敗（flake）と同じ振る舞いだ。
            'if [ -n "$STUB_REPORT" ] && echo "$*" | grep -qF -- "$STUB_REPORT_MATCH"; then',
            // Dedupe on the matched workspace, not the whole command line:
            // the retry re-runs that workspace alone, so the arguments differ
            // while the workspace is the one that already reported.
            // 重複判定はコマンドライン全体ではなく一致したワークスペースで行う: 再試行ではそのワークスペースだけを
            // 再実行するので、引数は変わるがワークスペースは既に報告済みのものと同じだから。
            '  if [ -z "$STUB_REPORT_ONCE" ] || ! grep -qxF -- "$STUB_REPORT_MATCH" "$STUB_REPORT_SAW" 2>/dev/null; then',
            '    echo "$STUB_REPORT_MATCH" >> "$STUB_REPORT_SAW"',
            '    printf "%s\\n" "$STUB_REPORT"',
            '    exit "${STUB_REPORT_RC:-1}"',
            '  fi',
            'fi',
            'if [ -n "$STUB_FAIL" ] && echo "$*" | grep -qF -- "$STUB_FAIL"; then exit 7; fi',
            'if [ -n "$STUB_HANG" ] && echo "$*" | grep -qF -- "$STUB_HANG"; then sleep 30; fi',
            // scripts/tests runs `npm run test:scripts:unit`, the lane script
            // again, one level deep. Its args mark its output, so a test can
            // tell the nested lane's lines from the outer one's.
            // scripts/tests は `npm run test:scripts:unit` を実行し、それがレーンスクリプトを 1 段深く再び実行する。
            // その引数（--nested）が出力の目印になるので、テストは入れ子のレーンの行と外側の行を区別できる。
            'if [ -n "$STUB_NESTED" ] && [ -z "${STUB_NESTED_DONE:-}" ] && echo "$*" | grep -qF "test:scripts:unit"; then',
            '  printf "%s" "${SIDE_LANE_LOG-<unset>}" > "$STUB_NESTED_SAW"',
            '  STUB_NESTED_DONE=1 bash "$LANES" --nested',
            'fi',
            '',
          ].join('\n'),
        );
        chmodSync(path.join(bin, 'npm'), 0o755);
        const allWorkspaces = {
          '@qwen-code/acp-bridge': 'vitest run',
          '@qwen-code/qwen-code': 'vitest run',
          '@qwen-code/qwen-code-core': 'vitest run',
          '@qwen-code/web-shell': 'vitest run --config vitest.config.ts',
          '@qwen-code/web-templates': {},
          '@qwen-code/sdk': 'vitest run',
        };
        // Kills the script's process group once the side lane has run its
        // last suite, while the main lane still hangs: a step timeout or
        // cancel that lands before the replay.
        // サイドレーンが最後のスイートを終え、メインレーンがまだ止まっている（hang）時点で、スクリプトの
        // プロセスグループごと強制終了する: 再表示より前にステップのタイムアウトやキャンセルが来た状況の再現。
        const killBeforeReplay = [
          'setsid bash "$LANES" --retry=2 &',
          'pid=$!',
          'i=0',
          'until grep -q "output of npm run test:scripts:unit" "$SIDE_LANE_LOG" 2>/dev/null || [ "$i" -ge 100 ]; do sleep 0.1; i=$((i + 1)); done',
          'kill -KILL -- "-$pid"',
          'wait "$pid"',
        ].join('\n');
        // 【補足】run(name, options) はシナリオ 1 つ分を実行するヘルパー。options でスタブの挙動（ワークスペース一覧、
        // 失敗させるスイート、ワーカー上限、ログの場所、強制終了、入れ子実行、Vitest レポートの模擬など）を切り替え、
        // 終了コード・出力・npm 呼び出しログを返す。
        const run = (
          name,
          {
            workspaces = allWorkspaces,
            pkgGet = JSON.stringify(workspaces),
            pkgGetRc = 0,
            realListing = false,
            fail = '',
            tmp = dir,
            // ci.yml sets both to the same cap; apart, they show which is which.
            // ci.yml は両方に同じ上限を設定するが、ここではあえて別の値にして、どちらがどちらか見分けられるようにする。
            forks = '4',
            threads = '6',
            sideLog = '',
            killed = false,
            nested = false,
            skipStandalone = '',
            report = '',
            reportMatch = '--workspace=@qwen-code/web-shell',
            reportRc = '1',
            reportOnce = true,
            rpcRetry = '',
          } = {},
        ) => {
          const calls = path.join(dir, `${name}.calls`);
          const args = killed ? ['-c', killBeforeReplay] : [lanes, '--retry=2'];
          const result = spawnSync('bash', args, {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${bin}${path.delimiter}${process.env.PATH}`,
              TMPDIR: tmp,
              // The script sets the heap cap itself where it wants one; the
              // other commands run with no NODE_OPTIONS, not the caller's.
              // ヒープ上限が必要な所ではスクリプト自身が設定する。他のコマンドは呼び出し元の値ではなく NODE_OPTIONS なしで動く。
              NODE_OPTIONS: '',
              VITEST_MAX_FORKS: forks,
              VITEST_MAX_THREADS: threads,
              // In CI this suite runs inside the side lane, whose own log
              // ci.yml names here: never write to it.
              // CI ではこのテストスイート自体がサイドレーン内で動き、そのログを ci.yml がここで指定している。決して書き込まないこと。
              SIDE_LANE_LOG: sideLog,
              // ci.yml sets it on every shard but the first, this suite's
              // own run included: the passing case needs it unset.
              // ci.yml は最初以外のすべてのシャードでこれを設定する（このスイート自身の実行も含む）。成功ケースでは未設定が必要。
              QWEN_CI_SKIP_STANDALONE_RUNTIMES: skipStandalone,
              LANES: lanes,
              STUB_CALLS: calls,
              STUB_WORKSPACES: pkgGet,
              STUB_PKG_GET_RC: String(pkgGetRc),
              STUB_REAL_NPM: realListing ? realNpm : '',
              STUB_FAIL: fail,
              STUB_HANG: killed ? '--workspace=@qwen-code/qwen-code-core' : '',
              STUB_NESTED: nested ? '1' : '',
              STUB_NESTED_SAW: path.join(dir, `${name}.nested-saw`),
              STUB_REPORT: report,
              STUB_REPORT_MATCH: reportMatch,
              STUB_REPORT_RC: reportRc,
              STUB_REPORT_ONCE: reportOnce ? '1' : '',
              STUB_REPORT_SAW: path.join(dir, `${name}.report-saw`),
              QWEN_CI_RPC_RETRY: rpcRetry,
            },
          });
          // The replayed side log is removed once printed.
          // 再表示したサイドレーンのログは、表示後に削除されていること。
          expect(
            readdirSync(dir).filter((f) => f.startsWith('side-lane-tests.')),
          ).toEqual([]);
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            rc: String(result.status),
            calls: existsSync(calls)
              ? readFileSync(calls, 'utf8').trim().split('\n')
              : [],
          };
        };
        const mainSuites = `npm run test:ci --workspace=@qwen-code/qwen-code --workspace=@qwen-code/qwen-code-core -- --retry=2 heap=--max-old-space-size=${heap} workers=4/6`;
        const sideWorkspaces = `npm run test:ci --workspace=@qwen-code/acp-bridge --workspace=@qwen-code/web-shell --workspace=@qwen-code/sdk -- --retry=2 heap=--max-old-space-size=${heap} workers=2/3`;
        const standalone =
          'npm run test:standalone:runtimes:ci heap= workers=4/6';
        const scriptsUnit =
          'npm run test:scripts:unit -- --retry=2 heap= workers=2/3';

        // The two lanes run at once, so only the side lane's order is fixed.
        // 2 つのレーンは同時に走るので、順序が決まっているのはサイドレーン内だけ。
        const passing = run('passing');
        expect(passing.rc).toBe('0');
        expect([...passing.calls].sort()).toEqual(
          [mainSuites, sideWorkspaces, standalone, scriptsUnit].sort(),
        );
        const order = (calls, line) => calls.indexOf(line);
        expect(order(passing.calls, sideWorkspaces)).toBeLessThan(
          order(passing.calls, standalone),
        );

        // Every shard but one leaves the standalone regression out.
        // 1 つを除くすべてのシャードではスタンドアロン回帰を実行しない。
        const otherShard = run('other-shard', { skipStandalone: '1' });
        expect(otherShard.rc).toBe('0');
        expect([...otherShard.calls].sort()).toEqual(
          [mainSuites, sideWorkspaces, scriptsUnit].sort(),
        );
        expect(order(passing.calls, standalone)).toBeLessThan(
          order(passing.calls, scriptsUnit),
        );
        const replay = passing.stdout.indexOf('Side lane output');
        const mainOutput = passing.stdout.indexOf(
          'output of npm run test:ci --workspace=@qwen-code/qwen-code ',
        );
        expect(mainOutput).toBeGreaterThanOrEqual(0);
        expect(mainOutput).toBeLessThan(replay);
        for (const side of [
          'output of npm run test:ci --workspace=@qwen-code/acp-bridge',
          'output of npm run test:standalone:runtimes:ci',
          'output of npm run test:scripts:unit',
        ]) {
          expect(replay).toBeLessThan(passing.stdout.indexOf(side));
        }

        // Each Vitest run applies the worker cap on its own, so the side
        // lane's runs take half of it, at least 1, beside the main lane's
        // full cap. With no cap set, as on the hosted runners, they take 2
        // rather than Vitest's default of all CPUs but one.
        // 日本語
        // 各 Vitest 実行はワーカー上限をそれぞれ独立に適用するので、サイドレーンの実行は上限の半分（最低 1）を使い、
        // メインレーンは上限いっぱいを使う。上限が未設定（GitHub ホストランナーの場合）なら、Vitest の既定値
        // 「CPU 数 − 1」ではなく 2 を使う。
        for (const [cap, side] of [
          ['', '2'],
          ['1', '1'],
        ]) {
          const capped = run(`cap-${cap || 'unset'}`, {
            forks: cap,
            threads: cap,
          });
          expect(capped.rc).toBe('0');
          expect([...capped.calls].sort()).toEqual(
            [
              mainSuites.replace('workers=4/6', `workers=${cap}/${cap}`),
              sideWorkspaces.replace('workers=2/3', `workers=${side}/${side}`),
              standalone.replace('workers=4/6', `workers=${cap}/${cap}`),
              scriptsUnit.replace('workers=2/3', `workers=${side}/${side}`),
            ].sort(),
          );
        }

        // Against npm's real listing, the two lanes split every workspace the
        // release pins select (scripts/workspaces.js) between them, each one
        // in one lane.
        // npm の実際のワークスペース一覧に対しても、リリース設定（scripts/workspaces.js）が選ぶすべてのワークスペースが
        // 2 つのレーンに振り分けられ、それぞれちょうど 1 つのレーンに属すること。
        const real = run('real-listing', { realListing: true });
        expect(real.rc, real.stdout).toBe('0');
        const names = (call) =>
          call
            .split(' ')
            .filter((arg) => arg.startsWith('--workspace='))
            .map((arg) => arg.slice('--workspace='.length));
        const realWorkspaces = real.calls.filter((call) =>
          call.startsWith('npm run test:ci --workspace='),
        );
        expect(realWorkspaces).toContain(mainSuites);
        expect(realWorkspaces).toHaveLength(2);
        expect(realWorkspaces.flatMap(names).sort()).toEqual(
          getTestCiWorkspacePackageJsonPaths(root)
            .map(
              (packageJsonPath) =>
                JSON.parse(
                  readFileSync(path.join(root, packageJsonPath), 'utf8'),
                ).name,
            )
            .sort(),
        );

        // A failure in one side-lane suite still lets the others run, and a
        // main-lane failure still waits for the side lane and prints it.
        // サイドレーンの 1 スイートが失敗しても他は実行され、メインレーンが失敗してもサイドレーンを待ってその出力を表示する。
        for (const [failing, fail] of [
          ['side-workspace', '--workspace=@qwen-code/web-shell'],
          ['standalone', 'test:standalone'],
          ['scripts', 'test:scripts:unit'],
          ['main', '--workspace=@qwen-code/qwen-code-core'],
        ]) {
          const failed = run(`${failing}-fails`, { fail });
          expect(failed.rc, failing).toBe('7');
          expect([...failed.calls].sort(), failing).toEqual(
            [...passing.calls].sort(),
          );
          expect(failed.stdout, failing).toContain('Side lane exited with');
          expect(failed.stdout, failing).toContain(
            'output of npm run test:scripts:unit',
          );
        }

        // With nothing left beside the CLI and core suites, the step fails
        // rather than fall back to the root's test:ci, which reruns every
        // suite.
        // CLI と core 以外に実行するものが何も無ければ、全スイートを再実行するルートの test:ci に
        // 戻る（フォールバックする）のではなく、ステップを失敗させる。
        const nothingElse = run('nothing-else', {
          workspaces: {
            '@qwen-code/qwen-code': 'vitest run',
            '@qwen-code/qwen-code-core': 'vitest run',
            '@qwen-code/web-templates': {},
          },
        });
        expect(nothingElse.rc).toBe('1');
        expect(nothingElse.stdout).toContain(
          '::error::Found no workspaces to test beside the CLI and core suites.',
        );
        expect(nothingElse.calls).toEqual([]);

        // A failed listing says so instead of claiming there is nothing to
        // test, and runs no suites. A failing `npm pkg get --json` prints an
        // error object, which parses as a listing with no workspaces in it.
        // 一覧の取得に失敗したら「テスト対象が無い」と主張するのではなくその旨を伝え、スイートは実行しない。
        // `npm pkg get --json` が失敗するとエラーオブジェクトを出力し、それはワークスペースを含まない一覧として解析できてしまう。
        const unlisted =
          '::error::Could not list the workspaces that define test:ci; the error is above.';
        for (const [name, options] of [
          [
            'pkg-get-fails',
            {
              pkgGet: JSON.stringify({ error: { code: 'EJSONPARSE' } }),
              pkgGetRc: 1,
            },
          ],
          ['pkg-get-garbled', { pkgGet: 'not json' }],
        ]) {
          const listingFails = run(name, options);
          expect(listingFails.rc).toBe('1');
          expect(listingFails.stdout).toContain(unlisted);
          expect(listingFails.stdout).not.toContain('Found no workspaces');
          expect(listingFails.calls).toEqual([]);
        }

        // The side lane's arguments are read one per line, so a workspace
        // name with a line break in it would split into other arguments,
        // flags among them.
        // サイドレーンの引数は 1 行に 1 つずつ読むので、改行を含むワークスペース名は別々の引数——フラグを含む——に
        // 分割されてしまう（引数注入）。だからそのような名前は拒否する。
        const splitName = run('name-with-newline', {
          workspaces: {
            ...allWorkspaces,
            '@qwen-code/evil\n--workspaces': 'vitest run',
          },
        });
        expect(splitName.rc).toBe('1');
        expect(splitName.stdout).toContain(unlisted);
        expect(splitName.stderr).toContain(
          'A workspace name holds whitespace: "@qwen-code/evil\\n--workspaces"',
        );
        expect(splitName.calls).toEqual([]);

        // A log the caller names is removed once replayed, like a temp one.
        // 呼び出し元が指定したログも、一時ログと同様に再表示後に削除される。
        const namedLog = path.join(dir, 'named.log');
        const named = run('named-log', { sideLog: namedLog });
        expect(named.rc).toBe('0');
        expect([...named.calls].sort()).toEqual([...passing.calls].sort());
        expect(named.stdout).toContain(
          'output of npm run test:scripts:unit -- --retry=2',
        );
        expect(existsSync(namedLog)).toBe(false);

        // scripts/tests runs `npm run test:scripts:unit`, which runs this
        // script again. A nested run must not inherit the caller's log: it
        // would truncate the outer side lane's log, replay it and remove it,
        // leaving the outer replay nothing to print.
        // scripts/tests は `npm run test:scripts:unit` を実行し、それがこのスクリプトを再び実行する。入れ子の実行は
        // 呼び出し元のログを引き継いではならない: 引き継ぐと外側のサイドレーンのログを空にし、再表示して削除してしまい、
        // 外側の再表示で出すものが無くなる。
        const nestedLog = path.join(dir, 'nested.log');
        const nested = run('nested-log', { sideLog: nestedLog, nested: true });
        expect(nested.rc).toBe('0');
        expect(
          nested.calls.filter((call) =>
            call.startsWith('npm run test:scripts:unit'),
          ),
        ).toHaveLength(2);
        // The nested run does not see the caller's log, so it cannot truncate,
        // replay or remove it.
        // 入れ子の実行は呼び出し元のログを見ないので、空にすることも再表示・削除することもできない。
        expect(
          readFileSync(path.join(dir, 'nested-log.nested-saw'), 'utf8'),
        ).toBe('<unset>');
        // The outer side lane's own lines still reached its replay. The
        // nested run's carry `--nested`, so its identical-looking output
        // cannot satisfy these.
        // 外側のサイドレーン自身の行は、その再表示にちゃんと届いている。入れ子の実行の行は `--nested` を含むので、
        // 見た目が同じ出力でもこれらの条件を満たすことはできない。
        const nestedReplay = nested.stdout.indexOf('Side lane output');
        expect(nestedReplay).toBeGreaterThanOrEqual(0);
        for (const side of [
          'output of npm run test:ci --workspace=@qwen-code/acp-bridge --workspace=@qwen-code/web-shell --workspace=@qwen-code/sdk -- --retry=2',
          'output of npm run test:scripts:unit -- --retry=2',
        ]) {
          expect(nestedReplay).toBeLessThan(nested.stdout.indexOf(side));
        }
        expect(existsSync(nestedLog)).toBe(false);

        // A step killed before the replay leaves the named log behind with
        // everything the side lane ran, for ci.yml's next step to print.
        // 再表示より前に強制終了されたステップは、サイドレーンが実行したすべてを含む指定ログを残し、ci.yml の次のステップが表示できるようにする。
        const killedLog = path.join(dir, 'killed.log');
        const killed = run('killed', { sideLog: killedLog, killed: true });
        expect(killed.stdout).not.toContain('Side lane output');
        expect(killed.calls).toContain(mainSuites);
        const leftover = readFileSync(killedLog, 'utf8');
        for (const side of [
          'output of npm run test:ci --workspace=@qwen-code/acp-bridge',
          'output of npm run test:standalone:runtimes:ci',
          'output of npm run test:scripts:unit',
        ]) {
          expect(leftover).toContain(side);
        }

        // Without a log file for the side lane, nothing runs.
        // サイドレーン用のログファイルが作れなければ、何も実行しない（指定ログの親が無い場合・TMPDIR が無い場合の両方）。
        const noLog = run('named-log-missing', {
          sideLog: path.join(dir, 'missing', 'named.log'),
        });
        expect(noLog.rc).toBe('1');
        expect(noLog.stdout).toContain(
          `::error::Could not create the side lane's log file ${path.join(dir, 'missing', 'named.log')}; running no suites.`,
        );
        expect(noLog.calls).toEqual([]);
        const noTmp = run('no-tmpdir', { tmp: path.join(dir, 'missing') });
        expect(noTmp.rc).toBe('1');
        expect(noTmp.stdout).toContain(
          `::error::Could not create the side lane's log file under ${path.join(dir, 'missing')}; running no suites.`,
        );
        expect(noTmp.calls).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】権限ビット判定ユーティリティ（permission-bits.ts とそのテスト）が各パッケージに「コピー」されているため、
  // 全コピーがバイト単位で同一であることを確認する（1 か所だけ直して他が古いままになるのを防ぐ）。
  it('keeps every copy of the permission-bit probe identical', () => {
    // The probe is copied, not shared: each package that uses it keeps its
    // own copy, and cli, core and browser-use also keep its tests (wecom
    // inlines a smaller probe for its one case). A fix to one copy has to
    // reach the others, or the packages measure differently.
    // 日本語
    // この判定処理は共有ではなくコピーされている: 使う各パッケージが自分のコピーを持ち、cli・core・browser-use は
    // そのテストも持つ（wecom はその 1 ケース用に小さな判定処理を直書きしている）。1 つのコピーへの修正は
    // 他にも反映しなければならない。さもないとパッケージごとに判定結果が変わってしまう。
    const copies = {
      'permission-bits.ts': [
        'packages/cli/src/test-utils',
        'packages/core/src/test-utils',
        'packages/browser-use/src/test-utils',
        'packages/sdk-typescript/test/test-utils',
        'integrations/test-failure-explorer/src/test-utils',
      ],
      'permission-bits.test.ts': [
        'packages/cli/src/test-utils',
        'packages/core/src/test-utils',
        'packages/browser-use/src/test-utils',
      ],
      'permission-bits.mocked-fs.test.ts': [
        'packages/cli/src/test-utils',
        'packages/core/src/test-utils',
        'packages/browser-use/src/test-utils',
      ],
      'permission-bits.mocked-path.test.ts': [
        'packages/cli/src/test-utils',
        'packages/core/src/test-utils',
        'packages/browser-use/src/test-utils',
      ],
    };
    for (const [file, dirs] of Object.entries(copies)) {
      const [reference, ...others] = dirs.map((dir) =>
        readFileSync(path.join(root, dir, file), 'utf8'),
      );
      others.forEach((text, i) => {
        expect(text, `${file}: ${dirs[i + 1]} vs ${dirs[0]}`).toBe(reference);
      });
    }
  });
  // A lane harness for the retry-evidence cases: one stub npm, one lane run per
  // call, in its own temp tree. These cases used to share one giant test, so a
  // single contention stall could push that test toward the worker's 60 s RPC
  // budget. Each `it` below owns its own harness and stays in single digits of
  // lane spawns.
  // 日本語
  // 再試行の証拠判定ケース用のレーン実行ハーネス: スタブの npm を 1 つ用意し、呼び出しごとに専用の一時ツリーで
  // レーンを 1 回実行する。以前これらのケースは 1 つの巨大なテストを共有していたため、混雑による 1 回の停滞で
  // そのテストがワーカーの RPC 予算 60 秒に近づくことがあった。下の各 `it` は自分専用のハーネスを持ち、
  // レーンの起動回数を 1 桁に抑えている。
  // 【補足】rpcReport() は、全テスト成功なのに Vitest のワーカー RPC タイムアウトだけで失敗した場合の、
  // 実際の CI ログを写した出力を生成する。戻り値の passing は「何も失敗しない」基準実行の結果。
  function laneRetryHarness() {
    const dir = mkdtempSync(path.join(tmpdir(), 'ci-side-lane-retry-'));
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const lanes = path.join(root, '.github/scripts/ci/run-unit-test-lanes.sh');
    const allWorkspaces = {
      '@qwen-code/acp-bridge': 'vitest run',
      '@qwen-code/qwen-code': 'vitest run',
      '@qwen-code/qwen-code-core': 'vitest run',
      '@qwen-code/web-shell': 'vitest run --config vitest.config.ts',
      '@qwen-code/web-templates': {},
      '@qwen-code/sdk': 'vitest run',
    };
    writeFileSync(
      path.join(bin, 'npm'),
      [
        '#!/bin/sh',
        'if [ "$1 $2" = "pkg get" ]; then',
        '  printf "%s" "$STUB_WORKSPACES"; exit 0',
        'fi',
        'echo "npm $* heap=$NODE_OPTIONS workers=$VITEST_MAX_FORKS/$VITEST_MAX_THREADS" >> "$STUB_CALLS"',
        'echo "output of npm $*"',
        'if [ -n "$STUB_REPORT" ] && echo "$*" | grep -qF -- "$STUB_REPORT_MATCH"; then',
        '  if [ -z "$STUB_REPORT_ONCE" ] || ! grep -qxF -- "$STUB_REPORT_MATCH" "$STUB_REPORT_SAW" 2>/dev/null; then',
        '    echo "$STUB_REPORT_MATCH" >> "$STUB_REPORT_SAW"',
        '    printf "%s\\n" "$STUB_REPORT"',
        '    exit "${STUB_REPORT_RC:-1}"',
        '  fi',
        'fi',
        'if [ -n "$STUB_FAIL" ] && echo "$*" | grep -qF -- "$STUB_FAIL"; then exit 7; fi',
        '',
      ].join('\n'),
    );
    chmodSync(path.join(bin, 'npm'), 0o755);
    const heap = heapCap(readPackageJson().scripts['test:ci:workspaces']);
    const sideWorkspaces = `npm run test:ci --workspace=@qwen-code/acp-bridge --workspace=@qwen-code/web-shell --workspace=@qwen-code/sdk -- --retry=2 heap=--max-old-space-size=${heap} workers=2/3`;
    const rpcReport = (workspace, version = '0.27.2') =>
      [
        `> ${workspace}@${version} test:ci`,
        '> vitest run --shard=2/2 --passWithNoTests --retry=2',
        '',
        '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
        'Vitest caught 1 unhandled error during the test run.',
        '⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯',
        'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
        ' ❯ Object.onTimeoutError ../../../node_modules/vitest/dist/chunks/rpc.js:53:10',
        '',
        ' Test Files  2 passed (2)',
        '      Tests  902 passed (902)',
        '     Errors  1 error',
        '',
        'npm error Lifecycle script `test:ci` failed with error:',
        'npm error code 1',
        `npm error workspace ${workspace}@${version}`,
        'npm error command sh -c vitest run --shard=2/2',
      ].join('\n');
    const run = (
      name,
      {
        report = '',
        reportMatch = '--workspace=@qwen-code/web-shell',
        reportRc = '1',
        reportOnce = true,
        rpcRetry = '',
        fail = '',
        extraEnv = {},
      } = {},
    ) => {
      const calls = path.join(dir, `${name}.calls`);
      const result = spawnSync('bash', [lanes, '--retry=2'], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: dir,
          NODE_OPTIONS: '',
          VITEST_MAX_FORKS: '4',
          VITEST_MAX_THREADS: '6',
          SIDE_LANE_LOG: '',
          QWEN_CI_SKIP_STANDALONE_RUNTIMES: '',
          STUB_CALLS: calls,
          STUB_WORKSPACES: JSON.stringify(allWorkspaces),
          STUB_FAIL: fail,
          STUB_REPORT: report,
          STUB_REPORT_MATCH: reportMatch,
          STUB_REPORT_RC: reportRc,
          STUB_REPORT_ONCE: reportOnce ? '1' : '',
          STUB_REPORT_SAW: path.join(dir, `${name}.report-saw`),
          QWEN_CI_RPC_RETRY: rpcRetry,
          ...extraEnv,
        },
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        rc: String(result.status),
        calls: existsSync(calls)
          ? readFileSync(calls, 'utf8').trim().split('\n')
          : [],
      };
    };
    const passing = run('passing');
    return {
      run,
      rpcReport,
      passing,
      sideWorkspaces,
      dispose: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it.runIf(process.platform === 'linux')(
    // 【補足】RPC タイムアウト「だけ」が原因で失敗したワークスペースは再実行するが、シグナルで強制終了された
    // ワークスペースや、テストの console 出力に紛れた似た文字列では再実行しないこと（誤った救済の防止）。
    'retries a workspace whose only failure is the RPC timeout',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport, passing, sideWorkspaces } = harness;
        // A suite whose every test passed can still exit non-zero because
        // Vitest's worker->main RPC budget expired on a contended host: main
        // runs 43018456551 and 43016357976 went red with 902 of 902 tests
        // passing in packages/channels/github. The lane re-runs that one
        // workspace, and the report shapes below are copied from run
        // 43016357976's log. The release lane already grants this same pass on
        // its own shards, so the evidence rules here are the ones
        // scripts/tests/release-workflow.test.js pins there: a count of
        // Vitest's own unhandled errors, never a reading of the crash header.
        // 日本語
        // 全テストが成功したスイートでも、混雑したホストで Vitest のワーカー→メイン間 RPC の予算が切れると
        // 非 0 で終了することがある: main の実行 43018456551 と 43016357976 は、packages/channels/github で
        // 902 件中 902 件成功しながら失敗（赤）になった。レーンはそのワークスペース 1 つだけを再実行し、
        // 下のレポート形式は実行 43016357976 のログから写したものだ。リリースレーンは既に自分のシャードで
        // 同じ救済を与えているので、ここでの証拠判定規則は scripts/tests/release-workflow.test.js がそこで固定している
        // ものと同じ: Vitest 自身の未処理エラー件数を数えること。クラッシュ時の見出しを読むことは決してしない。

        const retried = run('rpc-retry', {
          report: rpcReport('@qwen-code/web-shell'),
        });
        expect(retried.rc, retried.stdout).toBe('0');
        expect(retried.stdout).toContain(
          'Every test passed but Vitest reported the worker RPC timeout',
        );
        // The first attempt keeps npm's own batching; only the affected
        // workspace is re-run, alone.
        // 最初の試行は npm 自身のまとめた実行のまま。影響を受けたワークスペースだけを単独で再実行する。
        expect(retried.calls.filter((call) => call === sideWorkspaces)).toEqual(
          [sideWorkspaces],
        );
        expect(
          retried.calls.filter(
            (call) =>
              call.startsWith(
                'npm run test:ci --workspace=@qwen-code/web-shell ',
              ) && !call.includes('--workspace=@qwen-code/sdk'),
          ),
        ).toHaveLength(1);
        expect([...retried.calls].sort()).toEqual(
          [
            ...passing.calls,
            sideWorkspaces.replace(
              '--workspace=@qwen-code/acp-bridge --workspace=@qwen-code/web-shell --workspace=@qwen-code/sdk',
              '--workspace=@qwen-code/web-shell',
            ),
          ].sort(),
        );

        // The same shape in the main lane, whose suites are the long ones.
        // 同じ形がメインレーン（スイートが長い方）で起きた場合も再実行する。
        const mainRetried = run('rpc-retry-main', {
          report: rpcReport('@qwen-code/qwen-code-core'),
          reportMatch: '--workspace=@qwen-code/qwen-code-core',
        });
        expect(mainRetried.rc, mainRetried.stdout).toBe('0');
        expect(mainRetried.stdout).toContain(
          'Every test passed but Vitest reported the worker RPC timeout',
        );

        // An operator can make the first failure stand without a PR.
        // 運用者は PR を出さなくても（変数 QWEN_CI_RPC_RETRY=0 で）最初の失敗をそのまま確定させられる。
        const retryOff = run('rpc-retry-off', {
          report: rpcReport('@qwen-code/web-shell'),
          rpcRetry: '0',
        });
        expect(retryOff.rc).toBe('1');
        expect(retryOff.stdout).not.toContain('Every test passed');
        expect([...retryOff.calls].sort()).toEqual([...passing.calls].sort());

        // `off` is the token the sibling lever in this step uses
        // (VITEST_RETRY); it must disable exactly like `0`, not fall through
        // to "enabled" without a word.
        // `off` はこのステップの兄弟の設定（VITEST_RETRY）が使う値なので、`0` とまったく同様に無効化しなければならない。
        // 何も言わずに「有効」扱いへ落ちてはならない。
        const retryOffToken = run('rpc-retry-off-token', {
          report: rpcReport('@qwen-code/web-shell'),
          rpcRetry: 'off',
        });
        expect(retryOffToken.rc).toBe('1');
        expect(retryOffToken.stdout).not.toContain('Every test passed');
        expect([...retryOffToken.calls].sort()).toEqual(
          [...passing.calls].sort(),
        );

        // A workspace killed by a signal must not be retried on the strength
        // of a later workspace's status: npm exits with the LAST failing
        // workspace, so the batch status attributes the kill to the wrong
        // one. Only the RPC-only workspace is re-run here.
        // 日本語
        // シグナルで強制終了されたワークスペースを、後続ワークスペースの状態を根拠に再実行してはならない:
        // npm は「最後に」失敗したワークスペースの終了コードで終わるので、まとめた実行の終了コードは強制終了を
        // 別のワークスペースのものとして扱ってしまう。ここで再実行されるのは RPC だけが原因のワークスペースのみ。
        // 【補足】終了コード 137 = 128 + 9（SIGKILL）。メモリ不足で OS に殺された場合などに出る。
        const twoBlocks =
          rpcReport('@qwen-code/web-shell').replace(
            'npm error code 1',
            'npm error code 137',
          ) +
          '\n' +
          rpcReport('@qwen-code/sdk');
        const perWorkspace = run('rpc-retry-per-workspace', {
          report: twoBlocks,
        });
        expect(perWorkspace.rc, perWorkspace.stdout).toBe('1');
        expect(perWorkspace.stdout).toContain('Every test passed');
        expect(
          perWorkspace.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/web-shell'),
          ).length,
        ).toBe(1);
        expect(
          perWorkspace.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/sdk'),
          ).length,
        ).toBe(2);

        // npm prints one error stanza per failed script, so a workspace whose
        // test:ci chains another npm script (integrations/* run
        // `npm run build && vitest run`) can carry the inner build's stanza
        // before its own. The workspace's code is the one attached to its
        // LAST `npm error workspace <name>` line: taking the block's first
        // code would read 1 here and retry a run that was killed (137).
        // 日本語
        // npm は失敗したスクリプトごとにエラー段落を 1 つ出すので、test:ci が別の npm スクリプトをつなげて呼ぶ
        // ワークスペース（integrations/* は `npm run build && vitest run` を実行する）は、内側の build の段落を
        // 自分の段落より前に持つことがある。そのワークスペースの終了コードは、最後の `npm error workspace <name>` 行に
        // 対応するものだ。ブロックの最初のコードを取るとここでは 1 と読み、強制終了された（137）実行を再試行してしまう。
        const nestedStanza = [
          '> @qwen-code/web-shell@0.27.2 test:ci',
          '> npm run build && vitest run',
          '',
          '> @qwen-code/web-shell@0.27.2 build',
          '',
          'npm error Lifecycle script `build` failed with error:',
          'npm error code 1',
          'npm error workspace @qwen-code/web-shell@0.27.2',
          '',
          '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
          'Vitest caught 1 unhandled error during the test run.',
          'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
          '',
          ' Test Files  2 passed (2)',
          '      Tests  902 passed (902)',
          '     Errors  1 error',
          '',
          'npm error Lifecycle script `test:ci` failed with error:',
          'npm error code 137',
          'npm error workspace @qwen-code/web-shell@0.27.2',
          'npm error command sh -c npm run build && vitest run',
        ].join('\n');
        const nestedStanzaRun = run('rpc-retry-nested-stanza', {
          report: nestedStanza,
          reportRc: '137',
        });
        expect(nestedStanzaRun.rc, nestedStanzaRun.stdout).toBe('137');
        expect(nestedStanzaRun.stdout).not.toContain('Every test passed');
        expect([...nestedStanzaRun.calls].sort()).toEqual(
          [...passing.calls].sort(),
        );

        // Only Vitest's own unhandled-error block counts. A test's console
        // output is echoed at column 0, so a whole-text grep would let a
        // printed transport line license a retry for an unrelated error.
        // 数えるのは Vitest 自身の未処理エラーブロックだけ。テストの console 出力は行頭（0 桁目）にそのまま出るので、
        // テキスト全体を grep すると、出力された通信エラー行が無関係なエラーの再試行を許してしまう。
        const printedTransport =
          rpcReport('@qwen-code/web-shell').replace(
            'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
            'Error: TypeError: boom',
          ) + '\n[vitest-worker]: Timeout calling "onTaskUpdate"';
        const notRetriedPrinted = run('rpc-retry-printed', {
          report: printedTransport,
        });
        expect(notRetriedPrinted.rc).toBe('1');
        expect(notRetriedPrinted.stdout).not.toContain('Every test passed');
      } finally {
        harness.dispose();
      }
    },
  );

  // The two levers this suite owns — how many times the scripts lane re-runs,
  // and whether that count is validated — are separate cases. They shared one
  // body while the review measured the whole file at 44 s per worker on the
  // shared pool; each case here stays in the low single digits of lane spawns,
  // so a 5x slower host cannot push one past the worker's 60 s RPC budget.
  //
  // There is no time condition on a re-run: the guard that skipped one on a
  // spent step budget was removed (see the script's header).
  // 日本語
  // このスイートが受け持つ 2 つの設定——scripts レーンを何回再実行するか、およびその回数を検証するか——は別々の
  // ケースにしている。レビュー時に共有プールでファイル全体がワーカーあたり 44 秒かかっていた間は 1 つの本体を
  // 共有していた。ここでの各ケースはレーンの起動回数を 1 桁前半に抑えているので、5 倍遅いホストでも
  // ワーカーの RPC 予算 60 秒を超えることはない。
  //
  // 再実行に時間の条件は無い: ステップの時間予算を使い切ったら再実行をスキップするガードは削除された
  // （スクリプト冒頭のコメントを参照）。
  it.runIf(process.platform === 'linux')(
    'retries the scripts suite the configured number of times',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // The scripts lane (`run_suite`) gets the same retry and needs its own
        // evidence: the workspace cases cannot reach it.
        // scripts レーン（`run_suite`）も同じ再試行を受けるが、独自の証拠が必要: ワークスペース側のケースはそこに届かない。
        const scriptsRetried = run('rpc-retry-scripts', {
          report: rpcReport('@qwen-code/qwen-code-scripts'),
          reportMatch: 'test:scripts:unit',
        });
        expect(scriptsRetried.rc, scriptsRetried.stdout).toBe('0');
        expect(scriptsRetried.stdout).toContain('Every test passed');
        expect(
          scriptsRetried.calls.filter((call) =>
            call.includes('test:scripts:unit'),
          ).length,
        ).toBe(2);
        const scriptsStuck = run('rpc-retry-scripts-stuck', {
          report: rpcReport('@qwen-code/qwen-code-scripts'),
          reportMatch: 'test:scripts:unit',
          reportOnce: false,
        });
        expect(scriptsStuck.rc).toBe('1');
        expect(scriptsStuck.stdout).toContain('Every test passed');
        // The lever is a count, like VITEST_RETRY next to it: two re-runs when
        // set to 2.
        // この設定は隣の VITEST_RETRY と同じく「回数」: 2 にすれば 2 回再実行する（合計 3 回実行）。
        const scriptsTwo = run('rpc-retry-scripts-two', {
          report: rpcReport('@qwen-code/qwen-code-scripts'),
          reportMatch: 'test:scripts:unit',
          reportOnce: false,
          rpcRetry: '2',
        });
        expect(
          scriptsTwo.calls.filter((call) => call.includes('test:scripts:unit'))
            .length,
        ).toBe(3);
        const scriptsOff = run('rpc-retry-scripts-off', {
          report: rpcReport('@qwen-code/qwen-code-scripts'),
          reportMatch: 'test:scripts:unit',
          rpcRetry: '0',
        });
        expect(scriptsOff.rc).toBe('1');
        expect(
          scriptsOff.calls.filter((call) => call.includes('test:scripts:unit'))
            .length,
        ).toBe(1);
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    // 【補足】すべての試行で同じ RPC タイムアウトが続く場合は、最終的に失敗とすること。
    'fails when a stall outlives every configured attempt',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // The retry is a bounded count, not a loop that launders a permanent
        // break into green: a stall that outlives every attempt still fails.
        // 再試行は回数に上限があり、恒久的な故障を成功（緑）に洗い流すループではない: すべての試行を超えて続く停滞は失敗のまま。
        const retryStuck = run('rpc-retry-stuck', {
          report: rpcReport('@qwen-code/web-shell'),
          reportOnce: false,
        });
        expect(retryStuck.rc).toBe('1');
        expect(retryStuck.stdout).toContain('Every test passed');
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    // 【補足】QWEN_CI_RPC_RETRY に数値でも 'off' でもない値が入っていたら設定エラーとして失敗させること。
    'rejects an RPC retry count that is neither a count nor off',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // A configuration error, not a silent fall-through to the default.
        // 設定エラーとして扱い、既定値へ黙って落ちることはしない。
        const retryInvalid = run('rpc-retry-invalid', {
          report: rpcReport('@qwen-code/web-shell'),
          rpcRetry: 'false',
        });
        expect(retryInvalid.rc).not.toBe('0');
        expect(retryInvalid.stdout).toContain(
          'QWEN_CI_RPC_RETRY must be a non-negative integer',
        );
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    // 【補足】テストが出力した「Unhandled Errors」に似た行を、Vitest の本物の見出しと誤認しないこと。
    'ignores a printed near-miss of the unhandled-error header',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // A printed near-miss of the section header must not open a
        // pseudo-section: the opener matches Vitest's ruler-shaped line, not
        // any line containing the words.
        // セクション見出しに似た出力行が疑似セクションを開始してはならない: 開始判定は、その単語を含む任意の行ではなく、
        // Vitest の罫線（⎯⎯⎯）付きの行の形に一致させる。
        const printedHeader = run('rpc-retry-printed-header', {
          report:
            rpcReport('@qwen-code/web-shell') +
            '\nUnhandled Errors: a test printed this\nError: [vitest-worker]: Timeout calling "printed"',
        });
        expect(printedHeader.rc, printedHeader.stdout).toBe('0');
        expect(printedHeader.stdout).toContain('Every test passed');
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    // 【補足】RPC タイムアウト以外の本物の失敗（テスト失敗、別種の未処理エラー、OOM、npm 自体のエラー、シグナル死など）は
    // 決して再実行しないことを、多数のログ形状で表形式（[形状名, レポート, 終了コード, 再実行を期待するか]）に検証する。
    'leaves every non-transport failure standing',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport, passing } = harness;
        // Every shape below is a real failure that must NOT be retried. The
        // Linux lanes keep unhandled errors fatal on purpose (#10438), so the
        // bar is a positive match on an all-green report, not the absence of
        // a familiar failure.
        // 下の各形状は再実行してはならない本物の失敗だ。Linux のレーンは意図的に未処理エラーを致命的なまま扱っている
        // （#10438）。だから基準は「見慣れた失敗が無いこと」ではなく「全成功のレポートに積極的に一致すること」だ。
        const notRetried = [
          [
            'a failed test beside the RPC error',
            rpcReport('@qwen-code/web-shell').replace(
              '      Tests  902 passed (902)',
              '      Tests  1 failed | 901 passed (902)',
            ),
          ],
          [
            'a failed test file beside the RPC error',
            rpcReport('@qwen-code/web-shell').replace(
              ' Test Files  2 passed (2)',
              ' Test Files  1 failed | 1 passed (2)',
            ),
          ],
          // A truncated or interleaved block can keep Vitest's own `FAIL ` row
          // while dropping the `Tests N failed` / `Test Files N failed` line
          // the other checks read. That leaves the FAIL guard as the only
          // thing between this shape and a retry.
          // 途中で切れたり混ざったりしたブロックは、Vitest 自身の `FAIL ` 行を残したまま、他の判定が読む
          // `Tests N failed` / `Test Files N failed` 行を落とすことがある。その場合この形状と再実行の間に立つのは FAIL の判定だけになる。
          [
            'a FAIL line without a failed count beside an all-green summary',
            rpcReport('@qwen-code/web-shell').replace(
              ' Test Files  2 passed (2)',
              ' FAIL  src/example.test.ts > fails for real\n Test Files  2 passed (2)',
            ),
          ],
          [
            'a second unhandled error the RPC timeout cannot account for',
            rpcReport('@qwen-code/web-shell').replace(
              '     Errors  1 error',
              '     Errors  2 errors',
            ),
          ],
          [
            'a different unhandled error',
            rpcReport('@qwen-code/web-shell').replace(
              'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
              'TypeError: cannot read properties of undefined',
            ),
          ],
          // The section's message, stack and code frames are producer-controlled.
          // A frame that merely quotes the transport prefix used to count as a
          // timeout, so one real error plus one quoting frame made the two
          // figures agree and bought a retry. Only the error's own header line
          // counts now.
          // セクション内のメッセージ・スタック・コードフレームは、テスト対象側が自由に出力できる内容だ。以前は通信エラーの
          // 接頭辞を引用しているだけのフレームもタイムアウトとして数えていたため、本物のエラー 1 つと引用フレーム 1 つで
          // 2 つの数が一致し、再実行を許してしまった。今はエラー自身の見出し行だけを数える。
          [
            'a code frame that quotes the transport prefix',
            rpcReport('@qwen-code/web-shell')
              .replace(
                'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
                'Error: boom',
              )
              .replace(
                // the stack line under the header, i.e. a frame, not a header
                // 見出しの下のスタック行、つまり見出しではなくフレーム
                ' ❯ Object.onTimeoutError ../../../node_modules/vitest/dist/chunks/rpc.js:53:10',
                ' ❯ Object.onTimeoutError ../../../node_modules/vitest/dist/chunks/rpc.js:53:10\n   [vitest-worker]: Timeout calling "onTaskUpdate"',
              ),
          ],
          [
            'a process that died before reporting anything',
            [
              '> @qwen-code/web-shell@0.27.2 test:ci',
              'FATAL ERROR: Ineffective mark-compacts near heap limit',
              'npm error workspace @qwen-code/web-shell@0.27.2',
            ].join('\n'),
          ],
          [
            "npm's own failure, with no workspace report at all",
            'npm error Missing script: "test:ci"',
          ],
          // The counts have to agree exactly, not merely be covered: the same
          // message on two lines against one counted error is an unexplained
          // failure, whatever the log looks like.
          // 数は「カバーされている」だけでなく完全に一致しなければならない: 未処理エラー 1 件に対して同じメッセージが
          // 2 行あるのは、ログの見た目がどうであれ説明のつかない失敗だ。
          [
            'the transport counted twice against one unhandled error',
            rpcReport('@qwen-code/web-shell').replace(
              'Error: [vitest-worker]: Timeout calling "onTaskUpdate"',
              'Error: [vitest-worker]: Timeout calling "onTaskUpdate"\nError: [vitest-worker]: Timeout calling "onTaskUpdate"',
            ),
          ],
          // A signal death is not the transport giving up, however green the
          // report printed before it. The stanza's code has to agree with the
          // stub's own 137 (below): the per-workspace extraction reads the
          // workspace's own code, not the batch status, so a stanza still
          // saying 1 would make this fixture model a different failure.
          // 日本語
          // シグナルによる死は、その前にどれほど緑のレポートが出ていても、通信の打ち切りではない。段落内の終了コードは
          // スタブ自身の 137（下）と一致させる必要がある: ワークスペースごとの抽出はまとめた実行の終了コードではなく
          // そのワークスペース自身のコードを読むので、段落が 1 のままだとこのフィクスチャは別の失敗を表すことになる。
          [
            'a signal death after an all-green report',
            rpcReport('@qwen-code/web-shell').replace(
              'npm error code 1',
              'npm error code 137',
            ),
            '137',
          ],
          // Vitest echoes a test's console output at column 0, so a workspace
          // printing summary-shaped fixture data must not inflate the sum and
          // refuse a retry the run earned. Anchored on the section-line shape,
          // this shape still retries.
          // Vitest はテストの console 出力を行頭（0 桁目）にそのまま出すので、集計行に似たフィクスチャデータを出力する
          // ワークスペースが合計を水増しし、本来得られるはずの再実行を拒んではならない。セクション行の形に固定しているので、
          // この形状は（例外的に）再実行される。
          [
            'the transport beside a summary-shaped line a test printed',
            rpcReport('@qwen-code/web-shell').replace(
              ' Test Files  2 passed (2)',
              'Errors 2 errors occurred in fixture data\n Test Files  2 passed (2)',
            ),
            '1',
            true,
          ],
        ];
        for (const [
          shape,
          report,
          code = '1',
          expectRetry = false,
        ] of notRetried) {
          const failed = run(`no-retry-${shape.replace(/[^a-z]+/g, '-')}`, {
            report,
            reportRc: code,
          });
          if (expectRetry) {
            expect(failed.rc, shape).toBe('0');
            expect(failed.stdout, shape).toContain('Every test passed');
          } else {
            expect(failed.rc, shape).toBe(code);
            expect(failed.stdout, shape).not.toContain('Every test passed');
            expect([...failed.calls].sort(), shape).toEqual(
              [...passing.calls].sort(),
            );
          }
        }
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    // 【補足】まとめて実行した複数ワークスペースのログから、ワークスペースごとに自分のレポートと終了状態だけで判定すること。
    'attributes each workspace its own status and its own report',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // One workspace's green report must not license another's retry: the
        // batch log holds every workspace's summary, and npm names the one
        // that actually failed. Judging per workspace still re-runs the
        // transport-only one — that retry is its own and cannot turn the lane
        // green — while the workspace with a real failed test is never re-run
        // and its failure keeps the lane red.
        // 日本語
        // あるワークスペースの緑のレポートが、別のワークスペースの再実行を許してはならない: まとめた実行のログには
        // 全ワークスペースの集計が含まれ、npm は実際に失敗したものを名指しする。ワークスペースごとに判定すれば、
        // 通信エラーだけのワークスペースは再実行される——その再実行はそれ自身のためのもので、レーンを緑にはできない——
        // 一方、本物のテスト失敗があるワークスペースは決して再実行されず、その失敗でレーンは赤のままになる。
        const mixed = run('no-retry-mixed', {
          report: [
            rpcReport('@qwen-code/web-shell'),
            '',
            '> @qwen-code/sdk@0.27.2 test:ci',
            ' FAIL  src/index.test.ts > fails for real',
            ' Test Files  1 failed (1)',
            '      Tests  1 failed (1)',
            'npm error workspace @qwen-code/sdk@0.27.2',
          ].join('\n'),
        });
        expect(mixed.rc).toBe('1');
        expect(mixed.stdout).toContain('Every test passed');
        expect(
          mixed.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/web-shell'),
          ).length,
        ).toBe(2);
        expect(
          mixed.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/sdk'),
          ).length,
        ).toBe(1);

        // A workspace whose report never arrived must not borrow its
        // neighbour's: the whole batch log holds the neighbour's all-green
        // summary, and judging per workspace means the summary-less one is
        // never re-run while its transport-only neighbour may still be re-run
        // for itself. The lane stays red on the summary-less failure.
        // 日本語
        // レポートが届かなかったワークスペースが、隣のレポートを借用してはならない: まとめた実行のログ全体には隣の
        // 全成功の集計が含まれる。ワークスペースごとに判定すれば、集計の無いワークスペースは決して再実行されず、
        // 通信エラーだけの隣は自分のために再実行されうる。レーンは集計の無い失敗によって赤のままになる。
        const missingBlock = run('no-retry-missing-block', {
          report: [
            '> @qwen-code/sdk@0.27.2 test:ci',
            'FATAL ERROR: Ineffective mark-compacts near heap limit',
            'npm error workspace @qwen-code/sdk@0.27.2',
            '',
            rpcReport('@qwen-code/web-shell'),
          ].join('\n'),
        });
        expect(missingBlock.rc).toBe('1');
        expect(missingBlock.stdout).toContain('Every test passed');
        expect(
          missingBlock.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/sdk'),
          ).length,
        ).toBe(1);
        expect(
          missingBlock.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/web-shell'),
          ).length,
        ).toBe(2);
      } finally {
        harness.dispose();
      }
    },
  );

  it.runIf(process.platform === 'linux')(
    // 【補足】ワークスペース側の再試行ループが、設定回数（ここでは 2）のラウンドすべてを実行すること。
    'runs the workspace retry loop for every configured round',
    () => {
      const harness = laneRetryHarness();
      try {
        const { run, rpcReport } = harness;
        // RPC_RETRY is a count: with 2, the affected workspace is attempted
        // three times (the batch plus two re-runs) and a stall that outlives
        // them still fails, which is the only shape that reaches the loop's
        // second round and its status reset.
        // RPC_RETRY は回数: 2 なら影響を受けたワークスペースは 3 回試行される（まとめた実行 + 再実行 2 回）。
        // それを超えて続く停滞はやはり失敗する。ループの 2 ラウンド目とその状態リセットに到達するのはこの形だけだ。
        const twoRounds = run('workspace-two-rounds', {
          report: rpcReport('@qwen-code/web-shell'),
          reportOnce: false,
          rpcRetry: '2',
        });
        expect(twoRounds.rc, twoRounds.stdout).toBe('1');
        expect(
          twoRounds.calls.filter((call) =>
            call.includes('--workspace=@qwen-code/web-shell'),
          ).length,
        ).toBe(3);
      } finally {
        harness.dispose();
      }
    },
  );

  // 【補足】「遅いテストホストか」を判定する isSlowTestHost() が cli と core に重複して存在するため、関数本体が同一であることを確認する。
  it('keeps both copies of the slow-test-host predicate identical', () => {
    // The predicate is copied, not shared, and each copy's header says to keep
    // them in sync. The files are not byte-identical (only the cli copy also
    // exports slowHostBudgetMs), so compare the shared function itself. A
    // threshold tweak that reaches one copy and not the other silently splits
    // the suites the two packages put on the raised budgets.
    // 日本語
    // この判定関数は共有ではなくコピーされており、各コピーの冒頭には同期を保つよう書かれている。ファイル同士は
    // バイト単位では同一ではない（cli のコピーだけが slowHostBudgetMs も export する）ので、共有部分の関数そのものを比較する。
    // しきい値の調整が片方にだけ入ると、2 つのパッケージで「引き上げた時間予算を使うスイート」が黙って食い違ってしまう。
    const copies = [
      'packages/cli/src/test-utils/slow-test-host.ts',
      'packages/core/src/test-utils/slow-test-host.ts',
    ];
    const bodies = copies.map((file) => {
      const text = readFileSync(path.join(root, file), 'utf8');
      const body = text.match(
        /export function isSlowTestHost\(\): boolean \{[\s\S]*?\n\}\n/,
      );
      expect(body, `${file}: isSlowTestHost not found`).not.toBeNull();
      return body[0];
    });
    const [reference, ...others] = bodies;
    others.forEach((body, i) => {
      expect(body, `${copies[i + 1]} vs ${copies[0]}`).toBe(reference);
    });
  });

  // 【補足】CI のユニットテストステップに 45 分のタイムアウトがあり、それがジョブ全体のタイムアウトより短いこと。
  it('bounds the CI unit step so a hang fails instead of stalling', () => {
    // #10490's run 3 was cancelled at ~60 minutes, leaving behind
    // orphaned test processes; a stall reads as a timeout, not a failure.
    // #10490 の 3 回目の実行は約 60 分でキャンセルされ、孤立したテストプロセスが残った。停滞は失敗ではなくタイムアウトとして見える。
    const job = getWorkflowJob(
      readWorkflow('.github/workflows/ci.yml'),
      'test',
    );
    const step = getWorkflowStep(job, 'Run tests and generate reports');
    expect(step).toContain('timeout-minutes: 45');
    // The step cap is the one that must fire: it fails the step and leaves
    // the job alive for the diagnostic steps below it, while a job timeout
    // cancels the job and skips them.
    // 発動すべきなのはステップの上限の方だ: ステップを失敗させつつジョブは生かすので、その下の診断ステップが動ける。
    // 一方ジョブのタイムアウトはジョブをキャンセルし、それらの診断ステップを飛ばしてしまう。
    const stepCap = Number(step.match(/timeout-minutes: (\d+)/)?.[1]);
    const jobCap = Number(job.match(/\n {4}timeout-minutes: (\d+)/)?.[1]);
    expect(stepCap).toBeLessThan(jobCap);
  });

  // 【補足】serve 高速経路のバンドル確認（ビルドとバンドルを伴う重い処理）は test:ci には含めず、preflight でだけ実行すること。
  it('keeps the serve fast-path bundle check outside unit test scripts', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts['test:ci']).not.toContain(
      'npm run check:serve-fast-path-bundle',
    );
    expect(packageJson.scripts.preflight).toContain(
      'npm run check:serve-fast-path-bundle',
    );
  });

  // 【補足】SDK の統合テストは並列プロセス数（forks）を最大 2 に制限して実行すること（リソース枯渇の防止）。
  it('limits SDK integration tests through the forks pool', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts['test:integration:sdk:sandbox:none']).toContain(
      '--poolOptions.forks.maxForks 2',
    );
    expect(
      packageJson.scripts['test:integration:sdk:sandbox:docker'],
    ).toContain('--poolOptions.forks.maxForks 2');
  });

  // 【補足】バンドル確認の前に、各パッケージのビルド成果物を専用スクリプトで消してから CLI だけをビルド・バンドルすること
  // （古い成果物で誤って合格しないように）。`npm run clean` は使わないこと。
  it('cleans package build artifacts before checking the serve fast path bundle', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts['check:serve-fast-path-bundle']).toBe(
      [
        'node scripts/clean-package-build-artifacts.js',
        '&& npm run build -- --cli-only',
        '&& cross-env DEV=true npm run bundle',
        '&& node scripts/check-serve-fast-path-bundle.js',
      ].join(' '),
    );
    expect(packageJson.scripts['check:serve-fast-path-bundle']).not.toContain(
      'npm run clean',
    );
  });

  // 【補足】リリース用テストスクリプトはカバレッジ計測を無効にして実行すること。また各ワークスペースは test:ci で
  // --coverage を強制せず、vitest.config.ts が QWEN_CI_COVERAGE 環境変数で有効/無効を決めること。
  it('defines a release test script that disables workspace coverage', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts['test:release']).toBe(
      'npm run test:release:workspaces && npm run test:scripts',
    );
    expect(packageJson.scripts['test:release:workspaces']).toBe(
      [
        'cross-env NODE_OPTIONS="--max-old-space-size=3072"',
        'npm run test:ci --workspaces --if-present -- --coverage.enabled=false',
      ].join(' '),
    );

    // No workspace forces coverage from its test:ci script any more; the
    // configs decide, and only a post-merge run flips their switch on. A
    // reintroduced `--coverage` flag would override the switch on every
    // pull-request run.
    // 日本語
    // 今はどのワークスペースも test:ci スクリプトでカバレッジを強制しない。設定ファイルが決め、マージ後の実行だけが
    // そのスイッチをオンにする。`--coverage` フラグを再び入れると、すべての PR の実行でスイッチを上書きしてしまう。
    for (const workspace of [
      'packages/vscode-ide-companion',
      'packages/web-shell',
    ]) {
      const workspacePackageJson = JSON.parse(
        readFileSync(path.join(root, workspace, 'package.json'), 'utf8'),
      );
      expect(workspacePackageJson.scripts['test:ci']).not.toContain(
        '--coverage',
      );
      const vitestConfig = readFileSync(
        path.join(root, workspace, 'vitest.config.ts'),
        'utf8',
      );
      expect(vitestConfig).toContain(
        "enabled: process.env['QWEN_CI_COVERAGE'] === '1'",
      );
    }
  });

  // 【補足】scripts/prepare.js（npm install 時に自動実行される prepare）は、QWEN_SKIP_PREPARE=1 なら
  // 重い husky / build / bundle を飛ばすが、git コミット情報の生成（npm run generate）だけは行うこと。
  // husky と npm はログに書くだけのスタブに差し替えて、実行されたコマンドを記録する。
  it('skips build/bundle/husky but still generates git-commit info when CI builds explicitly', () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts.prepare).toBe('node scripts/prepare.js');

    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-skip-'));
    const logFile = path.join(binDir, 'commands.log');
    writeFileSync(logFile, '');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'husky.cmd'),
          '@echo(husky>>"%PREPARE_LOG_FILE%"\r\n',
        );
        writeFileSync(
          path.join(binDir, 'npm.cmd'),
          '@echo(npm %*>>"%PREPARE_LOG_FILE%"\r\n',
        );
      } else {
        writeFileSync(
          path.join(binDir, 'husky'),
          '#!/bin/sh\necho husky >> "$PREPARE_LOG_FILE"\n',
        );
        writeFileSync(
          path.join(binDir, 'npm'),
          '#!/bin/sh\necho "npm $*" >> "$PREPARE_LOG_FILE"\n',
        );
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/prepare.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            PREPARE_LOG_FILE: logFile,
            QWEN_SKIP_PREPARE: '1',
          },
        },
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Skipping prepare');
      // git-commit info is still generated so a later per-workspace build or
      // typecheck (e.g. the review tooling's) doesn't fail on the missing
      // module; the heavy build/bundle/husky are skipped.
      // git コミット情報は引き続き生成するので、後でワークスペース単位のビルドや型チェック（例: レビューツールのもの）を
      // しても、そのモジュールが無いことで失敗しない。重い build/bundle/husky は飛ばす。
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        'npm run generate',
      ]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  // 【補足】スキップしない場合は husky → build → bundle の順に実行すること。
  it('runs prepare steps in order when CI does not skip prepare', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-bin-'));
    const logFile = path.join(binDir, 'commands.log');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'husky.cmd'),
          '@echo(husky>>"%PREPARE_LOG_FILE%"\r\n',
        );
        writeFileSync(
          path.join(binDir, 'npm.cmd'),
          '@echo(npm %*>>"%PREPARE_LOG_FILE%"\r\n',
        );
      } else {
        writeFileSync(
          path.join(binDir, 'husky'),
          '#!/bin/sh\necho husky >> "$PREPARE_LOG_FILE"\n',
        );
        writeFileSync(
          path.join(binDir, 'npm'),
          '#!/bin/sh\necho "npm $*" >> "$PREPARE_LOG_FILE"\n',
        );
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/prepare.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            PREPARE_LOG_FILE: logFile,
            QWEN_SKIP_PREPARE: '',
          },
        },
      );

      expect(result.status).toBe(0);
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        'husky',
        'npm run build',
        'npm run bundle',
      ]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  // 【補足】最初のステップ（husky）が失敗したらその終了コード（7）で即座に終了し、後続の npm は実行しないこと。
  it('exits when a prepare step fails', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-fail-'));
    const logFile = path.join(binDir, 'commands.log');
    writeFileSync(logFile, '');

    try {
      if (process.platform === 'win32') {
        writeFileSync(path.join(binDir, 'husky.cmd'), '@exit /b 7\r\n');
        writeFileSync(
          path.join(binDir, 'npm.cmd'),
          '@echo npm %* >> "%PREPARE_LOG_FILE%"\r\n',
        );
      } else {
        writeFileSync(path.join(binDir, 'husky'), '#!/bin/sh\nexit 7\n');
        writeFileSync(
          path.join(binDir, 'npm'),
          '#!/bin/sh\necho "npm $*" >> "$PREPARE_LOG_FILE"\n',
        );
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/prepare.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            PREPARE_LOG_FILE: logFile,
            QWEN_SKIP_PREPARE: '',
          },
        },
      );

      expect(result.status).toBe(7);
      expect(result.stderr).toContain('prepare: husky exited with status 7');
      expect(readFileSync(logFile, 'utf8')).toBe('');
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  // 【補足】途中のステップ（build）が失敗した場合も、どのステップが失敗したかを報告し、以降（bundle）を実行しないこと。
  it('reports the failing prepare step after earlier steps succeed', () => {
    const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-late-fail-'));
    const logFile = path.join(binDir, 'commands.log');
    writeFileSync(logFile, '');

    try {
      if (process.platform === 'win32') {
        writeFileSync(
          path.join(binDir, 'husky.cmd'),
          '@echo(husky>>"%PREPARE_LOG_FILE%"\r\n',
        );
        writeFileSync(
          path.join(binDir, 'npm.cmd'),
          [
            '@echo(npm %*>>"%PREPARE_LOG_FILE%"',
            '@if "%1 %2"=="run build" exit /b 7',
            '@exit /b 0',
            '',
          ].join('\r\n'),
        );
      } else {
        writeFileSync(
          path.join(binDir, 'husky'),
          '#!/bin/sh\necho husky >> "$PREPARE_LOG_FILE"\n',
        );
        writeFileSync(
          path.join(binDir, 'npm'),
          [
            '#!/bin/sh',
            'echo "npm $*" >> "$PREPARE_LOG_FILE"',
            'if [ "$1 $2" = "run build" ]; then exit 7; fi',
            '',
          ].join('\n'),
        );
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);
      }

      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/prepare.js')],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            PREPARE_LOG_FILE: logFile,
            QWEN_SKIP_PREPARE: '',
          },
        },
      );

      expect(result.status).toBe(7);
      expect(result.stderr).toContain(
        'prepare: npm run build exited with status 7',
      );
      expect(readFileSync(logFile, 'utf8').trim().split(/\r?\n/)).toEqual([
        'husky',
        'npm run build',
      ]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】prepare のコマンドがシグナル（SIGTERM）で殺された場合、シグナル名を含むメッセージで終了コード 1 にすること。
    'reports when a prepare command is killed by a signal',
    () => {
      const binDir = mkdtempSync(path.join(tmpdir(), 'qwen-prepare-signal-'));

      try {
        writeFileSync(path.join(binDir, 'husky'), '#!/bin/sh\nkill -TERM $$\n');
        writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\nexit 0\n');
        chmodSync(path.join(binDir, 'husky'), 0o755);
        chmodSync(path.join(binDir, 'npm'), 0o755);

        const result = spawnSync(
          process.execPath,
          [path.join(root, 'scripts/prepare.js')],
          {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
              QWEN_SKIP_PREPARE: '',
            },
          },
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'prepare: husky killed by signal SIGTERM',
        );
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】PATH に husky が無く起動自体ができない場合も、「husky failed:」と報告して終了コード 1 にすること。
    'reports when a prepare command cannot be spawned',
    () => {
      const missingBinDir = mkdtempSync(
        path.join(tmpdir(), 'qwen-prepare-missing-bin-'),
      );

      try {
        const result = spawnSync(
          process.execPath,
          [path.join(root, 'scripts/prepare.js')],
          {
            cwd: root,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: missingBinDir,
              QWEN_SKIP_PREPARE: '',
            },
          },
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('prepare: husky failed:');
      } finally {
        rmSync(missingBinDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】release.yml の品質チェック系ジョブのステップ構成と順序（バンドル確認 → ビルド → 成果物の pack → アップロード →
  // パッケージ検証）、ワークスペーステストが test:release:workspaces を使うこと、自前ランナー（ecs-qwen-*）でだけ
  // Vitest のワーカー数を制限する式になっていることを確認する。
  it('wires release quality checks to fast explicit validation steps', () => {
    const workflow = readWorkflow('.github/workflows/release.yml');
    const workspaceTestScript = readWorkflow(
      '.github/scripts/run-release-workspace-tests.sh',
    );
    const buildJob = getWorkflowJob(workflow, 'quality_build');
    const workspaceTestJob = getWorkflowJob(workflow, 'workspace_tests');
    const buildStep = getWorkflowStep(buildJob, 'Build Project');
    const serveFastPathStep = getWorkflowStep(
      buildJob,
      'Check Serve Fast Path Bundle',
    );
    const packStep = getWorkflowStep(buildJob, 'Pack Build Outputs');
    const uploadStep = getWorkflowStep(buildJob, 'Upload Build Outputs');
    const verifyPackageStep = getWorkflowStep(
      buildJob,
      'Verify Prepared Package',
    );
    const workspaceTestStep = getWorkflowStep(
      workspaceTestJob,
      'Run Workspace Tests',
    );
    const scriptsTestStep = getWorkflowStep(
      getWorkflowJob(workflow, 'quality_scripts'),
      'Run Script Tests',
    );

    expect(buildJob).toContain("name: 'Check Serve Fast Path Bundle'");
    expect(buildJob).toContain('npm run check:serve-fast-path-bundle');
    expect(buildJob.indexOf(serveFastPathStep)).toBeLessThan(
      buildJob.indexOf(buildStep),
    );
    expect(buildJob.indexOf(uploadStep)).toBeGreaterThan(
      buildJob.indexOf(packStep),
    );
    expect(buildJob.indexOf(verifyPackageStep)).toBeGreaterThan(
      buildJob.indexOf(uploadStep),
    );
    expect(verifyPackageStep).toContain('run-release-step.sh verify-package');
    expect(releaseStepScript).toContain('npm run bundle');
    expect(releaseStepScript).toContain('dist/review-sources.sha256');
    expect(releaseStepScript).toContain('npm run prepare:package');
    expect(workspaceTestStep).toContain(
      '.github/scripts/run-release-workspace-tests.sh',
    );
    expect(workspaceTestScript).toContain('npm run test:release:workspaces');
    expect(workspaceTestScript).not.toContain('npm run test:ci');
    expect(scriptsTestStep).toContain('npm run test:scripts');
    for (const cappedStep of [workspaceTestStep, scriptsTestStep]) {
      for (const name of ['VITEST_MAX_THREADS', 'VITEST_MAX_FORKS']) {
        expect(cappedStep).toContain(
          `${name}: "\${{ startsWith(runner.name, 'ecs-qwen-') && (vars.QWEN_CI_VITEST_MAX_WORKERS || '4') || '' }}"`,
        );
      }
      for (const name of ['VITEST_MIN_THREADS', 'VITEST_MIN_FORKS']) {
        expect(cappedStep).toContain(
          `${name}: "\${{ startsWith(runner.name, 'ecs-qwen-') && '1' || '' }}"`,
        );
      }
    }
  });

  // 【補足】release.yml の依存インストールは --ignore-scripts で prepare 等を走らせず、必要な postinstall だけを明示実行すること。
  // また bot の PAT（CI_BOT_PAT）は、リリースブランチを push するステップより前のどこにも現れないこと（最小権限）。
  it('skips release install-time prepare and builds before publish bundling', () => {
    const workflow = readWorkflow('.github/workflows/release.yml');
    expect(workflow.slice(0, workflow.indexOf('jobs:'))).not.toContain(
      'CI_BOT_PAT',
    );
    const installSteps =
      workflow.match(
        / {6}- (?:&[^\n]+\n {8})?name: 'Install Dependencies'[\s\S]*?(?=\n {6}- (?:&[^\n]+\n {8})?name: '|\n {4}[A-Za-z0-9_-]+:|$)/g,
      ) || [];

    // The validation jobs reuse the anchored install step; only the anchor
    // definition plus prepare, build_release, and publish are textual copies.
    // 検証系ジョブは YAML アンカーで定義したインストールステップを再利用する。文字として複製されているのは、
    // アンカー定義そのものと prepare・build_release・publish の 4 つだけ。
    expect(installSteps.length).toBe(4);
    for (const installStep of installSteps.slice(0, 2)) {
      expect(installStep).toContain('npm run generate');
    }
    for (const installStep of installSteps) {
      expect(installStep).toContain(
        'corepack pnpm install --frozen-lockfile --ignore-scripts --prefer-offline --reporter=append-only',
      );
      expect(installStep).toContain('npm run postinstall');
      expect(installStep).not.toContain('QWEN_SKIP_PREPARE');
      expect(installStep).not.toContain('CI_BOT_PAT');
    }

    for (const jobName of ['integration_none', 'integration_docker']) {
      const integrationJob = getWorkflowJob(workflow, jobName);
      const buildStep = getWorkflowStep(integrationJob, 'Build Bundle');
      expect(buildStep).toContain('npm run build && npm run bundle');
    }

    const publishJob = getWorkflowJob(workflow, 'publish');
    expect(getWorkflowStep(publishJob, 'Install Dependencies')).not.toContain(
      'npm run generate',
    );
    expect(publishJob.slice(0, publishJob.indexOf('steps:'))).not.toContain(
      'CI_BOT_PAT',
    );
    const checkoutStep = getWorkflowStep(publishJob, 'Checkout');
    const releaseBranchStep = getWorkflowStep(
      publishJob,
      'Prepare release branch',
    );
    const pushReleaseBranchStep = getWorkflowStep(
      publishJob,
      'Conditionally push release branch',
    );
    const buildStep = getWorkflowStep(
      publishJob,
      'Build Bundle and Prepare Package',
    );

    expect(checkoutStep).toContain('persist-credentials: false');
    // The checkout only reads the release commit; a missing or rejected bot
    // PAT must not abort the release before the push step that needs it.
    // checkout はリリースコミットを読むだけなので、bot の PAT が無い・拒否されたことで、それを必要とする push ステップより前に
    // リリースが中断してはならない（checkout は github.token を使う）。
    expect(checkoutStep).not.toContain('CI_BOT_PAT');
    expect(checkoutStep).toContain("token: '${{ github.token }}'");
    expect(checkoutStep).not.toContain('secrets.');
    // Nothing before the push step may reintroduce the bot PAT either: the
    // job legitimately holds it later, so stop the slice at that step.
    // push ステップより前の何も bot の PAT を再び持ち込んではならない: ジョブは後で正当にそれを持つので、そのステップで切り出しを止める。
    expect(
      publishJob.slice(
        0,
        publishJob.indexOf("- name: 'Conditionally push release branch'"),
      ),
    ).not.toContain('CI_BOT_PAT');
    expect(releaseBranchStep).not.toContain('CI_BOT_PAT');
    expect(pushReleaseBranchStep).toContain(
      "CI_BOT_PAT: '${{ secrets.CI_BOT_PAT }}'",
    );
    expect(releaseStepScript).toContain('git config core.hooksPath .husky');
    expect(releaseStepScript).toContain('export GH_TOKEN="${CI_BOT_PAT}"');
    expect(releaseStepScript).toContain('gh auth setup-git');
    const exportTokenIdx = releaseStepScript.indexOf(
      'export GH_TOKEN="${CI_BOT_PAT}"',
    );
    const setupGitIdx = releaseStepScript.indexOf(
      'gh auth setup-git',
      exportTokenIdx,
    );
    expect(setupGitIdx).toBeGreaterThan(exportTokenIdx);
    expect(setupGitIdx).toBeLessThan(
      releaseStepScript.indexOf('git push --set-upstream'),
    );
    expect(buildStep).toContain('run-release-step.sh build-package');
  });

  // 【補足】リリーススクリプトが、同じバージョンが既に npm に公開済みなら publish をスキップすること（再実行時の失敗を防ぐ）。
  it('skips npm packages whose release version is already published', () => {
    const workflow = readWorkflow('.github/workflows/release.yml');
    const publishJob = getWorkflowJob(workflow, 'publish');
    const publishStep = getWorkflowStep(publishJob, 'Publish npm packages');
    expect(publishStep).toContain(
      "RELEASE_VERSION: '${{ needs.prepare.outputs.release_version }}'",
    );
    expect(releaseStepScript).toContain(
      'package_name="$(node -p "require(\'./package.json\').name")"',
    );
    expect(releaseStepScript).toContain('publish_args+=(--dry-run)');
    expect(releaseStepScript).toContain(
      'npm view "${package_name}@${RELEASE_VERSION}" version',
    );
    expect(releaseStepScript).toContain('already published; skipping');
    expect(releaseStepScript).toContain('exit 0');
    expect(releaseStepScript).toContain(
      'npm publish --provenance "${publish_args[@]}"',
    );
    expect(releaseStepScript).toContain(
      'corepack pnpm -r publish "${publish_args[@]}"',
    );
  });

  // 【補足】生成された CLI パッケージ（dist）は、同梱の ripgrep 実行ファイルの実行ビットを保持する npm publish で公開し、
  // その前に tarball 内の実行ビットを確認するゲートを通すこと。
  it('publishes the generated CLI with a packer that keeps the ripgrep exec bit', () => {
    // #12668: pnpm's packer writes 0644 for every entry outside `bin`, so a CLI
    // published with it ships a vendored ripgrep that nobody can spawn. The
    // generated CLI is the only package carrying vendored binaries and the only
    // one `publish_package` is called for, so it alone goes back to npm.
    // 日本語
    // #12668: pnpm のパッカーは `bin` 以外のすべてのエントリーを 0644 で書くので、それで公開した CLI には誰も起動できない
    // ripgrep が同梱されてしまう。生成された CLI は同梱バイナリを持つ唯一のパッケージで、`publish_package` が呼ばれる
    // 唯一のパッケージでもあるので、それだけを npm（のパッカー）に戻す。
    expect(releaseStepScript).toContain("publish_package 'dist'");
    expect(releaseStepScript).not.toContain('corepack pnpm publish');
    expect(releaseStepScript).toContain(
      'npm publish --provenance "${publish_args[@]}"',
    );

    // The gate runs in the arm that produces `dist`, before the publish step
    // consumes it, so no release can publish a tarball it never checked. It
    // runs from the workflow-pinned scripts: a release ref that predates it
    // would have no `scripts/check-release-tarball-exec-bits.mjs` of its own.
    // 日本語
    // ゲートは `dist` を生成する分岐（build-package）で、publish ステップがそれを使う前に実行されるので、確認していない
    // tarball をリリースが公開することはない。ゲートはワークフロー側で固定したスクリプト（.release-workflow/）から実行する:
    // ゲート導入より古いリリース ref には、自前の `scripts/check-release-tarball-exec-bits.mjs` が無いからだ。
    const buildPackageArm = releaseStepScript.slice(
      releaseStepScript.indexOf('build-package)'),
      releaseStepScript.indexOf('build-archives)'),
    );
    expect(buildPackageArm).toContain(
      'node .release-workflow/scripts/check-release-tarball-exec-bits.mjs dist',
    );
  });

  it.skipIf(!arePermissionBitsEnforced())(
    // 【補足】実際に npm pack した tarball の中で、起動対象の同梱バイナリすべてに実行ビットがあること
    // （権限ビットが効かない環境ではスキップ）。Windows 用 rg.exe は対象外。
    'npm pack keeps the exec bit on every spawned vendored binary in the CLI tarball',
    () => {
      // The archive is where the bit is lost (#12668), so assert on its
      // recorded modes rather than on the staged tree. A `-win32` directory
      // ships a 0644 `rg.exe` by design and the gate excludes it structurally.
      // ビットが失われるのはアーカイブ化の段階（#12668）なので、ステージング済みのツリーではなくアーカイブに記録された
      // モードを検証する。`-win32` ディレクトリは設計上 0644 の `rg.exe` を含み、ゲートは構造的にそれを除外する。
      // 【補足】`mode & 0o111` は所有者・グループ・その他の実行ビット 3 つを取り出す演算。すべて立っていれば 0o111。
      const fixture = mkdtempSync(path.join(tmpdir(), 'cli-rg-exec-bit-'));
      try {
        writeVendoredBinaryFixture(
          fixture,
          {
            'x64-linux': 0o755,
            'arm64-darwin': 0o755,
            'x64-win32': 0o644,
          },
          { 'x64-linux': 0o755 },
        );
        const { entries } = checkReleaseTarballExecBits(fixture);
        expect(entries.map(([name]) => name)).toEqual([
          'package/vendor/landlock-run/x64-linux/qwen-landlock-run',
          'package/vendor/ripgrep/arm64-darwin/rg',
          'package/vendor/ripgrep/x64-linux/rg',
        ]);
        for (const [name, mode] of entries) {
          expect(mode & 0o111, name).toBe(0o111);
        }
      } finally {
        rmSync(fixture, { force: true, recursive: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    // 【補足】ゲートの異常系: 実行ビットが無いバイナリ、パッキング時に消えたバイナリ、そもそもバイナリが 1 つも無い場合を拒否すること。
    'release tarball gate rejects a spawned vendored binary without an exec bit',
    () => {
      const fixture = mkdtempSync(path.join(tmpdir(), 'cli-rg-gate-'));
      try {
        writeVendoredBinaryFixture(
          fixture,
          { 'x64-linux': 0o755 },
          { 'x64-linux': 0o644 },
        );
        expect(() => checkReleaseTarballExecBits(fixture)).toThrow(
          /package\/vendor\/landlock-run\/x64-linux\/qwen-landlock-run: 0644 lacks an exec bit/,
        );

        // A platform directory whose binary was dropped during staging must
        // fail, not silently shrink the expected set.
        // ステージング中にバイナリが落ちたプラットフォームディレクトリは失敗させること。期待集合を黙って縮めてはならない。
        const shrunk = mkdtempSync(path.join(tmpdir(), 'cli-rg-missing-'));
        try {
          writeVendoredBinaryFixture(
            shrunk,
            { 'arm64-linux': 0o755 },
            { 'x64-linux': 0o755 },
          );
          mkdirSync(path.join(shrunk, 'vendor', 'ripgrep', 'x64-linux'), {
            recursive: true,
          });
          expect(() => checkReleaseTarballExecBits(shrunk)).toThrow(
            /package\/vendor\/ripgrep\/x64-linux\/rg: missing from the packed tarball/,
          );
        } finally {
          rmSync(shrunk, { force: true, recursive: true });
        }

        // A package whose vendor trees ship no spawned binary must not pass
        // vacuously: the gate refuses before it ever packs.
        // 起動対象のバイナリを 1 つも含まない vendor ツリーのパッケージが「確認対象なし」で素通りしてはならない: ゲートは pack 前に拒否する。
        const empty = mkdtempSync(path.join(tmpdir(), 'cli-rg-none-'));
        try {
          mkdirSync(path.join(empty, 'vendor', 'ripgrep'), {
            recursive: true,
          });
          mkdirSync(path.join(empty, 'vendor', 'landlock-run'), {
            recursive: true,
          });
          expect(() => checkReleaseTarballExecBits(empty)).toThrow(
            /no spawned vendored executables under/,
          );
        } finally {
          rmSync(empty, { force: true, recursive: true });
        }
      } finally {
        rmSync(fixture, { force: true, recursive: true });
      }
    },
  );

  // 【補足】npm の Trusted Publishing（GitHub Actions の OIDC トークンで認証し、npm トークンを不要にする仕組み）の要件:
  // npm 11 系を導入してから publish すること、id-token: write 権限、--provenance（来歴証明）付き、production-release 環境、
  // そして各公開パッケージの package.json の repository.url が本リポジトリを指していること。
  it('meets npm trusted publishing requirements', () => {
    for (const [workflowPath, jobName, publishStepName] of [
      ['.github/workflows/release.yml', 'publish', 'Publish npm packages'],
      [
        '.github/workflows/release-sdk.yml',
        'release-sdk',
        'Publish @qwen-code/sdk',
      ],
      [
        '.github/workflows/cd-cua-driver.yml',
        'publish-browser',
        'Publish immutable Browser SDK tarball',
      ],
      [
        '.github/workflows/cd-cua-driver.yml',
        'publish-sdk',
        'Publish immutable SDK tarball',
      ],
      [
        '.github/workflows/cd-cua-driver.yml',
        'publish-node-repl',
        'Publish immutable Node REPL tarball',
      ],
      ['.github/workflows/cd-mobile-mcp.yml', 'build-and-publish', 'Publish'],
    ]) {
      const publishJob = getWorkflowJob(readWorkflow(workflowPath), jobName);
      const installStep = getWorkflowStep(publishJob, 'Install npm 11');
      const publishStep = getWorkflowStep(publishJob, publishStepName);
      const publishImplementation =
        workflowPath === '.github/workflows/release.yml'
          ? releaseStepScript
          : publishStep;
      expect(installStep).toContain('npm install --global npm@11.19.0');
      expect(publishJob).toContain("id-token: 'write'");
      expect(publishImplementation).toContain('--provenance');
      expect(publishJob).toContain("name: 'production-release'");
      expect(publishJob.indexOf(installStep)).toBeLessThan(
        publishJob.indexOf(publishStep),
      );
    }

    for (const packageDirectory of [
      'integrations/external-context-mem0',
      'packages/audio-capture',
      'packages/cli',
      'packages/channels/base',
      'packages/channels/dingtalk',
      'packages/channels/dws',
      'packages/channels/feishu',
      'packages/channels/github',
      'packages/channels/msteams',
      'packages/channels/qqbot',
      'packages/channels/telegram',
      'packages/channels/wecom',
      'packages/channels/weixin',
      'packages/cua-driver/typescript',
      'packages/mobile-mcp',
      'packages/node-repl',
      'packages/sdk-typescript',
      'packages/web-shell',
    ]) {
      const packageJson = JSON.parse(
        readFileSync(path.join(root, packageDirectory, 'package.json'), 'utf8'),
      );
      expect(packageJson.repository?.url?.replace(/^git\+/, '')).toBe(
        'https://github.com/QwenLM/qwen-code.git',
      );
    }
  });

  // 【補足】qwen-autofix.yml の issue-autofix ジョブで、信頼されたトリガー（明示指定された Issue）なら
  // LLM による候補評価を飛ばす「ファストトラック」ステップが、候補検索と評価の間にあること。
  it('fast-tracks trusted autofix issue triggers before LLM assessment', () => {
    const workflow = readWorkflow('.github/workflows/qwen-autofix.yml');
    const issueJob = getWorkflowJob(workflow, 'issue-autofix');
    const scanStep = getWorkflowStep(issueJob, 'Find candidate issues');
    const fastTrackStep = getWorkflowStep(issueJob, 'Fast-track decision');
    const assessStep = getWorkflowStep(issueJob, 'Assess candidates');

    expect(issueJob.indexOf(scanStep)).toBeLessThan(
      issueJob.indexOf(fastTrackStep),
    );
    expect(issueJob.indexOf(fastTrackStep)).toBeLessThan(
      issueJob.indexOf(assessStep),
    );
    expect(fastTrackStep).toContain("id: 'fasttrack'");
    expect(fastTrackStep).toContain('FAST_TRACK=false');
    expect(fastTrackStep).toContain('FAST_TRACK=true');
    expect(fastTrackStep).toContain('fast_tracked=false');
    expect(fastTrackStep).toContain('-n "${FORCED_ISSUE}"');
    expect(fastTrackStep).toContain(
      'Fast-tracked: trusted trigger bypasses LLM assessment.',
    );
    expect(assessStep).toContain(
      "steps.fasttrack.outputs.fast_tracked != 'true'",
    );
  });

  // 【補足】autofix 系ジョブの依存インストールは QWEN_SKIP_PREPARE=1 で重い prepare を省くが、依存パッケージの
  // スクリプトは止めない（--ignore-scripts を使わない）こと。コミットするジョブでは husky フックを再設定すること。
  it('skips autofix install-time prepare without disabling dependency scripts', () => {
    const workflow = readWorkflow('.github/workflows/qwen-autofix.yml');

    // review-address restores the shared build-cli bundle instead of
    // compiling, so its install step is npm ci only; the other two jobs
    // still build from sources. Husky hooks are re-armed after the
    // prepare-skip only where git commits happen (build-cli never commits).
    // 日本語
    // review-address はコンパイルせず共有の build-cli バンドルを復元するので、インストールステップは依存のインストールだけ。
    // 他の 2 ジョブは引き続きソースからビルドする。prepare を飛ばした後に Husky フックを再設定するのは、
    // git コミットが行われるジョブだけ（build-cli はコミットしない）。
    for (const [jobName, stepName, armsHooks] of [
      ['issue-autofix', 'Install dependencies and build', true],
      ['build-cli', 'Install dependencies and build', false],
      ['review-address', 'Install dependencies', true],
    ]) {
      const job = getWorkflowJob(workflow, jobName);
      const installStep = getWorkflowStep(job, stepName);

      expect(installStep).toContain("QWEN_SKIP_PREPARE: '1'");
      expect(installStep).toContain(
        'corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only',
      );
      if (armsHooks) {
        expect(installStep).toContain('git config core.hooksPath .husky');
      }
      expect(installStep).not.toContain('--ignore-scripts');
    }
  });

  // 【補足】autofix の検証ゲートは、変更されたパッケージのテストを全部ではなく `--changed origin/main`（変更に関係する
  // テストだけ）で実行し、vitest を使うパッケージに限ること。issue-autofix と review-address の両方で確認する。
  it('runs changed autofix tests instead of full touched-package suites', () => {
    const workflow = readWorkflow('.github/workflows/qwen-autofix.yml');
    const reviewVerificationRunner = readWorkflow(
      '.github/scripts/run-autofix-review-verification.sh',
    );
    const reviewJob = getWorkflowJob(workflow, 'review-address');

    for (const verificationBody of [
      getWorkflowStep(
        getWorkflowJob(workflow, 'issue-autofix'),
        'Verification gate',
      ),
      reviewVerificationRunner,
    ]) {
      expect(verificationBody).toContain(
        'npm run test --workspace "${p}" --if-present -- --changed origin/main --passWithNoTests',
      );
      expect(verificationBody).toContain(
        'bash "${RUNNER_TEMP}/resolve-owning-packages.sh"',
      );
      expect(verificationBody).toContain('pkg.scripts?.test');
      expect(verificationBody).toContain('!= *vitest*');
      expect(verificationBody).not.toContain(
        'npm run test --workspace "${p}" --if-present\n',
      );
    }

    expect(getWorkflowStep(reviewJob, 'Verification gate')).toContain(
      'bash --norc "${RUNNER_TEMP}/run-autofix-review-verification.sh"',
    );
  });
});
