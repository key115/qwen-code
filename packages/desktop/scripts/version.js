#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: デスクトップアプリのバージョン番号を 3 か所（package.json、
// src-tauri/tauri.conf.json、src-tauri/Cargo.toml の [package] version）に一括で書き込むスクリプト。
// 使い方: `node scripts/version.js <semver>`（先頭の v は省略可。例: v1.2.3 → 1.2.3）。
// .github/workflows/desktop-release.yml のリリースビルドから呼ばれ、scripts/test-release.js でテストされる。
// QWEN_DESKTOP_PACKAGE_DIR を指定すると対象パッケージのディレクトリを差し替えられる（テストで一時ディレクトリを使うため）。

// 【補足】import.meta.url は ESM で「このファイル自身の URL」を表す（CommonJS の __dirname の代わり）。
// fileURLToPath でパスに変換し、scripts/ の親（packages/desktop）を既定の対象とする。
const packageDir = process.env.QWEN_DESKTOP_PACKAGE_DIR
  ? path.resolve(process.env.QWEN_DESKTOP_PACKAGE_DIR)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2]?.replace(/^v/, '');
// 【補足】SemVer 形式（1.2.3、プレリリース -beta.1、ビルドメタデータ +build.5 を許容）でなければ使い方を示して失敗する。
if (
  !version ||
  !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
) {
  throw new Error('Usage: node scripts/version.js <semver>');
}

const cargoPath = path.join(packageDir, 'src-tauri', 'Cargo.toml');
const cargo = fs.readFileSync(cargoPath, 'utf8');
// 【補足】Cargo.toml の [package] セクション内で最初に現れる `version = "..."` 行を捕まえる正規表現。
// グループ 1 が `version = "` までの前置き、グループ 2 が現在のバージョン、グループ 3 が閉じ引用符。
// 依存クレートの version 指定を誤って書き換えないよう、[package] から最短一致（*?）で探す。
// TOML を丸ごとパースし直さないのは、コメントや書式を保ったまま 1 か所だけ置換するため【推測】。
const cargoVersionPattern = /(^\[package\][\s\S]*?^version = ")([^"]+)("$)/m;
const cargoMatch = cargoVersionPattern.exec(cargo);
if (!cargoMatch) {
  throw new Error('Failed to find the Cargo package version.');
}
// 【補足】Cargo.toml が既に同じバージョンなら何もせず正常終了する（冪等。再実行しても差分を生まない）。
// 判定は Cargo.toml だけで行い、package.json などは同時に更新される前提。
if (cargoMatch[2] === version) {
  console.log(`Desktop version already set to ${version}`);
  process.exit(0);
}

updateJson(path.join(packageDir, 'package.json'), (manifest) => {
  manifest.version = version;
});
updateJson(path.join(packageDir, 'src-tauri', 'tauri.conf.json'), (config) => {
  config.version = version;
});
fs.writeFileSync(
  cargoPath,
  cargo.replace(cargoVersionPattern, `$1${version}$3`),
);
console.log(`Desktop version set to ${version}`);

// 【補足】JSON ファイルを読み込み、コールバックで書き換えてから 2 スペースインデント＋末尾改行で書き戻す。
// 関数宣言は巻き上げ（hoisting）されるので、ファイル末尾で定義していても上の処理から呼べる。
function updateJson(file, update) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  update(value);
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
