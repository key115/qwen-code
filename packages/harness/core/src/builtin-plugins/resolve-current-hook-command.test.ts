/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRAND_CLI_BIN } from '../config/brand.js';
import { GLOBAL_CONFIG_DIR } from '../utils/paths.js';
import { resolveCurrentHookCommand } from './resolve-current-hook-command.js';

// 【補足】このファイルの役割: resolve-current-hook-command.ts の resolveCurrentHookCommand()
// （フック等から「今動いている CLI 自身」を子プロセスとして起動し直すためのコマンド配列を返す）の単体テスト。
// 起動形態（Bun 単一バイナリ / 管理対象のバージョン付きバイナリ / npm start）ごとに期待するコマンドを確認する。
// 実装は process.execPath・process.argv・npm の環境変数を読むので、それらを差し替えて各起動形態を再現する。
//
// 【補足】process.execPath は通常の代入では書き換えられないため、Object.defineProperty で上書きする。
// 元のプロパティ記述子（descriptor）を保存しておき、afterEach で正確に元へ戻す。
const originalArgv = process.argv;
const originalExecPathDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'execPath',
);

function stubInvocation(execPath: string, argv: string[]): void {
  Object.defineProperty(process, 'execPath', {
    value: execPath,
    configurable: true,
  });
  process.argv = argv;
}

afterEach(() => {
  process.argv = originalArgv;
  if (originalExecPathDescriptor) {
    Object.defineProperty(process, 'execPath', originalExecPathDescriptor);
  }
  vi.unstubAllEnvs();
});

describe('current hook command resolution', () => {
  // 【補足】Bun 単一バイナリでは argv[1] が /$bunfs/... という仮想パスで、ディスク上に実在しない。
  // それを引数に渡すと起動できないので、実行ファイル（execPath）単体をコマンドにする。
  it('uses process.execPath for Bun virtual entries', () => {
    stubInvocation('/opt/qwen/qwen', [
      '/opt/qwen/qwen',
      '/$bunfs/root/index.js',
    ]);

    expect(resolveCurrentHookCommand()).toEqual(['/opt/qwen/qwen']);
  });

  // 【補足】自動更新で管理されるバイナリは `<CLI名>-1.0.19` のようなバージョン付きファイル名で置かれる。
  // そのパスをフック設定に保存すると、更新で古い版が消えた時点でフックが動かなくなるため、
  // バージョンなしの安定パス（POSIX: ~/.local/bin/<CLI名> のシンボリックリンク、Windows: 管理ディレクトリ内の .exe）を返す。
  it('uses the stable symlink for managed versioned binaries', () => {
    const versioned = path.join(
      homedir(),
      GLOBAL_CONFIG_DIR,
      'bin',
      BRAND_CLI_BIN,
      `${BRAND_CLI_BIN}-1.0.19`,
    );
    const stable =
      process.platform === 'win32'
        ? path.join(
            homedir(),
            GLOBAL_CONFIG_DIR,
            'bin',
            BRAND_CLI_BIN,
            `${BRAND_CLI_BIN}.exe`,
          )
        : path.join(homedir(), '.local', 'bin', BRAND_CLI_BIN);
    stubInvocation(versioned, [versioned, '/$bunfs/root/index.js']);

    expect(resolveCurrentHookCommand()).toEqual([stable]);
  });

  // 【補足】開発時の `npm start` 起動では、npm が npm_lifecycle_event などの環境変数を設定する（vi.stubEnv で再現）。
  // この場合は同じスクリプトを再実行できるよう `node <npm-cli.js> --prefix <パッケージ> run start --` を返す。
  // npm_execpath が絶対パスなので、PATH 上の npm に頼らず node で直接 npm 本体を実行する形になる。
  it('uses the NPM lifecycle command when launched by npm start', () => {
    vi.stubEnv('npm_lifecycle_event', 'start');
    vi.stubEnv('npm_package_json', '/tmp/test-package/package.json');
    vi.stubEnv(
      'npm_execpath',
      '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
    );
    stubInvocation('/usr/local/bin/node', [
      '/usr/local/bin/node',
      '/tmp/test-package/index.js',
    ]);

    expect(resolveCurrentHookCommand()).toEqual([
      '/usr/local/bin/node',
      '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
      '--prefix',
      '/tmp/test-package',
      'run',
      'start',
      '--',
    ]);
  });
});
