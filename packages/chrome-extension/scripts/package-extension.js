/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: ビルド済み拡張（dist/extension）を zip に固めて配布物を作る。
// - package.json の `package`（→ chrome-extension.zip）と `package:store`（--store → chrome-extension-store.zip）から、
//   `npm run build` の後に実行される。テストは package-extension.test.js
// - ストア版は manifest.json から `key` を取り除いたコピー（dist/store-extension）を作ってから zip にする
// - zip 化は外部コマンド（POSIX の zip）を子プロセスで実行して行う

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

/**
 * Stages a copy of the built extension without the manifest's `key`. The key
 * pins the id of a build loaded from source; the Chrome Web Store rejects an
 * upload that carries one and identifies the item by its own key instead.
 * It lands next to the build it copies, so the release scan can read it the
 * same way it reads dist/extension; a caller packaging from elsewhere passes
 * its own path rather than writing into the package's build tree.
 *
 * 日本語
 * manifest の `key` を除いたビルド済み拡張のコピーを用意（ステージング）する。key はソースから読み込んだ
 * ビルドの拡張 ID を固定するためのもので、Chrome ウェブストアは key を含むアップロードを拒否し、
 * 代わりにストア自身の鍵でアイテムを識別する。
 * コピーはコピー元ビルドの隣に置かれるので、リリーススキャン（artifact-scan.js）は dist/extension と
 * 同じ方法で読める。別の場所からパッケージングする呼び出し元は、パッケージのビルドツリーに書き込む代わりに
 * 自分のパスを渡す。
 */
async function stageStoreBuild(source, staged) {
  // Checked before the staging directory is removed, because everything below
  // is destructive: this script is the only one here that does not follow
  // EXTENSION_OUT_DIR, so a caller that redirects the build leaves `source`
  // unbuilt. The manifest is what makes a directory a build, so a missing,
  // empty or non-directory source all fail the same named way rather than
  // deleting the staged copy on the way to an ENOENT.
  //
  // 日本語
  // 以下の処理はすべて破壊的なので、ステージング用ディレクトリを削除する前にチェックする。
  // このスクリプトはここで唯一 EXTENSION_OUT_DIR に従わないので、ビルド先を変えた呼び出し元では `source` が
  // 未ビルドのままになる。ディレクトリをビルドたらしめるのは manifest なので、source が存在しない・空・
  // ディレクトリでない、のいずれも同じ名前付きエラーで失敗させる（ENOENT に至る途中でステージング済みコピーを
  // 消してしまうことはしない）。
  // 【補足】source と staged が同じパスだと、rm で元のビルドを消してしまうので拒否する。
  if (!existsSync(path.join(source, 'manifest.json'))) {
    throw new Error('Nothing to package: ' + source + ' has no manifest.json');
  }
  if (path.resolve(source) === path.resolve(staged)) {
    throw new Error('Refusing to stage ' + source + ' onto itself');
  }
  await rm(staged, { recursive: true, force: true });
  await cp(source, staged, { recursive: true });
  const manifestPath = path.join(staged, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  delete manifest.key;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return staged;
}

// 【補足】zip を作る本体。引数はオブジェクトの分割代入（destructuring）＋既定値で受け取り、
// 引数省略時は `= {}` で空オブジェクトになる（Java のオーバーロードや Builder の代わり）。
// 処理: 1) store なら key 抜きコピーを作る → 2) 既存 zip を削除 → 3) source をカレントにして `zip -r archive .` を実行。
// spawn の 'error'（コマンド自体が見つからない ENOENT 等）と 'exit'（終了コード）を Promise に変換している。
export async function packageExtension({
  source = path.join(packageRoot, 'dist/extension'),
  archive = path.join(packageRoot, 'chrome-extension.zip'),
  store = false,
  staged = path.join(packageRoot, 'dist/store-extension'),
} = {}) {
  if (store) source = await stageStoreBuild(source, staged);
  await rm(archive, { force: true });
  await new Promise((resolve, reject) => {
    const child = spawn('zip', ['-r', archive, '.'], {
      cwd: source,
      stdio: 'inherit',
    });
    child.once('error', (err) => {
      if (err.code === 'ENOENT') {
        reject(
          new Error(
            'Packaging failed. Ensure the POSIX zip utility is installed AND the source directory exists: ' +
              source,
          ),
        );
      } else {
        reject(err);
      }
    });
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`zip exited with ${code ?? signal}`));
    });
  });
}

// Node realpaths the ESM main entry but not process.argv[1], so comparing the
// raw paths silently skips the packaging step under a symlinked checkout.
// Node は ESM のメインエントリーを realpath 化するが process.argv[1] はしないため、生のパス同士を比べると
// シンボリックリンク経由のチェックアウトでパッケージング処理が黙ってスキップされてしまう。
const isMainEntry = () =>
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);

if (isMainEntry()) {
  const store = process.argv.includes('--store');
  packageExtension({
    store,
    ...(store
      ? { archive: path.join(packageRoot, 'chrome-extension-store.zip') }
      : {}),
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
