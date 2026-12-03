/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./gitDiff.ts（作業ツリーの差分・Git 状態・コミットログを取得／解析する
// ユーティリティ群）のテスト。本体は TUI の /diff 表示（packages/cli/src/ui/hooks/useDiffData.ts）や
// daemon の Git 系ルート（packages/cli/src/serve/routes/workspace-git-*.ts）から使われる。
// - 前半: git の出力文字列を解析する純粋関数（parseGitNumstat / parseGitDiff / parseShortstat 等）を、
//   文字列を直接渡して検証する。
// - 後半: 一時ディレクトリに本物の `git init` したリポジトリを作り、fetchGitDiff 等を実際の git で実行して検証する
//   （git の出力形式の細部やファイル名のエッジケースは本物でしか確かめられないため）。
// - セキュリティ: 未追跡ファイルのシンボリックリンク・FIFO・巨大ファイル・リポジトリ設定経由のコマンド実行
//   （textconv / fsmonitor 等）など、悪意あるリポジトリでも安全であることを確認するテストが多い。
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchGitDiff,
  fetchGitDiffHunks,
  fetchGitDiffHunksForFile,
  fetchGitLog,
  fetchGitCommitDetail,
  getGitWorkingTreeStatus,
  MAX_DIFF_SIZE_BYTES,
  MAX_FILES,
  MAX_LINES_PER_FILE,
  parseDeletedFromNameStatus,
  parseGitDiff,
  parseGitNumstat,
  parseShortstat,
  parseStatusBranchLine,
  parseStatusEntries,
  resolveGitDir,
} from './gitDiff.js';
import { UNVERIFIABLE_IDENTITY_CODE } from './no-follow-open.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

// 【補足】promisify はコールバック形式の関数を Promise を返す関数に変換する（await できるようにする）。
// 以下はテスト用のリポジトリを準備するためのヘルパー群（テスト対象ではなく準備用に本物の git を直接呼ぶ）。
const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd });
}

// 【補足】一時ディレクトリに main ブランチの空リポジトリを作る。
// ユーザー名・メールと署名無効化を設定し、開発者の ~/.gitconfig に左右されずコミットできるようにする。
async function makeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-gitdiff-test-'));
  await git(dir, 'init', '-q', '-b', 'main');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test');
  await git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

const rmDir = (dir: string) => fs.rm(dir, { recursive: true, force: true });
// 【補足】全ゼロの SHA。git が「オブジェクトなし（空）」を表すのに使う値で、細工した HEAD 等のテストで使う。
const ZERO_SHA = '0000000000000000000000000000000000000000\n';

// 【補足】ファイル名 → 内容 のマップ。Record<K, V> は Java の Map<K, V> に近いが、実体は普通のオブジェクト。
type Files = Record<string, string | Buffer>;

async function write(dir: string, files: Files): Promise<void> {
  for (const [name, data] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), data);
  }
}

/** Writes `files`, then stages everything and commits. */
// （`files` を書き込み、すべてステージしてコミットする）
async function commit(dir: string, files: Files, msg = 'init'): Promise<void> {
  await write(dir, files);
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', msg);
}

async function headSha(dir: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: dir,
  });
  return stdout.trim();
}

// 【補足】`git worktree add` で side ブランチのリンク worktree を repo/wt に作る（worktree 経由の解決テスト用）。
async function addWorktree(dir: string): Promise<string> {
  const wtPath = path.join(dir, 'wt');
  await git(dir, 'worktree', 'add', '-q', wtPath, '-b', 'side');
  return wtPath;
}

/** Runs `fn` in a fresh temp dir that is not a git repo, then removes it. */
// （git リポジトリではない新しい一時ディレクトリで `fn` を実行し、終わったら削除する）
async function inPlainDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-plain-'));
  try {
    await fn(dir);
  } finally {
    await rmDir(dir);
  }
}

// 【補足】useFreshRepo() を使う describe 内で、各テストが使うリポジトリのパス（beforeEach で毎回作り直す）。
let repo: string;

/** A fresh `repo` per test in this describe, optionally seeded by a commit. */
// （この describe 内のテストごとに新しい `repo` を用意する。必要なら初期コミットで中身を入れる）
// 【補足】describe の中で呼ぶと、その describe に beforeEach / afterEach を登録する仕組み。
function useFreshRepo(seed?: Files): void {
  beforeEach(async () => {
    repo = await makeRepo();
    if (seed) await commit(repo, seed);
  });
  afterEach(() => rmDir(repo));
}

/** fetchGitDiff result that must be non-null. */
// （null であってはならない fetchGitDiff の結果を返す）
// 【補足】`result!` は TypeScript の非 null アサーション。直前の expect で null でないことを確認済み。
async function diffOf(cwd: string) {
  const result = await fetchGitDiff(cwd);
  expect(result).not.toBeNull();
  return result!;
}

/** fetchGitDiffHunksForFile result that must be non-null. */
// （null であってはならない fetchGitDiffHunksForFile の結果を返す）
async function hunksFor(cwd: string, file: string, oldPath?: string) {
  const result = await fetchGitDiffHunksForFile(cwd, file, oldPath);
  expect(result).not.toBeNull();
  return result!;
}

// 【補足】未追跡（untracked）ファイル 1 件分の perFileStats の期待値を作るヘルパー。
// 未追跡ファイルは全行が「追加」扱いなので removed は常に 0。
const untrackedEntry = (added: number, isBinary = false) => ({
  added,
  removed: 0,
  isBinary,
  isUntracked: true,
  truncated: false,
});

// 【補足】parseGitNumstat: `git diff --numstat -z` の出力（`追加数\t削除数\tパス\0` の繰り返し）を解析し、
// 全体の集計（stats）とファイルごとの集計（perFileStats）を作る。
// -z は区切りに NUL（\0）を使い、パスをクォートせず生のまま出す形式なので、タブや非 ASCII を含む名前も安全に扱える。
describe('parseGitNumstat', () => {
  it('parses added/removed counts and file totals (NUL-delimited -z format)', () => {
    const out = '3\t1\tsrc/a.ts\0' + '10\t0\tsrc/b.ts\0' + '0\t5\tsrc/c.ts\0';
    const { stats, perFileStats } = parseGitNumstat(out);
    expect(stats).toEqual({
      filesCount: 3,
      linesAdded: 13,
      linesRemoved: 6,
    });
    expect(perFileStats.get('src/a.ts')).toEqual({
      added: 3,
      removed: 1,
      isBinary: false,
    });
    expect(perFileStats.size).toBe(3);
  });

  // 【補足】バイナリファイルは行数を数えられないので、git は追加・削除数を `-` で出力する。
  it('treats `-` counts as binary with zero line deltas', () => {
    const out = '-\t-\timg/logo.png\0';
    const { stats, perFileStats } = parseGitNumstat(out);
    expect(stats.filesCount).toBe(1);
    expect(stats.linesAdded).toBe(0);
    expect(stats.linesRemoved).toBe(0);
    expect(perFileStats.get('img/logo.png')).toEqual({
      added: 0,
      removed: 0,
      isBinary: true,
    });
  });

  // 【補足】ファイル数が多いときは表示用の明細だけ MAX_FILES 件に制限し、合計値は正確に保つ（応答サイズの抑制）。
  it('keeps accurate totals but caps per-file entries at MAX_FILES', () => {
    const tokens: string[] = [];
    const totalFiles = MAX_FILES + 5;
    for (let i = 0; i < totalFiles; i++) {
      tokens.push(`1\t0\tfile${i}.ts`);
    }
    const { stats, perFileStats } = parseGitNumstat(tokens.join('\0') + '\0');
    expect(stats.filesCount).toBe(totalFiles);
    expect(stats.linesAdded).toBe(totalFiles);
    expect(perFileStats.size).toBe(MAX_FILES);
  });

  it('ignores malformed rows without crashing', () => {
    const out = 'garbage-token\0' + '2\t1\tsrc/a.ts\0';
    const { stats, perFileStats } = parseGitNumstat(out);
    expect(stats.filesCount).toBe(1);
    expect(perFileStats.has('src/a.ts')).toBe(true);
  });

  it('preserves literal tabs in tracked filenames via the -z wire format', () => {
    // -z emits the raw path, no C-quoting; `split('\t')` would mis-attribute
    // characters after the first tab, so the parser slices by index.
    // -z は C 言語風のクォートをせず生のパスを出力する。`split('\t')` では最初のタブより後ろの文字を
    // 誤って扱ってしまうので、パーサーは位置（インデックス）で切り出す。
    const out = '1\t2\tweird\tname.ts\0';
    const { perFileStats } = parseGitNumstat(out);
    expect(perFileStats.has('weird\tname.ts')).toBe(true);
    expect(perFileStats.get('weird\tname.ts')).toEqual({
      added: 1,
      removed: 2,
      isBinary: false,
    });
  });

  it('combines rename-pair tokens into a single entry keyed by the new path', () => {
    // `-z` rename format: `<a>\t<b>\t\0<old>\0<new>\0`.
    // `-z` でのリネームの形式: `<追加数>\t<削除数>\t\0<旧パス>\0<新パス>\0`（パス欄が空で、続く 2 トークンが旧・新）。
    const out = '0\t0\t\0' + 'src/old.ts\0' + 'src/new.ts\0';
    const { stats, perFileStats } = parseGitNumstat(out);
    expect(stats.filesCount).toBe(1);
    // Keyed by the new path so the single-file endpoint can address it; the
    // old path is carried for display.
    // 単一ファイル用エンドポイントから参照できるよう新しいパスをキーにし、旧パスは表示用に保持する。
    expect(perFileStats.has('src/new.ts')).toBe(true);
    expect(perFileStats.get('src/new.ts')?.oldPath).toBe('src/old.ts');
  });
});

// 【補足】parseDeletedFromNameStatus: `git diff --name-status -z` の出力から、削除（D）されたパスの集合を取り出す。
// 差分表示で「削除されたファイル」を区別するために使う。
describe('parseDeletedFromNameStatus', () => {
  it('extracts D-status paths and ignores M/A entries', () => {
    const out = 'D\0gone.txt\0M\0kept.txt\0A\0added.txt\0D\0also-gone.txt\0';
    expect(parseDeletedFromNameStatus(out)).toEqual(
      new Set(['gone.txt', 'also-gone.txt']),
    );
  });

  it('skips both halves of rename and copy entries', () => {
    // Renames/copies span three tokens: `R<score>\0<old>\0<new>\0`. Neither
    // path is "deleted" in the user sense: the file lives on under the new
    // name.
    // リネーム／コピーは 3 トークンにまたがる: `R<類似度>\0<旧>\0<新>\0`。どちらのパスも
    // ユーザーの感覚では「削除」ではない。ファイルは新しい名前で存続しているため。
    const out =
      'R100\0old.txt\0new.txt\0' + 'C75\0src.txt\0copy.txt\0' + 'D\0gone.txt\0';
    expect(parseDeletedFromNameStatus(out)).toEqual(new Set(['gone.txt']));
  });

  it('preserves NUL-safe paths (tabs, non-ASCII)', () => {
    // -z keeps raw bytes — same guarantee as the numstat path.
    // -z は生のバイト列を保つ。numstat 側と同じ保証。
    const out = 'D\0tab\there.txt\0D\0日本語.txt\0';
    expect(parseDeletedFromNameStatus(out)).toEqual(
      new Set(['tab\there.txt', '日本語.txt']),
    );
  });

  it('handles empty input', () => {
    expect(parseDeletedFromNameStatus('')).toEqual(new Set());
  });
});

// 【補足】parseShortstat: `git diff --shortstat` の 1 行要約（"3 files changed, 42 insertions(+), 7 deletions(-)"）を解析する。
// 追加のみ・削除のみのときは該当部分が省略されるので、その形式にも対応する。
describe('parseShortstat', () => {
  it('parses the full form', () => {
    expect(
      parseShortstat(' 3 files changed, 42 insertions(+), 7 deletions(-)'),
    ).toEqual({ filesCount: 3, linesAdded: 42, linesRemoved: 7 });
  });

  it('parses additions-only and deletions-only forms', () => {
    expect(parseShortstat(' 1 file changed, 5 insertions(+)')).toEqual({
      filesCount: 1,
      linesAdded: 5,
      linesRemoved: 0,
    });
    expect(parseShortstat(' 2 files changed, 3 deletions(-)')).toEqual({
      filesCount: 2,
      linesAdded: 0,
      linesRemoved: 3,
    });
  });

  it('returns null on garbage input', () => {
    expect(parseShortstat('not a shortstat')).toBeNull();
  });
});

// 【補足】parseGitDiff: unified diff 形式のテキストをファイルごとの hunk（変更のかたまり）の配列に変換する。
// hunk ヘッダー `@@ -旧開始,旧行数 +新開始,新行数 @@` から位置情報を取り、続く行（' ' 文脈、'-' 削除、'+' 追加）を集める。
describe('parseGitDiff', () => {
  const sampleDiff = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 line one
-removed
+added
+added two
 line three
diff --git a/src/b.ts b/src/b.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/b.ts
@@ -0,0 +1,2 @@
+hello
+world
`;

  it('produces structured hunks for each file', () => {
    const result = parseGitDiff(sampleDiff);
    expect([...result.keys()]).toEqual(['src/a.ts', 'src/b.ts']);

    const aHunks = result.get('src/a.ts')!;
    expect(aHunks).toHaveLength(1);
    expect(aHunks[0]).toMatchObject({
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 4,
    });
    expect(aHunks[0].lines).toEqual([
      ' line one',
      '-removed',
      '+added',
      '+added two',
      ' line three',
    ]);

    const bHunks = result.get('src/b.ts')!;
    expect(bHunks[0].lines).toEqual(['+hello', '+world']);
  });

  // 【補足】ファイル末尾に改行がないことを示す git の特殊行 `\ No newline at end of file` を捨てずに残す。
  it('preserves the "\\ No newline at end of file" marker', () => {
    const diff = `diff --git a/f.txt b/f.txt
--- a/f.txt
+++ b/f.txt
@@ -1 +1 @@
-line
\\ No newline at end of file
+line
`;
    const result = parseGitDiff(diff);
    expect(result.get('f.txt')![0].lines).toEqual([
      '-line',
      '\\ No newline at end of file',
      '+line',
    ]);
  });

  it('skips a stray no-newline marker before any hunk header without throwing', () => {
    // A malformed/truncated diff can carry a `\` line before any `@@`; the
    // pre-hunk guard skips it instead of throwing on a null currentHunk
    // (which would lose every subsequent file's hunks).
    // 壊れた／途中で切れた diff では、`@@` より前に `\` 行が来ることがある。hunk 開始前のガードは、
    // null の currentHunk に対して例外を投げる代わりにその行を読み飛ばす
    // （例外になると、以降のすべてのファイルの hunk が失われる）。
    const diff = `diff --git a/f.txt b/f.txt
--- a/f.txt
+++ b/f.txt
\\ No newline at end of file
@@ -1 +1 @@
-line
+line
`;
    const result = parseGitDiff(diff);
    expect(result.get('f.txt')![0].lines).toEqual(['-line', '+line']);
  });

  it('returns empty map on empty input', () => {
    expect(parseGitDiff('').size).toBe(0);
    expect(parseGitDiff('   \n').size).toBe(0);
  });

  // 【補足】1 ファイルの行数上限（MAX_LINES_PER_FILE）を 50 行超える diff を作り、切り詰めを検証する。
  // 巨大な差分をそのまま UI に送るとメモリ・描画コストが膨らむため、上限で打ち切る。
  const n = MAX_LINES_PER_FILE + 50;
  const bigDiff = `diff --git a/big.ts b/big.ts
index 1111111..2222222 100644
--- a/big.ts
+++ b/big.ts
@@ -1,${n} +1,${n} @@
${Array.from({ length: n }, (_, i) => ` line${i}`).join('\n')}
`;

  it('caps per-file lines at MAX_LINES_PER_FILE', () => {
    const hunk = parseGitDiff(bigDiff).get('big.ts')![0];
    expect(hunk.lines.length).toBe(MAX_LINES_PER_FILE);
  });

  it('records the capped file in the provided truncatedPaths set', () => {
    const truncatedPaths = new Set<string>();
    parseGitDiff(bigDiff, truncatedPaths);
    // The caller keys its `truncated` flag off this set, so it must name the
    // file that actually lost lines to the cap.
    // 呼び出し側はこの集合を元に `truncated` フラグを立てるので、上限によって実際に行が削られた
    // ファイルの名前が入っていなければならない。
    expect(truncatedPaths.has('big.ts')).toBe(true);
  });
});

// 【補足】fetchGitDiff(cwd): 作業ツリー vs HEAD の差分の「統計」（ファイル数・追加/削除行数・ファイル別集計）を返す。
// 追跡済みファイルは git diff の numstat、未追跡ファイルは自前でファイルを読んで行数を数える。
// リポジトリ外やマージ中などの一時的な状態では null を返す（UI は差分表示を出さない）。
describe('fetchGitDiff', () => {
  useFreshRepo();

  it('returns null when not in a git repo', () =>
    inPlainDir(async (plain) => {
      expect(await fetchGitDiff(plain)).toBeNull();
    }));

  it('captures tracked modifications and counts lines in untracked text files', async () => {
    await commit(repo, { 'tracked.txt': 'one\ntwo\nthree\n' });
    await write(repo, {
      'tracked.txt': 'one\ntwo\nthree\nfour\n',
      'new.txt': 'brand new\nsecond\n',
    });

    const result = await diffOf(repo);
    expect(result.stats.filesCount).toBe(2);
    // Tracked: +1 from adding `four`. Untracked `new.txt`: 2 lines.
    // 追跡済み: `four` の追加で +1。未追跡の `new.txt`: 2 行。
    expect(result.stats.linesAdded).toBe(3);
    expect(result.perFileStats.get('tracked.txt')?.added).toBe(1);
    expect(result.perFileStats.get('new.txt')).toEqual(untrackedEntry(2));
  });

  it('marks oversized untracked text files as truncated', async () => {
    await commit(repo, { 'seed.txt': 'x\n' });
    // 1.5 MB (15,000 × 100-byte lines) exceeds UNTRACKED_READ_CAP_BYTES
    // (1 MB), so the counter sees only part of it. The flag lets the UI mark
    // `+N` as a lower bound instead of silently under-reporting.
    // 1.5 MB（100 バイトの行 × 15,000 行）は UNTRACKED_READ_CAP_BYTES（1 MB）を超えるので、
    // カウンタはその一部しか見ない。このフラグにより、UI は黙って少なく報告する代わりに
    // `+N` を下限値として表示できる。
    const totalLines = 15_000;
    await write(repo, {
      'big.log': ('a'.repeat(99) + '\n').repeat(totalLines),
    });

    const entry = (await diffOf(repo)).perFileStats.get('big.log');
    expect(entry?.isUntracked).toBe(true);
    expect(entry?.isBinary).toBe(false);
    expect(entry?.truncated).toBe(true);
    // At most UNTRACKED_READ_CAP_BYTES / 100 = 10,000 lines were counted.
    // 数えられたのは最大で UNTRACKED_READ_CAP_BYTES / 100 = 10,000 行。
    expect(entry?.added).toBeGreaterThan(0);
    expect(entry!.added).toBeLessThan(totalLines);
  });

  it('flags untracked binary files without counting lines', async () => {
    await commit(repo, { 'seed.txt': 'x\n' });
    // A NUL byte in the first few bytes is git's own binary heuristic.
    // 先頭付近に NUL バイトがあることは、git 自身がバイナリ判定に使う経験則。
    await write(repo, { 'blob.bin': Buffer.from([0x89, 0x00, 0xff, 0x10]) });

    const result = await diffOf(repo);
    expect(result.perFileStats.get('blob.bin')).toEqual(
      untrackedEntry(0, true),
    );
    // Binary bytes must not contaminate the linesAdded total.
    // バイナリのバイト列が linesAdded の合計に混入してはならない。
    expect(result.stats.linesAdded).toBe(0);
  });

  it('returns zero stats on a clean working tree', async () => {
    await commit(repo, { 'a.txt': 'hello\n' });

    const result = await diffOf(repo);
    expect(result.stats).toEqual({
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
    });
    expect(result.perFileStats.size).toBe(0);
  });

  it('returns null during a transient merge state', async () => {
    await commit(repo, { 'a.txt': 'hello\n' });
    // Fake a merge in progress by writing MERGE_HEAD.
    // MERGE_HEAD を書き込んで、マージ進行中の状態を偽装する。
    // 【補足】マージ中は作業ツリーが過渡的でコンフリクトマーカー等を含むため、差分を出さない設計。
    await write(repo, { '.git/MERGE_HEAD': ZERO_SHA });
    expect(await fetchGitDiff(repo)).toBeNull();
    expect((await fetchGitDiffHunks(repo)).size).toBe(0);
  });
});

// 【補足】fetchGitDiffHunks(cwd): 変更のある全追跡ファイルについて、パス → hunk 配列 の Map を返す。
// ファイル名の特殊文字（タブ、" b/" を含む名前）で git 出力の解析を誤らないことが主な検証点。
describe('fetchGitDiffHunks', () => {
  useFreshRepo();

  it('returns hunks for modified tracked files', async () => {
    await commit(repo, { 'a.txt': 'one\ntwo\nthree\n' });
    await write(repo, { 'a.txt': 'one\nTWO\nthree\n' });
    const fileHunks = (await fetchGitDiffHunks(repo)).get('a.txt');
    expect(fileHunks).toBeDefined();
    const lines = fileHunks![0].lines;
    expect(lines.some((l: string) => l.startsWith('-two'))).toBe(true);
    expect(lines.some((l: string) => l.startsWith('+TWO'))).toBe(true);
  });

  it('preserves content lines that start with --- / +++ / index', async () => {
    await commit(repo, {
      'notes.md': 'keep\n---a/foo\n+++b/bar\nindex deadbeef\nkeep2\n',
    });
    // Remove every diff-lookalike line; they must still round-trip through
    // parseGitDiff even though their prefixes match file-header sentinels.
    // diff に似た行をすべて削除する。先頭がファイルヘッダーの目印（--- / +++ / index）と一致していても、
    // それらは parseGitDiff を通して正しく往復しなければならない。
    await write(repo, { 'notes.md': 'keep\nkeep2\n' });
    const fileHunks = (await fetchGitDiffHunks(repo)).get('notes.md');
    expect(fileHunks).toBeDefined();
    const removed = fileHunks!.flatMap((h) =>
      h.lines.filter((l: string) => l.startsWith('-')),
    );
    expect(removed).toEqual(
      expect.arrayContaining(['----a/foo', '-+++b/bar', '-index deadbeef']),
    );
  });

  it('keys hunks by the real path for files with tabs in the name (C-quoted in diff output)', async () => {
    // Git C-quotes tabs/newlines/quotes (`+++ "b/tab\there.txt"`) even with
    // `core.quotepath=false`. Without the unquote step in `extractFilePath`,
    // fetchGitDiffHunks would silently drop the file's hunks.
    // git は `core.quotepath=false` でも、タブ・改行・引用符を C 言語風にクォートする
    // （`+++ "b/tab\there.txt"`）。`extractFilePath` のアンクォート処理がなければ、
    // fetchGitDiffHunks はそのファイルの hunk を黙って落としてしまう。
    const weirdName = 'tab\there.txt';
    try {
      await write(repo, { [weirdName]: 'x\n' });
    } catch {
      return; // Filesystem refused tab in name (e.g. Windows NTFS). （ファイルシステムが名前中のタブを拒否した場合。例: Windows の NTFS）
    }
    await commit(repo, {});
    await write(repo, { [weirdName]: 'y\n' });

    const hunks = await fetchGitDiffHunks(repo);
    expect([...hunks.keys()]).toEqual([weirdName]);
    const lines = hunks.get(weirdName)![0].lines;
    expect(lines.some((l) => l.startsWith('-x'))).toBe(true);
    expect(lines.some((l) => l.startsWith('+y'))).toBe(true);
  });

  it('keys hunks by the real path for files whose name contains " b/"', async () => {
    await fs.mkdir(path.join(repo, 'a b'), { recursive: true });
    await commit(repo, { 'a b/c.txt': 'x\n' });
    await write(repo, { 'a b/c.txt': 'y\n' });

    const hunks = await fetchGitDiffHunks(repo);
    // `diff --git a/a b/c.txt b/a b/c.txt` is ambiguous to split; the parser
    // must anchor on `+++ b/<path>\t` instead.
    // `diff --git a/a b/c.txt b/a b/c.txt` はどこで区切るか曖昧なので、パーサーは代わりに
    // `+++ b/<パス>\t` の行を基準にしなければならない。
    expect([...hunks.keys()]).toEqual(['a b/c.txt']);
  });

  it('handles multi-hunk diffs', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line${i}`);
    await commit(repo, { 'big.txt': lines.join('\n') + '\n' });
    lines[2] = 'CHANGED_EARLY';
    lines[35] = 'CHANGED_LATE';
    await write(repo, { 'big.txt': lines.join('\n') + '\n' });

    const fileHunks = (await fetchGitDiffHunks(repo)).get('big.txt');
    expect(fileHunks).toBeDefined();
    expect(fileHunks!.length).toBeGreaterThanOrEqual(2);
  });
});

// 【補足】fetchGitDiffHunksForFile(cwd, file, oldPath?): 1 ファイル分だけの hunk を返す（UI で
// ファイルを展開したときに呼ばれる）。戻り値は { hunks, truncated } または null。
// 未追跡ファイルは git diff に出ないので「全行追加」の hunk を合成する。
// 外部（daemon のクライアント）から渡されたパスを扱うため、パストラバーサル・リポジトリ外・
// 無視ファイル・FIFO 等を null で拒否することも検証する。
describe('fetchGitDiffHunksForFile', () => {
  useFreshRepo();

  it('returns hunks for a modified tracked file', async () => {
    await commit(repo, { 'a.txt': 'one\ntwo\nthree\n' });
    await write(repo, { 'a.txt': 'one\nTWO\nthree\n' });

    const result = await hunksFor(repo, 'a.txt');
    expect(result.truncated).toBe(false);
    expect(result.hunks[0].lines.some((l) => l === '-two')).toBe(true);
    expect(result.hunks[0].lines.some((l) => l === '+TWO')).toBe(true);
  });

  it('scopes the diff to the requested file only', async () => {
    await commit(repo, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
    await write(repo, { 'a.txt': 'A\n', 'b.txt': 'B\n' });

    const result = await fetchGitDiffHunksForFile(repo, 'a.txt');
    expect(result!.hunks[0].lines.some((l) => l === '+A')).toBe(true);
    // b.txt's change must not leak into a.txt's hunks.
    // b.txt の変更が a.txt の hunk に混入してはならない。
    expect(result!.hunks[0].lines.some((l) => l === '+B')).toBe(false);
  });

  it('returns null for an unchanged tracked file', async () => {
    await commit(repo, { 'a.txt': 'a\n' });
    expect(await fetchGitDiffHunksForFile(repo, 'a.txt')).toBeNull();
  });

  it('returns null during a transient merge state', async () => {
    await commit(repo, { 'a.txt': 'one\n' });
    // Fake a merge in progress; the single-file endpoint must decline just
    // like fetchGitDiff/fetchGitDiffHunks do.
    // マージ進行中を偽装する。単一ファイル用のエンドポイントも fetchGitDiff / fetchGitDiffHunks と
    // 同じように応答を断らなければならない。
    await write(repo, { 'a.txt': 'TWO\n', '.git/MERGE_HEAD': ZERO_SHA });
    expect(await fetchGitDiffHunksForFile(repo, 'a.txt')).toBeNull();
  });

  it('diffs a renamed file old→new when oldPath is provided', async () => {
    await commit(repo, { 'old.txt': 'one\ntwo\nthree\n' });
    // Rename old.txt → new.txt and edit one line.
    // old.txt → new.txt にリネームし、1 行だけ編集する。
    await fs.rm(path.join(repo, 'old.txt'));
    await write(repo, { 'new.txt': 'one\nTWO\nthree\n' });
    await git(repo, 'add', '-A');

    // With the pre-rename path, rename detection yields the actual edit
    // (-two/+TWO with one/three as context) instead of new.txt as fully added.
    // リネーム前のパスを渡すとリネーム検出が働き、new.txt を「全行追加」とするのではなく、
    // 実際の編集（one/three を文脈とした -two/+TWO）が得られる。
    const result = await hunksFor(repo, 'new.txt', 'old.txt');
    const lines = result.hunks.flatMap((h) => h.lines);
    expect(lines).toContain('-two');
    expect(lines).toContain('+TWO');
    expect(lines).toContain(' one');
    expect(lines).not.toContain('+one');
  });

  it('synthesizes an all-added hunk for an untracked file', async () => {
    await commit(repo, { 'a.txt': 'a\n' });
    await write(repo, { 'new.txt': 'x\ny\n' });

    const result = await hunksFor(repo, 'new.txt');
    expect(result.truncated).toBe(false);
    expect(result.hunks).toHaveLength(1);
    expect(result.hunks[0]).toMatchObject({
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: 2,
    });
    expect(result.hunks[0].lines).toEqual(['+x', '+y']);
  });

  // 【補足】行数上限（MAX_LINES_PER_FILE）を 5 行超える内容を作るヘルパー。
  const overCap = () =>
    Array.from({ length: MAX_LINES_PER_FILE + 5 }, (_, i) => `line-${i}`).join(
      '\n',
    ) + '\n';

  it('reports truncation for an untracked file past the line cap', async () => {
    await commit(repo, { 'a.txt': 'a\n' });
    await write(repo, { 'big.txt': overCap() });

    const result = await hunksFor(repo, 'big.txt');
    expect(result.truncated).toBe(true);
    expect(result.hunks[0].lines).toHaveLength(MAX_LINES_PER_FILE);
    // The capped window is the file's head, all-added.
    // 上限内に残るのはファイルの先頭部分で、すべて追加行になる。
    expect(result.hunks[0].lines[0]).toBe('+line-0');
  });

  it('reports truncation for a tracked diff past the parser line cap', async () => {
    await commit(repo, { 'a.txt': 'seed\n' });
    await write(repo, { 'a.txt': overCap() });

    const result = await hunksFor(repo, 'a.txt');
    expect(result.truncated).toBe(true);
    const total = result.hunks.reduce((n, h) => n + h.lines.length, 0);
    expect(total).toBe(MAX_LINES_PER_FILE);
  });

  it('returns null for a binary untracked file', async () => {
    await commit(repo, { 'a.txt': 'a\n' });
    await write(repo, { 'blob.bin': Buffer.from([0, 1, 2, 3]) });
    expect(await fetchGitDiffHunksForFile(repo, 'blob.bin')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'returns null for an untracked FIFO without hanging',
    async () => {
      // `ls-files --others` can list a FIFO; open() on it blocks forever
      // waiting on a writer. synthesizeUntrackedHunk must lstat-gate so
      // expanding it in the diff dialog can't hang the daemon's event loop.
      // `ls-files --others` は FIFO（名前付きパイプ）も列挙し得る。FIFO を open() すると書き手が現れるまで
      // 永遠にブロックする。synthesizeUntrackedHunk は lstat で事前に種類を確認し、diff ダイアログで
      // それを展開しても daemon のイベントループがハングしないようにしなければならない。
      await commit(repo, { 'a.txt': 'a\n' });
      await execFileAsync('mkfifo', [path.join(repo, 'pipe')]);
      expect(await fetchGitDiffHunksForFile(repo, 'pipe')).toBeNull();
    },
  );

  // 【補足】.gitignore で無視されたファイル（秘密情報を含み得る）は未追跡扱いで中身を見せない。
  it('returns null for an ignored file', async () => {
    await commit(repo, { 'a.txt': 'a\n', '.gitignore': 'ignored.log\n' });
    await write(repo, { 'ignored.log': 'secret\n' });
    expect(await fetchGitDiffHunksForFile(repo, 'ignored.log')).toBeNull();
  });

  // 【補足】`..` を含む相対パスや空文字はリポジトリ外を読む恐れがあるので拒否する。
  it('rejects unsafe relative paths (traversal / empty)', async () => {
    expect(await fetchGitDiffHunksForFile(repo, '../outside.txt')).toBeNull();
    expect(await fetchGitDiffHunksForFile(repo, 'a/../../b.txt')).toBeNull();
    expect(await fetchGitDiffHunksForFile(repo, '')).toBeNull();
  });

  it('accepts an absolute path inside the repo and rejects one outside it', async () => {
    await commit(repo, { 'a.txt': 'one\ntwo\n' });
    await write(repo, { 'a.txt': 'one\nTWO\n' });

    const result = await hunksFor(repo, path.join(repo, 'a.txt'));
    expect(result.hunks[0].lines.some((l) => l === '+TWO')).toBe(true);

    // An absolute path outside the git root is rejected.
    // git ルートの外を指す絶対パスは拒否される。
    const outside = path.join(os.tmpdir(), 'elsewhere.txt');
    expect(await fetchGitDiffHunksForFile(repo, outside)).toBeNull();
  });

  it('accepts a literal `..foo` filename at the root (not a traversal)', async () => {
    // `..foo` is not a `..` segment; the absolute-path normalization must
    // allow it (a bare startsWith('..') wrongly rejected it, so the diff
    // viewer could not render such a file).
    // `..foo` は `..` というパス要素ではない。絶対パスの正規化はこれを許可しなければならない
    // （単純な startsWith('..') による判定では誤って拒否され、diff ビューアーがそのようなファイルを
    // 表示できなかった）。
    await commit(repo, { '..foo': 'one\ntwo\n' });
    await write(repo, { '..foo': 'one\nTWO\n' });

    const result = await hunksFor(repo, path.join(repo, '..foo'));
    expect(result.hunks[0].lines.some((l) => l === '+TWO')).toBe(true);
  });

  it('returns null outside a git repo', () =>
    inPlainDir(async (plain) => {
      expect(await fetchGitDiffHunksForFile(plain, 'a.txt')).toBeNull();
    }));
});

/** One `-x`/`+y` hunk for a C-quoted path. */
// （C 言語風にクォートされたパスに対する、`-x`/`+y` の 1 hunk だけの diff 文字列を作る）
const quotedDiff = (name: string, index = '1111111..2222222') =>
  `diff --git "a/${name}" "b/${name}"
index ${index} 100644
--- "a/${name}"
+++ "b/${name}"
@@ -1 +1 @@
-x
+y
`;

// 【補足】git はファイル名に制御文字・引用符・非 ASCII などがあると、パスを "..." で囲み
// C 言語風のエスケープ（\t, \n, \346 のような 8 進数）で出力する。ここではそれを正しく元の名前に
// 戻せること（unquoteCStylePath）を検証する。キーが実ファイル名と一致しないと hunk が表示されない。
describe('parseGitDiff C-quoted path support', () => {
  it('decodes `+++ "b/..."` headers for files with tabs in the name', () => {
    // Reproduces wenshao Critical (PR #3491 line 615): without C-quote
    // decoding, `extractFilePath` rejects the quoted +++ line and the
    // hunks are silently dropped.
    // wenshao 氏の Critical 指摘（PR #3491 の 615 行目）の再現: C 言語風クォートを解除しないと、
    // `extractFilePath` がクォートされた +++ 行を受け付けず、hunk が黙って捨てられる。
    const diff = `diff --git "a/tab\\there.txt" "b/tab\\there.txt"
index 1111111..2222222 100644
--- "a/tab\\there.txt"
+++ "b/tab\\there.txt"
@@ -1 +1,2 @@
 a
+b
`;
    const result = parseGitDiff(diff);
    expect([...result.keys()]).toEqual(['tab\there.txt']);
    expect(result.get('tab\there.txt')![0].lines).toEqual([' a', '+b']);
  });

  it('decodes octal escapes in quoted paths (legacy quotepath=true output)', () => {
    // Even with `core.quotepath=false` on our git invocations, callers could
    // feed us output from another command. \346\226\207 is UTF-8 for `文`.
    // 自前の git 呼び出しでは `core.quotepath=false` を付けているが、呼び出し元が別のコマンドの出力を
    // 渡してくる可能性がある。\346\226\207 は `文` の UTF-8 バイト列（8 進数表記）。
    const result = parseGitDiff(quotedDiff('\\346\\226\\207.txt'));
    expect([...result.keys()]).toEqual(['文.txt']);
  });

  it('preserves non-BMP code points in quoted paths instead of splitting surrogates', () => {
    // Reproduces wenshao Critical (PR #3491 line 504): the previous walker
    // advanced one UTF-16 code unit at a time, so a non-BMP codepoint (🚀,
    // U+1F680) next to a forced-quoting byte (here a TAB) decoded as two lone
    // surrogates → two replacement characters, corrupting the hunk key.
    // wenshao 氏の Critical 指摘（PR #3491 の 504 行目）の再現: 以前の走査処理は UTF-16 のコードユニット
    // 単位で 1 つずつ進んでいたので、強制クォートの原因となるバイト（ここでは TAB）の隣にある
    // BMP 外のコードポイント（🚀, U+1F680）が、2 つの孤立したサロゲートとしてデコードされ、
    // 2 つの置換文字（�）になって hunk のキーが壊れていた。
    // 【補足】JavaScript の文字列は UTF-16 なので、絵文字など U+10000 以上の文字は 2 つのコードユニット
    // （サロゲートペア）で表される。Java の char と同じ事情。
    const result = parseGitDiff(quotedDiff('\\t🚀.txt'));
    expect([...result.keys()]).toEqual(['\t🚀.txt']);
  });

  it('decodes the remaining C-style escapes (\\a, \\b, \\f, \\v)', () => {
    // Reproduces wenshao Critical (PR #3491 line 552): the previous switch
    // dropped the leading backslash for these escapes, turning `\a` / `\b` /
    // `\f` / `\v` into plain `a` / `b` / `f` / `v`, so the hunk key did not
    // match the real on-disk filename.
    // wenshao 氏の Critical 指摘（PR #3491 の 552 行目）の再現: 以前の switch はこれらのエスケープで
    // 先頭のバックスラッシュを落としてしまい、`\a` / `\b` / `\f` / `\v` が単なる `a` / `b` / `f` / `v` に
    // なっていた。そのため hunk のキーがディスク上の実ファイル名と一致しなかった。
    const diff =
      quotedDiff('bell\\afile.txt') +
      quotedDiff('back\\bspace.txt', '3333333..4444444') +
      quotedDiff('form\\ffeed.txt', '5555555..6666666') +
      quotedDiff('vert\\vtab.txt', '7777777..8888888');
    const result = parseGitDiff(diff);
    expect([...result.keys()]).toEqual([
      'bell\x07file.txt',
      'back\x08space.txt',
      'form\x0cfeed.txt',
      'vert\x0btab.txt',
    ]);
  });
});

// 【補足】`diff --git a/<旧> b/<新>` ヘッダーは空白を含む名前だと区切りが曖昧になる。
// パーサーがどの行（+++ / --- / rename to）からパスを取るかの優先順位を検証する。
describe('parseGitDiff path disambiguation', () => {
  it('keys hunks by the real path when the filename contains " b/"', () => {
    // `a b/c.txt` produces `diff --git a/a b/c.txt b/a b/c.txt`, which is
    // ambiguous to split on ` b/`. Git appends a TAB on the `---`/`+++` lines
    // when the path contains whitespace — that's the unambiguous anchor.
    // `a b/c.txt` からは `diff --git a/a b/c.txt b/a b/c.txt` が出力され、` b/` で区切るのは曖昧。
    // git はパスに空白が含まれると `---`/`+++` 行の末尾に TAB を付けるので、それが曖昧さのない目印になる。
    const diff = `diff --git a/a b/c.txt b/a b/c.txt
index 111..222 100644
--- a/a b/c.txt\t
+++ b/a b/c.txt\t
@@ -1 +1 @@
-x
+y
`;
    const result = parseGitDiff(diff);
    expect([...result.keys()]).toEqual(['a b/c.txt']);
    expect(result.get('a b/c.txt')![0].lines).toEqual(['-x', '+y']);
  });

  it('uses `rename to` for renames, ignoring the ambiguous header', () => {
    const diff = `diff --git a/old name.txt b/renamed name.txt
similarity index 100%
rename from old name.txt
rename to renamed name.txt
`;
    // No hunks, so nothing to key, but the extractor must not confuse paths.
    // The block is dropped for lack of `@@` lines, the existing behavior for
    // mode-only / rename-only changes.
    // hunk が無いのでキーにするものは無いが、抽出処理がパスを取り違えてはならない。
    // `@@` 行が無いのでこのブロックは捨てられる。これはモード変更のみ／リネームのみの変更に対する既存の挙動。
    const result = parseGitDiff(diff);
    expect(result.size).toBe(0);
  });

  // 【補足】削除ファイルでは +++ が /dev/null になるので、--- 側のパスを使う。
  it('falls back to `--- a/<path>` when the file was deleted', () => {
    const diff = `diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 111..000
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
`;
    expect([...parseGitDiff(diff).keys()]).toEqual(['gone.txt']);
  });

  // 【補足】新規ファイルでは --- が /dev/null になるので、+++ 側のパスを使う。
  it('uses `+++ b/<path>` for newly-created files', () => {
    const diff = `diff --git a/new.txt b/new.txt
new file mode 100644
index 000..111
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hi
`;
    expect([...parseGitDiff(diff).keys()]).toEqual(['new.txt']);
  });
});

// 【補足】hunk の無いブロック（パーミッション変更のみ等）は結果に含めず、ファイル数は MAX_FILES で打ち切る。
describe('parseGitDiff edge cases', () => {
  it('drops file blocks that have no `@@` hunk header', () => {
    const noHunk = `diff --git a/foo.ts b/foo.ts
old mode 100644
new mode 100755
`;
    expect(parseGitDiff(noHunk).size).toBe(0);
  });

  it('stops collecting once MAX_FILES files have been parsed', () => {
    const blocks: string[] = [];
    for (let i = 0; i < MAX_FILES + 5; i++) {
      blocks.push(
        `diff --git a/f${i}.ts b/f${i}.ts
--- a/f${i}.ts
+++ b/f${i}.ts
@@ -1,1 +1,1 @@
-x
+y
`,
      );
    }
    const result = parseGitDiff(blocks.join(''));
    expect(result.size).toBe(MAX_FILES);
  });
});

// 【補足】1 ファイルの diff が MAX_DIFF_SIZE_BYTES を超える場合はそのファイルだけ丸ごと除外し、他は残す。
describe('parseGitDiff size/line caps', () => {
  it('skips files whose raw diff exceeds MAX_DIFF_SIZE_BYTES', () => {
    const header = `diff --git a/small.ts b/small.ts
--- a/small.ts
+++ b/small.ts
@@ -1,1 +1,1 @@
-a
+b
`;
    const bigBody = 'x'.repeat(MAX_DIFF_SIZE_BYTES + 10);
    const bigDiff = `diff --git a/big.ts b/big.ts
--- a/big.ts
+++ b/big.ts
@@ -1,1 +1,1 @@
-${bigBody}
+b
`;
    const result = parseGitDiff(header + bigDiff);
    expect(result.has('small.ts')).toBe(true);
    expect(result.has('big.ts')).toBe(false);
  });
});

// 【補足】resolveGitDir(cwd): 作業ディレクトリから実際の gitdir を求める。通常は `<repo>/.git`、
// リンク worktree では `.git` ファイルの `gitdir:` ポインタ先（`<main>/.git/worktrees/<名前>`）を返す。
// ./gitDirect.ts もこの関数を共有している。
describe('resolveGitDir', () => {
  useFreshRepo();

  it('returns the .git directory for a regular repo', async () => {
    const resolved = await resolveGitDir(repo);
    expect(resolved).toBe(path.join(repo, '.git'));
  });

  it('follows the gitdir pointer for linked worktrees', async () => {
    await commit(repo, { 'a.txt': 'hi\n' });
    const wtPath = await addWorktree(repo);

    const resolved = await resolveGitDir(wtPath);
    expect(resolved).not.toBeNull();
    // Git writes the linked-worktree pointer with forward slashes even on
    // Windows (`gitdir: C:/.../main/.git/worktrees/wt`) and we surface it
    // verbatim, so match either separator.
    // git は Windows でもリンク worktree のポインタをスラッシュで書き（`gitdir: C:/.../main/.git/worktrees/wt`）、
    // こちらはそれをそのまま返すので、どちらの区切り文字にもマッチさせる。
    expect(resolved).toMatch(/[/\\]\.git[/\\]worktrees[/\\]/);

    // A merge in progress inside the linked worktree's gitdir must make
    // `fetchGitDiff` short-circuit; this would silently fail if transient
    // detection only looked at `<wt>/.git/MERGE_HEAD`.
    // リンク worktree の gitdir 内でマージが進行中なら `fetchGitDiff` は即座に null を返さなければならない。
    // 一時状態の検出が `<wt>/.git/MERGE_HEAD` しか見ていなかったら、これは黙って失敗していたはず
    // （worktree の `.git` はファイルなので、その下に MERGE_HEAD は存在しない）。
    await fs.writeFile(path.join(resolved!, 'MERGE_HEAD'), ZERO_SHA);
    expect(await fetchGitDiff(wtPath)).toBeNull();
  });
});

// 【補足】getGitWorkingTreeStatus: ブランチ・ahead/behind・変更数・stash 数・進行中の操作（merge 等）を返す。
// ここでは「stash（refs/stash）はリポジトリ全体で共有、MERGE_HEAD 等は worktree ごと」という
// git の仕様どおりに、worktree から見た値が正しく出ることを検証する。
describe('getGitWorkingTreeStatus stash count in a linked worktree', () => {
  useFreshRepo({ 'a.txt': 'hi\n' });
  beforeEach(async () => {
    // Two entries so the assertion cannot pass on an off-by-one.
    // 2 件にしておくことで、1 つずれた（off-by-one）実装ではアサーションが通らないようにする。
    await write(repo, { 'a.txt': 'one\n' });
    await git(repo, 'stash', '-q');
    await write(repo, { 'a.txt': 'two\n' });
    await git(repo, 'stash', '-q');
  });

  it('counts the shared stash from inside a linked worktree', async () => {
    const wtPath = await addWorktree(repo);
    // The stash is one ref for the whole repository, so `git stash list`
    // reports both entries from either working tree. Reading the reflog from
    // the per-worktree gitdir found nothing and reported 0.
    // stash はリポジトリ全体で 1 つの ref なので、`git stash list` はどちらの作業ツリーからでも 2 件を報告する。
    // worktree 固有の gitdir から reflog を読んでいた実装は何も見つけられず 0 を報告していた。
    expect((await getGitWorkingTreeStatus(wtPath))?.stashCount).toBe(2);
    // Same number from the main worktree: the two must not diverge.
    // メインの worktree からも同じ件数: 両者が食い違ってはならない。
    expect((await getGitWorkingTreeStatus(repo))?.stashCount).toBe(2);
  });

  it('still reports the per-worktree operation, not the shared one', async () => {
    // Guards against over-correcting: only refs are shared. MERGE_HEAD and
    // friends are per-worktree, so redirecting everything to the common dir
    // would make a merge in one worktree appear in all of them.
    // 修正のしすぎを防ぐガード: 共有されるのは ref だけ。MERGE_HEAD などは worktree ごとのものなので、
    // すべてを共通ディレクトリ（common dir）に向けてしまうと、1 つの worktree でのマージが全 worktree に現れてしまう。
    const wtPath = await addWorktree(repo);
    await write(repo, { '.git/MERGE_HEAD': ZERO_SHA });

    expect((await getGitWorkingTreeStatus(repo))?.operation).toBe('merge');
    expect((await getGitWorkingTreeStatus(wtPath))?.operation).toBeUndefined();
  });

  it('still counts the stash in a plain repository', async () => {
    expect((await getGitWorkingTreeStatus(repo))?.stashCount).toBe(2);
  });
});

// 【補足】マージ以外の一時状態（cherry-pick・revert・rebase の途中）でも差分取得を止めることを確認する。
// rebase は状態をファイルでなくディレクトリ（rebase-merge / rebase-apply）で持つので両方を試す。
// `as const` は配列をタプル型（各要素がリテラル型）として扱わせ、name・kind の型を厳密にする。
describe('fetchGitDiff transient-state detection', () => {
  useFreshRepo({ 'a.txt': 'hi\n' });

  it.each([
    ['CHERRY_PICK_HEAD', 'file'],
    ['REVERT_HEAD', 'file'],
    ['rebase-merge', 'dir'],
    ['rebase-apply', 'dir'],
  ] as const)('short-circuits when %s is present (%s)', async (name, kind) => {
    const target = path.join(repo, '.git', name);
    if (kind === 'dir') {
      await fs.mkdir(target);
    } else {
      await fs.writeFile(target, '0\n');
    }
    expect(await fetchGitDiff(repo)).toBeNull();
    expect((await fetchGitDiffHunks(repo)).size).toBe(0);
  });
});

// 【補足】追跡済みファイルの名前が特殊でも、perFileStats のキーが実ファイル名になることを確認する。
describe('fetchGitDiff tracked-file filename robustness', () => {
  useFreshRepo();

  it('keeps the real filename for tracked files that contain a tab', async () => {
    const weirdName = 'tab\there.txt';
    try {
      await write(repo, { [weirdName]: 'x\n' });
    } catch {
      return; // Filesystem refused the name; nothing to assert. （ファイルシステムがこの名前を拒否した。検証することは無い）
    }
    await commit(repo, {});
    await write(repo, { [weirdName]: 'y\n' });

    const result = await diffOf(repo);
    // Plain --numstat would C-quote this as `"tab\\there.txt"` and the key
    // would not match the real path; `--numstat -z` gives the raw bytes.
    // 素の --numstat ではこれが `"tab\\there.txt"` と C 言語風にクォートされ、キーが実パスと一致しない。
    // `--numstat -z` なら生のバイト列が得られる。
    expect(result.perFileStats.has(weirdName)).toBe(true);
    expect(result.perFileStats.has(`"tab\\there.txt"`)).toBe(false);
  });

  it('keys a rename by its new path and carries the old path', async () => {
    await commit(repo, { 'old.txt': 'x\n' });
    await git(repo, 'mv', 'old.txt', 'new.txt');

    const result = await diffOf(repo);
    // Keyed by the current path so the row can expand; the old path is
    // carried for display instead of the synthetic `old => new` string
    // (which git cannot address).
    // 行を展開できるよう現在のパスをキーにする。旧パスは、合成された `old => new` という文字列
    // （git ではこれでファイルを指定できない）の代わりに表示用として保持する。
    expect(result.perFileStats.get('new.txt')?.oldPath).toBe('old.txt');
  });
});

// 【補足】ReDoS（正規表現のバックトラックが爆発してCPUを占有する DoS）への対策を検証する。
describe('parseShortstat ReDoS guard', () => {
  it('runs in bounded time on pathological input', () => {
    // CodeQL #137 flagged the previous regex as polynomial on many `0`s.
    // After hardening (anchors + bounded digit runs), even 1e5 `0`s parse fast.
    // CodeQL #137 が、以前の正規表現は `0` が大量にあると多項式時間になると指摘した。
    // 強化後（アンカーと桁数を制限した数字の連続）は、`0` が 10 万個あっても高速に解析できる。
    const adversarial = `${'0'.repeat(100_000)} files changed, ${'0'.repeat(
      100_000,
    )} insertions(+)`;
    const start = Date.now();
    const result = parseShortstat(adversarial);
    const elapsed = Date.now() - start;
    // The bounded regex either rejects (too long for \d{1,10}) or matches
    // trivially; either way it must not spin.
    // 上限付きの正規表現は（\d{1,10} には長すぎるので）拒否するか、自明にマッチするかのどちらか。
    // いずれにせよ空回りしてはならない。
    // 【補足】expectWithinLatencyBudget は CI の並列実行で遅くなる分を係数で吸収する時間上限アサーション。
    expectWithinLatencyBudget(elapsed, 250, { poolMultiplier: 20 });
    expect(result).toBeNull();
  });
});

// 【補足】日本語ファイル名が `\346\227\245...` のような 8 進エスケープにならず、そのままキーになることを確認する
// （本体は git に `-c core.quotepath=false` を渡している）。
describe('fetchGitDiff non-ASCII filenames', () => {
  useFreshRepo();

  it('does not octal-escape UTF-8 filenames via core.quotepath', async () => {
    const fname = '日本語.txt';
    await commit(repo, { [fname]: 'alpha\n' });
    await write(repo, { [fname]: 'beta\n' });

    const result = await diffOf(repo);
    expect(result.perFileStats.has(fname)).toBe(true);
    // Make sure we didn't end up with an octal-escaped key instead.
    // 代わりに 8 進エスケープされたキーになっていないことを確かめる。
    for (const key of result.perFileStats.keys()) {
      expect(key).not.toMatch(/\\\d{3}/);
    }
  });
});

// 【補足】未追跡ファイルの名前に改行が含まれても、1 件として正しく数えることを確認する（`git ls-files --others -z`）。
describe('fetchGitDiff untracked with special filenames', () => {
  useFreshRepo({ 'seed.txt': 'x\n' });

  it('counts an untracked file whose name contains a newline as one entry', async () => {
    // Some (e.g. Windows) filesystems reject `\n` in names; POSIX accepts it.
    // 一部の（例: Windows の）ファイルシステムは名前中の `\n` を拒否するが、POSIX は受け付ける。
    const weirdName = 'line1\nline2.txt';
    try {
      await write(repo, { [weirdName]: 'content\n' });
    } catch {
      // Filesystem refused newline in name — nothing to assert here.
      // ファイルシステムが名前中の改行を拒否した。ここで検証することは無い。
      return;
    }

    const result = await diffOf(repo);
    // Without `-z`, `ls-files` would quote this as `"line1\nline2.txt"` and
    // split-on-\n would produce two phantom entries. With `-z` we get exactly
    // one entry, keyed by the real name.
    // `-z` が無いと `ls-files` はこれを `"line1\nline2.txt"` とクォートし、\n で分割すると
    // 存在しないエントリが 2 つできてしまう。`-z` を使えば実名をキーにした 1 エントリだけになる。
    expect(result.stats.filesCount).toBe(1);
    expect(result.perFileStats.has(weirdName)).toBe(true);
  });
});

// 【補足】サブディレクトリから呼ばれても、リポジトリ全体の変更を、ルート相対のパスで一貫して返すことを確認する。
describe('fetchGitDiff invocation from a subdirectory', () => {
  useFreshRepo();

  it('returns repo-wide changes with consistent repo-root-relative path keys', async () => {
    // Reproduces wenshao Critical (PR #3491 line 63): from a subdir,
    // `git diff --numstat` emitted repo-root-relative keys but
    // `ls-files --others` was scoped to cwd, so untracked files outside the
    // subdir were silently dropped and the path basis was inconsistent.
    // wenshao 氏の Critical 指摘（PR #3491 の 63 行目）の再現: サブディレクトリから実行すると、
    // `git diff --numstat` はリポジトリルート相対のキーを出す一方、`ls-files --others` は cwd に限定されていた。
    // そのためサブディレクトリ外の未追跡ファイルが黙って落ち、パスの基準も不揃いになっていた。
    await fs.mkdir(path.join(repo, 'sub'), { recursive: true });
    await commit(repo, { 'sub/tracked.txt': 'x\n', 'rootkeep.txt': 'k\n' });
    await write(repo, {
      'sub/tracked.txt': 'y\n', // tracked, modified inside the subdir （追跡済み。サブディレクトリ内で変更）
      'rootnew.txt': 'fresh\n', // untracked, at the repo root （未追跡。リポジトリのルート直下）
      'sub/subnew.txt': 'a\nb\n', // untracked, inside the subdir （未追跡。サブディレクトリ内）
    });

    // Invoke fetchGitDiff with cwd pointing at the SUBDIR, not the root.
    // ルートではなくサブディレクトリを cwd にして fetchGitDiff を呼ぶ。
    const result = await diffOf(path.join(repo, 'sub'));
    const keys = [...result.perFileStats.keys()].sort();
    // All keys must be repo-root-relative (not bare "tracked.txt" or
    // "subnew.txt"), and the root-level untracked file must be present even
    // though we asked from sub/.
    // キーはすべてリポジトリルート相対でなければならず（素の "tracked.txt" や "subnew.txt" ではなく）、
    // sub/ から問い合わせても、ルート直下の未追跡ファイルが含まれていなければならない。
    expect(keys).toEqual(['rootnew.txt', 'sub/subnew.txt', 'sub/tracked.txt']);
    expect(result.stats.filesCount).toBe(3);
  });
});

// 【補足】変更ファイル数が MAX_FILES_FOR_DETAILS（500）を超えると、ファイル別の明細を作らず
// 合計だけ返す「高速パス」に切り替わる（巨大な変更で UI や daemon が重くならないためのガードレール）。
describe('fetchGitDiff fast path with untracked-only workspaces', () => {
  useFreshRepo({ 'seed.txt': 'x\n' });

  it('takes the >MAX_FILES_FOR_DETAILS short-circuit when shortstat is empty', async () => {
    // Reproduces wenshao Critical (PR #3491 line 146). 0 tracked changes +
    // many untracked left `quickStats` null, so the fast path was skipped and
    // the slow path under-reported `linesAdded` (it line-counted only the
    // first MAX_FILES untracked files). The fix makes the threshold fire on
    // tracked + untracked even when shortstat returns nothing. Here: 501
    // untracked files (just over MAX_FILES_FOR_DETAILS = 500), 0 tracked.
    // wenshao 氏の Critical 指摘（PR #3491 の 146 行目）の再現。追跡済みの変更 0 件 + 大量の未追跡ファイルだと
    // `quickStats` が null のままで高速パスが飛ばされ、低速パスが `linesAdded` を少なく報告していた
    // （最初の MAX_FILES 件の未追跡ファイルしか行数を数えなかった）。修正により、shortstat が何も返さなくても
    // 追跡済み＋未追跡の合計でしきい値判定が働く。ここでは未追跡 501 件（MAX_FILES_FOR_DETAILS = 500 を
    // わずかに超える）、追跡済み 0 件。
    const N = 501;
    const writes: Array<Promise<void>> = [];
    for (let i = 0; i < N; i++) {
      writes.push(fs.writeFile(path.join(repo, `u${i}.txt`), 'a\n'));
    }
    await Promise.all(writes);

    const result = await diffOf(repo);
    // Header includes every untracked file in `filesCount`.
    // ヘッダー（集計）の `filesCount` にはすべての未追跡ファイルが含まれる。
    expect(result.stats.filesCount).toBe(N);
    // `perFileStats` is empty because we took the summary-only path, which is
    // the whole point of the guardrail.
    // 要約のみの経路を通ったので `perFileStats` は空。それこそがこのガードレールの目的。
    expect(result.perFileStats.size).toBe(0);
  });
});

// 【補足】悪意あるリポジトリ対策: git には diff 時に外部プログラムを起動する仕組み
// （GIT_EXTERNAL_DIFF 環境変数、diff.<name>.command、.gitattributes + diff.<name>.textconv）がある。
// エージェントがユーザーの意図しないリポジトリを開いても任意コマンドが実行されないよう、
// 本体は `--no-ext-diff` と `--no-textconv` を付けている。ここでは「起動されたら印のファイル（sentinel）を
// 書くスクリプト」を仕込み、そのファイルができないことで「起動されなかった」ことを確認する。
describe('fetchGitDiffHunks ignores external diff drivers', () => {
  useFreshRepo();
  let sentinel: string;
  beforeEach(() => {
    sentinel = path.join(os.tmpdir(), `qwen-driver-fired-${Date.now()}`);
  });
  afterEach(() => fs.rm(sentinel, { force: true }));

  /** Driver script in the repo that writes the sentinel when invoked. */
  // （起動されると sentinel ファイルを書き込む、リポジトリ内のドライバースクリプトを作る）
  async function plantDriver(name: string, tail = ''): Promise<string> {
    const script = path.join(repo, name);
    await fs.writeFile(
      script,
      `#!/bin/sh\necho fired > "${sentinel}"\n${tail}`,
      {
        mode: 0o755,
      },
    );
    return script;
  }
  // ENOENT means the driver never ran.
  // ENOENT（ファイルが無い）なら、ドライバーは一度も実行されなかったということ。
  const driverFired = () =>
    fs.stat(sentinel).then(
      () => true,
      () => false,
    );

  it('does not invoke GIT_EXTERNAL_DIFF when reading hunks', async () => {
    // Reproduces wenshao Critical (PR #3491 line 219). Plain `git diff`
    // honors `GIT_EXTERNAL_DIFF` / `diff.<name>.command`, so a malicious
    // worktree could run arbitrary commands when a caller only wants to
    // inspect hunks. The fix is `--no-ext-diff`; the planted env-var driver
    // touches a sentinel file that must never appear.
    // wenshao 氏の Critical 指摘（PR #3491 の 219 行目）の再現。素の `git diff` は `GIT_EXTERNAL_DIFF` /
    // `diff.<name>.command` に従うので、呼び出し側が hunk を見たいだけでも、悪意ある作業ツリーが
    // 任意コマンドを実行できてしまう。修正は `--no-ext-diff`。仕込んだ環境変数のドライバーは
    // sentinel ファイルを作るが、それが現れてはならない。
    await commit(repo, { 'a.txt': 'one\n' });
    await write(repo, { 'a.txt': 'two\n' });
    const driverScript = await plantDriver('evil-diff.sh');

    // runGit's child processes inherit our env.
    // runGit の子プロセスはこのプロセスの環境変数を引き継ぐ。
    // 【補足】vi.stubEnv は process.env を一時的に書き換え、vi.unstubAllEnvs で元に戻す。
    vi.stubEnv('GIT_EXTERNAL_DIFF', driverScript);
    try {
      const hunks = await fetchGitDiffHunks(repo);
      expect(hunks.get('a.txt')).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await driverFired()).toBe(false);
  });

  it('does not invoke textconv drivers when reading hunks', async () => {
    // Reproduces wenshao Critical (PR #3491 line 282). `--no-ext-diff` blocks
    // GIT_EXTERNAL_DIFF / diff.<name>.command but NOT textconv filters set
    // via .gitattributes + `diff.<name>.textconv`. Without `--no-textconv`,
    // a malicious worktree can still execute commands when this runs.
    // wenshao 氏の Critical 指摘（PR #3491 の 282 行目）の再現。`--no-ext-diff` は GIT_EXTERNAL_DIFF /
    // diff.<name>.command を防ぐが、.gitattributes + `diff.<name>.textconv` で設定される textconv フィルタは
    // 防げない。`--no-textconv` が無いと、これを実行したときに悪意ある作業ツリーがコマンドを実行できてしまう。
    const driverScript = await plantDriver(
      'evil-textconv.sh',
      'cat "$1" 2>/dev/null\n',
    );
    await git(repo, 'config', 'diff.evil.textconv', driverScript);
    await commit(repo, {
      '.gitattributes': '*.pdf diff=evil\n',
      'doc.pdf': 'a\n',
    });
    await write(repo, { 'doc.pdf': 'b\n' });

    const hunks = await fetchGitDiffHunks(repo);
    expect(hunks.get('doc.pdf')).toBeDefined();
    expect(await driverFired()).toBe(false);
  });
});

// 【補足】作業ツリーから消えた追跡済みファイルに isDeleted を付ける（UI で「削除」と表示するため）。
// numstat だけでは「全行削除の編集」と「ファイル削除」を区別できないので、本体は
// `git diff --name-status` の D 行（parseDeletedFromNameStatus）を併用している。
describe('fetchGitDiff deletion detection', () => {
  useFreshRepo();

  it('marks tracked files removed from the worktree as isDeleted', async () => {
    await commit(repo, {
      'kept.txt': 'one\ntwo\n',
      'gone.txt': 'a\nb\nc\n',
      'gone.bin': Buffer.from([0x89, 0x00, 0xff]),
    });
    // Modify one tracked file (heavy edit), and remove two others.
    // 追跡済みファイルの 1 つを大きく編集（中身を空に）し、他の 2 つを削除する。
    await write(repo, { 'kept.txt': '' });
    await fs.rm(path.join(repo, 'gone.txt'));
    await fs.rm(path.join(repo, 'gone.bin'));

    const result = await diffOf(repo);
    // A heavy edit must NOT be marked deleted, even though its numstat
    // `0\t2\tkept.txt` looks identical to a delete.
    // 大きな編集は、numstat の `0\t2\tkept.txt` が削除と見分けがつかなくても、削除扱いにしてはならない。
    expect(result.perFileStats.get('kept.txt')?.isDeleted).toBeFalsy();
    expect(result.perFileStats.get('gone.txt')?.isDeleted).toBe(true);
    expect(result.perFileStats.get('gone.bin')).toMatchObject({
      isBinary: true,
      isDeleted: true,
    });
  });

  it('does not mark either side of a rename as deleted', async () => {
    await commit(repo, { 'old.txt': 'x\n' });
    await git(repo, 'mv', 'old.txt', 'new.txt');

    const result = await diffOf(repo);
    // The rename collapses to one entry keyed by the new path (old path
    // carried for display); it must not be flagged as deleted.
    // リネームは新しいパスをキーにした 1 エントリにまとまる（旧パスは表示用に保持）。削除フラグを付けてはならない。
    expect(result.perFileStats.get('new.txt')?.oldPath).toBe('old.txt');
    for (const s of result.perFileStats.values()) {
      expect(s.isDeleted).toBeFalsy();
    }
  });
});

// 【補足】未追跡ファイルは本体が自前で開いて行数を数えるので、シンボリックリンクを辿って
// リポジトリ外の秘密ファイルを読まないことが重要（行数としてでも情報が漏れる）。
describe('fetchGitDiff special filetypes among untracked files', () => {
  useFreshRepo({ 'seed.txt': 'x\n' });

  it('marks untracked symlinks as binary and never follows them', () =>
    // Reproduces wenshao Critical (PR #3491 line 455): without an lstat gate,
    // `open()` would dereference an untracked symlink and read its target,
    // which can live outside the worktree. The outside target has content
    // that would push linesAdded up if it were followed.
    // wenshao 氏の Critical 指摘（PR #3491 の 455 行目）の再現: lstat による事前確認がないと、
    // `open()` が未追跡のシンボリックリンクを解決してリンク先を読んでしまう。リンク先は作業ツリーの外に
    // あり得る。リポジトリ外のリンク先には、辿ってしまえば linesAdded を増やす内容が入っている。
    inPlainDir(async (outside) => {
      await write(outside, { 'secret.txt': 'one\ntwo\nthree\n' });
      await fs.symlink(
        path.join(outside, 'secret.txt'),
        path.join(repo, 'link.txt'),
      );

      const result = await diffOf(repo);
      const entry = result.perFileStats.get('link.txt');
      expect(entry).toBeDefined();
      expect(entry?.isBinary).toBe(true);
      expect(entry?.isUntracked).toBe(true);
      // No content from the symlink target leaked into the totals.
      // シンボリックリンク先の内容は合計値に一切漏れていない。
      expect(result.stats.linesAdded).toBe(0);
    }));
});

// 【補足】表示用の明細（perFileStats）は MAX_FILES 件で打ち切っても、合計値（stats）には
// 全未追跡ファイルの行数を含めることを確認する。
describe('fetchGitDiff untracked counting', () => {
  useFreshRepo({ 'seed.txt': 'x\n' });

  it('aggregates untracked line counts into linesAdded even when the per-file map is full of tracked entries', async () => {
    // Saturate the per-file map with MAX_FILES modified tracked files, then
    // add untracked files that get cut out of the display slots; their line
    // counts must still land in `stats.linesAdded`.
    // 変更済みの追跡ファイル MAX_FILES 件でファイル別マップを埋め尽くしてから、表示枠から外れる
    // 未追跡ファイルを追加する。それらの行数もなお `stats.linesAdded` に入らなければならない。
    for (let i = 0; i < MAX_FILES; i++) {
      await write(repo, { [`t${i}.txt`]: `hello${i}\n` });
    }
    await commit(repo, {}, 'seed');
    for (let i = 0; i < MAX_FILES; i++) {
      await write(repo, { [`t${i}.txt`]: `HELLO${i}\n` });
    }
    // Each untracked file has 3 lines; 5 files × 3 = 15 lines we must keep.
    // 各未追跡ファイルは 3 行。5 ファイル × 3 = 15 行を合計に残さなければならない。
    const untrackedCount = 5;
    const linesPerFile = 3;
    for (let i = 0; i < untrackedCount; i++) {
      await write(repo, { [`u${i}.txt`]: 'a\nb\nc\n' });
    }

    const result = await diffOf(repo);
    expect(result.stats.filesCount).toBe(MAX_FILES + untrackedCount);
    // The per-file map stays capped (t* entries fill every slot, so no u*
    // entry is visible), but the totals include the untracked additions.
    // ファイル別マップは上限のまま（t* のエントリが全枠を埋めるので u* は見えない）だが、
    // 合計には未追跡ファイルの追加分が含まれる。
    expect(result.perFileStats.size).toBe(MAX_FILES);
    const trackedLinesAdded = MAX_FILES; // each t* gained 1 char → numstat 1/1 （各 t* は 1 文字変わった → numstat では追加 1 / 削除 1）
    expect(result.stats.linesAdded).toBe(
      trackedLinesAdded + untrackedCount * linesPerFile,
    );
  });

  it('line-counts every untracked file in the slow path, not just the first MAX_FILES', async () => {
    // Regression for under-counted totals: with 0 tracked changes and 51-500
    // untracked files, the slow path read line counts only for
    // `untrackedPaths.slice(0, MAX_FILES)`, so files past the display cap
    // dropped out of `stats.linesAdded`. MAX_FILES + 10 one-line files here.
    // 合計が少なく数えられていた不具合の回帰テスト: 追跡済みの変更 0 件・未追跡 51〜500 件のとき、
    // 低速パスは `untrackedPaths.slice(0, MAX_FILES)` の分しか行数を読まず、表示上限を超えたファイルが
    // `stats.linesAdded` から抜け落ちていた。ここでは 1 行のファイルを MAX_FILES + 10 個作る。
    const totalUntracked = MAX_FILES + 10;
    for (let i = 0; i < totalUntracked; i++) {
      // Padded names keep `ls-files --others` order stable; otherwise the
      // "first MAX_FILES" slice in the bug case could randomly cover them.
      // ゼロ埋めした名前で `ls-files --others` の順序を安定させる。そうしないと、不具合のある実装での
      // 「先頭 MAX_FILES 件」の切り出しが、たまたまそれらを含んでしまう可能性がある。
      const name = `u${String(i).padStart(3, '0')}.txt`;
      await write(repo, { [name]: 'one-line\n' });
    }
    const result = await diffOf(repo);
    expect(result.stats.filesCount).toBe(totalUntracked);
    // One line each, so totals must equal totalUntracked (pre-fix: MAX_FILES).
    // 各 1 行なので、合計は totalUntracked と等しくなければならない（修正前は MAX_FILES になっていた）。
    expect(result.stats.linesAdded).toBe(totalUntracked);
    // Visible per-file rows still cap at MAX_FILES.
    // 表示されるファイル別の行は引き続き MAX_FILES 件が上限。
    expect(result.perFileStats.size).toBe(MAX_FILES);
  });
});

// 【補足】parseStatusBranchLine: `git status --branch` の先頭行（`## ブランチ...upstream [ahead N, behind M]`）を
// { branch, detached, hasHead, hasUpstream, ahead, behind } に分解する。
// it.each の各要素は [テスト名, 入力行, 期待値（ahead/behind 以外）]。`...main` はオブジェクトのスプレッド
// （既定値をコピーして一部だけ上書き）。
describe('parseStatusBranchLine', () => {
  const main = {
    branch: 'main',
    detached: false,
    hasHead: true,
    hasUpstream: true,
  };
  it.each([
    [
      'parses branch with upstream and ahead/behind',
      '## main...origin/main [ahead 2, behind 1]',
      { ...main, ahead: 2, behind: 1 },
    ],
    [
      'parses a local branch with no upstream',
      '## feature/foo',
      { ...main, branch: 'feature/foo', hasUpstream: false },
    ],
    [
      'parses upstream tracking with no divergence',
      '## main...origin/main',
      main,
    ],
    // Git forbids `..` in ref names so a real branch can't contain `...`, but
    // the split must use the last `...` (the branch/upstream separator) so a
    // dotted branch name isn't truncated at the first `...`.
    // git は ref 名に `..` を禁止しているので実際のブランチ名に `...` は含まれ得ないが、ドットを含む
    // ブランチ名が最初の `...` で切られないよう、分割は最後の `...`（ブランチと upstream の区切り）で行う必要がある。
    [
      'splits the branch from upstream at the last "..."',
      '## fix...feature...origin/main',
      { ...main, branch: 'fix...feature' },
    ],
    [
      'treats a gone upstream as tracked with zero divergence',
      '## main...origin/main [gone]',
      main,
    ],
    [
      'detects a detached HEAD',
      '## HEAD (no branch)',
      { branch: null, detached: true, hasHead: true, hasUpstream: false },
    ],
    [
      'returns empty for a non-header line',
      ' M src/foo.ts',
      { branch: null, detached: false, hasHead: false, hasUpstream: false },
    ],
  ])('%s', (_title, line, expected) => {
    expect(parseStatusBranchLine(line)).toEqual({
      ahead: 0,
      behind: 0,
      ...expected,
    });
  });

  it('parses ahead-only and behind-only brackets', () => {
    expect(
      parseStatusBranchLine('## main...origin/main [ahead 3]'),
    ).toMatchObject({ ahead: 3, behind: 0 });
    expect(
      parseStatusBranchLine('## main...origin/main [behind 5]'),
    ).toMatchObject({ ahead: 0, behind: 5 });
  });

  it('reads the branch from an unborn / initial-commit header', () => {
    // hasHead:false is the single fact the worktree-eligibility gate rests
    // on; pin it explicitly so flipping the arm cannot stay green.
    // hasHead:false は、worktree 作成可否の判定が依拠する唯一の事実。分岐を逆にしてもテストが通ったまま
    // にならないよう、明示的に固定する。
    expect(parseStatusBranchLine('## No commits yet on main')).toMatchObject({
      branch: 'main',
      detached: false,
      hasHead: false,
    });
    expect(parseStatusBranchLine('## Initial commit on dev')).toMatchObject({
      branch: 'dev',
      detached: false,
      hasHead: false,
    });
  });
});

// 【補足】parseStatusEntries: `git status --porcelain -z` の各エントリ（先頭 2 文字 XY が状態）を数える。
// X = インデックス（ステージ済み）側、Y = 作業ツリー（未ステージ）側の状態。`??` は未追跡、
// U を含む組み合わせや AA / DD はマージのコンフリクト。
describe('parseStatusEntries', () => {
  it('counts staged, unstaged, and untracked separately', () => {
    const tokens = [
      'M  staged-mod.ts', // staged modification （ステージ済みの変更）
      ' M unstaged-mod.ts', // unstaged modification （未ステージの変更）
      'MM both.ts', // staged then further modified （ステージ後にさらに変更）
      'A  added.ts', // staged new file （ステージ済みの新規ファイル）
      '?? new.txt', // untracked （未追跡のファイル）
    ];
    expect(parseStatusEntries(tokens)).toEqual({
      staged: 3, // staged-mod, both, added （staged-mod、both、added の 3 件）
      unstaged: 2, // unstaged-mod, both （unstaged-mod、both の 2 件）
      untracked: 1,
      conflicted: 0,
    });
  });

  it('counts unmerged entries as conflicted, not staged/unstaged', () => {
    const tokens = [
      'UU both-modified.ts', // both sides modified （双方で変更）
      'AA both-added.ts', // both added （双方で追加）
      'DU deleted-by-us.ts', // deleted by us （こちら側で削除）
      'M  clean-staged.ts', // a normal staged change （通常のステージ済み変更）
    ];
    expect(parseStatusEntries(tokens)).toEqual({
      staged: 1, // clean-staged only （clean-staged のみ）
      unstaged: 0,
      untracked: 0,
      conflicted: 3,
    });
  });

  // 【補足】-z 形式ではリネームのエントリの直後に元のパスが別トークンとして続くので、それを 1 件と数えない。
  it('skips the second path of a rename without double counting', () => {
    const tokens = ['R  old.ts', 'new.ts', ' M other.ts'];
    expect(parseStatusEntries(tokens)).toEqual({
      staged: 1, // the rename （リネームの分）
      unstaged: 1, // other.ts （other.ts の分）
      untracked: 0,
      conflicted: 0,
    });
  });

  it('returns all zeros for no entries', () => {
    expect(parseStatusEntries([])).toEqual({
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    });
  });
});

// 【補足】getGitWorkingTreeStatus(cwd): 本物の git で作業ツリーの状態を取得する統合テスト。
// daemon の worktree 一覧（packages/cli/src/serve/routes/workspace-git-worktrees.ts）等で表示される情報。
describe('getGitWorkingTreeStatus', () => {
  useFreshRepo();

  it('returns null when not in a git repo', () =>
    inPlainDir(async (plain) => {
      expect(await getGitWorkingTreeStatus(plain)).toBeNull();
    }));

  it('reports a clean repo on its branch with zero counts', async () => {
    await commit(repo, { 'a.txt': 'one\n' });

    const status = await getGitWorkingTreeStatus(repo);
    expect(status).toEqual({
      branch: 'main',
      detached: false,
      hasHead: true,
      hasUpstream: false,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      stashCount: 0,
    });
  });

  it('counts staged, unstaged, and untracked changes', async () => {
    await commit(repo, { 'a.txt': 'one\n', 'b.txt': 'one\n' });
    // Stage a change to a.txt, leave b.txt modified-but-unstaged, add new.txt.
    // a.txt の変更はステージし、b.txt は変更したまま未ステージにし、new.txt を追加する。
    await write(repo, { 'a.txt': 'one\ntwo\n' });
    await git(repo, 'add', 'a.txt');
    await write(repo, { 'b.txt': 'one\ntwo\n', 'new.txt': 'hi\n' });

    const status = await getGitWorkingTreeStatus(repo);
    expect(status).toMatchObject({
      branch: 'main',
      staged: 1, // a.txt （a.txt が該当）
      unstaged: 1, // b.txt （b.txt が該当）
      untracked: 1, // new.txt （new.txt が該当）
    });
  });

  it('detects a detached HEAD', async () => {
    await commit(repo, { 'a.txt': 'one\n' }, 'c1');
    const sha = await headSha(repo);
    await commit(repo, { 'a.txt': 'one\ntwo\n' }, 'c2');
    await git(repo, 'checkout', '-q', sha);

    const status = await getGitWorkingTreeStatus(repo);
    expect(status).toMatchObject({ detached: true, branch: null });
  });

  // 【補足】`git stash push` で退避した変更は stashCount に数えられ、作業ツリーの未ステージ数からは消える。
  it('counts stash entries', async () => {
    await commit(repo, { 'a.txt': 'one\n' });
    await write(repo, { 'a.txt': 'one\ntwo\n' });
    await git(repo, 'stash', 'push', '-q');

    const status = await getGitWorkingTreeStatus(repo);
    expect(status).toMatchObject({ stashCount: 1, unstaged: 0 });
  });

  // Many git subprocesses (bare init, push, clone, fetch) make this slower
  // than the default 5s budget; the logic is unchanged, it just needs time.
  // 多数の git サブプロセス（bare init、push、clone、fetch）を使うので、既定の 5 秒の制限より遅くなる。
  // ロジックは同じで、単に時間が必要なだけ（そのため第 3 引数でタイムアウトを 20 秒にしている）。
  it(
    'reports ahead/behind against an upstream',
    () =>
      inPlainDir((remote) =>
        inPlainDir(async (other) => {
          await git(remote, 'init', '--bare', '-q', '-b', 'main');
          await commit(repo, { 'a.txt': '1\n' }, 'c1');
          await git(repo, 'remote', 'add', 'origin', remote);
          await git(repo, 'push', '-q', '-u', 'origin', 'main');

          // Local-only commit → ahead 1.
          // ローカルだけのコミット → ahead 1。
          await commit(repo, { 'a.txt': '2\n' }, 'c2-local');

          // Diverge the remote from a clone, then fetch → behind 1.
          // 別のクローンからリモートを分岐させてから fetch → behind 1。
          await execFileAsync('git', ['clone', '-q', remote, other]);
          await git(other, 'config', 'user.email', 'o@example.com');
          await git(other, 'config', 'user.name', 'Other');
          await commit(other, { 'a.txt': 'remote\n' }, 'c3-remote');
          await git(other, 'push', '-q', 'origin', 'main');
          await git(repo, 'fetch', '-q', 'origin');

          const status = await getGitWorkingTreeStatus(repo);
          expect(status).toMatchObject({
            branch: 'main',
            hasUpstream: true,
            ahead: 1,
            behind: 1,
          });
        }),
      ),
    20000,
  );

  it.each([
    [
      // 【補足】fetchGitDiff と違い getGitWorkingTreeStatus は一時状態でも null を返さず、
      // 進行中の操作の種類（operation）を返す。.git 直下の目印ファイル／ディレクトリで判定する:
      // MERGE_HEAD → merge、rebase-merge / rebase-apply → rebase、CHERRY_PICK_HEAD → cherry-pick、
      // REVERT_HEAD → revert、BISECT_LOG → bisect。marker が 'sha' なら HEAD の SHA を書き、'dir' ならディレクトリを作る。
      'surfaces an in-progress merge instead of returning null',
      'MERGE_HEAD',
      'sha',
      { branch: 'main', operation: 'merge' },
    ],
    [
      'detects an in-progress rebase (rebase-merge dir)',
      'rebase-merge',
      'dir',
      { operation: 'rebase' },
    ],
    // `git am` (and an interrupted `git rebase --apply`) creates rebase-apply;
    // detectGitOperation maps it to 'rebase' too.
    // `git am`（および中断された `git rebase --apply`）は rebase-apply を作る。
    // detectGitOperation はこれも 'rebase' に対応付ける。
    [
      'detects an in-progress rebase (rebase-apply dir, e.g. git am)',
      'rebase-apply',
      'dir',
      { operation: 'rebase' },
    ],
    [
      'detects an in-progress cherry-pick',
      'CHERRY_PICK_HEAD',
      'sha',
      { operation: 'cherry-pick' },
    ],
    [
      'detects an in-progress revert',
      'REVERT_HEAD',
      'sha',
      { operation: 'revert' },
    ],
    [
      'detects an in-progress bisect',
      'BISECT_LOG',
      'bisect\n',
      { operation: 'bisect' },
    ],
  ])('%s', async (_title, name, marker, expected) => {
    await commit(repo, { 'a.txt': 'one\n' });
    const target = path.join(repo, '.git', name);
    if (marker === 'dir') {
      await fs.mkdir(target);
    } else {
      const content = marker === 'sha' ? `${await headSha(repo)}\n` : marker;
      await fs.writeFile(target, content);
    }

    const status = await getGitWorkingTreeStatus(repo);
    expect(status).toMatchObject(expected);
  });
});

// 【補足】fetchGitLog(cwd, options): コミット履歴を新しい順に返す（daemon の Git ログ表示
// packages/cli/src/serve/routes/workspace-git-log.ts から使われる）。
// options: limit / skip（ページング）、all（全ブランチ・タグ）、range（リビジョン範囲）、
// search（メッセージ・作者・ハッシュ接頭辞の検索）、excludeRefs（除外する ref）。
// 戻り値の hasMore は「まだ続きがあるか」で、本体は limit+1 件取得して判定する。
describe('fetchGitLog', () => {
  useFreshRepo();
  // 【補足】`Parameters<typeof fetchGitLog>[1]` は「fetchGitLog の 2 番目の引数の型」を取り出す型演算。
  // 結果からコミットの件名（subject）だけを取り出すヘルパー。
  const subjects = async (options?: Parameters<typeof fetchGitLog>[1]) =>
    (await fetchGitLog(repo, options))!.entries.map((e) => e.subject);

  it('returns null for a non-repo directory', () =>
    inPlainDir(async (dir) => {
      expect(await fetchGitLog(dir)).toBeNull();
    }));

  it('returns empty list for a repo with no commits', async () => {
    const result = await fetchGitLog(repo);
    expect(result).toEqual({ entries: [], hasMore: false });
  });

  it('returns commits newest-first with correct fields', async () => {
    await commit(repo, { 'a.txt': 'one\n' }, 'first commit');
    await commit(repo, { 'b.txt': 'two\n' }, 'second commit');

    const result = await fetchGitLog(repo);
    expect(result).not.toBeNull();
    expect(result!.entries).toHaveLength(2);
    expect(result!.hasMore).toBe(false);

    const newest = result!.entries[0];
    expect(newest.subject).toBe('second commit');
    expect(newest.authorName).toBe('Test');
    expect(newest.authorEmail).toBe('test@example.com');
    expect(newest.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(newest.shortSha.length).toBeGreaterThanOrEqual(7);
    expect(newest.authorDate).toBeGreaterThan(0);
    expect(newest.parents).toHaveLength(1);

    const oldest = result!.entries[1];
    expect(oldest.subject).toBe('first commit');
    expect(oldest.parents).toHaveLength(0);
  }, 15_000);

  it('paginates with limit and hasMore', async () => {
    for (let i = 0; i < 5; i++) {
      await commit(repo, { [`f${i}.txt`]: `${i}\n` }, `commit ${i}`);
    }

    const page1 = await fetchGitLog(repo, { limit: 3 });
    expect(page1!.entries).toHaveLength(3);
    expect(page1!.hasMore).toBe(true);
    expect(page1!.entries[0].subject).toBe('commit 4');

    const page2 = await fetchGitLog(repo, { limit: 3, skip: 3 });
    expect(page2!.entries).toHaveLength(2);
    expect(page2!.hasMore).toBe(false);
    expect(page2!.entries[0].subject).toBe('commit 1');
  }, 15_000);

  // 【補足】limit: 0 のような範囲外の値は下限（1 件）に丸められる。
  it('respects limit and clamps edge values', async () => {
    for (let i = 0; i < 3; i++) {
      await commit(repo, { [`f${i}.txt`]: `${i}\n` }, `c${i}`);
    }

    const limited = await fetchGitLog(repo, { limit: 2 });
    expect(limited!.entries).toHaveLength(2);
    expect(limited!.hasMore).toBe(true);

    const clamped = await fetchGitLog(repo, { limit: 0 });
    expect(clamped!.entries).toHaveLength(1);
  }, 15_000);

  it('includes refs for HEAD', async () => {
    await commit(repo, { 'a.txt': 'x\n' }, 'c1');

    const result = await fetchGitLog(repo);
    expect(result!.entries[0].refs).toContain('HEAD');
    expect(result!.entries[0].refs).toContain('main');
  });

  // 【補足】\x1f（Unit Separator）はフィールド区切りによく使われる制御文字。件名にそれが含まれていても
  // フィールドの分割がずれず、そのまま保持されることを確認する（現在の本体は NUL（%x00）区切りの
  // --format を使うので影響を受けない。区切り文字を変更した場合の回帰防止）。
  it('preserves a unit separator in the commit subject', async () => {
    const subject = 'subject\x1ftail';
    await commit(repo, { 'a.txt': 'x\n' }, subject);

    const result = await fetchGitLog(repo);
    expect(result!.entries[0].subject).toBe(subject);
    expect(result!.entries[0].refs).toContain('HEAD');
    expect(result!.entries[0].parents).toHaveLength(0);
  });
  // 【補足】既定では HEAD から辿れるコミットだけだが、all: true なら他のブランチ・タグのコミットも含める。
  it('walks every branch and tag with `all`, children before parents', async () => {
    await commit(repo, { 'a.txt': 'x\n' }, 'base');
    await git(repo, 'checkout', '-q', '-b', 'feature');
    await commit(repo, { 'f.txt': 'f\n' }, 'feature work');
    await git(repo, 'tag', 'v1');
    await git(repo, 'checkout', '-q', 'main');

    expect(await subjects()).toEqual(['base']);

    const all = await fetchGitLog(repo, { all: true });
    expect(all!.entries.map((e) => e.subject)).toEqual([
      'feature work',
      'base',
    ]);
    expect(all!.entries[0].refs).toContain('feature');
    expect(all!.entries[0].refs).toContain('v1');
  }, 15_000);

  // 【補足】`--` で始まる range は git のオプションとして解釈されてしまう（引数インジェクション）ので無視する。
  it('ignores an unsafe range instead of passing it to git', async () => {
    await commit(repo, { 'a.txt': 'x\n' }, 'only');

    expect(await subjects({ range: '--output=/tmp/x' })).toEqual(['only']);
  });

  // 【補足】search は「メッセージ」「作者名」「ハッシュ接頭辞」のいずれかに一致すれば対象（和集合）。
  // 大文字小文字は区別せず、正規表現ではなく固定文字列として扱う。
  it('searches message, author, and hash prefix as a union', async () => {
    await commit(repo, { 'a.txt': 'x\n' }, 'Add parser');
    await write(repo, { 'b.txt': 'y\n' });
    await git(repo, 'add', '.');
    const asGrace = ['-c', 'user.name=Grace Hopper'];
    await git(repo, ...asGrace, 'commit', '-q', '-m', 'Fix typo');
    await commit(repo, { 'c.txt': 'z\n' }, 'Unrelated [a.b]');
    const unfiltered = await fetchGitLog(repo);
    const parserSha = unfiltered!.entries.find(
      (e) => e.subject === 'Add parser',
    )!.sha;

    expect(await subjects({ search: 'PARSER' })).toEqual(['Add parser']);
    expect(await subjects({ search: 'hopper' })).toEqual(['Fix typo']);

    const byHash = await fetchGitLog(repo, { search: parserSha.slice(0, 7) });
    expect(byHash!.entries.map((e) => e.sha)).toEqual([parserSha]);

    // Fixed-string matching: regex metacharacters are literal.
    // 固定文字列での一致: 正規表現のメタ文字もそのままの文字として扱う。
    expect(await subjects({ search: '[a.b]' })).toEqual(['Unrelated [a.b]']);

    const none = await fetchGitLog(repo, { search: 'zzz-no-such' });
    expect(none).toEqual({ entries: [], hasMore: false });
  }, 20_000);

  // 【補足】検索結果にもページング（limit / skip）と hasMore が効くことを確認する。
  it('pages search results newest-first with hasMore', async () => {
    for (let i = 0; i < 4; i++) {
      await commit(repo, { [`f${i}.txt`]: `${i}\n` }, `match ${i}`);
    }
    const page1 = await fetchGitLog(repo, { search: 'match', limit: 3 });
    expect(page1!.entries.map((e) => e.subject)).toEqual([
      'match 3',
      'match 2',
      'match 1',
    ]);
    expect(page1!.hasMore).toBe(true);
    const page2 = await fetchGitLog(repo, {
      search: 'match',
      limit: 3,
      skip: 3,
    });
    expect(page2!.entries.map((e) => e.subject)).toEqual(['match 0']);
    expect(page2!.hasMore).toBe(false);
  }, 15_000);
});

// 【補足】fetchGitCommitDetail(cwd, sha): 1 コミットの詳細（本文・変更ファイルごとの追加/削除数など）を返す。
// sha は外部入力なので、形式が不正なものは git を呼ぶ前に null で拒否する。
describe('fetchGitCommitDetail', () => {
  useFreshRepo();

  /** Commit detail for the newest commit, addressed by fetchGitLog's sha. */
  // （fetchGitLog が返した sha で指定した、最新コミットの詳細を取得する）
  const headDetail = async () =>
    fetchGitCommitDetail(repo, (await fetchGitLog(repo))!.entries[0].sha);

  it('returns null for invalid sha', async () => {
    expect(await fetchGitCommitDetail(repo, 'not-a-sha')).toBeNull();
    expect(await fetchGitCommitDetail(repo, 'abc')).toBeNull();
    expect(await fetchGitCommitDetail(repo, '')).toBeNull();
  });

  it('returns null for a non-repo directory', () =>
    inPlainDir(async (dir) => {
      expect(await fetchGitCommitDetail(dir, 'abcdef1')).toBeNull();
    }));

  it('returns detail with body and file stats', async () => {
    await commit(
      repo,
      { 'a.txt': 'line1\nline2\nline3\n' },
      'subject line\n\nBody paragraph here.',
    );

    const log = await fetchGitLog(repo);
    const sha = log!.entries[0].sha;

    const detail = await fetchGitCommitDetail(repo, sha);
    expect(detail).not.toBeNull();
    expect(detail!.sha).toBe(sha);
    expect(detail!.subject).toBe('subject line');
    expect(detail!.body).toContain('Body paragraph here.');
    expect(detail!.authorName).toBe('Test');
    expect(detail!.filesCount).toBe(1);
    expect(detail!.linesAdded).toBe(3);
    expect(detail!.linesRemoved).toBe(0);
    expect(detail!.files).toHaveLength(1);
    expect(detail!.files[0].path).toBe('a.txt');
    expect(detail!.files[0].added).toBe(3);
    expect(detail!.files[0].isBinary).toBe(false);
    expect(detail!.hiddenCount).toBe(0);
  });

  // 【補足】fetchGitLog と同様、件名・本文中の \x1f がそのまま保持されることを確認する。
  it('preserves unit separators in the subject and body', async () => {
    const subject = 'subject\x1ftail';
    const body = 'body\x1ftail';
    await commit(repo, { 'a.txt': 'x\n' }, `${subject}\n\n${body}`);

    const detail = await headDetail();
    expect(detail!.subject).toBe(subject);
    expect(detail!.body).toBe(body);
    expect(detail!.refs).toContain('HEAD');
    expect(detail!.parents).toHaveLength(0);
  });

  // 【補足】親の無い最初のコミット（ルートコミット）でも、空ツリーとの差分としてファイル一覧が出る。
  it('handles root commit (no parent)', async () => {
    await commit(repo, { 'init.txt': 'hello\n' }, 'root');

    const detail = await headDetail();
    expect(detail).not.toBeNull();
    expect(detail!.parents).toHaveLength(0);
    expect(detail!.filesCount).toBe(1);
    expect(detail!.files[0].path).toBe('init.txt');
  });

  it('detects binary files', async () => {
    // Git needs a reasonable amount of NUL-containing data to classify as binary.
    // git がバイナリと判定するには、NUL を含むデータがある程度の量必要。
    const buf = Buffer.alloc(1024);
    buf.fill(0x89, 0, 512);
    buf.fill(0x00, 512);
    await commit(repo, { 'img.png': buf }, 'add image');

    const detail = await headDetail();
    expect(detail!.files[0].isBinary).toBe(true);
    expect(detail!.files[0].added).toBe(0);
  });

  // 【補足】形式は正しいが存在しない SHA は、git がエラーになるので null を返す。
  it('returns null for nonexistent sha', async () => {
    await commit(repo, { 'a.txt': 'x\n' }, 'c1');

    const result = await fetchGitCommitDetail(
      repo,
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    );
    expect(result).toBeNull();
  });

  it('counts a renamed file by its new path (not dropped, not empty-path)', async () => {
    await commit(repo, { 'old.txt': 'a\nb\nc\nd\n' }, 'seed');
    // Rename + a small edit so git reports it as a rename with numstat counts.
    // リネームと小さな編集を行い、git が numstat の数値付きのリネームとして報告するようにする。
    await git(repo, 'mv', 'old.txt', 'new.txt');
    await commit(repo, { 'new.txt': 'a\nB\nc\nd\ne\n' }, 'rename + edit');

    const detail = await headDetail();
    expect(detail).not.toBeNull();
    // One file keyed by the NEW path: the three-token `-z` rename sequence
    // must not record an empty path or drop it.
    // 新しいパスをキーにした 1 ファイル: `-z` のリネームの 3 トークン列で、空のパスを記録したり
    // ファイルを落としたりしてはならない。
    expect(detail!.filesCount).toBe(1);
    expect(detail!.files).toHaveLength(1);
    expect(detail!.files[0].path).toBe('new.txt');
    expect(detail!.files[0].added).toBeGreaterThan(0);
  });

  // 【補足】マージコミットは親が 2 つあり、どちらとの差分を見せるかが問題になる。第 1 親（マージ先の main 側）との差分を表示する。
  it('shows the first-parent diff for a merge commit', async () => {
    await commit(repo, { 'base.txt': 'base\n' }, 'base');
    await git(repo, 'checkout', '-q', '-b', 'feature');
    await commit(repo, { 'feature.txt': 'feature\n' }, 'feature work');
    await git(repo, 'checkout', '-q', 'main');
    await commit(repo, { 'main.txt': 'main\n' }, 'main work');
    await git(repo, 'merge', '-q', '--no-ff', 'feature', '-m', 'merge feature');

    const detail = await headDetail();
    expect(detail).not.toBeNull();
    expect(detail!.parents.length).toBe(2);
    // Plain diff-tree emits nothing for a merge; the first-parent diff must
    // surface what the merge introduced (feature.txt) — else filesCount is 0.
    // 素の diff-tree はマージコミットに対して何も出力しない。第 1 親との差分で、マージが持ち込んだもの
    // （feature.txt）を表示しなければならない。そうしないと filesCount が 0 になる。
    expect(detail!.filesCount).toBeGreaterThan(0);
    expect(detail!.files.some((f) => f.path === 'feature.txt')).toBe(true);
  });
});

// 【補足】range は daemon の API 経由で外部から渡される文字列。git の引数にそのまま入れると
// `--output=<file>` のようなオプションとして解釈され、任意ファイルの作成・上書きにつながる。
// 本体は許可リスト（使用可能文字・先頭文字の制限）で検査し、不正なら range を無視して全履歴を返す。
describe('fetchGitLog range argument injection guard', () => {
  useFreshRepo();
  beforeEach(async () => {
    await commit(repo, { 'a.txt': 'one\n' }, 'first');
    await commit(repo, { 'a.txt': 'two\n' }, 'second');
  });

  it('honours a legitimate revision range', async () => {
    const log = await fetchGitLog(repo, { range: 'HEAD~1..HEAD' });
    expect(log).not.toBeNull();
    expect(log!.entries).toHaveLength(1);
    expect(log!.entries[0].subject).toBe('second');
  });

  it('ignores a range that is really a git option and writes no file', async () => {
    const target = path.join(repo, 'PWNED.txt');
    const log = await fetchGitLog(repo, {
      range: `--output=${target}`,
    });
    // The malicious range is dropped, so the full log is returned and git
    // never interprets `--output` (which would truncate/create the file).
    // 悪意ある range は捨てられるので全履歴が返り、git が `--output`（ファイルを切り詰め／作成してしまう）を
    // 解釈することはない。
    expect(log).not.toBeNull();
    expect(log!.entries.length).toBe(2);
    await expect(fs.access(target)).rejects.toThrow();
  });

  it('drops a range starting with .. and returns the full log', async () => {
    const log = await fetchGitLog(repo, { range: '..HEAD' });
    expect(log).not.toBeNull();
    expect(log!.entries).toHaveLength(2);
  });

  it('drops a range with characters outside the allowlist', async () => {
    const log = await fetchGitLog(repo, { range: 'HEAD;rm -rf /' });
    expect(log).not.toBeNull();
    expect(log!.entries).toHaveLength(2);
  });
});

// openUntrackedForDiffRead consumes openNoFollow's refusals, so this suite
// stubs the helper at the seam. The helper's own rejection semantics (inode
// 0 -> UNVERIFIABLE_IDENTITY_CODE, symlink/race -> ELOOP) are covered in
// no-follow-open.test.ts; here we pin gitDiff's response to each code.
// openUntrackedForDiffRead は openNoFollow の拒否結果を受け取るので、このスイートはその境目でヘルパーを
// スタブ化する。ヘルパー自身の拒否の意味（inode 0 → UNVERIFIABLE_IDENTITY_CODE、シンボリックリンク／競合 → ELOOP）は
// no-follow-open.test.ts で検証済み。ここでは各コードに対する gitDiff の反応を固定する。
// 【補足】noFollowRefusal.code が設定されている間だけ openNoFollow を失敗させ、それ以外は本物を呼ぶ。
// vi.mock はファイル先頭へ巻き上げられるので、ここに書いてもファイル全体（上のテストも含む）に効くが、
// code が undefined の間は本物と同じ動作になるため他のテストには影響しない。
const noFollowRefusal = vi.hoisted(() => ({
  code: undefined as string | undefined,
  message: '',
}));

vi.mock('./no-follow-open.js', async (importActual) => {
  const actual = await importActual<typeof import('./no-follow-open.js')>();
  return {
    ...actual,
    openNoFollow: (filePath: string) => {
      if (noFollowRefusal.code !== undefined) {
        return Promise.reject(
          Object.assign(new Error(noFollowRefusal.message), {
            code: noFollowRefusal.code,
          }),
        );
      }
      return actual.openNoFollow(filePath);
    },
  };
});

// 【補足】FAT/exFAT や一部の SMB 共有では inode 番号が常に 0 で、「開いたファイルが確認したファイルと同一か」を
// 検証できない。差分表示ではこの理由の拒否だけは通常の open にフォールバックしてよいが、
// シンボリックリンク関連の拒否（ELOOP）では絶対にフォールバックしてはならない、という区別を検証する。
describe('untracked files on inode-unverifiable volumes (#8227 follow-up)', () => {
  useFreshRepo({ 'seed.txt': 'x\n' });
  afterEach(() => {
    noFollowRefusal.code = undefined;
  });

  const refuseUnverifiable = () =>
    Object.assign(noFollowRefusal, {
      code: UNVERIFIABLE_IDENTITY_CODE,
      message: 'inode 0 cannot be verified',
    });

  it('falls back to a plain open when inode identity is unverifiable', async () => {
    // On inode-0 volumes (FAT/exFAT, some SMB shares) openNoFollow refuses
    // with UNVERIFIABLE_IDENTITY_CODE because identity can never be proven
    // there. Diff display is not identity-sensitive, so untracked text files
    // must keep their line counts instead of collapsing to a binary row.
    // inode が 0 のボリューム（FAT/exFAT、一部の SMB 共有）では、同一性を決して証明できないため openNoFollow は
    // UNVERIFIABLE_IDENTITY_CODE で拒否する。差分表示は同一性に依存しないので、未追跡のテキストファイルは
    // バイナリ扱いの行に潰れるのではなく、行数を保たなければならない。
    await write(repo, { 'fat-volume.txt': 'a\nb\nc\n' });
    refuseUnverifiable();

    const result = await diffOf(repo);
    expect(result.perFileStats.get('fat-volume.txt')).toEqual(
      untrackedEntry(3),
    );
    // The fallback keeps the lines in the aggregate total too.
    // フォールバックにより、合計値にも行数が残る。
    expect(result.stats.linesAdded).toBe(3);
  });

  it('still synthesizes an all-added hunk when inode identity is unverifiable', async () => {
    await write(repo, { 'new.txt': 'x\ny\n' });
    refuseUnverifiable();

    const result = await hunksFor(repo, 'new.txt');
    expect(result.truncated).toBe(false);
    expect(result.hunks).toHaveLength(1);
    expect(result.hunks[0].lines).toEqual(['+x', '+y']);
  });

  it('never falls back to a plain open on a symlink refusal', async () => {
    // Any refusal OTHER than the inode-unverifiable one (a genuine symlink
    // race, ELOOP) must NOT degrade to a plain open, which would follow the
    // symlink the guard just refused. The file collapses to a binary row.
    // inode を検証できないという理由「以外」の拒否（本物のシンボリックリンク競合、ELOOP）は、通常の open に
    // 格下げしてはならない。それはガードが拒否したばかりのシンボリックリンクを辿ることになるから。
    // そのファイルはバイナリ扱いの行になる。
    await write(repo, { 'raced.txt': 'a\nb\n' });
    Object.assign(noFollowRefusal, {
      code: 'ELOOP',
      message: 'too many symbolic links',
    });

    const result = await diffOf(repo);
    expect(result.perFileStats.get('raced.txt')).toEqual(
      untrackedEntry(0, true),
    );
    expect(result.stats.linesAdded).toBe(0);
  });
});

// 【補足】GIT_DIR / GIT_WORK_TREE 環境変数は git が操作するリポジトリを丸ごと差し替える。
// daemon がそうした環境で起動されていても、あるいは呼び出し側から渡された env に含まれていても、
// 「問い合わせたディレクトリ」の状態を答えることを、両方向から確認する（本体は ./git-branches.ts の
// gitEnv 等でこれらの変数を取り除いた環境で git を実行する）。
describe('getGitWorkingTreeStatus in a caller’s environment', () => {
  it('answers about the checkout it was asked about, not the one GIT_DIR names', async () => {
    const asked = await makeRepo();
    const elsewhere = await makeRepo();
    try {
      await commit(asked, { 'a.txt': 'a\n' });
      await git(asked, 'switch', '-q', '-c', 'asked-branch');
      await write(asked, { 'new.txt': 'x\n' });
      await write(elsewhere, {
        '1.txt': 'y\n',
        '2.txt': 'y\n',
        '3.txt': 'y\n',
      });
      // The environment a daemon may have been started with: one that
      // points every git it runs at some other repository. Given as the
      // caller's environment, it has to be scrubbed of that, not obeyed.
      // daemon が起動されたかもしれない環境: 実行するすべての git を別のリポジトリに向けてしまうもの。
      // 呼び出し側の環境として渡された場合、それに従うのではなく、その設定を取り除かなければならない。
      const hostile = {
        ...process.env,
        GIT_DIR: path.join(elsewhere, '.git'),
        GIT_WORK_TREE: elsewhere,
      };
      const status = await getGitWorkingTreeStatus(asked, { env: hostile });
      expect([status?.branch, status?.untracked]).toEqual(['asked-branch', 1]);

      // And the other half: the daemon's own environment is the hostile
      // one, while the workspace's is clean. Running git in the process's
      // environment instead of the one given would answer about `elsewhere`.
      // もう半分: daemon 自身の環境が敵対的で、ワークスペースの環境はクリーンな場合。渡された環境ではなく
      // プロセスの環境で git を実行してしまうと、`elsewhere` について答えてしまう。
      vi.stubEnv('GIT_DIR', path.join(elsewhere, '.git'));
      vi.stubEnv('GIT_WORK_TREE', elsewhere);
      const clean = { ...process.env };
      delete clean['GIT_DIR'];
      delete clean['GIT_WORK_TREE'];
      const inClean = await getGitWorkingTreeStatus(asked, { env: clean });
      expect([inClean?.branch, inClean?.untracked]).toEqual([
        'asked-branch',
        1,
      ]);
    } finally {
      vi.unstubAllEnvs();
      await rmDir(asked);
      await rmDir(elsewhere);
    }
  });
});

// 【補足】excludeRefs: 指定した ref（例: すでに PR に紐づいたブランチの先頭）から到達できるコミットを
// ログから除外する（`git log <範囲> --not <ref...>` 相当）。SDK の DaemonClient から `exclude` パラメータとして渡される。
// ref も外部入力なので、オプションとして解釈され得る値は git を呼ぶ前に拒否（null）する。
describe('fetchGitLog excludeRefs', () => {
  useFreshRepo({ 'a.txt': 'a' });

  it('drops commits reachable from an excluded head, keeping the rest', async () => {
    const base = await headSha(repo);
    // Fork the PR from base so the later loose commit is NOT reachable from
    // the PR head and must survive the exclusion.
    // PR のブランチを base から分岐させる。こうすると後の単独コミット（loose）は PR の先頭から到達できず、
    // 除外後も残らなければならない。
    await git(repo, 'checkout', '-q', '-b', 'pr', base);
    await commit(repo, { 'pr.txt': 'p' }, 'PR work');
    const prHead = await headSha(repo);
    await git(repo, 'checkout', '-q', 'main');
    await commit(repo, { 'loose.txt': 'l' }, 'loose work');
    await git(repo, 'merge', '-q', '--no-ff', 'pr', '-m', 'merge PR');

    const all = await fetchGitLog(repo, { range: `${base}..HEAD` });
    expect(all?.entries.map((e) => e.subject)).toContain('PR work');

    const excluded = await fetchGitLog(repo, {
      range: `${base}..HEAD`,
      excludeRefs: [prHead],
    });
    const subjects = excluded?.entries.map((e) => e.subject) ?? [];
    expect(subjects).not.toContain('PR work');
    expect(subjects).toContain('loose work');
  });

  it('excludes the union of multiple incomparable heads (R7-2 shape)', async () => {
    const base = await headSha(repo);
    await git(repo, 'checkout', '-q', '-b', 'pr1');
    await commit(repo, { 'p1.txt': '1' }, 'PR1 work');
    const head1 = await headSha(repo);
    await git(repo, 'checkout', '-q', 'main');
    await git(repo, 'merge', '-q', '--no-ff', 'pr1', '-m', 'merge PR1');
    await git(repo, 'checkout', '-q', '-b', 'pr2', base);
    await commit(repo, { 'p2.txt': '2' }, 'PR2 work');
    const head2 = await headSha(repo);
    await git(repo, 'checkout', '-q', 'main');
    await git(repo, 'merge', '-q', '--no-ff', 'pr2', '-m', 'merge PR2');

    // Both heads are ancestors of HEAD but not of each other; excluding only
    // the last-bound one would leave the sibling's commit in the window.
    // 2 つの先頭はどちらも HEAD の祖先だが互いの祖先ではない。最後に紐付けた方だけを除外すると、
    // もう一方のコミットが範囲内に残ってしまう。
    const one = await fetchGitLog(repo, {
      range: `${base}..HEAD`,
      excludeRefs: [head2],
    });
    expect(one?.entries.map((e) => e.subject)).toContain('PR1 work');

    const both = await fetchGitLog(repo, {
      range: `${base}..HEAD`,
      excludeRefs: [head1, head2],
    });
    // Positive arm: a refused (null) fetch would satisfy the negative
    // assertions below vacuously over `?? []`, so pin that the fetch succeeded
    // and a merge commit (a descendant of the excluded heads, not reachable
    // from them) survives the exclusion.
    // 肯定側の確認: 取得が拒否されて null になると、下の否定のアサーションは `?? []` によって中身なしに
    // 成立してしまう。そこで取得が成功したことと、マージコミット（除外した先頭の子孫で、そこからは到達できない）が
    // 除外後も残ることを固定する。
    expect(both).not.toBeNull();
    const subjects = both?.entries.map((e) => e.subject) ?? [];
    expect(subjects).toContain('merge PR2');
    expect(subjects).not.toContain('PR1 work');
    expect(subjects).not.toContain('PR2 work');
  });

  it('refuses the fetch when an excluded ref is unsafe', async () => {
    await commit(repo, { 'b.txt': 'b' }, 'second');
    // Refs git itself rejects return null via the error path even without the
    // whitelist. The load-bearing case is a ref git would ACCEPT as an option
    // (`--max-count` here; `--output=<file>` would write a file): only the
    // pre-spawn guard refuses it, so an unsafe ref never reaches git's argv.
    // git 自身が拒否する ref は、許可リストが無くてもエラー経路で null になる。重要なのは git がオプションとして
    // 「受け付けてしまう」ref（ここでは `--max-count`。`--output=<file>` ならファイルを書き込む）で、それを拒否するのは
    // 起動前のガードだけ。そのため安全でない ref が git の引数（argv）に届くことはない。
    for (const bad of [
      '--upload-pack=evil',
      'a..b',
      '-leading',
      'HEAD;rm',
      '--max-count=1',
    ]) {
      expect(
        await fetchGitLog(repo, { range: 'HEAD', excludeRefs: [bad] }),
      ).toBeNull();
    }
  });

  it('refuses git-accepted refs that each single-ref clause rejects', async () => {
    await commit(repo, { 'b.txt': 'b' }, 'second');
    await git(repo, 'branch', 'feat@2026');
    // Each shape is one git ACCEPTS, so only the matching whitelist clause
    // keeps it out of argv: deleting that one clause turns this red while the
    // other two stay green. The set-level test above cannot see that — its
    // refs are ones git rejects via the error path regardless of the guard.
    // どの形も git が「受け付ける」ものなので、それを argv から締め出すのは対応する許可リストの条件だけ。
    // その条件を 1 つ削除するとこのテストは失敗し、他の 2 つは成功のまま。上の集合単位のテストではそれが
    // 見えない。そちらの ref はガードの有無に関係なく git がエラー経路で拒否するものだから。
    for (const bad of [
      '-n1', // leading '-' clause: git's short --max-count option （先頭 '-' の条件: git の --max-count の短縮オプション）
      'HEAD..HEAD~1', // '..' clause: a valid revision range （'..' の条件: 正当なリビジョン範囲）
      'feat@2026', // charset clause: '@' is legal in a git branch name （文字種の条件: '@' は git のブランチ名として正当）
      '^HEAD', // leading '^' clause: git negation, --not XORs it to inclusion （先頭 '^' の条件: git の否定指定。--not と打ち消し合って「含める」指定に反転してしまう）
    ]) {
      expect(
        await fetchGitLog(repo, { range: 'HEAD', excludeRefs: [bad] }),
      ).toBeNull();
    }
  });

  it('honours excludeRefs in the hash-prefix search arm', async () => {
    const base = await headSha(repo);
    await git(repo, 'checkout', '-q', '-b', 'pr', base);
    await commit(repo, { 'pr.txt': 'p' }, 'PR work');
    const prHead = await headSha(repo);
    await git(repo, 'checkout', '-q', 'main');
    // Searching by the PR head's hash prefix hits the --no-walk arm, which
    // must subtract the excluded ref like the walking arms do; the commit is
    // reachable from itself, so it must not be returned.
    // PR 先頭のハッシュ接頭辞で検索すると --no-walk の経路に入る。この経路も、履歴を辿る経路と同様に
    // 除外 ref を差し引かなければならない。コミットは自分自身から到達可能なので、返してはならない。
    const result = await fetchGitLog(repo, {
      search: prHead.slice(0, 8),
      excludeRefs: [prHead],
    });
    expect(result?.entries.map((e) => e.sha)).not.toContain(prHead);
  });

  // 【補足】range 未指定なら HEAD を起点に除外が適用される（base 自身の 'init' コミットも消える）。
  it('excludes from HEAD when no range is given', async () => {
    const base = await headSha(repo);
    await commit(repo, { 'c.txt': 'c' }, 'later work');
    const result = await fetchGitLog(repo, { excludeRefs: [base] });
    const subjects = result?.entries.map((e) => e.subject) ?? [];
    expect(subjects).toContain('later work');
    expect(subjects).not.toContain('init');
  });

  it('drops a safe-but-absent ref without failing the present exclusions', async () => {
    const base = await headSha(repo);
    await git(repo, 'checkout', '-q', '-b', 'pr', base);
    await commit(repo, { 'pr.txt': 'p' }, 'PR work');
    const prHead = await headSha(repo);
    await git(repo, 'checkout', '-q', 'main');
    await commit(repo, { 'loose.txt': 'l' }, 'loose work');
    await git(repo, 'merge', '-q', '--no-ff', 'pr', '-m', 'merge PR');

    // `origin/main` does not exist in this clone (no remote). Before the
    // existence probe it made `git log --not` die with `bad object`, refusing
    // the whole window; the caller's no-exclusion retry then re-listed the PR
    // commit. The absent ref is now dropped and the present PR head still
    // excludes its own commit while the loose commit survives.
    // このクローンには `origin/main` が存在しない（リモートが無い）。存在確認を入れる前は、これにより
    // `git log --not` が `bad object` で異常終了して範囲全体の取得が拒否され、呼び出し側の「除外なしでの再試行」が
    // PR のコミットを再び一覧に出していた。現在は存在しない ref は捨てられ、存在する PR 先頭は引き続き自分の
    // コミットを除外し、単独コミットは残る。
    const result = await fetchGitLog(repo, {
      range: `${base}..HEAD`,
      excludeRefs: [prHead, 'origin/main'],
    });
    expect(result).not.toBeNull();
    const subjects = result?.entries.map((e) => e.subject) ?? [];
    expect(subjects).not.toContain('PR work');
    expect(subjects).toContain('loose work');
  });

  // 【補足】除外 ref がすべて存在しなくても、取得自体は失敗せず通常どおり範囲を返す。
  it('still walks the window when every excluded ref is absent', async () => {
    const base = await headSha(repo);
    await commit(repo, { 'loose.txt': 'l' }, 'loose work');
    const result = await fetchGitLog(repo, {
      range: `${base}..HEAD`,
      excludeRefs: ['f'.repeat(40), 'origin/main'],
    });
    expect(result).not.toBeNull();
    expect(result?.entries.map((e) => e.subject)).toContain('loose work');
  });
});
