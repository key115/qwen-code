/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Drives the real `git diff` capture that `fetch-pr` performs, against a real
// repository, under the git configuration a user is allowed to have. Synthetic
// fixtures cannot catch `color.diff=always` — it makes every `diff --git` line
// unrecognisable and the plan comes back empty — nor the several ways git
// decorates a path, nor `diff.ignoreSubmodules=all` hiding a changed gitlink.
//
// 日本語
// `fetch-pr` が行うのと同じ本物の `git diff` 取得を、本物のリポジトリに対して、利用者が設定しうる
// git 設定のもとで実行する。合成した入力（fixture）では次のような問題を検出できない:
// `color.diff=always`（すべての `diff --git` 行が認識できなくなり、計画が空で返る）、
// git がパスを装飾するいくつもの方法、`diff.ignoreSubmodules=all` による変更済み gitlink の隠蔽。
//
// The fixture repository is isolated from the developer's git environment:
// system and global config are switched off, hooks and signing are disabled.
// Otherwise a global `core.hooksPath` or `commit.gpgsign` runs during the test,
// and `~/.gitconfig` silently changes what the "clean" baseline even is.
//
// 日本語
// テスト用リポジトリは開発者の git 環境から隔離する: system と global の設定を無効にし、
// フックと署名も無効にする。そうしないと、global の `core.hooksPath` や `commit.gpgsign` が
// テスト中に動き、`~/.gitconfig` が「何も設定しない」基準の状態そのものを黙って変えてしまう。

// 【補足】このファイルの役割: lib/diff-plan.ts の parseDiff()/buildDiffPlan()/chunksCoverDiff() と
// lib/diff-flags.ts の固定フラグを、一時ディレクトリに作った実際の git リポジトリで結合テストする。
// beforeAll でリネーム・バイナリ・モード変更・非 ASCII パス・gitlink（サブモジュール）・
// ヘッダーに見える内容行などを含む変更をステージし、「敵対的な」利用者設定（HOSTILE_CONFIG）の
// もとでも、固定フラグ付きの取得なら正しく解析できることを確かめる。最後のテストは、
// フラグなしでは解析できなくなることを示す対照実験（negative control）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDiffPlan, chunksCoverDiff, parseDiff } from './diff-plan.js';
import { PINNED_DIFF_CONFIG, PINNED_DIFF_FLAGS } from './diff-flags.js';
import { isolateHostGitConfig } from './test-utils.js';

// Driven from the production constants, not a copy of them. Hand-maintained
// duplicates of the flag list let a flag be deleted from the capture paths while
// this test — the only thing that proves the flags survive a hostile config —
// stays green against its own private copy.
//
// 日本語
// 本番の定数をそのまま使い、コピーは作らない。フラグ一覧を手作業で複製すると、
// 取得経路からフラグが削除されても、このテスト（敵対的な設定下でフラグが効くことを示す唯一の検証）は
// 自分専用のコピーに対して成功し続けてしまう。
const PINNED_CONFIG = [...PINNED_DIFF_CONFIG];
const CAPTURE_FLAGS = [...PINNED_DIFF_FLAGS];

/** Config a user may legitimately have set, all of which corrupts the output. （利用者が正当に設定しうるが、いずれも出力を壊してしまう git 設定） */
const HOSTILE_CONFIG = [
  'color.diff=always',
  'diff.mnemonicprefix=true',
  'diff.context=9',
  'diff.renames=false',
  'diff.submodule=log',
  'diff.ignoreSubmodules=all',
  // Prints a blank context line as a physically empty record, not a lone space.
  // 空白の文脈行を、空白 1 文字ではなく物理的に空のレコードとして出力させる。
  'diff.suppressBlankEmpty=true',
  // Already git's default, so it is set here for the same reason the others
  // are: to state what the pin is defending against, rather than resting the
  // control on a default git is free to change.
  //
  // 日本語
  // すでに git の既定値だが、他の項目と同じ理由でここに明記する: 固定設定が何から守っているのかを
  // 示すためであり、git が変更しうる既定値に対照実験を頼らないためでもある。
  'core.quotePath=true',
].flatMap((kv) => ['-c', kv]);

// 【補足】上の HOSTILE_CONFIG は flatMap で各 'key=value' を ['-c', 'key=value'] に展開し、
// git コマンドの先頭に置ける引数列にしている。
let repo: string;
let subRepo: string;
let env: NodeJS.ProcessEnv;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

/** Run git with the developer's system and global config switched off. （開発者の system/global 設定を無効にした状態で git を実行する） */
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', env });

// 【補足】git は cwd を repo に固定、gitIn は任意のディレクトリで実行する。どちらも同期実行（execFileSync）。
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env });

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'diff-plan-it-'));
  // Shared host-git-config isolation (see isolateHostGitConfig for the
  // incident class). This suite passes `env` explicitly to every child git
  // rather than relying on process.env, so it snapshots the isolated env
  // and adds its one real delta, the terminal-prompt guard.
  //
  // 日本語
  // ホストの git 設定を隔離する共通処理（どのような事故を防ぐかは isolateHostGitConfig を参照）。
  // このテストは子プロセスの git に毎回 `env` を明示的に渡し、process.env には頼らない。
  // そのため隔離後の環境変数をコピーし、唯一の実際の差分であるターミナルでの入力要求の抑止を加える。
  gitIsolation = isolateHostGitConfig();
  env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
  };

  // 【補足】テスト用リポジトリを初期化し、フック・署名・改行コード変換を無効にする（--template= で既定のフックもコピーしない）。
  const init = (dir: string) => {
    gitIn(dir, 'init', '-q', '--template=', '.');
    gitIn(dir, 'config', 'user.email', 'test@example.com');
    gitIn(dir, 'config', 'user.name', 'test');
    gitIn(dir, 'config', 'commit.gpgsign', 'false');
    gitIn(dir, 'config', 'core.hooksPath', join(dir, '.no-such-hooks'));
    gitIn(dir, 'config', 'core.autocrlf', 'false');
  };

  // A separate repository to point a gitlink at. No `submodule add` — that
  // needs `protocol.file.allow` and a network-ish dance; a raw gitlink in the
  // index is what a submodule bump looks like to `git diff` anyway.
  //
  // 日本語
  // gitlink が指す先となる別のリポジトリ。`submodule add` は使わない — それには
  // `protocol.file.allow` の設定やネットワーク風の手順が必要になる。`git diff` から見れば、
  // インデックス上の生の gitlink がサブモジュール更新そのものである。
  subRepo = mkdtempSync(join(tmpdir(), 'diff-plan-sub-'));
  init(subRepo);
  writeFileSync(join(subRepo, 'f'), 'a\n');
  gitIn(subRepo, 'add', '-A');
  gitIn(subRepo, 'commit', '-qm', 'one', '--no-verify');
  const sub1 = gitIn(subRepo, 'rev-parse', 'HEAD').trim();

  // 【補足】ここから本体リポジトリの初期コミットを作る。その後の変更（下記）を `git diff --cached` で取得する。
  init(repo);
  mkdirSync(join(repo, 'd'), { recursive: true });
  writeFileSync(join(repo, 'plain.ts'), 'a\n\nb\n'); // line 2 is blank context （2 行目が空白の文脈行になる）
  writeFileSync(join(repo, 'sub中文.ts'), 'a\n'); // C-quoted unless pinned off （固定しないと C 形式で引用される）
  writeFileSync(join(repo, 'img with space.png'), Buffer.from([0, 1, 2]));
  writeFileSync(join(repo, 'mode file.sh'), 'x\n');
  writeFileSync(join(repo, 'd', 'old.ts'), 'q\n');
  // A SQL comment: deleting it emits `--- old comment`, which looks like a
  // `---` metadata header.
  //
  // 日本語
  // SQL のコメント。これを削除すると `--- old comment` が出力され、`---` メタデータヘッダーのように見える。
  writeFileSync(join(repo, 'q.sql'), '-- old comment\nSELECT 1;\n');
  git('add', '-A');
  // 【補足】update-index --cacheinfo でモード 160000（gitlink）のエントリーを直接インデックスに追加する。
  git('update-index', '--add', '--cacheinfo', `160000,${sub1},sub`);
  git('commit', '-qm', 'init', '--no-verify');

  // 【補足】ここから 2 回目の変更（ステージのみでコミットしない）。追記、非 ASCII パスの変更、バイナリ変更、
  // 行削除、新規ファイル、スペースを含むリネーム、モード変更、gitlink 更新を一度に用意する。
  writeFileSync(join(repo, 'plain.ts'), 'a\n\nb\nADDED\n');
  writeFileSync(join(repo, 'sub中文.ts'), 'a\nb\n');
  writeFileSync(join(repo, 'img with space.png'), Buffer.from([0, 9, 9]));
  writeFileSync(join(repo, 'q.sql'), 'SELECT 2;\n');
  // Adding a line whose content starts with `++ ` emits `+++ plus line`.
  // 内容が `++ ` で始まる行を追加すると `+++ plus line` が出力される。
  writeFileSync(join(repo, 'plus.txt'), '++ plus line\n');
  git('mv', join('d', 'old.ts'), join('d', 'new name.ts'));
  git('add', '-A');
  // Index-native mode change: `chmod` is a no-op on Windows, and git's
  // `core.fileMode` may be false there anyway.
  //
  // 日本語
  // インデックス上で直接モードを変更する: Windows では `chmod` は何もせず、
  // そもそも `core.fileMode` が false の場合もあるため。
  git('update-index', '--chmod=+x', 'mode file.sh');

  // Bump the gitlink, the way a submodule update appears in a diff. `git add
  // -A` has just removed it from the index — the directory is not in the
  // worktree — so it has to be re-added, not merely updated.
  //
  // 日本語
  // gitlink を更新する（サブモジュールの更新は差分上このように見える）。`git add -A` が
  // 直前にこれをインデックスから削除している（ディレクトリが作業ツリーにないため）ので、
  // 更新ではなく再追加が必要。
  writeFileSync(join(subRepo, 'f'), 'a\nb\n');
  gitIn(subRepo, 'commit', '-qam', 'two', '--no-verify');
  const sub2 = gitIn(subRepo, 'rev-parse', 'HEAD').trim();
  git('update-index', '--add', '--cacheinfo', `160000,${sub2},sub`);
});

afterAll(() => {
  // `diff.submodule=log` — exercised by the negative control — walks into the
  // submodule, so it must outlive the tests.
  //
  // 日本語
  // `diff.submodule=log`（対照実験で使う）はサブモジュールの中まで辿るので、
  // サブモジュールのリポジトリはテストが終わるまで残しておく必要がある。
  if (repo) rmSync(repo, { recursive: true, force: true });
  if (subRepo) rmSync(subRepo, { recursive: true, force: true });
  gitIsolation.dispose();
});

/** Capture exactly as `fetch-pr` does, but under hostile config. （`fetch-pr` とまったく同じ方法で取得するが、敵対的な設定を加える） */
const capture = () =>
  execFileSync(
    'git',
    [...HOSTILE_CONFIG, ...PINNED_CONFIG, 'diff', '--cached', ...CAPTURE_FLAGS],
    { cwd: repo, maxBuffer: 1 << 28, env },
  ).toString('utf8');

describe('real git capture', () => {
  // 【補足】8 ファイルすべてが解析され、パス表記（スペース、リネーム先、非 ASCII、gitlink）が正しいことを確認する。
  it('parses every file, and gets every path right', () => {
    const { files } = parseDiff(capture());
    expect(files.map((f) => f.path).sort()).toEqual([
      'd/new name.ts', // rename, with a space （リネーム。スペースを含む）
      'img with space.png', // binary, with a space, no ---/+++ to fall back on （バイナリ。スペースを含み、頼れる ---/+++ 行がない）
      'mode file.sh', // mode-only, with a space （モードのみの変更。スペースを含む）
      'plain.ts',
      'plus.txt', // its payload line looks like a `+++` header （内容行が `+++` ヘッダーに見える）
      'q.sql', // its payload line looks like a `---` header （内容行が `---` ヘッダーに見える）
      'sub', // a gitlink `diff.ignoreSubmodules=all` would have hidden （`diff.ignoreSubmodules=all` なら隠れていた gitlink）
      'sub中文.ts', // non-ASCII; arrives unquoted under the core.quotePath pin （非 ASCII。core.quotePath の固定により引用なしで届く）
    ]);
  });

  // 【補足】`+++`/`---` で始まる内容行をヘッダーと誤認せず、追加・削除行として数えることを確認する。
  it('counts payload lines that impersonate metadata headers', () => {
    const { files } = parseDiff(capture());
    const plus = files.find((f) => f.path === 'plus.txt')!;
    const sql = files.find((f) => f.path === 'q.sql')!;
    expect(plus.addedLines).toBe(1); // `+++ plus line` （`+++ plus line` の 1 行）
    expect(sql.removedLines).toBe(2); // `--- old comment` and `-SELECT 1;` （`--- old comment` と `-SELECT 1;` の 2 行）
  });

  it('keeps a changed gitlink visible and parseable', () => {
    // `diff.submodule=log` replaces the whole section with prose; the pinned
    // `--submodule=short` keeps the `-Subproject commit ...` hunk form.
    //
    // 日本語
    // `diff.submodule=log` は節全体を文章に置き換えるが、固定した `--submodule=short` は
    // `-Subproject commit ...` というハンクの形を保つ。
    const raw = capture();
    expect(raw).toContain('Subproject commit');
    expect(raw).not.toContain('Submodule sub ');
    const sub = parseDiff(raw).files.find((f) => f.path === 'sub')!;
    expect(sub.hunks).toHaveLength(1);
    expect(sub.addedLines).toBe(1);
  });

  // 【補足】バイナリファイルに binary フラグが立ち、ハンクを持たないことを確認する。
  it('marks the binary file and leaves it hunkless', () => {
    const bin = parseDiff(capture()).files.find((f) => f.binary)!;
    expect(bin.path).toBe('img with space.png');
    expect(bin.hunks).toEqual([]);
  });

  it('reports added ranges that exclude context lines', () => {
    // The file is `a`, blank, `b`, and the change appends `ADDED` at line 4.
    // A blank context line only advances the new-side cursor; it is not new.
    // Under `diff.suppressBlankEmpty` that blank arrives as an empty record,
    // and ignoring it would report the addition at line 3.
    //
    // 日本語
    // ファイルは `a`、空行、`b` で、変更は 4 行目に `ADDED` を追記する。
    // 空白の文脈行は変更後側のカーソルを進めるだけで、新しい行ではない。
    // `diff.suppressBlankEmpty` のもとではその空行が空レコードとして届き、
    // それを無視すると追加位置を 3 行目と誤って報告してしまう。
    const plain = parseDiff(capture()).files.find(
      (f) => f.path === 'plain.ts',
    )!;
    expect(plain.addedRanges).toEqual([{ start: 4, end: 4 }]);
  });

  it('survives diff.suppressBlankEmpty even without the pinned -c', () => {
    // The parser must not depend on the pin: `gh pr diff` in lightweight mode
    // and any hand-captured diff can arrive with empty blank records.
    //
    // 日本語
    // パーサーは固定設定に依存してはならない: 軽量モードの `gh pr diff` や
    // 手作業で取得した差分には、空のレコードが含まれうる。
    const unpinned = execFileSync(
      'git',
      [...HOSTILE_CONFIG, 'diff', '--cached', ...CAPTURE_FLAGS],
      { cwd: repo, maxBuffer: 1 << 28, env },
    ).toString('utf8');
    expect(unpinned).toContain('\n\n b\n'); // the blank record is empty （空白行のレコードが空になっている）
    const plain = parseDiff(unpinned).files.find((f) => f.path === 'plain.ts')!;
    expect(plain.addedRanges).toEqual([{ start: 4, end: 4 }]);
  });

  it('pins core.quotePath=false, so a non-ASCII path arrives as itself', () => {
    // Every path assertion above is blind to this pin. `parseDiff` unquotes
    // defensively, so it reports `sub中文.ts` either way, and deleting
    // `core.quotePath=false` from PINNED_DIFF_CONFIG leaves the whole suite
    // green — while every consumer that reads the raw capture rather than the
    // parse tree starts seeing a shape it was never written against. So the
    // two shapes are asserted against the raw text, on both sides of the pin.
    // 上のパスについての検査だけでは、この固定設定を検証できない。
    // parseDiff は必要に応じて引用を外すので、どちらの設定でも sub中文.ts を返し、PINNED_DIFF_CONFIG から core.quotePath=false を削っても全テストが通る。
    // しかし解析結果でなく生の取得内容を使う処理には、想定外の表記が届く。
    // そのため固定の有無による両方の表記を、生のテキストで確かめる。
    const octal = 'sub\\344\\270\\255\\346\\226\\207.ts';
    const unpinned = execFileSync(
      'git',
      [...HOSTILE_CONFIG, 'diff', '--cached', ...CAPTURE_FLAGS],
      { cwd: repo, maxBuffer: 1 << 28, env },
    ).toString('utf8');
    expect(unpinned).toContain(`"a/${octal}"`);
    expect(unpinned).not.toContain('a/sub中文.ts');

    const pinned = capture();
    expect(pinned).toContain('a/sub中文.ts');
    expect(pinned).not.toContain(octal);
  });

  // 【補足】buildDiffPlan() のチャンクが差分全体を隙間なく覆い（chunksCoverDiff）、チャンクの行を
  // 順に連結すると元の差分に戻ることを確認する。
  it('produces a plan that tiles the whole diff', () => {
    const raw = capture();
    const plan = buildDiffPlan(raw, 400);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
    const lines = raw.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const rebuilt = plan.chunks
      .flatMap((c) => lines.slice(c.startLine - 1, c.endLine))
      .join('\n');
    expect(rebuilt).toBe(lines.join('\n'));
  });

  it('without the pinned flags, the same config yields an unparseable diff', () => {
    // The control that makes the flags worth having: `color.diff=always` wraps
    // every `diff --git` line in ANSI escapes, so not one file is recognised
    // and the plan would silently cover nothing.
    //
    // 日本語
    // フラグを持つ意味を示す対照実験: `color.diff=always` はすべての `diff --git` 行を
    // ANSI エスケープで囲むため、1 ファイルも認識されず、計画は何も覆わないまま黙って終わる。
    const naive = execFileSync('git', [...HOSTILE_CONFIG, 'diff', '--cached'], {
      cwd: repo,
      maxBuffer: 1 << 28,
      env,
    }).toString('utf8');
    expect(naive.length).toBeGreaterThan(0);
    expect(parseDiff(naive).files).toHaveLength(0);
    expect(parseDiff(capture()).files.length).toBeGreaterThan(0);
  });
});
