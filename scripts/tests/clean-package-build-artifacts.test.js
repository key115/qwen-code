/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanPackageBuildArtifacts } from '../clean-package-build-artifacts.js';

// 【補足】このファイルの役割: scripts/clean-package-build-artifacts.js の
// cleanPackageBuildArtifacts() を検証するテスト。
// この関数はルート package.json の `check:serve-fast-path-bundle` スクリプトから呼ばれ、
// CLI のビルドに関わるパッケージ（packages/core, packages/cli など固定リスト）の
// `dist/` と `tsconfig.tsbuildinfo` だけを削除して「クリーンビルド」の前提を作る。
// 消しすぎ（node_modules や対象外パッケージの成果物まで消す）を防ぐのが主な検証目的。

describe('clean package build artifacts', () => {
  // 【補足】一時ディレクトリにミニ monorepo（packages/core と packages/web-shell）を作り、
  // 関数実行後に以下を確認する:
  //   1. 対象パッケージ core の dist/ と tsconfig.tsbuildinfo（TypeScript の増分ビルド情報）は消える
  //   2. 対象リストに無い web-shell の dist/ は残る
  //   3. core 配下でも node_modules（依存パッケージ）は残る（消すと再インストールが必要になる）
  it('removes CLI package outputs without deleting dependencies or web package outputs', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'clean-build-artifacts-'));

    try {
      writeFileSync(
        join(tempDir, 'package.json'),
        JSON.stringify({ workspaces: ['packages/*'] }),
      );
      mkdirSync(join(tempDir, 'packages', 'core', 'dist'), {
        recursive: true,
      });
      mkdirSync(join(tempDir, 'packages', 'web-shell', 'dist'), {
        recursive: true,
      });
      mkdirSync(join(tempDir, 'packages', 'core', 'node_modules', 'dep'), {
        recursive: true,
      });
      writeFileSync(join(tempDir, 'packages', 'core', 'package.json'), '{}');
      writeFileSync(
        join(tempDir, 'packages', 'web-shell', 'package.json'),
        '{}',
      );
      writeFileSync(join(tempDir, 'packages', 'core', 'dist', 'index.js'), '');
      writeFileSync(
        join(tempDir, 'packages', 'web-shell', 'dist', 'index.js'),
        '',
      );
      writeFileSync(
        join(tempDir, 'packages', 'core', 'tsconfig.tsbuildinfo'),
        '',
      );

      // 【補足】root を一時ディレクトリに差し替えて実行する（本物のリポジトリは触らない）。
      cleanPackageBuildArtifacts({ root: tempDir });

      expect(existsSync(join(tempDir, 'packages', 'core', 'dist'))).toBe(false);
      expect(
        existsSync(join(tempDir, 'packages', 'web-shell', 'dist', 'index.js')),
      ).toBe(true);
      expect(
        existsSync(join(tempDir, 'packages', 'core', 'tsconfig.tsbuildinfo')),
      ).toBe(false);
      expect(
        existsSync(join(tempDir, 'packages', 'core', 'node_modules', 'dep')),
      ).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
