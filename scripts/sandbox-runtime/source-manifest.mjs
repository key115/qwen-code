/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サンドボックス runtime の受け入れ検証で、「検証対象のビルド成果物が、
// 手元のソースチェックアウトと本当に同じソースから作られたか」を確認するための共通ヘルパー。
// - scripts/sandbox-runtime/build.mjs が hashFile / readSourceIdentity でビルド時の情報を manifest に記録する。
// - scripts/sandbox-runtime/verify.mjs が verifySourceManifest で、検証開始前にソースと manifest を突き合わせる。
// build.mjs はこのファイル自体もインストール先へコピーするため、検証側も同じ実装を使える。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// 【補足】ファイル内容の SHA-256 を 16 進文字列で返す。
export const hashFile = async (file) =>
  createHash('sha256')
    .update(await fs.readFile(file))
    .digest('hex');

// 【補足】ソースの「身元」= Git の HEAD コミットと、作業ツリーが dirty（未コミット変更や未追跡ファイルあり）か。
// `-c status.showUntrackedFiles=normal` は、ユーザーの git 設定で未追跡ファイル表示が無効化されていても
// 未追跡ファイルを dirty 判定に含めるための指定。
export function readSourceIdentity(root) {
  return {
    revision: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim(),
    dirty:
      execFileSync(
        'git',
        ['-c', 'status.showUntrackedFiles=normal', 'status', '--porcelain'],
        {
          cwd: root,
          encoding: 'utf8',
        },
      ).trim() !== '',
  };
}

// 【補足】manifest（ビルド時の記録）と現在のソースを比較し、1 つでも違えば例外で検証を中止する。
// 手順:
//   1. root を realpath で正規化（シンボリックリンク経由でも同じ場所として扱う）し、リビジョンを比較。
//   2. manifest.inputs の各パスについて、絶対パスやソースルート外（`..` で抜ける）を拒否する
//      （改ざんされた manifest で任意ファイルを読ませないためのパストラバーサル対策）。
//   3. 各入力ファイルのハッシュを計算し、ビルド時の値と完全一致するか確認する。
//   4. dirty 状態も一致するか確認する。
// 戻り値は実際に確認した身元とハッシュで、検証レポートに記録される。
export async function verifySourceManifest(root, manifest) {
  const canonicalRoot = await fs.realpath(root);
  const identity = readSourceIdentity(canonicalRoot);
  assert.equal(
    identity.revision,
    manifest.revision,
    'Source revision differs from the candidate build',
  );
  const actualInputs = {};
  for (const name of Object.keys(manifest.inputs)) {
    if (path.isAbsolute(name)) {
      throw new Error(`Source manifest input must be relative: ${name}`);
    }
    const file = path.resolve(canonicalRoot, name);
    const relative = path.relative(canonicalRoot, file);
    if (relative === '..' || relative.startsWith(`..${path.sep}`)) {
      throw new Error(`Source manifest input escapes the source root: ${name}`);
    }
    try {
      actualInputs[name] = await hashFile(file);
    } catch (error) {
      throw new Error(
        `Source manifest input is unavailable: ${name}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  assert.deepEqual(
    actualInputs,
    manifest.inputs,
    'Source inputs differ from the candidate build',
  );
  assert.equal(
    identity.dirty,
    manifest.dirty,
    'Source worktree dirtiness differs from the candidate build',
  );
  return { ...identity, inputs: actualInputs };
}
