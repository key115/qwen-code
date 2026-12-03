/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: security-policy.ts の NodeReplSecurityPolicy.validateModuleRoot() の単体テスト。
// validateModuleRoot() は kernel-manager.ts の addModuleRoot() から呼ばれ、REPL がパッケージを解決する
// 追加ディレクトリとして受け入れてよいパスかを検査し、シンボリックリンクを解決した正規パス（realpath）を返す。
// 実際に一時ディレクトリを作ってファイルシステム上の挙動（未作成・シンボリックリンク・ファイル）を確認する。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeReplSecurityPolicy } from './security-policy.js';

// 【補足】作成した一時ディレクトリを記録し、afterAll でまとめて削除する。
const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'node-repl-policy-'));
  tmpDirs.push(directory);
  return directory;
}

function makeModuleRoot(): string {
  const root = path.join(makeTmpDir(), 'node_modules');
  fs.mkdirSync(root);
  return root;
}

afterAll(() => {
  for (const directory of tmpDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('NodeReplSecurityPolicy', () => {
  describe('validateModuleRoot', () => {
    const policy = NodeReplSecurityPolicy.default();

    it('canonicalizes an existing node_modules directory', () => {
      const root = makeModuleRoot();
      expect(policy.validateModuleRoot(root)).toBe(fs.realpathSync(root));
    });

    // 【補足】まだ存在しない node_modules も受け入れる。返された正規パスが、後で実際に作成した
    // ディレクトリの realpath と一致すること（macOS の /var → /private/var のような親のリンクも解決済み）を確認する。
    it('accepts a node_modules path before it is created', () => {
      const root = path.join(makeTmpDir(), 'future', 'node_modules');
      const approved = policy.validateModuleRoot(root);
      fs.mkdirSync(root, { recursive: true });
      expect(approved).toBe(fs.realpathSync(root));
    });

    // 【補足】node_modules という名前のシンボリックリンクは、リンク先の実パスに正規化される。
    // Windows では管理者権限なしで作れる 'junction' を使う。
    it('canonicalizes an existing node_modules symlink', () => {
      const root = path.join(makeTmpDir(), 'packages');
      fs.mkdirSync(root);
      const alias = path.join(makeTmpDir(), 'node_modules');
      fs.symlinkSync(
        root,
        alias,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      expect(policy.validateModuleRoot(alias)).toBe(fs.realpathSync(root));
    });

    // 【補足】不正な入力の拒否: 空文字、相対パス、node_modules で終わらないパス、
    // node_modules という名前のファイル（ディレクトリでない）。エラーメッセージの一部で理由を確認する。
    it('rejects empty, relative, file, and non-node_modules paths', () => {
      expect(() => policy.validateModuleRoot('')).toThrow(/non-empty/);
      expect(() => policy.validateModuleRoot('node_modules')).toThrow(
        /absolute/,
      );
      expect(() =>
        policy.validateModuleRoot(path.join(makeTmpDir(), 'missing')),
      ).toThrow(/node_modules/);
      const plainDirectory = makeTmpDir();
      expect(() => policy.validateModuleRoot(plainDirectory)).toThrow(
        /node_modules/,
      );
      const file = path.join(makeTmpDir(), 'node_modules');
      fs.writeFileSync(file, 'not a directory');
      expect(() => policy.validateModuleRoot(file)).toThrow(/directory/);
    });
  });
});
