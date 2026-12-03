// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildSplitUrl,
  clearSplitSessions,
  loadSplitSessions,
  parseSplitSessionIds,
  saveSplitSessions,
} from './splitUrl';

// 【補足】このファイルの役割: utils/splitUrl.ts のテスト（jsdom で window.location / sessionStorage を使う）。
// 分割ビュー（複数セッションを横に並べる画面）の URL 生成・解析と、開いているセッション一覧の保存を扱う。
// - buildSplitUrl: `?split=a,b` 付き URL を作る（components/SessionOverviewPanel.tsx から別タブで開く用）。
// - parseSplitSessionIds: URL のクエリから ID 配列を取り出す。
// - save/load/clearSplitSessions: sessionStorage（タブごとに独立したブラウザ保存領域）に
//   分割ビューのセッション一覧を保存・復元する（App.tsx がリロード時の復元に使う）。

describe('buildSplitUrl', () => {
  // 【補足】/session/<id> のディープリンクを外してルートに戻し、既存クエリは残して split を追加する。
  // カンマは URL エンコードされて %2C になる。
  it('opens the split for the given sessions on the same origin', () => {
    expect(
      buildSplitUrl(['a', 'b'], 'https://host:7777/session/other?x=1'),
    ).toBe('https://host:7777/?x=1&split=a%2Cb');
  });

  // 【補足】開発環境では ?daemon=（接続先デーモン）や ?token= をクエリで渡すので、それを消さないこと。
  it('preserves the daemon/token query a dev deployment relies on', () => {
    const url = buildSplitUrl(
      ['s1', 's2'],
      'http://localhost:5173/?daemon=http://localhost:9000&token=secret',
    );
    expect(url).toContain('daemon=http');
    expect(url).toContain('token=secret');
    expect(url).toContain('split=s1%2Cs2');
  });

  it('strips the session deep-link so no single session competes', () => {
    expect(
      new URL(buildSplitUrl(['a'], 'https://host/session/x')).pathname,
    ).toBe('/');
  });

  // 【補足】/app のようなサブパスに配置されている場合、そのベースパスは保持して /session/x だけ取り除く。
  it('preserves the deployment base path while stripping the session', () => {
    expect(
      new URL(buildSplitUrl(['a'], 'https://host/app/session/x')).pathname,
    ).toBe('/app');
  });

  it('carries the daemon token in the fragment when provided', () => {
    const url = new URL(
      buildSplitUrl(['a', 'b'], 'https://host/', 'secret-tok'),
    );
    expect(url.searchParams.get('split')).toBe('a,b');
    // In the hash, not the query — never sent to the server / logs.
    // トークンはクエリではなくハッシュ（# 以降のフラグメント）に置く。ハッシュはサーバーへ送信されず、
    // アクセスログにも残らないため、秘密情報の漏えいを防げる。
    expect(url.search).not.toContain('secret-tok');
    expect(new URLSearchParams(url.hash.slice(1)).get('token')).toBe(
      'secret-tok',
    );
  });

  it('adds no fragment when no token is given', () => {
    expect(buildSplitUrl(['a'], 'https://host/')).not.toContain('#');
  });
});

describe('parseSplitSessionIds', () => {
  it('reads the comma-separated ids', () => {
    expect(parseSplitSessionIds('?split=a,b,c')).toEqual(['a', 'b', 'c']);
  });

  // 【補足】build で作った URL を parse すると元の ID 配列に戻る（往復一致: round-trip）。
  it('round-trips with buildSplitUrl', () => {
    const url = new URL(buildSplitUrl(['s1', 's2'], 'https://host/'));
    expect(parseSplitSessionIds(url.search)).toEqual(['s1', 's2']);
  });

  it('returns an empty array when the param is absent or empty', () => {
    expect(parseSplitSessionIds('')).toEqual([]);
    expect(parseSplitSessionIds('?split=')).toEqual([]);
    expect(parseSplitSessionIds('?other=1')).toEqual([]);
  });

  it('trims and drops blank ids', () => {
    expect(parseSplitSessionIds('?split=a,,%20b%20,')).toEqual(['a', 'b']);
  });
});

describe('split session persistence (sessionStorage)', () => {
  // Move the daemon target the way a real navigation does — same tab, same PAGE
  // origin, only the query changes (history Back/Forward, a bookmark, an
  // address-bar edit). None of those go through navigateToDaemon.
  //
  // 日本語
  // 実際の画面遷移と同じやり方で接続先デーモンを変える — 同じタブ・同じページの origin のまま、
  // クエリだけが変わる（履歴の戻る/進む、ブックマーク、アドレスバーの編集など）。
  // これらはいずれも navigateToDaemon を経由しない。
  // 【補足】history.replaceState でリロードせずに URL の ?daemon= だけを書き換えている。
  function setDaemonParam(value: string | null) {
    const url = new URL(window.location.href);
    if (value === null) url.searchParams.delete('daemon');
    else url.searchParams.set('daemon', value);
    window.history.replaceState({}, '', url.toString());
  }

  // 【補足】各テストの前に保存領域を空にし、デーモン指定なし（ページと同じ origin）の状態から始める。
  beforeEach(() => {
    sessionStorage.clear();
    setDaemonParam(null);
  });

  it('round-trips the saved session set', () => {
    saveSplitSessions(['s1', 's2', 's3']);
    expect(loadSplitSessions()).toEqual(['s1', 's2', 's3']);
  });

  it('returns an empty array when nothing is saved', () => {
    expect(loadSplitSessions()).toEqual([]);
  });

  // 【補足】重複除去・空文字除去を行い、最大ペイン数 6 を超えた分（g）は切り捨てる。
  it('dedupes, drops blanks, and caps at MAX_SPLIT_PANES (6)', () => {
    saveSplitSessions(['a', 'a', '', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(loadSplitSessions()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('clears the saved set', () => {
    saveSplitSessions(['s1', 's2']);
    clearSplitSessions();
    expect(loadSplitSessions()).toEqual([]);
  });

  // 【補足】保存時には「どのデーモン向けの一覧か」を示す所有者タグ（...-for キー）も書かれる。
  // clear ではそれも一緒に消すこと。
  it('drops the owner tag along with the set on clear', () => {
    saveSplitSessions(['s1']);
    clearSplitSessions();
    expect(
      sessionStorage.getItem('qwen-webshell-split-sessions-for'),
    ).toBeNull();
  });

  it('falls back to [] on malformed stored JSON', () => {
    // Seed the owner tag through the real save path, then corrupt only the ids:
    // without it the owner guard — not the malformed JSON — is what returns [].
    // 所有者タグは本物の保存経路で書き込み、ID 一覧だけを壊す。
    // そうしないと、[] を返す理由が「不正な JSON」ではなく「所有者チェック」になってしまい、検証にならない。
    saveSplitSessions(['s1']);
    sessionStorage.setItem('qwen-webshell-split-sessions', '{not json');
    expect(loadSplitSessions()).toEqual([]);
  });

  it('falls back to [] when the stored value is not an array', () => {
    saveSplitSessions(['s1']);
    sessionStorage.setItem('qwen-webshell-split-sessions', '"s1"');
    expect(loadSplitSessions()).toEqual([]);
  });

  // sessionStorage is partitioned by the PAGE origin, which a `?daemon=` switch
  // does not change, so one storage is shared by every target this tab visited.
  // sessionStorage はページの origin 単位で分かれるが、`?daemon=` の切り替えでは origin は変わらない。
  // そのため、このタブで訪れたすべての接続先デーモンが 1 つの保存領域を共有してしまう。
  // 【補足】だから所有者タグで「どのデーモン向けに保存した一覧か」を記録し、別デーモンでは読まない。
  it('ignores a set saved for a different daemon target', () => {
    setDaemonParam('http://dev-box:4170');
    saveSplitSessions(['d1', 'd2']);
    expect(loadSplitSessions()).toEqual(['d1', 'd2']);
    // The operator pressed Back: the target is the page origin again, and these
    // ids belong to a daemon that 404s on them and then re-saves the survivors.
    // 操作者が「戻る」を押した: 接続先は再びページの origin になり、これらの ID は
    // （別デーモンのものなので）404 を返し、生き残った ID だけで保存し直されてしまうデーモンに属する。
    // 【補足】つまり読み込んでしまうと保存済み一覧が壊れるので、別ターゲットの一覧は無視する必要がある。
    setDaemonParam(null);
    expect(loadSplitSessions()).toEqual([]);
  });

  // 【補足】逆方向: ページ origin 向けに保存した一覧を、リモートデーモン接続時に使わないこと。
  it('does not apply the page-origin set to a remote target either', () => {
    saveSplitSessions(['p1']);
    expect(loadSplitSessions()).toEqual(['p1']);
    setDaemonParam('http://dev-box:4170');
    expect(loadSplitSessions()).toEqual([]);
  });
});
