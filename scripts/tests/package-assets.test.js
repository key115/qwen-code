/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: npm 公開パッケージを組み立てるビルドスクリプト群のテスト。
//   - scripts/copy_bundle_assets.js（copyBundleAssets）: esbuild でバンドルした後、
//     Web Shell・スキル・拡張機能のサンプル・HTML エクスポート用レンダラーなどの資産を dist/ にコピーし、
//     dist/cli.js に shebang と実行権限を付け、/review 用ソースのダイジェスト
//     （dist/review-sources.sha256）を刻印する
//   - scripts/copy_files.js（copyFiles）: 各パッケージ（packages/core 等）の dist/src に非 TS ファイルをコピー
//   - scripts/prepare-package.js（preparePackage）: dist/package.json を生成し、必須成果物の有無・
//     サイズ上限・禁止文字列・ネイティブ依存（audio-capture, sharp, OpenTUI）を検査する
// 実リポジトリは使わず、mkdtempSync で作った一時ディレクトリに最小構成の偽リポジトリ
// （createFixtureRoot）を作って各スクリプトを実行する。テストコメントの多くは「どんな
// ミューテーション（実装をわざと壊す変更）をこのテストが検出するか」を説明しており、
// テストが本当に意味のある不変条件を固定しているかを重視した書き方になっている。
import {
  existsSync,
  mkdirSync,
  utimesSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import {
  copyBundleAssets,
  reviewSourceDigestForBuild,
} from '../copy_bundle_assets.js';
import { copyFiles } from '../copy_files.js';
import { preparePackage } from '../prepare-package.js';
import {
  NPM_BUN_OPTIONAL_DEPENDENCIES,
  NPM_OPENTUI_NATIVE_ASSETS,
  OPENTUI_COMMON_ASSETS,
} from '../opentui-package-assets.js';
import { arePermissionBitsEnforced } from '../../packages/cli/src/test-utils/permission-bits.js';

// 【補足】vi.spyOn(fs, ...) で差し替える前の本物の関数を保存しておく。モック内で
// 「特定のパスだけ失敗させ、それ以外は本物に委譲する」ために使う。
const realReadFileSync = fs.readFileSync;
const realReaddirSync = fs.readdirSync;
const realStatSync = fs.statSync;
const realRmSync = fs.rmSync;

// 【補足】エラーメッセージが「必須成果物が見つからない」旨と、そのファイル名を含むか判定する。
// メッセージ内のパス区切り（Windows なら `\`）を `/` に正規化してから比較するので、
// 'mem0/main.js' のような複数階層の名前でも OS に関係なく一致する。
// pathFlavor に path.win32 を渡すと、POSIX 上でも Windows 形式のメッセージを検証できる。
function reportsMissingArtifact(message, missingArtifact, pathFlavor = path) {
  const normalized = String(message).split(pathFlavor.sep).join('/');
  return (
    normalized.includes('Required package artifact not found') &&
    normalized.includes(missingArtifact)
  );
}

describe('package asset scripts', () => {
  // 【補足】各テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
  // vi.restoreAllMocks() で console / fs / process.exit のスパイも毎回元に戻す。
  const tempDirs = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const tempDir of tempDirs.splice(0)) {
      rmSync(tempDir, { force: true, recursive: true });
    }
  });

  // 【補足】Web Shell（ブラウザ UI）の PWA 用ファイル（manifest.webmanifest と Service Worker の
  // sw.js）が packages/web-shell/dist から公開用の dist/web-shell に同じ内容でコピーされること。
  it('copies the manifest and service worker into the published shell', () => {
    const rootDir = createFixtureRoot();
    stubConsole();
    writeFile(rootDir, 'packages/web-shell/dist/index.html', '<!doctype html>');
    writeFile(
      rootDir,
      'packages/web-shell/dist/assets/index-abc.js',
      'export {};',
    );
    writeFile(
      rootDir,
      'packages/web-shell/dist/manifest.webmanifest',
      '{"name":"Qwen Code"}',
    );
    writeFile(
      rootDir,
      'packages/web-shell/dist/sw.js',
      'self.addEventListener("fetch", () => {});',
    );
    copyBundleAssets({ root: rootDir });
    for (const file of ['manifest.webmanifest', 'sw.js']) {
      expect(
        readFileSync(path.join(rootDir, 'dist/web-shell', file), 'utf8'),
      ).toBe(
        readFileSync(
          path.join(rootDir, 'packages/web-shell/dist', file),
          'utf8',
        ),
      );
    }
  });

  // 【補足】sw.js が無い古い Web Shell ビルドでも、コピー処理は例外を投げずに警告だけ出し、
  // 存在する manifest はコピーすること（ローカル開発でビルドを止めないため）。
  // 公開時に sw.js が欠けていれば、後述の preparePackage 側の検査で失敗する。
  it('warns and skips a missing service worker from a stale shell build', () => {
    const rootDir = createFixtureRoot();
    stubConsole();
    writeFile(rootDir, 'packages/web-shell/dist/index.html', '<!doctype html>');
    writeFile(
      rootDir,
      'packages/web-shell/dist/assets/index-abc.js',
      'export {};',
    );
    writeFile(
      rootDir,
      'packages/web-shell/dist/manifest.webmanifest',
      '{"name":"Qwen Code"}',
    );

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();

    expect(
      readFileSync(
        path.join(rootDir, 'dist/web-shell/manifest.webmanifest'),
        'utf8',
      ),
    ).toBe('{"name":"Qwen Code"}');
    expect(existsSync(path.join(rootDir, 'dist/web-shell/sw.js'))).toBe(false);
    expect(
      console.warn.mock.calls
        .map(([message]) => String(message))
        .some(
          (message) =>
            message.includes('PWA asset not found') &&
            message.includes(
              path.join(rootDir, 'packages/web-shell/dist/sw.js'),
            ),
        ),
    ).toBe(true);
  });

  it('emits an executable dist/cli.js — shebang plus the exec bit, once', () => {
    // shellContextEnv blanks a QWEN_CODE_CLI a POSIX shell cannot exec (no
    // shebang, or no exec bit), and `"${QWEN_CODE_CLI:-qwen}"` then silently
    // runs whatever `qwen` the PATH resolves — a different install for every
    // review subcommand of a session launched off the bundle (measured on
    // three live runs). Deleting the block, dropping the chmod, or dropping
    // the already-has-a-shebang guard must not stay green.
    //
    // 日本語
    // shellContextEnv は、POSIX シェルが実行できない QWEN_CODE_CLI（shebang が無い、または
    // 実行ビットが無い）を空にする。すると `"${QWEN_CODE_CLI:-qwen}"` は黙って PATH 上で見つかる
    // 別の `qwen` を実行してしまう。バンドルから起動したセッションでは、review の各サブコマンドが
    // 別のインストールで動くことになる（実際の 3 回の実行で確認済み）。shebang 付与ブロックの削除、
    // chmod の削除、「既に shebang がある」ガードの削除のいずれでも、このテストは失敗しなければならない。
    // 【補足】shebang（`#!/usr/bin/env node`）はスクリプトを直接実行したときに使うインタプリタを
    // OS に伝える 1 行目。これと実行ビット（chmod 0755）の両方が揃って初めて ./cli.js で起動できる。
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'console.log("bundle");\n');
    const cliEntry = path.join(rootDir, 'dist', 'cli.js');
    // A build time in the past, so the rewrite's own clock cannot coincide
    // with it: the digest stamp reads this mtime as "when the bundle was
    // built", and a rewrite that bumps it certifies a bundle as newer than
    // review sources edited before it — the staleness warning then never
    // fires and a review silently measures the old behaviour.
    // ビルド時刻を過去に設定し、書き換え処理自身の時計と偶然一致しないようにする。ダイジェストの
    // 刻印はこの mtime を「バンドルのビルド時刻」として読む。書き換えで mtime が進むと、
    // それより前に編集された review ソースよりバンドルが新しいと認定してしまい、古さの警告が
    // 出なくなり、review が古い挙動を黙って測ることになる。
    const builtAt = new Date(Date.now() - 60_000);
    utimesSync(cliEntry, builtAt, builtAt);
    // Read back what the filesystem actually recorded. Comparing against the
    // `Date` handed to `utimesSync` would re-pin libuv's double-seconds →
    // `timespec` truncation (about half of all millisecond values land 1 ns
    // low), which is not the invariant under test — only whether the rewrite
    // moves the time the filesystem holds.
    // ファイルシステムが実際に記録した値を読み戻す。utimesSync に渡した Date と比べると、
    // libuv の「double の秒 → timespec」変換での切り捨て（ミリ秒値の約半数が 1 ns 小さくなる）まで
    // 固定してしまうが、それは検証したい不変条件ではない。知りたいのは書き換えが
    // ファイルシステム上の時刻を動かすかどうかだけ。
    const builtMs = fs.statSync(cliEntry).mtimeMs;
    stubConsole();

    copyBundleAssets({ root: rootDir });

    const once = readFileSync(cliEntry, 'utf8');
    expect(once.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(once).toContain('console.log("bundle");');
    expect(fs.statSync(cliEntry).mtimeMs).toBe(builtMs);
    if (process.platform !== 'win32') {
      // Windows has no POSIX exec bit for chmod to set; the shebang half
      // still holds there.
      // Windows には chmod で設定する POSIX の実行ビットが無い。shebang 側の検証はそこでも成り立つ。
      expect(fs.statSync(cliEntry).mode & 0o777).toBe(0o755);
    }

    // Re-running the bundle step must not stack a second shebang — and must
    // still set the exec bit on a file that already carries one (an entry
    // arriving with a shebang but mode 0644 is exactly the shape that blanks
    // QWEN_CODE_CLI; demoting the chmod inside the shebang guard must fail).
    // バンドル処理を再実行しても shebang が 2 重にならないこと。かつ、既に shebang を持つファイルにも
    // 実行ビットを付けること（shebang 付きでモード 0644 のエントリーこそ QWEN_CODE_CLI を空にされる
    // 形なので、chmod を shebang ガードの内側に移す変更はこのテストで失敗しなければならない）。
    if (process.platform !== 'win32') {
      fs.chmodSync(cliEntry, 0o644);
    }
    copyBundleAssets({ root: rootDir });
    expect(readFileSync(cliEntry, 'utf8')).toBe(once);
    if (process.platform !== 'win32') {
      expect(fs.statSync(cliEntry).mode & 0o777).toBe(0o755);
    }
  });

  // 【補足】ここから「review ソースのダイジェスト刻印」のテスト群。
  // 仕組み: /review スキルはバンドル（dist/cli.js）内のコードで動くため、ソースを編集しても
  // 再バンドルしないと反映されない。そこでビルド時に review 関連ソースの SHA-256 ダイジェストを
  // dist/review-sources.sha256 に刻印（stamp）し、実行時に
  // packages/cli/src/commands/review/lib/stale-bundle.ts が現在のソースから再計算して比較する。
  // 違えば「バンドルが古い」と警告する。刻印が無ければ「測定不能（unmeasured）」扱いで警告しない。
  // 刻印は「このバンドルはこのソースから作られた」という証明なので、誤った刻印は無いより悪い。
  // そのため不確かなときは刻印を拒否（refuse）し、既存の刻印も消す。ただし拒否してもビルド自体は
  // 失敗させない（never-fatal）、というのが以下のテストが固定する契約。
  it('stamps the review source digest into dist', () => {
    // Nothing gated this call site: removing it left the whole scripts suite
    // green while `npm run bundle` silently stopped writing the stamp — and a
    // missing stamp is `unmeasured`, so the staleness warning would never fire
    // again with nothing in CI to notice.
    //
    // 日本語
    // 以前はこの呼び出し箇所を守るテストが無く、削除しても scripts のテストはすべて成功したまま、
    // `npm run bundle` が黙って刻印を書かなくなった。刻印が無いと「測定不能」扱いなので、
    // 古さの警告は二度と出ず、CI でも誰も気付けない。
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(rootDir, 'packages/cli/src/commands/review.ts', 'registers\n');
    // The stamp attests to a bundle, so there has to be one, and it has to be
    // at least as new as the sources it claims to describe.
    // 刻印はバンドルを証明するものなので、バンドルが存在し、かつ説明対象のソース以上に新しい必要がある。
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Force the boundary itself: the refusal is the strict
    // `newestSource > builtAt`, so EQUAL mtimes must still stamp. Without a
    // forced equality, whether a `>=` mutant fails depends on the runner's
    // clock granularity — the non-determinism this removes.
    //
    // 日本語
    // 境界値そのものを強制する。拒否条件は厳密な `newestSource > builtAt` なので、mtime が
    // 等しい場合は刻印しなければならない。等しさを強制しないと、`>=` に変えたミューテーションが
    // 失敗するかどうかが実行環境の時計の粒度次第になる。その非決定性をここで取り除く。
    const builtAt = new Date();
    for (const rel of [
      'packages/cli/src/commands/review/drive.ts',
      'packages/cli/src/commands/review.ts',
      'dist/cli.js',
    ]) {
      utimesSync(path.join(rootDir, rel), builtAt, builtAt);
    }
    stubConsole();

    copyBundleAssets({ root: rootDir });

    const stamped = readFileSync(
      path.join(rootDir, 'dist', 'review-sources.sha256'),
      'utf8',
    );
    expect(stamped).toBe(reviewSourceDigestForBuild(rootDir).digest);
    expect(stamped).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses to stamp a bundle older than the sources it would describe', () => {
    // The copier runs after esbuild, so a source edited in between — or this
    // script run on its own — would certify a `cli.js` built from something
    // else. That is the one direction where a silent check is affirmatively
    // wrong rather than uninformative.
    //
    // 日本語
    // コピー処理は esbuild の後に動くので、その間に編集されたソースがあったり、このスクリプトを
    // 単独で実行したりすると、別のものからビルドされた `cli.js` を証明してしまう。黙ったままの
    // チェックが「情報が無い」ではなく積極的に「誤り」になるのは、この方向だけである。
    // 【補足】ソースの mtime を 1 時間後に設定し、バンドルより新しい状態を作っている。
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(
      path.join(rootDir, 'packages/cli/src/commands/review/drive.ts'),
      later,
      later,
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
    // `refuse()` warns because the runtime notice sends its reader back to
    // this build's output; deleting the warn kept this whole suite green.
    // `refuse()` が警告を出すのは、実行時の通知が読者に「このビルドの出力を見よ」と案内するため。
    // 以前は警告を削除してもこのテスト群全体が成功したままだった。
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('newer than'),
    );
  });

  it('removes an older stamp when it refuses to write a new one', () => {
    // Leaving a previous attestation beside a newer bundle is a weaker form of
    // the certifying the refusal exists to avoid.
    // 新しいバンドルの横に以前の証明（刻印）を残すのは、拒否によって避けたかった「誤った証明」の
    // 弱い形にすぎない。だから拒否するときは古い刻印も削除する。
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(
      path.join(rootDir, 'packages/cli/src/commands/review/drive.ts'),
      later,
      later,
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('keeps refusing by name when the old stamp cannot be removed', () => {
    // `force` swallows only ENOENT; a permission or lock error on the old
    // stamp (an antivirus holding a just-written file, a stamp owned by
    // another user on a shared volume) must not turn the named refusal into
    // an unhandled crash after every asset is already in place. Leaving the
    // unremovable stamp is the lesser outcome: at worst a later "stale"
    // notice whose rebuild advice is still correct.
    //
    // 日本語
    // rmSync の `force` が握りつぶすのは ENOENT（ファイルが無い）だけ。古い刻印に対する権限エラーや
    // ロックエラー（書き込み直後のファイルをウイルス対策ソフトが掴んでいる、共有ボリューム上で
    // 刻印が別ユーザーの所有になっている等）で、名前付きの拒否処理が「すべての資産を配置し終えた後の
    // 未処理例外によるクラッシュ」に変わってはならない。消せない刻印を残す方がまだましな結果で、
    // 最悪でも後で「古い」と通知されるだけで、その「再ビルドせよ」という助言は依然として正しい。
    // 【補足】モックの意図: fs.rmSync を差し替え、刻印ファイルの削除だけ EACCES で失敗させる。
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(
      path.join(rootDir, 'packages/cli/src/commands/review/drive.ts'),
      later,
      later,
    );
    stubConsole();
    const stampPath = path.join(rootDir, 'dist', 'review-sources.sha256');
    vi.spyOn(fs, 'rmSync').mockImplementation((target, ...rest) => {
      if (String(target) === stampPath) {
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      }
      return realRmSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(existsSync(stampPath)).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not remove the stale source digest'),
    );
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('newer than'),
    );
  });

  it('does not stamp a tree with no review sources', () => {
    // The zero-files branch of the digest: with nothing to hash there is no
    // digest to attest. The stamping cases pin the other side of the guard —
    // that a tree WITH sources is stamped — and this pins the side that
    // fires, so a guard that never fired would certify the empty-set digest
    // of a bundle nothing digested was built from.
    //
    // 日本語
    // ダイジェストの「対象ファイル 0 件」の分岐。ハッシュするものが無ければ、証明すべき
    // ダイジェストも無い。刻印するケースのテストはガードの反対側（ソースがあれば刻印する）を
    // 固定しており、このテストはガードが発動する側を固定する。発動しないガードだと、何も
    // ダイジェストしていないバンドルに対して空集合のダイジェストを証明してしまう。
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    // 拒否するときは必ず既存の刻印を先に消す。それを確認するため、事前に偽の刻印を置いておく。
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(reviewSourceDigestForBuild(rootDir).digest).toBeUndefined();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('refuses by the newest source, not the last one walked', () => {
    // `newest` must track the largest mtimeMs. The newest file sits in the
    // MIDDLE of the sort order, where both a keep-first and a keep-last
    // comparison miss it; either would see only an older file and certify a
    // bundle the newest source may not describe.
    //
    // 日本語
    // `newest` は最大の mtimeMs を追跡しなければならない。最新ファイルをソート順の「真ん中」に
    // 置くことで、「最初のものを保持」「最後のものを保持」のどちらの誤った比較でも見逃すようにする。
    // どちらの誤りでも古いファイルしか見えず、最新ソースを反映していないかもしれないバンドルを
    // 証明してしまう。
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    for (const name of ['a-older.ts', 'm-newest.ts', 'z-older.ts']) {
      writeFile(
        rootDir,
        `packages/cli/src/commands/review/${name}`,
        `export const ${name[0]} = 1;\n`,
      );
    }
    const earlier = new Date(Date.now() - 3_600_000);
    for (const name of ['a-older.ts', 'z-older.ts']) {
      utimesSync(
        path.join(rootDir, 'packages/cli/src/commands/review', name),
        earlier,
        earlier,
      );
    }
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(
      path.join(rootDir, 'packages/cli/src/commands/review/m-newest.ts'),
      later,
      later,
    );
    // The field directly, not only its consequence: keep-first and keep-last
    // mutants stamp by an older file here — the no-stamp assertion below is
    // what catches them. The complementary class tracks the right mtime but
    // attributes it to the wrong path: it still refuses, by the wrong file,
    // and only this field assertion catches it.
    //
    // 日本語
    // 結果だけでなく、フィールド自体も直接検証する。「最初/最後を保持」のミューテーションはここで
    // 古いファイルを基準に刻印してしまい、それは下の「刻印が無い」アサーションで検出される。
    // 補完的な種類の誤り（正しい mtime を追跡しているが、それを別のファイルパスに紐付ける）は
    // 拒否はするが理由のファイルが間違っており、それを検出できるのはこのフィールドのアサーションだけ。
    expect(reviewSourceDigestForBuild(rootDir).newest?.file).toBe(
      path.join(rootDir, 'packages/cli/src/commands/review/m-newest.ts'),
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when the review sources cannot be read', () => {
    // The stamp is the copier's last step, so throwing here would fail a build
    // whose every asset is already in place. A missing stamp is `unmeasured`,
    // which the runtime check already accepts.
    // 刻印はコピー処理の最後の手順なので、ここで例外を投げると、すべての資産が配置済みのビルドを
    // 失敗させてしまう。刻印が無いことは「測定不能」であり、実行時チェックはそれを既に受け入れている。
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    // The bundle LAST, so the sources are strictly older: the stamp's absence
    // is then attributable only to the error refusal, where a bundle written
    // first lets the mtime gate mask a skip-and-continue mutant.
    // バンドルを「最後に」書くので、ソースの方が確実に古い。したがって刻印が無い理由は
    // 読み取りエラーによる拒否だけに帰せられる。バンドルを先に書くと mtime による拒否が働き、
    // 「エラーのファイルを飛ばして続行する」ミューテーションを覆い隠してしまう。
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    // 拒否するときは必ず既存の刻印を先に消す。それを確認するため、事前に偽の刻印を置いておく。
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();
    // The file vanishes between the walk that listed it and the read that
    // hashes it — a concurrent checkout, mid-build.
    // 走査で一覧に載った後、ハッシュのために読む前にファイルが消える状況を再現する
    // （ビルド途中に別の操作で checkout された場合など）。
    // 【補足】モックの意図: drive.ts の読み取りだけ ENOENT を投げ、他は本物の readFileSync に委譲する。
    vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...rest) => {
      if (String(target).endsWith('drive.ts')) {
        throw Object.assign(new Error('ENOENT: vanished mid-build'), {
          code: 'ENOENT',
        });
      }
      return realReadFileSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when a source directory cannot be listed', () => {
    // The directory-level twin of the case above: the walk throws instead of
    // silently hashing the survivors, and the refusal must stay a refusal —
    // never a failed bundle with every asset already in place.
    // 上のケースのディレクトリ版。走査は生き残ったファイルだけを黙ってハッシュせずに例外を投げ、
    // その拒否は拒否のままでなければならない。資産がすべて配置済みなのにバンドルを失敗させてはならない。
    // 【補足】モックの意図: lib/ ディレクトリの readdirSync だけ EACCES（権限なし）にする。
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/lib/ledger.ts',
      'export const ledger = 1;\n',
    );
    // The bundle LAST, so the stamp's absence is attributable only to the
    // error refusal, not the mtime gate (see the unreadable-file twin).
    // バンドルを最後に書くので、刻印が無い理由は mtime 判定ではなくエラーによる拒否だけに帰せられる
    // （読めないファイルの対になるテストを参照）。
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    // 拒否するときは必ず既存の刻印を先に消す。それを確認するため、事前に偽の刻印を置いておく。
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();
    const libDir = path.join(rootDir, 'packages/cli/src/commands/review/lib');
    vi.spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
      if (String(target) === libDir) {
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      }
      return realReaddirSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when a directory vanishes mid-walk', () => {
    // The parent walk listed this as a directory a moment ago; now both the
    // listing and the stat fail. Skipping it would stamp a digest over the
    // survivors, and every review after the tree settles would report stale
    // against a byte-correct bundle — so the walk refuses instead, and the
    // refusal must stay never-fatal.
    //
    // 日本語
    // 親ディレクトリの走査では一瞬前にディレクトリとして一覧に載ったのに、今は一覧取得も stat も
    // 失敗する。これを飛ばすと生き残ったファイルだけのダイジェストを刻印してしまい、ツリーが落ち着いた
    // 後の review はすべて、バイト単位で正しいバンドルを「古い」と報告することになる。だから走査は
    // 拒否し、その拒否は決してビルドを失敗させてはならない。
    // 【補足】モックの意図: lib/ に対する readdirSync と statSync の両方で ENOENT を投げる。
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/lib/ledger.ts',
      'export const ledger = 1;\n',
    );
    // The bundle LAST so the mtime gate cannot mask a skip-and-continue
    // mutant digesting the survivors.
    // バンドルを最後に書くので、生き残ったファイルだけをダイジェストする「飛ばして続行」の
    // ミューテーションを mtime 判定が覆い隠すことはない。
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    // 拒否するときは必ず既存の刻印を先に消す。それを確認するため、事前に偽の刻印を置いておく。
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();
    const libDir = path.join(rootDir, 'packages/cli/src/commands/review/lib');
    const vanished = Object.assign(new Error('ENOENT: vanished mid-build'), {
      code: 'ENOENT',
    });
    vi.spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
      if (String(target) === libDir) throw vanished;
      return realReaddirSync(target, ...rest);
    });
    vi.spyOn(fs, 'statSync').mockImplementation((target, ...rest) => {
      if (String(target) === libDir) throw vanished;
      return realStatSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when a digest root cannot be measured', () => {
    // Root-level twin of the unlistable-directory case, for the failure the
    // `listed` flag cannot cover: both the listing and the stat fail with a
    // non-ENOENT error (an ancestor transiently without search permission).
    // Skipping the root would stamp a digest over the surviving roots — the
    // runtime twin (`sourceFilesUnder`) marks the same case incomplete, so a
    // skip here is a parity gap that would accuse a byte-for-byte correct
    // bundle once the tree becomes readable again. `review.ts` is the
    // survivor OUTSIDE the failing root: without it a skip mutant finds one
    // file fewer and the partial digest is harder to tell from a refusal.
    //
    // 日本語
    // ディレクトリが一覧できないケースのルート版で、`listed` フラグでは扱えない失敗を対象とする。
    // 一覧取得と stat の両方が ENOENT 以外のエラーで失敗する（祖先ディレクトリが一時的に検索権限を
    // 失っている等）。ルートを飛ばすと残りのルートだけのダイジェストを刻印してしまう。実行時側の
    // 対応関数（`sourceFilesUnder`）は同じ状況を「不完全」と扱うので、ここで飛ばすと両者の挙動が
    // ずれ、ツリーが再び読めるようになった後にバイト単位で正しいバンドルを「古い」と責めてしまう。
    // `review.ts` は失敗するルートの「外側」で生き残るファイル。これが無いと、飛ばすミューテーションは
    // ファイルが 1 つ少ないだけになり、部分的なダイジェストを拒否と区別しにくくなる。
    // 【補足】ダイジェストの「ルート」とは走査を始める起点ディレクトリ（ここでは commands/review）。
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(rootDir, 'packages/cli/src/commands/review.ts', 'registers\n');
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    // 拒否するときは必ず既存の刻印を先に消す。それを確認するため、事前に偽の刻印を置いておく。
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();
    const reviewDir = path.join(rootDir, 'packages/cli/src/commands/review');
    const denied = Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    });
    vi.spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
      if (String(target) === reviewDir) throw denied;
      return realReaddirSync(target, ...rest);
    });
    vi.spyOn(fs, 'statSync').mockImplementation((target, ...rest) => {
      if (String(target) === reviewDir) throw denied;
      return realStatSync(target, ...rest);
    });

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not stamp when there is no bundle to attest', () => {
    // The stamp attests to a bundle; without `dist/cli.js` there is nothing
    // to attest. An orphan digest beside a later-built bundle would report
    // stale against sources that bundle may describe perfectly, instead of
    // the honest 'could not check'.
    // 刻印はバンドルを証明するものなので、`dist/cli.js` が無ければ証明する対象が無い。後から
    // ビルドされたバンドルの横に孤立したダイジェストが残っていると、そのバンドルが完全に反映して
    // いるかもしれないソースに対して「古い」と報告してしまう。本来は正直に「確認できない」とすべき。
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    // Every refusal removes an existing stamp first; pre-seed one to pin that.
    // 拒否するときは必ず既存の刻印を先に消す。それを確認するため、事前に偽の刻印を置いておく。
    writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
    stubConsole();

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  it('does not fail the bundle when the stamp cannot be written', () => {
    // The final write sits under the same never-fatal contract as the digest
    // walk: a stray directory occupying the stamp path makes writeFileSync
    // throw EISDIR after every asset is already in place.
    // 最後の書き込みも、ダイジェスト走査と同じ「決して致命的にしない」契約の下にある。刻印のパスに
    // 紛れ込んだディレクトリがあると、すべての資産を配置した後に writeFileSync が EISDIR を投げる。
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/review/drive.ts',
      'export const drive = 1;\n',
    );
    writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
    mkdirSync(path.join(rootDir, 'dist', 'review-sources.sha256'), {
      recursive: true,
    });
    stubConsole();

    expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
    expect(
      existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
    ).toBe(false);
  });

  // chmod is the only lever this case has: on Windows it is a no-op, and
  // root with its DAC capabilities reads through it, so the branch under
  // test is unreachable there. The case skips rather than running into the
  // other branch — a readable tree, stamped as usual — and failing red
  // against the no-stamp assertion.
  //
  // 日本語
  // このケースで使える手段は chmod だけ。Windows では chmod は何もせず、root は DAC 権限
  // （ファイル権限を無視できる特権）で読めてしまうので、テスト対象の分岐に到達できない。その場合は
  // もう一方の分岐（読めるツリーなので通常どおり刻印）に入って「刻印が無い」アサーションで失敗する
  // のではなく、スキップする。
  // 【補足】it.skipIf(条件) は vitest の機能で、条件が真ならそのテストをスキップする。
  // arePermissionBitsEnforced() は packages/cli/src/test-utils/permission-bits.js の判定関数。
  it.skipIf(!arePermissionBitsEnforced())(
    'refuses when a digest root exists but cannot be listed',
    () => {
      // The root-level arm of the unlistable-directory refusal: with the
      // ROOT itself unreadable, skipping it would stamp a partial digest as
      // the truth, and every review after the tree becomes readable would
      // report stale against a bundle the full sources do not describe.
      // `review.ts` is the survivor OUTSIDE the unreadable root: without it
      // a skip-and-continue mutant finds zero files, refuses for the
      // no-sources reason, and passes this test anyway.
      //
      // 日本語
      // 一覧できないディレクトリに対する拒否の「ルート」版。ルート自体が読めないときにそれを飛ばすと、
      // 部分的なダイジェストを正解として刻印してしまい、ツリーが読めるようになった後の review はすべて、
      // 完全なソースを反映していないバンドルに対して「古い」と報告する。
      // `review.ts` は読めないルートの外側で生き残るファイル。これが無いと「飛ばして続行」の
      // ミューテーションは 0 件のファイルしか見つけず、「ソースが無い」という別の理由で拒否して、
      // このテストをすり抜けてしまう。
      // 【補足】fs.chmodSync(reviewDir, 0o000) で実際に権限を外し、finally で必ず戻す
      // （戻さないと afterEach の一時ディレクトリ削除が失敗するため）。
      const rootDir = createFixtureRoot();
      writeFile(
        rootDir,
        'packages/cli/src/commands/review/drive.ts',
        'export const drive = 1;\n',
      );
      writeFile(rootDir, 'packages/cli/src/commands/review.ts', 'registers\n');
      writeFile(rootDir, 'dist/cli.js', 'the bundle\n');
      // Every refusal removes an existing stamp first; pre-seed one to pin that.
      // 拒否するときは必ず既存の刻印を先に消す。それを確認するため、事前に偽の刻印を置いておく。
      writeFile(rootDir, 'dist/review-sources.sha256', 'a'.repeat(64));
      const reviewDir = path.join(rootDir, 'packages/cli/src/commands/review');
      stubConsole();
      fs.chmodSync(reviewDir, 0o000);
      try {
        expect(() => copyBundleAssets({ root: rootDir })).not.toThrow();
        expect(
          existsSync(path.join(rootDir, 'dist', 'review-sources.sha256')),
        ).toBe(false);
      } finally {
        fs.chmodSync(reviewDir, 0o755);
      }
    },
  );

  // 【補足】ここからは資産のコピーとパッケージ準備（preparePackage）のテスト。
  // `qwen extensions new` が雛形として使う拡張機能のサンプル（agent, commands, context,
  // mcp-server, skills）が dist/examples にコピーされること。サンプル内の *.test.js も
  // 雛形の一部として残す（スキルの scripts とは扱いが違う点に注意）。
  it('copies extension examples into the bundled runtime dist', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/cli/src/commands/extensions/examples/mcp-server/keep.test.js',
      'console.log("example test fixture");\n',
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(readdirSync(path.join(rootDir, 'dist', 'examples')).sort()).toEqual([
      'agent',
      'commands',
      'context',
      'mcp-server',
      'skills',
    ]);
    expect(
      existsSync(
        path.join(rootDir, 'dist', 'examples', 'mcp-server', 'package.json'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(rootDir, 'dist', 'examples', 'mcp-server', 'keep.test.js'),
      ),
    ).toBe(true);
  });

  // 【補足】会話履歴を HTML に書き出す機能のレンダラー（JS と CSS）が dist/ にコピーされ、
  // preparePackage が生成する dist/package.json の files（npm に含めるファイル一覧）に
  // それらや execution-worker.js、mem0、generated-ui が載ること。
  it('copies the HTML export renderer into the published package', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    writeFile(
      rootDir,
      'packages/web-templates/src/export-html/dist/export-transcript-document.js',
      'window.QwenExportRenderer = true;',
    );
    writeFile(
      rootDir,
      'packages/web-templates/src/export-html/dist/export-transcript-document.css',
      'body{color:red}',
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });
    createOpenTuiArtifacts(rootDir);
    preparePackage({ rootDir, requireNativeAudioCapture: false });

    expect(
      readFileSync(
        path.join(rootDir, 'dist', 'export-transcript-document.js'),
        'utf8',
      ),
    ).toBe('window.QwenExportRenderer = true;');
    expect(
      readFileSync(
        path.join(rootDir, 'dist', 'export-transcript-document.css'),
        'utf8',
      ),
    ).toBe('body{color:red}');
    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.files).toContain('export-transcript-document.js');
    expect(distPackageJson.files).toContain('export-transcript-document.css');
    expect(distPackageJson.files).toContain('execution-worker.js');
    expect(distPackageJson.files).toContain('mem0');
    expect(distPackageJson.files).toContain('generated-ui');
  });

  it('names the missing stylesheet when only the renderer JS was built', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/web-templates/src/export-html/dist/export-transcript-document.js',
      'window.QwenExportRenderer = true;',
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    const warning = console.warn.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes('HTML export renderer assets'));
    // The reachable way into that branch with the JS present is a stale
    // web-templates build, so the warning has to name the CSS that is actually
    // missing rather than send the operator looking for a JS file that exists.
    // JS があるのにこの分岐に入る現実的な経路は web-templates の古いビルドなので、警告は
    // 実際に欠けている CSS を名指ししなければならない。存在する JS ファイルを運用者に探させてはいけない。
    expect(warning).toContain(
      path.join(
        rootDir,
        'packages',
        'web-templates',
        'src',
        'export-html',
        'dist',
        'export-transcript-document.css',
      ),
    );
    expect(warning).not.toContain('export-transcript-document.js');
    // All-or-nothing stays: prepare-package.js requires both artifacts, so the
    // renderer JS that *was* found must not be half-published into dist/.
    // 「全部か無しか」は維持する。prepare-package.js は両方の成果物を必須とするので、見つかった
    // レンダラーの JS だけを dist/ に中途半端に公開してはならない。
    expect(
      existsSync(path.join(rootDir, 'dist', 'export-transcript-document.js')),
    ).toBe(false);
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す vitest の機能（JUnit 5 の
  // @ParameterizedTest に相当）。%s にそれぞれの値が入る。
  // ここでは公開パッケージに必須の成果物を 1 つずつ削除し、preparePackage が失敗することを確認する。
  // これらのファイルが欠けた npm パッケージを公開すると、利用者の環境で実行時エラーになるため。
  it.each([
    'execution-worker.js',
    'mem0/main.js',
    'mem0/write-confirmation.js',
    'generated-ui/main.js',
    'generated-ui/app.html',
    'generated-ui/skills/generated-ui/SKILL.md',
    'generated-ui/THIRD_PARTY_NOTICES.txt',
    'sandboxBwrapRelay.js',
    'sandboxLandlockRelay.js',
    'sandboxFileWorker.js',
    'export-transcript-document.css',
  ])('fails packaging when the published %s is missing', (missingArtifact) => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    rmSync(path.join(rootDir, 'dist', missingArtifact));
    stubConsole();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // verifyBundleArtifacts reports with console.error + process.exit(1), not a
    // throw, so the exit has to become one to keep the rest of the suite alive.
    // verifyBundleArtifacts は例外ではなく console.error + process.exit(1) で失敗を報告する。
    // 本当に終了するとテスト全体が止まるので、exit を例外に置き換えて残りのテストを生かす。
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit(1)');
    });

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow('process.exit(1)');
    expect(exit).toHaveBeenCalledWith(1);
    // verifyBundleArtifacts builds `requiredPath` with path.join, so on Windows
    // the reported message carries `\`. The two multi-segment entries above
    // (`mem0/main.js`, `mem0/write-confirmation.js`) are spelled with `/`, so
    // normalise the separator before matching; otherwise they pass on POSIX and
    // go red in the test_windows lane (which runs test:scripts).
    // verifyBundleArtifacts は `requiredPath` を path.join で組み立てるので、Windows では報告される
    // メッセージに `\` が入る。上の複数階層のエントリー（`mem0/main.js`, `mem0/write-confirmation.js`）は
    // `/` で書いているため、比較前に区切り文字を正規化する。そうしないと POSIX では成功し、
    // test:scripts を実行する test_windows の CI レーンで失敗する。
    expect(
      console.error.mock.calls.some(([message]) =>
        reportsMissingArtifact(message, missingArtifact),
      ),
    ).toBe(true);
  });

  // 【補足】上の正規化ヘルパー reportsMissingArtifact 自体のテスト。POSIX 上でも
  // path.win32 を使って Windows 形式（`D:\publish\dist\mem0\main.js`）のメッセージを作り、
  // 正しく一致判定できることを確認する。Windows の CI を待たずに区切り文字の問題を検出できる。
  it.each(['mem0/main.js', 'mem0/write-confirmation.js'])(
    'recognizes a Windows missing-artifact error for %s',
    (missingArtifact) => {
      const message =
        'Error: Required package artifact not found: ' +
        path.win32.join('D:\\publish\\dist', ...missingArtifact.split('/'));
      expect(reportsMissingArtifact(message, missingArtifact, path.win32)).toBe(
        true,
      );
    },
  );

  // 【補足】コピー時は警告で済ませた PWA ファイル（manifest / sw.js）も、公開パッケージでは
  // 必須として扱い、欠けていれば preparePackage が process.exit(1) で失敗することを確認する。
  it.each(['manifest.webmanifest', 'sw.js'])(
    'rejects a published shell missing %s',
    (file) => {
      const rootDir = createFixtureRoot();
      createBundleArtifacts(rootDir);
      rmSync(path.join(rootDir, 'dist', 'web-shell', file));
      stubConsole();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      // verifyBundleArtifacts reports with console.error + process.exit(1), not a
      // throw, so the exit has to become one to keep the rest of the suite alive.
      // verifyBundleArtifacts は例外ではなく console.error + process.exit(1) で失敗を報告する。
      // 本当に終了するとテスト全体が止まるので、exit を例外に置き換えて残りのテストを生かす。
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit(1)');
      });

      expect(() =>
        preparePackage({ rootDir, requireNativeAudioCapture: false }),
      ).toThrow('process.exit(1)');
      expect(exit).toHaveBeenCalledWith(1);
      expect(
        console.error.mock.calls
          .map(([message]) => String(message))
          .some(
            (message) =>
              message.includes('Required package artifact not found') &&
              message.includes(file),
          ),
      ).toBe(true);
    },
  );

  // 【補足】packages/core に同梱されるスキル（SKILL.md と references/ 配下）が、
  // (1) バンドル版 CLI の dist/bundled と、(2) core パッケージ単体の dist/src/skills/bundled の
  // 両方にコピーされること。前者は copyBundleAssets、後者は copyFiles の担当。
  it('copies bundled skill references to both CLI and core distributions', () => {
    const rootDir = createFixtureRoot();
    const coreDir = path.join(rootDir, 'packages', 'core');
    const resources = [
      'SKILL.md',
      'references/macos.md',
      'references/windows-linux.md',
    ];
    for (const resource of resources) {
      writeFile(
        rootDir,
        `packages/core/src/skills/bundled/fixture-skill/${resource}`,
        resource,
      );
    }
    stubConsole();
    copyBundleAssets({ root: rootDir });
    copyFiles({ root: coreDir });
    for (const resource of resources) {
      expect(
        readFileSync(
          path.join(rootDir, 'dist/bundled/fixture-skill', resource),
          'utf8',
        ),
      ).toBe(resource);
      expect(
        readFileSync(
          path.join(coreDir, 'dist/src/skills/bundled/fixture-skill', resource),
          'utf8',
        ),
      ).toBe(resource);
    }
  });

  // 【補足】同梱スキルのコピー時のフィルタリングを検証する:
  //   - 残す: scripts/ の実行用 JS、フォント等のデータ（font-test-regular.woff2 は名前に
  //     "test" を含むがテストファイルではない）、references/ の Markdown
  //   - 除外: *.test.js / *.test.d.ts / *.test.js.map / *.spec.tsx（テスト関連）、
  //     DESIGN.md（開発者向け設計メモ）、.DS_Store（macOS のゴミファイル）
  //   - 以前のビルドで dist に残ったテストファイル（stale.test.js）も消える
  // テストやメモを公開パッケージに含めると、サイズが増え、利用者に無関係なファイルが露出するため。
  it('copies bundled skill scripts and references into the runtime dist', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/SKILL.md',
      '---\nname: dataviz\ndescription: Chart guidance\n---\nBody\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/validate_palette.js',
      'console.log("ok");\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/validate_palette.test.js',
      'import { it } from "vitest";\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/validate_palette.test.d.ts',
      'export {};\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/validate_palette.test.js.map',
      '{}\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/chart.spec.tsx',
      'export {};\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/scripts/font-test-regular.woff2',
      'font\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/references/palette.md',
      '# Palette\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/DESIGN.md',
      '# Design notes\n',
    );
    writeFile(rootDir, 'dist/bundled/dataviz/scripts/stale.test.js', 'stale\n');
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/dataviz/.DS_Store',
      'finder droppings\n',
    );
    stubConsole();

    copyBundleAssets({ root: rootDir });

    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'validate_palette.js',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'validate_palette.test.js',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'validate_palette.test.d.ts',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'validate_palette.test.js.map',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'chart.spec.tsx',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'stale.test.js',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'scripts',
          'font-test-regular.woff2',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'bundled',
          'dataviz',
          'references',
          'palette.md',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(path.join(rootDir, 'dist', 'bundled', 'dataviz', 'DESIGN.md')),
    ).toBe(false);
    // The copier's `.DS_Store` skip, pinned by the copier's own output: the
    // boundary test in review-source-digest models the skip, so only this
    // execution catches a copier that lost it.
    // コピー処理の `.DS_Store` 除外を、コピー処理自身の出力で固定する。review-source-digest の
    // 境界テストはこの除外を「模倣」しているだけなので、除外を失ったコピー処理を検出できるのは
    // 実際に実行するこのテストだけである。
    expect(
      existsSync(path.join(rootDir, 'dist', 'bundled', 'dataviz', '.DS_Store')),
    ).toBe(false);
  });

  // 【補足】copyFiles（パッケージ単体の dist/src へのコピー）でも、同梱スキル配下の DESIGN.md は
  // 除外すること。ただし除外はスキル配下に限定され、無関係な場所（src/notes/DESIGN.md）の
  // DESIGN.md は通常どおりコピーされる（除外範囲が広すぎないことの確認）。
  it('keeps bundled-skill DESIGN.md out of the per-package dist/src copy', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/review/SKILL.md',
      '---\nname: review\ndescription: Review changes\n---\nBody\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/review/DESIGN.md',
      '# Design notes\n',
    );
    writeFile(rootDir, 'packages/core/src/notes/DESIGN.md', '# Keep\n');
    stubConsole();

    copyFiles({ root: path.join(rootDir, 'packages', 'core') });

    const distSrc = path.join(rootDir, 'packages', 'core', 'dist', 'src');
    expect(
      existsSync(path.join(distSrc, 'skills', 'bundled', 'review', 'SKILL.md')),
    ).toBe(true);
    expect(
      existsSync(
        path.join(distSrc, 'skills', 'bundled', 'review', 'DESIGN.md'),
      ),
    ).toBe(false);
    expect(existsSync(path.join(distSrc, 'notes', 'DESIGN.md'))).toBe(true);
  });

  // 【補足】preparePackage が生成する dist/package.json の基本形を確認する:
  //   - files に examples を含む、private ではない（npm 公開可能）
  //   - bundledDependencies は無い（audio-capture は同梱せず optionalDependencies として扱う）
  //   - optionalDependencies に audio-capture（ルートと同じバージョン）、Bun 関連、sharp を含む
  //   - sharp のバージョンは packages/core/node_modules にある実際のインストール版（0.35.4）
  it('includes extension examples in the prepared dist package', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    const rootPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'package.json'), 'utf8'),
    );

    expect(distPackageJson.files).toContain('examples');
    expect(distPackageJson.private).not.toBe(true);
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(distPackageJson.optionalDependencies).toMatchObject({
      '@qwen-code/audio-capture': rootPackageJson.version,
      ...NPM_BUN_OPTIONAL_DEPENDENCIES,
    });

    expect(distPackageJson.optionalDependencies.sharp).toBe('0.35.4');
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(rootDir, 'dist', 'examples', 'mcp-server', 'package.json'),
      ),
    ).toBe(true);
  });

  // 【補足】packages/core/node_modules に sharp が無い場合は、ルートの node_modules に
  // 巻き上げ（hoist）られた sharp（0.35.3）のバージョンを使うこと。
  // pnpm/npm はインストール構成によって依存を親の node_modules に置くことがあるため。
  it('falls back to the hoisted sharp when core has no nested copy', () => {
    const rootDir = createFixtureRoot();
    rmSync(path.join(rootDir, 'packages/core/node_modules'), {
      recursive: true,
      force: true,
    });
    writeFile(
      rootDir,
      'packages/core/package.json',
      JSON.stringify(
        {
          name: '@qwen-code/qwen-code-core',
          version: '0.17.0',
          dependencies: {
            sharp: '^0.35.0',
          },
        },
        null,
        2,
      ),
    );
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.optionalDependencies.sharp).toBe('0.35.3');
  });

  // 【補足】端末エミュレーション用ネイティブモジュール @lydell/node-pty（プラットフォーム別に
  // 複数パッケージがある）の固定バージョン（pin）を、公開パッケージでもすべて core の
  // package.json から引き継ぐこと。本物の core manifest からパッケージ名一覧を取り、
  // バージョンだけテスト用の値に置き換えて、その値がそのまま出力されるかを見る。
  it('derives every published node-pty pin from the core manifest', () => {
    const rootDir = createFixtureRoot();
    const corePath = path.join(rootDir, 'packages/core/package.json');
    const core = JSON.parse(readFileSync(corePath, 'utf8'));
    const pins = Object.fromEntries(
      Object.entries(
        JSON.parse(
          readFileSync(
            new URL('../../packages/core/package.json', import.meta.url),
            'utf8',
          ),
        ).optionalDependencies,
      )
        .filter(([name]) => name.startsWith('@lydell/node-pty'))
        .map(([name]) => [name, '1.2.0-test-pin']),
    );
    // The pin *count* is owned by conpty-host.test.ts as a deliberate human
    // re-check tripwire; here a non-empty guard keeps `toEqual(pins)` honest
    // without duplicating a number that fails before the code under test runs.
    // pin の「個数」は conpty-host.test.ts が、人による再確認を促す意図的な仕掛け（tripwire）として
    // 管理している。ここでは「空でない」ことだけを確認して `toEqual(pins)` が空同士の一致で
    // 素通りしないようにし、テスト対象のコードを実行する前に失敗するような数値の重複は避ける。
    expect(Object.keys(pins).length).toBeGreaterThan(0);
    core.optionalDependencies = pins;
    writeFileSync(corePath, JSON.stringify(core));
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const published = JSON.parse(
      readFileSync(path.join(rootDir, 'dist/package.json'), 'utf8'),
    );
    expect(
      Object.fromEntries(
        Object.entries(published.optionalDependencies).filter(([name]) =>
          name.startsWith('@lydell/node-pty'),
        ),
      ),
    ).toEqual(pins);
  });

  // 【補足】実際にインストールされている sharp（0.35.4）が、core の package.json が宣言する
  // 範囲（^0.34.0）を満たさない場合は例外で失敗すること。宣言と異なるバージョンを公開パッケージに
  // 固定してしまうのを防ぐ。
  it('rejects a locked sharp version outside the core declaration', () => {
    const rootDir = createFixtureRoot();
    writeFile(
      rootDir,
      'packages/core/package.json',
      JSON.stringify({ dependencies: { sharp: '^0.34.0' } }),
    );
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow(/installed 0\.35\.4, packages\/core declares \^0\.34\.0/);
  });

  // 【補足】OpenTUI（端末 UI ライブラリ）のネイティブ資産の扱い。npm 配布では files に
  // 共通資産と npm 対象プラットフォーム（NPM_OPENTUI_NATIVE_ASSETS）の資産を個別に列挙し、
  // opentui-assets ディレクトリ全体や Windows 用 DLL（core-win32-x64）は含めない。
  // ただし dist/ 上の Windows 用ファイル自体は消さない（ホストでのデスクトップ用ビルドで使うため）。
  // scripts（install フック等）が無いことも確認する。
  it('publishes a complete POSIX asset tree and leaves host-only dist assets intact', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    const windowsAsset =
      'dist/opentui-assets/@opentui/core-win32-x64/opentui.dll';
    writeFile(rootDir, windowsAsset, 'windows-host-library');
    preparePackage({ rootDir, requireNativeAudioCapture: false });
    const published = JSON.parse(
      readFileSync(path.join(rootDir, 'dist/package.json'), 'utf8'),
    );
    expect(published.files).toEqual(
      expect.arrayContaining([
        'opentui-assets/@opentui/core',
        'opentui-assets/web-tree-sitter',
        ...Object.keys(NPM_OPENTUI_NATIVE_ASSETS).map(
          (name) => `opentui-assets/${name}`,
        ),
      ]),
    );
    expect(published.files).not.toContain('opentui-assets');
    expect(published.files).not.toContain(
      'opentui-assets/@opentui/core-win32-x64',
    );
    expect(readFileSync(path.join(rootDir, windowsAsset), 'utf8')).toBe(
      'windows-host-library',
    );
    expect(published.scripts).toBeUndefined();
  });

  it.each([
    ...OPENTUI_COMMON_ASSETS,
    ...Object.entries(NPM_OPENTUI_NATIVE_ASSETS).map(
      ([name, library]) => `${name}/${library}`,
    ),
  ])('rejects npm packaging without %s', (key) => {
    // 【補足】OpenTUI の必須資産を 1 つずつ削除し、npm 向けパッケージ準備が
    // そのファイル名を含むエラーで失敗することを確認する。
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    rmSync(path.join(rootDir, 'dist/opentui-assets', key));
    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: false }),
    ).toThrow(`Required npm OpenTUI asset not found: ${key}`);
  });

  // 【補足】npmDistribution: false（デスクトップアプリ等へ同梱するホスト用ビルド）では、
  // Bun 関連（@oven/*）の optionalDependencies を付けず、全プラットフォーム分の OpenTUI 資産も
  // 用意しない。ホスト用の資産（ここでは Windows 用 DLL）だけがそのまま残ることを確認する。
  it('prepares desktop metadata without universal assets or Bun dependencies', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    rmSync(path.join(rootDir, 'dist/opentui-assets'), { recursive: true });
    writeFile(
      rootDir,
      'dist/opentui-assets/@opentui/core-win32-x64/opentui.dll',
      'host-native',
    );
    preparePackage({
      rootDir,
      requireNativeAudioCapture: false,
      npmDistribution: false,
    });
    const published = JSON.parse(
      readFileSync(path.join(rootDir, 'dist/package.json'), 'utf8'),
    );
    expect(
      Object.keys(published.optionalDependencies).some((name) =>
        name.startsWith('@oven/'),
      ),
    ).toBe(false);
    expect(
      readFileSync(
        path.join(
          rootDir,
          'dist/opentui-assets/@opentui/core-win32-x64/opentui.dll',
        ),
        'utf8',
      ),
    ).toBe('host-native');
    expect(
      existsSync(
        path.join(rootDir, 'dist/opentui-assets/@opentui/core-linux-x64'),
      ),
    ).toBe(false);
  });

  // 【補足】VS Code 拡張（packages/vscode-ide-companion）の VSIX 作成前処理（prepackage.js と
  // copy-bundled-cli.js）を、本物のスクリプトのまま子プロセスで実行する統合テスト。
  // VSCODE_TARGET（対象プラットフォーム）と UNIVERSAL_BUILD（全プラットフォーム版か）の
  // 組み合わせごとに:
  //   - npm install 時のマニフェストに Bun 依存が無く、必要な optionalDependencies がある
  //   - universal なら --omit=optional、常に --omit=dev で install する
  //   - 特定ターゲット（darwin-x64, win32-x64）なら OpenTUI のネイティブ資産はそのターゲット分だけ
  //     コピーし、それ以外（未指定・未知のターゲット）なら全部コピーする
  //   - 既に dist/qwen-cli/node_modules にある依存は消さない
  // モックの意図: `--import` で先に読み込む preload スクリプトが child_process.spawnSync を
  // 差し替え、npm のビルド/インストールだけを偽装（呼び出し内容を calls.jsonl に記録）する。
  // 実際のダウンロードは発生しない。HOME や npm のキャッシュ先も一時ディレクトリに向ける。
  it.each([
    ['darwin-x64', false],
    ['win32-x64', false],
    ['', true],
    ['', false],
    ['unknown-x64', false],
  ])(
    'keeps VSIX metadata and copied assets scoped to target=%s universal=%s',
    (target, universal) => {
      const rootDir = createFixtureRoot();
      createBundleArtifacts(rootDir);
      const extension = 'packages/vscode-ide-companion';
      writeFile(rootDir, `${extension}/package.json`, '{"type":"module"}');
      for (const script of ['prepackage.js', 'copy-bundled-cli.js']) {
        writeFile(
          rootDir,
          `${extension}/scripts/${script}`,
          readFileSync(
            new URL(`../../${extension}/scripts/${script}`, import.meta.url),
            'utf8',
          ),
        );
      }
      writeFile(
        rootDir,
        'dist/opentui-assets/@opentui/core-win32-x64/opentui.dll',
        'windows-native',
      );
      writeFile(
        rootDir,
        `${extension}/dist/qwen-cli/node_modules/existing-runtime/index.js`,
        'keep-existing-dependency',
      );
      const preload = path.join(rootDir, 'prepackage-fixture.mjs');
      const callsFile = path.join(rootDir, 'calls.jsonl');
      const bundled = path.join(rootDir, extension, 'dist', 'qwen-cli');
      // Execute the real orchestration, metadata builder, and copy script.
      // Only npm build/install processes are replaced; no downloads occur.
      // 本物のオーケストレーション処理、メタデータ生成、コピースクリプトを実行する。
      // 置き換えるのは npm の build/install プロセスだけで、ダウンロードは発生しない。
      // 【補足】preload 内の処理: `node` コマンドは本物の Node で実行し、
      // `prepare:package` の呼び出しは preparePackage() を直接呼んで代用する。
      // syncBuiltinESMExports() は、CommonJS 側のオブジェクトに加えた差し替えを
      // ESM の名前付き import（import { spawnSync } ...）にも反映させるための Node の API。
      writeFileSync(
        preload,
        `
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { preparePackage } from ${JSON.stringify(new URL('../prepare-package.js', import.meta.url).href)};
const realSpawn = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options) => {
  if (command === 'node') {
    return realSpawn(process.execPath, args, { ...options, shell: false });
  }
  if (args.includes('prepare:package')) {
    preparePackage({
      rootDir: ${JSON.stringify(rootDir)},
      requireNativeAudioCapture: false,
      npmDistribution: !args.includes('--host-runtime'),
    });
  }
  const manifest = args.includes('install')
    ? JSON.parse(fs.readFileSync(${JSON.stringify(path.join(bundled, 'package.json'))}, 'utf8'))
    : undefined;
  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, manifest }) + '\\n');
  return { status: 0 };
};
syncBuiltinESMExports();
`,
      );
      const home = path.join(rootDir, 'home');
      mkdirSync(home);
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(preload).href,
          path.join(rootDir, extension, 'scripts', 'prepackage.js'),
        ],
        {
          cwd: rootDir,
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            QWEN_HOME: path.join(home, '.qwen'),
            npm_config_cache: path.join(rootDir, 'npm-cache'),
            npm_config_prefix: path.join(rootDir, 'npm-prefix'),
            NODE_OPTIONS: '',
            UNIVERSAL_BUILD: String(universal),
            VSCODE_TARGET: target,
          },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const calls = readFileSync(callsFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const install = calls.find(({ args }) => args.includes('install'));
      expect(
        Object.keys(install.manifest.optionalDependencies).some((name) =>
          name.startsWith('@oven/'),
        ),
      ).toBe(false);
      expect(install.manifest.optionalDependencies).toMatchObject({
        '@qwen-code/audio-capture': '0.17.0',
        '@teddyzhu/clipboard': '0.0.5',
        sharp: '0.35.4',
      });
      expect(install.args.includes('--omit=optional')).toBe(universal);
      expect(install.args).toContain('--omit=dev');
      const scope = 'opentui-assets/@opentui';
      const sourceEntries = readdirSync(
        path.join(rootDir, 'dist', scope),
      ).sort();
      const expectedEntries =
        target === 'darwin-x64' || target === 'win32-x64'
          ? ['core', `core-${target}`]
          : sourceEntries;
      expect(readdirSync(path.join(bundled, scope)).sort()).toEqual(
        expectedEntries,
      );
      expect(sourceEntries).toHaveLength(6);
      for (const key of OPENTUI_COMMON_ASSETS) {
        expect(
          readFileSync(path.join(bundled, 'opentui-assets', key), 'utf8'),
        ).toBe(key);
      }
      expect(
        readFileSync(
          path.join(bundled, 'node_modules/existing-runtime/index.js'),
          'utf8',
        ),
      ).toBe('keep-existing-dependency');
    },
  );

  // 【補足】ブラウザ操作用 MCP（chrome-devtools-mcp）や puppeteer-core、それ用の patch ファイル、
  // postinstall スクリプトを公開パッケージに含めないこと（依存も install フックも無し）。
  // パッケージ名を ['chrome', 'devtools', 'mcp'].join('-') のように分割して組み立てているのは、
  // 後述の「禁止文字列スキャン」にこのテストファイル自体が引っかからないようにするためと思われる【推測】。
  it('omits browser MCP install hooks and deps from the prepared dist package', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();
    const browserMcpPackageName = ['chrome', 'devtools', 'mcp'].join('-');
    const browserAutomationPackageName = ['puppeteer', 'core'].join('-');
    const installScriptFile = ['postinstall', 'js'].join('.');
    const browserMcpPatchFile = `${browserMcpPackageName}+1.4.0.patch`;

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distDir = path.join(rootDir, 'dist');
    const distPackageJson = JSON.parse(
      readFileSync(path.join(distDir, 'package.json'), 'utf8'),
    );

    expect(distPackageJson.files).not.toEqual(
      expect.arrayContaining(['patches', installScriptFile]),
    );
    expect(distPackageJson.scripts).toBeUndefined();
    expect(distPackageJson.dependencies).toEqual({});
    expect(distPackageJson.optionalDependencies).not.toHaveProperty(
      browserMcpPackageName,
    );
    expect(distPackageJson.optionalDependencies).not.toHaveProperty(
      browserAutomationPackageName,
    );
    expect(existsSync(path.join(distDir, installScriptFile))).toBe(false);
    expect(existsSync(path.join(distDir, 'patches'))).toBe(false);
    expect(existsSync(path.join(distDir, 'patches', browserMcpPatchFile))).toBe(
      false,
    );
  });

  // 【補足】準備した dist/ 内のファイルに、セキュリティスキャナーが反応しやすい文字列
  // （chrome-devtools-mcp。大文字小文字を問わない）が含まれていたら失敗すること。
  // SVG のような資産やソースマップ（.map）の中まで検査し、エラーにはファイルの相対パスを含める。
  it.each([
    ['dist/web-shell/assets/icon.svg', '<svg>chrome-devtools-mcp</svg>\n'],
    ['dist/chunks/server.js.map', '{"sources":["Chrome-Devtools-MCP"]}\n'],
  ])(
    'fails packaging when prepared dist contains scanner-sensitive literals in %s',
    (packagePath, contents) => {
      const rootDir = createFixtureRoot();
      createBundleArtifacts(rootDir);
      const browserMcpPackageName = ['chrome', 'devtools', 'mcp'].join('-');
      writeFile(rootDir, packagePath, contents);
      stubConsole();

      const expectedPath = path.relative(
        path.join(rootDir, 'dist'),
        path.join(rootDir, packagePath),
      );

      expect(() =>
        preparePackage({ rootDir, requireNativeAudioCapture: false }),
      ).toThrow(
        `Prepared package contains forbidden string "${browserMcpPackageName}" in ${expectedPath}`,
      );
    },
  );

  // 【補足】展開後サイズの上限（maxPackageUnpackedBytes）の検査。同じ構成で上限 50,000 バイトなら
  // 成功し、64 KiB のファイルを足した別の fixture では上限超過エラーになること。
  it('fails packaging when prepared dist exceeds the unpacked size budget', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({
      rootDir,
      requireNativeAudioCapture: false,
      maxPackageUnpackedBytes: 50_000,
    });

    const oversizedRootDir = createFixtureRoot();
    createBundleArtifacts(oversizedRootDir);
    writeFile(oversizedRootDir, 'dist/chunks/large.js', 'x'.repeat(64 * 1024));

    expect(() =>
      preparePackage({
        rootDir: oversizedRootDir,
        requireNativeAudioCapture: false,
        maxPackageUnpackedBytes: 50_000,
      }),
    ).toThrow(/Prepared package unpacked size \d+ bytes exceeds 50000 bytes/);
  });

  // 【補足】上限を指定しないときのデフォルトが 160 MiB（167772160 バイト）であることの確認。
  // truncateSync でファイルサイズだけを伸ばす（中身はゼロ埋めの疎ファイル）ので、実際に
  // 大量のデータを書かずに 159 MiB → 成功、160 MiB（＋他のファイル）→ 失敗を検証できる。
  it('enforces a 160 MiB default unpacked size budget', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    writeFile(rootDir, 'dist/chunks/large.bin', '');
    const largeFile = path.join(rootDir, 'dist', 'chunks', 'large.bin');
    truncateSync(largeFile, 159 * 1024 * 1024);
    stubConsole();

    expect(() =>
      preparePackage({
        rootDir,
        requireNativeAudioCapture: false,
      }),
    ).not.toThrow();

    truncateSync(largeFile, 160 * 1024 * 1024);

    expect(() =>
      preparePackage({
        rootDir,
        requireNativeAudioCapture: false,
      }),
    ).toThrow(
      /Prepared package unpacked size \d+ bytes exceeds 167772160 bytes/,
    );
  });

  // 【補足】ここから音声入力用ネイティブモジュール @qwen-code/audio-capture の扱い。
  // requireNativeAudioCapture が false（必須でない）なら、成果物の欠落・依存の欠落・
  // package.json の破損があっても同梱を諦めて続行する（bundledDependencies を付けず、
  // dist/node_modules にも置かない）。true（リリース時など必須）なら、同じ状況で
  // 具体的な理由付きのエラーで失敗する。以下のテストはその各組み合わせを確認する。
  it('omits bundledDependencies when audio-capture artifacts are missing', () => {
    const rootDir = createFixtureRoot();
    rmSync(path.join(rootDir, 'packages', 'audio-capture', 'prebuilds'), {
      recursive: true,
      force: true,
    });
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
  });

  // 【補足】以前のビルドで dist/node_modules に残った audio-capture（古いネイティブアドオン）が、
  // 今回成果物が無い場合に削除されること。残っていると古いバイナリを公開してしまうため。
  it('removes stale bundled audio-capture files when artifacts are missing', () => {
    const rootDir = createFixtureRoot();
    createBundleArtifacts(rootDir);
    writeFile(
      rootDir,
      'dist/node_modules/@qwen-code/audio-capture/prebuilds/darwin-arm64/@qwen-code+audio-capture.node',
      'stale native addon\n',
    );
    stubConsole();

    rmSync(path.join(rootDir, 'packages', 'audio-capture', 'prebuilds'), {
      recursive: true,
      force: true,
    });

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
  });

  it('fails packaging when required audio-capture artifacts are missing', () => {
    const rootDir = createFixtureRoot();
    rmSync(path.join(rootDir, 'packages', 'audio-capture', 'prebuilds'), {
      recursive: true,
      force: true,
    });
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture package artifact not found at/);
  });

  it('fails packaging when required audio-capture runtime output is empty', () => {
    const rootDir = createFixtureRoot();
    rmSync(path.join(rootDir, 'packages', 'audio-capture', 'dist', 'index.js'));
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture package artifact has no runtime JS/);
  });

  it('fails packaging when required audio-capture prebuilds are empty', () => {
    const rootDir = createFixtureRoot();
    rmSync(
      path.join(
        rootDir,
        'packages',
        'audio-capture',
        'prebuilds',
        'darwin-arm64',
        '@qwen-code+audio-capture.node',
      ),
    );
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture package artifact has no native prebuild/);
  });

  it('omits bundledDependencies when audio-capture dependencies are missing and not required', () => {
    const rootDir = createFixtureRoot();
    const audioPackagePath = path.join(
      rootDir,
      'packages',
      'audio-capture',
      'package.json',
    );
    const audioPackageJson = JSON.parse(readFileSync(audioPackagePath, 'utf8'));
    audioPackageJson.dependencies['missing-audio-runtime'] = '1.0.0';
    writeFileSync(audioPackagePath, JSON.stringify(audioPackageJson, null, 2));
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
  });

  it('fails packaging when required audio-capture dependencies are missing', () => {
    const rootDir = createFixtureRoot();
    const audioPackagePath = path.join(
      rootDir,
      'packages',
      'audio-capture',
      'package.json',
    );
    const audioPackageJson = JSON.parse(readFileSync(audioPackagePath, 'utf8'));
    audioPackageJson.dependencies['missing-audio-runtime'] = '1.0.0';
    writeFileSync(audioPackagePath, JSON.stringify(audioPackageJson, null, 2));
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture dependency not resolvable/);
  });

  it('omits bundledDependencies when audio-capture package JSON is invalid and not required', () => {
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'packages/audio-capture/package.json', '{ invalid json');
    createBundleArtifacts(rootDir);
    stubConsole();

    preparePackage({ rootDir, requireNativeAudioCapture: false });

    const distPackageJson = JSON.parse(
      readFileSync(path.join(rootDir, 'dist', 'package.json'), 'utf8'),
    );
    expect(distPackageJson.bundledDependencies).toBeUndefined();
    expect(
      existsSync(
        path.join(
          rootDir,
          'dist',
          'node_modules',
          '@qwen-code',
          'audio-capture',
        ),
      ),
    ).toBe(false);
  });

  it('fails packaging when required audio-capture package JSON is invalid', () => {
    const rootDir = createFixtureRoot();
    writeFile(rootDir, 'packages/audio-capture/package.json', '{ invalid json');
    createBundleArtifacts(rootDir);
    stubConsole();

    expect(() =>
      preparePackage({ rootDir, requireNativeAudioCapture: true }),
    ).toThrow(/Required audio capture package\.json is not valid JSON/);
  });

  // 【補足】テスト用の最小構成の偽リポジトリを一時ディレクトリに作り、そのパスを返す。
  //   - ルートの package.json（private: true。preparePackage が公開用に書き換える元）
  //   - sharp: ルートに 0.35.3、packages/core/node_modules に 0.35.4（どちらを採用するかの検証用）
  //   - packages/core/package.json: sharp ^0.35.0 を宣言
  //   - audio-capture: package.json、dist/index.js、ネイティブアドオン（.node）、依存の
  //     node-gyp-build。加えて「同梱してはいけない」テストファイル・debug.log も置き、
  //     コピー時に除外されることを間接的に確かめられるようにしている
  //   - 拡張機能サンプル 5 種の package.json
  // 作ったディレクトリは tempDirs に登録され、afterEach で削除される。
  function createFixtureRoot() {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'qwen-package-assets-'));
    tempDirs.push(rootDir);

    writeFile(rootDir, 'README.md', '# Qwen Code\n');
    writeFile(rootDir, 'LICENSE', 'Apache-2.0\n');
    writeFile(
      rootDir,
      'package.json',
      JSON.stringify(
        {
          name: '@qwen-code/qwen-code',
          version: '0.17.0',
          description: 'Qwen Code',
          private: true,
          repository: {
            type: 'git',
            url: 'https://github.com/QwenLM/qwen-code.git',
          },
          config: {},
          engines: {
            node: '>=22.0.0',
          },
          devDependencies: {
            'patch-package': '^8.0.1',
          },
        },
        null,
        2,
      ),
    );

    writeFile(
      rootDir,
      'node_modules/sharp/package.json',
      JSON.stringify({ name: 'sharp', version: '0.35.3' }),
    );
    writeFile(
      rootDir,
      'packages/core/node_modules/sharp/package.json',
      JSON.stringify({ name: 'sharp', version: '0.35.4' }),
    );

    writeFile(
      rootDir,
      'packages/cli/src/i18n/locales/en.json',
      '{"hello":"world"}\n',
    );
    writeFile(
      rootDir,
      'packages/core/package.json',
      JSON.stringify(
        {
          name: '@qwen-code/qwen-code-core',
          version: '0.17.0',
          dependencies: {
            sharp: '^0.35.0',
          },
        },
        null,
        2,
      ),
    );
    writeFile(
      rootDir,
      'packages/audio-capture/package.json',
      JSON.stringify(
        {
          name: '@qwen-code/audio-capture',
          version: '0.17.0',
          type: 'module',
          main: 'dist/index.js',
          dependencies: {
            'node-gyp-build': '^4.8.4',
          },
          scripts: {
            install: 'node install.js',
          },
          devDependencies: {
            typescript: '^5.3.3',
          },
        },
        null,
        2,
      ),
    );
    writeFile(rootDir, 'packages/audio-capture/dist/index.js', '');
    writeFile(
      rootDir,
      'packages/audio-capture/dist/index.test.js',
      'throw new Error("should not copy tests");\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/dist/index.spec.js',
      'throw new Error("should not copy specs");\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/prebuilds/darwin-arm64/@qwen-code+audio-capture.node',
      'fake native addon\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/prebuilds/darwin-arm64/debug.log',
      'should not ship\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/node_modules/node-gyp-build/package.json',
      '{"name":"node-gyp-build","version":"4.8.4"}\n',
    );
    writeFile(
      rootDir,
      'packages/audio-capture/node_modules/node-gyp-build/index.js',
      '',
    );

    for (const template of [
      'agent',
      'commands',
      'context',
      'mcp-server',
      'skills',
    ]) {
      writeFile(
        rootDir,
        `packages/cli/src/commands/extensions/examples/${template}/package.json`,
        '{}\n',
      );
    }

    return rootDir;
  }

  // 【補足】npm 配布に必要な OpenTUI の共通資産とプラットフォーム別ネイティブライブラリを、
  // 中身が自分のキー名だけの偽ファイルとして dist/opentui-assets に置く。
  function createOpenTuiArtifacts(rootDir) {
    for (const key of [
      ...OPENTUI_COMMON_ASSETS,
      ...Object.entries(NPM_OPENTUI_NATIVE_ASSETS).map(
        ([name, library]) => `${name}/${library}`,
      ),
    ]) {
      writeFile(rootDir, `dist/opentui-assets/${key}`, key);
    }
  }

  // 【補足】esbuild のバンドルと copyBundleAssets の後に dist/ にあるはずの成果物一式
  // （cli.js、ワーカー、サンドボックス用リレー、mem0、generated-ui、Web Shell、HTML エクスポート
  // レンダラー等）を空または短い偽ファイルで用意する。preparePackage の必須成果物検査を
  // 通すための前提条件で、各テストはここから 1 つ削るなどして失敗ケースを作る。
  function createBundleArtifacts(rootDir) {
    createOpenTuiArtifacts(rootDir);
    writeFile(rootDir, 'dist/mem0/main.js', '');
    writeFile(rootDir, 'dist/mem0/write-confirmation.js', '');
    for (const file of [
      'main.js',
      'app.html',
      'skills/generated-ui/SKILL.md',
      'THIRD_PARTY_NOTICES.txt',
    ]) {
      writeFile(rootDir, `dist/generated-ui/${file}`, 'generated-ui asset\n');
    }
    writeFile(rootDir, 'dist/cli.js', '');
    writeFile(rootDir, 'dist/execution-worker.js', '');
    writeFile(rootDir, 'dist/sandboxBwrapRelay.js', '');
    writeFile(rootDir, 'dist/sandboxLandlockRelay.js', '');
    writeFile(rootDir, 'dist/sandboxFileWorker.js', '');
    mkdirSync(path.join(rootDir, 'dist', 'vendor'), { recursive: true });
    mkdirSync(path.join(rootDir, 'dist', 'bundled', 'qc-helper', 'docs'), {
      recursive: true,
    });
    // Web Shell release gate (prepare-package.js verifyBundleArtifacts): the
    // published package must ship the UI, so the fixture provides it too.
    // Web Shell のリリース検査（prepare-package.js の verifyBundleArtifacts）: 公開パッケージは
    // UI を同梱しなければならないので、fixture もそれを用意する。
    writeFile(rootDir, 'dist/web-shell/index.html', '<!doctype html>');
    writeFile(rootDir, 'dist/web-shell/manifest.webmanifest', '{}');
    writeFile(
      rootDir,
      'dist/web-shell/sw.js',
      'self.addEventListener("fetch", () => {});',
    );
    mkdirSync(path.join(rootDir, 'dist', 'web-shell', 'assets'), {
      recursive: true,
    });
    writeFile(
      rootDir,
      'dist/export-transcript-document.js',
      'window.QwenExportRenderer = true;\n',
    );
    writeFile(
      rootDir,
      'dist/export-transcript-document.css',
      'body{color:red}\n',
    );
  }

  function writeFile(rootDir, relativePath, content) {
    const filePath = path.join(rootDir, relativePath);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }

  // 【補足】writeFile: 中間ディレクトリを作りつつ rootDir 相対パスにファイルを書くヘルパー。
  // stubConsole: スクリプトのログ出力でテスト結果が埋もれないよう console.log/warn を黙らせる。
  // スパイなので、console.warn.mock.calls で警告内容を後から検証することもできる。
  function stubConsole() {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }
});
