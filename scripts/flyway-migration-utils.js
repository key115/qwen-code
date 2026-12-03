/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Flyway's naming rules for managed-agent-server's hand-allocated versions,
// shared by check-flyway-migrations.js (one checkout) and
// check-flyway-open-prs.js (open pull requests against main).
//
// 日本語
// managed-agent-server で手動採番しているマイグレーションのバージョンについて、Flyway の
// 命名規則を表現した共通ユーティリティ。check-flyway-migrations.js（1 つのチェックアウトを検査）と
// check-flyway-open-prs.js（main 向けのオープンな PR 群を横断して検査）から共有される。
//
// 【補足】このファイルの役割: Flyway は DB スキーマ移行ツール（Java 製）。マイグレーションファイル名
// `V<バージョン>__<説明>.sql` のバージョンが重複すると起動時に失敗するため、CI で事前に
// 重複を検出したい。その「どこを探すか（LOCATIONS）」「名前からバージョンをどう読むか」
// 「Flyway と同じ比較規則での正規化」をここに集約し、2 つのチェックスクリプトで判定がずれないようにしている。

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

// Registered locations cover the legacy upgrades and the fresh managed-schema
// baseline in Managed Agent Server; versions are checked across dependencies.
// Flyway scans each location AND its subdirectories, and nowhere else — a
// versioned-migration file anywhere
// else under the source root is invisible to it, so finding one there means
// the location moved and check-flyway-migrations.js must say so instead of
// passing on what is left. Its probes derive the db roots and source roots
// from this table, so editing it cannot silently blind them.
//
// 日本語
// 登録済みロケーションは、Managed Agent Server の旧来のアップグレード用マイグレーションと、
// 新規の managed-schema ベースラインの両方をカバーする。バージョンは依存関係をまたいで検査される。
// Flyway は各ロケーションとそのサブディレクトリを走査し、それ以外は一切見ない。つまりソースルート
// 配下のそれ以外の場所にあるバージョン付きマイグレーションファイルは Flyway からは見えない。
// そういうファイルが見つかったら「ロケーションが移動した」ということなので、
// check-flyway-migrations.js は残りのファイルだけで合格にせず、その旨を報告しなければならない。
// 同スクリプトの検査処理は DB ルートとソースルートをこの表から導出するので、表を編集しても
// 検査が気付かないうちに見落とし状態になることはない。
//
// 【補足】dir はモジュールディレクトリからの相対パスの区切り要素配列、suffix は対象拡張子。
// 前半 3 件は persistence サブモジュール配下、後半 3 件はモジュール直下の配置に対応する。
export const LOCATIONS = [
  {
    dir: ['persistence', 'src', 'main', 'resources', 'db', 'migration'],
    suffix: '.sql',
  },
  {
    dir: ['persistence', 'src', 'main', 'java', 'db', 'migration'],
    suffix: '.java',
  },
  {
    dir: ['persistence', 'src', 'main', 'resources', 'db', 'managed-schema'],
    suffix: '.sql',
  },
  { dir: ['src', 'main', 'resources', 'db', 'migration'], suffix: '.sql' },
  { dir: ['src', 'main', 'java', 'db', 'migration'], suffix: '.java' },
  { dir: ['src', 'main', 'resources', 'db', 'managed-schema'], suffix: '.sql' },
];

// A versioned migration is V<version>__<description>; the version is numeric
// segments joined by dots or underscores.
// 日本語: バージョン付きマイグレーションの名前は V<バージョン>__<説明>。バージョンは数字の
// セグメントをドットまたはアンダースコアでつないだもの（例: V1_2__init.sql → "1_2"）。
const MIGRATION_NAME = /^V(\d+(?:[._]\d+)*)__/;

// Flyway compares versions numerically segment by segment, so V016 collides
// with V16 and a trailing .0 segment carries no meaning.
//
// 日本語
// Flyway はバージョンをセグメントごとに数値として比較する。そのため V016 は V16 と衝突し、
// 末尾の .0 セグメントには意味がない。
// 【補足】具体例: "016_0" → ["016","0"] → 先頭ゼロ除去で ["16","0"] → "16.0" → 末尾 .0 除去で "16"。
// こうして正規化した文字列同士を比べれば、Flyway が「同じバージョン」とみなすものを検出できる。
const normalize = (version) =>
  version
    .split(/[._]/)
    .map((segment) => segment.replace(/^0+(?=\d)/, ''))
    .join('.')
    .replace(/(\.0)*$/, '');

// 【補足】ファイル名から正規化済みバージョンを返す。isMigrationFile() で一致確認済みの名前に
// 対して使う前提（一致しないと exec() が null になり例外になる）。
export const migrationVersion = (name) =>
  normalize(MIGRATION_NAME.exec(name)[1]);

// Flyway matches the suffix case-insensitively — V1__b.SQL claims version 1
// exactly like V1__a.sql does.
// 日本語: Flyway は拡張子を大文字小文字を区別せずに照合する。V1__b.SQL も V1__a.sql と
// 同じくバージョン 1 を名乗ることになる（だから両方を重複として検出する必要がある）。
export const isMigrationFile = (name, suffix) =>
  name.toLowerCase().endsWith(suffix) && MIGRATION_NAME.test(name);

// Not readdirSync's `recursive`: a Node older than 18.17 ignores it (see
// check-failsafe-reports.js). Flyway scans a location's subdirectories too.
//
// 日本語
// readdirSync の `recursive` オプションは使わない。Node 18.17 より古いとそのオプションが
// 無視されるため（check-failsafe-reports.js 参照）。Flyway はロケーションのサブディレクトリも
// 走査するので、ここでは自前で再帰して同じ範囲を集める。
// 【補足】戻り値はマイグレーションファイルの絶対/相対パス配列（dir に渡した形式に従う）。
// ディレクトリが無ければ空配列。flatMap で「ディレクトリなら再帰結果、該当ファイルなら 1 要素、
// それ以外は空」を平坦化している。
export const migrationFiles = (dir, suffix) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? migrationFiles(path.join(dir, entry.name), suffix)
      : isMigrationFile(entry.name, suffix)
        ? [path.join(dir, entry.name)]
        : [],
  );
};
