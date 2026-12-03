/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: platform/registry.ts の detectPlatformKind()（レビュー対象が Aone Code か
// GitHub かを判定する）と、判定に使われる platform/aone.ts の parseRemoteUrl()（Git リモート URL を
// host / owner / repo / groupPath に分解する）の単体テスト。detectPlatformKind は cleanup.ts、presubmit.ts、
// comment-status.ts などから呼ばれ、誤判定すると別プラットフォームで認証して無関係な MR/PR を読み書きしてしまう。
// 判定の優先順位（明示 --host > 明示 remoteUrl > cwd の origin > GitHub）と、正規ホスト（canonical）と
// `*.alibaba-inc.com` ドメイン系列（family）の使い分けが主な検証ポイント。

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。vi.mock は
// ファイル先頭へ巻き上げ（hoist）られるため、普通の const ではファクトリ内から参照できない。
const { execFileSyncMock } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn(),
}));

// The cwd-origin probe shells out to `git remote get-url origin`; mocking it
// keeps these tests independent of the machine's actual clone origin. The
// builtin needs both a named and a default export mocked for the graph.
// cwd の origin を調べる処理は `git remote get-url origin` を実行する。
// モックにすればテスト結果が実行環境の実際の origin に左右されない。
// 依存モジュールから利用できるよう、組み込みモジュールの名前付きエクスポートと既定エクスポートを両方モックする。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const mocked = { ...actual, execFileSync: execFileSyncMock };
  return { ...mocked, default: mocked };
});

import { detectPlatformKind } from './registry.js';
import { parseRemoteUrl } from './aone.js';

describe('detectPlatformKind', () => {
  // 【補足】mockReset() で戻り値・実装・呼び出し履歴を毎回消し、前のテストで設定した origin が残らないようにする。
  beforeEach(() => {
    execFileSyncMock.mockReset();
  });

  // 【補足】正規の Aone ホスト 2 つ（gitlab./code.alibaba-inc.com）は、前後空白・ポート付き・大文字混じりでも
  // Aone と判定されることを確認する。
  it('detects Aone from a CANONICAL Aone --host (trimmed, port-bearing, cased)', () => {
    expect(detectPlatformKind({ host: 'gitlab.alibaba-inc.com' })).toBe('aone');
    expect(detectPlatformKind({ host: 'code.alibaba-inc.com' })).toBe('aone');
    expect(detectPlatformKind({ host: 'GITLAB.Alibaba-Inc.com:443' })).toBe(
      'aone',
    );
    // A NON-default port on the canonical pair still names Aone.
    // 正規の二つのホストでは、既定以外のポートでも Aone を表す。
    expect(detectPlatformKind({ host: 'code.alibaba-inc.com:8443' })).toBe(
      'aone',
    );
    expect(detectPlatformKind({ host: ' gitlab.alibaba-inc.com ' })).toBe(
      'aone',
    );
  });

  it('an EXPLICIT family-but-not-canonical host stays GitHub — it is a GHE instance', () => {
    // The review skill always passes --host; a `*.alibaba-inc.com` host
    // that is NOT the canonical pair (`ghe.alibaba-inc.com` is the live
    // example) is a GitHub Enterprise instance — selecting Aone there
    // would authenticate against the wrong platform and read an unrelated
    // same-numbered Aone MR. The family predicate stands only for the
    // no-explicit-signal cwd fallback (pinned below).
    // レビュースキルは毎回 --host を渡す。
    // 正規の二つに該当しない `*.alibaba-inc.com` のホスト（実例は `ghe.alibaba-inc.com`）は GitHub Enterprise インスタンス。
    // ここで Aone を選ぶと別のプラットフォームで認証し、同じ番号の無関係な Aone MR を読んでしまう。
    // ドメイン系列による判定は、後で検証する、明示指定のない cwd からのフォールバックだけで使う。
    expect(detectPlatformKind({ host: 'GHE.Alibaba-Inc.com:8443' })).toBe(
      'github',
    );
    // The explicit-remote arm follows the same rule.
    // リモートを明示した場合も同じ規則に従う。
    expect(
      detectPlatformKind({
        remoteUrl: 'git@ghe.alibaba-inc.com:group/repo.git',
      }),
    ).toBe('github');
  });

  it('the cwd origin probe keeps the FAMILY predicate', () => {
    // An origin the caller did not name explicitly is the one place a
    // non-canonical Aone-family host still reads as Aone.
    // 正規の二つに含まれない Aone 系ホストを Aone と見なすのは、呼び出し元が明示していない origin を調べるときだけ。
    execFileSyncMock.mockReturnValue('git@ghe.alibaba-inc.com:group/repo.git');
    expect(detectPlatformKind({})).toBe('aone');
    execFileSyncMock.mockReturnValue(
      'git@gitlab.alibaba-inc.com:maxcompute/odps_src.git',
    );
    expect(detectPlatformKind({})).toBe('aone');
  });

  it('detects Aone from the trailing-dot FQDN spelling of the same host', () => {
    // DNS-identical to the plain host, admitted by the URL grammar — both
    // spellings must hit the same guards.
    // DNS 上は通常表記と同一で、URL の構文でも許されるホスト。
    // どちらの表記でも同じ検査に入る必要がある。
    expect(detectPlatformKind({ host: 'code.alibaba-inc.com.' })).toBe('aone');
    // The remoteUrl arm too — a dotted-spelling clone must route to the
    // same platform its CR-URL twin names.
    // remoteUrl の経路も同様。
    // 末尾ドット付きのクローンは、対応するコードレビューの URL が示すプラットフォームと同じところへルーティングする。
    expect(
      detectPlatformKind({
        remoteUrl: 'https://code.alibaba-inc.com./maxcompute/odps_src.git',
      }),
    ).toBe('aone');
  });

  // 【補足】正規ホストの scp 形式リモート URL から Aone と判定されることを確認する基本ケース。
  it('detects Aone from an Aone remote URL', () => {
    expect(
      detectPlatformKind({
        remoteUrl: 'git@gitlab.alibaba-inc.com:maxcompute/odps_src.git',
      }),
    ).toBe('aone');
  });

  it('an explicit non-Aone host/remote beats the cwd probe', () => {
    // Regression guard: from an Aone-origin clone, an explicitly-GitHub
    // target must stay GitHub, not be hijacked to Aone by the cwd probe.
    // Aone を origin に持つクローンから GitHub を明示したときも、cwd の検出が優先されず GitHub のままになることを確かめる。
    execFileSyncMock.mockReturnValue(
      'git@gitlab.alibaba-inc.com:maxcompute/odps_src.git',
    );
    expect(detectPlatformKind({ host: 'github.com' })).toBe('github');
    expect(
      detectPlatformKind({ remoteUrl: 'git@github.com:QwenLM/qwen-code.git' }),
    ).toBe('github');
  });

  // 【補足】ヒントが空のときは cwd の origin（モックした `git remote get-url origin` の戻り値）で判定することを確認する。
  it('falls back to the cwd origin when there is no explicit signal', () => {
    execFileSyncMock.mockReturnValue(
      'git@gitlab.alibaba-inc.com:maxcompute/odps_src.git',
    );
    expect(detectPlatformKind({})).toBe('aone');
    execFileSyncMock.mockReturnValue('git@github.com:QwenLM/qwen-code.git');
    expect(detectPlatformKind({})).toBe('github');
  });

  // 【補足】git が失敗（リポジトリ外など）しても例外を投げず GitHub に倒すことを確認する
  // （判定は読み取り専用で例外を投げない、という registry.ts の設計）。
  it('an unreadable origin falls back to github without throwing', () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error('not a git repository');
    });
    expect(detectPlatformKind({})).toBe('github');
  });

  it('detection agrees with GIT (and the canonical parser) on token-bearing userinfo', () => {
    // Round-11 re-bless: detection delegates to the canonical
    // aone.parseRemoteUrl, which reads git's OWN scp grammar — hostinfo
    // ends at the FIRST `:` (GIT_TRACE-probed: `git ls-remote
    // 'git:S1/xx@…'` connects to host `git`), and URL userinfo cannot
    // carry `/`. These shapes therefore carry no Aone identity — detection
    // says GitHub while the parse side fails closed, and the two can never
    // disagree again (one parser, one source of truth).
    // 第11ラウンドで期待値を再確認。
    // 判定は正規の aone.parseRemoteUrl に委ね、Git 自身の scp 形式を解釈する。
    // ホスト情報は最初のコロンまでで、GIT_TRACE で `git ls-remote 'git:S1/xx@…'` がホスト `git` に接続することを確認した。
    // URL のユーザー情報にスラッシュは入らない。
    // したがってこれらの形式は Aone を表さず、プラットフォームの判定は GitHub、Aone の解析は不成立になる。
    // パーサーを一つに統一したため、判定と解析が食い違わない。
    expect(
      detectPlatformKind({
        remoteUrl: 'git:S1/xx@gitlab.alibaba-inc.com:maxcompute/odps_src.git',
      }),
    ).toBe('github');
    expect(
      detectPlatformKind({
        remoteUrl: 'https://oauth2:abc/def@code.alibaba-inc.com/group/proj.git',
      }),
    ).toBe('github');
    // The `?`-bearing userinfo corner stays consistent in the other
    // direction: the canonical parser accepts it, so detection says Aone.
    // ユーザー情報に `?` がある場合も判定と解析は一致する。
    // 正規のパーサーが受け付けるため、判定も Aone になる。
    expect(
      detectPlatformKind({
        remoteUrl: 'https://user:pa?ss@code.alibaba-inc.com/group/proj.git',
      }),
    ).toBe('aone');
  });

  it('an explicit --host outranks the remote-URL hint in BOTH directions', () => {
    // fetch-pr threads both hints; a remoteUrl-first order let an Aone
    // origin hijack an explicitly-GitHub invocation — and because MR ids
    // are global, the hijack can succeed with an unrelated MR's head.
    // fetch-pr はホストとリモート URL の両方を渡す。
    // remoteUrl を先にすると、Aone の origin が明示指定した GitHub より優先されてしまった。
    // MR の ID はグローバルなため、無関係な MR の先端を取得して正常に見えることすらある。
    expect(
      detectPlatformKind({
        host: 'github.com',
        remoteUrl: 'git@gitlab.alibaba-inc.com:maxcompute/odps_src.git',
      }),
    ).toBe('github');
    // The mirror arm: an explicit Aone host beats a non-Aone remote.
    // 逆の場合も同様。
    // Aone のホストを明示すれば Aone 以外のリモートより優先する。
    expect(
      detectPlatformKind({
        host: 'gitlab.alibaba-inc.com',
        remoteUrl: 'git@github.com:QwenLM/qwen-code.git',
      }),
    ).toBe('aone');
  });
});

// 【補足】parseRemoteUrl() の基本的な URL 形式の解析を検証する。戻り値は { host（小文字化済み）, owner, repo,
// groupPath（入れ子グループを含む完全パス）}、解析できなければ null。より攻撃的な入力（認証情報入りなど）は
// aone.test.ts の 'parseRemoteUrl hardening' で検証している。
describe('parseRemoteUrl', () => {
  // 【補足】`git@host:group/repo.git` 形式（scp 風の ssh 表記）。
  it('parses the scp-like ssh form', () => {
    expect(
      parseRemoteUrl('git@gitlab.alibaba-inc.com:maxcompute/odps_src.git'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'maxcompute/odps_src',
    });
  });

  // 【補足】ユーザー名の無い scp 形式（ssh の設定や git の insteadOf 書き換えで生じる）も解析できることを確認する。
  it('parses a USER-LESS scp-like remote (ssh-config / insteadOf)', () => {
    expect(
      parseRemoteUrl('gitlab.alibaba-inc.com:maxcompute/odps_src.git'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'maxcompute/odps_src',
    });
  });

  it('parses the https form (with and without .git)', () => {
    expect(
      parseRemoteUrl('https://gitlab.alibaba-inc.com/maxcompute/odps_src.git'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'maxcompute/odps_src',
    });
    expect(
      parseRemoteUrl('https://gitlab.alibaba-inc.com/maxcompute/odps_src'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'maxcompute/odps_src',
    });
  });

  it('parses ssh:// with a user@ prefix', () => {
    expect(
      parseRemoteUrl(
        'ssh://git@gitlab.alibaba-inc.com/maxcompute/odps_src.git',
      ),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'maxcompute/odps_src',
    });
  });

  // 【補足】RFC 3986 ではスキーム（`HTTPS://`）の大文字小文字は区別しない。registry.ts 内部の hostOfRemoteUrl と
  // 同じ扱いになることを確認する。
  it('scheme case is irrelevant (RFC 3986), matching hostOfRemoteUrl', () => {
    expect(
      parseRemoteUrl('HTTPS://GitLab.Alibaba-Inc.com/maxcompute/odps_src.git'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'maxcompute/odps_src',
    });
  });

  // 【補足】入れ子グループ（sub/maxcompute/odps_src）では owner/repo は末尾 2 要素、groupPath は全体になることを確認する。
  it('lowercases the host and keeps the last two path segments (nested groups)', () => {
    expect(
      parseRemoteUrl('https://GitLab.Alibaba-Inc.com/sub/maxcompute/odps_src'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'sub/maxcompute/odps_src',
    });
  });

  it('strips a trailing slash and a .git/ suffix', () => {
    expect(
      parseRemoteUrl('https://gitlab.alibaba-inc.com/maxcompute/odps_src.git/'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'maxcompute/odps_src',
    });
    expect(
      parseRemoteUrl('git@gitlab.alibaba-inc.com:maxcompute/odps_src/'),
    ).toEqual({
      host: 'gitlab.alibaba-inc.com',
      owner: 'maxcompute',
      repo: 'odps_src',
      groupPath: 'maxcompute/odps_src',
    });
  });

  // 【補足】URL でない文字列や、パス要素が 1 つしかない URL は null（解析失敗）になることを確認する。
  it('returns null for unparseable URLs', () => {
    expect(parseRemoteUrl('not-a-url')).toBeNull();
    expect(parseRemoteUrl('https://host/onlyone')).toBeNull();
  });
});
