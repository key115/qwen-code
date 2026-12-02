/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: comment-body.ts（`qwen review comment-body` サブコマンド）の単体テスト。
// 検証対象は 2 つ:
//   1) runCommentBody(): コメント種別（inline / issue / review）ごとに正しい API 経路を叩くか、
//      本文をバイト単位でそのまま返すか（末尾改行を足さない）、`--out` 指定時にファイルへ書くか。
//   2) commentBodyCommand.handler: 終了コードの約束（2 = 引数の誤り、1 = 取得失敗）と、
//      `--host` 設定 → 認証確認 → データ取得 という呼び出し順序が守られるか。
// gh（GitHub CLI）呼び出し・ファイル書き込み・標準出力はすべてモックし、実ネットワークや実ディスクには触れない。
// pr-context.ts が長い本文を省略したとき、モデルはこのコマンドで全文を取り直すため、本文の改変は
// レビュー結果の誤りに直結する。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname, resolve } from 'node:path';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される。vi.mock() はファイル先頭へ
// 巻き上げ（hoist）られて import より先に実行されるため、ファクトリ内で参照するモック関数は
// vi.hoisted() で用意しておく必要がある（AGENTS.md の「Test gotchas」参照）。
const {
  ghApiMock,
  ensureAuthenticatedMock,
  setGhHostMock,
  writeStdoutLineMock,
  writeStderrLineSafeMock,
  writeFileSyncMock,
  mkdirSyncMock,
} = vi.hoisted(() => ({
  ghApiMock: vi.fn(),
  ensureAuthenticatedMock: vi.fn(),
  setGhHostMock: vi.fn(),
  writeStdoutLineMock: vi.fn(),
  writeStderrLineSafeMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
}));

// 【補足】lib/gh.js は importOriginal() で本物を読み込んだうえで、API 呼び出し（ghApi）と認証・ホスト設定
// だけを差し替える部分モック。isOwnerRepo などの純粋関数は本物のまま使い、`--repo` 検証も実装どおりに動く。
vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    // getCommentBody reads `.body` off the JSON-parsed response (the ghApi
    // seam) — NOT a `--jq` raw-text fetch, which appends a trailing newline.
    // getCommentBody は ghApi が返した JSON を解析して `.body` を読む。
    // 末尾に改行を追加する `--jq` の生テキスト出力は使わない。
    ghApi: ghApiMock,
    ensureAuthenticated: ensureAuthenticatedMock,
    setGhHost: setGhHostMock,
  };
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
  writeStderrLineSafe: writeStderrLineSafeMock,
}));

import { commentBodyCommand, runCommentBody } from './comment-body.js';

// 【補足】runCommentBody() を直接呼び、API 経路の組み立て・本文の受け渡し・`--out` 書き込みを検証する。
describe('runCommentBody', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureAuthenticatedMock.mockReturnValue(undefined);
  });

  it('fetches an inline comment body from the parsed JSON (no --jq newline)', () => {
    ghApiMock.mockReturnValue({ body: '**[Suggestion]** the inline body' });
    const { body } = runCommentBody({
      id: 3773970278,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
    });
    expect(ghApiMock).toHaveBeenCalledWith(
      'repos/QwenLM/qwen-code/pulls/comments/3773970278',
    );
    expect(body).toBe('**[Suggestion]** the inline body');
  });

  it('keeps both edges exactly — leading indent AND no invented trailing newline', () => {
    // A leading indent puts a pasted log inside its code block; a body that
    // does not end in '\n' must not gain one (the --jq form appended it).
    // 行頭のインデントは貼り付けたログをコードブロックに入れるために必要。
    // 末尾に改行のない本文には改行を足さない。
    // 以前の --jq 形式では改行が追加されていた。
    ghApiMock.mockReturnValue({ body: '    indented first line\nrest' });
    const { body } = runCommentBody({
      id: 1,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
    });
    expect(body).toBe('    indented first line\nrest');
  });

  // 【補足】GitHub は本文が空のコメントで body: null を返すことがある。null をそのまま返すと
  // 呼び出し側の文字列処理が壊れるため、空文字に正規化されることを確認する。
  it('returns an empty string for a null body', () => {
    ghApiMock.mockReturnValue({ body: null });
    expect(
      runCommentBody({ id: 1, kind: 'inline', repo: 'QwenLM/qwen-code' }).body,
    ).toBe('');
  });

  it('fetches an issue comment body', () => {
    ghApiMock.mockReturnValue({ body: 'the issue body' });
    runCommentBody({
      id: 5277891862,
      kind: 'issue',
      repo: 'QwenLM/qwen-code',
    });
    expect(ghApiMock).toHaveBeenCalledWith(
      'repos/QwenLM/qwen-code/issues/comments/5277891862',
    );
  });

  // 【補足】issue コメントは `issues/comments/<id>`、行内コメントは `pulls/comments/<id>` と、
  // 種別ごとに API のコレクションが異なる。kind の取り違えで 404 にならないことを経路で確認する。
  // 下のテストは review 本文が PR 番号付きの経路（`pulls/<pr>/reviews/<id>`）でしか取れないため、
  // prNumber が無ければ TypeError（= 終了コード 2 に相当）で拒否することを検証する。
  it('addresses review bodies per-PR and refuses without one', () => {
    expect(() =>
      runCommentBody({ id: 1, kind: 'review', repo: 'QwenLM/qwen-code' }),
    ).toThrow(TypeError);
    ghApiMock.mockReturnValue({ body: 'review body' });
    runCommentBody({
      id: 99,
      kind: 'review',
      repo: 'QwenLM/qwen-code',
      prNumber: 9073,
    });
    expect(ghApiMock).toHaveBeenCalledWith(
      'repos/QwenLM/qwen-code/pulls/9073/reviews/99',
    );
  });

  it('writes --out instead of returning the body inline', () => {
    ghApiMock.mockReturnValue({ body: 'long tail' });
    const result = runCommentBody({
      id: 1,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
      out: '/tmp/body.md',
    });
    // resolve()d on both sides: a literal '/tmp/...' fails on Windows.
    // 比較の両側で resolve() する。
    // '/tmp/...' の文字列をそのまま使うと Windows で失敗する。
    expect(mkdirSyncMock).toHaveBeenCalledWith(
      dirname(resolve('/tmp/body.md')),
      { recursive: true },
    );
    expect(writeFileSyncMock).toHaveBeenCalledWith(
      resolve('/tmp/body.md'),
      'long tail',
    );
    expect(result.outPath).toBe(resolve('/tmp/body.md'));
  });
});

// 【補足】yargs の handler を argv 相当のオブジェクトで直接呼び、終了コード（process.exitCode）と
// 出力先、gh 呼び出しの有無・順序を検証する。handler は process.exit() を呼ばず exitCode を設定するだけなので、
// 各テストの前に process.exitCode を undefined に戻して前のテストの値が残らないようにしている。
describe('commentBodyCommand handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureAuthenticatedMock.mockReturnValue(undefined);
    process.exitCode = undefined;
  });

  it('prints the body byte-exact on stdout (no invented trailing newline)', () => {
    // The stdout path uses process.stdout.write, not writeStdoutLine — a body
    // without a trailing newline must not gain one (an empty body would
    // otherwise print exactly '\n').
    // 標準出力には writeStdoutLine ではなく process.stdout.write を使う。
    // 元の本文にない末尾改行を加えないため。
    // 行単位の出力では、本文が空でも改行一文字を出力してしまう。
    ghApiMock.mockReturnValue({ body: 'the body' });
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      (commentBodyCommand.handler as (a: unknown) => void)({
        _: [],
        $0: 'qwen',
        id: 5,
        kind: 'inline',
        repo: 'QwenLM/qwen-code',
      });
      expect(stdoutSpy).toHaveBeenCalledWith('the body');
      expect(setGhHostMock).toHaveBeenCalledWith(undefined);
      // And never the newline-appending line writer for the body.
      // 本文に改行を付け足す行単位の出力関数を使わないことも確認する。
      expect(writeStdoutLineMock).not.toHaveBeenCalledWith('the body');
      expect(process.exitCode).toBeUndefined();
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  // 【補足】GitHub Enterprise 対応の検証。`--host` が最初の gh 呼び出しより前に設定されないと、
  // 認証確認やデータ取得が github.com 側に向かってしまう。invocationCallOrder（vitest がモック呼び出しに
  // 振る全体通し番号）を比べて、呼び出し順そのものを確かめている。
  it('threads --host to setGhHost before the first gh call', () => {
    ghApiMock.mockReturnValue({ body: 'the body' });
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
      host: 'ghe.example.com',
    });
    expect(setGhHostMock).toHaveBeenCalledWith('ghe.example.com');
    const ghOrder = ghApiMock.mock.invocationCallOrder[0];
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

  it('exits 2 for --kind review without --pr', () => {
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'review',
      repo: 'QwenLM/qwen-code',
    });
    expect(process.exitCode).toBe(2);
    expect(ghApiMock).not.toHaveBeenCalled();
    // The usage error must preempt the auth check — on an unauthenticated
    // machine "log in" can never fix a missing --pr.
    // 引数の誤りを認証確認より先に報告する。
    // 未ログインの環境でも、ログインして --pr の指定忘れが直るわけではない。
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('threads --pr through to the review-body fetch on the success path', () => {
    ghApiMock.mockReturnValue({ body: 'review body' });
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 99,
      kind: 'review',
      repo: 'QwenLM/qwen-code',
      pr: 9073,
    });
    expect(ghApiMock).toHaveBeenCalledWith(
      'repos/QwenLM/qwen-code/pulls/9073/reviews/99',
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 2 on a non-positive id or --pr, without calling gh or auth', () => {
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 0,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
    });
    expect(process.exitCode).toBe(2);
    // Reset so the second assertion verifies the guard assigns the code,
    // not that it rides the first invocation's residue.
    // 二度目の検証で、前の呼び出しが残した終了コードではなく、検査自身が設定した値を確認できるようリセットする。
    process.exitCode = undefined;
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'review',
      repo: 'QwenLM/qwen-code',
      pr: -3,
    });
    expect(process.exitCode).toBe(2);
    expect(ghApiMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('exits 2 on a fractional id or --pr — the isInteger half of the guard (#9194)', () => {
    // The non-positive cases above exercise `<= 0`; the `Number.isInteger`
    // half used to be untested, so a guard that only checked positivity
    // would ship green and let `1.5` reach the gh call.
    // 上の正でない値のケースが確かめるのは `<= 0` の部分。
    // `Number.isInteger` が未検証では、正かどうかだけを調べる変更がテストを通り、`1.5` が gh に渡ってしまう。
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 1.5,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
    });
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'review',
      repo: 'QwenLM/qwen-code',
      pr: 9073.25,
    });
    expect(process.exitCode).toBe(2);
    expect(ghApiMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  // 【補足】ここから下の「exits 2」系テストは、いずれも引数の誤りを取得・認証の前に検出し、
  // 終了コード 2（呼び出し方を直せ、という合図）を返すことを検証する。空や空白だけの `--out` は
  // cwd に解決されてしまうため、取得後に失敗する前に弾く必要がある。
  it('exits 2 on an empty --out (classified before any fetch)', () => {
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
      out: '',
    });
    expect(process.exitCode).toBe(2);
    expect(ghApiMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('exits 2 on a whitespace-only --out', () => {
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
      out: ' ',
    });
    expect(process.exitCode).toBe(2);
    expect(ghApiMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  // 【補足】`--host` に空白やシェル記号を含む値（コマンド注入を思わせる入力）が来た場合、setGhHost が投げる
  // TypeError を handler が「引数の誤り」として終了コード 2 に分類し、gh を一切呼ばないことを確認する。
  it('exits 2 on a malformed --host (setGhHost TypeError → usage class)', () => {
    setGhHostMock.mockImplementationOnce(() => {
      throw new TypeError('--host must be a hostname');
    });
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
      host: 'bad host; rm -rf /',
    });
    expect(process.exitCode).toBe(2);
    expect(ghApiMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('exits 2 on a malformed --repo (usage error, not a fetch failure)', () => {
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'inline',
      repo: '../escape',
    });
    expect(process.exitCode).toBe(2);
    expect(ghApiMock).not.toHaveBeenCalled();
    // The usage error must preempt the auth gate — `gh auth login` can
    // never repair the invocation.
    // 引数の誤りは認証確認より先に報告する。
    // `gh auth login` を実行しても引数の誤りは解消しない。
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  // 【補足】`--out` 指定時は本文を標準出力に流さず、保存先パスと文字数だけの JSON を 1 行出力する。
  // 長い本文でモデルのコンテキストを圧迫しないための仕様。
  it('--out prints the JSON marker, not the raw body', () => {
    ghApiMock.mockReturnValue({ body: 'raw markdown body' });
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
      out: '/tmp/body.md',
    });
    expect(writeStdoutLineMock).toHaveBeenCalledWith(
      JSON.stringify({
        outPath: resolve('/tmp/body.md'),
        chars: 'raw markdown body'.length,
      }),
    );
    expect(writeStdoutLineMock).not.toHaveBeenCalledWith('raw markdown body');
    expect(process.exitCode).toBeUndefined();
  });

  // 【補足】TypeError 以外の実行時エラー（ここでは HTTP 404）は終了コード 1 になり、
  // エラー内容が標準エラー出力に書かれることを確認する（2 = 引数の誤り との区別）。
  it('exits 1 when the fetch fails', () => {
    ghApiMock.mockImplementation(() => {
      throw new Error('HTTP 404');
    });
    (commentBodyCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      id: 5,
      kind: 'inline',
      repo: 'QwenLM/qwen-code',
    });
    expect(process.exitCode).toBe(1);
    expect(writeStderrLineSafeMock).toHaveBeenCalled();
  });
});
