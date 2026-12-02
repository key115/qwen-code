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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { githubReader } from './github.js';
import { getGhHost, setGhHost } from '../gh.js';

describe('githubReader.composeUrl', () => {
  let savedEnvHost: string | undefined;
  let savedRoutedHost: string | undefined;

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

  it('binds the host to the routed gh host (an Enterprise run)', () => {
    setGhHost('ghe.example.com');
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.example.com/o/r/pull/7',
    );
  });

  it('falls back to an operator-exported GH_HOST when no host is routed', () => {
    process.env['GH_HOST'] = 'ghe.internal';
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.internal/o/r/pull/7',
    );
  });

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

  it('keeps a NON-default port — a GHE on :8443 serves its pages there', () => {
    setGhHost('ghe.example.com:8443');
    expect(githubReader.composeUrl(7, 'o/r')).toBe(
      'https://ghe.example.com:8443/o/r/pull/7',
    );
  });

  it('refuses a malformed ownerRepo', () => {
    expect(() => githubReader.composeUrl(7, 'not-a-repo')).toThrow(TypeError);
    expect(() => githubReader.composeUrl(7, '../evil')).toThrow(TypeError);
  });
});
