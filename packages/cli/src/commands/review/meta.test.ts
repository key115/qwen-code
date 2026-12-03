/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: meta.ts（`qwen review meta` サブコマンド）の単体テスト。
// meta は /review スキルが PR 番号だけを受け取ったときに owner/repo・ホスト・PR の先端 SHA・Web URL を JSON で返す。
// 主な検証観点:
//   1. runMeta(): cwd のクローンからのリポジトリ検出（フォークなら親リポジトリへ）、ホストの決定と優先順位
//      （--host フラグ > 環境変数 GH_HOST > URL から検出したホスト）、gh 呼び出しの順序。
//   2. GitHub 以外（Aone）のプラットフォームでのホスト必須チェック。
//   3. metaCommand.handler: 終了コードの分類（2=引数の誤り / 1=gh などの実行時失敗）と標準出力への JSON 出力。
// 実際の gh CLI やネットワークは使わず、gh() 呼び出しをモックして固定の JSON 文字列を返させる。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock() のファクトリーはファイル先頭へ巻き上げ（hoist）られ、import より先に実行される。
// そのためファクトリー内から参照するモック関数は vi.hoisted() で同じく先に作っておく必要がある
// （通常の const だと「初期化前に参照」エラーになる）。
// ghMock: gh CLI 呼び出し / ensureAuthenticatedMock: 認証確認 / setGhHostMock: gh の接続先ホスト設定 /
// writeStdoutLineMock: 標準出力への 1 行出力（結果 JSON の検証に使う）。

const { ghMock, ensureAuthenticatedMock, setGhHostMock, writeStdoutLineMock } =
  vi.hoisted(() => ({
    ghMock: vi.fn(),
    ensureAuthenticatedMock: vi.fn(),
    setGhHostMock: vi.fn(),
    writeStdoutLineMock: vi.fn(),
  }));

// Steers ONLY the platform kind; 'github' (the default) delegates to the
// real registry so every pre-existing test keeps its real detection path.
// テストで制御するのはプラットフォーム種別だけ。
// 既定の 'github' では実際のレジストリへ委ね、既存のすべてのテストが実物の検出経路を使う。
const { readerKindMock, aoneAuthMock, aoneResolveRepoMock } = vi.hoisted(
  () => ({
    readerKindMock: vi.fn((): 'github' | 'aone' => 'github'),
    aoneAuthMock: vi.fn(),
    aoneResolveRepoMock: vi.fn(() => ({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
    })),
  }),
);

// 【補足】lib/gh.js は部分モック。importOriginal() で実物を読み込み `...actual` で展開したうえで、
// 外部プロセスを起動する関数（gh / ensureAuthenticated / setGhHost）だけを差し替える。
// resolveGhHost や HOSTNAME_RE などの純粋なロジックは実物のまま使われる。
vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    gh: ghMock,
    ensureAuthenticated: ensureAuthenticatedMock,
    setGhHost: setGhHostMock,
  };
});

// 【補足】プラットフォームのレジストリも部分モック。readerKindMock() が 'aone' を返すときだけ
// 偽の Aone リーダー（固定の headSha / webUrl を返すオブジェクト）を返し、それ以外は実物の getPlatformReader() に任せる。
vi.mock('./lib/platform/registry.js', async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import('./lib/platform/registry.js');
  return {
    ...actual,
    getPlatformReader: (
      hint?: Parameters<typeof actual.getPlatformReader>[0],
    ) =>
      readerKindMock() === 'aone'
        ? {
            kind: 'aone' as const,
            ensureAuthenticated: aoneAuthMock,
            resolveRepo: () => aoneResolveRepoMock(),
            getPrMeta: (n: number) => ({
              number: n,
              headSha: 'sha-aone',
              webUrl: 'https://code.alibaba-inc.com/g/p/codereview/' + n,
            }),
            getClosingIssues: () => [],
            getIssue: () => {
              throw new Error('not used');
            },
            fetchDiff: () => '',
            getCommentBody: () => '',
            fetchHeadRefSpec: (n: number) => `refs/merge-requests/${n}/head`,
            getFetchMeta: () => {
              throw new Error('not used');
            },
          }
        : actual.getPlatformReader(hint),
  };
});

// 【補足】標準出力・標準エラー出力の書き込みをモックし、テスト出力を汚さずに出力内容を検証できるようにする。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: writeStdoutLineMock,
  writeStderrLineSafe: vi.fn(),
}));

import { metaCommand, runMeta } from './meta.js';

// GH_HOST leaks into these tests from the operator environment otherwise —
// resolveGhHost is the real function (the mock factory spreads `...actual`),
// so save/delete/restore it per test, the directory's established pattern.
// resolveGhHost は実物（モックのファクトリーで `...actual` を展開）なので、運用者環境の GH_HOST がテストに影響し得る。
// このディレクトリの既存の方法に合わせ、各テストで保存、削除、復元する。
let savedGhHost: string | undefined;

function saveAndClearGhHost(): void {
  savedGhHost = process.env['GH_HOST'];
  delete process.env['GH_HOST'];
}

function restoreGhHost(): void {
  if (savedGhHost === undefined) {
    delete process.env['GH_HOST'];
  } else {
    process.env['GH_HOST'] = savedGhHost;
  }
}

// 【補足】runMeta() はコマンドの中核ロジック（引数→MetaResult）。終了コードや出力は扱わない。
describe('runMeta', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureAuthenticatedMock.mockReturnValue(undefined);
    saveAndClearGhHost();
  });

  afterEach(restoreGhHost);

  // 【補足】--repo 無しなら `gh repo view --json owner,name,url,parent` で cwd のリポジトリを解決し、
  // ホストは URL（https://github.com/...）から取り出すことを確認する。
  it('resolves the cwd repository (upstream in a fork clone) with host from the URL', () => {
    ghMock.mockReturnValue(
      '{"owner":{"login":"QwenLM"},"name":"qwen-code","url":"https://github.com/QwenLM/qwen-code"}',
    );
    const result = runMeta({});
    expect(ghMock).toHaveBeenCalledWith(
      'repo',
      'view',
      '--json',
      'owner,name,url,parent',
    );
    expect(result).toEqual({
      platform: 'github',
      host: 'github.com',
      ownerRepo: 'QwenLM/qwen-code',
    });
  });

  it('resolves a fork clone to its PARENT, where the PR actually lives', () => {
    // gh's default-repo preference is a remote literally named `upstream`, not
    // an API fork check — an origin-only fork clone resolves to the fork.
    // resolveRepo fetches `parent` and prefers it, so a bare PR number never
    // targets a fork's same-numbered PR.
    // gh's `parent` field carries id/name/owner only — NO url (real gh
    // shape). resolveRepo reads the host from the repo's own url, never
    // parent.url.
    // gh が既定リポジトリを選ぶ際に優先するのは、文字どおり `upstream` という名前のリモートであり、API でフォークを判定するわけではない。
    // origin しかないフォークのクローンはフォーク先に解決されるため、resolveRepo が `parent` を取得して優先し、PR 番号だけでフォーク側の同番号の PR を選ばないようにする。
    // 実際の gh の `parent` にあるのは id、name、owner だけで URL はない。
    // ホストはリポジトリ自身の URL から取得する。
    ghMock.mockReturnValue(
      '{"owner":{"login":"contributor"},"name":"qwen-code","url":"https://github.com/contributor/qwen-code","parent":{"owner":{"login":"QwenLM"},"name":"qwen-code"}}',
    );
    const result = runMeta({});
    expect(result.ownerRepo).toBe('QwenLM/qwen-code');
    expect(result.host).toBe('github.com');
  });

  // 【補足】GitHub Enterprise などでポート付き URL の場合、ホストにポート番号を残す（落とすと別ホスト扱いになる）。
  it('keeps an explicit port in the derived host', () => {
    ghMock.mockReturnValue(
      '{"owner":{"login":"o"},"name":"r","url":"https://ghe.example.com:8443/o/r"}',
    );
    expect(runMeta({}).host).toBe('ghe.example.com:8443');
  });

  // 【補足】mock.invocationCallOrder は Vitest がモック呼び出しごとに振る通し番号。
  // これを比較して「認証確認 → リポジトリ検出 → ホスト設定 → PR 取得」の順序を検証する。
  // 順序が崩れると、PR の問い合わせが誤ったホスト（既定の github.com）へ送られてしまう。
  it('aligns gh routing with the discovered host before the PR call', () => {
    ghMock
      .mockReturnValueOnce(
        '{"owner":{"login":"o"},"name":"r","url":"https://ghe.example.com/o/r"}',
      )
      .mockReturnValueOnce('{"headRefOid":"abc","url":"u"}');
    runMeta({ prNumber: 1 });
    // The discovered host is applied as routing (the handler's flag/env
    // would win if set — neither is set here).
    // 検出したホストを gh のルーティングに反映する。
    // フラグまたは環境変数を指定した場合はそちらが優先されるが、このケースではどちらもない。
    expect(setGhHostMock).toHaveBeenLastCalledWith('ghe.example.com');
    const authOrder = ensureAuthenticatedMock.mock.invocationCallOrder[0];
    const repoViewOrder = ghMock.mock.invocationCallOrder[0];
    const hostOrder = setGhHostMock.mock.invocationCallOrder[0];
    const prViewOrder = ghMock.mock.invocationCallOrder[1];
    expect(authOrder).toBeLessThan(repoViewOrder);
    expect(authOrder).toBeLessThan(prViewOrder);
    expect(hostOrder).toBeLessThan(prViewOrder);
  });

  it('an explicit --host flag wins over the discovered host in the cwd branch', () => {
    ghMock
      .mockReturnValueOnce(
        '{"owner":{"login":"o"},"name":"r","url":"https://github.com/o/r"}',
      )
      .mockReturnValueOnce('{"headRefOid":"abc","url":"u"}');
    runMeta({ prNumber: 1, host: 'ghe.example.com' });
    // A dropped args.host here would route the PR call at the discovered
    // github.com instead — the operator's Enterprise host silently ignored.
    // ここで args.host を渡し忘れると、PR の問い合わせが検出済みの github.com に送られ、運用者が指定した Enterprise ホストが黙って無視される。
    expect(setGhHostMock).toHaveBeenLastCalledWith('ghe.example.com');
  });

  it('an operator-exported GH_HOST keeps precedence over the discovered host', () => {
    process.env['GH_HOST'] = 'ghe.example.com';
    ghMock.mockReturnValue(
      '{"owner":{"login":"o"},"name":"r","url":"https://other.example.com/o/r"}',
    );
    const result = runMeta({});
    expect(setGhHostMock).toHaveBeenLastCalledWith('ghe.example.com');
    // The label stays the discovered URL host — the routing won, not the URL.
    // 表示するラベルは検出した URL のホストのまま。
    // 優先されたのはルーティング先であって URL 自体ではない。
    expect(result.host).toBe('other.example.com');
  });

  it('explicit-branch: an unroutable GH_HOST env value throws naming the env (exit-1 class)', () => {
    // resolveGhHost reads the env too and never validates; the explicit-repo
    // branch must gate the emitted host with HOSTNAME_RE, else a
    // gh-tolerated underscore alias is emitted and dies downstream when
    // welded back as --host. A plain Error (not TypeError) keeps the
    // environmental exit-1 class.
    // resolveGhHost は環境変数も読むが妥当性を確認しない。
    // リポジトリを明示する分岐では、出力するホストを HOSTNAME_RE で検査する必要がある。
    // そうしないと gh が許容するアンダースコア付きの別名が出力され、後で --host に戻したときに拒否される。
    // これは環境に起因する終了コード 1 のため、TypeError ではなく通常の Error を使う。
    process.env['GH_HOST'] = 'my_ghe';
    ghMock.mockReturnValue('{"headRefOid":"abc","url":"u"}');
    expect(() => runMeta({ prNumber: 1, repo: 'o/r' })).toThrow(
      /GH_HOST environment.*my_ghe/,
    );
    expect(() => runMeta({ prNumber: 1, repo: 'o/r' })).not.toThrow(TypeError);
  });

  // 【補足】PR 番号を渡すと `gh pr view <番号> --repo ... --json headRefOid,url` を呼び、
  // 結果に headSha（PR の先端コミット）と webUrl が加わることを確認する。
  it('adds headSha and webUrl when a PR number is given', () => {
    ghMock.mockReturnValue(
      '{"headRefOid":"2d71a0f851c8c18462cc85b60d90973e132274d8","url":"https://github.com/QwenLM/qwen-code/pull/8981"}',
    );
    const result = runMeta({ prNumber: 8981, repo: 'QwenLM/qwen-code' });
    expect(ghMock).toHaveBeenCalledWith(
      'pr',
      'view',
      '8981',
      '--repo',
      'QwenLM/qwen-code',
      '--json',
      'headRefOid,url',
    );
    expect(result.headSha).toBe('2d71a0f851c8c18462cc85b60d90973e132274d8');
    expect(result.webUrl).toBe('https://github.com/QwenLM/qwen-code/pull/8981');
    expect(result.host).toBe('github.com');
  });

  // 【補足】--host を明示すればそれをホストとして表示する。空文字の --host は未指定扱いで既定の github.com になる。
  it('labels an explicit --host (port survives), and an empty flag falls through', () => {
    ghMock.mockReturnValue('{"headRefOid":"abc","url":"u"}');
    expect(
      runMeta({ prNumber: 1, repo: 'o/r', host: 'ghe.example.com:8443' }).host,
    ).toBe('ghe.example.com:8443');
    expect(runMeta({ prNumber: 1, repo: 'o/r', host: '' }).host).toBe(
      'github.com',
    );
  });

  // 【補足】--repo 明示時はホストを検出できないので、環境変数 GH_HOST を引き継いでホストとする（仕様どおり）。
  it('labels the env GH_HOST for an explicit --repo (the documented inherit)', () => {
    process.env['GH_HOST'] = 'ghe.example.com';
    ghMock.mockReturnValue('{"headRefOid":"abc","url":"u"}');
    expect(runMeta({ prNumber: 1, repo: 'o/r' }).host).toBe('ghe.example.com');
  });

  // 【補足】`../escape` や `o/r/extra` のような不正な owner/repo は gh を呼ぶ前に TypeError で拒否する。
  // TypeError は呼び出し側（handler）で「引数の誤り = exit 2」に分類される。
  it('rejects a malformed --repo before any gh call, with or without a number', () => {
    expect(() => runMeta({ prNumber: 1, repo: '../escape' })).toThrow(
      TypeError,
    );
    expect(() => runMeta({ repo: 'o/r/extra' })).toThrow(TypeError);
    expect(ghMock).not.toHaveBeenCalled();
  });

  // 【補足】Aone（GitHub 以外の社内コードホスト）では既定ホストが無いため、--repo を明示するなら --host も必須。
  // beforeEach/afterEach でプラットフォーム判定のモックを 'aone' に切り替え、終了後に 'github' へ戻す。
  describe('no-default-host guard on a non-GitHub platform', () => {
    beforeEach(() => {
      readerKindMock.mockReturnValue('aone');
    });

    afterEach(() => {
      readerKindMock.mockReturnValue('github');
    });

    it('throws a usage error when --repo is given without --host', () => {
      expect(() => runMeta({ prNumber: 1, repo: 'g/p' })).toThrow(
        /--repo on a aone target needs --host/,
      );
      expect(() => runMeta({ prNumber: 1, repo: 'g/p' })).toThrow(TypeError);
    });

    it('an operator-exported GH_HOST does NOT bypass the guard', () => {
      // The gate is the FLAG, not the resolved value: resolveGhHost
      // inherits GH_HOST, and a standard GHE export beside an Aone target
      // must not emit `platform: 'aone'` beside a non-Aone host.
      // 確認対象は解決済みの値ではなく、フラグが指定されたかどうか。
      // resolveGhHost は GH_HOST を継承するが、Aone の対象が GHE 用の環境変数と併存しても、Aone 以外のホストと `platform: 'aone'` を組み合わせた結果を返してはならない。
      process.env['GH_HOST'] = 'ghe.example.com';
      expect(() => runMeta({ prNumber: 1, repo: 'g/p' })).toThrow(
        /--repo on a aone target needs --host/,
      );
    });

    it('an EMPTY-STRING --host is a missing flag (env must not bypass)', () => {
      // resolveGhHost treats '' as unset and falls through to GH_HOST; the
      // guard must treat it like an omitted flag, not a provided host.
      // resolveGhHost は空文字列を未指定と扱って GH_HOST にフォールバックする。
      // 検査側も、ホストが明示されたとは見なさない。
      process.env['GH_HOST'] = 'ghe.example.com';
      expect(() => runMeta({ prNumber: 1, repo: 'g/p', host: '' })).toThrow(
        /--repo on a aone target needs --host/,
      );
    });

    // 【補足】引数の誤りは認証確認より先に検出する。認証し直しても直らない誤りで認証を求めると利用者を混乱させるため。
    it('fires before the auth gate — `a1 auth login` cannot fix the invocation', () => {
      expect(() => runMeta({ prNumber: 1, repo: 'g/p' })).toThrow(TypeError);
      expect(aoneAuthMock).not.toHaveBeenCalled();
    });

    // 【補足】正しく --host を付けた場合は、偽 Aone リーダーの値がそのまま MetaResult になる（正常系）。
    it('succeeds with an explicit Aone --host', () => {
      const result = runMeta({
        prNumber: 7,
        repo: 'g/p',
        host: 'gitlab.alibaba-inc.com',
      });
      expect(result).toEqual({
        platform: 'aone',
        host: 'gitlab.alibaba-inc.com',
        ownerRepo: 'g/p',
        number: 7,
        headSha: 'sha-aone',
        webUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
      });
      expect(aoneAuthMock).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】--repo 無し（cwd のクローンから検出）で Aone の場合の振る舞い。
  describe('discovery branch (no --repo) on a non-GitHub platform', () => {
    beforeEach(() => {
      readerKindMock.mockReturnValue('aone');
    });

    afterEach(() => {
      readerKindMock.mockReturnValue('github');
    });

    it('an ambient GH_HOST does NOT veto a valid Aone discovery', () => {
      // The Aone reader never routes a gh call, so an operator's standard
      // GHE export beside an Aone-origin clone must not override the
      // discovered host — before the fix, HOSTNAME_RE vetoed the valid
      // invocation at the underscore env value.
      // Aone の読み取り処理は gh を起動しないので、Aone のクローンに運用者の通常の GHE 環境設定があるだけで、検出したホストを変更してはいけない。
      // 修正前はアンダースコアのある環境値で HOSTNAME_RE が失敗し、正規の呼び出しまで拒否していた。
      process.env['GH_HOST'] = 'ghe_internal';
      const result = runMeta({ prNumber: 7 });
      expect(result.platform).toBe('aone');
      expect(result.host).toBe('gitlab.alibaba-inc.com');
      expect(result.ownerRepo).toBe('maxcompute/odps_src');
    });

    it('an explicit --host still steers routing on discovery', () => {
      // The reported host stays the discovered one; the flag routes the gh
      // surface (the discovery branch's documented precedence).
      // 表示するホストは検出したものを用い、フラグは gh の通信経路を選ぶ。
      // これは検出する分岐が定める優先順。
      const result = runMeta({ prNumber: 7, host: 'code.alibaba-inc.com' });
      expect(result.host).toBe('gitlab.alibaba-inc.com');
      expect(setGhHostMock).toHaveBeenCalledWith('code.alibaba-inc.com');
    });
  });
});

// 【補足】yargs のコマンドハンドラー部分のテスト。runMeta() を呼び、結果を JSON 1 行で出力し、
// 例外の種類に応じて process.exitCode を設定する（TypeError → 2、それ以外 → 1）。
// ハンドラーは yargs の引数オブジェクト（_ と $0 を含む）を受け取るので、テストでは同じ形のオブジェクトを直接渡す。
describe('metaCommand handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureAuthenticatedMock.mockReturnValue(undefined);
    process.exitCode = undefined;
    saveAndClearGhHost();
  });

  afterEach(restoreGhHost);

  it('exits 2 on a non-positive or non-integer PR number without calling gh', () => {
    (metaCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 0,
    });
    expect(process.exitCode).toBe(2);
    // Reset so the second assertion verifies the guard assigns the code,
    // not that it rides the first invocation's residue. A non-integer must
    // also be rejected (yargs coerces 'abc' to NaN; NaN <= 0 is false).
    // 二回目の検証で前の呼び出しの終了コードを誤って観測せず、検査自身が設定したコードを確認できるようリセットする。
    // 整数でない入力も拒否する。
    // yargs は 'abc' を NaN に変換し、NaN <= 0 は false になる。
    process.exitCode = undefined;
    (metaCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1.5,
    });
    expect(process.exitCode).toBe(2);
    expect(ghMock).not.toHaveBeenCalled();
  });

  it('exits 2 on a malformed --repo (usage error, not a fetch failure)', () => {
    (metaCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: '../escape',
    });
    expect(process.exitCode).toBe(2);
    expect(ghMock).not.toHaveBeenCalled();
    // The usage error must preempt the auth gate — `gh auth login` can
    // never repair the invocation.
    // 引数の誤りは認証確認より先に報告する。
    // `gh auth login` を実行しても引数の誤りは解消しない。
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  // 【補足】setGhHost が不正なホスト名で TypeError を投げた場合も exit 2 になり、gh も認証確認も呼ばれないこと。
  // 'bad host; rm -rf /' のようなシェル注入めいた値が外部コマンドに渡らないことの確認でもある。
  it('exits 2 on a malformed --host (setGhHost TypeError → usage class)', () => {
    setGhHostMock.mockImplementationOnce(() => {
      throw new TypeError('--host must be a hostname');
    });
    (metaCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'o/r',
      host: 'bad host; rm -rf /',
    });
    expect(process.exitCode).toBe(2);
    expect(ghMock).not.toHaveBeenCalled();
    expect(ensureAuthenticatedMock).not.toHaveBeenCalled();
  });

  it('threads --host to setGhHost before the first gh call', () => {
    ghMock.mockReturnValue('{"headRefOid":"abc","url":"u"}');
    (metaCommand.handler as (a: unknown) => void)({
      _: [],
      $0: 'qwen',
      pr_number: 1,
      repo: 'o/r',
      host: 'ghe.example.com',
    });
    expect(setGhHostMock).toHaveBeenCalledWith('ghe.example.com');
    const ghOrder = ghMock.mock.invocationCallOrder[0];
    const authOrder = ensureAuthenticatedMock.mock.invocationCallOrder[0];
    const hostOrder = setGhHostMock.mock.invocationCallOrder[0];
    // ensureAuthenticated spawns the first real gh process (`gh auth
    // status`), so the ordering must hold against it too, not just the
    // data call.
    // ensureAuthenticated が最初の実際の gh プロセス（`gh auth status`）を起動する。
    // データの取得だけでなく、その起動に対しても呼び出し順を確認する。
    expect(hostOrder).toBeLessThan(Math.min(authOrder, ghOrder));
    expect(authOrder).toBeLessThan(ghOrder);
  });

  // 【補足】成功時は exitCode を設定せず（= 0）、結果を 1 行の JSON として標準出力へ書くこと。
  // スキル側はこの 1 行を JSON.parse する前提なので、形式が崩れると後続の手順が壊れる。
  it('prints the result as one JSON object', () => {
    ghMock.mockReturnValue(
      '{"owner":{"login":"QwenLM"},"name":"qwen-code","url":"https://github.com/QwenLM/qwen-code"}',
    );
    (metaCommand.handler as (a: unknown) => void)({ _: [], $0: 'qwen' });
    expect(process.exitCode).toBeUndefined();
    expect(setGhHostMock).toHaveBeenCalledWith(undefined);
    expect(writeStdoutLineMock).toHaveBeenCalledWith(
      '{"platform":"github","host":"github.com","ownerRepo":"QwenLM/qwen-code"}',
    );
  });

  // 【補足】gh の失敗（リポジトリ外で実行した等）は環境起因として exit 1、標準出力には何も書かない。
  it('exits 1 when gh fails', () => {
    ghMock.mockImplementation(() => {
      throw new Error('not a git repository');
    });
    (metaCommand.handler as (a: unknown) => void)({ _: [], $0: 'qwen' });
    expect(process.exitCode).toBe(1);
    expect(writeStdoutLineMock).not.toHaveBeenCalled();
  });
});
