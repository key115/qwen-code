/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { build as buildBundle } from 'esbuild';
import nodeModule from 'node:module';
import type { ResolveHook, ResolveHookContext } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installBundledChunkResolver } from './bundled-chunk-resolver.js';

// 【補足】このファイルの役割: bundled-chunk-resolver.ts の単体テスト。
// 本体は配布版（esbuild でバンドルした dist/cli.js + dist/chunks/*.js）で、チャンク間の相対 import を
// Node.js のモジュール解決フック（module.registerHooks）で索引から即答し、起動を速くする（cli.ts から呼ばれる）。
// 検証している観点:
//   - 既知チャンクへの import だけを索引で解決し、それ以外は既定の解決（fallback = nextResolve）に委ねる
//   - シンボリックリンク構成・独自ローダー指定・registerHooks の無い Node・未バンドル実行ではフックを登録しない
//   - esbuild.config.js の実際のチャンク命名設定と、このリゾルバーの想定が一致している
// registerHooks 自体はモックし、登録されたフック関数（resolve）を取り出して直接呼び出す形で検証する。

// 【補足】本物の registerHooks を呼ぶとテストプロセス全体の import 解決が変わってしまうため、モック関数に差し替える。
// node:module の default エクスポート（`import nodeModule from 'node:module'`）側に入れているのは、
// 本体が名前付き import ではなく default から registerHooks を取り出しているため。
const registerHooks = vi.hoisted(() =>
  vi.fn<({ resolve }: { resolve: ResolveHook }) => void>(),
);
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    default: { ...actual, registerHooks },
  };
});

describe('installBundledChunkResolver', () => {
  let directory: string;
  let entryUrl: string;
  const first = 'serve-ABCDEFGH.js';
  const second = 'runtime-01234567.js';

  // 【補足】一時ディレクトリに「cli.js + chunks/ に生成チャンク名のファイル 2 つ」という配布版と同じ構成を作る
  // （中身は空でよい。リゾルバーはファイル名の一覧しか見ない）。
  // NODE_OPTIONS は空にして、開発者環境の独自ローダー指定で登録がスキップされないようにする。
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-chunk-index-'));
    entryUrl = pathToFileURL(path.join(directory, 'cli.js')).href;
    fs.mkdirSync(path.join(directory, 'chunks'));
    for (const name of [first, second]) {
      fs.writeFileSync(path.join(directory, 'chunks', name), '');
    }
    registerHooks.mockClear();
    vi.stubEnv('NODE_OPTIONS', '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // 【補足】フックに渡す context（import 元の URL など）を組み立てるヘルパー。
  function context(parentURL: string): ResolveHookContext {
    return {
      parentURL,
      conditions: [],
      importAttributes: {},
    };
  }

  // 【補足】正常系: (a) 入口 cli.js からの `./chunks/xxx.js`、(b) チャンク同士の `./xxx.js` が
  // 通常の file: URL に解決され、shortCircuit: true（後続のフックや既定解決を呼ばない）になることを確認する。
  // registerHooks.mock.calls[0]![0] は「1 回目の呼び出しの第 1 引数」= 登録されたフックのオブジェクト。
  it('uses the ordinary file URL for packaged entry and sibling imports', () => {
    installBundledChunkResolver(entryUrl);

    const { resolve } = registerHooks.mock.calls[0]![0];
    const fallback = vi.fn();
    const firstUrl = new URL('./chunks/' + first, entryUrl).href;
    const secondUrl = new URL('./chunks/' + second, entryUrl).href;
    expect(resolve('./chunks/' + first, context(entryUrl), fallback)).toEqual({
      url: firstUrl,
      format: 'module',
      shortCircuit: true,
    });
    expect(resolve('./' + second, context(firstUrl), fallback)).toEqual({
      url: secondUrl,
      format: 'module',
      shortCircuit: true,
    });
    expect(fallback).not.toHaveBeenCalled();
  });

  // 【補足】索引で答えてはいけないケースはすべて fallback（Node 既定の解決）へ同じ引数で委ねることを確認する:
  //   1. 別の場所の cli.js（拡張機能など）からの import
  //   2. チャンクではないファイル（chunks/nested/ 配下）からの import
  //   3. 存在しないチャンク名
  //   4. クエリ付き（`?debug`）の指定子
  //   5. 組み込みモジュール（node:fs）
  it('delegates external importers, unknown filenames and URL decoration', () => {
    installBundledChunkResolver(entryUrl);

    const { resolve } = registerHooks.mock.calls[0]![0];
    const fallbackResult = { url: 'file:///resolved.js' };
    const fallback = vi.fn(() => fallbackResult);
    const firstUrl = new URL('./chunks/' + first, entryUrl).href;
    const requests = [
      ['./chunks/' + first, 'file:///extension/cli.js'],
      ['./' + second, new URL('./chunks/nested/code.js', entryUrl).href],
      ['./missing-ABCDEFGH.js', firstUrl],
      ['./' + second + '?debug', firstUrl],
      ['node:fs', firstUrl],
    ] as const;
    for (const [specifier, parent] of requests) {
      const importer = context(parent);
      expect(resolve(specifier, importer, fallback)).toBe(fallbackResult);
      expect(fallback).toHaveBeenLastCalledWith(specifier, importer);
    }
  });

  // 【補足】chunks/ がシンボリックリンク（Windows では junction）の場合はフックを登録しない。
  // 本体は lstat で判定するのでリンクはディレクトリとみなされない。Node はリンクを実パスに解決してから
  // キャッシュするため、索引の URL と食い違って同じモジュールが二重に読み込まれるのを避ける【推測】。
  it('delegates symlinked layouts to Node', () => {
    const linkRoot = path.join(directory, 'linked');
    fs.mkdirSync(linkRoot);
    fs.symlinkSync(
      path.join(directory, 'chunks'),
      path.join(linkRoot, 'chunks'),
      'junction',
    );

    installBundledChunkResolver(
      pathToFileURL(path.join(linkRoot, 'cli.js')).href,
    );
    expect(registerHooks).not.toHaveBeenCalled();
  });

  // 【補足】NODE_OPTIONS で独自ローダー/プリロードが指定されていたら、競合を避けて登録しない。
  // 引用符やバックスラッシュで表記をごまかしたもの（`--im"port"=...`）も検出できることを確認する。
  it.each([
    '--import=custom-loader.mjs',
    '"--import=custom-loader.mjs"',
    '--im"port"=custom-loader.mjs',
    '--im"p\\ort"=custom-loader.mjs',
    '--experimental_loader=custom-loader.mjs',
    '--experimental-loader=custom-loader.mjs',
    '--require=./preload.cjs',
    '-r ./preload.cjs',
  ])('leaves a custom Node loader in %s alone', (options) => {
    vi.stubEnv('NODE_OPTIONS', options);
    installBundledChunkResolver(entryUrl);
    expect(registerHooks).not.toHaveBeenCalled();
  });

  // 【補足】`node --import=... cli.js` のように起動引数（process.execArgv）で指定された場合も同様。
  // process.execArgv はグローバル状態なので finally で必ず元に戻す。
  it('leaves command-line Node loaders alone', () => {
    const original = process.execArgv;
    try {
      process.execArgv = ['--import=custom-loader.mjs'];
      installBundledChunkResolver(entryUrl);
      expect(registerHooks).not.toHaveBeenCalled();
    } finally {
      process.execArgv = original;
    }
  });

  // 【補足】registerHooks（同期フック API、Node 22.15 以降）が無い実行環境でも例外を投げず、何もしないことを確認する。
  // Object.defineProperty で一時的に undefined に置き換えて古い Node を再現している。
  it('supports runtimes without synchronous hooks', () => {
    const original = nodeModule.registerHooks;
    try {
      Object.defineProperty(nodeModule, 'registerHooks', {
        value: undefined,
        configurable: true,
      });
      expect(() => installBundledChunkResolver(entryUrl)).not.toThrow();
      expect(registerHooks).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(nodeModule, 'registerHooks', {
        value: original,
        configurable: true,
      });
    }
  });

  // 【補足】本番ビルド設定との整合性テスト。手順:
  //   1. リポジトリ直下の esbuild.config.js を文字列として読み、チャンク出力先と命名テンプレートを正規表現で抜き出す
  //   2. 動的 import を含む小さな入口ファイルを、同じ設定で実際に esbuild でバンドルする
  //   3. 出力されたチャンクがすべてリゾルバーの索引で解決される（命名規則の正規表現に一致する）ことを確認する
  // ビルド設定だけが変わってリゾルバーが黙って無効化される（起動が遅くなる）事態を検出するため。
  it('pins the generated chunk layout to the production build', async () => {
    const build = fs.readFileSync(
      new URL('../../../../esbuild.config.js', import.meta.url),
      'utf8',
    );
    const chunkDirectory = build.match(
      /const BUNDLE_CHUNK_DIR = '([^']+)'/u,
    )?.[1];
    const chunkTemplate = build.match(/chunkNames: `([^`]+)`/u)?.[1];
    expect(chunkDirectory).toBe('chunks');
    expect(chunkTemplate).toBe('${BUNDLE_CHUNK_DIR}/[name]-[hash]');
    fs.writeFileSync(
      path.join(directory, 'entry.js'),
      'export const load = () => import("./lazy.js");',
    );
    fs.writeFileSync(
      path.join(directory, 'lazy.js'),
      'export const value = 1;',
    );
    const output = await buildBundle({
      entryPoints: [path.join(directory, 'entry.js')],
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'node',
      outdir: path.join(directory, 'built'),
      chunkNames: chunkTemplate!.replace(
        '${BUNDLE_CHUNK_DIR}',
        chunkDirectory!,
      ),
      metafile: true,
    });
    const builtEntryUrl = pathToFileURL(
      path.join(directory, 'built', 'entry.js'),
    ).href;
    installBundledChunkResolver(builtEntryUrl);
    expect(registerHooks).toHaveBeenCalledOnce();
    const { resolve } = registerHooks.mock.calls[0]![0];
    const chunks = Object.keys(output.metafile!.outputs).filter((file) =>
      file.includes('/chunks/'),
    );
    expect(chunks.length).toBeGreaterThan(0);
    const fallback = vi.fn();
    for (const chunk of chunks) {
      expect(
        resolve(
          './chunks/' + path.basename(chunk),
          context(builtEntryUrl),
          fallback,
        ),
      ).toMatchObject({ shortCircuit: true });
    }
    expect(fallback).not.toHaveBeenCalled();
  });

  // 【補足】入口の隣に chunks/ が無い（src/cli.js のような未バンドル実行）場合は登録しない。
  it('leaves unpackaged CLI entries alone', () => {
    installBundledChunkResolver(new URL('./src/cli.js', entryUrl).href);
    expect(registerHooks).not.toHaveBeenCalled();
  });
});
