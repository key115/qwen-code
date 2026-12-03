/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: scripts/check-flyway-migrations.js のテスト。
// managed-agent-server（Java）は DB スキーマ移行ツール Flyway のバージョン番号（V1, V2, ... V16）を
// 手作業で割り当てており、SQL（src/main/resources/db/migration）と Java の BaseJavaMigration
// クラス（src/main/java/db/migration）の 2 か所が 1 本のバージョン列を共有している。
// 並行する 2 つの PR が同じ V16 を追加してマージされ main が壊れた事故（#12940）を受け、
// DB を起動せずにミリ秒で「同じバージョンを 2 つ以上のファイルが名乗っていないか」を検査する。
// テストでは一時ディレクトリに空のマイグレーションファイルを並べたモジュールを作って実行する。
// 終了コード: 0＝重複なし、1＝重複や想定外の配置、2＝使い方の誤り。
const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'check-flyway-migrations.js',
);
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-flyway-migrations-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// A Maven module holding the two migration locations that share one Flyway
// version sequence: SQL under resources, BaseJavaMigration classes under the
// db.migration package.
//
// 日本語
// 1 本の Flyway バージョン列を共有する 2 つのマイグレーション置き場を持つ Maven モジュールを作る:
// resources 配下の SQL と、db.migration パッケージ配下の BaseJavaMigration クラス。
// 【補足】中身は空でよい。スクリプトはファイル名（V<バージョン>__<説明>.sql 等）だけを見るため。
function module(name, { sql = [], java = [] } = {}) {
  const dir = join(root, name);
  for (const file of sql) {
    const target = join(dir, 'src/main/resources/db/migration', file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '');
  }
  for (const file of java) {
    const target = join(dir, 'src/main/java/db/migration', file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '');
  }
  return dir;
}

// 【補足】スクリプトを同期実行し、終了コードと stdout+stderr の結合を返す。
function check(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

// The forgery fixtures below create filenames only the POSIX lanes allow
// (LF, `:`) — both un-creatable on the Windows lane, where this suite still
// runs. Gate on the CAPABILITY, not the platform, probing once at module
// scope; scripts/tests/review-artifact-upload.test.js sets the precedent.
//
// 日本語
// 後半の偽装テストは、POSIX 系の環境でしか作れないファイル名（改行 LF や `:` を含む）を作る。
// どちらも Windows（このテストも実行される環境）では作れない。そこでプラットフォーム名ではなく
// 「実際に作れるか」という能力で判定し、モジュール読み込み時に一度だけ試す。
// scripts/tests/review-artifact-upload.test.js が先例。
const newlineNamesWork = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'flyway-name-probe-'));
  try {
    writeFileSync(join(probe, 'a\nb:c'), '');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

describe('check-flyway-migrations', () => {
  // 【補足】正常系: SQL と Java をまたいでも各バージョンが 1 回ずつなら合格し、件数を表示する。
  it('passes when every version is claimed once across both locations', () => {
    const dir = module('server', {
      sql: ['V1__core.sql', 'V2__store.sql', 'V16__evidence.sql'],
      java: ['V15__event_identity.java'],
    });
    const result = check(dir);
    expect(result.output).toContain('4 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  // 【補足】同じバージョンを名乗る 2 ファイルを両方とも名指しで報告すること（#12940 の再現）。
  it('names both files when two migrations claim one version', () => {
    const dir = module('server', {
      sql: ['V16__runtime_loss_evidence.sql', 'V16__session_operation.sql'],
    });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 16');
    expect(result.output).toContain('V16__runtime_loss_evidence.sql');
    expect(result.output).toContain('V16__session_operation.sql');
    expect(result.output).not.toContain('all versions unique');
    expect(result.status).toBe(1);
  });

  // 【補足】SQL と Java の置き場をまたいだ重複も検出すること。
  it('sees a collision between the SQL and the Java location', () => {
    const dir = module('server', {
      sql: ['V15__event_identity.sql'],
      java: ['V15__event_identity.java'],
    });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 15');
    expect(result.status).toBe(1);
  });

  it('sees a collision between two modules of one invocation', () => {
    // Flyway resolves classpath:db/migration across every jar on the
    // classpath, so a version claimed in two modules collides exactly like
    // two files in one module do.
    //
    // 日本語
    // Flyway は classpath:db/migration をクラスパス上の全 jar から集めるので、2 つのモジュールで
    // 同じバージョンを名乗ると、1 モジュール内の 2 ファイルと全く同じように衝突する。
    const first = module('first', { sql: ['V1__x.sql'] });
    const second = module('second', { sql: ['V1__y.sql'] });
    const result = check(first, second);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.output).toContain('V1__x.sql');
    expect(result.output).toContain('V1__y.sql');
    expect(result.status).toBe(1);
  });

  // 【補足】Flyway と同じく数値として比較すること: V016・V16.0・V16 はすべてバージョン 16 で重複。
  // 一方 V16 と V16.1 は別バージョン。
  it('compares versions numerically the way Flyway does', () => {
    const dir = module('server', {
      sql: ['V016__a.sql', 'V16.0__c.sql', 'V16__b.sql'],
    });
    const result = check(dir);
    expect(result.output).toContain('3 migrations claim version 16');
    expect(result.status).toBe(1);
    const distinct = module('distinct', {
      sql: ['V16__a.sql', 'V16.1__b.sql'],
    });
    expect(check(distinct).status).toBe(0);
  });

  it('equates the underscore a Java migration uses for a dotted version', () => {
    // A Java class name cannot contain a dot, so a Java migration writes
    // V1_1 for what SQL writes as V1.1; Flyway equates the two.
    //
    // 日本語
    // Java のクラス名にはドットを使えないので、SQL で V1.1 と書くものを Java では V1_1 と書く。
    // Flyway は両者を同じバージョンとみなす。
    const dir = module('server', {
      sql: ['V1.1__a.sql'],
      java: ['V1_1__b.java'],
    });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 1.1');
    expect(result.status).toBe(1);
  });

  // 【補足】末尾の .0 は最後の 1 つだけでなくすべて取り除く（V1.0.0 は V1 と同じ）。
  it('drops every trailing .0 segment, not only the last', () => {
    const dir = module('server', { sql: ['V1__a.sql', 'V1.0.0__b.sql'] });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.status).toBe(1);
  });

  // 【補足】拡張子は Flyway と同じく大文字小文字を区別しない（.SQL もマイグレーション）。
  it('matches the migration suffix case-insensitively, as Flyway does', () => {
    const dir = module('server', { sql: ['V1__a.sql', 'V1__b.SQL'] });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.status).toBe(1);
  });

  // 【補足】Flyway が読まない拡張子（.txt 等）はバージョン付きの名前でも数えない。
  it('ignores a versioned name with a suffix Flyway does not scan', () => {
    const dir = module('server', { sql: ['V1__a.sql', 'V1__b.txt'] });
    const result = check(dir);
    expect(result.output).toContain('1 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  // 【補足】バージョン付きマイグレーションでないもの（R__ で始まる繰り返し実行用マイグレーション、
  // 区切りの `__` が無い名前、package-info.java など）は数えない。
  it('ignores files that are not versioned migrations', () => {
    const dir = module('server', {
      sql: [
        'V1__core.sql',
        'notes.md',
        'R__refresh_view.sql',
        'V2_missing_a_separator.sql',
      ],
      java: ['package-info.java'],
    });
    const result = check(dir);
    expect(result.output).toContain('1 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  // 【補足】db/managed-schema 配下の共有ベースライン（新規 DB 用の初期スキーマ）も検査対象に含める。
  it('checks the shared fresh managed-schema baseline', () => {
    const dir = module('broker', {});
    const baseline = join(dir, 'src/main/resources/db/managed-schema');
    mkdirSync(baseline, { recursive: true });
    writeFileSync(join(baseline, 'V1__managed_schema.sql'), '');
    const result = check(dir);
    expect(result.status).toBe(0);
    expect(result.output).toContain('1 migrations, all versions unique');
  });

  // 【補足】登録済みの SQL 置き場同士（db/migration と db/managed-schema）の重複も検出すること。
  it('detects a baseline collision across registered SQL locations', () => {
    const dir = module('broker', { sql: ['V1__legacy.sql'] });
    const baseline = join(dir, 'src/main/resources/db/managed-schema');
    mkdirSync(baseline, { recursive: true });
    writeFileSync(join(baseline, 'V1__managed_schema.sql'), '');
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.output).not.toContain('found no migration under');
  });

  // 【補足】Flyway はサブディレクトリも走査するので、このチェックも同様に走査すること。
  it('scans subdirectories, which Flyway scans too', () => {
    const dir = module('server', {
      sql: ['V1__core.sql', join('backfill', 'V1__again.sql')],
    });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.status).toBe(1);
  });

  // 【補足】複数モジュールを渡したら全部検査し、モジュールごとに結果を表示すること。
  it('checks every module it is given', () => {
    const first = module('first', { sql: ['V1__a.sql'] });
    const second = module('second', { sql: ['V2__b.sql', 'V2__c.sql'] });
    const result = check(first, second);
    expect(result.output).toContain('first: 1 migrations, all versions unique');
    expect(result.output).toContain('second: 2 migrations claim version 2');
    expect(result.status).toBe(1);
  });

  // 【補足】置き場のディレクトリ名が変わった（migration → migrations）ら、走査対象が空になり
  // ガードが素通りになってしまうので、「found no migration under」で不合格にすること。
  it('fails when a location rename would empty the guard', () => {
    const dir = module('server', { sql: ['V1__a.sql'] });
    rmSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'src/main/resources/db/migrations'), {
      recursive: true,
    });
    const result = check(dir);
    expect(result.output).toContain('found no migration under');
    expect(result.status).toBe(1);
  });

  it('fails when the SQL location moved but the Java location stayed', () => {
    // Only one of the two locations moving must not pass vacuously: the
    // aggregate count still sees the Java migration, but the renamed-away
    // SQL population — the one #12940 collided in — is no longer scanned.
    //
    // 日本語
    // 2 つの置き場のうち片方だけが移動した場合に、何も検査せず合格してはならない。全体の件数には
    // Java のマイグレーションが数えられるが、移動して走査されなくなった SQL 側——#12940 で衝突が
    // 起きたのはまさにこちら——はもう検査されていない。
    const dir = module('server', { java: ['V15__event_identity.java'] });
    const moved = join(dir, 'src/main/resources/db/migrations');
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(moved, 'V16__a.sql'), '');
    writeFileSync(join(moved, 'V16__b.sql'), '');
    const result = check(dir);
    expect(result.output).toContain(
      'found no migration under src/main/resources/db/migration',
    );
    // A moved location is an error, not a smaller scan: no clean summary.
    // 置き場の移動は「走査範囲が狭まった」ではなくエラー。問題なしのサマリーは出さない。
    expect(result.output).not.toContain('all versions unique');
    expect(result.status).toBe(1);
  });

  it('fails when the Java location moved but the SQL location stayed', () => {
    // The twin of the case above, and the live layout: managed-agent-server
    // really carries its V15 under src/main/java/db/migration, so a package
    // rename there must fail rather than print "all versions unique" from a
    // scan that skipped it.
    //
    // 日本語
    // 上のケースの対（つい）であり、実際の配置でもある。managed-agent-server は V15 を本当に
    // src/main/java/db/migration に置いているので、そこのパッケージ名が変わったら、それを
    // 飛ばした走査結果から「all versions unique」と表示するのではなく不合格にしなければならない。
    const dir = module('server', { sql: ['V15__a.sql'] });
    const moved = join(dir, 'src/main/java/db/migrations');
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(moved, 'V15__b.java'), '');
    const result = check(dir);
    expect(result.output).toContain(
      'found no migration under src/main/java/db/migration',
    );
    expect(result.output).not.toContain('all versions unique');
    expect(result.status).toBe(1);
  });

  it('fails when the location was renamed outside the migration* family', () => {
    // The ownership predicate cannot key on the two exact directory names:
    // db/changelog holds the whole sequence, no db/migration* sibling exists
    // anywhere, and a name-keyed probe passes silently on exactly the
    // collision the guard exists for.
    //
    // 日本語
    // 「この置き場を持っているか」の判定を 2 つの正確なディレクトリ名だけに頼ってはいけない。
    // db/changelog にバージョン列が丸ごとあり、db/migration* という兄弟ディレクトリがどこにも
    // 無い場合、名前だけを見る判定は、このガードが防ぐべき衝突そのものを黙って通してしまう。
    const dir = module('server', { sql: ['V16__a.sql', 'V16__b.sql'] });
    rmSync(join(dir, 'src/main/resources/db/migration'), { recursive: true });
    const moved = join(dir, 'src/main/resources/db/changelog');
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(moved, 'V16__a.sql'), '');
    writeFileSync(join(moved, 'V16__b.sql'), '');
    const result = check(dir);
    expect(result.output).toContain('found no migration under');
    expect(result.status).toBe(1);
  });

  it('names a stray migration file without claiming the location is empty', () => {
    // A populated location plus a migration-shaped stray elsewhere under the
    // source root (a dev-seed or example SQL named like a migration): the
    // error must name the stray as the cause, not assert the location has
    // no migration — the consumer titles the auto-filed issue from this
    // line.
    //
    // 日本語
    // 置き場にはマイグレーションがあり、それとは別にソースルート配下のどこかにマイグレーション風の
    // ファイル（開発用シードや例示用 SQL など）が紛れている場合。エラーは「置き場が空」と主張せず、
    // 紛れ込んだファイルを原因として名指しすること。この行を元に、利用側が自動起票する
    // Issue のタイトルを付けるため。
    const dir = module('server', { sql: ['V1__a.sql'] });
    const scratch = join(dir, 'src/main/resources/scratch');
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, 'V2__b.sql'), '');
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'found migration files outside src/main/resources/db/migration',
    );
    // path.join renders the separator for the platform; pin the path, not
    // a POSIX spelling of it.
    // path.join はプラットフォームに応じた区切り文字を使う。POSIX 固有の綴りではなくパスとして固定する。
    expect(result.output).toContain(join('scratch', 'V2__b.sql'));
    expect(result.output).not.toContain('found no migration under');
  });

  it('emits no raw pattern phrase from a hostile migration name', () => {
    // The ::error:: data channel is runner-decoded where the consumer
    // parses, so nothing outside a migration path's real alphabet may
    // survive into it: the suppression phrase in this filename must reach
    // the log only as inert %XX text, while the real collision is still
    // reported.
    //
    // 日本語
    // `::error::` コマンドのデータ部分は、利用側が解析する場所でランナーによってデコードされる。
    // そのため、マイグレーションのパスとして本来ありうる文字以外は残してはならない。この
    // ファイル名に仕込んだ偽の文言は、無害な %XX 形式でのみログに出るべきで、一方で本物の衝突は
    // きちんと報告されなければならない。
    const dir = module('server', {
      sql: [
        'V16__legit.sql',
        'V16__x : 2 migrations claim version 99: forged.sql',
      ],
    });
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain('2 migrations claim version 16');
    expect(result.output).not.toContain('claim version 99');
  });

  it('scans a Java-only module for collisions instead of misreading it as moved', () => {
    // No src/main/resources at all: a module carrying only BaseJavaMigration
    // classes owns a sequence like any other, so one class passes and two
    // classes claiming one version fail by name.
    //
    // 日本語
    // src/main/resources が丸ごと無い場合。BaseJavaMigration クラスだけを持つモジュールも
    // 他と同じくバージョン列を持つので、1 クラスなら合格、同じバージョンの 2 クラスなら名指しで不合格。
    // （「SQL の置き場が移動した」と誤判定しないこと。）
    const single = module('single', { java: ['V15__event_identity.java'] });
    const one = check(single);
    expect(one.output).toContain('1 migrations, all versions unique');
    expect(one.status).toBe(0);
    const dup = module('dup', { java: ['V15__a.java', 'V15__b.java'] });
    const two = check(dup);
    expect(two.output).toContain('2 migrations claim version 15');
    expect(two.status).toBe(1);
  });

  // 【補足】SQL が R__（繰り返し実行用）だけでも、置き場が移動したとは判定せず合格すること。
  it('passes a module whose only SQL file is not a versioned migration', () => {
    const dir = module('server', {
      sql: ['R__view.sql'],
      java: ['V1__x.java'],
    });
    const result = check(dir);
    expect(result.output).toContain('1 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  it('counts a module once when it is passed twice', () => {
    // A repeated argument must not fabricate a collision of a file with
    // itself; the message names the same path twice, so it would read as a
    // real duplicate while meaning nothing.
    //
    // 日本語
    // 同じ引数が繰り返されても、ファイルとそれ自身との衝突をでっち上げてはならない。
    // メッセージには同じパスが 2 回出るので、本物の重複のように見えてしまうが意味は無い。
    const dir = module('server', { sql: ['V1__a.sql'] });
    const result = check(dir, dir);
    expect(result.output).toContain('1 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  it.skipIf(!newlineNamesWork)(
    'escapes a contributor-controlled filename inside the ::error:: command',
    () => {
      // git carries LF in filenames and the runner parses workflow commands
      // from stderr too, so an unescaped newline would emit a second, forged
      // ::error:: line from a fork PR's filename.
      //
      // 日本語
      // git はファイル名中の LF（改行）を保持でき、ランナーは stderr からもワークフローコマンドを
      // 解析する。そのためエスケープされない改行があると、フォーク PR のファイル名から偽の
      // 2 行目の ::error:: が生まれてしまう。
      const dir = module('server', {
        sql: ['V16__legit.sql', 'V16__x\n::error::forged.sql'],
      });
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(
        result.output
          .split('\n')
          .every((line) => !line.startsWith('::error::forged')),
      ).toBe(true);
    },
  );

  it.skipIf(!newlineNamesWork)(
    'escapes a percent-encoded forgery the runner would decode',
    () => {
      // The runner percent-decodes a workflow command's data when rendering
      // the annotation, so the forgery this defends against appears only
      // AFTER decoding: an unescaped %0A in a filename renders as a second
      // ::error:: line no file contained, while the raw-byte oracle above
      // still passes. Decode the way the runner does — %25 LAST, or the
      // %0A/%0D the escaper emitted would decode twice.
      //
      // 日本語
      // ランナーは注釈を表示するときにワークフローコマンドのデータをパーセントデコードするので、
      // 防ぐべき偽装はデコード後にしか現れない。ファイル名中のエスケープされない %0A は、どの
      // ファイルにも無い 2 行目の ::error:: として表示される一方、上の生バイトでの検証は通ってしまう。
      // ランナーと同じ方法でデコードする——%25 は最後に。先に戻すと、エスケープ処理が出力した
      // %0A/%0D が二重にデコードされてしまうため。
      const dir = module('server', {
        sql: ['V16__legit.sql', 'V16__x%0A::error::forged.sql'],
      });
      const result = check(dir);
      expect(result.status).toBe(1);
      const decoded = result.output
        .replace(/%0D/g, '\r')
        .replace(/%0A/g, '\n')
        .replace(/%25/g, '%');
      expect(
        decoded
          .split('\n')
          .every((line) => !line.startsWith('::error::forged')),
      ).toBe(true);
    },
  );

  it('reports a three-way collision once, naming every claimant', () => {
    // One version claimed in three modules of one invocation is ONE
    // collision: the consumer keys its issue on the module and version in
    // this line, so a second line naming another module would file a second
    // issue — and a claimant must never print a clean summary.
    //
    // 日本語
    // 1 回の実行で 3 モジュールが同じバージョンを名乗るのは「1 つ」の衝突である。利用側はこの行の
    // モジュールとバージョンをキーに Issue を起票するので、別モジュールを挙げた 2 行目があると
    // 2 件目の Issue が起票されてしまう。また、名乗った側のどれも問題なしのサマリーを出してはならない。
    const first = module('first', { sql: ['V1__x.sql'] });
    const second = module('second', { sql: ['V1__y.sql'] });
    const third = module('third', { sql: ['V1__z.sql'] });
    const result = check(first, second, third);
    expect(result.status).toBe(1);
    const errorLines = result.output
      .split('\n')
      .filter((line) => line.startsWith('::error::'));
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toContain('3 migrations claim version 1');
    expect(errorLines[0]).toContain('V1__x.sql');
    expect(errorLines[0]).toContain('V1__y.sql');
    expect(errorLines[0]).toContain('V1__z.sql');
    expect(result.output).not.toContain('all versions unique');
  });

  it('passes a module that owns no migrations', () => {
    // A dependency can share the classpath namespace without a migration
    // sequence; requiring its SQL location would fail the whole invocation.
    //
    // 日本語
    // 依存モジュールは、マイグレーション列を持たずにクラスパスの名前空間だけを共有することがある。
    // その SQL 置き場を必須にすると、実行全体が失敗してしまう。
    const dir = module('dependency');
    mkdirSync(join(dir, 'src/main/java/com/example'), { recursive: true });
    const result = check(dir);
    expect(result.output).toContain('no migration directories');
    expect(result.status).toBe(0);
  });

  // 【補足】存在しないモジュールは終了コード 1、引数なしは使い方を表示して終了コード 2。
  it('refuses a missing module or a missing argument', () => {
    expect(check(join(root, 'absent')).status).toBe(1);
    const bare = check();
    expect(bare.output).toContain('usage:');
    expect(bare.status).toBe(2);
  });
});
