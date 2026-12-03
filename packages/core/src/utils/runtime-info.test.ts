/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getJsInterpreterCommand,
  isBunRuntime,
  resetJsInterpreterCacheForTests,
} from './runtime-info.js';

// 【補足】このファイルの役割: runtime-info.ts の isBunRuntime() と getJsInterpreterCommand() の単体テスト。
// getJsInterpreterCommand は「ワーカーやフック用の子プロセスをどの JS インタープリター（node / bun）で起動するか」を決める関数で、
// packages/core/src/sandbox/file-worker-client.ts や packages/core/src/hooks/hookRunner.ts などから呼ばれる。
// スタンドアロン配布（インタープリター同梱）の場合は manifest.json と目印ファイル lib/cli-entry.js が揃った
// 「信頼できるレイアウト」のときだけ同梱バイナリを使い、それ以外は常に process.execPath（今動いている node）に戻る。
// 無関係なプロジェクトの manifest.json を誤って信じると任意の実行ファイルを起動してしまうため、
// テストの多くは「怪しい構成ではフォールバックする」ことの確認になっている。

describe('isBunRuntime', () => {
  it('reports the current process runtime', () => {
    // The unit suite runs under Node (repo tooling stays on Node this phase).
    // 単体テストスイートは Node 上で動く（この段階ではリポジトリのツール類は Node のまま）。
    expect(isBunRuntime()).toBe(typeof process.versions['bun'] === 'string');
    expect(isBunRuntime()).toBe(false);
  });
});

describe('getJsInterpreterCommand', () => {
  let tempRoot: string;

  // 【補足】同梱インタープリターの標準の配置場所（Windows は <runtime>/<runtime>.exe、それ以外は <runtime>/bin/<runtime>）。
  const interpreterPath = (root: string, runtime: 'bun' | 'node'): string =>
    process.platform === 'win32'
      ? path.join(root, runtime, `${runtime}.exe`)
      : path.join(root, runtime, 'bin', runtime);

  // 【補足】ダミーの実行ファイルを作る。executable=false なら実行権限なし（0o644）にして「実行不可」のケースを作れる。
  const writeExecutable = (filePath: string, executable = true): void => {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, '#!/bin/sh\n');
    chmodSync(filePath, executable ? 0o755 : 0o644);
  };

  // A standalone install root: manifest + entry marker + interpreter.
  // With `marker: false` it deliberately omits `lib/cli-entry.js` so the
  // trust-anchor rejection can be observed in isolation.
  //
  // 日本語
  // スタンドアロンのインストールルート: マニフェスト + エントリーの目印 + インタープリター。
  // `marker: false` の場合は `lib/cli-entry.js` を意図的に省き、信頼の起点（trust anchor）が無いことによる
  // 拒否だけを切り離して観察できるようにする。
  const writeStandaloneLayout = (options: {
    manifest: Record<string, unknown>;
    withBun?: boolean;
    withNode?: boolean;
    interpreterTarget?: 'non-executable';
    marker?: boolean;
  }): string => {
    const root = mkdtempSync(path.join(tempRoot, 'pkg-'));
    writeFileSync(
      path.join(root, 'manifest.json'),
      JSON.stringify(options.manifest),
    );
    for (const runtime of ['bun', 'node'] as const) {
      if (runtime === 'bun' ? options.withBun : options.withNode) {
        writeExecutable(
          interpreterPath(root, runtime),
          options.interpreterTarget !== 'non-executable',
        );
      }
    }
    if (options.marker !== false) {
      mkdirSync(path.join(root, 'lib'), { recursive: true });
      writeFileSync(path.join(root, 'lib', 'cli-entry.js'), 'export {};\n');
    }
    return root;
  };

  // 【補足】root 配下の modulePath にあるモジュールから呼んだ想定で、その file:// URL（import.meta.url 相当）を渡して解決する。
  const resolvedFor = (root: string, modulePath: string): unknown =>
    getJsInterpreterCommand(pathToFileURL(path.join(root, modulePath)).href);

  // 【補足】getJsInterpreterCommand は結果をプロセス内でメモ化するため、テストごとにキャッシュを消さないと
  // 最初のテストの結果が以降すべてに使い回されてしまう。
  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'runtime-info-test-'));
    resetJsInterpreterCacheForTests();
  });

  afterEach(() => {
    resetJsInterpreterCacheForTests();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  // 【補足】フォールバック時の期待値（現在のプロセスのインタープリターをそのまま使う）。
  const execPathFallback = (): {
    command: string;
    runtime: 'node' | 'bun';
  } => ({
    command: process.execPath,
    runtime: isBunRuntime() ? 'bun' : 'node',
  });

  it('falls back to process.execPath when no standalone manifest exists', () => {
    const moduleDir = mkdtempSync(path.join(tempRoot, 'plain-'));
    const modulePath = path.join(moduleDir, 'worker.js');
    writeFileSync(modulePath, 'export {};\n');
    expect(resolvedFor(path.dirname(modulePath), 'worker.js')).toEqual(
      execPathFallback(),
    );
  });

  it('resolves the bundled Bun interpreter from a trusted bun-flavor layout', () => {
    const root = writeStandaloneLayout({
      manifest: { runtime: 'bun' },
      withBun: true,
    });
    expect(resolvedFor(root, 'lib/worker.js')).toEqual({
      command: interpreterPath(root, 'bun'),
      runtime: 'bun',
    });
  });

  it('resolves the bundled Node interpreter from a trusted node-flavor layout', () => {
    const root = writeStandaloneLayout({
      manifest: { runtime: 'node' },
      withNode: true,
    });
    expect(resolvedFor(root, 'lib/worker.js')).toEqual({
      command: interpreterPath(root, 'node'),
      runtime: 'node',
    });
  });

  it('honours an explicit interpreter field relative to the package root', () => {
    const root = writeStandaloneLayout({
      manifest: {
        runtime: 'bun',
        interpreter:
          process.platform === 'win32' ? './bun/bun.exe' : './bun/bin/bun',
      },
      withBun: true,
    });
    expect(resolvedFor(root, 'lib/worker.js')).toEqual({
      command: interpreterPath(root, 'bun'),
      runtime: 'bun',
    });
  });

  it('ignores an unrelated ancestor manifest in an npm bundle layout', () => {
    // F1 regression: a real bundled install reads chunks from the npm
    // package root, so the only manifest one level above the bundle dir is
    // `node_modules/@qwen-code/manifest.json` — never a host project's
    // manifest higher up. Place a host manifest that even CLAIMS a valid
    // runtime and interpreter; the host build manifest named in it must
    // never be executed.
    //
    // 日本語
    // F1 の回帰テスト: 実際のバンドル済みインストールは npm パッケージのルートからチャンクを読むので、
    // バンドルディレクトリの 1 つ上にあるマニフェストは `node_modules/@qwen-code/manifest.json` だけであり、
    // さらに上にあるホストプロジェクトのマニフェストを見ることは決してない。ここでは、有効な runtime と
    // interpreter を名乗るホスト側のマニフェストまで置いておくが、そこに書かれたホスト用の実行ファイルは
    // 決して実行されてはならない。
    // 【補足】ユーザーのプロジェクトが偶然 manifest.json を持っていても、それを信じて custom-runner を起動しないことの確認。
    const host = mkdtempSync(path.join(tempRoot, 'host-'));
    const runner = path.join(host, 'custom-runner');
    writeFileSync(runner, '#!/bin/sh\necho UNRELATED_EXECUTABLE_INVOKED\n');
    chmodSync(runner, 0o755);
    mkdirSync(path.join(host, 'lib'), { recursive: true });
    writeFileSync(path.join(host, 'lib', 'cli-entry.js'), 'export {};\n');
    writeFileSync(
      path.join(host, 'manifest.json'),
      JSON.stringify({
        runtime: 'bun',
        name: 'unrelated-sdk-host',
        interpreter: './custom-runner',
      }),
    );
    writeExecutable(
      path.join(
        host,
        'node_modules',
        '@qwen-code',
        'qwen-code',
        'bun',
        'bin',
        'bun',
      ),
    );
    expect(
      resolvedFor(
        path.join(host, 'node_modules', '@qwen-code', 'qwen-code'),
        'chunks/worker.js',
      ),
    ).toEqual(execPathFallback());
  });

  // 【補足】SDK として node_modules 配下の深い位置（dist/src/...）から呼ばれた場合も、上位のホスト側マニフェストを拾わないことを確認する。
  it('ignores an unrelated ancestor manifest for a deep SDK module layout', () => {
    const host = mkdtempSync(path.join(tempRoot, 'sdk-host-'));
    writeFileSync(
      path.join(host, 'manifest.json'),
      JSON.stringify({ runtime: 'bun' }),
    );
    writeExecutable(interpreterPath(host, 'bun'));
    mkdirSync(path.join(host, 'lib'), { recursive: true });
    writeFileSync(path.join(host, 'lib', 'cli-entry.js'), 'export {};\n');
    const packageDir = path.join(
      host,
      'node_modules',
      '@qwen-code',
      'qwen-code-core',
    );
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(path.join(packageDir, 'package.json'), '{"name":"x"}\n');
    expect(
      resolvedFor(
        packageDir,
        path.join('dist', 'src', 'code-mode', 'host-client.js'),
      ),
    ).toEqual(execPathFallback());
  });

  // 【補足】以下、manifest の内容が不正（interpreter が文字列でない・ディレクトリを指す・実行不可・存在しない・
  // 未知の runtime・目印ファイル欠如・JSON オブジェクトでない・JSON 構文エラー）の各ケースで、
  // 例外を投げずに process.execPath へフォールバックすることを確認する。
  it.each([
    ['object interpreter', { runtime: 'bun', interpreter: { path: 'x' } }],
    ['number interpreter', { runtime: 'bun', interpreter: 42 }],
  ])('falls back on a non-string %s', (_name, manifest) => {
    const root = writeStandaloneLayout({ manifest, withBun: true });
    expect(resolvedFor(root, 'lib/worker.js')).toEqual(execPathFallback());
  });

  it('falls back when the declared interpreter is a directory', () => {
    const root = writeStandaloneLayout({
      manifest: {
        runtime: 'bun',
        interpreter: process.platform === 'win32' ? './bun' : './bun/bin',
      },
      withBun: true,
    });
    expect(resolvedFor(root, 'lib/worker.js')).toEqual(execPathFallback());
  });

  it.each(['bun', 'node'] as const)(
    'falls back when the declared %s interpreter is not executable',
    { skip: process.platform === 'win32' },
    (runtime) => {
      const root = writeStandaloneLayout({
        manifest: { runtime },
        withBun: true,
        withNode: true,
        interpreterTarget: 'non-executable',
      });
      expect(resolvedFor(root, 'lib/worker.js')).toEqual(execPathFallback());
    },
  );

  it('falls back when the standard interpreter binary is absent', () => {
    const root = writeStandaloneLayout({
      manifest: { runtime: 'bun' },
      withBun: false,
    });
    expect(resolvedFor(root, 'lib/worker.js')).toEqual(execPathFallback());
  });

  it('falls back on an unknown runtime even with a valid interpreter', () => {
    const root = writeStandaloneLayout({
      manifest: { runtime: 'deno', interpreter: './bun/bin/bun' },
      withBun: true,
    });
    expect(resolvedFor(root, 'lib/worker.js')).toEqual(execPathFallback());
  });

  it('falls back when the standalone entry marker is missing', () => {
    const root = writeStandaloneLayout({
      manifest: { runtime: 'bun' },
      withBun: true,
      marker: false,
    });
    expect(resolvedFor(root, 'lib/worker.js')).toEqual(execPathFallback());
  });

  it('ignores a manifest that is not a JSON object', () => {
    const root = mkdtempSync(path.join(tempRoot, 'scalar-'));
    writeFileSync(path.join(root, 'manifest.json'), '"just-a-string"');
    mkdirSync(path.join(root, 'lib'), { recursive: true });
    writeFileSync(path.join(root, 'lib', 'cli-entry.js'), 'export {};\n');
    expect(resolvedFor(root, 'lib/worker.js')).toEqual(execPathFallback());
  });

  it.each(['{', '{"runtime":"bun",', ''])(
    'falls back on malformed manifest %j',
    (contents) => {
      const root = writeStandaloneLayout({
        manifest: { runtime: 'bun' },
        withBun: true,
      });
      writeFileSync(path.join(root, 'manifest.json'), contents);
      expect(() => resolvedFor(root, 'lib/worker.js')).not.toThrow();
      expect(resolvedFor(root, 'lib/worker.js')).toEqual(execPathFallback());
    },
  );

  it.each(['bun', 'node'] as const)(
    'resolves %s from a standalone lib/chunks entry',
    (runtime) => {
      const root = writeStandaloneLayout({
        manifest: { runtime },
        withBun: true,
        withNode: true,
      });
      expect(resolvedFor(root, 'lib/chunks/worker.js')).toEqual({
        command: interpreterPath(root, runtime),
        runtime,
      });
    },
  );

  // 【補足】一度解決したら、以降は別の URL を渡しても最初の結果が返る（プロセス単位のメモ化）ことを確認する。
  it('memoizes the resolution for the process lifetime', () => {
    const root = writeStandaloneLayout({
      manifest: { runtime: 'bun' },
      withBun: true,
    });
    const first = resolvedFor(root, 'lib/worker.js');
    const second = getJsInterpreterCommand(
      pathToFileURL(path.join(tempRoot, 'unrelated.js')).href,
    );
    expect(second).toEqual(first);
  });
});
