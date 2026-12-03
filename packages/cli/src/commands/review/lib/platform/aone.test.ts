/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: platform/aone.ts（Aone Code（Alibaba 社内のコードレビュー基盤）向けの
// ReviewPlatformReader 実装と書き込み処理）の単体テスト。aone.ts はプラットフォームとの通信を
// aone-client.ts の `a1` CLI 呼び出し（a1Json など）で、ローカルの Git 操作を ../git.js で行うので、
// その両方を vi.mock でモックし、a1 の応答（JSON）と git の出力を各テストで差し替えて検証する。
// 主な検証対象:
//   - parseRemoteUrl / resolveRepo: リモート URL の解析と、拒否メッセージに認証情報を漏らさないこと
//   - getCommentBody / getPrMeta / getFetchMeta / getReviewContext: a1 の応答の正規化（空白除去、解決済み
//     コメントとの和集合、エラーエンベロープ `a1.error/v1` の検出）
//   - fetchDiff: MR の差分取得で、危険なブランチ名・別リポジトリのクローンを拒否すること
//   - submitAoneReview: レビュー投稿（インライン → サマリー → 承認）の順序、途中失敗時の部分投稿報告、
//     先端（head）SHA のずれ検出、a1 の引数長上限による事前拒否
// 呼び出し元の例: commands/review/submit.ts（submitAoneReview）、presubmit.ts（getMrAuthorAndHead,
// getMrStatusChecks, listMrComments）、comment-status.ts（listMrComments, aoneWhoami）。

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られるため、そこで使うモック関数は
// vi.hoisted() で先に作っておく。a1Json* は aone-client.js の a1 CLI 呼び出し、git/gitRaw は ../git.js の
// Git 実行（gitRaw は Buffer を返すバイト忠実版）、ensureAuth は認証確認の差し替え。
const {
  a1JsonMock,
  a1JsonOnceMock,
  a1OnceMock,
  ensureAuthMock,
  gitMock,
  gitRawMock,
} = vi.hoisted(() => ({
  a1JsonMock: vi.fn(),
  a1JsonOnceMock: vi.fn(),
  a1OnceMock: vi.fn(),
  ensureAuthMock: vi.fn(),
  gitMock: vi.fn(),
  gitRawMock: vi.fn(),
}));

vi.mock('./aone-client.js', async (importOriginal) => {
  // The cause helper stays REAL: the composeUrl/resolveRepo catches must
  // run the transport's actual extraction, not a mocked re-implementation.
  // 原因を抽出するヘルパーは実物を使う。
  // composeUrl と resolveRepo の catch で通信層本来の抽出処理が動くことを確かめ、モックで再実装しない。
  const { execErrorCause } =
    await importOriginal<typeof import('./aone-client.js')>();
  return {
    a1Json: a1JsonMock,
    a1JsonOnce: a1JsonOnceMock,
    a1Once: a1OnceMock,
    a1: vi.fn(),
    ensureAoneAuthenticated: ensureAuthMock,
    execErrorCause,
  };
});

vi.mock('../git.js', () => ({
  git: gitMock,
  gitRaw: gitRawMock,
}));

import {
  AonePartialPostError,
  aoneAccountName,
  aoneReader,
  aoneWhoami,
  getMrAuthorAndHead,
  getMrStatusChecks,
  listMrComments,
  parseRemoteUrl,
  submitAoneReview,
} from './aone.js';
import { PINNED_DIFF_CONFIG, PINNED_DIFF_FLAGS } from '../diff-flags.js';

// 【補足】parseRemoteUrl() の堅牢化（hardening）。Git リモート URL には CI トークンなどの認証情報が
// 埋め込まれていることがあり、解析を誤ると (1) 認証情報が host/owner に紛れ込む、(2) 実際に git が接続する
// ホストと異なる座標を作り出す（fabricate）、という問題が起きる。解析できない形式は null（フェイルクローズ）。
describe('parseRemoteUrl hardening', () => {
  it('discards an explicit port instead of folding it into the path', () => {
    expect(
      parseRemoteUrl('https://gitlab.alibaba-inc.com:8443/solo'),
    ).toBeNull();
    expect(
      parseRemoteUrl('https://gitlab.alibaba-inc.com:8443/g/p.git'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'g',
      repo: 'p',
      groupPath: 'g/p',
    });
  });

  it('strips a query string / fragment (credential-bearing channel)', () => {
    expect(
      parseRemoteUrl('https://h.example/g/p?private_token=SECRET'),
    ).toEqual({ host: 'h.example', owner: 'g', repo: 'p', groupPath: 'g/p' });
    expect(parseRemoteUrl('https://h.example/g/p.git#frag')).toEqual({
      host: 'h.example',
      owner: 'g',
      repo: 'p',
      groupPath: 'g/p',
    });
  });

  it('strips TWO OR MORE trailing slashes after .git', () => {
    expect(parseRemoteUrl('https://h.example/g/p.git//')).toEqual({
      host: 'h.example',
      owner: 'g',
      repo: 'p',
      groupPath: 'g/p',
    });
  });

  it('consumes multi-@ userinfo whole (no cleartext residue)', () => {
    // Token-bearing CI origins arrive with several `@`; a single-chunk
    // match left the residue to fold into the parsed host or echo
    // unredacted into the refusal message.
    // 日本語
    // トークン付きの CI 用 origin は `@` を複数含んで届く。1 塊だけを照合する方式では残りがホストとして
    // 解析されるか、伏せ字にされないまま拒否メッセージに出力されていた。
    expect(
      parseRemoteUrl(
        'https://ci-user:SECRET1@SECRET2@code.alibaba-inc.com/g/p',
      ),
    ).toEqual({
      host: 'code.alibaba-inc.com',
      owner: 'g',
      repo: 'p',
      groupPath: 'g/p',
    });
    expect(
      parseRemoteUrl('https://ci-user:S1@S2@S3@code.alibaba-inc.com/g/p'),
    ).toEqual({
      host: 'code.alibaba-inc.com',
      owner: 'g',
      repo: 'p',
      groupPath: 'g/p',
    });
  });

  it('agrees with GIT on a `:`/`/`-bearing scp userinfo (fails closed)', () => {
    // GIT_TRACE-probed: git's scp grammar ends the hostinfo at the FIRST
    // `:`, so `git ls-remote 'ci-user:/tok@host:g/p.git'` connects to host
    // `ci-user` — the parser must agree, not parse the token's tail as the
    // identity. The `@` residue lands in the path and fails closed: the
    // earlier last-`@` consumption let fetchDiff's same-repo guard pass
    // while git fetched from a DIFFERENT server than the identity named.
    // 日本語
    // GIT_TRACE で確認済み: git の scp 形式の文法では、ホスト情報は「最初の」`:` で終わる。したがって
    // `git ls-remote 'ci-user:/tok@host:g/p.git'` はホスト `ci-user` に接続する——パーサーもそれに合わせ、
    // トークンの後半を識別情報として解析してはならない。残った `@` はパス側に入り、フェイルクローズになる:
    // 以前の「最後の `@` まで消費する」方式では、fetchDiff の同一リポジトリ検査が通る一方で、git は識別情報が
    // 示すものとは「別の」サーバーから取得していた。
    expect(
      parseRemoteUrl('ci-user:/token-with-slash@code.alibaba-inc.com:g/p.git'),
    ).toBeNull();
    // The plain token-bearing scp shape too: git reads host `oauth2`, so
    // the residue fails closed here as well.
    // 日本語
    // トークンを含む素の scp 形式も同様: git はホストを `oauth2` と読むので、ここでも残りはフェイルクローズになる。
    expect(
      parseRemoteUrl('oauth2:SECRET@code.alibaba-inc.com:g/p.git'),
    ).toBeNull();
    // The legitimate shape is untouched: `user@` with no colon/slash in
    // the user part.
    // 正規の形式は従来どおり受け付ける。
    // ユーザー情報は `user@` で、ユーザー名にコロンやスラッシュは含まれない。
    expect(parseRemoteUrl('ci-user@code.alibaba-inc.com:g/p.git')).toEqual({
      host: 'code.alibaba-inc.com',
      owner: 'g',
      repo: 'p',
      groupPath: 'g/p',
    });
  });

  it('fails closed on a single-segment multi-@ origin without leaking', () => {
    // The refusal message must not carry the residue — resolveRepo routes
    // the raw URL through redactUrl, which consumes the same greedy shape.
    // 拒否理由には認証情報の残りを含めない。
    // resolveRepo は生の URL を redactUrl に渡し、解析側と同じ範囲をまとめて伏せる。
    expect(
      parseRemoteUrl(
        'https://ci-user:SECRET1@SECRET2@code.alibaba-inc.com/solo',
      ),
    ).toBeNull();
  });

  it('fails closed when a `/`-bearing secret leaves the @ in path territory', () => {
    // URL userinfo cannot contain `/` — the `@` belongs to the path, and
    // parsing it as host/owner would fabricate coordinates. The refusal
    // message side is covered by the redaction tests below.
    // 日本語
    // URL のユーザー情報には `/` を含められない——その `@` はパスに属し、それを host/owner として解析すると
    // 存在しない座標を作り出してしまう。拒否メッセージ側は後述の伏せ字（redaction）テストで検証している。
    expect(
      parseRemoteUrl('https://user:sec/ret@code.example.com/g/p'),
    ).toBeNull();
    expect(
      parseRemoteUrl('https://user:S1/S2@host.example:8443/project'),
    ).toBeNull();
    expect(
      parseRemoteUrl('https://gitlab.alibaba-inc.com/x//y@g/p'),
    ).toBeNull();
  });

  it('keeps a query-borne @ from fabricating coordinates', () => {
    // `?private_token=ab@cd:8443/x/y` — the strip removes the query before
    // anything can parse `cd` as a host; the real path parses.
    // 日本語
    // `?private_token=ab@cd:8443/x/y`——何かが `cd` をホストとして解析する前に、除去処理がクエリを取り除く。
    // 本来のパスは正しく解析される。
    expect(
      parseRemoteUrl(
        'https://gitlab.alibaba-inc.com/group/proj?private_token=ab@cd:8443/x/y',
      ),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'group',
      repo: 'proj',
      groupPath: 'group/proj',
    });
    // The scp form too — an insteadOf rewrite can turn a token-bearing
    // https origin into scp shape; the userinfo strip must not cross the
    // `?` and consume the path (round-10 fabrication witness).
    // 日本語
    // scp 形式も同様——insteadOf による書き換えで、トークン付きの https origin が scp 形式になり得る。
    // ユーザー情報の除去が `?` を越えてパスを消費してはならない（第 10 ラウンドで見つかった座標捏造の実例）。
    expect(
      parseRemoteUrl(
        'git@gitlab.alibaba-inc.com:group/proj?private_token=ab@cd:8443/x/y',
      ),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'group',
      repo: 'proj',
      groupPath: 'group/proj',
    });
    // A junk path segment carrying `@` fails closed instead of folding
    // into a host swap.
    // 不正なパス要素に `@` が残った場合は、別のホストとして解釈せずに拒否する。
    expect(
      parseRemoteUrl(
        'https://gitlab.alibaba-inc.com/junk@gitlab.alibaba-inc.com:g/p',
      ),
    ).toBeNull();
  });
});

// 【補足】aoneReader.resolveRepo(): cwd の `git remote get-url origin` から Aone のリポジトリ座標を求める。
// 解析失敗時の拒否メッセージに origin URL を含めるので、そこへ認証情報（ユーザー名・トークン・クエリ）が
// 漏れないこと、Aone 以外のホストを拒否することを中心に検証する。gitMock で origin の値を差し替えている。
describe('aoneReader.resolveRepo', () => {
  // 【補足】vi.clearAllMocks() は各モックの呼び出し履歴と設定済みの戻り値をリセットする（テスト間の独立性のため）。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】git の失敗時、execFileSync のエラーメッセージ先頭（"Command failed: …"）ではなく、git 自身の
  // エラー行を引用することを確認する。
  it("quotes git's real error line, not the execFileSync preamble", () => {
    gitMock.mockImplementation(() => {
      throw new Error(
        'Command failed: git remote get-url origin\n' +
          "error: No such remote 'origin'\n",
      );
    });
    expect(() => aoneReader.resolveRepo()).toThrow(
      /no `origin` remote \(error: No such remote 'origin'\)/,
    );
  });

  it('redacts a query-string token even on the PARSE-FAILURE path', () => {
    // The success path strips `[?#].*$` so credentials cannot become the
    // repo coordinate; the refusal message must not undo that defense —
    // `?private_token=…` origins carry no `@` for the userinfo redaction.
    // 日本語
    // 成功経路は `[?#].*$` を除去して、認証情報がリポジトリ座標にならないようにしている。拒否メッセージが
    // その防御を台無しにしてはならない——`?private_token=…` 形式の origin には、ユーザー情報の伏せ字処理が
    // 手掛かりにする `@` が無い。
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'https://code.alibaba-inc.com/solo?private_token=SECRET123';
      return '';
    });
    let message = '';
    try {
      aoneReader.resolveRepo();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('cannot parse the origin remote');
    expect(message).toContain('solo');
    expect(message).not.toContain('SECRET123');
    expect(message).not.toContain('private_token');
  });

  it('an embedded NEWLINE cannot smuggle the query token past the strip', () => {
    // git stores and re-emits newline-bearing remote URLs, and a plain `.`
    // in the `[?#]`-strip stops at the first `\n` — the token would survive
    // cleaning. `[\s\S]*` eats it: the URL then PARSES (the strip removed
    // the whole query), so there is no refusal message to leak through.
    // 日本語
    // git は改行を含むリモート URL を保存してそのまま出力し、`[?#]` 除去で素の `.` を使うと最初の `\n` で
    // 止まってしまう——トークンが除去を生き延びる。`[\s\S]*` なら改行も含めて消費する: URL は（クエリ全体が
    // 除去されて）解析に成功するので、漏洩経路となる拒否メッセージ自体が出ない。
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'https://gitlab.alibaba-inc.com/g/p?private_token=SECRET\nx';
      return '';
    });
    expect(aoneReader.resolveRepo()).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'g',
      repo: 'p',
      groupPath: 'g/p',
    });
  });

  it('redacts a newline-smuggled token on the refusal path too', () => {
    // Same smuggle, but the origin is unparseable (single segment) — the
    // refusal message must not echo the token the strip removed.
    // 日本語
    // 同じ密輸（smuggle）手口だが、origin が解析できない（パス要素が 1 つ）場合——拒否メッセージは、
    // 除去処理が取り除いたトークンを出力してはならない。
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'https://code.alibaba-inc.com/solo?private_token=SECRET\nx';
      return '';
    });
    let message = '';
    try {
      aoneReader.resolveRepo();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('cannot parse the origin remote');
    expect(message).toContain('solo');
    expect(message).not.toContain('SECRET');
  });

  it('parses a userinfo that itself contains ? or # (strip order)', () => {
    // A query-first strip truncates `user:pa?ss@` mid-credential — no `@`
    // survives, the origin becomes unparseable, and the prefix leaks into
    // the refusal. Userinfo goes FIRST, so this origin parses.
    // 日本語
    // クエリを先に除去すると `user:pa?ss@` が認証情報の途中で切れる——`@` が残らず、origin は解析不能になり、
    // その前半が拒否メッセージに漏れる。ユーザー情報を「先に」除去するので、この origin は解析できる。
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'https://user:pa?ss@gitlab.alibaba-inc.com/g/p.git';
      return '';
    });
    expect(aoneReader.resolveRepo()).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'g',
      repo: 'p',
      groupPath: 'g/p',
    });
  });

  it('never leaks a ?-bearing userinfo prefix through a refusal', () => {
    // Same shape, unparseable target (single segment): the refusal message
    // must not carry the username or secret prefix.
    // 同じ形式で、対象のパスが一要素しかなく解析できない場合。
    // 拒否理由にユーザー名やシークレットの先頭部分を含めない。
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'https://user:pa?ss@code.alibaba-inc.com/solo.git';
      return '';
    });
    let message = '';
    try {
      aoneReader.resolveRepo();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('cannot parse the origin remote');
    expect(message).not.toContain('user');
    expect(message).not.toContain('pa?ss');
  });

  // 【補足】`/` を含む scp 形式のユーザー情報でも、拒否メッセージにユーザー名・トークンが出ないことを確認する。
  it('redacts a `/`-bearing scp userinfo on the refusal path too', () => {
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'ci-user:/token-with-slash@code.alibaba-inc.com:solo';
      return '';
    });
    let message = '';
    try {
      aoneReader.resolveRepo();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('cannot parse the origin remote');
    expect(message).not.toContain('token-with-slash');
    expect(message).not.toContain('ci-user');
  });

  it('refuses an origin OUTSIDE the Aone host family (round-12 witness)', () => {
    // Detection can be steered onto this reader by an explicit `--host`
    // while the cwd clone is a GitHub mirror (the common dual-remote
    // Aone-migration setup). Without the guard the discovery branch emits
    // {platform:'aone', host:'github.com'} and queries a1 with the
    // mirror's coordinates — the same predicate fetchDiff's origin guard
    // applies.
    // Aone への移行中などで二つのリモートを使い、cwd のクローンが GitHub のミラーであっても、明示した `--host` でこの読み取り処理が選ばれる。
    // 識別情報が {platform:'aone', host:'github.com'} と矛盾し、ミラーの情報で a1 に問い合わせるのを防ぐため、fetchDiff の origin 検査と同じ規則を適用する。
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'git@github.com:MirrorOwner/mirror-repo.git';
      return '';
    });
    expect(() => aoneReader.resolveRepo()).toThrow(
      /not the Aone host family — run from inside an Aone clone/,
    );
  });

  it('redacts the shapes the per-regex redactions missed (round-9 class)', () => {
    // (1) URL-form userinfo whose secret contains `/` — no regex shape
    // matches, the split at the LAST `@` redacts by construction;
    // (2) scp-form userinfo carrying a NEWLINE; (3) a residue with no
    // `host:` shape at all. None may reach the message.
    // 日本語
    // (1) シークレットに `/` を含む URL 形式のユーザー情報——どの正規表現の形にも一致しないが、「最後の」`@` で
    // 分割することで構造上伏せられる。(2) 改行を含む scp 形式のユーザー情報。(3) `host:` の形をまったく持たない
    // 残り。いずれもメッセージに到達してはならない。
    // 【補足】ループ内で resolveRepo() が成功してしまった場合は、自前で Error を投げてテストを失敗させている。
    for (const [origin, secret, user] of [
      ['https://user:sec/ret@code.example.com/solo', 'sec', 'user'],
      ['ci-user:sec\nret@code.alibaba-inc.com:solo', 'sec', 'ci-user'],
      ['user:token@weirdhost', 'token', 'user'],
    ]) {
      gitMock.mockImplementation((...args: string[]) => {
        if (args[0] === 'remote') return origin;
        return '';
      });
      let message = '';
      try {
        aoneReader.resolveRepo();
        throw new Error(`expected ${JSON.stringify(origin)} to refuse`);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('cannot parse the origin remote');
      expect(message).not.toContain(secret);
      expect(message).not.toContain(user);
    }
  });

  it('fails the display CLOSED when the last @ sits in a query/fragment value', () => {
    // An `@` inside a query or fragment VALUE is the credential's own
    // character — the split at the last `@` has no safe tail to keep
    // there, so the message becomes a constant. Round-10 witnesses: the
    // URL, scp, and fragment spellings all leaked the token tail before.
    // 日本語
    // クエリやフラグメントの「値」の中の `@` は認証情報自身の文字である——最後の `@` で分割しても安全に残せる
    // 後半部分が無いので、メッセージは定数になる。第 10 ラウンドの実例: URL・scp・フラグメントのどの表記でも、
    // 以前はトークンの後半が漏れていた。
    for (const origin of [
      'https://code.alibaba-inc.com/solo?private_token=prefix@SECRET-TOKEN-TAIL',
      'ci-user:tok@code.alibaba-inc.com:solo?token=a@SECRET-SCP',
      'https://code.alibaba-inc.com/solo#frag@SECRET-FRAG',
    ]) {
      gitMock.mockImplementation((...args: string[]) => {
        if (args[0] === 'remote') return origin;
        return '';
      });
      let message = '';
      try {
        aoneReader.resolveRepo();
        throw new Error(`expected ${JSON.stringify(origin)} to refuse`);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('cannot parse the origin remote');
      expect(message).not.toContain('SECRET');
      expect(message).not.toContain('prefix');
    }
  });
});

// 【補足】aoneReader.getCommentBody(kind, id, repo, mr): MR のコメント一覧（既定＋解決済みの和集合）から
// 指定 ID の本文を返す。本文フィールドの揺れ（note / body）、ID が無い場合の例外、a1 のエラーエンベロープを検証する。
describe('aoneReader.getCommentBody', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the `note` field of the matching comment', () => {
    a1JsonMock.mockReturnValue([
      { id: 1, note: 'first' },
      { id: 2, note: 'second' },
    ]);
    expect(aoneReader.getCommentBody('inline', 2, 'g/p', 5)).toBe('second');
  });

  it('falls back to `body` when the comment carries no `note`', () => {
    // Pins the `?? found.body` fallback: without a fixture exercising it,
    // a mutant dropping that arm survives (re-confirmed across two review
    // rounds). Some a1 comment shapes carry the text under `body` only.
    // `?? found.body` の代替経路を検証する。
    // この形式のテストデータがないと、分岐を削ってもテストが通ることを二回のレビューで確認した。
    // a1 の一部のコメントは `body` にだけ本文を入れる。
    a1JsonMock.mockReturnValue([
      { id: 1, note: 'has-note' },
      { id: 2, body: 'body-only' },
      { id: 3 },
    ]);
    expect(aoneReader.getCommentBody('inline', 2, 'g/p', 5)).toBe('body-only');
    // Neither field present: empty string, distinct from the missing-id throw.
    // 両方のフィールドがなければ空文字列。
    // ID が見つからない場合の例外と区別する。
    expect(aoneReader.getCommentBody('inline', 3, 'g/p', 5)).toBe('');
  });

  it('throws on a missing id — not an empty string', () => {
    a1JsonMock.mockReturnValue([{ id: 1, note: 'first' }]);
    expect(() => aoneReader.getCommentBody('inline', 99, 'g/p', 5)).toThrow(
      /comment 99 not found in MR 5/,
    );
  });

  it('serves a RESOLVED comment — the same surface getReviewContext renders', () => {
    // The context union INCLUDES resolved comments, so a truncation note can
    // name a resolved id; a default-only refetch would throw "not found" for
    // it. getCommentBody must read the same union. Default listing (call 1)
    // lacks the id; the `--resolved` listing (call 2) carries it.
    // コンテキストには解決済みコメントも含むため、省略表示の案内に解決済みの ID が載ることがある。
    // getCommentBody が既定の一覧しか読まないと「not found」になるため、コンテキストと同じ和集合を読む。
    // 最初の既定の問い合わせには対象の ID がなく、二回目の `--resolved` に含まれる。
    a1JsonMock
      .mockReturnValueOnce([{ id: 1, note: 'open' }])
      .mockReturnValueOnce([{ id: 3, note: 'resolved root' }]);
    expect(aoneReader.getCommentBody('inline', 3, 'g/p', 5)).toBe(
      'resolved root',
    );
  });

  it('tags the a1.error/v1 envelope instead of an untagged TypeError', () => {
    // `(comments ?? []).find` on an error OBJECT threw an untagged TypeError
    // that lost the envelope's actionable message. The union helper guards.
    // エラーオブジェクトに `(comments ?? []).find` を適用すると、対処方法が分かる本来のメッセージを失って、処理名のない TypeError が出ていた。
    // 和集合を取得するヘルパーがここを検査する。
    a1JsonMock
      .mockReturnValueOnce([{ id: 1, note: 'open' }])
      .mockReturnValueOnce({
        schemaVersion: 'a1.error/v1',
        message: 'listing MR comments: backend auth failure',
      });
    expect(() => aoneReader.getCommentBody('inline', 1, 'g/p', 5)).toThrow(
      'a1 mr comment list returned an unexpected shape: listing MR comments: backend auth failure',
    );
  });

  it('requires --pr for every kind (Aone addresses comments per-MR)', () => {
    expect(() =>
      aoneReader.getCommentBody('inline', 1, 'g/p', undefined),
    ).toThrow(/pass `--pr <mr id>`/);
  });
});

// 【補足】aoneReader.getPrMeta(): `a1 mr view` の応答を PrMeta（番号・先端 SHA・Web URL）へ変換する。
// AGit-Flow の Aone では sourceBranch フィールドに先端 SHA が入る点に注意。
describe('aoneReader.getPrMeta — the live-head read behind meta.headSha', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps mr view onto PrMeta (head sha, web url)', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        sourceBranch: 'sha123',
        detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
      },
    });
    expect(aoneReader.getPrMeta(7, 'g/p')).toEqual({
      number: 7,
      headSha: 'sha123',
      webUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
    });
  });

  it('trims a padded sourceBranch — one normalization for every head read', () => {
    // Step 7's reviewed-SHA fallback reads meta.headSha while presubmit's
    // drift check compares the TRIMMED live head; the pre-fix untrimmed
    // copy made a padded server value read as drift ("PR head advanced
    // during review") on an MR that never moved — and as a submit-time
    // refusal at the pre-write gate (#9629 review).
    // 手順7でレビュー対象 SHA を補う処理は meta.headSha を読み、presubmit は前後の空白を除いた現在の先端と比較する。
    // 以前は片方に空白が残り、動いていない MR でも「PR head advanced during review」と判定され、投稿前の検査で拒否されていた（#9629 のレビュー）。
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: '  sha123\n', detailUrl: '' },
    });
    expect(aoneReader.getPrMeta(7, 'g/p').headSha).toBe('sha123');
  });
});

// 【補足】fetch-pr が使う取得用メタデータ（getFetchMeta）と、MR の先端を取得する refspec（fetchHeadRefSpec:
// `refs/merge-requests/<id>/head`）を検証する。
describe('aoneReader.getFetchMeta / fetchHeadRefSpec', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps mr view onto FetchMeta (head sha, base branch, never cross-repo)', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        sourceBranch: 'sha123',
        targetBranch: 'master',
        description: 'desc',
        detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
      },
    });
    const meta = aoneReader.getFetchMeta(7, 'g/p');
    expect(meta.headRefOid).toBe('sha123');
    expect(meta.baseRefName).toBe('master');
    expect(meta.isCrossRepository).toBe(false);
    expect(meta.body).toBe('desc');
    // Aone does not advertise stats; fetch-pr computes them locally.
    // Aone は差分の統計を返さないため、fetch-pr がローカルで計算する。
    expect(meta.additions).toBeUndefined();
    expect(meta.deletions).toBeUndefined();
    expect(meta.changedFiles).toBeUndefined();
  });

  it('trims a padded sourceBranch into headRefOid — one normalization for the head', () => {
    // fetch-pr compares headRefOid against the fetched SHA; the pre-fix
    // untrimmed copy read a padded server value as a different head
    // (#9629 review).
    // fetch-pr は headRefOid と取得した SHA を比較する。
    // 以前は正規化されていない値に空白が付くと、別の先端として扱っていた（#9629 のレビュー）。
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: '  sha123\n', targetBranch: 'master' },
    });
    expect(aoneReader.getFetchMeta(7, 'g/p').headRefOid).toBe('sha123');
  });

  it('uses the merge-requests refspec with the global id', () => {
    expect(aoneReader.fetchHeadRefSpec(29295886)).toBe(
      'refs/merge-requests/29295886/head',
    );
  });

  it('throws when mr view returns no mergeRequest', () => {
    a1JsonMock.mockReturnValue({});
    expect(() => aoneReader.getFetchMeta(7, 'g/p')).toThrow(
      /no mergeRequest for #7/,
    );
  });
});

// 【補足】getReviewContext(): レビューエージェントに渡すコンテキスト（MR メタデータ＋コメント一覧＋台帳
// キャリア（ledger carrier: 過去ラウンドの記録を埋め込んだサマリーコメント））を組み立てる。a1 の呼び出し順
// （mr view → 既定のコメント一覧 → `--resolved` の一覧）が固定なので、mockReturnValueOnce を順に積んで応答を与える。
// getCurrentUser() は `a1 auth whoami` のアカウント名を返し、自分の投稿と他人の投稿を区別するのに使われる。
describe('aoneReader.getReviewContext / getCurrentUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** mr view first, then the default listing, then the `--resolved`
   *  listing — call order is fixed. */
  // 呼び出し順は mr view、既定の一覧、`--resolved` の一覧の順に固定する。
  function mockContext(
    comments: Array<Record<string, unknown>>,
    view?: Record<string, unknown>,
    resolved: Array<Record<string, unknown>> = [],
  ): void {
    a1JsonMock
      .mockReturnValueOnce({
        mergeRequest: {
          sourceBranch: 'sha123',
          targetBranch: 'master',
          title: 'a CR',
          description: 'the description',
          author: { username: 'someone' },
          state: 'opened',
          detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
          ...view,
        },
      })
      .mockReturnValueOnce(comments)
      .mockReturnValueOnce(resolved);
  }

  it('splits one flat comment list into the inline and thread channels', () => {
    mockContext([
      { id: 1, note: 'inline finding', path: 'src/a.ts', line: 12 },
      { id: 2, note: 'global note' },
      {
        id: 3,
        note: 'reply',
        path: 'src/a.ts',
        line: 12,
        parentNoteId: 1,
      },
    ]);
    const ctx = aoneReader.getReviewContext(7, 'g/p');
    const inline = ctx.comments.filter((c) => c.path !== undefined);
    const thread = ctx.comments.filter((c) => c.path === undefined);
    expect(inline.map((c) => c.id)).toEqual([1, 3]);
    expect(inline[0]).toMatchObject({
      id: 1,
      body: 'inline finding',
      path: 'src/a.ts',
      line: 12,
    });
    // parentNoteId is the thread link.
    // parentNoteId が返信をスレッドに結び付ける。
    expect(inline[1].parentId).toBe(1);
    expect(thread.map((c) => c.id)).toEqual([2]);
    // No review object exists on Aone.
    // Aone にレビューオブジェクトはない。
    expect(ctx.verdicts).toEqual([]);
  });

  it('unions the default and --resolved listings, deduped by id', () => {
    // The DEFAULT listing EXCLUDES resolved comments (measured by cleanup's
    // auditAoneMrWrites), and GitHub's REST fetches INCLUDE resolved-thread
    // comments — so the bundle must union the `--resolved` listing or a
    // resolved blocker/marker root silently drops out of the context (and
    // the fail-closed identity gate). Mirror of the audit's union.
    // 既定の一覧が解決済みコメントを除くことは cleanup の auditAoneMrWrites で確認した。
    // 一方、GitHub の REST は解決済みのスレッドコメントも含むため、コンテキストには両方の一覧を合わせる必要がある。
    mockContext(
      [
        { id: 1, note: 'open inline', path: 'src/a.ts', line: 3 },
        { id: 2, note: 'open global' },
      ],
      undefined,
      [
        { id: 3, note: 'resolved root', path: 'src/b.ts', line: 9 },
        { id: 1, note: 'open inline', path: 'src/a.ts', line: 3 },
      ],
    );
    const ctx = aoneReader.getReviewContext(7, 'g/p');
    // Union order: default listing first, then resolved-only additions;
    // the duplicate id 1 appears once.
    // 既定の一覧を先に置き、解決済みの一覧にだけある項目を続ける。
    // 両方にある ID 1 は一度だけ含める。
    expect(ctx.comments.map((c) => c.id)).toEqual([1, 2, 3]);
    expect(ctx.comments[2]).toMatchObject({
      id: 3,
      body: 'resolved root',
      path: 'src/b.ts',
      line: 9,
    });
  });

  it('fails closed when the --resolved listing returns an error envelope', () => {
    // A failure of EITHER listing must fail the whole read — degrading to
    // the default-only list would reintroduce the resolved-blind hole.
    // どちらか一方の一覧取得に失敗したら読み取り全体を失敗させる。
    // 既定の一覧だけで続けると、再び解決済みのコメントを見落としてしまう。
    a1JsonMock
      .mockReturnValueOnce({
        mergeRequest: { sourceBranch: 'sha123', targetBranch: 'master' },
      })
      .mockReturnValueOnce([{ id: 1, note: 'open' }])
      .mockReturnValueOnce({
        schemaVersion: 'a1.error/v1',
        message: 'listing resolved comments: backend auth failure',
      });
    expect(() => aoneReader.getReviewContext(7, 'g/p')).toThrow(
      'a1 mr comment list returned an unexpected shape: listing resolved comments: backend auth failure',
    );
  });

  it('maps the MR view onto the metadata (stats stay absent)', () => {
    mockContext([]);
    const ctx = aoneReader.getReviewContext(7, 'g/p');
    expect(ctx.title).toBe('a CR');
    expect(ctx.body).toBe('the description');
    expect(ctx.authorLogin).toBe('someone');
    expect(ctx.state).toBe('opened');
    expect(ctx.baseRefName).toBe('master');
    // Under AGit-Flow sourceBranch IS the head SHA — both fields read it.
    // AGit-Flow では sourceBranch が先端 SHA であり、両方のフィールドがこの値を使う。
    expect(ctx.headRefName).toBe('sha123');
    expect(ctx.headRefOid).toBe('sha123');
    expect(ctx.additions).toBeUndefined();
    expect(ctx.deletions).toBeUndefined();
    expect(ctx.changedFiles).toBeUndefined();
  });

  it('shapes the path-LESS comments as ledger carriers, chronologically', () => {
    mockContext([
      { id: 1, note: 'inline', path: 'src/a.ts', line: 3 },
      {
        id: 2,
        note: 'round-1 summary <!-- qwen-review-ledger {"v":1,"round":1,"findings":[]} -->',
        createdAt: '2026-08-19T10:00:00Z',
      },
      { id: 3, note: 'chatter', created_at: '2026-08-20T10:00:00Z' },
    ]);
    const ctx = aoneReader.getReviewContext(7, 'g/p');
    expect(ctx.ledgerCarriers.map((c) => c.id)).toEqual([2, 3]);
    expect(ctx.ledgerCarriers[0]).toMatchObject({
      author: '',
      body: expect.stringContaining('qwen-review-ledger'),
      state: 'COMMENTED',
      submittedAt: '2026-08-19T10:00:00Z',
    });
    // created_at is the tolerated timestamp spelling too.
    // タイムスタンプのキーとして created_at も受け付ける。
    expect(ctx.ledgerCarriers[1].submittedAt).toBe('2026-08-20T10:00:00Z');
    // The inline comment is NOT a carrier.
    // インラインコメントには台帳マーカーを載せない。
    expect(ctx.ledgerCarriers.some((c) => c.id === 1)).toBe(false);
  });

  it('skips draft comments — an unposted note is neither discussion nor a round', () => {
    mockContext([
      { id: 1, note: 'posted' },
      { id: 2, note: 'draft', isDraft: true },
    ]);
    const ctx = aoneReader.getReviewContext(7, 'g/p');
    expect(ctx.comments.map((c) => c.id)).toEqual([1]);
  });

  it('reads the author across the shipped shapes, account first', () => {
    mockContext([
      { id: 1, note: 'a', author: { account: 'acc-1', name: '显示名' } },
      { id: 2, note: 'b', author: { username: 'user-2' } },
      { id: 3, note: 'c', author: 'string-author' },
      { id: 4, note: 'd' },
      // BOTH keys at once: the ordering is load-bearing (`account` is the
      // spelling `a1 auth whoami` answers in — the identity the own/foreign
      // split compares against). Without this fixture, swapping the first
      // two keys of aoneCommentAuthor leaves the suite green.
      // 二つのキーを同時に指定して優先順を確かめる。
      // `account` は `a1 auth whoami` で使われるキーであり、本人と他の人の投稿を区別する際の照合先。
      // このテストがなければ、aoneCommentAuthor の先頭二つのキーを入れ替えてもテストが通る。
      { id: 5, note: 'e', author: { account: 'acc-2', username: 'user-9' } },
    ]);
    const ctx = aoneReader.getReviewContext(7, 'g/p');
    expect(ctx.comments.map((c) => c.author)).toEqual([
      'acc-1',
      'user-2',
      'string-author',
      '',
      'acc-2',
    ]);
  });

  it('fetches the comment list sorted ascending (chronological parity)', () => {
    mockContext([]);
    aoneReader.getReviewContext(7, 'g/p');
    expect(a1JsonMock).toHaveBeenNthCalledWith(
      2,
      'repo',
      'mr',
      'comment',
      'list',
      '--mr',
      '7',
      '--repo',
      'g/p',
      '--sort',
      'asc',
    );
  });

  it('throws when mr view returns no mergeRequest', () => {
    a1JsonMock.mockReturnValueOnce({});
    expect(() => aoneReader.getReviewContext(7, 'g/p')).toThrow(
      /no mergeRequest for #7/,
    );
  });

  it('getCurrentUser answers the whoami account (empty on absence)', () => {
    a1JsonMock.mockReturnValueOnce({ account: 'acc-1' });
    expect(aoneReader.getCurrentUser()).toBe('acc-1');
    a1JsonMock.mockReturnValueOnce({});
    expect(aoneReader.getCurrentUser()).toBe('');
  });

  it('getCurrentUser degrades to empty on the anomalous whoami shapes', () => {
    // The seam contract: '' on the empty-output shapes, never an untagged
    // throw or a non-string leak. A literal `null` payload PARSES; an
    // exit-0 empty stdout throws inside a1Json before any guard runs; a
    // non-string account reaching recoverLedger's `.toLowerCase()` would
    // throw into the conservative recovery strip and silently lose the
    // ledger anchor.
    // 空出力に相当する場合は空文字列を返し、処理名のない例外や文字列以外の値を渡さない。
    // JSON の `null` は解析に成功するが、終了コード 0 で標準出力が空なら検査前に a1Json が例外を投げる。
    // 文字列以外を recoverLedger の `.toLowerCase()` に渡すと、保守的な復元処理に例外が渡り、黙って台帳の基準が消えてしまう。
    a1JsonMock.mockReturnValueOnce(null);
    expect(aoneReader.getCurrentUser()).toBe('');
    a1JsonMock.mockReturnValueOnce({ account: 123 });
    expect(aoneReader.getCurrentUser()).toBe('');
    a1JsonMock.mockImplementationOnce(() => {
      throw new SyntaxError('Unexpected end of JSON input');
    });
    expect(aoneReader.getCurrentUser()).toBe('');
  });

  it('trims a padded sourceBranch into the context head — one normalization', () => {
    // Mirror of the getFetchMeta pin: the context file's HEAD SHA must not
    // diverge from the trimmed reads every other subcommand reports — a
    // consumer comparing the two would reproduce the phantom-drift bug the
    // aoneHeadSha consolidation closed (#9629 review).
    // getFetchMeta の検証に対応する。
    // コンテキストファイルの先端 SHA は他の全サブコマンドが返す空白除去済みの値と一致する必要がある。
    // 違う値が返ると、両者を比較する呼び出し元で aoneHeadSha への統合によって解消した、実際には動いていない先端の移動が再び検出される（#9629 のレビュー）。
    mockContext([], { sourceBranch: '  sha123\n' });
    const ctx = aoneReader.getReviewContext(7, 'g/p');
    expect(ctx.headRefOid).toBe('sha123');
    expect(ctx.headRefName).toBe('sha123');
  });

  it('tags the exit-0 a1.error/v1 envelope from the comment listing', () => {
    // a1 can answer `comment list` with a well-formed error OBJECT at
    // exit 0 (a backend auth failure or a client timeout — measured by
    // cleanup's a1CommentList, same payload). The guard surfaces the
    // envelope's actionable message instead of an untagged TypeError.
    // バックエンドの認証失敗やクライアントのタイムアウトで、a1 の `comment list` が正規のエラーオブジェクトを終了コード 0 で返す場合がある。
    // 同じ応答を cleanup の a1CommentList でも確認した。
    // 検査により、処理名のない TypeError の代わりに対処方法が分かる本来のメッセージを示す。
    a1JsonMock
      .mockReturnValueOnce({
        mergeRequest: { sourceBranch: 'sha123', targetBranch: 'master' },
      })
      .mockReturnValueOnce({
        schemaVersion: 'a1.error/v1',
        code: 'COMMAND_FAILED',
        message: 'listing MR comments: backend auth failure — token expired',
      });
    expect(() => aoneReader.getReviewContext(7, 'g/p')).toThrow(
      'a1 mr comment list returned an unexpected shape: listing MR comments: backend auth failure — token expired',
    );
  });

  it('tags the unexpected-shape refusal when the envelope has no message', () => {
    a1JsonMock
      .mockReturnValueOnce({
        mergeRequest: { sourceBranch: 'sha123', targetBranch: 'master' },
      })
      .mockReturnValueOnce({ schemaVersion: 'a1.error/v1' });
    expect(() => aoneReader.getReviewContext(7, 'g/p')).toThrow(
      'a1 mr comment list returned an unexpected shape',
    );
  });
});

// 【補足】aoneReader.composeUrl(): MR のリンクを owner/repo から組み立てず、`a1 mr view` の detailUrl を返す。
// 取得失敗時も例外を投げず '' を返すが、その事実を stderr に警告として出すことを検証する。
describe('aoneReader.composeUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the platform detailUrl — the reader is the ONLY link source', () => {
    // An Aone MR link can never be ASSEMBLED from owner/repo: the collapse
    // to the last two segments names a different repo for a nested-group
    // project. The URL is always the platform's own detailUrl.
    // 入れ子グループでは末尾二要素が別のリポジトリを指し得るため、Aone の MR リンクは owner/repo から組み立てられない。
    // 常にプラットフォーム自身の detailUrl を使う。
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        detailUrl:
          'https://code.alibaba-inc.com/odps/odps_src/codereview/29295886',
      },
    });
    expect(aoneReader.composeUrl(29295886, 'odps/odps_src')).toBe(
      'https://code.alibaba-inc.com/odps/odps_src/codereview/29295886',
    );
  });

  it('returns empty when the platform serves no detailUrl', () => {
    a1JsonMock.mockReturnValue({ mergeRequest: { sourceBranch: 'sha' } });
    expect(aoneReader.composeUrl(7, 'g/p')).toBe('');
  });

  it('returns empty (never throws) when the fetch fails — but DISCLOSES it on stderr', () => {
    // The degrade to '' stands (a missing link must not fail a consumer
    // that owns the post's fate), but not silently: a failing lookup —
    // auth expiry, a blip past the retry budget — must stay
    // distinguishable from the designed coordinates-relay case. The cause
    // extraction skips the execFileSync "Command failed: …" preamble line.
    // リンクがないだけで投稿結果を処理する呼び出し元を失敗させないよう、空文字列へのフォールバックは維持する。
    // 認証期限切れや再試行後も続く障害での照会失敗は、本来の仕様どおりに対象の識別情報だけを伝える場合と区別して報告する。
    // 原因の抽出時は execFileSync の「Command failed: …」の定型行を飛ばす。
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    a1JsonMock.mockImplementation(() => {
      throw new Error('Command failed: a1 repo mr view 7\nnetwork down\n');
    });
    expect(aoneReader.composeUrl(7, 'g/p')).toBe('');
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('WARNING: the Aone MR-link lookup failed'),
    );
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('network down'),
    );
    stderrSpy.mockRestore();
  });

  it('a single-line fetch failure warns without disclosing the preamble as the cause', () => {
    // No cause line (a killed child with no stderr): the fallback must
    // not be the preamble itself (the copy-time drift round 3 found) —
    // the warning names the failure, nothing else.
    // 子プロセスが強制終了して stderr がないなど、原因行がなければ失敗したことだけを警告する。
    // 第3ラウンドで見つかった複製時のずれのように、定型の冒頭行を原因に使わない。
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    a1JsonMock.mockImplementation(() => {
      throw new Error('Command failed: a1 repo mr view 7');
    });
    expect(aoneReader.composeUrl(7, 'g/p')).toBe('');
    expect(stderrSpy).toHaveBeenCalledWith(
      'WARNING: the Aone MR-link lookup failed; the Posted line degrades ' +
        "to the target's coordinates.\n",
    );
    stderrSpy.mockRestore();
  });

  it('a NON-exec failure keeps its one diagnostic line as the cause', () => {
    // The platform answered without the field: mrView throws the
    // no-mergeRequest refusal itself — a single-line message with no exec
    // preamble. A preamble-blind slice(1) discarded exactly this line,
    // leaving the warning cause-less on the platform-anomaly state it must
    // keep distinguishable from a transport failure.
    // プラットフォームの応答に必要なフィールドがなければ、mrView 自身が mergeRequest 不在の例外を投げる。
    // 実行エラーの定型行がない一行のメッセージなので、一律に slice(1) すると、通信障害と区別すべきプラットフォーム側の異常なのに原因が表示されなくなる。
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    a1JsonMock.mockReturnValue({});
    expect(aoneReader.composeUrl(7, 'g/p')).toBe('');
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('WARNING: the Aone MR-link lookup failed'),
    );
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('a1 returned no mergeRequest for #7 of g/p'),
    );
    stderrSpy.mockRestore();
  });

  it('a JSON.parse SyntaxError from the fetch rides the warning too', () => {
    // a1 answered unparseably (a gateway's HTML error page): the
    // SyntaxError carries no exec preamble, so its message IS the cause.
    // a1 に解析できない応答（ゲートウェイの HTML エラーページ）が返った場合。
    // SyntaxError には実行エラーの定型行がないので、そのメッセージ自体が原因。
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    a1JsonMock.mockImplementation(() => {
      throw new SyntaxError(
        'Unexpected token \'<\', "<html>502 "... is not valid JSON',
      );
    });
    expect(aoneReader.composeUrl(7, 'g/p')).toBe('');
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('WARNING: the Aone MR-link lookup failed'),
    );
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Unexpected token'),
    );
    stderrSpy.mockRestore();
  });

  it('refuses a malformed ownerRepo before any a1 call', () => {
    expect(() => aoneReader.composeUrl(7, 'not-a-repo')).toThrow(TypeError);
    expect(a1JsonMock).not.toHaveBeenCalled();
  });
});

// 【補足】getMrAuthorAndHead(): presubmit.ts の投稿前ゲートが使う、MR の作成者アカウントと現在の先端 SHA を
// 1 回の `mr view` で読む関数。欠損・型不正な値でもクラッシュせず空値に倒すことを検証する。
describe("getMrAuthorAndHead (the presubmit gate's Aone seam)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads the author account and the live head from ONE mr view fetch', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        sourceBranch: 'sha123',
        author: { username: 'wenshao' },
      },
    });
    expect(getMrAuthorAndHead(29295886, 'maxcompute/odps_src')).toEqual({
      author: 'wenshao',
      headSha: 'sha123',
    });
    expect(a1JsonMock).toHaveBeenCalledTimes(1);
    expect(a1JsonMock).toHaveBeenCalledWith(
      'repo',
      'mr',
      'view',
      '29295886',
      '--repo',
      'maxcompute/odps_src',
    );
  });

  it('fails soft (empty author) when the author was deleted or is absent', () => {
    // The GitHub path's `author: null` parity: a readable MR with no author
    // must yield isSelfPr false, not a throw that kills the presubmit.
    // GitHub の `author: null` と同じ扱いを確かめる。
    // 読める MR に作者がいない場合は isSelfPr を false とし、presubmit を例外で終了させない。
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha123' },
    });
    expect(getMrAuthorAndHead(7, 'g/p')).toEqual({
      author: '',
      headSha: 'sha123',
    });
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha123', author: {} },
    });
    expect(getMrAuthorAndHead(7, 'g/p').author).toBe('');
  });

  it('type-guards a non-string username instead of letting it crash presubmit', () => {
    // `username` is server-controlled; a non-string surviving `?? ''` would
    // reach `.toLowerCase()` outside presubmit's fetch try/catch and die
    // with no report. Parity with the gate's account read (`typeof === 'string'`).
    // `username` の型はサーバー側が決める。
    // `?? ''` だけで文字列以外を通すと、presubmit が取得用の try/catch の外で `.toLowerCase()` を呼び、レポートなしに終了する。
    // アカウント取得時の `typeof === 'string'` の検査とそろえる。
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha123', author: { username: 42 } },
    });
    expect(getMrAuthorAndHead(7, 'g/p').author).toBe('');
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha123', author: { username: null } },
    });
    expect(getMrAuthorAndHead(7, 'g/p').author).toBe('');
  });

  it('trims a padded sourceBranch and username, tolerating their absence', () => {
    // A padded head must not manufacture drift against a clean commit sha,
    // and a padded username must not miss the self-PR comparison against a
    // clean whoami account (fail-open on exactly the protection this exists
    // for). Absent values report '' — drift stays off, isSelfPr false.
    // 空白付きの先端を整形済みコミット SHA と比較して誤って移動と見なしたり、空白付きユーザー名が whoami のアカウントと合わず自分の PR を見落としたりしないようにする。
    // 値がなければ空文字列とし、先端移動なし、isSelfPr は false のまま。
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        sourceBranch: '  sha123\n',
        author: { username: '  wenshao\n' },
      },
    });
    expect(getMrAuthorAndHead(7, 'g/p')).toEqual({
      author: 'wenshao',
      headSha: 'sha123',
    });
    a1JsonMock.mockReturnValue({ mergeRequest: { author: {} } });
    expect(getMrAuthorAndHead(7, 'g/p').headSha).toBe('');
  });

  it('rejects a malformed owner/repo before any a1 call', () => {
    expect(() => getMrAuthorAndHead(7, 'bogus')).toThrow(TypeError);
    expect(a1JsonMock).not.toHaveBeenCalled();
  });

  it('propagates a missing mergeRequest as a throw (fail-closed upstream)', () => {
    // presubmit catches this as metaUnavailable and caps the verdict; the
    // seam itself must not paper over it with empty facts.
    // presubmit はこの失敗を metaUnavailable として受け、出せる判定を制限する。
    // 読み取り側が空のデータを返して失敗を覆い隠してはならない。
    a1JsonMock.mockReturnValue({});
    expect(() => getMrAuthorAndHead(7, 'g/p')).toThrow(
      /no mergeRequest for #7/,
    );
  });
});

// 【補足】aoneReader.fetchDiff(): MR の参照を一時ブランチへ fetch し、対象ブランチとの merge-base から
// diff を取る（gitRaw でバイト単位に忠実に取得）。対象ブランチ名は MR メタデータ（サーバー側の値）から来るので、
// 許可リストで危険な名前を拒否すること、cwd のクローンが別リポジトリ・別ホストなら拒否することを検証する。
describe('aoneReader.fetchDiff', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches the MR ref, merge-bases, and diffs via gitRaw (byte-faithful)', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha', targetBranch: 'master' },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'merge-base') return 'base-sha';
      if (args[0] === 'remote') return 'git@gitlab.alibaba-inc.com:g/p.git';
      return '';
    });
    gitRawMock.mockReturnValue(Buffer.from('diff --git a/x b/x\n', 'latin1'));
    const diff = aoneReader.fetchDiff(7, 'g/p');
    // The throwaway ref carries a pid suffix: concurrent fetchDiff runs for
    // the same MR in one clone must not share the name (one session's
    // finally-delete would kill the other mid-review).
    // 同じクローンで同じ MR の fetchDiff を並行実行しても一方の finally による削除がもう一方のレビューを中断しないよう、一時参照に PID を付ける。
    const refRe = /^__qwen-review-diff-7-\d+$/;
    // The diff capture spreads the pinned diff config/flags (an un-pinned
    // `color.diff=always` would make every `diff --git` unrecognisable).
    // 差分取得は固定の設定とフラグを展開する。
    // 固定しなければ `color.diff=always` によってすべての `diff --git` 行が認識されなくなる。
    expect(gitRawMock).toHaveBeenCalledWith(
      ...PINNED_DIFF_CONFIG,
      'diff',
      ...PINNED_DIFF_FLAGS,
      expect.stringMatching(
        /^base-sha\.\.refs\/heads\/__qwen-review-diff-7-\d+$/,
      ),
    );
    expect(diff).toBe('diff --git a/x b/x\n');
    // The MR head is FORCE-fetched (a stale throwaway ref from an interrupted
    // run must not fail the fetch when the head was rewritten), and the target
    // branch is fetched so the merge-base is current.
    // MR の先端を強制フェッチする。
    // 前回の中断で古い一時参照が残っても、書き換え済みの先端を取得できるようにする。
    // 対象ブランチもフェッチし、最新のマージベースを使う。
    expect(gitMock).toHaveBeenCalledWith(
      'fetch',
      'origin',
      expect.stringMatching(
        /^\+refs\/merge-requests\/7\/head:__qwen-review-diff-7-\d+$/,
      ),
    );
    // The target fetch is an EXPLICIT BRANCH REFSPEC: a bare-name fetch
    // dwims onto a same-named tag (exit 0, tracking ref untouched — the
    // silent stale-base state). The head side of every read is qualified
    // (refs/heads/…) for the same shadow class.
    // 対象の取得には明示的なブランチ refspec を使う。
    // 名前だけだと同名タグの取得が成功しても追跡参照は古いままになり得る。
    // 読み取りの先端側でも、名前の衝突を避けるため refs/heads/… という完全な参照名を使う。
    expect(gitMock).toHaveBeenCalledWith(
      'fetch',
      'origin',
      '+refs/heads/master:refs/remotes/origin/master',
    );
    // The throwaway ref is cleaned up.
    // 一時参照を片付ける。
    expect(gitMock).toHaveBeenCalledWith(
      'branch',
      '-D',
      expect.stringMatching(refRe),
    );
  });

  it('refuses a dash-leading target branch from the MR metadata', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        sourceBranch: 'sha',
        targetBranch: '--upload-pack=/tmp/evil',
      },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote') return 'git@gitlab.alibaba-inc.com:g/p.git';
      return '';
    });
    expect(() => aoneReader.fetchDiff(7, 'g/p')).toThrow(
      /refusing target branch "--upload-pack=\/tmp\/evil"/,
    );
    expect(gitMock).not.toHaveBeenCalledWith(
      'fetch',
      'origin',
      expect.stringContaining('--upload-pack'),
    );
    expect(gitRawMock).not.toHaveBeenCalled();
  });

  it('refuses anything that is not a plain branch name (allowlist)', () => {
    // The guard validates allowlist-style: option spellings, refspec
    // shapes (`+` force, `src:dst` colon), rev-parse metasyntax, `HEAD`
    // (silent fetch + stale clone-time symref merge-base), ranges, and the
    // empty string all die at the metadata stage — each has a distinct
    // wrong outcome inside git.
    // 日本語
    // このガードは許可リスト（allowlist）方式で検証する: オプションの綴り、refspec の形（`+` の強制更新、
    // `src:dst` のコロン）、rev-parse のメタ構文、`HEAD`（黙って fetch され、クローン時点の古いシンボリック参照で
    // merge-base を取ってしまう）、範囲指定、空文字列は、すべてメタデータの段階で弾かれる——それぞれ git の中で
    // 異なる誤った結果を生むからだ。
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote') return 'git@gitlab.alibaba-inc.com:g/p.git';
      return '';
    });
    for (const target of [
      '+master',
      '+master:__qwen-review-diff-7',
      'a:b',
      'HEAD',
      'master^',
      'master~1',
      'master..other',
      '',
    ]) {
      a1JsonMock.mockReturnValue({
        mergeRequest: { sourceBranch: 'sha', targetBranch: target },
      });
      expect(() => aoneReader.fetchDiff(7, 'g/p')).toThrow(
        /not a plain branch name/,
      );
    }
    expect(gitRawMock).not.toHaveBeenCalled();
  });

  it('falls back to the head first-parent when merge-base fails', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha', targetBranch: 'master' },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'merge-base') throw new Error('no merge-base');
      if (args[0] === 'remote') return 'git@gitlab.alibaba-inc.com:g/p.git';
      return '';
    });
    gitRawMock.mockReturnValue(Buffer.from('d', 'latin1'));
    // NOTE: capture the calls BEFORE `mockRestore()` — vitest's restore
    // clears the recorded calls (it does mockReset's work), so a
    // restore-then-assert reads an empty spy.
    // `mockRestore()` より前に呼び出し記録を取得する。
    // Vitest の restore は mockReset と同じく記録も消すため、復元してから検証すると空のスパイを見てしまう。
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let stderrCalls: unknown[][] = [];
    try {
      aoneReader.fetchDiff(7, 'g/p');
      stderrCalls = stderrSpy.mock.calls.slice();
    } finally {
      stderrSpy.mockRestore();
    }
    expect(gitRawMock).toHaveBeenCalledWith(
      ...PINNED_DIFF_CONFIG,
      'diff',
      ...PINNED_DIFF_FLAGS,
      expect.stringMatching(
        /^refs\/heads\/__qwen-review-diff-7-\d+~1\.\.refs\/heads\/__qwen-review-diff-7-\d+$/,
      ),
    );
    // The fallback is DISCLOSED: a multi-commit MR gets only its last
    // commit as the diff, and the skill must not review a silent fragment.
    // 代替方法を使った事実を通知する。
    // 複数コミットの MR でも得られた差分は最後の一件分だけなので、スキルに全変更を確認したと思わせないため。
    expect(
      stderrCalls.some((c) =>
        String(c[0]).includes('no merge-base with origin/master'),
      ),
    ).toBe(true);
    expect(
      stderrCalls.some((c) =>
        String(c[0]).includes("a multi-commit MR's diff may be incomplete"),
      ),
    ).toBe(true);
  });

  it('refuses to diff from a clone of a DIFFERENT repo', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha', targetBranch: 'master' },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'git@gitlab.alibaba-inc.com:other/repo.git';
      return '';
    });
    expect(() => aoneReader.fetchDiff(7, 'g/p')).toThrow(
      /not g\/p — run from inside a clone of the target repo/,
    );
    expect(gitRawMock).not.toHaveBeenCalled();
  });

  it('refuses a same-named repo on a DIFFERENT platform (host in the guard)', () => {
    // owner/repo equality alone would let a github.com clone of the same
    // coordinate serve the ref-fetch; the guard carries the origin's host
    // (Aone host family only).
    // owner/repo だけの一致では github.com 上の同名リポジトリのクローンでも参照をフェッチできてしまう。
    // origin のホストも検査し、Aone 系だけを許可する。
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha', targetBranch: 'master' },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote') return 'git@github.com:g/p.git';
      return '';
    });
    expect(() => aoneReader.fetchDiff(7, 'g/p')).toThrow(
      /not g\/p — run from inside a clone of the target repo/,
    );
    expect(gitRawMock).not.toHaveBeenCalled();
  });

  it('accepts the web/git host alias as the origin', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha', targetBranch: 'master' },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'merge-base') return 'base-sha';
      if (args[0] === 'remote') return 'https://code.alibaba-inc.com/g/p.git';
      return '';
    });
    gitRawMock.mockReturnValue(Buffer.from('d', 'latin1'));
    expect(() => aoneReader.fetchDiff(7, 'g/p')).not.toThrow();
  });

  it('refuses a different NESTED group via the MR detailUrl full path', () => {
    // The seam's ownerRepo is the collapsed last-two form; the MR's own
    // detailUrl carries the FULL path — a different group's same-tail
    // clone must not pass the guard and serve the ref-fetch.
    // インターフェースの ownerRepo は末尾の二要素だけだが、MR 自身の detailUrl には完全なパスがある。
    // 末尾名が同じ別のグループのクローンが参照の取得元にならないよう確認する。
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        sourceBranch: 'sha',
        targetBranch: 'master',
        detailUrl: 'https://code.alibaba-inc.com/groupA/sub/app/codereview/7',
      },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote')
        return 'git@gitlab.alibaba-inc.com:groupB/sub/app.git';
      return '';
    });
    expect(() => aoneReader.fetchDiff(7, 'sub/app')).toThrow(
      /not sub\/app — run from inside a clone of the target repo/,
    );
    expect(gitRawMock).not.toHaveBeenCalled();
  });

  it('accepts the matching nested-group clone via the detailUrl full path', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        sourceBranch: 'sha',
        targetBranch: 'master',
        detailUrl: 'https://code.alibaba-inc.com/groupA/sub/app/codereview/7',
      },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'merge-base') return 'base-sha';
      if (args[0] === 'remote')
        return 'git@gitlab.alibaba-inc.com:groupA/sub/app.git';
      return '';
    });
    gitRawMock.mockReturnValue(Buffer.from('d', 'latin1'));
    expect(() => aoneReader.fetchDiff(7, 'sub/app')).not.toThrow();
  });

  it('accepts a trailing-dot FQDN origin (detection and gate normalize alike)', () => {
    // Detection accepts the dotted spelling as Aone; the diff gate keyed on
    // a harder comparison refused the same genuine clone with a
    // misdirecting remedy. Both arms key on the canonical predicate now.
    // 検出側では末尾ドット付きの表記を Aone と認めるが、以前の差分取得検査はより厳しく、同じ正規のクローンを拒否して誤った対処方法を示した。
    // 現在は両方で共通の判定を使う。
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha', targetBranch: 'master' },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'merge-base') return 'base-sha';
      if (args[0] === 'remote') return 'https://code.alibaba-inc.com./g/p.git';
      return '';
    });
    gitRawMock.mockReturnValue(Buffer.from('d', 'latin1'));
    expect(() => aoneReader.fetchDiff(7, 'g/p')).not.toThrow();
  });

  it('refuses git pseudo-refs as the target branch (allowlist)', () => {
    // FETCH_HEAD resolves to the just-fetched MR head (an empty diff under
    // full-range metadata); ORIG_HEAD to an arbitrary ancestor. Both are
    // shape-legal and silently wrong — the allowlist refuses the set.
    // 日本語
    // FETCH_HEAD は直前に取得した MR の先端に解決され（範囲全体のメタデータでは空の diff になる）、ORIG_HEAD は
    // 任意の祖先に解決される。どちらも形式上は正しく、黙って誤った結果になる——許可リストがこの一群を拒否する。
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'remote') return 'git@gitlab.alibaba-inc.com:g/p.git';
      return '';
    });
    for (const target of [
      'FETCH_HEAD',
      'ORIG_HEAD',
      'MERGE_HEAD',
      // Case-insensitive: on case-insensitive filesystems (macOS/Windows
      // defaults) `.git/fetch_head` folds onto the `.git/FETCH_HEAD` the
      // immediately-preceding fetch wrote.
      // 日本語
      // 大文字小文字を区別しない: 大文字小文字を区別しない FS（macOS/Windows の既定）では、`.git/fetch_head` は
      // 直前の fetch が書いた `.git/FETCH_HEAD` と同じファイルになる。
      'fetch_head',
      'orig_head',
      'head',
      // refs/-prefixed names are LEGAL branch names (check-ref-format
      // --branch accepts them), but as fetch/merge-base arguments they
      // resolve qualified refs the server controls — refused like the
      // pseudo-refs.
      // 日本語
      // `refs/` で始まる名前はブランチ名としては正当（check-ref-format --branch が受け付ける）だが、fetch や
      // merge-base の引数としてはサーバーが制御する完全修飾参照に解決される——疑似参照と同様に拒否する。
      'refs/heads/master',
      'refs/remotes/origin/HEAD',
    ]) {
      a1JsonMock.mockReturnValue({
        mergeRequest: { sourceBranch: 'sha', targetBranch: target },
      });
      expect(() => aoneReader.fetchDiff(7, 'g/p')).toThrow(
        /not a plain branch name/,
      );
    }
    expect(gitRawMock).not.toHaveBeenCalled();
  });

  it('merge-bases against the QUALIFIED tracking ref (no shadow tag)', () => {
    // A tag literally named `origin/master` is pushable by anyone with push
    // access (e.g. the MR author) and auto-carried at clone; git resolves
    // the UNQUALIFIED name in refs/tags before refs/remotes — the shadow
    // would silently move the merge base with no disclosure firing. The
    // merge-base must key on refs/remotes/origin/<target>.
    // 日本語
    // `origin/master` という名前そのもののタグは、push 権限を持つ誰でも（例えば MR の作成者でも）push でき、
    // クローン時に自動的に取り込まれる。git は修飾されていない名前を refs/remotes より先に refs/tags で解決する
    // ——この影（shadow）タグは、何の告知も出さずに merge base を動かしてしまう。merge-base は
    // refs/remotes/origin/<target> を指定しなければならない。
    a1JsonMock.mockReturnValue({
      mergeRequest: { sourceBranch: 'sha', targetBranch: 'master' },
    });
    gitMock.mockImplementation((...args: string[]) => {
      if (args[0] === 'merge-base') return 'base-sha';
      if (args[0] === 'remote') return 'git@gitlab.alibaba-inc.com:g/p.git';
      return '';
    });
    gitRawMock.mockReturnValue(Buffer.from('d', 'latin1'));
    aoneReader.fetchDiff(7, 'g/p');
    expect(gitMock).toHaveBeenCalledWith(
      'merge-base',
      'refs/remotes/origin/master',
      expect.stringMatching(/^refs\/heads\/__qwen-review-diff-7-\d+$/),
    );
    // The target fetch never dwims onto a same-named tag: explicit branch
    // refspec, both sides fully qualified.
    // 取得元と取得先の両方を含む明示的なブランチ refspec を使い、対象ブランチの取得で同名のタグが選ばれないようにする。
    expect(gitMock).toHaveBeenCalledWith(
      'fetch',
      'origin',
      '+refs/heads/master:refs/remotes/origin/master',
    );
  });
});

// 【補足】submitAoneReview(): Aone へのレビュー投稿（書き込み経路）。手順は (1) 先端 SHA のずれを確認、
// (2) 指摘ごとにインラインコメントを作成、(3) サマリーコメントを最後に作成、(4) APPROVE なら承認。
// 途中で失敗したら AonePartialPostError で「どこまで投稿されたか」を報告し、投稿中に先端が動いたことも開示する。
// 読み取り（mr view）は a1JsonMock、書き込みは a1JsonOnceMock / a1OnceMock で応答を与える。
describe('submitAoneReview (the a1 write path)', () => {
  function mrView(head: string | undefined) {
    // a1Json serves the READ calls (mr view); a1JsonOnce the writes.
    // `undefined` OMITS the sourceBranch key entirely — the shape
    // AoneMrView types as optional, which `mrView('')` structurally
    // could not express.
    // 読み取り（mr view）は a1Json、書き込みは a1JsonOnce を使う。
    // `undefined` を指定すると sourceBranch キーを完全に省く。
    // これは AoneMrView では任意だが、`mrView('')` では表現できなかった状態。
    a1JsonMock.mockImplementation((...args: string[]) => {
      if (args.includes('view')) {
        return {
          mergeRequest: {
            ...(head === undefined ? {} : { sourceBranch: head }),
            detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
          },
        };
      }
      throw new Error(`unexpected read call: ${args.join(' ')}`);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mrView('sha-head');
    a1JsonOnceMock.mockReturnValue({ id: 100 });
  });

  const req = (over: Record<string, unknown> = {}) => ({
    prNumber: 7,
    ownerRepo: 'g/p',
    commitId: 'sha-head',
    event: 'COMMENT' as const,
    body: 'summary body',
    comments: [
      { path: 'a.ts', line: 3, body: '**[Critical]** one' },
      { path: 'b.ts', line: 9, body: '**[Suggestion]** two' },
    ],
    ...over,
  });

  it('posts inline first, summary last — one comment create per finding', () => {
    const result = submitAoneReview(req());
    // Two inline creates + one summary create, in that order.
    // 二件のインラインコメントの作成に続き、要約を一件作成する。
    // この順に実行する。
    expect(a1JsonOnceMock).toHaveBeenCalledTimes(3);
    const calls = a1JsonOnceMock.mock.calls.map((c) => c as string[]);
    expect(calls[0]).toEqual([
      'repo',
      'mr',
      'comment',
      'create',
      '--mr',
      '7',
      '--repo',
      'g/p',
      '--file',
      'a.ts',
      '--line',
      '3',
      '--message',
      '**[Critical]** one',
    ]);
    // The MIDDLE create pinned exactly too — a loop regression pairing
    // comments[i] with the wrong body, or re-posting the first body, must
    // not pass while only the two ends are watched.
    // 中間の作成で送る内容も正確に確かめる。
    // 最初と最後だけでは、ループが comments[i] を別の本文と組み合わせたり、最初の本文を再投稿したりしても検出できない。
    expect(calls[1]).toEqual([
      'repo',
      'mr',
      'comment',
      'create',
      '--mr',
      '7',
      '--repo',
      'g/p',
      '--file',
      'b.ts',
      '--line',
      '9',
      '--message',
      '**[Suggestion]** two',
    ]);
    expect(calls[2]).toEqual([
      'repo',
      'mr',
      'comment',
      'create',
      '--mr',
      '7',
      '--repo',
      'g/p',
      '--message',
      'summary body',
    ]);
    // The `repo mr view` read is the SOLE input of the head-drift gate —
    // pin its argv exactly, or a transposed prNumber/ownerRepo anchors the
    // gate on the wrong MR and every test above stays green.
    // 先端の移動確認が読む入力は `repo mr view` の応答だけ。
    // prNumber と ownerRepo を入れ違えて別の MR を確認しても上記のテストは通ってしまうため、引数列を正確に検証する。
    expect(a1JsonMock).toHaveBeenCalledWith(
      'repo',
      'mr',
      'view',
      '7',
      '--repo',
      'g/p',
    );
    // COMMENT posts no approval.
    // COMMENT では承認を投稿しない。
    expect(a1OnceMock).not.toHaveBeenCalled();
    expect(result.postedInline).toBe(2);
    expect(result.summaryPosted).toBe(true);
    expect(result.approved).toBe(false);
    expect(result.webUrl).toBe('https://code.alibaba-inc.com/g/p/codereview/7');
    expect(ensureAuthMock).toHaveBeenCalledTimes(1);
    // And the auth check must PRECEDE the writes — count alone cannot
    // show that. A mutant moving the check below the batch turns an
    // ENOENT / expired-login failure (the dominant first-run state for
    // this new dependency) into an ambiguous AonePartialPostError for a
    // failure where no child ever spawned and nothing could have
    // landed, losing the actionable remedies (install a1 / a1 auth
    // login) and the retryable ordinary-failure shape.
    // 認証確認をすべての書き込みに先立って行うことも検証する。
    // 呼び出し回数だけでは順序は分からない。
    // 検査をバッチの後に移すと、初回に多い ENOENT やログイン期限切れが曖昧な AonePartialPostError になってしまう。
    // 本当はプロセスも起動せず何も届いておらず、a1 のインストールまたは `a1 auth login` を案内して再試行できる通常の失敗である。
    expect(ensureAuthMock.mock.invocationCallOrder[0]).toBeLessThan(
      Math.min(
        ...a1JsonOnceMock.mock.invocationCallOrder,
        ...a1JsonMock.mock.invocationCallOrder,
        ...a1OnceMock.mock.invocationCallOrder,
      ),
    );
  });

  it('APPROVE runs the native approve AFTER the summary lands', () => {
    a1JsonOnceMock
      .mockReturnValueOnce({ id: 101 })
      .mockReturnValueOnce({ id: 102 })
      .mockReturnValueOnce({ id: 103 });
    const result = submitAoneReview(req({ event: 'APPROVE' }));
    expect(a1OnceMock).toHaveBeenCalledTimes(1);
    expect(a1OnceMock).toHaveBeenCalledWith(
      'repo',
      'mr',
      'approve',
      '7',
      '--repo',
      'g/p',
    );
    // Ordering is the POINT: the approve must interleave AFTER every
    // comment create. An approve-before-writes mutation (MR approved but
    // carrying no review content if the summary create then fails) must
    // not pass — invocationCallOrder is comparable across the two mocks.
    // 順序を確かめることが目的。
    // 承認はすべてのコメント作成より後に実行する。
    // 先に承認すると、要約の作成失敗時に MR が承認済みなのにレビュー本文がないため、この順序ではテストが通らないようにする。
    // 二つのモックの invocationCallOrder は比較できる。
    expect(a1OnceMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      Math.max(...a1JsonOnceMock.mock.invocationCallOrder),
    );
    expect(result.approved).toBe(true);
    expect(result.approveError).toBeUndefined();
    expect(result.inlineCommentIds).toEqual([101, 102]);
    expect(result.summaryCommentId).toBe(103);
  });

  it('REQUEST_CHANGES prefixes the blocking header (no native reject on Aone)', () => {
    submitAoneReview(req({ event: 'REQUEST_CHANGES' }));
    const calls = a1JsonOnceMock.mock.calls.map((c) => c as string[]);
    const summaryMessage = calls[2][calls[2].length - 1];
    expect(summaryMessage).toBe('**Request changes**\n\nsummary body');
    expect(a1OnceMock).not.toHaveBeenCalled();
  });

  it('refuses BEFORE writing when the head drifted', () => {
    let caught: unknown;
    try {
      submitAoneReview(req({ commitId: 'stale-sha' }));
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toMatch(/the MR head moved/);
    // The PRODUCER half of submit's refusal classification: submit keys
    // on exactly this prefix to keep the deliberate pre-write refusal in
    // the exit-3 shape a re-run is safe on. Rewording the message must
    // not silently re-classify it as an ordinary command failure.
    // 投稿拒否を発生させる側の契約。
    // submit はこの接頭辞を見て意図的な書き込み前の拒否と判断し、安全に再実行できる終了コード 3 を返す。
    // 文面を変えただけで通常のコマンド失敗に分類されないよう確かめる。
    expect((caught as Error).message.startsWith('refusing to post:')).toBe(
      true,
    );
    expect(a1JsonOnceMock).not.toHaveBeenCalled();
    expect(a1OnceMock).not.toHaveBeenCalled();
  });

  it('an empty sourceBranch cannot gate — the post proceeds unanchored', () => {
    mrView('');
    const result = submitAoneReview(req());
    expect(result.postedInline).toBe(2);
    expect(result.summaryPosted).toBe(true);
  });

  it('a MISSING sourceBranch key cannot gate either (the typed-optional shape)', () => {
    // AoneMrView types sourceBranch optional; the guard defends with
    // `(view.sourceBranch ?? '')`. A refactor to `view.sourceBranch.trim()`
    // would crash with a raw TypeError before any write on the answer
    // lacking the key, instead of the intended unanchored post.
    // AoneMrView の sourceBranch は任意で、検査は `(view.sourceBranch ?? '')` を使う。
    // `view.sourceBranch.trim()` に変えると、キーがない場合に想定どおり先端を確定せず投稿できず、書き込み前に素の TypeError が発生する。
    mrView(undefined);
    const result = submitAoneReview(req());
    expect(result.postedInline).toBe(2);
    expect(result.summaryPosted).toBe(true);
  });

  it('a mid-batch failure throws AonePartialPostError naming what landed', () => {
    a1JsonOnceMock
      .mockReturnValueOnce({ id: 101 })
      .mockImplementationOnce(() => {
        throw new Error('Command failed: boom');
      });
    let caught: unknown;
    try {
      submitAoneReview(req());
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AonePartialPostError);
    const partial = caught as AonePartialPostError;
    expect(partial.postedInline).toBe(1);
    expect(partial.inlineCommentIds).toEqual([101]);
    expect(partial.summaryPosted).toBe(false);
    expect(partial.message).toContain('1 of 2');
    // An exec failure cannot tell "refused" from "accepted, then the
    // transport died" — the failing write may be live on the MR though
    // the count never saw it. Ambiguous, so submit's advisory fires.
    // 実行エラーでは、拒否されたのか、受理後に通信が途切れたのか区別できない。
    // 件数に反映されていなくても失敗した書き込みがすでに MR に届いている可能性がある。
    // 状態を曖昧とし、submit が再実行を避けるよう案内する。
    expect(partial.ambiguous).toBe(true);
    // The summary and any approve never ran.
    // 要約の投稿も承認も実行されていない。
    expect(a1JsonOnceMock).toHaveBeenCalledTimes(2);
    expect(a1OnceMock).not.toHaveBeenCalled();
  });

  it('refuses WHOLE, before any write, when a message overruns the a1 argv limit', () => {
    // Linux caps one argv element at 131072 BYTES. compose-review's cap
    // counts CHARACTERS (65536) — a CJK char is 3 bytes in UTF-8 — so a
    // long Chinese summary is inside the composer's cap and outside the
    // OS limit. Without this guard the summary create would die with
    // E2BIG only after every inline already landed.
    // Linux の一引数の上限は131072バイト。
    // compose-review は65,536文字を上限とするが、CJK の文字は UTF-8 で3バイトになるので、長い中国語の要約は作成側の上限内でも OS の制限を超え得る。
    // この検査がないと、すべてのインラインコメントが届いてから要約作成だけが E2BIG で失敗する。
    const huge = '中'.repeat(50000); // 150 000 bytes of UTF-8（UTF-8 で150,000バイト。）
    let caught: unknown;
    try {
      submitAoneReview(req({ body: huge }));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(
      'over the 131072-byte single-argument limit',
    );
    // Producer half of submit's refusal classification (same contract as
    // the drift refusal): the `refusing to post:` prefix keeps this in
    // the exit-3 refusal shape instead of an ordinary command failure.
    // 先端移動の拒否と同じく、submit が分類する拒否理由を作る側の契約。
    // `refusing to post:` という接頭辞によって、通常のコマンド失敗ではなく終了コード 3 の拒否になる。
    expect((caught as Error).message.startsWith('refusing to post:')).toBe(
      true,
    );
    // The remedy names the USER as the actor — Step 7 forbids the agent
    // every hand-run `a1` write, and an actorless "post them manually"
    // would hand the agent the exact call the rule exists to prevent.
    // 対処するのがユーザーであることを明記する。
    // 手順7ではエージェントが `a1` を手動実行して書き込むことを禁止する。
    // 主語なしで「手動で投稿」とだけ書くと、その禁止対象をエージェントに案内することになる。
    expect((caught as Error).message).toContain(
      'the USER can post them by hand',
    );
    // Nothing posted — neither a comment create nor an approve ran, and
    // the failure is NOT a partial post (nothing is ambiguous either).
    // 投稿はゼロ件。
    // コメント作成も承認も実行しておらず、部分投稿ではなく結果に曖昧さもない。
    expect(caught).not.toBeInstanceOf(AonePartialPostError);
    expect(a1JsonOnceMock).not.toHaveBeenCalled();
    expect(a1OnceMock).not.toHaveBeenCalled();
  });

  it('guards an oversized INLINE comment too, naming it', () => {
    const huge = 'x'.repeat(140000);
    let caught: unknown;
    try {
      submitAoneReview(
        req({ comments: [{ path: 'big.ts', line: 1, body: huge }] }),
      );
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toContain('inline comment 1');
    expect(a1JsonOnceMock).not.toHaveBeenCalled();
  });

  it('an approve failure alone does not fail the post', () => {
    a1OnceMock.mockImplementation(() => {
      throw Object.assign(new Error('Command failed: a1 repo mr approve'), {
        stderr: 'approval denied\n',
      });
    });
    const result = submitAoneReview(req({ event: 'APPROVE' }));
    expect(result.approved).toBe(false);
    expect(result.approveError).toContain('approval denied');
    expect(result.postedInline).toBe(2);
    expect(result.summaryPosted).toBe(true);
  });

  it('an empty-stderr failure reports EXIT FACTS, never the argv-bearing message', () => {
    // The 120 s deadline kill / SIGKILL / OOM shape: no stderr at all.
    // Parsing the message would quote a line of the operator's own review
    // body (Node embeds the full argv) as the "cause".
    // 120秒の期限による終了、SIGKILL、メモリ不足などで stderr が空の場合。
    // Node がメッセージに引数全体を含めるため、そこを解析すると運用者自身のレビュー本文の一行を「原因」として引用してしまう。
    a1JsonOnceMock.mockImplementationOnce(() => {
      throw Object.assign(
        new Error(
          'Command failed: a1 repo mr comment create --message the body text\nmore body',
        ),
        { status: undefined, signal: 'SIGTERM' },
      );
    });
    let caught: unknown;
    try {
      submitAoneReview(
        req({ comments: [{ path: 'a.ts', line: 3, body: 'b' }] }),
      );
    } catch (err) {
      caught = err;
    }
    const partial = caught as AonePartialPostError;
    expect(caught).toBeInstanceOf(AonePartialPostError);
    expect(partial.message).toContain('a1 failed without stderr');
    expect(partial.message).toContain('signal SIGTERM');
    expect(partial.message).not.toContain('more body');
  });

  it('an empty summary body posts no summary comment', () => {
    const result = submitAoneReview(req({ body: '   ' }));
    expect(result.summaryPosted).toBe(false);
    // Two inline creates only.
    // 作成したのはインラインコメント二件だけ。
    expect(a1JsonOnceMock).toHaveBeenCalledTimes(2);
  });

  it('reads the created id back best-effort (nested shapes tolerated)', () => {
    a1JsonOnceMock
      .mockReturnValueOnce({ comment: { id: 201 } })
      .mockReturnValueOnce({ note: { id: 202 } })
      .mockReturnValueOnce({ unrelated: true });
    const result = submitAoneReview(req());
    expect(result.inlineCommentIds).toEqual([201, 202]);
    expect(result.postedInline).toBe(2);
    expect(result.summaryCommentId).toBeUndefined();
    // The summary's accepted-but-unreadable shape is still POSTED — the
    // first-class "accepted, id unknown" state. summaryPosted must not be
    // conditioned on the id reading back.
    // 要約の応答を読み取れなくても、受理済みなら投稿済みとする。
    // 「受理済み、ID 不明」は独立した状態で、summaryPosted は ID を読み取れたかに依存してはならない。
    expect(result.summaryPosted).toBe(true);
  });

  it('reads ids from the result/data nestings too — the tolerance is PINNED, not merely alive', () => {
    // createdCommentId tolerates {result:{id}} and {data:{id}} — but a
    // mutation dropping those keys from the loop survived the suite
    // (correct behavior, zero pins). This cell kills it.
    // createdCommentId は {result:{id}} と {data:{id}} に対応していたが、ループから両キーを削除しても従来のテストは通った。
    // このケースで動作を直接確かめる。
    a1JsonOnceMock
      .mockReturnValueOnce({ result: { id: 301 } })
      .mockReturnValueOnce({ data: { id: 302 } })
      .mockReturnValueOnce({ result: { id: 303 } });
    const result = submitAoneReview(req());
    expect(result.inlineCommentIds).toEqual([301, 302]);
    expect(result.summaryCommentId).toBe(303);
  });

  it('counts an accepted-but-unreadable answer as POSTED — no undercount, no throw', () => {
    // a1JsonOnce yields undefined when an accepted write answers
    // unparseably. The first inline then reads back no id — but it LANDED,
    // so postedInline must still count it; only the id list drops it.
    // (Undercounting here is what would re-post the comment on a retry.)
    // 書き込みが受理された後の応答を解析できない場合、a1JsonOnce は undefined を返す。
    // 最初のインラインコメントの ID が分からなくても投稿済みなので、postedInline に数え、ID 一覧だけから省く。
    // 過少に数えると再試行で同じコメントを投稿してしまう。
    a1JsonOnceMock
      .mockReturnValueOnce(undefined) // inline #1: accepted, unreadable（一件目のインラインコメントは受理されたが、応答を読み取れない。）
      .mockReturnValueOnce({ id: 202 }) // inline #2（二件目のインラインコメント。）
      .mockReturnValueOnce({ id: 203 }); // summary（要約（サマリー）コメント。）
    const result = submitAoneReview(req());
    expect(result.postedInline).toBe(2);
    expect(result.inlineCommentIds).toEqual([202]);
    expect(result.summaryCommentId).toBe(203);
    expect(result.summaryPosted).toBe(true);
  });

  it('a SUMMARY-create failure reports the inlines landed, not the summary', () => {
    // The last write dying must not read back as "and the summary landed"
    // (a summaryPosted-before-call mutation would) — the operator would be
    // told a verdict summary is on the MR when it is not, or re-post it.
    // 最後の書き込みが失敗した場合に「要約も届いた」とならないことを確かめる。
    // 呼び出し前に summaryPosted を設定すると、実際にはない判定の要約を投稿済みと案内したり、重複投稿を招いたりする。
    a1JsonOnceMock
      .mockReturnValueOnce({ id: 101 })
      .mockReturnValueOnce({ id: 102 })
      .mockImplementationOnce(() => {
        throw new Error('Command failed: summary died');
      });
    let caught: unknown;
    try {
      submitAoneReview(req());
    } catch (err) {
      caught = err;
    }
    const partial = caught as AonePartialPostError;
    expect(caught).toBeInstanceOf(AonePartialPostError);
    expect(partial.postedInline).toBe(2);
    expect(partial.summaryPosted).toBe(false);
    expect(partial.message).toContain('2 of 2');
    expect(partial.message).not.toContain('and the summary');
    // State the summary's fate explicitly: "2 of 2 landed" alone reads
    // as a complete review, but the verdict carrier is absent from the
    // MR — the one fact remainder-completion needs.
    // 要約が届いたかを明示する。
    // 「二件中二件が届いた」だけではレビュー全体が完了したように読めるが、判定を担う要約は MR にない。
    // 残りを完了するのに必要な情報である。
    expect(partial.message).toContain('the summary did NOT land');
    expect(partial.ambiguous).toBe(true);
  });

  it('a mid-batch failure STILL discloses a head that moved during the batch', () => {
    // The drift disclosure must not depend on the batch succeeding: an
    // amend pushed mid-batch orphans the landed pins, and before this
    // test the re-read ran only on the success path — adding a write
    // failure removed the warning silently.
    // 結果が部分失敗でも先端移動を伝える。
    // バッチ中の amend は投稿済みコメントを古い位置に残す。
    // 以前は成功時しか再確認せず、書き込みエラーが起きると警告まで消えていた。
    a1JsonMock
      .mockReturnValueOnce({
        mergeRequest: {
          sourceBranch: 'sha-head',
          detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
        },
      })
      .mockReturnValueOnce({
        mergeRequest: {
          sourceBranch: 'sha-amended',
          detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
        },
      });
    a1JsonOnceMock
      .mockReturnValueOnce({ id: 101 })
      .mockImplementationOnce(() => {
        throw new Error('Command failed: boom');
      });
    let caught: unknown;
    try {
      submitAoneReview(req());
    } catch (err) {
      caught = err;
    }
    const partial = caught as AonePartialPostError;
    expect(caught).toBeInstanceOf(AonePartialPostError);
    expect(partial.postedInline).toBe(1);
    expect(partial.headMovedDuringPost).toBe(true);
  });

  it('a mid-batch failure whose drift re-read ALSO fails degrades to unknown, never masks the failure', () => {
    a1JsonMock
      .mockReturnValueOnce({
        mergeRequest: {
          sourceBranch: 'sha-head',
          detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
        },
      })
      .mockImplementationOnce(() => {
        throw new Error('Command failed: a1 repo mr view — network gone');
      });
    a1JsonOnceMock.mockImplementationOnce(() => {
      throw new Error('Command failed: boom');
    });
    let caught: unknown;
    try {
      submitAoneReview(req());
    } catch (err) {
      caught = err;
    }
    const partial = caught as AonePartialPostError;
    expect(caught).toBeInstanceOf(AonePartialPostError);
    expect(partial.headMovedDuringPost).toBeUndefined();
  });

  it('a mid-batch failure whose drift re-read answers WITHOUT A HEAD degrades to unknown too', () => {
    // The FAILED re-read degrades to undefined (the test above); its
    // sibling could-not-verify shape — a re-read that SUCCEEDS but
    // carries no head — must not report `false` ("verified stable") for
    // pins that were never anchored to any head.
    // 再読に失敗したときは上のテストどおり undefined。
    // 再読自体が成功しても先端がなければ同じく確認不能であり、いずれの先端との対応も検証できていない指摘について `false`（変化なしを確認）を返さない。
    mrView('');
    a1JsonOnceMock
      .mockReturnValueOnce({ id: 101 })
      .mockImplementationOnce(() => {
        throw new Error('Command failed: boom');
      });
    let caught: unknown;
    try {
      submitAoneReview(req());
    } catch (err) {
      caught = err;
    }
    const partial = caught as AonePartialPostError;
    expect(caught).toBeInstanceOf(AonePartialPostError);
    expect(partial.headMovedDuringPost).toBeUndefined();
  });

  it('counts an accepted-but-unreadable inline, THEN a failing write — count stays exact', () => {
    // The ambiguous count includes undefined ids: an earlier inline
    // accepted with an unparseable answer, then a later create dying,
    // must report BOTH in postedInline even though the id list holds only
    // the readable one (an ids.length mutation undercounts exactly here).
    // 結果が曖昧な件数には ID が undefined のものも含む。
    // 一件目のインラインが受理された後で応答を読めず、次の作成にも失敗したときは、ID 一覧には読めた分しかなくても、投稿済みの各インラインを postedInline に計上する。
    // ここで ids.length を使うと過少に数える。
    a1JsonOnceMock
      .mockReturnValueOnce(undefined) // inline #1: accepted, unreadable（一件目のインラインコメントは受理されたが、応答を読み取れない。）
      .mockImplementationOnce(() => {
        throw new Error('Command failed: second died');
      });
    let caught: unknown;
    try {
      submitAoneReview(req());
    } catch (err) {
      caught = err;
    }
    const partial = caught as AonePartialPostError;
    expect(caught).toBeInstanceOf(AonePartialPostError);
    expect(partial.postedInline).toBe(1);
    expect(partial.inlineCommentIds).toEqual([]);
    expect(partial.message).toContain('1 of 2');
    expect(partial.ambiguous).toBe(true);
  });

  it('the size gate pins the boundary operator — 131072 refused, 131071 posts', () => {
    // Far-above-limit fixtures let a `>=`→`>` mutation survive: a summary
    // of EXACTLY 131072 bytes would pass the gate and die E2BIG at exec
    // time after every inline already landed.
    // 上限を大幅に超えたデータだけでは `>=` を `>` に変えても検出できない。
    // ちょうど131072バイトの要約が検査を通ると、全インラインコメントが届いた後の実行時に E2BIG になる。
    let caught: unknown;
    try {
      submitAoneReview(req({ body: 'x'.repeat(131072), comments: [] }));
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toContain(
      'over the 131072-byte single-argument limit',
    );
    expect(a1JsonOnceMock).not.toHaveBeenCalled();

    a1JsonOnceMock.mockClear();
    const result = submitAoneReview(req({ body: 'x'.repeat(131071) }));
    expect(result.summaryPosted).toBe(true);
  });

  it('the size gate measures the RC HEADER-PREFIXED summary, not the raw body', () => {
    // A REQUEST_CHANGES body just under the limit whose header-prefixed
    // summaryMessage crosses it must refuse whole — measuring req.body
    // instead would let the summary (deliberately LAST) die E2BIG after
    // every inline already landed.
    // 上限直下の REQUEST_CHANGES 本文でも、見出しを付けた summaryMessage が上限を超えればすべての書き込みを拒否する。
    // req.body だけを測ると、最後に投稿する要約が全インラインコメントの後で E2BIG になってしまう。
    const header = '**Request changes**\n\n';
    const body = 'x'.repeat(131072 - header.length + 1);
    let caught: unknown;
    try {
      submitAoneReview(req({ event: 'REQUEST_CHANGES', body, comments: [] }));
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toContain(
      'over the 131072-byte single-argument limit',
    );
    expect(a1JsonOnceMock).not.toHaveBeenCalled();
  });

  it('an empty-body REQUEST_CHANGES still posts the blocking header', () => {
    // compose-review produces RC with an EMPTY body today (C≥1, all
    // Criticals inline). The header is the verdict's sole carrier on
    // Aone — the skip guard keys on the posted summaryMessage, so a
    // header-only summary posts instead of being dropped.
    // 現在の compose-review では C≥1 で Critical 指摘がすべてインラインなら、空の本文で変更要求になる。
    // Aone では見出しが判定を伝える唯一の内容なので、実際に投稿する summaryMessage を見て、見出しだけでも省かずに投稿する。
    const result = submitAoneReview(
      req({ event: 'REQUEST_CHANGES', body: '' }),
    );
    expect(result.summaryPosted).toBe(true);
    const calls = a1JsonOnceMock.mock.calls.map((c) => c as string[]);
    expect(calls).toHaveLength(3); // 2 inlines + header-only summary（インライン二件と、見出しだけの要約。）
    expect(calls[2][calls[2].length - 1]).toBe('**Request changes**\n\n');
  });

  it('reports a1 stderr as the cause, not a line of the comment body', () => {
    // Node embeds the FULL argv — multi-line comment body included — in
    // the "Command failed:" preamble, so parsing the message surfaces the
    // operator's own review text. The real error rides the captured
    // stderr property; the report must carry IT.
    // Node は複数行のコメント本文を含む引数すべてを「Command failed:」の冒頭部分に埋め込む。
    // メッセージを読むと運用者のレビュー内容を表示してしまうため、実際のエラーが入った stderr プロパティを報告する。
    a1JsonOnceMock.mockImplementationOnce(() => {
      const err = Object.assign(
        new Error(
          'Command failed: a1 repo mr comment create --message line one\nline two of the body',
        ),
        { stderr: 'HTTP 422: real a1 error\n' },
      );
      throw err;
    });
    let caught: unknown;
    try {
      submitAoneReview(
        req({ comments: [{ path: 'a.ts', line: 3, body: 'b' }] }),
      );
    } catch (err) {
      caught = err;
    }
    const partial = caught as AonePartialPostError;
    expect(caught).toBeInstanceOf(AonePartialPostError);
    expect(partial.message).toContain('HTTP 422: real a1 error');
    expect(partial.message).not.toContain('line two of the body');
  });

  it('discloses a head that moved DURING the batch (the gate is check-then-post)', () => {
    // The gate reads the head once, BEFORE the batch; an AGit-Flow amend
    // pushed mid-batch slips it. The success report must disclose the
    // orphaned pins instead of claiming they held.
    // 最初の検査で先端を読むのはバッチ開始前の一度だけ。
    // 途中にプッシュされた AGit-Flow の amend はそこでは検出できないため、成功報告でも以前のコードを指したままの位置を知らせ、位置が保たれたとは断言しない。
    a1JsonMock
      .mockReturnValueOnce({
        mergeRequest: {
          sourceBranch: 'sha-head',
          detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
        },
      })
      .mockReturnValueOnce({
        mergeRequest: {
          sourceBranch: 'sha-amended',
          detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
        },
      });
    const result = submitAoneReview(req());
    expect(result.postedInline).toBe(2);
    expect(result.headMovedDuringPost).toBe(true);
  });

  it('a stable head through the batch reports no mid-batch drift', () => {
    const result = submitAoneReview(req());
    expect(result.headMovedDuringPost).toBe(false);
  });

  it('a post-batch re-read failure does not fail a successful post — and does not claim the pins held', () => {
    // "Could not verify" is not "verified stable": the field stays
    // UNDEFINED so submit discloses the unknown state instead of a false
    // all-clear (its contract comment three lines up in the
    // implementation says exactly this).
    // 「確認できなかった」ことと「変化なしを確認した」ことは異なる。
    // 実装の三行上のコメントにもある契約どおり、フィールドを undefined に保ち、submit が誤った正常報告を出さず不明と伝えるようにする。
    a1JsonMock
      .mockReturnValueOnce({
        mergeRequest: {
          sourceBranch: 'sha-head',
          detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
        },
      })
      .mockImplementationOnce(() => {
        throw new Error('Command failed: a1 repo mr view — network gone');
      });
    const result = submitAoneReview(req());
    expect(result.postedInline).toBe(2);
    expect(result.summaryPosted).toBe(true);
    expect(result.headMovedDuringPost).toBeUndefined();
  });

  it('a post-batch re-read that answers WITHOUT A HEAD degrades to unknown, not verified-stable', () => {
    // An empty sourceBranch passes the pre-write gate unanchored
    // (nothing to compare against), so the post-batch re-read is the
    // only anchor left. When it succeeds without a head, `false` would
    // be a false all-clear for a post that never anchored to any head —
    // "could not verify" is not "verified stable", the same degradation
    // as the FAILED re-read above.
    // sourceBranch が空のときは比較対象がないため、投稿前の検査を先端未確定のまま通過し、投稿後の再読だけが確認の機会になる。
    // 再読が成功しても先端を返さない場合、false では一度も確認できていない位置を正常と知らせてしまう。
    // 再読自体の失敗と同様に確認不能へ落とす。
    mrView('');
    const result = submitAoneReview(req());
    expect(result.postedInline).toBe(2);
    expect(result.summaryPosted).toBe(true);
    expect(result.headMovedDuringPost).toBeUndefined();
  });
});

// 【補足】aoneAccountName(): a1 の応答の作成者フィールド（文字列またはオブジェクト）からアカウント名を寛容に取り出す。
// 読めない形なら ''（偽の一致を作らない）。
describe('aoneAccountName (tolerant account extraction)', () => {
  it('prefers username, then account, login, name', () => {
    expect(aoneAccountName({ username: 'u', name: 'N' })).toBe('u');
    expect(aoneAccountName({ account: 'a', name: 'N' })).toBe('a');
    expect(aoneAccountName({ login: 'l', name: 'N' })).toBe('l');
    expect(aoneAccountName({ name: 'N' })).toBe('N');
  });

  it('accepts a bare string and trims it', () => {
    expect(aoneAccountName(' someone ')).toBe('someone');
  });

  it('returns empty on unreadable shapes (never a fabricated match)', () => {
    expect(aoneAccountName(undefined)).toBe('');
    expect(aoneAccountName(null)).toBe('');
    expect(aoneAccountName({ username: '' })).toBe('');
    expect(aoneAccountName(42)).toBe('');
  });
});

// 【補足】重複投稿の防止（dedup）や状態確認に使う読み取り関数群（presubmit.ts・comment-status.ts から利用）:
// getMrAuthorAndHead、listMrComments（下書き除外・解決済みとの和集合）、aoneWhoami、getMrStatusChecks
// （応答のどこかにある checks 配列を探し、読めなければ undefined）。
describe('comment/status reads (the a1 backing for dedup)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('getMrAuthorAndHead reads author + sourceBranch off mr view', () => {
    a1JsonMock.mockReturnValue({
      mergeRequest: {
        sourceBranch: 'head-sha',
        author: { username: 'author-one' },
      },
    });
    expect(getMrAuthorAndHead(123, 'g/p')).toEqual({
      author: 'author-one',
      headSha: 'head-sha',
    });
    expect(a1JsonMock).toHaveBeenCalledWith(
      'repo',
      'mr',
      'view',
      '123',
      '--repo',
      'g/p',
    );
  });

  it('getMrAuthorAndHead degrades to empty facts on absent fields', () => {
    a1JsonMock.mockReturnValue({ mergeRequest: {} });
    expect(getMrAuthorAndHead(123, 'g/p')).toEqual({
      author: '',
      headSha: '',
    });
  });

  it('listMrComments threads the MR id and repo, tolerating null', () => {
    a1JsonMock.mockReturnValue(null);
    expect(listMrComments(123, 'g/p')).toEqual([]);
    a1JsonMock.mockReturnValue([{ id: 1, note: 'n' }]);
    expect(listMrComments(123, 'g/p')).toEqual([{ id: 1, note: 'n' }]);
    expect(a1JsonMock).toHaveBeenCalledWith(
      'repo',
      'mr',
      'comment',
      'list',
      '--mr',
      '123',
      '--repo',
      'g/p',
    );
  });

  it('listMrComments drops unpublished draft entries at the read site', () => {
    // A leftover draft in the finding shape must never reach the dedup or
    // the index: nobody can see it, so matching a new finding against it
    // would silently withhold the finding.
    // 指摘に似た形の下書きが残っていても、重複判定や索引に含めない。
    // 誰にも表示されないものを一致と判断して新しい指摘を黙って省くことのないようにする。
    a1JsonMock.mockReturnValue([
      { id: 1, note: 'posted' },
      { id: 2, note: 'never posted', isDraft: true },
      { id: 3, note: 'draft-state unreadable — stays in', isDraft: null },
    ]);
    expect(listMrComments(123, 'g/p').map((c) => c.id)).toEqual([1, 3]);
  });

  it('listMrComments unions the default and --resolved queries, deduped by id', () => {
    // The DEFAULT query excludes RESOLVED comments; `--resolved` returns
    // the resolved root inline ones — cleanup's bypass audit measures and
    // pins the same shape on this exact command. Without the union the
    // comment-status index silently omits every resolved thread while the
    // GitHub path lists all comments.
    // 既定の問い合わせは解決済みコメントを返さない。
    // `--resolved` は解決済みスレッドの先頭のインラインコメントを返し、cleanup の監査でも同じコマンドの応答を確かめている。
    // この和集合がなければ GitHub 側は全コメントを列挙する一方、Aone の comment-status の索引からはすべての解決済みスレッドが落ちる。
    a1JsonMock
      .mockReturnValueOnce([
        { id: 1, note: 'open' },
        { id: 2, note: 'both queries' },
      ])
      .mockReturnValueOnce([
        { id: 2, note: 'both queries' },
        { id: 3, note: 'resolved root', closed: 1 },
      ]);
    expect(listMrComments(123, 'g/p')).toEqual([
      { id: 1, note: 'open' },
      { id: 2, note: 'both queries' },
      { id: 3, note: 'resolved root', closed: 1 },
    ]);
    expect(a1JsonMock).toHaveBeenNthCalledWith(
      2,
      'repo',
      'mr',
      'comment',
      'list',
      '--mr',
      '123',
      '--repo',
      'g/p',
      '--resolved',
    );
  });

  it('listMrComments names an exit-0 error object instead of crashing .filter', () => {
    // a1 can answer a well-formed error OBJECT with exit 0 (cleanup's
    // a1CommentList measures the same command); surfacing its `message`
    // in a named error is the difference between "auth outage" and
    // "schema drift" for the paged human — an untagged TypeError kills
    // presubmit with no report file.
    // a1 は終了コード 0 で正規のエラーオブジェクトを返す場合があり、同じコマンドで cleanup の a1CommentList でも確認済み。
    // 処理名を付けてその `message` を出せば、通知を受けた人が認証障害とスキーマ変更を区別できる。
    // 原因のない TypeError では、presubmit がレポートなしに終了してしまう。
    a1JsonMock.mockReturnValue({
      apiVersion: 'a1.error/v1',
      message: 'backend auth failure',
    });
    expect(() => listMrComments(123, 'g/p')).toThrow(
      'a1 mr comment list returned an unexpected shape: backend auth failure',
    );
    a1JsonMock.mockReturnValue({ apiVersion: 'a1.error/v1' });
    expect(() => listMrComments(123, 'g/p')).toThrow(
      'a1 mr comment list returned an unexpected shape',
    );
  });

  it('aoneWhoami reads the account off auth whoami', () => {
    a1JsonMock.mockReturnValue({ account: 'reviewer' });
    expect(aoneWhoami()).toBe('reviewer');
    expect(a1JsonMock).toHaveBeenCalledWith('auth', 'whoami');
  });

  it('getMrStatusChecks finds a top-level checks array', () => {
    a1JsonMock.mockReturnValue({
      checks: [{ name: 'test', state: 'success' }],
      readyToMerge: true,
    });
    expect(getMrStatusChecks(123, 'g/p')).toEqual([
      { name: 'test', state: 'success' },
    ]);
    expect(a1JsonMock).toHaveBeenCalledWith(
      'repo',
      'mr',
      'status',
      '123',
      '--repo',
      'g/p',
    );
  });

  it('getMrStatusChecks finds a nested checks array one level down', () => {
    a1JsonMock.mockReturnValue({
      mergeRequestStatus: { checks: [{ name: 'discussion', state: 'failed' }] },
    });
    expect(getMrStatusChecks(123, 'g/p')).toEqual([
      { name: 'discussion', state: 'failed' },
    ]);
  });

  it('getMrStatusChecks returns undefined when no checks array is recognizable', () => {
    // An unreadable gate state is NOT the same as "no checks exist" — the
    // caller must not emit the all-clear shape over a shape drift.
    // ゲート状態を読めない場合もある。
    // 応答形式の変化を、チェックが存在しないことを示す正常な空配列として伝えてはならない。
    a1JsonMock.mockReturnValue({ readyToMerge: false });
    expect(getMrStatusChecks(123, 'g/p')).toBeUndefined();
  });

  it('getMrStatusChecks keeps a found-but-empty checks array (no gates)', () => {
    // A gateless answer is a REAL statement — the GitHub contract's
    // "no CI at all" shape — not an unreadable payload.
    // ゲートが実際にないという応答は、GitHub の「CI 自体がない」と同じ情報を持つ。
    // 読めない応答とは区別する。
    a1JsonMock.mockReturnValue({ checks: [], readyToMerge: true });
    expect(getMrStatusChecks(123, 'g/p')).toEqual([]);
  });

  it('getMrStatusChecks drops non-object entries', () => {
    a1JsonMock.mockReturnValue({
      checks: [{ name: 'test', state: 'success' }, 'garbage', null],
    });
    expect(getMrStatusChecks(123, 'g/p')).toEqual([
      { name: 'test', state: 'success' },
    ]);
  });

  it('getMrStatusChecks reads an all-garbage checks array as unreadable', () => {
    // A found array whose entries ALL fail the object filter is the same
    // unreadable gate state as no array at all: collapsing it to [] would
    // emit the all-clear shape over the string-entry drift the drop above
    // anticipates, capping nothing where the no-array twin caps an Approve.
    // 見つかった配列の全項目がオブジェクトの検査で落ちた場合も、配列がない場合と同じくゲート状態は不明。
    // [] に変換すると、上の検査が想定する文字列項目への形式変化ですべて正常と報告し、配列不在なら承認に上限を設ける場面で判定が制限されなくなる。
    a1JsonMock.mockReturnValue({ checks: ['lint: ok', 'build: ok'] });
    expect(getMrStatusChecks(123, 'g/p')).toBeUndefined();
  });

  it('getMrStatusChecks reads a null payload as unreadable, never a crash', () => {
    // a1 can answer a bare `null` to mr status — the same payload shape
    // listMrComments tolerates (and pins). The caller maps that unreadable
    // gate state to pending; a throw here would crash presubmit with no
    // report file, stalling Step 7 of an Aone review.
    // a1 が mr status に単独の `null` を返す場合がある。
    // listMrComments でも同じ形式を受け付けて検証している。
    // 呼び出し元がゲート状態不明を保留中として扱うので、ここで例外にして presubmit をレポートなしに終了させ、Aone レビューの手順7を止めないようにする。
    a1JsonMock.mockReturnValue(null);
    expect(getMrStatusChecks(123, 'g/p')).toBeUndefined();
  });
});
