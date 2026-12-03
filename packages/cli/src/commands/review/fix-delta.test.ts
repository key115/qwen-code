/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: fix-delta.ts（`qwen review fix-delta` サブコマンド）のテスト。
// /review スキルの --fix 実行時、修正前に `--snapshot` で作業ツリーをツリーオブジェクトとして記録し、
// 修正後に `--since` でその記録との差分（修正担当が加えたハンク）を出力する。その出力は Step 6B の修正監査に渡される。
// 主な検証項目:
//   1. 2 時点間の編集だけが差分に入り、利用者のインデックス（.git/index）と stash が一切変わらないこと
//   2. レビュー自身の補助ファイル（.qwen/tmp/qwen-review-* 等）や --out/--since のファイルが差分に混入しないこと
//   3. サブディレクトリ・リンクされたワークツリー・スパースチェックアウト・未生成の HEAD など特殊な環境でも動くこと
//   4. 2 時点の間に HEAD が動いた（コミットされた）ことを stderr で開示すること、不正なスナップショットを拒否すること
// モックは最小限にし、一時ディレクトリに本物の Git リポジトリを作って実行する。

// Against a REAL git repo, like `scratch-tree`'s suite: what this command
// promises is a property of git state — the user's index untouched, the stash
// untouched, the hunks exactly the edits between two moments — and none of it
// is exercised by mocking `execFileSync`.
// scratch-tree のスイートと同様に実際の Git リポジトリを使う。
// 利用者のインデックスと stash がそのままで、ハンクが 2 時点間の編集だけを表すという契約は Git の実際の状態に関するものなので、execFileSync をモックしても検証できない。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
}));
// 【補足】stdioHelpers をモックし、stderr への出力行を writeStderrLine の呼び出し履歴として検査できるようにする。
// The scratch-index witness needs os.tmpdir() to answer inside the fixture
// repository, the way a sandbox that points TMPDIR at the workspace does.
// 一時インデックスの検証では、TMPDIR がワークスペースを指すサンドボックスと同じように、os.tmpdir() がテスト用リポジトリ内を返すようにする。
const tmpdirOverride = vi.hoisted(() => ({
  value: undefined as string | undefined,
}));
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る。vi.mock はファイル先頭に巻き上げ（hoist）られるため、
// 通常の const はファクトリ実行時にまだ初期化されていない。テストごとに value を書き換えて tmpdir の戻り値を切り替える。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const tmpdir = () => tmpdirOverride.value ?? actual.tmpdir();
  return { ...actual, default: { ...actual, tmpdir }, tmpdir };
});
// The seed witness below is a property of the ARGUMENTS the capture hands
// git, which no fixture can observe from outside a single run — record the
// execFileSync calls instead, delegating every call to the real thing.
// 下で確認する起点は、取得処理が Git に渡す引数の性質であり、1 回の実行を外から観察するだけでは確認できない。
// そのため execFileSync の引数を記録し、個々の呼び出しはすべて本物に委譲する。
const execRecord = vi.hoisted(() => ({
  calls: [] as Array<readonly string[]>,
}));
// 【補足】node:child_process の execFileSync を「記録してから本物を呼ぶ」ラッパーに差し替える（スパイに近い）。
// default エクスポートと名前付きエクスポートの両方を差し替えるのは、どちらの import 形式でも記録されるようにするため。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFileSync = ((...call: Parameters<typeof actual.execFileSync>) => {
    execRecord.calls.push((call[1] as readonly string[] | undefined) ?? []);
    return actual.execFileSync(...call);
  }) as typeof actual.execFileSync;
  return { ...actual, default: { ...actual, execFileSync }, execFileSync };
});

import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Mock } from 'vitest';
import yargs from 'yargs';
import {
  FIX_DELTA_SCOPE,
  fixDeltaCommand,
  runFixDelta,
  type FixSnapshot,
} from './fix-delta.js';
import { gitWithEnv } from './lib/git.js';
import { isolateHostGitConfig } from './lib/test-utils.js';

// 【補足】vi.mock はファイル先頭へ巻き上げられるので、上の import 群は既にモック済みのモジュールを受け取る。

describe('fix-delta', () => {
  let repo: string;
  // The command's own outputs live OUTSIDE the fixture repo, so the
  // index/stash invariance test measures the command and not its files;
  // the side-file tests plant review side files in the repo itself.
  // コマンド自身の出力をテスト用リポジトリの外に置き、インデックスと stash の不変性を調べる際は出力ファイルでなくコマンドの効果を測る。
  // 補助ファイル用のテストではリポジトリ内にレビュー用のファイルを用意する。
  let out: string;
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  let cwdBefore: string;
  const gitAt = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const git = (...args: string[]) => gitAt(repo, ...args);
  const snapshotFile = () => join(out, 'fix-snapshot.json');
  const hunksFile = () => join(out, 'fix-hunks.diff');
  const stderr = () =>
    (writeStderrLine as unknown as Mock).mock.calls.map((c) => c[0] as string);
  const runSnapshot = (outFile = snapshotFile()) =>
    runFixDelta({ snapshot: true, out: outFile });
  const runSince = (since = snapshotFile(), outFile = hunksFile()) =>
    runFixDelta({ snapshot: false, since, out: outFile });
  const hunks = () => readFileSync(hunksFile(), 'utf8');
  const record = (file = snapshotFile()) =>
    JSON.parse(readFileSync(file, 'utf8')) as FixSnapshot;

  // 【補足】ヘルパー群: git/gitAt はテスト用リポジトリで git を実行、runSnapshot/runSince はコマンド本体（runFixDelta）を
  // 2 つのモードで直接呼ぶ。record() はスナップショット JSON（root・tree・head を持つ FixSnapshot）を読み戻す。
  beforeEach(() => {
    // 【補足】毎回まっさらなリポジトリを作る。isolateHostGitConfig は開発者の ~/.gitconfig の影響を遮断する。
    // コマンドは process.cwd() を基準に動くので、リポジトリへ chdir し、afterEach で元に戻す。
    gitIsolation = isolateHostGitConfig();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-fix-delta-')));
    out = mkdtempSync(join(tmpdir(), 'qwen-fix-delta-out-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@t.t');
    git('config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    writeFileSync(join(repo, 'gone.ts'), 'export const gone = true;\n');
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    git('add', '-A');
    git('commit', '-qm', 'head');
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
    cwdBefore = process.cwd();
    process.chdir(repo);
    (writeStderrLine as unknown as Mock).mockClear();
    execRecord.calls = [];
  });

  afterEach(() => {
    process.chdir(cwdBefore);
    rmSync(repo, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
    gitIsolation.dispose();
    tmpdirOverride.value = undefined;
    vi.restoreAllMocks();
  });
  /** What git children printed to this process's stderr during `fn`. */
  // fn の実行中に、Git の子プロセスがこのプロセスの標準エラー出力に書いた内容。
  const childStderr = (fn: () => void): string => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      written.push(chunk.toString());
      return true;
    }) as typeof process.stderr.write);
    try {
      fn();
    } finally {
      vi.restoreAllMocks();
    }
    return written.join('');
  };

  // 【補足】基本ケース: スナップショット時点ですでにあった変更（レビュー対象の差分）は含めず、その後の変更・追加・削除だけを出力する。
  it('diffs exactly the edits made between the snapshot and now — on top of the reviewed change', () => {
    // The local review's own uncommitted change: present at snapshot time, so
    // it must NOT be in the hunks — the audit is about the fix, not the diff.
    // ローカルレビューが元々対象とする未コミットの変更。
    // スナップショット時にすでに存在するので、修正による編集を調べるハンクには含めない。
    writeFileSync(join(repo, 'a.ts'), 'export const x = 2;\n');
    writeFileSync(join(repo, 'reviewed-new.ts'), 'export const r = 1;\n');
    runSnapshot();

    writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
    mkdirSync(join(repo, 'test'));
    writeFileSync(join(repo, 'test', 'a.test.ts'), 'it("pins x", () => {});\n');
    rmSync(join(repo, 'gone.ts'));
    runSince();

    const diff = hunks();
    expect(diff).toContain('-export const x = 2;');
    expect(diff).toContain('+export const x = 3;');
    expect(diff).not.toContain('export const x = 1;');
    expect(diff).toContain('diff --git a/test/a.test.ts b/test/a.test.ts');
    expect(diff).toContain('diff --git a/gone.ts b/gone.ts');
    expect(diff).toContain('deleted file mode');
    expect(diff).not.toContain('reviewed-new.ts');
    expect(stderr()).toContain(
      'fix-delta: 3 file(s) changed since the snapshot — a.ts, gone.ts, test/a.test.ts',
    );
  });

  it("never writes the user's index or the stash", () => {
    // 【補足】ステージ済みの変更と未追跡ファイルがある状態で実行し、.git/index のバイト列・ステージ内容・stash が変わらないことを確認する。
    writeFileSync(join(repo, 'a.ts'), 'export const x = 2;\n');
    git('add', 'a.ts');
    writeFileSync(join(repo, 'unstaged.ts'), 'u\n');
    const indexBefore = readFileSync(join(repo, '.git', 'index'));
    // An exported GIT_INDEX_FILE is what a hook or wrapper can leave in
    // the environment; the capture must not follow it into a real index.
    // フックやラッパーが環境に GIT_INDEX_FILE を残す場合がある。
    // スナップショット時にその変数に従って実際のインデックスへ書き込まない。
    const planted = join(out, 'planted-index');
    process.env['GIT_INDEX_FILE'] = planted;
    try {
      runSnapshot();
      writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
      runSince();
    } finally {
      delete process.env['GIT_INDEX_FILE'];
    }
    expect(readFileSync(join(repo, '.git', 'index'))).toEqual(indexBefore);
    expect(() => readFileSync(planted)).toThrow();
    expect(git('diff', '--cached', '--name-only')).toBe('a.ts');
    expect(git('stash', 'list')).toBe('');
    expect(hunks()).toContain('+export const x = 3;');
  });

  it("leaves the review's own side files out at any depth — directory contents included — and keeps every other .qwen path", () => {
    // 【補足】qwen-review-*・file-review-*・review-pr-*-wt などレビュー処理の補助ファイル群（どの階層の .qwen/tmp でも）は除外し、
    // 名前が似ているだけの利用者ファイル（user-notes.md, qwen-reviewer.md）は差分に含めることを確認する。
    mkdirSync(join(repo, 'pkg', '.qwen', 'tmp'), { recursive: true });
    writeFileSync(join(repo, '.qwen', 'tmp', 'user-notes.md'), 'v1\n');
    runSnapshot();

    // Everything the flow writes between the two moments.
    // 2 時点の間にレビュー処理が書き出すすべてのもの。
    writeFileSync(
      join(repo, '.qwen', 'tmp', 'qwen-review-local-plan.json'),
      '{}\n',
    );
    mkdirSync(join(repo, '.qwen', 'tmp', 'qwen-review-local-plan-prompts'));
    writeFileSync(
      join(
        repo,
        '.qwen',
        'tmp',
        'qwen-review-local-plan-prompts',
        'chunk-8.md',
      ),
      'brief\n',
    );
    writeFileSync(
      join(repo, '.qwen', 'tmp', 'file-review-a-plan.json'),
      '{}\n',
    );
    mkdirSync(join(repo, '.qwen', 'tmp', 'review-pr-12-wt'));
    writeFileSync(join(repo, '.qwen', 'tmp', 'review-pr-12-wt', 'x'), 'x\n');
    writeFileSync(
      join(repo, 'pkg', '.qwen', 'tmp', 'qwen-review-pkg-findings.json'),
      '[]\n',
    );
    // …and user content that only looks close to a family name.
    // さらに、補助ファイルと名前が似ているだけの利用者のファイルも置く。
    writeFileSync(join(repo, '.qwen', 'tmp', 'user-notes.md'), 'v2\n');
    writeFileSync(join(repo, '.qwen', 'tmp', 'qwen-reviewer.md'), 'mine\n');
    runSince();

    const diff = hunks();
    expect(diff).not.toContain('qwen-review-local');
    expect(diff).not.toContain('chunk-8.md');
    expect(diff).not.toContain('file-review-');
    expect(diff).not.toContain('review-pr-12');
    expect(diff).not.toContain('qwen-review-pkg');
    expect(diff).toContain('diff --git a/.qwen/tmp/user-notes.md');
    expect(diff).toContain('+v2');
    expect(diff).toContain('diff --git a/.qwen/tmp/qwen-reviewer.md');
  });

  it('leaves its own --out and --since files out when they sit in the repository', () => {
    // 【補足】--out や --since にリポジトリ内のパスを指定しても、そのファイル自身が差分に現れないことを確認する。
    const inRepoSnapshot = join(repo, 'snap.json');
    const inRepoHunks = join(repo, 'hunks.diff');
    runSnapshot(inRepoSnapshot);
    writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
    runFixDelta({ snapshot: false, since: inRepoSnapshot, out: inRepoHunks });
    const diff = readFileSync(inRepoHunks, 'utf8');
    expect(diff).toContain('+export const x = 3;');
    expect(diff).not.toContain('snap.json');
    expect(diff).not.toContain('hunks.diff');
  });

  // 【補足】.gitignore の書き方（4 パターン）ごとに、補助ファイルを除外する指定が add に拒否されず取得できることを確認する。
  it.each([
    ['`.qwen/`, the rule /setup-github writes', '.qwen/\n'],
    [
      "`.qwen/*` with a re-include, qwen-code's own shape",
      '.qwen/*\n!.qwen/settings.json\n',
    ],
    ['a bare `tmp/`', 'tmp/\n'],
    ['`.qwen/tmp/` itself', '.qwen/tmp/\n'],
  ])(
    "captures when an ignore rule hides the flow's own side files — %s",
    (_name, rule) => {
      // A literal exclude naming a path under an ignored directory makes
      // `add` refuse the whole capture ("The following paths are ignored").
      // 無視対象のディレクトリ配下をリテラルで除外すると、add が「The following paths are ignored」としてスナップショット全体の取得を拒否する。
      writeFileSync(join(repo, '.gitignore'), `node_modules\n*.diff\n${rule}`);
      git('commit', '-qam', 'ignore rules');
      const snap = join(
        repo,
        '.qwen',
        'tmp',
        'qwen-review-local-fix-snapshot.json',
      );
      const hunksAt = join(
        repo,
        '.qwen',
        'tmp',
        'qwen-review-local-fix-hunks.diff',
      );
      // …and an in-repo --out outside the families, under an ignore rule,
      // with a leftover from an earlier run already on disk.
      // 規定の命名パターン外だが無視ルールに一致する、リポジトリ内の --out。
      // 以前の実行による出力がディスクに残っている場合も含む。
      const stale = join(repo, 'leftover.diff');
      writeFileSync(stale, 'stale\n');
      runSnapshot(snap);
      writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
      runFixDelta({ snapshot: false, since: snap, out: hunksAt });
      expect(readFileSync(hunksAt, 'utf8')).toContain('+export const x = 3;');
      runFixDelta({ snapshot: false, since: snap, out: stale });
      expect(readFileSync(stale, 'utf8')).toContain('+export const x = 3;');
    },
  );

  it("runs from a subdirectory with the skill's relative paths, which land under that subdirectory", () => {
    // 【補足】サブディレクトリから相対パスで実行しても、一時インデックスは Git の管理ディレクトリの絶対パスで扱われることを確認する。
    // The skill's paths are relative to wherever the review started, and
    // the scratch index must not be: a relative git dir resolved against
    // the cwd names a directory that does not exist there.
    // スキルのパスはレビューを開始したディレクトリが基準だが、一時インデックスはその基準を使ってはならない。
    // Git の管理ディレクトリの相対パスを現在地から解決すると、その場所には存在しないディレクトリを指してしまう。
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n.qwen/\n');
    mkdirSync(join(repo, 'pkg'));
    writeFileSync(join(repo, 'pkg', 'b.ts'), 'b1\n');
    git('add', '-A');
    git('commit', '-qm', 'pkg');
    process.chdir(join(repo, 'pkg'));
    const snap = '.qwen/tmp/qwen-review-local-fix-snapshot.json';
    const hunksAt = '.qwen/tmp/qwen-review-local-fix-hunks.diff';
    runSnapshot(snap);
    writeFileSync(join(repo, 'pkg', 'b.ts'), 'b2\n');
    runFixDelta({ snapshot: false, since: snap, out: hunksAt });
    const diff = readFileSync(join(repo, 'pkg', hunksAt), 'utf8');
    expect(diff).toContain('diff --git a/pkg/b.ts b/pkg/b.ts');
    expect(diff).not.toContain('qwen-review-local');
  });

  it('runs in a linked worktree, whose .git is a file', () => {
    // 【補足】`git worktree add` で作ったワークツリーでは .git がディレクトリではなくファイルになる。その場合でも動くことを確認する。
    const linked = join(out, 'linked');
    git('worktree', 'add', '-q', '--detach', linked);
    process.chdir(linked);
    const snap = join(out, 'linked-snap.json');
    runSnapshot(snap);
    writeFileSync(join(linked, 'a.ts'), 'export const x = 9;\n');
    runFixDelta({ snapshot: false, since: snap, out: hunksFile() });
    expect(hunks()).toContain('+export const x = 9;');
  });

  it('lists a rename once, as a rename', () => {
    runSnapshot();
    renameSync(join(repo, 'gone.ts'), join(repo, 'kept.ts'));
    runSince();
    expect(hunks()).toContain('rename from gone.ts');
    expect(hunks()).toContain('rename to kept.ts');
    expect(stderr()).toContain(
      'fix-delta: 1 file(s) changed since the snapshot — kept.ts',
    );
  });

  it('names the first eight changed files and counts the rest', () => {
    runSnapshot();
    for (let i = 0; i < 10; i++)
      writeFileSync(join(repo, `f${i}.ts`), `${i}\n`);
    runSince();
    expect(stderr()).toContain(
      'fix-delta: 10 file(s) changed since the snapshot — f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, f5.ts, f6.ts, f7.ts, and 2 more',
    );
  });

  it('keeps the throwaway index out of the capture when TMPDIR is inside the working tree, and leaves nothing behind', () => {
    // 【補足】一時インデックスは .git 配下に作るので、TMPDIR が作業ツリー内でも取得対象に入らず、後片付け後に何も残らないことを確認する。
    const inside = join(repo, '.tmp');
    mkdirSync(inside);
    tmpdirOverride.value = inside;
    runSnapshot();
    runSince();
    expect(hunks()).toBe('');
    expect(
      stderr().some((l) =>
        l.includes('the tree is unchanged since the snapshot'),
      ),
    ).toBe(true);
    expect(
      readdirSync(join(repo, '.git')).filter((n) =>
        n.startsWith('qwen-fix-delta-'),
      ),
    ).toEqual([]);
  });

  it('writes --out into a directory that does not exist yet', () => {
    const nested = join(out, 'deeper', 'still');
    runSnapshot(join(nested, 'snap.json'));
    expect(existsSync(join(nested, 'snap.json'))).toBe(true);
  });

  it('keeps git noise out of the stderr the orchestrator relays: no per-file CRLF warnings, no embedded-repository advice', () => {
    git('config', 'core.autocrlf', 'true');
    for (let i = 0; i < 5; i++) writeFileSync(join(repo, `lf${i}.txt`), 'x\n');
    const nested = join(repo, 'vendor');
    mkdirSync(nested);
    gitAt(nested, 'init', '-q', '-b', 'main');
    gitAt(
      nested,
      '-c',
      'user.email=t@t.t',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    );
    const printed = childStderr(() => {
      runSnapshot();
      runSince();
    });
    // Premise: this git does warn about the conversion without the pin.
    // テストの前提として、この設定を固定しないと実際に Git が変換の警告を出すことを確かめる。
    const scratchIndex = join(out, 'probe-index');
    const warned = childStderr(() =>
      gitWithEnv({ GIT_INDEX_FILE: scratchIndex }, [
        '-C',
        repo,
        'add',
        '-A',
        '--',
        '.',
      ]),
    );
    expect(warned).toMatch(/LF will be replaced by CRLF/);
    expect(printed).not.toMatch(/CRLF/);
    expect(printed).not.toMatch(/^hint:/m);
  });

  it('captures in a cone-mode sparse checkout with an untracked file outside the cone', () => {
    mkdirSync(join(repo, 'in'));
    mkdirSync(join(repo, 'out'));
    writeFileSync(join(repo, 'in', 'a.ts'), 'a\n');
    writeFileSync(join(repo, 'out', 'b.ts'), 'b\n');
    git('add', '-A');
    git('commit', '-qm', 'two dirs');
    git('sparse-checkout', 'set', '--cone', 'in');
    // Premise: the checkout IS sparse — the out-of-cone file left the disk.
    // テストの前提として、実際にスパースチェックアウトされ、対象範囲外のファイルがディスクから消えていることを確かめる。
    expect(existsSync(join(repo, 'out', 'b.ts'))).toBe(false);
    runSnapshot();
    mkdirSync(join(repo, 'elsewhere'));
    writeFileSync(join(repo, 'elsewhere', 'new.ts'), 'n\n');
    runSince();
    expect(hunks()).toContain('diff --git a/elsewhere/new.ts');
    // The out-of-cone file is absent from disk at BOTH moments, so both
    // captures record it absent (the snapshot tree lacks it) — no phantom
    // deletion in the hunks.
    // 範囲外のファイルは両時点ともディスクにないため、どちらの取得結果にも現れず、スナップショットのツリーもそのファイルを持たない。
    // したがってハンクに架空の削除は出ない。
    expect(
      git('ls-tree', '-r', '--name-only', record().tree).split('\n'),
    ).not.toContain('out/b.ts');
    expect(hunks()).not.toContain('out/b.ts');
  });

  it("raises gitWithEnv's output ceiling past Node's 1 MiB default", () => {
    // The capture's `add` is the caller that needs it; the ceiling is a
    // property of the wrapper, measured here through a large stdout.
    // この上限を必要とする利用側は取得時の add。
    // 上限自体はラッパーの性質なので、ここでは大量の標準出力を発生させて測る。
    writeFileSync(join(repo, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 97));
    const blob = git('hash-object', '-w', 'big.bin');
    expect(gitWithEnv({}, ['-C', repo, 'cat-file', 'blob', blob])).toHaveLength(
      2 * 1024 * 1024,
    );
  });

  it('writes an empty hunks file on an unchanged tree, says so, and states the scope', () => {
    writeFileSync(join(repo, 'a.ts'), 'export const x = 2;\n');
    runSnapshot();
    runSince();
    expect(hunks()).toBe('');
    const lines = stderr();
    expect(
      lines.some((l) => l.includes('the tree is unchanged since the snapshot')),
    ).toBe(true);
    expect(lines).toContain(FIX_DELTA_SCOPE);
    expect(lines.some((l) => l.includes('HEAD moved'))).toBe(false);
  });

  it('states the scope beside a non-empty result too, naming what it does not cover', () => {
    runSnapshot();
    writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
    runSince();
    const lines = stderr();
    expect(lines[lines.length - 1]).toBe(FIX_DELTA_SCOPE);
    expect(FIX_DELTA_SCOPE).toMatch(/submodule or a nested repository/);
    // Qualified the way the capture behaves: a TRACKED ignored file is
    // re-hashed (see the force-added test below), a tracked family path is
    // not captured, and a binary hunk carries no content.
    // 説明はスナップショットの実際の対象に合わせる。
    // 無視指定されても追跡済みファイルは再ハッシュし、追跡済みでもレビュー自身の命名パターンに該当するものは取得しない。
    // バイナリのハンクに本文はない。
    // 下の強制追加テストも参照。
    expect(FIX_DELTA_SCOPE).toMatch(/to a gitignored file HEAD does not track/);
    expect(FIX_DELTA_SCOPE).toMatch(/name families .* tracked or not/);
    expect(FIX_DELTA_SCOPE).toMatch(
      /`Binary files … differ`, without its content/,
    );
    expect(FIX_DELTA_SCOPE).toMatch(/Git LFS\) as its filtered form/);
    expect(FIX_DELTA_SCOPE).toMatch(
      /changes the ignore rules brings what they hid in as additions \(a hidden nested repository as its gitlink\)/,
    );
  });

  it('holds to the scope line: a fix that drops an ignore rule brings the files it hid in as additions', () => {
    writeFileSync(join(repo, '.gitignore'), 'node_modules\ngen/\n');
    git('commit', '-qam', 'ignore gen');
    mkdirSync(join(repo, 'gen'));
    writeFileSync(join(repo, 'gen', 'out.js'), 'generated\n');
    runSnapshot();
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    runSince();
    expect(hunks()).toContain('diff --git a/.gitignore b/.gitignore');
    expect(hunks()).toContain('diff --git a/gen/out.js b/gen/out.js');
  });

  it('holds to the scope line: a tracked family path is not captured, and a binary-attributed file has no content hunk', () => {
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(join(repo, '.qwen', 'tmp', 'qwen-review-notes.md'), 'v1\n');
    writeFileSync(join(repo, '.gitattributes'), 'gen.txt -diff\n');
    writeFileSync(join(repo, 'gen.txt'), 'g1\n');
    git('add', '-f', '-A');
    git('commit', '-qm', 'tracked family path and a -diff file');
    runSnapshot();
    writeFileSync(join(repo, '.qwen', 'tmp', 'qwen-review-notes.md'), 'v2\n');
    writeFileSync(join(repo, 'gen.txt'), 'g2\n');
    runSince();
    expect(hunks()).not.toContain('qwen-review-notes.md');
    expect(hunks()).toContain('Binary files a/gen.txt and b/gen.txt differ');
    expect(hunks()).not.toContain('+g2');
  });

  it('captures when its --out is an ignored path the user staged but HEAD does not track', () => {
    // The mirror: tracked in the user's index, absent from the seed. The
    // pattern alone decides (`--no-index`), or the literal exclude names a
    // path the throwaway index sees as ignored and `add` refuses.
    // 逆に、利用者のインデックスでは追跡されていても起点のツリーにない場合。
    // --no-index によりパターンだけで判定しないと、除外のリテラル指定に一時インデックスが無視しているパスが入り、add が拒否する。
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n*.diff\n');
    git('commit', '-qam', 'ignore diffs');
    const own = join(repo, 'staged.diff');
    writeFileSync(own, 'staged\n');
    git('add', '-f', 'staged.diff');
    runSnapshot(own);
    writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
    runFixDelta({ snapshot: false, since: own, out: hunksFile() });
    expect(hunks()).toContain('+export const x = 3;');
    expect(hunks()).not.toContain('staged.diff');
  });

  it("keeps its own --out out of the hunks when HEAD tracks it but the user's index dropped it", () => {
    // The ignore question is asked of the capture's world: the throwaway
    // index is seeded from a tree that still tracks the file, so `add -A`
    // re-hashes it unless it is excluded — whatever the user's index says.
    // 無視判定は取得時の状態を基準にする。
    // 一時インデックスの起点のツリーがファイルを追跡しているなら、利用者のインデックスでの扱いを問わず、明示的に除外しなければ add -A が再ハッシュする。
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n*.diff\n');
    writeFileSync(join(repo, 'notes.diff'), 'old\n');
    git('add', '-f', '-A');
    git('commit', '-qm', 'track an ignored notes.diff');
    git('rm', '-q', '--cached', 'notes.diff');
    runSnapshot();
    writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
    const own = join(repo, 'notes.diff');
    // An earlier --since run's output, rewritten between the moments.
    // 以前の --since 実行の出力を 2 時点の間に書き換えた場合。
    writeFileSync(own, 'an earlier run\n');
    runFixDelta({ snapshot: false, since: snapshotFile(), out: own });
    const diff = readFileSync(own, 'utf8');
    expect(diff).toContain('+export const x = 3;');
    expect(diff).not.toContain('notes.diff');
  });

  it('an edit inside a nested repository is outside the scope: no hunk, and the scope line says why', () => {
    const nested = join(repo, 'vendor');
    mkdirSync(nested);
    gitAt(nested, 'init', '-q', '-b', 'main');
    gitAt(nested, 'config', 'user.email', 't@t.t');
    gitAt(nested, 'config', 'user.name', 't');
    writeFileSync(join(nested, 'f.txt'), 'before\n');
    gitAt(nested, 'add', '-A');
    gitAt(nested, 'commit', '-qm', 'init');
    runSnapshot();
    writeFileSync(join(nested, 'f.txt'), 'after\n');
    runSince();
    expect(hunks()).toBe('');
    expect(stderr()).toContain(FIX_DELTA_SCOPE);
  });

  it('records HEAD once and seeds the capture from that same commit', () => {
    // 【補足】HEAD の読み取りは 1 回だけで、read-tree の起点（seed）にはその SHA を渡すことを、execFileSync の記録から確認する。
    runSnapshot();
    const snap = record();
    expect(snap.head).toBe(git('rev-parse', 'HEAD'));
    const headReads = execRecord.calls.filter(
      (args) => args.includes('rev-parse') && args.includes('HEAD^{commit}'),
    );
    expect(headReads).toHaveLength(1);
    const seeds = execRecord.calls.filter((args) => args.includes('read-tree'));
    expect(seeds).toHaveLength(1);
    // The recorded sha, never the symbolic `HEAD`: a commit landing after
    // the read would otherwise seed the tree from a different moment than
    // the record names.
    // 起点には記録済みの SHA を使い、シンボリックな HEAD は使わない。
    // 読み取り後にコミットが加わると、記録と別の時点を起点にしてしまうためである。
    expect(seeds[0][seeds[0].length - 1]).toBe(snap.head);
  });

  it('seeds the second capture from the snapshot tree, so a force-added ignored file the fix edits stays in the hunks', () => {
    // 【補足】node_modules は無視対象だが、強制追加（add -f）で追跡されたファイルは、修正による編集が差分に含まれることを確認する。
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules', 'patched.js'), 'v1\n');
    git('add', '-f', 'node_modules/patched.js');
    git('commit', '-qm', 'vendor a patched file');
    runSnapshot();
    writeFileSync(join(repo, 'node_modules', 'patched.js'), 'v2\n');
    runSince();
    expect(hunks()).toContain('diff --git a/node_modules/patched.js');
    expect(hunks()).toContain('+v2');
  });

  it('never seeds the second capture from HEAD now: an ignored file untracked by a commit in the window is no phantom deletion', () => {
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules', 'patched.js'), 'v1\n');
    git('add', '-f', 'node_modules/patched.js');
    git('commit', '-qm', 'vendor a patched file');
    runSnapshot();
    // Untracked by commit, still on disk and unchanged: nothing was edited.
    // コミットにより追跡から外れても、ディスクには変更されないまま残っており、実際には編集されていない。
    git('rm', '-q', '--cached', 'node_modules/patched.js');
    git('commit', '-qm', 'stop tracking it');
    runSince();
    expect(hunks()).toBe('');
    expect(
      stderr().some((l) => l.includes('HEAD moved between the two moments')),
    ).toBe(true);
  });

  it('discloses a commit made between the two moments, and keeps diffing against the snapshot tree', () => {
    // 【補足】修正担当が途中でコミットしても、比較の基準はスナップショットのツリーのままで、HEAD の移動は stderr で開示される。
    runSnapshot();
    const before = record().head as string;
    writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
    git('commit', '-qam', 'the fixer committed');
    runSince();
    // The committed edit is still on disk relative to the snapshot tree.
    // スナップショットのツリーと比較すると、コミットされた編集がディスクにも残っている。
    expect(hunks()).toContain('+export const x = 3;');
    const moved = stderr().find((l) =>
      l.includes('HEAD moved between the two moments'),
    );
    expect(moved).toBeDefined();
    expect(moved).toContain(before.slice(0, 12));
    expect(moved).toContain(git('rev-parse', 'HEAD').slice(0, 12));
    // …and the line says so, rather than that a committed change is missing.
    // コミット済みの変更が欠けているのではなく、その状態を説明行に示す。
    expect(moved).toContain('so a committed edit is in them');
  });

  it('misses a gitignored file a commit in the window started tracking, as the HEAD-moved line says', () => {
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n*.env\n');
    git('commit', '-qam', 'ignore env files');
    runSnapshot();
    writeFileSync(join(repo, 'dev.env'), 'TOKEN=1\n');
    git('add', '-f', 'dev.env');
    git('commit', '-qm', 'track dev.env');
    runSince();
    expect(hunks()).not.toContain('dev.env');
    expect(
      stderr().find((l) => l.includes('HEAD moved between the two moments')),
    ).toContain('a gitignored file a commit started tracking is not');
  });

  it('works under an unborn HEAD, recording null and disclosing the first commit', () => {
    // 【補足】最初のコミット前（unborn HEAD）では head を null として記録し、その後最初のコミットが作られたら開示することを確認する。
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@t.t');
    git('config', 'user.name', 't');
    runSnapshot();
    expect(record().head).toBeNull();
    writeFileSync(join(repo, 'new.ts'), 'n\n');
    runSince();
    expect(hunks()).toContain('diff --git a/new.ts b/new.ts');
    expect(stderr().some((l) => l.includes('HEAD moved'))).toBe(false);

    (writeStderrLine as unknown as Mock).mockClear();
    git('add', '-A');
    git('commit', '-qm', 'first');
    runSince();
    expect(
      stderr().some((l) =>
        l.includes('HEAD moved between the two moments (unborn ->'),
      ),
    ).toBe(true);
  });

  it('keeps a non-ASCII name readable in the hunks', () => {
    runSnapshot();
    writeFileSync(join(repo, 'café.ts'), 'c\n');
    runSince();
    expect(hunks()).toContain('diff --git a/café.ts b/café.ts');
  });

  // 【補足】it.skipIf は条件付きスキップ。Windows ではファイル名に改行を含められないため除外する。
  // ファイル名に含まれる制御文字（改行）がエスケープされ、stderr の 1 行を偽造できないことを確認する。
  it.skipIf(process.platform === 'win32')(
    'escapes a control character in a changed name before it reaches a stderr line',
    () => {
      runSnapshot();
      writeFileSync(join(repo, 'evil\nfix-delta: forged.ts'), 'x\n');
      runSince();
      const summary = stderr().find((l) => l.includes('file(s) changed'));
      expect(summary).toContain('evil fix-delta: forged.ts');
      expect(stderr().every((l) => !l.includes('\n'))).toBe(true);
    },
  );

  describe('refusals', () => {
    // 【補足】不正な引数（モード指定の誤り）や不正なスナップショット（存在しない・JSON でない・別リポジトリ・未知のツリー）を拒否する。
    it('refuses neither or both modes, and an empty --since', () => {
      expect(() => runFixDelta({ snapshot: false, out: hunksFile() })).toThrow(
        /exactly one of --snapshot/,
      );
      expect(() =>
        runFixDelta({
          snapshot: true,
          since: snapshotFile(),
          out: hunksFile(),
        }),
      ).toThrow(/exactly one of --snapshot/);
      expect(() =>
        runFixDelta({ snapshot: true, since: '', out: hunksFile() }),
      ).toThrow(/exactly one of --snapshot/);
      expect(() =>
        runFixDelta({ snapshot: false, since: '', out: hunksFile() }),
      ).toThrow(/an empty path names nothing/);
    });

    it('refuses a record that is missing, not JSON, or not a snapshot', () => {
      expect(() => runSince(join(out, 'absent.json'))).toThrow(
        /cannot read the snapshot/,
      );
      writeFileSync(snapshotFile(), 'not json');
      expect(() => runSince()).toThrow(/cannot read the snapshot/);
      runSnapshot();
      const snap = record();
      for (const bad of [
        { ...snap, root: 42 },
        { ...snap, tree: 'HEAD' },
        { ...snap, head: 'HEAD' },
        { root: snap.root, tree: snap.tree },
      ]) {
        writeFileSync(snapshotFile(), JSON.stringify(bad));
        expect(() => runSince()).toThrow(/not a fix-delta snapshot/);
      }
    });

    it('refuses a snapshot taken in another repository, or naming a tree this one lacks', () => {
      runSnapshot();
      const snap = record();
      writeFileSync(
        snapshotFile(),
        JSON.stringify({ ...snap, root: join(repo, 'elsewhere') }),
      );
      expect(() => runSince()).toThrow(/the snapshot was taken in/);
      writeFileSync(
        snapshotFile(),
        JSON.stringify({ ...snap, tree: 'f'.repeat(40) }),
      );
      expect(() => runSince()).toThrow(/is not in this repository/);
    });
  });

  it('runs through the yargs command the CLI registers', async () => {
    // The contract test at the CLI boundary: every other case calls
    // `runFixDelta` directly, which bypasses option parsing.
    // CLI の入り口で契約を確認する。
    // 他のケースは runFixDelta を直接呼び、オプションの解析を通らない。
    const cli = () =>
      yargs().command(fixDeltaCommand).strict().exitProcess(false);
    await cli().parseAsync([
      'fix-delta',
      '--snapshot',
      '--out',
      snapshotFile(),
    ]);
    // Normalized: git prints forward slashes on Windows, realpathSync
    // backslashes.
    // Windows で Git はスラッシュ、realpathSync はバックスラッシュを返すため、正規化する。
    expect(resolve(record().root)).toBe(resolve(repo));
    writeFileSync(join(repo, 'a.ts'), 'export const x = 3;\n');
    await cli().parseAsync([
      'fix-delta',
      '--since',
      snapshotFile(),
      '--out',
      hunksFile(),
    ]);
    expect(hunks()).toContain('+export const x = 3;');
  });
});
