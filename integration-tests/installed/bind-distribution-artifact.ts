/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkout, sha } from './npm-distribution-fixture.js';

// 【補足】このファイルの役割: CI（.github/workflows/tui-parity.yml の
// 「Bind canonical artifact to this checkout」ステップ）から
// `node --import tsx integration-tests/installed/bind-distribution-artifact.ts <artifactDir> <outReceipt>`
// として実行される単発スクリプト（テストではない）。
// - installed-npm ジョブが作った監査済みアーティファクト（AUDITED-ARTIFACT.json + tarball +
//   published-files.json）を別ジョブでダウンロードした後、
//   1. そのアーティファクトが「今のチェックアウト（HEAD と未コミット差分のハッシュ）」由来であること、
//   2. ダウンロードした tarball / ファイル一覧のハッシュ・サイズが記録と一致すること、
//   を node:assert で検証し、パスだけをダウンロード先の絶対パスに差し替えた受領書（receipt）を書き出す。
// - 書き出した受領書は npm-distribution.test.ts が QWEN_DISTRIBUTION_ARTIFACT 経由で読み込む。
// - トップレベルに処理を直書きしている（ESM モジュールは読み込み時に上から実行される）。

// 【補足】process.argv の先頭 2 要素は node 本体とスクリプトのパスなので slice(2) で除く。
// 配列の分割代入（destructuring）で引数を取り出し、余分な引数があれば usage エラーにする。
const [directory, destination, ...extra] = process.argv.slice(2);
assert.ok(
  directory && destination && extra.length === 0,
  'usage: bind-distribution-artifact.ts artifactDir outReceipt',
);
const artifactDir = fs.realpathSync(directory);
const output = path.resolve(destination);
assert.equal(
  fs.existsSync(output),
  false,
  'never overwrite an artifact receipt',
);
// 【補足】元の受領書のハッシュを先に控えておき、最後に「読み取りしかしていない」ことを確認する。
const canonicalPath = path.join(artifactDir, 'AUDITED-ARTIFACT.json');
const canonicalHash = sha(canonicalPath);
const canonical = JSON.parse(fs.readFileSync(canonicalPath, 'utf8')) as {
  source: { head: string; diff: string };
  tarball: { path: string; sha256: string; bytes: number };
  files: { path: string; sha256: string };
};
// 【補足】import.meta.url（ESM での自ファイル URL。CommonJS の __dirname 相当）から
// リポジトリルート（integration-tests/installed の 2 階層上）を求める。
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
assert.deepEqual(
  canonical.source,
  checkout(root),
  'canonical artifact belongs to this exact checkout',
);
assert.equal(typeof canonical.tarball.path, 'string');
assert.equal(typeof canonical.files.path, 'string');
assert.equal(path.isAbsolute(canonical.tarball.path), true);
assert.equal(path.isAbsolute(canonical.files.path), true);
assert.match(canonical.tarball.sha256, /^[0-9a-f]{64}$/);
assert.match(canonical.files.sha256, /^[0-9a-f]{64}$/);
assert.ok(
  Number.isSafeInteger(canonical.tarball.bytes) && canonical.tarball.bytes > 0,
);
// 【補足】記録上のパスは作成元ジョブの絶対パスなので、basename だけを使ってダウンロード先
// （artifactDir 配下）で実ファイルを探し直し、realpath で正規化する。
const tarball = fs.realpathSync(
  path.join(artifactDir, 'tarballs', path.basename(canonical.tarball.path)),
);
const files = fs.realpathSync(
  path.join(artifactDir, path.basename(canonical.files.path)),
);
assert.equal(sha(tarball), canonical.tarball.sha256, 'downloaded tarball hash');
assert.equal(
  fs.statSync(tarball).size,
  canonical.tarball.bytes,
  'downloaded tarball bytes',
);
assert.equal(
  sha(files),
  canonical.files.sha256,
  'downloaded published-file map hash',
);
const bound = {
  ...canonical,
  tarball: { ...canonical.tarball, path: tarball },
  files: { ...canonical.files, path: files },
};
fs.mkdirSync(path.dirname(output), { recursive: true });
// 【補足】flag 'wx' は「ファイルが既に存在すれば失敗する」排他的作成。既存の受領書を上書きしない保証。
fs.writeFileSync(output, JSON.stringify(bound, null, 2) + '\n', { flag: 'wx' });
assert.equal(
  sha(canonicalPath),
  canonicalHash,
  'canonical receipt remains unchanged',
);
