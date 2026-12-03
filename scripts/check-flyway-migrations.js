/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// managed-agent-server allocates Flyway versions by hand across two
// directories that share one sequence — src/main/resources/db/migration (SQL)
// and src/main/java/db/migration (BaseJavaMigration classes). On 2026-09-28
// two in-flight PRs each added a V16 and merged 23 minutes apart; each branch
// was green in isolation, and Flyway refused to boot the merged result
// ("Found more than one migration with version 16"), leaving main red for two
// hours (#12940). The test that catches a duplicate boots a database and runs
// only in the slow database-backed lanes, after the merge has landed. This
// check is the fast lane: it scans both locations and fails when two files
// claim the same version, naming them, in milliseconds and with no database.
//
// 日本語
// managed-agent-server は Flyway（DB マイグレーションツール）のバージョン番号を手作業で
// 採番しており、2 つのディレクトリが 1 つの連番を共有している:
// src/main/resources/db/migration（SQL）と src/main/java/db/migration（BaseJavaMigration クラス）。
// 2026-09-28、並行して進んでいた 2 つの PR がそれぞれ V16 を追加し、23 分差でマージされた。
// 各ブランチ単体では CI は緑だったが、マージ後の main では Flyway が起動を拒否し
// （"Found more than one migration with version 16"）、main が 2 時間赤いままになった（#12940）。
// 重複を検出するテストは DB を起動するため、マージ後に遅い DB 系レーンでしか走らない。
// このチェックはその高速版で、両方の場所を走査し、同じバージョンを名乗るファイルが 2 つあれば
// それらのファイル名を挙げて失敗する。DB 不要・ミリ秒単位で終わる。
//
// 【補足】このファイルの役割:
// - .github/workflows/ci.yml から
//   `node scripts/check-flyway-migrations.js packages/managed-agent-server packages/sdk-java/qwencode`
//   として呼ばれる（sdk-java.yml からも呼ばれる）。
// - 走査場所やバージョン正規化（V016 と V16 を同一視など）は ./flyway-migration-utils.js の
//   LOCATIONS / migrationVersion に集約されており、オープン PR 間の衝突を見る
//   check-flyway-open-prs.js と共有している。
// - `::error::` 行は .github/scripts/ci/main-failure-signature.mjs が解析して main 失敗時の
//   Issue を起票するため、出力フォーマットは「機械に読まれる契約」でもある点に注意。

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  LOCATIONS,
  isMigrationFile,
  migrationFiles,
  migrationVersion,
} from './flyway-migration-utils.js';
import { escapeWorkflowCommand } from './release-script-utils.js';

// A `::error::` command's data is runner-DECODED when the downloadable log
// is rendered, so escaping only CR/LF/% is not enough: the decode restores
// them exactly where the main-red consumer parses, and a directory or file
// name can carry a whole forged `::error::` line — a second flyway identity
// — or the `: N migrations claim version M: ` phrase that suppresses the
// genuine one from the same line. Nothing outside a migration path's real
// alphabet may reach the command data: every other byte becomes %XX first,
// with the shared helper's escape on top, so no decode pass can turn the
// text back into control bytes or pattern-shaped phrases.
//
// 日本語
// `::error::` コマンドのデータ部分は、ダウンロード可能なログを描画する際にランナー側で
// デコードされる。そのため CR/LF/% だけをエスケープしても不十分で、デコードによって
// main 失敗を解析する側（consumer）がパースする位置にそれらが復元されてしまう。
// ディレクトリ名やファイル名に、偽の `::error::` 行（= 2 つ目の flyway 識別子）や、
// 同じ行の本物のエラーを抑止してしまう `: N migrations claim version M: ` という文言を
// 丸ごと仕込める恐れがある。そこでマイグレーションのパスに本来使われる文字以外は
// コマンドデータに一切到達させない: それ以外のバイトはすべて先に %XX へ変換し、その上に
// 共通ヘルパーのエスケープを重ねる。こうすればどのデコード処理を通っても制御文字や
// パターンに似た文言には戻らない。
// 【補足】許可する文字は英数字と `._/-` のみ。例: `a b` → `a%20b`。
const boundWorkflowPath = (text) =>
  escapeWorkflowCommand(
    String(text).replace(
      /[^A-Za-z0-9._/-]/g,
      (char) =>
        `%${char.codePointAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    ),
  );

const modules = [...new Set(process.argv.slice(2))];
if (modules.length === 0) {
  console.error(
    'usage: node scripts/check-flyway-migrations.js <maven-module-dir>...',
  );
  process.exit(2);
}

// Files shaped like a versioned migration of this location's kind, anywhere
// under the source root EXCEPT inside the configured location. A renamed
// location (db/migration → db/changelog) leaves the guard scanning an empty
// directory, so the renamed-away state must fail here — and so must a
// location whose files moved while its sibling stayed populated.
//
// 日本語
// ソースルート配下のうち「設定済みの場所の中」を除くあらゆる場所から、この場所の種類
// （.sql / .java）のバージョン付きマイグレーションに見えるファイルを探す。
// 場所がリネームされる（db/migration → db/changelog）と、このガードは空のディレクトリを
// 走査するだけになってしまうので、その「リネームで移動された」状態はここで失敗させる必要がある。
// 兄弟の場所にはファイルが残ったまま、片方の場所のファイルだけが移動したケースも同様。
// 【補足】sourceRoot は location.dir の末尾 2 要素（db/migration）を除いたもの
// （例: src/main/resources）。設定済みの場所へは再帰しない。
const outOfPlaceFiles = (module, location) => {
  const sourceRoot = path.join(module, ...location.dir.slice(0, -2));
  const configured = LOCATIONS.filter(
    (entry) => entry.suffix === location.suffix,
  ).map((entry) => path.join(module, ...entry.dir));
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!configured.includes(file)) walk(file);
      } else if (isMigrationFile(entry.name, location.suffix)) {
        found.push(file);
      }
    }
  };
  walk(sourceRoot);
  return found;
};

// A db/migration* sibling under the location's OWN db root — including an
// emptied rename such as db/migrations — marks the location as moved even
// when nothing migration-shaped survives anywhere. A module with no such
// directory at all simply has no sequence to check,
// which is what lets one invocation cover every module that shares the
// classpath namespace below.
//
// 日本語
// その場所自身の db ルート直下に db/migration* という兄弟ディレクトリがあれば（db/migrations
// のように中身を空にしてリネームしたものも含む）、マイグレーションらしきファイルがどこにも
// 残っていなくても「場所が移動した」とみなす。そうしたディレクトリがまったくないモジュールは
// 単にチェックすべき連番を持たないだけであり、これにより 1 回の呼び出しで、下で述べる
// クラスパスの名前空間を共有する全モジュールを扱える。
const hasMigrationDir = (module, location) => {
  const dbRoot = path.join(module, ...location.dir.slice(0, -1));
  return (
    existsSync(dbRoot) &&
    readdirSync(dbRoot, { withFileTypes: true }).some(
      (entry) =>
        entry.isDirectory() && entry.name.startsWith(location.dir.at(-1)),
    )
  );
};

let failed = false;
// Flyway resolves classpath:db/migration across every jar on the classpath,
// and managed-agent-server depends on the other modules at compile scope, so
// the modules given in one invocation share one version namespace — a version
// claimed in two modules collides exactly like two files in one module do.
// Collisions are reported only after every module is scanned: one ::error::
// line per collided version names EVERY claimant (the consumer keys its issue
// on the module and version in this line, so a second line for the same
// version would file a second issue), and a claimant module never prints an
// "all versions unique" summary.
//
// 日本語
// Flyway は classpath:db/migration をクラスパス上のすべての jar にまたがって解決し、
// managed-agent-server は他のモジュールに compile スコープで依存している。したがって
// 1 回の呼び出しで渡されたモジュール群は 1 つのバージョン名前空間を共有し、2 つのモジュールで
// 同じバージョンを名乗るのは、1 つのモジュール内に 2 ファイルあるのとまったく同じく衝突する。
// 衝突は全モジュールの走査が終わってから報告する: 衝突したバージョンごとに ::error:: 行を
// 1 行だけ出し、そこに名乗ったファイルを「すべて」列挙する（consumer はこの行のモジュールと
// バージョンをキーに Issue を作るので、同じバージョンで 2 行出すと Issue が 2 件できてしまう）。
// また衝突に関わったモジュールには "all versions unique" の要約を出さない。
// 【補足】claimants: 正規化済みバージョン文字列 → [{module, file}] の配列。
// scanned: 要約表示用に、走査したモジュールとファイル数・エラー有無を記録する。
const claimants = new Map();
const scanned = [];
for (const module of modules) {
  if (!existsSync(module)) {
    failed = true;
    console.error(
      `::error::${boundWorkflowPath(module)}: no such Maven module directory`,
    );
    continue;
  }
  let errored = false;
  let count = 0;
  const probedRoots = new Set();
  for (const location of LOCATIONS) {
    const files = migrationFiles(
      path.join(module, ...location.dir),
      location.suffix,
    );
    // Out-of-place files must not join the claimants: invisible to Flyway,
    // they cannot collide at runtime — they are the moved location's error,
    // not a second claimant for their version.
    // 日本語: 置き場所を外れたファイルは claimants に加えない。Flyway からは見えないので
    // 実行時に衝突することはなく、それは「移動した場所」のエラーであって、そのバージョンの
    // 2 つ目の名乗り手ではないため。
    // 【補足】同じソースルート＋拡張子の組み合わせ（例: persistence 側と非 persistence 側で
    // 同じ src/main/resources を共有）を二重に走査・報告しないよう rootKey で 1 回に制限する。
    const rootKey = `${location.dir.slice(0, -2).join('/')}:${location.suffix}`;
    const misplaced = probedRoots.has(rootKey)
      ? []
      : outOfPlaceFiles(module, location);
    probedRoots.add(rootKey);
    if (misplaced.length > 0 && files.length > 0) {
      // The location IS populated, so nothing moved: a stray file sits
      // outside the only place Flyway scans. Say that — claiming the
      // location is empty would send the reader hunting a rename that never
      // happened, and the consumer titles the issue from this line.
      // 日本語: 場所にはファイルが「ある」ので、何も移動していない。Flyway が走査する唯一の
      // 場所の外に迷子のファイルがあるだけだ。そのことをそのまま伝える。「場所が空だ」と書くと、
      // 読み手は起きてもいないリネームを探す羽目になり、しかも consumer はこの行から Issue の
      // タイトルを作るため。
      failed = true;
      errored = true;
      console.error(
        `::error::${boundWorkflowPath(module)}: found migration files outside ` +
          `${location.dir.join('/')}: ` +
          `${misplaced.map(boundWorkflowPath).join(', ')}`,
      );
    } else if (
      misplaced.length > 0 ||
      // A location that EXISTS is not moved, however empty: the rename
      // probe fires only when the location directory itself is gone and a
      // migration* sibling took its place.
      // 日本語: 存在する場所は、どれだけ空でも「移動した」とはみなさない。リネーム検出は、
      // 場所のディレクトリ自体が消え、代わりに migration* という兄弟ができたときだけ発火する。
      (files.length === 0 &&
        !existsSync(path.join(module, ...location.dir)) &&
        hasMigrationDir(module, location))
    ) {
      failed = true;
      errored = true;
      console.error(
        `::error::${boundWorkflowPath(module)}: found no migration under ` +
          `${location.dir.join('/')}; if it moved, point this check at the ` +
          `new location${
            misplaced.length > 0
              ? `: ${misplaced.map(boundWorkflowPath).join(', ')}`
              : ''
          }`,
      );
    }
    for (const file of files) {
      count += 1;
      const version = migrationVersion(path.basename(file));
      const group = claimants.get(version) ?? [];
      group.push({ module, file });
      claimants.set(version, group);
    }
  }
  if (!errored && count === 0) {
    console.log(`${module}: no migration directories`);
    continue;
  }
  scanned.push({ module, count, errored });
}
// 【補足】全モジュール走査後の集計: 2 件以上の名乗りがあるバージョンを衝突として報告し、
// 衝突・エラーのなかったモジュールだけに「全バージョン一意」の要約を出す。
const collided = new Set();
for (const [version, group] of claimants) {
  if (group.length < 2) continue;
  failed = true;
  console.error(
    `::error::${boundWorkflowPath(group[0].module)}: ${group.length} migrations claim version ` +
      `${escapeWorkflowCommand(version)}: ${group.map(({ file }) => boundWorkflowPath(file)).join(', ')}`,
  );
  for (const { module } of group) collided.add(module);
}
for (const { module, count, errored } of scanned) {
  if (errored || collided.has(module)) continue;
  console.log(`${module}: ${count} migrations, all versions unique`);
}
process.exitCode = failed ? 1 : 0;
