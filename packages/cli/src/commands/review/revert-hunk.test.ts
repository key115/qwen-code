/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The mechanical claim under test: hunk N of file F, extracted as a pure
// content revert and applied in reverse by git's own patch engine — never a
// hand transcription, never a reimplementation of `git apply`. The fixtures
// are real repositories and the applies are real, because the one oracle this
// command must agree with is git itself. The exceptions are deliberate: the
// spawn-failure and check-passed-apply-failed branches are driven through the
// exec seam, because no real git invocation can be made to take them
// deterministically.
//
// 日本語
// ここで検証する機械的な主張: ファイル F のハンク N を「純粋な内容の差し戻し（revert）」として
// 抽出し、git 自身のパッチエンジンで逆向きに適用すること。手作業の書き写しでも、`git apply` の
// 再実装でもない。フィクスチャは本物のリポジトリで、適用も本物である。このコマンドが一致すべき
// 唯一の判定基準（oracle）は git そのものだから。例外は意図的なもので、プロセス起動失敗と
// 「--check は通ったが本適用で失敗」の分岐は、実行の差し替え口（exec seam）経由で駆動する。
// 本物の git 呼び出しで、それらの分岐を決定的に通らせる方法はないため。
//
// 【補足】このファイルの役割: `qwen review revert-hunk`（revert-hunk.ts）のテスト。このコマンドは
// レビュー検証時に「PR の差分のうち 1 ハンクだけを作業ツリーから取り消し、プローブ（検証用の
// テスト実行）の結果が変わるか」を見て、そのハンクが本当に必要（load-bearing）かを測るための道具。
// 主な対象: listHunks（ハンク列挙）、parseHunkId（`<path>:<n>` の解析）、extractHunkPatch（1 ハンク
// の抽出）、runRevertHunk（`git apply -R` による適用と各種安全ガード）、revertHunkCommand（CLI）。
// 安全ガードの多くは「間違ったファイルを巻き戻さない」「共有ワークツリーを汚さない」ためのもの。

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import yargs from 'yargs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  extractHunkPatch,
  listHunks,
  parseHunkId,
  runRevertHunk,
  revertHunkCommand,
} from './revert-hunk.js';
import { parseDiff } from './lib/diff-plan.js';
import {
  writeStdoutLineSafe,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// 【補足】標準出力/標準エラーへの書き込みヘルパーをモックに差し替え、端末への出力を抑えつつ、
// 何が出力されたかを toHaveBeenCalledWith で検証できるようにする。
vi.mock('../../utils/stdioHelpers.js', () => ({
  ignoreBrokenPipe: vi.fn(),
  writeStdoutLine: vi.fn(),
  writeStdoutLineSafe: vi.fn(),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

// Every fixture repo this suite creates, removed at the end — one run leaves
// seven real git repositories otherwise, and CI shards multiply that.
// 日本語: このスイートが作るフィクスチャ用リポジトリはすべて最後に削除する。そうしないと 1 回の
// 実行で本物の git リポジトリが 7 個残り、CI のシャード数だけさらに増える。
const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

// The stdio helpers are `vi.fn()` mocks with no auto-clear (no clearMocks in
// vitest.config); without this, `toHaveBeenCalledWith` matches across EVERY
// prior test's calls, and since every message this command emits starts with
// `revert-hunk:` a stale call makes such an assertion vacuous. Clear per test
// so each mock assertion sees only its own test's calls.
//
// 日本語
// stdio ヘルパーは自動クリアされない `vi.fn()` モック（vitest.config に clearMocks が無い）。
// これが無いと `toHaveBeenCalledWith` は「それまでの全テスト」の呼び出しに対して一致を探し、
// このコマンドが出すメッセージはすべて `revert-hunk:` で始まるので、古い呼び出しのせいで検証が
// 空振り（vacuous）になる。テストごとにクリアして、各モック検証が自分のテストの呼び出しだけを見るようにする。
beforeEach(() => {
  vi.clearAllMocks();
});

// 【補足】テスト用の git 実行ヘルパー。cwd で git を実行し、標準出力を文字列で返す。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

// The R15-5/R24-1 cases below plant symlinks and (all but one) address trees
// under `.qwen/tmp`, where the location gate only has an answer where
// containment can exist. On Windows `mountRootFor` refuses every absolute
// path (a drive letter is a colon), so the gate never speaks — and the
// fixtures cannot even be built there, symlink creation being privileged.
// Same convention as worktree.test.ts / scratch-tree.test.ts.
//
// 日本語
// 下の R15-5/R24-1 のケースはシンボリックリンクを仕込み、（1 つを除き）`.qwen/tmp` 配下の
// ツリーを対象にする。そこでは場所のゲートが、包含関係（containment）が成立する環境でしか
// 答えを持たない。Windows では `mountRootFor` がすべての絶対パスを拒否する（ドライブ文字に
// コロンがあるため）のでゲートは何も言わず、さらにシンボリックリンク作成に特権が要るので
// フィクスチャ自体を作れない。worktree.test.ts / scratch-tree.test.ts と同じ慣例。
const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

/**
 * A real two-hunk history: a base commit, then one commit editing the file's
 * top AND bottom — far enough apart that git emits two hunks. The tree is
 * left at the "PR head" state, which is what a scratch tree holds.
 *
 * 日本語
 * 本物の 2 ハンクの履歴: ベースのコミットと、ファイルの先頭「と」末尾を編集するコミット。
 * 両者は git が 2 つのハンクに分けるほど離れている。ツリーは「PR head」の状態のまま残す
 * （スクラッチツリーが保持するのはこの状態）。
 * 【補足】trailingNewline=false で末尾改行なしのファイルにでき、`\ No newline` マーカーの検証に使う。
 * 戻り値: { dir: リポジトリ, diffPath: HEAD~1..HEAD の差分ファイル }。
 */
function twoHunkFixture(trailingNewline = true) {
  const dir = tempDir('rh-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  const base = [
    'top-old',
    ...Array.from({ length: 10 }, (_, i) => `mid-${i}`),
    'bottom-old',
  ].join('\n');
  writeFileSync(join(dir, 'f.txt'), base + (trailingNewline ? '\n' : ''));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  const head = [
    'top-new',
    ...Array.from({ length: 10 }, (_, i) => `mid-${i}`),
    'bottom-new',
  ].join('\n');
  writeFileSync(join(dir, 'f.txt'), head + (trailingNewline ? '\n' : ''));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'pr');
  const diffPath = join(dir, 'pr.diff');
  writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));
  return { dir, diffPath };
}

/**
 * A scratch tree in the pipeline's real geometry — a genuine linked worktree
 * at `<repo>/.qwen/tmp/shard/scratch`, one commit deep, with the PR diff
 * beside it. The `shard` component is the ancestor between the review temp
 * root and the leaf that the R24-1 witness swaps for a symlink.
 *
 * 日本語
 * パイプラインの実際の配置どおりのスクラッチツリー。`<repo>/.qwen/tmp/shard/scratch` にある
 * 本物のリンクドワークツリー（linked worktree）で、コミットは 1 つ、隣に PR の差分がある。
 * `shard` 要素は、レビュー用一時ルートと末端の間にある祖先ディレクトリで、R24-1 の証拠テストが
 * これをシンボリックリンクに差し替える。
 */
function scratchTreeFixture() {
  const repo = join(tempDir('rh-scratch-'), 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  writeFileSync(join(repo, 'a.ts'), 'export const x = 2;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'pr head');
  const diffPath = join(repo, 'p.diff');
  writeFileSync(
    diffPath,
    [
      'diff --git a/a.ts b/a.ts',
      'index 1111111..2222222 100644',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1 +1 @@',
      '-export const x = 1;',
      '+export const x = 2;',
      '',
    ].join('\n'),
  );
  const shard = join(repo, '.qwen', 'tmp', 'shard');
  mkdirSync(shard, { recursive: true });
  const scratch = join(shard, 'scratch');
  git(repo, 'worktree', 'add', '--detach', scratch);
  return { diffPath, shard, scratch };
}

describe('listHunks', () => {
  it('enumerates hunks under stable <path>:<n> ids with their headers and counts', () => {
    // 【補足】ID は `<パス>:<ハンク番号（1 始まり）>`。header は `@@ -a,b +c,d @@` の行、
    // addedLines/removedLines はそのハンクの追加・削除行数。
    const { diffPath } = twoHunkFixture();
    const hunks = listHunks(readFileSync(diffPath, 'utf8'));
    expect(hunks.map((h) => h.id)).toEqual(['f.txt:1', 'f.txt:2']);
    expect(hunks[0].header).toMatch(/^@@ /);
    expect(hunks[0].addedLines).toBe(1);
    expect(hunks[0].removedLines).toBe(1);
  });

  it('keeps added and removed on their own counters — an asymmetric hunk tells them apart', () => {
    // Every 1+/1- fixture is blind to a counter transposition; the verifier
    // sizes mutations off these numbers.
    // 日本語: 1 行追加・1 行削除のフィクスチャばかりでは、2 つのカウンターの取り違えを検出
    // できない。検証者は変異の大きさをこの数値で見積もるので重要。
    const dir = tempDir('rh-cnt-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    // Repo convention for git-fixture tests: pin LF so `git apply -R` does not
    // write CRLF into the reverted tree under a core.autocrlf=true host
    // (the Git-for-Windows default), which would fail the exact-LF asserts.
    // 日本語: git フィクスチャを使うテストのリポジトリ慣例: LF に固定し、core.autocrlf=true の
    // ホスト（Git for Windows の既定）で `git apply -R` が差し戻したツリーに CRLF を書かない
    // ようにする。CRLF が入ると LF 完全一致の検証が失敗する。
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'c.txt'), 'one\ntwo\nthree\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'c.txt'), 'one\nTWO\n2.5\nthree\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const hunks = listHunks(git(dir, 'diff', 'HEAD~1', 'HEAD'));
    expect(hunks[0].addedLines).toBe(2);
    expect(hunks[0].removedLines).toBe(1);
  });
});

describe('parseHunkId', () => {
  it('splits from the RIGHT, so a path containing a colon still resolves', () => {
    // 【補足】パス自体にコロンが含まれても、右端のコロンで分割するので正しく解釈できる。
    expect(parseHunkId('a:b/c.ts:3')).toEqual({ path: 'a:b/c.ts', n: 3 });
  });

  it('refuses anything that is not <path>:<n> with n >= 1', () => {
    // 【補足】番号なし・0・数字以外・パス空はいずれも null（不正な ID）。
    for (const bad of ['f.txt', 'f.txt:0', 'f.txt:x', ':2']) {
      expect(parseHunkId(bad)).toBeNull();
    }
  });
});

describe('runRevertHunk', () => {
  it('reverts exactly the selected hunk and leaves the other in place', () => {
    // 【補足】基本動作: f.txt:1（先頭の編集）だけを差し戻し、f.txt:2（末尾）はそのまま残す。
    const { dir, diffPath } = twoHunkFixture();
    const report = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:1',
    });
    expect(report.applied).toBe(true);
    expect(report.hunk?.id).toBe('f.txt:1');
    const content = readFileSync(join(dir, 'f.txt'), 'utf8');
    // Hunk 1 (the top edit) is back at base; hunk 2 (the bottom) is untouched.
    // 日本語: ハンク 1（先頭の編集）はベースの状態に戻り、ハンク 2（末尾）は手付かず。
    expect(content).toContain('top-old');
    expect(content).toContain('bottom-new');
    expect(content).not.toContain('top-new');
  });

  it('accepts a non-canonical hunk number without throwing mid-mutation', () => {
    // `parseHunkId` accepts `1.0`/`01` (Number() semantics); the lookup keys
    // on the PARSED selector, so these resolve to the same hunk instead of
    // leaving `entry` undefined and throwing AFTER the tree was mutated —
    // with exit code 2 telling the caller nothing happened.
    // 日本語: `parseHunkId` は `1.0`/`01` も受け付ける（Number() の意味論）。検索は「解析後の」
    // セレクターで行うので、これらは同じハンクに解決される。そうしないと `entry` が undefined の
    // まま、ツリーを変更した「後」で例外が投げられ、終了コード 2 が呼び出し側に「何も起きていない」
    // と誤って伝えてしまう。
    for (const alias of ['f.txt:01', 'f.txt:1.0']) {
      const { dir, diffPath } = twoHunkFixture();
      const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: alias });
      expect(r.applied).toBe(true);
      expect(r.hunk?.id).toBe('f.txt:1');
    }
  });

  it('refuses via --check when the context no longer matches, tree unchanged', () => {
    // 【補足】適用前に `git apply -R --check` で事前確認し、適用できない場合はツリーを一切変えずに
    // applied=false と conflict（理由）を返すことを検証する。
    const { dir, diffPath } = twoHunkFixture();
    const first = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'f.txt:1' });
    expect(first.applied).toBe(true);
    const before = readFileSync(join(dir, 'f.txt'), 'utf8');
    // Reverting the same hunk again cannot apply — its "+" side is gone. The
    // refusal must leave the tree byte-identical, or the verifier's next
    // probe measures a half-mutation nothing reports.
    // 日本語: 同じハンクをもう一度差し戻すことはできない（"+" 側がもう無い）。拒否するときは
    // ツリーをバイト単位で同一に保たねばならない。さもないと検証者の次のプローブが、誰も報告して
    // いない「中途半端な変異」を測ってしまう。
    const second = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:1',
    });
    expect(second.applied).toBe(false);
    expect(second.conflict).toBeTruthy();
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe(before);
  });

  it('names a hunk that does not exist instead of guessing', () => {
    // 【補足】存在しないハンク・ファイル・不正な ID には推測で別のハンクを当てず、
    // `--list` で一覧を見るよう案内するメッセージを返す。
    const { dir, diffPath } = twoHunkFixture();
    for (const hunk of ['f.txt:9', 'nope.ts:1', 'garbage']) {
      const r = runRevertHunk({ diff: diffPath, tree: dir, hunk });
      expect(r.applied).toBe(false);
      expect(r.note).toContain('--list');
    }
  });

  it('carries the `\\ No newline at end of file` marker with its hunk', () => {
    // The marker lives INSIDE the hunk's diff range; a transcription that
    // drops it reverts to a file with a trailing newline the base never had —
    // a mutation different from the one the report claims was tested.
    // 日本語: このマーカーはハンクの差分範囲の「内側」にある。書き写しでこれを落とすと、ベースには
    // 無かった末尾改行付きのファイルに戻ってしまう。報告上「検証した」とされる変異とは別物になる。
    const { dir, diffPath } = twoHunkFixture(false);
    const diffText = readFileSync(diffPath, 'utf8');
    const { files } = parseDiff(diffText);
    const last = files[0].hunks.length;
    expect(extractHunkPatch(diffText, files[0], last)).toContain(
      '\\ No newline at end of file',
    );
    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: `f.txt:${last}`,
    });
    expect(r.applied).toBe(true);
    const content = readFileSync(join(dir, 'f.txt'), 'utf8');
    expect(content).toContain('bottom-old');
    expect(content.endsWith('\n')).toBe(false);
  });

  it('reverts a renamed file’s content hunk WITHOUT rewinding the rename', () => {
    // A rename-with-edits section carries `similarity index`/`rename from`/
    // `rename to`; carried into the patch, `git apply -R` would move the file
    // back to its OLD path while the report claims a content revert at the
    // new one — and the verifier's probe would then fail because the file
    // moved, not because the hunk is load-bearing.
    //
    // 日本語
    // 名前変更＋編集のセクションは `similarity index`/`rename from`/`rename to` を含む。これを
    // パッチに含めると `git apply -R` はファイルを「古い」パスへ戻してしまう一方、報告は新しいパスでの
    // 内容の差し戻しを主張する。すると検証者のプローブは、ハンクが必要だからではなく、ファイルが
    // 移動したせいで失敗する。
    const dir = tempDir('rh-ren-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    const body = Array.from({ length: 12 }, (_, i) => `line-${i}`).join('\n');
    writeFileSync(join(dir, 'old.txt'), `top-old\n${body}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    git(dir, 'mv', 'old.txt', 'new.txt');
    writeFileSync(join(dir, 'new.txt'), `top-new\n${body}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'rename+edit');
    const diffText = git(dir, 'diff', '-M', 'HEAD~1', 'HEAD');
    expect(diffText).toContain('rename from');
    const diffPath = join(dir, 'ren.diff');
    writeFileSync(diffPath, diffText);

    const { files } = parseDiff(diffText);
    const patch = extractHunkPatch(diffText, files[0], 1);
    expect(patch).not.toContain('rename from');
    expect(patch).not.toContain('similarity index');

    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'new.txt:1' });
    expect(r.applied).toBe(true);
    // The file stays where the PR put it; only the content hunk reverted.
    // 日本語: ファイルは PR が置いた場所に留まり、内容のハンクだけが差し戻される。
    expect(readFileSync(join(dir, 'new.txt'), 'utf8')).toContain('top-old');
    expect(statSync(join(dir, 'new.txt')).isFile()).toBe(true);
    expect(() => statSync(join(dir, 'old.txt'))).toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'reverts a mode-changed file’s content hunk WITHOUT flipping the mode',
    () => {
      // `old mode`/`new mode` lines carried into the patch would strip the +x
      // the PR added while the note claims a content-only revert — the probe
      // then fails because the script lost its execute bit.
      // 日本語: `old mode`/`new mode` 行をパッチに含めると、PR が付けた +x（実行権限）が外れる一方、
      // 注記は内容のみの差し戻しを主張する。するとプローブはスクリプトが実行権限を失ったせいで失敗する。
      const dir = tempDir('rh-mode-');
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'config', 'user.email', 't@t');
      git(dir, 'config', 'user.name', 't');
      git(dir, 'config', 'core.autocrlf', 'false');
      writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho old\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', 'base');
      writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho new\n');
      chmodSync(join(dir, 'run.sh'), 0o755);
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', 'mode+edit');
      const diffText = git(dir, 'diff', 'HEAD~1', 'HEAD');
      expect(diffText).toContain('old mode');
      const diffPath = join(dir, 'mode.diff');
      writeFileSync(diffPath, diffText);

      const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'run.sh:1' });
      expect(r.applied).toBe(true);
      expect(readFileSync(join(dir, 'run.sh'), 'utf8')).toContain('echo old');
      // The execute bit the PR set survives the content revert.
      // 日本語: PR が付けた実行ビットは、内容の差し戻し後も残る。
      expect(statSync(join(dir, 'run.sh')).mode & 0o111).not.toBe(0);
    },
  );

  it('refuses a plain edit under a non-standard prefix rather than risk mis-targeting it', () => {
    // The command assumes git's a/ b/ prefixes at every layer; a custom
    // (--src-prefix) or absent (--no-prefix) prefix is refused wholesale,
    // which is safe where a -p1 mis-apply or a spurious rename-rewrite is
    // not. The pipeline's own captures always use default prefixes.
    //
    // 日本語
    // このコマンドはあらゆる層で git の a/ b/ 接頭辞を前提とする。独自（--src-prefix）や接頭辞なし
    // （--no-prefix）は丸ごと拒否する。-p1 での誤適用や偽の名前変更の書き換えは安全でないが、
    // 拒否なら安全だから。パイプライン自身の capture は常に既定の接頭辞を使う。
    // 【補足】harnessFailure=true は「差分の結合関係ではなく、道具・入力側の問題」を表す（終了コード 2）。
    const dir = tempDir('rh-plainpfx-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'caf\u00e9.txt'), 'top-old\nmid\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'caf\u00e9.txt'), 'top-new\nmid\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'edit');
    const diffText = git(
      dir,
      'diff',
      '--src-prefix=old/',
      '--dst-prefix=new/',
      'HEAD~1',
      'HEAD',
    );
    const diffPath = join(dir, 'plainpfx.diff');
    writeFileSync(diffPath, diffText);
    const id = listHunks(diffText)[0].id;
    const before = readFileSync(join(dir, 'caf\u00e9.txt'), 'utf8');
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: id });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('standard a/ b/');
    // Nothing was touched — no move, no content change.
    // 日本語: 何も触られていない（移動も内容変更もない）。
    expect(readFileSync(join(dir, 'caf\u00e9.txt'), 'utf8')).toBe(before);
  });

  it('grounds the prefix in the tree: a --no-prefix capture under a literal b/ dir is a harness fact, not a coupling refusal', () => {
    // The syntactic gate CANNOT catch this: a real file under a top-level dir
    // named `b`, captured with --no-prefix, has tokens (`+++ b/new`) that are
    // indistinguishable from a default `b/` prefix, so it passes the gate. But
    // git apply -R -p1 strips the `b/` and targets `new`, which is not in the
    // tree — so the refusal is a prefix/tree fact (exit 2), not the exit-1
    // coupling fact git's "No such file" would otherwise be recorded as.
    //
    // 日本語
    // 構文上のゲートではこれを捕まえられない: トップレベルの `b` というディレクトリにある実ファイルを
    // --no-prefix で capture すると、トークン（`+++ b/new`）が既定の `b/` 接頭辞と区別できず、ゲートを
    // 通過する。しかし git apply -R -p1 は `b/` を剥がして `new` を対象にし、それはツリーに無い。
    // よってこの拒否は接頭辞とツリーの事実（終了コード 2）であって、本来なら git の「No such file」が
    // 記録されてしまう終了コード 1 の「結合（coupling）」の事実ではない。
    const dir = tempDir('rh-noprefix-a-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    git(dir, 'commit', '-qm', 'empty', '--allow-empty');
    mkdirSync(join(dir, 'b'), { recursive: true });
    writeFileSync(join(dir, 'b', 'new'), 'line1\nline2\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'create b/new');
    const diffText = git(dir, 'diff', '--no-prefix', 'HEAD~1', 'HEAD');
    const diffPath = join(dir, 'np.diff');
    writeFileSync(diffPath, diffText);
    // Sanity: the token really looks like a default b/ prefix.
    // 日本語: 健全性確認: トークンが本当に既定の b/ 接頭辞に見えること。
    expect(diffText).toContain('+++ b/new');
    const id = listHunks(diffText)[0].id;
    const before = readFileSync(join(dir, 'b', 'new'), 'utf8');
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: id });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.conflict).toBeUndefined(); // NOT the exit-1 coupling class （終了コード 1 の結合クラスではない）
    // Refused at the `diff --git` header check (the creation's tokens are
    // `diff --git b/new b/new` under --no-prefix) — or, for a capture that
    // forges that header too, at the tree-grounded backstop. Either is exit 2.
    // 日本語: `diff --git` ヘッダーの検査で拒否される（--no-prefix での新規作成のトークンは
    // `diff --git b/new b/new`）。そのヘッダーまで偽装した capture なら、ツリーに基づく最後の
    // 防衛線（backstop）で拒否される。どちらも終了コード 2。
    expect(r.note).toMatch(
      /standard a\/ b\/ prefixes|non-default diff prefixes/,
    );
    // The real file under b/ is untouched.
    // 日本語: b/ 配下の実ファイルは手付かず。
    expect(readFileSync(join(dir, 'b', 'new'), 'utf8')).toBe(before);
  });

  it('grounds the prefix in the tree: a --no-prefix rename under literal a/ b/ dirs never rewinds the wrong file', () => {
    // Entrance (b): a rename a/x → b/y under literal top-level dirs, captured
    // with --no-prefix and rename metadata, passes the syntactic gate AND the
    // move/copy rewrite. But git apply -R -p1 resolves the target to `y`, which
    // is not in the tree (the real file is b/y) — caught by the tree check
    // before any mutation, so the wrong file is never rewound.
    //
    // 日本語
    // 入口 (b): 実在するトップレベルの a/ と b/ ディレクトリで a/x → b/y に名前変更し、--no-prefix と
    // 名前変更メタデータ付きで capture したもの。構文上のゲートも move/copy の書き換えも通過する。
    // しかし git apply -R -p1 は対象を `y` と解決し、それはツリーに無い（実ファイルは b/y）。
    // 変更を加える前のツリー検査で捕まるので、間違ったファイルが巻き戻されることはない。
    const dir = tempDir('rh-noprefix-b-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    mkdirSync(join(dir, 'a'), { recursive: true });
    writeFileSync(join(dir, 'a', 'x'), 'line1\nline2\nline3\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    mkdirSync(join(dir, 'b'), { recursive: true });
    writeFileSync(join(dir, 'b', 'y'), 'line1\nLINE2\nline3\n'); // renamed + edited （名前を変更して編集した状態）
    rmSync(join(dir, 'a', 'x'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'rename a/x -> b/y with edit');
    const diffText = git(dir, 'diff', '-M', '--no-prefix', 'HEAD~1', 'HEAD');
    const diffPath = join(dir, 'np-rename.diff');
    writeFileSync(diffPath, diffText);
    // Sanity: it really is a --no-prefix rename whose tokens look default.
    // 日本語: 健全性確認: 本当に --no-prefix の名前変更で、トークンが既定に見えること。
    // 【補足】`?.id ?? 'b/y:1'` はオプショナルチェーンと null 合体演算子: 見つからなければ既定 ID を使う。
    expect(diffText).toContain('rename to b/y');
    const id = listHunks(diffText).find((h) => h.path === 'b/y')?.id ?? 'b/y:1';
    const beforeY = readFileSync(join(dir, 'b', 'y'), 'utf8');
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: id });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.conflict).toBeUndefined();
    // The real renamed file is untouched — no wrong-file rewind.
    // 日本語: 名前変更された実ファイルは手付かず（間違ったファイルの巻き戻しなし）。
    expect(readFileSync(join(dir, 'b', 'y'), 'utf8')).toBe(beforeY);
    // And no stray root file `y` was created.
    // 日本語: ルートに迷子のファイル `y` も作られていない。
    expect(existsSync(join(dir, 'y'))).toBe(false);
  });

  it('refuses a --no-prefix rename EVEN with a content-matching decoy at the stripped path (R12-1)', () => {
    // The round-14 tree check caught this only when the stripped path was
    // absent; a committed decoy `y` matching the hunk content let --check pass
    // and the wrong file was rewound. The metadata cross-check (git never
    // prefixes `rename to`) refuses the rewrite BEFORE any apply, decoy or not.
    //
    // 日本語
    // 第 14 ラウンドのツリー検査は、剥がした後のパスが「存在しない」ときにしかこれを捕まえられなかった。
    // ハンクの内容と一致する囮（decoy）`y` がコミットされていると --check が通り、間違ったファイルが
    // 巻き戻されていた。メタデータの照合（git は `rename to` に接頭辞を付けない）により、囮の有無に
    // かかわらず、どの適用よりも「前」に書き換えを拒否する。
    const dir = tempDir('rh-decoy-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    mkdirSync(join(dir, 'a'), { recursive: true });
    writeFileSync(join(dir, 'a', 'x'), 'top-old\nmid\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    mkdirSync(join(dir, 'b'), { recursive: true });
    writeFileSync(join(dir, 'b', 'y'), 'top-new\nmid\n');
    rmSync(join(dir, 'a', 'x'));
    const diffText = git(dir, 'diff', '-M', '--no-prefix'); // working-tree rename （作業ツリー上の名前変更）
    // Plant a committed decoy root `y` holding the hunk's NEW content, so a
    // -p1 revert of `y` would "succeed".
    // 日本語: ハンクの「新しい」内容を持つ囮 `y` をルートにコミットして仕込み、-p1 で `y` を差し戻すと
    // 「成功」してしまう状況を作る。
    writeFileSync(join(dir, 'y'), 'top-new\nmid\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'rename + decoy y');
    const diffPath = join(dir, 'decoy.diff');
    writeFileSync(diffPath, diffText);
    const id = listHunks(diffText).find((h) => h.path === 'b/y')?.id ?? 'b/y:1';
    const beforeDecoy = readFileSync(join(dir, 'y'), 'utf8');
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: id });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    // The decoy at the stripped path was NOT rewound.
    // 日本語: 剥がした後のパスにある囮は巻き戻されて「いない」。
    expect(readFileSync(join(dir, 'y'), 'utf8')).toBe(beforeDecoy);
  });

  it('refuses when the resolved target is a DIRECTORY, not a false applied:true (R14-2)', () => {
    // On some git versions (2.43) `git apply -R --check` exits 0 on a directory
    // at the target and the real apply no-ops — a false applied:true over an
    // untouched tree. Driven through the seam with --check forced to pass (as
    // that git does), the success-path lstat guard must refuse the directory
    // BEFORE the apply. (git 2.55 fails --check "wrong type" instead, a
    // different but also-safe path — this pins the guard for the exit-0 gits.)
    //
    // 日本語
    // 一部の git バージョン（2.43）では、対象がディレクトリのとき `git apply -R --check` が 0 で終了し、
    // 本適用は何もしない。つまり手付かずのツリーに対して偽の applied:true になる。差し替え口（seam）
    // 経由で --check を（その git と同様に）強制的に通らせ、成功経路の lstat ガードが適用「前」に
    // ディレクトリを拒否することを確かめる。（git 2.55 は代わりに --check が "wrong type" で失敗し、
    // 別の、やはり安全な経路になる。これは 0 で終了する git 向けにガードを固定するもの。）
    // 【補足】exec オプションは git 実行関数の差し替え口（テスト用の依存性注入）。
    const { dir, diffPath } = twoHunkFixture();
    rmSync(join(dir, 'f.txt'));
    mkdirSync(join(dir, 'f.txt')); // the target is now a directory （対象がディレクトリになった）
    const calls: string[][] = [];
    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:1',
      exec: (_cwd, a) => {
        calls.push(a);
        return { status: 0, stderr: '' }; // git 2.43: --check passes on a dir （git 2.43: ディレクトリでも --check が通る）
      },
    });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('directory or special file');
    // The guard fired BEFORE the real apply — only --check ran through the seam.
    // 日本語: ガードは本適用の「前」に発火した。差し替え口を通ったのは --check だけ。
    expect(calls.filter((a) => !a.includes('--check'))).toEqual([]);
  });

  it('a C-quoted (non-ASCII) filename reverted twice stays a coupling refusal, not a prefix fact (R14-1)', () => {
    // The target existence check must use the DECODED path, or a C-quoted name
    // resolves to a literal backslash-octal string that never exists and a
    // genuine "already reverted" refusal is misrouted from conflict (exit 1) to
    // harnessFailure (exit 2) advising a no-op prefix repair.
    // 日本語: 対象の存在確認は「デコード後」のパスで行わねばならない。さもないと C 言語風に
    // クォートされた名前（git が非 ASCII 文字を `"caf\303\251.txt"` のように表す形式）が、
    // バックスラッシュ＋8 進数の文字列そのものとして解決されて永遠に存在せず、本物の「既に差し戻し
    // 済み」の拒否が conflict（終了コード 1）から harnessFailure（終了コード 2）に誤って振り分けられ、
    // 意味のない接頭辞の修正を勧めてしまう。
    const dir = tempDir('rh-cq-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    const fname = 'café.txt';
    writeFileSync(join(dir, fname), 'top-old\nmid\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, fname), 'top-new\nmid\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'edit');
    const diffText = git(dir, 'diff', 'HEAD~1', 'HEAD');
    // Sanity: git C-quoted the non-ASCII name in the header.
    // 日本語: 健全性確認: git がヘッダー内の非 ASCII 名を C クォートしていること。
    expect(diffText).toContain('\\303\\251');
    const diffPath = join(dir, 'cq.diff');
    writeFileSync(diffPath, diffText);
    const id = listHunks(diffText)[0].id;
    expect(runRevertHunk({ diff: diffPath, tree: dir, hunk: id }).applied).toBe(
      true,
    );
    // Second revert: content no longer matches — a genuine coupling refusal.
    // 日本語: 2 回目の差し戻し: 内容がもう一致しない — 本物の「結合による拒否」。
    const second = runRevertHunk({ diff: diffPath, tree: dir, hunk: id });
    expect(second.applied).toBe(false);
    expect(second.harnessFailure).toBeUndefined();
    expect(second.conflict).toBeTruthy();
  });

  it('a glob-magic target absent from the tree is a harness fact even when a sibling matches the glob (R15-2)', () => {
    // `git ls-files -- 'test[1].ts'` treats `[1]` as a character class and
    // matches a tracked `test1.ts`, so a pathspec-based check would report the
    // absent `test[1].ts` as tracked and route git's "No such file" into the
    // exit-1 coupling class. The in-process byte comparison has no glob.
    // 日本語: `git ls-files -- 'test[1].ts'` は `[1]` を文字クラスとして扱い、追跡中の `test1.ts` に
    // 一致してしまう。パス指定（pathspec）ベースの確認だと、存在しない `test[1].ts` を追跡中と報告し、
    // git の「No such file」を終了コード 1 の結合クラスに振り分けてしまう。プロセス内でのバイト比較
    // には glob が無いので、この問題が起きない。
    const dir = tempDir('rh-glob-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'test[1].ts'), 'old\n');
    writeFileSync(join(dir, 'test1.ts'), 'sibling\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'test[1].ts'), 'new\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const diffPath = join(dir, 'g.diff');
    writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));
    // Now make the target ABSENT (tree and index) while the sibling stays.
    // 日本語: ここで対象を（ツリーからもインデックスからも）「存在しない」状態にし、兄弟ファイルは残す。
    git(dir, 'rm', '-q', 'test[1].ts');
    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'test[1].ts:1',
    });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true); // NOT the exit-1 conflict class （終了コード 1 の conflict クラスではない）
    expect(r.conflict).toBeUndefined();
  });

  it('refuses a byte-identical hunk that git applies as an exit-0 no-op (R15-4)', () => {
    // A hunk whose - and + sides are the same bytes (a redaction pass that
    // equalised them) reverse-applies with exit 0 over an untouched tree.
    // applied:true there is a false witness; the before/after snapshot must
    // refuse it. A legitimate revert still reports applied:true (every other
    // applying test in this suite).
    //
    // 日本語
    // - 側と + 側が同じバイト列のハンク（伏せ字処理で両者が同じになったものなど）は、逆適用しても
    // 手付かずのツリーに対して終了コード 0 になる。そこで applied:true とするのは偽の証拠なので、
    // 適用前後のスナップショット比較で拒否しなければならない。正当な差し戻しは引き続き applied:true を
    // 報告する（このスイートの他の適用テストすべて）。
    const dir = tempDir('rh-noop-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'f.txt'), 'token\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    const diffPath = join(dir, 'noop.diff');
    writeFileSync(
      diffPath,
      [
        'diff --git a/f.txt b/f.txt',
        'index 1111111..2222222 100644',
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1 +1 @@',
        '-token',
        '+token',
        '',
      ].join('\n'),
    );
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'f.txt:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('byte-identical');
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('token\n');
  });

  it('a DELETION hunk reverted twice stays a coupling refusal, not a prefix fact (R15-6)', () => {
    // A PR-deleted file is legitimately absent from the index of a PR-head
    // checkout; after the first (un-delete) revert it exists only on disk.
    // Index membership alone would misroute the second revert to a harness
    // fact with unactionable recapture advice; "in index OR on disk" keeps it
    // the exit-1 already-reverted class.
    //
    // 日本語
    // PR で削除されたファイルは、PR head のチェックアウトのインデックスには正当に存在しない。最初の
    // （削除を取り消す）差し戻し後は、ディスク上にだけ存在する。インデックスへの登録だけで判断すると、
    // 2 回目の差し戻しを、役に立たない「再 capture」の助言付きの harness 事実に誤って振り分ける。
    // 「インデックスにある、または、ディスク上にある」で判定すれば、終了コード 1 の「既に差し戻し済み」
    // クラスに保てる。
    const dir = tempDir('rh-del2-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'keep.txt'), 'k\n');
    writeFileSync(join(dir, 'doomed.txt'), 'bye\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    rmSync(join(dir, 'doomed.txt'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'pr deletes doomed');
    const diffPath = join(dir, 'del.diff');
    writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));
    const first = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'doomed.txt:1',
    });
    expect(first.applied).toBe(true);
    expect(readFileSync(join(dir, 'doomed.txt'), 'utf8')).toBe('bye\n');
    const second = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'doomed.txt:1',
    });
    expect(second.applied).toBe(false);
    expect(second.harnessFailure).toBeUndefined();
    expect(second.conflict).toBeTruthy();
  });

  it.skipIf(process.platform !== 'linux')(
    'a filename with a raw non-UTF-8 byte round-trips byte-faithfully through the tree checks (R14-1)',
    () => {
      // git C-quotes `caf\xE9.txt` as `"caf\351.txt"`. Decoding that through
      // UTF-8 yields U+FFFD, re-encoded as EF BF BD — which can never match the
      // index entry or the disk (E9) — so a genuine double-revert coupling
      // refusal would misroute to a "not tracked" harness fact. The byte-
      // faithful target keeps it the exit-1 class. Linux only: APFS/NTFS
      // reject or normalise invalid-UTF-8 names.
      //
      // 日本語
      // git は `caf\xE9.txt` を `"caf\351.txt"` と C クォートする。これを UTF-8 でデコードすると
      // U+FFFD（置換文字）になり、再エンコードすると EF BF BD になる。それはインデックスのエントリにも
      // ディスク（E9）にも決して一致しないので、本物の「二重差し戻し」による結合の拒否が「追跡されて
      // いない」という harness 事実に誤って振り分けられてしまう。バイトに忠実な対象パスなら終了コード 1
      // のクラスに保てる。Linux 限定: APFS/NTFS は不正な UTF-8 の名前を拒否または正規化する。
      // 【補足】そのためファイル名は Buffer（バイト列）で直接組み立て、差分も latin1 で扱っている。
      const dir = tempDir('rh-latin1-');
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'config', 'user.email', 't@t');
      git(dir, 'config', 'user.name', 't');
      git(dir, 'config', 'core.autocrlf', 'false');
      const name = Buffer.from([
        0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74,
      ]);
      const p = Buffer.concat([Buffer.from(dir + '/'), name]);
      writeFileSync(p, 'top-old\nmid\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', 'base');
      writeFileSync(p, 'top-new\nmid\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', 'edit');
      const diffPath = join(dir, 'l1.diff');
      const diffBytes = execFileSync('git', ['diff', 'HEAD~1', 'HEAD'], {
        cwd: dir,
      });
      writeFileSync(diffPath, diffBytes);
      expect(diffBytes.toString('latin1')).toContain('\\351');
      const id = listHunks(diffBytes.toString('latin1'))[0].id;
      expect(
        runRevertHunk({ diff: diffPath, tree: dir, hunk: id }).applied,
      ).toBe(true);
      const second = runRevertHunk({ diff: diffPath, tree: dir, hunk: id });
      expect(second.applied).toBe(false);
      expect(second.harnessFailure).toBeUndefined();
      expect(second.conflict).toBeTruthy();
    },
  );

  it('strips diff -u timestamp suffixes from ---/+++ headers like git does (R14-7)', () => {
    // `diff -u` captures carry `\t<mtime>` after the path. git truncates it;
    // a model that keeps it embeds a tab in the hunk id, compares mtimes as
    // if they were paths, and queries a timestamped path that is never
    // tracked — misrouting a genuine coupling refusal to exit 2.
    // 日本語: `diff -u` の capture はパスの後に `\t<mtime>` を持つ。git はこれを切り捨てる。残したままの
    // 解析だと、ハンク ID にタブが入り、mtime をパスのように比較し、決して追跡されないタイムスタンプ付き
    // パスを問い合わせることになり、本物の結合による拒否を終了コード 2 に誤って振り分けてしまう。
    const { dir, diffPath } = twoHunkFixture();
    const stamped = readFileSync(diffPath, 'utf8')
      .replace(/^--- a\/f\.txt$/m, '--- a/f.txt\t2026-08-27 10:00:00')
      .replace(/^\+\+\+ b\/f\.txt$/m, '+++ b/f.txt\t2026-08-27 10:00:01');
    const stampedPath = join(dir, 'stamped.diff');
    writeFileSync(stampedPath, stamped);
    // The id is the bare path — no tab, no timestamp.
    // 日本語: ID は素のパス（タブもタイムスタンプも無し）。
    expect(listHunks(stamped).map((h) => h.id)).toEqual(['f.txt:1', 'f.txt:2']);
    const first = runRevertHunk({
      diff: stampedPath,
      tree: dir,
      hunk: 'f.txt:1',
    });
    expect(first.applied).toBe(true);
    // Differing mtimes did NOT read as "paths differ"; and the genuine
    // second-revert refusal stays the conflict class.
    // 日本語: 異なる mtime が「パスが異なる」とは読まれなかった。そして本物の 2 回目の差し戻しの
    // 拒否は conflict クラスのまま。
    const second = runRevertHunk({
      diff: stampedPath,
      tree: dir,
      hunk: 'f.txt:1',
    });
    expect(second.applied).toBe(false);
    expect(second.harnessFailure).toBeUndefined();
    expect(second.conflict).toBeTruthy();
  });

  it('refuses a rename/copy section whose destination metadata line is missing (R12-1)', () => {
    // `rename from` without `rename to` is metadata git never emits; with no
    // destination the metadata cross-check has nothing to compare and would
    // fail OPEN onto a rewrite it cannot vouch for. Refuse the incomplete
    // shape.
    // 日本語: `rename to` 無しの `rename from` は、git が決して出力しないメタデータ。移動先が無いと
    // メタデータの照合は比べるものが無く、保証できない書き換えに対して fail OPEN（安全でない側で通過）
    // してしまう。この不完全な形は拒否する。
    const dir = tempDir('rh-nometa-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'y'), 'top-new\nmid\n'); // a decoy at the stripped path （剥がした後のパスに置いた囮）
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    const diffPath = join(dir, 'nometa.diff');
    writeFileSync(
      diffPath,
      [
        'diff --git a/x b/y',
        'similarity index 80%',
        'rename from x',
        '--- a/x',
        '+++ b/y',
        '@@ -1,2 +1,2 @@',
        '-top-old',
        '+top-new',
        ' mid',
        '',
      ].join('\n'),
    );
    const before = readFileSync(join(dir, 'y'), 'utf8');
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'y:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('no destination line');
    expect(readFileSync(join(dir, 'y'), 'utf8')).toBe(before); // decoy untouched （囮は手付かず）
  });

  itWhereContainmentExists(
    'refuses a --tree that IS a symlink, and leaves its target untouched (R15-5)',
    () => {
      // `resolve(args.tree)` is lexical, `gitTreeState` realpaths BOTH sides on
      // purpose so a linked tree answers 'root', and `untrustedGitfile`'s
      // existsSync/lstatSync pair dereferences every component except the last —
      // so a link AT the path is invisible to all three while the `.git` they
      // inspect is the TARGET's genuine gitfile, whose admin entry sits outside
      // the mount and is admitted. `gitApply` then spawns with `cwd: tree` and
      // reverse-applies into whichever tree the link names — in the pipeline, the
      // shared review worktree other agents are reading, or the A/B's base side —
      // while the report certifies the scratch path. None of the suite's other
      // `runRevertHunk` call sites can reach this: their fixtures are outside any
      // `.qwen/tmp`, so the location gate never speaks there.
      //
      // 日本語
      // `resolve(args.tree)` は字句的な処理で、`gitTreeState` はリンクされたツリーが 'root' と答えるよう
      // 意図的に「両側」を realpath 化し、`untrustedGitfile` の existsSync/lstatSync の組は最後以外の
      // すべての要素を辿る。そのため、パス「そのもの」にあるリンクはこの 3 つすべてから見えず、
      // 調べられる `.git` はリンク「先」の本物の gitfile で、その管理エントリはマウント外にあって許可
      // されてしまう。すると `gitApply` は `cwd: tree` で起動し、リンクが指すツリー（パイプラインでは、
      // 他のエージェントが読んでいる共有レビューワークツリーや、A/B のベース側）に逆適用する一方、
      // 報告はスクラッチのパスを証明してしまう。このスイートの他の `runRevertHunk` の呼び出しでは
      // ここに到達できない: それらのフィクスチャはどの `.qwen/tmp` の外にもあり、場所のゲートが
      // 何も言わないため。
      const dir = tempDir('rh-tree-target-');
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'config', 'user.email', 't@t');
      git(dir, 'config', 'user.name', 't');
      writeFileSync(join(dir, 'a.ts'), 'export const x = 2;\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', 'head');
      const diffPath = join(dir, 'p.diff');
      writeFileSync(
        diffPath,
        [
          'diff --git a/a.ts b/a.ts',
          'index 1111111..2222222 100644',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-export const x = 1;',
          '+export const x = 2;',
          '',
        ].join('\n'),
      );
      const link = join(tempDir('rh-tree-link-'), 'scratch');
      symlinkSync(dir, link);

      const r = runRevertHunk({ diff: diffPath, tree: link, hunk: 'a.ts:1' });
      expect(r.applied).toBe(false);
      expect(r.harnessFailure).toBe(true);
      expect(r.note).toContain('is a symlink');
      // The tree the link names is byte-identical, which is the part the report
      // would otherwise have lied about.
      // 日本語: リンクが指すツリーはバイト単位で同一。報告がもし通っていれば嘘をついていた部分である。
      expect(readFileSync(join(dir, 'a.ts'), 'utf8')).toBe(
        'export const x = 2;\n',
      );
    },
  );

  itWhereContainmentExists(
    'refuses a --tree whose ANCESTOR under the review temp root is a symlink (R24-1)',
    () => {
      // The R15-5 leaf check lstats the scratch path itself; a link swapped in
      // one component ABOVE it — anywhere between the review temp root and the
      // leaf, the writable surface the sandbox hands the reviewed code — is
      // invisible to that lstat, to `gitTreeState`'s realpath-both-sides
      // compare (both sides resolve THROUGH the link), and to
      // `untrustedGitfile` (the gitfile it reaches is the target's genuine
      // one). `git apply -R` would then spawn with `cwd: tree` and reverse into
      // whichever tree the link names while the report certifies the scratch
      // path. The swap here keeps the link's target a real directory holding
      // the same tree, so every resolving check still passes and only the
      // bounded ancestor walk can speak.
      //
      // 日本語
      // R15-5 の末端チェックはスクラッチのパス自体を lstat する。それより 1 つ「上」の要素（レビュー用
      // 一時ルートと末端の間のどこか。サンドボックスがレビュー対象コードに渡す書き込み可能な領域）に
      // 差し込まれたリンクは、その lstat にも、`gitTreeState` の両側 realpath 比較（両側ともリンクを
      // 「通って」解決される）にも、`untrustedGitfile`（到達する gitfile はリンク先の本物）にも見えない。
      // すると `git apply -R` は `cwd: tree` で起動し、報告がスクラッチのパスを証明する一方で、リンクが
      // 指すツリーに逆適用してしまう。ここでの差し替えはリンク先を同じツリーを持つ本物のディレクトリに
      // するので、解決ベースのチェックはすべて通り、範囲を限定した祖先の走査（ancestor walk）だけが
      // 検出できる。
      const { diffPath, shard, scratch } = scratchTreeFixture();
      const shardReal = join(dirname(shard), 'shard-real');
      renameSync(shard, shardReal);
      symlinkSync(shardReal, shard);

      const r = runRevertHunk({
        diff: diffPath,
        tree: scratch,
        hunk: 'a.ts:1',
      });
      expect(r.applied).toBe(false);
      expect(r.harnessFailure).toBe(true);
      expect(r.note).toContain('ancestor');
      expect(r.note).toContain('is a symlink');
      // The tree the link resolves into is byte-identical — the part the
      // report would otherwise have lied about.
      // 日本語: リンクの解決先のツリーはバイト単位で同一 — 報告がもし通っていれば嘘をついていた部分。
      expect(readFileSync(join(scratch, 'a.ts'), 'utf8')).toBe(
        'export const x = 2;\n',
      );
    },
  );

  itWhereContainmentExists(
    'refuses an ancestor swap at the OUTER layer of a nested review temp root (R24-1, dogfood geometry)',
    () => {
      // The bound is the OUTERMOST review temp root: in the nested (review
      // inside a review) layout, the outer layer's components are inside a
      // writable surface too, and a bound computed at the deepest marker would
      // stop the walk before reaching them. The link here sits at the OUTER
      // layer's component — a `lastIndexOf` drift would bound at the inner
      // root and never lstat it.
      //
      // 日本語
      // 走査の上限は「最も外側の」レビュー用一時ルート。入れ子（レビューの中のレビュー）の配置では、
      // 外側の層の要素も書き込み可能な領域の内側にあり、最も深いマーカーで上限を計算すると走査が
      // そこまで届かずに止まってしまう。ここでのリンクは「外側の」層の要素にある。`lastIndexOf` への
      // ずれがあれば内側のルートで上限が決まり、この要素は lstat されない。
      // 【補足】dogfood geometry = このツール自身をこのリポジトリのレビューに使ったときの実際の配置。
      const repo = join(tempDir('rh-nested-'), 'repo');
      mkdirSync(repo, { recursive: true });
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'config', 'user.email', 't@t');
      git(repo, 'config', 'user.name', 't');
      writeFileSync(join(repo, 'a.ts'), 'export const x = 2;\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'pr head');
      const diffPath = join(repo, 'p.diff');
      writeFileSync(
        diffPath,
        [
          'diff --git a/a.ts b/a.ts',
          'index 1111111..2222222 100644',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-export const x = 1;',
          '+export const x = 2;',
          '',
        ].join('\n'),
      );
      // The nested geometry: <repo>/.qwen/tmp/outer/.qwen/tmp/shard/scratch.
      // 日本語: 入れ子の配置: <repo>/.qwen/tmp/outer/.qwen/tmp/shard/scratch。
      const shard = join(
        repo,
        '.qwen',
        'tmp',
        'outer',
        '.qwen',
        'tmp',
        'shard',
      );
      mkdirSync(shard, { recursive: true });
      const scratch = join(shard, 'scratch');
      git(repo, 'worktree', 'add', '--detach', scratch);
      // The swap at the OUTER layer: `outer` becomes a link.
      // 日本語: 外側の層での差し替え: `outer` をリンクにする。
      const outer = join(repo, '.qwen', 'tmp', 'outer');
      const outerReal = join(repo, '.qwen', 'tmp', 'outer-real');
      renameSync(outer, outerReal);
      symlinkSync(outerReal, outer);

      const r = runRevertHunk({
        diff: diffPath,
        tree: scratch,
        hunk: 'a.ts:1',
      });
      expect(r.applied).toBe(false);
      expect(r.harnessFailure).toBe(true);
      expect(r.note).toContain('ancestor');
      expect(readFileSync(join(scratch, 'a.ts'), 'utf8')).toBe(
        'export const x = 2;\n',
      );
    },
  );

  itWhereContainmentExists(
    'still applies in a scratch tree under the review temp root with no redirect (R24-1 control)',
    () => {
      // The bounded walk must not buy its refusal at the price of the ordinary
      // path: a genuine linked worktree under `.qwen/tmp` has every ancestor
      // between the temp root and the leaf real, and the revert applies.
      // 日本語: 範囲限定の走査は、通常の経路を犠牲にして拒否を得てはならない。`.qwen/tmp` 配下の本物の
      // リンクドワークツリーでは、一時ルートから末端までの祖先がすべて実ディレクトリで、差し戻しは適用される。
      // 【補足】これは「拒否しすぎていない」ことを確かめる対照（control）テスト。
      const { diffPath, scratch } = scratchTreeFixture();
      const r = runRevertHunk({
        diff: diffPath,
        tree: scratch,
        hunk: 'a.ts:1',
      });
      expect(r.applied).toBe(true);
      expect(readFileSync(join(scratch, 'a.ts'), 'utf8')).toBe(
        'export const x = 1;\n',
      );
    },
  );

  it('refuses a symlink type-change section — git apply -R restores content, not TYPE (R16-6)', () => {
    // A single-section symlink→file capture applies with exit 0 leaving a
    // REGULAR FILE holding the old target string where base had a link. Same
    // false-witness shape as a gitlink; same refusal.
    // 日本語: シンボリックリンク→ファイルへの変更を 1 セクションだけで capture したものは終了コード 0 で
    // 適用され、ベースではリンクだった場所に、古いリンク先の文字列を持つ「通常ファイル」が残る。
    // gitlink と同じ偽の証拠の形で、同じく拒否する。
    // 【補足】mode 120000 は git でシンボリックリンク、100644 は通常ファイルを表す。
    const dir = tempDir('rh-symlink-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    writeFileSync(join(dir, 'link.txt'), 'target.txt\n'); // post-change state （変更後の状態）
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    const diffPath = join(dir, 'sym.diff');
    writeFileSync(
      diffPath,
      [
        'diff --git a/link.txt b/link.txt',
        'old mode 120000',
        'new mode 100644',
        'index 1111111..2222222',
        '--- a/link.txt',
        '+++ b/link.txt',
        '@@ -1 +1 @@',
        '-target.txt',
        '\\ No newline at end of file',
        '+target.txt',
        '',
      ].join('\n'),
    );
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'link.txt:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('symlink');
    expect(readFileSync(join(dir, 'link.txt'), 'utf8')).toBe('target.txt\n');
  });

  it('classifies a zero-context (-U0) capture refusal as a harness fact, not coupling (R16-4)', () => {
    // git apply refuses zero-context patches by design even over a matching
    // tree; recording that as "does not revert independently" fabricates a
    // coupling fact about the PR for every -U0 hunk.
    // 日本語: git apply は、ツリーが一致していても文脈行ゼロのパッチを設計上拒否する。それを「独立して
    // 差し戻せない」と記録すると、すべての -U0 ハンクについて PR の結合関係を捏造することになる。
    const { dir, diffPath } = twoHunkFixture();
    const u0 = git(dir, 'diff', '-U0', 'HEAD~1', 'HEAD');
    const u0Path = join(dir, 'u0.diff');
    writeFileSync(u0Path, u0);
    const before = readFileSync(join(dir, 'f.txt'), 'utf8');
    const r = runRevertHunk({ diff: u0Path, tree: dir, hunk: 'f.txt:1' });
    if (!r.applied) {
      // git refused (the common case): must be the exit-2 class with
      // recapture advice, never the exit-1 coupling class.
      // 日本語: git が拒否した場合（よくあるケース）: 再 capture の助言付きの終了コード 2 クラスで
      // なければならず、終了コード 1 の結合クラスであってはならない。
      expect(r.harnessFailure).toBe(true);
      expect(r.conflict).toBeUndefined();
      expect(r.note).toContain('no context lines');
      expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe(before);
    }
    // Control: the default-context capture of the same hunk reverts.
    // 日本語: 対照: 同じハンクを既定の文脈行数で capture したものは差し戻せる。
    expect(
      runRevertHunk({ diff: diffPath, tree: dir, hunk: 'f.txt:1' }).applied,
    ).toBe(true);
  });

  it('refuses an under-declared @@ header instead of applying a truncated hunk (R16-1)', () => {
    // `@@ -1,4 +1,4 @@` captured as `-1,2 +1,2` with the body intact: the
    // counts exhaust two lines early and a valid 2/2 patch containing only the
    // first change would apply — a PARTIAL revert behind applied:true.
    // 日本語: `@@ -1,4 +1,4 @@` が本体はそのままで `-1,2 +1,2` と capture された場合: 行数が 2 行早く
    // 尽き、最初の変更だけを含む有効な 2/2 のパッチが適用されてしまう — applied:true の裏で「部分的な」
    // 差し戻しが起きる。ヘッダーの行数と本体が食い違えば拒否する。
    const { dir, diffPath } = twoHunkFixture();
    const damaged = readFileSync(diffPath, 'utf8').replace(
      '@@ -1,4 +1,4 @@',
      '@@ -1,2 +1,2 @@',
    );
    const damagedPath = join(dir, 'under.diff');
    writeFileSync(damagedPath, damaged);
    const before = readFileSync(join(dir, 'f.txt'), 'utf8');
    const r = runRevertHunk({ diff: damagedPath, tree: dir, hunk: 'f.txt:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('line counts disagree');
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe(before);
  });

  it('trailing whitespace on BOTH ---/+++ tokens is a harness fact, not a coupling refusal (R16-5)', () => {
    // git keeps the space (`f.txt ` — no such file) and refuses; a model that
    // trimmed the token would call the target tracked and book git's refusal
    // as a coupling fact. With edge whitespace preserved, the target is
    // unknown to the tree → exit 2.
    // 日本語: git は空白を保持し（`f.txt ` — そんなファイルは無い）拒否する。トークンを trim する解析だと
    // 対象を追跡中と判断し、git の拒否を結合の事実として記録してしまう。端の空白を保持すれば、
    // 対象はツリーにとって未知 → 終了コード 2 になる。
    const { dir, diffPath } = twoHunkFixture();
    const spaced = readFileSync(diffPath, 'utf8')
      .replace(/^--- a\/f\.txt$/m, '--- a/f.txt ')
      .replace(/^\+\+\+ b\/f\.txt$/m, '+++ b/f.txt ');
    const spacedPath = join(dir, 'spaced.diff');
    writeFileSync(spacedPath, spaced);
    const id = listHunks(spaced)[0].id;
    const r = runRevertHunk({ diff: spacedPath, tree: dir, hunk: id });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.conflict).toBeUndefined();
  });

  it('a timestamped DELETION keys its section by the old path, not /dev/null (R17-17)', () => {
    // `+++ /dev/null\t<mtime>` must still be recognised as /dev/null so the
    // section falls back to the `---` path; otherwise a diff -u deletion
    // capture lists as `/dev/null:1` and the un-delete revert cannot be named.
    // 日本語: `+++ /dev/null\t<mtime>` も /dev/null と認識し、セクションが `---` 側のパスに
    // フォールバックするようにしなければならない。さもないと diff -u による削除の capture が
    // `/dev/null:1` として列挙され、削除を取り消す差し戻しを指定できなくなる。
    const dir = tempDir('rh-stampdel-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs', 'old.md'), 'gone\n');
    writeFileSync(join(dir, 'keep.txt'), 'k\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    rmSync(join(dir, 'docs', 'old.md'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'delete');
    const stamped = git(dir, 'diff', 'HEAD~1', 'HEAD')
      .replace(
        /^--- a\/docs\/old\.md$/m,
        '--- a/docs/old.md\t2026-08-27 10:00:00',
      )
      .replace(/^\+\+\+ \/dev\/null$/m, '+++ /dev/null\t1970-01-01 00:00:00');
    const stampedPath = join(dir, 'stamped-del.diff');
    writeFileSync(stampedPath, stamped);
    expect(listHunks(stamped).map((h) => h.id)).toEqual(['docs/old.md:1']);
    const r = runRevertHunk({
      diff: stampedPath,
      tree: dir,
      hunk: 'docs/old.md:1',
    });
    expect(r.applied).toBe(true);
    expect(readFileSync(join(dir, 'docs', 'old.md'), 'utf8')).toBe('gone\n');
  });

  it.skipIf(process.platform === 'win32')(
    'a rename to a path ending in a space keeps the space through the rewrite (R14-7)',
    () => {
      // git emits `+++ b/new \t` (space kept, tab-delimited). Trimming before
      // the tab cut would rewrite `--- a/new` while git targets `new ` — a
      // MOVE under applied:true. The no-trim cut keeps both sides aligned.
      // 日本語: git は `+++ b/new \t` を出力する（空白は保持、タブ区切り）。タブで切る前に trim すると
      // `--- a/new` に書き換える一方、git は `new ` を対象にする — applied:true の裏でファイルの「移動」に
      // なる。trim しない切り方なら両側が揃う。
      const dir = tempDir('rh-trailsp-');
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'config', 'user.email', 't@t');
      git(dir, 'config', 'user.name', 't');
      git(dir, 'config', 'core.autocrlf', 'false');
      writeFileSync(join(dir, 'old.txt'), 'line1\nline2\nline3\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', 'base');
      git(dir, 'mv', 'old.txt', 'new ');
      writeFileSync(join(dir, 'new '), 'line1\nLINE2\nline3\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'rename with trailing space + edit');
      const diffText = git(dir, 'diff', '-M', 'HEAD~1', 'HEAD');
      expect(diffText).toContain('+++ b/new \t');
      const diffPath = join(dir, 'trail.diff');
      writeFileSync(diffPath, diffText);
      expect(listHunks(diffText).map((h) => h.id)).toEqual(['new :1']);
      const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'new :1' });
      expect(r.applied).toBe(true);
      // Content reverted IN PLACE — no move to a spaceless `new`.
      // 日本語: 内容はその場で差し戻され、空白なしの `new` へは移動していない。
      expect(readFileSync(join(dir, 'new '), 'utf8')).toBe(
        'line1\nline2\nline3\n',
      );
      expect(existsSync(join(dir, 'new'))).toBe(false);
    },
  );

  it('a regular file where a parent DIRECTORY is expected is a harness fact, never a throw (R17-1)', () => {
    // lstat with throwIfNoEntry:false still throws ENOTDIR when a parent path
    // component is a regular file; uncaught it reached the handler as exit 1.
    // 日本語: throwIfNoEntry:false 付きの lstat でも、親パスの要素が通常ファイルだと ENOTDIR を投げる。
    // 捕捉されないとハンドラーまで届き、終了コード 1 になっていた。
    const dir = tempDir('rh-enotdir-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs', 'guide.md'), 'g\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    rmSync(join(dir, 'docs'), { recursive: true });
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'delete docs/guide.md');
    const diffPath = join(dir, 'del.diff');
    writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));
    // Now `docs` is a regular FILE: the deletion hunk's target parent.
    // 日本語: ここで `docs` を通常「ファイル」にする（削除ハンクの対象の親ディレクトリにあたる）。
    writeFileSync(join(dir, 'docs'), 'i am a file\n');
    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'docs/guide.md:1',
    });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
  });

  it('refuses a stray `rename to` after the headers and ignores it for the hunk id (R12-1)', () => {
    // parseDiff must not let a `rename to z` placed after `+++` re-key the
    // section: every downstream consumer and git itself resolve the ---/+++
    // tokens, so the report would name a file git never touched.
    // 日本語: parseDiff は、`+++` の後に置かれた `rename to z` でセクションのキーを変えてはならない。
    // 後続の全利用者と git 自身は ---/+++ のトークンで解決するので、そうなると報告が git の触っていない
    // ファイルを名指ししてしまう。
    const { dir, diffPath } = twoHunkFixture();
    const stray = readFileSync(diffPath, 'utf8').replace(
      /^\+\+\+ b\/f\.txt$/m,
      '+++ b/f.txt\nrename to z',
    );
    expect(listHunks(stray).map((h) => h.id)).toEqual(['f.txt:1', 'f.txt:2']);
    const strayPath = join(dir, 'stray.diff');
    writeFileSync(strayPath, stray);
    const before = readFileSync(join(dir, 'f.txt'), 'utf8');
    const r = runRevertHunk({ diff: strayPath, tree: dir, hunk: 'f.txt:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('malformed');
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe(before);
    expect(existsSync(join(dir, 'z'))).toBe(false);
  });

  it('refuses to revert into a tree whose .gitattributes would CRLF-rewrite the restored bytes (R16-2)', () => {
    // `* text eol=crlf` is honoured by git apply on write regardless of
    // core.autocrlf, and git status normalises EOL so no tree check sees it.
    // 日本語: `* text eol=crlf` は core.autocrlf にかかわらず git apply の書き込み時に適用され、
    // git status は改行コードを正規化するので、どのツリー検査もそれに気付かない。
    // 【補足】つまり差し戻したファイルのバイトが CRLF に化けて「検証した変異」と食い違うため、事前に拒否する。
    const dir = tempDir('rh-eol-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, '.gitattributes'), '* text eol=crlf\n');
    writeFileSync(join(dir, 'f.txt'), 'a\nb\nc\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'f.txt'), 'a\nB\nc\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const diffPath = join(dir, 'eol.diff');
    writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'f.txt:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('eol=crlf');
  });

  it('refuses a hand-crafted section whose paths differ without rename metadata', () => {
    // git never emits `--- a/old` / `+++ b/new` without a rename/copy header;
    // git never emits `--- a/old` / `+++ b/new` without a rename/copy header;
    // a hand-assembled --diff can, and reverse-applying it would MOVE the
    // file. Build one by taking a real single-file diff and rewriting its
    // +++ path.
    //
    // 日本語
    // git は rename/copy ヘッダー無しに `--- a/old` / `+++ b/new` を出力することは決してないが、手で
    // 組み立てた --diff ではありうる。それを逆適用するとファイルが「移動」してしまう。本物の単一ファイルの
    // 差分を取り、+++ のパスを書き換えて作る。
    // 【補足】英語コメントの 1 行目と 2 行目は同じ文が重複している（元ソースのまま）。
    const { dir, diffPath } = twoHunkFixture();
    const raw = readFileSync(diffPath, 'utf8');
    const crafted = raw
      .replace('+++ b/f.txt', '+++ b/other.txt')
      .replace('diff --git a/f.txt b/f.txt', 'diff --git a/f.txt b/other.txt');
    const craftedPath = join(dir, 'crafted.diff');
    writeFileSync(craftedPath, crafted);
    const before = readFileSync(join(dir, 'f.txt'), 'utf8');
    const r = runRevertHunk({
      diff: craftedPath,
      tree: dir,
      hunk: 'other.txt:1',
    });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('no rename/copy metadata');
    // Neither file moved or changed.
    // 日本語: どちらのファイルも移動・変更されていない。
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe(before);
    expect(existsSync(join(dir, 'other.txt'))).toBe(false);
  });

  it('refuses an ambiguous hunk id — a path in more than one diff section', () => {
    // format-patch --stdout concatenates per-commit sections; a path edited
    // in two commits yields two `f.txt:1` rows and files.find would silently
    // revert the FIRST. Refuse rather than mutate a section the caller could
    // not have addressed.
    // 日本語: format-patch --stdout はコミットごとのセクションを連結する。2 つのコミットで編集された
    // パスは `f.txt:1` の行を 2 つ生み、files.find は黙って「最初の」ものを差し戻してしまう。呼び出し側が
    // 指定しようのないセクションを変更するより、拒否する。
    const dir = tempDir('rh-ambig-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'f.txt'), 'v0\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'c0');
    writeFileSync(join(dir, 'f.txt'), 'v1\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'c1');
    writeFileSync(join(dir, 'f.txt'), 'v2\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'c2');
    // Two sections for f.txt, concatenated.
    // 日本語: f.txt のセクションが 2 つ連結されている。
    const diffText = git(
      dir,
      'format-patch',
      '--stdout',
      'HEAD~2',
      '--unified=1',
    );
    const diffPath = join(dir, 'fp.diff');
    writeFileSync(diffPath, diffText);
    const ids = listHunks(diffText).filter((h) => h.path === 'f.txt');
    expect(ids.length).toBeGreaterThan(1); // the collision （衝突（同じ ID が複数））
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'f.txt:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('ambiguous');
    // The tree was not touched.
    // 日本語: ツリーは触られていない。
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('v2\n');
  });

  it('refuses a copy section under a non-standard prefix instead of rewinding the copy', () => {
    // 【補足】コピー（-C -C で検出）を独自接頭辞で capture した差分は、接頭辞の解釈を誤ってコピーを
    // 巻き戻す危険があるので、丸ごと拒否する。
    const dir = tempDir('rh-cpfx-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    const body = Array.from({ length: 12 }, (_, i) => `line-${i}`).join('\n');
    writeFileSync(join(dir, 'orig.txt'), `top-old\n${body}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'copy.txt'), `top-new\n${body}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'copy+edit');
    const diffText = git(
      dir,
      'diff',
      '-C',
      '-C',
      '--src-prefix=x/',
      '--dst-prefix=y/',
      'HEAD~1',
      'HEAD',
    );
    expect(diffText).toContain('copy from');
    const diffPath = join(dir, 'cpfx.diff');
    writeFileSync(diffPath, diffText);
    const id = listHunks(diffText)[0].id;
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: id });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('standard a/ b/');
    // The copy was NOT rewound.
    // 日本語: コピーは巻き戻されて「いない」。
    expect(existsSync(join(dir, 'copy.txt'))).toBe(true);
  });

  it('refuses a C-quoted rename under a non-default prefix', () => {
    // 【補足】C クォートされた非 ASCII 名への名前変更でも、非既定の接頭辞なら拒否する。
    const dir = tempDir('rh-qpfx-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    const body = Array.from({ length: 12 }, (_, i) => `line-${i}`).join('\n');
    writeFileSync(join(dir, 'plain.txt'), `top-old\n${body}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    git(dir, 'mv', 'plain.txt', 'caf\u00e9.txt');
    writeFileSync(join(dir, 'caf\u00e9.txt'), `top-new\n${body}\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'rename+edit');
    const diffText = git(
      dir,
      'diff',
      '-M',
      '--src-prefix=x/',
      '--dst-prefix=y/',
      'HEAD~1',
      'HEAD',
    );
    const diffPath = join(dir, 'qpfx.diff');
    writeFileSync(diffPath, diffText);
    const id = listHunks(diffText)[0].id;
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: id });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
  });

  it('reports a git FATAL (status 128) as a harness fact, not a coupling refusal', () => {
    // status 128 is git's `fatal:` — a pruned gitdir, a non-repo worktree —
    // where git never inspected the patch; recording it as a coupling fact
    // would feed the load-bearing decision a harness failure dressed as a
    // fact about the diff. Driven through the seam because a real
    // pruned-gitdir is not deterministically constructible here.
    //
    // 日本語
    // 終了コード 128 は git の `fatal:`（刈り込まれた gitdir、リポジトリでないワークツリーなど）で、
    // git はパッチを調べてすらいない。それを結合の事実として記録すると、「差分についての事実」に
    // 見せかけた harness の失敗を、必要性（load-bearing）の判断に与えてしまう。刈り込まれた gitdir を
    // ここで決定的に作れないので、差し替え口（seam）経由で駆動する。
    const { dir, diffPath } = twoHunkFixture();
    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:1',
      exec: () => ({
        status: 128,
        stderr: 'fatal: not a git repository',
      }),
    });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.conflict).toBeUndefined();
    expect(r.note).not.toContain('coupling');
  });

  it('reports a spawn-level failure as a harness fact, never as hunk coupling', () => {
    // A mistyped --tree makes spawnSync return {status: null, error: ENOENT}
    // without throwing; folded into the refusal branch it would record a
    // phantom coupling fact about the diff — feeding the load-bearing
    // decision a fabricated input.
    // 日本語: --tree の打ち間違いで spawnSync は例外を投げずに {status: null, error: ENOENT} を返す。
    // これを拒否の分岐に混ぜると、差分について幻の結合の事実を記録し、必要性の判断に捏造した入力を
    // 与えてしまう。
    const { diffPath } = twoHunkFixture();
    const r = runRevertHunk({
      diff: diffPath,
      tree: '/definitely/not/a/tree-xyz',
      hunk: 'f.txt:1',
    });
    expect(r.applied).toBe(false);
    expect(r.conflict).toBeUndefined();
    expect(r.note).toContain('could not run git');
    expect(r.note).not.toContain('coupling');
  });

  it('reverts a created file’s only hunk by removing the file — and restores a deleted one', () => {
    // `new file mode` / `deleted file mode` are deliberately KEPT by the
    // header filter: they ARE the content semantics of those sections.
    // "Is this new file dead weight?" is a primary use of the command.
    // 日本語: `new file mode` / `deleted file mode` はヘッダーのフィルターで意図的に「残す」。これらは
    // そのセクションの内容上の意味そのものだから。「この新規ファイルは無駄な重みか？」はこのコマンドの
    // 主要な用途の 1 つ。
    // 【補足】新規作成ハンクの差し戻し = ファイル削除、削除ハンクの差し戻し = ファイル復元、を検証する。
    const dir = tempDir('rh-cd-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'stays.txt'), 'anchor\n');
    writeFileSync(join(dir, 'doomed.txt'), 'old content\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'born.txt'), 'new content\n');
    rmSync(join(dir, 'doomed.txt'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'create+delete');
    const diffPath = join(dir, 'cd.diff');
    writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));

    const created = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'born.txt:1',
    });
    expect(created.applied).toBe(true);
    expect(existsSync(join(dir, 'born.txt'))).toBe(false);

    const deleted = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'doomed.txt:1',
    });
    expect(deleted.applied).toBe(true);
    expect(readFileSync(join(dir, 'doomed.txt'), 'utf8')).toBe('old content\n');
  });

  it('reverts a COPIED file’s content hunk without rewinding the copy', () => {
    // A copy-with-edits section has the same two-path header shape as a
    // rename but under `copy from`/`copy to` — which parseDiff does not
    // surface as renameFrom. The rewrite keys on the header TOKENS
    // disagreeing, so copies take the same content-only path.
    // 日本語: 編集付きコピーのセクションは名前変更と同じ 2 パスのヘッダー形だが、`copy from`/`copy to`
    // の下にあり、parseDiff はそれを renameFrom として表に出さない。書き換えはヘッダーの「トークン」が
    // 食い違うことをキーにするので、コピーも同じ「内容のみ」の経路をたどる。
    const dir = tempDir('rh-copy-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    const body = Array.from({ length: 12 }, (_, i) => `line-${i}`).join('\n');
    writeFileSync(join(dir, 'orig.txt'), `top-old\n${body}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'copy.txt'), `top-new\n${body}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'copy+edit');
    // -C -C finds copies against unmodified files; the section carries
    // `copy from`/`copy to`.
    // 日本語: -C -C は未変更ファイルを元にしたコピーも検出する。セクションは `copy from`/`copy to` を持つ。
    const diffText = git(dir, 'diff', '-C', '-C', 'HEAD~1', 'HEAD');
    expect(diffText).toContain('copy from');
    const diffPath = join(dir, 'copy.diff');
    writeFileSync(diffPath, diffText);

    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'copy.txt:1' });
    expect(r.applied).toBe(true);
    // The copy stays; only its content hunk reverted. The source file is
    // untouched either way.
    // 日本語: コピーは残り、その内容のハンクだけが差し戻される。コピー元のファイルはいずれにせよ手付かず。
    expect(readFileSync(join(dir, 'copy.txt'), 'utf8')).toContain('top-old');
    expect(readFileSync(join(dir, 'orig.txt'), 'utf8')).toContain('top-old');
  });

  it('reverts through a C-QUOTED rename — the quoted-token surgery is load-bearing', () => {
    // With core.quotepath on (the default) git C-quotes non-ASCII paths in
    // the `+++` header, and the rewrite must rebuild the a/ token from the
    // quoted form without dropping a byte.
    // 日本語: core.quotepath が有効（既定）だと、git は `+++` ヘッダーの非 ASCII パスを C クォートする。
    // 書き換えでは、そのクォート形式から 1 バイトも落とさずに a/ トークンを組み立て直さねばならない。
    const dir = tempDir('rh-cq-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    const body = Array.from({ length: 12 }, (_, i) => `line-${i}`).join('\n');
    writeFileSync(join(dir, 'plain.txt'), `top-old\n${body}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    git(dir, 'mv', 'plain.txt', 'caf\u00e9.txt');
    writeFileSync(join(dir, 'caf\u00e9.txt'), `top-new\n${body}\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'rename+edit');
    const diffText = git(dir, 'diff', '-M', 'HEAD~1', 'HEAD');
    const diffPath = join(dir, 'cq.diff');
    writeFileSync(diffPath, diffText);
    const { files } = parseDiff(diffText);
    expect(files[0].path).toBe('caf\u00e9.txt');

    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'caf\u00e9.txt:1',
    });
    expect(r.applied).toBe(true);
    expect(readFileSync(join(dir, 'caf\u00e9.txt'), 'utf8')).toContain(
      'top-old',
    );
    expect(existsSync(join(dir, 'plain.txt'))).toBe(false);
  });

  it('round-trips non-UTF-8 bytes — the diff is a byte stream, not text', () => {
    // A utf8 read mangles a lone 0xE9 (Latin-1 é) to U+FFFD before git ever
    // sees the patch: context lines then mismatch (a fabricated coupling
    // fact) or replacement bytes land in the "reverted" tree. latin1 is the
    // pipeline's byte-fidelity convention (fetch-diff writes it).
    // 日本語: utf8 で読むと、単独の 0xE9（Latin-1 の é）は git がパッチを見る前に U+FFFD に化ける。
    // すると文脈行が一致しなくなる（捏造された結合の事実）か、置換文字のバイトが「差し戻した」ツリーに
    // 入り込む。latin1 はパイプラインのバイト忠実性の慣例（fetch-diff がそれで書く）。
    // 【補足】Node.js の 'latin1' エンコーディングは 1 バイト = 1 文字に対応するので、任意のバイト列を
    // 文字列として扱っても情報が失われない（Java で ISO-8859-1 を使うのと同じ発想）。
    const dir = tempDir('rh-l1-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    const mid = Buffer.from('caf\xe9 latin1 line\n', 'latin1');
    writeFileSync(
      join(dir, 'legacy.txt'),
      Buffer.concat([Buffer.from('top-old\n'), mid]),
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(
      join(dir, 'legacy.txt'),
      Buffer.concat([Buffer.from('top-new\n'), mid]),
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const diffPath = join(dir, 'l1.diff');
    writeFileSync(
      diffPath,
      execFileSync('git', ['diff', 'HEAD~1', 'HEAD'], { cwd: dir }),
    );

    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'legacy.txt:1',
    });
    expect(r.applied).toBe(true);
    const bytes = readFileSync(join(dir, 'legacy.txt'));
    expect(bytes.includes(Buffer.from('top-old'))).toBe(true);
    // The 0xE9 byte survived — no U+FFFD (EF BF BD) anywhere.
    // 日本語: 0xE9 のバイトは生き残っている — U+FFFD（EF BF BD）はどこにも無い。
    expect(bytes.includes(0xe9)).toBe(true);
    expect(bytes.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
  });

  it('numbers hunks PER FILE on a multi-file diff, and reverts only the addressed file', () => {
    // 【補足】ハンク番号はファイルごとに 1 から振られること（a.txt:1, b.txt:1）と、指定したファイル
    // だけが差し戻されることを検証する。
    const dir = tempDir('rh-multi-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'a.txt'), 'a-old\n');
    writeFileSync(join(dir, 'b.txt'), 'b-old\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'a.txt'), 'a-new\n');
    writeFileSync(join(dir, 'b.txt'), 'b-new\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const diffPath = join(dir, 'multi.diff');
    writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));

    const diffText = readFileSync(diffPath, 'utf8');
    // Per-file numbering: the second file's first hunk is :1, not :2.
    // 日本語: ファイルごとの採番: 2 つ目のファイルの最初のハンクは :2 ではなく :1。
    expect(listHunks(diffText).map((h) => h.id)).toEqual([
      'a.txt:1',
      'b.txt:1',
    ]);
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'b.txt:1' });
    expect(r.applied).toBe(true);
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b-old\n');
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a-new\n');
  });

  it('reports a git KILLED during --check as a harness fact too', () => {
    // The signal arm of the guard: a timeout or OOM kill returns
    // {status: null, signal} — falling through to `status !== 0` would
    // record a phantom coupling fact.
    // 日本語: ガードのシグナル側の分岐。タイムアウトや OOM による kill は {status: null, signal} を
    // 返す。`status !== 0` の判定にそのまま落とすと、幻の結合の事実を記録してしまう。
    const { dir, diffPath } = twoHunkFixture();
    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:1',
      exec: () => ({ status: null, stderr: '', signal: 'SIGTERM' }),
    });
    expect(r.applied).toBe(false);
    expect(r.conflict).toBeUndefined();
    expect(r.note).toContain('could not run git');
    expect(r.note).toContain('SIGTERM');
  });

  it('a git killed MID-APPLY warns that the tree may be partially modified', () => {
    // After --check passes the apply can still be killed; unlike the check
    // stage, writes may already have landed, and the note must send the
    // caller to reset before the next probe.
    // 日本語: --check が通った後でも本適用が kill されることはある。check 段階と違い、既に書き込みが
    // 行われている可能性があるので、注記は次のプローブの前にリセットするよう呼び出し側に促さねばならない。
    // 【補足】exec の差し替えで、--check は成功・本適用は SIGKILL、という状況を作っている。
    const { dir, diffPath } = twoHunkFixture();
    const calls: string[][] = [];
    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:1',
      exec: (_cwd, args) => {
        calls.push(args);
        return args.includes('--check')
          ? { status: 0, stderr: '' }
          : { status: null, stderr: '', signal: 'SIGKILL' };
      },
    });
    expect(calls).toHaveLength(2);
    expect(r.applied).toBe(false);
    expect(r.note).toContain('PARTIALLY modified');
    expect(r.conflict).toBeUndefined();
    expect(r.harnessFailure).toBe(true);
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'returns the applied report even if the staging sweep cannot remove the dir',
    () => {
      // The finally's rmSync is best-effort: an un-removable staging dir (a
      // same-uid peer chmods it mid-apply) must not throw out of the finally
      // and turn applied:true into a refusal exit. Simulate by making the
      // dir read-only right as the apply runs, via the exec seam. Skipped
      // where permission bits do not bind (root with its DAC capabilities,
      // or Windows): rmSync then succeeds and there is no un-removable dir
      // to simulate.
      //
      // 日本語
      // finally での rmSync はベストエフォート（できる範囲で行う）: 削除できないステージング用
      // ディレクトリ（同じ uid の別プロセスが適用中に chmod した場合など）のせいで finally から例外が
      // 飛び、applied:true が拒否の終了コードに化けてはならない。exec の差し替え口を使い、適用が走る
      // 瞬間にディレクトリを読み取り専用にして再現する。パーミッションビットが効かない環境（DAC 権限を
      // 持つ root や Windows）ではスキップする: そこでは rmSync が成功し、削除できないディレクトリを
      // 再現できないため。
      const { dir, diffPath } = twoHunkFixture();
      let stagingDir: string | undefined;
      const r = runRevertHunk({
        diff: diffPath,
        tree: dir,
        hunk: 'f.txt:1',
        exec: (cwd, gitArgs) => {
          // The patch path is the last arg; its dirname is the staging dir.
          // 日本語: パッチのパスは最後の引数で、その親ディレクトリがステージング用ディレクトリ。
          const patch = gitArgs[gitArgs.length - 1];
          stagingDir = dirname(patch);
          if (!gitArgs.includes('--check')) chmodSync(stagingDir, 0o500);
          // Delegate to real git so the revert actually applies.
          // 日本語: 差し戻しが実際に適用されるよう、本物の git に処理を委譲する。
          const res = spawnSync('git', gitArgs, { cwd, encoding: 'utf8' });
          return { status: res.status ?? null, stderr: res.stderr ?? '' };
        },
      });
      expect(r.applied).toBe(true);
      // Clean the dir the command's finally could not remove — afterAll only
      // sweeps tempDir() paths, not runRevertHunk's internal mkdtemp, so this
      // file must remove it itself or leak one dir per run. The chmod-back is
      // guarded: at some uids rmSync may have partially removed it.
      //
      // 日本語
      // コマンドの finally が削除できなかったディレクトリをここで片付ける。afterAll が掃除するのは
      // tempDir() のパスだけで、runRevertHunk 内部の mkdtemp は対象外なので、このファイル自身で
      // 削除しないと実行ごとに 1 つずつ漏れる。権限の戻しは try で守る: uid によっては rmSync が
      // 部分的に削除済みのことがあるため。
      if (stagingDir !== undefined) {
        try {
          chmodSync(stagingDir, 0o700);
        } catch {
          /* already gone （既に削除済み） */
        }
        rmSync(stagingDir, { recursive: true, force: true });
      }
    },
  );

  it('cleans its patch staging directory up on every outcome', () => {
    // 【補足】パッチを一時的に置くステージング用ディレクトリ（OS の一時ディレクトリ直下の
    // qwen-review-revert-hunk-*）が、成功・拒否・各種 harness 失敗のどの結果でも必ず削除されることを、
    // 実行前後の個数比較で検証する。
    const countStaging = () =>
      readdirSync(tmpdir()).filter((d) =>
        d.startsWith('qwen-review-revert-hunk-'),
      ).length;
    const before = countStaging();
    const { dir, diffPath } = twoHunkFixture();
    runRevertHunk({ diff: diffPath, tree: dir, hunk: 'f.txt:1' }); // applied （適用される）
    runRevertHunk({ diff: diffPath, tree: dir, hunk: 'f.txt:1' }); // refused （拒否される）
    // The three harness-failure returns inside the try are the ones a
    // per-branch cleanup would miss; the unconditional finally must catch
    // them too.
    // 日本語: try の中にある 3 つの harness 失敗の return は、分岐ごとの後片付けでは漏れやすい箇所。
    // 無条件の finally がそれらも拾わねばならない。
    runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:2',
      exec: () => ({ status: null, stderr: '', error: 'ENOENT' }),
    });
    runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:2',
      exec: (_c, a) =>
        a.includes('--check')
          ? { status: 0, stderr: '' }
          : { status: null, stderr: '', signal: 'SIGKILL' },
    });
    runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:2',
      exec: (_c, a) =>
        a.includes('--check')
          ? { status: 0, stderr: '' }
          : { status: 1, stderr: 'patch does not apply' },
    });
    expect(countStaging()).toBe(before);
  });

  it('names the check-passed-but-apply-failed race as a tree change, via the exec seam', () => {
    // Unreachable deterministically through real git — the whole point of
    // the seam. `--check` passes, the apply then fails: something raced the
    // tree between the two calls.
    // 日本語: 本物の git では決定的に到達できない — それがこの差し替え口の存在理由そのもの。
    // `--check` は通り、その後の適用が失敗する: 2 つの呼び出しの間に何かがツリーと競合した。
    const { dir, diffPath } = twoHunkFixture();
    const calls: string[][] = [];
    const r = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:1',
      exec: (_cwd, args) => {
        calls.push(args);
        return args.includes('--check')
          ? { status: 0, stderr: '' }
          : { status: 1, stderr: 'patch does not apply' };
      },
    });
    expect(calls).toHaveLength(2);
    expect(r.applied).toBe(false);
    expect(r.note).toContain('passed --check but failed to apply');
  });

  it('refuses a gitlink/submodule hunk instead of reporting a false applied:true', () => {
    // `git apply -R` on a submodule-pointer hunk exits 0 without moving the
    // submodule, so applied:true would be a witness for a mutation that never
    // happened. The command must refuse structurally (harnessFailure), and it
    // decides this from the diff text alone — the `index <sha>..<sha> 160000`
    // marker — before it ever runs the apply, so the fixture is the authentic
    // gitlink diff git emits for a bumped pointer, over a throwaway tree the
    // refusal never touches.
    //
    // 日本語
    // サブモジュールのポインターのハンクに `git apply -R` をすると、サブモジュールを動かさずに 0 で
    // 終了するので、applied:true は起きてもいない変異の証拠になってしまう。コマンドは構造的に
    // （harnessFailure として）拒否せねばならず、その判断は差分のテキストだけ（`index <sha>..<sha> 160000`
    // というマーカー）から、適用を実行する前に行う。よってフィクスチャは、ポインターを進めたときに git が
    // 出力する本物の gitlink 差分と、拒否によって一切触られない使い捨てのツリーで足りる。
    // 【補足】160000 は git でサブモジュール（gitlink）を表すモード。
    const dir = tempDir('rh-gitlink-');
    const diffPath = join(dir, 'sub.diff');
    writeFileSync(
      diffPath,
      [
        'diff --git a/sub b/sub',
        'index 1111111aaa..2222222bbb 160000',
        '--- a/sub',
        '+++ b/sub',
        '@@ -1 +1 @@',
        '-Subproject commit 1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        '+Subproject commit 2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        '',
      ].join('\n'),
    );
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'sub:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('gitlink/submodule');
  });

  it('refuses submodule ADDITION and DELETION hunks, not only pointer changes', () => {
    // git emits a submodule deletion as `deleted file mode 160000` + an index
    // line whose other side is all-zero (no trailing 160000), and an addition
    // as `new file mode 160000` — neither matches the trailing-mode index
    // regex, so only the file-mode markers catch them. Without this, git apply
    // -R exits 0 without moving the gitlink and applied:true is a false witness.
    //
    // 日本語
    // git はサブモジュールの削除を `deleted file mode 160000` と、反対側がすべてゼロの index 行（末尾に
    // 160000 が無い）で出力し、追加を `new file mode 160000` で出力する。どちらも「末尾にモードがある
    // index 行」の正規表現に一致しないので、file mode のマーカーでしか捕まえられない。これが無いと
    // git apply -R は gitlink を動かさずに 0 で終了し、applied:true は偽の証拠になる。
    const del = [
      'diff --git a/vendor/lib b/vendor/lib',
      'deleted file mode 160000',
      'index cc9a958ccccccccccccccccccccccccccccccccc..0000000000000000000000000000000000000000',
      '--- a/vendor/lib',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-Subproject commit cc9a958ccccccccccccccccccccccccccccccccc',
      '',
    ].join('\n');
    const add = [
      'diff --git a/vendor/lib b/vendor/lib',
      'new file mode 160000',
      'index 0000000000000000000000000000000000000000..cc9a958ccccccccccccccccccccccccccccccccc',
      '--- /dev/null',
      '+++ b/vendor/lib',
      '@@ -0,0 +1 @@',
      '+Subproject commit cc9a958ccccccccccccccccccccccccccccccccc',
      '',
    ].join('\n');
    for (const [label, text] of [
      ['delete', del],
      ['add', add],
    ] as const) {
      const dir = tempDir(`rh-sub-${label}-`);
      const diffPath = join(dir, 'sub.diff');
      writeFileSync(diffPath, text);
      const r = runRevertHunk({
        diff: diffPath,
        tree: dir,
        hunk: 'vendor/lib:1',
      });
      expect(r.applied).toBe(false);
      expect(r.harnessFailure).toBe(true);
      expect(r.note).toContain('gitlink/submodule');
    }
  });

  it('refuses a gitlink whose index line carries trailing whitespace or uppercase SHAs', () => {
    // The predicate's `$` anchor and lowercase-only class admitted both
    // shapes: the section reached the apply, `git apply -R` exited 0 without
    // moving the pointer, and applied:true witnessed a revert that never
    // happened. The check must be as loose as its startsWith siblings —
    // over-refusing to the exit-2 harness class is the safe direction.
    //
    // 日本語
    // 判定式の `$` アンカーと小文字のみの文字クラスは、どちらの形も通してしまっていた: セクションが
    // 適用まで進み、`git apply -R` はポインターを動かさずに 0 で終了し、applied:true が起きていない
    // 差し戻しを証明していた。この検査は startsWith を使う兄弟の検査と同じくらい緩くなければならない。
    // 終了コード 2 の harness クラスへの過剰な拒否は、安全な方向である。
    for (const index of [
      'index 1111111aaa..2222222bbb 160000 ', // trailing whitespace （末尾の空白）
      'index 1111111AAA..2222222BBB 160000', // uppercase SHAs （大文字の SHA）
    ]) {
      const { dir } = twoHunkFixture();
      const diffPath = join(dir, 'subx.diff');
      writeFileSync(
        diffPath,
        [
          'diff --git a/sub b/sub',
          index,
          '--- a/sub',
          '+++ b/sub',
          '@@ -1 +1 @@',
          '-Subproject commit 1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          '+Subproject commit 2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          '',
        ].join('\n'),
      );
      const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'sub:1' });
      expect(r.applied).toBe(false);
      expect(r.harnessFailure).toBe(true);
      expect(r.note).toContain('gitlink/submodule');
    }
  });

  it('refuses a DIRTY submodule hunk (modified content, unchanged pointer)', () => {
    // A submodule with locally modified tracked content but an UNCHANGED
    // pointer carries no mode or index line — only `Subproject commit <sha>`
    // body lines (the `+` side gains a `-dirty` suffix). None of the mode/index
    // markers fire, yet git apply -R exits 0 without touching the gitlink, so
    // applied:true would be a false witness. The body marker catches it.
    //
    // 日本語
    // 追跡中の内容がローカルで変更されているがポインターは「変わっていない」サブモジュールは、mode 行も
    // index 行も持たず、`Subproject commit <sha>` の本体行だけを持つ（`+` 側に `-dirty` 接尾辞が付く）。
    // mode/index のマーカーはどれも反応しないのに、git apply -R は gitlink に触れず 0 で終了するので、
    // applied:true は偽の証拠になる。本体行のマーカーがこれを捕まえる。
    const dir = tempDir('rh-subdirty-');
    const diffPath = join(dir, 'sub.diff');
    writeFileSync(
      diffPath,
      [
        'diff --git a/sub b/sub',
        '--- a/sub',
        '+++ b/sub',
        '@@ -1 +1 @@',
        '-Subproject commit 020f6ef0000000000000000000000000000000aa',
        '+Subproject commit 020f6ef0000000000000000000000000000000aa-dirty',
        '',
      ].join('\n'),
    );
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'sub:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('gitlink/submodule');
  });

  it('refuses a SUBDIRECTORY --tree, not just a non-repo one', () => {
    // git apply from a subdirectory resolves -p1 paths against the toplevel and
    // silently SKIPS paths outside the subtree, exiting 0 — so a subdir --tree
    // reports applied:true over an untouched file. Require the work-tree ROOT.
    // 日本語: サブディレクトリから git apply すると、-p1 のパスをトップレベル基準で解決し、サブツリー外の
    // パスを黙って「スキップ」して 0 で終了する。そのためサブディレクトリの --tree では、手付かずの
    // ファイルに対して applied:true と報告してしまう。ワークツリーの「ルート」を必須とする。
    const { diffPath } = twoHunkFixture();
    const dir = tempDir('rh-subdir-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    writeFileSync(join(dir, 'anchor.txt'), 'x\n');
    mkdirSync(join(dir, 'sub', 'deep'), { recursive: true });
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    const r = runRevertHunk({
      diff: diffPath,
      tree: join(dir, 'sub', 'deep'),
      hunk: 'f.txt:1',
    });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.conflict).toBeUndefined();
    expect(r.note).toContain('SUBDIRECTORY');
    // Control: the work-tree ROOT of the same repo is not refused for the
    // subdir reason (a real revert there is a different fixture).
    // 日本語: 対照: 同じリポジトリのワークツリーのルートは、サブディレクトリを理由には拒否されない
    // （そこでの実際の差し戻しは別のフィクスチャで検証）。
    const atRoot = runRevertHunk({
      diff: diffPath,
      tree: dir,
      hunk: 'f.txt:1',
    });
    expect(atRoot.note ?? '').not.toContain('SUBDIRECTORY');
  });

  it('refuses a section mixing rename/copy metadata with a /dev/null side', () => {
    // A contradictory shape git never emits (a real rename/copy has two real
    // paths). Left through, extractHunkPatch's old-side rewrite fires on
    // isMoveOrCopy and rewrites the /dev/null token into a fabricated real
    // path, reverse-applying over the WRONG mutation with applied:true.
    // 日本語: git が決して出力しない矛盾した形（本物の rename/copy には実在するパスが 2 つある）。
    // 通してしまうと、extractHunkPatch の旧側の書き換えが isMoveOrCopy で発火し、/dev/null のトークンを
    // 捏造した実パスに書き換え、applied:true のまま「間違った」変異を逆適用してしまう。
    const dir = tempDir('rh-rendevnull-');
    const diffPath = join(dir, 'x.diff');
    writeFileSync(
      diffPath,
      [
        'diff --git a/old b/new',
        'rename from old',
        'rename to new',
        '--- /dev/null',
        '+++ b/new',
        '@@ -0,0 +1 @@',
        '+content',
        '',
      ].join('\n'),
    );
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'new:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.note).toContain('/dev/null');
  });

  it('does not count a format-patch signature trailer as a removed line', () => {
    // `git format-patch -1 --stdout` appends an mbox trailer (`-- \n<version>`)
    // after the last hunk; parseDiff leaves that hunk's range open to EOF, so a
    // raw scan reads the `-- ` line's leading `-` as a removed line. The count
    // must be bounded by the hunk header's declared line counts instead.
    // 日本語: `git format-patch -1 --stdout` は最後のハンクの後に mbox の署名トレーラー（`-- \n<version>`）
    // を付ける。parseDiff はそのハンクの範囲を EOF まで開いたままにするので、単純な走査では `-- ` 行の
    // 先頭の `-` を削除行と読んでしまう。行数はハンクヘッダーが宣言した行数で区切らねばならない。
    const dir = tempDir('rh-fp-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'f.txt'), 'one\ntwo\nthree\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'f.txt'), 'one\nTWO\nthree\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const patchPath = join(dir, 'fp.patch');
    writeFileSync(patchPath, git(dir, 'format-patch', '-1', '--stdout'));
    const raw = readFileSync(patchPath, 'utf8');
    // Sanity: the capture really carries the mbox signature trailer.
    // 日本語: 健全性確認: capture に本当に mbox の署名トレーラーが含まれていること。
    expect(raw).toContain('\n-- \n');

    const hunks = listHunks(raw);
    const h = hunks.find((x) => x.id === 'f.txt:1')!;
    expect(h.removedLines).toBe(1); // the real edit, not 1 + the `-- ` trailer （本物の編集 1 行だけで、`-- ` トレーラーは数えない）
    expect(h.addedLines).toBe(1);
    // And the revert still applies cleanly — the trailer is not in the patch.
    // 日本語: そして差し戻しもきれいに適用される — トレーラーはパッチに含まれない。
    // 【補足】直前の `!`（非 null アサーション）は「undefined ではない」とコンパイラに伝える TypeScript の構文。
    const r = runRevertHunk({ diff: patchPath, tree: dir, hunk: 'f.txt:1' });
    expect(r.applied).toBe(true);
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
  });

  it('survives a physically empty blank context line (diff.suppressBlankEmpty)', () => {
    // Under diff.suppressBlankEmpty git emits a blank context line as a
    // physically EMPTY record, which parseDiff counts as context and git's own
    // patch engine accepts. A body scan that breaks on the empty record
    // truncates the hunk before the blank line while the `@@` header keeps its
    // declared counts — `git apply -R --check` then fails with `corrupt patch`
    // (exit 128), misattributing an extraction defect to the tree/harness and
    // making the revert permanently impossible for any such capture.
    //
    // 日本語
    // diff.suppressBlankEmpty の下では、git は空の文脈行を物理的に「空」のレコード（先頭の空白すら無い
    // 行）として出力し、parseDiff はそれを文脈行として数え、git 自身のパッチエンジンも受け入れる。本体の
    // 走査が空レコードで打ち切られると、`@@` ヘッダーは宣言した行数を保ったまま、空行の手前でハンクが
    // 切り詰められる。すると `git apply -R --check` は `corrupt patch`（終了コード 128）で失敗し、抽出側の
    // 欠陥をツリー/harness のせいにして、そうした capture では差し戻しが永久に不可能になる。
    const dir = tempDir('rh-sbe-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 's.txt'), 'top-old\n\nbottom-old\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 's.txt'), 'top-new\n\nbottom-new\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const plain = git(dir, 'diff', 'HEAD~1', 'HEAD');
    const diffText = git(
      dir,
      '-c',
      'diff.suppressBlankEmpty=true',
      'diff',
      'HEAD~1',
      'HEAD',
    );
    // Sanity: the capture really carries the suppressed shape — the blank
    // context line loses its leading space.
    // 日本語: 健全性確認: capture が本当に抑制された形であること — 空の文脈行が先頭の空白を失っている。
    expect(plain).toContain('\n \n');
    expect(diffText).not.toBe(plain);
    const diffPath = join(dir, 'sbe.diff');
    writeFileSync(diffPath, diffText);

    const hunks = listHunks(diffText);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].addedLines).toBe(2);
    expect(hunks[0].removedLines).toBe(2);

    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 's.txt:1' });
    expect(r.harnessFailure).toBeUndefined();
    expect(r.applied).toBe(true);
    // The blank line survives the revert intact.
    // 日本語: 空行は差し戻し後も無傷で残る。
    expect(readFileSync(join(dir, 's.txt'), 'utf8')).toBe(
      'top-old\n\nbottom-old\n',
    );
  });

  it('refuses a CRLF-normalized diff as a harness fact, not a coupling refusal', () => {
    // A capture whose line endings were normalized to CRLF carries a trailing
    // \r on the `@@` header; git apply would refuse the \r\n patch and the
    // refusal would read as a coupling fact (exit 1) instead of the repairable
    // exit-2 class every other damaged capture gets.
    // 日本語: 改行コードが CRLF に正規化された capture は、`@@` ヘッダーの末尾に \r を持つ。git apply は
    // \r\n のパッチを拒否し、その拒否は、他の壊れた capture がすべて受ける「修復可能な終了コード 2」
    // ではなく、結合の事実（終了コード 1）と読まれてしまう。
    const { dir, diffPath } = twoHunkFixture();
    const crlf = readFileSync(diffPath, 'utf8').replace(/\n/g, '\r\n');
    const crlfPath = join(dir, 'crlf.diff');
    writeFileSync(crlfPath, crlf);
    const r = runRevertHunk({ diff: crlfPath, tree: dir, hunk: 'f.txt:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.conflict).toBeUndefined();
    expect(r.note).toContain('CRLF');
  });

  it('does not fire the CRLF guard on a diff whose CONTENT lines carry \\r', () => {
    // A CRLF file's own bytes appear as `+content\r` lines; only a normalized
    // capture puts \r on the structural `@@` header. The guard must key on the
    // header, or it refuses legitimate diffs of CRLF-terminated files.
    // 日本語: CRLF のファイル自身のバイトは `+content\r` の行として現れる。構造上の `@@` ヘッダーに \r を
    // 付けるのは正規化された capture だけ。ガードはヘッダーをキーにしないと、CRLF で終わるファイルの
    // 正当な差分まで拒否してしまう。
    const dir = tempDir('rh-crcontent-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'crlf.txt'), 'alpha\r\nbeta\r\ngamma\r\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'crlf.txt'), 'alpha\r\nBETA\r\ngamma\r\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const diffPath = join(dir, 'content.diff');
    writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));
    // The diff bytes contain \r\n on content lines but not on the `@@` header.
    // 日本語: 差分のバイトは内容行には \r\n を含むが、`@@` ヘッダーには含まない。
    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'crlf.txt:1' });
    expect(r.note ?? '').not.toContain('CRLF');
    expect(r.applied).toBe(true);
  });

  it('refuses a plain (non-repo) --tree instead of mutating the wrong directory', () => {
    // git apply needs no repository; a --tree pointing at a plain directory
    // whose contents happen to match would silently reverse-apply into the
    // wrong place with applied:true. Require a real work tree up front.
    // 日本語: git apply はリポジトリを必要としない。--tree が、たまたま内容の一致する普通のディレクトリを
    // 指していると、間違った場所に黙って逆適用し applied:true になる。最初に本物のワークツリーを要求する。
    const { diffPath } = twoHunkFixture();
    const plain = tempDir('rh-nonrepo-'); // exists, but no git init （存在はするが git init していない）
    const r = runRevertHunk({ diff: diffPath, tree: plain, hunk: 'f.txt:1' });
    expect(r.applied).toBe(false);
    expect(r.harnessFailure).toBe(true);
    expect(r.conflict).toBeUndefined();
    expect(r.note).toContain('not inside a git repository');
  });

  it('refuses a bare repo or a .git dir as --tree — repo-ness is not work-tree-ness', () => {
    // A bare clone and a `.git` metadata dir both answer
    // `git rev-parse --git-dir` with exit 0, but neither holds work-tree
    // files: the apply's guaranteed refusal there is exit 1, not 128, so it
    // would land in the conflict branch and be recorded as a coupling fact
    // about the hunk — the fabrication the --tree gate exists to prevent.
    //
    // 日本語
    // bare クローンと `.git` メタデータディレクトリは、どちらも `git rev-parse --git-dir` に終了コード 0 で
    // 答えるが、ワークツリーのファイルは持たない。そこでの適用は必ず拒否されるが、その終了コードは 128
    // ではなく 1 なので、conflict 分岐に入り、ハンクの結合の事実として記録されてしまう。--tree のゲートが
    // 防ぐべき捏造そのものである。
    const { dir, diffPath } = twoHunkFixture();
    const bare = tempDir('rh-bare-');
    execFileSync('git', ['clone', '-q', '--bare', dir, bare]);
    for (const tree of [bare, join(dir, '.git')]) {
      const r = runRevertHunk({ diff: diffPath, tree, hunk: 'f.txt:1' });
      expect(r.applied).toBe(false);
      expect(r.harnessFailure).toBe(true);
      expect(r.conflict).toBeUndefined();
      expect(r.note).toContain('not inside a git repository');
    }
  });

  it('reverts under apply.whitespace=fix without silently rewriting the restored base', () => {
    // A repo whose config sets apply.whitespace=fix would have git strip the
    // trailing space off the base line as it is re-added under -R, so the
    // reverted tree would NOT match base byte-for-byte — a half-mutation the
    // report would still call applied:true. --whitespace=nochange pins it.
    //
    // 日本語
    // 設定で apply.whitespace=fix にしているリポジトリでは、-R で再追加されるベースの行から git が末尾の
    // 空白を取り除くので、差し戻したツリーはベースとバイト単位で一致しなくなる — 報告上は applied:true の
    // ままの「半分の変異」。--whitespace=nochange でこれを固定する。
    const dir = tempDir('rh-ws-');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'core.autocrlf', 'false');
    git(dir, 'config', 'apply.whitespace', 'fix');
    const base = 'alpha\nkeepme \nomega\n'; // note the trailing space on line 2 （2 行目の末尾に空白があることに注意）
    writeFileSync(join(dir, 'w.txt'), base);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    writeFileSync(join(dir, 'w.txt'), 'alpha\nkeepme\nomega\n'); // space removed （空白を削除）
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pr');
    const diffPath = join(dir, 'pr.diff');
    writeFileSync(diffPath, git(dir, 'diff', 'HEAD~1', 'HEAD'));

    const r = runRevertHunk({ diff: diffPath, tree: dir, hunk: 'w.txt:1' });
    expect(r.applied).toBe(true);
    // The restored base must carry the trailing space back verbatim.
    // 日本語: 復元したベースは末尾の空白をそのまま取り戻していなければならない。
    expect(readFileSync(join(dir, 'w.txt'), 'utf8')).toBe(base);
  });
});

describe('the command wiring', () => {
  // 【補足】ここからは yargs のコマンド定義（revertHunkCommand）としての配線のテスト。handler を直接
  // 呼び、終了コード（process.exitCode）と stdout/stderr への出力（モック）を検証する。
  // 終了コードの約束: 0 = 適用成功（または --list）、1 = 拒否（ハンクの結合の事実）、
  // 2 = harness/入力の問題（修復可能）。呼び出し側スクリプトはこれで分岐する。
  it('--list prints the enumeration without touching any tree, exit 0', () => {
    const { diffPath } = twoHunkFixture();
    process.exitCode = 0;
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: diffPath,
      list: true,
    });
    const printed = vi
      .mocked(writeStdoutLineSafe)
      .mock.calls.at(-1)?.[0] as string;
    // 【補足】vi.mocked(f) はモック関数として型付けし直すヘルパー。mock.calls.at(-1)?.[0] は
    // 「最後の呼び出しの第 1 引数」（stdout に出した JSON 文字列）。
    const parsed = JSON.parse(printed) as {
      hunks: Array<{ id: string }>;
    };
    expect(parsed.hunks.map((h) => h.id)).toEqual(['f.txt:1', 'f.txt:2']);
    // The enumeration is step one of every calling script; a stray non-zero
    // here aborts hunk selection with a perfectly good listing on stdout.
    // 日本語: 列挙は呼び出し側スクリプトの第 1 段階。ここで誤って非ゼロになると、stdout に正しい一覧が
    // 出ているのにハンク選択が中断されてしまう。
    expect(process.exitCode).toBe(0);
  });

  it('demands both --hunk and --tree when not listing, and says so', () => {
    const { diffPath } = twoHunkFixture();
    process.exitCode = 0;
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: diffPath,
      list: false,
      hunk: 'f.txt:1',
    });
    expect(process.exitCode).toBe(2);
    // Exit 2 alone cannot distinguish the graceful branch from a crash — the
    // usage message is the contract.
    // 日本語: 終了コード 2 だけでは「正常に処理した分岐」とクラッシュを区別できない — 使用法の
    // メッセージこそが契約である。
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('--hunk <path>:<n> and --tree'),
    );
    process.exitCode = 0;
  });

  it('exit code carries applied/refused — the branch a calling script takes', () => {
    // A verifier script branches on the exit status; a refusal reported as 0
    // sends it to probe an un-mutated tree — the wrong half of the
    // intact/reverted witness pair.
    // 日本語: 検証スクリプトは終了ステータスで分岐する。拒否を 0 と報告すると、変異していないツリーを
    // プローブさせてしまう — 「無傷/差し戻し済み」の証拠の組の、間違った片側になる。
    const { dir, diffPath } = twoHunkFixture();
    process.exitCode = 0;
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: diffPath,
      hunk: 'f.txt:1',
      tree: dir,
    });
    expect(process.exitCode).toBe(0);
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: diffPath,
      hunk: 'f.txt:1',
      tree: dir,
    });
    expect(process.exitCode).toBe(1);
    // The refusal REPORT still reaches stdout — exit 1 tells the script
    // which branch to take, the JSON tells it why (coupling vs mutated tree
    // vs harness race), and losing the second half strands the caller.
    // 日本語: 拒否の「レポート」も stdout に届く — 終了コード 1 はスクリプトにどの分岐に進むかを伝え、
    // JSON はその理由（結合か、ツリーの変化か、harness の競合か）を伝える。後者を失うと呼び出し側は
    // 手詰まりになる。
    const printed = vi
      .mocked(writeStdoutLineSafe)
      .mock.calls.at(-1)?.[0] as string;
    expect((JSON.parse(printed) as { applied: boolean }).applied).toBe(false);
    process.exitCode = 0;
  });

  it('--out carries the same report stdout did, and an unusable --out refuses BEFORE mutating', () => {
    // 【補足】3 段階で検証する: (1) --out のファイル内容が stdout の JSON と一致、(2) --out の親
    // ディレクトリが無ければ作成、(3) --out がディレクトリなら差し戻しの「前」に拒否（ツリーは無変更）。
    const { dir, diffPath } = twoHunkFixture();
    const out = join(tempDir('rh-out-'), 'report.json');
    process.exitCode = 0;
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: diffPath,
      hunk: 'f.txt:1',
      tree: dir,
      out,
    });
    expect(process.exitCode).toBe(0);
    const printed = vi
      .mocked(writeStdoutLineSafe)
      .mock.calls.at(-1)?.[0] as string;
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(JSON.parse(printed));

    // A not-yet-existing parent directory is created for --out — deleting
    // the mkdir would ship green against an already-existing parent.
    // 日本語: まだ存在しない親ディレクトリは --out のために作成される。mkdir を削除しても、親が既に
    // 存在するケースでしか試していなければ緑のまま出荷されてしまう。
    const nested = twoHunkFixture();
    const nestedOut = join(tempDir('rh-out2-'), 'deep', 'nest', 'report.json');
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: nested.diffPath,
      hunk: 'f.txt:1',
      tree: nested.dir,
      out: nestedOut,
    });
    expect(existsSync(nestedOut)).toBe(true);

    // A directory --out must be classified before the reverse-apply runs —
    // discovering EISDIR after it would leave a mutated tree behind a
    // failure exit nothing distinguishes.
    // 日本語: ディレクトリを指す --out は逆適用の前に判別しなければならない。適用後に EISDIR に気付くと、
    // 区別のつかない失敗終了の裏に変異したツリーを残してしまう。
    const fresh = twoHunkFixture();
    const before = readFileSync(join(fresh.dir, 'f.txt'), 'utf8');
    process.exitCode = 0;
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: fresh.diffPath,
      hunk: 'f.txt:1',
      tree: fresh.dir,
      out: tempDir('rh-outdir-'),
    });
    expect(process.exitCode).toBe(2);
    expect(readFileSync(join(fresh.dir, 'f.txt'), 'utf8')).toBe(before);
    // The outer catch's diagnostic is not silent — deleting the
    // writeStderrLineSafe there would exit 2 with nothing said. Assert the
    // OUTER-CATCH message specifically (the directory-out TypeError text),
    // not the `revert-hunk:` prefix every message shares.
    // 日本語: 外側の catch の診断メッセージは黙っていないこと — そこの writeStderrLineSafe を削除すると、
    // 何も言わずに終了コード 2 になる。すべてのメッセージに共通の `revert-hunk:` 接頭辞ではなく、
    // 外側の catch のメッセージ（ディレクトリ指定の --out による TypeError の文言）を明示的に検証する。
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('names a directory, not a file'),
    );
    process.exitCode = 0;
  });

  it('maps a harness failure (bad --tree) to exit 2 through the handler', () => {
    const { diffPath } = twoHunkFixture();
    process.exitCode = 0;
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: diffPath,
      hunk: 'f.txt:1',
      tree: '/definitely/not/a/tree-xyz',
    });
    // Exit 2 (repairable), not 1 (a refusal a calling script records as a
    // coupling fact).
    // 日本語: 終了コード 2（修復可能）であって、1（呼び出し側スクリプトが結合の事実として記録する拒否）
    // ではない。
    expect(process.exitCode).toBe(2);
    const printed = vi
      .mocked(writeStdoutLineSafe)
      .mock.calls.at(-1)?.[0] as string;
    expect((JSON.parse(printed) as { applied: boolean }).applied).toBe(false);
    process.exitCode = 0;
  });

  it('writes the report to --out on a REFUSAL too, not only on apply', () => {
    // The consumer brief quotes the applied:false fact from --out; gating the
    // write on `applied` leaves a stale or absent file after a refusal.
    // 日本語: 利用側のブリーフ（指示書）は --out から applied:false の事実を引用する。書き込みを `applied`
    // が真のときだけに限ると、拒否の後に古いファイルが残るか、ファイルが無い状態になる。
    const { dir, diffPath } = twoHunkFixture();
    runRevertHunk({ diff: diffPath, tree: dir, hunk: 'f.txt:1' }); // mutate first （先に一度変異させておく）
    const out = join(tempDir('rh-refout-'), 'r.json');
    process.exitCode = 0;
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: diffPath,
      hunk: 'f.txt:1', // now refuses — its "+" side is gone （今度は拒否される — "+" 側が既に無いため）
      tree: dir,
      out,
    });
    expect(process.exitCode).toBe(1);
    const written = JSON.parse(readFileSync(out, 'utf8')) as {
      applied: boolean;
    };
    expect(written.applied).toBe(false);
  });

  it('a mistyped --diff exits 2 with the reason named — never the refused-revert class', () => {
    // 【補足】存在しない --diff は「読めるファイルではない」と理由を示して終了コード 2 にする
    // （拒否＝1 と混同させない）。
    const { dir } = twoHunkFixture();
    process.exitCode = 0;
    (revertHunkCommand.handler as (a: unknown) => void)({
      diff: '/no/such/place/pr.diff',
      hunk: 'f.txt:1',
      tree: dir,
    });
    expect(process.exitCode).toBe(2);
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('not a readable file'),
    );
    process.exitCode = 0;
  });

  it('parses through the REAL yargs builder — no yargs-layer requirement reaches the exit-1 fail path', () => {
    // Required/exclusive flags are enforced in the HANDLER (exit 2), not by
    // yargs demandOption/conflicts (which fire the CLI-wide .fail() → exit 1,
    // the coupling-fact class). So parsing must NEVER hit a yargs .fail(): the
    // handler always runs and decides the exit code.
    //
    // 日本語
    // 必須・排他のフラグは yargs の demandOption/conflicts ではなく「ハンドラー内」で強制する（終了コード 2）。
    // yargs 側で強制すると CLI 全体の .fail() が発火して終了コード 1（結合の事実のクラス）になってしまう。
    // だからパースは決して yargs の .fail() に当たってはならず、常にハンドラーが走って終了コードを決める。
    // 【補足】runThroughYargs は本物の yargs パーサーに revertHunkCommand を登録して引数を解析させ、
    // .fail() に届いたメッセージを集めて返すヘルパー。空配列なら yargs 層では失敗していない。
    const { dir, diffPath } = twoHunkFixture();
    const runThroughYargs = (args: string[]): string[] => {
      const failures: string[] = [];
      yargs(['revert-hunk', ...args])
        // The production root parser is `.strict()` (config.ts) and strict
        // propagates into subcommands — so pin against a strict root, or an
        // unknown-flag typo would take the yargs exit-1 path in production
        // while a lenient test parser stays green.
        //
        // 日本語
        // 本番のルートパーサーは `.strict()`（config.ts）で、strict はサブコマンドにも伝播する。よって
        // strict なルートで固定しておかないと、未知のフラグの打ち間違いが本番では yargs の終了コード 1 の
        // 経路に進むのに、緩いテスト用パーサーでは緑のままになってしまう。
        .strict()
        .command(revertHunkCommand)
        .exitProcess(false)
        .fail((msg) => {
          failures.push(msg ?? 'yargs fail');
        })
        .parseSync();
      return failures;
    };

    // --hunk is not eaten (the documented default:false conflicts trap) and no
    // yargs requirement fires: the handler runs and reverts.
    // 日本語: --hunk が（ドキュメントにある default:false と conflicts の罠で）食われず、yargs の必須条件も
    // 発火しない: ハンドラーが走って差し戻す。
    process.exitCode = 0;
    expect(
      runThroughYargs(['--diff', diffPath, '--hunk', 'f.txt:1', '--tree', dir]),
    ).toEqual([]);
    expect(process.exitCode).toBe(0);

    // Missing --diff: no yargs .fail (would be exit 1); the handler exits 2.
    // 日本語: --diff が無い場合: yargs の .fail は起きず（起きれば終了コード 1）、ハンドラーが 2 で終了する。
    process.exitCode = 0;
    expect(runThroughYargs(['--list'])).toEqual([]); // no --diff （--diff なし）
    expect(process.exitCode).toBe(2);
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('--diff <file> is required'),
    );

    // --list with --hunk: refused in-handler at exit 2, not a yargs conflict.
    // 日本語: --list と --hunk の併用: yargs の conflicts ではなく、ハンドラー内で終了コード 2 として拒否する。
    process.exitCode = 0;
    expect(
      runThroughYargs(['--diff', diffPath, '--list', '--hunk', 'f.txt:1']),
    ).toEqual([]);
    expect(process.exitCode).toBe(2);
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('mutually exclusive'),
    );

    // An unknown flag (a typo for --tree) must NOT die in the strict root's
    // .fail (exit 1, no JSON): the builder opts out of strict, so the handler
    // runs, sees no --tree, and exits 2 with its repair message (R15-5).
    // 日本語: 未知のフラグ（--tree の打ち間違い）は strict なルートの .fail（終了コード 1、JSON なし）で
    // 落ちてはならない: builder が strict から外れるので、ハンドラーが走り、--tree が無いのを見て修復用の
    // メッセージ付きで終了コード 2 になる（R15-5）。
    process.exitCode = 0;
    expect(
      runThroughYargs([
        '--diff',
        diffPath,
        '--hunk',
        'f.txt:1',
        '--treen',
        dir,
      ]),
    ).toEqual([]);
    expect(process.exitCode).toBe(2);
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('--tree'),
    );

    // --diff passed TWICE arrives as an array; the pre-try validation must
    // classify it (exit 2), not throw `diffArg.trim is not a function` out of
    // the handler into the CLI crash path (R17-20).
    // 日本語: --diff を 2 回渡すと配列として届く。try より前の検証でこれを判別（終了コード 2）せねばならず、
    // `diffArg.trim is not a function` をハンドラーから CLI のクラッシュ経路へ投げてはならない（R17-20）。
    process.exitCode = 0;
    expect(() =>
      (revertHunkCommand.handler as (a: unknown) => void)({
        diff: ['a.diff', 'b.diff'],
        list: true,
      }),
    ).not.toThrow();
    expect(process.exitCode).toBe(2);
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('exactly once'),
    );
    process.exitCode = 0;
  });
});
