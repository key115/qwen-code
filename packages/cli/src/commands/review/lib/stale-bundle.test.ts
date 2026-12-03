/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lib/stale-bundle.ts の単体テスト。
// `qwen review` は dist/cli.js（esbuild のバンドル）から実行されるため、作業ツリーのソースを編集しても
// 再バンドルしなければ古い挙動のまま動く。stale-bundle.ts はレビュー関連ソースの SHA-256 ダイジェストを
// 求め、ビルド時に dist/ に記録したスタンプと比べて「バンドルが古い」ことを警告する。
// 呼び出し元: parse-args.ts（冒頭で詳細な警告）、drive.ts / ab-drive.ts（1 行の繰り返し通知）。
// ここでは 1) ダイジェストが内容・パスにだけ依存し時刻や列挙順に依存しないこと、2) 測定不能時に
// 誤って「古い」と言わないこと、3) 警告文言と同梱スキル SKILL.md の引用が一致すること、を検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
// One listed file can be made unreadable, and one listed directory
// unlistable, to reach the branches where the tree changes underneath the
// walk. Everything else passes through to the real fs.
// 探索中にツリーが変わる場合を検証するため、列挙済みの1ファイルの読み取りと、1ディレクトリの一覧取得を失敗させられるようにする。
// それ以外は実際の fs に委ねる。
// 【補足】vi.hoisted() は vi.mock() より前（モジュール読み込み時）に評価される値を作る。
// vi.mock のファクトリはファイル先頭へ巻き上げられるため、通常の const は参照できない。
// 各テストはこのオブジェクトのフィールドを書き換えて、障害の注入先を切り替える。
const unreadable = vi.hoisted(() => ({
  path: '',
  dir: '',
  dirCode: 'EACCES',
  reverse: false,
}));
// 【補足】node:fs を部分的にモックする。importOriginal() で本物を取得し、readFileSync / readdirSync /
// statSync だけを差し替える。ESM の名前付きインポートと default インポートの両方に効くよう、
// 戻り値の default にも同じ関数を入れている。
vi.mock('node:fs', async (importOriginal) => {
  const real = (await importOriginal()) as typeof import('node:fs');
  const fault = (code: string, what: string): never => {
    throw Object.assign(new Error(`${code}: ${what}`), { code });
  };
  const readFileSync = ((p: unknown, ...rest: unknown[]) => {
    if (unreadable.path && String(p) === unreadable.path) {
      fault('ENOENT', 'vanished mid-walk');
    }
    return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof real.readFileSync;
  const readdirSync = ((p: unknown, ...rest: unknown[]) => {
    if (unreadable.dir && String(p) === unreadable.dir) {
      fault(unreadable.dirCode, 'cannot list directory');
    }
    const entries = (real.readdirSync as (...a: unknown[]) => unknown)(
      p,
      ...rest,
    );
    // Enumeration order is a property of the filesystem; reversing it on
    // request lets a case pin the digest's independence from it.
    // 列挙順はファイルシステムに依存する。
    // 必要なときに逆順にし、順序がダイジェストに影響しないことを確かめる。
    return unreadable.reverse && Array.isArray(entries)
      ? [...entries].reverse()
      : entries;
  }) as typeof real.readdirSync;
  const statSync = ((p: unknown, ...rest: unknown[]) => {
    // A directory that vanished mid-walk fails the stat too; an unreadable
    // one still stats, which is exactly the difference the walk rules on.
    // 探索中に消えたディレクトリは stat も失敗する。
    // 読めないだけなら stat は成功する。
    // この違いを使って判定する。
    if (
      unreadable.dir &&
      unreadable.dirCode === 'ENOENT' &&
      String(p) === unreadable.dir
    ) {
      fault('ENOENT', 'vanished mid-walk');
    }
    return (real.statSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof real.statSync;
  return {
    ...real,
    readFileSync,
    readdirSync,
    statSync,
    default: { ...real, readFileSync, readdirSync, statSync },
  };
});

import {
  bundleStaleness,
  bundleStalenessNotices,
  DIGEST_FILE,
  reviewSourceRoots,
  reviewSourcesDigest,
  staleBundleWarning,
  type ReviewSourceRoot,
} from './stale-bundle.js';

// The build stamps this digest from `scripts/copy_bundle_assets.js`, which
// cannot import this module — it runs before the package is built. The two
// implementations are held equal by `scripts/tests/review-source-digest.test.ts`,
// which is the side of the boundary allowed to reach across it.
// ビルドは scripts/copy_bundle_assets.js でダイジェストを記録する。
// パッケージのビルド前に動くため、このモジュールはインポートできない。
// 両方を参照できる scripts/tests/review-source-digest.test.ts で2つの実装の一致を検証する。

// 【補足】ルートの種類を作るヘルパー。'code' は .ts 等のソース拡張子だけ、'skill' は Markdown だけを対象にする。
const code = (path: string): ReviewSourceRoot => ({ path, kind: 'code' });
const skill = (path: string): ReviewSourceRoot => ({ path, kind: 'skill' });

// 【補足】reviewSourcesDigest(repoRoot, roots): ルート群の下の対象ファイルを相対パス順に並べ、
// パスと内容をまとめてハッシュする。1 つでも読めなければ undefined（測定不能）を返す。
describe('reviewSourcesDigest', () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stale-bundle-'));
    dir = join(root, 'src');
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // 【補足】基本ケース: ソースの内容が変わればダイジェストも変わる。
  it('changes when a source changes', () => {
    writeFileSync(join(dir, 'drive.ts'), 'before');
    const before = reviewSourcesDigest(root, [code(dir)]);
    writeFileSync(join(dir, 'drive.ts'), 'after');
    expect(reviewSourcesDigest(root, [code(dir)])).not.toBe(before);
  });

  it('does not change when only timestamps do', () => {
    // The whole reason this is a digest. `git checkout` re-stamps every file
    // that differs between two commits, so returning to the branch a bundle
    // was built from makes its sources look newer while being byte-for-byte
    // what was built — a timestamp check calls that stale and is wrong.
    // ダイジェストを使う理由。
    // git checkout はコミット間で違うファイルの更新時刻を書き換えるので、ビルド元のブランチに戻った場合、ソースが同じバイト列でも新しく見える。
    // 時刻による判定は正しいバンドルを古いと誤認する。
    const file = join(dir, 'drive.ts');
    writeFileSync(file, 'same');
    const before = reviewSourcesDigest(root, [code(dir)]);
    const later = new Date(Date.now() + 86_400_000);
    utimesSync(file, later, later);
    expect(reviewSourcesDigest(root, [code(dir)])).toBe(before);
  });

  // 【補足】ファイルの追加で値が変わり、削除すると元の値に戻る（状態だけに依存し履歴に依存しない）。
  it('changes when a source is added, and comes back when it is removed', () => {
    writeFileSync(join(dir, 'a.ts'), 'x');
    const one = reviewSourcesDigest(root, [code(dir)]);
    writeFileSync(join(dir, 'b.ts'), 'y');
    expect(reviewSourcesDigest(root, [code(dir)])).not.toBe(one);
    rmSync(join(dir, 'b.ts'));
    expect(reviewSourcesDigest(root, [code(dir)])).toBe(one);
  });

  it('folds the path, so moving a file changes the digest', () => {
    // The same bytes under a different name is a different source: a command
    // that moved is a command that no longer registers where it did.
    // 同じバイト列でも名前が違えば別のソース。
    // コマンドの移動により従来の場所で登録されなくなる。
    writeFileSync(join(dir, 'a.ts'), 'x');
    const before = reviewSourcesDigest(root, [code(dir)]);
    rmSync(join(dir, 'a.ts'));
    writeFileSync(join(dir, 'b.ts'), 'x');
    expect(reviewSourcesDigest(root, [code(dir)])).not.toBe(before);
  });

  it('is independent of where the checkout sits', () => {
    // Relative to `repoRoot` with separators normalised, so a bundle built in
    // CI and a tree cloned elsewhere agree.
    // repoRoot からの相対パスを使い、区切り文字を統一して、CI で作ったバンドルと別の場所にクローンしたツリーの結果を一致させる。
    writeFileSync(join(dir, 'a.ts'), 'x');
    const here = reviewSourcesDigest(root, [code(dir)]);

    const other = mkdtempSync(join(tmpdir(), 'stale-bundle-elsewhere-'));
    const otherDir = join(other, 'src');
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, 'a.ts'), 'x');
    expect(reviewSourcesDigest(other, [code(otherDir)])).toBe(here);
    rmSync(other, { recursive: true, force: true });
  });

  // 【補足】ルート直下だけでなく、サブディレクトリを再帰的に探索していること。
  it('finds a source nested below the root', () => {
    writeFileSync(join(dir, 'a.ts'), 'x');
    const flat = reviewSourcesDigest(root, [code(dir)]);
    const deep = join(dir, 'lib', 'nested');
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'ledger.ts'), 'y');
    expect(reviewSourcesDigest(root, [code(dir)])).not.toBe(flat);
  });

  it('accepts a single file as a root, not only a directory', () => {
    // `review.ts` registers every subcommand and lives beside the directory,
    // not in it — a new command or a changed dispatch is a change there and
    // nowhere else.
    // すべてのサブコマンドを登録する review.ts はディレクトリの内部でなく隣にある。
    // コマンドの追加や振り分けの変更がここだけに現れることがある。
    const lone = join(root, 'review.ts');
    writeFileSync(lone, 'registers');
    const before = reviewSourcesDigest(root, [code(lone)]);
    expect(before).toBeDefined();
    writeFileSync(lone, 'registers one more');
    expect(reviewSourcesDigest(root, [code(lone)])).not.toBe(before);
  });

  it('does not depend on the order the roots are passed in', () => {
    // A caller hands over roots in whatever order it lists them; the fold
    // must not care. Two single-file roots in opposite order still exercise
    // `files.sort()` — dropping the sort reddens this — but a mutant that
    // sorts the roots as well survives it, which the enumeration case below
    // pins on top.
    // 呼び出し元が渡すルートの列挙順は集計に影響させない。
    // 2つの単一ファイルを逆順にしても files.sort() を検証できるが、ファイルの代わりにルートの方を並べ替える変更は通ってしまうので、下でディレクトリの列挙順も検証する。
    const a = join(dir, 'a.ts');
    const b = join(dir, 'b.ts');
    writeFileSync(a, 'x');
    writeFileSync(b, 'y');
    expect(reviewSourcesDigest(root, [code(a), code(b)])).toBe(
      reviewSourcesDigest(root, [code(b), code(a)]),
    );
  });

  it('does not depend on the order a directory lists its files in', () => {
    // `readdir` order is a property of the filesystem, so without the sort a
    // bundle built in CI and a tree cloned locally hash the same source
    // differently — and the check calls a correct bundle stale. The roots
    // case above cannot see a mutant that drops `files.sort()` and sorts the
    // roots too, so the mock enumerates this multi-file directory backwards
    // and the digest must not move.
    // readdir の順序はファイルシステム次第。
    // 整列しないと同じソースでも CI とローカルで異なるハッシュになり、正しいバンドルを古いと判断する。
    // 上のルートのテストだけではファイルの代わりにルートを並べ替える変更を検出できないので、複数ファイルのディレクトリを逆順に列挙して値の不変を確かめる。
    writeFileSync(join(dir, 'a.ts'), 'x');
    writeFileSync(join(dir, 'b.ts'), 'y');
    const forward = reviewSourcesDigest(root, [code(dir)]);
    unreadable.reverse = true;
    try {
      expect(reviewSourcesDigest(root, [code(dir)])).toBe(forward);
    } finally {
      unreadable.reverse = false;
    }
  });

  it('ignores test files, which the bundle never contains', () => {
    // esbuild follows imports from the CLI entry and no test is reachable that
    // way, so an edit to one cannot change a byte of the bundle. Folding them
    // in would warn about a build that is exactly correct.
    // esbuild が CLI のエントリーポイントから import をたどってもテストには到達しない。
    // テストの編集でバンドルの1バイトも変わらないので、それをハッシュに含めると正しいビルドに警告してしまう。
    writeFileSync(join(dir, 'drive.ts'), 'x');
    const before = reviewSourcesDigest(root, [code(dir)]);
    writeFileSync(join(dir, 'drive.test.ts'), 'a test');
    expect(reviewSourcesDigest(root, [code(dir)])).toBe(before);
    writeFileSync(join(dir, 'drive.spec.tsx'), 'another');
    expect(reviewSourcesDigest(root, [code(dir)])).toBe(before);
  });

  it('ignores a fixtures directory, which the bundle never contains', () => {
    // Measured: none of the four files under `review/__fixtures__` appears in
    // `dist`. A fixture is loaded by a test at runtime, from no import the
    // bundler follows.
    // review/__fixtures__ 下の4ファイルがいずれも dist に入らないことを実測した。
    // フィクスチャはテストが実行時に読み込み、バンドラーがたどる import から到達しない。
    writeFileSync(join(dir, 'drive.ts'), 'x');
    const before = reviewSourcesDigest(root, [code(dir)]);
    const fixtures = join(dir, '__fixtures__');
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(join(fixtures, 'responder.mjs'), 'export const a = 1;');
    writeFileSync(join(fixtures, 'comment.md'), '# a comment');
    expect(reviewSourcesDigest(root, [code(dir)])).toBe(before);
  });

  // 【補足】テストファイル自体をルートに指定しても除外され、対象なし（undefined）になること。
  it('ignores a test file passed as a root in its own right', () => {
    const lone = join(root, 'review.test.ts');
    writeFileSync(lone, 'x');
    expect(reviewSourcesDigest(root, [code(lone)])).toBeUndefined();
  });

  it('ignores symlinks, and terminates on a directory cycle', () => {
    // The walk documents this and nothing pinned it: a mutant that follows
    // links survived the whole suite. A cycle would send the first command of
    // every review into unbounded recursion; a file link would fold foreign
    // content into the digest and accuse a correct bundle.
    // 探索処理には記載があるが検証がなく、リンクをたどるように変えても全テストが通っていた。
    // 循環すれば各レビューの最初のコマンドで再帰が止まらず、ファイルへのリンクなら外部の内容を取り込んで正しいバンドルを古いと判定してしまう。
    writeFileSync(join(dir, 'drive.ts'), 'x');
    const before = reviewSourcesDigest(root, [code(dir)]);

    const outside = join(root, 'outside.ts');
    writeFileSync(outside, 'not this tree');
    symlinkSync(outside, join(dir, 'linked.ts'));
    symlinkSync(dir, join(dir, 'cycle'));

    expect(reviewSourcesDigest(root, [code(dir)])).toBe(before);
  });

  it('measures nothing when a listed file cannot be read', () => {
    // A concurrent checkout deleting a source mid-walk. Hashing the survivors
    // would differ from the stamp and accuse a tree that is merely mid-change;
    // the honest answer is that nothing was measured.
    // 同時に行われたチェックアウトで探索中のソースが消える場合。
    // 残ったファイルだけをハッシュするとスタンプと異なり、変更途中のツリーを古いと判断する。
    // ここでは測定できなかったと返す。
    writeFileSync(join(dir, 'a.ts'), 'x');
    writeFileSync(join(dir, 'b.ts'), 'y');
    // 【補足】モックに b.ts の読み取り失敗（ENOENT）を注入する。finally で必ず元に戻し、他テストへ漏らさない。
    unreadable.path = join(dir, 'b.ts');
    try {
      expect(reviewSourcesDigest(root, [code(dir)])).toBeUndefined();
    } finally {
      unreadable.path = '';
    }
  });

  it('measures nothing when a subdirectory cannot be listed', () => {
    // EACCES one level down: hashing the survivors would differ from the
    // stamp and accuse a bundle that is byte-for-byte correct, the exact
    // false positive the file-level read avoids. The honest answer is that
    // nothing was measured. The fixture is deliberately the SAME shape as
    // the unreadable-file case above — a two-file tree whose survivor is a
    // byte-identical `a.ts`, so a survivors-only walk would hash the same
    // digest in both. What differs is where the walk fails (reading a
    // listed file vs listing a directory that is still there), and each
    // must answer `undefined` instead of that digest.
    // 一段下のディレクトリで EACCES が発生する場合。
    // 読めた分だけをハッシュすれば、ファイル読取失敗時と同様、同一内容のバンドルを古いと誤認する。
    // 上と同じ2ファイル構成にし、残る a.ts もバイト単位で同じにする。
    // 失敗箇所は列挙済みファイルの読取か、存在するディレクトリの列挙かで異なるが、どちらも残存ファイルのハッシュではなく undefined を返す。
    writeFileSync(join(dir, 'a.ts'), 'x');
    const sub = join(dir, 'lib');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'b.ts'), 'y');
    unreadable.dir = sub;
    try {
      expect(reviewSourcesDigest(root, [code(dir)])).toBeUndefined();
    } finally {
      unreadable.dir = '';
    }
  });

  it('measures nothing when a listed subdirectory vanishes mid-walk', () => {
    // The same race the file-level catch was written for, one level up: the
    // parent listed this as a directory a moment ago, and now both the
    // listing and the stat fail.
    // ファイル読取時に扱った競合が、一段上で起きる場合。
    // 親が先ほどディレクトリとして列挙したのに、現在は一覧取得も stat も失敗する。
    writeFileSync(join(dir, 'a.ts'), 'x');
    const sub = join(dir, 'lib');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'b.ts'), 'y');
    unreadable.dir = sub;
    unreadable.dirCode = 'ENOENT';
    try {
      expect(reviewSourcesDigest(root, [code(dir)])).toBeUndefined();
    } finally {
      unreadable.dir = '';
      unreadable.dirCode = 'EACCES';
    }
  });

  // 【補足】存在しないルートだけなら、ハッシュ対象がなく undefined を返す。
  it('yields nothing when there are no sources to hash', () => {
    expect(
      reviewSourcesDigest(root, [code(join(root, 'nope'))]),
    ).toBeUndefined();
  });

  it('ignores stray files no build can fold into the bundle', () => {
    // A conflicted rebase leaves `drive.ts.orig` and `drive.ts.rej`, an editor
    // leaves a swapfile, a reader leaves a note — none of them can reach
    // `cli.js`, so none of them may move the digest. The blocklist this check
    // once used had been patched four times for this class; the allowlist
    // ends the class instead of extending it.
    // 競合したリベースの .orig と .rej、エディターのスワップファイル、メモは cli.js に入らないのでダイジェストにも影響させない。
    // この種類を拒否リストに足す修正を4回繰り返したため、含める拡張子を列挙して一括で解決する。
    writeFileSync(join(dir, 'drive.ts'), 'x');
    const before = reviewSourcesDigest(root, [code(dir)]);
    writeFileSync(join(dir, 'drive.ts.orig'), 'rebase droppings');
    writeFileSync(join(dir, 'drive.ts.rej'), 'a rejected hunk');
    writeFileSync(join(dir, 'notes.md'), 'scratch');
    writeFileSync(join(dir, 'drive.ts.swp'), 'an editor swapfile');
    writeFileSync(join(dir, '.DS_Store'), 'finder droppings');
    expect(reviewSourcesDigest(root, [code(dir)])).toBe(before);
  });

  it('digests a skill root by the documents the copier ships', () => {
    // The skill root is copied whole, not imported: its allowlist is the
    // markdown the copier ships. Stray files are the same class the code
    // roots' allowlist ends — a `SKILL.md.orig` from a rebase must not accuse
    // a correct bundle. DESIGN.md is the copier's deliberate skip, so it
    // stays out of the digest for the same reason a test file does.
    // スキルのルートはインポートでたどらずコピーされるため、対象はコピー処理が出荷する Markdown。
    // リベースで残った SKILL.md.orig は除き、正しいバンドルを古いとしない。
    // DESIGN.md もコピー処理が意図的に除外するので、テストファイルと同じ理由でダイジェストに含めない。
    const skillDir = join(root, 'skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# skill');
    const before = reviewSourcesDigest(root, [skill(skillDir)]);
    expect(before).toBeDefined();
    writeFileSync(join(skillDir, 'SKILL.md.orig'), 'droppings');
    writeFileSync(join(skillDir, 'scratch.txt'), 'x');
    expect(reviewSourcesDigest(root, [skill(skillDir)])).toBe(before);
    writeFileSync(join(skillDir, 'DESIGN.md'), '# design');
    expect(reviewSourcesDigest(root, [skill(skillDir)])).toBe(before);
    // Membership says WHICH files count; the hash must also move when their
    // CONTENT does — a mutant hashing an empty buffer for `.md` files
    // survived this whole suite and was caught only by the scripts parity
    // suite.
    // 対象ファイルの選択だけでなく、その内容を変えたらハッシュも変わる必要がある。
    // Markdown の内容を空バッファとしてハッシュする変更はこのスイートをすべて通り、スクリプト側との一致確認で初めて検出された。
    writeFileSync(join(skillDir, 'SKILL.md'), '# skill v2');
    expect(reviewSourcesDigest(root, [skill(skillDir)])).not.toBe(before);
  });
});

// 【補足】bundleStaleness(stamped, current): スタンプ（ビルド時の値）と現在の値を比べ、
// { stale, unmeasured? } を返す。どちらかが不明なら stale=false で unmeasured に理由を入れる。
describe('bundleStaleness', () => {
  // 【補足】両方が分かっていて異なる場合だけ stale=true。一致なら unmeasured も付かない。
  it('is stale only when both digests are known and differ', () => {
    expect(bundleStaleness('aaa', 'bbb').stale).toBe(true);
    expect(bundleStaleness('aaa', 'aaa').stale).toBe(false);
    expect(bundleStaleness('aaa', 'aaa').unmeasured).toBeUndefined();
  });

  it.each([
    [
      'no stamp beside the bundle',
      undefined,
      'aaa',
      'the bundle carries no source digest',
    ],
    [
      'no sources to compare',
      'aaa',
      undefined,
      'no review sources were found to compare',
    ],
    ['neither', undefined, undefined, 'the bundle carries no source digest'],
  ])(
    'says it could not measure with %s, and does not accuse the build',
    (_n, stamped, current, reason) => {
      // An installed package has neither half. A check that cannot see both
      // must not report the build as stale, and must say why rather than pass
      // silently.
      // インストール済みパッケージには比較対象の両方がない。
      // バンドルを古いとせず、黙って済ませずに比較不能の理由を示す。
      const s = bundleStaleness(stamped, current);
      expect(s.stale).toBe(false);
      // The reason itself, not just that there is one: swapping the two
      // arguments at the call site keeps every stale/fresh assertion green
      // while telling a pre-stamp checkout its sources are missing.
      // 理由の有無だけでなく内容も検証する。
      // 呼び出し側で2つの引数を入れ替えると、古いかどうかの判定はすべて通っても、スタンプ導入前のチェックアウトに「ソースがない」と誤って伝わる。
      expect(s.unmeasured).toBe(reason);
      expect(staleBundleWarning(s)).toBeUndefined();
    },
  );
});

// 【補足】staleBundleWarning(staleness, repeat?): 古い場合の警告文を作る。第 2 引数 true で 1 行の短縮版。
describe('staleBundleWarning', () => {
  it('says what runs from the bundle, not just that it is old', () => {
    // "Rebuild" alone leaves a reader to guess what is at risk; the whole
    // point is that the results they are about to trust may be the old
    // build's.
    // 再ビルドするようにだけ伝えても、何が問題なのか読者に分からない。
    // 信頼しようとしている結果が古いビルドによる可能性を示す。
    // 【補足】末尾の `!` は非 null アサーション（non-null assertion）。戻り値の型が string | undefined なので、
    // 「ここでは必ず値がある」とコンパイラーに伝えている（実行時の検査はない）。
    const w = staleBundleWarning({ stale: true })!;
    expect(w).toContain('NOT built from the review sources in this tree');
    expect(w).toContain('runs the BUILT bundle, not the working tree');
    expect(w).toContain('npm run bundle');
    // esbuild's entry is `packages/cli/src/cli.ts`, so the bundle step alone
    // picks a review source change up — the shortest correct command is the
    // one a reader will actually run.
    // esbuild のエントリーポイントは packages/cli/src/cli.ts なので、レビュー用ソースの変更はバンドルのステップだけで取り込める。
    // 必要を満たす最短のコマンドなら読者が実行しやすい。
    expect(w).not.toContain('build:packages');
  });

  it('has a one-line form for the repeated notice', () => {
    // `drive` repeats the check `parse-args` printed in full at the start of
    // the review; the repeat keeps the trigger and the remedy and drops the
    // explanation, so the signal does not become wallpaper.
    // drive は parse-args が冒頭で詳しく出した確認を繰り返す。
    // 毎回同じ長文で読み飛ばされないよう、繰り返しでは条件と対処だけを伝える。
    const w = staleBundleWarning({ stale: true }, true)!;
    expect(w).toContain('NOT built from the review sources in this tree');
    expect(w).toContain('npm run bundle');
    expect(w).not.toContain('runs the BUILT bundle, not the working tree');
    // One line is the property: with an embedded newline the repeat is the
    // paragraph again, and a repeated paragraph becomes wallpaper.
    // 繰り返しが1行であることを検証する。
    // 改行で再び段落になると、毎回同じ説明として読み飛ばされる。
    expect(w).not.toContain('\n');
  });

  // 【補足】古くなければ警告文は undefined（何も表示しない）。
  it('says nothing when nothing is wrong', () => {
    expect(staleBundleWarning({ stale: false })).toBeUndefined();
  });
});

// The bundled skill conditions its stop-and-relay on the literal lines this
// module prints; nothing else pins those quotes to the emitters. The
// staleness check cannot catch the drift by construction — a rebuilt bundle
// is current, so its re-stamp keeps the check quiet while the agent matches
// nothing and never stops.
// 同梱スキルはこのモジュールが出す特定の文に一致したときに停止して利用者に伝える。
// 引用と実際の出力の対応を検証するのはここだけ。
// 同時にビルドし直すとスタンプも更新され、文言がずれてエージェントが止まらなくなっても古さの検査自体は検出できない。
// 【補足】import.meta.dirname は ESM で現在ファイルのディレクトリを得る方法（CommonJS の __dirname 相当）。
// lib/ から 6 階層上がってリポジトリのルートに到達する。
const repoRoot = resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  '..',
);

describe('the bundled skill stops on what this module prints', () => {
  // 【補足】SKILL.md 内のバッククォートで囲まれた `review: ...` の引用をすべて抜き出し、
  // このモジュールが実際に出力する 6 種類の文言と、双方向に「接頭辞として一致する」ことを検証する。
  it('the SKILL.md quotes and the live notices are prefixes of each other', () => {
    const skillPath = join(
      repoRoot,
      'packages',
      'core',
      'src',
      'skills',
      'bundled',
      'review',
      'SKILL.md',
    );
    const quotes = [
      ...readFileSync(skillPath, 'utf8').matchAll(/`(review: [^`]*)`/g),
    ].map((m) => m[1]);
    expect(quotes.length).toBeGreaterThan(0);

    // realpath the fixture root: `bundleStalenessNotices` resolves the entry
    // with `realpathSync` before deriving the tree, and the mock's fault
    // injection matches by exact path. On a platform where `tmpdir()` is a
    // symlink (macOS: /var -> /private/var) an unresolved fixture sits in a
    // different namespace from every path the walk produces, the read-fault
    // stage never fires, and its notice silently drops out of the pin.
    // フィクスチャのルートを realpath で解決する。
    // bundleStalenessNotices はエントリーポイントを realpathSync で解決してからツリーを求め、モックの読取失敗は完全一致パスにだけ発生する。
    // macOS の /var など一時ディレクトリがシンボリックリンクの環境では、未解決のパスのままだと一致せず、読取失敗の通知を検証し損ねる。
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'skill-parity-')));
    try {
      const distDir = join(root, 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(join(distDir, 'cli.js'), 'bundle');
      const commands = join(root, 'packages', 'cli', 'src', 'commands');
      mkdirSync(join(commands, 'review'), { recursive: true });
      writeFileSync(join(commands, 'review', 'drive.ts'), 'x');
      writeFileSync(join(commands, 'review.ts'), 'registers');
      const services = join(root, 'packages', 'cli', 'src', 'services');
      mkdirSync(services, { recursive: true });
      writeFileSync(join(services, 'review-worktree-lease.ts'), 'leases');
      // No `findings.ts` under `utils/`: it moved back under
      // `commands/review/` (#9146), which the directory root already covers
      // via `drive.ts`. No root digests `utils/` wholesale, so the materialized
      // tree mirrors `reviewSourceRoots` exactly.
      // findings.ts は #9146 で commands/review/ に戻り、drive.ts と同じディレクトリルートでカバーされる。
      // utils/ 全体をハッシュするルートはないので、テストのツリーも reviewSourceRoots に正確に合わせる。
      const utils = join(root, 'packages', 'cli', 'src', 'utils');
      mkdirSync(utils, { recursive: true });
      writeFileSync(join(utils, 'shell-args.ts'), 'tokenizes');
      writeFileSync(join(utils, 'paths.ts'), 'flattens');
      const skillDir = join(
        root,
        'packages',
        'core',
        'src',
        'skills',
        'bundled',
        'review',
      );
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '# skill');
      const entry = join(distDir, 'cli.js');
      // Every form this module can print, one fixture state apiece. The two
      // warnings come straight from `staleBundleWarning`; the notices are the
      // no-stamp, partial-checkout, unreadable-source, and nothing-to-compare
      // branches of `bundleStalenessNotices`, each reached by moving the tree.
      // このモジュールが出せる各形式に1つずつフィクスチャの状態を用意する。
      // 警告2種類は staleBundleWarning、通知は実際にツリーを変えて bundleStalenessNotices のスタンプなし・部分チェックアウト・ソース読取失敗・比較対象なしの各分岐から得る。
      const lines = [
        staleBundleWarning({ stale: true })!,
        staleBundleWarning({ stale: true }, true)!,
      ];
      const emit = (): void => {
        const line = bundleStalenessNotices(entry);
        if (line) lines.push(line);
      };
      emit();
      // Stamp over the full tree, then drop one root: the partial checkout.
      // 全ツリーでスタンプを記録してからルートを1つ除き、部分チェックアウトにする。
      writeFileSync(
        join(distDir, DIGEST_FILE),
        reviewSourcesDigest(root, reviewSourceRoots(root))!,
      );
      rmSync(skillDir, { recursive: true, force: true });
      emit();
      // Full tree again, but a source read faults: the unreadable tree.
      // 再び全ルートを用意し、ソースの読取失敗で読めないツリーを再現する。
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '# skill');
      unreadable.path = join(commands, 'review', 'drive.ts');
      try {
        emit();
      } finally {
        unreadable.path = '';
      }
      // Roots present but holding nothing the digest admits: nothing to
      // compare.
      // ルートはあるがダイジェスト対象のファイルがなく、比較できない。
      rmSync(join(commands, 'review.ts'));
      rmSync(join(commands, 'review', 'drive.ts'));
      rmSync(join(services, 'review-worktree-lease.ts'));
      rmSync(utils, { recursive: true, force: true });
      writeFileSync(join(commands, 'review', 'keep.test.ts'), 'a test');
      rmSync(skillDir, { recursive: true, force: true });
      emit();

      // An exact count, so a fixture stage that silently printed nothing
      // reddens instead of shrinking the pin.
      // 正確な件数を確かめ、通知を出さなかったフィクスチャの分だけ検証対象が減っても成功しないようにする。
      expect(lines).toHaveLength(6);
      for (const quote of quotes) {
        expect(
          lines.some((line) => line.startsWith(quote)),
          `SKILL.md quotes \`${quote}\`, but no notice this module prints begins with it`,
        ).toBe(true);
      }
      // And the converse: a notice reworded under a prefix SKILL.md never
      // quotes leaves the skill matching nothing on that line, so every form
      // this module prints must begin with a quoted prefix.
      // 逆方向も検証する。
      // 通知の書き出しが SKILL.md の引用とずれるとスキルがその行に一致しなくなるため、全出力形式が引用された接頭辞で始まる必要がある。
      for (const line of lines) {
        expect(
          quotes.some((quote) => line.startsWith(quote)),
          `this module prints \`${line}\`, but SKILL.md quotes no prefix of it`,
        ).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// 【補足】reviewSourceRoots(repoRoot): ダイジェスト対象のルート一覧（順序・種類を含む）を固定する。
// scripts/copy_bundle_assets.js 側の一覧と一致している必要がある。
describe('reviewSourceRoots', () => {
  it('covers the directory, the registration file beside it, the lease and lifted helpers outside it, and the skill', () => {
    // Built with the platform's `join`, so the expectation is too — a literal
    // with forward slashes passes on Linux and fails every element on the
    // Windows leg of the merge queue, which the PR event never runs.
    // パスは実行環境の join で作るので期待値も同じ方法で作る。
    // スラッシュ固定では Linux だけ通り、PR イベントで実行されないマージキューの Windows ジョブで全要素が失敗する。
    expect(reviewSourceRoots('/w')).toEqual([
      {
        path: join('/w', 'packages', 'cli', 'src', 'commands', 'review'),
        kind: 'code',
      },
      // A subcommand added without a rebuild is a change here and nowhere
      // under `review/`.
      // 再ビルドせずに追加したサブコマンドの変更はここだけにあり、review/ 配下には現れない。
      {
        path: join('/w', 'packages', 'cli', 'src', 'commands', 'review.ts'),
        kind: 'code',
      },
      // Review-only code under `services/`, which the `review/` root cannot
      // see.
      // services/ にあるレビュー専用コードは review/ をルートにした探索から見えない。
      {
        path: join(
          '/w',
          'packages',
          'cli',
          'src',
          'services',
          'review-worktree-lease.ts',
        ),
        kind: 'code',
      },
      // The helpers of the findings validator live in `utils/`, outside the
      // `review/` directory root; the validator itself lives back under
      // `commands/review/` (#9146), which the directory root covers.
      // 指摘のバリデーターのヘルパーはルートから外れた utils/ にある。
      // バリデーター自体は #9146 で commands/review/ に戻り、ディレクトリルートでカバーされる。
      {
        path: join('/w', 'packages', 'cli', 'src', 'utils', 'shell-args.ts'),
        kind: 'code',
      },
      {
        path: join('/w', 'packages', 'cli', 'src', 'utils', 'paths.ts'),
        kind: 'code',
      },
      {
        path: join(
          '/w',
          'packages',
          'core',
          'src',
          'skills',
          'bundled',
          'review',
        ),
        kind: 'skill',
      },
    ]);
  });
});
