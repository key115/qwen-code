/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real `git`, real working trees. The bug under test is a property of what
// `git diff` does and does not report, so a mocked child_process would "pass"
// against a fiction of git's behaviour — which is exactly how the bug survived.
//
// 日本語
// 本物の `git` と本物のワーキングツリーを使う。検証対象のバグは「`git diff` が何を報告し、何を報告しないか」という
// 性質なので、child_process をモックすると Git の振る舞いの作り話に対して「通って」しまう — まさにそうやってバグが生き残った。
//
// 【補足】このファイルの役割: local-diff.ts の captureLocalDiff() を実リポジトリで検証する統合テスト。
// captureLocalDiff() はローカルレビュー（PR ではなく手元の未コミット変更のレビュー）用の差分を取得する関数で、
// capture-local.ts から呼ばれる。`git diff HEAD` だけでは見えない未追跡（untracked）ファイルを、インデックスを
// 汚さず（git add -N を使わず）に 1 件ずつ `git diff --no-index` で差分化して連結する。
// 主な検証観点: 未追跡ファイルを含めること、.gitignore やレビュー自身の作業ファイル（.qwen/tmp 等）を除くこと、
// ディレクトリ・バイナリ・巨大ファイルを「レビュー済み」と偽らず skipped に記録すること、件数・サイズ上限、
// `file` 指定の解決、HEAD のない（unborn）リポジトリへの対応。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  captureLocalDiff,
  isBinarySection,
  MAX_UNTRACKED_BYTES,
  MAX_UNTRACKED_FILES,
  MAX_UNTRACKED_TOTAL_BYTES,
} from './local-diff.js';
import { parseDiff, buildDiffPlan, chunksCoverDiff } from './diff-plan.js';
import { isolateHostGitConfig } from './test-utils.js';

let repo: string;
let cwd: string;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

// 【補足】テスト用リポジトリで git を実行するヘルパー（テスト側の準備用。本番コードは自前で git を呼ぶ）。
function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

// 【補足】リポジトリ相対パスに、親ディレクトリを作ってからファイルを書く。
function write(rel: string, content: string): void {
  const abs = join(repo, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

/** Capture, and hand back the diff as text plus the parsed file list. （差分を取得し、テキストと解析済みのファイル一覧を合わせて返す。） */
// 【補足】`Parameters<typeof captureLocalDiff>[0]` は「captureLocalDiff の第 1 引数の型」を取り出すユーティリティ型。
// 関数のシグネチャから型を再利用でき、Java のように引数型を別途宣言しなくてよい。
// parseDiff()（diff-plan.ts）はレビュー本体が使うのと同じ差分パーサーで、取得結果が実際に解釈できるかも確かめられる。
function capture(opts: Parameters<typeof captureLocalDiff>[0] = {}) {
  const res = captureLocalDiff(opts);
  const text = res.diff.toString('utf8');
  return { ...res, text, files: parseDiff(text).files };
}

beforeEach(() => {
  // `realpathSync` because macOS's tmpdir is a symlink (/var -> /private/var)
  // while `rev-parse --show-toplevel` returns the resolved path. Without this
  // the fixture's idea of its own root and git's would differ by a prefix, and
  // `-C <root>` would land somewhere else.
  // `realpathSync` を使うのは、macOS の tmpdir はシンボリックリンク（/var -> /private/var）である一方、
  // `rev-parse --show-toplevel` は解決済みのパスを返すため。これがないとテスト側が思うルートと Git のルートが
  // 接頭辞の分だけ食い違い、`-C <root>` が別の場所を指してしまう。
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'review-loc-')));
  cwd = process.cwd();
  process.chdir(repo);

  // `captureLocalDiff` shells out to git through `process.env`, so the fixture
  // has to isolate the *process* environment, not just its own git calls
  // (shared helper — see isolateHostGitConfig for the incident class). The
  // throwaway config lives OUTSIDE the repo: written inside it, the
  // fixture's own isolation file becomes an untracked file — and this
  // suite's whole subject is what the capture does with untracked files.
  // `captureLocalDiff` は `process.env` のもとで git を起動するので、テスト側は自分の git 呼び出しだけでなく
  // 「プロセス」の環境を分離する必要がある（共有ヘルパー。障害の種類は isolateHostGitConfig を参照）。
  // 使い捨ての設定はリポジトリの「外」に置く: 中に書くと、分離用のファイル自体が未追跡ファイルになってしまい、
  // このテスト群の主題はまさに取得処理が未追跡ファイルをどう扱うかだからだ。
  gitIsolation = isolateHostGitConfig();
});

afterEach(() => {
  process.chdir(cwd);
  rmSync(repo, { recursive: true, force: true });
  gitIsolation.dispose();
});

/** Init a repo with hooks and signing off, so a fixture cannot run either. （フックと署名を無効にしてリポジトリを初期化し、テストでどちらも動かないようにする。） */
function initRepo(): void {
  git('init', '-q', '--template=', '.');
  git('config', 'user.email', 'a@b');
  git('config', 'user.name', 'a');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(repo, '.no-such-hooks'));
  git('config', 'core.autocrlf', 'false');
}

/** A repo with one commit. Most tests want this. （コミットが 1 つあるリポジトリ。ほとんどのテストはこれを前提にする。） */
function seedRepo(): void {
  initRepo();
  write('tracked.ts', 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'init');
}

describe('captureLocalDiff — untracked files', () => {
  beforeEach(seedRepo);

  it('includes a brand-new file that `git diff HEAD` cannot see', () => {
    write(
      'src/payment.ts',
      'export function pay(amt: number) {\n  return amt;\n}\n',
    );

    // The bug, stated as an assertion: git's own diff does not have this file.
    // バグを検証として書くと: Git 自身の差分にはこのファイルが含まれない。
    const gitDiff = git('diff', 'HEAD');
    expect(gitDiff).not.toContain('payment.ts');

    const res = capture();
    expect(res.untracked).toEqual(['src/payment.ts']);
    expect(res.text).toContain('+++ b/src/payment.ts');
    expect(res.text).toContain('+export function pay(amt: number) {');

    // And it arrives as a file the review's own parser can see and attribute.
    // そして、レビュー自身のパーサーが認識して行範囲を割り当てられるファイルとして届く。
    const f = res.files.find((x) => x.path === 'src/payment.ts');
    expect(f).toBeDefined();
    expect(f!.addedLines).toBe(3);
    expect(f!.addedRanges).toEqual([{ start: 1, end: 3 }]);
  });

  it('is the difference between "no changes to review" and a review', () => {
    // The worst shape of the bug: the ONLY change is a new file, so the whole
    // review used to stop at "no changes to review" and never run.
    // バグの最悪の形: 唯一の変更が新規ファイルだと、以前はレビュー全体が「レビューする変更なし」で止まり、実行されなかった。
    write('src/new-only.ts', 'export const x = 1;\n');

    expect(git('diff', 'HEAD').trim()).toBe('');
    expect(capture().text.trim()).not.toBe('');
  });

  // 【補足】ステージ済み・未ステージ・未追跡の 3 種類の変更が 1 つの差分にまとめて含まれることを確認する。
  it('carries staged, unstaged and untracked changes in one diff', () => {
    write('tracked.ts', 'export const a = 2;\n'); // unstaged edit （未ステージの編集）
    write('staged.ts', 'export const b = 1;\n');
    git('add', 'staged.ts'); // staged add （ステージ済みの追加）
    write('untracked.ts', 'export const c = 1;\n'); // untracked （未追跡のファイル）

    const paths = capture()
      .files.map((f) => f.path)
      .sort();
    expect(paths).toEqual(['staged.ts', 'tracked.ts', 'untracked.ts']);
  });

  // 【補足】.gitignore で無視されるファイル（node_modules、*.log）は未追跡の作業として扱わない。
  it('honours .gitignore — an ignored file is not "untracked work"', () => {
    write('.gitignore', 'node_modules/\n*.log\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'ignore');
    write('node_modules/dep/index.js', 'module.exports = 1;\n');
    write('debug.log', 'noise\n');
    write('real.ts', 'export const r = 1;\n');

    expect(capture().untracked).toEqual(['real.ts']);
  });

  it('handles a filename containing a space', () => {
    // git appends a trailing tab to the `+++` header for such paths.
    // そのようなパスでは、Git は `+++` ヘッダーの末尾にタブを付ける。
    write('my new file.ts', 'export const s = 1;\n');

    const res = capture();
    expect(res.untracked).toEqual(['my new file.ts']);
    expect(res.files.map((f) => f.path)).toContain('my new file.ts');
  });

  // 【補足】1 ファイルの上限（MAX_UNTRACKED_BYTES）を超える未追跡ファイルは差分に含めず、
  // skipped に理由（cap）付きで記録する。黙って捨てると「レビューした」と誤解されるため。
  it('names an oversized untracked file instead of silently dropping it', () => {
    write('huge.csv', 'x'.repeat(MAX_UNTRACKED_BYTES + 1));
    write('small.ts', 'export const s = 1;\n');

    const res = capture();
    expect(res.untracked).toEqual(['small.ts']);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]).toMatchObject({
      path: 'huge.csv',
      bytes: MAX_UNTRACKED_BYTES + 1,
    });
    expect(res.skipped[0].reason).toContain('cap');
    expect(res.text).not.toContain('huge.csv');
  });

  it('never claims to have reviewed a directory-shaped untracked entry', () => {
    // `ls-files --others` does not only name files. An **embedded git repo** (a
    // scratch clone, a vendored checkout) comes out as `nested/`, and a symlink
    // to a directory as a plain name. `stat` follows both and reports a size, so
    // they sailed through the size gate; `git diff --no-index` then failed on
    // them by exiting 1 with **empty stdout**, and an empty Buffer is a truthy
    // object, so the exit-1 tolerance accepted it as "a diff of nothing".
    //
    // The path landed in `untracked` — documented as "files whose contents are
    // in the diff" — contributed zero bytes, and never reached `skipped`. The
    // capture reported a file as reviewed that nobody had looked at: the exact
    // invariant this module exists to protect, and strictly worse than the bug
    // it replaced, which at least never claimed to have read anything.
    //
    // 日本語
    // `ls-files --others` が挙げるのはファイルだけではない。**埋め込まれた git リポジトリ**（作業用の clone、
    // vendor したチェックアウト）は `nested/` として出てきて、ディレクトリへのシンボリックリンクは普通の名前で出てくる。
    // `stat` はどちらもたどってサイズを返すのでサイズ検査を素通りし、続く `git diff --no-index` は**空の標準出力**で
    // 終了コード 1 を返して失敗した。空の Buffer は truthy なオブジェクトなので、終了コード 1 の許容処理が
    // それを「何もない差分」として受け入れた。
    //
    // そのパスは `untracked`（「内容が差分に含まれるファイル」と文書化されている）に入り、0 バイトしか寄与せず、
    // `skipped` には届かなかった。取得処理は誰も見ていないファイルをレビュー済みと報告した: これはこのモジュールが
    // 守るために存在する不変条件そのものであり、置き換えたバグ（少なくとも何かを読んだとは主張しなかった）より明確に悪い。
    mkdirSync(join(repo, 'nested'));
    execFileSync('git', ['init', '-q', '.'], { cwd: join(repo, 'nested') });
    write('nested/inner.ts', 'export const hidden = 1;\n');
    mkdirSync(join(repo, 'realdir'));
    write('realdir/seen.ts', 'export const seen = 1;\n');
    symlinkSync(join(repo, 'realdir'), join(repo, 'dirlink'));

    const res = capture();

    // Every path claimed as reviewed must actually BE in the diff.
    // レビュー済みと主張するすべてのパスは、実際に差分に「含まれて」いなければならない。
    for (const path of res.untracked) {
      expect(res.text).toContain(`+++ b/${path}`);
    }
    expect(res.untracked).toEqual(['realdir/seen.ts']);
    expect(res.skipped.map((s) => s.path).sort()).toEqual([
      'dirlink',
      'nested/',
    ]);
    // Both are named as directories, which is the actionable thing to say — the
    // symlink is followed before judging, because git decides from the resolved
    // type too.
    // どちらもディレクトリとして名指されている。それが利用者にとって対処可能な情報である —
    // Git も解決後の種類で判断するので、シンボリックリンクは判定前にたどる。
    for (const s of res.skipped) expect(s.reason).toContain('directory');
    // The embedded repo's contents are not smuggled in either.
    // 埋め込みリポジトリの中身が紛れ込むこともない。
    expect(res.text).not.toContain('hidden');
  });

  it('records a file git could not diff, and keeps the others', () => {
    // The per-file recovery had no caller-level test: the helper's test proves an
    // empty git failure throws, and the command's test starts from a mocked skip
    // list. Neither showed that the capture survives one bad file, keeps the
    // good ones, and records the bad one as unreviewed rather than as reviewed.
    //
    // A symlink to a directory reaches git (it is a symlink, so the type gate
    // lets it by) and git then fails on it — the recovery path, driven for real.
    //
    // 日本語
    // ファイルごとの回復処理には、呼び出し側レベルのテストがなかった: ヘルパーのテストは空出力の git 失敗が例外になることを、
    // コマンドのテストはモックした skipped 一覧から始めることを示すだけ。どちらも、取得処理が 1 つの不正なファイルを乗り越え、
    // 正常なファイルを残し、不正なものをレビュー済みではなく未レビューとして記録することは示していなかった。
    //
    // ディレクトリへのシンボリックリンクは Git まで届き（リンクなので種類の検査を通る）、Git はそれで失敗する —
    // 回復経路を本物で動かす。
    mkdirSync(join(repo, 'adir'));
    write('adir/inner.ts', 'export const i = 1;\n');
    symlinkSync(join(repo, 'adir'), join(repo, 'dirlink'));
    write('before.ts', 'export const b = 1;\n');
    write('zafter.ts', 'export const z = 1;\n');

    const res = capture();

    // Both good files survive — the failure did not take the capture down, and
    // did not swallow the file after it.
    // (`adir/inner.ts` is untracked too — git lists files inside a plain dir.)
    // 正常な 2 ファイルはどちらも残る — 失敗で取得処理全体が落ちることも、後続のファイルが飲み込まれることもない。
    // （`adir/inner.ts` も未追跡 — Git は普通のディレクトリの中のファイルを列挙する。）
    expect(res.untracked.sort()).toEqual([
      'adir/inner.ts',
      'before.ts',
      'zafter.ts',
    ]);
    expect(res.skipped.map((x) => x.path)).toEqual(['dirlink']);
    // And every path claimed as reviewed really is in the diff.
    // そしてレビュー済みと主張するすべてのパスは、本当に差分に含まれている。
    for (const p of res.untracked) expect(res.text).toContain(`+++ b/${p}`);
    expect(res.text).not.toContain('dirlink');
  });

  it('does not capture the review own .qwen/tmp scratch files', () => {
    // The review writes its args/parse-args/diff/plan under .qwen/tmp before this
    // capture runs; in a repo that does not ignore .qwen they would show up as
    // the user's untracked work and the review would report on its own plumbing.
    // レビューはこの取得処理の前に、args / parse-args / diff / plan を .qwen/tmp に書き込む。.qwen を ignore して
    // いないリポジトリでは、それらが利用者の未追跡の作業として現れ、レビューが自分自身の内部ファイル（plumbing）について報告してしまう。
    write('.qwen/tmp/qwen-skill-args-review.txt', '6771 --comment\n');
    write('.qwen/tmp/qwen-review-local-plan.json', '{}\n');
    write('real.ts', 'export const r = 1;\n');

    const res = capture();
    expect(res.untracked).toEqual(['real.ts']);
    expect(res.text).not.toContain('.qwen/tmp');
  });

  it('does not capture the worktree leases, which moved out of .qwen/tmp', () => {
    // Leases now live outside the workspace, but an older build may have left
    // `.qwen/review-leases` residue behind. The filter keeps excluding that
    // retired directory so its session ids, prompt ids, worktree paths and
    // branches never become review input.
    // リース（lease）は現在ワークスペースの外にあるが、古いビルドが `.qwen/review-leases` の残骸を残している可能性がある。
    // フィルターはこの廃止されたディレクトリを除外し続け、セッション ID、プロンプト ID、worktree のパス、ブランチが
    // レビューの入力にならないようにする。
    write(
      '.qwen/review-leases/qwen-review-lease-pr-1.json',
      '{"sessionId":"s","promptId":"p"}\n',
    );
    write('real.ts', 'export const r = 1;\n');

    const res = capture();
    expect(res.untracked).toEqual(['real.ts']);
    expect(res.text).not.toContain('review-leases');
  });

  it('excludes plumbing a round in ANOTHER directory wrote', () => {
    // The three `paths.ts` constants are cwd-relative for EVERY invocation,
    // so a round run from `sub/` writes `sub/.qwen/…`. A filter built from
    // THIS invocation's cwd matches none of it, and a repo that does not
    // ignore `.qwen` then hands the next root-invoked round the previous
    // round's cache, reports and args record as the user's untracked work —
    // and the cache changes every round by construction, so an incremental
    // round could never again report "no changes".
    // `paths.ts` の 3 つの定数はどの起動でも cwd 相対なので、`sub/` から実行したラウンドは `sub/.qwen/…` に書く。
    // 「この」起動の cwd から作ったフィルターはそのどれにも一致せず、`.qwen` を ignore していないリポジトリでは、
    // 次にルートから起動したラウンドに前回ラウンドのキャッシュ、レポート、args 記録が利用者の未追跡作業として渡される —
    // しかもキャッシュは構造上毎ラウンド変わるので、増分ラウンドは二度と「変更なし」を報告できなくなる。
    write('sub/.qwen/review-cache/local.json', '{"lastCommitSha":"abc"}\n');
    write('sub/.qwen/reviews/2026-01-01-local.md', '# round\n');
    write('sub/.qwen/tmp/qwen-review-local-cache-candidate.json', '{}\n');
    write('sub/real.ts', 'export const r = 1;\n');

    const res = capture();
    expect(res.untracked).toEqual(['sub/real.ts']);
    expect(res.text).not.toContain('.qwen');
  });

  it('keeps a directory that merely LOOKS like plumbing', () => {
    // Segment-exact: `.qwen-notes` and `tmp` are the user's.
    // パス要素単位で完全一致させる: `.qwen-notes` や `tmp` は利用者のもの。
    write('.qwen-notes/tmp/a.md', 'mine\n');
    write('tmp/reviews/b.md', 'also mine\n');

    const res = capture();
    expect(res.untracked.sort()).toEqual([
      '.qwen-notes/tmp/a.md',
      'tmp/reviews/b.md',
    ]);
  });

  it('reviews a plumbing path the user NAMED, instead of dropping it mutely', () => {
    // `/review .qwen/reviews/round-notes.md` is a deliberate request. Filtered
    // out, the round reported "the working tree is clean — 0 chunks" over the
    // one file it was asked about, with no `Not reviewed` record: mute, which
    // the SkippedFile contract forbids.
    // `/review .qwen/reviews/round-notes.md` は意図的な依頼である。フィルターで除外すると、依頼された唯一のファイルについて
    // 「ワーキングツリーはクリーン — 0 チャンク」と報告し、`Not reviewed` の記録も残さなかった: 黙って捨てることは
    // SkippedFile の契約が禁じている。
    write('.qwen/reviews/round-notes.md', '# notes\n');
    write('.qwen/reviews/other.md', '# not asked for\n');

    const res = capture({ file: '.qwen/reviews/round-notes.md' });
    expect(res.untracked).toEqual(['.qwen/reviews/round-notes.md']);
    expect(res.text).toContain('round-notes.md');
    // …and only the named one: its siblings are still plumbing.
    // …そして名指したものだけ: 兄弟のファイルは引き続き内部ファイルとして扱う。
    expect(res.text).not.toContain('other.md');
  });

  it('reviews the children of a NAMED plumbing directory target', () => {
    // A directory is a legal file target — a tab-completed `src/` classifies
    // as one — and `.qwen/reviews/` is the shape the named-path exemption was
    // designed for. But the exemption matched `p === pathspec`, and a child
    // path never equals its parent directory: every child was filtered out
    // with no skipped record, and the round reviewed none of the content the
    // user named — the same mute drop the file-shaped exemption closed.
    // ディレクトリも正当なファイル対象である — タブ補完した `src/` はディレクトリとして分類される — そして
    // `.qwen/reviews/` は名指しパスの例外が想定した形そのもの。しかし例外は `p === pathspec` で照合しており、
    // 子のパスが親ディレクトリと等しくなることはない: すべての子が skipped の記録なしに除外され、ラウンドは
    // 利用者が名指した内容を何もレビューしなかった — ファイル形の例外が塞いだのと同じ「黙った除外」である。
    write('.qwen/reviews/one.md', '# one\n');
    write('.qwen/reviews/two.md', '# two\n');

    const res = capture({ file: '.qwen/reviews/' });
    expect(res.untracked.sort()).toEqual([
      '.qwen/reviews/one.md',
      '.qwen/reviews/two.md',
    ]);
    expect(res.skipped).toEqual([]);
  });

  it('reviews NAMED plumbing even when ignore rules cover it', () => {
    // The common configuration is `.qwen/` in `.gitignore` — this repo's own
    // shape — and `ls-files --others --exclude-standard` applies exclusion to
    // an explicitly pathspec-NAMED file too, so the named plumbing never
    // reached the filter at all: empty candidates, empty diff, no skipped
    // record, and the round reported clean over the one file it was asked
    // about. A deliberately named path wins over ignore rules.
    // よくある設定は `.gitignore` に `.qwen/` を書くこと（このリポジトリ自身の形）で、`ls-files --others --exclude-standard`
    // は pathspec で明示的に「名指した」ファイルにも除外を適用するので、名指しした内部ファイルはフィルターにすら届かなかった:
    // 候補は空、差分も空、skipped の記録もなく、依頼された唯一のファイルについてラウンドはクリーンと報告した。
    // 意図的に名指ししたパスは ignore 規則より優先する。
    write('.gitignore', '.qwen/*\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'ignore');
    write('.qwen/reviews/round-notes.md', '# notes\n');
    write('.qwen/reviews/other.md', '# sibling\n');

    const res = capture({ file: '.qwen/reviews/round-notes.md' });
    expect(res.untracked).toEqual(['.qwen/reviews/round-notes.md']);
    expect(res.text).toContain('round-notes.md');
    // …and only the named one: its siblings are still plumbing.
    // …そして名指したものだけ: 兄弟のファイルは引き続き内部ファイルとして扱う。
    expect(res.text).not.toContain('other.md');

    // The directory shape under the same ignore rules.
    // 同じ ignore 規則のもとでのディレクトリ形の指定。
    const dir = capture({ file: '.qwen/reviews/' });
    expect(dir.untracked.sort()).toEqual([
      '.qwen/reviews/other.md',
      '.qwen/reviews/round-notes.md',
    ]);
  });

  it('drops a TRACKED plumbing section, which ignore rules never reach', () => {
    // Ignore rules do not apply to tracked files, so a repo that once
    // committed its `.qwen` plumbing gets the cache back in `git diff HEAD`
    // every round — and Step 8 rewrites that cache after every clean round,
    // so the section is there by construction. The round reviews its own
    // ledger JSON and `changedSince` never empties.
    // ignore 規則は追跡済みファイルには適用されないので、かつて `.qwen` の内部ファイルをコミットしたリポジトリでは、
    // 毎ラウンド `git diff HEAD` にキャッシュが戻ってくる — しかも Step 8 はクリーンなラウンドのたびにそのキャッシュを
    // 書き直すので、その部分は構造上必ず存在する。ラウンドは自分の台帳 JSON をレビューし、`changedSince` は空にならない。
    write('.qwen/review-cache/local.json', '{"lastCommitSha":"old"}\n');
    git('add', '-f', '.qwen/review-cache/local.json');
    git('commit', '-q', '--no-verify', '-m', 'committed plumbing');
    write('.qwen/review-cache/local.json', '{"lastCommitSha":"new"}\n');
    write('tracked.ts', 'export const a = 2;\n');

    const res = capture();
    expect(res.text).not.toContain('.qwen/review-cache');
    // …while the real tracked change survives.
    // …一方で、本物の追跡済みの変更は残る。
    expect(res.text).toContain('tracked.ts');
  });

  it('drops TRACKED plumbing under a NAMED DIRECTORY target, keeping its other content', () => {
    // "Whatever came back is what the user asked for" is only true for
    // FILE-shaped pathspecs. A directory target kept every tracked plumbing
    // section beneath it while the untracked half dropped plumbing
    // descendants — the two halves of one capture disagreed, and a repo that
    // committed its own `.qwen` plumbing reviewed its ledger JSON as user
    // content, whose every-round churn kept `changedSince` from ever
    // emptying.
    // 「返ってきたものが利用者の依頼したもの」が成り立つのは「ファイル」形の pathspec だけ。ディレクトリ対象では、
    // 未追跡側が内部ファイルの子孫を除外する一方で、その下の追跡済み内部ファイルの部分はすべて残っていた —
    // 1 回の取得の 2 つの半分が食い違い、自分の `.qwen` 内部ファイルをコミットしたリポジトリは台帳 JSON を利用者の内容として
    // レビューし、その毎ラウンドの変動で `changedSince` が空にならなかった。
    write('sub/.qwen/review-cache/local.json', '{"round":1}\n');
    write('sub/code.ts', 'export const c = 1;\n');
    git('add', '-f', 'sub/.qwen/review-cache/local.json');
    git('add', 'sub/code.ts');
    git('commit', '-q', '--no-verify', '-m', 'committed plumbing');
    write('sub/.qwen/review-cache/local.json', '{"round":2}\n');
    write('sub/code.ts', 'export const c = 2;\n');
    write('sub/note.md', 'user content\n');
    write('sub/.qwen/tmp/qwen-review-local-plan.json', '{}\n');

    const res = capture({ file: 'sub/' });
    expect(res.text).toContain('sub/code.ts');
    expect(res.text).not.toContain('review-cache');
    // The untracked half agrees: plumbing descendants drop, user content stays.
    // 未追跡側も一致する: 内部ファイルの子孫は除外され、利用者の内容は残る。
    expect(res.untracked).toEqual(['sub/note.md']);
  });

  it('keeps TRACKED plumbing sections the user NAMED', () => {
    // The named-path exemption is deliberate: `/review
    // .qwen/reviews/saved.md` on a committed report file asks for exactly
    // the section the plumbing drop exists to remove.
    // 名指しパスの例外は意図的なもの: コミット済みのレポートファイルに対する `/review .qwen/reviews/saved.md` は、
    // 内部ファイルの除外が取り除くはずの部分そのものを依頼している。
    write('.qwen/reviews/saved.md', '# old\n');
    git('add', '-f', '.qwen/reviews/saved.md');
    git('commit', '-q', '--no-verify', '-m', 'committed plumbing');
    write('.qwen/reviews/saved.md', '# new\n');

    const res = capture({ file: '.qwen/reviews/saved.md' });
    expect(res.text).toContain('saved.md');
    expect(res.text).toContain('-# old');
  });

  it('reports an oversized tracked diff instead of inlining it', () => {
    // The aggregate budget covered only untracked files; a tracked diff could
    // grow to the 512 MiB gitRaw buffer. Stage one big tracked file past the
    // whole-capture cap and confirm it is skipped, not concatenated.
    // 全体の予算は未追跡ファイルしか対象にしておらず、追跡済みの差分は gitRaw のバッファ上限 512 MiB まで膨らみ得た。
    // 取得全体の上限を超える大きな追跡済みファイルを 1 つステージし、それが連結されずに skipped になることを確認する。
    const big =
      'export const x = "' + 'y'.repeat(MAX_UNTRACKED_TOTAL_BYTES) + '";\n';
    write('huge.ts', big);
    git('add', 'huge.ts');

    const res = capture();
    expect(res.skipped.some((f) => f.path === 'tracked changes')).toBe(true);
    expect(res.text).not.toContain('huge.ts');
  });

  it('rejects an oversized tracked diff WHOLE — the cap runs before any parse', () => {
    // The plumbing drop used to decode and section-parse the tracked diff
    // BEFORE the cap gate, making the pathological case the gate exists for
    // pay the gate's avoided cost — and near `gitRaw`'s 512 MiB ceiling an
    // all-ASCII diff decodes past Node's maximum string length, so the
    // decode threw instead of producing the skip record. An over-cap diff is
    // never inlined and never parsed: plant one whose plumbing sections
    // would have shrunk it UNDER the cap, and confirm it is still rejected
    // whole rather than rescued by the drop.
    // 内部ファイルの除外は以前、上限の検査「より前に」追跡済み差分をデコードして部分ごとに解析していたため、
    // 上限検査が避けるはずのコストを、まさにその病的なケースが払っていた — しかも `gitRaw` の 512 MiB 上限付近では、
    // すべて ASCII の差分のデコード結果が Node の文字列長の最大値を超え、skipped の記録を作る代わりに例外になった。
    // 上限を超えた差分は決して埋め込まれず、解析もされない: 内部ファイルの部分を除けば上限「未満」に縮むような差分を仕込み、
    // それでも除外処理で救われずに丸ごと拒否されることを確認する。
    const big = '{"pad":"' + 'x'.repeat(MAX_UNTRACKED_TOTAL_BYTES) + '"}\n';
    write('.qwen/review-cache/local.json', big);
    git('add', '-f', '.qwen/review-cache/local.json');
    git('commit', '-q', '--no-verify', '-m', 'committed plumbing');
    write('.qwen/review-cache/local.json', big.replace('{"pad"', '{"PAD"'));
    write('tracked.ts', 'export const a = 2;\n');

    const res = capture();
    expect(res.skipped.some((f) => f.path === 'tracked changes')).toBe(true);
    // Nothing was rescued out of it — neither the plumbing nor the real edit.
    // そこからは何も救い出されない — 内部ファイルも本物の編集も。
    expect(res.text).not.toContain('review-cache');
    expect(res.text).not.toContain('tracked.ts');
  });

  it('reviews a dangling symlink instead of skipping it', () => {
    // Git renders a symlink as its **link text** at mode 120000, and the link
    // text does not depend on the target existing. A symlink pointing nowhere is
    // diffable, and it is exactly the sort of thing a reviewer should see — so
    // a failed `stat` on a symlink means "let git have it", not "skip".
    // Git はシンボリックリンクをモード 120000 の**リンク文字列**として描画し、リンク文字列はリンク先の存在に依存しない。
    // どこも指さないシンボリックリンクも差分化でき、まさにレビュアーが見るべきものである — だからシンボリックリンクの
    // `stat` 失敗は「スキップ」ではなく「Git に任せる」を意味する。
    symlinkSync(join(repo, 'no-such-target.ts'), join(repo, 'dangling.ts'));

    const res = capture();
    expect(res.untracked).toEqual(['dangling.ts']);
    expect(res.skipped).toEqual([]);
    expect(res.text).toContain('new file mode 120000');
  });

  it('abandons the untracked pass when the tree has too many, and says so', () => {
    // A `.gitignore` that does not cover `node_modules` — `git init` then
    // `npm install` — offers tens of thousands of untracked files, and each one
    // costs a synchronous `git` spawn. Unbounded, the fix for "shows nothing"
    // becomes "hangs for minutes before the review starts". The count is checked
    // before the loop, so the pathological tree costs zero spawns.
    // `node_modules` を含まない `.gitignore`（`git init` してから `npm install`）では数万の未追跡ファイルが出てきて、
    // それぞれが同期的な `git` の起動を 1 回必要とする。上限がなければ「何も表示されない」の修正が「レビュー開始前に
    // 何分も固まる」に変わる。件数はループの前に確認するので、病的なツリーでも起動回数は 0 で済む。
    for (let i = 0; i <= MAX_UNTRACKED_FILES; i++) {
      write(`node_modules/pkg${i}/index.js`, `module.exports = ${i};\n`);
    }

    const res = capture();

    expect(res.untracked).toEqual([]);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].reason).toContain('exceeds the');
    expect(res.skipped[0].reason).toContain('NONE of them were reviewed');
    // The tracked half of the capture is unaffected — it never depended on this.
    // 取得の追跡済み側は影響を受けない — もともとこれに依存していない。
    expect(res.text).toBe('');
  });

  it('stops inlining untracked files once the total budget is spent', () => {
    // Per-file caps do not bound a set. Twelve 900 kB files each pass the 1 MB
    // per-file cap and together blow past the 10 MB total.
    // ファイルごとの上限では集合全体を制限できない。900 kB のファイル 12 個は、それぞれ 1 MB のファイル上限を通るが、
    // 合計では 10 MB の上限を大きく超える。
    const big = 'x'.repeat(900_000);
    for (let i = 0; i < 12; i++) write(`blob${i}.txt`, big);

    const res = capture();

    expect(res.untracked.length).toBeGreaterThan(0);
    expect(res.skipped.length).toBeGreaterThan(0);
    expect(res.untracked.length + res.skipped.length).toBe(12);
    expect(res.skipped.some((s) => s.reason.includes('total cap'))).toBe(true);
    expect(res.diff.length).toBeLessThan(MAX_UNTRACKED_TOTAL_BYTES * 1.2);
  });

  // 【補足】includeUntracked: false で未追跡ファイルの取り込みを無効にし、追跡済みのみの範囲に戻せることを確認する。
  it('can be turned off, restoring the tracked-only scope', () => {
    write('untracked.ts', 'export const c = 1;\n');

    const res = capture({ includeUntracked: false });
    expect(res.untracked).toEqual([]);
    expect(res.text).not.toContain('untracked.ts');
  });

  it('does not stage anything — the index and worktree are untouched', () => {
    write('src/payment.ts', 'export const p = 1;\n');
    // `-uall`, because plain `--porcelain` collapses a wholly-untracked
    // directory to `?? src/` and would hide the very transition under test.
    // `-uall` を付けるのは、普通の `--porcelain` だと丸ごと未追跡のディレクトリが `?? src/` にまとめられ、
    // まさに検証したい状態遷移が隠れてしまうため。
    const status = () => git('status', '--porcelain', '-uall');
    const before = status();

    capture();

    // `git add -N` — the obvious way to make untracked files show up in
    // `git diff HEAD`, and the one this module refuses to use — would flip this
    // line from `?? src/payment.ts` to `A  src/payment.ts`. Reviewing code must
    // not stage the user's work.
    // `git add -N`（未追跡ファイルを `git diff HEAD` に出す自然な方法であり、このモジュールが使わないと決めている方法）を
    // 使えば、この行は `?? src/payment.ts` から `A  src/payment.ts` に変わる。コードのレビューが利用者の作業を
    // ステージしてはならない。
    expect(before).toContain('?? src/payment.ts');
    expect(status()).toBe(before);
  });

  // 【補足】`file` オプションで 1 つのパスに範囲を絞れること、対象が未追跡ファイルでもよいことを確認する。
  it('scopes to one path with `file`, untracked target included', () => {
    write('a.ts', 'export const a = 1;\n');
    write('b.ts', 'export const b = 1;\n');

    const res = capture({ file: 'a.ts' });
    expect(res.untracked).toEqual(['a.ts']);
    expect(res.files.map((f) => f.path)).toEqual(['a.ts']);
  });

  it('resolves `file` against the caller’s directory, not the repo root', () => {
    // Every git call runs with `-C <repoRoot>`, so a path the user typed in a
    // subdirectory means a different file to git than it did to them. Asking for
    // `new.ts` from `sub/` used to search `<repo>/new.ts` and report no changes —
    // the file review would silently review nothing.
    // すべての git 呼び出しは `-C <repoRoot>` で実行されるので、利用者がサブディレクトリで入力したパスは、Git にとっては
    // 利用者の意図と別のファイルを指す。`sub/` から `new.ts` を指定すると以前は `<repo>/new.ts` を探して変更なしと報告していた —
    // ファイル指定のレビューが黙って何もレビューしなかった。
    write('sub/new.ts', 'export const n = 1;\n');
    process.chdir(join(repo, 'sub'));

    const res = capture({ file: 'new.ts' });
    expect(res.untracked).toEqual(['sub/new.ts']);
    expect(res.files.map((f) => f.path)).toEqual(['sub/new.ts']);
  });

  // 【補足】リポジトリ外を指す `file`（パストラバーサル）は例外で拒否する。
  it('refuses a `file` outside the repository', () => {
    expect(() => capture({ file: '../../etc/passwd' })).toThrow(
      /outside the repository/,
    );
  });

  it('reads a glob-shaped filename as a name, not as a pathspec', () => {
    // `--` ends option parsing; it does not disable pathspec magic. `a[bc].ts` is
    // a *glob*, so scoping the review to that one file also dragged in `ab.ts`
    // and `ac.ts` — a review that says it looked at one file and looked at three.
    // `--` はオプション解析を終わらせるだけで、pathspec マジックは無効にしない。`a[bc].ts` は *glob* なので、
    // その 1 ファイルに絞ったつもりのレビューが `ab.ts` と `ac.ts` まで引き込んでいた — 1 ファイルを見たと言いながら 3 ファイルを見るレビュー。
    write('a[bc].ts', 'export const target = 1;\n');
    write('ab.ts', 'export const other = 1;\n');
    write('ac.ts', 'export const alsoOther = 1;\n');

    const res = capture({ file: 'a[bc].ts' });
    expect(res.untracked).toEqual(['a[bc].ts']);
    expect(res.files.map((f) => f.path)).toEqual(['a[bc].ts']);
  });

  it('accepts a valid file whose name merely begins with dots', () => {
    // `rel.startsWith('..')` is not a containment check. A root-level `..foo.ts`
    // relativises to `..foo.ts`, and the scoped review refused to look at an
    // ordinary file on the grounds that it had escaped the repository.
    // `rel.startsWith('..')` は包含の検査ではない。ルート直下の `..foo.ts` は相対化しても `..foo.ts` のままで、
    // 範囲指定のレビューは、リポジトリから抜け出したという理由で普通のファイルを見るのを拒んでいた。
    write('..foo.ts', 'export const dotted = 1;\n');

    const res = capture({ file: '..foo.ts' });
    expect(res.untracked).toEqual(['..foo.ts']);
    expect(res.files.map((f) => f.path)).toEqual(['..foo.ts']);
  });

  it('does not mistake prose about binary patches for a binary file', () => {
    // The old test looked for `GIT binary patch` as a substring anywhere in the
    // first 4096 bytes. That is a sentence, and sentences appear in prose: this
    // markdown file was classified binary and thrown away unreviewed.
    // 古い判定は先頭 4096 バイトのどこかに `GIT binary patch` という部分文字列があるかを見ていた。それは文章であり、
    // 文章は散文にも現れる: この Markdown ファイルはバイナリと分類され、レビューされずに捨てられた。
    write('notes.md', '# Diffs\n\nGIT binary patch is a format git uses.\n');

    const res = capture();
    expect(res.untracked).toEqual(['notes.md']);
    expect(res.skipped).toEqual([]);
    expect(res.text).toContain('GIT binary patch is a format git uses.');
  });

  it('still catches a binary marker sitting past the first 4 kB', () => {
    // The window the old check read was 4096 bytes, on the theory that a binary
    // section is short. Its *header* is short; the path in it is not, and a long
    // enough path pushes git's marker out of the window, certifying unreadable
    // bytes as reviewed. The property is about where the marker sits in the
    // section — exercise it directly, without a 4 kB filesystem path that macOS
    // (PATH_MAX 1024) rejects with ENAMETOOLONG, reddening the very CI leg the
    // cross-platform test was added for.
    // 古い判定が読む範囲は 4096 バイトで、バイナリの部分は短いという前提だった。*ヘッダー*は短いが、その中のパスは
    // 短いとは限らず、十分長いパスは Git のマーカーを範囲外に押し出し、読めないバイトをレビュー済みと保証してしまう。
    // この性質はマーカーが部分のどこにあるかに関するものなので、直接検証する — 4 kB のファイルシステムパスを使うと
    // macOS（PATH_MAX 1024）が ENAMETOOLONG で拒否し、まさにこのクロスプラットフォームのテストを追加した CI の系統を赤くしてしまうため。
    const filler = '+' + 'x'.repeat(5000) + '\n';
    const section = Buffer.from(
      'diff --git a/logo.png b/logo.png\n' +
        filler +
        'Binary files /dev/null and b/logo.png differ\n',
    );
    expect(isBinarySection(section)).toBe(true);

    // And a text line that merely mentions the marker is still not binary,
    // wherever it sits.
    // そしてマーカーに言及しているだけのテキスト行は、どこにあってもバイナリではない。
    const prose = Buffer.from(
      'diff --git a/n.md b/n.md\n' +
        filler +
        '+GIT binary patch is a phrase that appears in prose.\n',
    );
    expect(isBinarySection(prose)).toBe(false);
  });

  it('never claims to have reviewed a binary file', () => {
    // Git renders a binary file as the single line `Binary files ... differ`.
    // The section is well-formed and parses; it contains not one byte an agent
    // could read. Recording the path among the files "whose contents are in the
    // diff" is the directory bug again, one octave quieter — a `.png` or a
    // `.pyc` certified as reviewed by a review that could not see it.
    // Git はバイナリファイルを `Binary files ... differ` という 1 行で描画する。その部分は正しい形式で解析もできるが、
    // エージェントが読めるバイトは 1 つも含まない。そのパスを「内容が差分に含まれる」ファイルに記録するのは、
    // 先のディレクトリのバグの一段静かな再来である — 見えなかったレビューが `.png` や `.pyc` をレビュー済みと保証してしまう。
    writeFileSync(join(repo, 'logo.png'), Buffer.from([0, 1, 2, 3, 0, 255]));
    write('real.ts', 'export const r = 1;\n');

    const res = capture();

    expect(res.untracked).toEqual(['real.ts']);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].path).toBe('logo.png');
    expect(res.skipped[0].reason).toContain('binary');
    expect(res.text).not.toContain('logo.png');
  });

  it('produces a diff the chunk planner can tile', () => {
    // The capture concatenates per-file sections from two different git
    // invocations. If that were not a well-formed unified diff, the coverage
    // guarantee the whole review rests on would quietly stop holding.
    // 取得処理は、2 種類の異なる git 呼び出しから得たファイルごとの部分を連結する。それが正しい形式の unified diff で
    // なければ、レビュー全体が依拠する網羅性の保証が黙って成り立たなくなる。
    // 【補足】buildDiffPlan() / chunksCoverDiff()（diff-plan.ts）で、差分の全行がチャンクで隙間なく覆われることを確認する。
    write('tracked.ts', 'export const a = 99;\n');
    write('one.ts', 'export const one = 1;\n');
    write('two.ts', 'export const two = 2;\n');

    const res = capture();
    const plan = buildDiffPlan(res.text);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
    expect(plan.chunks.length).toBeGreaterThan(0);
  });
});

describe('captureLocalDiff — degenerate repos', () => {
  it('survives a repo with no commits (unborn HEAD)', () => {
    git('init', '-q', '.');
    git('config', 'user.email', 'a@b');
    git('config', 'user.name', 'a');
    write('first.ts', 'export const f = 1;\n');

    // `git diff HEAD` here does not return an empty diff — it fails outright.
    // ここでの `git diff HEAD` は空の差分を返すのではなく、そもそも失敗する。
    // 【補足】HEAD のない（unborn）リポジトリでも、空ツリーとの比較で差分を取得できることを確認する。
    expect(() => git('diff', 'HEAD')).toThrow();

    const res = capture();
    expect(res.unbornHead).toBe(true);
    expect(res.files.map((f) => f.path)).toEqual(['first.ts']);
  });

  it('survives an unborn HEAD in a SHA-256 repository', () => {
    // The famous `4b825dc…` empty tree is the SHA-**1** one and is not an object
    // in a SHA-256 repo at all — `git diff 4b825dc…` there dies with "ambiguous
    // argument". Hardcoding it would trade the unborn-HEAD crash for a rarer
    // crash, so the empty tree is asked of git instead. This test is the only
    // thing that can tell the two apart: every other fixture is SHA-1, where the
    // constant works fine.
    // 有名な `4b825dc…` の空ツリーは SHA-**1** のものであり、SHA-256 のリポジトリではオブジェクトとして存在しない —
    // そこで `git diff 4b825dc…` を実行すると "ambiguous argument" で失敗する。これを決め打ちすると unborn HEAD での
    // クラッシュを、より稀なクラッシュに置き換えるだけなので、空ツリーは Git に問い合わせる。両者を区別できるのは
    // このテストだけである: 他のテストはすべて SHA-1 で、そこでは定数でも問題なく動く。
    let sha256 = true;
    try {
      git('init', '-q', '--object-format=sha256', '.');
    } catch {
      sha256 = false; // git < 2.29 （SHA-256 リポジトリに未対応の古い Git）
    }
    if (!sha256) return;

    git('config', 'user.email', 'a@b');
    git('config', 'user.name', 'a');
    write('first.ts', 'export const f = 1;\n');

    const res = capture();
    expect(res.unbornHead).toBe(true);
    expect(res.files.map((f) => f.path)).toEqual(['first.ts']);
  });

  // 【補足】変更のないツリーはエラーではなく空の差分として報告されることを確認する。
  it('reports a clean tree as an empty diff, not an error', () => {
    seedRepo();
    const res = capture();
    expect(res.text).toBe('');
    expect(res.untracked).toEqual([]);
  });
});
