/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment node

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: scripts/ 配下のビルド用スクリプト（artifact-scan.js / sync-extension.js /
// package-extension.js）が、シンボリックリンク経由で起動されても正しく main() を実行することを検証する。
// 各スクリプトは「自分が直接実行されたときだけ main() を走らせる」判定（isMainEntry）を持つが、
// その判定でパスの比較を誤ると、symlink 経由（macOS の /tmp → /private/tmp、symlink された worktree 等）で
// 何もせずに終了コード 0 で終わってしまい、CI の検査が素通りになる。それを防ぐための回帰テスト。

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

// Node realpaths the ESM main entry but not process.argv[1]; these runs prove
// the scripts still execute (identically) when launched through a symlinked
// path, instead of silently exiting 0.
//
// 日本語
// Node は ESM のメインエントリー（import.meta.url）を realpath（symlink を解決した実パス）にするが、
// process.argv[1] はそうしない。ここでの実行は、symlink されたパスから起動されてもスクリプトが
// 黙って 0 で終了するのではなく、（直接起動と同一の結果で）実際に実行されることを証明する。
// 【補足】runViaSymlink は同じスクリプトを「実パスで直接」と「一時ディレクトリに作った symlink 経由」の 2 通りで起動し、
// 両方の結果を返す。expectSameRun で終了コード・stdout・stderr が完全一致することを確認する。
const runViaSymlink = (script, args, env = {}) => {
  const realScript = path.join(packageRoot, script);
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-main-entry-'));
  const linkedScript = path.join(workDir, path.basename(script));
  try {
    symlinkSync(realScript, linkedScript);
    const options = {
      cwd: packageRoot,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    };
    const direct = spawnSync(process.execPath, [realScript, ...args], options);
    const symlinked = spawnSync(
      process.execPath,
      [linkedScript, ...args],
      options,
    );
    return { direct, symlinked };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
};

const expectSameRun = (direct, symlinked) => {
  expect(symlinked.status).toBe(direct.status);
  expect(symlinked.stdout).toBe(direct.stdout);
  expect(symlinked.stderr).toBe(direct.stderr);
};

describe.skipIf(process.platform === 'win32')(
  'script main-entry guards under symlinked paths',
  () => {
    it('runs artifact-scan through a symlinked path', () => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'qwen-scan-root-'));
      try {
        mkdirSync(path.join(root, 'background'));
        writeFileSync(
          path.join(root, 'background/service-worker.js'),
          'console.log("qwen bridge");',
        );
        const { direct, symlinked } = runViaSymlink(
          'scripts/artifact-scan.js',
          [root],
        );
        expect(direct.status).toBe(0);
        expect(direct.stdout).toContain('ARTIFACT-SCAN: PASS');
        expectSameRun(direct, symlinked);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 30_000);

    it('runs sync-extension through a symlinked path', () => {
      const outDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-sync-out-'));
      try {
        const { direct, symlinked } = runViaSymlink(
          'scripts/sync-extension.js',
          [],
          { EXTENSION_OUT_DIR: outDir },
        );
        expect(direct.status).toBe(0);
        expect(direct.stdout).toContain('Static assets synced');
        expectSameRun(direct, symlinked);
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }, 30_000);

    it('runs package-extension through a symlinked path', () => {
      const { direct, symlinked } = runViaSymlink(
        'scripts/package-extension.js',
        [],
      );
      // Packaging needs a built dist/extension plus the zip binary, which
      // unit-test runs may lack, so success is not guaranteed; require an
      // observable run instead of a silent exit 0.
      //
      // 日本語
      // パッケージングにはビルド済みの dist/extension と zip コマンドが必要で、単体テスト実行時には
      // それらが無いこともあるため、成功は保証されない。代わりに「黙って 0 で終了」ではなく
      // 観測可能な実行（成功するか、stderr に何か出力する）であることを要求する。
      expect(direct.status === 0 || direct.stderr.length > 0).toBe(true);
      expectSameRun(direct, symlinked);
    }, 30_000);
  },
);
