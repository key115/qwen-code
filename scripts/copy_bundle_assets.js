/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// 【補足】このファイルの役割: `npm run bundle`（package.json: generate → esbuild.config.js →
// このスクリプト）の最終段で、esbuild が単一ファイル dist/cli.js に含められない実行時アセットを
// dist/ 配下へコピーする。主なコピー対象:
//  - 生成 UI（integrations/generated-ui）、サンドボックスプロファイル（*.sb）、vendor（ripgrep バイナリ）
//  - バンドル済みスキル（dist/bundled/）、ユーザードキュメント（qc-helper スキル用）、UI 翻訳ロケール
//  - OpenTUI レンダラーのアセット（tree-sitter 文法・ワーカー・ネイティブライブラリ）
//  - 拡張機能テンプレート、Web Shell の SPA、HTML エクスポート用レンダラー
// 最後に /review 用ソースのダイジェストを刻印し、dist/cli.js に shebang と実行権限を付ける。
// 関連: packages/cli/src/commands/review/lib/stale-bundle.ts（ダイジェストの実行時検査側）、
// packages/cli/src/ui/opentui/opentui-assets.ts（OpenTUI アセットの読み込み側）、
// packages/core/src/skills/skill-manager.ts（dist/bundled/ からスキルを読む側）。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  dirname,
  join,
  basename,
  resolve,
  relative,
  sep,
  extname,
} from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { glob } from 'glob';
import fs from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultRoot = join(__dirname, '..');
// Exported for `scripts/tests/review-source-digest.test.ts`, which holds the
// skill root's digest allowlist up to everything this rule lets the copier
// ship — a file the copier would carry but the digest cannot see is a
// staleness check with a blind spot.
// （`scripts/tests/review-source-digest.test.ts` 用に export している。このテストは、スキルルートの
// ダイジェスト対象の許可リストが「この規則でコピー側が同梱し得るものすべて」を覆っているかを確かめる。
// コピー側は同梱するのにダイジェストが見ていないファイルがあれば、それは鮮度チェックの死角になる。）
// 【補足】*.test.ts / *.spec.js / *.test.d.ts / *.test.js.map などのテストファイル名にマッチする正規表現。
export const BUNDLED_SKILL_TEST_FILE_RE =
  /\.(?:test|spec)\.(?:d\.)?[cm]?[jt]sx?(?:\.map)?$/;

/**
 * The digest of every review source this bundle was built from.
 *
 * A staleness hint, not an integrity control: an unsigned file beside the
 * bundle, which anyone who can write `dist/` can write.
 *
 * Kept in step with `stale-bundle.ts`, which re-derives it the same way — and
 * duplicated rather than shared, because this script runs before the package
 * it would import has been built. `scripts/tests/review-source-digest.test.ts`
 * is what holds the two equal; nothing here is imported from there.
 *
 * Tests and fixtures are excluded on both sides: esbuild follows imports from
 * the CLI entry, neither is reachable that way, and a warning fired by an
 * edit to a file the bundle cannot contain is the false positive this check
 * exists not to produce. DESIGN.md is excluded for the same reason: the
 * copier below deliberately does not ship it.
 *
 * 日本語
 * このバンドルのビルド元になった全 review ソースのダイジェスト（ハッシュ値）。
 *
 * 鮮度（古くなっていないか）のヒントであり、改ざん防止の仕組みではない。バンドルの隣に置く
 * 署名なしのファイルで、`dist/` に書き込める人なら誰でも書き換えられる。
 *
 * `stale-bundle.ts` と歩調を合わせている。あちらも同じ方法でダイジェストを再計算する。共有せずに
 * 複製しているのは、このスクリプトが import 先のパッケージのビルドより前に実行されるため。
 * 両者が等しいことを保証しているのは `scripts/tests/review-source-digest.test.ts` であり、
 * ここではそこから何も import していない。
 *
 * テストとフィクスチャは両側で除外する: esbuild は CLI のエントリーから import をたどるので、
 * どちらもその経路では到達できない。バンドルに含まれ得ないファイルの編集で警告が出るのは、
 * このチェックが出さないために存在している誤検知（false positive）そのものである。DESIGN.md も
 * 同じ理由で除外する: 下のコピー処理は意図的にそれを同梱しない。
 *
 * 【補足】使われ方: `/review` スキルはバンドル（dist/cli.js）内のコードで動くため、ソースを編集しても
 * 再バンドルしないと反映されない。ビルド時のダイジェストを dist/review-sources.sha256 に保存し、
 * 実行時に stale-bundle.ts が現在のソースから再計算して比較し、違えば「バンドルが古い」と警告する。
 */
// Mirrors NOT_BUNDLED_RE / NOT_BUNDLED_DIR / NOT_BUNDLED_FILE /
// NOT_BUNDLED_SKILL_FILE / DIGESTED_EXTENSIONS in stale-bundle.ts; the
// parity test keeps them equal.
// （stale-bundle.ts の NOT_BUNDLED_RE / NOT_BUNDLED_DIR / NOT_BUNDLED_FILE /
// NOT_BUNDLED_SKILL_FILE / DIGESTED_EXTENSIONS と同じ内容。パリティテストが両者の一致を保つ。）
const NOT_BUNDLED_RE = /\.(?:test|spec)\.(?:d\.)?[cm]?[jt]sx?$/;
const NOT_BUNDLED_DIR = new Set(['__fixtures__', '__snapshots__']);
const NOT_BUNDLED_FILE = new Set(['test-utils.ts']);
const NOT_BUNDLED_SKILL_FILE = new Set(['DESIGN.md']);
// 【補足】ダイジェスト対象の拡張子。code = CLI のソース、skill = スキルの Markdown。
const DIGESTED_EXTENSIONS = {
  code: new Set([
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.js',
    '.mjs',
    '.json',
    '.jsx',
  ]),
  skill: new Set(['.md']),
};

// 【補足】ファイル名がダイジェスト対象か判定する。skill ならテスト除外は不要で DESIGN.md だけ除く。
function isDigestedFile(kind, name) {
  if (!DIGESTED_EXTENSIONS[kind].has(extname(name))) return false;
  if (kind !== 'code') return !NOT_BUNDLED_SKILL_FILE.has(name);
  return !NOT_BUNDLED_RE.test(name) && !NOT_BUNDLED_FILE.has(name);
}

// 【補足】review 関連ソース（コマンド・リース・ユーティリティ・review スキル）を走査し、
// 全ファイルの「相対パス + \0 + 内容 + \0」を順に SHA-256 に流し込んだダイジェストを返す。
// 戻り値: { digest（16 進文字列、対象なしなら undefined）, count（ファイル数）, newest（最も新しい
// mtime のファイル）}。ファイルはソートしてから処理するので、走査順に依存せず同じ結果になる。
// stampReviewSourceDigest() と、テスト（review-source-digest.test.ts）から呼ばれる。
export function reviewSourceDigestForBuild(root) {
  const cliCommands = join(root, 'packages', 'cli', 'src', 'commands');
  const roots = [
    { path: join(cliCommands, 'review'), kind: 'code' },
    { path: join(cliCommands, 'review.ts'), kind: 'code' },
    // Mirrors the lease root `reviewSourceRoots` (stale-bundle.ts) adds; the
    // repo-tree case in review-source-digest.test.ts holds the two equal.
    // （stale-bundle.ts の `reviewSourceRoots` が追加するリースのルートと同じ。
    // review-source-digest.test.ts のリポジトリツリーのケースが両者の一致を保つ。）
    {
      path: join(
        root,
        'packages',
        'cli',
        'src',
        'services',
        'review-worktree-lease.ts',
      ),
      kind: 'code',
    },
    // Mirrors the utils-helpers roots `reviewSourceRoots` (stale-bundle.ts)
    // adds; the repo-tree case in review-source-digest.test.ts holds the two
    // equal.
    // （stale-bundle.ts の `reviewSourceRoots` が追加する utils ヘルパーのルートと同じ。
    // review-source-digest.test.ts のリポジトリツリーのケースが両者の一致を保つ。）
    {
      path: join(root, 'packages', 'cli', 'src', 'utils', 'shell-args.ts'),
      kind: 'code',
    },
    {
      path: join(root, 'packages', 'cli', 'src', 'utils', 'paths.ts'),
      kind: 'code',
    },
    {
      path: join(
        root,
        'packages',
        'core',
        'src',
        'skills',
        'bundled',
        'review',
      ),
      kind: 'skill',
    },
  ];
  const files = [];
  // `listed` is true when the parent walk saw this path as a directory a
  // moment ago: if it cannot be listed now, the tree changed underneath the
  // walk and the measurement is incomplete, where a root that was never there
  // has simply nothing to say.
  // （`listed` は、親の走査がつい先ほどこのパスをディレクトリとして見たときに true になる。
  // その場合に今一覧できないなら、走査中にツリーが変わったのであり計測は不完全になる。一方、
  // 最初から存在しなかったルートなら単に何も言うことがないだけである。）
  const walk = (dir, kind, listed) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // `readdirSync` failing says only "this path did not list" — the reason
      // decides everything, and `statSync` states it directly, where inferring
      // "this is a file" from `ENOTDIR` assumes every platform's libuv maps
      // the case the same way, and a one-sided divergence would drop
      // `review.ts` from one digest and not the other — a bundle that is
      // byte-for-byte correct warning on every review, forever, on that
      // platform alone. A directory that could not be listed (EACCES, or
      // vanished after the parent listed it) throws instead of being skipped:
      // a digest over the survivors would be stamped as the truth, and every
      // review from then on would report stale against it.
      // （`readdirSync` の失敗が伝えるのは「このパスは一覧できなかった」ことだけで、すべては理由次第。
      // `statSync` なら理由を直接示せる。`ENOTDIR` から「これはファイルだ」と推測すると、すべての
      // プラットフォームの libuv が同じようにその状況を対応付けると仮定することになる。片側だけ
      // 挙動が異なると、一方のダイジェストからだけ `review.ts` が落ち、そのプラットフォームでだけ、
      // バイト単位で正しいバンドルが毎回の review で永遠に警告を出すことになる。一覧できなかった
      // ディレクトリ（EACCES、または親が一覧した後に消えた）はスキップせず例外を投げる:
      // 残ったものだけのダイジェストが正解として刻印されると、以後の review はすべてそれに対して
      // 「古い」と報告してしまうため。）
      // 【補足】つまり「ルートが単一ファイル（review.ts など）の場合」もこの catch 経由で処理される。
      let stats;
      try {
        stats = fs.statSync(dir);
      } catch (error) {
        if (listed) {
          throw new Error(`${dir} vanished while being walked`);
        }
        // A root that was never there is silent only on ENOENT — EACCES/EPERM
        // is a tree that IS there but cannot be measured, and skipping it
        // would stamp a digest over the surviving roots, which the runtime
        // twin (`sourceFilesUnder` in stale-bundle.ts) marks incomplete: a
        // parity gap that would accuse a byte-for-byte correct bundle once
        // the tree becomes readable again.
        // （最初から存在しないルートを黙って無視してよいのは ENOENT のときだけ。EACCES/EPERM は
        // ツリーは存在するが計測できない状態であり、それをスキップすると残りのルートだけで
        // ダイジェストを刻印することになる。実行時側の対（stale-bundle.ts の `sourceFilesUnder`）は
        // これを不完全として扱うので、パリティに食い違いが生じ、ツリーが再び読めるようになったときに
        // バイト単位で正しいバンドルを「古い」と責めてしまう。）
        if (error?.code !== 'ENOENT') {
          throw new Error(`${dir} could not be measured`);
        }
        return;
      }
      if (stats.isDirectory()) {
        throw new Error(`${dir} could not be listed`);
      }
      if (stats.isFile() && isDigestedFile(kind, basename(dir))) {
        files.push(dir);
      }
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (kind !== 'code' || !NOT_BUNDLED_DIR.has(e.name))
          walk(full, kind, true);
      } else if (e.isFile() && isDigestedFile(kind, e.name)) {
        files.push(full);
      }
    }
  };
  for (const r of roots) walk(r.path, r.kind, false);
  if (files.length === 0)
    return { digest: undefined, count: 0, newest: undefined };
  // 【補足】ハッシュ計算。パス区切りは "/" に統一（OS によらず同じダイジェストにするため）し、
  // パスと内容の境界に \0 を挟むことで「パス + 内容」の連結があいまいにならないようにする。
  const hash = createHash('sha256');
  let newest;
  for (const file of files.sort()) {
    const { mtimeMs } = fs.statSync(file);
    if (!newest || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs };
    hash.update(relative(root, file).split(sep).join('/'));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return { digest: hash.digest('hex'), count: files.length, newest };
}

// 【補足】reviewSourceDigestForBuild() の結果を dist/review-sources.sha256 に書き出す。
// 正直な刻印ができない場合（ソースが読めない・バンドルが無い・ソースの方がバンドルより新しい・
// 書き込み失敗）は刻印せず、古い刻印も消して警告だけ出す（= 実行時には「未計測」扱い）。
function stampReviewSourceDigest(root, distDir) {
  const stampPath = join(distDir, 'review-sources.sha256');
  // Every refusal below removes an existing stamp first. Leaving an older
  // stamp beside a newer bundle is a weaker form of the misdescription the
  // refusal exists to avoid, and `unmeasured` is the state each refusal means.
  // （以下のどの拒否でも、まず既存の刻印を削除する。新しいバンドルの隣に古い刻印を残すのは、
  // 拒否が避けようとしている誤記述のより弱い形であり、各拒否が意味する状態は `unmeasured`（未計測）である。）
  const refuse = (why) => {
    try {
      fs.rmSync(stampPath, { recursive: true, force: true });
    } catch (error) {
      // `force` swallows only ENOENT; a permission or lock error on the old
      // stamp must not kill the bundle step after every asset is in place.
      // Leaving it is the lesser outcome: at worst a later "stale" notice
      // whose rebuild advice is still correct.
      // （`force` が握りつぶすのは ENOENT だけ。古い刻印に対する権限エラーやロックエラーで、
      // 全アセットの配置後にバンドル工程を失敗させてはならない。残しておく方がまだましな結果であり、
      // 最悪でも後で「古い」という通知が出るだけで、その再ビルドの助言は正しいままである。）
      console.warn(
        `Could not remove the stale source digest at ${stampPath}: ` +
          (error instanceof Error ? error.message : error),
      );
    }
    // `warn`, not `log`: the runtime message sends its reader back to this
    // build's output, and a refusal hidden among plain logs is not what they
    // are being sent to find.
    // （`log` ではなく `warn` を使う: 実行時のメッセージは読み手をこのビルドの出力に誘導するので、
    // 普通のログに埋もれた拒否メッセージでは、探しに来た人が見つけられない。）
    console.warn(why);
  };
  // Never fatal. This is the last step of the copier, so a file vanishing
  // mid-walk would fail the bundle after every asset was already in place —
  // and a missing stamp is only `unmeasured`, which the runtime check already
  // treats as an acceptable answer.
  // （決して致命的エラーにしない。これはコピー処理の最終段なので、走査中にファイルが消えると
  // 全アセット配置後にバンドルが失敗してしまう。刻印が無いことは `unmeasured` にすぎず、
  // 実行時チェックはそれを許容できる答えとして既に扱っている。）
  let digest, count, newest;
  try {
    ({ digest, count, newest } = reviewSourceDigestForBuild(root));
  } catch (error) {
    refuse(
      `Could not read the review sources; skipped the source digest: ${
        error instanceof Error ? error.message : error
      }`,
    );
    return;
  }
  if (!digest) {
    refuse('No review sources found; skipped the source digest.');
    return;
  }
  // The digest describes the tree as the COPIER sees it, and the copier runs
  // after esbuild — so a source edited after the bundle was written, or this
  // script run on its own, would stamp a `cli.js` built from something else.
  // That is the only direction where silence is affirmatively wrong instead
  // of merely uninformative: every other gap here degrades to `unmeasured`.
  // Timestamps are the wrong tool for judging staleness and the right one for
  // judging whether this stamp can be honest at all, so refuse rather than
  // stamp. The anchor is the bundle's WRITE time, not the build's start:
  // esbuild reads the sources during the graph walk, before it writes, so an
  // edit landing while the build is in flight is older than this anchor,
  // passes the gate, and is what the copier digests — a stamp honest about
  // the tree and not about the bundle. That window is not covered here.
  //
  // 日本語
  // ダイジェストはコピー側（この処理）から見たツリーを表し、コピー処理は esbuild の後に走る。
  // そのため、バンドル書き出し後にソースが編集された場合や、このスクリプトを単独で実行した場合は、
  // 別のものからビルドされた `cli.js` に刻印してしまう。黙っていることが単に情報不足ではなく
  // 積極的に誤りになるのはこの方向だけで、ここにある他の隙間はすべて `unmeasured` に劣化するだけである。
  // タイムスタンプは鮮度の判定には不適切な道具だが、この刻印がそもそも正直であり得るかの判定には
  // 適切な道具である。だから刻印せずに拒否する。基準はビルド開始時刻ではなくバンドルの「書き込み」時刻:
  // esbuild は書き込む前の依存グラフ走査中にソースを読むので、ビルド中に入った編集はこの基準より古く、
  // ゲートを通過し、コピー側がダイジェストを取る対象になる —— ツリーに対しては正直でもバンドルに対しては
  // 正直でない刻印になる。この時間窓はここでは扱っていない。
  const bundlePath = join(distDir, 'cli.js');
  let builtAt;
  try {
    builtAt = fs.statSync(bundlePath).mtimeMs;
  } catch {
    refuse('No bundle found to stamp; skipped the source digest.');
    return;
  }
  const newestSource = newest.mtimeMs;
  if (newestSource > builtAt) {
    refuse(
      `A review source is newer than ${bundlePath}; skipped the source digest ` +
        `rather than stamp a bundle it may not describe. Run \`npm run bundle\` ` +
        `to rebuild the bundle and the stamp together.`,
    );
    return;
  }
  try {
    fs.writeFileSync(stampPath, digest);
  } catch (error) {
    refuse(
      `Could not write the source digest; skipped the stamp: ${
        error instanceof Error ? error.message : error
      }`,
    );
    return;
  }
  console.log(`Stamped the review source digest over ${count} files.`);
}

/**
 * Whether this host's Node.js links against musl rather than glibc. The
 * report header only carries `glibcVersionRuntime` on a glibc runtime.
 *
 * 日本語
 * このホストの Node.js が glibc ではなく musl にリンクされているか。
 * 診断レポートのヘッダーは glibc ランタイムでだけ `glibcVersionRuntime` を持つ。
 * 【補足】musl は Alpine Linux などで使われる軽量な C 標準ライブラリ。
 */
function hostUsesMusl() {
  if (process.platform !== 'linux') return false;
  try {
    return !process.report?.getReport?.()?.header?.glibcVersionRuntime;
  } catch {
    return false;
  }
}

/**
 * Whether an `@opentui/core-*` package holds a native library this host
 * cannot load: the Linux packages ship one library per libc, and npm
 * installs both flavors on a glibc host because only `libc` (not `os`/`cpu`)
 * separates them.
 *
 * Shipping the foreign one is not merely dead weight. Both are ELF files, so
 * AppImage packaging walks them with `ldd` while deploying dependencies; the
 * musl library needs `libc.so`, which no glibc system resolves, so `ldd`
 * exits non-zero and aborts linuxdeploy. That is what broke the Linux job of
 * desktop release 0.2.3-preview.0, which bundles this dist tree verbatim.
 *
 * 日本語
 * `@opentui/core-*` パッケージが、このホストで読み込めないネイティブライブラリを持っているか判定する。
 * Linux 向けパッケージは libc ごとに 1 つのライブラリを同梱しており、両者を区別するのが `libc`
 * フィールドだけ（`os`/`cpu` ではない）なので、npm は glibc ホストに両方をインストールしてしまう。
 *
 * 異なる libc 用のものを同梱するのは単なる無駄では済まない。どちらも ELF ファイルなので、AppImage の
 * パッケージングは依存関係の配置中に `ldd` でそれらを調べる。musl 用ライブラリは `libc.so` を必要とし、
 * glibc システムではそれが解決できないため、`ldd` が非 0 で終了して linuxdeploy が中断する。
 * これが、この dist ツリーをそのまま同梱するデスクトップ版リリース 0.2.3-preview.0 の
 * Linux ジョブを壊した原因である。
 */
function isForeignLibcPackage(entry, musl = hostUsesMusl()) {
  if (!entry.startsWith('core-linux-')) return false;
  return entry.endsWith('-musl') !== musl;
}

/**
 * OpenTUI renderer runtime assets (tree-sitter grammars, the parser worker,
 * `web-tree-sitter` runtime and the native render library) relocated next to
 * the bundle.
 *
 * In the esbuild single-file bundle @opentui/core's package-relative asset
 * fallback (`new URL('./assets/…', import.meta.url)`) points into `dist/`
 * and misses, so code-block syntax highlighting degrades to single color.
 * The runtime (`packages/cli/src/ui/opentui/opentui-assets.ts`) therefore
 * points `OTUI_ASSET_ROOT` at `dist/opentui-assets/` — but only when the tree
 * there is complete, because @opentui/core throws on any missing key under a
 * configured root (including the native library). This copier writes the
 * assets under exactly the keys that module checks:
 *
 *   opentui-assets/@opentui/core/parser.worker.js
 *   opentui-assets/@opentui/core/assets/<lang>/<file>
 *   opentui-assets/@opentui/core-<platform>-<arch>[ -musl]/libopentui.*
 *   opentui-assets/web-tree-sitter/tree-sitter.wasm
 *
 * Returns the list of destination-relative keys copied (empty on skip) so
 * callers/tests can assert on it. Never fails the bundle: a missing
 * @opentui/core (e.g. an install without the renderer) only warns.
 *
 * 日本語
 * OpenTUI レンダラーの実行時アセット（tree-sitter の文法、パーサーワーカー、`web-tree-sitter`
 * ランタイム、ネイティブ描画ライブラリ）をバンドルの隣に再配置する。
 *
 * esbuild の単一ファイルバンドルでは、@opentui/core のパッケージ相対のアセット参照
 * （`new URL('./assets/…', import.meta.url)`）が `dist/` を指してしまい見つからず、コードブロックの
 * シンタックスハイライトが単色に劣化する。そのため実行時側
 * （`packages/cli/src/ui/opentui/opentui-assets.ts`）は `OTUI_ASSET_ROOT` を `dist/opentui-assets/` に
 * 向ける —— ただし、そこにあるツリーが完全な場合に限る。ルートを設定すると @opentui/core は
 * （ネイティブライブラリを含め）キーが 1 つでも欠けていると例外を投げるため。このコピー処理は
 * そのモジュールが確認するキーとまったく同じ配置でアセットを書き出す（上記の 4 種類のパス）。
 *
 * コピーした宛先相対キーの一覧を返す（スキップ時は空配列）ので、呼び出し元やテストはそれを検証できる。
 * バンドルを失敗させることはない: @opentui/core が無い場合（レンダラー無しのインストールなど）は警告のみ。
 */
export function copyOpenTuiAssets({
  root = defaultRoot,
  distDir,
  musl = hostUsesMusl(),
} = {}) {
  distDir ??= join(root, 'dist');
  const destRoot = join(distDir, 'opentui-assets');
  // Start from a clean tree: the runtime gate below checks key existence
  // only, so a tree left by an earlier bundle would still satisfy it and
  // ship stale native libraries after the installed platform set changed.
  // （クリーンなツリーから始める: 下流の実行時ゲートはキーの存在しか確認しないので、以前のバンドルが
  // 残したツリーでも条件を満たしてしまい、インストール済みプラットフォームの構成が変わった後も
  // 古いネイティブライブラリを同梱してしまう。）
  fs.rmSync(destRoot, { recursive: true, force: true });

  // @opentui/core may sit in the root node_modules or be hoisted into
  // packages/cli/node_modules (it is a cli dependency); try both anchors.
  // （@opentui/core はルートの node_modules にある場合と、packages/cli/node_modules に巻き上げ
  // （hoist）られている場合がある（cli の依存なので）。両方の基準点で試す。）
  // 【補足】createRequire(anchor).resolve() は「anchor の場所から require したら何が解決されるか」を
  // 調べる。Node のモジュール解決は呼び出し元の位置に依存するため、基準点を変えて試している。
  const anchors = [
    join(root, 'package.json'),
    join(root, 'packages', 'cli', 'package.json'),
  ];
  let coreEntry;
  for (const anchor of anchors) {
    if (!existsSync(anchor)) continue;
    try {
      coreEntry = createRequire(anchor).resolve('@opentui/core');
      break;
    } catch {
      // try the next anchor
      // （次の基準点を試す）
    }
  }
  if (!coreEntry) {
    console.warn(
      'Warning: @opentui/core is not resolvable; skipped OpenTUI assets',
    );
    return [];
  }
  const coreDir = dirname(coreEntry);
  const coreRequire = createRequire(join(coreDir, 'package.json'));

  const copied = [];
  // 【補足】source が通常ファイルとして存在すれば destRoot/key にコピーし、copied に記録する。
  // 無ければ警告してスキップする（例外にしない）。
  const copyToKey = (source, key) => {
    if (!existsSync(source) || !statSync(source).isFile()) {
      console.warn(`Warning: OpenTUI asset missing at ${source}; skipped`);
      return;
    }
    const destPath = join(destRoot, key);
    mkdirSync(dirname(destPath), { recursive: true });
    copyFileSync(source, destPath);
    copied.push(key);
  };

  // 1. The tree-sitter parser worker (self-contained bundle).
  // （1. tree-sitter のパーサーワーカー（単体で完結したバンドル）。）
  copyToKey(
    join(coreDir, 'parser.worker.js'),
    '@opentui/core/parser.worker.js',
  );

  // 2. Grammar assets: assets/<lang>/{highlights.scm,injections.scm,*.wasm}.
  // （2. 文法アセット: assets/<言語>/{highlights.scm, injections.scm, *.wasm}。）
  const assetsDir = join(coreDir, 'assets');
  if (existsSync(assetsDir)) {
    for (const lang of fs.readdirSync(assetsDir)) {
      const langDir = join(assetsDir, lang);
      if (!statSync(langDir).isDirectory()) continue;
      for (const file of fs.readdirSync(langDir)) {
        copyToKey(join(langDir, file), `@opentui/core/assets/${lang}/${file}`);
      }
    }
  } else {
    console.warn(`Warning: OpenTUI grammar assets not found at ${assetsDir}`);
  }

  // 3. The web-tree-sitter runtime wasm (peer dependency of @opentui/core).
  // （3. web-tree-sitter の実行時 wasm（@opentui/core の peer dependency）。）
  // 【補足】package.json の exports でサブパス解決できない版に備え、本体の場所から相対で組み立てる
  // フォールバックを用意している。
  let wasmSource;
  try {
    wasmSource = coreRequire.resolve('web-tree-sitter/tree-sitter.wasm');
  } catch {
    try {
      wasmSource = join(
        dirname(coreRequire.resolve('web-tree-sitter')),
        'tree-sitter.wasm',
      );
    } catch {
      wasmSource = undefined;
    }
  }
  if (wasmSource) {
    copyToKey(wasmSource, 'web-tree-sitter/tree-sitter.wasm');
  } else {
    console.warn(
      'Warning: web-tree-sitter is not resolvable; skipped its wasm asset',
    );
  }

  // 4. Native render libraries for every installed @opentui platform package
  //    (core-darwin-arm64, core-win32-x64, …), minus the Linux packages built
  //    for the other libc (see isForeignLibcPackage). The runtime only needs
  //    the current platform's, but shipping the rest of the installed set
  //    keeps the completeness check satisfiable wherever the bundle runs
  //    next. The platform packages live beside @opentui/core or hoisted at
  //    the repo root; scan both scope directories.
  //
  // （4. インストール済みの全 @opentui プラットフォームパッケージ（core-darwin-arm64、core-win32-x64 …）の
  //    ネイティブ描画ライブラリ。ただし別の libc 向けに作られた Linux パッケージは除く（isForeignLibcPackage 参照）。
  //    実行時に必要なのは現在のプラットフォームの分だけだが、インストール済みの残りも同梱しておくと、
  //    次にバンドルが動く場所でも完全性チェックを満たせる。プラットフォームパッケージは @opentui/core の隣か、
  //    リポジトリルートに巻き上げられた場所にあるので、両方のスコープディレクトリを走査する。）
  const scopeDirs = [dirname(coreDir), join(root, 'node_modules', '@opentui')];
  const seenPackages = new Set();
  for (const scopeDir of scopeDirs) {
    if (!existsSync(scopeDir)) continue;
    for (const entry of fs.readdirSync(scopeDir)) {
      if (!entry.startsWith('core-') || seenPackages.has(entry)) continue;
      if (isForeignLibcPackage(entry, musl)) continue;
      const packageDir = join(scopeDir, entry);
      if (!statSync(packageDir).isDirectory()) continue;
      let copiedFromPackage = false;
      for (const file of fs.readdirSync(packageDir)) {
        if (!/\.(dylib|so|dll)$/.test(file)) continue;
        copyToKey(join(packageDir, file), `@opentui/${entry}/${file}`);
        copiedFromPackage = true;
      }
      if (copiedFromPackage) seenPackages.add(entry);
    }
  }

  if (copied.length > 0) {
    console.log(
      `Copied ${copied.length} OpenTUI runtime assets to dist/opentui-assets/`,
    );
  } else {
    console.warn('Warning: no OpenTUI runtime assets were copied');
  }
  return copied;
}

// 【補足】integrations/generated-ui のビルド成果物（main.js、app.html、スキル定義、
// サードパーティ通知）を dist/generated-ui/ にコピーする。
// generated-ui パッケージ自体が無いチェックアウトでは何もしない。あるのにビルドされていなければ
// ビルド手順を示して例外を投げる（OpenTUI と違い、欠けたまま同梱しない）。
export function copyGeneratedUiAssets({
  root = defaultRoot,
  distDir = join(root, 'dist'),
} = {}) {
  const sourceDir = join(root, 'integrations', 'generated-ui', 'dist');
  if (!existsSync(join(sourceDir, '..', 'package.json'))) return;
  const files = [
    ['bundled-main.js', 'main.js'],
    ['app.html', 'app.html'],
    ['skills/generated-ui/SKILL.md', 'skills/generated-ui/SKILL.md'],
    ['THIRD_PARTY_NOTICES.txt', 'THIRD_PARTY_NOTICES.txt'],
  ];
  for (const [source] of files) {
    if (
      !statSync(join(sourceDir, source), { throwIfNoEntry: false })?.isFile()
    ) {
      throw new Error(
        `Generated UI asset not found: ${join(sourceDir, source)}. ` +
          'Run npm run build --workspace=@qwen-code/generated-ui first.',
      );
    }
  }
  const targetDir = join(distDir, 'generated-ui');
  fs.rmSync(targetDir, { recursive: true, force: true });
  for (const [source, target] of files) {
    const destination = join(targetDir, target);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(sourceDir, source), destination);
  }
}

// 【補足】このスクリプトのメイン処理。各種アセットを dist/ に順にコピーし、最後に
// review ソースのダイジェスト刻印と cli.js の実行可能化を行う。
export function copyBundleAssets({ root = defaultRoot } = {}) {
  const distDir = join(root, 'dist');
  const coreVendorDir = join(root, 'packages', 'core', 'vendor');

  // Create the dist directory if it doesn't exist
  // （dist ディレクトリが無ければ作成する）
  if (!existsSync(distDir)) {
    mkdirSync(distDir);
  }

  copyGeneratedUiAssets({ root, distDir });

  // Find and copy all .sb files from packages to the root of the dist directory
  // （packages 配下の全 .sb ファイルを探して dist ディレクトリ直下にコピーする）
  // 【補足】.sb は macOS の sandbox-exec 用のサンドボックスプロファイル。
  const sbFiles = glob.sync('packages/**/*.sb', { cwd: root });
  for (const file of sbFiles) {
    copyFileSync(join(root, file), join(distDir, basename(file)));
  }

  console.log('Copied sandbox profiles to dist/');

  // Copy vendor directory (contains ripgrep binaries)
  // （vendor ディレクトリ（ripgrep のバイナリを含む）をコピーする）
  // 【補足】ripgrep は検索ツール（grep 系ツール）が内部で使う高速検索コマンド。
  console.log('Copying vendor directory...');
  if (existsSync(coreVendorDir)) {
    const destVendorDir = join(distDir, 'vendor');
    copyRecursiveSync(coreVendorDir, destVendorDir);
    console.log('Copied vendor directory to dist/');
  } else {
    console.warn(`Warning: Vendor directory not found at ${coreVendorDir}`);
  }

  // Copy bundled skills (e.g. /review) so they are available at runtime.
  // In the esbuild bundle, import.meta.url resolves to dist/cli.js, so
  // SkillManager looks for bundled skills at dist/bundled/.
  // （バンドル済みスキル（例: /review）を実行時に使えるようコピーする。
  // esbuild のバンドルでは import.meta.url が dist/cli.js を指すので、
  // SkillManager は dist/bundled/ でバンドル済みスキルを探す。）
  const bundledSkillsDir = join(
    root,
    'packages',
    'core',
    'src',
    'skills',
    'bundled',
  );
  if (existsSync(bundledSkillsDir)) {
    const destBundledDir = join(distDir, 'bundled');
    fs.rmSync(destBundledDir, { recursive: true, force: true });
    copyRecursiveSync(bundledSkillsDir, destBundledDir, {
      // DESIGN.md files are maintainer design narratives, not runtime inputs;
      // shipping one would hand a review a ~125 KB read_file target that
      // outweighs the context the slimmed skill saves.
      // （DESIGN.md はメンテナー向けの設計解説で、実行時の入力ではない。同梱すると review に
      // 約 125 KB の read_file 対象を渡すことになり、スリム化したスキルで節約したコンテキストを上回ってしまう。）
      // 【補足】browser-use / computer-use はランタイム付きの別配布なのでここでは除外する。
      skipEntry: (entry, sourcePath) =>
        isBundledSkillTestFile(entry) ||
        entry === 'DESIGN.md' ||
        sourcePath === join(bundledSkillsDir, 'browser-use') ||
        sourcePath === join(bundledSkillsDir, 'computer-use'),
    });
    console.log('Copied bundled skills to dist/bundled/');
  } else {
    console.warn(
      `Warning: Bundled skills directory not found at ${bundledSkillsDir}`,
    );
  }

  // Copy user docs into qc-helper bundled skill so it can reference them at runtime.
  // The qc-helper skill reads docs from a `docs/` subdirectory relative to its own
  // directory. In the esbuild bundle this becomes dist/bundled/qc-helper/docs/.
  // （ユーザー向けドキュメントを qc-helper バンドル済みスキルにコピーし、実行時に参照できるようにする。
  // qc-helper スキルは自分のディレクトリからの相対の `docs/` サブディレクトリを読む。
  // esbuild のバンドルではこれが dist/bundled/qc-helper/docs/ になる。）
  const userDocsDir = join(root, 'docs', 'users');
  if (existsSync(userDocsDir)) {
    const destDocsDir = join(distDir, 'bundled', 'qc-helper', 'docs');
    copyRecursiveSync(userDocsDir, destDocsDir);
    console.log('Copied docs/users/ to dist/bundled/qc-helper/docs/');
  } else {
    console.warn(`Warning: User docs directory not found at ${userDocsDir}`);
  }

  // Copy builtin locales so bundled dist/cli.js can load UI translations at runtime.
  // Published packages already include these via prepare-package.js; bundle output
  // should mirror that behavior for local `node dist/cli.js` runs.
  // （組み込みロケールをコピーし、バンドル版 dist/cli.js が実行時に UI の翻訳を読めるようにする。
  // 公開パッケージには prepare-package.js で既に含まれているので、ローカルでの
  // `node dist/cli.js` 実行でも同じ振る舞いになるよう、バンドル出力もそれに合わせる。）
  const localesDir = join(root, 'packages', 'cli', 'src', 'i18n', 'locales');
  if (existsSync(localesDir)) {
    const destLocalesDir = join(distDir, 'locales');
    copyRecursiveSync(localesDir, destLocalesDir);
    console.log('Copied builtin locales to dist/locales/');
  } else {
    console.warn(`Warning: Locales directory not found at ${localesDir}`);
  }

  // Copy the OpenTUI renderer's runtime assets (tree-sitter grammars, parser
  // worker, web-tree-sitter wasm, native render library) so the bundled
  // renderer can point OTUI_ASSET_ROOT at dist/opentui-assets/ and keep
  // code-block syntax highlighting. Warn-and-skip when unavailable.
  // （OpenTUI レンダラーの実行時アセット（tree-sitter の文法、パーサーワーカー、web-tree-sitter の wasm、
  // ネイティブ描画ライブラリ）をコピーし、バンドル版レンダラーが OTUI_ASSET_ROOT を dist/opentui-assets/ に
  // 向けてコードブロックのシンタックスハイライトを保てるようにする。利用できなければ警告してスキップ。）
  copyOpenTuiAssets({ root, distDir });

  // Copy extension templates so bundled dist/cli.js can scaffold
  // `/extensions new` from the runtime examples directory.
  // （拡張機能のテンプレートをコピーし、バンドル版 dist/cli.js が実行時の examples ディレクトリから
  // `/extensions new` の雛形を生成できるようにする。）
  const extensionExamplesDir = join(
    root,
    'packages',
    'cli',
    'src',
    'commands',
    'extensions',
    'examples',
  );
  if (existsSync(extensionExamplesDir)) {
    const destExtensionExamplesDir = join(distDir, 'examples');
    copyRecursiveSync(extensionExamplesDir, destExtensionExamplesDir);
    console.log('Copied extension examples to dist/examples/');
  } else {
    console.warn(
      `Warning: Extension examples directory not found at ${extensionExamplesDir}`,
    );
  }

  // Copy the built Web Shell SPA (index.html + assets/) so the bundled
  // `qwen serve` can serve the browser UI at its root path. The library
  // build outputs (dist/index.js, dist/types) are for npm consumers and are
  // intentionally NOT copied. Source only exists after the web-shell
  // workspace is built (npm run build); when absent (e.g. a --cli-only
  // build, or bundling without a prior full build) we warn and skip so the
  // bundle step never fails — the daemon then runs API-only at runtime.
  //
  // （ビルド済みの Web Shell SPA（index.html + assets/）をコピーし、バンドル版の `qwen serve` が
  // ルートパスでブラウザ UI を配信できるようにする。ライブラリとしてのビルド出力（dist/index.js、
  // dist/types）は npm 利用者向けであり、意図的にコピーしない。コピー元は web-shell ワークスペースを
  // ビルドした後（npm run build）にしか存在しない。無い場合（--cli-only ビルドや、事前のフルビルド無しで
  // バンドルした場合など）は警告してスキップし、バンドル工程を決して失敗させない —— その場合、
  // デーモンは実行時に API のみで動く。）
  // 【補足】manifest.webmanifest と sw.js（Service Worker）は PWA（インストール可能な Web アプリ）用。
  const webShellDistDir = join(root, 'packages', 'web-shell', 'dist');
  const webShellIndexHtml = join(webShellDistDir, 'index.html');
  const webShellAssetsDir = join(webShellDistDir, 'assets');
  if (existsSync(webShellIndexHtml) && existsSync(webShellAssetsDir)) {
    const destWebShellDir = join(distDir, 'web-shell');
    mkdirSync(destWebShellDir, { recursive: true });
    copyFileSync(webShellIndexHtml, join(destWebShellDir, 'index.html'));
    copyRecursiveSync(webShellAssetsDir, join(destWebShellDir, 'assets'));
    for (const file of ['manifest.webmanifest', 'sw.js']) {
      const source = join(webShellDistDir, file);
      if (existsSync(source)) {
        copyFileSync(source, join(destWebShellDir, file));
      } else {
        console.warn(`Warning: Web Shell PWA asset not found: ${source}`);
      }
    }
    console.log('Copied Web Shell UI to dist/web-shell/');
  } else {
    console.warn(
      `Warning: Web Shell assets not found at ${webShellDistDir}; ` +
        'dist/web-shell/ will be absent and `qwen serve` runs API-only. ' +
        'Run a full `npm run build` before bundling to include the UI.',
    );
  }

  // 【補足】セッション記録（トランスクリプト）を HTML にエクスポートする機能のレンダラー JS/CSS を
  // dist/ 直下にコピーする。無ければ警告のみ（HTML エクスポートが使えないバンドルになる）。
  const exportTranscriptRenderer = join(
    root,
    'packages',
    'web-templates',
    'src',
    'export-html',
    'dist',
    'export-transcript-document.js',
  );
  const exportTranscriptCss = join(
    root,
    'packages',
    'web-templates',
    'src',
    'export-html',
    'dist',
    'export-transcript-document.css',
  );
  if (existsSync(exportTranscriptRenderer) && existsSync(exportTranscriptCss)) {
    copyFileSync(
      exportTranscriptRenderer,
      join(distDir, 'export-transcript-document.js'),
    );
    copyFileSync(
      exportTranscriptCss,
      join(distDir, 'export-transcript-document.css'),
    );
    console.log('Copied HTML export renderer to dist/');
  } else {
    const missingExportTranscriptAssets = [
      exportTranscriptRenderer,
      exportTranscriptCss,
    ].filter((assetPath) => !existsSync(assetPath));
    console.warn(
      `Warning: HTML export renderer assets not found at ${missingExportTranscriptAssets.join(', ')}; ` +
        'dist/ will carry no HTML export renderer. ' +
        'Run a full `npm run build` before bundling to include it.',
    );
  }

  // Stamp what the review sources looked like at build time. `/review` drives
  // the bundle, not the working tree, so a review command edited after this
  // point takes no effect — and without a record of what was built, the run
  // cannot tell and neither can its reader. Compared, not trusted: the check
  // reads this and re-derives the digest from the tree.
  // （ビルド時点の review ソースの状態を刻印する。`/review` が動かすのは作業ツリーではなくバンドルなので、
  // この時点以降に編集された review コマンドは効果を持たない —— そして何がビルドされたかの記録が無ければ、
  // 実行時にもその読み手にもそれが分からない。信用するのではなく比較する: チェック側はこれを読み、
  // ツリーからダイジェストを再計算する。）
  stampReviewSourceDigest(root, distDir);

  // Make dist/cli.js directly executable: shellContextEnv blanks a
  // QWEN_CODE_CLI whose entry a POSIX shell cannot exec (no shebang, or no
  // execute bit), and the `"${QWEN_CODE_CLI:-qwen}"` fallback then silently
  // runs whatever `qwen` the PATH resolves — a different install for every
  // `review` subcommand of a session launched from this bundle. Measured on
  // three live `review run`s: every agent-issued subcommand ran the machine's
  // global install instead of the freshly bundled tree.
  //
  // （dist/cli.js を直接実行可能にする: shellContextEnv は、POSIX シェルが exec できないエントリー
  // （shebang が無い、または実行ビットが無い）を指す QWEN_CODE_CLI を空にする。すると
  // `"${QWEN_CODE_CLI:-qwen}"` のフォールバックが、PATH が解決する何らかの `qwen` を黙って実行してしまう ——
  // このバンドルから起動したセッションの `review` サブコマンドごとに別のインストールが動くことになる。
  // 実際に 3 回の `review run` で計測したところ、エージェントが発行したサブコマンドはすべて、新しく
  // バンドルしたツリーではなくマシンのグローバルインストールで実行されていた。）
  const cliEntry = join(distDir, 'cli.js');
  if (existsSync(cliEntry)) {
    const source = readFileSync(cliEntry, 'utf8');
    if (!source.startsWith('#!')) {
      // Preserve the bundle's write time across the rewrite. The digest stamp
      // above reads this mtime as "when the bundle was built", and a bumped
      // one certifies a bundle as newer than review sources edited before it
      // — the staleness warning the skill's Step 0 stops on then never fires.
      // (Only a standalone run of this script is exposed, since a full bundle
      // stamps before reaching here, but that is a flow the gate contemplates.)
      // （書き換えの前後でバンドルの書き込み時刻を保つ。上のダイジェスト刻印はこの mtime を
      // 「バンドルがビルドされた時刻」として読むので、時刻が進むと、その前に編集された review ソースより
      // バンドルが新しいと認定してしまい、スキルの Step 0 が止まるはずの鮮度警告が二度と出なくなる。
      // （影響を受けるのはこのスクリプトを単独実行した場合だけで、フルバンドルではここに来る前に刻印するが、
      // それもゲートが想定している流れである。））
      const { atime, mtime } = statSync(cliEntry);
      writeFileSync(cliEntry, `#!/usr/bin/env node\n${source}`);
      fs.utimesSync(cliEntry, atime, mtime);
    }
    // chmod does not touch mtime, so it stays outside the guard: a bundle
    // that already carries a shebang may still arrive without the exec bit.
    // （chmod は mtime を変えないので、ガードの外に置いている: 既に shebang を持つバンドルでも、
    // 実行ビットが無い状態で届くことがあるため。）
    fs.chmodSync(cliEntry, 0o755);
  }

  console.log('\n✅ All bundle assets copied to dist/');
}

if (isDirectRun()) {
  copyBundleAssets();
}

// 【補足】`node scripts/copy_bundle_assets.js` として直接実行されたか判定する（テストからの import 時は false）。
function isDirectRun() {
  return process.argv[1]
    ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
    : false;
}

/**
 * Recursively copy directory （ディレクトリを再帰的にコピーする）
 * 【補足】.DS_Store（macOS のメタデータ）は常に除外。options.skipEntry(entry, srcPath) が true を返す
 * エントリーも除外する。src が存在しなければ何もしない。
 */
function copyRecursiveSync(src, dest, options = {}) {
  if (!existsSync(src)) {
    return;
  }

  const stats = statSync(src);

  if (stats.isDirectory()) {
    if (!existsSync(dest)) {
      mkdirSync(dest, { recursive: true });
    }

    const entries = fs.readdirSync(src);
    for (const entry of entries) {
      const srcPath = join(src, entry);
      if (entry === '.DS_Store' || options.skipEntry?.(entry, srcPath)) {
        continue;
      }

      const destPath = join(dest, entry);
      copyRecursiveSync(srcPath, destPath, options);
    }
  } else {
    copyFileSync(src, dest);
    // Preserve execute permissions for binaries
    // （バイナリの実行権限を保つ）
    // 【補足】いずれかの実行ビット（0o111）が立っていれば、元のモード（パーミッション）をそのまま付ける。
    const srcStats = statSync(src);
    if (srcStats.mode & 0o111) {
      fs.chmodSync(dest, srcStats.mode);
    }
  }
}

// 【補足】バンドル済みスキル内のテストファイル（*.test.ts 等）を dist にコピーしないための判定。
function isBundledSkillTestFile(fileName) {
  return BUNDLED_SKILL_TEST_FILE_RE.test(fileName);
}
