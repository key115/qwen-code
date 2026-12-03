/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// githubReader.composeUrl is pure assembly — no API call — so its whole
// surface is the PR-page grammar and the host precedence: the routed gh
// host, else an operator-exported GH_HOST, else FAIL CLOSED with ''. gh's
// own third fallback is NOT github.com but hosts.yml's authenticated
// default (a single recorded host wins — go-gh's defaultHost), which this
// process cannot see, so composing a link there could point away from the
// host the write actually took.
// githubReader.composeUrl は API を呼ばず URL を組み立てるため、確認対象は PR ページの URL 形式とホストの優先順位。
// gh のルーティング先、次に運用者が設定した GH_HOST を使い、どちらもなければ空文字列を返す。
// gh 自身が最後に使うのは github.com ではなく、hosts.yml の認証済みの既定ホスト（一件だけならそのホスト。
// go-gh の defaultHost）。
// このプロセスではその値が分からず、推測したリンクが実際の投稿先と異なる可能性がある。
//
// 【補足】このファイルの役割: platform/github.ts の githubReader.composeUrl()（PR ページ URL の組み立て）の
// 単体テスト。composeUrl は submit.ts がレビュー投稿の受領記録（receipt）に載せるリンクを作るために呼ぶ。
// ホストは lib/gh.ts の setGhHost()/getGhHost() が保持する「ルーティング先ホスト」と環境変数 GH_HOST から決まるので、
// 各テストの前後でその 2 つを退避・復元し、テスト同士が干渉しないようにしている。

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { githubReader } from './github.js';
import { getGhHost, setGhHost } from '../gh.js';

describe('githubReader.composeUrl', () => {
  let savedEnvHost: string | undefined;
  let savedRoutedHost: string | undefined;

  // 【補足】beforeEach で GH_HOST を消し、ルーティング先ホストを退避する。afterEach で両方を元に戻す
  // （process.env はプロセス全体で共有されるグローバル状態なので、復元しないと他のテストに漏れる）。
  beforeEach(() => {
    savedEnvHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    savedRoutedHost = getGhHost();
  });

  afterEach(() => {
    if (savedEnvHost === undefined) delete process.env['GH_HOST'];
    else process.env['GH_HOST'] = savedEnvHost;
    setGhHost(savedRoutedHost);
  });

  it('fails CLOSED when the routing host is not knowable — no routed host, no exported GH_HOST', () => {
    // gh's own third fallback is hosts.yml's authenticated default: a
    // hosts.yml holding a single GHE host routes the write there (probed
    // on gh 2.23.0 — no GH_HOST, single-entry hosts.yml: `gh api user`
    // resolved at that entry), and this process cannot read that default.
    // Composing github.com here would print a link that can resolve to a
    // real, unrelated PR of a same-named github.com repo while the review
    // posted to the GHE host. '' leaves the receipt linkless — submit's
    // truthy checks drop the url — instead of affirming a wrong host.
    // gh の最後のフォールバックは hosts.yml の認証済みの既定ホスト。
    // 同ファイルに GHE ホストが一件だけなら、そこへ投稿する。
    // gh 2.23.0 で GH_HOST を設定せず一件の hosts.yml を使い、`gh api user` がそのホストに解決されることを確認した。
    // このプロセスからその既定値は読めない。
    // ここで github.com のリンクを組み立てると、実際には GHE に投稿したレビューの受領記録が、github.com 上の同名リポジトリの無関係な PR を指す恐れがある。
    // 空文字列なら submit の真偽判定で URL が省かれ、誤ったホストを示さない。
    expect(githubReader.composeUrl(6771, 'QwenLM/qwen-code')).toBe('');
  });

  // 【補足】github.com がルーティング先ホストとして、または GH_HOST として明示的に分かっている場合に限り、
  // github.com の PR URL を組み立てることを確認する。
  it('composes the github.com page when github.com IS the knowable host', () => {
    setGhHost('github.com');
    expect(githubReader.composeUrl(6771, 'QwenLM/qwen-code')).toBe(
      'https://github.com/QwenLM/qwen-code/pull/6771',
    );
    setGhHost(undefined);
    process.env['GH_HOST'] = 'github.com';
    expect(githubReader.composeUrl(6771, 'QwenLM/qwen-code')).toBe(
      'https://github.com/QwenLM/qwen-code/pull/6771',
    );
  });

  // 【補足】GitHub Enterprise（GHE）向けの実行では、ルーティング先ホストが URL のホストになることを確認する。
  it('binds the host to the routed gh host (an Enterprise run)', () => {
    setGhHost('ghe.example.com');
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.example.com/o/r/pull/7',
    );
  });

  // 【補足】ルーティング先ホストが無いときは、運用者が設定した GH_HOST にフォールバックすることを確認する。
  it('falls back to an operator-exported GH_HOST when no host is routed', () => {
    process.env['GH_HOST'] = 'ghe.internal';
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.internal/o/r/pull/7',
    );
  });

  // 【補足】両方ある場合はルーティング先ホストが GH_HOST より優先されることを確認する（優先順位の固定）。
  it('the routed host outranks the env export', () => {
    process.env['GH_HOST'] = 'ghe.internal';
    setGhHost('ghe.example.com');
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.example.com/o/r/pull/7',
    );
  });

  it('normalizes the spelling exactly like the comment-anchor builder — one run, one textual spelling of the PR page', () => {
    // HOSTNAME_RE admits uppercase and ports; without the shared
    // normalization a `--host GHE.Corp:443` run printed
    // `https://GHE.Corp:443/…` here while compose-review anchored
    // `https://ghe.corp/…`.
    // HOSTNAME_RE は大文字とポートを許可する。
    // 正規化を共有する前は、`--host GHE.Corp:443` の実行でここは `https://GHE.Corp:443/…` を、compose-review のリンクは `https://ghe.corp/…` を出力していた。
    // 【補足】確認する正規化: 小文字化、既定ポート :443 の除去、末尾ドット（FQDN 表記）の除去、
    // `www.github.com` → `github.com` への統一。
    setGhHost('GHE.Corp:443');
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.corp/o/r/pull/7',
    );
    setGhHost('ghe.example.com.');
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.example.com/o/r/pull/7',
    );
    setGhHost(undefined);
    process.env['GH_HOST'] = 'WWW.GITHUB.COM';
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://github.com/o/r/pull/7',
    );
  });

  // 【補足】既定以外のポート（:8443）は、GHE がそこでページを配信しているので URL に残すことを確認する。
  it('keeps a NON-default port — a GHE on :8443 serves its pages there', () => {
    setGhHost('ghe.example.com:8443');
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.example.com:8443/o/r/pull/7',
    );
  });

  // 【補足】`owner/repo` 形式でない値や `../evil` のようなパス操作を含む値は、URL に埋め込まず TypeError で拒否することを確認する。
  it('refuses a malformed ownerRepo', () => {
    expect(() => githubReader.composeUrl(7, 'not-a-repo')).toThrow(TypeError);
    expect(() => githubReader.composeUrl(7, '../evil')).toThrow(TypeError);
  });
});
