/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { channelLinkMetaForEvents } from './channel-link-meta.js';

// 【補足】このファイルの役割: ./channel-link-meta.ts の channelLinkMetaForEvents() のテスト。
// この関数はチャネルのイベント一覧（./routes/workspace-channel-management.ts の HTTP ルート）で、
// 各イベント行を GitHub の PR/Issue ページへリンクするためのメタ情報（type / baseUrl / webOrigin）を
// チャネル設定から取り出す。レスポンスはブラウザへ返るので、
//  - トークン等の秘密情報を絶対に含めない
//  - 別ワークスペースのチャネル設定を漏らさない（ワークスペース分離）
//  - 壊れた設定やプロトタイプ汚染（__proto__）に強い
// ことを重点的に検証する。

const WORKSPACE = '/work/primary';

// 【補足】設定読み込み関数のモック。vi.fn で包むことで「何の引数で呼ばれたか／呼ばれなかったか」を検証できる。
// 本番では引数のワークスペースに対するマージ済みの channels 設定を返す関数が渡される。
function loader(channels: Record<string, unknown>) {
  return vi.fn(() => channels);
}

describe('channelLinkMetaForEvents', () => {
  // 【補足】cwd 指定のない（ユーザー設定スコープの）チャネルは、実行中のワークスペースのものとして扱う。
  // GitHub Enterprise の API URL（.../api/v3）から Web オリジン（https://ghe.example.com）が導出され、
  // token は出力に含まれないことも確認する。
  it('resolves user-scope channels without a cwd for the running workspace', () => {
    const load = loader({
      'my-github': {
        type: 'github',
        baseUrl: 'https://ghe.example.com/api/v3',
        token: 'super-secret',
      },
    });

    const meta = channelLinkMetaForEvents(
      [{ channel: 'my-github' }],
      WORKSPACE,
      load,
    );

    expect(meta).toEqual({
      'my-github': {
        type: 'github',
        baseUrl: 'https://ghe.example.com/api/v3',
        webOrigin: 'https://ghe.example.com',
      },
    });
    expect(load).toHaveBeenCalledWith(WORKSPACE);
  });

  // 【補足】token や allowedUsers・groupPolicy のような無関係な設定は出さない（ホワイトリスト方式）。
  // baseUrl が無い場合は公開 GitHub（https://github.com）が webOrigin になる。
  it('never emits secret or unrelated config fields', () => {
    const meta = channelLinkMetaForEvents(
      [{ channel: 'bot' }],
      WORKSPACE,
      loader({
        bot: {
          type: 'github',
          token: 'super-secret',
          allowedUsers: ['alice'],
          groupPolicy: 'open',
        },
      }),
    );

    expect(meta).toEqual({
      bot: { type: 'github', webOrigin: 'https://github.com' },
    });
  });

  // 【補足】cwd が現在のワークスペースと一致するチャネルだけを含める。別ワークスペース（/work/secondary）や、
  // 絶対パスでない cwd（相対パス・~ 始まり）は所有者を確定できないので除外する。
  it('keeps workspace isolation: a channel owned by another workspace is excluded', () => {
    const load = loader({
      here: { type: 'github', cwd: WORKSPACE },
      elsewhere: { type: 'github', cwd: '/work/secondary' },
      relative: { type: 'github', cwd: 'sub/dir' },
      'home-relative': { type: 'github', cwd: '~/project' },
    });

    const meta = channelLinkMetaForEvents(
      [
        { channel: 'here' },
        { channel: 'elsewhere' },
        { channel: 'relative' },
        { channel: 'home-relative' },
      ],
      WORKSPACE,
      load,
    );

    expect(Object.keys(meta)).toEqual(['here']);
  });

  // 【補足】イベントに現れたチャネルだけを返し、設定にある他のチャネル情報は余計に出さない。
  it('only resolves channels named in the events', () => {
    const meta = channelLinkMetaForEvents(
      [{ channel: 'named' }],
      WORKSPACE,
      loader({
        named: { type: 'github' },
        unnamed: { type: 'github' },
      }),
    );

    expect(meta).toEqual({
      named: { type: 'github', webOrigin: 'https://github.com' },
    });
  });

  // 【補足】イベントが 0 件なら設定の読み込み（ファイル I/O を伴う）自体を省略することを確認する。
  it('returns an empty map without loading settings when there are no events', () => {
    const load = loader({ bot: { type: 'github' } });
    expect(channelLinkMetaForEvents([], WORKSPACE, load)).toEqual({});
    expect(load).not.toHaveBeenCalled();
  });

  // 【補足】不正・旧形式の設定を例外にせず黙ってスキップすることを確認する:
  // 文字列だけの旧形式（legacy）、設定に無いチャネル（unknown）、type の無い設定（fieldless）、
  // 型が違う値（type が数値など）。1 件の壊れた設定でイベント一覧全体が表示できなくなるのを防ぐ。
  it('skips legacy scalar entries, unknown channels, and fieldless configs', () => {
    const meta = channelLinkMetaForEvents(
      [
        { channel: 'legacy' },
        { channel: 'unknown' },
        { channel: 'fieldless' },
        { channel: 'wrong-types' },
      ],
      WORKSPACE,
      loader({
        legacy: 'github',
        fieldless: { token: 'x' },
        'wrong-types': { type: 42, baseUrl: false },
      }),
    );

    expect(meta).toEqual({});
  });

  it('skips a channel whose cwd cannot be canonicalized', () => {
    // realpath under a regular file raises ENOTDIR (not ENOENT), which
    // canonicalizeWorkspace propagates; the helper must treat it as non-owned.
    //
    // 日本語
    // 通常ファイルの下のパスに対する realpath は（ENOENT ではなく）ENOTDIR を投げ、
    // canonicalizeWorkspace はそれをそのまま伝播させる。このヘルパーはそれを「所有していない」と扱う必要がある。
    // 【補足】/etc/passwd はファイルなので、その配下 /etc/passwd/sub は ENOTDIR になる（テスト用の確実な失敗パス）。
    const meta = channelLinkMetaForEvents(
      [{ channel: 'broken' }],
      WORKSPACE,
      loader({ broken: { type: 'github', cwd: '/etc/passwd/sub' } }),
    );

    expect(meta).toEqual({});
  });

  // 【補足】プロトタイプ汚染（prototype pollution）対策の検証。JavaScript では普通のオブジェクトに
  // `obj['__proto__'] = x` と代入するとプロトタイプが差し替わってしまう（Java には無い JS 固有の落とし穴）。
  // JSON.parse は '__proto__' を通常のキーとして作るので、それをチャネル名として渡し、
  //  - 結果に自前プロパティ（Object.hasOwn）として入る
  //  - 結果オブジェクトのプロトタイプは普通の Object.prototype のまま
  //  - 無関係な {} に 'type' が生えていない（グローバルな汚染が起きていない）
  // ことを確認する。
  it('treats a "__proto__" channel name as a plain data key', () => {
    const merged = JSON.parse(
      '{"__proto__": {"type": "github"}, "constructor": {"type": "github"}}',
    ) as Record<string, unknown>;

    const meta = channelLinkMetaForEvents(
      [{ channel: '__proto__' }, { channel: 'constructor' }],
      WORKSPACE,
      loader(merged),
    );

    expect(Object.hasOwn(meta, '__proto__')).toBe(true);
    expect(Object.hasOwn(meta, 'constructor')).toBe(true);
    expect(meta['__proto__']).toEqual({
      type: 'github',
      webOrigin: 'https://github.com',
    });
    expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['type']).toBeUndefined();
  });
});
