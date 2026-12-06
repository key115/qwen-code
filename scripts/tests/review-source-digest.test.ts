/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The review source digest is computed twice: once by the build, which stamps
// it beside the bundle, and once by the review commands (`parse-args`, and
// `drive`, which agents can reach directly without `parse-args` ever running
// first), which re-derive it from the tree and compare.
// A rule stated twice is a rule that will be true in one
// place, and the two cannot share code — the build script runs before the
// package it would import has been built. So this is the test that keeps them
// equal, and it lives here because a package test is not allowed to reach into
// `scripts/`. It runs under `npm run test:scripts` (part of `npm run
// test:ci`), not `npm test` — a digest change verified only against the
// package suite never reaches it.
//
// 日本語
// review 用ソースのダイジェスト（digest、ハッシュ値）は 2 か所で計算される。1 つはビルド時で、
// 結果をバンドルの隣にスタンプ（記録）する。もう 1 つは review コマンド（`parse-args` と、
// `parse-args` を経由せずエージェントが直接呼べる `drive`）で、ソースツリーから再計算して比較する。
// 同じ規則を 2 か所に書くと、いずれ片方だけが正しい状態になりがちだが、両者はコードを共有できない
// （ビルドスクリプトは、import したいパッケージがまだビルドされていない段階で動くため）。
// そこでこのテストが両者の一致を保証する。パッケージのテストは `scripts/` を参照できないので、
// ここに置いている。実行は `npm run test:scripts`（`npm run test:ci` の一部）で、`npm test` では
// 走らない。ダイジェストの変更をパッケージ側のテストだけで確認しても、このテストには届かない。
//
// 【補足】このファイルの役割:
// - ビルド側 `scripts/copy_bundle_assets.js` の reviewSourceDigestForBuild() と、実行時側
//   `packages/cli/src/commands/review/lib/stale-bundle.ts` の reviewSourcesDigest() /
//   reviewSourceRoots() が、同じツリーに対して同じダイジェストを返すことを検証する。
// - 一致しないと、review コマンドが「バンドルが古い（stale）」という誤警告を出したり、
//   逆に本当に古いバンドルを見逃したりする。
// - スタンプのファイル名（DIGEST_FILE）や、スタンドアロンパッケージ作成
//   （`scripts/create-standalone-package.js`）の許可リストとの整合もここで確認する。
// - 設定は `scripts/tests/vitest.config.ts`。

import { describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  BUNDLED_SKILL_TEST_FILE_RE,
  copyBundleAssets,
  reviewSourceDigestForBuild,
} from '../copy_bundle_assets.js';
import { isAllowedDistEntry } from '../create-standalone-package.js';
import {
  DIGESTED_EXTENSIONS,
  DIGEST_FILE,
  NOT_BUNDLED_SKILL_FILE,
  reviewSourceRoots,
  reviewSourcesDigest,
} from '../../packages/cli/src/commands/review/lib/stale-bundle.js';
import { arePermissionBitsEnforced } from '../../packages/cli/src/test-utils/permission-bits.js';

// 【補足】ESM では CommonJS の __dirname が使えないため、import.meta.url（このファイルの URL）から
// ディレクトリを求め、2 階層上（scripts/tests → リポジトリルート）を repoRoot とする。
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

/**
 * The name the build actually writes, taken by running it — not by matching a
 * pattern against its source, which is how the first version of this broke:
 * the literal moved into a `stampPath` variable and the regex quietly returned
 * `undefined`, so the assertion compared against nothing and the test went red
 * only when something else happened to run it.
 *
 * 日本語
 * ビルドが実際に書き出すファイル名を、ビルドを実行して取得する。ソースに正規表現を当てて
 * 取り出す方式にしないのは、最初の版がそれで壊れたから。リテラルが `stampPath` 変数に移った途端、
 * 正規表現は黙って `undefined` を返し、アサーションは何とも比較しない状態になった。テストが赤く
 * なったのは、たまたま別の何かがそれを走らせたときだけだった。
 *
 * 【補足】一時ディレクトリに最小限のツリー（review/drive.ts と dist/cli.js）を作り、
 * copyBundleAssets() を実行して dist/ に生成された `*.sha256` ファイルの名前を返す。
 * drive.ts の更新時刻（mtime）を 1 分前にしているのは、ソースがバンドルより古い状態を作るため。
 * ソースのほうが新しいと、copy_bundle_assets.js はスタンプの書き込みを拒否（スキップ）する。
 */
function stampNameWrittenByBuild(): string | undefined {
  const root = mkdtempSync(join(tmpdir(), 'stamp-name-'));
  // The copier logs or warns about every asset class it meets; without a
  // stub, this case adds that noise to the suite's output on every run —
  // `package-assets.test.js` stubs for exactly this reason.
  //
  // 日本語
  // コピー処理は扱う資産の種類ごとにログや警告を出す。スタブ（stub、中身を空にした差し替え）に
  // しないと、毎回テスト出力にそのノイズが混ざる。`package-assets.test.js` も同じ理由でスタブ化している。
  // 【補足】vi.spyOn(...).mockImplementation() で console.log/warn を一時的に何もしない関数に
  // 置き換え、finally で mockRestore() して元に戻す。
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const cli = join(root, 'packages', 'cli', 'src', 'commands');
    mkdirSync(join(cli, 'review'), { recursive: true });
    writeFileSync(join(cli, 'review', 'drive.ts'), 'export const a = 1;');
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'dist', 'cli.js'), 'bundle');
    const before = new Date(Date.now() - 60_000);
    utimesSync(join(cli, 'review', 'drive.ts'), before, before);
    copyBundleAssets({ root });
    return readdirSync(join(root, 'dist')).find((f) => f.endsWith('.sha256'));
  } finally {
    log.mockRestore();
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}

// 【補足】ビルド側スタンプと実行時の鮮度チェック（staleness check）が一致することをまとめて検証する。
describe('the build stamp and the staleness check agree', () => {
  // 【補足】実際のリポジトリツリーに対し、ビルド側と実行時側のダイジェストが同じになるか。
  // 実在ファイルを使うので、本物のルート構成・除外規則のずれを検出できる。
  it('hashes this repository to the same digest', () => {
    const fromCheck = reviewSourcesDigest(
      repoRoot,
      reviewSourceRoots(repoRoot),
    );
    expect(fromCheck).toBeDefined();
    expect(reviewSourceDigestForBuild(repoRoot).digest).toBe(fromCheck);
  });

  it('writes and reads the same filename', () => {
    // The build stamps a literal and the check reads `DIGEST_FILE`. A
    // one-sided rename leaves the read throwing, the comparison unmeasured,
    // and the warning silently never firing again — with the digest parity
    // above still green, because it never touches the name.
    //
    // 日本語
    // ビルドはリテラルのファイル名で書き、チェック側は `DIGEST_FILE` を読む。片方だけ名前を変えると、
    // 読み取りが例外になり比較は行われず、警告が二度と出なくなる。しかも上のダイジェスト一致テストは
    // ファイル名に触れないので緑のまま気づけない。
    expect(stampNameWrittenByBuild()).toBe(DIGEST_FILE);
  });

  it('stamps a file the standalone packager will accept', () => {
    // `createStandalonePackage` fails on any top-level dist entry outside its
    // allowlist, and no PR-time job runs it — so without this, dropping the
    // entry or renaming the stamp on one side is discovered when a release is
    // cut, on all five targets at once.
    //
    // 日本語
    // `createStandalonePackage` は dist 直下に許可リスト外のエントリがあると失敗する。しかし PR 時の
    // ジョブはこれを実行しない。このテストがなければ、許可リストからの削除やスタンプ名の片側だけの
    // 変更は、リリース作成時に 5 つのターゲットすべてで一斉に発覚することになる。
    expect(isAllowedDistEntry(DIGEST_FILE)).toBe(true);
  });

  it('agrees on a synthetic tree too, including a file-shaped root', () => {
    // The repo case cannot vary; this one can. A root that is a single file is
    // how `review.ts` — where every subcommand is registered — is covered, and
    // it is the part of the walk most likely to drift between two copies.
    //
    // 日本語
    // リポジトリのケースは中身を変えられないが、こちらは自由に作れる。ルートが単一ファイルの場合
    // （全サブコマンドを登録する `review.ts` がこれに当たる）もここで扱う。ここは 2 つの実装の間で
    // ずれが最も起きやすい部分。
    // 【補足】一時ディレクトリに合成ツリーを作り、次の 2 段階で検証する:
    //   1. ダイジェスト対象のファイルだけを置き、両実装の digest が一致し件数が 15 になること。
    //   2. 除外されるべきファイル（テスト、spec、フィクスチャ、スナップショット、ゴミファイル等）を
    //      追加しても、digest が一致したまま件数も 15 のまま変わらないこと。
    const root = mkdtempSync(join(tmpdir(), 'digest-parity-'));
    try {
      const cli = join(root, 'packages', 'cli', 'src', 'commands');
      mkdirSync(join(cli, 'review', 'lib'), { recursive: true });
      mkdirSync(
        join(root, 'packages', 'core', 'src', 'skills', 'bundled', 'review'),
        { recursive: true },
      );
      const skillDir = join(
        root,
        'packages',
        'core',
        'src',
        'skills',
        'bundled',
        'review',
      );
      writeFileSync(join(cli, 'review.ts'), 'registers everything');
      // The lease is the other file-shaped root, and the only one outside
      // `commands/`. Materialized here so its pin is local: the repo-tree
      // case holds it only through the real file, and would silently drop
      // the pin the day that file moved.
      //
      // 日本語
      // リース（lease）ファイルはもう 1 つの単一ファイルのルートで、`commands/` の外にある唯一のもの。
      // ここで実体を作ることで、この固定（pin）をテスト内で完結させる。リポジトリツリーのケースは
      // 実ファイル経由でしか固定していないため、そのファイルが移動した日に黙って固定が外れてしまう。
      const services = join(root, 'packages', 'cli', 'src', 'services');
      mkdirSync(services, { recursive: true });
      writeFileSync(
        join(services, 'review-worktree-lease.ts'),
        'leases the worktree',
      );
      // The utils review helpers are file-shaped roots outside `commands/`,
      // same as the lease. Materialized here so their pins are local: the
      // repo-tree case holds them only through the real files, and would
      // silently drop the pins the day those files moved. The findings
      // validator itself lives back under the `review/` directory root
      // (#9146), materialized there below.
      //
      // 日本語
      // utils 配下の review 用ヘルパーも、リースと同じく `commands/` の外にある単一ファイルのルート。
      // 理由も同じで、ここで実体を作って固定をテスト内で完結させる。findings のバリデーター本体は
      // `review/` ディレクトリのルートに戻った（#9146）ので、下でそこに作成する。
      const utils = join(root, 'packages', 'cli', 'src', 'utils');
      mkdirSync(utils, { recursive: true });
      writeFileSync(join(utils, 'shell-args.ts'), 'tokenizes the args');
      writeFileSync(join(utils, 'paths.ts'), 'flattens the slug');
      writeFileSync(
        join(cli, 'review', 'findings.ts'),
        'validates the findings',
      );
      writeFileSync(join(cli, 'review', 'drive.ts'), 'drives');
      writeFileSync(join(cli, 'review', 'lib', 'ledger.ts'), 'ledgers');
      // One production file per admitted code extension: dropping a member
      // from one implementation's allowlist used to keep every suite green,
      // because `.ts` was the only extension this tree exercised.
      //
      // 日本語
      // 対象となるコード拡張子ごとに本番ファイルを 1 つずつ置く。以前はこのツリーが `.ts` しか
      // 使っていなかったため、片方の実装の許可リストから拡張子を 1 つ消しても全テストが緑のままだった。
      writeFileSync(join(cli, 'review', 'view.jsx'), 'export const v = 1;');
      writeFileSync(join(cli, 'review', 'mod.mts'), 'export const m = 1;');
      writeFileSync(join(cli, 'review', 'mod.cts'), 'export const c = 1;');
      writeFileSync(join(cli, 'review', 'util.js'), 'export const u = 1;');
      writeFileSync(join(cli, 'review', 'util.mjs'), 'export const w = 1;');
      writeFileSync(join(cli, 'review', 'data.json'), '{}');
      writeFileSync(join(skillDir, 'SKILL.md'), '# skill');
      // A fixture directory under the SKILL root is still digested: the
      // directory exclusions are a code-root concern (`kind !== 'code'`),
      // and nothing pinned the qualifier — it survived removal on both sides.
      //
      // 日本語
      // SKILL ルート配下のフィクスチャ用ディレクトリは、それでもダイジェスト対象になる。ディレクトリ除外は
      // コードルートだけの規則（`kind !== 'code'`）だが、この条件を固定するテストがなく、両側から
      // 条件を消しても気づけなかった。
      mkdirSync(join(skillDir, '__fixtures__'), { recursive: true });
      writeFileSync(join(skillDir, '__fixtures__', 'example.md'), '# fixture');
      // DESIGN.md is the copier's deliberate skip, so it must move neither
      // side of the digest — pinned by the count below staying at 15.
      //
      // 日本語
      // DESIGN.md はコピー処理が意図的に除外するので、どちらの側のダイジェストにも影響してはならない。
      // 下の件数が 15 のままであることで固定している。
      // 【補足】15 件の内訳: review.ts、review-worktree-lease.ts、shell-args.ts、paths.ts、
      // findings.ts、drive.ts、lib/ledger.ts、view.jsx、mod.mts、mod.cts、util.js、util.mjs、
      // data.json（以上コード 13 件）と、SKILL.md、__fixtures__/example.md（スキル 2 件）。
      writeFileSync(join(skillDir, 'DESIGN.md'), '# design');

      expect(reviewSourceDigestForBuild(root).digest).toBe(
        reviewSourcesDigest(root, reviewSourceRoots(root)),
      );
      expect(reviewSourceDigestForBuild(root).count).toBe(15);

      // ...and neither a test file, nor a spec, nor a fixture moves either.
      // （…さらに、テストファイルも spec もフィクスチャもダイジェストを動かさないこと。）
      writeFileSync(join(cli, 'review', 'drive.test.ts'), 'a test');
      writeFileSync(join(cli, 'review', 'drive.spec.tsx'), 'a spec');
      // The `[cm]?` group, pinned on both sides: the two files above would
      // still agree if one side lost the `c` or the `m`, so a one-sided edit
      // there used to pass both parity cases.
      //
      // 日本語
      // 正規表現の `[cm]?` 部分を両側で固定する。上の 2 ファイルだけでは、片方の実装が `c` や `m` を
      // 失っても結果が一致してしまい、片側だけの変更が両方の一致テストを通っていた。
      writeFileSync(join(cli, 'review', 'drive.test.mts'), 'an mts test');
      writeFileSync(join(cli, 'review', 'drive.spec.cts'), 'a cts spec');
      // The `j` alternative of `[jt]sx?`: every fixture above resolves
      // through the `t` branch, and the real roots hold no `.js` tests.
      //
      // 日本語
      // `[jt]sx?` の `j` 側を確かめる。上のフィクスチャはすべて `t` 側でマッチし、実際のルートにも
      // `.js` のテストは存在しないため。
      writeFileSync(join(cli, 'review', 'drive.test.js'), 'a js test');
      // The `(?:d\.)?` group: without it, even a TEST declaration file
      // escapes exclusion, because `.ts` admits it and `test.d.ts` breaks
      // the plain match.
      //
      // 日本語
      // `(?:d\.)?` 部分を確かめる。これがないとテスト用の型宣言ファイル（.d.ts）まで除外を逃れる。
      // 拡張子 `.ts` は許可されるうえ、`test.d.ts` は単純なパターンにマッチしないため。
      writeFileSync(join(cli, 'review', 'drive.test.d.ts'), 'export {};');
      // The NOT_BUNDLED_FILE entry and a snapshot dir, pinned on both sides.
      // The snapshot half exists only here: no `__snapshots__` directory
      // lives in the repo tree, so this synthetic one is the only pin. The
      // NOT_BUNDLED_FILE half is different — `lib/test-utils.ts` is a real
      // file in the tree, so the repo-level parity case above pins that rule
      // too; deleting the real file would silently drop that second pin and
      // leave only this synthetic one.
      //
      // 日本語
      // NOT_BUNDLED_FILE の項目とスナップショット用ディレクトリを両側で固定する。スナップショット側の
      // 固定はここにしかない（リポジトリに `__snapshots__` ディレクトリは存在しないため）。
      // NOT_BUNDLED_FILE 側は事情が異なり、`lib/test-utils.ts` は実在するので、上のリポジトリ単位の
      // 一致テストもこの規則を固定している。ただし実ファイルが削除されると 2 つ目の固定は黙って外れ、
      // この合成ケースだけが残る。
      writeFileSync(join(cli, 'review', 'lib', 'test-utils.ts'), 'test help');
      writeFileSync(join(cli, 'review', '.DS_Store'), 'finder droppings');
      mkdirSync(join(cli, 'review', '__snapshots__'), { recursive: true });
      // A digested extension and a non-test name: only the directory rule
      // can keep this out, where the `.snap` it replaced was already
      // rejected by the extension allowlist and pinned nothing.
      //
      // 日本語
      // ダイジェスト対象の拡張子で、テストらしくない名前のファイル。これを除外できるのはディレクトリ
      // 規則だけになる。以前置いていた `.snap` は拡張子の許可リストで既に弾かれ、何も固定していなかった。
      writeFileSync(
        join(cli, 'review', '__snapshots__', 'snapshot-helper.ts'),
        'exports[`a`] = `b`;',
      );
      mkdirSync(join(cli, 'review', '__fixtures__'), { recursive: true });
      writeFileSync(
        join(cli, 'review', '__fixtures__', 'responder.mjs'),
        'export const a = 1;',
      );
      // Stray files no build can fold into the bundle, pinned on both sides:
      // the allowlist is what ends this class, and a one-sided widening would
      // accuse a byte-for-byte correct bundle on one side of the boundary.
      //
      // 日本語
      // どのビルドもバンドルに取り込めない迷子ファイルを両側で固定する。この種類を根絶するのは
      // 許可リストであり、片側だけ許可を広げると、境界の一方でバイト単位で正しいバンドルを
      // 「古い」と誤って責めることになる。
      writeFileSync(join(cli, 'review', 'drive.ts.orig'), 'rebase droppings');
      writeFileSync(join(cli, 'review', 'notes.md'), 'scratch');
      writeFileSync(join(skillDir, 'SKILL.md.orig'), 'droppings');
      writeFileSync(join(skillDir, 'scratch.txt'), 'x');
      expect(reviewSourceDigestForBuild(root).digest).toBe(
        reviewSourcesDigest(root, reviewSourceRoots(root)),
      );
      expect(reviewSourceDigestForBuild(root).count).toBe(15);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // chmod is the only lever this case has: on Windows it is a no-op, and
  // root with its DAC capabilities reads through it, so the branch under
  // test is unreachable there. The case skips rather than measuring a
  // readable tree and failing red against the throw-and-nothing-measured
  // assertions.
  //
  // 日本語
  // このケースで使える手段は chmod だけだが、Windows では効果がなく、root ユーザーは DAC 権限で
  // 読めてしまうため、テスト対象の分岐に到達できない。その環境では、読めてしまうツリーを測定して
  // 「例外が出て何も測定されない」というアサーションで赤くなるより、スキップする。
  // 【補足】it.skipIf(条件) は条件が true のときこのテストをスキップする vitest の API。
  it.skipIf(!arePermissionBitsEnforced())(
    'neither side measures a tree whose subdirectory cannot be listed',
    () => {
      // The unreadable-DIRECTORY case, on both sides of the boundary at once:
      // the build refuses and the runtime check reports unmeasured, so neither
      // accuses a bundle that is merely unreadable. The tree holds two files,
      // because with exactly one, hashing the survivors and measuring nothing
      // are the same answer and a one-sided fix would keep both sides equal.
      //
      // 日本語
      // 読めないディレクトリのケースを、境界の両側で同時に確かめる。ビルドは処理を拒否（例外）し、
      // 実行時チェックは「未測定」（undefined）を返す。どちらも単に読めないだけのバンドルを責めない。
      // ツリーにファイルを 2 つ置くのは、1 つだけだと「読めた残りをハッシュする」と「何も測定しない」が
      // 同じ答えになり、片側だけの修正でも両側が一致したままになってしまうため。
      const root = mkdtempSync(join(tmpdir(), 'digest-unreadable-'));
      try {
        const cli = join(root, 'packages', 'cli', 'src', 'commands');
        const lib = join(cli, 'review', 'lib');
        mkdirSync(lib, { recursive: true });
        mkdirSync(
          join(root, 'packages', 'core', 'src', 'skills', 'bundled', 'review'),
          { recursive: true },
        );
        writeFileSync(join(cli, 'review', 'drive.ts'), 'drives');
        writeFileSync(join(lib, 'ledger.ts'), 'ledgers');
        // 【補足】lib ディレクトリの権限をすべて外して一覧取得できなくし、finally で 0o755 に戻す
        // （戻さないと後片付けの rmSync が失敗する）。
        chmodSync(lib, 0o000);
        try {
          expect(() => reviewSourceDigestForBuild(root)).toThrow();
          expect(
            reviewSourcesDigest(root, reviewSourceRoots(root)),
          ).toBeUndefined();
        } finally {
          chmodSync(lib, 0o755);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('digests the review helpers that live outside commands/review/', () => {
    // The two helpers of findings.ts live in utils/, outside the directory
    // root. Root lists that lost them would keep both copies equal while a
    // skipped rebuild silently runs the bundle's old validator — name the
    // files so the omission fails here. findings.ts itself moved back into
    // commands/review/ (#9146), which the directory root covers.
    //
    // 日本語
    // findings.ts の 2 つのヘルパーは、ディレクトリのルート外にある utils/ に置かれている。ルート一覧から
    // これらが抜けても両実装は一致したままで、再ビルドを飛ばすとバンドル内の古いバリデーターが黙って
    // 動き続ける。そこでファイル名を明示し、抜けたらここで失敗させる。findings.ts 自体は
    // commands/review/ に戻った（#9146）ので、ディレクトリのルートでカバーされる。
    const roots = reviewSourceRoots(repoRoot).map((r) => r.path);
    const utils = join(repoRoot, 'packages', 'cli', 'src', 'utils');
    expect(roots).toContain(join(utils, 'shell-args.ts'));
    expect(roots).toContain(join(utils, 'paths.ts'));
    // findings.ts moved back into commands/review/ (#9146): re-adding its old
    // utils/ root would find no file there, and both digest copies skip
    // absent roots — every lane stays green while absentRoots darkens every
    // review's staleness check. Pin the removal.
    //
    // 日本語
    // findings.ts は commands/review/ に戻った（#9146）。古い utils/ のルートを再追加しても、そこには
    // ファイルがなく、両方のダイジェスト実装は存在しないルートを読み飛ばす。全レーンは緑のままなのに、
    // absentRoots（存在しないルート）がすべての review の鮮度チェックを無効化してしまう。この削除を固定する。
    expect(roots).not.toContain(join(utils, 'findings.ts'));
    // List membership is not tree existence: a moved file keeps its
    // root listed — both digest copies stay equal — while absentRoots
    // darkens every review's staleness check.
    //
    // 日本語
    // 一覧に含まれていても、ツリーに実在するとは限らない。ファイルが移動してもルートは一覧に残り、
    // 両ダイジェストは一致したままだが、absentRoots がすべての review の鮮度チェックを無効化する。
    // 【補足】そのため existsSync で実在も確認する。
    expect(existsSync(join(utils, 'shell-args.ts'))).toBe(true);
    expect(existsSync(join(utils, 'paths.ts'))).toBe(true);
    const reviewDir = join(
      repoRoot,
      'packages',
      'cli',
      'src',
      'commands',
      'review',
    );
    expect(roots).toContain(reviewDir);
    expect(existsSync(join(reviewDir, 'findings.ts'))).toBe(true);
  });

  it('the skill allowlist covers everything the copier would ship', () => {
    // The copier copies all of a bundled skill but test files, DESIGN.md and
    // `.DS_Store`; the digest's skill root admits its extension allowlist. A
    // file the copier ships but the digest cannot see is a silent false
    // negative — the direction this whole check exists not to produce. The
    // skill ships a single markdown file today, so this holds; the day it
    // grows a script the allowlist must grow with it, and the failure belongs
    // here, not in a review that quietly stops noticing.
    //
    // 日本語
    // コピー処理は、テストファイル・DESIGN.md・`.DS_Store` を除くバンドル済みスキルの全ファイルを
    // コピーする。一方ダイジェストのスキルルートは拡張子の許可リストに合うものだけを対象にする。
    // コピーされるのにダイジェストが見ないファイルは「静かな見逃し（false negative）」で、まさに
    // このチェックが防ぐべきもの。現在スキルは Markdown 1 ファイルだけなので成り立つが、スクリプトが
    // 増えた日には許可リストも増やす必要があり、その失敗は黙って気づかなくなる review ではなく、
    // ここで起こるべきだ。
    // 【補足】ディレクトリを再帰的に走査し、
    //   - shipped: コピー処理が同梱するファイル（コピー側の除外規則を再現）
    //   - admitted: ダイジェストが対象にするファイル（ダイジェスト側の規則を再現）
    // を集め、両者が完全に一致することを確かめる。
    const skillDir = join(
      repoRoot,
      'packages',
      'core',
      'src',
      'skills',
      'bundled',
      'review',
    );
    const shipped: string[] = [];
    const admitted: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) {
          if (
            e.name !== '.DS_Store' &&
            e.name !== 'DESIGN.md' &&
            !BUNDLED_SKILL_TEST_FILE_RE.test(e.name)
          )
            shipped.push(full);
          if (
            DIGESTED_EXTENSIONS.skill.has(extname(e.name)) &&
            !NOT_BUNDLED_SKILL_FILE.has(e.name)
          )
            admitted.push(full);
        }
      }
    };
    walk(skillDir);
    expect(shipped.length).toBeGreaterThan(0);
    for (const f of shipped) {
      expect(DIGESTED_EXTENSIONS.skill.has(extname(f))).toBe(true);
    }
    // …and the reverse: nothing the digest folds in is a file the copier
    // skips. Today `skill = {.md}` makes the two lists equal; the day a code
    // extension joins the skill set, `SKILL.test.ts` becomes digested while
    // the copier does not ship it, and an edit to it would move the digest
    // without being able to change a byte of the bundle.
    //
    // 日本語
    // …逆方向も確認する。ダイジェストが取り込むファイルに、コピー処理がスキップするものが含まれては
    // ならない。今は `skill = {.md}` なので 2 つの一覧は等しいが、コード拡張子がスキルの集合に加わると、
    // `SKILL.test.ts` がダイジェスト対象になる一方でコピーはされず、それを編集するとバンドルを 1 バイトも
    // 変えられないのにダイジェストだけが動いてしまう。
    expect(admitted).toEqual(shipped);
  });
});
