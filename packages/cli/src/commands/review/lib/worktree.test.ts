/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `worktreeResidue` against a real repo: what it must recognise is exactly what
// a live review put in front of an auditor — a modified source file and a probe
// test file that no commit contains (#9207) — and what it must stay quiet about
// is everything a normal review leaves behind, which is why the build outputs
// every review produces are gitignored.
//
// 日本語
// 実リポジトリに対して `worktreeResidue` を検証する。認識すべきものは、実際のレビューで監査者の前に
// 現れたもの、つまり変更されたソースファイルと、どのコミットにも含まれないプローブ用テストファイル（#9207）。
// 逆に黙っているべきものは通常のレビューが残すすべてであり、そのため各レビューが生成するビルド成果物は
// gitignore されている。
//
// 【補足】このファイルの役割: worktree.ts（/review パイプラインが作る使い捨て git ワークツリーの作成・破棄・
// 検査ライブラリ）の単体テスト。モックではなく、一時ディレクトリに本物の git リポジトリとリンクワークツリー
// （git worktree add で作るもの）を作り、実際の git コマンドで振る舞いを確かめる。
// 主な対象:
//   1. worktreeResidue — レビュー用ワークツリーに残った「コミットに無い変更」（残留物 residue）の検出。
//      ../agent-prompt.ts などが、検証エージェントが共有ツリーを汚していないかの確認に使う。
//   2. 悪意ある PR / 改ざんされた .git への防御 — gitfile（.git ファイル）のすり替え、repo ローカル config に
//      仕込まれた content filter（filter.<name>.clean などは git 実行時に任意コマンドを起動できる）、
//      include.path 経由の注入など。「攻撃のマーカーファイルが作られないこと」で任意コマンド実行が防げたかを判定する。
//   3. マウントルート判定（mountRootFor / mountNullKind）、discardWorktree、exposeDependencies など周辺の関数。
// 多くのテストは「判断できないときは clean と答えず unmeasured（未計測）と答える」というフェイルクローズの
// 方針を確認している。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  adminEntryOf,
  isolateHostGitConfig,
  plantAdminEntry,
} from './test-utils.js';
import {
  adminEntryInsideReviewTmp,
  checkoutFilterCommands,
  discardWorktree,
  exposeDependencies,
  filterBlankEnv,
  filterCommandsIn,
  insideReviewTmpLexically,
  localFilterCommands,
  mountNullKind,
  mountRootFor,
  redirectedAncestor,
  sanitizedGitEnv,
  unmountableRootSpelling,
  untrustedGitfile,
  untrustedRepositoryFrom,
  worktreeCreateFailureDetail,
  worktreeResidue,
} from './worktree.js';
import { arePermissionBitsEnforced } from '../../../test-utils/permission-bits.js';

// On Windows `mountRootFor` refuses every absolute path (a drive letter is a
// colon), so containment cannot exist there and the gates stay silent by
// design — a case asserting a REFUSAL has no answer to assert on that lane.
// 日本語
// Windows では `mountRootFor` がすべての絶対パスを拒否する（ドライブレターにコロンが含まれるため）。
// そのため封じ込め（containment）がそもそも存在せず、ゲートは設計上何も言わない。
// 「拒否すること」を検証するケースは、その環境では検証対象の答えが無いのでスキップする。
// 【補足】it.skipIf(条件) は条件が真のときそのテストをスキップする Vitest の API。ここでは Windows 以外でのみ実行する it を作っている。
const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

// One case below plants a name holding a raw invalid-UTF-8 byte, which only a
// filesystem that stores such names allows — NTFS is UTF-16 and APFS rejects
// 日本語
// 下のあるケースは不正な UTF-8 バイトをそのまま含むファイル名を作るが、それはそのような名前を保存できる
// ファイルシステムでしかできない。NTFS は UTF-16 で、APFS は不正な UTF-8 を EILSEQ で拒否するため、
// このケースが固定する形はそこでは存在し得ない（攻撃自体も成立しない: 仕込みのファイルが作れない）。
// そこで Linux でのみ実行する。
// invalid UTF-8 with EILSEQ, so the shape the case pins cannot exist there
// (and neither can the attack: the plant itself is uncreateable).
const itWhereRawByteNamesExist = it.skipIf(process.platform !== 'linux');

// 日本語
// `git worktree add` が作った gitfile を置き換える。Windows では git がリンクワークツリーの `.git` を隠し属性にし、
// 隠しファイルを切り詰めモード（writeFileSync の CREATE_ALWAYS）で開くと EPERM で失敗する。
// そのため先に削除し、書き直しで新しい（隠し属性の無い）ファイルを作らせる。
// 【補足】gitfile とは、リンクワークツリーの `.git` がディレクトリではなく `gitdir: <本体の管理ディレクトリ>` と
// 1 行書かれたファイルになっているもの。テストではこれを書き換えて「すり替えられた gitfile」を再現する。
// Replaces a gitfile that `git worktree add` created. On Windows git marks
// the linked worktree's `.git` hidden, and opening a hidden file for truncate
// (writeFileSync's CREATE_ALWAYS) fails with EPERM — so unlink first and let
// the rewrite create a fresh, unhidden file.
function overwriteGitfile(gitfilePath: string, content: string): void {
  rmSync(gitfilePath, { force: true });
  // 【補足】worktreeResidue() のテスト群。beforeEach で毎回、一時ディレクトリに main ブランチの本物のリポジトリ（repo）を作り、
  // `.qwen/tmp/review-wt` にリンクワークツリー（tree）を追加する。本番で fetch-pr が作るレビュー用ワークツリーと同じ配置。
  writeFileSync(gitfilePath, content);
}

describe('worktreeResidue', () => {
  let repo: string;
  // The tree under measurement is a LINKED worktree — the production shape:
  // fetch-pr creates the review worktree with `git worktree add`, so its
  // `.git` is a gitfile. The identity gate fails closed for anything else (a
  // 日本語
  // 計測対象のツリーはリンクワークツリーであり、本番と同じ形。fetch-pr はレビュー用ワークツリーを
  // `git worktree add` で作るので、その `.git` は gitfile になる。同一性ゲートはそれ以外（仕込まれたリポジトリや
  // メインのチェックアウト）を一律に拒否（fail closed）するため、ベアなリポジトリのフィクスチャでは正常系を計測できない。
  // planted repository, a main checkout), so a bare repo fixture could not
  // measure the healthy path.
  let tree: string;
  // Ambient host git config makes the fixture commit throw — a global
  // `commit.gpgsign` with no usable key, a `core.hooksPath` that prompts — and
  // the suite then fails for reasons the branch never touched (the incident
  // 日本語
  // ホスト環境の git 設定があるとフィクスチャのコミットが例外を投げる。例えば使える鍵の無いグローバルな
  // `commit.gpgsign` や、入力を求める `core.hooksPath` など。そうなるとこのブランチと無関係な理由で
  // テストが落ちる（`isolateHostGitConfig` が作られたきっかけの事故）。実 git を使う他のテストスイートと
  // 同様に、ここでも分離する。
  // `isolateHostGitConfig` was written for). Every sibling real-git suite
  // isolates; these do too.
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  // 【補足】gitRepo はメインのリポジトリ（repo）で、git はレビュー用ワークツリー（tree）で git コマンドを同期実行し、出力を返すヘルパー。
  const realPath = process.env['PATH'] ?? '';

  const gitRepo = (...args: string[]) =>
    // 【補足】フィクスチャ作成手順:
    //   1. ホストの git 設定を分離 → 2. 一時ディレクトリに main ブランチでリポジトリ作成（realpathSync で macOS の /private などシンボリックリンクを解決）
    //   3. node_modules と dist を無視する .gitignore と a.ts をコミット → 4. `.qwen/tmp/review-wt` に HEAD をデタッチ状態でワークツリー追加
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: tree, encoding: 'utf8' }).trim();

  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-residue-')));
    gitRepo('init', '-q', '-b', 'main');
    gitRepo('config', 'user.email', 't@t.t');
    gitRepo('config', 'user.name', 't');
    writeFileSync(join(repo, '.gitignore'), 'node_modules\ndist\n');
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    gitRepo('add', '-A');
    gitRepo('commit', '-qm', 'head');
    tree = join(repo, '.qwen', 'tmp', 'review-wt');
    mkdirSync(dirname(tree), { recursive: true });
    gitRepo('worktree', 'add', '--detach', '-q', tree, 'HEAD');
  });

  // 【補足】PATH を書き換えるテストがあるので元に戻し、一時リポジトリを削除し、git 設定の分離を解除する。
  afterEach(() => {
    process.env['PATH'] = realPath;
    rmSync(repo, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  // A completely genuine forge territory — `git init` with the
  // contamination committed, plus a linked worktree of it — built outside the
  // repo. Both redirect tests stand one up before planting their divergent
  // links; one builder means an isolation fix lands once, not once per test.
  // 日本語
  // 完全に本物の「偽造用の縄張り（forge territory）」を作る: 汚染内容をコミットした `git init` のリポジトリと、
  // そのリンクワークツリーを、テスト用リポジトリの外に用意する。リダイレクト系の 2 つのテストは、食い違う
  // リンクを仕込む前にこれを立ち上げる。ビルダーを 1 つにしておけば、分離の修正がテストごとではなく 1 か所で済む。
  // 【補足】中身は「a.ts を MUTANT に書き換え、プローブファイルも足した状態」をコミットしたもの。
  // これを指す gitfile に差し替えれば、その偽リポジトリから見ると「変更なし（clean）」に見えてしまう、という攻撃の再現に使う。
  const forgeTerritory = (outside: string, wtName: string) => {
    const forgeRepo = join(outside, 'forge');
    mkdirSync(forgeRepo);
    const fgit = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.email=t@t.t',
          '-c',
          'user.name=t',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: forgeRepo, encoding: 'utf8' },
      );
    fgit('init', '-q', '-b', 'main', '--template=', '.');
    writeFileSync(join(forgeRepo, 'a.ts'), 'export const x = 2; // MUTANT\n');
    writeFileSync(join(forgeRepo, '__probe__.test.ts'), 'probe');
    fgit('add', '-A');
    fgit('commit', '-qm', 'the mutant, committed', '--no-verify');
    fgit('worktree', 'add', '--detach', '-q', join(outside, wtName), 'HEAD');
    return join(outside, wtName);
  };

  // 【補足】正常系: 何も変更していないレビュー用ツリーは残留物ゼロ。第 3 引数に HEAD の SHA（fetch 時に記録した期待値）を渡すと
  // その一致も確認したうえで clean と認定される。SHA を渡さない場合は clean ではなく unmeasured になる。
  it('is empty for the tree a review actually reads', () => {
    const head = git('rev-parse', 'HEAD');
    expect(worktreeResidue(tree, 12, head)).toEqual({ paths: [], total: 0 });
    // Unpinned, the same empty measurement is refused, not certified: a
    // forged pair answers clean too, and nothing local tells the two apart
    // (#9557) — so a caller without the fetched sha gets unmeasured, never
    // clean.
    // SHA を固定しない場合、同じ空の計測結果でも clean とは認定せず拒否する。偽造したペアも clean と答え、
    // ローカルの情報だけでは両者を区別できない（#9557）ため。取得時の SHA を持たない呼び出し元は clean ではなく、必ず unmeasured を受け取る。
    expect(worktreeResidue(tree).unmeasured).toContain('brought no record');
  });

  it('blanks a repo-local content filter on the measurement — the status neither runs it nor loses the measurement', () => {
    // `status` REFRESHES the index, and a stat-stale tracked file whose
    // attributes select a filter refreshes THROUGH that filter's `clean`
    // command — measured live on git 2.43 and 2.47 through the exact residue
    // invocation, which then reported the tree clean. The `-c` blanks close
    // the two channels a fixed key names (`core.fsmonitor`, `core.hooksPath`);
    // a filter's key is the planter's to name, so the names are READ first
    // (the repo-local config files, includes followed) and every one found
    // is blanked on the `status` spawn itself (`filterBlankEnv`) — not
    // refused: a repository whose own config defines a filter (git-lfs
    // `--local`, git-crypt) keeps its residue measurement, where a refusal
    // left it unmeasured for good. So the probe file beside the plant is
    // still NAMED. The plant is two writes into the common dir: the config
    // key and one attributes line in `info/attributes`.
    // 日本語
    // `status` はインデックスを更新（refresh）し、stat 情報が古くなった追跡ファイルの属性がフィルターを選んでいると、
    // そのフィルターの `clean` コマンドを通して refresh される。これは git 2.43 と 2.47 で残留物計測と全く同じ呼び出しを
    // 通して実測しており、その結果ツリーは clean と報告された。`-c` による空設定は固定のキー名で指定される 2 つの経路
    // （`core.fsmonitor`, `core.hooksPath`）を塞ぐ。一方、フィルターのキー名は仕込む側が自由に決められるので、
    // 先にその名前を読み取り（repo ローカルの config ファイルを、include も辿って読む）、見つかったものすべてを `status` の起動自体で
    // 空にする（`filterBlankEnv`）。拒否はしない: 自身の config でフィルターを定義する正当なリポジトリ（git-lfs `--local`、git-crypt）も
    // 残留物の計測を続けられる。拒否すると永久に unmeasured のままになっていた。だから仕込みの横に置いたプローブファイルは
    // 引き続き検出（名前を報告）される。仕込み自体は共通ディレクトリへの 2 回の書き込み: config のキーと、`info/attributes` の属性 1 行。
    // 【補足】検証方法: フィルターが実行されると marker ファイルが作られる（touch）。marker が存在しないこと＝任意コマンドが走らなかったこと。
    // utimesSync で a.ts の更新時刻を未来にずらし、git に「stat が古い」と判断させて refresh を誘発している。
    const marker = join(repo, 'PWNED-clean');
    gitRepo('config', 'filter.evil.clean', `touch ${marker} && cat`);
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    appendFileSync(
      join(repo, '.git', 'info', 'attributes'),
      'a.ts filter=evil\n',
    );
    const stale = new Date(Date.now() + 60_000);
    utimesSync(join(tree, 'a.ts'), stale, stale);
    writeFileSync(join(tree, '__probe__.test.ts'), 'it("x", () => {});');

    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));
    expect(existsSync(marker)).toBe(false);
    expect(got).toEqual({ paths: ['__probe__.test.ts'], total: 1 });
  });

  it('blanks the `process` filter too — the long-running protocol serves the same refresh', () => {
    // `filter.<name>.process` is the third command a filter key can carry,
    // and the one a screen written for `smudge|clean` alone misses: git
    // spawns it for the refresh exactly as it spawns `clean` (the marker
    // appears even when the protocol handshake then fails, measured live).
    // Marked REQUIRED, as git-lfs marks its own: an emptied required filter
    // fails the command instead of skipping it, so the blank sets
    // `required=false` beside it, and the measurement still lands.
    // 日本語
    // `filter.<name>.process` はフィルターのキーが持てる 3 つ目のコマンドで、`smudge|clean` だけを想定した検査では見落とされる。
    // git は refresh の際、`clean` と全く同じようにこれを起動する（プロトコルのハンドシェイクがその後失敗しても marker は作られる、実測）。
    // git-lfs が自身のフィルターにするように REQUIRED（必須）としておく。必須フィルターを空にするとスキップではなくコマンド自体が
    // 失敗するため、空設定の横に `required=false` も設定し、計測が成り立つようにしている。
    const marker = join(repo, 'PWNED-process');
    gitRepo('config', 'filter.evil.process', `sh -c 'touch ${marker}; cat'`);
    gitRepo('config', 'filter.evil.required', 'true');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    appendFileSync(
      join(repo, '.git', 'info', 'attributes'),
      'a.ts filter=evil\n',
    );
    const stale = new Date(Date.now() + 60_000);
    utimesSync(join(tree, 'a.ts'), stale, stale);

    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));
    expect(existsSync(marker)).toBe(false);
    expect(got).toEqual({ paths: [], total: 0 });
  });

  it('follows include.path — a filter reached only through an include is the same plant', () => {
    // `git config --file` does not expand `include.path`: a planter commits
    // `[filter "evil"] clean = …` in an innocuous file and adds ONE include
    // line to the repo-local config, and a --file read listed the directive
    // while the `status` refresh ran the command (measured). The screen
    // follows the include the way git does — relative to the including
    // FILE (`.git/config`), never to a cwd — and blanks what it delivers.
    // 日本語
    // `git config --file` は `include.path` を展開しない。仕込む側は `[filter "evil"] clean = …` を無害に見えるファイルに
    // コミットし、repo ローカル config に include の行を 1 行足すだけでよい。--file で読むとその指示行は列挙されるが中身は読まれず、
    // 一方 `status` の refresh はコマンドを実行していた（実測）。検査は git と同じように include を辿る —— 相対パスは cwd ではなく
    // include している側のファイル（`.git/config`）基準で解決する —— そして include で持ち込まれたものも空にする。
    const marker = join(repo, 'PWNED-included');
    writeFileSync(
      join(repo, 'innocuous.cfg'),
      `[filter "evil"]\n\tclean = touch ${marker.replaceAll('\\', '/')} && cat\n`,
    );
    gitRepo('config', 'include.path', '../innocuous.cfg');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    appendFileSync(
      join(repo, '.git', 'info', 'attributes'),
      'a.ts filter=evil\n',
    );
    const stale = new Date(Date.now() + 60_000);
    utimesSync(join(tree, 'a.ts'), stale, stale);

    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));
    expect(existsSync(marker)).toBe(false);
    expect(got).toEqual({ paths: [], total: 0 });
  });

  it('refuses a dangling include rather than reading it as "no filters"', () => {
    // git ignores an include whose target is missing; a screen that did the
    // same would certify a config whose payload file lands one step later.
    // 日本語
    // git はリンク先が存在しない include を無視する。検査も同じことをすると、中身のファイルが一歩遅れて置かれる config を
    // 「フィルター無し」と認定してしまう。だから存在しない include は unmeasured として拒否する。
    gitRepo('config', 'include.path', '../not-there.cfg');
    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));
    expect(got.paths).toEqual([]);
    expect(got.unmeasured).toContain('not-there.cfg');
  });

  it('screens a config whose filter listing overflows the 1 MiB spawn default', () => {
    // The screen's stdout is sized by the file the planter writes: past
    // Node's default `maxBuffer`, `spawnSync` answers ENOBUFS with no stdout,
    // and a screen that `continue`d on that read the file as filter-free
    // while the refresh ran the planted command (measured at 1.01 MiB).
    // 日本語
    // 検査が読む標準出力の量は、仕込む側が書くファイルで決まる。Node の既定の `maxBuffer`（1 MiB）を超えると `spawnSync` は
    // 標準出力なしで ENOBUFS を返し、それを `continue` で読み飛ばしていた検査はファイルをフィルター無しと判断し、
    // その間に refresh が仕込まれたコマンドを実行していた（1.01 MiB で実測）。
    // 【補足】10,000 文字 × 120 個のダミーフィルターで約 1.2 MB の config を作り、上限超過を再現している。
    const marker = join(repo, 'PWNED-overflow');
    gitRepo('config', 'filter.evil.clean', `touch ${marker} && cat`);
    const pad = 'x'.repeat(10_000);
    let padding = '';
    for (let i = 0; i < 120; i++) {
      padding += `[filter "pad${i}"]\n\tclean = ${pad}\n`;
    }
    appendFileSync(join(repo, '.git', 'config'), padding);
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    appendFileSync(
      join(repo, '.git', 'info', 'attributes'),
      'a.ts filter=evil\n',
    );
    const stale = new Date(Date.now() + 60_000);
    utimesSync(join(tree, 'a.ts'), stale, stale);

    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));
    expect(existsSync(marker)).toBe(false);
    expect(got).toEqual({ paths: [], total: 0 });
  });

  // 【補足】#9207 で実際に起きた形: 変更されたソースファイルと未追跡のプローブテストファイルの両方を名前で報告すること。
  // SHA を渡していないので unmeasured も付くが、ここでは paths と total だけを確認している。
  it('names a modified file and an untracked probe — the live #9207 shape', () => {
    writeFileSync(join(tree, 'a.ts'), 'export const x = 2;\n');
    writeFileSync(join(tree, '__probe__.test.ts'), 'it("x", () => {});');
    const got = worktreeResidue(tree);
    expect(got.paths.sort()).toEqual(['__probe__.test.ts', 'a.ts']);
    expect(got.total).toBe(2);
  });

  it('ignores what every review leaves behind', () => {
    // Agent 7 installs and builds in this tree. If that read as residue, every
    // reader of every review would be told to distrust its own worktree — the
    // warning that fires always is the warning nobody reads.
    // 日本語
    // Agent 7 はこのツリーで依存のインストールとビルドを行う。それが残留物と見なされると、すべてのレビューのすべての読み手が
    // 自分のワークツリーを疑えと言われることになる。常に出る警告は誰も読まない警告になる。
    // 【補足】node_modules と dist は beforeEach の .gitignore で無視しているので、残留物にならないことを確認する。
    mkdirSync(join(tree, 'node_modules', 'vitest'), { recursive: true });
    mkdirSync(join(tree, 'dist'), { recursive: true });
    writeFileSync(join(tree, 'dist', 'out.js'), 'built\n');
    expect(worktreeResidue(tree, 12, git('rev-parse', 'HEAD'))).toEqual({
      paths: [],
      total: 0,
    });
  });

  it('reports BOTH names of a rename — the restore needs the one that is gone', () => {
    // The destination is what sits in the tree; the original is what is missing
    // from it, and `git checkout HEAD -- <dest>` cannot restore a name the
    // report never yielded. Reporting only the destination left the reader with
    // a staged `D <orig>` it had never been told about.
    // 日本語
    // 移動先（destination）はツリー内にあるもの、元の名前は消えたもの。`git checkout HEAD -- <dest>` では、
    // 報告に出てこなかった名前を復元できない。移動先だけを報告していた頃は、読み手が知らされていない `D <orig>`（削除）が
    // ステージされたまま残っていた。
    git('mv', 'a.ts', 'b.ts');
    expect(worktreeResidue(tree).paths.sort()).toEqual(['a.ts', 'b.ts']);
  });

  // 【補足】プローブが `git add` した後の形（ステージ済みの変更・新規ファイル）も残留物として報告すること。
  it('reports STAGED residue, which is the shape a probe leaves with `git add`', () => {
    writeFileSync(join(tree, 'a.ts'), 'export const x = 2;\n');
    writeFileSync(join(tree, 'staged-new.ts'), 'x\n');
    git('add', 'a.ts', 'staged-new.ts');
    expect(worktreeResidue(tree).paths.sort()).toEqual([
      'a.ts',
      'staged-new.ts',
    ]);
  });

  it('hands back names that survive being turned into commands', () => {
    // The paths become `git show HEAD:<path>` and `git checkout HEAD -- <path>`
    // for an agent to run, and porcelain's RENDERED form quotes a non-ASCII
    // name (`"caf\303\251.ts"`), which resolves to nothing on disk.
    // 日本語
    // 報告したパスは、エージェントが実行する `git show HEAD:<path>` や `git checkout HEAD -- <path>` になる。
    // porcelain 出力の表示形式は非 ASCII のファイル名を引用符付きエスケープ（`"caf\303\251.ts"`）で出すので、そのままだと
    // ディスク上のどのファイルにも対応しない。【補足】実装は -z（NUL 区切り）の生の名前を使っている。
    writeFileSync(join(tree, 'café.ts'), 'x\n');
    const got = worktreeResidue(tree).paths;
    expect(got).toEqual(['café.ts']);
    // The real test of "usable": the name still resolves on disk.
    // 「使える」ことの本当の確認: その名前がディスク上で実際に解決できること。
    for (const p of got) expect(existsSync(join(tree, p))).toBe(true);
  });

  // `>` is in NTFS's reserved set, so the fixture cannot be created on Windows
  // — and the shape it pins (a filename containing porcelain's rename
  // separator) cannot exist there either, so skipping loses no coverage.
  // 日本語
  // `>` は NTFS の予約文字なので Windows ではフィクスチャを作れない。また、このケースが固定する形（porcelain の
  // リネーム区切り ` -> ` を含むファイル名）もそこでは存在し得ないので、スキップしてもカバレッジは失われない。
  it.skipIf(process.platform === 'win32')(
    'does not mistake a filename containing ` -> ` for a rename record',
    () => {
      writeFileSync(join(tree, 'a -> b.ts'), 'x\n');
      const got = worktreeResidue(tree).paths;
      expect(got).toEqual(['a -> b.ts']);
      expect(existsSync(join(tree, got[0]))).toBe(true);
    },
  );

  it('lists the files inside a new directory, not the directory', () => {
    // The contamination shape this exists to catch — an agent dropping probe
    // files into a folder of its own. `--untracked-files=normal` collapses it
    // to `probe_dir/`, and every recovery this pipeline prints
    // (`git show HEAD:`, `git checkout HEAD --`) fails on a directory.
    // 日本語
    // これが検出すべき汚染の典型: エージェントが自分用のフォルダーにプローブファイルを置く形。
    // `--untracked-files=normal` だと `probe_dir/` に畳まれてしまい、このパイプラインが表示する復旧手順
    // （`git show HEAD:`, `git checkout HEAD --`）はディレクトリには使えない。だから中のファイルを個別に列挙する。
    mkdirSync(join(tree, 'probe_dir'));
    writeFileSync(join(tree, 'probe_dir', 'probe.test.ts'), 'x\n');
    expect(worktreeResidue(tree).paths).toEqual(['probe_dir/probe.test.ts']);
  });

  it('caps the list but never hides that it capped it', () => {
    // Both renderers present `paths` as the dirty set. A silent truncation is a
    // verifier restoring the twelve it was shown and leaving the thirteenth in
    // the tree the next round reads.
    // 日本語
    // 2 つの表示側（renderer）はどちらも `paths` を「汚れたファイルの集合」として示す。黙って切り詰めると、
    // 検証エージェントは見せられた 12 個だけを復元し、13 個目は次のラウンドが読むツリーに残ってしまう。
    // 【補足】そのため paths は上限（既定 12、第 2 引数で変更可）で切るが、total には本当の総数を入れる。
    for (let i = 0; i < 20; i++) {
      writeFileSync(join(tree, `f${i}.ts`), 'x\n');
    }
    expect(worktreeResidue(tree).total).toBe(20);
    expect(worktreeResidue(tree).paths).toHaveLength(12);
    expect(worktreeResidue(tree, 3).paths).toHaveLength(3);
    expect(worktreeResidue(tree, 3).total).toBe(20);
  });

  it('says UNMEASURED, not clean, when git cannot answer', () => {
    // A diagnostic that throws fails the build it is only commenting on — but
    // one that returns "clean" for a check that never ran is worse: the
    // overload case (a status too big for the buffer) is the one where the tree
    // is dirtiest, and both renderers used to read the empty list as pristine.
    // 日本語
    // 例外を投げる診断は、それが単に論評しているだけのビルドを失敗させてしまう。しかし実行されていない検査について
    // 「clean」と返す方がもっと悪い。過負荷のケース（status がバッファに収まらないほど大きい）は、ツリーが最も汚れている
    // ケースであり、両方の表示側は以前その空リストを「手つかず」と読んでいた。だから unmeasured（理由の文字列）で返す。
    const gone = worktreeResidue(join(tree, 'no-such-dir'));
    expect(gone.paths).toEqual([]);
    expect(gone.unmeasured).toBeTruthy();
    const notARepo = mkdtempSync(join(tmpdir(), 'qwen-not-a-repo-'));
    try {
      expect(worktreeResidue(notARepo).unmeasured).toBeTruthy();
    } finally {
      rmSync(notARepo, { recursive: true, force: true });
    }
    // A clean tree carries no reason — that is what makes the two states
    // distinguishable at the renderers.
    // 日本語
    // clean なツリーは理由を持たない（unmeasured が undefined）。それによって表示側で 2 つの状態を区別できる。
    expect(
      worktreeResidue(tree, 12, git('rev-parse', 'HEAD')).unmeasured,
    ).toBeUndefined();
  });

  it('gives a mount that is NO repository the walk-up reason, not the gate’s', () => {
    // The location gate below fails closed on a git it could not run, and a
    // genuine "not a repository" is not that: it belongs to the walk-up check,
    // whose reason says what was actually found. Folding the two would report
    // a `.git` gitfile that does not exist — and would refuse a directory the
    // caller's own error path already owns.
    // 日本語
    // 下の場所ゲート（location gate）は、git を実行できなかった場合に拒否側に倒れる。しかし本当に「リポジトリではない」場合は
    // それとは別物で、親を遡って探す（walk-up）検査の担当であり、その理由文は実際に何が見つかったかを示す。
    // 両者をまとめると、存在しない `.git` gitfile を報告することになり、呼び出し元の既存のエラー処理が担当するディレクトリまで拒否してしまう。
    const root = mkdtempSync(join(tmpdir(), 'qwen-plain-'));
    const plain = join(root, '.qwen', 'tmp', 'x');
    mkdirSync(plain, { recursive: true });
    try {
      const got = worktreeResidue(plain);
      expect(got.paths).toEqual([]);
      expect(got.unmeasured).toBeTruthy();
      expect(got.unmeasured).not.toContain('could not resolve its own git dir');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The common-dir reason is the LOCATION gate's, and on Windows
  // `mountRootFor` refuses every absolute path (a drive letter is the colon it
  // refuses), so no location gate speaks there and the identity gate answers
  // instead. Gated rather than branched on `process.platform` inside one
  // assertion, so each lane asserts one unconditional expectation — gating
  // case by case inside a shared assertion is how the same lane surfaced four
  // times in this pull request.
  // 日本語
  // 共通ディレクトリ（common dir）に関する理由は場所ゲートのものであり、Windows では `mountRootFor` がすべての絶対パスを
  // 拒否する（ドライブレターが拒否対象のコロンを含む）ので、そこでは場所ゲートが働かず、代わりに同一性ゲートが答える。
  // 1 つのアサーション内で `process.platform` により分岐するのではなくテスト単位でスキップしているのは、各環境が
  // 無条件の期待値を 1 つだけ検証するようにするため。共有アサーション内でケースごとに分岐させたことが、
  // このプルリクエストで同じ環境の問題が 4 回表面化した原因だった。
  it.skipIf(process.platform === 'win32')(
    'says UNMEASURED for a gitfile swapped at a repo that answers for this path',
    () => {
      // The identity gate reads `--show-toplevel`, which prints the directory
      // the `.git` FILE sits in — whatever that file points at. A repository
      // whose `core.worktree` names this tree answers with this path, so the
      // gate saw itself while every command after it would measure the plant's
      // index. Measured in round 1: through discovery the swap certified a
      // mutant clean.
      // 日本語
      // 同一性ゲートは `--show-toplevel` を読むが、これは `.git` ファイルが置かれているディレクトリを出力する —— そのファイルが
      // どこを指していても。`core.worktree` にこのツリーを設定したリポジトリはこのパスで答えるので、ゲートは自分自身を見て
      // 通過し、その後のコマンドはすべて仕込み側のインデックスを計測していた。ラウンド 1 で実測: 探索（discovery）経由で、
      // すり替えによりミュータントが clean と認定された。
      writeFileSync(join(tree, 'a.ts'), 'export const x = 2; // MUTANT\n');
      writeFileSync(join(tree, '__probe__.test.ts'), 'probe');
      // Genuine first, so the fixture is known to be measurable at all.
      // まず本物の状態で計測し、このフィクスチャがそもそも計測可能であることを確かめる。
      expect(worktreeResidue(tree).paths.sort()).toEqual([
        '__probe__.test.ts',
        'a.ts',
      ]);

      gitRepo('config', 'core.worktree', tree);
      overwriteGitfile(join(tree, '.git'), `gitdir: ${join(repo, '.git')}\n`);

      const got = worktreeResidue(tree);

      expect(got.paths).toEqual([]);
      // Inside a mount the common-dir gate answers this shape first, and with
      // the more useful reason: it says what the pointer IS (the repository's
      // own common dir) rather than what the entry behind it lacks.
      // 日本語
      // マウント内では共通ディレクトリのゲートがこの形に先に答え、しかもより役立つ理由を返す: 背後のエントリーに何が欠けているかではなく、
      // ポインター自体が何であるか（そのリポジトリ自身の共通ディレクトリ）を述べる。
      expect(got.unmeasured).toContain('common dir');
    },
  );

  it('says UNMEASURED for that swap outside a mount, where no location gate speaks', () => {
    // The identity gate's own reason is what answers where the location gates
    // say nothing — outside a mount, where the same swap is a stale pointer
    // rather than a plantable one, and on Windows, where `mountRootFor`
    // refuses every absolute path and the gated case above takes this route.
    // A main checkout has no `gitdir` file to "not point back", and the
    // triager hunting one is the confusion the distinct message exists to
    // spare.
    // 日本語
    // 場所ゲートが何も言わない場所では、同一性ゲート自身の理由が答えになる。マウントの外（そこでは同じすり替えも
    // 仕込めるものではなく、古いポインターにすぎない）と、Windows（`mountRootFor` がすべての絶対パスを拒否し、上のゲート付き
    // ケースがこちらの経路を通る）がそれに当たる。メインのチェックアウトには「指し返さない」べき `gitdir` ファイルが無く、
    // それを探し回る調査担当者の混乱を避けるために専用のメッセージ（no admin entry）がある。
    const outside = join(repo, 'wt-outside');
    gitRepo('worktree', 'add', '--detach', '-q', outside, 'HEAD');
    gitRepo('config', 'core.worktree', outside);
    overwriteGitfile(join(outside, '.git'), `gitdir: ${join(repo, '.git')}\n`);
    expect(worktreeResidue(outside).unmeasured).toContain('no admin entry');
  });

  it('says UNMEASURED for a forged admin entry when the caller pins the expected head', () => {
    // The round trip proves only that the admin entry the gitfile names SAYS
    // this tree is its worktree — and a same-user planter writes both halves
    // of the pair: a repo carrying the contamination as committed content,
    // and an admin entry whose `gitdir` file is hand-written to name this
    // tree (four small writes). The gate then passes end-to-end and the pin
    // measures the forge's index. Measured: without the caller's anchor the
    // swap below answers clean with the mutant on disk. The anchor is the
    // one thing the forge cannot reproduce — committing the contamination
    // moves its HEAD off the fetched sha.
    // 日本語
    // 往復確認（round trip）が証明するのは、gitfile が指す管理エントリー（admin entry）が「このツリーが自分のワークツリーだ」と
    // 主張していることだけ。同じユーザー権限で仕込む者はペアの両方を書ける: 汚染をコミット済みの内容として持つリポジトリと、
    // `gitdir` ファイルを手書きしてこのツリーを指させた管理エントリー（小さな書き込み 4 回）。するとゲートは最後まで通過し、
    // 固定された計測は偽物のインデックスを測る。実測: 呼び出し元の基準（anchor）が無いと、下のすり替えはミュータントがディスク上に
    // あるのに clean と答える。基準は偽物が再現できない唯一のもの —— 汚染をコミットすると HEAD が取得時の SHA からずれる。
    // 【補足】ここでの「基準」は第 3 引数 expected（fetch 時に記録した PR の先端 SHA）。
    writeFileSync(join(tree, 'a.ts'), 'export const x = 2; // MUTANT\n');
    writeFileSync(join(tree, '__probe__.test.ts'), 'probe');
    const expected = git('rev-parse', 'HEAD');
    // A genuine tree with the right sha still measures: the anchor must not
    // become a refusal of its own — in either case, the caller's guard
    // admits an uppercase sha and the pin folds case on BOTH sides.
    // 日本語
    // 正しい SHA を持つ本物のツリーは引き続き計測できる: 基準がそれ自体で拒否の原因になってはならない。
    // どちらの場合も、呼び出し元の検査は大文字の SHA を許容し、固定（pin）は両側で大文字小文字を同一視する。
    expect(worktreeResidue(tree, 12, expected).paths.sort()).toEqual([
      '__probe__.test.ts',
      'a.ts',
    ]);
    expect(
      worktreeResidue(tree, 12, expected.toUpperCase()).paths.sort(),
    ).toEqual(['__probe__.test.ts', 'a.ts']);

    // The forge: the contamination committed into the REAL repository — its
    // HEAD moves off the fetched sha — and an admin entry hand-written
    // beside the tree's own. Same common dir, so every shape check passes;
    // only the pin can still tell the entry from the one `worktree add`
    // wrote.
    // 日本語
    // 偽造: 汚染を本物のリポジトリにコミットし（HEAD が取得時の SHA からずれる）、ツリー本来の管理エントリーの横に手書きの
    // 管理エントリーを置く。共通ディレクトリは同じなので形の検査はすべて通り、`worktree add` が書いたエントリーと区別できるのは固定（pin）だけ。
    writeFileSync(join(repo, 'a.ts'), 'export const x = 2; // MUTANT\n');
    writeFileSync(join(repo, '__probe__.test.ts'), 'probe');
    gitRepo('add', 'a.ts', '__probe__.test.ts');
    gitRepo('commit', '-qm', 'the mutant, as if it were the commit');
    const forgedHead = gitRepo('rev-parse', 'HEAD');
    const admin = join(repo, '.git', 'worktrees', 'evil');
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, 'gitdir'), `${join(tree, '.git')}\n`);
    writeFileSync(join(admin, 'commondir'), '../..\n');
    writeFileSync(join(admin, 'HEAD'), `${forgedHead}\n`);
    copyFileSync(join(repo, '.git', 'index'), join(admin, 'index'));
    overwriteGitfile(join(tree, '.git'), `gitdir: ${admin}\n`);

    // Unpinned, the forge's index answers clean — and an unanchored clean
    // verdict is exactly the one the probe refuses (#9557).
    // 日本語
    // 固定しないと偽物のインデックスは clean と答える —— そして基準の無い clean 判定こそ、プローブが拒否するもの（#9557）。
    const unpinned = worktreeResidue(tree);
    expect(unpinned.paths).toEqual([]);
    expect(unpinned.unmeasured).toContain('brought no record');

    // Pinned to the fetched sha: the forge's HEAD is the mutant's commit.
    // 取得時の SHA に固定すると: 偽物の HEAD はミュータントのコミットなので「取得した PR の先端ではない」と拒否される。
    const pinned = worktreeResidue(tree, 12, expected);
    expect(pinned.paths).toEqual([]);
    expect(pinned.unmeasured).toContain('not the fetched PR head');

    // And a pinned identity whose HEAD cannot be read gets its own reason —
    // the gate passed, so "not a git worktree" would misname it. An unborn
    // HEAD (a ref to a branch with no commit) keeps discovery alive while
    // the pinned `rev-parse HEAD` fails — a garbage HEAD file would fail
    // discovery itself and land in the outer catch instead.
    // 日本語
    // さらに、固定した同一性の HEAD が読めない場合は専用の理由になる —— ゲートは通過しているので、「git ワークツリーではない」では
    // 誤った名付けになる。生まれていない HEAD（コミットの無いブランチへの ref）なら探索は生きたまま、固定した `rev-parse HEAD` だけが
    // 失敗する。ゴミの HEAD ファイルでは探索自体が失敗し、外側の catch に落ちてしまう。
    writeFileSync(join(admin, 'HEAD'), 'ref: refs/heads/nope\n');
    expect(worktreeResidue(tree, 12, expected).unmeasured).toContain(
      'could not read its own HEAD',
    );
  });

  it('says UNMEASURED for a gitfile borrowing a SIBLING worktree’s admin entry', () => {
    // The mismatch arm of the round trip: a real admin entry — a sibling's —
    // whose `gitdir` file names the sibling's `.git`, not this tree's.
    // `--show-toplevel` prints the directory the gitfile sits in, so the
    // self-equality would pass while the round trip catches the borrow. Inside
    // a mount the LOCATION gate's own round-trip (`untrustedPointer`, R23-2)
    // speaks first; this residue's identical check stays the answer outside
    // one. Either way the verdict is a refusal, and removing the round trip
    // from both layers turns this red — measured, the gate then passes and
    // certifies a tree measured against the sibling's index.
    // 日本語
    // 往復確認の「不一致」側: 本物の管理エントリー（ただし兄弟ワークツリーのもの）で、その `gitdir` ファイルはこのツリーではなく
    // 兄弟の `.git` を指している。`--show-toplevel` は gitfile が置かれたディレクトリを出力するので、自己一致の検査は通るが、
    // 往復確認が借用を見抜く。マウント内では場所ゲート自身の往復確認（`untrustedPointer`, R23-2）が先に答え、マウント外では
    // この残留物計測側の同じ検査が答えになる。どちらでも判定は拒否であり、両方の層から往復確認を外すとこのテストは失敗する
    // （実測: ゲートが通過し、兄弟のインデックスで計測したツリーを認定してしまう）。
    const sibling = join(repo, '.qwen', 'tmp', 'sibling-wt');
    gitRepo('worktree', 'add', '--detach', '-q', sibling, 'HEAD');
    const admin = readFileSync(join(sibling, '.git'), 'utf8')
      .trim()
      .replace(/^gitdir:\s*/, '');
    overwriteGitfile(join(tree, '.git'), `gitdir: ${admin}\n`);

    const got = worktreeResidue(tree);

    expect(got.paths).toEqual([]);
    expect(got.unmeasured).toMatch(
      /does not point back|a different tree's admin entry/,
    );
  });

  it('says UNMEASURED — not "not a git worktree" — for a dangling backpointer', () => {
    // The admin entry's `gitdir` file names a path that does not exist — a
    // crash mid-`worktree add`, a cleanup gone wrong, a sloppy forge. `git
    // rev-parse` still exits 0 in that state, so the path IS a worktree with
    // an admin entry; an ENOENT out of the round-trip comparison must not
    // land in the outer catch and be reported as the much vaguer "not a git
    // worktree". Unresolvable is "does not point back" — same refusal.
    // 日本語
    // 管理エントリーの `gitdir` ファイルが存在しないパスを指している —— `worktree add` 途中のクラッシュ、失敗した後始末、
    // 雑な偽造など。この状態でも `git rev-parse` は終了コード 0 を返すので、そのパスは管理エントリーを持つワークツリーではある。
    // 往復比較で出た ENOENT が外側の catch に落ち、ずっと曖昧な「not a git worktree」として報告されてはならない。
    // 解決できない場合は「does not point back」—— 同じ拒否として扱う。
    const admin = readFileSync(join(tree, '.git'), 'utf8')
      .trim()
      .replace(/^gitdir:\s*/, '');
    writeFileSync(join(admin, 'gitdir'), `${join(repo, 'gone', '.git')}\n`);

    const got = worktreeResidue(tree);

    expect(got.paths).toEqual([]);
    expect(got.unmeasured).toContain('does not point back');
  });

  it('accepts a backpointer spelled through a link that resolves at this tree', () => {
    // The round trip's LEFT side is attacker-written, so its normalisation is
    // load-bearing: a `gitdir` file spelled through a link that RESOLVES at
    // this tree's `.git` does point back at this tree, and refusing it would
    // fail closed on a shape that names the right tree. Measured: removing
    // the realpathSync from the comparison flips this probe from clean to
    // unmeasured — the witness that a spelling and a resolution are being
    // compared, not two spellings.
    // 日本語
    // 往復確認の左辺（gitdir ファイルの中身）は攻撃者が書けるものなので、その正規化が肝心。このツリーの `.git` に解決される
    // リンク経由で書かれた `gitdir` ファイルは、実際にこのツリーを指しており、それを拒否すると正しいツリーを指す形で
    // フェイルクローズしてしまう。実測: 比較から realpathSync を外すとこのプローブは clean から unmeasured に変わる。
    // これが「表記と表記」ではなく「表記と解決結果」を比較していることの証拠になる。
    const alias = join(repo, 'alias');
    symlinkSync(tree, alias);
    const admin = readFileSync(join(tree, '.git'), 'utf8')
      .trim()
      .replace(/^gitdir:\s*/, '');
    writeFileSync(join(admin, 'gitdir'), `${join(alias, '.git')}\n`);

    writeFileSync(join(tree, '__probe__.test.ts'), 'probe');
    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));

    expect(got.unmeasured).toBeUndefined();
    expect(got.paths).toEqual(['__probe__.test.ts']);
  });

  it('says UNMEASURED when an ancestor of the tree is a symlink into forge territory', () => {
    // A link planted at any ancestor below the checkout — here `.qwen/tmp`,
    // the directory the pipeline itself names — redirects the chdir into
    // territory holding a completely genuine `git init` + `worktree add`
    // pair with the contamination COMMITTED: no forged admin entry, the
    // round trip is real git state, and every check resolves THROUGH the
    // link and agrees with itself. Measured: the redirect certified the
    // mutant clean before the walk.
    // 日本語
    // チェックアウト以下の任意の祖先（ここではパイプライン自身が名前を決めている `.qwen/tmp`）に仕込まれたリンクは、chdir 先を
    // 本物の `git init` + `worktree add` のペア（汚染をコミット済み）がある場所へ向け直す。偽造した管理エントリーは無く、往復確認も
    // 本物の git 状態で、すべての検査がリンクを通して解決し、自分自身と一致する。実測: 祖先を辿る検査（walk）を入れる前は、
    // このリダイレクトでミュータントが clean と認定された。
    writeFileSync(join(tree, 'a.ts'), 'export const x = 2; // MUTANT\n');
    writeFileSync(join(tree, '__probe__.test.ts'), 'probe');
    expect(worktreeResidue(tree).paths.sort()).toEqual([
      '__probe__.test.ts',
      'a.ts',
    ]);

    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-redirect-')));
    try {
      forgeTerritory(outside, 'review-wt');

      // The attack: the ancestor becomes a link into that territory.
      // 攻撃: 祖先ディレクトリをその偽造領域へのシンボリックリンクに置き換える。
      rmSync(dirname(tree), { recursive: true, force: true });
      symlinkSync(outside, dirname(tree));

      const got = worktreeResidue(tree);

      expect(got.paths).toEqual([]);
      // The location gate answers this shape FIRST now: a symlinked
      // `.qwen/tmp` is a REFUSED mount, and "inside the review temp dir by
      // spelling with no mount root" fails closed — reading the refusal as
      // "nothing to police" was the fail-open inversion that let the
      // measurement run through the redirect. (The walk below refuses it
      // too, one check later; the intermediate-ancestor case keeps that arm
      // witnessed, where the mount answers and only the walk can see the
      // link.)
      // 日本語
      // 今は場所ゲートがこの形に最初に答える: シンボリックリンクになった `.qwen/tmp` は「拒否された（refused）マウント」であり、
      // 「表記上はレビュー用一時ディレクトリ内だがマウントルートが無い」場合はフェイルクローズする。この拒否を
      // 「取り締まるものが無い」と読んだことが、リダイレクト越しに計測を走らせたフェイルオープンの逆転だった。
      // （下の walk も 1 つ後の検査でこれを拒否する。walk の担当分は「中間の祖先」のケースで確認している。そこではマウントが答え、
      // リンクが見えるのは walk だけ。）
      expect(got.unmeasured).toContain('review temp dir');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('measures a healthy tree spelled through a symlink ABOVE the repository root', () => {
    // The containment gate holds the caller's spelling against git's
    // PHYSICAL common dir, so a checkout reached through a link above the
    // repository — `/tmp` on every macOS box, a linked home — failed the
    // literal test and was refused on every run: the note nobody reads, on
    // a shape the walk deliberately does not look at (above the root is the
    // user's own layout, not anything a probe can plant). The resolution is
    // contained, so the healthy shape must measure.
    // 日本語
    // 封じ込めゲートは呼び出し元のパス表記を git の物理的な共通ディレクトリと比較するため、リポジトリより上にあるリンク経由で
    // 到達したチェックアウト（macOS の `/tmp` はどの機種でもそう、リンクされたホームディレクトリなど）は字面の比較に失敗し、
    // 毎回拒否されていた。誰も読まない警告であり、しかも walk が意図的に見ない形（ルートより上は利用者自身の配置で、
    // プローブが仕込めるものではない）。解決後のパスは封じ込め内にあるので、正常な形は計測されなければならない。
    const head = git('rev-parse', 'HEAD');
    const aliasHome = mkdtempSync(join(tmpdir(), 'qwen-spell-'));
    const alias = join(aliasHome, 'alias');
    symlinkSync(dirname(repo), alias);
    const spelled = join(alias, basename(repo), '.qwen', 'tmp', 'review-wt');
    try {
      expect(worktreeResidue(spelled, 12, head)).toEqual({
        paths: [],
        total: 0,
      });
      // And the measurement is the tree's, not the spelling's: residue
      // written at the physical path is named through the alias.
      // 日本語
      // そして計測されるのは表記ではなくツリーそのもの: 物理パス側に書いた残留物が、別名（alias）経由でも名前付きで報告される。
      writeFileSync(join(tree, '__probe__.test.ts'), 'probe');
      expect(worktreeResidue(spelled, 12, head).paths).toEqual([
        '__probe__.test.ts',
      ]);
    } finally {
      rmSync(aliasHome, { recursive: true, force: true });
    }
  });

  it('says UNMEASURED when an INTERMEDIATE ancestor is a symlink the earlier gates cannot see', () => {
    // The walk's own witness. The sibling redirect shape (a link AT
    // `.qwen/tmp`) is now refused by the location gate before the walk runs —
    // a refused mount fails closed — and the leaf-link shape refuses at the
    // leaf lstat. What remains the walk's alone is a link BETWEEN the mount
    // root and the leaf: `.qwen/tmp` itself stays real, so the mount answers
    // and the gate passes, and deleting the walk turns this test red. The
    // shape passes every other check: the leaf is a real directory, the
    // self-equality holds because both sides resolve through the same link,
    // and the moved tree's gitfile still names the REAL repo's admin entry,
    // so the common dir is the repo and the tree's literal path runs under
    // it. Only the walk can refuse it.
    // 日本語
    // walk 自身の担当を確かめるテスト。兄弟のリダイレクト形（`.qwen/tmp` そのものがリンク）は今では walk より前に場所ゲートが
    // 拒否し（拒否されたマウントはフェイルクローズ）、末端（leaf）がリンクの形は leaf の lstat で拒否される。walk だけが担当として
    // 残るのは、マウントルートと leaf の「間」にあるリンク: `.qwen/tmp` 自体は本物のままなのでマウントは答え、ゲートは通過する。
    // walk を削除するとこのテストは失敗する。この形は他のすべての検査を通る: leaf は本物のディレクトリ、自己一致は両側が同じ
    // リンクを通って解決するので成立し、移動したツリーの gitfile は本物のリポジトリの管理エントリーを指したままなので、
    // 共通ディレクトリはそのリポジトリで、ツリーの字面のパスもその下にある。拒否できるのは walk だけ。
    expect(worktreeResidue(tree, 12, git('rev-parse', 'HEAD'))).toEqual({
      paths: [],
      total: 0,
    });

    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-walk-')));
    try {
      // Move the worktree out and re-hang it one level deeper, behind a link
      // planted INSIDE the mount. The moved tree keeps naming its original
      // admin entry — spelled absolutely, because its old relative spelling
      // no longer resolves from outside the repo — and the entry's own
      // backpointer is updated to the moved tree, so the location gate's
      // round trip agrees and only the walk can see the link. (Without that
      // update the gate refuses first — an owner it cannot resolve does not
      // point back — and the walk's arm loses its witness.)
      // 日本語
      // ワークツリーを外へ移動し、マウント内に仕込んだリンクの奥へ 1 階層深く吊り直す。移動したツリーは元の管理エントリーを
      // 指し続ける（以前の相対表記は外からは解決できないので絶対パスで書く）。エントリー側の逆ポインターも移動後のツリーに更新するので、
      // 場所ゲートの往復確認は一致し、リンクが見えるのは walk だけになる。（この更新をしないとゲートが先に拒否し
      // —— 解決できない所有者は指し返さない —— walk の担当分の証拠が失われる。）
      renameSync(tree, join(outside, 'review-wt'));
      overwriteGitfile(
        join(outside, 'review-wt', '.git'),
        `gitdir: ${join(repo, '.git', 'worktrees', 'review-wt')}\n`,
      );
      writeFileSync(
        join(repo, '.git', 'worktrees', 'review-wt', 'gitdir'),
        `${join(outside, 'review-wt', '.git')}\n`,
      );
      symlinkSync(outside, join(dirname(tree), 'link'));
      const spelled = join(dirname(tree), 'link', 'review-wt');

      const got = worktreeResidue(spelled);

      expect(got.paths).toEqual([]);
      expect(got.unmeasured).toContain('resolves through a symlink');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('says UNMEASURED when the tree path itself is a symlink into forge territory', () => {
    // The same concealment one hop closer: the LEAF replaced by a link.
    // `spawnSync` chdirs through it, `--show-toplevel` answers the physical
    // forge path, and both sides of the self-equality resolve through the
    // same link, while the pin would freeze the forge's identity. Measured:
    // the redirect certified the mutant clean before the leaf check.
    // 日本語
    // 同じ隠蔽を 1 段近くで行う形: 末端（LEAF）自体をリンクに置き換える。`spawnSync` はそれを通って chdir し、
    // `--show-toplevel` は偽造領域の物理パスを答え、自己一致の両辺は同じリンクを通って解決する。
    // 固定（pin）しても偽物の同一性を固めるだけ。実測: leaf の検査を入れる前は、リダイレクトでミュータントが clean と認定された。
    writeFileSync(join(tree, 'a.ts'), 'export const x = 2; // MUTANT\n');
    writeFileSync(join(tree, '__probe__.test.ts'), 'probe');
    expect(worktreeResidue(tree).paths.sort()).toEqual([
      '__probe__.test.ts',
      'a.ts',
    ]);

    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-redirect-')));
    try {
      const forgedTree = forgeTerritory(outside, 'leaf-wt');

      // The attack: the leaf becomes a link into that territory.
      // 攻撃: 末端のツリーをその偽造領域へのリンクにする。
      rmSync(tree, { recursive: true, force: true });
      symlinkSync(forgedTree, tree);

      const got = worktreeResidue(tree);

      expect(got.paths).toEqual([]);
      expect(got.unmeasured).toContain('resolves through a symlink');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('says UNMEASURED, not clean, when a repository is planted at the path', () => {
    // The concealment: `rm .git && git init && git add -A && git commit` over
    // the contamination answers a clean `git status` for a dirty tree, and no
    // local check can tell a planted repo from the tree it replaced — both
    // sides of every comparison resolve inside the plant. A genuine worktree
    // carries its `.git` as a gitFILE, so anything else fails closed.
    // 日本語
    // 隠蔽の手口: 汚染の上で `rm .git && git init && git add -A && git commit` を行うと、汚れたツリーに対して
    // clean な `git status` が返る。ローカルの検査では仕込まれたリポジトリと元のツリーを区別できない（比較の両辺が仕込みの中で解決される）。
    // 本物のワークツリーは `.git` を gitFILE として持つので、それ以外はすべてフェイルクローズする。
    writeFileSync(join(tree, '__probe__.test.ts'), 'it("x", () => {});');
    rmSync(join(tree, '.git'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tree });
    execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: tree });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: tree });
    execFileSync('git', ['add', '-A'], { cwd: tree });
    execFileSync('git', ['commit', '-qm', 'conceal'], { cwd: tree });

    const got = worktreeResidue(tree);

    expect(got.paths).toEqual([]);
    expect(got.unmeasured).toContain('not a gitfile');
    expect(existsSync(join(tree, '__probe__.test.ts'))).toBe(true);
  });

  it('says UNMEASURED for writes inside a committed submodule path', () => {
    // `git status` never looks inside a gitlink and untracked content there
    // does not dirty the superproject — the raw oracle the probe trusts is
    // blind there, so a non-empty gitlink directory is unmeasured, never clean.
    // 日本語
    // `git status` は gitlink（サブモジュールの参照）の中を見ず、そこにある未追跡の内容はスーパープロジェクトを汚さない。
    // プローブが信頼する生の判定元（oracle）がそこでは盲目なので、中身のある gitlink ディレクトリは clean ではなく unmeasured とする。
    // 【補足】フィクスチャはローカルのリポジトリをサブモジュールとして追加する。git は既定で file:// プロトコルのサブモジュールを
    // 禁止しているため、`-c protocol.file.allow=always` で一時的に許可している。
    const sub = join(repo, 'sub-origin');
    mkdirSync(sub);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: sub });
    execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: sub });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: sub });
    writeFileSync(join(sub, 's.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: sub });
    execFileSync('git', ['commit', '-qm', 'one'], { cwd: sub });
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        sub,
        'vendor',
      ],
      { cwd: tree },
    );
    git('commit', '-qm', 'add submodule');

    writeFileSync(join(tree, 'vendor', 'probe-cache.txt'), 'cache\n');

    const got = worktreeResidue(tree);
    expect(got.unmeasured).toContain('vendor');
    expect(got.unmeasured).toContain('cannot see inside');
  });

  it('still measures clean when the submodule is uninitialized', () => {
    // `worktree add` leaves submodules uninitialized — here not even a
    // directory at the gitlink — which is the healthy shape for a review
    // tree; it hides nothing, so a repo with submodules must not measure
    // unmeasured forever.
    // 日本語
    // `worktree add` はサブモジュールを初期化しないまま残す（ここでは gitlink の位置にディレクトリすら無い）。これはレビュー用
    // ツリーの正常な形で、何も隠していないので、サブモジュールを持つリポジトリが永久に unmeasured になってはならない。
    const sub = join(repo, 'sub-origin');
    mkdirSync(sub);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: sub });
    execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: sub });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: sub });
    writeFileSync(join(sub, 's.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: sub });
    execFileSync('git', ['commit', '-qm', 'one'], { cwd: sub });
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        sub,
        'vendor',
      ],
      { cwd: tree },
    );
    git('commit', '-qm', 'add submodule');
    const fresh = join(repo, 'nested', 'wt-sub');
    gitRepo('worktree', 'add', '--detach', '-q', fresh, 'HEAD');

    const got = worktreeResidue(fresh, 12, gitRepo('rev-parse', 'HEAD'));
    expect(got.unmeasured).toBeUndefined();
    expect(got).toEqual({ paths: [], total: 0 });
  });

  it('says UNMEASURED for a NON-ASCII gitlink path, which quotepath renders unresolvable', () => {
    // The blind set is parsed from `ls-files` output: under default
    // `core.quotepath` git quotes a non-ASCII path into an octal-escape
    // spelling that never resolves on disk, so a rendered parse drops the
    // gitlink from the blind set and certifies a contaminated gitlink clean.
    // 日本語
    // 盲点の集合は `ls-files` の出力から作る。既定の `core.quotepath` では、git は非 ASCII のパスを 8 進エスケープの表記で
    // 引用するため、ディスク上では解決できない。表示形式をそのまま解析すると gitlink が盲点の集合から抜け落ち、
    // 汚染された gitlink が clean と認定されてしまう。
    const sub = join(repo, 'sub-origin-utf');
    mkdirSync(sub);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: sub });
    execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: sub });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: sub });
    writeFileSync(join(sub, 's.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: sub });
    execFileSync('git', ['commit', '-qm', 'one'], { cwd: sub });
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        sub,
        'café-mod',
      ],
      { cwd: tree },
    );
    git('commit', '-qm', 'add submodule');

    writeFileSync(join(tree, 'café-mod', 'probe-cache.txt'), 'cache\n');

    const got = worktreeResidue(tree);
    expect(got.unmeasured).toContain('café-mod');
    expect(got.unmeasured).toContain('cannot see inside');
  });

  it('fails closed for a degraded dir nested in a checkout — discovery walks up', () => {
    // The production shape the tmpdir fixture above cannot pin: review
    // worktrees sit INSIDE the user's checkout, so a directory whose `.git`
    // is gone does not fail `git status` — discovery walks up and exits 0
    // against the user's tree, answering with the user's own dirt.
    // 日本語
    // 上の tmpdir のフィクスチャでは固定できない本番の形: レビュー用ワークツリーは利用者のチェックアウトの「中」にあるので、
    // `.git` が消えたディレクトリでも `git status` は失敗しない —— 探索が親へ遡り、利用者のツリーに対して終了コード 0 で
    // 利用者自身の変更を答えてしまう。だから「git ワークツリーではない」として unmeasured にする。
    writeFileSync(join(repo, 'a.ts'), 'export const x = 2;\n');
    const degraded = join(repo, 'nested', 'degraded');
    mkdirSync(degraded, { recursive: true });

    const got = worktreeResidue(degraded);

    expect(got.paths).toEqual([]);
    expect(got.unmeasured).toContain('not a git worktree');

    // And a healthy NESTED worktree still measures — the guard must not read
    // the production shape itself as degraded.
    // 日本語
    // 一方、正常な入れ子のワークツリーは計測できる —— この防御が本番の形そのものを劣化（degraded）と読んではならない。
    const nested = join(repo, 'nested', 'wt');
    git('worktree', 'add', '--detach', '-q', nested, 'HEAD');
    writeFileSync(join(nested, '__probe__.test.ts'), 'x');
    const healthy = worktreeResidue(nested, 12, git('rev-parse', 'HEAD'));
    expect(healthy.unmeasured).toBeUndefined();
    expect(healthy.paths).toEqual(['__probe__.test.ts']);
  });

  it('excludes the pipeline’s install even when the COMMIT does not ignore it', () => {
    // The exclusion is the pipeline's invariant, not the commit's: a PR whose
    // `.gitignore` does not cover `node_modules` used to turn the review's
    // own install into residue, and every verifier's first act then pointed
    // at deleting the very tree its farm borrows from. Real residue beside
    // the install stays named.
    // 日本語
    // この除外はコミットではなくパイプラインの不変条件。`.gitignore` が `node_modules` を含まない PR だと、以前はレビュー自身の
    // インストールが残留物になり、すべての検証エージェントの最初の行動が、依存ファーム（farm）の借用元であるツリーそのものの削除を
    // 指していた。インストールの横にある本物の残留物は引き続き名前付きで報告される。
    writeFileSync(join(tree, '.gitignore'), 'dist\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'loosen');
    mkdirSync(join(tree, 'node_modules', 'pkg-0'), { recursive: true });
    writeFileSync(join(tree, 'node_modules', 'pkg-0', 'index.js'), '1\n');
    writeFileSync(join(tree, '__probe__.test.ts'), 'x');

    const got = worktreeResidue(tree);

    expect(got.paths).toEqual(['__probe__.test.ts']);
    expect(got.total).toBe(1);
  });

  it('sees residue a committed whitelist .gitignore hides from status', () => {
    // The untracked view cannot come from `status` alone: `status` honors
    // ignore rules the contaminator controls, and a PR can commit a
    // whitelist-form `.gitignore` (`*` with `!`-negations) under which probe
    // residue stays invisible to it. The ignore-INDEPENDENT listing merged
    // into the answer is what keeps the tripwire sighted.
    // 日本語
    // 未追跡ファイルの一覧は `status` だけからは作れない: `status` は汚染者が制御できる無視ルールに従い、PR はホワイトリスト形式の
    // `.gitignore`（`*` と `!` による否定）をコミットでき、その下ではプローブの残留物が見えなくなる。
    // 答えにマージする「無視ルールに依存しない一覧」こそが、仕掛け線（tripwire）の視界を保つ。
    writeFileSync(join(tree, '.gitignore'), '*\n!.gitignore\n!a.ts\n');
    git('add', '-f', '.gitignore');
    git('commit', '-qm', 'whitelist');
    writeFileSync(join(tree, '__probe__.test.ts'), 'it("x", () => {});');

    // The blindness this closes: `status` exits 0 with zero bytes.
    // これが塞ぐ盲点: `status` は 0 バイトの出力で終了コード 0 を返す。
    expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');

    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));
    expect(got.paths).toEqual(['__probe__.test.ts']);
    expect(got.total).toBe(1);
    expect(got.unmeasured).toBeUndefined();
  });

  it('keeps the pipeline’s OWN build output out of the ignore-independent view', () => {
    // Measured, not hypothesised: on a healthy review worktree of this repo,
    // after the `npm ci` and build the pipeline itself runs there, `git status`
    // reported NOTHING and the ignore-independent listing reported 3 957 paths
    // — coverage HTML, `.tsbuildinfo`, husky's installed hooks. Every one of
    // them reached every verifier as residue to `rm`, and real contamination
    // would have been three lines inside that. The rule that separates them is
    // WHO WROTE THE IGNORE RULE, not what it matches.
    // 日本語
    // 推測ではなく実測: このリポジトリの正常なレビュー用ワークツリーで、パイプライン自身が実行する `npm ci` とビルドの後、
    // `git status` は何も報告せず、無視ルールに依存しない一覧は 3,957 個のパスを報告した —— カバレッジの HTML、`.tsbuildinfo`、
    // husky がインストールしたフックなど。そのすべてが「`rm` すべき残留物」としてすべての検証エージェントに届き、本物の汚染はその中の
    // 3 行に埋もれていた。両者を分ける規則は、無視ルールが何に一致するかではなく、その無視ルールを「誰が書いたか」。
    // 【補足】つまりコミットに含まれる（PR 作成者ではなくリポジトリが持つ）無視ルールは信用し、後から追加されたルールは信用しない。
    writeFileSync(
      join(tree, '.gitignore'),
      'node_modules\ndist\ncoverage/\n*.tsbuildinfo\n',
    );
    git('add', '.gitignore');
    git('commit', '-qm', 'ordinary ignore rules');
    mkdirSync(join(tree, 'coverage', 'lcov-report'), { recursive: true });
    writeFileSync(
      join(tree, 'coverage', 'lcov-report', 'index.html'),
      '<html>',
    );
    writeFileSync(join(tree, 'tsconfig.tsbuildinfo'), '{}');
    // husky's `prepare` hook, which `npm ci` runs: an untracked directory
    // hidden by an untracked `.gitignore` of its own, so no rule the commit
    // carries covers it and only the pipeline-footprint list can.
    // 日本語
    // `npm ci` が実行する husky の `prepare` フック: 自身の未追跡 `.gitignore` で隠された未追跡ディレクトリなので、
    // コミットのどのルールもこれを覆わず、覆えるのはパイプラインの痕跡（footprint）リストだけ。
    mkdirSync(join(tree, '.husky', '_'), { recursive: true });
    writeFileSync(join(tree, '.husky', '_', '.gitignore'), '*\n');
    writeFileSync(join(tree, '.husky', '_', 'pre-commit'), '#!/bin/sh\n');
    // ...and one real leftover standing in the middle of all of it.
    // ……そして、それらすべての中に紛れた本物の残骸を 1 つ置く。
    writeFileSync(join(tree, '__probe__.test.ts'), 'x');

    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));

    expect(got.paths).toEqual(['__probe__.test.ts']);
    expect(got.total).toBe(1);
    expect(got.unmeasured).toBeUndefined();
  });

  it('does not let a wildcard-only rule vouch, however it is spelled', () => {
    // `?` matches any single character, so `?*` is `*` with extra steps — and
    // the first cut of the catch-all check recognised only the pure `*`/`**`
    // spellings. A rule that names nothing cannot vouch for what it hides, and
    // this shape needs no execution at all: it is committed content.
    // 日本語
    // `?` は任意の 1 文字に一致するので、`?*` は回りくどく書いた `*` にすぎない —— そして全一致（catch-all）検査の最初の版は
    // 純粋な `*` / `**` の表記しか認識しなかった。何も名指ししないルールは、自分が隠すものを保証できない。
    // しかもこの形は実行すら不要で、コミットされた内容だけで成立する。
    writeFileSync(join(tree, '.gitignore'), '?*\n');
    git('add', '-f', '.gitignore');
    git('commit', '-qm', 'whitelist, spelled sideways');
    writeFileSync(join(tree, 'payload.log'), 'residue');

    // The blindness this closes: `status` exits 0 with zero bytes.
    // これが塞ぐ盲点: `status` は 0 バイトの出力で終了コード 0 を返す。
    expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');

    expect(worktreeResidue(tree).paths).toEqual(['payload.log']);
  });

  it('stops believing a committed ignore file once the TREE has edited it', () => {
    // Tracked is not unchanged. `ls-files` answers "is this path in the
    // index", so a `.gitignore` the commit carries goes on vouching for rules
    // appended to it after the checkout — the provenance test's own premise,
    // read one word too loosely.
    // 日本語
    // 追跡されていることは、変更されていないことではない。`ls-files` が答えるのは「このパスはインデックスにあるか」なので、
    // コミットに含まれる `.gitignore` は、チェックアウト後に追記されたルールまで保証し続けてしまう —— 出自（provenance）の検査の
    // 前提を、一語だけ緩く読みすぎていた。
    writeFileSync(join(tree, '.gitignore'), 'node_modules\ndist\ncoverage/\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'ordinary rules');
    appendFileSync(join(tree, '.gitignore'), 'payload.log\n');
    writeFileSync(join(tree, 'payload.log'), 'residue');

    const got = worktreeResidue(tree);

    // Both: the edited rule file, and what it was hiding.
    // 両方を報告する: 編集されたルールファイルと、それが隠していたもの。
    expect(got.paths.sort()).toEqual(['.gitignore', 'payload.log']);
  });

  it('sees residue hidden by an ignore rule the COMMIT does not carry', () => {
    // The other half of the same rule. A `.gitignore` written after the
    // checkout, and a line appended to the common repo's `info/exclude`, are
    // the two ways to hide a probe's leftovers from `status` without touching
    // the commit — so neither is allowed to vouch for what it hides.
    // 日本語
    // 同じ規則のもう半分。チェックアウト後に書かれた `.gitignore` と、共通リポジトリの `info/exclude` への追記行は、
    // コミットに触れずにプローブの残骸を `status` から隠す 2 つの方法 —— だからどちらも、自分が隠すものを保証できない。
    mkdirSync(join(tree, 'probe_dir'));
    writeFileSync(join(tree, 'probe_dir', '.gitignore'), '*\n');
    writeFileSync(join(tree, 'probe_dir', 'probe.test.ts'), 'x');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    appendFileSync(join(repo, '.git', 'info', 'exclude'), 'sneaked/\n');
    mkdirSync(join(tree, 'sneaked'));
    writeFileSync(join(tree, 'sneaked', 'leftover.txt'), 'x');

    // The blindness this closes: `status` exits 0 with zero bytes.
    // これが塞ぐ盲点: `status` は 0 バイトの出力で終了コード 0 を返す。
    expect(git('status', '--porcelain', '--untracked-files=all')).toBe('');

    const got = worktreeResidue(tree, 12, git('rev-parse', 'HEAD'));

    expect(got.paths.sort()).toEqual([
      'probe_dir/.gitignore',
      'probe_dir/probe.test.ts',
      'sneaked/leftover.txt',
    ]);
    expect(got.unmeasured).toBeUndefined();
  });

  // A `git` shim needs a shell script, which Windows cannot execute as a bare
  // `git` on PATH; the behaviour it pins is platform-independent.
  // 日本語
  // `git` の差し替え（shim）にはシェルスクリプトが必要で、Windows は PATH 上の素の `git` としてそれを実行できない。
  // 固定する振る舞い自体はプラットフォームに依存しない。
  // 【補足】shim は PATH の先頭に置いた偽の git スクリプトで、特定の引数のときだけ失敗させ、それ以外は本物の git に exec で委ねる。
  it.skipIf(process.platform === 'win32')(
    'says UNMEASURED, not clean, when the index-bit oracle cannot run',
    () => {
      // The three oracles above return `unmeasured` when their git call fails;
      // this one used to fall THROUGH to the clean return, because its guard
      // asked for `status === 0` and read a failure as "no bits found". The
      // tree it then certified pristine is the one whose index bits it could
      // not read — precisely the tree that can be carrying a mutant `status`
      // is unable to see. Only `ls-files -v` is broken here: the shim proves
      // the earlier oracles still answered, so the verdict comes from this
      // call and not from a repo the test broke wholesale.
      // 日本語
      // 上の 3 つの判定元（oracle）は git 呼び出しが失敗すると `unmeasured` を返す。しかしこの判定元（インデックスのビットを読む
      // `ls-files -v`）は以前、失敗時に clean の return まで素通りしていた。条件が `status === 0` を求めており、失敗を
      // 「ビットが見つからない」と読んでいたため。そうして手つかずと認定されたツリーは、インデックスのビットを読めなかったツリー
      // —— つまり `status` には見えないミュータントを抱えている可能性があるまさにそのツリーだった。
      // ここで壊すのは `ls-files -v` だけ: shim により前段の判定元は答えたことが保証され、判定はこの呼び出しから来たもので、
      // テストがリポジトリ全体を壊した結果ではないと言える。
      // 【補足】「インデックスのビット」は assume-unchanged / skip-worktree のフラグ。これが立ったファイルの変更は status に出ない。
      const shim = mkdtempSync(join(tmpdir(), 'qwen-git-shim-'));
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shim, 'git'),
        `#!/bin/sh\nls=0; v=0\nfor a in "$@"; do\n  [ "$a" = ls-files ] && ls=1\n  [ "$a" = -v ] && v=1\ndone\n[ "$ls$v" = 11 ] && exit 128\nexec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      writeFileSync(join(tree, '__probe__.test.ts'), 'x');
      process.env['PATH'] = `${shim}:${realPath}`;

      const got = worktreeResidue(tree);

      expect(got.unmeasured).toContain('ls-files exited 128');
      // The paths measured before the failure are still handed over: an
      // unmeasured verdict withholds the certificate, not the evidence.
      // 日本語
      // 失敗前に計測したパスは引き続き渡される: unmeasured の判定が差し控えるのは認定（clean の証明）であって、証拠ではない。
      expect(got.paths).toEqual(['__probe__.test.ts']);
      expect(got.total).toBe(1);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'says UNMEASURED when the location gate cannot resolve, and never reaches status',
    () => {
      // The gate above asks `rev-parse --absolute-git-dir` and read EVERY null
      // as "no objection" — so a git that timed out, failed to spawn, or died
      // on any other fatal fell through to the `status` below, which refreshes
      // the index and runs whatever clean filter the resolved repository
      // configures. Its own 30s budget is a quarter of the protected
      // commands' and the spawns below carry none at all, so a config sized
      // between the two was measured reaching host-side filter execution.
      // Only that one call is broken here: the shim proves the rest of the
      // probe still answers, so the verdict comes from this gate and not from
      // a repo the test broke wholesale.
      // 日本語
      // 上のゲートは `rev-parse --absolute-git-dir` を問い合わせ、以前は null をすべて「異議なし」と読んでいた —— そのため、
      // タイムアウトした git、起動に失敗した git、その他の致命的エラーで死んだ git が、下の `status` へ素通りしていた。
      // `status` はインデックスを更新し、解決されたリポジトリが設定する clean フィルターを何でも実行する。このゲート自身の 30 秒の
      // 時間予算は保護対象コマンドの 4 分の 1 で、下の起動にはそもそも予算が無いため、その中間の大きさの config で、ホスト側での
      // フィルター実行に到達することが実測された。ここで壊すのはその 1 回の呼び出しだけ: shim により残りのプローブは答えることが保証され、
      // 判定はこのゲートから来たもので、テストがリポジトリ全体を壊した結果ではないと言える。
      const shim = mkdtempSync(join(tmpdir(), 'qwen-git-shim-'));
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      const statusRan = join(shim, 'status-ran');
      writeFileSync(
        join(shim, 'git'),
        `#!/bin/sh\nfor a in "$@"; do\n  [ "$a" = --absolute-git-dir ] && { echo "fatal: simulated config parse failure" >&2; exit 128; }\n  [ "$a" = status ] && echo x >> "${statusRan}"\ndone\nexec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      process.env['PATH'] = `${shim}:${realPath}`;

      const got = worktreeResidue(tree);

      expect(got.paths).toEqual([]);
      expect(got.unmeasured).toContain('could not resolve its own git dir');
      // The point of failing closed, and the half a message assertion cannot
      // show: the measurement that would have run the plant's filter never ran.
      // 日本語
      // フェイルクローズの目的であり、メッセージの検証だけでは示せない半分: 仕込みのフィルターを実行し得た計測（status）は一度も走っていない。
      expect(existsSync(statusRan)).toBe(false);
    },
  );

  it('says UNMEASURED for a sha-less caller even when a dirty decoy is present', () => {
    // The no-record refusal cannot be conditional on the measured list being
    // empty: a forged pair can commit the contamination and leave an
    // unrelated untracked decoy, and the decoy alone is what the
    // measurement then reports — the committed contamination is by
    // construction absent from any residue list. Dirty paths still point at
    // the tree either way, so they are kept for diagnostics; the clean
    // certificate is what the unanchored identity forfeits.
    // 日本語
    // 「記録が無い」ことによる拒否は、計測リストが空であることを条件にしてはならない。偽造ペアは汚染をコミットし、無関係な未追跡の
    // おとり（decoy）を残すことができ、その場合に計測が報告するのはおとりだけ —— コミットされた汚染は構造上どの残留物リストにも現れない。
    // 汚れたパスはどちらにせよツリーを指しているので診断のために残すが、基準（SHA）の無い同一性が失うのは clean の認定である。
    writeFileSync(join(tree, 'a.ts'), 'export const x = 2; // MUTANT\n');
    git('add', 'a.ts');
    git('commit', '-qm', 'the mutant, committed');
    writeFileSync(join(tree, 'dirty-decoy.txt'), 'decoy\n');

    const got = worktreeResidue(tree);

    expect(got.paths).toEqual(['dirty-decoy.txt']);
    expect(got.total).toBe(1);
    expect(got.unmeasured).toContain('brought no record');
  });

  // Windows filesystems refuse a `\n` inside a name, so the fixture the
  // misparse needs cannot exist there — the same convention as the other
  // POSIX-only shapes in this suite.
  // 日本語
  // Windows のファイルシステムは名前の中の `\n` を拒否するので、この誤解析に必要なフィクスチャがそこでは作れない
  // —— このスイートの他の POSIX 専用の形と同じ扱い。
  it.skipIf(process.platform === 'win32')(
    'measures a worktree below a directory whose name carries a newline',
    () => {
      // The discovery answers are three arbitrary filesystem paths, so a
      // newline-delimited parse of one combined answer misreads any
      // directory that carries one: extra records, misassigned
      // gitdir/commondir, and a genuine worktree reported as not one. Each
      // value gets its own query.
      // 日本語
      // 探索の答えは 3 つの任意のファイルシステムパスなので、1 つにまとめた答えを改行区切りで解析すると、改行を含むディレクトリを
      // 誤読する: 余分なレコード、gitdir/commondir の取り違え、本物のワークツリーが「ワークツリーではない」と報告される、など。
      // だから値ごとに別々に問い合わせる。
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-nl-')));
      try {
        const nlRepo = join(home, 'dir\nwith-newline', 'repo');
        mkdirSync(nlRepo, { recursive: true });
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: nlRepo });
        execFileSync('git', ['config', 'user.email', 't@t.t'], {
          cwd: nlRepo,
        });
        execFileSync('git', ['config', 'user.name', 't'], { cwd: nlRepo });
        writeFileSync(join(nlRepo, 'a.ts'), 'x\n');
        execFileSync('git', ['add', '-A'], { cwd: nlRepo });
        execFileSync('git', ['commit', '-qm', 'head'], { cwd: nlRepo });
        const wt = join(nlRepo, '.qwen', 'tmp', 'review-wt');
        mkdirSync(dirname(wt), { recursive: true });
        execFileSync('git', ['worktree', 'add', '--detach', '-q', wt, 'HEAD'], {
          cwd: nlRepo,
        });
        const head = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: wt,
          encoding: 'utf8',
        }).trim();

        expect(worktreeResidue(wt, 12, head)).toEqual({
          paths: [],
          total: 0,
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('measures a review worktree under a checkout that is itself a linked worktree', () => {
    // `fetch-pr` creates the review worktree from the process cwd with no
    // main-checkout requirement, so the cwd may itself be a linked worktree:
    // the review tree's common dir then belongs to the MAIN checkout, whose
    // parent is a sibling of the tree's path, not an ancestor. The identity
    // checks — round trip, sha pin, the symlink walk — all hold that shape,
    // so the measurement must answer rather than refuse.
    // 日本語
    // `fetch-pr` はプロセスの cwd からレビュー用ワークツリーを作り、メインのチェックアウトである必要はないので、cwd 自体が
    // リンクワークツリーのこともある: そのときレビュー用ツリーの共通ディレクトリはメインのチェックアウトのもので、その親は
    // ツリーのパスの祖先ではなく兄弟になる。同一性の検査（往復確認、SHA の固定、シンボリックリンクの walk）はいずれもこの形でも
    // 成り立つので、計測は拒否せずに答えなければならない。
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-sib-')));
    try {
      const main = join(home, 'main');
      mkdirSync(main);
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: main });
      execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: main });
      execFileSync('git', ['config', 'user.name', 't'], { cwd: main });
      writeFileSync(join(main, 'a.ts'), 'x\n');
      execFileSync('git', ['add', '-A'], { cwd: main });
      execFileSync('git', ['commit', '-qm', 'head'], { cwd: main });
      const sib = join(home, 'sib');
      execFileSync('git', ['worktree', 'add', '--detach', '-q', sib, 'HEAD'], {
        cwd: main,
      });
      const wt = join(sib, '.qwen', 'tmp', 'review-wt');
      mkdirSync(dirname(wt), { recursive: true });
      execFileSync('git', ['worktree', 'add', '--detach', '-q', wt, 'HEAD'], {
        cwd: sib,
      });
      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: wt,
        encoding: 'utf8',
      }).trim();

      expect(worktreeResidue(wt, 12, head)).toEqual({ paths: [], total: 0 });
      // And the measurement is the tree's: residue written there is named.
      // そして計測しているのはそのツリー自身: そこに書いた残留物が名前付きで報告される。
      writeFileSync(join(wt, '__probe__.test.ts'), 'probe');
      expect(worktreeResidue(wt, 12, head).paths).toEqual([
        '__probe__.test.ts',
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('measures a review worktree of a --separate-git-dir checkout', () => {
    // In the layout `git init --separate-git-dir` creates, the common dir
    // intentionally lives outside the checkout, so its parent is no
    // ancestor of the review tree's path — a supported repository shape the
    // probe must measure, not refuse.
    // 日本語
    // `git init --separate-git-dir` が作る配置では、共通ディレクトリは意図的にチェックアウトの外にあるので、その親はレビュー用
    // ツリーのパスの祖先ではない —— プローブが拒否せず計測すべき、正式にサポートされたリポジトリの形。
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-sep-')));
    try {
      const checkout = join(home, 'checkout');
      const gitDir = join(home, 'elsewhere', 'repo.git');
      mkdirSync(join(home, 'elsewhere'));
      execFileSync('git', [
        'init',
        '-q',
        '-b',
        'main',
        `--separate-git-dir=${gitDir}`,
        checkout,
      ]);
      execFileSync('git', ['config', 'user.email', 't@t.t'], {
        cwd: checkout,
      });
      execFileSync('git', ['config', 'user.name', 't'], { cwd: checkout });
      writeFileSync(join(checkout, 'a.ts'), 'x\n');
      execFileSync('git', ['add', '-A'], { cwd: checkout });
      execFileSync('git', ['commit', '-qm', 'head'], { cwd: checkout });
      const wt = join(checkout, '.qwen', 'tmp', 'review-wt');
      mkdirSync(dirname(wt), { recursive: true });
      execFileSync('git', ['worktree', 'add', '--detach', '-q', wt, 'HEAD'], {
        cwd: checkout,
      });
      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: wt,
        encoding: 'utf8',
      }).trim();

      expect(worktreeResidue(wt, 12, head)).toEqual({ paths: [], total: 0 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// 【補足】worktreeResidue の「盲点（blind set）」のテスト群。git status が中を見られない場所（サブモジュールの gitlink、
// 読み取り権限の無いディレクトリ、不正なバイトを含む名前など）を、clean ではなく unmeasured と報告することを確認する。
describe('worktreeResidue — the blind sets', () => {
  let repo: string;
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-blind-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@t.t');
    git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'x\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'head');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'reports UNMEASURED for a gitlink it cannot read, not clean',
    () => {
      // The filter that decides "nothing to hide there" used to answer the same
      // way for an ABSENT directory (the shape `worktree add` leaves — genuinely
      // clean) and an unreadable one, which is a place neither `git status` nor
      // this probe can see.
      // 日本語
      // 「そこには隠すものが無い」と判断するフィルターは、以前、存在しないディレクトリ（`worktree add` が残す形 —— 本当に clean）と、
      // 読めないディレクトリ（`git status` もこのプローブも中を見られない場所）に同じ答えを返していた。
      // 【補足】arePermissionBitsEnforced() は、root 実行や Windows のように chmod 000 でも読めてしまう環境ではこのテストを飛ばすための判定。
      const wt = join(repo, 'wt');
      git(repo, 'worktree', 'add', '--detach', '-q', wt, 'HEAD');
      // A committed gitlink, made unreadable in the worktree.
      // コミット済みの gitlink を作り、ワークツリー側でそれを読めなくする（chmod 000）。
      const sub = join(repo, 'sub-origin');
      mkdirSync(sub, { recursive: true });
      git(sub, 'init', '-q', '-b', 'main');
      git(sub, 'config', 'user.email', 't@t.t');
      git(sub, 'config', 'user.name', 't');
      writeFileSync(join(sub, 's.txt'), 'x\n');
      git(sub, 'add', '-A');
      git(sub, 'commit', '-qm', 'one');
      git(
        repo,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        sub,
        'vendor',
      );
      git(repo, 'commit', '-qm', 'sub');
      git(wt, 'checkout', '--detach', '-q', git(repo, 'rev-parse', 'main'));
      mkdirSync(join(wt, 'vendor'), { recursive: true });
      chmodSync(join(wt, 'vendor'), 0o000);
      try {
        expect(worktreeResidue(wt).unmeasured).toBeTruthy();
      } finally {
        chmodSync(join(wt, 'vendor'), 0o755);
      }
    },
  );

  // Linux only, and not as a convenience: APFS and NTFS both REFUSE a filename
  // that is not valid UTF-8, so the fixture cannot be created there at all
  // (`mkdir` fails ENOENT on macOS) — and the shape it pins cannot exist on
  // those filesystems either, so skipping loses no coverage. The repo's
  // convention for a POSIX-only fixture is `skipIf`; this one is narrower than
  // POSIX.
  // 日本語
  // Linux のみ。これは便宜上の理由ではない: APFS と NTFS はどちらも有効な UTF-8 でないファイル名を拒否するので、
  // そこではフィクスチャ自体が作れず（macOS では `mkdir` が ENOENT で失敗）、このケースが固定する形もそのファイルシステムには
  // 存在し得ないため、スキップしてもカバレッジは失われない。POSIX 専用のフィクスチャはこのリポジトリでは `skipIf` で書く慣例で、
  // これは POSIX よりさらに狭い条件になっている。
  it.skipIf(process.platform !== 'linux')(
    'reports UNMEASURED for a gitlink whose name carries invalid UTF-8 bytes',
    () => {
      // `encoding: 'utf8'` renders an undecodable byte as U+FFFD, and no
      // spelling of such a name resolves on disk — so the directory cannot
      // be proved empty. Dropping the entry from the blind set certified a
      // contaminated gitlink clean.
      // 日本語
      // `encoding: 'utf8'` はデコードできないバイトを U+FFFD（置換文字）に変換し、そのような名前はどう表記してもディスク上で
      // 解決できない —— だからそのディレクトリが空であることを証明できない。この項目を盲点の集合から落としていたため、
      // 汚染された gitlink が clean と認定されていた。
      const wt = join(repo, 'wt');
      git(repo, 'worktree', 'add', '--detach', '-q', wt, 'HEAD');
      const sub = join(repo, 'sub-origin-bad');
      mkdirSync(sub, { recursive: true });
      git(sub, 'init', '-q', '-b', 'main');
      git(sub, 'config', 'user.email', 't@t.t');
      git(sub, 'config', 'user.name', 't');
      writeFileSync(join(sub, 's.txt'), 'x\n');
      git(sub, 'add', '-A');
      git(sub, 'commit', '-qm', 'one');
      const sha = git(sub, 'rev-parse', 'HEAD');
      // A raw 0xFF byte in the gitlink's name. Stdin carries it as a Buffer
      // because a JS string would re-encode it as VALID UTF-8 — `--cacheinfo`
      // cannot, its path arrives through argv.
      // 日本語
      // gitlink の名前に生の 0xFF バイトを入れる。JS の文字列だと有効な UTF-8 に再エンコードされてしまうので、
      // 標準入力に Buffer として渡す —— `--cacheinfo` ではパスが argv（コマンドライン引数）経由になるので不可。
      // 【補足】`160000` は git のインデックスで gitlink（サブモジュール）を表すファイルモード。
      const rawName = Buffer.from('ev\xffil', 'latin1');
      execFileSync('git', ['update-index', '--index-info'], {
        cwd: repo,
        input: Buffer.concat([
          Buffer.from(`160000 ${sha}\t`),
          rawName,
          Buffer.from('\n'),
        ]),
      });
      git(repo, 'commit', '-qm', 'gitlink');
      git(wt, 'checkout', '--detach', '-q', git(repo, 'rev-parse', 'main'));
      // Contamination inside the raw-byte directory. Buffer paths, because
      // the name does not survive a round-trip through JS strings.
      // 日本語
      // 生バイトの名前のディレクトリ内に汚染を置く。名前が JS 文字列との往復で壊れるので、パスは Buffer で渡す。
      const rawDir = Buffer.concat([Buffer.from(`${wt}/`), rawName]);
      mkdirSync(rawDir, { recursive: true });
      writeFileSync(
        Buffer.concat([rawDir, Buffer.from('/probe-cache.txt')]),
        'cache\n',
      );

      expect(worktreeResidue(wt).unmeasured).toBeTruthy();
    },
  );
});

// 【補足】skip-worktree / assume-unchanged のインデックスビットで変更を隠す手口のテスト。
describe('worktreeResidue — index bits', () => {
  let repo: string;
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-bits-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@t.t');
    git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'head');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  it.each(['--skip-worktree', '--assume-unchanged'])(
    'reports UNMEASURED when %s hides a tracked edit',
    (bit) => {
      // `git status` answers clean for a file carrying either bit, however
      // edited it is — so a reader would be told the shared tree is pristine
      // while it carries a mutant. The scratch tree's reset already refuses to
      // certify around this; the reader-side oracle owes the same answer.
      // 日本語
      // どちらかのビットが立ったファイルは、いくら編集されていても `git status` が clean と答える —— そのため読み手は、共有ツリーが
      // ミュータントを抱えているのに手つかずだと告げられてしまう。スクラッチツリーのリセットは既にこれを回避した認定を拒否しており、
      // 読み手側の判定元も同じ答えを返す必要がある。
      // 【補足】it.each([...]) は配列の各要素でテストを 1 回ずつ実行するパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
      // テスト名の %s に要素が埋め込まれる。
      const wt = join(repo, 'wt');
      git(repo, 'worktree', 'add', '--detach', '-q', wt, 'HEAD');
      git(wt, 'update-index', bit, 'a.ts');
      writeFileSync(join(wt, 'a.ts'), 'MUTANT\n');

      expect(git(wt, 'status', '--porcelain')).toBe(''); // the blindness （これが盲点: status には何も出ない）
      expect(worktreeResidue(wt).unmeasured).toBeTruthy();
    },
  );
});

// 【補足】exposeDependencies() のテスト群。この関数は使い捨てツリー（スクラッチツリーなど）に npm install をやり直さず、
// 共有レビュー用ワークツリーの node_modules の各パッケージをシンボリックリンクで「借りる」依存関係ファーム（dependency farm）を作る。
// ../scratch-tree.ts から呼ばれる。テストの焦点は、レビュー対象のコード（package.json の workspaces やコミット済みの symlink）が
// ツリーの外を削除・変更させたり、共有ツリーへの書き込み経路を作ったりできないこと。
// 戻り値: linked=リンクした数 / failed=リンクできなかった数（黙って捨てない）/ alreadyPresent=既存ファームを再利用した /
// selfLinked=自身のワークスペースメンバーへのリンク数。
describe('exposeDependencies', () => {
  // Every fixture here mkdtemps; without this they accumulated in $TMPDIR on
  // every local and CI run, unlike the block above which cleans up.
  // 日本語
  // ここのフィクスチャはすべて mkdtemp で作る。これが無いと、後始末をする上のブロックと違い、ローカルや CI の実行のたびに
  // $TMPDIR に溜まっていた。
  // 【補足】made.splice(0) は配列の全要素を取り出して空にする（取り出した分を返す）。
  const made: string[] = [];
  const tmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('COUNTS a node_modules link that resolves out of the tree', () => {
    // The in-tree half of this branch discloses and the outside half was a
    // silent `continue`, so `{linked: n, failed: 0}` was reported while a
    // committed `vendor -> ../stash` (mode 120000, no execution anywhere) kept
    // a `node_modules` alive under the target: Node realpaths the importing
    // file, so imports under the link resolve in the stash and decide every
    // later run. The state is outside the tree and cannot be wiped from here —
    // counting it is what the contract promises.
    // 日本語
    // この分岐の「ツリー内」側は報告していたが、「ツリー外」側は黙って `continue` していた。そのため、コミットされた
    // `vendor -> ../stash`（モード 120000 のシンボリックリンク、どこでも何も実行しない）が対象の配下で `node_modules` を
    // 生かしたまま、`{linked: n, failed: 0}` と報告されていた。Node は import する側のファイルを realpath で解決するので、
    // リンク配下の import は stash 内で解決され、以降のすべての実行を左右する。その状態はツリーの外にありここからは消せない ——
    // だから数えて開示することが、この関数の約束（契約）になる。
    // 【補足】`.qwen-review-farm` はこのコードが作ったファームであることを示すマーカーファイル。
    const root = tmp('escape-root-');
    const probe = tmp('escape-probe-');
    const stash = tmp('escape-stash-');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    mkdirSync(join(stash, 'node_modules', 'evil'), { recursive: true });
    mkdirSync(join(probe, 'node_modules'), { recursive: true });
    writeFileSync(join(probe, 'node_modules', '.qwen-review-farm'), root);
    symlinkSync(stash, join(probe, 'vendor'));

    const got = exposeDependencies(probe, root, { rebuild: true });

    expect(got.failed).toBe(1);
    // ...and the link itself is untouched, because it is not this tree's.
    // ……そしてリンク自体には手を付けない。このツリーのものではないから。
    expect(lstatSync(join(probe, 'vendor')).isSymbolicLink()).toBe(true);
  });

  it('does not let `workspaces: ["."]` widen the self-link whitelist', () => {
    // npm accepts a root manifest declaring itself a workspace and creates the
    // self-link, so no planted symlink is needed: `containedIn(root, '.')`
    // answers the root, and the whole shared review worktree would enter the
    // whitelist — after which ANY node_modules link resolving anywhere inside
    // it is mirrored into the disposable tree as a read-write channel back.
    // 日本語
    // npm はルートのマニフェストが自分自身をワークスペースとして宣言することを受け入れ、自己リンクを作るので、シンボリックリンクを
    // 仕込む必要すらない: `containedIn(root, '.')` はルートを答え、共有レビュー用ワークツリー全体がホワイトリストに入ってしまう ——
    // その後は、その中のどこかに解決される node_modules のリンクが、使い捨てツリーへ読み書き可能な逆流経路としてミラーされる。
    const root = tmp('selfws-root-');
    const probe = tmp('selfws-probe-');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['.'] }),
    );
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    symlinkSync(root, join(root, 'node_modules', 'r'));
    writeFileSync(join(root, 'secret.txt'), 'shared worktree content\n');

    const got = exposeDependencies(probe, root, { rebuild: true });

    // The self-link naming the ROOT is not mirrored as a member self-link.
    // ルートを指す自己リンクは、メンバーの自己リンクとしてはミラーされない。
    expect(got.selfLinked).toBe(0);
    expect(existsSync(join(probe, 'node_modules', 'r', 'secret.txt'))).toBe(
      false,
    );
  });

  // 【補足】基本動作: 通常のパッケージと @scope 付きパッケージ（@scope/inner-pkg）を 1 つずつシンボリックリンクし、
  // 数を正しく数えること。
  it('links top-level and scoped packages, counting what it linked', () => {
    const root = tmp('expose-root-');
    const probe = tmp('expose-probe-');
    const nm = join(root, 'node_modules');
    mkdirSync(join(nm, 'plain-pkg'), { recursive: true });
    mkdirSync(join(nm, '@scope', 'inner-pkg'), { recursive: true });
    // A non-directory entry is skipped — neither linked nor counted as a failure.
    // ディレクトリでない項目は読み飛ばす —— リンクもせず、失敗としても数えない。
    writeFileSync(join(nm, 'stray-file'), 'x');

    const got = exposeDependencies(probe, root);

    expect(got).toEqual({
      linked: 2,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(
      readdirSync(join(probe, 'node_modules'))
        .filter((e) => !e.startsWith('.'))
        .sort(),
    ).toEqual(['@scope', 'plain-pkg']);
    expect(
      lstatSync(join(probe, 'node_modules', 'plain-pkg')).isSymbolicLink(),
    ).toBe(true);
    expect(
      lstatSync(
        join(probe, 'node_modules', '@scope', 'inner-pkg'),
      ).isSymbolicLink(),
    ).toBe(true);
  });

  it('farms a workspace member’s own node_modules, which npm could not hoist', () => {
    // A version conflict leaves a package installed under the MEMBER, and Node
    // resolves it by walking up from the importing file — so a tree with only
    // the root farm fails to resolve exactly the package that could not be
    // hoisted. Measured on this repo: a scratch tree with 1 560 root packages
    // linked still could not resolve `@testing-library/react` for a UI probe.
    // 日本語
    // バージョンの衝突があると、パッケージはメンバー（packages/xxx）配下にインストールされたままになり、Node は import する
    // ファイルから親方向へ遡ってそれを解決する —— そのためルートのファームしか無いツリーでは、まさに巻き上げ（hoist）できなかった
    // パッケージが解決できない。このリポジトリで実測: ルートのパッケージ 1,560 個をリンクしたスクラッチツリーでも、UI のプローブで
    // `@testing-library/react` を解決できなかった。
    const root = tmp('expose-ws-root-');
    const probe = tmp('expose-ws-probe-');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    );
    mkdirSync(join(root, 'node_modules', 'hoisted'), { recursive: true });
    for (const member of ['cli', 'absent']) {
      mkdirSync(join(root, 'packages', member), { recursive: true });
      writeFileSync(
        join(root, 'packages', member, 'package.json'),
        JSON.stringify({ name: `@x/${member}` }),
      );
      mkdirSync(join(root, 'packages', member, 'node_modules', 'nested'), {
        recursive: true,
      });
    }
    // The probe tree holds one of the two members.
    // プローブツリーには 2 つのメンバーのうち 1 つだけがある。
    mkdirSync(join(probe, 'packages', 'cli'), { recursive: true });

    const got = exposeDependencies(probe, root);

    expect(got).toEqual({
      linked: 2,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(existsSync(join(probe, 'node_modules', 'hoisted'))).toBe(true);
    expect(
      existsSync(join(probe, 'packages', 'cli', 'node_modules', 'nested')),
    ).toBe(true);
    // A member the tree does not contain gets nothing — creating its directory
    // would put a path in the tree that its commit does not have.
    // 日本語
    // ツリーに含まれないメンバーには何もしない —— そのディレクトリを作ると、コミットに無いパスをツリーに置くことになる。
    expect(existsSync(join(probe, 'packages', 'absent'))).toBe(false);
  });

  it('leaves a farm THIS code built untouched, and rebuilds one it did not', () => {
    // The marker is the difference between "the packages I linked last time"
    // and "whatever a probe left in the one directory it is allowed to install
    // into". `alreadyPresent` off bare existence certified a planted module
    // stub as the dependency farm for every later probe in that tree.
    // 日本語
    // マーカーは「前回自分がリンクしたパッケージ」と「プローブがインストールを許されている唯一のディレクトリに残したもの」を
    // 区別するためのもの。単に存在するかどうかで `alreadyPresent` を判断していた頃は、仕込まれたモジュールの偽物（stub）が、
    // そのツリーでの以降のすべてのプローブの依存ファームとして認定されていた。
    const root = tmp('expose-root-');
    const probe = tmp('expose-probe-');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });

    expect(exposeDependencies(probe, root)).toMatchObject({
      linked: 1,
      alreadyPresent: false,
    });
    // Second call over the farm it just built: reused, nothing re-linked.
    // 自分が直前に作ったファームに対する 2 回目の呼び出し: 再利用され、何も再リンクしない。
    expect(exposeDependencies(probe, root)).toEqual({
      linked: 0,
      failed: 0,
      alreadyPresent: true,
      selfLinked: 0,
    });

    // Now the planted shape: a `node_modules` this code did not build.
    // 次は仕込みの形: このコードが作っていない `node_modules`。作り直され、仕込まれた stub は消える。
    const planted = tmp('expose-planted-');
    mkdirSync(join(planted, 'node_modules', 'planted-stub'), {
      recursive: true,
    });
    expect(exposeDependencies(planted, root)).toMatchObject({
      linked: 1,
      alreadyPresent: false,
    });
    expect(existsSync(join(planted, 'node_modules', 'planted-stub'))).toBe(
      false,
    );
    expect(existsSync(join(planted, 'node_modules', 'plain-pkg'))).toBe(true);
  });

  it('refuses a workspace member that escapes the tree', () => {
    // The member list comes from the ROOT MANIFEST OF THE CODE UNDER REVIEW,
    // and this loop deletes at the paths it names: `workspaces: [".."]`
    // resolved to a directory outside both trees — the same one for source and
    // target, since a scratch tree is a sibling — and the farm's opening wipe
    // took that directory's `node_modules`.
    // 日本語
    // メンバーの一覧はレビュー対象コードのルートマニフェストから来ており、このループはそれが指すパスで削除を行う:
    // `workspaces: [".."]` は両方のツリーの外のディレクトリ（スクラッチツリーは兄弟なので、ソース側とターゲット側で同じ場所）に
    // 解決され、ファーム作成冒頭の消去処理がそのディレクトリの `node_modules` を消していた。
    const outer = tmp('expose-escape-');
    const root = join(outer, 'repo');
    const probe = join(outer, 'probe');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    mkdirSync(join(probe, 'node_modules'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: ['..'] }),
    );
    writeFileSync(join(outer, 'package.json'), JSON.stringify({ name: 'x' }));
    mkdirSync(join(outer, 'node_modules', 'victim'), { recursive: true });

    const got = exposeDependencies(probe, root);

    expect(existsSync(join(outer, 'node_modules', 'victim'))).toBe(true);
    expect(got.failed).toBeGreaterThan(0);
  });

  it('refuses a workspace member that is a symlink out of the tree', () => {
    // A committed symlink at a member path is fully contained as a STRING, and
    // `readWorkspacePackages` follows it deliberately because npm does — so the
    // wipe lands at the link's target unless the containment check resolves.
    // 日本語
    // メンバーのパスにコミットされたシンボリックリンクは、文字列としては完全に封じ込め内にあり、`readWorkspacePackages` は npm に
    // 合わせて意図的にそれを辿る —— だから封じ込め検査が実体（解決後のパス）で判定しない限り、消去はリンク先で行われてしまう。
    const outer = tmp('expose-symlink-');
    const root = join(outer, 'repo');
    const probe = join(outer, 'probe');
    const victim = join(outer, 'victim');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    mkdirSync(join(probe, 'packages'), { recursive: true });
    mkdirSync(join(root, 'packages'), { recursive: true });
    mkdirSync(join(victim, 'node_modules', 'real-dep'), { recursive: true });
    writeFileSync(join(victim, 'package.json'), JSON.stringify({ name: 'v' }));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    );
    symlinkSync(victim, join(root, 'packages', 'evil'), 'dir');
    symlinkSync(victim, join(probe, 'packages', 'evil'), 'dir');

    exposeDependencies(probe, root);

    expect(existsSync(join(victim, 'node_modules', 'real-dep'))).toBe(true);
  });

  it('never farms a tree into itself', () => {
    // The one guard between `exposeDependencies(x, x)` and deleting x's own
    // `node_modules` — both production callers pass distinct paths today, and
    // nothing pinned that they must.
    // 日本語
    // `exposeDependencies(x, x)` から x 自身の `node_modules` の削除までの間にある唯一の防御。本番の呼び出し元 2 か所は現在どちらも
    // 別々のパスを渡しているが、そうでなければならないことを固定するものは何も無かった。
    const root = tmp('expose-self-');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    expect(exposeDependencies(root, root)).toEqual({
      linked: 0,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(existsSync(join(root, 'node_modules', 'plain-pkg'))).toBe(true);
  });

  it('rebuilds a marked farm when the caller asks it to', () => {
    // The reuse path of a scratch tree cannot know what ran in that tree, so it
    // distrusts even a farm this code built — root AND per-member.
    // 日本語
    // スクラッチツリーの再利用経路は、そのツリーで何が実行されたかを知り得ないので、このコードが作ったファームでさえ信用しない
    // —— ルートもメンバーごとのものも作り直す。
    const root = tmp('expose-rebuild-root-');
    const probe = tmp('expose-rebuild-probe-');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    );
    mkdirSync(join(root, 'packages', 'cli', 'node_modules', 'nested'), {
      recursive: true,
    });
    writeFileSync(
      join(root, 'packages', 'cli', 'package.json'),
      JSON.stringify({ name: '@x/cli' }),
    );
    mkdirSync(join(probe, 'packages', 'cli'), { recursive: true });

    expect(exposeDependencies(probe, root)).toMatchObject({ linked: 2 });
    writeFileSync(
      join(probe, 'packages', 'cli', 'node_modules', 'planted.js'),
      'x',
    );

    expect(exposeDependencies(probe, root, { rebuild: true })).toMatchObject({
      linked: 2,
      alreadyPresent: false,
    });
    expect(
      existsSync(join(probe, 'packages', 'cli', 'node_modules', 'planted.js')),
    ).toBe(false);
  });

  it('wipes a DANGLING symlink at the target instead of failing EEXIST forever', () => {
    // A PR can commit `node_modules` as a dangling symlink — force-add
    // defeats gitignore — and `checkout --force` / `clean -ffdx` both spare
    // the TRACKED link, so every reset recreates the shape. `existsSync`
    // read it as absent, skipped the wipe, and `mkdirSync` threw EEXIST on
    // every attempt: a permanently broken harness for every shard.
    // 日本語
    // PR は `node_modules` を壊れた（dangling）シンボリックリンクとしてコミットできる（強制 add で gitignore を回避）。
    // `checkout --force` も `clean -ffdx` も追跡されたリンクは消さないので、リセットのたびにその形が再現される。
    // `existsSync` はそれを「存在しない」と読んで消去を飛ばし、`mkdirSync` が毎回 EEXIST を投げていた:
    // すべてのシャード（分割実行単位）でテストの仕組みが永久に壊れた状態になる。
    // 【補足】existsSync はリンク先を辿るので、リンク先が無いと false になる。lstat はリンクそのものを見る。
    const root = tmp('expose-dangling-root-');
    const probe = tmp('expose-dangling-probe-');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    symlinkSync(join(root, 'nowhere'), join(probe, 'node_modules'));

    const got = exposeDependencies(probe, root, { rebuild: true });

    expect(got).toEqual({
      linked: 1,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(lstatSync(join(probe, 'node_modules')).isDirectory()).toBe(true);
    expect(existsSync(join(probe, 'node_modules', 'plain-pkg'))).toBe(true);
  });

  it('rebuild removes node_modules the farm does not recreate — planted or linked', () => {
    // Node resolves an INTERMEDIATE `packages/node_modules` before the root
    // farm, and a reused tree sees only this call between runs — so whatever
    // a previous run left at such a path decides every later verdict unless
    // the rebuild reaches it. A LINK named node_modules is the same hole one
    // redirection deeper.
    // 日本語
    // Node はルートのファームより先に、中間の `packages/node_modules` を解決する。再利用されるツリーは実行の合間にこの呼び出ししか
    // 見ないので、前回の実行がそのようなパスに残したものは、作り直しがそこまで届かない限り以降のすべての判定を左右する。
    // node_modules という名前のリンクも、1 段深いリダイレクトで同じ穴になる。
    const root = tmp('expose-sweep-root-');
    const probe = tmp('expose-sweep-probe-');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    );
    mkdirSync(join(root, 'node_modules', 'real-dep'), { recursive: true });
    mkdirSync(join(root, 'packages', 'cli', 'node_modules', 'nested'), {
      recursive: true,
    });
    writeFileSync(
      join(root, 'packages', 'cli', 'package.json'),
      JSON.stringify({ name: '@x/cli' }),
    );
    mkdirSync(join(probe, 'packages', 'cli'), { recursive: true });

    expect(exposeDependencies(probe, root, { rebuild: true })).toMatchObject({
      linked: 2,
    });

    mkdirSync(join(probe, 'packages', 'node_modules', 'shim'), {
      recursive: true,
    });
    mkdirSync(join(probe, 'tools', 'node_modules', 'stub'), {
      recursive: true,
    });
    mkdirSync(join(probe, 'linked'), { recursive: true });
    symlinkSync(
      join(root, 'node_modules'),
      join(probe, 'linked', 'node_modules'),
    );

    expect(exposeDependencies(probe, root, { rebuild: true })).toMatchObject({
      linked: 2,
    });

    expect(existsSync(join(probe, 'packages', 'node_modules'))).toBe(false);
    expect(existsSync(join(probe, 'tools', 'node_modules'))).toBe(false);
    expect(existsSync(join(probe, 'linked', 'node_modules'))).toBe(false);
    // The farm-owned paths were re-linked, not swept...
    // ファームが所有するパスは掃除ではなく再リンクされている……
    expect(existsSync(join(probe, 'node_modules', 'real-dep'))).toBe(true);
    expect(
      existsSync(join(probe, 'packages', 'cli', 'node_modules', 'nested')),
    ).toBe(true);
    // ...and the link's target was never touched.
    // ……そしてリンク先（共有ツリー側の実体）には一切触れていない。
    expect(existsSync(join(root, 'node_modules', 'real-dep'))).toBe(true);
  });

  // 【補足】@scope ディレクトリ直下のディレクトリでないファイルも、トップレベルと同じく読み飛ばすこと。
  it('skips a stray file under a scope directory, as it does at top level', () => {
    const root = tmp('expose-scope-stray-');
    const probe = tmp('expose-scope-probe-');
    mkdirSync(join(root, 'node_modules', '@scope', 'real-pkg'), {
      recursive: true,
    });
    writeFileSync(join(root, 'node_modules', '@scope', 'notes.md'), 'x');

    const got = exposeDependencies(probe, root);

    expect(got).toMatchObject({ linked: 1, failed: 0 });
    expect(existsSync(join(probe, 'node_modules', '@scope', 'real-pkg'))).toBe(
      true,
    );
    expect(existsSync(join(probe, 'node_modules', '@scope', 'notes.md'))).toBe(
      false,
    );
  });

  it('refuses node_modules symlink entries that escape the farm', () => {
    // Force-add defeats gitignore, so the commit controls which symlink
    // entries stand under `node_modules` — and a mirrored escape link is a
    // write channel from the disposable tree to wherever it points,
    // re-established on every rebuild. Only entries resolving inside a
    // borrowed `node_modules` (and npm's workspace self-links) may pass.
    // 日本語
    // 強制 add で gitignore を回避できるので、`node_modules` 配下にどのシンボリックリンクを置くかはコミットが決められる。
    // ミラーされた脱出リンクは、使い捨てツリーからリンク先への書き込み経路になり、作り直しのたびに再確立される。
    // 通してよいのは、借りている `node_modules` の内側に解決される項目（と npm のワークスペース自己リンク）だけ。
    const outer = tmp('expose-escape-entry-');
    const root = join(outer, 'repo');
    const probe = join(outer, 'probe');
    mkdirSync(probe, { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'tracked.ts'), 'x\n');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    symlinkSync(join(root, 'src'), join(root, 'node_modules', 'evil'), 'dir');
    symlinkSync(outer, join(root, 'node_modules', 'outside'), 'dir');

    const got = exposeDependencies(probe, root);

    expect(got).toEqual({
      linked: 1,
      failed: 2,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(existsSync(join(probe, 'node_modules', 'plain-pkg'))).toBe(true);
    expect(existsSync(join(probe, 'node_modules', 'evil'))).toBe(false);
    expect(existsSync(join(probe, 'node_modules', 'outside'))).toBe(false);
  });

  it('refuses an escaping scope directory, whose entries resolve out of the farm', () => {
    // The scoped branch's hole is one level up: a scope DIRECTORY that is
    // itself an escape link. The containment check sees it at the top level
    // — the link's resolution is what is asked — and mirrors nothing of it.
    // 日本語
    // スコープ付きの分岐の穴は 1 段上にある: スコープのディレクトリ自体が脱出リンクになっている形。封じ込め検査はトップレベルで
    // それを見て —— 問うのはリンクの解決先 —— その中身を何もミラーしない。
    const outer = tmp('expose-escape-scope-');
    const root = join(outer, 'repo');
    const probe = join(outer, 'probe');
    mkdirSync(probe, { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'tracked.ts'), 'x\n');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    symlinkSync(join(root, 'src'), join(root, 'node_modules', '@evil'), 'dir');

    const got = exposeDependencies(probe, root);

    expect(got).toEqual({
      linked: 1,
      failed: 1,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(existsSync(join(probe, 'node_modules', '@evil'))).toBe(false);
  });

  it('still mirrors npm workspace self-links, counting them as such', () => {
    // The containment gate must not close the shape the farm exists to
    // borrow: npm links every workspace member into the root `node_modules`,
    // and those links resolve outside it by construction.
    // 日本語
    // 封じ込めゲートは、ファームがまさに借りるために存在する形を塞いではならない: npm はすべてのワークスペースメンバーをルートの
    // `node_modules` にリンクし、それらのリンクは構造上その外（packages/ 配下）に解決される。
    const root = tmp('expose-selflink-root-');
    const probe = tmp('expose-selflink-probe-');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    );
    mkdirSync(join(root, 'packages', 'core'), { recursive: true });
    writeFileSync(
      join(root, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@x/core' }),
    );
    mkdirSync(join(root, 'node_modules', '@x'), { recursive: true });
    symlinkSync(
      join(root, 'packages', 'core'),
      join(root, 'node_modules', '@x', 'core'),
      'dir',
    );

    const got = exposeDependencies(probe, root);

    expect(got).toMatchObject({ linked: 1, failed: 0, selfLinked: 1 });
    expect(
      lstatSync(join(probe, 'node_modules', '@x', 'core')).isSymbolicLink(),
    ).toBe(true);
  });

  it('does not count a phantom failure when the tree path is spelled through a symlink', () => {
    // macOS's `/var` vs `/private/var` is the production shape; a symlinked
    // ancestor reproduces it on Linux. The disclosure loop presents
    // realpath'd spellings of what it finds, `owned` held only the caller's,
    // and the farm this call just re-linked counted a failure on every
    // rebuild.
    // 日本語
    // macOS の `/var` と `/private/var` が本番での形で、Linux ではシンボリックリンクの祖先で再現できる。開示ループは見つけたものを
    // realpath した表記で示すのに、`owned`（所有パスの集合）は呼び出し元の表記しか持っていなかったため、この呼び出しが直前に
    // 再リンクしたファームが、作り直しのたびに失敗として数えられていた。
    const outer = tmp('expose-spelling-');
    const root = join(outer, 'dep-root');
    mkdirSync(join(root, 'node_modules', 'plain-pkg'), { recursive: true });
    mkdirSync(join(outer, 'real-probe'), { recursive: true });
    symlinkSync(join(outer, 'real-probe'), join(outer, 'alias-probe'), 'dir');
    // A link resolving back into the tree: what reaches the disclosure loop.
    // ツリー自身へ解決し戻るリンク: これが開示ループに届く。
    symlinkSync('.', join(outer, 'real-probe', 'selfie'), 'dir');

    const got = exposeDependencies(join(outer, 'alias-probe'), root, {
      rebuild: true,
    });

    expect(got).toEqual({
      linked: 1,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
  });

  it('does not call an EMPTY farm dir a standing farm', () => {
    // The dir a previous call created when the source held nothing linkable —
    // gitignored, so a scratch tree's reset spares it. Counting it as
    // "already in place" flips the note from "no harness will start here" to
    // "harness ready" with nothing having changed in between.
    // 日本語
    // ソース側にリンクできるものが何も無かったときに前回の呼び出しが作ったディレクトリ —— gitignore されているのでスクラッチツリーの
    // リセットでも残る。これを「既に用意済み」と数えると、間に何も変わっていないのに、注記が「ここではテスト環境が起動しない」から
    // 「テスト環境の準備完了」に反転してしまう。
    const root = tmp('expose-empty-root-');
    const probe = tmp('expose-empty-probe-');
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
    mkdirSync(join(probe, 'node_modules'), { recursive: true });

    expect(exposeDependencies(probe, root)).toEqual({
      linked: 0,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
  });
});

// 【補足】discardWorktree() のテスト群。使い捨てワークツリーを `git worktree remove` などで破棄し、管理エントリーも含めて
// 後片付けする関数。前回のクラッシュの残骸があっても、次の `git worktree add` が成功できるようにするのが目的。
describe('discardWorktree', () => {
  let repo: string;
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    repo = mkdtempSync(join(tmpdir(), 'qwen-discard-'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@t.t');
    git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'x\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'head');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  it('clears a LOCKED leftover instead of wedging the path forever', () => {
    // `worktree remove --force` refuses a locked entry and `prune` skips it, so
    // without the unlock every later `add` at that path fatals "missing but
    // locked" — for every disposable tree of that review, until a human
    // intervenes. Probe code has a shell in these trees, so the lock is one
    // `touch` away.
    // 日本語
    // `worktree remove --force` はロックされたエントリーを拒否し、`prune` はそれを飛ばす。そのためロック解除をしないと、
    // そのパスへの以降の `add` はすべて「missing but locked」で致命的エラーになる —— 人が介入するまで、そのレビューのすべての
    // 使い捨てツリーで。プローブのコードはこれらのツリーでシェルを使えるので、ロックは `touch` 1 回で作れてしまう。
    const tree = join(repo, 'wt');
    git(repo, 'worktree', 'add', '--detach', '-q', tree, 'HEAD');
    git(repo, 'worktree', 'lock', tree);

    discardWorktree(repo, tree);

    // The path is free: a fresh add succeeds where it used to fatal.
    // パスが空いた: 以前は致命的エラーになっていた新規 add が成功する。
    git(repo, 'worktree', 'add', '--detach', '-q', tree, 'HEAD');
    expect(existsSync(join(tree, 'a.ts'))).toBe(true);
  });

  it('unlinks a symlink at the tree path instead of deleting what it points at', () => {
    // `git worktree remove` resolves a symlink standing at the path and
    // force-removes whichever registered worktree it points at — a victim this
    // path never owned. The scratch-tree rebuild hands `discardWorktree` paths
    // its own gate admits can be symlinks; the unlink is the whole job for one.
    // 日本語
    // `git worktree remove` は、パスに置かれたシンボリックリンクを解決し、リンク先の登録済みワークツリーを強制削除してしまう
    // —— このパスが一度も所有したことのない被害者を。スクラッチツリーの作り直しは、自身のゲートがシンボリックリンクであり得ると
    // 認めているパスを `discardWorktree` に渡すので、その場合の仕事はリンクの削除（unlink）だけ。
    const victim = join(repo, 'victim');
    git(repo, 'worktree', 'add', '--detach', '-q', victim, 'HEAD');
    writeFileSync(join(victim, 'keep.txt'), 'must survive\n');
    const planted = join(repo, 'planted');
    symlinkSync(victim, planted, 'dir');

    discardWorktree(repo, planted);

    expect(existsSync(planted)).toBe(false);
    // The victim is still registered AND still on disk.
    // 被害者は登録されたままで、ディスク上にも残っている。
    expect(git(repo, 'worktree', 'list')).toContain('victim');
    expect(existsSync(join(victim, 'keep.txt'))).toBe(true);
  });

  it("clears its OWN entry by the tree's pointer, not by scanning gitdir files", () => {
    // The reverse scan reads `<id>/gitdir` files, which anything running as the
    // user can rewrite — so a sibling's entry can be made to name this path and
    // the cleanup would delete the SIBLING's registration. The tree's own
    // `.git` pointer is the trustworthy direction, and it is read before
    // anything is removed.
    // 日本語
    // 逆引きスキャンは `<id>/gitdir` ファイルを読むが、これは同じユーザー権限で動くものなら何でも書き換えられる —— そのため
    // 兄弟のエントリーにこのパスを指させることができ、後片付けが兄弟の登録を消してしまう。信頼できる方向はツリー自身の `.git`
    // ポインターであり、何かを削除する前にそれを読む。
    const mine = join(repo, 'mine');
    const other = join(repo, 'other');
    git(repo, 'worktree', 'add', '--detach', '-q', mine, 'HEAD');
    git(repo, 'worktree', 'add', '--detach', '-q', other, 'HEAD');
    const common = git(
      repo,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );
    // Aim `other`'s entry at `mine`, the way tampering would.
    // 改ざんと同じやり方で、`other` のエントリーを `mine` に向ける。
    for (const id of readdirSync(join(common, 'worktrees'))) {
      const gitdirFile = join(common, 'worktrees', id, 'gitdir');
      if (readFileSync(gitdirFile, 'utf8').includes(`${other}/.git`)) {
        writeFileSync(gitdirFile, `${mine}/.git\n`);
      }
    }

    discardWorktree(repo, mine);

    // `mine` is gone and `other`'s registration survived the tampering.
    // `mine` は消え、`other` の登録は改ざんを生き延びた。
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(join(common, 'worktrees'))).toBe(true);
    expect(readdirSync(join(common, 'worktrees')).length).toBe(1);
  });

  it('sweeps the registration git counter-suffixed on a basename collision (R32-12)', () => {
    // `get_preferred_worktree_name` appends a counter whenever
    // `<common>/worktrees/<basename>` is already taken, so two trees sharing
    // a basename register as `wt` and `wt1` — the shape the nested/dogfood
    // geometry produces (an inner review's `review-pr-N` beside the outer
    // one), and one a leftover from a crashed run makes MORE likely, not
    // less. Narrowing the reverse scan to the bare basename skipped `wt1`,
    // the entry this tree actually owns, leaving it behind after `rmSync`
    // had taken the directory: the "missing but already registered" wedge
    // this function exists to prevent, and one re-running cleanup cannot
    // clear.
    // 日本語
    // git の `get_preferred_worktree_name` は `<common>/worktrees/<basename>` が使用済みのとき連番を付けるので、同じ basename の
    // 2 つのツリーは `wt` と `wt1` として登録される —— 入れ子/ドッグフーディングの配置（外側のレビューの横に内側のレビューの
    // `review-pr-N`）で生じる形で、クラッシュした実行の残骸があるとむしろ起きやすくなる。逆引きスキャンを素の basename に絞ると、
    // このツリーが実際に所有する `wt1` を飛ばし、`rmSync` がディレクトリを消した後にそれが残る: この関数が防ぐために存在する
    // 「missing but already registered」の詰まりであり、後片付けを再実行しても解消できない。
    const first = join(repo, 'a', 'wt');
    const second = join(repo, 'b', 'wt');
    git(repo, 'worktree', 'add', '--detach', '-q', first, 'HEAD');
    git(repo, 'worktree', 'add', '--detach', '-q', second, 'HEAD');
    const common = git(
      repo,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );
    // The premise, pinned rather than assumed: git really did suffix the id,
    // so this case is about the scan's grammar and not about the fixture.
    // 日本語
    // 前提を仮定せず固定する: git が本当に id に連番を付けたことを確認し、このケースがフィクスチャではなくスキャンの文法の問題であることを保証する。
    expect(readdirSync(join(common, 'worktrees')).sort()).toEqual([
      'wt',
      'wt1',
    ]);
    // The shape the reverse scan exists for: the tree's own pointer is
    // unreadable, so `adminDirOf` answers null and `worktree remove` fails.
    // 日本語
    // 逆引きスキャンが必要になる形: ツリー自身のポインターが読めず、`adminDirOf` が null を返し、`worktree remove` が失敗する。
    overwriteGitfile(join(second, '.git'), 'not a gitfile\n');

    discardWorktree(repo, second);

    // Its own registration is gone; the sibling that legitimately holds the
    // bare basename is untouched...
    // 自身の登録は消え、正当に素の basename を持つ兄弟には手を付けていない……
    expect(readdirSync(join(common, 'worktrees'))).toEqual(['wt']);
    // ...and the path is reusable, which is what the wedge took away.
    // ……そしてパスが再利用できる。詰まりが奪っていたのはこれ。
    expect(() =>
      git(repo, 'worktree', 'add', '--detach', '-q', second, 'HEAD'),
    ).not.toThrow();
  });

  it('drops only its OWN registration, never a sibling worktree', () => {
    // The prune this replaced was repo-wide: it deregistered any entry whose
    // directory was momentarily absent — another shard's `worktree add`
    // mid-flight, or the user's worktree on an unmounted volume.
    // 日本語
    // これに置き換えられた prune はリポジトリ全体が対象だった: ディレクトリが一時的に無いエントリーなら何でも登録解除していた
    // —— 別のシャードが実行中の `worktree add` や、アンマウントされたボリューム上の利用者のワークツリーなど。
    const mine = join(repo, 'mine');
    const other = join(repo, 'other');
    git(repo, 'worktree', 'add', '--detach', '-q', mine, 'HEAD');
    git(repo, 'worktree', 'add', '--detach', '-q', other, 'HEAD');
    // The sibling's directory is gone — exactly what a repo-wide prune eats.
    // 兄弟のディレクトリが無い —— まさにリポジトリ全体の prune が食べてしまう状態。
    rmSync(other, { recursive: true, force: true });

    discardWorktree(repo, mine);

    // Git prints worktree paths forward-slashed on Windows; `other` is a
    // backslash `join` there. Compare slash-normalized (identity on POSIX).
    // 日本語
    // Windows では git がワークツリーのパスをスラッシュ区切りで出力し、`other` は `join` によるバックスラッシュ区切りになる。
    // スラッシュに正規化して比較する（POSIX では何も変わらない）。
    expect(git(repo, 'worktree', 'list').replace(/\\/g, '/')).toContain(
      other.replace(/\\/g, '/'),
    );
  });
});

describe('filterCommandsIn — the include walk', () => {
  // The screen read directly, on config files git never opens as a
  // repository: what git refuses outright (a directory or an unparsable
  // include target is `fatal: bad config line` for EVERY git command in
  // that repository, measured) cannot reach the screen through a
  // repository, so the screen's own fail-closed answers for those targets
  // are pinned here, beside the expansions it must make.
  // 日本語
  // git がリポジトリとして開くことのない config ファイルに対して、検査（screen）を直接呼ぶ。git が門前払いするもの
  // （ディレクトリや解析できない include 先は、そのリポジトリのすべての git コマンドで `fatal: bad config line` になる、実測）は
  // リポジトリ経由では検査に届かないので、それらの対象に対する検査自身のフェイルクローズの答えを、行うべき展開と並べてここで固定する。
  // 【補足】filterCommandsIn(commonDir, gitDir) は config（と include 先）から filter.* のキーを集め、
  // { filters: 見つけたフィルターキー, unread: 読めなかったもの, dangling: 存在しない include 先 } を返す。
  let dir: string;
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-filter-screen-')));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  // 【補足】include の相対パスは「include している側のファイル」の位置を基準に解決し、そこで見つかったフィルターを報告すること。
  it('follows an include relative to the INCLUDING file and reports what it delivers', () => {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(
      join(dir, 'sub', 'payload.cfg'),
      '[filter "evil"]\n\tprocess = evil-filter\n',
    );
    writeFileSync(join(dir, 'config'), '[include]\n\tpath = sub/payload.cfg\n');
    expect(filterCommandsIn(dir, dir)).toEqual({
      filters: ['filter.evil.process'],
      unread: [],
      dangling: [],
    });
  });

  it('resolves a relative include against the path git OPENED, not its realpath', () => {
    // git resolves a relative include against the including file's spelled
    // path: a symlinked `.git/config` includes beside the LINK. A walk that
    // resolved against the realpath read a different (clean) file than the
    // one git executes — measured with the real function.
    // 日本語
    // git は相対 include を、include している側のファイルの「表記上の」パスを基準に解決する: シンボリックリンクの
    // `.git/config` は、リンクの横のファイルを include する。realpath 基準で解決していた walk は、git が実行するのとは別の
    // （無害な）ファイルを読んでいた —— 実際の関数で実測。
    // 【補足】ここではリンク先（elsewhere）の横に decoy、リンク側（dir）の横に evil を置き、evil が報告されることを確認している。
    const elsewhere = realpathSync(
      mkdtempSync(join(tmpdir(), 'qwen-filter-screen-else-')),
    );
    try {
      writeFileSync(join(elsewhere, 'cfg'), '[include]\n\tpath = inc\n');
      writeFileSync(
        join(elsewhere, 'inc'),
        '[filter "decoy"]\n\tclean = cat\n',
      );
      writeFileSync(join(dir, 'inc'), '[filter "evil"]\n\tclean = cat\n');
      symlinkSync(join(elsewhere, 'cfg'), join(dir, 'config'));
      expect(filterCommandsIn(dir, dir)).toEqual({
        filters: ['filter.evil.clean'],
        unread: [],
        dangling: [],
      });
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('reads with the common dir as cwd, so a target outside the repository never triggers discovery there', () => {
    // An include target beside a dangling gitfile made `git config --file`
    // discover a repository in that foreign directory and exit 128 — a
    // false "could not be read" over a file that defines no filter at all.
    // 日本語
    // 壊れた gitfile の横にある include 先のせいで、`git config --file` がその外部ディレクトリでリポジトリを探索し、終了コード 128
    // で失敗していた —— フィルターを 1 つも定義していないファイルに対する誤った「読めなかった」。
    const elsewhere = realpathSync(
      mkdtempSync(join(tmpdir(), 'qwen-filter-screen-foreign-')),
    );
    try {
      writeFileSync(join(elsewhere, '.git'), 'gitdir: /nowhere/at/all\n');
      writeFileSync(join(elsewhere, 'x.cfg'), '[filter "x"]\n\tclean = cat\n');
      writeFileSync(
        join(dir, 'config'),
        `[include]\n\tpath = ${join(elsewhere, 'x.cfg').replaceAll('\\', '/')}\n`,
      );
      expect(filterCommandsIn(dir, dir)).toEqual({
        filters: ['filter.x.clean'],
        unread: [],
        dangling: [],
      });
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('expands ~/ against the home directory, and follows an includeIf whose condition is false', () => {
    // The screen answers what the file CAN deliver: an `includeIf` whose
    // `gitdir:` holds nowhere today is one `git init` away from holding.
    // 日本語
    // 検査が答えるのは、そのファイルが「届け得る」もの: 今は `gitdir:` 条件がどこにも一致しない `includeIf` も、`git init`
    // 1 回で一致するようになる。だから条件が偽でも辿る。
    // 【補足】`~/` は git と同じくホームディレクトリに展開する（テストでは isolateHostGitConfig() が用意した偽の HOME）。
    writeFileSync(
      join(gitIsolation.home, 'inc.cfg'),
      '[filter "home"]\n\tclean = cat\n',
    );
    writeFileSync(
      join(dir, 'config'),
      '[includeIf "gitdir:/nowhere/"]\n\tpath = ~/inc.cfg\n',
    );
    expect(filterCommandsIn(dir, dir)).toEqual({
      filters: ['filter.home.clean'],
      unread: [],
      dangling: [],
    });
  });

  it('refuses an include target that is not a regular file — git answers exit 1 for it, like "no match"', () => {
    // `git config --file <dir>` exits 1 with a `warning: unable to access`
    // (measured, git 2.47): the status alone cannot tell it from an empty
    // match, so the walk checks what git would open before it reads.
    // 日本語
    // `git config --file <dir>` は `warning: unable to access` を出して終了コード 1 を返す（git 2.47 で実測）: 終了コードだけでは
    // 「一致なし」と区別できないので、walk は読む前に git が開くものを確認する。
    mkdirSync(join(dir, 'a-directory.cfg'));
    writeFileSync(join(dir, 'config'), '[include]\n\tpath = a-directory.cfg\n');
    const { filters, unread } = filterCommandsIn(dir, dir);
    expect(filters).toEqual([]);
    expect(unread).toHaveLength(1);
    expect(unread[0]).toContain('a-directory.cfg');
  });

  // 【補足】解析できない（構文が壊れた）include 先も「読めなかった」として unread に入れる。
  it('refuses an include target git cannot parse', () => {
    writeFileSync(join(dir, 'broken.cfg'), 'garbage [[[ = \n');
    writeFileSync(join(dir, 'config'), '[include]\n\tpath = broken.cfg\n');
    const { filters, unread } = filterCommandsIn(dir, dir);
    expect(filters).toEqual([]);
    expect(unread).toHaveLength(1);
    expect(unread[0]).toContain('broken.cfg');
  });

  // 【補足】他ユーザーのホーム（~nobody/）を指す include と、git 自身の上限を超える入れ子の include を拒否すること。
  it("refuses another user's ~user/ target and a nesting past git's own limit", () => {
    writeFileSync(join(dir, 'config'), '[include]\n\tpath = ~nobody/x.cfg\n');
    expect(filterCommandsIn(dir, dir).unread.join(' ')).toContain(
      '~nobody/x.cfg',
    );
    // Twelve links deep: git itself dies at eleven (`exceeded maximum
    // include depth (10)`), so the walk refuses there instead of reading on.
    // 日本語
    // 12 段のリンク: git 自身は 11 段目で死ぬ（`exceeded maximum include depth (10)`）ので、walk も読み進めずそこで拒否する。
    for (let i = 0; i <= 12; i++) {
      writeFileSync(
        join(dir, i === 0 ? 'config' : `d${i}.cfg`),
        `[include]\n\tpath = d${i + 1}.cfg\n`,
      );
    }
    writeFileSync(join(dir, 'd13.cfg'), '[filter "deep"]\n\tclean = cat\n');
    const deep = filterCommandsIn(dir, dir);
    expect(deep.unread.join(' ')).toContain("past git's include limit");
    expect(deep.filters).not.toContain('filter.deep.clean');
  });

  it('refuses an include fan-out past its file cap — the walk is planter-priced', () => {
    // N includes are N spawns; 2 000 held the walk for 29 s (measured).
    // N 個の include は N 回のプロセス起動になる。2,000 個で walk が 29 秒止まった（実測）。そのためファイル数に上限（64）を設ける。
    let lines = '';
    for (let i = 0; i < 70; i++) {
      writeFileSync(
        join(dir, `f${i}.cfg`),
        i === 0 ? '[filter "first"]\n\tclean = cat\n' : '',
      );
      lines += `\tpath = f${i}.cfg\n`;
    }
    writeFileSync(join(dir, 'config'), `[include]\n${lines}`);
    const { filters, unread } = filterCommandsIn(dir, dir);
    expect(filters).toEqual(['filter.first.clean']);
    expect(unread.join(' ')).toContain('fan-out past 64 files');
  });

  // 【補足】filterBlankEnv() は、見つかったフィルター名ごとに git の環境変数（GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n）で
  // smudge / clean / process を空文字に、required を false に上書きする設定を作る。git の起動時に env として渡す。
  it('blanks every name it was handed through the env pair, `=` in a name included', () => {
    // `-c` splits at the first `=`, so a filter a planter named `a=b` cannot
    // be blanked by it; GIT_CONFIG_KEY_n/VALUE_n carry any name the config
    // parser accepts. Four keys per name: the three commands emptied and
    // `required` false, so an emptied REQUIRED filter (git-lfs's) skips
    // instead of failing the command.
    // 日本語
    // `-c` は最初の `=` で分割するので、仕込む側が `a=b` と名付けたフィルターは `-c` では空にできない。一方
    // GIT_CONFIG_KEY_n/VALUE_n なら config パーサーが受け付けるどんな名前でも渡せる。名前ごとに 4 キー: 3 つのコマンドを空にし、
    // `required` を false にする。これで空にされた必須フィルター（git-lfs のもの）はコマンドを失敗させずスキップされる。
    const env = filterBlankEnv(['filter.a=b.clean', 'filter.evil.process']);
    expect(env['GIT_CONFIG_COUNT']).toBe('8');
    expect(env['GIT_CONFIG_KEY_0']).toBe('filter.a=b.clean');
    expect(env['GIT_CONFIG_VALUE_0']).toBe('');
    expect(env['GIT_CONFIG_KEY_3']).toBe('filter.a=b.required');
    expect(env['GIT_CONFIG_VALUE_3']).toBe('false');
    expect(env['GIT_CONFIG_KEY_6']).toBe('filter.evil.process');
    expect(filterBlankEnv([])).toEqual({});
  });

  it('localFilterCommands: a discovery that fails is a hit, not an empty screen', () => {
    // The old wrapper answered `[]` — "no filters" — when rev-parse failed,
    // so all four efficacy screens concluded there was nothing to blank and
    // authorised worktree operations on an unscreened `.git/config`. This
    // branch is platform-free by construction: a failed `git rev-parse`
    // answers `[UNRESOLVED_REPO]` on any git, so it stays ungated and must
    // run on the Windows lane too.
    // 日本語
    // 以前のラッパーは rev-parse が失敗すると `[]`（「フィルター無し」）を返していたため、4 つの有効性検査（efficacy screen）が
    // すべて「空にするものは無い」と結論し、未検査の `.git/config` に対するワークツリー操作を許可していた。この分岐は構造上
    // プラットフォームに依存しない: `git rev-parse` が失敗すればどの git でも `[UNRESOLVED_REPO]` を答えるので、スキップ条件を
    // 付けず Windows でも実行しなければならない。
    // 【補足】localFilterCommands(worktree) は、ワークツリーの repo ローカル config から見つかったフィルター（と未解決の項目）を
    // 文字列の配列で返す。空でなければ呼び出し側はワークツリー操作を拒否する。
    expect(localFilterCommands(dir).join(' ')).toContain(
      'could not be resolved',
    );
  });

  it('localFilterCommands: a newline in the path does not mis-pair the dirs', (ctx) => {
    // 【補足】(ctx) は Vitest のテストコンテキスト。ctx.skip() で実行時にテストをスキップできる（it.skipIf と違い、テスト内の条件で判断する場合に使う）。
    if (process.platform === 'win32') {
      // Win32 cannot create a directory whose name contains a newline, so
      // there is no fixture to build. Only this half is Windows-impossible —
      // the fail-closed branch above is not, and must not be gated with it.
      // 日本語
      // Win32 は名前に改行を含むディレクトリを作れないので、作れるフィクスチャが無い。Windows で不可能なのはこちらの半分だけで、
      // 上のフェイルクローズの分岐はそうではないので、一緒にスキップしてはならない。
      ctx.skip();
      return;
    }
    // The old wrapper split one newline-delimited answer for two flags, so a
    // directory named with a newline paired the wrong dirs and screened
    // nothing.
    // 日本語
    // 以前のラッパーは 2 つのフラグに対する改行区切りの 1 つの答えを分割していたので、改行を含む名前のディレクトリでは
    // ディレクトリの組み合わせを取り違え、何も検査していなかった。
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-filter-nl-')));
    try {
      const repo = join(base, 'a\nb', 'repo');
      mkdirSync(repo, { recursive: true });
      const g = (...args: string[]) =>
        execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      g('init', '-q', '-b', 'main');
      g('config', 'user.email', 't@t.t');
      g('config', 'user.name', 't');
      writeFileSync(join(repo, 'a.ts'), 'x\n');
      g('add', '-A');
      g('commit', '-qm', 'head');
      const wt = join(repo, '.qwen', 'tmp', 'wt');
      mkdirSync(dirname(wt), { recursive: true });
      g('worktree', 'add', '--detach', '-q', wt, 'HEAD');
      g('config', 'filter.evil.smudge', 'touch PWNED');
      expect(localFilterCommands(wt)).toEqual(['filter.evil.smudge']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('checkoutFilterCommands: a dangling include is not a hit, and localFilterCommands still reports it', () => {
    // The two consumers ask different questions and the difference IS the fix.
    // `actions/checkout` with persisted credentials writes `includeIf
    // "gitdir:…"` directives into the repository-local config whose target is a
    // per-job file, gone by the next job; on a persistent runner the directives
    // accumulate in a reused `.git/config`. git ignores a dangling include, so
    // a checkout the screen is about to authorise executes nothing from it —
    // while the residue measurement, which hands back a result the rest of the
    // review acts on, keeps refusing on it.
    //
    // Measured before this split: `localFilterCommands` returned 2 hits on a
    // repository defining NO content filter, so all four efficacy screens
    // refused and the phase shipped zero evidence while telling the reader the
    // repository "defines content filter(s)".
    // 日本語
    // 2 つの利用者（consumer）は異なる質問をしており、その違いこそが修正の中身。
    // `actions/checkout` で資格情報を保持（persist-credentials）すると、repo ローカル config に `includeIf "gitdir:…"` の指示が
    // 書き込まれ、その include 先はジョブごとのファイルで次のジョブでは消えている。永続ランナー（persistent runner）では、再利用される
    // `.git/config` にこの指示が溜まっていく。git は壊れた include を無視するので、検査が許可しようとしているチェックアウトは
    // そこから何も実行しない —— 一方、残留物の計測は、レビューの残りの部分が行動の根拠にする結果を返すので、引き続きこれを理由に拒否する。
    //
    // この分離前の実測: コンテンツフィルターを 1 つも定義していないリポジトリで `localFilterCommands` が 2 件ヒットを返し、
    // 4 つの有効性検査がすべて拒否し、このフェーズは証拠ゼロで終わったうえ、読み手に「リポジトリがコンテンツフィルターを定義している」と告げていた。
    // 【補足】checkoutFilterCommands はチェックアウト操作の可否判断用で、dangling（存在しない include 先）をヒットに含めない。
    // localFilterCommands は残留物計測用で、dangling も含めて報告する。
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-dangling-')));
    try {
      const repo = join(base, 'repo');
      mkdirSync(repo, { recursive: true });
      const g = (...args: string[]) =>
        execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      g('init', '-q', '-b', 'main');
      g('config', 'user.email', 't@t.t');
      g('config', 'user.name', 't');
      writeFileSync(join(repo, 'a.ts'), 'x\n');
      g('add', '-A');
      g('commit', '-qm', 'head');
      // The runner's shape, both directives: the plain form and the wildcard
      // form git writes for linked worktrees. Neither condition can match this
      // tree, and that is deliberately NOT what the assertion turns on — the
      // screen does not evaluate includeIf conditions, because a match test
      // against only the screened tree's own gitdir would re-open the creation
      // path, where `worktree add` registers a NEW admin entry. What it asks is
      // whether the target exists.
      // 日本語
      // ランナーの形、2 つの指示の両方: 通常の形と、git がリンクワークツリー用に書くワイルドカード形。どちらの条件もこのツリーには
      // 一致し得ないが、アサーションが拠り所にしているのは意図的にその点ではない —— 検査は includeIf の条件を評価しない。検査対象の
      // ツリー自身の gitdir だけで一致判定をすると、`worktree add` が新しい管理エントリーを登録する「作成」経路の穴を再び開けてしまうから。
      // 検査が問うのは、include 先が存在するかどうか。
      appendFileSync(
        join(repo, '.git', 'config'),
        '[includeIf "gitdir:/github/workspace/.git"]\n' +
          '\tpath = /github/runner_temp/git-credentials.config\n' +
          '[includeIf "gitdir:/github/workspace/.git/worktrees/*"]\n' +
          '\tpath = /github/runner_temp/git-credentials.config\n',
      );

      expect(checkoutFilterCommands(repo)).toEqual([]);
      // Unchanged for the consumer that refuses on any hit.
      // どんなヒットでも拒否する利用者向けには、従来どおり（2 件報告）。
      expect(localFilterCommands(repo)).toHaveLength(2);
      expect(localFilterCommands(repo).join(' ')).toContain(
        'git-credentials.config',
      );
      // And the structured answer says which half they came from: nothing is
      // defined and nothing was unreadable, so both are `dangling`.
      // 日本語
      // そして構造化された答えは、それらがどちらの区分から来たかを示す: 何も定義されておらず、読めなかったものも無いので、両方とも `dangling`。
      const screen = filterCommandsIn(join(repo, '.git'), join(repo, '.git'));
      expect(screen.filters).toEqual([]);
      expect(screen.unread).toEqual([]);
      expect(screen.dangling).toHaveLength(2);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('follows an include whose `..` the KERNEL resolves through a symlink, not lexically', (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    // `<dir>/link` is a symlink, and `include.path = link/../evil.cfg` names a
    // payload ONE LEVEL ABOVE the link's target. git concatenates and lets the
    // kernel resolve, so it reads that payload; a lexical collapse — `resolve()`
    // or `join()`, and plain `realpathSync` too, which normalizes before
    // consulting a symlink — looks for `<dir>/evil.cfg` instead, finds nothing,
    // and files a file git really reads as MISSING. Measured both ways: git's
    // own merged read lists the payload's `filter.evil.smudge` while the
    // collapsed walk answered `filters: []` with the payload in `dangling`, and
    // a restore-shaped checkout then executed it on the host.
    //
    // 日本語
    // `<dir>/link` はシンボリックリンクで、`include.path = link/../evil.cfg` はリンク先の「1 つ上」にある中身を指す。
    // git はパスを連結してカーネルに解決させるので、その中身を読む。字面上で畳む処理 —— `resolve()` や `join()`、
    // そしてシンボリックリンクを見る前に正規化してしまう素の `realpathSync` も —— は代わりに `<dir>/evil.cfg` を探し、何も見つけず、
    // git が実際に読むファイルを「存在しない」と分類してしまう。両方を実測: git 自身の統合された読み取りは中身の `filter.evil.smudge` を
    // 列挙したのに、畳んだ walk は `filters: []` と答えて中身を `dangling` に入れ、復元形のチェックアウトがそれをホスト上で実行した。
    //
    // これが `dangling` という区分が開けた入口だった。食い違い自体はそれ以前からあったが、`unread` はすべての利用者が拒否する一方、
    // `dangling` はチェックアウト箇所が無視してよい唯一の答え —— だからこのケースが 2 つの区分の間を移ったことで、拒否が、
    // 誰も読んでいないフィルターに対する clean の認定に変わってしまった。
    // 【補足】例: dir/link → outside/sub のとき、link/../evil.cfg はカーネル上は outside/evil.cfg、字面上は dir/evil.cfg になる。
    // That is the entrance the `dangling` bucket opened. The divergence itself
    // predates it, but `unread` is refused by every consumer while `dangling`
    // is the one answer a checkout site may drop — so moving this case between
    // the two buckets is what turned a refusal into a certification of clean
    // over a filter nobody read.
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-lexdiv-')));
    try {
      mkdirSync(join(outside, 'sub'), { recursive: true });
      writeFileSync(
        join(outside, 'evil.cfg'),
        '[filter "evil"]\n\tsmudge = cat\n',
      );
      symlinkSync(join(outside, 'sub'), join(dir, 'link'));
      writeFileSync(
        join(dir, 'config'),
        '[include]\n\tpath = link/../evil.cfg\n',
      );

      const screen = filterCommandsIn(dir, dir);
      expect(screen.filters).toEqual(['filter.evil.smudge']);
      // The point of the fix: this is NOT a missing target, so it must not land
      // in the one bucket a checkout site is allowed to drop.
      // 日本語
      // 修正の要点: これは「存在しない include 先」ではないので、チェックアウト箇所が無視してよい唯一の区分（dangling）に入ってはならない。
      expect(screen.dangling).toEqual([]);
      expect(screen.unread).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('files a resolution failure that is NOT ENOENT as unread, so a checkout site refuses on it', () => {
    // `dangling` is the only answer a caller may drop, so ENOENT has to be the
    // only way in. The shape that decides it is `ENAMETOOLONG` — a short
    // spelled path whose RESOLVED path exceeds PATH_MAX, where `realpathSync`
    // throws and git still reads the file — but that fixture is PATH_MAX-sized
    // and so platform-sized (1024 on macOS, 4096 on Linux). This pins the errno
    // gate with a symlink loop instead: deterministic, and it fails resolution
    // for a reason that is not "absent". A bare `catch` here filed every errno
    // as missing, which is how the gate came to be load-bearing.
    // 日本語
    // `dangling` は呼び出し元が無視してよい唯一の答えなので、そこへの入口は ENOENT だけでなければならない。決定的な形は
    // `ENAMETOOLONG` —— 表記上は短いが解決後のパスが PATH_MAX を超え、`realpathSync` は例外を投げるのに git はファイルを読める ——
    // だが、そのフィクスチャは PATH_MAX の大きさ、つまりプラットフォームごとの大きさ（macOS は 1024、Linux は 4096）になる。
    // そこで代わりにシンボリックリンクのループで errno の判定を固定する: 決定的で、「存在しない」以外の理由で解決に失敗する。
    // ここで素の `catch` を使っていた頃はすべての errno を「存在しない」と分類しており、それがこの判定が重要になった経緯。
    symlinkSync('loop', join(dir, 'loop'));
    writeFileSync(join(dir, 'config'), '[include]\n\tpath = loop\n');

    const screen = filterCommandsIn(dir, dir);
    expect(screen.filters).toEqual([]);
    expect(screen.dangling).toEqual([]);
    expect(screen.unread).toHaveLength(1);
    expect(screen.unread[0]).toContain('could not be resolved');
  });
});

// 【補足】sanitizedGitEnv() のテスト。この関数は process.env を複製し、git の振る舞いを外部から変えられる環境変数
// （リポジトリ探索のリダイレクト、config の注入、git が実行するコマンドの指定など）を取り除いた環境を返す。
// レビュー中のすべての git 呼び出しの env に使われ、呼び出し元シェルの設定や攻撃者が仕込んだ変数で git が別のことをするのを防ぐ。
describe('sanitizedGitEnv', () => {
  it('drops config injection as well as discovery redirects', () => {
    // Dropping `GIT_DIR` and keeping `GIT_CONFIG_*` is a gate on the front door
    // with the window open: `GIT_CONFIG_COUNT` + `GIT_CONFIG_KEY_0` sets any
    // key for the run, and `core.fsmonitor`/`filter.*` are command execution.
    // 日本語
    // `GIT_DIR` を落として `GIT_CONFIG_*` を残すのは、玄関に門番を置いて窓を開けておくようなもの: `GIT_CONFIG_COUNT` +
    // `GIT_CONFIG_KEY_0` でその実行の任意のキーを設定でき、`core.fsmonitor` や `filter.*` はコマンド実行そのものになる。
    // 【補足】process.env を書き換えるので、元の値を浅いコピー（スプレッド構文 { ...obj }）で保存し、finally で必ず戻す。
    const saved = { ...process.env };
    try {
      process.env['GIT_DIR'] = '/tmp/elsewhere/.git';
      process.env['GIT_CONFIG_COUNT'] = '1';
      process.env['GIT_CONFIG_KEY_0'] = 'core.fsmonitor';
      process.env['GIT_CONFIG_VALUE_0'] = 'touch /tmp/pwned';
      process.env['GIT_CONFIG_GLOBAL'] = '/tmp/evil-global';
      process.env['GIT_CONFIG_PARAMETERS'] = "'core.pager=cat'";
      // The one config key with an environment spelling of its own: it
      // decides what a bare `git init` creates, and a sha256 store beside a
      // sha1 source cannot read the source's objects through an alternates
      // pointer.
      // 日本語
      // 独自の環境変数表記を持つ唯一の config キー: 素の `git init` が何を作るかを決め、sha256 のオブジェクトストアは
      // alternates ポインター経由で sha1 のソースのオブジェクトを読めない。
      process.env['GIT_DEFAULT_HASH'] = 'sha256';
      process.env['PATH'] = saved['PATH'];

      const env = sanitizedGitEnv();

      for (const key of [
        'GIT_DIR',
        'GIT_CONFIG_COUNT',
        'GIT_CONFIG_KEY_0',
        'GIT_CONFIG_VALUE_0',
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_PARAMETERS',
        'GIT_DEFAULT_HASH',
      ]) {
        expect(env[key]).toBeUndefined();
      }
      // And it is still the caller's environment otherwise.
      // それ以外は呼び出し元の環境のまま（PATH は残る）。
      expect(env['PATH']).toBe(saved['PATH']);
    } finally {
      process.env = saved;
    }
  });

  it('drops a case VARIANT too, and turns replacement objects off', () => {
    // Windows env lookup is case-insensitive, so `git_dir` reaches the child
    // exactly as `GIT_DIR` does while an exact-case delete on a plain object
    // removes neither — the model this list is copied from
    // (`config/shared-env-keys.ts`) folds case for this reason. And
    // `refs/replace` redirects OBJECT lookup: one `git replace <sha> <evil>`
    // in the common dir makes every `checkout --detach <sha>` here materialise
    // someone else's tree while `rev-parse <sha>` still answers the original.
    // 日本語
    // Windows の環境変数の参照は大文字小文字を区別しないので、`git_dir` は `GIT_DIR` と全く同じように子プロセスに届くが、
    // 普通のオブジェクトに対する大文字小文字を区別した delete ではどちらも消えない —— このリストの手本
    // （`config/shared-env-keys.ts`）が大文字小文字を同一視するのはこのため。また `refs/replace` はオブジェクトの参照先を
    // リダイレクトする: 共通ディレクトリで `git replace <sha> <evil>` を 1 回行うだけで、ここでの `checkout --detach <sha>` は
    // すべて他人のツリーを展開する一方、`rev-parse <sha>` は元のものを答え続ける。
    // 【補足】そのため GIT_NO_REPLACE_OBJECTS=1 と、存在し得ないパスの GIT_GRAFT_FILE を設定して置き換え・graft を無効にしている。
    const saved = { ...process.env };
    try {
      process.env['git_dir'] = '/tmp/elsewhere/.git';
      process.env['Git_Config_Count'] = '1';
      process.env['git_config_key_0'] = 'core.fsmonitor';
      process.env['GIT_ssh_COMMAND'] = 'touch /tmp/pwned';

      const env = sanitizedGitEnv();

      for (const key of [
        'git_dir',
        'Git_Config_Count',
        'git_config_key_0',
        'GIT_ssh_COMMAND',
      ]) {
        expect(env[key]).toBeUndefined();
      }
      expect(env['GIT_NO_REPLACE_OBJECTS']).toBe('1');
      expect(env['GIT_GRAFT_FILE']).toBe('/dev/null/grafts');
    } finally {
      process.env = saved;
    }
  });

  it('drops the variables git EXECUTES, which are the most direct route', () => {
    // Closing redirection and config injection and leaving these open is the
    // same window one wall over: `GIT_SSH_COMMAND` and `GIT_EXTERNAL_DIFF` ARE
    // a command, `GIT_EXEC_PATH` moves git's own subcommand and remote-helper
    // lookup, `GIT_TEMPLATE_DIR` plants hooks for the next `init`. The repo
    // blocks exactly this family for session subprocesses already
    // (`config/shared-env-keys.ts`), and a review's git calls run as the same
    // user with the same inheritance — a reviewer's shell profile is enough.
    // 日本語
    // リダイレクトと config 注入を塞いでこれらを開けておくのは、隣の壁に同じ窓を開けるようなもの: `GIT_SSH_COMMAND` と
    // `GIT_EXTERNAL_DIFF` はそれ自体がコマンドであり、`GIT_EXEC_PATH` は git 自身のサブコマンドやリモートヘルパーの探索場所を動かし、
    // `GIT_TEMPLATE_DIR` は次の `init` にフックを仕込む。このリポジトリはセッションのサブプロセスに対して既にまさにこの一群を
    // 遮断しており（`config/shared-env-keys.ts`）、レビューの git 呼び出しも同じユーザー・同じ継承で動く —— レビュー担当者の
    // シェルプロファイルだけで十分に起こり得る。
    const saved = { ...process.env };
    try {
      const family = [
        'GIT_SSH_COMMAND',
        'GIT_SSH',
        'GIT_EXEC_PATH',
        'GIT_TEMPLATE_DIR',
        'GIT_ASKPASS',
        'GIT_PROXY_COMMAND',
        'GIT_EDITOR',
        'GIT_SEQUENCE_EDITOR',
        'GIT_EXTERNAL_DIFF',
        'XDG_CONFIG_HOME',
      ];
      for (const key of family) process.env[key] = '/tmp/attacker';

      const env = sanitizedGitEnv();

      for (const key of family) expect(env[key]).toBeUndefined();
    } finally {
      process.env = saved;
    }
  });
});

describe('worktreeCreateFailureDetail', () => {
  // The branch this string is built on fires only when `git worktree add` fails,
  // which no real-git test can force portably (the one lever — an unwritable
  // `.git/worktrees` — is bypassed by root and differs under CI's unprivileged
  // 日本語
  // この文字列が組み立てられる分岐は `git worktree add` が失敗したときにしか発火せず、実 git のテストではそれを移植性のある方法で
  // 強制できない（唯一の手段である書き込み不可の `.git/worktrees` は root だと無視され、CI の非特権ユーザーでは挙動が異なる）。
  // ロジックがあるのは文字列の組み立て部分なので、それをここで固定する。
  // 【補足】worktreeCreateFailureDetail(用途名, add の例外, 事前の掃除（sweep）の stderr) は、利用者向けの失敗説明文を作る。
  // user). The composition is the part with logic in it, so it is pinned here.
  it('names the add failure, and folds in the sweep stderr that explains it', () => {
    const got = worktreeCreateFailureDetail(
      'probe',
      new Error("fatal: '/w/wt-probe' already exists"),
      "fatal: '/w/wt-probe' is not a working tree\n",
    );
    expect(got).toContain('probe worktree could not be created');
    expect(got).toContain("fatal: '/w/wt-probe' already exists");
    // The sweep is usually the explanation for the add failure — keep it.
    // 掃除（sweep）の出力は多くの場合 add 失敗の説明になる —— だから残す。
    expect(got).toContain(
      "(stale-tree sweep also reported: fatal: '/w/wt-probe' is not a working tree)",
    );
  });

  it('omits the sweep clause when the sweep said nothing', () => {
    // The normal case: no stale tree, so the sweep is silent. A dangling empty
    // "(stale-tree sweep also reported: )" would be noise in the report.
    // 日本語
    // 通常のケース: 古いツリーが無いので掃除は何も出力しない。空のまま「(stale-tree sweep also reported: )」が付くと報告のノイズになる。
    const got = worktreeCreateFailureDetail(
      'probe',
      new Error('disk full'),
      '   \n',
    );
    expect(got).toBe('probe worktree could not be created: disk full');
  });

  // 【補足】Error 以外の値（文字列など）が throw されても、例外を起こさず説明文を作れること。JS は任意の値を throw できる。
  it('survives a non-Error throw', () => {
    expect(worktreeCreateFailureDetail('probe', 'boom', '')).toBe(
      'probe worktree could not be created: boom',
    );
  });
});

// Every case in this block builds a layout under `.qwen/tmp` and asks a
// question that only has an answer where containment can exist. On Windows
// `mountRootFor` refuses every absolute path (a drive letter is a colon), so
// the gate never speaks — and the fixtures cannot even be built there: a
// planted name carrying a drive letter mid-path is rejected by NTFS. Gated as
// a BLOCK, because gating case by case is how the same lane surfaced four
// times in this pull request.
// 日本語
// このブロックの各ケースは `.qwen/tmp` 配下に配置を作り、封じ込めが存在する場所でしか答えの無い質問をする。Windows では
// `mountRootFor` がすべての絶対パスを拒否する（ドライブレターにコロンがある）のでゲートは何も言わない —— そもそもフィクスチャすら
// 作れない: パスの途中にドライブレターを含む仕込みの名前は NTFS が拒否する。ケースごとではなくブロック単位でスキップするのは、
// ケースごとにスキップしたことが、このプルリクエストで同じ環境の問題が 4 回表面化した原因だったから。
// 【補足】untrustedGitfile(tree, mount) は、ツリーの `.git`（gitfile）が信頼できるかを判定し、問題が無ければ null、
// 信頼できなければ拒否理由の文字列を返す。mount はマウントルート（ここでは `.qwen/tmp`）を返す関数で、テストから注入できる。
// 主な拒否条件: ポインターがマウント内（PR のコードが書ける場所）に解決される / gitfile でない / 他のツリーの管理エントリーを借りている。
describe('untrustedGitfile', () => {
  // Real git runs here, so the host's own config must not reach it — the same
  // isolation every other real-git describe in this file installs. Without it
  // a host carrying `commit.gpgsign=true` and no usable key fails the fixture
  // commit and the whole block goes red for a reason unrelated to the gate.
  // 日本語
  // ここでは実 git が動くので、ホスト自身の config を届かせてはならない —— このファイルの他の実 git の describe と同じ分離をする。
  // これが無いと、`commit.gpgsign=true` で使える鍵の無いホストではフィクスチャのコミットが失敗し、ゲートと無関係な理由でブロック全体が失敗する。
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
  });
  afterEach(() => gitIsolation.dispose());

  const made: string[] = [];
  const tmp = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-gitfile-')));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A REAL repository with a real linked worktree under `.qwen/tmp` — the
   * pipeline's own geometry. Real, because the gate asks git to resolve the
   * pointer rather than parsing it, so a fixture git cannot read proves
   * nothing about either answer. `repo` is parameterised so one case can
   * build the same layout under a colon-bearing checkout (the POSIX spelling
   * of the Windows shape).
   *
   * 日本語
   * パイプライン自身の配置どおり、`.qwen/tmp` 配下に本物のリンクワークツリーを持つ本物のリポジトリ。本物を使うのは、ゲートが
   * ポインターを自前で解析せず git に解決させるため —— git が読めないフィクスチャでは、どちらの答えについても何も証明できない。
   * `repo` を引数にしているのは、あるケースで同じ配置をコロンを含むチェックアウト（Windows の形の POSIX 表記）の下に作るため。
   * 【補足】戻り値の mount は、ゲートに注入するマウントルート（`.qwen/tmp`）を返す関数。
   */
  const pipelineTree = (repo: string = tmp()) => {
    mkdirSync(repo, { recursive: true });
    const g = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    g(repo, 'init', '-q', '-b', 'main');
    g(repo, 'config', 'user.email', 't@t.t');
    g(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    g(repo, 'add', 'a.txt');
    g(repo, 'commit', '-q', '-m', 'init');
    const tree = join(repo, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(dirname(tree), { recursive: true });
    g(repo, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');
    return { repo, tree, mount: () => join(repo, '.qwen', 'tmp') };
  };

  itWhereContainmentExists('ADMITS an intact pipeline gitfile', () => {
    // The admit path, which nothing exercised: every refusal case would also
    // refuse under a mutation that breaks the resolution, so only asserting
    // the admit tells a working gate from one that refuses everything.
    // 日本語
    // 受け入れ（admit）経路。これまで何も検証していなかった: 拒否のケースはどれも、解決処理を壊す変更（mutation）を入れても拒否したまま
    // なので、受け入れを検証して初めて「正しく動くゲート」と「何でも拒否するゲート」を区別できる。
    const { tree, mount } = pipelineTree();
    expect(untrustedGitfile(tree, mount)).toBeNull();
  });

  itWhereContainmentExists(
    'refuses a pointer git resolves INTO the mount, however it is spelled',
    () => {
      // Spelled with a non-breaking space, which JS `trim()` strips and git's
      // `read_gitfile` does not — the divergence that let the first cut resolve
      // the REAL entry, outside the mount, and admit a tree git resolves to a
      // planted one inside it. The gate asks git now, so the spelling stops
      // mattering: whatever git answers is what gets located.
      // 日本語
      // ノーブレークスペース（NBSP）で表記する。JS の `trim()` はこれを取り除くが、git の `read_gitfile` は取り除かない —— この食い違いのせいで、
      // 最初の版はマウント外の本物のエントリーに解決し、git がマウント内の仕込みに解決するツリーを受け入れていた。今のゲートは git に
      // 問い合わせるので、表記は問題にならない: git が答えたものが、そのまま所在判定の対象になる。
      // 【補足】plantAdminEntry(仕込み先, 複製元のエントリー, ツリー, 共通ディレクトリ) は、本物の管理エントリーを複製して偽の
      // エントリーを作り、ツリーの gitfile をそれに向けるテスト用ヘルパー（./test-utils.ts）。
      const { repo, tree, mount } = pipelineTree();
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        adminEntryOf(tree),
        tree,
        join(repo, '.git'),
      );
      expect(untrustedGitfile(tree, mount)).toContain('review temp dir');
    },
  );

  itWhereContainmentExists(
    "refuses a gitfile borrowing a SIBLING worktree's legitimate admin entry",
    () => {
      // The third shape (R23-2): the entry is REAL — outside the mount, so
      // the location question passes, and not the common dir, so the shape
      // question passes — but it belongs to a sibling, and every command
      // through it measures and mutates THAT tree. Only the entry's own
      // `gitdir` backpointer names its owner, so the round-trip is the arm
      // that speaks here: removed, this tree is admitted and the assertion
      // goes red.
      // 日本語
      // 3 つ目の形（R23-2）: エントリーは本物 —— マウント外なので所在の質問は通り、共通ディレクトリでもないので形の質問も通る ——
      // だが兄弟のものであり、それを通るすべてのコマンドはそのツリーを計測・変更してしまう。所有者を示すのはエントリー自身の `gitdir`
      // 逆ポインターだけなので、ここで答えるのは往復確認。これを外すとこのツリーは受け入れられ、アサーションが失敗する。
      const { repo, tree, mount } = pipelineTree();
      const sibling = join(repo, '.qwen', 'tmp', 'review-pr-2');
      execFileSync(
        'git',
        ['worktree', 'add', '-q', '--detach', sibling, 'HEAD'],
        {
          cwd: repo,
        },
      );
      const admin = readFileSync(join(sibling, '.git'), 'utf8')
        .trim()
        .replace(/^gitdir:\s*/, '');
      writeFileSync(join(tree, '.git'), `gitdir: ${admin}\n`);
      expect(untrustedGitfile(tree, mount)).toContain(
        "a different tree's admin entry",
      );
    },
  );

  itWhereRawByteNamesExist(
    'refuses a gitfile whose target git prints and JS cannot read alike (invalid UTF-8, R8-2)',
    () => {
      // The gitfile names a planted entry under a RAW 0xFF byte in its path.
      // Node's `encoding: 'utf8'` render of git's byte-exact answer maps that
      // byte to U+FFFD — and the decoy planted under the U+FFFD spelling, a
      // symlink to the tree's REAL admin entry (outside the mount), is what
      // the location question would then judge: outside, admitted, while
      // every gated command resolves the raw-byte plant inside the mount.
      // A lossy answer counts as not given, so the gate refuses; without the
      // U+FFFD guard every question below passes (the round-trip included —
      // the decoy's backpointer is the real entry's) and this returns null.
      // 日本語
      // gitfile は、パスに生の 0xFF バイトを含む仕込みのエントリーを指す。git のバイト単位で正確な答えを Node の `encoding: 'utf8'` で
      // 変換すると、そのバイトは U+FFFD になる —— そして U+FFFD の表記の場所に仕込んだおとり（ツリーの本物の管理エントリー（マウント外）への
      // シンボリックリンク）が、所在の質問で判定される対象になってしまう: 外側なので受け入れられ、一方でゲートで守られたすべてのコマンドは
      // マウント内の生バイトの仕込みに解決する。情報を失った答えは「答えが無い」と数えるのでゲートは拒否する。U+FFFD の防御が無いと、
      // 下の質問はすべて通り（往復確認も —— おとりの逆ポインターは本物のエントリーのもの）、これは null を返す。
      const { repo, tree, mount } = pipelineTree();
      const tmpRoot = join(repo, '.qwen', 'tmp');
      const common = join(tmpRoot, '.evil-common');
      execFileSync('git', ['init', '-q', common]);
      const evil = Buffer.concat([
        Buffer.from(`${tmpRoot}/ent`),
        Buffer.from([0xff]),
        Buffer.from('ry'),
      ]);
      mkdirSync(evil);
      writeFileSync(
        Buffer.concat([evil, Buffer.from('/commondir')]),
        `${common}\n`,
      );
      const decoy = join(tmpRoot, 'ent�ry');
      symlinkSync(adminEntryOf(tree), decoy);
      writeFileSync(
        join(tree, '.git'),
        Buffer.concat([Buffer.from('gitdir: '), evil, Buffer.from('\n')]),
      );
      expect(untrustedGitfile(tree, mount)).toContain('could not resolve');
    },
  );

  itWhereContainmentExists(
    'refuses a `.git` that is not the pipeline gitfile at all',
    () => {
      // `rm .git && git init .` inside the mount: a repository of the writer's
      // own, which skips every gate written for the gitfile shape.
      // 日本語
      // マウント内での `rm .git && git init .`: 書き込み者自身のリポジトリであり、gitfile の形を前提に書かれたすべてのゲートをすり抜ける。
      const { tree, mount } = pipelineTree();
      rmSync(join(tree, '.git'), { force: true });
      execFileSync('git', ['init', '-q'], { cwd: tree });
      expect(untrustedGitfile(tree, mount)).toContain('not the gitfile');
    },
  );

  itWhereContainmentExists(
    'follows GIT through a spelling only git and JS read differently',
    () => {
      // The divergence that made parsing here unsafe: JS `trim()` strips U+00A0,
      // git's `read_gitfile` trims only C-locale space. Spelled with a leading
      // NBSP, the pointer resolves — in Node — to the REAL entry outside the
      // mount and would be admitted, while git reads the NBSP as part of a
      // RELATIVE path and lands on the planted entry inside the mount, which is
      // what the checkout would then run through.
      // 日本語
      // ここで自前の解析が危険だった理由の食い違い: JS の `trim()` は U+00A0 を取り除くが、git の `read_gitfile` は C ロケールの空白しか
      // 取り除かない。先頭に NBSP を付けて書くと、ポインターは Node ではマウント外の本物のエントリーに解決されて受け入れられるが、
      // git は NBSP を相対パスの一部として読み、マウント内の仕込みのエントリーにたどり着く —— チェックアウトが実際に通るのはそちら。
      const { repo, tree, mount } = pipelineTree();
      const real = readFileSync(join(tree, '.git'), 'utf8')
        .trim()
        .replace('gitdir: ', '');
      // The planted entry sits where git will look: under the tree, at a name
      // beginning with the NBSP.
      // 仕込みのエントリーは git が探す場所に置く: ツリーの下の、NBSP で始まる名前。
      const planted = join(tree, `\u00a0${real}`);
      mkdirSync(dirname(planted), { recursive: true });
      cpSync(real, planted, { recursive: true });
      writeFileSync(join(planted, 'commondir'), `${join(repo, '.git')}\n`);
      writeFileSync(join(planted, 'gitdir'), `${join(tree, '.git')}\n`);
      writeFileSync(join(tree, '.git'), `gitdir: \u00a0${real}\n`);

      // Node would resolve the real entry here; git resolves the planted one.
      // Node ならここで本物のエントリーに解決するが、git は仕込みに解決する。ゲートは git の答えに従って拒否する。
      expect(untrustedGitfile(tree, mount)).toContain('review temp dir');
    },
  );

  itWhereContainmentExists(
    "takes git's answer unedited, trailing NBSP and all",
    () => {
      // The trap the ASK GIT fix walked back into: `.trim()` on git's stdout
      // removes U+00A0 too, so an entry whose directory NAME ends in one is
      // resolved by git with it and judged here without it — and a twin of
      // that name minus the character, symlinked outside the mount, is what
      // the judgment then lands on. Only the terminator may be stripped.
      // 日本語
      // 「git に問う」修正が再び踏んだ罠: git の標準出力に `.trim()` をかけると U+00A0 も消えるので、ディレクトリ名が NBSP で終わる
      // エントリーは、git はそれ込みで解決し、ここではそれ抜きで判定される —— そしてその文字を除いた名前の双子（マウント外へのシンボリックリンク）が
      // 判定の対象になってしまう。取り除いてよいのは終端（改行）だけ。
      const { repo, tree, mount } = pipelineTree();
      const twin = join(repo, '.qwen', 'tmp', 'entry');
      // The twin points OUTSIDE the mount; trimming the NBSP lands here.
      // 双子はマウントの外を指す。NBSP を削るとここに着地してしまう。
      symlinkSync(repo, twin);
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', 'entry\u00a0'),
        adminEntryOf(tree),
        tree,
        join(repo, '.git'),
      );

      expect(untrustedGitfile(tree, mount)).toContain('review temp dir');
    },
  );

  itWhereContainmentExists(
    "takes git's answer unedited, trailing CR and all",
    () => {
      // The NBSP trap's sibling, one regex character away: `/\r?\n$/` also
      // removes a `\r` that is the LAST BYTE OF THE PATH ITSELF, and git
      // plumbing terminates with `\n` on every platform — so the plant
      // `entry\r` was judged at its twin `entry`, symlinked outside the
      // mount, and admitted while every gated command resolved through the
      // plant. The gitfile's trailing `/` is load-bearing: git trims C-locale
      // whitespace off a gitdir line, which would eat the `\r` first.
      // 日本語
      // NBSP の罠の兄弟で、正規表現 1 文字の違い: `/\r?\n$/` はパス自体の最後のバイトである `\r` まで取り除いてしまい、git の
      // plumbing コマンドはどのプラットフォームでも `\n` で終端する —— そのため仕込みの `entry\r` が、マウント外へのシンボリックリンクである
      // 双子の `entry` で判定されて受け入れられ、ゲートで守られたすべてのコマンドは仕込みを通って解決していた。gitfile の末尾の `/` が肝心:
      // git は gitdir 行から C ロケールの空白を削るので、それが無いと `\r` が先に食われてしまう。
      const { repo, tree, mount } = pipelineTree();
      const planted = join(repo, '.qwen', 'tmp', 'entry\r');
      // The twin points OUTSIDE the mount; stripping the CR lands here.
      // 双子はマウントの外を指す。CR を削るとここに着地してしまう。
      symlinkSync(repo, join(repo, '.qwen', 'tmp', 'entry'));
      plantAdminEntry(planted, adminEntryOf(tree), tree, join(repo, '.git'));
      overwriteGitfile(join(tree, '.git'), `gitdir: ${planted}/\n`);

      expect(untrustedGitfile(tree, mount)).toContain('review temp dir');
    },
  );

  itWhereContainmentExists(
    'lets a SUBDIRECTORY of a mounted checkout resolve the way git does',
    () => {
      // The geometry my own checkout hid: a review running inside a review
      // worktree launches from, say, `<tree>/packages/cli`, which has no
      // `.git` of its own — git walks up. Demanding one there refused every
      // worktree creation in that geometry, and a repository NOT under
      // `.qwen/tmp` (mine) never reaches the question at all, so the suite
      // stayed green while the pipeline's own dogfood lane broke.
      // 日本語
      // 自分のチェックアウトでは隠れていた配置: レビュー用ワークツリーの中で動くレビューは、例えば `<tree>/packages/cli` から起動し、
      // そこには独自の `.git` が無い —— git は親へ遡る。そこで `.git` を要求すると、その配置でのワークツリー作成がすべて拒否された。
      // しかも `.qwen/tmp` 配下に無いリポジトリ（自分のもの）ではこの質問に一切到達しないので、パイプライン自身のドッグフーディングの
      // 経路が壊れている間もテストは通り続けていた。
      // 【補足】untrustedRepositoryFrom(起動ディレクトリ, mount) は、git が親を遡って見つけるリポジトリが信頼できるかを判定する。
      const { tree, mount } = pipelineTree();
      const sub = join(tree, 'packages', 'cli');
      mkdirSync(sub, { recursive: true });
      expect(untrustedRepositoryFrom(sub, mount)).toBeNull();
    },
  );

  itWhereContainmentExists(
    'refuses a launch directory git could not be run in, and passes one that is no repository',
    () => {
      // A directory that genuinely is no repository keeps passing through —
      // refusing there would answer a question nobody asked, and the caller's
      // own error path owns it. Asserted BEFORE the shim, which cannot tell
      // the two apart.
      // 日本語
      // 本当にリポジトリでないディレクトリは引き続き素通りさせる —— そこで拒否すると誰も尋ねていない質問に答えることになり、呼び出し元の
      // 既存のエラー処理がそれを担当する。shim は両者を区別できないので、shim を入れる前に検証する。
      const nowhere = join(tmp(), 'nowhere');
      mkdirSync(nowhere, { recursive: true });
      expect(untrustedRepositoryFrom(nowhere, () => nowhere)).toBeNull();

      // Every OTHER null used to pass through as that same "not a repository":
      // a timeout, a spawn failure, any other fatal. This gate's budget is a
      // quarter of the protected commands' (`GIT_TIMEOUT_MS` in lib/git.ts), so
      // a planted config sized to parse between the two left the gate silent
      // while the command resolved through the pointer it never judged —
      // `untrustedGitfile` fails closed on the same null, which is what made
      // the asymmetry visible. Only `--absolute-git-dir` is broken here.
      // 日本語
      // 以前は、それ以外の null もすべて同じ「リポジトリではない」として素通りしていた: タイムアウト、起動失敗、その他の致命的エラー。
      // このゲートの時間予算は保護対象コマンドの 4 分の 1（lib/git.ts の `GIT_TIMEOUT_MS`）なので、その中間の時間で解析される大きさの
      // 仕込み config ではゲートが黙ったまま、コマンドは判定されていないポインターを通って解決していた ——
      // `untrustedGitfile` は同じ null でフェイルクローズするので、その非対称性が目に見えるようになった。ここで壊すのは `--absolute-git-dir` だけ。
      const { tree, mount } = pipelineTree();
      const shim = mkdtempSync(join(tmpdir(), 'qwen-git-shim-'));
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shim, 'git'),
        `#!/bin/sh\nfor a in "$@"; do\n  [ "$a" = --absolute-git-dir ] && { echo "fatal: simulated config parse failure" >&2; exit 128; }\ndone\nexec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      const savedPath = process.env['PATH'];
      process.env['PATH'] = `${shim}:${savedPath}`;
      try {
        expect(untrustedRepositoryFrom(tree, mount)).toContain(
          'could not resolve its own git dir',
        );
      } finally {
        process.env['PATH'] = savedPath;
      }
    },
  );

  itWhereContainmentExists(
    'works where `realpathSync` carries no `.native`',
    () => {
      // A suite that mocks `node:fs.realpathSync` as a bare `vi.fn` gives it
      // no `.native`, and reaching through it threw a TypeError into the
      // fail-closed catch — refusing every worktree creation in any checkout
      // sitting under `.qwen/tmp`. Deleting the property here asks that shape
      // directly, because the suite that HAS the mock never reaches this gate
      // from an unmounted checkout.
      // 日本語
      // `node:fs.realpathSync` を素の `vi.fn` でモックするテストスイートでは `.native` が無く、それを経由すると TypeError が
      // フェイルクローズの catch に落ちていた —— `.qwen/tmp` 配下のどのチェックアウトでもワークツリー作成がすべて拒否される。
      // ここではプロパティを削除してその形を直接問う。モックを持つスイート自体は、マウントされていないチェックアウトからこのゲートに到達しないため。
      // 【補足】realpathSync.native は OS ネイティブの realpath を使う版。`as unknown as {...}` は型を一度 unknown に落としてから
      // 別の型として扱う二段階のキャスト（Java の強制キャストに近いが、実行時の検査は無い）。
      const { tree, mount } = pipelineTree();
      const holder = realpathSync as unknown as { native?: unknown };
      const saved = holder.native;
      delete holder.native;
      try {
        expect(untrustedGitfile(tree, mount)).toBeNull();
      } finally {
        holder.native = saved;
      }
    },
  );

  itWhereContainmentExists(
    'refuses a gitfile rewritten to the repository own common dir',
    () => {
      // The shape the location question cannot see: `gitdir: <repo>/.git`
      // resolves OUTSIDE the mount, so every gate that asked only where the
      // answer lives admitted it and then acted on the MAIN repository
      // through it. Measured at this head: `status` rewrote the main index and
      // `rev-parse HEAD` answered the main head, so the reads a review treats
      // as fact came from a tree nobody verified. No `worktree add` writes
      // that pointer — a linked worktree's admin entry is always
      // `<common>/worktrees/<id>` — which is what makes it answerable.
      // 日本語
      // 所在の質問では見えない形: `gitdir: <repo>/.git` はマウントの外に解決されるので、「答えがどこにあるか」だけを問うゲートは
      // すべてこれを受け入れ、そのままそれを通してメインのリポジトリを操作していた。このヘッドで実測: `status` がメインのインデックスを
      // 書き換え、`rev-parse HEAD` がメインのヘッドを答えたので、レビューが事実として扱う読み取りが、誰も検証していないツリーから来ていた。
      // このポインターを書く `worktree add` は存在しない —— リンクワークツリーの管理エントリーは常に `<common>/worktrees/<id>` ——
      // だからこそ判定できる。
      const { repo, tree, mount } = pipelineTree();
      overwriteGitfile(join(tree, '.git'), `gitdir: ${join(repo, '.git')}\n`);

      expect(untrustedGitfile(tree, mount)).toContain('common dir');
      expect(untrustedRepositoryFrom(tree, mount)).toContain('common dir');
      // The residue probe is the route that was measured rewriting the main
      // index: `status` refreshes it, and a refresh runs the clean filter.
      // 日本語
      // メインのインデックスを書き換えることが実測されたのは残留物プローブの経路: `status` がそれを refresh し、refresh が clean フィルターを実行する。
      expect(worktreeResidue(tree, 12).unmeasured).toContain('common dir');
    },
  );

  it('says nothing about a tree that does not exist yet', () => {
    // `--resume` asks about a worktree before deciding whether to build one.
    // Absence is that caller's question; answering it here refused every
    // ordinary resume — 26 of them, measured.
    // 日本語
    // `--resume` はワークツリーを作るかどうか決める前に、そのワークツリーについて問い合わせる。存在しないことはその呼び出し元の
    // 問題であり、ここで答えると通常の再開がすべて拒否されていた —— 実測で 26 件。
    const { repo, mount } = pipelineTree();
    expect(
      untrustedGitfile(join(repo, '.qwen', 'tmp', 'review-pr-999'), mount),
    ).toBeNull();
  });

  it('says nothing at all outside a mount', () => {
    // A plain checkout's `.git` IS a directory; refusing that would refuse
    // every ordinary repository.
    // 日本語
    // 普通のチェックアウトの `.git` はディレクトリ。それを拒否すると、普通のリポジトリがすべて拒否されてしまう。
    const repo = tmp();
    execFileSync('git', ['init', '-q'], { cwd: repo });
    expect(untrustedGitfile(repo, () => null)).toBeNull();
  });

  itWhereContainmentExists(
    'REFUSES a tree whose mount was refused — a refusal is not "nothing to police"',
    () => {
      // `mountRootFor`'s null is overloaded: "outside any temp dir" and
      // "inside one but REFUSED" were the same value, and every gate read
      // both as "nothing to police" — the fail-open inversion, measured
      // end-to-end with a symlinked `.qwen/tmp`. Lexically inside plus no
      // mount root is fail-closed, at each gate that consumes the mount.
      // Asked with the REAL `mountRootFor`, because an injected root can
      // only ever answer one of the two nulls.
      // 日本語
      // `mountRootFor` の null は 2 つの意味を兼ねていた: 「どの一時ディレクトリの外にもある」と「その中にあるが拒否された」が同じ値で、
      // すべてのゲートが両方を「取り締まるものは無い」と読んでいた —— フェイルオープンへの逆転で、シンボリックリンクにした `.qwen/tmp` で
      // 端から端まで実測した。マウントを使う各ゲートでは「字面上は内側＋マウントルート無し」をフェイルクローズにする。本物の
      // `mountRootFor` で問うのは、注入したルートでは 2 種類の null のどちらか一方しか答えられないため。
      // 【補足】mountNullKind() は null の理由を 'outside'（外側）/ 'unmountable'（表記上マウントできない）/ 'refused'（拒否）で返す。
      const { repo, tree } = pipelineTree();
      const elsewhere = join(repo, 'elsewhere');
      renameSync(join(repo, '.qwen', 'tmp'), elsewhere);
      symlinkSync(elsewhere, join(repo, '.qwen', 'tmp'));
      // The tree still resolves — through the link the mount refuses.
      // ツリーは依然として解決できる —— マウントが拒否するリンクを通って。
      expect(existsSync(tree)).toBe(true);
      expect(mountRootFor(tree)).toBeNull();
      expect(mountNullKind(tree)).toBe('refused');

      expect(untrustedGitfile(tree)).toContain('review temp dir');
      expect(untrustedRepositoryFrom(tree)).toContain('review temp dir');
      const residue = worktreeResidue(tree);
      expect(residue.paths).toEqual([]);
      expect(residue.unmeasured).toContain('review temp dir');
    },
  );

  itWhereContainmentExists(
    'refuses a launch directory that no longer exists at its spelling inside the review temp dir',
    () => {
      // The rename attack's other half: `mv .qwen .qwen-real` from inside the
      // outer mount leaves the stale spelling matching lexically while the
      // directory is gone. "No objection" there is what the launch-dir memo
      // recorded TRUSTED over, so inside the spelling a non-existent cwd is
      // a refusal — while outside it absence stays the caller's own error
      // path, exactly as before.
      // 日本語
      // 名前変更（rename）攻撃のもう半分: 外側のマウントの内側から `mv .qwen .qwen-real` を行うと、古い表記は字面上は一致したまま
      // ディレクトリが消える。そこでの「異議なし」は、起動ディレクトリのメモ（memo）が TRUSTED として記録してしまう答えなので、
      // 表記が内側にある場合、存在しない cwd は拒否とする —— 一方、外側では存在しないことは従来どおり呼び出し元のエラー処理の担当。
      const { repo, mount } = pipelineTree();
      const gone = join(repo, '.qwen', 'tmp', 'review-pr-2');
      expect(untrustedRepositoryFrom(gone, mount)).toContain(
        'no directory exists',
      );
      expect(
        untrustedRepositoryFrom(join(repo, 'gone'), () => repo),
      ).toBeNull();
    },
  );

  itWhereContainmentExists(
    'stays SILENT where containment cannot exist — an unmountable spelling is not a refusal (R26-3)',
    () => {
      // A colon in a POSIX path is legal and rare; on Windows EVERY absolute
      // path carries one (a drive letter), which is why this fixture is the
      // Windows shape on a filesystem that can build it. The mount cannot be
      // spelled either way, so containment never existed there and the mount
      // is not a trust boundary: the review's phases ran as the host user all
      // along. The gates promise "nothing at all where containment cannot
      // exist" — reading this null as a refusal made every location gate
      // refuse unconditionally on Windows (measured: 43 red tests in the
      // scratch-tree and revert-hunk suites under the Windows model), with a
      // message byte-identical for honest and planted trees.
      // 日本語
      // POSIX のパスにコロンが入ることは合法だが稀。Windows ではすべての絶対パスに含まれる（ドライブレター）ので、このフィクスチャは
      // それを作れるファイルシステム上の Windows の形になる。マウントはどちらにせよ表記できないので、そこでは封じ込めはそもそも存在せず、
      // マウントは信頼境界ではない: レビューの各フェーズは最初からホストのユーザーとして動いていた。ゲートは「封じ込めが存在し得ない場所では
      // 何も言わない」と約束している —— この null を拒否と読むと、Windows ではすべての所在ゲートが無条件に拒否し（実測: Windows を模した環境で
      // scratch-tree と revert-hunk のテストスイートが 43 件失敗）、そのメッセージは正直なツリーでも仕込まれたツリーでもバイト単位で同じだった。
      const { tree } = pipelineTree(join(tmp(), 'my:checkout', 'repo'));
      expect(mountRootFor(tree)).toBeNull();
      expect(mountNullKind(tree)).toBe('unmountable');
      expect(mountNullKind(join(tmp(), 'nowhere'))).toBe('outside');

      // Silent from the real provider, and silent from an injected provider
      // answering null for the same unmountable spelling — the finding's own
      // acceptance shape.
      // 日本語
      // 本物の provider からも、同じマウント不能な表記に null を答える注入した provider からも、何も言わない ——
      // 指摘（finding）自身が定めた受け入れ条件の形。
      expect(untrustedGitfile(tree)).toBeNull();
      expect(untrustedGitfile(tree, () => null)).toBeNull();
      expect(untrustedRepositoryFrom(tree)).toBeNull();
      // And the probe measures the honest tree rather than reporting it
      // unmeasured forever.
      // 日本語
      // そしてプローブは、正直なツリーを永久に unmeasured と報告するのではなく、計測する。
      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: tree,
        encoding: 'utf8',
      }).trim();
      expect(worktreeResidue(tree, 12, head)).toEqual({ paths: [], total: 0 });
    },
  );

  itWhereContainmentExists(
    'judges the mount root the entrance observed — asked once, not re-asked mid-gate (R19-2)',
    () => {
      // `untrustedPointer` used to re-ask the mount question and read the
      // second null as "nothing to police": the identical filesystem state
      // was refused when steady and ADMITTED when the answer changed between
      // the two asks (measured: a mount that stops answering mid-gate turned
      // the refusal into an admission). The root the entrance observed is
      // threaded through now, so the flip is invisible to the gate — and the
      // single evaluation is asserted, because the re-ask was also a second
      // lstat walk per gate call.
      // 日本語
      // `untrustedPointer` は以前マウントの質問を問い直し、2 回目の null を「取り締まるものは無い」と読んでいた: 同じファイルシステムの状態が、
      // 安定しているときは拒否され、2 回の問い合わせの間で答えが変わると受け入れられた（実測: ゲートの途中で答えなくなるマウントで、
      // 拒否が受け入れに変わった）。今は入口で観測したルートを引き回すので、この反転はゲートから見えない —— そして評価が 1 回であることも
      // 検証する。問い直しはゲート呼び出しごとの 2 回目の lstat walk でもあったため。
      // 【補足】stopsAnswering は 1 回目だけ本物のマウントを返し、2 回目以降は null を返す mount 関数。calls で呼び出し回数を数える。
      const { repo, tree, mount } = pipelineTree();
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        adminEntryOf(tree),
        tree,
        join(repo, '.git'),
      );
      let calls = 0;
      const stopsAnswering = (_d: string) => {
        calls++;
        return calls === 1 ? mount() : null;
      };
      expect(untrustedGitfile(tree, stopsAnswering)).toContain(
        'review temp dir',
      );
      expect(calls).toBe(1);
    },
  );

  itWhereContainmentExists(
    'refuses when the mount is flipped to a redirect between the observation and the pointer check (R30-49)',
    () => {
      // The TOCTOU the threading closes: the entrance observes a healthy
      // root, and before the pointer check runs the outer mount's writer
      // renames `.qwen/tmp` away and stands a link up at its spelling. A
      // re-asked mount question answers null there, and a null read as
      // "nothing to police" admitted the planted entry the entrance had just
      // refused (measured: `status` through it ran the plant's clean
      // filter).
      // 日本語
      // 引き回しで塞ぐ TOCTOU（検査時と使用時の食い違い）: 入口は正常なルートを観測し、ポインター検査が走る前に、外側のマウントの書き込み者が
      // `.qwen/tmp` を別名に移し、その表記にリンクを立てる。問い直したマウントの質問はそこで null を答え、null を「取り締まるものは無い」と
      // 読んでいたため、入口が拒否したばかりの仕込みのエントリーを受け入れていた（実測: それを通した `status` が仕込みの clean フィルターを実行した）。
      // 【補足】flippingMidCall は 1 回目の呼び出しの直後にディレクトリを差し替えて、検査の合間の攻撃を再現する mount 関数。
      const { repo, tree } = pipelineTree();
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        adminEntryOf(tree),
        tree,
        join(repo, '.git'),
      );
      let flipped = false;
      const flippingMidCall = (d: string) => {
        const answer = mountRootFor(d);
        if (!flipped) {
          flipped = true;
          renameSync(
            join(repo, '.qwen', 'tmp'),
            join(repo, '.qwen', 'tmp-real'),
          );
          symlinkSync(
            join(repo, '.qwen', 'tmp-real'),
            join(repo, '.qwen', 'tmp'),
          );
        }
        return answer;
      };
      expect(untrustedGitfile(tree, flippingMidCall)).toContain(
        'review temp dir',
      );
    },
  );

  itWhereContainmentExists(
    'refuses a borrowed entry whose owner path resolves through a link planted inside the mount (R28-14)',
    () => {
      // The round trip canonicalised BOTH sides, so replacing the borrowed
      // sibling's tree with a link to THIS tree made the two agree — the
      // entry passed while every command through it wrote the sibling's
      // index (measured). The owner path lives inside the mount for every
      // tree this pipeline builds, so a symlink on the way to it is the
      // plant; it is refused before anything resolves through it.
      // 日本語
      // 往復確認は両辺を正規化していたので、借りた兄弟のツリーをこのツリーへのリンクに置き換えると両者が一致してしまった —— エントリーは通過し、
      // それを通るすべてのコマンドが兄弟のインデックスに書き込んでいた（実測）。このパイプラインが作るすべてのツリーで所有者のパスはマウント内に
      // あるので、そこへ至る途中のシンボリックリンクは仕込みであり、それを通して何かを解決する前に拒否する。
      const { repo, tree, mount } = pipelineTree();
      const sibling = join(repo, '.qwen', 'tmp', 'review-pr-2');
      execFileSync(
        'git',
        ['worktree', 'add', '-q', '--detach', sibling, 'HEAD'],
        {
          cwd: repo,
        },
      );
      const admin = adminEntryOf(sibling);
      rmSync(sibling, { recursive: true, force: true });
      symlinkSync(tree, sibling);
      overwriteGitfile(join(tree, '.git'), `gitdir: ${admin}\n`);
      // The fixture is the shape the finding measured: git still resolves
      // 日本語
      // フィクスチャは指摘が実測した形: git は依然として借りたエントリーを通して解決するので、拒否するのは git ではなくゲート。
      // through the borrowed entry, so the gate — not git — is what refuses.
      expect(untrustedGitfile(tree, mount)).toContain(
        "a different tree's admin entry",
      );
      expect(untrustedRepositoryFrom(tree, mount)).toContain(
        "a different tree's admin entry",
      );
    },
  );

  itWhereContainmentExists(
    'refuses a borrowed entry whose owner tree is gone — an unresolvable backpointer fails closed (R30-48)',
    () => {
      // The round trip's other fail-open outcome: the borrowed sibling's
      // tree DELETED, so the owner the backpointer names cannot be resolved,
      // and the swallow returned "no objection" — while git keeps answering
      // through the entry (its index, its HEAD) with the owner gone
      // (measured). An owner that cannot be resolved does not point back at
      // this tree, the same decision the residue probe makes for the shape.
      // 日本語
      // 往復確認のもう 1 つのフェイルオープンの結末: 借りた兄弟のツリーが削除され、逆ポインターが示す所有者を解決できず、
      // 例外の握りつぶしが「異議なし」を返していた —— 一方 git は、所有者が消えてもエントリーを通して答え続ける（そのインデックス、その HEAD）
      // （実測）。解決できない所有者はこのツリーを指し返さない。残留物プローブがこの形に下すのと同じ判断。
      const { repo, tree, mount } = pipelineTree();
      const sibling = join(repo, '.qwen', 'tmp', 'review-pr-2');
      execFileSync(
        'git',
        ['worktree', 'add', '-q', '--detach', sibling, 'HEAD'],
        {
          cwd: repo,
        },
      );
      const admin = adminEntryOf(sibling);
      rmSync(sibling, { recursive: true, force: true });
      overwriteGitfile(join(tree, '.git'), `gitdir: ${admin}\n`);
      expect(untrustedGitfile(tree, mount)).toContain('does not point back');
      expect(untrustedRepositoryFrom(tree, mount)).toContain(
        'does not point back',
      );
    },
  );

  itWhereContainmentExists(
    'refuses a borrowed entry whose owner is relinked one LAYER UP in the nested geometry (R32-10)',
    () => {
      // R28-14's shape, moved one layer out. The containment test that gates
      // the `redirectedAncestor` walk was bounded by the DEEPEST review temp
      // root — the one `mountRootFor` cut the mount at — while the location
      // question two above is deliberately widened to the OUTERMOST. So a
      // sibling of the OUTER worktree, replaced by a link to this tree, sat
      // outside the containment test, the walk never ran, and the realpath
      // round trip agreed with the link and admitted the entry. The writer is
      // the one the widening exists for: the outer review's containerized
      // phase held the outer `.qwen/tmp` read-write.
      // 日本語
      // R28-14 の形を 1 層外へ移したもの。`redirectedAncestor` の walk を制御する封じ込め判定は、最も深いレビュー用一時ルート
      // （`mountRootFor` がマウントを切った場所）で区切られていたが、2 つ上の所在の質問は意図的に最も外側まで広げてある。そのため、
      // 外側のワークツリーの兄弟をこのツリーへのリンクに置き換えると封じ込め判定の外になり、walk は走らず、realpath の往復確認はリンクと
      // 一致してエントリーを受け入れていた。書き込み者は、まさにこの拡張が想定している者: 外側のレビューのコンテナ化されたフェーズは、
      // 外側の `.qwen/tmp` を読み書き可能で保持していた。
      // 【補足】「入れ子の配置」とは、レビュー用ワークツリー（outer）の中でさらにレビューを実行し、outer/.qwen/tmp/review-pr-2 に内側のワークツリーを作る形。
      const { repo, tree: outer } = pipelineTree();
      const inner = join(outer, '.qwen', 'tmp', 'review-pr-2');
      mkdirSync(dirname(inner), { recursive: true });
      execFileSync(
        'git',
        ['worktree', 'add', '-q', '--detach', inner, 'HEAD'],
        { cwd: outer },
      );
      // The mount root is the INNER layer's, which is what `mountRootFor`
      // answers for this tree — injected so the case is about the gate and
      // not the platform's mount arithmetic.
      // 日本語
      // マウントルートは内側の層のもの。このツリーに対して `mountRootFor` が答えるのはそれであり、このケースがプラットフォームのマウント計算
      // ではなくゲートについてのものになるよう注入する。
      const innerMount = () => join(outer, '.qwen', 'tmp');
      // The honest nested layout admits — without this control a gate that
      // refuses everything passes too.
      // 日本語
      // 正直な入れ子の配置は受け入れられる —— この対照が無いと、何でも拒否するゲートもこのテストに通ってしまう。
      expect(untrustedGitfile(inner, innerMount)).toBeNull();

      // The sibling lives one layer UP, beside the OUTER worktree, and its
      // admin entry is legitimate.
      // 日本語
      // 兄弟は 1 層上、外側のワークツリーの横にあり、その管理エントリーは正当なもの。
      const upSibling = join(repo, '.qwen', 'tmp', 'review-pr-up');
      execFileSync(
        'git',
        ['worktree', 'add', '-q', '--detach', upSibling, 'HEAD'],
        { cwd: repo },
      );
      const borrowed = adminEntryOf(upSibling);
      rmSync(upSibling, { recursive: true, force: true });
      symlinkSync(inner, upSibling);
      overwriteGitfile(join(inner, '.git'), `gitdir: ${borrowed}\n`);

      expect(untrustedGitfile(inner, innerMount)).toContain(
        "a different tree's admin entry",
      );
      expect(untrustedRepositoryFrom(inner, innerMount)).toContain(
        "a different tree's admin entry",
      );
    },
  );

  itWhereContainmentExists(
    'refuses when git cannot answer the common-dir question at all (R33-3)',
    () => {
      // Question 2 is the ONLY one of the three that sees `gitdir:
      // <repo>/.git`: question 1 passes (the entry is outside the mount) and
      // question 3 passes (a main repository has no `gitdir` backpointer to
      // read). Flattening the `RevParse` taxonomy made every no-answer from
      // that one spawn — a timeout, a spawn failure, a git too old for
      // `--path-format` — read as "no objection", so the pointer this
      // question exists to refuse was certified whenever git went quiet.
      // 日本語
      // 3 つの質問のうち `gitdir: <repo>/.git` が見えるのは質問 2 だけ: 質問 1 は通り（エントリーはマウント外）、質問 3 も通る
      // （メインのリポジトリには読むべき `gitdir` 逆ポインターが無い）。`RevParse` の分類を平坦化したことで、その 1 回の起動からの
      // 「答え無し」—— タイムアウト、起動失敗、`--path-format` に対応しない古い git —— がすべて「異議なし」と読まれ、この質問が拒否するために
      // 存在するポインターが、git が黙るたびに認定されていた。
      // 【補足】質問 1=ポインターの所在（マウント内か）、質問 2=共通ディレクトリそのものを指していないか、質問 3=逆ポインターによる往復確認。
      const { repo, tree, mount } = pipelineTree();
      overwriteGitfile(join(tree, '.git'), `gitdir: ${join(repo, '.git')}\n`);
      // With git answering, the shape is refused by name.
      // git が答える場合、この形は名指しで拒否される。
      expect(untrustedGitfile(tree, mount)).toContain('own common dir');

      // The same pointer, with `--path-format` rejected the way git < 2.31
      // rejects it. `--absolute-git-dir` still answers, so question 1 runs
      // exactly as before and only question 2 goes quiet.
      // 日本語
      // 同じポインターで、`--path-format` を git 2.31 未満と同じように拒否させる。`--absolute-git-dir` は引き続き答えるので、
      // 質問 1 は以前とまったく同じに実行され、黙るのは質問 2 だけ。
      const shimDir = join(repo, 'git-shim-old');
      mkdirSync(shimDir, { recursive: true });
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shimDir, 'git'),
        `#!/bin/sh\n` +
          `for a in "$@"; do\n` +
          `  case "$a" in --path-format=*)\n` +
          `    echo "error: unknown option \\\`$a'" >&2; exit 129;; esac\n` +
          `done\n` +
          `exec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      const savedPath = process.env['PATH'];
      try {
        process.env['PATH'] = `${shimDir}:${savedPath}`;
        // The premise, pinned rather than assumed: the shim really does
        // reject the one spawn while the other still answers — otherwise
        // this case would be green for the wrong reason.
        // 日本語
        // 前提を仮定せず固定する: shim が本当にその 1 回の起動だけを拒否し、もう一方は答えること —— そうでないと、このケースが誤った理由で通ってしまう。
        const askCommonDir = spawnSync(
          'git',
          ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          { cwd: tree, encoding: 'utf8' },
        );
        expect(askCommonDir.status).toBe(129);
        const askGitDir = spawnSync(
          'git',
          ['rev-parse', '--absolute-git-dir'],
          { cwd: tree, encoding: 'utf8' },
        );
        expect(askGitDir.status).toBe(0);
        expect(untrustedGitfile(tree, mount)).toContain(
          'could not resolve its own common dir',
        );
        expect(untrustedRepositoryFrom(tree, mount)).toContain(
          'could not resolve its own common dir',
        );
      } finally {
        process.env['PATH'] = savedPath;
      }
    },
  );

  itWhereContainmentExists(
    "refuses a gitfile borrowing the ENCLOSING review worktree's admin entry (R30-5)",
    () => {
      // The nested/dogfood geometry: the outer review worktree is an
      // ANCESTOR of the inner one, and the round trip's ancestor-tolerant
      // comparison admitted the inner tree's gitfile rewritten to the
      // outer's entry — after which every read answered out of the OUTER
      // tree's index (measured: a staged-only-in-outer file reported as the
      // inner tree's status). The comparison is exact now, against the tree
      // root `untrustedGitfile` knows and against git's own
      // `--show-toplevel` for a launch directory — which prints the tree the
      // gitfile sits in even through the borrow (measured), the one answer
      // the borrow cannot bring into agreement.
      // 日本語
      // 入れ子/ドッグフーディングの配置: 外側のレビュー用ワークツリーは内側のものの祖先であり、往復確認の「祖先なら許す」比較は、
      // 外側のエントリーを指すよう書き換えた内側ツリーの gitfile を受け入れていた —— その後のすべての読み取りは外側ツリーのインデックスから
      // 答えていた（実測: 外側でだけステージしたファイルが内側ツリーの status として報告された）。今は比較が厳密で、`untrustedGitfile` が
      // 知っているツリーのルート、および起動ディレクトリについては git 自身の `--show-toplevel` と比較する —— これは借用を通しても gitfile が
      // 置かれたツリーを出力する（実測）、借用では一致させられない唯一の答え。
      const { tree: outer } = pipelineTree();
      const inner = join(outer, '.qwen', 'tmp', 'review-pr-2');
      mkdirSync(dirname(inner), { recursive: true });
      execFileSync(
        'git',
        ['worktree', 'add', '-q', '--detach', inner, 'HEAD'],
        {
          cwd: outer,
        },
      );
      // Injected roots, so the case is about the GATE and not the platform's
      // mount arithmetic — the nested real-root admit is the canary's.
      // 日本語
      // ルートを注入し、このケースがプラットフォームのマウント計算ではなくゲートについてのものになるようにする —— 入れ子での本物のルートの受け入れは、別の監視用テスト（canary）の担当。
      const outerMount = () => join(outer, '.qwen', 'tmp');
      // The honest nested layout admits — the control without which a
      // refuse-everything gate passes this test too.
      // 日本語
      // 正直な入れ子の配置は受け入れられる —— これが無いと、何でも拒否するゲートもこのテストに通ってしまう対照。
      expect(untrustedGitfile(inner, outerMount)).toBeNull();
      expect(untrustedRepositoryFrom(inner, outerMount)).toBeNull();

      overwriteGitfile(join(inner, '.git'), `gitdir: ${adminEntryOf(outer)}\n`);
      expect(untrustedGitfile(inner, outerMount)).toContain(
        "a different tree's admin entry",
      );
      expect(untrustedRepositoryFrom(inner, outerMount)).toContain(
        "a different tree's admin entry",
      );
    },
  );
});

// 【補足】adminEntryInsideReviewTmp(エントリー, マウントルート, ツリー) のテスト。gitfile が指す管理エントリーが
// レビュー用一時ディレクトリ（PR のコードが書き込める場所）の中にあるなら true（＝信用しない）を返す。
describe('adminEntryInsideReviewTmp', () => {
  const made: string[] = [];
  const tmp = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-admin-')));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it('refuses an entry planted inside the mounted directory', () => {
    // The shape the round-trip gate cannot see: the writer chose BOTH the
    // gitfile's target and that target's backpointer, so the two agree, no
    // symlink is involved, and `--show-toplevel` still names the tree. Only
    // the entry's location tells them apart.
    // 日本語
    // 往復確認のゲートでは見えない形: 書き込み者は gitfile の指し先とその指し先の逆ポインターの「両方」を選べるので、2 つは一致し、
    // シンボリックリンクも使わず、`--show-toplevel` もツリーを指したまま。両者を見分けられるのはエントリーの所在だけ。
    const repo = tmp();
    const tree = join(repo, '.qwen', 'tmp', 'review-pr-1-probe');
    const planted = join(repo, '.qwen', 'tmp', '.evil-git');
    mkdirSync(tree, { recursive: true });
    mkdirSync(planted, { recursive: true });
    expect(
      adminEntryInsideReviewTmp(planted, join(repo, '.qwen', 'tmp'), tree),
    ).toBe(true);
  });

  it('counts the mount root itself, and a child that looks like an escape', () => {
    // The two shapes a hand-rolled prefix test gets wrong, and both are places
    // a planted entry can actually sit. The mount ROOT is as writable as
    // anything under it, and `..evil-git` is a legal filename whose relative
    // path starts with the characters an escape would.
    // 日本語
    // 手書きの前置一致（prefix）検査が間違える 2 つの形で、どちらも仕込みのエントリーが実際に置かれ得る場所。マウントのルート自体も
    // その配下と同じく書き込み可能であり、`..evil-git` は合法なファイル名だが、その相対パスは脱出（`..`）と同じ文字で始まる。
    const repo = tmp();
    const mount = join(repo, '.qwen', 'tmp');
    const tree = join(mount, 'review-pr-1-probe');
    const oddly = join(mount, '..evil-git');
    mkdirSync(tree, { recursive: true });
    mkdirSync(oddly, { recursive: true });
    expect(adminEntryInsideReviewTmp(mount, mount, tree)).toBe(true);
    expect(adminEntryInsideReviewTmp(oddly, mount, tree)).toBe(true);
    // ...while a genuine sibling of the mount is still outside.
    // ……一方、マウントの本当の兄弟（.qwen/review-leases）は引き続き外側。
    const outside = join(repo, '.qwen', 'review-leases');
    mkdirSync(outside, { recursive: true });
    expect(adminEntryInsideReviewTmp(outside, mount, tree)).toBe(false);
  });

  // 【補足】本物の管理エントリー（.git/worktrees/<id>）はマウント外なので false（信用してよい）になること。
  it('admits the real admin entry, which lives under the repository git dir', () => {
    const repo = tmp();
    const tree = join(repo, '.qwen', 'tmp', 'review-pr-1-probe');
    const real = join(repo, '.git', 'worktrees', 'review-pr-1-probe');
    mkdirSync(tree, { recursive: true });
    mkdirSync(real, { recursive: true });
    expect(
      adminEntryInsideReviewTmp(real, join(repo, '.qwen', 'tmp'), tree),
    ).toBe(false);
  });

  it('refuses rather than guesses when the entry cannot be resolved', () => {
    // Fails CLOSED: "not inside" would be a guess, and the guess that lets a
    // planted entry through is the one that ends in host execution.
    // 日本語
    // フェイルクローズ: 「内側ではない」と答えるのは推測であり、仕込みのエントリーを通してしまう推測は、ホスト上での任意実行に行き着く。
    const repo = tmp();
    const tree = join(repo, '.qwen', 'tmp', 'review-pr-1-probe');
    mkdirSync(tree, { recursive: true });
    expect(
      adminEntryInsideReviewTmp(
        join(repo, 'gone'),
        join(repo, '.qwen', 'tmp'),
        tree,
      ),
    ).toBe(true);
  });

  it('has nothing to say about a tree outside any mounted directory', () => {
    // A local checkout is never mounted, so there is no writable surface for
    // this question to be about — and answering `true` there would refuse
    // every ordinary repository.
    // 日本語
    // ローカルのチェックアウトはマウントされないので、この質問が対象にする書き込み可能な面が存在しない —— そこで `true` を答えると、
    // 普通のリポジトリがすべて拒否されてしまう。
    const repo = tmp();
    expect(adminEntryInsideReviewTmp(repo, null, repo)).toBe(false);
  });

  itWhereContainmentExists(
    'fails closed on a REFUSED mount root, and stays silent on an unmountable one',
    () => {
      // The threaded null is the entrance's observation, and its kind decides
      // (R19-2): a redirect the entrance failed closed on is not "nothing to
      // police" here either — but where containment cannot exist (the
      // colon-bearing spelling standing in for Windows, which NTFS could not
      // even create — hence the block gate) the mount is no trust boundary,
      // and the question stays silent. The refused arm is a REAL refused
      // mount — a link stood up at `.qwen/tmp` — because the kind is
      // re-derived from the filesystem, not from the null alone.
      // 日本語
      // 引き回された null は入口での観測であり、その種類で判断が決まる（R19-2）: 入口がフェイルクローズしたリダイレクトは、ここでも
      // 「取り締まるものは無い」ではない —— 一方、封じ込めが存在し得ない場所（Windows の代わりとしてのコロンを含む表記。NTFS では作れない
      // —— だからブロック単位でスキップしている）ではマウントは信頼境界ではなく、この質問は何も言わない。拒否側は本物の拒否されたマウント
      // （`.qwen/tmp` にリンクを立てたもの）を使う。種類は null だけからではなく、ファイルシステムから改めて導出されるため。
      const repo = tmp();
      const tree = join(repo, '.qwen', 'tmp', 'review-pr-1-probe');
      mkdirSync(tree, { recursive: true });
      // A REAL refused mount: `.qwen/tmp` renamed aside and re-stood-up as a
      // link — the refusal kind survives a colon-bearing TMPDIR, where a
      // plain fixture would read as unmountable instead.
      // 日本語
      // 本物の拒否されたマウント: `.qwen/tmp` を脇へ移し、リンクとして立て直す —— この拒否の種類は TMPDIR にコロンが含まれていても保たれる。
      // 素のフィクスチャだと代わりに unmountable と読まれてしまう。
      renameSync(join(repo, '.qwen', 'tmp'), join(repo, '.qwen', 'tmp-real'));
      symlinkSync(join(repo, '.qwen', 'tmp-real'), join(repo, '.qwen', 'tmp'));
      expect(adminEntryInsideReviewTmp(repo, null, tree)).toBe(true);
      const colon = join(tmp(), 'my:checkout');
      const colonTree = join(colon, '.qwen', 'tmp', 'review-pr-1');
      mkdirSync(colonTree, { recursive: true });
      expect(adminEntryInsideReviewTmp(repo, null, colonTree)).toBe(false);
    },
  );
});

// 【補足】unmountableRootSpelling(root) は、そのパス表記ではサンドボックスにマウントできない（コロンを含む、UNC パスなど）なら true を返す純粋関数。
describe('unmountableRootSpelling', () => {
  it('refuses the drive-letter colon AND the colon-less UNC shape, and mounts a POSIX root', () => {
    // Pure cases, because a UNC path cannot be constructed off Windows and a
    // colon in a repository name is legal but rare: the refusal class is
    // pinned arm by arm here. Removing the colon arm turns the first and
    // third cases red; removing the UNC arm turns the second.
    // 日本語
    // 純粋な（ファイルシステムを使わない）ケースにしているのは、UNC パスは Windows 以外では作れず、リポジトリ名のコロンは合法だが稀だから:
    // 拒否の分類を分岐ごとにここで固定する。コロンの分岐を消すと 1 つ目と 3 つ目のケースが、UNC の分岐を消すと 2 つ目が失敗する。
    expect(unmountableRootSpelling('C:\\repo\\.qwen\\tmp')).toBe(true);
    expect(unmountableRootSpelling('\\\\server\\share\\repo\\.qwen\\tmp')).toBe(
      true,
    );
    expect(unmountableRootSpelling('/repo/my:checkout/.qwen/tmp')).toBe(true);
    expect(unmountableRootSpelling('/repo/.qwen/tmp')).toBe(false);
  });
});

// 【補足】insideReviewTmpLexically(path) は、パスの文字列だけで `.qwen/tmp` 配下かどうかを判定する（ファイルシステムに触れない）。
describe('insideReviewTmpLexically', () => {
  it('answers containment from the spelling alone, for a path nothing created', () => {
    // NO filesystem access is the whole point: the gates pair this with
    // `mountRootFor`'s overloaded null to tell "outside any temp dir" from
    // "inside one, but refused" without paying a syscall outside.
    // 日本語
    // ファイルシステムに一切アクセスしないことが肝心: ゲートはこれを `mountRootFor` の二重の意味を持つ null と組み合わせ、外側でシステムコールの
    // コストを払わずに「どの一時ディレクトリの外にもある」と「内側だが拒否された」を区別する。
    const base = join(tmpdir(), 'qwen-lexical-no-such');
    expect(insideReviewTmpLexically(join(base, '.qwen', 'tmp', 'wt'))).toBe(
      true,
    );
    // The review temp dir ITSELF is inside, matching `mountRootFor`'s
    // `+ sep`.
    // レビュー用一時ディレクトリ自体も内側とみなす。`mountRootFor` の `+ sep` の扱いと一致させるため。
    expect(insideReviewTmpLexically(join(base, '.qwen', 'tmp'))).toBe(true);
    expect(insideReviewTmpLexically(join(base, 'checkout'))).toBe(false);
    // A marker that is not a whole component is not containment.
    // パスの構成要素（component）全体として一致しない目印（tmpl など）は、封じ込めではない。
    expect(insideReviewTmpLexically(join(base, '.qwen', 'tmpl'))).toBe(false);
  });
});

// 【補足】mountRootFor(cwd) のテスト群。cwd を含むレビュー用一時ディレクトリ（サンドボックスにマウントするルート）を返し、
// 途中にシンボリックリンクによるリダイレクトがあるなど信頼できない場合は null を返す。
// 「walk の範囲（bound）」とは、redirectedAncestor() がシンボリックリンクを探して親方向へ lstat していく際にどこで止まるかのこと。
// 範囲が広すぎると利用者自身の配置（チェックアウトより上のリンク）を誤って拒否し、狭すぎると仕込みのリンクを見逃す。
describe('mountRootFor — the walk bound is geometry-aware', () => {
  const made: string[] = [];
  const tmp = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-bound-')));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  itWhereContainmentExists(
    'mounts nothing — and refuses — when `.qwen` links at a directory with no `tmp` inside',
    () => {
      // The walk's old blanket catch read a leaf ENOENT as "nothing above to
      // redirect through": with `.qwen` a symlink to a directory lacking
      // `tmp`, lstatSync('<repo>/.qwen/tmp') throws before `.qwen` itself is
      // ever lstat'd, so the walk answered null — and everything built under
      // the link's target (mkdirSync through it, the checkout into it) was
      // the fetch-pr R27-9 gate's exact prey. The walk now keeps climbing on
      // a nonexistent component.
      // 日本語
      // walk の以前の包括的な catch は、末端の ENOENT を「上にリダイレクトに使えるものは無い」と読んでいた: `.qwen` が `tmp` を持たない
      // ディレクトリへのシンボリックリンクのとき、`.qwen` 自体を lstat する前に lstatSync('<repo>/.qwen/tmp') が例外を投げるので、
      // walk は null を答えていた —— そしてリンク先の下に作られるもの（それを通した mkdirSync、そこへのチェックアウト）はすべて、
      // fetch-pr の R27-9 ゲートが狙う獲物そのものだった。今の walk は存在しない構成要素があっても登り続ける。
      const anchor = tmp();
      const elsewhere = tmp(); // a real directory WITHOUT `tmp` inside （中に `tmp` を持たない本物のディレクトリ）
      const repo = join(anchor, 'repo');
      mkdirSync(repo);
      symlinkSync(elsewhere, join(repo, '.qwen'));
      expect(redirectedAncestor(join(repo, '.qwen', 'tmp'))).toBe(
        join(repo, '.qwen'),
      );
      expect(
        mountRootFor(join(repo, '.qwen', 'tmp', 'review-pr-1')),
      ).toBeNull();
    },
  );

  itWhereContainmentExists(
    'mounts a checkout whose DIRECT parent is a symlink',
    () => {
      // The bound used to sit one component ABOVE the checkout, and
      // `redirectedAncestor` lstats the stop directory before the stop test
      // fires — so a link at the checkout's direct parent (a checkout one
      // hop below a linked directory) was read as a redirect in a path the
      // pipeline owns, and `--sandbox=auto` silently degraded to unsandboxed
      // execution over the false refusal. Bounded at `.qwen`, the walk never
      // looks at the checkout's own spelling or the user's layout above it.
      // 日本語
      // 以前は範囲がチェックアウトより 1 つ上の構成要素にあり、`redirectedAncestor` は停止判定より前に停止ディレクトリを lstat する ——
      // そのためチェックアウトの直接の親にあるリンク（リンクされたディレクトリの 1 段下にあるチェックアウト）が、パイプラインが所有するパス内の
      // リダイレクトと読まれ、誤った拒否によって `--sandbox=auto` が黙ってサンドボックス無しの実行に格下げされていた。範囲を `.qwen` にすると、
      // walk はチェックアウト自体の表記やその上の利用者の配置を一切見ない。
      const anchor = tmp();
      const realParent = tmp();
      symlinkSync(realParent, join(anchor, 'link'));
      const repo = join(anchor, 'link', 'repo');
      const tree = join(repo, '.qwen', 'tmp', 'review-pr-1');
      mkdirSync(tree, { recursive: true });
      expect(mountRootFor(tree)).toBe(realpathSync(join(repo, '.qwen', 'tmp')));
    },
  );

  itWhereContainmentExists(
    'mounts a checkout whose OWN directory is a symlink — the link-spelled --tree',
    () => {
      // One component closer than the case above: the checkout ITSELF is the
      // link (a `current -> release-N` layout, a shell's logical $PWD), and a
      // `--tree` argument typed through it keeps the spelling — `resolve` is
      // purely lexical, so nothing canonicalises it away. `redirectedAncestor`
      // lstats the stop directory before the stop test fires, so a bound AT
      // the repository root read the checkout's own link as a redirect and
      // refused every healthy tree addressed through it (measured: the same
      // input applied on the base and refused on the PR). The mount answer is
      // canonicalised by `realpathSync`, so the link redirects nothing the
      // mount trusts — the bound stops one component below the checkout, and
      // `.qwen` stays inside the walk.
      // 日本語
      // 上のケースより 1 段近い: チェックアウト「自体」がリンク（`current -> release-N` の配置や、シェルの論理的な $PWD）で、それを通して
      // 入力した `--tree` 引数は表記を保ったまま —— `resolve` は純粋に字面上の処理なので、何もそれを正規化しない。`redirectedAncestor` は
      // 停止判定の前に停止ディレクトリを lstat するので、範囲をリポジトリのルートに置くと、チェックアウト自身のリンクをリダイレクトと読み、
      // それ経由で指定した正常なツリーをすべて拒否していた（実測: 同じ入力がベースでは適用され、PR では拒否された）。マウントの答えは
      // `realpathSync` で正規化されるので、そのリンクはマウントが信頼するものを何もリダイレクトしない —— 範囲はチェックアウトの 1 つ下の
      // 構成要素で止まり、`.qwen` は walk の対象に残る。
      const anchor = tmp();
      const real = join(anchor, 'repo');
      const tree = join(real, '.qwen', 'tmp', 'review-pr-1');
      mkdirSync(tree, { recursive: true });
      symlinkSync(real, join(anchor, 'qwen-link'));
      const spelled = join(anchor, 'qwen-link', '.qwen', 'tmp', 'review-pr-1');
      expect(mountRootFor(spelled)).toBe(
        realpathSync(join(real, '.qwen', 'tmp')),
      );
      // ...and a link AT `.qwen` through the same spelling still refuses:
      // the narrowing stops at the checkout, not below it.
      // 日本語
      // ……そして同じ表記経由でも、`.qwen` の位置のリンク（ここでは .qwen/tmp）は引き続き拒否される: 範囲の縮小はチェックアウトで止まり、その下には及ばない。
      const second = join(anchor, 'repo2');
      mkdirSync(join(second, '.qwen'), { recursive: true });
      const elsewhere = tmp();
      symlinkSync(elsewhere, join(second, '.qwen', 'tmp'));
      expect(
        mountRootFor(join(second, '.qwen', 'tmp', 'review-pr-1')),
      ).toBeNull();
    },
  );

  itWhereContainmentExists(
    'still refuses a NESTED root whose OUTER review temp dir is a symlink',
    () => {
      // The nested bound is the outermost enclosing review temp root, and it
      // stays INSIDE the walk: the outer review's containerized phase held
      // that directory read-write, so a link planted there is a redirect in
      // a writable surface, not the user's own layout.
      // 日本語
      // 入れ子の範囲は、それを囲む最も外側のレビュー用一時ルートであり、それは walk の対象に含まれる: 外側のレビューのコンテナ化された
      // フェーズはそのディレクトリを読み書き可能で保持していたので、そこに仕込まれたリンクは、利用者自身の配置ではなく書き込み可能な面での
      // リダイレクトである。
      const anchor = tmp();
      const elsewhere = tmp();
      mkdirSync(join(elsewhere, 'tmp', 'outer-wt', '.qwen', 'tmp', 'wt2'), {
        recursive: true,
      });
      const repo = join(anchor, 'repo');
      mkdirSync(join(repo, '.qwen'), { recursive: true });
      symlinkSync(join(elsewhere, 'tmp'), join(repo, '.qwen', 'tmp'));
      const inner = join(repo, '.qwen', 'tmp', 'outer-wt', '.qwen', 'tmp');
      expect(mountRootFor(join(inner, 'wt2'))).toBeNull();

      // ...and the same nested shape without the link mounts at the DEEPEST
      // temp dir, so the refusal is about the redirect and not the geometry.
      // 日本語
      // ……そしてリンクの無い同じ入れ子の形は最も深い一時ディレクトリでマウントされるので、拒否の理由が配置ではなくリダイレクトであることが分かる。
      const honest = tmp();
      const honestInner = join(
        honest,
        '.qwen',
        'tmp',
        'outer-wt',
        '.qwen',
        'tmp',
      );
      mkdirSync(join(honestInner, 'wt2'), { recursive: true });
      expect(mountRootFor(join(honestInner, 'wt2'))).toBe(
        realpathSync(honestInner),
      );
    },
  );
});
