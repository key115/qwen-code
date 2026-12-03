/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NPM_BUN_OPTIONAL_DEPENDENCIES,
  NPM_OPENTUI_NATIVE_ASSETS,
  OPENTUI_COMMON_ASSETS,
  prepareNpmOpenTuiAssets,
  stageOpenTuiPackages,
} from '../opentui-package-assets.js';
import { requiredOpenTuiAssetKeys } from '../../packages/cli/src/ui/opentui/opentui-assets.js';

// 【補足】このファイルの役割: scripts/opentui-package-assets.js（npm 配布物に OpenTUI のネイティブ
// ライブラリや tree-sitter アセットを同梱する処理）の単体テスト。
// 確認すること: Bun ランタイムのバージョンがスタンドアロン版と揃っていること、pnpm-lock.yaml の
// 確定バージョンを npm でライフサイクルスクリプト無しに取得すること、バージョンの曖昧さ・食い違いを
// 拒否すること、コピー結果が実行時（packages/cli/src/ui/opentui/opentui-assets.ts）の要求するキーと
// 一致すること。ここがずれると、配布版 CLI で OpenTUI 画面が起動時にアセット不足で落ちる。

// 【補足】npm install を実際に実行しないよう execFileSync をモックする（呼び出し引数だけ検証する）。
// roots は各テストで作った一時ディレクトリの一覧で、afterEach で削除する。

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
const roots = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(execFileSync).mockReset();
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

// 【補足】一時ディレクトリに「npm install 済み」相当の状態を作るフィクスチャ:
//   - pnpm-lock.yaml（中身は JSON だが YAML としても読める）に各ネイティブパッケージの 0.5.10 を記録
//   - stage/opentui-modules/node_modules/<pkg>/ に package.json とネイティブライブラリ（中身はパッケージ名）
//   - dist/opentui-assets/ に共通アセット（中身はキー名）
function fixture() {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-opentui-packaging-'),
  );
  roots.push(root);
  const runtimeDir = path.join(root, 'stage');
  const modules = path.join(runtimeDir, 'opentui-modules/node_modules');
  const dist = path.join(root, 'dist');
  const names = Object.keys(NPM_OPENTUI_NATIVE_ASSETS);
  write(
    path.join(root, 'pnpm-lock.yaml'),
    JSON.stringify({
      packages: Object.fromEntries(names.map((name) => [`${name}@0.5.10`, {}])),
    }),
  );
  for (const [name, library] of Object.entries(NPM_OPENTUI_NATIVE_ASSETS)) {
    write(
      path.join(modules, name, 'package.json'),
      JSON.stringify({ name, version: '0.5.10' }),
    );
    write(path.join(modules, name, library), name);
  }
  for (const key of OPENTUI_COMMON_ASSETS)
    write(path.join(dist, 'opentui-assets', key), key);
  return { root, runtimeDir, modules, dist, names };
}

describe('npm OpenTUI package construction', () => {
  // 【補足】npm 版の Bun optionalDependencies が、build-standalone-release.js の
  // DEFAULT_BUN_VERSION（ソースを正規表現で読み取る）と同じ 1 バージョンに揃っていること。
  // 配布形態ごとに Bun のバージョンがずれると、片方だけで発生する不具合の原因になる。
  it('pins the official POSIX runtime packages to the standalone Bun cohort', () => {
    const standalone = fs.readFileSync(
      new URL('../build-standalone-release.js', import.meta.url),
      'utf8',
    );
    const version = /const DEFAULT_BUN_VERSION = '([^']+)'/.exec(
      standalone,
    )?.[1];
    expect(version).toBe('1.4.4');
    expect(Object.keys(NPM_BUN_OPTIONAL_DEPENDENCIES)).toEqual([
      '@oven/bun-darwin-aarch64',
      '@oven/bun-darwin-x64',
      '@oven/bun-linux-aarch64',
      '@oven/bun-linux-x64',
    ]);
    expect([...new Set(Object.values(NPM_BUN_OPTIONAL_DEPENDENCIES))]).toEqual([
      version,
    ]);
  });

  // 【補足】npm を「今動いている node + npm_execpath の npm-cli.js」で呼び、ロック済みバージョンを
  // --ignore-scripts（postinstall 等の任意コード実行を防ぐ）付きで、lockfile も package.json も
  // 書き換えずにインストールすること。--force は他 OS 用パッケージでも強制取得するため【推測】。
  it('stages the exact lockfile versions without lifecycle scripts', () => {
    const f = fixture();
    vi.stubEnv('npm_execpath', '/operator/npm-cli.js');
    expect(stageOpenTuiPackages(f.root, f.runtimeDir, f.names)).toBe(f.modules);
    expect(execFileSync).toHaveBeenCalledExactlyOnceWith(
      process.execPath,
      [
        '/operator/npm-cli.js',
        'install',
        '--prefix',
        path.join(f.runtimeDir, 'opentui-modules'),
        '--package-lock=false',
        '--no-save',
        '--ignore-scripts',
        '--force',
        '--no-audit',
        '--no-fund',
        ...f.names.map((name) => `${name}@0.5.10`),
      ],
      { cwd: f.root, stdio: 'inherit' },
    );
  });

  // 【補足】lockfile に同じパッケージの複数バージョンがあればどれを入れるか決められないので、
  // npm を呼ぶ前にエラーにすること。
  it('rejects ambiguous lockfile versions before invoking npm', () => {
    const f = fixture();
    vi.stubEnv('npm_execpath', '/operator/npm-cli.js');
    write(
      path.join(f.root, 'pnpm-lock.yaml'),
      JSON.stringify({
        packages: {
          [`${f.names[0]}@0.5.10`]: {},
          [`${f.names[0]}@0.5.11`]: {},
        },
      }),
    );
    expect(() =>
      stageOpenTuiPackages(f.root, f.runtimeDir, [f.names[0]]),
    ).toThrow('version is not locked');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  // 【補足】インストール後の package.json のバージョンが lockfile と違えばエラー（取得結果の検証）。
  it('rejects a staged package that differs from the exact lockfile pin', () => {
    const f = fixture();
    vi.stubEnv('npm_execpath', '/operator/npm-cli.js');
    write(
      path.join(f.modules, f.names[0], 'package.json'),
      JSON.stringify({ name: f.names[0], version: '0.5.11' }),
    );
    expect(() => stageOpenTuiPackages(f.root, f.runtimeDir, f.names)).toThrow(
      'does not match',
    );
  });

  // 【補足】4 プラットフォーム（darwin/linux × arm64/x64）それぞれについて、実行時コードの
  // requiredOpenTuiAssetKeys() が要求する 14 キー（先頭がネイティブライブラリ、残りが共通アセット）が
  // すべて dist/opentui-assets/ にファイルとして存在し、ネイティブライブラリの中身も正しいこと。
  // ビルド側と実行時側のキー一覧の食い違いを検出するのが目的。
  it('copies all four natives into a complete root matching the real runtime keys', () => {
    const f = fixture();
    prepareNpmOpenTuiAssets(f.dist, f.modules);
    for (const platform of ['darwin', 'linux']) {
      for (const arch of ['arm64', 'x64']) {
        const required = requiredOpenTuiAssetKeys(platform, arch, {});
        expect(required).toHaveLength(14);
        for (const key of required) {
          expect(
            fs.statSync(path.join(f.dist, 'opentui-assets', key)).isFile(),
            key,
          ).toBe(true);
        }
        expect(required.slice(1)).toEqual(OPENTUI_COMMON_ASSETS);
      }
    }
    for (const [name, library] of Object.entries(NPM_OPENTUI_NATIVE_ASSETS)) {
      expect(
        fs.readFileSync(
          path.join(f.dist, 'opentui-assets', name, library),
          'utf8',
        ),
      ).toBe(name);
    }
  });

  // 【補足】存在チェックが「ファイルであること」まで見ているかの確認。パーサーワーカーの位置に
  // ディレクトリがあると existsSync では通ってしまうため、ファイル名入りのエラーになることを検証する。
  it('does not accept a directory where the parser worker should be', () => {
    const f = fixture();
    const worker = path.join(
      f.dist,
      'opentui-assets',
      OPENTUI_COMMON_ASSETS[0],
    );
    fs.rmSync(worker);
    fs.mkdirSync(worker);
    expect(() => prepareNpmOpenTuiAssets(f.dist, f.modules)).toThrow(
      OPENTUI_COMMON_ASSETS[0],
    );
  });
});
