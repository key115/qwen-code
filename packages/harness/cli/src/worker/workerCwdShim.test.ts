/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workerCwdShim.ts のユニットテスト。
// Worker（worker_threads など）では process.chdir() が使えないため、本体は process.cwd/chdir を差し替えて
// 「論理的な作業ディレクトリ（cwd）」を保持する互換処理（shim）を入れる。ここでは次を検証する:
//   - cwd の決定順（workerData → 環境変数）
//   - shim 導入後の process.cwd()/chdir() と core の cwd 状態・環境変数 PWD の同期
//   - シンボリックリンク経由の論理パスを実パスに解決せず保つこと
//   - 実パス側に保存された古いトランスクリプトを論理パス側へコピーすること
// 本体の主な呼び出し元は worker/workerRuntime.ts。実ファイルシステムの一時ディレクトリを使う。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getCwd, getOriginalCwd, sanitizePath } from '@qwen-code/core';
import {
  ENV_WORKER_CWD,
  installWorkerCwdShim,
  resolveWorkerRuntimeCwd,
  type InstalledWorkerCwdShim,
} from './workerCwdShim.js';

describe('workerCwdShim', () => {
  const tempRoots: string[] = [];
  let shim: InstalledWorkerCwdShim | undefined;

  // 【補足】shim はプロセス全体の process.cwd/chdir を書き換えるので、毎回 restore() で元に戻す。
  // 戻さないと後続のテスト（同じプロセス内）が誤った cwd で動いてしまう。
  afterEach(() => {
    shim?.restore();
    shim = undefined;
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】一時ディレクトリを作り、realpath（macOS の /var → /private/var 等を解決した実パス）で返す。
  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-cwd-'));
    tempRoots.push(dir);
    return fs.realpathSync(dir);
  }

  // 【補足】workerData（親から Worker 起動時に渡すデータ）の cwd が環境変数より優先されること。
  it('resolves cwd from workerData before env', () => {
    const workerDir = makeTempDir();
    const envDir = makeTempDir();

    expect(
      resolveWorkerRuntimeCwd({
        workerData: { workerRuntime: { cwd: workerDir } },
        env: { [ENV_WORKER_CWD]: envDir },
      }),
    ).toBe(workerDir);
  });

  // 【補足】workerData に cwd が無ければ、ブランド接頭辞付き環境変数（ENV_WORKER_CWD）から読むこと。
  it('resolves cwd from the branded environment when workerData has no cwd', () => {
    const envDir = makeTempDir();

    expect(
      resolveWorkerRuntimeCwd({
        workerData: {},
        env: { [ENV_WORKER_CWD]: envDir },
      }),
    ).toBe(envDir);
  });

  // 【補足】shim 導入直後と、相対パスで chdir('child') した後の両方で、process.cwd()・core の getCwd()/
  // getOriginalCwd()・環境変数 PWD がすべて同じディレクトリを指すこと（状態の食い違いを防ぐ）。
  it('installs a logical cwd/chdir shim and syncs shell cwd state', () => {
    const root = makeTempDir();
    const child = path.join(root, 'child');
    fs.mkdirSync(child);

    shim = installWorkerCwdShim({ cwd: root });

    expect(process.cwd()).toBe(root);
    expect(getCwd()).toBe(root);
    expect(getOriginalCwd()).toBe(root);
    expect(process.env['PWD']).toBe(root);

    process.chdir('child');

    expect(process.cwd()).toBe(child);
    expect(getCwd()).toBe(child);
    expect(getOriginalCwd()).toBe(child);
    expect(process.env['PWD']).toBe(child);
  });

  // 【補足】cwd がシンボリックリンク（Windows ではジャンクション）でも、リンク先の実パスに置き換えず
  // ユーザーが指定した論理パスのまま保つこと。トランスクリプトの保存先がパスから決まるため、
  // 実パスに変わると過去のセッションが見つからなくなる。
  it('preserves a logical cwd that points to a symlinked directory', () => {
    const physicalRoot = makeTempDir();
    const logicalParent = makeTempDir();
    const logicalRoot = path.join(logicalParent, 'logical-root');
    fs.symlinkSync(
      physicalRoot,
      logicalRoot,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    shim = installWorkerCwdShim({ cwd: logicalRoot });

    expect(process.cwd()).toBe(logicalRoot);
    expect(shim.getCwd()).toBe(logicalRoot);
    expect(process.env['PWD']).toBe(logicalRoot);
  });

  // 【補足】トランスクリプトは `<configHome>/projects/<パスをサニタイズした名前>/` に保存される。
  // 旧版が実パス側のバケット（保存ディレクトリ）に書いた履歴を、論理パス側へ移行できること:
  //   - 論理側に無いファイル（old-session.jsonl）は実パス側からコピーされる
  //   - 両方にあるファイル（shared-session.jsonl）は論理側を上書きしない
  it('copies missing transcript project data from the realpath bucket to the logical bucket', () => {
    const physicalRoot = makeTempDir();
    const logicalParent = makeTempDir();
    const logicalRoot = path.join(logicalParent, 'logical-root');
    fs.symlinkSync(
      physicalRoot,
      logicalRoot,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const configHomeDir = path.join(makeTempDir(), 'config');
    const realProjectDir = path.join(
      configHomeDir,
      'projects',
      sanitizePath(physicalRoot),
    );
    const logicalProjectDir = path.join(
      configHomeDir,
      'projects',
      sanitizePath(logicalRoot),
    );
    fs.mkdirSync(realProjectDir, { recursive: true });
    fs.mkdirSync(logicalProjectDir, { recursive: true });
    fs.writeFileSync(path.join(realProjectDir, 'old-session.jsonl'), 'real');
    fs.writeFileSync(path.join(realProjectDir, 'shared-session.jsonl'), 'real');
    fs.writeFileSync(
      path.join(logicalProjectDir, 'shared-session.jsonl'),
      'logical',
    );

    shim = installWorkerCwdShim({ cwd: logicalRoot, configHomeDir });

    expect(
      fs.readFileSync(
        path.join(logicalProjectDir, 'old-session.jsonl'),
        'utf8',
      ),
    ).toBe('real');
    expect(
      fs.readFileSync(
        path.join(logicalProjectDir, 'shared-session.jsonl'),
        'utf8',
      ),
    ).toBe('logical');
    expect(process.cwd()).toBe(logicalRoot);
  });

  // 【補足】存在しないディレクトリへの chdir は、本物の process.chdir と同じく ENOENT エラーを投げること。
  it('throws like process.chdir when the target does not exist', () => {
    const root = makeTempDir();
    shim = installWorkerCwdShim({ cwd: root });

    expect(() => process.chdir('missing')).toThrow(/ENOENT|no such file/i);
  });
});
