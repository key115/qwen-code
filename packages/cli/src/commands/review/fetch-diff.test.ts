/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname, join, resolve } from 'node:path';

const {
  ghRawMock,
  ensureAuthenticatedMock,
  setGhHostMock,
  writeStdoutLineMock,
  writeFileSyncMock,
  mkdirSyncMock,
} = vi.hoisted(() => ({
  ghRawMock: vi.fn(),
  ensureAuthenticatedMock: vi.fn(),
  setGhHostMock: vi.fn(),
  writeStdoutLineMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
}));

vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    ghRaw: ghRawMock,
    ensureAuthenticated: ensureAuthenticatedMock,
    setGhHost: setGhHostMock,
  };
});

const ensureReviewTmpDirMock = vi.hoisted(() => vi.fn());
vi.mock('./lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/paths.js')>();
  return { ...actual, ensureReviewTmpDir: ensureReviewTmpDirMock };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const mock = {
    ...actual,
    mkdirSync: mkdirSyncMock,
    writeFileSync: writeFileSyncMock,
    // assertWritableOutPath must not consult AMBIENT filesystem state through
    // the partial mock: a stray directory at the shared /tmp path would fail
    // the suite for a reason invisible in the repo.
    // 部分モックを通じて assertWritableOutPath が実際のファイルシステムを参照しないようにする。
    // 共有の /tmp の該当パスにたまたまディレクトリがあるだけで、リポジトリからは分からない理由でテストが失敗してしまう。
    existsSync: () => false,
    statSync: () => {
      throw new Error('statSync: path does not exist (mocked)');
    },
  };
  return { ...mock, default: mock };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: writeStdoutLineMock,
  writeStderrLineSafe: vi.fn(),
}));

import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import { fetchDiffCommand, runFetchDiff } from './fetch-diff.js';

const OUT = '/tmp/diff.txt';

describe('runFetchDiff', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureAuthenticatedMock.mockReturnValue(undefined);
  });

  it('writes the diff and reports its size', () => {
    ghRawMock.mockReturnValue('diff --git a/x b/x\n+one\n+two\n');
    const result = runFetchDiff({
      prNumber: 8981,
      repo: 'QwenLM/qwen-code',
      out: OUT,
    });
    expect(ghRawMock).toHaveBeenCalledWith(
      'pr',
      'diff',
      '8981',
      '--repo',
      'QwenLM/qwen-code',
    );
    expect(mkdirSyncMock).toHaveBeenCalledWith(dirname(resolve(OUT)), {
      recursive: true,
    });
    // resolve()d on both sides: a literal '/tmp/...' fails on Windows.
    // latin1 write preserves ghRaw's byte fidelity (Latin-1/Shift-JIS diffs).
    // 比較の両側で resolve() する。
    // '/tmp/...' の文字列をそのまま使うと Windows で失敗する。
    // latin1 で書き込むことで ghRaw が返した Latin-1 や Shift-JIS の差分のバイトもそのまま保つ。
    expect(writeFileSyncMock).toHaveBeenCalledWith(
      resolve(OUT),
      'diff --git a/x b/x\n+one\n+two\n',
      'latin1',
    );
    expect(result).toEqual({
      diffPath: resolve(OUT),
      lines: 3,
      chars: 28,
    });
  });

  it('keeps a trailing whitespace-only context line (no trim)', () => {
    ghRawMock.mockReturnValue('diff --git a/x b/x\n@@ -1 +1 @@\n ctx\n   \n');
    runFetchDiff({ prNumber: 1, repo: 'QwenLM/qwen-code', out: OUT });
    expect(writeFileSyncMock).toHaveBeenCalledWith(
      resolve(OUT),
      'diff --git a/x b/x\n@@ -1 +1 @@\n ctx\n   \n',
      'latin1',
    );
  });

  it('reports an empty diff as zero lines and writes a 0-byte file', () => {
    ghRawMock.mockReturnValue('');
    const result = runFetchDiff({
      prNumber: 1,
      repo: 'QwenLM/qwen-code',
      out: OUT,
    });
    expect(result.lines).toBe(0);
    expect(result.chars).toBe(0);
    // Never '\n': plan-diff parses a one-blank-line file as 1 line with zero
    // files and dies with a coverage error instead of the empty-plan branch.
    // 改行だけのファイルにはしない。
    // plan-diff は空行一つを「一行あるがファイルはゼロ」と解析し、空の計画を扱う経路を通らずカバレッジ不足のエラーになってしまう。
    expect(writeFileSyncMock).toHaveBeenCalledWith(resolve(OUT), '', 'latin1');
  });
});

describe('fetchDiffCommand handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureAuthenticatedMock.mockReturnValue(undefined);
    process.exitCode = undefined;
  });

  it('prints the JSON result', () => {
    ghRawMock.mockReturnValue('d');
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'QwenLM/qwen-code',
      out: OUT,
    });
    expect(process.exitCode).toBeUndefined();
    expect(setGhHostMock).toHaveBeenCalledWith(undefined);
    expect(writeStdoutLineMock).toHaveBeenCalledWith(
      JSON.stringify({
        diffPath: resolve(OUT),
        lines: 1,
        chars: 1,
      }),
    );
  });

  it('threads --host to setGhHost before the first gh call', () => {
    ghRawMock.mockReturnValue('d');
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'QwenLM/qwen-code',
      out: OUT,
      host: 'ghe.example.com',
    });
    expect(setGhHostMock).toHaveBeenCalledWith('ghe.example.com');
    const ghOrder = ghRawMock.mock.invocationCallOrder[0];
    const authOrder = ensureAuthenticatedMock.mock.invocationCallOrder[0];
    const hostOrder = setGhHostMock.mock.invocationCallOrder[0];
    // ensureAuthenticated spawns the first real gh process (`gh auth
    // status`), so the ordering must hold against it too, not just the
    // data call.
    // ensureAuthenticated が最初の実際の gh プロセス（`gh auth status`）を起動する。
    // データの取得だけでなく、その起動に対しても呼び出し順を確認する。
    expect(hostOrder).toBeLessThan(Math.min(authOrder, ghOrder));
    // The other half of the invariant (#9194): the data fetch must not
    // precede authentication — a gh call that beats `gh auth status` races
    // the very credential it depends on.
    // 条件のもう一方（#9194）は、認証より先にデータを取得しないこと。
    // `gh auth status` を追い越して gh を呼ぶと、自身が必要とする認証の確認と競合する。
    expect(authOrder).toBeLessThan(ghOrder);
  });

  it('exits 1 when the fetch fails', () => {
    ghRawMock.mockImplementation(() => {
      throw new Error('HTTP 404');
    });
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'QwenLM/qwen-code',
      out: OUT,
    });
    expect(process.exitCode).toBe(1);
  });

  it('exits 2 on a usage error (malformed --repo)', () => {
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: '../escape',
      out: OUT,
    });
    expect(process.exitCode).toBe(2);
    expect(ghRawMock).not.toHaveBeenCalled();
    // The usage error must preempt the auth gate — `gh auth login` can
    // never repair the invocation.
    // 引数の誤りは認証確認より先に報告する。
    // `gh auth login` を実行しても引数の誤りは解消しない。
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('a repeated --out is a usage error before anything is fetched', () => {
    // yargs hands a repeated flag over as an array; joined with String() it
    // became the single path "a,b" and the output was written there.
    // yargs は重複指定したフラグを配列で渡す。
    // 以前は String() で一つのパス「a,b」に連結し、そこに出力を書き込んでいた。
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'QwenLM/qwen-code',
      out: ['/tmp/a.txt', '/tmp/b.txt'],
    });
    expect(process.exitCode).toBe(2);
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      'fetch-diff: --out must be given once, as a file path',
    );
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
    expect(ghRawMock).not.toHaveBeenCalled();
  });

  it('exits 2 on a non-positive or non-integer pr_number, without calling gh or auth', () => {
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 0,
      repo: 'QwenLM/qwen-code',
      out: OUT,
    });
    expect(process.exitCode).toBe(2);
    // Reset so the second assertion verifies the guard assigns the code,
    // not that it rides the first invocation's residue.
    // 二度目の検証で、前の呼び出しが残した終了コードではなく、検査自身が設定した値を確認できるようリセットする。
    process.exitCode = undefined;
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1.5,
      repo: 'QwenLM/qwen-code',
      out: OUT,
    });
    expect(process.exitCode).toBe(2);
    expect(ghRawMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('exits 2 on an empty --out (classified before any fetch)', () => {
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'QwenLM/qwen-code',
      out: '',
    });
    expect(process.exitCode).toBe(2);
    expect(ghRawMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('exits 2 on a whitespace-only --out', () => {
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'QwenLM/qwen-code',
      out: ' ',
    });
    expect(process.exitCode).toBe(2);
    expect(ghRawMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('exits 2 on a malformed --host (setGhHost TypeError → usage class)', () => {
    setGhHostMock.mockImplementationOnce(() => {
      throw new TypeError('--host must be a hostname');
    });
    (fetchDiffCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'QwenLM/qwen-code',
      out: OUT,
      host: 'bad host; rm -rf /',
    });
    expect(process.exitCode).toBe(2);
    expect(ghRawMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });
});

describe('fetch-diff — the scratch directory guard', () => {
  it('guards an --out under .qwen/tmp, and only there', () => {
    // Lightweight mode's first writer into `.qwen/tmp`: the shared entry
    // guard refuses a workspace-planted link before the diff lands.
    // 軽量モードで最初に `.qwen/tmp` へ出力する処理。
    // 差分を書き込む前に、共通の入口検査でワークスペースに置かれたリンクを拒否する。
    ghRawMock.mockReturnValue('d');
    ensureReviewTmpDirMock.mockClear();
    writeFileSyncMock.mockClear();
    ensureReviewTmpDirMock.mockImplementationOnce(() => {
      throw new Error('fetch-diff: .qwen/tmp is a symbolic link');
    });
    expect(() =>
      runFetchDiff({
        prNumber: 1,
        repo: 'QwenLM/qwen-code',
        out: join('.qwen', 'tmp', 'qwen-review-pr-1-diff.txt'),
      }),
    ).toThrow(/symbolic link/);
    expect(ensureReviewTmpDirMock).toHaveBeenCalledWith('fetch-diff');
    // …and the refusal came BEFORE the write, or the guard is decoration.
    // 検査が実際に保護として機能するには、拒否が書き込みより前でなければならない。
    expect(writeFileSyncMock).not.toHaveBeenCalled();
    // The scratch directory ITSELF is equal to the guard's path, not under
    // it, and still has to reach the guard. (The write that follows would
    // then die EISDIR — this pins which paths are GUARDED, not which are
    // usable.)
    // 作業用ディレクトリ自体は検査対象パスの下ではなく同じパスだが、これも検査に通す必要がある。
    // その後の書き込みは EISDIR になる。
    // ここで確かめるのは、利用可能なパスではなく、どのパスを検査するかという点。
    ensureReviewTmpDirMock.mockClear();
    runFetchDiff({
      prNumber: 1,
      repo: 'QwenLM/qwen-code',
      out: join('.qwen', 'tmp'),
    });
    expect(ensureReviewTmpDirMock).toHaveBeenCalledWith('fetch-diff');
    ensureReviewTmpDirMock.mockClear();
    runFetchDiff({ prNumber: 1, repo: 'QwenLM/qwen-code', out: OUT });
    expect(ensureReviewTmpDirMock).not.toHaveBeenCalled();
  });
});
